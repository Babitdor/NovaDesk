//! The window's side of NovaConnect: status, the on/off switch, pairing and
//! the linked task's snapshot. The listener itself lives in novaconnect.rs.

use serde_json::Value;
use tauri::{AppHandle, Manager, State};

use crate::error::AppError;
use crate::novaconnect::Status;
use crate::AppState;

fn data_dir(app: &AppHandle) -> Result<std::path::PathBuf, AppError> {
    app.path()
        .app_data_dir()
        .map_err(|err| AppError::Io(err.to_string()))
}

/// A task needs you or is done: tells the paired phones (see relay::notify).
#[tauri::command]
pub fn novaconnect_notify(
    event: String,
    payload: Option<serde_json::Value>,
    body: String,
    item: String,
    app: AppHandle,
) {
    let (title, kind) = crate::tools::relay::notice(&event, &payload.unwrap_or_default());
    crate::tools::relay::notify(&app, &title, &body, "desk", &item, kind);
}

#[tauri::command]
pub fn novaconnect_status(state: State<'_, AppState>) -> Status {
    state.novaconnect.status()
}

#[tauri::command]
pub async fn novaconnect_set_enabled(
    enabled: bool,
    port: Option<u16>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Status, AppError> {
    let dir = data_dir(&app)?;
    state
        .novaconnect
        .set_enabled(&app, &dir, enabled, port)
        .await
}

#[tauri::command]
pub fn novaconnect_pair(state: State<'_, AppState>) -> Result<Status, AppError> {
    state.novaconnect.start_pairing()
}

#[tauri::command]
pub fn novaconnect_cancel_pairing(state: State<'_, AppState>) -> Status {
    state.novaconnect.cancel_pairing();
    state.novaconnect.status()
}

#[tauri::command]
pub fn novaconnect_forget(id: String, state: State<'_, AppState>) -> Status {
    state.novaconnect.forget(&id);
    state.novaconnect.status()
}

/// The linked task as the page sees it: `{ taskId, title, state, agent,
/// lastReply, waiting }`, or null to unlink. Capped so a long reply cannot turn
/// every status poll into a transcript download.
#[tauri::command]
pub fn novaconnect_publish(snapshot: Value, state: State<'_, AppState>) -> Result<(), AppError> {
    if snapshot.to_string().len() > 64 * 1024 {
        return Err(AppError::Agent(
            "The NovaConnect snapshot is too large".into(),
        ));
    }
    state.novaconnect.publish(snapshot);
    Ok(())
}
