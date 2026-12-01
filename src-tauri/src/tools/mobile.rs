//! NovaConnect: the phone app, served to the local network.
//!
//! Unlike the loopback tools endpoint this one binds every interface, because
//! reaching it from a phone is the point. So it exposes far less: the page
//! itself and five task tools, nothing that opens windows, types into pages or
//! reads files. Every call carries the pairing token, which lives in the app
//! data directory so a paired phone stays paired, and is replaced on demand.
//! The page is served from the same origin it calls, so a browser Origin is
//! accepted only when it names this very host.
//!
//! `call` is the same phone surface for both transports: this LAN endpoint
//! and the end-to-end encrypted relay (`relay.rs`). It adds the task's pending
//! tool and plan approvals to `read_task`, and `respond_approval` to answer
//! them, so a phone never needs auto-approve.

use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};

use super::server::{
    constant_time_eq, error_body, read_request, result_body, tool_content, write_response, Request,
};
use crate::error::AppError;
use crate::AppState;

/// Fixed, so the link a phone saved keeps working across launches.
pub const PORT: u16 = 47800;
const PAGE: &str = include_str!("mobile.html");
const ALLOWED: [&str; 5] = [
    "list_tasks",
    "read_task",
    "create_task",
    "send_message",
    "interrupt_task",
];

/// The accept loop and the pairing link it answers to.
static RUNNING: Mutex<Option<(tauri::async_runtime::JoinHandle<()>, String)>> = Mutex::new(None);

/// The pairing link while serving.
pub fn link() -> Option<String> {
    RUNNING
        .lock()
        .expect("mobile mutex")
        .as_ref()
        .map(|(_, link)| link.clone())
}

pub fn stop() {
    if let Some((task, _)) = RUNNING.lock().expect("mobile mutex").take() {
        task.abort();
    }
}

/// Starts serving (or returns the running link). `new_code` revokes every
/// phone paired so far.
pub async fn start(app: AppHandle, state: AppState, new_code: bool) -> Result<String, AppError> {
    if new_code {
        let running = RUNNING.lock().expect("mobile mutex").take();
        if let Some((task, _)) = running {
            task.abort();
            // Wait for the listener to drop, or the rebind below finds the port taken.
            let _ = task.await;
        }
    } else if let Some(link) = link() {
        return Ok(link);
    }
    let file = app
        .path()
        .app_data_dir()
        .map_err(|err| AppError::Tools(err.to_string()))?
        .join("novaconnect-token");
    let token = token(&file, new_code)?;
    let listener = TcpListener::bind(("0.0.0.0", PORT)).await.map_err(|err| {
        AppError::Tools(format!(
            "NovaConnect could not listen on port {PORT}: {err}"
        ))
    })?;
    let link = format!("http://{}:{PORT}/#token={token}", lan_address());
    let task = tauri::async_runtime::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let (app, state, token) = (app.clone(), state.clone(), token.clone());
            tokio::spawn(async move {
                let _ = handle(stream, &app, &state, &token).await;
            });
        }
    });
    *RUNNING.lock().expect("mobile mutex") = Some((task, link.clone()));
    Ok(link)
}

fn token(file: &Path, renew: bool) -> Result<String, AppError> {
    if !renew {
        if let Ok(saved) = std::fs::read_to_string(file) {
            if saved.trim().len() >= 32 {
                return Ok(saved.trim().to_string());
            }
        }
    }
    // Two v4 UUIDs: 244 bits from the OS generator.
    let fresh = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    std::fs::write(file, &fresh).map_err(|err| AppError::Tools(err.to_string()))?;
    Ok(fresh)
}

/// The address other devices on this network reach us at. A UDP connect
/// picks the outbound interface without sending a packet.
fn lan_address() -> String {
    std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|socket| {
            socket.connect("10.255.255.255:1")?;
            socket.local_addr()
        })
        .map(|address| address.ip().to_string())
        .unwrap_or_else(|_| "127.0.0.1".into())
}

async fn handle(
    mut stream: TcpStream,
    app: &AppHandle,
    state: &AppState,
    token: &str,
) -> std::io::Result<()> {
    let request =
        match tokio::time::timeout(Duration::from_secs(15), read_request(&mut stream)).await {
            Ok(Ok(request)) => request,
            Ok(Err(reason)) => {
                return write_response(&mut stream, 400, &error_body(Value::Null, -32700, &reason))
                    .await
            }
            Err(_) => return Ok(()),
        };
    if request.method == "GET" && (request.path == "/" || request.path.starts_with("/?")) {
        let head = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Frame-Options: DENY\r\n\r\n",
            PAGE.len()
        );
        stream.write_all(head.as_bytes()).await?;
        stream.write_all(PAGE.as_bytes()).await?;
        return stream.flush().await;
    }
    let (status, body) = answer(&request, app, state, token).await;
    write_response(&mut stream, status, &body).await
}

async fn answer(request: &Request, app: &AppHandle, state: &AppState, token: &str) -> (u16, Value) {
    if request.method != "POST" || request.path != "/mcp" {
        return (404, error_body(Value::Null, -32601, "not found"));
    }
    let host = request.header("host").unwrap_or_default();
    if let Some(origin) = request.header("origin") {
        if !origin.eq_ignore_ascii_case(&format!("http://{host}")) {
            return (
                403,
                error_body(Value::Null, -32600, "cross-origin calls are refused"),
            );
        }
    }
    let presented = request
        .header("authorization")
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default();
    if !constant_time_eq(presented.as_bytes(), token.as_bytes()) {
        return (
            401,
            error_body(Value::Null, -32001, "this phone is not paired"),
        );
    }
    let request: Value = match serde_json::from_slice(&request.body) {
        Ok(value) => value,
        Err(_) => return (400, error_body(Value::Null, -32700, "the body is not JSON")),
    };
    (200, call(&request, app, state).await)
}

/// One JSON-RPC call from an authenticated phone, on either transport.
pub async fn call(call: &Value, app: &AppHandle, state: &AppState) -> Value {
    let id = call.get("id").cloned().unwrap_or(Value::Null);
    match call["method"].as_str() {
        Some("initialize") => result_body(
            id,
            json!({ "serverInfo": { "name": "nova-desktop", "version": env!("CARGO_PKG_VERSION") } }),
        ),
        Some("tools/call") => {
            let name = call["params"]["name"].as_str().unwrap_or_default();
            let arguments = match &call["params"]["arguments"] {
                Value::Object(_) => call["params"]["arguments"].clone(),
                Value::Null => json!({}),
                _ => return error_body(id, -32602, "arguments must be an object"),
            };
            if name == "respond_approval" {
                let body = match respond_approval(state, &arguments).await {
                    Ok(value) => tool_content(value, false),
                    Err(err) => tool_content(json!(err.to_string()), true),
                };
                return result_body(id, body);
            }
            if !ALLOWED.contains(&name) {
                return error_body(id, -32602, "that tool is not available to phones");
            }
            let task = arguments["taskId"].as_str().map(str::to_owned);
            let context =
                crate::tools::dispatch::CallContext::in_app(app.clone(), state.clone()).await;
            let outcome =
                crate::tools::dispatch::call(&context, &state.tools, name, arguments).await;
            let body = match outcome {
                Ok(mut value) => {
                    if name == "read_task" && value.is_object() {
                        let task = task.or_else(|| value["taskId"].as_str().map(str::to_owned));
                        value["approvals"] = approvals(state, task.as_deref().unwrap_or_default());
                    }
                    tool_content(value, false)
                }
                Err(err) => tool_content(json!(err.to_string()), true),
            };
            result_body(id, body)
        }
        _ => error_body(id, -32601, "unknown method"),
    }
}

/// Tool and plan decisions a task is waiting on. A question needs typing, so it
/// stays on the computer.
fn approvals(state: &AppState, task: &str) -> Value {
    let list: Vec<Value> = state
        .permissions
        .pending_for(task)
        .into_iter()
        .map(|(turn, interrupt, kind, payload)| {
            // Markdown: the app renders a plan as written and a tool call as a JSON block.
            let text = match payload["plan"].as_str() {
                Some(plan) if kind == "plan" => plan.to_string(),
                _ => format!(
                    "```json\n{}\n```",
                    serde_json::to_string_pretty(&payload).unwrap_or_default()
                ),
            };
            json!({
                "id": json!([turn, interrupt]).to_string(),
                "kind": kind,
                "title": if kind == "plan" { "Plan approval" } else { "Tool approval" },
                "text": text.chars().take(8000).collect::<String>(),
            })
        })
        .collect();
    Value::Array(list)
}

async fn respond_approval(state: &AppState, arguments: &Value) -> Result<Value, AppError> {
    let task = arguments["taskId"].as_str().unwrap_or_default();
    let approve = arguments["approve"]
        .as_bool()
        .ok_or_else(|| AppError::Tools("approve must be true or false".into()))?;
    let (turn, interrupt): (String, String) = arguments["id"]
        .as_str()
        .and_then(|id| serde_json::from_str(id).ok())
        .ok_or_else(|| AppError::Tools("That approval is no longer pending.".into()))?;
    // Only a decision this task is still waiting on, and only of the kind it asked for.
    let kind = state
        .permissions
        .pending_for(task)
        .into_iter()
        .find(|(t, i, _, _)| *t == turn && *i == interrupt)
        .map(|(_, _, kind, _)| kind)
        .ok_or_else(|| AppError::Tools("That approval is no longer pending.".into()))?;
    let reply = if kind == "plan" {
        crate::events::InterruptReply::Plan {
            approve,
            feedback: None,
        }
    } else {
        crate::events::InterruptReply::Tool { approve }
    };
    state.permissions.respond(&turn, &interrupt, reply).await?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_token_survives_and_a_renewal_replaces_it() {
        let file = std::env::temp_dir().join(format!("nc-{}", uuid::Uuid::new_v4()));
        let first = token(&file, false).unwrap();
        assert_eq!(first.len(), 64);
        assert_eq!(token(&file, false).unwrap(), first);
        assert_ne!(token(&file, true).unwrap(), first);
        let _ = std::fs::remove_file(file);
    }

    #[test]
    fn phones_reach_only_the_task_tools() {
        for name in ALLOWED {
            assert!(
                crate::tools::TOOLS.iter().any(|tool| tool.id == name),
                "{name}"
            );
        }
        assert!(!ALLOWED.contains(&"browser_type"));
    }
}
