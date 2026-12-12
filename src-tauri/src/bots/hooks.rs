//! The webhook receiver: something outside calls a URL, a bot's routine runs.
//!
//! A webhook is a routine whose trigger is `RoutineSpec::Webhook { secret }`, so
//! it keeps a run history, can be paused and can remember its last run like any
//! other. The receiver binds loopback only and serves two routes, `GET /health`
//! and `POST /hooks/<routine id>`; it never exposes the rest of the app. To take
//! calls from the internet, point a tunnel (Tailscale Funnel, cloudflared) at
//! this port and forward only `/hooks/`.
//!
//! ponytail: no rate limit beyond "one run of a hook at a time", so a flood is
//! answered 429 until the first run ends; add a window if senders retry hard.

use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};

use super::store::{Routine, RoutineSpec};
use super::BotsState;
use crate::tools::server::{constant_time_eq, read_request, write_response, Request};

/// The first port tried; the next nine follow if it is taken.
const PORT: u16 = 8800;
const READ_TIMEOUT: Duration = Duration::from_secs(15);
/// What of a call's body the bot is shown.
const INPUT_CHARS: usize = 8000;

pub async fn serve(bots: BotsState) {
    let mut bound = None;
    for port in PORT..PORT + 10 {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await {
            bound = Some((listener, port));
            break;
        }
    }
    let Some((listener, port)) = bound else {
        eprintln!(
            "Webhooks are unavailable: ports {PORT} to {} are taken",
            PORT + 9
        );
        return;
    };
    bots.inner.hook_port.store(port, Ordering::Relaxed);
    super::runner::emit(&bots, json!({ "roster": true }));
    accept(listener, bots).await;
}

async fn accept(listener: TcpListener, bots: BotsState) {
    while let Ok((stream, _)) = listener.accept().await {
        let bots = bots.clone();
        tokio::spawn(async move { handle(stream, &bots).await });
    }
}

async fn handle(mut stream: TcpStream, bots: &BotsState) {
    let (status, body) = match tokio::time::timeout(READ_TIMEOUT, read_request(&mut stream)).await {
        Ok(Ok(request)) => answer(&request, bots),
        Ok(Err(reason)) => (400, json!({ "error": reason })),
        Err(_) => (
            408,
            json!({ "error": "the request did not arrive in time" }),
        ),
    };
    let _ = write_response(&mut stream, status, &body).await;
}

fn answer(request: &Request, bots: &BotsState) -> (u16, Value) {
    let (path, query) = request
        .path
        .split_once('?')
        .unwrap_or((request.path.as_str(), ""));
    if request.method == "GET" && path == "/health" {
        return (200, json!({ "ok": true }));
    }
    let Some(id) = path.strip_prefix("/hooks/") else {
        return (404, json!({ "error": "only /hooks/<id> is served" }));
    };
    if request.method != "POST" {
        return (405, json!({ "error": "POST only" }));
    }
    // A browser page must not be able to fire a hook, even with the key.
    if request.header("origin").is_some() {
        return (
            403,
            json!({ "error": "a browser origin may not call a webhook" }),
        );
    }
    let key = key_in(request.header("authorization"), query);
    let body: String = String::from_utf8_lossy(&request.body)
        .chars()
        .take(INPUT_CHARS)
        .collect();
    match bots.fire(id, key, &body) {
        Ok(run) => (200, json!({ "run": run })),
        Err((status, error)) => (status, json!({ "error": error })),
    }
}

/// The key a call presents: a bearer token, else `?key=`.
fn key_in<'a>(authorization: Option<&'a str>, query: &'a str) -> &'a str {
    authorization
        .and_then(|value| value.strip_prefix("Bearer "))
        .or_else(|| query.split('&').find_map(|pair| pair.strip_prefix("key=")))
        .unwrap_or_default()
}

impl BotsState {
    /// Starts the routine behind a webhook call. An unknown id and a wrong key
    /// look the same, so the answer does not say which ids exist.
    pub fn fire(&self, id: &str, key: &str, input: &str) -> Result<String, (u16, &'static str)> {
        let routine: Option<Routine> = self
            .store()
            .read(|index| index.routines.iter().find(|r| r.id == id).cloned());
        let Some(routine) = routine else {
            return Err((404, "no such webhook"));
        };
        let RoutineSpec::Webhook { secret } = &routine.spec else {
            return Err((404, "no such webhook"));
        };
        if !constant_time_eq(secret.as_bytes(), key.as_bytes()) {
            return Err((404, "no such webhook"));
        }
        if !routine.enabled {
            return Err((409, "this webhook is paused"));
        }
        let busy = self.store().read(|index| {
            index
                .runs
                .iter()
                .any(|run| run.routine_id == id && run.status == "running")
        });
        if busy {
            return Err((429, "the last call is still running"));
        }
        self.start_routine(&routine, "webhook", input)
            .map_err(|_| (500, "could not start the run"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bots::store::{new_secret, Bot, Store};
    use crate::testtmp::TempDir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// One raw HTTP call to the receiver: the status and the body.
    async fn call(port: u16, head: &str, body: &str) -> (u16, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = format!(
            "{head}\r\nHost: 127.0.0.1:{port}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).await.unwrap();
        let status = reply[9..12].parse().unwrap();
        (
            status,
            reply
                .split("\r\n\r\n")
                .nth(1)
                .unwrap_or_default()
                .to_owned(),
        )
    }

    #[tokio::test]
    async fn a_call_with_the_key_starts_one_run_and_everything_else_is_refused() {
        let dir = TempDir::new("hooks");
        let bots = BotsState::default();
        let _ = bots.inner.store.set(Store::open(dir.path().to_path_buf()));
        let secret = new_secret();
        bots.store()
            .write(|index| {
                index.bots.push(Bot {
                    id: "b1".into(),
                    name: "Ada".into(),
                    ..Bot::default()
                });
                index.routines.push(Routine {
                    id: "r1".into(),
                    bot_id: "b1".into(),
                    name: "On push".into(),
                    prompt: "Review it".into(),
                    spec: RoutineSpec::Webhook {
                        secret: secret.clone(),
                    },
                    next_at: i64::MAX,
                    enabled: true,
                    created_at: 0,
                    remember: false,
                    on_start: false,
                    last_report: String::new(),
                    check: String::new(),
                });
            })
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(accept(listener, bots.clone()));

        assert_eq!(call(port, "GET /health HTTP/1.1", "").await.0, 200);
        // No key, a wrong key and an unknown hook look alike.
        assert_eq!(call(port, "POST /hooks/r1 HTTP/1.1", "{}").await.0, 404);
        assert_eq!(
            call(port, "POST /hooks/r1?key=nope HTTP/1.1", "{}").await.0,
            404
        );
        assert_eq!(
            call(
                port,
                &format!("POST /hooks/zzz?key={secret} HTTP/1.1"),
                "{}"
            )
            .await
            .0,
            404
        );
        assert_eq!(call(port, "GET /hooks/r1 HTTP/1.1", "").await.0, 405);
        // A browser page is refused even with the key.
        assert_eq!(
            call(
                port,
                &format!("POST /hooks/r1?key={secret} HTTP/1.1\r\nOrigin: https://evil.example"),
                "{}"
            )
            .await
            .0,
            403
        );
        assert!(bots.store().read(|index| index.runs.is_empty()));

        // The key in a bearer header or the query starts a run that carries the body.
        let (status, body) = call(
            port,
            &format!("POST /hooks/r1 HTTP/1.1\r\nAuthorization: Bearer {secret}"),
            "{\"action\":\"opened\"}",
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let runs = bots.store().read(|index| index.runs.clone());
        assert_eq!(
            (runs.len(), runs[0].how.as_str(), runs[0].status.as_str()),
            (1, "webhook", "running")
        );
        // The first run has not finished, so a second call waits its turn.
        assert_eq!(
            call(port, &format!("POST /hooks/r1?key={secret} HTTP/1.1"), "{}")
                .await
                .0,
            429
        );
        // A paused hook is refused too.
        bots.finish_run(&runs[0].id, "ok", "done");
        bots.store()
            .write(|index| index.routines[0].enabled = false)
            .unwrap();
        assert_eq!(
            call(port, &format!("POST /hooks/r1?key={secret} HTTP/1.1"), "{}")
                .await
                .0,
            409
        );
    }

    #[test]
    fn the_key_comes_from_a_bearer_token_or_the_query() {
        assert_eq!(key_in(Some("Bearer abc"), "key=zzz"), "abc");
        assert_eq!(key_in(None, "x=1&key=zzz"), "zzz");
        assert_eq!(key_in(Some("Basic abc"), ""), "");
        assert_eq!(key_in(None, ""), "");
    }
}
