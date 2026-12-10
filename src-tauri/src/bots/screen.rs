//! A bot computer's live screen. Nova serves it on loopback (computer/preview.py)
//! behind a token, and its page refuses to be framed, so Rust reads the
//! frames and forwards the owner's input instead.

use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::error::AppError;

const LIMIT: u64 = 16 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
pub struct Preview {
    port: u16,
    token: String,
}

/// `http://127.0.0.1:<port>/?token=<token>`, as `/computer preview` reports it.
/// Anything else is refused: the token must only ever go to loopback.
pub fn parse(url: &str) -> Option<Preview> {
    let rest = url.strip_prefix("http://127.0.0.1:")?;
    let (port, query) = rest.split_once("/?token=")?;
    let token = query.split('&').next()?.to_owned();
    let ok = !token.is_empty()
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !ok {
        return None;
    }
    Some(Preview {
        port: port.parse().ok()?,
        token,
    })
}

fn failure(message: impl Into<String>) -> AppError {
    AppError::Agent(message.into())
}

/// One request to the preview server. Returns the status and body.
pub async fn call(
    preview: &Preview,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<(u16, Vec<u8>), AppError> {
    let body = body.map(Value::to_string).unwrap_or_default();
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Nova-Token: {}\r\nConnection: close\r\nContent-Length: {}\r\n",
        preview.port,
        preview.token,
        body.len()
    );
    if method == "POST" {
        request.push_str("X-Nova-Request: 1\r\nContent-Type: application/json\r\n");
    }
    request.push_str("\r\n");
    request.push_str(&body);
    let exchange = async {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", preview.port)).await?;
        stream.write_all(request.as_bytes()).await?;
        let mut raw = Vec::new();
        stream.take(LIMIT).read_to_end(&mut raw).await?;
        Ok::<_, std::io::Error>(raw)
    };
    let raw = tokio::time::timeout(Duration::from_secs(20), exchange)
        .await
        .map_err(|_| failure("The bot's screen did not answer"))?
        .map_err(|_| failure("The bot's screen is not reachable"))?;
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| failure("The bot's screen sent a broken answer"))?;
    let status = std::str::from_utf8(&raw[..split])
        .ok()
        .and_then(|head| head.split_whitespace().nth(1))
        .and_then(|code| code.parse().ok())
        .unwrap_or(0);
    Ok((status, raw[split + 4..].to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_loopback_url_with_a_plain_token_is_accepted() {
        assert_eq!(
            parse("http://127.0.0.1:51234/?token=abc-_9"),
            Some(Preview {
                port: 51234,
                token: "abc-_9".into()
            })
        );
        for bad in [
            "http://evil.example:80/?token=abc",
            "https://127.0.0.1:1/?token=abc",
            "http://127.0.0.1:1/?token=",
            "http://127.0.0.1:1/?token=a\r\nX: y",
            "http://127.0.0.1:x/?token=abc",
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
    }
}
