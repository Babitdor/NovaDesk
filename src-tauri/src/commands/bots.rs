//! Commands behind the Bots view. Turns never go through `start_turn`: a bot
//! has its own queue and process (bots/runner.rs), so the one-turn gate for
//! coding tasks is untouched.

use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::State;

use crate::bots::runner::{record, Trigger};
use crate::bots::store::{now_ms, Bot, BotKind, Entry, PolicyMode, Routine, RoutineSpec};
use crate::bots::{new_id, BotsState};
use crate::error::AppError;
use crate::AppState;

fn bots(state: &State<'_, AppState>) -> Result<BotsState, AppError> {
    let bots = state.bots.clone();
    if !bots.ready() {
        return Err(AppError::Agent("Bots are still starting".into()));
    }
    Ok(bots)
}

fn roster_changed(bots: &BotsState) {
    crate::bots::runner::emit(bots, json!({ "roster": true }));
}

#[tauri::command]
pub fn bots_list(state: State<'_, AppState>) -> Result<Value, AppError> {
    let bots = bots(&state)?;
    let index = bots.store().read(Clone::clone);
    Ok(json!({
        "bots": index.bots,
        "routines": index.routines,
        "policies": index.policies,
        "tasks": index.tasks,
        "running": bots.running(),
        "composio": bots.composio().configured(),
    }))
}

/// The fields the owner edits; the rest (session, generation) stays Rust's.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotDraft {
    id: Option<String>,
    name: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    instructions: String,
    #[serde(default)]
    avatar_shape: String,
    #[serde(default)]
    avatar_color: String,
    model: Option<String>,
    #[serde(default)]
    primary: bool,
    voice: Option<String>,
    voice_speed: Option<f32>,
    /// None keeps what is saved: an older client does not send it.
    auto_approve: Option<bool>,
    #[serde(default)]
    members: Vec<String>,
    #[serde(default)]
    room: bool,
}

#[tauri::command]
pub fn bot_save(draft: BotDraft, state: State<'_, AppState>) -> Result<Bot, AppError> {
    let bots = bots(&state)?;
    let name = draft.name.trim().to_owned();
    if name.is_empty() || name.chars().count() > 40 {
        return Err(AppError::Agent(
            "A bot needs a name of up to 40 characters".into(),
        ));
    }
    let saved = bots.store().write(|index| {
        let clash = index.bots.iter().any(|bot| {
            bot.name.to_lowercase() == name.to_lowercase() && Some(&bot.id) != draft.id.as_ref()
        });
        if clash {
            return Err(AppError::Agent(format!(
                "There is already a bot called {name}"
            )));
        }
        if draft.primary {
            for bot in &mut index.bots {
                bot.primary = false;
            }
        }
        let bot = match &draft.id {
            Some(id) => index
                .bots
                .iter_mut()
                .find(|bot| &bot.id == id)
                .ok_or_else(|| AppError::Agent("No such bot".into()))?,
            None => {
                index.bots.push(Bot {
                    id: new_id(),
                    kind: if draft.room {
                        BotKind::Room
                    } else {
                        BotKind::Agent
                    },
                    created_at: now_ms(),
                    ..Bot::default()
                });
                index.bots.last_mut().expect("just pushed")
            }
        };
        bot.name = name.clone();
        bot.label = draft.label.trim().chars().take(40).collect();
        bot.description = draft.description.trim().chars().take(2000).collect();
        bot.instructions = draft.instructions.trim().chars().take(8000).collect();
        bot.avatar_shape = draft.avatar_shape.clone();
        bot.avatar_color = draft.avatar_color.clone();
        bot.model = draft.model.clone().filter(|model| !model.trim().is_empty());
        bot.primary = draft.primary && bot.kind == BotKind::Agent;
        bot.voice = draft.voice.clone().filter(|voice| !voice.is_empty());
        bot.voice_speed = draft.voice_speed.map(|speed| speed.clamp(0.5, 2.0));
        if let Some(auto) = draft.auto_approve {
            bot.auto_approve = auto;
        }
        if bot.kind == BotKind::Room {
            bot.members = draft.members.clone();
        }
        Ok(bot.clone())
    })??;
    roster_changed(&bots);
    Ok(saved)
}

#[tauri::command]
pub async fn bot_delete(id: String, state: State<'_, AppState>) -> Result<(), AppError> {
    let bots = bots(&state)?;
    let manifest = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|home| {
            PathBuf::from(home)
                .join(".nova")
                .join("computers")
                .join(format!("bot-{id}.json"))
        });
    if id.chars().all(|c| c.is_ascii_alphanumeric()) && manifest.is_some_and(|path| path.exists()) {
        // Its computer's disk is gigabytes; a broken one must not keep the bot.
        if let Err(error) = bots.computer(&id, "/computer delete").await {
            eprintln!("bot {id}: could not delete its computer: {error}");
        }
    }
    bots.retire(&id);
    bots.store().write(|index| {
        index.bots.retain(|bot| bot.id != id);
        index.routines.retain(|routine| routine.bot_id != id);
        index.tasks.retain(|task| task.bot_id != id);
        for group in &mut index.bots {
            group.members.retain(|member| member != &id);
        }
    })?;
    bots.store().remove_bot_files(&id);
    roster_changed(&bots);
    Ok(())
}

#[tauri::command]
pub fn bot_rows(id: String, state: State<'_, AppState>) -> Result<Vec<Entry>, AppError> {
    let bots = bots(&state)?;
    let bot = bots
        .store()
        .bot(&id)
        .ok_or_else(|| AppError::Agent("No such bot".into()))?;
    Ok(bots.store().rows(&id, bot.generation))
}

#[tauri::command]
pub fn bot_send(
    id: String,
    text: String,
    voice: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let bots = bots(&state)?;
    let text = text.trim().to_owned();
    if text.is_empty() {
        return Ok(());
    }
    let trigger = if voice.unwrap_or(false) {
        Trigger::Voice { text }
    } else {
        Trigger::User { text }
    };
    bots.send(&id, trigger)
}

#[tauri::command]
pub fn bot_cancel(id: String, state: State<'_, AppState>) -> Result<bool, AppError> {
    Ok(bots(&state)?.cancel(&id))
}

#[tauri::command]
pub fn bot_new_chat(id: String, state: State<'_, AppState>) -> Result<(), AppError> {
    let bots = bots(&state)?;
    bots.new_chat(&id)?;
    roster_changed(&bots);
    Ok(())
}

/// Answers Nova's own interrupt in a bot's turn: a command or edit approval,
/// a plan, or a question.
#[tauri::command]
pub async fn bot_respond(
    id: String,
    interrupt_id: String,
    reply: crate::events::InterruptReply,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    bots(&state)?.respond(&id, interrupt_id, reply).await
}

/// The approval or question the bot's running turn is waiting on, if any.
#[tauri::command]
pub fn bot_interrupt(
    id: String,
    state: State<'_, AppState>,
) -> Result<Option<crate::events::AgentEvent>, AppError> {
    Ok(bots(&state)?.pending_interrupt(&id))
}

/// Answers an approval card: allow, always or deny.
#[tauri::command]
pub fn bot_card_answer(
    card_id: String,
    decision: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    bots(&state)?.answer_approval(&card_id, &decision)
}

/// After the owner connected an app from a connect card: close the card and
/// tell the bot to carry on.
#[tauri::command]
pub fn bot_app_connected(
    id: String,
    card_id: String,
    toolkit: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let bots = bots(&state)?;
    let bot = bots
        .store()
        .bot(&id)
        .ok_or_else(|| AppError::Agent("No such bot".into()))?;
    record(
        &bots,
        &bot,
        Entry::CardStatus {
            id: card_id,
            status: "connected".into(),
        },
    );
    bots.send(
        &id,
        Trigger::System {
            text: format!("{toolkit} is now connected. Continue with what you were doing."),
        },
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutineDraft {
    id: Option<String>,
    bot_id: String,
    name: String,
    prompt: String,
    spec: RoutineSpec,
    /// For a `once` routine: local "YYYY-MM-DD HH:MM".
    at: Option<String>,
    #[serde(default = "yes")]
    enabled: bool,
}

fn yes() -> bool {
    true
}

#[tauri::command]
pub fn routine_save(draft: RoutineDraft, state: State<'_, AppState>) -> Result<Routine, AppError> {
    let bots = bots(&state)?;
    if draft.name.trim().is_empty() || draft.prompt.trim().is_empty() {
        return Err(AppError::Agent(
            "A routine needs a name and instructions".into(),
        ));
    }
    let next_at = match (&draft.spec, &draft.at) {
        (RoutineSpec::Once, Some(at)) => crate::bots::routines::parse_local(at)?,
        (RoutineSpec::Once, None) => return Err(AppError::Agent("Pick when it runs".into())),
        (spec, _) => crate::bots::routines::next_after(spec, now_ms() as i64)
            .ok_or_else(|| AppError::Agent("That schedule never runs".into()))?,
    };
    if let RoutineSpec::Daily { time, .. } = &draft.spec {
        crate::bots::routines::parse_time(time)?;
    }
    let routine = Routine {
        id: draft.id.clone().unwrap_or_else(new_id),
        bot_id: draft.bot_id,
        name: draft.name.trim().chars().take(80).collect(),
        prompt: draft.prompt.trim().chars().take(8000).collect(),
        spec: draft.spec,
        next_at,
        enabled: draft.enabled,
        created_at: now_ms(),
    };
    let saved = routine.clone();
    bots.store().write(
        |index| match index.routines.iter_mut().find(|r| r.id == routine.id) {
            Some(existing) => {
                *existing = Routine {
                    created_at: existing.created_at,
                    ..routine
                }
            }
            None => index.routines.push(routine),
        },
    )?;
    roster_changed(&bots);
    Ok(saved)
}

#[tauri::command]
pub fn routine_delete(id: String, state: State<'_, AppState>) -> Result<(), AppError> {
    let bots = bots(&state)?;
    bots.store()
        .write(|index| index.routines.retain(|routine| routine.id != id))?;
    roster_changed(&bots);
    Ok(())
}

/// Runs a routine now, without moving its schedule.
#[tauri::command]
pub fn routine_run(id: String, state: State<'_, AppState>) -> Result<(), AppError> {
    let bots = bots(&state)?;
    let routine = bots
        .store()
        .read(|index| index.routines.iter().find(|r| r.id == id).cloned())
        .ok_or_else(|| AppError::Agent("No such routine".into()))?;
    bots.send(
        &routine.bot_id,
        Trigger::Routine {
            name: routine.name,
            prompt: routine.prompt,
        },
    )
}

/// `mode` None clears the slug back to the default (ask).
#[tauri::command]
pub fn bot_policy_set(
    slug: String,
    mode: Option<PolicyMode>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let bots = bots(&state)?;
    let slug = slug.trim().to_uppercase();
    bots.store().write(|index| match mode {
        Some(mode) => {
            index.policies.insert(slug, mode);
        }
        None => {
            index.policies.remove(&slug);
        }
    })?;
    roster_changed(&bots);
    Ok(())
}

#[tauri::command]
pub async fn composio_status(state: State<'_, AppState>) -> Result<Value, AppError> {
    let bots = bots(&state)?;
    if !bots.composio().configured() {
        return Ok(json!({ "configured": false, "connections": [] }));
    }
    let connections = bots.composio().connections().await?;
    Ok(json!({ "configured": true, "connections": connections }))
}

#[tauri::command]
pub async fn composio_set_key(
    key: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let bots = bots(&state)?;
    bots.composio().set_key(key).await?;
    bots.refresh_tools();
    roster_changed(&bots);
    Ok(())
}

/// A hosted page where the owner connects `toolkit`; the page opens it.
#[tauri::command]
pub async fn composio_connect(
    toolkit: String,
    state: State<'_, AppState>,
) -> Result<String, AppError> {
    bots(&state)?.composio().connect_link(toolkit.trim()).await
}

#[tauri::command]
pub async fn composio_disconnect(
    toolkit: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    bots(&state)?.composio().disconnect(toolkit.trim()).await
}

/// `/computer <action>` on the bot's Nova process: start, status, preview,
/// pause, resume, stop, takeover, return. Returns the command's JSON.
#[tauri::command]
pub async fn bot_computer(
    id: String,
    action: String,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let bots = bots(&state)?;
    if !matches!(
        action.as_str(),
        "start"
            | "status"
            | "preview"
            | "pause"
            | "resume"
            | "stop"
            | "takeover"
            | "return"
            | "delete"
    ) {
        return Err(AppError::Agent("Unknown computer action".into()));
    }
    bots.store()
        .bot(&id)
        .ok_or_else(|| AppError::Agent("No such bot".into()))?;
    let output = bots.computer(&id, &format!("/computer {action}")).await?;
    Ok(serde_json::from_str(output.trim()).unwrap_or(json!({ "message": output })))
}

/// The live screen's latest frame, as PNG bytes.
#[tauri::command]
pub async fn bot_screen_frame(
    id: String,
    state: State<'_, AppState>,
) -> Result<tauri::ipc::Response, AppError> {
    let (status, body) = bots(&state)?.screen(&id, "GET", "/frame", None).await?;
    if status != 200 {
        return Err(AppError::Agent(screen_error(&body)));
    }
    Ok(tauri::ipc::Response::new(body))
}

fn screen_error(body: &[u8]) -> String {
    serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|value| {
            value["error"]
                .as_str()
                .filter(|error| !error.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "The bot's screen is unavailable".into())
}

/// Status, or an owner action on the screen: takeover, return_control,
/// pause, resume, stop, or manual_action with `input` (click, scroll, type, key).
#[tauri::command]
pub async fn bot_screen(
    id: String,
    action: String,
    input: Option<Value>,
    state: State<'_, AppState>,
) -> Result<Value, AppError> {
    let bots = bots(&state)?;
    let (method, path) = match action.as_str() {
        "status" => ("GET", "/status"),
        "takeover" => ("POST", "/takeover"),
        "return_control" => ("POST", "/return_control"),
        "pause" => ("POST", "/pause"),
        "resume" => ("POST", "/resume"),
        "stop" => ("POST", "/stop"),
        "manual_action" => ("POST", "/manual_action"),
        _ => return Err(AppError::Agent("Unknown screen action".into())),
    };
    let input = input.filter(|_| action == "manual_action");
    let (status, body) = bots.screen(&id, method, path, input.as_ref()).await?;
    if status != 200 {
        return Err(AppError::Agent(screen_error(&body)));
    }
    serde_json::from_slice(&body)
        .map_err(|_| AppError::Agent("The bot's screen sent a broken answer".into()))
}

/// A file name in a folder the bot owns, never a path out of it.
pub(crate) fn inside(dir: &Path, name: &str) -> Result<PathBuf, AppError> {
    if name.is_empty() || name.contains(['/', '\\', ':']) || name == "." || name == ".." {
        return Err(AppError::PathEscape(name.into()));
    }
    Ok(dir.join(name))
}

#[tauri::command]
pub fn bot_library(id: String, state: State<'_, AppState>) -> Result<Vec<Value>, AppError> {
    let dir = bots(&state)?.store().library(&id);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let mut files: Vec<Value> = entries
        .flatten()
        .filter_map(|entry| {
            let meta = entry.metadata().ok().filter(std::fs::Metadata::is_file)?;
            let modified = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_millis() as u64);
            Some(json!({
                "name": entry.file_name().to_string_lossy(),
                "size": meta.len(),
                "modified": modified,
            }))
        })
        .collect();
    files.sort_by(|a, b| b["modified"].as_u64().cmp(&a["modified"].as_u64()));
    Ok(files)
}

/// Opens a Library file, or the Library folder when `name` is None.
#[tauri::command]
pub async fn bot_library_open(
    id: String,
    name: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let dir = bots(&state)?.store().library(&id);
    std::fs::create_dir_all(&dir).map_err(|e| AppError::from_io(e, &dir))?;
    let target = match name {
        Some(name) => inside(&dir, &name)?,
        None => dir,
    };
    // Explorer lives in the Windows folder, not System32: one launcher for
    // the whole app (`workspace::system`).
    #[cfg(windows)]
    let mut command = crate::commands::workspace::system("explorer");
    #[cfg(target_os = "macos")]
    let mut command = crate::commands::workspace::system("open");
    #[cfg(all(not(windows), not(target_os = "macos")))]
    let mut command = crate::commands::workspace::system("xdg-open");
    command
        .arg(&target)
        .spawn()
        .map_err(|error| AppError::Spawn(error.to_string()))?;
    Ok(())
}

#[tauri::command]
pub fn bot_library_delete(
    id: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let path = inside(&bots(&state)?.store().library(&id), &name)?;
    std::fs::remove_file(&path).map_err(|e| AppError::from_io(e, &path))
}

/// The bot's Nova memory folder, `~/.nova/agents/bot-<id>/`.
fn memory_root(id: &str) -> Result<PathBuf, AppError> {
    if !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(AppError::PathEscape(id.into()));
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .ok_or_else(|| AppError::Agent("No home folder".into()))?;
    Ok(PathBuf::from(home)
        .join(".nova")
        .join("agents")
        .join(format!("bot-{id}")))
}

/// A memory file the owner may touch: `agent.md` or a topic in `memories/`.
fn memory_file(id: &str, name: &str) -> Result<PathBuf, AppError> {
    let root = memory_root(id)?;
    match name.strip_prefix("memories/") {
        _ if name == "agent.md" => Ok(root.join(name)),
        Some(topic) if topic.ends_with(".md") => inside(&root.join("memories"), topic),
        _ => Err(AppError::PathEscape(name.into())),
    }
}

/// What Nova remembers for the bot: `agent.md` and its topic files.
#[tauri::command]
pub fn bot_memory(id: String, state: State<'_, AppState>) -> Result<Vec<Value>, AppError> {
    bots(&state)?;
    let root = memory_root(&id)?;
    let mut names = vec!["agent.md".to_owned()];
    for entry in std::fs::read_dir(root.join("memories"))
        .into_iter()
        .flatten()
        .flatten()
    {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".md") {
            names.push(format!("memories/{name}"));
        }
    }
    Ok(names
        .into_iter()
        .filter_map(|name| {
            let text = std::fs::read_to_string(memory_file(&id, &name).ok()?).ok()?;
            Some(json!({ "name": name, "text": text }))
        })
        .collect())
}

#[tauri::command]
pub fn bot_memory_save(
    id: String,
    name: String,
    text: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    bots(&state)?;
    let path = memory_file(&id, &name)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| AppError::from_io(e, dir))?;
    }
    std::fs::write(&path, text).map_err(|e| AppError::from_io(e, &path))
}

#[tauri::command]
pub fn bot_memory_delete(
    id: String,
    name: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    bots(&state)?;
    if name == "agent.md" {
        return Err(AppError::Agent(
            "agent.md can be emptied, not deleted".into(),
        ));
    }
    let path = memory_file(&id, &name)?;
    std::fs::remove_file(&path).map_err(|e| AppError::from_io(e, &path))
}

/// The bot's own skills: Nova reads project skills from `.nova/skills/` under
/// its workspace, which for a bot is its Library.
fn skills_dir(bots: &BotsState, id: &str) -> PathBuf {
    bots.store().library(id).join(".nova").join("skills")
}

/// `name: x` or `description: x` from a SKILL.md's frontmatter.
fn front<'a>(head: &'a str, key: &str) -> &'a str {
    head.lines()
        .find_map(|line| line.strip_prefix(key)?.strip_prefix(':'))
        .map_or("", str::trim)
}

#[tauri::command]
pub fn bot_skills(id: String, state: State<'_, AppState>) -> Result<Vec<Value>, AppError> {
    let dir = skills_dir(&bots(&state)?, &id);
    let mut skills: Vec<Value> = std::fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let slug = entry.file_name().to_string_lossy().into_owned();
            let raw = std::fs::read_to_string(entry.path().join("SKILL.md")).ok()?;
            let (head, body) = raw
                .strip_prefix("---")
                .and_then(|rest| rest.split_once("\n---"))
                .unwrap_or(("", raw.as_str()));
            Some(json!({
                "slug": slug,
                "description": front(head, "description"),
                "body": body.trim_start_matches(['\r', '\n']),
            }))
        })
        .collect();
    skills.sort_by(|a, b| a["slug"].as_str().cmp(&b["slug"].as_str()));
    Ok(skills)
}

/// Creates or replaces a skill. Its folder is named after it, as Nova expects.
#[tauri::command]
pub fn bot_skill_save(
    id: String,
    previous: Option<String>,
    name: String,
    description: String,
    body: String,
    state: State<'_, AppState>,
) -> Result<String, AppError> {
    let dir = skills_dir(&bots(&state)?, &id);
    let mut slug = String::new();
    for c in name.trim().to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    let slug: String = slug.trim_end_matches('-').chars().take(64).collect();
    let description = description.trim().replace(['\r', '\n'], " ");
    if slug.is_empty() || body.trim().is_empty() {
        return Err(AppError::Agent("A skill needs a name and steps".into()));
    }
    let folder = inside(&dir, &slug)?;
    std::fs::create_dir_all(&folder).map_err(|e| AppError::from_io(e, &folder))?;
    let description = if description.is_empty() {
        name.trim().to_owned()
    } else {
        description
    };
    let text = format!(
        "---\nname: {slug}\ndescription: {description}\n---\n\n{}\n",
        body.trim()
    );
    let file = folder.join("SKILL.md");
    std::fs::write(&file, text).map_err(|e| AppError::from_io(e, &file))?;
    if let Some(old) = previous.filter(|old| old != &slug) {
        let old = inside(&dir, &old)?;
        let _ = std::fs::remove_dir_all(old);
    }
    Ok(slug)
}

#[tauri::command]
pub fn bot_skill_delete(
    id: String,
    slug: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let folder = inside(&skills_dir(&bots(&state)?, &id), &slug)?;
    std::fs::remove_dir_all(&folder).map_err(|e| AppError::from_io(e, &folder))
}

/// The Composio app catalog and what is connected, for the apps browser.
#[tauri::command]
pub async fn composio_apps(state: State<'_, AppState>) -> Result<Value, AppError> {
    let bots = bots(&state)?;
    let apps = bots.composio().catalog().await?;
    let connected = bots.composio().connected_toolkits().await;
    Ok(json!({ "apps": apps, "connected": connected }))
}

/// Messages across every bot's current chat that contain `query`, newest first.
#[tauri::command]
pub fn bots_search(query: String, state: State<'_, AppState>) -> Result<Vec<Value>, AppError> {
    let bots = bots(&state)?;
    let needle = query.trim().to_lowercase();
    if needle.chars().count() < 2 {
        return Ok(Vec::new());
    }
    let mut hits = Vec::new();
    // ponytail: reads every transcript per search; an index if chats grow large.
    for bot in bots.store().read(|index| index.bots.clone()) {
        let mut at = bot.created_at;
        for entry in bots.store().rows(&bot.id, bot.generation) {
            let text = match entry {
                Entry::User { text, at: when, .. } | Entry::Post { text, at: when, .. } => {
                    at = when;
                    text
                }
                Entry::Event {
                    event: crate::events::AgentEvent::MessageFinal { text, .. },
                    ..
                } => text,
                _ => continue,
            };
            let lower = text.to_lowercase();
            if let Some(found) = lower.find(&needle) {
                // A window around the match, on character boundaries of the lowered text.
                let start = lower[..found]
                    .char_indices()
                    .rev()
                    .nth(40)
                    .map_or(0, |(i, _)| i);
                let snippet: String = lower[start..].chars().take(140).collect();
                hits.push(json!({ "botId": bot.id, "snippet": snippet, "at": at }));
            }
        }
    }
    hits.sort_by(|a, b| b["at"].as_u64().cmp(&a["at"].as_u64()));
    hits.truncate(60);
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::{inside, memory_file};
    use std::path::Path;

    #[test]
    fn library_names_cannot_leave_the_folder() {
        let dir = Path::new("lib");
        assert!(inside(dir, "report.md").is_ok());
        for bad in ["..", "../x", "a/b", "a\\b", "C:x", ""] {
            assert!(inside(dir, bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn memory_edits_stay_on_agent_md_and_topic_files() {
        assert!(memory_file("abc", "agent.md").is_ok());
        assert!(memory_file("abc", "memories/work.md").is_ok());
        for bad in [
            "memories/../agent.md",
            "memories/a/b.md",
            "memories/x.txt",
            "learning.sqlite3",
            "../agent.md",
        ] {
            assert!(memory_file("abc", bad).is_err(), "{bad}");
        }
        assert!(memory_file("../x", "agent.md").is_err());
    }
}
