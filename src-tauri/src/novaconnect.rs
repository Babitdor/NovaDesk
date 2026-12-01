//! NovaConnect: pair a phone or another computer with this desktop and follow
//! or nudge one linked task from it.
//!
//! Off by default. When the user switches it on, a small HTTP listener binds on
//! the local network (no TLS: this is a same-LAN convenience, and the Settings
//! copy says so). A device pairs by opening the listener's address in a
//! browser and entering a six-digit code that the desktop shows for five
//! minutes; it gets a bearer token back and keeps it in that browser. Forgetting
//! a device in Settings revokes the token at once.
//!
//! What a paired device can do is deliberately narrow, because the listener is
//! reachable by anything on the network:
//!
//! - read the status of the one task the user linked from the composer,
//! - send a message to that task (the page decides whether it starts a turn,
//!   steers the running one or waits in the queue, exactly as the composer
//!   would),
//! - ask the running turn to stop.
//!
//! It cannot pick a task, read other transcripts, change settings or touch
//! files. Every request is authenticated except the pairing call, which is
//! rate limited: five wrong codes cancel the pairing window.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, EventTarget};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

use crate::error::AppError;
use crate::tools::server::{constant_time_eq, read_request};

pub const DEFAULT_PORT: u16 = 47_820;
const PAIRING_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_FAILURES: u8 = 5;
const MAX_DEVICES: usize = 8;
const MAX_MESSAGE: usize = 8_000;
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const FILE: &str = "novaconnect.json";

/// Events the main window listens for.
pub const CHANGED: &str = "novaconnect:changed";
pub const MESSAGE: &str = "novaconnect:message";
pub const STOP: &str = "novaconnect:stop";

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: String,
    name: String,
    token: String,
    paired_at: u64,
    #[serde(default)]
    last_seen: Option<u64>,
}

/// A device as the window sees it: never the token.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    pub id: String,
    pub name: String,
    pub paired_at: u64,
    pub last_seen: Option<u64>,
    /// Seen in the last two minutes.
    pub online: bool,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    devices: Vec<Device>,
}

struct Pairing {
    code: String,
    expires: Instant,
    expires_at: u64,
    failures: u8,
}

struct Running {
    port: u16,
    cancel: CancellationToken,
}

#[derive(Default)]
struct Inner {
    loaded: bool,
    file: Option<PathBuf>,
    saved: Saved,
    running: Option<Running>,
    pairing: Option<Pairing>,
    /// The linked task as the window last published it.
    snapshot: Value,
    error: Option<String>,
}

#[derive(Clone, Default)]
pub struct NovaConnect {
    inner: Arc<Mutex<Inner>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub enabled: bool,
    pub listening: bool,
    pub port: Option<u16>,
    /// `http://<lan ip>:<port>` addresses a device can open.
    pub addresses: Vec<String>,
    pub pairing_code: Option<String>,
    /// Unix seconds.
    pub pairing_expires_at: Option<u64>,
    pub devices: Vec<DeviceView>,
    pub linked_task: Option<String>,
    pub error: Option<String>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn secret() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn pairing_code() -> String {
    let bytes = uuid::Uuid::new_v4().into_bytes();
    let value = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % 1_000_000;
    format!("{value:06}")
}

/// The address this machine uses to reach the network. A UDP "connect" sends
/// nothing; it only asks the OS which interface would route there.
fn lan_ip() -> Option<std::net::IpAddr> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_unspecified() && !ip.is_loopback()).then_some(ip)
}

impl NovaConnect {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().expect("novaconnect mutex poisoned")
    }

    /// Loads the saved devices once, from the app data folder.
    fn load(&self, data_dir: &Path) {
        let mut inner = self.lock();
        if inner.loaded {
            return;
        }
        let file = data_dir.join(FILE);
        inner.saved = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        inner.file = Some(file);
        inner.loaded = true;
    }

    fn persist(inner: &Inner) {
        let Some(file) = &inner.file else { return };
        if let Some(parent) = file.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(bytes) = serde_json::to_vec_pretty(&inner.saved) {
            let temp = file.with_extension("json.tmp");
            if std::fs::write(&temp, bytes).is_ok() {
                let _ = std::fs::rename(&temp, file);
            }
        }
    }

    pub fn status(&self) -> Status {
        let mut inner = self.lock();
        if inner
            .pairing
            .as_ref()
            .is_some_and(|p| p.expires <= Instant::now())
        {
            inner.pairing = None;
        }
        let port = inner.running.as_ref().map(|r| r.port);
        let current = now();
        Status {
            enabled: inner.saved.enabled,
            listening: inner.running.is_some(),
            port: port.or(inner.saved.port),
            addresses: port
                .map(|port| {
                    lan_ip()
                        .map(|ip| match ip {
                            std::net::IpAddr::V6(ip) => format!("http://[{ip}]:{port}"),
                            ip => format!("http://{ip}:{port}"),
                        })
                        .into_iter()
                        .collect()
                })
                .unwrap_or_default(),
            pairing_code: inner.pairing.as_ref().map(|p| p.code.clone()),
            pairing_expires_at: inner.pairing.as_ref().map(|p| p.expires_at),
            devices: inner
                .saved
                .devices
                .iter()
                .map(|d| DeviceView {
                    id: d.id.clone(),
                    name: d.name.clone(),
                    paired_at: d.paired_at,
                    last_seen: d.last_seen,
                    online: d
                        .last_seen
                        .is_some_and(|seen| current.saturating_sub(seen) < 120),
                })
                .collect(),
            linked_task: inner.snapshot["taskId"].as_str().map(str::to_string),
            error: inner.error.clone(),
        }
    }

    pub fn start_pairing(&self) -> Result<Status, AppError> {
        {
            let mut inner = self.lock();
            if inner.running.is_none() {
                return Err(AppError::Agent(
                    "Turn NovaConnect on before pairing a device".into(),
                ));
            }
            if inner.saved.devices.len() >= MAX_DEVICES {
                return Err(AppError::Agent(format!(
                    "At most {MAX_DEVICES} devices can be paired; forget one first"
                )));
            }
            inner.pairing = Some(Pairing {
                code: pairing_code(),
                expires: Instant::now() + PAIRING_TTL,
                expires_at: now() + PAIRING_TTL.as_secs(),
                failures: 0,
            });
        }
        Ok(self.status())
    }

    pub fn cancel_pairing(&self) {
        self.lock().pairing = None;
    }

    pub fn forget(&self, id: &str) -> bool {
        let mut inner = self.lock();
        let before = inner.saved.devices.len();
        inner.saved.devices.retain(|d| d.id != id);
        let removed = inner.saved.devices.len() != before;
        if removed {
            Self::persist(&inner);
        }
        removed
    }

    pub fn publish(&self, snapshot: Value) {
        self.lock().snapshot = snapshot;
    }

    fn pair(&self, code: &str, name: &str) -> Result<(String, String), (u16, &'static str)> {
        let mut inner = self.lock();
        let Some(pairing) = inner.pairing.as_mut() else {
            return Err((
                403,
                "No pairing is open. Choose Pair a device on the desktop.",
            ));
        };
        if pairing.expires <= Instant::now() {
            inner.pairing = None;
            return Err((403, "The pairing code expired. Start pairing again."));
        }
        if !constant_time_eq(code.trim().as_bytes(), pairing.code.as_bytes()) {
            pairing.failures += 1;
            if pairing.failures >= MAX_FAILURES {
                inner.pairing = None;
                return Err((403, "Too many wrong codes. Start pairing again."));
            }
            return Err((401, "That code is not right."));
        }
        inner.pairing = None;
        let name: String = name
            .chars()
            .filter(|c| !c.is_control())
            .take(60)
            .collect::<String>()
            .trim()
            .to_string();
        let device = Device {
            id: uuid::Uuid::new_v4().to_string(),
            name: if name.is_empty() {
                "Paired device".into()
            } else {
                name
            },
            token: secret(),
            paired_at: now(),
            last_seen: Some(now()),
        };
        let reply = (device.id.clone(), device.token.clone());
        inner.saved.devices.push(device);
        Self::persist(&inner);
        Ok(reply)
    }

    /// The device a bearer token belongs to, marking it seen. Returns whether
    /// the window should hear about it (first sighting in a while).
    fn authenticate(&self, token: &str) -> Option<(String, String, bool)> {
        if token.is_empty() {
            return None;
        }
        let mut inner = self.lock();
        let current = now();
        let device = inner
            .saved
            .devices
            .iter_mut()
            .find(|d| constant_time_eq(d.token.as_bytes(), token.as_bytes()))?;
        let fresh = device
            .last_seen
            .is_none_or(|seen| current.saturating_sub(seen) >= 60);
        device.last_seen = Some(current);
        let found = (device.id.clone(), device.name.clone(), fresh);
        if fresh {
            Self::persist(&inner);
        }
        Some(found)
    }

    fn snapshot(&self) -> Value {
        self.lock().snapshot.clone()
    }

    /// Turns the listener on or off and remembers the choice.
    pub async fn set_enabled(
        &self,
        app: &AppHandle,
        data_dir: &Path,
        enabled: bool,
        port: Option<u16>,
    ) -> Result<Status, AppError> {
        self.load(data_dir);
        {
            let mut inner = self.lock();
            if let Some(running) = inner.running.take() {
                running.cancel.cancel();
            }
            inner.pairing = None;
            inner.error = None;
            inner.saved.enabled = enabled;
            if let Some(port) = port.filter(|p| *p >= 1024) {
                inner.saved.port = Some(port);
            }
            Self::persist(&inner);
        }
        if enabled {
            self.listen(app).await?;
        }
        Ok(self.status())
    }

    /// Restores the saved choice at startup. Failures are kept for the pane.
    pub async fn restore(&self, app: &AppHandle, data_dir: &Path) {
        self.load(data_dir);
        if self.lock().saved.enabled {
            let _ = self.listen(app).await;
        }
    }

    async fn listen(&self, app: &AppHandle) -> Result<(), AppError> {
        let wanted = self.lock().saved.port.unwrap_or(DEFAULT_PORT);
        let listener = match TcpListener::bind(("0.0.0.0", wanted)).await {
            Ok(listener) => listener,
            Err(err) => {
                let message = format!("Port {wanted} is unavailable: {err}");
                self.lock().error = Some(message.clone());
                return Err(AppError::Agent(message));
            }
        };
        let port = listener
            .local_addr()
            .map_err(|err| AppError::Agent(err.to_string()))?
            .port();
        let cancel = CancellationToken::new();
        self.lock().running = Some(Running {
            port,
            cancel: cancel.clone(),
        });
        let this = self.clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break };
                        let this = this.clone();
                        let app = app.clone();
                        tokio::spawn(async move {
                            let _ = this.handle(stream, &app).await;
                        });
                    }
                }
            }
        });
        Ok(())
    }

    async fn handle(&self, mut stream: TcpStream, app: &AppHandle) -> std::io::Result<()> {
        let request = match tokio::time::timeout(READ_TIMEOUT, read_request(&mut stream)).await {
            Ok(Ok(request)) => request,
            _ => return respond(&mut stream, 400, json!({ "error": "bad request" })).await,
        };
        // A page on some other site must not drive this through the user's
        // browser: only the page this listener served may call it.
        if let (Some(origin), Some(host)) = (request.header("origin"), request.header("host")) {
            if origin != format!("http://{host}") {
                return respond(&mut stream, 403, json!({ "error": "cross-origin request" })).await;
            }
        }
        let path = request.path.split('?').next().unwrap_or_default();
        if request.method == "GET" && path == "/" {
            return respond_html(&mut stream, PAGE).await;
        }
        let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
        if request.method == "POST" && path == "/api/pair" {
            let code = body["code"].as_str().unwrap_or_default();
            let name = body["name"].as_str().unwrap_or_default();
            return match self.pair(code, name) {
                Ok((id, token)) => {
                    let _ = app.emit_to(EventTarget::webview("main"), CHANGED, json!({}));
                    respond(&mut stream, 200, json!({ "deviceId": id, "token": token })).await
                }
                Err((status, message)) => {
                    respond(&mut stream, status, json!({ "error": message })).await
                }
            };
        }
        let token = request
            .header("authorization")
            .and_then(|value| value.strip_prefix("Bearer "))
            .unwrap_or_default();
        let Some((device_id, device_name, fresh)) = self.authenticate(token) else {
            return respond(
                &mut stream,
                401,
                json!({ "error": "This device is not paired." }),
            )
            .await;
        };
        if fresh {
            let _ = app.emit_to(EventTarget::webview("main"), CHANGED, json!({}));
        }
        match (request.method.as_str(), path) {
            ("GET", "/api/status") => {
                respond(
                    &mut stream,
                    200,
                    json!({ "device": device_name, "task": self.snapshot() }),
                )
                .await
            }
            ("POST", "/api/message") => {
                let text = body["text"].as_str().unwrap_or_default().trim();
                if text.is_empty() || text.len() > MAX_MESSAGE {
                    return respond(
                        &mut stream,
                        400,
                        json!({ "error": format!("Send 1 to {MAX_MESSAGE} bytes of text.") }),
                    )
                    .await;
                }
                if self.snapshot()["taskId"].as_str().is_none() {
                    return respond(
                        &mut stream,
                        409,
                        json!({ "error": "No task is linked. Turn NovaConnect on in a task's composer." }),
                    )
                    .await;
                }
                let sent = app.emit_to(
                    EventTarget::webview("main"),
                    MESSAGE,
                    json!({ "deviceId": device_id, "deviceName": device_name, "text": text }),
                );
                match sent {
                    Ok(()) => respond(&mut stream, 202, json!({ "accepted": true })).await,
                    Err(_) => {
                        respond(
                            &mut stream,
                            503,
                            json!({ "error": "The desktop window is closed." }),
                        )
                        .await
                    }
                }
            }
            ("POST", "/api/stop") => {
                let _ = app.emit_to(
                    EventTarget::webview("main"),
                    STOP,
                    json!({ "deviceId": device_id, "deviceName": device_name }),
                );
                respond(&mut stream, 202, json!({ "accepted": true })).await
            }
            ("POST", "/api/unpair") => {
                self.forget(&device_id);
                let _ = app.emit_to(EventTarget::webview("main"), CHANGED, json!({}));
                respond(&mut stream, 200, json!({ "unpaired": true })).await
            }
            _ => respond(&mut stream, 404, json!({ "error": "not found" })).await,
        }
    }
}

async fn write(
    stream: &mut TcpStream,
    status: u16,
    kind: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        _ => "Service Unavailable",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.flush().await
}

async fn respond(stream: &mut TcpStream, status: u16, body: Value) -> std::io::Result<()> {
    write(
        stream,
        status,
        "application/json",
        body.to_string().as_bytes(),
    )
    .await
}

async fn respond_html(stream: &mut TcpStream, page: &str) -> std::io::Result<()> {
    write(stream, 200, "text/html; charset=utf-8", page.as_bytes()).await
}

/// The remote page a paired device opens. Self-contained: no external assets,
/// the token stays in that browser's localStorage, and text is only ever set
/// with textContent.
const PAGE: &str = include_str!("novaconnect.html");

#[cfg(test)]
mod tests {
    use super::*;

    fn connect() -> NovaConnect {
        let connect = NovaConnect::default();
        connect.lock().running = Some(Running {
            port: 1,
            cancel: CancellationToken::new(),
        });
        connect
    }

    #[test]
    fn pairing_codes_are_six_digits() {
        for _ in 0..50 {
            let code = pairing_code();
            assert_eq!(code.len(), 6);
            assert!(code.chars().all(|c| c.is_ascii_digit()));
        }
    }

    #[test]
    fn pairing_needs_an_open_window_and_the_right_code() {
        let connect = connect();
        assert!(connect.pair("123456", "Phone").is_err());
        let code = connect.start_pairing().unwrap().pairing_code.unwrap();
        assert_eq!(connect.pair("000000x", "Phone").unwrap_err().0, 401);
        let (id, token) = connect.pair(&code, "Phone").unwrap();
        assert!(
            connect.status().pairing_code.is_none(),
            "a code is single use"
        );
        let (seen, name, _) = connect.authenticate(&token).unwrap();
        assert_eq!((seen.as_str(), name.as_str()), (id.as_str(), "Phone"));
        assert!(connect.authenticate("wrong").is_none());
        assert!(connect.forget(&id));
        assert!(
            connect.authenticate(&token).is_none(),
            "forgetting revokes the token"
        );
    }

    #[test]
    fn five_wrong_codes_close_the_pairing_window() {
        let connect = connect();
        let code = connect.start_pairing().unwrap().pairing_code.unwrap();
        for _ in 0..MAX_FAILURES {
            let _ = connect.pair("nope", "x");
        }
        assert!(connect.pair(&code, "x").is_err());
    }

    #[test]
    fn pairing_is_refused_while_switched_off() {
        assert!(NovaConnect::default().start_pairing().is_err());
    }

    #[test]
    fn the_status_never_carries_tokens() {
        let connect = connect();
        let code = connect.start_pairing().unwrap().pairing_code.unwrap();
        let (_, token) = connect.pair(&code, "Tablet").unwrap();
        let status = serde_json::to_string(&connect.status()).unwrap();
        assert!(!status.contains(&token));
        assert!(status.contains("Tablet"));
    }
}
