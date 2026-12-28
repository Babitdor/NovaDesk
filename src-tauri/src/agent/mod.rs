pub mod cli;
pub mod local;
pub mod models;
pub mod nova;
pub mod permissions;
pub mod process;
pub mod protocol;
pub mod requests;
pub mod teams;

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use tauri::ipc::Channel;
use tokio_util::sync::CancellationToken;

use crate::error::AppError;
use crate::events::{AgentEvent, FinishReason};
use crate::workspace::WorkspaceGuard;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The stream a backend writes to. One channel per turn.
pub type EventSink = Channel<AgentEvent>;

/// Name used when no specific backend is requested.
pub const DEFAULT_BACKEND: &str = "nova";

/// Everything a backend needs for one turn, built by the command layer so a
/// backend never resolves paths, tokens or capabilities itself.
pub struct TurnRequest {
    pub turn_id: String,
    pub read_only: bool,
    pub prompt: String,
    pub workspace: Option<WorkspaceGuard>,
    pub chat_id: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub session: Option<String>,
    pub trust_workspace: bool,
    pub personality: Option<Personality>,
    /// The request file this turn may write, passed to the harness as
    /// `NOVA_DESKTOP_REQUESTS`. Keyed by task (not by turn) so a reused session
    /// keeps a valid path for as long as it lives.
    pub requests_file: Option<std::path::PathBuf>,
    /// Nova Desktop Tools, when this launch is hosting them. A backend that
    /// cannot be told about an MCP server ignores it; the registry says which
    /// ones those are, so the pane never claims otherwise.
    pub tools: Option<crate::tools::Bridge>,
    /// Set for a bot's turn (see bots/): its own memory, session and computer.
    pub bot: Option<BotLaunch>,
}

/// What makes a Nova process a particular bot. Only the Nova backend reads it.
#[derive(Clone, Debug, PartialEq)]
pub struct BotLaunch {
    /// `--agent`: the bot's memory store.
    pub agent_name: String,
    /// `--continue`: the Nova session to resume when the process starts.
    pub resume: Option<String>,
    /// NOVA_COMPUTER_ID and NOVA_BOT_LIBRARY.
    pub env: Vec<(String, String)>,
}

impl TurnRequest {
    pub fn system_prompt(&self) -> String {
        desktop_instructions(
            self.personality.as_ref(),
            self.tools.is_some(),
            self.read_only,
        )
    }
}

/// The generative-UI protocol (src/lib/genui.ts reads it): fenced blocks the
/// chat draws as components, and artifacts that open beside the chat.
const GENUI: &str = "\n\nRich replies: this chat renders some fenced code blocks as interactive UI. Use one only when it shows something better than prose (data, comparisons, steps, choices, a page or app); answer ordinary questions in plain Markdown. Each block's body is strict JSON unless noted:
- ```chart {\"type\":\"bar|line|area|pie|donut|scatter\",\"title\":\"\",\"labels\":[\"Q1\",\"Q2\"],\"series\":[{\"name\":\"Sales\",\"data\":[3,5]}],\"unit\":\"\",\"stacked\":false} (scatter data: [[x,y],...])
- ```table {\"title\":\"\",\"columns\":[\"Name\",\"Score\"],\"rows\":[[\"a\",1]],\"editable\":false} or CSV with a header row
- ```cards {\"items\":[{\"title\":\"\",\"subtitle\":\"\",\"badge\":\"\",\"body\":\"markdown\",\"bullets\":[],\"stats\":[{\"label\":\"\",\"value\":\"\"}],\"highlight\":false,\"send\":\"message sent when chosen\"}]}
- ```timeline {\"items\":[{\"time\":\"\",\"title\":\"\",\"body\":\"\",\"status\":\"done|active|todo\"}]}
- ```progress {\"items\":[{\"label\":\"\",\"value\":40,\"max\":100}]}
- ```kanban {\"columns\":[{\"title\":\"To do\",\"cards\":[{\"title\":\"\",\"body\":\"\",\"tag\":\"\"}]}]}
- ```mindmap {\"root\":{\"label\":\"\",\"children\":[{\"label\":\"\",\"children\":[]}]}}
- ```form {\"title\":\"\",\"fields\":[{\"name\":\"\",\"label\":\"\",\"type\":\"text|number|textarea|select|radio|checkbox|slider|date\",\"options\":[],\"min\":0,\"max\":10,\"value\":\"\"}],\"submit\":\"Send\"} (the user's answers come back as their next message)
- ```choices {\"prompt\":\"\",\"options\":[{\"label\":\"\",\"send\":\"message sent on click\"}]}
- ```tabs / ```accordion {\"items\":[{\"label\":\"\",\"content\":\"markdown, or a component object such as {\\\"component\\\":\\\"chart\\\", ...}\"}]}
- ```callout {\"tone\":\"info|success|warning|danger\",\"title\":\"\",\"body\":\"\"}
- ```map {\"places\":[{\"name\":\"\",\"lat\":0,\"lon\":0}],\"zoom\":13}; ```media {\"kind\":\"image|video|audio\",\"src\":\"https://...\",\"caption\":\"\"}; ```file {\"path\":\"workspace path\"}
- ```mermaid and ```math take plain Mermaid or LaTeX; inline math is \\( ... \\) and display math $$ ... $$. ```html and ```svg code blocks get a live preview, and ```js blocks a Run button that shows their console output.
For a substantial standalone deliverable the user will view, use, or iterate on (a web page, app, game, calculator, dashboard, document, slide deck, diagram, or long code file), write an artifact instead: ```artifact id=short-id title=\"Readable title\" kind=html|react|markdown|slides|svg|mermaid|code language=python (language only for code). The body is the complete source. html is a full page; react is one TSX/JSX module whose default export is the root component (React 19, Tailwind classes work, other npm packages import from esm.sh). slides is Markdown with --- between slides. Artifacts run sandboxed with no network access: inline the data they need. An artifact can call window.nova.send(text) to offer a message to this chat; the user confirms before it is sent. To change an artifact, write it again in full under the same id; that becomes its next version. Keep explanation outside the block and short.";

/// The OpenUI Lang guide, generated from src/lib/openui-schema.ts by
/// `npm run openui:prompt`.
const OPENUI: &str = include_str!("openui.txt");

pub(super) fn desktop_instructions(
    profile: Option<&Personality>,
    tools: bool,
    read_only: bool,
) -> String {
    // A bot's instructions describe its own tools; the task-chat text would
    // point it at the board and the embedded browser instead.
    if let Some(profile) = profile.filter(|profile| profile.role == crate::bots::BOT_ROLE) {
        return profile.system_prompt.clone();
    }
    let mut text = String::from("You are running inside Nova Desktop, a graphical desktop app. The user is chatting in its task conversation, not a standalone CLI. References to this app, its tasks, board, files, terminal, or browser mean Nova Desktop's visible interface. Answer the user in this conversation.");
    if read_only {
        text.push_str(" This is an enforced read-only investigation. Desktop tools are withheld. Return findings without editing files or attempting Desktop actions.");
    } else if tools {
        text.push_str(" Desktop integration is configured through the nova-desktop MCP server (displayed as nova_desktop in some harnesses). For requested Desktop actions, discover its tools through your harness's tool-discovery mechanism and use the advertised names and schemas. Use list_tasks/read_task for the app's task list and conversations, create_task/rename_task/set_task_stage for its visible tasks and board, open_file/open_terminal for its panes, open_browser/read_browser/browser_click/browser_type/browser_press/browser_select/browser_scroll/browser_wait/capture_browser for its embedded browser, and ask_user to put a question to the user in the app when a decision is genuinely theirs. Your built-in task checklist is not the Desktop task list. Use the Desktop tools for these actions rather than suggesting CLI slash commands, editing the app's storage, or opening a separate browser. Do not ask the user to configure or enable tools that are already exposed. If discovery or a call fails, report the actual limitation; never claim a UI change without a successful tool result. Use tools when the requested action calls for them, not for ordinary conversational answers.");
    } else {
        text.push_str(" No Desktop tool bridge is provided for this session. Do not claim access to the app's tasks, board, or browser. If asked to act on them, explain that Desktop tools are unavailable and point to Settings > Tools.");
    }
    text.push_str(GENUI);
    text.push_str("\n\n");
    text.push_str(OPENUI);
    if let Some(profile) = profile {
        text.push_str("\n\nRole instructions:\n");
        text.push_str(&profile.system_prompt);
    }
    text
}

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Personality {
    pub role: String,
    pub system_prompt: String,
}

impl Personality {
    pub fn validate(&self, harness: &str) -> Result<(), AppError> {
        let supported = matches!(
            self.role.as_str(),
            "nova" | "serena" | "ralph" | "nora" | "bambi"
        ) && cli::AGENTS.iter().any(|&(id, _)| id == harness);
        if !supported
            || self.system_prompt.trim().is_empty()
            || self.system_prompt.len() > 8192
            || self.system_prompt.contains('\0')
        {
            return Err(AppError::Agent(
                "Invalid personality instructions or unsupported harness".into(),
            ));
        }
        Ok(())
    }
}

/// The swap point of the whole app.
///
/// A sidecar process or an HTTP/SSE backend is a new file implementing this
/// trait plus one `register` call in `AppState::new`; no command and no React
/// component changes.
pub trait AgentBackend: Send + Sync {
    fn capabilities(&self) -> protocol::Capabilities {
        protocol::Capabilities::default()
    }
    /// Drives one turn. Must return promptly once `cancel` fires and must not
    /// outlive it. Must not emit `TurnFinished`: `drive_turn` does that once.
    fn start<'a>(
        &'a self,
        req: TurnRequest,
        sink: EventSink,
        cancel: CancellationToken,
    ) -> BoxFut<'a, Result<FinishReason, AppError>>;

    fn steer<'a>(&'a self, _turn_id: &'a str, _text: &'a str) -> BoxFut<'a, Result<(), AppError>> {
        Box::pin(async {
            Err(AppError::Tools(
                "this harness does not accept mid-turn input; use queue_message".into(),
            ))
        })
    }

    /// Answers an `ApprovalRequired` event. Backends that never ask for a
    /// decision keep this default and reject the call instead of pretending.
    fn respond<'a>(
        &'a self,
        _interrupt_id: String,
        _reply: crate::events::InterruptReply,
    ) -> BoxFut<'a, Result<(), AppError>> {
        Box::pin(async {
            Err(AppError::Agent(
                "this backend does not accept approvals".to_string(),
            ))
        })
    }

    /// Spawns a warm session for the workspace so the first turn skips the
    /// boot. Only called for trusted workspaces; backends without a persistent
    /// process keep this no-op.
    fn prewarm<'a>(&'a self, _req: TurnRequest) -> BoxFut<'a, Result<(), AppError>> {
        Box::pin(async { Ok(()) })
    }
}

/// Runs a turn. The command sends its closing event after releasing the active slot.
pub async fn drive_turn(
    agent: &dyn AgentBackend,
    req: TurnRequest,
    sink: EventSink,
    cancel: CancellationToken,
) -> FinishReason {
    let _ = sink.send(AgentEvent::TurnStarted);
    // A leftover request from an earlier turn must not fire now, so the file is
    // cleared before the turn and read only after it: a harness cannot start work
    // while it is still mid-turn, and a restart cannot replay an old request.
    let requests_file = req.requests_file.clone();
    if let Some(path) = &requests_file {
        requests::clear(path);
    }
    let reason = match agent.start(req, sink.clone(), cancel).await {
        Ok(reason) => reason,
        Err(err) => {
            let _ = sink.send(AgentEvent::TurnError {
                message: err.to_string(),
                kind: err.kind().to_owned(),
            });
            FinishReason::Failed
        }
    };
    if let Some(path) = &requests_file {
        for request in if reason == FinishReason::Completed {
            requests::read(path)
        } else {
            Vec::new()
        } {
            let event = match request {
                requests::Request::Wakeup {
                    prompt,
                    agent,
                    after_seconds,
                } => AgentEvent::WakeupRequested {
                    prompt,
                    agent,
                    after_seconds,
                },
                requests::Request::ThreadMessage { thread, text } => {
                    AgentEvent::ThreadMessage { thread, text }
                }
            };
            let _ = sink.send(event);
        }
        requests::clear(path);
    }
    reason
}

/// Name → backend, so adding a backend never touches the command signatures.
#[derive(Clone, Default)]
pub struct AgentRegistry {
    backends: HashMap<String, Arc<dyn AgentBackend>>,
}

impl AgentRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, name: impl Into<String>, backend: Arc<dyn AgentBackend>) {
        self.backends.insert(name.into(), backend);
    }

    pub fn get(&self, id: &str) -> Result<Arc<dyn AgentBackend>, AppError> {
        self.backends
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::Agent(format!("Unknown agent: {id}")))
    }
}

#[cfg(test)]
mod context_tests {
    use super::*;

    #[test]
    fn ordinary_chats_get_host_context_and_concrete_desktop_actions() {
        let prompt = desktop_instructions(None, true, false);
        assert!(prompt.starts_with("You are running inside Nova Desktop"));
        assert!(prompt.contains("create_task/rename_task"));
        assert!(prompt.contains("```openui-lang"));
        // Passed on a command line: leave room under Windows' 32767 characters.
        assert!(prompt.len() < 16_000, "{}", prompt.len());
        assert!(prompt.contains("embedded browser"));
        assert!(prompt.contains("built-in task checklist is not the Desktop task list"));
        assert!(prompt.contains("never claim a UI change without a successful tool result"));
    }

    #[test]
    fn unavailable_and_read_only_sessions_do_not_advertise_desktop_actions() {
        for (tools, read_only) in [(false, false), (false, true), (true, true)] {
            let prompt = desktop_instructions(None, tools, read_only);
            assert!(prompt.contains("Nova Desktop"));
            assert!(!prompt.contains("create_task"));
            assert!(!prompt.contains("discover its tools"));
            assert_eq!(prompt.contains("enforced read-only"), read_only);
        }
    }

    #[test]
    fn role_instructions_extend_host_context_and_invalidate_cached_context() {
        let mut profile = Personality {
            role: "serena".into(),
            system_prompt: "Inspect the project.".into(),
        };
        let first = desktop_instructions(Some(&profile), true, false);
        assert!(first.starts_with("You are running inside Nova Desktop"));
        assert!(first.ends_with("Inspect the project."));
        profile.system_prompt = "Inspect a different scope.".into();
        assert_ne!(first, desktop_instructions(Some(&profile), true, false));
        assert_ne!(first, desktop_instructions(Some(&profile), false, false));
    }
}
