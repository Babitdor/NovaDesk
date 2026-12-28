//! Usage per harness, read from the logs each CLI already writes.
//!
//! Nothing here asks a provider for billing data: the app has no account
//! credentials and should not. Instead each harness that keeps a local session
//! log is read the way its own `/usage`-style command would read it, and the
//! ones that keep nothing readable say so instead of reporting zeros.
//!
//! - Claude Code: `~/.claude/projects/<project>/<session>.jsonl`, one line per
//!   message with `message.usage` (input, output, cache read/write tokens).
//! - Codex: `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`, whose
//!   `token_count` events carry cumulative totals and the plan's rate limits.
//! - OpenCode: `~/.local/share/opencode/storage/message/<session>/*.json`, one
//!   file per message with `tokens` and `cost`.
//! - Pi: `~/.pi/agent/sessions/<project>/*.jsonl`, assistant messages with
//!   `usage` including a computed `cost.total`.
//!
//! Reads are bounded: only files touched in the window are opened, at most
//! [MAX_FILES] per harness and [MAX_BYTES] in total, so a heavy user's history
//! cannot stall the Settings pane. When a bound is hit the result says so.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};

use crate::error::AppError;

const MAX_FILES: usize = 4000;
const MAX_BYTES: u64 = 256 * 1024 * 1024;
const MAX_DEPTH: usize = 6;
const DAY: u64 = 24 * 60 * 60;

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub reasoning: u64,
}

impl Tokens {
    fn add(&mut self, other: &Tokens) {
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.reasoning += other.reasoning;
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimit {
    pub label: String,
    pub used_percent: f64,
    pub window_minutes: Option<u64>,
    /// Unix seconds.
    pub resets_at: Option<u64>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessUsage {
    pub id: String,
    pub name: String,
    /// False when this harness keeps no log the app can read.
    pub available: bool,
    /// Where the numbers came from, or why there are none.
    pub source: String,
    pub sessions: u64,
    pub messages: u64,
    pub total: Tokens,
    pub last_day: Tokens,
    /// USD, when the harness records it. None means "not recorded", not zero.
    pub cost: Option<f64>,
    pub last_day_cost: Option<f64>,
    pub rate_limits: Vec<RateLimit>,
    /// Unix seconds of the newest record.
    pub last_activity: Option<u64>,
    pub truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub days: u64,
    pub generated_at: u64,
    pub harnesses: Vec<HarnessUsage>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn num(value: &Value) -> u64 {
    value
        .as_u64()
        .or_else(|| value.as_f64().map(|f| f.max(0.0) as u64))
        .unwrap_or(0)
}

/// ISO-8601 (`2026-11-30T12:34:56.789Z`) or epoch seconds/millis to seconds.
fn timestamp(value: &Value) -> Option<u64> {
    if let Some(n) = value.as_u64() {
        return Some(if n > 10_000_000_000 { n / 1000 } else { n });
    }
    let text = value.as_str()?;
    let (date, time) = text.split_once('T')?;
    let mut parts = date.split('-').map(|p| p.parse::<i64>().ok());
    let (y, m, d) = (parts.next()??, parts.next()??, parts.next()??);
    let mut clock = time
        .trim_end_matches('Z')
        .split(['+'])
        .next()?
        .split(':')
        .map(|p| p.split('.').next().and_then(|s| s.parse::<i64>().ok()));
    let (hh, mm, ss) = (
        clock.next()??,
        clock.next()??,
        clock.next().flatten().unwrap_or(0),
    );
    // Days from civil, Howard Hinnant's algorithm.
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + hh * 3600 + mm * 60 + ss;
    u64::try_from(secs).ok()
}

struct Budget {
    files: usize,
    bytes: u64,
    truncated: bool,
}

impl Budget {
    fn new() -> Self {
        Self {
            files: 0,
            bytes: 0,
            truncated: false,
        }
    }
    fn take(&mut self, len: u64) -> bool {
        if self.files >= MAX_FILES || self.bytes + len > MAX_BYTES {
            self.truncated = true;
            return false;
        }
        self.files += 1;
        self.bytes += len;
        true
    }
}

/// Files under `root` with one of `extensions`, modified after `since`.
fn recent_files(root: &Path, extensions: &[&str], since: SystemTime) -> Vec<(PathBuf, u64)> {
    let mut found = Vec::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            let path = entry.path();
            if meta.is_dir() {
                if depth < MAX_DEPTH {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            let matches = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| extensions.contains(&e));
            if matches && meta.modified().is_ok_and(|m| m >= since) {
                found.push((path, meta.len()));
            }
        }
    }
    // Newest first, so a budget cut drops the oldest history.
    found.sort_by_key(|(path, _)| {
        std::cmp::Reverse(
            std::fs::metadata(path)
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH),
        )
    });
    found
}

struct Acc<'a> {
    usage: &'a mut HarnessUsage,
    since: u64,
    day: u64,
}

impl Acc<'_> {
    fn record(&mut self, at: Option<u64>, tokens: &Tokens, cost: Option<f64>) {
        if at.is_some_and(|at| at < self.since) {
            return;
        }
        self.usage.messages += 1;
        self.usage.total.add(tokens);
        if let Some(cost) = cost {
            *self.usage.cost.get_or_insert(0.0) += cost;
        }
        if at.is_some_and(|at| at >= self.day) {
            self.usage.last_day.add(tokens);
            if let Some(cost) = cost {
                *self.usage.last_day_cost.get_or_insert(0.0) += cost;
            }
        }
        if let Some(at) = at {
            self.usage.last_activity = Some(self.usage.last_activity.map_or(at, |l| l.max(at)));
        }
    }
}

fn claude_line(line: &Value) -> Option<(Option<u64>, Tokens)> {
    let usage = line.get("message")?.get("usage")?;
    Some((
        line.get("timestamp").and_then(timestamp),
        Tokens {
            input: num(&usage["input_tokens"]),
            output: num(&usage["output_tokens"]),
            cache_read: num(&usage["cache_read_input_tokens"]),
            cache_write: num(&usage["cache_creation_input_tokens"]),
            reasoning: 0,
        },
    ))
}

fn pi_line(line: &Value) -> Option<(Option<u64>, Tokens, Option<f64>)> {
    let message = line.get("message")?;
    if message.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let usage = message.get("usage")?;
    Some((
        line.get("timestamp")
            .or_else(|| message.get("timestamp"))
            .and_then(timestamp),
        Tokens {
            input: num(&usage["input"]),
            output: num(&usage["output"]),
            cache_read: num(&usage["cacheRead"]),
            cache_write: num(&usage["cacheWrite"]),
            reasoning: 0,
        },
        usage["cost"]["total"].as_f64(),
    ))
}

fn opencode_message(message: &Value) -> Option<(Option<u64>, Tokens, Option<f64>)> {
    if message.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let tokens = message.get("tokens")?;
    Some((
        message["time"]["created"].as_u64().map(|ms| ms / 1000),
        Tokens {
            input: num(&tokens["input"]),
            output: num(&tokens["output"]),
            cache_read: num(&tokens["cache"]["read"]),
            cache_write: num(&tokens["cache"]["write"]),
            reasoning: num(&tokens["reasoning"]),
        },
        message.get("cost").and_then(Value::as_f64),
    ))
}

/// Codex writes cumulative totals; the last `token_count` of a rollout is the
/// session's total. Rate limits come from the newest one across all files.
type CodexFile = (Option<u64>, Option<Tokens>, Option<(u64, Vec<RateLimit>)>);

fn codex_file(text: &str) -> CodexFile {
    let mut last_at = None;
    let mut total = None;
    let mut limits = None;
    for line in text.lines() {
        let Ok(line) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let at = line.get("timestamp").and_then(timestamp);
        let payload = &line["payload"];
        if payload["type"] != "token_count" {
            continue;
        }
        if at.is_some() {
            last_at = at;
        }
        let usage = &payload["info"]["total_token_usage"];
        if usage.is_object() {
            let cached = num(&usage["cached_input_tokens"]);
            total = Some(Tokens {
                input: num(&usage["input_tokens"]).saturating_sub(cached),
                output: num(&usage["output_tokens"]),
                cache_read: cached,
                cache_write: 0,
                reasoning: num(&usage["reasoning_output_tokens"]),
            });
        }
        let rate = &payload["rate_limits"];
        if rate.is_object() {
            let mut found = Vec::new();
            for (key, label) in [
                ("primary", "Primary window"),
                ("secondary", "Weekly window"),
            ] {
                let window = &rate[key];
                let Some(used) = window["used_percent"].as_f64() else {
                    continue;
                };
                let resets_at = window["resets_at"].as_u64().or_else(|| {
                    window["resets_in_seconds"]
                        .as_u64()
                        .zip(at)
                        .map(|(s, at)| at + s)
                });
                found.push(RateLimit {
                    label: label.into(),
                    used_percent: used,
                    window_minutes: window["window_minutes"].as_u64(),
                    resets_at,
                });
            }
            if !found.is_empty() {
                limits = Some((at.unwrap_or(0), found));
            }
        }
    }
    (last_at, total, limits)
}

fn read_capped(path: &Path, len: u64, budget: &mut Budget) -> Option<String> {
    if !budget.take(len) {
        return None;
    }
    std::fs::read(path)
        .ok()
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

fn base(id: &str, name: &str) -> HarnessUsage {
    HarnessUsage {
        id: id.into(),
        name: name.into(),
        ..Default::default()
    }
}

fn jsonl_harness(
    usage: &mut HarnessUsage,
    root: &Path,
    since: u64,
    parse: impl Fn(&Value) -> Option<(Option<u64>, Tokens, Option<f64>)>,
) {
    let mut budget = Budget::new();
    let files = recent_files(root, &["jsonl"], UNIX_EPOCH + Duration::from_secs(since));
    let day = now().saturating_sub(DAY);
    for (path, len) in files {
        let Some(text) = read_capped(&path, len, &mut budget) else {
            break;
        };
        let before = usage.messages;
        let mut acc = Acc { usage, since, day };
        for line in text.lines() {
            if let Some((at, tokens, cost)) = serde_json::from_str::<Value>(line)
                .ok()
                .as_ref()
                .and_then(&parse)
            {
                acc.record(at, &tokens, cost);
            }
        }
        if usage.messages > before {
            usage.sessions += 1;
        }
    }
    usage.truncated = budget.truncated;
}

fn claude(home: &Path, since: u64) -> HarnessUsage {
    let mut usage = base("claude", "Claude Code");
    let root = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".claude"))
        .join("projects");
    if !root.is_dir() {
        usage.source = format!("No session logs at {}", root.display());
        return usage;
    }
    usage.available = true;
    usage.source = format!("Session logs in {}", root.display());
    jsonl_harness(&mut usage, &root, since, |line| {
        claude_line(line).map(|(at, tokens)| (at, tokens, None))
    });
    usage
}

fn pi(home: &Path, since: u64) -> HarnessUsage {
    let mut usage = base("pi", "Pi Agent");
    let root = std::env::var_os("PI_CODING_AGENT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".pi").join("agent"))
        .join("sessions");
    if !root.is_dir() {
        usage.source = format!("No session logs at {}", root.display());
        return usage;
    }
    usage.available = true;
    usage.source = format!("Session logs in {}", root.display());
    jsonl_harness(&mut usage, &root, since, pi_line);
    usage
}

fn codex(home: &Path, since: u64) -> HarnessUsage {
    let mut usage = base("codex", "Codex");
    let root = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| home.join(".codex"))
        .join("sessions");
    if !root.is_dir() {
        usage.source = format!("No session logs at {}", root.display());
        return usage;
    }
    usage.available = true;
    usage.source = format!("Rollout logs in {}", root.display());
    let mut budget = Budget::new();
    let day = now().saturating_sub(DAY);
    let mut newest_limits: Option<(u64, Vec<RateLimit>)> = None;
    for (path, len) in recent_files(&root, &["jsonl"], UNIX_EPOCH + Duration::from_secs(since)) {
        let Some(text) = read_capped(&path, len, &mut budget) else {
            break;
        };
        let (at, total, limits) = codex_file(&text);
        if let Some(total) = total {
            usage.sessions += 1;
            let mut acc = Acc {
                usage: &mut usage,
                since,
                day,
            };
            acc.record(at, &total, None);
        }
        if let Some((at, limits)) = limits {
            if newest_limits.as_ref().is_none_or(|(seen, _)| at >= *seen) {
                newest_limits = Some((at, limits));
            }
        }
    }
    usage.rate_limits = newest_limits.map(|(_, l)| l).unwrap_or_default();
    usage.truncated = budget.truncated;
    usage
}

fn opencode(home: &Path, since: u64) -> HarnessUsage {
    let mut usage = base("opencode", "OpenCode");
    let data = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local").join("share"));
    let root = data.join("opencode").join("storage").join("message");
    if !root.is_dir() {
        usage.source = format!("No message store at {}", root.display());
        return usage;
    }
    usage.available = true;
    usage.source = format!("Message store in {}", root.display());
    let mut budget = Budget::new();
    let day = now().saturating_sub(DAY);
    let mut sessions = std::collections::HashSet::new();
    for (path, len) in recent_files(&root, &["json"], UNIX_EPOCH + Duration::from_secs(since)) {
        let Some(text) = read_capped(&path, len, &mut budget) else {
            break;
        };
        let Ok(message) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Some((at, tokens, cost)) = opencode_message(&message) {
            if let Some(session) = message["sessionID"].as_str() {
                sessions.insert(session.to_string());
            }
            Acc {
                usage: &mut usage,
                since,
                day,
            }
            .record(at, &tokens, cost);
        }
    }
    usage.sessions = sessions.len() as u64;
    usage.truncated = budget.truncated;
    usage
}

fn unavailable(id: &str, name: &str, why: &str) -> HarnessUsage {
    HarnessUsage {
        source: why.into(),
        ..base(id, name)
    }
}

pub fn report(days: u64) -> UsageReport {
    let days = days.clamp(1, 90);
    let since = now().saturating_sub(days * DAY);
    let harnesses = match home() {
        Some(home) => vec![
            unavailable(
                "nova",
                "Nova",
                "Nova does not keep a readable usage log. Tokens reported during turns in this app are shown instead.",
            ),
            pi(&home, since),
            claude(&home, since),
            codex(&home, since),
            opencode(&home, since),
            unavailable(
                "commandcode",
                "CommandCode",
                "CommandCode exposes no local usage log. Tokens reported during turns in this app are shown instead.",
            ),
            unavailable(
                "hermes",
                "Hermes",
                "Hermes keeps its history in a database this app does not read. Tokens reported during turns in this app are shown instead.",
            ),
        ],
        None => crate::agent::cli::AGENTS
            .iter()
            .map(|&(id, name)| unavailable(id, name, "The home folder could not be found."))
            .collect(),
    };
    UsageReport {
        days,
        generated_at: now(),
        harnesses,
    }
}

/// The last week for a paired phone, in the shape NovaCode's `read_usage` sends.
/// Harnesses with nothing recorded are left out.
pub fn for_phone() -> Value {
    phone_shape(&report(7))
}

fn phone_shape(report: &UsageReport) -> Value {
    let plans: Vec<Value> = report
        .harnesses
        .iter()
        .filter(|h| h.messages > 0 || !h.rate_limits.is_empty())
        .map(|h| {
            let windows: Vec<Value> = h
                .rate_limits
                .iter()
                .map(|l| json!({ "label": l.label, "used": l.used_percent / 100.0, "resetsAt": l.resets_at }))
                .collect();
            json!({
                "name": h.name,
                "windows": windows,
                "days": report.days,
                "tokens": h.total,
                "cost": h.cost,
            })
        })
        .collect();
    json!({ "plans": plans })
}

/// Reads every harness's local usage for the last `days` days (1 to 90).
#[tauri::command]
pub async fn harness_usage(days: Option<u64>) -> Result<UsageReport, AppError> {
    let days = days.unwrap_or(30);
    tokio::task::spawn_blocking(move || report(days))
        .await
        .map_err(|err| AppError::Io(err.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phones_get_only_harnesses_with_something_to_show() {
        let report = UsageReport {
            days: 7,
            generated_at: 0,
            harnesses: vec![
                base("nova", "Nova"),
                HarnessUsage {
                    rate_limits: vec![RateLimit {
                        label: "Weekly window".into(),
                        used_percent: 20.0,
                        window_minutes: None,
                        resets_at: Some(5),
                    }],
                    ..base("codex", "Codex")
                },
            ],
        };
        let value = phone_shape(&report);
        assert_eq!(value["plans"].as_array().unwrap().len(), 1);
        assert_eq!(value["plans"][0]["windows"][0]["used"], 0.2);
    }

    #[test]
    fn iso_timestamps_parse_to_unix_seconds() {
        assert_eq!(timestamp(&json!("1970-01-01T00:00:00Z")), Some(0));
        assert_eq!(
            timestamp(&json!("2024-01-01T00:00:00.123Z")),
            Some(1_704_067_200)
        );
        assert_eq!(timestamp(&json!(1_704_067_200_000u64)), Some(1_704_067_200));
    }

    #[test]
    fn claude_lines_carry_cache_tokens() {
        let line = json!({"timestamp":"2024-01-01T00:00:00Z","message":{"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":7}}});
        let (at, tokens) = claude_line(&line).unwrap();
        assert_eq!(at, Some(1_704_067_200));
        assert_eq!(
            (
                tokens.input,
                tokens.output,
                tokens.cache_read,
                tokens.cache_write
            ),
            (10, 5, 100, 7)
        );
        assert!(claude_line(&json!({"type":"user"})).is_none());
    }

    #[test]
    fn codex_takes_the_last_cumulative_total_and_rate_limits() {
        let text = [
            json!({"timestamp":"2024-01-01T00:00:00Z","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":50,"cached_input_tokens":20,"output_tokens":5}}}}),
            json!({"timestamp":"2024-01-01T00:01:00Z","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":90,"cached_input_tokens":30,"output_tokens":9,"reasoning_output_tokens":2}},"rate_limits":{"primary":{"used_percent":12.5,"window_minutes":300,"resets_in_seconds":60}}}}),
        ]
        .map(|v| v.to_string())
        .join("\n");
        let (at, total, limits) = codex_file(&text);
        let total = total.unwrap();
        assert_eq!(
            (total.input, total.cache_read, total.output, total.reasoning),
            (60, 30, 9, 2)
        );
        assert_eq!(at, Some(1_704_067_260));
        let (_, limits) = limits.unwrap();
        assert_eq!(limits[0].used_percent, 12.5);
        assert_eq!(limits[0].resets_at, Some(1_704_067_320));
    }

    #[test]
    fn pi_and_opencode_record_cost() {
        let pi = json!({"type":"message","timestamp":"2024-01-01T00:00:00Z","message":{"role":"assistant","usage":{"input":3,"output":4,"cacheRead":1,"cacheWrite":0,"cost":{"total":0.25}}}});
        assert_eq!(pi_line(&pi).unwrap().2, Some(0.25));
        let oc = json!({"role":"assistant","sessionID":"s","time":{"created":1_704_067_200_000u64},"tokens":{"input":1,"output":2,"reasoning":3,"cache":{"read":4,"write":5}},"cost":0.5});
        let (at, tokens, cost) = opencode_message(&oc).unwrap();
        assert_eq!(at, Some(1_704_067_200));
        assert_eq!(tokens.reasoning, 3);
        assert_eq!(cost, Some(0.5));
    }

    #[test]
    fn every_harness_is_reported() {
        let report = report(1);
        let ids: Vec<_> = report.harnesses.iter().map(|h| h.id.as_str()).collect();
        for (id, _) in crate::agent::cli::AGENTS {
            assert!(ids.contains(id), "{id} missing");
        }
    }
}
