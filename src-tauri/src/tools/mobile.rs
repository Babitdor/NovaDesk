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
//! them, so a phone never needs auto-approve. The window adds the task's open
//! ask_user questions (`questions`), which `answer_question` answers.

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
const ALLOWED: [&str; 10] = [
    "list_tasks",
    "read_task",
    "create_task",
    "send_message",
    "interrupt_task",
    "steer_task",
    "queue_message",
    "rename_task",
    "pin_task",
    "archive_task",
];
/// A task's modes (Plan, reply compression, team), read and set from the phone.
const MODE_CALLS: [&str; 3] = ["read_modes", "set_mode", "answer_question"];
/// What one reply to a phone may hold: the relay carries frames of at most
/// 256 KiB, and sealing (JSON, then base64) grows a reply by about 1.8 times.
const PHONE_BYTES: usize = 120_000;
const PHONE_TEXT: usize = 16_000;
const PHONE_OUTPUT: usize = 4_000;
const PHONE_INPUT: usize = 2_000;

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
/// Client ids of sends already taken, so a phone that timed out and tries again
/// does not send its prompt twice. Newest last.
static TAKEN: Mutex<Vec<String>> = Mutex::new(Vec::new());
const TAKEN_KEPT: usize = 64;

/// `Some(key)` for a send that is new, `None` for one without an id; a repeat is reported by `Err`.
fn claim(call: &Value) -> Result<Option<String>, ()> {
    let params = &call["params"];
    let (Some(name @ ("send_message" | "bot_send")), Some(client)) = (
        params["name"].as_str(),
        params["arguments"]["clientId"]
            .as_str()
            .filter(|c| !c.is_empty() && c.len() <= 64),
    ) else {
        return Ok(None);
    };
    let key = format!("{name}:{client}");
    let mut taken = TAKEN.lock().expect("taken sends");
    if taken.contains(&key) {
        return Err(());
    }
    if taken.len() >= TAKEN_KEPT {
        taken.remove(0);
    }
    taken.push(key.clone());
    Ok(Some(key))
}

/// One JSON-RPC call from a paired phone.
pub async fn call(call: &Value, app: &AppHandle, state: &AppState) -> Value {
    let key = match claim(call) {
        Ok(key) => key,
        Err(()) => {
            let id = call.get("id").cloned().unwrap_or(Value::Null);
            return result_body(
                id,
                tool_content(json!({ "started": false, "duplicate": true }), false),
            );
        }
    };
    let reply = reply(call, app, state).await;
    if let Some(key) = key.filter(|_| reply["result"]["isError"] == true) {
        // It did not go through: a retry is a real one.
        TAKEN.lock().expect("taken sends").retain(|k| *k != key);
    }
    reply
}

async fn reply(call: &Value, app: &AppHandle, state: &AppState) -> Value {
    let id = call.get("id").cloned().unwrap_or(Value::Null);
    match call["method"].as_str() {
        Some("initialize") => result_body(
            id,
            json!({
                "serverInfo": { "name": "nova-desktop", "version": env!("CARGO_PKG_VERSION") },
                // NovaConnect shows its Bots tab when `bots` is set (bots/phone.rs);
                // `inlineAudio`: a short recording may come inside the call that uses it;
                // `voiceStream`: the microphone may stream in while the person talks.
                "capabilities": { "bots": 1, "inlineAudio": 1, "voiceStream": 1 },
            }),
        ),
        Some("tools/call") => {
            let name = call["params"]["name"].as_str().unwrap_or_default();
            let arguments = match &call["params"]["arguments"] {
                Value::Object(_) => call["params"]["arguments"].clone(),
                Value::Null => json!({}),
                _ => return error_body(id, -32602, "arguments must be an object"),
            };
            if name == "list_commands" {
                return result_body(
                    id,
                    tool_content(json!({ "commands": phone_commands() }), false),
                );
            }
            if name == "read_usage" {
                let body =
                    match tokio::task::spawn_blocking(crate::commands::usage::for_phone).await {
                        Ok(value) => tool_content(value, false),
                        Err(err) => tool_content(json!(err.to_string()), true),
                    };
                return result_body(id, body);
            }
            if name == "read_image" {
                let body = match phone_image(app, state, &arguments).await {
                    Ok(value) => tool_content(value, false),
                    Err(err) => tool_content(json!(err.to_string()), true),
                };
                return result_body(id, body);
            }
            if name == "respond_approval" {
                let body = match respond_approval(state, &arguments).await {
                    Ok(value) => tool_content(value, false),
                    Err(err) => tool_content(json!(err.to_string()), true),
                };
                return result_body(id, body);
            }
            // The window owns these. They are not in TOOLS: an agent must never be able
            // to change its own modes (leaving Plan mode, say), only a paired phone.
            if MODE_CALLS.contains(&name) {
                let outcome = crate::tools::frontend::ask(app, &state.tools, name, arguments).await;
                let body = match outcome {
                    Ok(value) => tool_content(value, false),
                    Err(err) => tool_content(json!(err.to_string()), true),
                };
                return result_body(id, body);
            }
            if let Some(outcome) = crate::bots::phone::call(name, &arguments, app).await {
                let body = match outcome {
                    Ok(value) => tool_content(value, false),
                    Err(err) => tool_content(json!(err.to_string()), true),
                };
                return result_body(id, body);
            }
            if !ALLOWED.contains(&name) {
                return error_body(id, -32602, "that tool is not available to phones");
            }
            let task = arguments["taskId"].as_str().map(str::to_owned);
            let offset = arguments["offset"].as_u64().unwrap_or(0) as usize;
            let context =
                crate::tools::dispatch::CallContext::in_app(app.clone(), state.clone()).await;
            let outcome =
                crate::tools::dispatch::call(&context, &state.tools, name, arguments).await;
            let body = match outcome {
                Ok(mut value) => {
                    if name == "read_task" && value.is_object() {
                        let task = task.or_else(|| value["taskId"].as_str().map(str::to_owned));
                        let task = task.unwrap_or_default();
                        value["approvals"] = approvals(state, &task);
                        // ask_user questions live in the window; a window that cannot say has none.
                        value["questions"] = crate::tools::frontend::ask(
                            app,
                            &state.tools,
                            "phone_questions",
                            json!({ "taskId": task }),
                        )
                        .await
                        .unwrap_or_else(|_| json!([]));
                        fit_for_phone(&mut value, offset);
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

fn clip(value: &mut Value, key: &str, limit: usize) -> bool {
    match value.get(key).and_then(Value::as_str) {
        Some(text) if text.chars().count() > limit => {
            value[key] = json!(text.chars().take(limit).collect::<String>());
            true
        }
        _ => false,
    }
}

/// Keeps a transcript page within one relay frame: long tool output and text are
/// clipped (marked `truncated`), and when the page is still too large it ends
/// early, with `nextOffset` pointing at the first message left out. Only exact
/// for the detailed view, where every item is a message; the plain view only clips.
fn fit_for_phone(page: &mut Value, offset: usize) {
    let Some(messages) = page["messages"].as_array_mut() else {
        return;
    };
    for message in messages.iter_mut() {
        let cut = clip(message, "output", PHONE_OUTPUT)
            | clip(message, "input", PHONE_INPUT)
            | clip(message, "text", PHONE_TEXT);
        if cut {
            message["truncated"] = json!(true);
        }
    }
    let detailed = messages.first().is_some_and(|m| m.get("id").is_some());
    if !detailed {
        return;
    }
    let mut size = 0;
    let mut keep = messages.len();
    for (index, message) in messages.iter().enumerate() {
        size += message.to_string().len();
        if size > PHONE_BYTES && index > 0 {
            keep = index;
            break;
        }
    }
    if keep < messages.len() {
        messages.truncate(keep);
        page["nextOffset"] = json!(offset + keep);
    }
}

/// Nova's command list, synced from the CLI (`src/lib/nova-commands.json`).
const NOVA_COMMANDS: &str = include_str!("../../../src/lib/nova-commands.json");

/// The slash commands a phone can usefully send: NovaDesk's own that act on the
/// task (new, stop, compress), then Nova's chat commands. Commands that open
/// Desktop windows or Nova's terminal are left out: nobody is at the screen.
fn phone_commands() -> Vec<Value> {
    let mut commands = vec![
        json!({ "command": "new", "description": "Start a new task" }),
        json!({ "command": "stop", "description": "Stop the running turn" }),
        json!({ "command": "compress", "description": "Reply compression: caveman or ponytail, with a level, or off" }),
    ];
    let nova: Vec<Vec<String>> = serde_json::from_str(NOVA_COMMANDS).unwrap_or_default();
    for entry in nova {
        if let [name, _canonical, description, surface] = entry.as_slice() {
            let taken = commands.iter().any(|c| c["command"] == json!(name));
            if surface == "chat" && name != "?" && !taken {
                commands.push(json!({ "command": name, "description": description }));
            }
        }
    }
    commands
}

/// Tool and plan decisions a task is waiting on. Questions come from the window.
/// A preview of an image a task or bot read (see phone_image.rs for the rules).
/// The window checks a task's transcript; a bot's rows are on disk here.
async fn phone_image(
    app: &AppHandle,
    state: &AppState,
    arguments: &Value,
) -> Result<Value, AppError> {
    use super::phone_image::{inline_image, mentions, parse, piece, resolve, Owner, Source};
    let image = arguments["id"].as_str().unwrap_or_default();
    let offset = arguments["offset"].as_u64().unwrap_or(0) as usize;
    let refused = || AppError::Agent("That image is not one this chat read".into());
    let (owner, path) = parse(image).ok_or_else(refused)?;
    let full = match owner {
        Owner::Task(task) => {
            let answer = crate::tools::frontend::ask(
                app,
                &state.tools,
                "phone_image_path",
                json!({ "taskId": task, "path": path }),
            )
            .await?;
            let workspace = answer["workspace"].as_str().map(Path::new);
            Source::File(resolve(path, workspace))
        }
        Owner::Bot(bot) => {
            let bots = state.bots.clone();
            if !bots.ready() {
                return Err(AppError::Agent("Bots are still starting".into()));
            }
            let record = bots.store().bot(bot).ok_or_else(refused)?;
            let rows = bots.store().rows(bot, record.generation);
            if let Some(call) = path.strip_prefix("call:") {
                // A screenshot the bot's tool returned inline (computer use).
                let bytes = rows.iter().find_map(|row| match row {
                    crate::bots::store::Entry::Event {
                        event:
                            crate::events::AgentEvent::ToolResult {
                                call_id, output, ..
                            },
                        ..
                    } if call_id == call => inline_image(output),
                    _ => None,
                });
                Source::Bytes(bytes.ok_or_else(refused)?)
            } else {
                if !mentions(&serde_json::to_string(&rows).unwrap_or_default(), path) {
                    return Err(refused());
                }
                Source::File(resolve(path, Some(&bots.store().library(bot))))
            }
        }
    };
    piece(image, full, offset).await
}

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
    fn a_repeated_send_is_taken_once() {
        let send = |client: &str| json!({ "params": { "name": "send_message", "arguments": { "clientId": client } } });
        assert!(matches!(claim(&send("abc-1")), Ok(Some(_))));
        assert!(
            claim(&send("abc-1")).is_err(),
            "the same attempt again is dropped"
        );
        assert!(matches!(claim(&send("abc-2")), Ok(Some(_))));
        let plain = json!({ "params": { "name": "send_message", "arguments": {} } });
        assert!(matches!(claim(&plain), Ok(None)), "no id: always sent");
        let other =
            json!({ "params": { "name": "read_task", "arguments": { "clientId": "abc-1" } } });
        assert!(
            matches!(claim(&other), Ok(None)),
            "only sends are deduplicated"
        );
    }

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
    fn a_page_for_the_phone_fits_one_relay_frame() {
        let long = "x".repeat(50_000);
        let messages: Vec<Value> = (0..40)
            .map(|n| json!({ "id": format!("i{n}"), "role": "tool", "label": "run", "input": long, "output": long }))
            .collect();
        let mut page = json!({ "nextOffset": null, "messages": messages });
        fit_for_phone(&mut page, 80);
        let kept = page["messages"].as_array().unwrap();
        assert!(kept.len() < 40 && !kept.is_empty());
        assert!(page.to_string().len() < PHONE_BYTES + 10_000);
        assert_eq!(page["nextOffset"], json!(80 + kept.len()));
        assert_eq!(kept[0]["output"].as_str().unwrap().len(), PHONE_OUTPUT);
        assert_eq!(kept[0]["truncated"], json!(true));

        // The plain view (no ids) is only clipped, never re-paged.
        let mut plain =
            json!({ "nextOffset": null, "messages": [{ "role": "assistant", "text": long }] });
        fit_for_phone(&mut plain, 0);
        assert_eq!(plain["nextOffset"], Value::Null);
        assert_eq!(
            plain["messages"][0]["text"].as_str().unwrap().len(),
            PHONE_TEXT
        );
    }

    #[test]
    fn phones_get_desktop_and_nova_chat_commands() {
        let commands = phone_commands();
        let names: Vec<&str> = commands
            .iter()
            .filter_map(|c| c["command"].as_str())
            .collect();
        assert_eq!(&names[..3], ["new", "stop", "compress"]);
        assert!(names.len() > 10, "Nova's chat commands follow");
        assert!(!names.contains(&"settings") && !names.contains(&"terminal"));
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
        // Agents call tools through TOOLS: the modes must not be reachable there.
        for name in MODE_CALLS {
            assert!(
                !crate::tools::TOOLS.iter().any(|tool| tool.id == name),
                "{name}"
            );
        }
    }
}
