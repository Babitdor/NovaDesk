//! Bots: a team of persistent agents, each run by its own `nova --mode pipe`
//! process, with its own memory (`--agent bot-<id>`), its own retained VM
//! (`NOVA_COMPUTER_ID`), a Library, routines, group chats and connected apps.
//! Ported from the standalone NovaBot app, which ran the same features on
//! Hermes.

pub mod composio;
pub mod phone;
pub mod prompt;
pub mod routines;
pub mod runner;
pub mod screen;
pub mod store;
pub mod tools;

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::json;
use tauri::AppHandle;
use tokio::sync::{mpsc, oneshot, Semaphore};
use tokio_util::sync::CancellationToken;

use crate::agent::nova::NovaAgent;
use crate::agent::AgentBackend;
use crate::error::AppError;
use runner::Trigger;
use store::{now_ms, Entry, Store};

/// The tool-scope role that marks a bot's session.
pub const BOT_ROLE: &str = "bot";
/// ponytail: at most three bot turns run at once; make it a setting if users want more.
const CONCURRENT_TURNS: usize = 3;
/// How long an approval card waits for the owner.
const APPROVAL_WAIT: Duration = Duration::from_secs(30 * 60);

/// Bot ids are lowercase hex, so `bot-<id>` is a valid NOVA_COMPUTER_ID.
pub fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..16].to_owned()
}

pub fn scope_chat(bot_id: &str) -> String {
    format!("bot:{bot_id}")
}

/// The bot a tool scope belongs to, if it is a bot's.
pub fn scope_bot(scope: &crate::tools::ToolScope) -> Option<&str> {
    (scope.role.as_deref() == Some(BOT_ROLE))
        .then(|| scope.chat_id.strip_prefix("bot:"))
        .flatten()
}

struct Live {
    turn: String,
    cancel: CancellationToken,
    depth: u32,
}

struct PendingApproval {
    bot_id: String,
    reply: oneshot::Sender<String>,
}

#[derive(Default)]
struct Inner {
    store: OnceLock<Store>,
    app: OnceLock<AppHandle>,
    composio: composio::Composio,
    agents: Mutex<HashMap<String, Arc<NovaAgent>>>,
    queues: Mutex<HashMap<String, mpsc::UnboundedSender<Trigger>>>,
    live: Mutex<HashMap<String, Live>>,
    /// Turns that ended for the owner (stay_silent, a question card).
    silent: Mutex<HashSet<String>>,
    /// Turns whose Nova process reported a session.
    sessions: Mutex<HashSet<String>>,
    /// Nova's own pending interrupt, by bot: the view asks for it again
    /// whenever it shows the bot, as it only hears the live event once.
    interrupts: Mutex<HashMap<String, crate::events::AgentEvent>>,
    approvals: Mutex<HashMap<String, PendingApproval>>,
    slots: OnceLock<Semaphore>,
    /// Where each bot's live screen is served, once asked for.
    previews: Mutex<HashMap<String, screen::Preview>>,
}

#[derive(Clone, Default)]
pub struct BotsState {
    inner: Arc<Inner>,
}

impl BotsState {
    /// Opens the store and starts the routine clock. Called once from setup.
    pub fn init(&self, app: AppHandle, data_dir: &Path, config_dir: &Path) {
        let _ = self.inner.store.set(Store::open(data_dir.join("bots")));
        let _ = self.inner.app.set(app);
        self.inner.composio.set_config_dir(config_dir);
        let bots = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut clock = tokio::time::interval(Duration::from_secs(20));
            loop {
                clock.tick().await;
                bots.run_due_routines(now_ms() as i64);
            }
        });
    }

    pub fn store(&self) -> &Store {
        self.inner.store.get().expect("bots store opened in setup")
    }

    pub fn ready(&self) -> bool {
        self.inner.store.get().is_some()
    }

    pub fn app(&self) -> Option<AppHandle> {
        self.inner.app.get().cloned()
    }

    pub fn composio(&self) -> &composio::Composio {
        &self.inner.composio
    }

    fn slots(&self) -> &Semaphore {
        self.inner
            .slots
            .get_or_init(|| Semaphore::new(CONCURRENT_TURNS))
    }

    fn agent(&self, bot_id: &str) -> Arc<NovaAgent> {
        self.inner
            .agents
            .lock()
            .expect("bot agents mutex")
            .entry(bot_id.to_owned())
            .or_default()
            .clone()
    }

    fn queue(&self, bot_id: &str) -> mpsc::UnboundedSender<Trigger> {
        let mut queues = self.inner.queues.lock().expect("bot queues mutex");
        if let Some(queue) = queues.get(bot_id).filter(|queue| !queue.is_closed()) {
            return queue.clone();
        }
        let (sender, receiver) = mpsc::unbounded_channel();
        queues.insert(bot_id.to_owned(), sender.clone());
        tauri::async_runtime::spawn(runner::worker(self.clone(), bot_id.to_owned(), receiver));
        sender
    }

    fn begin(&self, bot_id: &str, turn: &str, cancel: CancellationToken, depth: u32) {
        self.inner.live.lock().expect("bot live mutex").insert(
            bot_id.to_owned(),
            Live {
                turn: turn.to_owned(),
                cancel,
                depth,
            },
        );
    }

    fn finish(&self, bot_id: &str, turn: &str) {
        let mut live = self.inner.live.lock().expect("bot live mutex");
        if live.get(bot_id).is_some_and(|live| live.turn == turn) {
            live.remove(bot_id);
        }
        self.inner
            .interrupts
            .lock()
            .expect("bot interrupts mutex")
            .remove(bot_id);
    }

    fn forget_turn(&self, turn: &str) {
        self.inner
            .silent
            .lock()
            .expect("bot silent mutex")
            .remove(turn);
        self.inner
            .sessions
            .lock()
            .expect("bot sessions mutex")
            .remove(turn);
    }

    fn note_session(&self, turn: &str) {
        self.inner
            .sessions
            .lock()
            .expect("bot sessions mutex")
            .insert(turn.to_owned());
    }

    fn saw_session(&self, turn: &str) -> bool {
        self.inner
            .sessions
            .lock()
            .expect("bot sessions mutex")
            .contains(turn)
    }

    pub fn set_silent(&self, turn: &str) {
        self.inner
            .silent
            .lock()
            .expect("bot silent mutex")
            .insert(turn.to_owned());
    }

    fn is_silent(&self, turn: &str) -> bool {
        self.inner
            .silent
            .lock()
            .expect("bot silent mutex")
            .contains(turn)
    }

    fn note_interrupt(&self, bot_id: &str, event: &crate::events::AgentEvent) {
        self.inner
            .interrupts
            .lock()
            .expect("bot interrupts mutex")
            .insert(bot_id.to_owned(), event.clone());
    }

    /// The approval or question the bot's running turn is waiting on.
    pub fn pending_interrupt(&self, bot_id: &str) -> Option<crate::events::AgentEvent> {
        self.inner
            .interrupts
            .lock()
            .expect("bot interrupts mutex")
            .get(bot_id)
            .cloned()
    }

    /// The running turn's cancel token, for the tool endpoint.
    pub fn cancel_token(&self, turn: &str) -> Option<CancellationToken> {
        self.inner
            .live
            .lock()
            .expect("bot live mutex")
            .values()
            .find(|live| live.turn == turn)
            .map(|live| live.cancel.clone())
    }

    /// The bot hop count of a running turn.
    pub fn depth(&self, bot_id: &str) -> u32 {
        self.inner
            .live
            .lock()
            .expect("bot live mutex")
            .get(bot_id)
            .map_or(0, |live| live.depth)
    }

    pub fn running(&self) -> Vec<String> {
        self.inner
            .live
            .lock()
            .expect("bot live mutex")
            .keys()
            .cloned()
            .collect()
    }

    pub fn cancel(&self, bot_id: &str) -> bool {
        self.inner
            .live
            .lock()
            .expect("bot live mutex")
            .get(bot_id)
            .map(|live| live.cancel.cancel())
            .is_some()
    }

    /// Answers a Nova interrupt (a shell command or an edit awaiting approval).
    pub async fn respond(
        &self,
        bot_id: &str,
        interrupt: String,
        reply: crate::events::InterruptReply,
    ) -> Result<(), AppError> {
        let agent = self.agent(bot_id);
        let result = agent.respond(interrupt.clone(), reply).await;
        let mut pending = self.inner.interrupts.lock().expect("bot interrupts mutex");
        if matches!(pending.get(bot_id), Some(crate::events::AgentEvent::ApprovalRequired { interrupt_id, .. }) if *interrupt_id == interrupt)
        {
            pending.remove(bot_id);
        }
        drop(pending);
        if result.is_ok() {
            // Whoever answered (this window or a phone), every view closes the prompt.
            runner::emit(
                self,
                serde_json::json!({
                    "botId": bot_id,
                    "turnId": "",
                    "event": crate::events::AgentEvent::ApprovalResolved { interrupt_id: interrupt },
                }),
            );
        }
        result
    }

    /// Ends the conversation: the next turn starts a fresh Nova session and
    /// a new transcript. Memory and the Library stay.
    pub fn new_chat(&self, bot_id: &str) -> Result<(), AppError> {
        self.cancel(bot_id);
        self.inner
            .agents
            .lock()
            .expect("bot agents mutex")
            .remove(bot_id);
        self.store().update_bot(bot_id, |bot| {
            bot.generation += 1;
            bot.session_id = None;
        })?;
        Ok(())
    }

    /// Stops the bot's process and turn, for deletion.
    /// Ends idle bots' Nova processes. Nova fixes its tool list when a session
    /// starts, so after the Composio key changes the next turn must start a
    /// fresh process (`--continue` keeps the conversation).
    // ponytail: a bot mid-turn keeps its old tools until it is next restarted.
    pub fn refresh_tools(&self) {
        let busy: HashSet<String> = self.running().into_iter().collect();
        self.inner
            .agents
            .lock()
            .expect("bot agents mutex")
            .retain(|id, _| busy.contains(id));
        self.inner
            .previews
            .lock()
            .expect("previews mutex")
            .retain(|id, _| busy.contains(id));
    }

    /// Lets every bot's process go (app exit): each one suspends its computer
    /// as it leaves, see `nova::Session`'s `Drop`.
    pub fn close_all(&self) {
        self.inner.agents.lock().expect("bot agents mutex").clear();
        self.inner.previews.lock().expect("previews mutex").clear();
    }

    pub fn retire(&self, bot_id: &str) {
        self.cancel(bot_id);
        self.inner
            .previews
            .lock()
            .expect("previews mutex")
            .remove(bot_id);
        self.inner
            .agents
            .lock()
            .expect("bot agents mutex")
            .remove(bot_id);
        self.inner
            .queues
            .lock()
            .expect("bot queues mutex")
            .remove(bot_id);
    }

    /// Puts an approval card in the bot's chat and waits for the owner.
    /// Returns "allow", "always", "deny" or "skipped".
    pub async fn request_approval(
        &self,
        bot_id: &str,
        title: &str,
        asks: &[String],
        arguments: &serde_json::Value,
    ) -> String {
        let Some(bot) = self.store().bot(bot_id) else {
            return "skipped".into();
        };
        // A tool the owner blocked never gets here; this only skips the question.
        if bot.auto_approve {
            return "allow".into();
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (reply, answer) = oneshot::channel();
        self.inner
            .approvals
            .lock()
            .expect("bot approvals mutex")
            .insert(
                id.clone(),
                PendingApproval {
                    bot_id: bot_id.to_owned(),
                    reply,
                },
            );
        let detail: String = arguments.to_string().chars().take(4000).collect();
        runner::record(
            self,
            &bot,
            Entry::Card {
                card: json!({
                    "id": id, "type": "approval", "title": title, "asks": asks,
                    "detail": detail, "status": "pending",
                }),
            },
        );
        let decision = tokio::time::timeout(APPROVAL_WAIT, answer)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_else(|| "skipped".into());
        self.inner
            .approvals
            .lock()
            .expect("bot approvals mutex")
            .remove(&id);
        runner::record(
            self,
            &bot,
            Entry::CardStatus {
                id,
                status: decision.clone(),
            },
        );
        decision
    }

    pub fn answer_approval(&self, id: &str, decision: &str) -> Result<(), AppError> {
        if !matches!(decision, "allow" | "always" | "deny") {
            return Err(AppError::Agent("Answer allow, always or deny".into()));
        }
        let pending = self
            .inner
            .approvals
            .lock()
            .expect("bot approvals mutex")
            .remove(id)
            .ok_or_else(|| AppError::Agent("That approval is no longer waiting".into()))?;
        let _ = pending.reply.send(decision.to_owned());
        Ok(())
    }

    fn expire_approvals(&self, bot_id: &str) {
        let mut approvals = self.inner.approvals.lock().expect("bot approvals mutex");
        let ids: Vec<String> = approvals
            .iter()
            .filter(|(_, pending)| pending.bot_id == bot_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            if let Some(pending) = approvals.remove(&id) {
                let _ = pending.reply.send("skipped".into());
            }
        }
    }

    /// A slash command on the bot's idle Nova process.
    /// Starts the bot's process first when it has none yet.
    pub async fn computer(&self, bot_id: &str, command: &str) -> Result<String, AppError> {
        if !self.running().iter().any(|id| id == bot_id) {
            runner::boot(self, bot_id).await?;
        }
        self.agent(bot_id).command(command).await
    }

    /// One request to the bot's screen server, finding it first if needed. A
    /// stale address (the process restarted on a new port) is looked up again.
    pub async fn screen(
        &self,
        bot_id: &str,
        method: &str,
        path: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<(u16, Vec<u8>), AppError> {
        for attempt in 0..2 {
            let cached = self
                .inner
                .previews
                .lock()
                .expect("previews mutex")
                .get(bot_id)
                .cloned();
            let preview = match cached {
                Some(preview) if attempt == 0 => preview,
                _ => {
                    let output = self.computer(bot_id, "/computer preview").await?;
                    let status: serde_json::Value =
                        serde_json::from_str(output.trim()).unwrap_or_default();
                    // Nova's status always carries "error", empty when all is well.
                    if let Some(error) = status["error"].as_str().filter(|error| !error.is_empty())
                    {
                        return Err(AppError::Agent(error.to_owned()));
                    }
                    let preview = status["preview_url"]
                        .as_str()
                        .and_then(screen::parse)
                        .ok_or_else(|| {
                            AppError::Agent("Nova did not report a screen for this computer".into())
                        })?;
                    self.inner
                        .previews
                        .lock()
                        .expect("previews mutex")
                        .insert(bot_id.to_owned(), preview.clone());
                    preview
                }
            };
            match screen::call(&preview, method, path, body).await {
                // 403: a new process with a new token on a reused port.
                Ok((403, _)) | Err(_) if attempt == 0 => {
                    self.inner
                        .previews
                        .lock()
                        .expect("previews mutex")
                        .remove(bot_id);
                }
                result => return result,
            }
        }
        unreachable!("the second attempt always returns")
    }

    pub fn send(&self, bot_id: &str, trigger: Trigger) -> Result<(), AppError> {
        runner::enqueue(self, bot_id, trigger)
    }

    /// Starts every enabled routine whose time has come, and moves it on.
    fn run_due_routines(&self, now: i64) {
        if !self.ready() {
            return;
        }
        let due = self
            .store()
            .write(|index| {
                let mut due = Vec::new();
                for routine in index
                    .routines
                    .iter_mut()
                    .filter(|r| r.enabled && r.next_at <= now)
                {
                    due.push((
                        routine.bot_id.clone(),
                        routine.name.clone(),
                        routine.prompt.clone(),
                    ));
                    match routines::next_after(&routine.spec, now) {
                        Some(next) => routine.next_at = next,
                        None => routine.enabled = false,
                    }
                }
                due
            })
            .unwrap_or_default();
        if due.is_empty() {
            return;
        }
        for (bot_id, name, prompt) in due {
            let _ = self.send(&bot_id, Trigger::Routine { name, prompt });
        }
        // Next run times moved; the page re-reads the roster.
        runner::emit(self, json!({ "roster": true }));
    }
}
