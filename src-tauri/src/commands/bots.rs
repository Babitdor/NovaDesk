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
        "runs": index.runs,
        "hookPort": bots.hook_port(),
        "goals": bots.goals(),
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
    let computers = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|home| PathBuf::from(home).join(".nova").join("computers"));
    // The bot's own VM, or its seat in the shared one (`shared.json`).
    let has_computer = computers.is_some_and(|dir| {
        dir.join(format!("bot-{id}.json")).exists() || dir.join("shared.json").exists()
    });
    if id.chars().all(|c| c.is_ascii_alphanumeric()) && has_computer {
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
    let is_agent = bots
        .store()
        .bot(&id)
        .is_some_and(|bot| bot.kind == crate::bots::store::BotKind::Agent);
    let goal = goal_of(&text);
    let trigger = match goal {
        Some(goal) if is_agent && !goal.is_empty() => {
            bots.set_goal(&id);
            Trigger::Goal { text: goal }
        }
        Some(_) if is_agent => {
            return Err(AppError::Agent(
                "Say what the goal is: /goal <what you want done>".into(),
            ))
        }
        _ if voice.unwrap_or(false) => Trigger::Voice { text },
        _ => Trigger::User { text },
    };
    bots.send(&id, trigger)
}

/// The goal in a `/goal <text>` message (empty for a bare `/goal`); None for any other message.
fn goal_of(text: &str) -> Option<String> {
    text.strip_prefix("/goal")
        .filter(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace))
        .map(|rest| rest.trim().to_owned())
}

#[cfg(test)]
mod goal_tests {
    use super::goal_of;

    #[test]
    fn only_a_goal_command_sets_a_goal() {
        assert_eq!(
            goal_of("/goal ship the report").as_deref(),
            Some("ship the report")
        );
        assert_eq!(goal_of("/goal").as_deref(), Some(""));
        assert_eq!(goal_of("/goalpost"), None);
        assert_eq!(goal_of("set a /goal"), None);
    }
}

/// Starts the bot's Nova process before its first message, so a call's first
/// answer does not wait for Python to boot. A no-op for a bot that is up.
#[tauri::command]
pub async fn bot_warm(id: String, state: State<'_, AppState>) -> Result<(), AppError> {
    let bots = bots(&state)?;
    bots.store()
        .bot(&id)
        .filter(|bot| bot.kind == crate::bots::store::BotKind::Agent)
        .ok_or_else(|| AppError::Agent("No such bot".into()))?;
    crate::bots::runner::boot(&bots, &id).await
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
            text: format!(
                "{toolkit} is now connected. Its actions are available at once: find them with COMPOSIO_SEARCH_TOOLS (name {toolkit} in the use_case), then continue with what you were doing."
            ),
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
    /// None keeps what is saved: an older client does not send it.
    remember: Option<bool>,
    on_start: Option<bool>,
    check: Option<String>,
}

fn yes() -> bool {
    true
}

#[tauri::command]
pub fn routine_save(
    mut draft: RoutineDraft,
    state: State<'_, AppState>,
) -> Result<Routine, AppError> {
    let bots = bots(&state)?;
    if draft.name.trim().is_empty() || draft.prompt.trim().is_empty() {
        return Err(AppError::Agent(
            "A routine needs a name and instructions".into(),
        ));
    }
    // A webhook has no clock; a blank key (a new hook, or "New key") gets a fresh one.
    if let RoutineSpec::Webhook { secret } = &mut draft.spec {
        if secret.trim().is_empty() {
            *secret = crate::bots::store::new_secret();
        }
    }
    let next_at = match (&draft.spec, &draft.at) {
        (RoutineSpec::Webhook { .. }, _) => i64::MAX,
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
        remember: draft.remember.unwrap_or(false),
        on_start: draft.on_start.unwrap_or(false),
        last_report: String::new(),
        check: draft
            .check
            .clone()
            .unwrap_or_default()
            .trim()
            .chars()
            .take(2000)
            .collect(),
    };
    let saved = routine.clone();
    bots.store().write(
        |index| match index.routines.iter_mut().find(|r| r.id == routine.id) {
            Some(existing) => {
                *existing = Routine {
                    created_at: existing.created_at,
                    remember: draft.remember.unwrap_or(existing.remember),
                    on_start: draft.on_start.unwrap_or(existing.on_start),
                    last_report: std::mem::take(&mut existing.last_report),
                    check: match &draft.check {
                        Some(_) => routine.check,
                        None => std::mem::take(&mut existing.check),
                    },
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
    bots.start_routine(&routine, "manual", "").map(|_| ())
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

/// A path inside a bot's Library, `notes/2026/a.txt`: every part a plain name,
/// and none of them a link, so a symlink the bot made cannot lead out of it.
pub(crate) fn library_path(dir: &Path, name: &str) -> Result<PathBuf, AppError> {
    let mut path = dir.to_path_buf();
    for part in name.split('/') {
        path = inside(&path, part)?;
        if std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_symlink()) {
            return Err(AppError::PathEscape(name.into()));
        }
    }
    Ok(path)
}

/// Deeper than this, or more entries than this, is not a Library, it is a project.
const LIBRARY_DEPTH: usize = 8;
const LIBRARY_ENTRIES: usize = 2000;

/// Depth-first: a folder, what is in it, then the files here, newest first.
/// Names starting with a dot (Nova's own `.nova`) and links are left out.
fn walk(dir: &Path, prefix: &str, depth: usize, folders: bool, out: &mut Vec<Value>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut subdirs = Vec::new();
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if name.starts_with('.') || kind.is_symlink() {
            continue;
        }
        let meta = entry.metadata().ok();
        let modified = meta
            .as_ref()
            .and_then(|meta| meta.modified().ok())
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as u64);
        let size = meta.as_ref().map_or(0, std::fs::Metadata::len);
        if kind.is_dir() {
            subdirs.push((name, modified));
        } else if kind.is_file() {
            files.push((name, size, modified));
        }
    }
    subdirs.sort_by_key(|dir| dir.0.to_lowercase());
    files.sort_by_key(|file| std::cmp::Reverse(file.2));
    for (name, modified) in subdirs {
        if out.len() >= LIBRARY_ENTRIES {
            return;
        }
        let relative = format!("{prefix}{name}");
        if folders {
            out.push(json!({ "name": relative, "dir": true, "size": 0, "modified": modified }));
        }
        if depth < LIBRARY_DEPTH {
            walk(
                &dir.join(&name),
                &format!("{relative}/"),
                depth + 1,
                folders,
                out,
            );
        }
    }
    for (name, size, modified) in files {
        if out.len() >= LIBRARY_ENTRIES {
            return;
        }
        out.push(json!({
            "name": format!("{prefix}{name}"), "dir": false, "size": size, "modified": modified,
        }));
    }
}

/// The Library as a list of paths relative to it. `tree` (what the desktop
/// asks for) adds the folders and keeps the depth-first order; without it,
/// which is what an older phone app expects, only files come back, newest first.
#[tauri::command]
pub fn bot_library(
    id: String,
    tree: Option<bool>,
    state: State<'_, AppState>,
) -> Result<Vec<Value>, AppError> {
    let dir = bots(&state)?.store().library(&id);
    let tree = tree.unwrap_or(false);
    let mut entries = Vec::new();
    walk(&dir, "", 0, tree, &mut entries);
    if !tree {
        entries.sort_by(|a, b| b["modified"].as_u64().cmp(&a["modified"].as_u64()));
    }
    Ok(entries)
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
        Some(name) => library_path(&dir, &name)?,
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
    let path = library_path(&bots(&state)?.store().library(&id), &name)?;
    // A folder goes with everything in it; the page asks first.
    if std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir()) {
        std::fs::remove_dir_all(&path).map_err(|e| AppError::from_io(e, &path))
    } else {
        std::fs::remove_file(&path).map_err(|e| AppError::from_io(e, &path))
    }
}

#[cfg(test)]
mod library_tests {
    use super::*;
    use crate::testtmp::TempDir;

    fn names(out: &[Value]) -> Vec<String> {
        out.iter()
            .map(|v| v["name"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn the_library_lists_folders_and_what_is_inside_them() {
        let dir = TempDir::new("library-tree");
        let root = dir.path();
        std::fs::create_dir_all(root.join("reports/2026")).unwrap();
        std::fs::create_dir_all(root.join(".nova")).unwrap();
        std::fs::write(root.join("top.txt"), "a").unwrap();
        std::fs::write(root.join("reports/q1.md"), "b").unwrap();
        std::fs::write(root.join("reports/2026/jan.csv"), "c").unwrap();
        std::fs::write(root.join(".nova/mcp.json"), "{}").unwrap();

        let mut tree = Vec::new();
        walk(root, "", 0, true, &mut tree);
        assert_eq!(
            names(&tree),
            [
                "reports",
                "reports/2026",
                "reports/2026/jan.csv",
                "reports/q1.md",
                "top.txt"
            ]
        );
        assert_eq!(tree[0]["dir"], true);
        assert_eq!(tree[2]["dir"], false);

        // What an older phone app gets: files only, with their folder in the name.
        let mut flat = Vec::new();
        walk(root, "", 0, false, &mut flat);
        let mut found = names(&flat);
        found.sort();
        assert_eq!(found, ["reports/2026/jan.csv", "reports/q1.md", "top.txt"]);
    }

    #[test]
    fn a_library_path_may_nest_but_never_climb_or_follow_a_link() {
        let dir = TempDir::new("library-path");
        let root = dir.path();
        std::fs::create_dir_all(root.join("a")).unwrap();
        assert!(library_path(root, "a/b.txt").is_ok());
        for bad in [
            "", "/a", "a/", "a//b", "../x", "a/../x", "a\\b", "C:/x", "a/./b",
        ] {
            assert!(
                library_path(root, bad).is_err(),
                "{bad:?} should be refused"
            );
        }
    }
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

/// A bot's conversations, newest first: the title is the one it was given, or
/// the owner's first words. The open one is always listed, even before it has a transcript.
#[tauri::command]
pub fn bot_threads(id: String, state: State<'_, AppState>) -> Result<Vec<Value>, AppError> {
    let bots = bots(&state)?;
    let store = bots.store();
    let bot = store
        .bot(&id)
        .ok_or_else(|| AppError::Agent("No such bot".into()))?;
    let mut all = store.generations(&id);
    if !all.contains(&bot.generation) {
        all.push(bot.generation);
    }
    let mut threads: Vec<Value> = all
        .into_iter()
        .map(|generation| {
            let meta = bot.threads.get(&generation).cloned().unwrap_or_default();
            let title = if meta.title.is_empty() {
                store
                    .first_words(&id, generation)
                    .map(|words| words.chars().take(60).collect::<String>())
                    .unwrap_or_else(|| "New chat".into())
            } else {
                meta.title
            };
            let active = generation == bot.generation;
            json!({
                "generation": generation, "title": title, "folder": meta.folder, "active": active,
                "changedAt": store.changed_at(&id, generation),
                // An older conversation from before sessions were kept starts the model fresh.
                "remembered": active || meta.session_id.is_some(),
            })
        })
        .collect();
    threads.sort_by_key(|thread| std::cmp::Reverse(thread["changedAt"].as_u64()));
    Ok(threads)
}

#[tauri::command]
pub fn bot_thread_open(
    id: String,
    generation: u32,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let bots = bots(&state)?;
    bots.open_thread(&id, generation)?;
    roster_changed(&bots);
    Ok(())
}

/// Renames a conversation or files it under a folder; a field left out is kept.
#[tauri::command]
pub fn bot_thread_set(
    id: String,
    generation: u32,
    title: Option<String>,
    folder: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let bots = bots(&state)?;
    bots.store().update_bot(&id, |bot| {
        let thread = bot.threads.entry(generation).or_default();
        if let Some(title) = title {
            thread.title = title.trim().chars().take(80).collect();
        }
        if let Some(folder) = folder {
            thread.folder = folder.trim().chars().take(40).collect();
        }
    })?;
    roster_changed(&bots);
    Ok(())
}

/// Deletes a conversation that is not open: its transcript and what was kept of it.
#[tauri::command]
pub fn bot_thread_delete(
    id: String,
    generation: u32,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let bots = bots(&state)?;
    let bot = bots
        .store()
        .bot(&id)
        .ok_or_else(|| AppError::Agent("No such bot".into()))?;
    if bot.generation == generation {
        return Err(AppError::Agent(
            "Open another conversation first, or start a new chat".into(),
        ));
    }
    bots.store().remove_rows(&id, generation);
    bots.store().update_bot(&id, |bot| {
        bot.threads.remove(&generation);
    })?;
    roster_changed(&bots);
    Ok(())
}

/// How many finished runs the inbox lists.
const INBOX_NEWS: usize = 30;

/// Everything that is waiting on the owner across the team, and what the
/// routines and webhooks last reported.
#[tauri::command]
pub fn bots_inbox(state: State<'_, AppState>) -> Result<Value, AppError> {
    let bots = bots(&state)?;
    let index = bots.store().read(Clone::clone);
    let mut needs = Vec::new();
    for bot in index
        .bots
        .iter()
        .filter(|b| b.kind == crate::bots::store::BotKind::Agent)
    {
        let mut cards: Vec<Value> = Vec::new();
        let mut closed: Vec<String> = Vec::new();
        // ponytail: reads each transcript; an index if chats grow large (as in bots_search).
        for entry in bots.store().rows(&bot.id, bot.generation) {
            match entry {
                Entry::Card { card } => cards.push(card),
                Entry::CardStatus { id, status } if status != "pending" => closed.push(id),
                _ => {}
            }
        }
        for card in cards {
            let id = card["id"].as_str().unwrap_or_default();
            let kind = card["type"].as_str().unwrap_or_default();
            if closed.iter().any(|done| done == id)
                || card["status"] != "pending"
                || (kind == "approval" && !bots.approval_pending(id))
            {
                continue;
            }
            needs.push(json!({
                "botId": bot.id, "botName": bot.name, "cardId": id, "kind": kind,
                "title": card["title"].as_str().or(card["question"].as_str()).unwrap_or(&bot.name),
                "detail": card["detail"].as_str().or(card["reason"].as_str()).unwrap_or_default(),
                "options": card["options"],
            }));
        }
        // Nova's own question or approval for a command, a plan or an edit.
        if let Some(event) = bots.pending_interrupt(&bot.id) {
            needs.push(json!({
                "botId": bot.id, "botName": bot.name, "cardId": null, "kind": "interrupt",
                "title": "Waiting for your answer", "detail": "", "options": [],
                "interrupt": event,
            }));
        }
    }
    let news: Vec<Value> = index
        .runs
        .iter()
        .filter(|run| matches!(run.status.as_str(), "ok" | "failed" | "missed"))
        .take(INBOX_NEWS)
        .map(|run| {
            let name = index
                .bots
                .iter()
                .find(|b| b.id == run.bot_id)
                .map_or("", |b| b.name.as_str());
            json!({
                "runId": run.id, "botId": run.bot_id, "botName": name, "name": run.name,
                "status": run.status, "summary": run.summary, "at": run.ended_at,
            })
        })
        .collect();
    Ok(json!({ "needs": needs, "news": news }))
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
