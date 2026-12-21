//! NovaConnect over the relay: phones reach NovaDesk from any network, and
//! nothing listens on this computer.
//!
//! NovaDesk keeps one outbound WebSocket to a NovaConnect relay (a Cloudflare
//! Worker the user deploys; see the NovaConnect repository's docs/relay.md).
//! The relay forwards opaque frames between this computer and its paired
//! phones; it never sees content and stores no messages. The construction is
//! the one NovaCode (relay_host.py) and the app (src/lib/crypto.ts) use, and
//! the tests below check the same vectors:
//!
//! * Identity: a room id, a relay secret and an X25519 key, in the app data
//!   directory (`novaconnect-relay.json`).
//! * Pairing: the QR code carries a one-time 256-bit secret (five minutes,
//!   single use). The phone's request is sealed under HKDF(X25519, secret), and
//!   a native dialog shows the six-digit code the phone shows before anything
//!   is allowed.
//! * Sessions: ChaCha20-Poly1305 under HKDF-SHA256(X25519) bound to the room,
//!   the device and the direction, with a timestamp and id against replays.
//! * Revocation: forgetting a phone deletes its key here and its token at the
//!   relay; a phone the relay knows but this computer does not is revoked.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chacha20poly1305::aead::rand_core::RngCore;
use chacha20poly1305::aead::{Aead, KeyInit, OsRng, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use futures_util::{SinkExt, StreamExt};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use x25519_dalek::{PublicKey, StaticSecret};

use crate::error::AppError;

const OFFER_TTL: Duration = Duration::from_secs(300);
const CONFIRM_TTL: Duration = Duration::from_secs(115);
const PING_EVERY: Duration = Duration::from_secs(25);
const SILENCE: Duration = Duration::from_secs(60);
const WINDOW_MS: i64 = 300_000;
pub const APP: &str = "nova-desktop";
pub const STATE_FILE: &str = "novaconnect-relay.json";

// -- crypto --------------------------------------------------------------------------

pub fn b64e(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn b64d(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text).ok()
}

fn key32(text: &str) -> Option<[u8; 32]> {
    b64d(text).and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
}

fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    OsRng.fill_bytes(&mut bytes);
    bytes
}

fn derive(ikm: &[u8], salt: &[u8], info: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    Hkdf::<Sha256>::new(Some(salt), ikm)
        .expand(info.as_bytes(), &mut out)
        .expect("32 bytes is a valid HKDF-SHA256 length");
    out
}

pub fn session_key(shared: &[u8], host: &str, device: &str) -> [u8; 32] {
    derive(
        shared,
        format!("novaconnect/v1|{host}|{device}").as_bytes(),
        "session",
    )
}

/// The pairing key and the six-digit code both screens show.
pub fn pair_material(shared: &[u8], secret: &[u8], host: &str, device: &str) -> ([u8; 32], String) {
    let key = derive(
        shared,
        secret,
        &format!("novaconnect/v1 pair|{host}|{device}"),
    );
    let bytes = derive(
        shared,
        secret,
        &format!("novaconnect/v1 code|{host}|{device}"),
    );
    let code = format!(
        "{:06}",
        u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % 1_000_000
    );
    (key, format!("{} {}", &code[..3], &code[3..]))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn seal(key: &[u8; 32], direction: &str, body: Value) -> String {
    let nonce = random::<12>();
    let envelope = json!({ "ts": now_ms(), "id": b64e(&random::<8>()), "body": body }).to_string();
    let sealed = ChaCha20Poly1305::new(Key::from_slice(key))
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: envelope.as_bytes(),
                aad: direction.as_bytes(),
            },
        )
        .expect("ChaCha20-Poly1305 encryption does not fail");
    let mut out = nonce.to_vec();
    out.extend(sealed);
    b64e(&out)
}

/// Envelope ids seen inside the freshness window.
#[derive(Default)]
pub struct Replay {
    seen: HashMap<String, i64>,
}

impl Replay {
    pub fn accept(&mut self, id: &str, ts: i64) -> bool {
        let now = now_ms();
        if (now - ts).abs() > WINDOW_MS || self.seen.contains_key(id) {
            return false;
        }
        if self.seen.len() > 4096 {
            self.seen.retain(|_, at| now - *at <= WINDOW_MS);
        }
        self.seen.insert(id.to_owned(), ts);
        true
    }
}

/// The body of a sealed envelope; None for anything forged, stale or replayed.
pub fn unseal(key: &[u8; 32], direction: &str, sealed: &str, replay: &mut Replay) -> Option<Value> {
    let raw = b64d(sealed)?;
    if raw.len() < 28 {
        return None;
    }
    let plain = ChaCha20Poly1305::new(Key::from_slice(key))
        .decrypt(
            Nonce::from_slice(&raw[..12]),
            Payload {
                msg: &raw[12..],
                aad: direction.as_bytes(),
            },
        )
        .ok()?;
    let envelope: Value = serde_json::from_slice(&plain).ok()?;
    let accepted = replay.accept(envelope["id"].as_str()?, envelope["ts"].as_i64()?);
    accepted.then(|| envelope["body"].clone())
}

fn valid_id(text: &str) -> bool {
    text.len() == 22
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn valid_secret(text: &str) -> bool {
    text.len() == 43
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn percent(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// The relay's https:// address (http:// only for a local test relay).
pub fn http_url(relay: &str) -> Result<String, AppError> {
    let mut relay = relay.trim().trim_end_matches('/').to_string();
    if let Some(rest) = relay.strip_prefix("wss://") {
        relay = format!("https://{rest}");
    } else if let Some(rest) = relay.strip_prefix("ws://") {
        relay = format!("http://{rest}");
    } else if !relay.contains("://") {
        relay = format!("https://{relay}");
    }
    let host = relay
        .split("://")
        .nth(1)
        .unwrap_or_default()
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let name = host.rsplit_once(':').map_or(host, |(name, _)| name);
    let local = matches!(name, "localhost" | "127.0.0.1" | "[::1]");
    let ok = !name.is_empty()
        && (relay.starts_with("https://") || (relay.starts_with("http://") && local));
    if !ok {
        return Err(AppError::Tools(
            "The relay must be an https:// address.".into(),
        ));
    }
    Ok(relay)
}

// -- identity ------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone)]
pub struct Device {
    pub name: String,
    pub platform: String,
    pub key: String,
    pub added: u64,
    /// Where this phone wants notifications, once it asked (push_register).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push: Option<Push>,
}

/// An Expo push token, and the phone's own id for this computer, echoed back
/// so a tapped notification opens the right one.
#[derive(Serialize, Deserialize, Clone)]
pub struct Push {
    pub token: String,
    pub computer: String,
}

const EXPO_PUSH: &str = "https://exp.host/--/api/v2/push/send";

fn push_token(token: &str) -> bool {
    token
        .strip_prefix("ExponentPushToken[")
        .and_then(|rest| rest.strip_suffix(']'))
        .is_some_and(|inner| {
            (8..=200).contains(&inner.len())
                && inner
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        })
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub host_id: String,
    pub secret: String,
    pub key: String,
    #[serde(default)]
    pub devices: BTreeMap<String, Device>,
    #[serde(default)]
    pub relay: Option<String>,
}

/// This computer's identity and paired phones, made on first use.
pub fn load_state(path: &Path) -> Result<State, AppError> {
    if let Some(state) = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<State>(&bytes).ok())
        .filter(|s| valid_id(&s.host_id) && valid_secret(&s.secret) && key32(&s.key).is_some())
    {
        return Ok(state);
    }
    let state = State {
        host_id: b64e(&random::<16>()),
        secret: b64e(&random::<32>()),
        key: b64e(&random::<32>()),
        devices: BTreeMap::new(),
        relay: None,
    };
    save_state(path, &state)?;
    Ok(state)
}

pub fn save_state(path: &Path, state: &State) -> Result<(), AppError> {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let temp = path.with_extension("tmp");
    let body = serde_json::to_vec_pretty(state).map_err(|err| AppError::Tools(err.to_string()))?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let io = |err: std::io::Error| {
        AppError::Tools(format!("Could not save NovaConnect's identity: {err}"))
    };
    std::io::Write::write_all(&mut options.open(&temp).map_err(io)?, &body).map_err(io)?;
    std::fs::rename(&temp, path).map_err(io)
}

// -- the host ------------------------------------------------------------------------

type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
/// Answers one JSON-RPC call from a paired phone.
pub type Call = Arc<dyn Fn(Value) -> BoxFuture<Value> + Send + Sync>;
/// Asks this computer's user whether to pair (name, platform, code).
pub type Ask = Arc<dyn Fn(String, String, String) -> BoxFuture<bool> + Send + Sync>;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStatus {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub online: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub relay: Option<String>,
    pub running: bool,
    pub connected: bool,
    pub error: Option<String>,
    pub devices: Vec<DeviceStatus>,
}

pub struct Host {
    pub relay: String,
    name: String,
    path: PathBuf,
    private: StaticSecret,
    data: Mutex<State>,
    offer: Mutex<Option<([u8; 32], Instant)>>,
    online: Mutex<HashMap<String, bool>>,
    keys: Mutex<HashMap<String, [u8; 32]>>,
    replay: Mutex<Replay>,
    out: Mutex<Option<mpsc::UnboundedSender<String>>>,
    connected: AtomicBool,
    stopped: AtomicBool,
    error: Mutex<Option<String>>,
    call: Call,
    ask: Ask,
}

impl Host {
    pub fn new(
        relay: &str,
        path: PathBuf,
        name: String,
        call: Call,
        ask: Ask,
    ) -> Result<Arc<Self>, AppError> {
        let relay = http_url(relay)?;
        let mut data = load_state(&path)?;
        data.relay = Some(relay.clone());
        save_state(&path, &data)?;
        let private = StaticSecret::from(key32(&data.key).expect("validated by load_state"));
        Ok(Arc::new(Self {
            relay,
            name,
            path,
            private,
            data: Mutex::new(data),
            offer: Mutex::new(None),
            online: Mutex::new(HashMap::new()),
            keys: Mutex::new(HashMap::new()),
            replay: Mutex::new(Replay::default()),
            out: Mutex::new(None),
            connected: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
            error: Mutex::new(None),
            call,
            ask,
        }))
    }

    pub fn host_id(&self) -> String {
        self.data.lock().expect("relay state").host_id.clone()
    }

    pub fn public_key(&self) -> String {
        b64e(PublicKey::from(&self.private).as_bytes())
    }

    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::SeqCst)
    }

    pub fn error(&self) -> Option<String> {
        self.error.lock().expect("relay error").clone()
    }

    /// A fresh single-use pairing link; an earlier unused one stops working.
    pub fn pairing_link(&self) -> String {
        let secret = random::<32>();
        *self.offer.lock().expect("relay offer") = Some((secret, Instant::now()));
        format!(
            "novaconnect://pair?v=1&r={}&h={}&k={}&s={}&n={}",
            percent(&self.relay),
            self.host_id(),
            self.public_key(),
            b64e(&secret),
            percent(&self.name)
        )
    }

    pub fn status(&self) -> Status {
        let online = self.online.lock().expect("relay presence").clone();
        let devices = self
            .data
            .lock()
            .expect("relay state")
            .devices
            .iter()
            .map(|(id, device)| DeviceStatus {
                id: id.clone(),
                name: device.name.clone(),
                platform: device.platform.clone(),
                online: online.get(id).copied().unwrap_or(false),
            })
            .collect();
        Status {
            relay: Some(self.relay.clone()),
            running: !self.stopped.load(Ordering::SeqCst),
            connected: self.is_connected(),
            error: self.error(),
            devices,
        }
    }

    /// Forgets a phone here and at the relay. True when it was paired.
    pub fn revoke(&self, device: &str) -> bool {
        let known = {
            let mut data = self.data.lock().expect("relay state");
            let known = data.devices.remove(device).is_some();
            if known {
                let _ = save_state(&self.path, &data);
            }
            known
        };
        self.keys.lock().expect("relay keys").remove(device);
        self.send(json!({ "t": "revoke", "device": device })); // when offline, done at the next hello
        known
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.out.lock().expect("relay out").take();
    }

    fn send(&self, frame: Value) {
        if let Some(out) = self.out.lock().expect("relay out").as_ref() {
            let _ = out.send(frame.to_string());
        }
    }

    /// Stays connected, reconnecting with backoff, until stopped or refused.
    pub async fn run(self: Arc<Self>) {
        let url = format!(
            "{}/v1/connect?host={}",
            self.relay.replacen("http", "ws", 1),
            self.host_id()
        );
        let mut backoff = 1.0f64;
        while !self.stopped.load(Ordering::SeqCst) {
            let started = Instant::now();
            let code = match tokio_tungstenite::connect_async(url.as_str()).await {
                Ok((ws, _)) => self.serve(ws).await,
                Err(err) => {
                    *self.error.lock().expect("relay error") =
                        Some(format!("Could not reach the relay: {err}"));
                    None
                }
            };
            self.connected.store(false, Ordering::SeqCst);
            self.online.lock().expect("relay presence").clear();
            let fatal = match code {
                Some(4001) => Some("The relay refused this computer's identity. Delete novaconnect-relay.json in NovaDesk's data folder to make a new one."),
                Some(4000) => Some("Another NovaDesk window took over NovaConnect."),
                _ => None,
            };
            if let Some(reason) = fatal {
                *self.error.lock().expect("relay error") = Some(reason.into());
                self.stopped.store(true, Ordering::SeqCst);
                return;
            }
            if self.stopped.load(Ordering::SeqCst) {
                return;
            }
            if started.elapsed() > Duration::from_secs(30) {
                backoff = 1.0;
            }
            let jitter = 0.75 + f64::from(OsRng.next_u32()) / f64::from(u32::MAX) / 2.0;
            tokio::time::sleep(Duration::from_secs_f64(backoff * jitter)).await;
            backoff = (backoff * 2.0).min(30.0);
        }
    }

    async fn serve(
        self: &Arc<Self>,
        ws: tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> Option<u16> {
        let (mut sink, mut stream) = ws.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let secret = self.data.lock().expect("relay state").secret.clone();
        let _ = tx.send(json!({ "t": "hello", "role": "host", "secret": secret }).to_string());
        *self.out.lock().expect("relay out") = Some(tx.clone());
        let writer = tokio::spawn(async move {
            while let Some(text) = rx.recv().await {
                if sink.send(Message::text(text)).await.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });
        let pinger = tokio::spawn(async move {
            loop {
                tokio::time::sleep(PING_EVERY).await;
                if tx.send("ping".into()).is_err() {
                    break;
                }
            }
        });
        let mut code = None;
        while !self.stopped.load(Ordering::SeqCst) {
            match tokio::time::timeout(SILENCE, stream.next()).await {
                Ok(Some(Ok(Message::Text(text)))) => {
                    if text.as_str() == "pong" {
                        continue;
                    }
                    if let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) {
                        self.dispatch(frame);
                    }
                }
                Ok(Some(Ok(Message::Close(frame)))) => {
                    code = frame.map(|frame| u16::from(frame.code));
                    break;
                }
                Ok(Some(Ok(_))) => {}
                _ => break, // silent too long, or the socket failed: reconnect
            }
        }
        pinger.abort();
        self.out.lock().expect("relay out").take();
        writer.abort();
        code
    }

    fn dispatch(self: &Arc<Self>, frame: Value) {
        match frame["t"].as_str() {
            Some("ready") => {
                self.connected.store(true, Ordering::SeqCst);
                *self.error.lock().expect("relay error") = None;
                self.presence(&frame["devices"]);
            }
            Some("presence") => self.presence(&frame["devices"]),
            Some("pair") => {
                let host = self.clone();
                tokio::spawn(async move { host.pair(frame).await });
            }
            Some("msg") => {
                let host = self.clone();
                tokio::spawn(async move { host.message(frame).await });
            }
            _ => {}
        }
    }

    fn presence(&self, devices: &Value) {
        let Some(list) = devices.as_array() else {
            return;
        };
        let online: HashMap<String, bool> = list
            .iter()
            .filter_map(|d| {
                Some((
                    d["id"].as_str()?.to_owned(),
                    d["online"].as_bool().unwrap_or(false),
                ))
            })
            .collect();
        let unknown: Vec<String> = {
            let data = self.data.lock().expect("relay state");
            online
                .keys()
                .filter(|id| !data.devices.contains_key(*id))
                .cloned()
                .collect()
        };
        *self.online.lock().expect("relay presence") = online;
        for id in unknown {
            self.send(json!({ "t": "revoke", "device": id })); // removed here while offline
        }
    }

    async fn pair(self: Arc<Self>, frame: Value) {
        let (Some(device), Some(key), Some(sealed)) = (
            frame["from"].as_str(),
            frame["key"].as_str(),
            frame["box"].as_str(),
        ) else {
            return;
        };
        if !valid_id(device) {
            return;
        }
        let refuse = |error: &str, pair_key: Option<&[u8; 32]>| {
            let mut reply = json!({ "t": "pair-result", "to": device });
            match pair_key {
                Some(pair_key) => {
                    reply["box"] = json!(seal(
                        pair_key,
                        "pair-h2d",
                        json!({ "ok": false, "error": error })
                    ))
                }
                None => reply["error"] = json!(error),
            }
            self.send(reply);
        };
        let offer = *self.offer.lock().expect("relay offer");
        let Some((secret, _)) = offer.filter(|(_, made)| made.elapsed() < OFFER_TTL) else {
            return refuse(
                "This pairing code has expired. Make a new one on the computer.",
                None,
            );
        };
        let Some(theirs) = key32(key) else {
            return refuse("This pairing code is not valid.", None);
        };
        let shared = self.private.diffie_hellman(&PublicKey::from(theirs));
        let (pair_key, code) = pair_material(shared.as_bytes(), &secret, &self.host_id(), device);
        let Some(body) = unseal(
            &pair_key,
            "pair-d2h",
            sealed,
            &mut self.replay.lock().expect("relay replay"),
        ) else {
            // Without the secret nobody can make a valid request, so a bad one does not spend the code.
            return refuse("This pairing code is not valid.", None);
        };
        {
            let mut offer = self.offer.lock().expect("relay offer");
            if offer.map(|(current, _)| current) != Some(secret) {
                drop(offer);
                return refuse("This pairing code was already used.", Some(&pair_key));
            }
            *offer = None; // single use, whatever the answer
        }
        let (Some(name), Some(platform), Some(token)) = (
            body["name"].as_str(),
            body["platform"].as_str(),
            body["token"].as_str(),
        ) else {
            return refuse("The phone sent an incomplete request.", Some(&pair_key));
        };
        if !valid_secret(token) {
            return refuse("The phone sent an incomplete request.", Some(&pair_key));
        }
        let name: String = name.trim().chars().take(64).collect();
        let name = if name.is_empty() {
            "Phone".to_string()
        } else {
            name
        };
        let platform: String = platform.trim().chars().take(16).collect();
        let allowed = matches!(
            tokio::time::timeout(
                CONFIRM_TTL,
                (self.ask)(name.clone(), platform.clone(), code)
            )
            .await,
            Ok(true)
        );
        if !allowed {
            return refuse("Pairing was not allowed on the computer.", Some(&pair_key));
        }
        {
            let mut data = self.data.lock().expect("relay state");
            let added = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            data.devices.insert(
                device.to_owned(),
                Device {
                    name,
                    platform,
                    key: key.to_owned(),
                    added,
                    push: None,
                },
            );
            let _ = save_state(&self.path, &data);
        }
        self.keys.lock().expect("relay keys").remove(device);
        self.send(json!({ "t": "allow", "device": device, "hash": hex(&Sha256::digest(token.as_bytes())) }));
        let answer = json!({ "ok": true, "name": self.name, "app": APP });
        self.send(
            json!({ "t": "pair-result", "to": device, "box": seal(&pair_key, "pair-h2d", answer) }),
        );
    }

    fn key_for(&self, device: &str) -> Option<[u8; 32]> {
        if let Some(key) = self.keys.lock().expect("relay keys").get(device) {
            return Some(*key);
        }
        let theirs = key32(
            &self
                .data
                .lock()
                .expect("relay state")
                .devices
                .get(device)?
                .key,
        )?;
        let shared = self.private.diffie_hellman(&PublicKey::from(theirs));
        let key = session_key(shared.as_bytes(), &self.host_id(), device);
        self.keys
            .lock()
            .expect("relay keys")
            .insert(device.to_owned(), key);
        Some(key)
    }

    /// A phone's push token, kept with its pairing: unpairing the phone ends
    /// its notifications too. A null token turns them off.
    fn register_push(&self, device: &str, rpc: &Value) -> Value {
        let args = &rpc["params"]["arguments"];
        let token = args["token"].as_str().unwrap_or_default();
        let computer = args["computer"].as_str().unwrap_or_default();
        let (text, error) = if !token.is_empty()
            && (!push_token(token) || computer.is_empty() || computer.len() > 200)
        {
            (json!("That is not a push token.").to_string(), true)
        } else {
            let mut data = self.data.lock().expect("relay state");
            if let Some(entry) = data.devices.get_mut(device) {
                entry.push = (!token.is_empty()).then(|| Push {
                    token: token.into(),
                    computer: computer.into(),
                });
                let _ = save_state(&self.path, &data);
            }
            (json!({ "ok": true }).to_string(), false)
        };
        json!({ "jsonrpc": "2.0", "id": rpc["id"], "result": { "content": [{ "type": "text", "text": text }], "isError": error } })
    }

    async fn message(self: Arc<Self>, frame: Value) {
        let (Some(device), Some(sealed)) = (frame["from"].as_str(), frame["box"].as_str()) else {
            return;
        };
        let Some(key) = self.key_for(device) else {
            return self.send(json!({ "t": "revoke", "device": device }));
        };
        let body = unseal(
            &key,
            "d2h",
            sealed,
            &mut self.replay.lock().expect("relay replay"),
        );
        let Some(rpc) =
            body.and_then(|body| body.get("rpc").filter(|rpc| rpc.is_object()).cloned())
        else {
            return; // forged, stale or replayed: dropped
        };
        let response = if rpc["method"] == "tools/call" && rpc["params"]["name"] == "push_register"
        {
            self.register_push(device, &rpc)
        } else {
            (self.call)(rpc).await
        };
        self.send(json!({ "t": "msg", "to": device, "box": seal(&key, "h2d", json!({ "rpc": response })) }));
    }
}

// -- the running relay connection, for the app ---------------------------------------

static RUNNING: Mutex<Option<Arc<Host>>> = Mutex::new(None);

fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, AppError> {
    use tauri::Manager;
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|err| AppError::Tools(err.to_string()))?
        .join(STATE_FILE))
}

/// Which Android channel a notification uses: what needs the owner is loud, an
/// update (a task finished or failed) is quiet, so a phone can mute one and keep the other.
fn channel_for(kind: &str) -> &'static str {
    if matches!(kind, "done" | "failed") {
        "nova-updates"
    } else {
        "nova"
    }
}

/// One Expo push message. `kind` rides in the data and picks the channel. A tool
/// approval's id makes it an "approval" notification, with Approve and Deny buttons:
/// the id alone answers nothing, only a paired phone's call over the relay does.
fn push_message(
    token: &str,
    computer: &str,
    (title, body): (&str, &str),
    (tab, item, kind, approval): (&str, &str, &str, &str),
) -> Value {
    let clip = |text: &str| text.chars().take(120).collect::<String>();
    let mut message = json!({
        "to": token, "title": clip(title), "body": clip(body),
        "sound": "default",
        "priority": if channel_for(kind) == "nova" { "high" } else { "normal" },
        "channelId": channel_for(kind),
        "data": { "computer": computer, "tab": tab, "item": item, "kind": kind },
    });
    if !approval.is_empty() {
        message["categoryId"] = json!("approval");
        message["data"]["approval"] = json!(approval);
    }
    message
}

/// What a phone is told about an event, in words: its type and the kind of action
/// asked for, never the content (a command, a path, a question) because the notice
/// crosses Expo's servers. Returns the title and the kind of notification.
pub fn notice(event: &str, payload: &Value) -> (String, &'static str) {
    match event {
        "question" => ("Question for you".into(), "question"),
        "plan" => ("Plan ready for review".into(), "plan"),
        "done" => ("Task finished".into(), "done"),
        "failed" => ("Task failed".into(), "failed"),
        _ => {
            let names: Vec<&str> = payload["action_requests"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|action| action["name"].as_str())
                .collect();
            let title = match action_summary(&names).as_str() {
                "" => "Approval needed".to_owned(),
                what => format!("Approve: {what}"),
            };
            (title, "approval")
        }
    }
}

/// "run a command", "run a command and change files", "a, b +2 more".
fn action_summary(names: &[&str]) -> String {
    let mut labels: Vec<String> = Vec::new();
    for name in names {
        let label = action_label(name);
        if !labels.contains(&label) {
            labels.push(label);
        }
    }
    match labels.len() {
        0 => String::new(),
        1 | 2 => labels.join(" and "),
        more => format!("{}, {} +{} more", labels[0], labels[1], more - 2),
    }
}

/// A tool's name as a phrase; an unknown one is named as it is.
fn action_label(name: &str) -> String {
    let tool = name.rsplit("__").next().unwrap_or(name); // mcp__server__tool
    let lower = tool.to_ascii_lowercase();
    match lower.as_str() {
        "execute" | "shell" | "bash" | "powershell" | "run_shell_command" => "run a command".into(),
        "write_file" | "edit_file" | "multiedit" | "apply_patch" | "notebookedit" => {
            "change files".into()
        }
        "fetch_url" | "webfetch" | "web_fetch" => "open a web page".into(),
        "web_search" | "websearch" => "search the web".into(),
        "task" | "start_async_task" | "summon_agent" | "agent" => "start a helper agent".into(),
        "computer_action" | "computer_save_file" | "computer_screenshot" => {
            "use the computer".into()
        }
        _ if lower.starts_with("composio_") => "use your connected apps".into(),
        _ => format!("use {}", tool.chars().take(40).collect::<String>()),
    }
}

/// Tells the phones that asked, through Expo's push service: the event's type,
/// a task or bot name and where to open leave the encrypted link (see [notice]
/// for what is never in it). Nothing is sent while the window has focus: you
/// are already here.
pub fn notify(
    app: &tauri::AppHandle,
    title: &str,
    body: &str,
    (tab, item, kind, approval): (&str, &str, &str, &str),
) {
    use tauri::Manager;
    let here = app
        .get_webview_window(crate::tools::dispatch::MAIN)
        .and_then(|window| window.is_focused().ok())
        .unwrap_or(false);
    let Some(host) = RUNNING.lock().expect("relay").clone().filter(|_| !here) else {
        return;
    };
    let messages: Vec<Value> = host
        .data
        .lock()
        .expect("relay state")
        .devices
        .values()
        .filter_map(|device| device.push.as_ref())
        .map(|push| {
            push_message(
                &push.token,
                &push.computer,
                (title, body),
                (tab, item, kind, approval),
            )
        })
        .collect();
    if messages.is_empty() {
        return;
    }
    // ponytail: fire and forget; a phone that uninstalled the app keeps its token until it is unpaired.
    tauri::async_runtime::spawn(async move {
        let _ = crate::http::post_for_bytes(
            EXPO_PUSH,
            None,
            &Value::Array(messages).to_string(),
            64 * 1024,
        )
        .await;
    });
}

fn computer_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "NovaDesk".into())
}

/// Connects to the relay (or keeps the running connection) and returns a fresh pairing link.
pub async fn start(
    app: tauri::AppHandle,
    state: crate::AppState,
    relay: &str,
) -> Result<String, AppError> {
    let relay = http_url(relay)?;
    let running = RUNNING.lock().expect("relay").clone();
    if let Some(host) = running {
        if host.relay == relay && host.is_connected() {
            return Ok(host.pairing_link());
        }
        host.stop();
    }
    let call_app = app.clone();
    let call: Call = Arc::new(move |rpc| {
        let (app, state) = (call_app.clone(), state.clone());
        Box::pin(async move { super::mobile::call(&rpc, &app, &state).await })
    });
    let ask_app = app.clone();
    let ask: Ask = Arc::new(move |name, platform, code| {
        let app = ask_app.clone();
        Box::pin(async move { confirm(&app, &name, &platform, &code).await })
    });
    let host = Host::new(&relay, state_path(&app)?, computer_name(), call, ask)?;
    *RUNNING.lock().expect("relay") = Some(host.clone());
    tauri::async_runtime::spawn(host.clone().run());
    for _ in 0..100 {
        if host.is_connected() {
            return Ok(host.pairing_link());
        }
        if host.stopped.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    host.stop();
    RUNNING.lock().expect("relay").take();
    Err(AppError::Tools(host.error().unwrap_or_else(|| {
        format!("Could not reach the relay at {relay}.")
    })))
}

pub fn stop() {
    if let Some(host) = RUNNING.lock().expect("relay").take() {
        host.stop();
    }
}

pub fn pairing_link() -> Option<String> {
    RUNNING
        .lock()
        .expect("relay")
        .as_ref()
        .map(|host| host.pairing_link())
}

/// The connection and paired phones; while stopped, the saved relay and phones.
pub fn status(app: &tauri::AppHandle) -> Result<Status, AppError> {
    if let Some(host) = RUNNING.lock().expect("relay").clone() {
        return Ok(host.status());
    }
    let path = state_path(app)?;
    let saved = if path.exists() {
        Some(load_state(&path)?)
    } else {
        None
    };
    Ok(Status {
        relay: saved.as_ref().and_then(|s| s.relay.clone()),
        running: false,
        connected: false,
        error: None,
        devices: saved
            .map(|s| {
                s.devices
                    .into_iter()
                    .map(|(id, d)| DeviceStatus {
                        id,
                        name: d.name,
                        platform: d.platform,
                        online: false,
                    })
                    .collect()
            })
            .unwrap_or_default(),
    })
}

pub fn revoke(app: &tauri::AppHandle, device: &str) -> Result<bool, AppError> {
    if let Some(host) = RUNNING.lock().expect("relay").clone() {
        return Ok(host.revoke(device));
    }
    // Stopped: forget it here; the relay drops it at the next connection.
    let path = state_path(app)?;
    let mut state = load_state(&path)?;
    let known = state.devices.remove(device).is_some();
    save_state(&path, &state)?;
    Ok(known)
}

/// Asks in a native dialog, wherever the user is in the app.
async fn confirm(app: &tauri::AppHandle, name: &str, platform: &str, code: &str) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(format!(
            "{name} ({platform}) wants to control NovaDesk from anywhere.\n\nAllow it only if the phone shows the code {code}."
        ))
        .title("Pair a phone with NovaConnect?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Allow".into(), "Don't allow".into()))
        .show(move |allowed| {
            let _ = tx.send(allowed);
        });
    matches!(rx.await, Ok(true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_is_worded_by_its_type_and_kind_of_action_never_its_content() {
        let tool = json!({ "action_requests": [
            { "name": "execute", "args": { "command": "rm -rf /secret", "name": "private" } },
        ]});
        assert_eq!(
            notice("tool", &tool),
            ("Approve: run a command".to_owned(), "approval")
        );
        let many = json!({ "action_requests": [
            { "name": "execute" }, { "name": "edit_file" }, { "name": "write_file" },
            { "name": "fetch_url" }, { "name": "mcp__github__create_issue" },
        ]});
        assert_eq!(
            notice("tool", &many).0,
            "Approve: run a command, change files +2 more"
        );
        assert_eq!(
            notice("tool", &json!({})),
            ("Approval needed".to_owned(), "approval")
        );
        assert_eq!(
            notice("plan", &json!({ "plan": "drop the billing tables" })),
            ("Plan ready for review".to_owned(), "plan")
        );
        assert_eq!(
            notice("question", &json!({ "question": "which customer?" })).0,
            "Question for you"
        );
        assert_eq!(
            notice("done", &json!({})),
            ("Task finished".to_owned(), "done")
        );
        assert_eq!(notice("failed", &json!({})).1, "failed");
    }

    #[test]
    fn tool_names_read_as_phrases() {
        assert_eq!(action_label("PowerShell"), "run a command");
        assert_eq!(
            action_label("mcp__github__create_issue"),
            "use create_issue"
        );
        assert_eq!(
            action_label("nova-desktop__COMPOSIO_MULTI_EXECUTE_TOOL"),
            "use your connected apps"
        );
        assert_eq!(
            action_label(&"x".repeat(80)),
            format!("use {}", "x".repeat(40))
        );
        assert_eq!(action_summary(&["write_file", "edit_file"]), "change files");
    }

    #[test]
    fn requests_are_loud_and_updates_are_quiet() {
        let request = push_message(
            "t",
            "c1",
            ("Approve: run a command", "Fix"),
            ("desk", "i", "approval", "[\"t\",\"i\"]"),
        );
        assert_eq!(request["channelId"], "nova");
        assert_eq!(request["priority"], "high");
        assert_eq!(request["data"]["kind"], "approval");
        assert_eq!(request["categoryId"], "approval");
        assert_eq!(request["data"]["approval"], "[\"t\",\"i\"]");
        let update = push_message(
            "t",
            "c1",
            ("Task finished", "Fix"),
            ("desk", "i", "done", ""),
        );
        assert_eq!(update["channelId"], "nova-updates");
        assert_eq!(update["priority"], "normal");
        assert_eq!(update["data"]["item"], "i");
        assert!(update.get("categoryId").is_none());
        let long = push_message(
            "t",
            "c1",
            (&"a".repeat(300), &"b".repeat(300)),
            ("desk", "i", "done", ""),
        );
        assert_eq!(long["title"].as_str().unwrap().chars().count(), 120);
        assert_eq!(long["body"].as_str().unwrap().chars().count(), 120);
    }

    fn range(from: u8) -> [u8; 32] {
        std::array::from_fn(|i| from + i as u8)
    }

    #[test]
    fn only_expo_push_tokens_are_kept() {
        assert!(push_token("ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]"));
        assert!(!push_token("ExponentPushToken[]"));
        assert!(!push_token(
            "https://evil.example/ExponentPushToken[aaaaaaaaaa]"
        ));
        assert!(!push_token("ExponentPushToken[aaaa aaaa aa]"));
    }

    #[test]
    fn vectors_match_novacode_and_the_app() {
        let host = StaticSecret::from(range(0));
        let device = StaticSecret::from(range(32));
        assert_eq!(
            b64e(PublicKey::from(&host).as_bytes()),
            "j0DFrbaPJWJK5bIU6nZ6bslNgp09e14a0bpvPiE4KF8"
        );
        let shared = device.diffie_hellman(&PublicKey::from(&host));
        assert_eq!(
            b64e(shared.as_bytes()),
            "lmOqHal-hIqRSkNtBBY9-7iRePEH8bW3ftOFQgM4KFQ"
        );
        let (key, code) = pair_material(
            shared.as_bytes(),
            &range(64),
            "AAAAAAAAAAAAAAAAAAAAAA",
            "BBBBBBBBBBBBBBBBBBBBBB",
        );
        assert_eq!(
            hex(&key),
            "14b363af332cda50c8f8e0bf63c77d751ce4792a0cac5491a0852519fc0bf288"
        );
        assert_eq!(code, "596 843");
        assert_eq!(
            hex(&session_key(
                shared.as_bytes(),
                "AAAAAAAAAAAAAAAAAAAAAA",
                "BBBBBBBBBBBBBBBBBBBBBB"
            )),
            "95b94d68b215d65e26ebf6a5fa0e434c62d0452a0acd7d6aeacaa54a7421f08e"
        );
        assert_eq!(
            hex(&Sha256::digest(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn sealed_envelopes_open_once_in_one_direction() {
        let key = random::<32>();
        let sealed = seal(&key, "h2d", json!({ "rpc": { "id": 1 } }));
        let mut replay = Replay::default();
        assert_eq!(
            unseal(&key, "h2d", &sealed, &mut replay),
            Some(json!({ "rpc": { "id": 1 } }))
        );
        assert_eq!(unseal(&key, "h2d", &sealed, &mut replay), None, "replayed");
        assert_eq!(
            unseal(
                &key,
                "d2h",
                &seal(&key, "h2d", json!({})),
                &mut Replay::default()
            ),
            None,
            "reflected"
        );
        assert_eq!(
            unseal(
                &random::<32>(),
                "h2d",
                &seal(&key, "h2d", json!({})),
                &mut Replay::default()
            ),
            None
        );
    }

    #[test]
    fn relay_addresses_must_be_https() {
        assert_eq!(
            http_url("relay.example.com/").unwrap(),
            "https://relay.example.com"
        );
        assert_eq!(
            http_url("wss://relay.example.com").unwrap(),
            "https://relay.example.com"
        );
        assert_eq!(
            http_url("http://127.0.0.1:8799").unwrap(),
            "http://127.0.0.1:8799"
        );
        assert!(http_url("http://relay.example.com").is_err());
        assert!(http_url("ftp://x").is_err());
    }

    #[test]
    fn identity_is_made_once_and_kept() {
        let path = std::env::temp_dir().join(format!("nc-relay-{}.json", uuid::Uuid::new_v4()));
        let first = load_state(&path).unwrap();
        assert_eq!(load_state(&path).unwrap().host_id, first.host_id);
        assert!(valid_id(&first.host_id) && valid_secret(&first.secret));
        let _ = std::fs::remove_file(path);
    }

    /// The Rust host against a running relay, driven by the app's own client.
    /// NOVACONNECT_RELAY=http://127.0.0.1:8799 cargo test relay_live -- --ignored --nocapture,
    /// then run the phone script with the LINK it prints.
    #[tokio::test]
    #[ignore]
    async fn relay_live() {
        let relay =
            std::env::var("NOVACONNECT_RELAY").unwrap_or_else(|_| "http://127.0.0.1:8799".into());
        let path = std::env::temp_dir().join(format!("nc-live-{}.json", uuid::Uuid::new_v4()));
        let host_cell: Arc<Mutex<Option<Arc<Host>>>> = Arc::new(Mutex::new(None));
        let cell = host_cell.clone();
        let call: Call = Arc::new(move |rpc| {
            let cell = cell.clone();
            Box::pin(async move {
                let id = rpc["id"].clone();
                if rpc["method"] == "initialize" {
                    return json!({ "jsonrpc": "2.0", "id": id, "result": { "serverInfo": { "name": APP } } });
                }
                let name = rpc["params"]["name"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                if name == "revoke_me" {
                    let host = cell.lock().unwrap().clone().unwrap();
                    for device in host.status().devices {
                        host.revoke(&device.id);
                    }
                }
                let text = json!({ "tool": name }).to_string();
                json!({ "jsonrpc": "2.0", "id": id, "result": { "content": [{ "type": "text", "text": text }], "isError": false } })
            })
        });
        let ask: Ask = Arc::new(|name, platform, code| {
            Box::pin(async move {
                println!("CONFIRM {name} {platform} {code}");
                true
            })
        });
        let host = Host::new(&relay, path.clone(), "Rust Desk".into(), call, ask).unwrap();
        *host_cell.lock().unwrap() = Some(host.clone());
        tokio::spawn(host.clone().run());
        for _ in 0..100 {
            if host.is_connected() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(host.is_connected(), "{:?}", host.error());
        println!("LINK {}", host.pairing_link());
        tokio::time::sleep(Duration::from_secs(
            std::env::var("NOVACONNECT_LIVE_SECONDS")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(40),
        ))
        .await;
        host.stop();
        let _ = std::fs::remove_file(path);
    }
}
