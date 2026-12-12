//! Background mode: closing the window hides it to the tray, so bots, routines
//! and phone access keep running. "Start at login" launches the app hidden.
//!
//! The choice lives in `background.json` in the config folder, because the
//! window's close handler needs it before any page has loaded.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

use crate::error::AppError;

const TRAY: &str = "background";
/// The argument the login entry starts the app with.
pub const HIDDEN: &str = "--background";
static KEEP: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Mode {
    /// Closing the window hides it instead of quitting.
    pub keep: bool,
    /// Start with Windows, hidden. Needs `keep`: a hidden window with no tray is lost.
    pub login: bool,
}

fn file(app: &AppHandle) -> Option<std::path::PathBuf> {
    Some(app.path().app_config_dir().ok()?.join("background.json"))
}

pub fn mode(app: &AppHandle) -> Mode {
    file(app)
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default()
}

/// Whether closing the main window hides it.
pub fn keeps_running() -> bool {
    KEEP.load(Ordering::Relaxed)
}

/// Applies the saved mode at startup: the tray, and a hidden window when the
/// login entry started the app.
pub fn start(app: &AppHandle) {
    let mode = mode(app);
    KEEP.store(mode.keep, Ordering::Relaxed);
    if !mode.keep {
        return;
    }
    if tray(app, true).is_ok() && std::env::args().any(|arg| arg == HIDDEN) {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.hide();
        }
    }
}

pub fn set(app: &AppHandle, keep: bool, login: bool) -> Result<Mode, AppError> {
    let mode = Mode {
        keep: keep || login,
        login,
    };
    let path = file(app).ok_or_else(|| AppError::Io("no config folder".into()))?;
    std::fs::create_dir_all(path.parent().unwrap_or(&path))
        .map_err(|e| AppError::Io(e.to_string()))?;
    std::fs::write(
        &path,
        serde_json::to_vec(&mode).map_err(|e| AppError::Io(e.to_string()))?,
    )
    .map_err(|e| AppError::Io(e.to_string()))?;
    KEEP.store(mode.keep, Ordering::Relaxed);
    tray(app, mode.keep)?;
    autostart(mode.login)?;
    Ok(mode)
}

/// Brings the main window back.
pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn tray(app: &AppHandle, on: bool) -> Result<(), AppError> {
    let broken = |e: tauri::Error| AppError::Io(e.to_string());
    if !on {
        app.remove_tray_by_id(TRAY);
        return Ok(());
    }
    if app.tray_by_id(TRAY).is_some() {
        return Ok(());
    }
    let open =
        MenuItem::with_id(app, "open", "Open NovaDesk", true, None::<&str>).map_err(broken)?;
    let quit =
        MenuItem::with_id(app, "quit", "Quit NovaDesk", true, None::<&str>).map_err(broken)?;
    let menu = Menu::with_items(app, &[&open, &quit]).map_err(broken)?;
    let mut tray = TrayIconBuilder::with_id(TRAY)
        .tooltip("NovaDesk is running")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app).map_err(broken)?;
    Ok(())
}

/// ponytail: the Run key through `reg`, not a plugin; other platforms start by hand.
#[cfg(windows)]
fn autostart(on: bool) -> Result<(), AppError> {
    use std::os::windows::process::CommandExt;
    const KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    let exe = std::env::current_exe().map_err(|e| AppError::Io(e.to_string()))?;
    let mut reg = std::process::Command::new("reg");
    if on {
        reg.args(["add", KEY, "/v", "NovaDesk", "/t", "REG_SZ", "/f", "/d"])
            .arg(format!("\"{}\" {HIDDEN}", exe.display()));
    } else {
        reg.args(["delete", KEY, "/v", "NovaDesk", "/f"]);
    }
    let status = reg
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output()
        .map_err(|e| AppError::Io(e.to_string()))?;
    // Deleting a value that was never there is not a failure.
    if on && !status.status.success() {
        return Err(AppError::Io(
            "Could not add NovaDesk to Windows startup".into(),
        ));
    }
    Ok(())
}

#[cfg(not(windows))]
fn autostart(_on: bool) -> Result<(), AppError> {
    Ok(())
}
