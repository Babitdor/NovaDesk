//! The tools a bot calls through the nova-desktop MCP endpoint. Each call is
//! made on behalf of the bot named by the caller's tool scope, never by an
//! argument, so one bot cannot act as another.

use serde_json::{json, Value};

use super::composio::{policy, Decision};
use super::routines::{describe, next_after, parse_local, parse_time};
use super::runner::{record, Trigger, MAX_DEPTH};
use super::store::{now_ms, Bot, BotKind, Entry, PolicyMode, Routine, RoutineSpec, Task};
use super::BotsState;
use crate::error::AppError;

/// Native bot tools, as listed in tools::TOOLS under Group::Bots.
pub const NAMES: &[&str] = &[
    "save_file",
    "send_to_bot",
    "create_group",
    "post_to_group",
    "create_routine",
    "list_routines",
    "update_routine",
    "delete_routine",
    "set_checkins",
    "stay_silent",
    "goal_done",
    "request_app_connection",
    "track_task",
    "update_tracked_task",
];

fn text(arguments: &Value, key: &str, limit: usize) -> Result<String, AppError> {
    let value = arguments[key]
        .as_str()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::Tools(format!("{key} is required")))?;
    if value.chars().count() > limit {
        return Err(AppError::Tools(format!(
            "{key} is longer than {limit} characters"
        )));
    }
    Ok(value.to_owned())
}

fn by_name(bots: &BotsState, name: &str) -> Option<Bot> {
    let name = name.trim().to_lowercase();
    bots.store().read(|index| {
        index
            .bots
            .iter()
            .find(|bot| bot.name.to_lowercase() == name)
            .cloned()
    })
}

fn me(bots: &BotsState, bot_id: &str) -> Result<Bot, AppError> {
    bots.store()
        .bot(bot_id)
        .ok_or_else(|| AppError::Tools("This bot no longer exists".into()))
}

pub async fn call(
    bots: &BotsState,
    bot_id: &str,
    turn: &str,
    name: &str,
    arguments: &Value,
) -> Result<Value, AppError> {
    let bot = me(bots, bot_id)?;
    match name {
        "save_file" => {
            let filename = text(arguments, "filename", 120)?;
            let content = arguments["content"]
                .as_str()
                .ok_or_else(|| AppError::Tools("content is required".into()))?;
            let safe: String = filename
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || "._- ".contains(c) {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            let safe = safe.trim_matches(|c| c == '.' || c == ' ').to_owned();
            if safe.is_empty() {
                return Err(AppError::Tools("filename has no usable characters".into()));
            }
            let library = bots.store().library(bot_id);
            std::fs::create_dir_all(&library).map_err(|e| AppError::from_io(e, &library))?;
            let path = library.join(&safe);
            std::fs::write(&path, content).map_err(|e| AppError::from_io(e, &path))?;
            Ok(json!({ "saved": safe, "path": path.display().to_string() }))
        }
        "send_to_bot" => {
            let target_name = text(arguments, "bot_name", 80)?;
            let message = text(arguments, "message", 12000)?;
            let Some(target) = by_name(bots, &target_name) else {
                let team = bots.store().read(|index| {
                    index
                        .bots
                        .iter()
                        .map(|b| b.name.clone())
                        .collect::<Vec<_>>()
                });
                return Err(AppError::Tools(format!(
                    "No bot named \"{target_name}\". Team: {}",
                    team.join(", ")
                )));
            };
            if target.id == bot.id {
                return Err(AppError::Tools("That is you.".into()));
            }
            if target.kind == BotKind::Room {
                return Err(AppError::Tools(format!(
                    "\"{}\" is a group chat; use post_to_group.",
                    target.name
                )));
            }
            let depth = bots.depth(bot_id);
            if depth >= MAX_DEPTH {
                return Err(AppError::Tools(
                    "Too many hops between bots; answer the user directly instead.".into(),
                ));
            }
            bots.send(
                &target.id,
                Trigger::Bot {
                    from: bot.name.clone(),
                    text: message,
                    depth: depth + 1,
                },
            )?;
            Ok(json!(format!(
                "Sent to {}. Their reply will come back to you as a message.",
                target.name
            )))
        }
        "create_group" => {
            let group_name = text(arguments, "name", 60)?;
            let mut members = Vec::new();
            let mut missing = Vec::new();
            for name in arguments["bot_names"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                match by_name(bots, name).filter(|b| b.kind == BotKind::Agent) {
                    Some(member) if !members.contains(&member.id) => members.push(member.id),
                    Some(_) => {}
                    None => missing.push(name.to_owned()),
                }
            }
            if members.len() < 2 {
                return Err(AppError::Tools(format!(
                    "A group needs at least 2 bots. Not found: {}",
                    missing.join(", ")
                )));
            }
            let group = Bot {
                id: super::new_id(),
                name: group_name.clone(),
                label: "Group".into(),
                avatar_shape: "cloud".into(),
                avatar_color: "gray".into(),
                kind: BotKind::Room,
                members,
                created_at: now_ms(),
                ..Bot::default()
            };
            let id = group.id.clone();
            bots.store().write(|index| index.bots.push(group))?;
            super::runner::emit(bots, json!({ "roster": true }));
            Ok(json!({ "groupId": id, "missing": missing }))
        }
        "post_to_group" => {
            let group_name = text(arguments, "group_name", 60)?;
            let message = text(arguments, "text", 12000)?;
            let group = by_name(bots, &group_name)
                .filter(|group| group.kind == BotKind::Room)
                .ok_or_else(|| AppError::Tools(format!("No group named \"{group_name}\".")))?;
            if !group.members.contains(&bot.id) {
                return Err(AppError::Tools(format!(
                    "You're not a member of \"{}\".",
                    group.name
                )));
            }
            record(
                bots,
                &group,
                Entry::Post {
                    from: bot.name.clone(),
                    text: message,
                    at: now_ms(),
                },
            );
            bots.set_silent(turn);
            Ok(json!("Posted to the group. End your turn now."))
        }
        "create_routine" => {
            let name = text(arguments, "name", 80)?;
            let prompt = text(arguments, "prompt", 8000)?;
            let (spec, next_at) = schedule(arguments)?;
            let routine = Routine {
                id: super::new_id(),
                bot_id: bot.id.clone(),
                name,
                prompt,
                spec,
                next_at,
                enabled: true,
                created_at: now_ms(),
                remember: arguments["remember"].as_bool().unwrap_or(false),
                on_start: arguments["on_start"].as_bool().unwrap_or(false),
                last_report: String::new(),
                check: String::new(),
            };
            let mut summary = json!({ "routineId": routine.id, "when": describe(&routine.spec, routine.next_at) });
            if matches!(routine.spec, RoutineSpec::Webhook { .. }) {
                // The key stays with the user: they copy the URL from the Routines tab.
                summary["url"] = json!(format!(
                    "http://127.0.0.1:{}/hooks/{}",
                    bots.hook_port(),
                    routine.id
                ));
                summary["note"] = json!("Tell the user to copy the webhook URL and key from this bot's Routines tab. You never see the key.");
            }
            bots.store().write(|index| index.routines.push(routine))?;
            super::runner::emit(bots, json!({ "roster": true }));
            Ok(summary)
        }
        "list_routines" => Ok(json!(bots.store().read(|index| index
            .routines
            .iter()
            .filter(|routine| routine.bot_id == bot.id)
            .map(|routine| json!({
                "routineId": routine.id, "name": routine.name, "prompt": routine.prompt,
                "enabled": routine.enabled, "when": describe(&routine.spec, routine.next_at),
                "remember": routine.remember, "onStart": routine.on_start,
            }))
            .collect::<Vec<_>>()))),
        "update_routine" => {
            let id = text(arguments, "routine_id", 64)?;
            let schedule = arguments
                .get("repeat")
                .map(|_| schedule(arguments))
                .transpose()?;
            let updated = bots.store().write(|index| {
                let routine = index
                    .routines
                    .iter_mut()
                    .find(|r| r.id == id && r.bot_id == bot.id)?;
                if let Some(name) = arguments["name"].as_str().filter(|s| !s.trim().is_empty()) {
                    routine.name = name.trim().chars().take(80).collect();
                }
                if let Some(prompt) = arguments["prompt"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                {
                    routine.prompt = prompt.trim().chars().take(8000).collect();
                }
                if let Some(enabled) = arguments["enabled"].as_bool() {
                    routine.enabled = enabled;
                }
                if let Some(remember) = arguments["remember"].as_bool() {
                    routine.remember = remember;
                }
                if let Some(on_start) = arguments["on_start"].as_bool() {
                    routine.on_start = on_start;
                }
                if let Some((spec, next_at)) = schedule {
                    routine.spec = spec;
                    routine.next_at = next_at;
                }
                Some(describe(&routine.spec, routine.next_at))
            })?;
            let when = updated.ok_or_else(|| AppError::Tools("No such routine.".into()))?;
            super::runner::emit(bots, json!({ "roster": true }));
            Ok(json!({ "updated": id, "when": when }))
        }
        "delete_routine" => {
            let id = text(arguments, "routine_id", 64)?;
            let removed = bots.store().write(|index| {
                let before = index.routines.len();
                index
                    .routines
                    .retain(|r| !(r.id == id && r.bot_id == bot.id));
                before != index.routines.len()
            })?;
            if !removed {
                return Err(AppError::Tools("No such routine.".into()));
            }
            super::runner::emit(bots, json!({ "roster": true }));
            Ok(json!("Deleted."))
        }
        "set_checkins" => {
            let enabled = arguments["enabled"].as_bool().unwrap_or(false);
            let times: Vec<String> = arguments["times"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|time| parse_time(time).map(|t| t.format("%H:%M").to_string()))
                .collect::<Result<_, _>>()?;
            if enabled && times.is_empty() {
                return Err(AppError::Tools("give at least one HH:MM time".into()));
            }
            // Check-ins are daily routines with a fixed prompt, replaced as a set.
            bots.store().write(|index| {
                index.routines.retain(|r| !(r.bot_id == bot.id && r.name.starts_with("Check-in ")));
                if enabled {
                    for time in &times {
                        let spec = RoutineSpec::Daily { time: time.clone(), weekdays: false };
                        index.routines.push(Routine {
                            id: super::new_id(),
                            bot_id: bot.id.clone(),
                            name: format!("Check-in {time}"),
                            prompt: "Check in with the user: look at what is in progress and anything new in their connected apps. If nothing deserves their attention, call stay_silent.".into(),
                            next_at: next_after(&spec, now_ms() as i64).unwrap_or(0),
                            spec,
                            enabled: true,
                            created_at: now_ms(),
                            remember: false,
                            on_start: false,
                            last_report: String::new(),
                            check: String::new(),
                        });
                    }
                }
            })?;
            super::runner::emit(bots, json!({ "roster": true }));
            Ok(json!({ "enabled": enabled, "times": times }))
        }
        "track_task" => {
            let title = text(arguments, "title", 200)?;
            let id = super::new_id();
            bots.store().write(|index| {
                index.tasks.push(Task {
                    id: id.clone(),
                    bot_id: bot.id.clone(),
                    title,
                    state: "working".into(),
                    note: String::new(),
                    updated_at: now_ms(),
                });
                // ponytail: keep the newest 200 per bot; a real archive if owners want history.
                let mine = index.tasks.iter().filter(|t| t.bot_id == bot.id).count();
                if mine > 200 {
                    let oldest = index
                        .tasks
                        .iter()
                        .position(|t| t.bot_id == bot.id && t.state == "done")
                        .unwrap_or(0);
                    index.tasks.remove(oldest);
                }
            })?;
            super::runner::emit(bots, json!({ "roster": true }));
            Ok(json!({ "task_id": id }))
        }
        "update_tracked_task" => {
            let id = text(arguments, "task_id", 64)?;
            let state = text(arguments, "state", 20)?;
            if !matches!(state.as_str(), "working" | "needs_input" | "done") {
                return Err(AppError::Tools(
                    "state is working, needs_input or done".into(),
                ));
            }
            let note = arguments["note"]
                .as_str()
                .map(|note| note.chars().take(500).collect::<String>());
            let found = bots.store().write(|index| {
                let task = index
                    .tasks
                    .iter_mut()
                    .find(|t| t.id == id && t.bot_id == bot.id)?;
                task.state = state;
                if let Some(note) = note {
                    task.note = note;
                }
                task.updated_at = now_ms();
                Some(())
            })?;
            found.ok_or_else(|| AppError::Tools("No such task.".into()))?;
            super::runner::emit(bots, json!({ "roster": true }));
            Ok(json!("Updated."))
        }
        "goal_done" => {
            // Not a silent turn: what the bot writes next is the user's summary.
            let had = bots.clear_goal(&bot.id);
            Ok(json!(if had {
                "Goal marked done. Write a short final summary for the user."
            } else {
                "You had no goal in progress; just answer the user."
            }))
        }
        "stay_silent" => {
            bots.set_silent(turn);
            Ok(json!(
                "OK, staying silent. End your turn now without writing a reply."
            ))
        }
        "request_app_connection" => {
            let toolkit = text(arguments, "toolkit", 60)?.to_lowercase();
            if !toolkit
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            {
                return Err(AppError::Tools(
                    "toolkit must be a Composio toolkit slug".into(),
                ));
            }
            let reason = text(arguments, "reason", 500)?;
            let info = bots.composio().toolkit(&toolkit).await.map_err(|_| {
                AppError::Tools(format!(
                    "Unknown toolkit \"{toolkit}\". Use COMPOSIO_SEARCH_TOOLS to find its slug."
                ))
            })?;
            record(
                bots,
                &bot,
                Entry::Card {
                    card: json!({
                        "id": uuid::Uuid::new_v4().to_string(), "type": "connect", "toolkit": info["slug"],
                        "name": info["name"], "logo": info["logo"], "reason": reason, "status": "pending",
                    }),
                },
            );
            bots.set_silent(turn);
            Ok(json!(format!(
                "Asked the user to connect {}. Stop here; you'll be told when it's connected.",
                info["name"].as_str().unwrap_or(&toolkit)
            )))
        }
        other => Err(AppError::Tools(format!("{other} is not a bot tool"))),
    }
}

/// `repeat` once|daily|weekdays|every, with `at`, `time` or `minutes`.
fn schedule(arguments: &Value) -> Result<(RoutineSpec, i64), AppError> {
    let now = now_ms() as i64;
    let spec = match arguments["repeat"].as_str().unwrap_or("daily") {
        "once" => return Ok((RoutineSpec::Once, parse_local(&text(arguments, "at", 40)?)?)),
        "webhook" => {
            return Ok((
                RoutineSpec::Webhook {
                    secret: super::store::new_secret(),
                },
                i64::MAX,
            ))
        }
        "every" => {
            let minutes = arguments["minutes"]
                .as_u64()
                .filter(|m| (5..=10_080).contains(m))
                .ok_or_else(|| AppError::Tools("minutes must be between 5 and 10080".into()))?;
            RoutineSpec::Every {
                minutes: minutes as u32,
            }
        }
        repeat @ ("daily" | "weekdays") => {
            let time = parse_time(&text(arguments, "time", 5)?)?
                .format("%H:%M")
                .to_string();
            RoutineSpec::Daily {
                time,
                weekdays: repeat == "weekdays",
            }
        }
        other => {
            return Err(AppError::Tools(format!(
                "repeat must be once, daily, weekdays, every or webhook, not {other}"
            )))
        }
    };
    let next =
        next_after(&spec, now).ok_or_else(|| AppError::Tools("that schedule never runs".into()))?;
    Ok((spec, next))
}

/// ask_user for a bot: a question card in its chat; the answer is the next message.
pub fn ask_user(
    bots: &BotsState,
    bot_id: &str,
    turn: &str,
    question: String,
    options: Vec<String>,
) -> Result<Value, AppError> {
    let bot = me(bots, bot_id)?;
    record(
        bots,
        &bot,
        Entry::Card {
            card: json!({
                "id": uuid::Uuid::new_v4().to_string(), "type": "question",
                "question": question, "options": options, "status": "pending",
            }),
        },
    );
    bots.set_silent(turn);
    Ok(json!("Question shown to the user. Stop here and wait for their answer, which arrives as the next message."))
}

/// A connected-app call: policy, then an approval card when one is needed, then Composio.
pub async fn composio_call(
    bots: &BotsState,
    bot_id: &str,
    name: &str,
    mut arguments: Value,
) -> Result<Value, AppError> {
    // Fill what the model was not asked to know (see composio::relax).
    super::composio::prepare(name, &mut arguments);
    let policies = bots.store().read(|index| index.policies.clone());
    let decision = policy(|slug| policies.get(slug).copied(), name, &arguments);
    match decision {
        Decision::Allow => {}
        Decision::Block(title) => {
            return Err(AppError::Tools(format!(
                "The user blocked \"{title}\". Do not retry; find another way or tell them."
            )))
        }
        Decision::Ask { title, asks } => {
            match bots
                .request_approval(bot_id, &title, &asks, &arguments)
                .await
                .as_str()
            {
                "allow" => {}
                "always" => {
                    bots.store().write(|index| {
                        for slug in &asks {
                            index.policies.insert(slug.clone(), PolicyMode::AlwaysAllow);
                        }
                    })?;
                }
                "deny" => {
                    return Err(AppError::Tools(
                        "The user declined this action. Do not retry it.".into(),
                    ))
                }
                _ => {
                    return Err(AppError::Tools(
                        "The approval was skipped: the user did not answer. Do not retry now."
                            .into(),
                    ))
                }
            }
        }
    }
    let result = bots
        .composio()
        .execute(&name.to_uppercase(), arguments)
        .await?;
    let text = result.to_string();
    Ok(if text.len() > 60_000 {
        // floor_char_boundary is newer than the 1.90 MSRV.
        let mut end = 60_000;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        json!(format!("{}…(truncated)", &text[..end]))
    } else {
        result
    })
}
