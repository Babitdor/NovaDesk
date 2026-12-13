//! Connected apps through Composio's Tool Router, over its REST API.
//!
//! One session for the local user: its meta tools (COMPOSIO_SEARCH_TOOLS,
//! COMPOSIO_MULTI_EXECUTE_TOOL, …) are what a bot sees, and every call goes
//! through [policy] first. Like every other outbound call in Nova Desktop this
//! uses the system curl, with the key in a header file, never in argv.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::store::PolicyMode;
use crate::commands::settings::{capture_within, system_command};
use crate::error::AppError;
use crate::http::temp_file;

const BASE: &str = "https://backend.composio.dev/api/v3.1";
/// The single local user, as Composio knows them.
const USER: &str = "novadesk-owner";
const LIMIT: u64 = 8 * 1024 * 1024;

pub const MULTI_EXECUTE: &str = "COMPOSIO_MULTI_EXECUTE_TOOL";
const SEARCH: &str = "COMPOSIO_SEARCH_TOOLS";
/// The only tools that run without asking: they search Composio's catalog
/// and cannot act on the user's apps.
const LOOKUP: [&str; 2] = ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS"];
const SANDBOX: [&str; 2] = ["COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL"];

#[derive(Default)]
pub struct Composio {
    file: Mutex<Option<PathBuf>>,
    tools: Mutex<Option<(Instant, Vec<Value>)>>,
    catalog: Mutex<Option<(Instant, Vec<Value>)>>,
}

fn failure(message: impl Into<String>) -> AppError {
    AppError::Tools(message.into())
}

impl Composio {
    pub fn set_config_dir(&self, dir: &Path) {
        *self.file.lock().expect("composio mutex") = Some(dir.join("composio.json"));
    }

    fn config(&self) -> Value {
        self.file
            .lock()
            .expect("composio mutex")
            .as_ref()
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|raw| serde_json::from_slice(&raw).ok())
            .unwrap_or_else(|| json!({}))
    }

    fn save(&self, config: &Value) -> Result<(), AppError> {
        let path = self
            .file
            .lock()
            .expect("composio mutex")
            .clone()
            .ok_or_else(|| failure("Nova could not find its config folder."))?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| AppError::from_io(e, dir))?;
        }
        std::fs::write(&path, config.to_string()).map_err(|e| AppError::from_io(e, &path))
    }

    fn key(&self) -> Option<String> {
        self.config()["apiKey"]
            .as_str()
            .map(str::to_owned)
            .filter(|key| !key.is_empty())
    }

    pub fn configured(&self) -> bool {
        self.key().is_some()
    }

    /// Checks a key against Composio before keeping it, so a typo leaves the old one.
    pub async fn set_key(&self, key: Option<String>) -> Result<(), AppError> {
        let Some(key) = key
            .map(|key| key.trim().to_owned())
            .filter(|key| !key.is_empty())
        else {
            *self.tools.lock().expect("composio mutex") = None;
            return self.save(&json!({}));
        };
        if key.len() > 200 || key.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(failure("That does not look like a Composio API key."));
        }
        request(&key, "GET", "/toolkits?limit=1", None).await?;
        *self.tools.lock().expect("composio mutex") = None;
        self.save(&json!({ "apiKey": key }))
    }

    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, AppError> {
        let key = self.key().ok_or_else(|| {
            failure("Connected apps are off: add a Composio API key in Settings → Connections.")
        })?;
        request(&key, method, path, body).await
    }

    async fn session(&self) -> Result<String, AppError> {
        if let Some(id) = self.config()["sessionId"].as_str() {
            return Ok(id.to_owned());
        }
        let created = self
            .call(
                "POST",
                "/tool_router/session",
                Some(json!({ "user_id": USER, "manage_connections": { "enable": false } })),
            )
            .await?;
        let id = created["session_id"]
            .as_str()
            .ok_or_else(|| failure("Composio did not return a session"))?
            .to_owned();
        let mut config = self.config();
        config["sessionId"] = json!(id);
        self.save(&config)?;
        Ok(id)
    }

    /// The session's tools as MCP tool entries, cached for ten minutes.
    pub async fn tools(&self) -> Result<Vec<Value>, AppError> {
        if let Some((at, tools)) = self.tools.lock().expect("composio mutex").as_ref() {
            if at.elapsed() < Duration::from_secs(600) {
                return Ok(tools.clone());
            }
        }
        let session = self.session().await?;
        let mut tools = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..10 {
            let page = self
                .call(
                    "GET",
                    &format!(
                        "/tool_router/session/{session}/tools?limit=100{}",
                        cursor
                            .as_deref()
                            .map(|c| format!("&cursor={c}"))
                            .unwrap_or_default()
                    ),
                    None,
                )
                .await?;
            for item in page["items"].as_array().into_iter().flatten() {
                let Some(slug) = item["slug"].as_str() else {
                    continue;
                };
                let mut schema = if item["input_parameters"].is_object() {
                    item["input_parameters"].clone()
                } else {
                    json!({"type": "object"})
                };
                relax(slug, &mut schema);
                tools.push(json!({
                    "name": slug,
                    "description": item["description"].as_str().unwrap_or(""),
                    "inputSchema": schema,
                }));
            }
            cursor = page["next_cursor"].as_str().map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        *self.tools.lock().expect("composio mutex") = Some((Instant::now(), tools.clone()));
        Ok(tools)
    }

    pub async fn execute(&self, slug: &str, arguments: Value) -> Result<Value, AppError> {
        let session = self.session().await?;
        let raw = self
            .call(
                "POST",
                &format!("/tool_router/session/{session}/execute"),
                Some(json!({ "tool_slug": slug, "arguments": arguments })),
            )
            .await?;
        let completed = raw["error"].is_null()
            && matches!(raw["result_type"].as_str(), Some("completed") | None);
        if completed {
            return Ok(raw["data"].clone());
        }
        let error = if raw["error"].is_null() {
            &raw["message"]
        } else {
            &raw["error"]
        };
        Ok(json!({ "error": error, "result": raw["result_type"] }))
    }

    /// A hosted link where the user connects `toolkit`.
    pub async fn connect_link(&self, toolkit: &str) -> Result<String, AppError> {
        let session = self.session().await?;
        let link = self
            .call(
                "POST",
                &format!("/tool_router/session/{session}/link"),
                Some(json!({ "toolkit": toolkit })),
            )
            .await?;
        *self.tools.lock().expect("composio mutex") = None;
        link["redirect_url"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| failure("Composio did not return a connect link"))
    }

    /// Every Composio toolkit, most used first, cached for an hour (ported
    /// from NovaBot's catalog): `[{ slug, name, description, categories, noAuth }]`.
    pub async fn catalog(&self) -> Result<Vec<Value>, AppError> {
        if let Some((at, apps)) = self.catalog.lock().expect("composio mutex").as_ref() {
            if at.elapsed() < Duration::from_secs(3600) {
                return Ok(apps.clone());
            }
        }
        let mut apps = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..3 {
            let page = self
                .call(
                    "GET",
                    &format!(
                        "/toolkits?sort_by=usage&limit=500{}",
                        cursor
                            .as_deref()
                            .map(|c| format!("&cursor={c}"))
                            .unwrap_or_default()
                    ),
                    None,
                )
                .await?;
            for item in page["items"].as_array().into_iter().flatten() {
                let categories: Vec<Value> = item["meta"]["categories"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|c| c["name"].as_str().or_else(|| c["id"].as_str()))
                    .map(|c| json!(c))
                    .collect();
                apps.push(json!({
                    "slug": item["slug"],
                    "name": item["name"],
                    "description": item["meta"]["description"].as_str().unwrap_or(""),
                    "categories": categories,
                    "noAuth": item["no_auth"].as_bool().unwrap_or(false),
                }));
            }
            cursor = page["next_cursor"].as_str().map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        *self.catalog.lock().expect("composio mutex") = Some((Instant::now(), apps.clone()));
        Ok(apps)
    }

    pub async fn toolkit(&self, slug: &str) -> Result<Value, AppError> {
        let info = self.call("GET", &format!("/toolkits/{slug}"), None).await?;
        Ok(json!({
            "slug": info["slug"].as_str().unwrap_or(slug),
            "name": info["name"].as_str().unwrap_or(slug),
            "logo": info["meta"]["logo"],
        }))
    }

    /// Connections of the local user: `[{ id, toolkit, status }]`.
    pub async fn connections(&self) -> Result<Vec<Value>, AppError> {
        let list = self
            .call(
                "GET",
                &format!("/connected_accounts?user_ids={USER}&limit=200"),
                None,
            )
            .await?;
        Ok(list["items"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|item| {
                json!({
                    "id": item["id"],
                    "toolkit": item["toolkit"]["slug"],
                    "status": item["status"],
                })
            })
            .collect())
    }

    pub async fn connected_toolkits(&self) -> Vec<String> {
        let mut slugs: Vec<String> = self
            .connections()
            .await
            .unwrap_or_default()
            .iter()
            .filter(|c| c["status"] == "ACTIVE")
            .filter_map(|c| c["toolkit"].as_str().map(str::to_owned))
            .collect();
        slugs.sort();
        slugs.dedup();
        slugs
    }

    pub async fn disconnect(&self, toolkit: &str) -> Result<(), AppError> {
        for connection in self.connections().await? {
            if connection["toolkit"] == toolkit {
                if let Some(id) = connection["id"].as_str() {
                    self.call("DELETE", &format!("/connected_accounts/{id}"), None)
                        .await?;
                }
            }
        }
        *self.tools.lock().expect("composio mutex") = None;
        Ok(())
    }
}

async fn request(
    key: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> Result<Value, AppError> {
    let header = temp_file(
        "composio",
        ".hdr",
        format!("x-api-key: {key}\r\n").as_bytes(),
    )?;
    let body_file = match &body {
        Some(body) => Some(temp_file("composio", ".json", body.to_string().as_bytes())?),
        None => None,
    };
    let mut command = system_command("curl");
    command.args([
        "-q",
        "--silent",
        "--show-error",
        "--proto",
        "=https",
        "--max-time",
        "300",
        "--max-filesize",
        &LIMIT.to_string(),
        "--user-agent",
        "NovaDesktop",
        "-X",
        method,
        "-H",
        "Accept: application/json",
        "--write-out",
        "\n%{http_code}",
    ]);
    command
        .arg("-H")
        .arg(format!("@{}", header.path().display()));
    if let Some(file) = &body_file {
        command
            .args(["-H", "Content-Type: application/json", "--data-binary"])
            .arg(format!("@{}", file.path().display()));
    }
    command.arg("--").arg(format!("{BASE}{path}"));
    // Curl gives up first (300 s), so a slow app action reports a real error.
    let raw = capture_within(command, LIMIT + 16, Duration::from_secs(310))
        .await
        .map_err(|_| failure("Could not reach Composio. Check the connection and try again."))?;
    let text = String::from_utf8_lossy(&raw);
    let (body, status) = match text.rsplit_once('\n') {
        Some((body, code)) => (body, code.trim().parse::<u16>().unwrap_or(0)),
        None => (text.as_ref(), 0),
    };
    let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    match status {
        200..=299 => Ok(value),
        401 | 403 => Err(failure("Composio rejected the API key.")),
        _ => Err(failure(format!(
            "Composio answered {status}: {}",
            value["error"]["message"]
                .as_str()
                .or(value["message"].as_str())
                .unwrap_or("no details")
        ))),
    }
}

/// What a tool call needs before it runs.
#[derive(Debug, PartialEq)]
pub enum Decision {
    Allow,
    Block(String),
    /// Ask the owner about these slugs (empty: ask about the call as a whole,
    /// and "Always allow" stores nothing).
    Ask {
        title: String,
        asks: Vec<String>,
    },
}

/// The app actions a multi-execute call names, and whether that list is
/// everything it would do. Every spelling of the list and the slug is read:
/// reading too many only means asking about more.
pub fn batch_actions(arguments: &Value) -> (Vec<String>, bool) {
    let lists: Vec<&Vec<Value>> = ["tools", "tool_calls", "actions"]
        .iter()
        .filter_map(|key| arguments[key].as_array())
        .collect();
    let mut complete = lists.iter().any(|list| !list.is_empty());
    let mut slugs = Vec::new();
    for item in lists.into_iter().flatten() {
        let found: Vec<String> = ["tool_slug", "slug", "name", "tool"]
            .iter()
            .filter_map(|key| item[key].as_str())
            .map(|slug| slug.trim().to_uppercase())
            .filter(|slug| !slug.is_empty())
            .collect();
        if found.is_empty() {
            complete = false;
        }
        for slug in found {
            if !slugs.contains(&slug) {
                slugs.push(slug);
            }
        }
    }
    (slugs, complete)
}

/// Composio's own tools, as the model sees them: a field it cannot know about is
/// optional and [prepare] fills it. In real bot transcripts 7 of 17 multi-execute
/// calls failed on a required `sync_response_to_workbench`, and searches tried an
/// `apps` argument that does not exist.
pub fn relax(slug: &str, schema: &mut Value) {
    match slug.to_uppercase().as_str() {
        MULTI_EXECUTE => {
            if let Some(required) = schema["required"].as_array_mut() {
                required.retain(|name| name != "sync_response_to_workbench");
            }
        }
        SEARCH => {
            if let Some(properties) = schema["properties"].as_object_mut() {
                properties.entry("apps").or_insert(json!({
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Optional app slugs to look in, such as [\"gmail\"]. Naming the app inside use_case works too."
                }));
            }
        }
        _ => {}
    }
}

/// Fills what [relax] made optional, before the call goes to Composio.
pub fn prepare(slug: &str, arguments: &mut Value) {
    let Some(object) = arguments.as_object_mut() else {
        return;
    };
    match slug.to_uppercase().as_str() {
        MULTI_EXECUTE => {
            object
                .entry("sync_response_to_workbench")
                .or_insert(json!(false));
        }
        SEARCH => {
            // `apps` is ours: Composio takes the app in each use case, so fold it in.
            let apps: Vec<String> = object
                .remove("apps")
                .as_ref()
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|app| app.as_str().map(str::to_owned))
                .collect();
            if apps.is_empty() {
                return;
            }
            for query in object
                .get_mut("queries")
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                let Some(use_case) = query["use_case"].as_str() else {
                    continue;
                };
                let lower = use_case.to_lowercase();
                let missing: Vec<&str> = apps
                    .iter()
                    .map(String::as_str)
                    .filter(|app| !lower.contains(&app.to_lowercase()))
                    .collect();
                if !missing.is_empty() {
                    query["use_case"] = json!(format!("{use_case} (in {})", missing.join(", ")));
                }
            }
        }
        _ => {}
    }
}

pub fn humanize(slug: &str) -> String {
    let mut parts = slug.split('_');
    let app = parts.next().unwrap_or_default();
    let app =
        app[..1.min(app.len())].to_string() + &app.get(1..).unwrap_or_default().to_lowercase();
    format!(
        "{app}: {}",
        parts.collect::<Vec<_>>().join(" ").to_lowercase()
    )
}

/// Ported from NovaBot's policyFor: lookups run, any app action asks until
/// the owner chose Always allow for it, a blocked action blocks its batch.
pub fn policy(
    mode: impl Fn(&str) -> Option<PolicyMode>,
    tool: &str,
    arguments: &Value,
) -> Decision {
    let name = tool.to_uppercase();
    let mode_of = |slug: &str| {
        mode(slug).unwrap_or(if LOOKUP.contains(&slug) {
            PolicyMode::AlwaysAllow
        } else {
            PolicyMode::NeedsApproval
        })
    };
    let mut slugs = vec![name.clone()];
    if name == MULTI_EXECUTE {
        let (actions, complete) = batch_actions(arguments);
        if !complete || actions.iter().any(|slug| slug == MULTI_EXECUTE) {
            return Decision::Ask {
                title: "Composio: run actions in your connected apps".into(),
                asks: Vec::new(),
            };
        }
        slugs = actions;
    }
    let mut asks = Vec::new();
    for slug in &slugs {
        match mode_of(slug) {
            PolicyMode::Blocked => return Decision::Block(humanize(slug)),
            PolicyMode::AlwaysAllow => {}
            PolicyMode::NeedsApproval => asks.push(slug.clone()),
        }
    }
    if asks.is_empty() {
        return Decision::Allow;
    }
    let title = if asks.len() > 1 {
        format!("Apps: run {} actions", asks.len())
    } else if SANDBOX.contains(&asks[0].as_str()) {
        "Composio: run code that can use your connected apps".into()
    } else {
        humanize(&asks[0])
    };
    Decision::Ask { title, asks }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn none(_: &str) -> Option<PolicyMode> {
        None
    }

    #[test]
    fn lookups_run_and_actions_ask() {
        assert_eq!(
            policy(none, "COMPOSIO_SEARCH_TOOLS", &json!({})),
            Decision::Allow
        );
        assert_eq!(
            policy(none, "gmail_send_email", &json!({})),
            Decision::Ask {
                title: "Gmail: send email".into(),
                asks: vec!["GMAIL_SEND_EMAIL".into()]
            }
        );
        assert!(matches!(
            policy(none, "COMPOSIO_REMOTE_WORKBENCH", &json!({})),
            Decision::Ask { title, .. } if title.contains("run code")
        ));
    }

    #[test]
    fn a_batch_asks_once_for_each_action_and_honours_policies() {
        let batch = json!({"tools": [
            {"tool_slug": "GMAIL_FETCH_EMAILS", "arguments": {}},
            {"tool_slug": "slack_send_message"},
        ]});
        let allow_gmail =
            |slug: &str| (slug == "GMAIL_FETCH_EMAILS").then_some(PolicyMode::AlwaysAllow);
        assert_eq!(
            policy(allow_gmail, MULTI_EXECUTE, &batch),
            Decision::Ask {
                title: "Slack: send message".into(),
                asks: vec!["SLACK_SEND_MESSAGE".into()]
            }
        );
        let block_slack =
            |slug: &str| (slug == "SLACK_SEND_MESSAGE").then_some(PolicyMode::Blocked);
        assert!(matches!(
            policy(block_slack, MULTI_EXECUTE, &batch),
            Decision::Block(_)
        ));
    }

    #[test]
    fn the_model_is_not_asked_for_what_the_app_can_fill() {
        let mut schema = json!({
            "properties": { "tools": {}, "sync_response_to_workbench": {} },
            "required": ["tools", "sync_response_to_workbench"]
        });
        relax("composio_multi_execute_tool", &mut schema);
        assert_eq!(schema["required"], json!(["tools"]));

        let mut call = json!({ "tools": [{ "tool_slug": "GMAIL_FETCH_EMAILS" }] });
        prepare(MULTI_EXECUTE, &mut call);
        assert_eq!(call["sync_response_to_workbench"], json!(false));
        // A value the model chose is kept.
        let mut chosen = json!({ "tools": [], "sync_response_to_workbench": true });
        prepare(MULTI_EXECUTE, &mut chosen);
        assert_eq!(chosen["sync_response_to_workbench"], json!(true));
    }

    #[test]
    fn a_search_may_name_apps_and_they_become_part_of_each_use_case() {
        let mut schema = json!({ "properties": { "queries": {} }, "required": ["queries"] });
        relax(SEARCH, &mut schema);
        assert!(schema["properties"]["apps"].is_object());
        assert_eq!(schema["required"], json!(["queries"]));

        let mut call = json!({
            "apps": ["gmail", "slack"],
            "queries": [{ "use_case": "list unread emails in Gmail" }, { "use_case": "post a note" }]
        });
        prepare(SEARCH, &mut call);
        assert!(call.get("apps").is_none());
        assert_eq!(
            call["queries"][0]["use_case"],
            "list unread emails in Gmail (in slack)"
        );
        assert_eq!(
            call["queries"][1]["use_case"],
            "post a note (in gmail, slack)"
        );
        // Other tools are left alone.
        let mut other = json!({ "a": 1 });
        prepare("GMAIL_SEND_EMAIL", &mut other);
        assert_eq!(other, json!({ "a": 1 }));
    }

    #[test]
    fn an_unreadable_or_nested_batch_asks_as_a_whole() {
        for args in [
            json!({}),
            json!({"tools": [{"arguments": {}}]}),
            json!({"tools": [{"tool_slug": MULTI_EXECUTE}]}),
        ] {
            assert_eq!(
                policy(|_| Some(PolicyMode::AlwaysAllow), MULTI_EXECUTE, &args),
                Decision::Ask {
                    title: "Composio: run actions in your connected apps".into(),
                    asks: vec![]
                }
            );
        }
    }
}
