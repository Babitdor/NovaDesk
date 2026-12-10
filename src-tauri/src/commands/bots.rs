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
        bot.voice = draft.voice.clone();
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
fn inside(dir: &Path, name: &str) -> Result<PathBuf, AppError> {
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

/// What Nova remembers for the bot: the text files of `~/.nova/agents/bot-<id>/`.
#[tauri::command]
pub fn bot_memory(id: String, state: State<'_, AppState>) -> Result<Vec<Value>, AppError> {
    bots(&state)?;
    if !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(AppError::PathEscape(id));
    }
    let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) else {
        return Ok(Vec::new());
    };
    let root = PathBuf::from(home)
        .join(".nova")
        .join("agents")
        .join(format!("bot-{id}"));
    let mut files = Vec::new();
    let mut stack = vec![root.clone()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(path);
            } else if meta.len() <= 256 * 1024 && files.len() < 200 {
                if let Ok(text) = std::fs::read_to_string(&path) {
                    let name = path
                        .strip_prefix(&root)
                        .unwrap_or(&path)
                        .to_string_lossy()
                        .replace('\\', "/");
                    files.push(json!({ "name": name, "text": text }));
                }
            }
        }
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::inside;
    use std::path::Path;

    #[test]
    fn library_names_cannot_leave_the_folder() {
        let dir = Path::new("lib");
        assert!(inside(dir, "report.md").is_ok());
        for bad in ["..", "../x", "a/b", "a\\b", "C:x", ""] {
            assert!(inside(dir, bad).is_err(), "{bad}");
        }
    }
}
