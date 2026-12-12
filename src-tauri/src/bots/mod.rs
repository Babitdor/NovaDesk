//! Bots: a team of persistent agents, each run by its own `nova --mode pipe`
//! process, with its own memory (`--agent bot-<id>`), its own retained VM
//! (`NOVA_COMPUTER_ID`), a Library, routines, group chats and connected apps.
//! Ported from the standalone NovaBot app, which ran the same features on
//! Hermes.

pub mod composio;
pub mod hooks;
pub mod phone;
pub mod prompt;
pub mod routines;
pub mod runner;
pub mod screen;
pub mod store;
pub mod tools;

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicU16, Ordering};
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
use store::{now_ms, Entry, Routine, Run, Store, MAX_RUNS, REPORT_CHARS};

/// The tool-scope role that marks a bot's session.
pub const BOT_ROLE: &str = "bot";
/// ponytail: at most three bot turns run at once; make it a setting if users want more.
const CONCURRENT_TURNS: usize = 3;
/// A routine overdue by more than this was missed (the app was closed), not late.
const LATE: Duration = Duration::from_secs(12 * 3600);
/// A goal that is not done after this many turns stops, so a bot that cannot get there does not loop for ever.
const MAX_GOAL_TURNS: u32 = 12;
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
    /// What each turn last said, or why it failed: a run's report.
    said: Mutex<HashMap<String, String>>,
    /// Nova's own pending interrupt, by bot: the view asks for it again
    /// whenever it shows the bot, as it only hears the live event once.
    interrupts: Mutex<HashMap<String, crate::events::AgentEvent>>,
    approvals: Mutex<HashMap<String, PendingApproval>>,
    slots: OnceLock<Semaphore>,
    /// Where each bot's live screen is served, once asked for.
    previews: Mutex<HashMap<String, screen::Preview>>,
    /// Bots working toward a goal (`/goal`), with the turns spent so far.
    goals: Mutex<HashMap<String, u32>>,
    /// The loopback port the webhook receiver listens on; 0 until it is bound.
    hook_port: AtomicU16,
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
        tauri::async_runtime::spawn(hooks::serve(self.clone()));
        let bots = self.clone();
        tauri::async_runtime::spawn(async move {
            // Runs the last session left unfinished died with it.
            let _ = bots.store().write(|index| {
                for run in index.runs.iter_mut().filter(|run| run.status == "running") {
                    run.status = "failed".into();
                    run.ended_at = now_ms();
                    run.summary = "NovaDesk closed before it finished".into();
                }
            });
            let mut clock = tokio::time::interval(Duration::from_secs(20));
            let mut starting = true;
            loop {
                clock.tick().await;
                bots.run_due_routines(now_ms() as i64, starting);
                starting = false;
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

    fn note_said(&self, turn: &str, text: &str) {
        self.inner
            .said
            .lock()
            .expect("bot said mutex")
            .insert(turn.to_owned(), text.to_owned());
    }

    fn take_said(&self, turn: &str) -> String {
        self.inner
            .said
            .lock()
            .expect("bot said mutex")
            .remove(turn)
            .unwrap_or_default()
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
        self.clear_goal(bot_id);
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
        let store = self.store();
        // Never reuse a number: an older conversation may be open again, and a
        // later one still has its transcript.
        let next = store.generations(bot_id).into_iter().max().unwrap_or(0);
        store.update_bot(bot_id, |bot| {
            let keep = store.generations(&bot.id).contains(&bot.generation);
            bot.move_to(next.max(bot.generation) + 1, keep);
        })?;
        Ok(())
    }

    /// Opens another of the bot's conversations. Like a new chat it restarts
    /// the bot's Nova process, which resumes that conversation's session.
    pub fn open_thread(&self, bot_id: &str, generation: u32) -> Result<(), AppError> {
        let store = self.store();
        let bot = store
            .bot(bot_id)
            .ok_or_else(|| AppError::Agent("No such bot".into()))?;
        if bot.generation == generation {
            return Ok(());
        }
        if !store.generations(bot_id).contains(&generation) {
            return Err(AppError::Agent("That conversation is gone".into()));
        }
        self.cancel(bot_id);
        self.inner
            .agents
            .lock()
            .expect("bot agents mutex")
            .remove(bot_id);
        store.update_bot(bot_id, |bot| {
            let keep = store.generations(&bot.id).contains(&bot.generation);
            bot.move_to(generation, keep);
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

    /// Whether an approval card is still waiting for an answer (one from before a restart is not).
    pub fn approval_pending(&self, id: &str) -> bool {
        self.inner
            .approvals
            .lock()
            .expect("bot approvals mutex")
            .contains_key(id)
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

    /// Starts every enabled routine whose time has come, and moves it on. A
    /// routine overdue by more than `LATE` is recorded as missed instead, unless
    /// it also runs at start. At `startup`, routines that run at start go too.
    fn run_due_routines(&self, now: i64, startup: bool) {
        if !self.ready() {
            return;
        }
        let go = self
            .store()
            .write(|index| {
                let mut go = Vec::new();
                for routine in index.routines.iter_mut().filter(|r| r.enabled) {
                    let verdict = routines::due(routine, now, startup, LATE.as_millis() as i64);
                    if verdict == routines::Due::Wait {
                        continue;
                    }
                    let was_due = routine.next_at <= now;
                    if was_due {
                        match routines::next_after(&routine.spec, now) {
                            Some(next) => routine.next_at = next,
                            None => routine.enabled = false,
                        }
                    }
                    match verdict {
                        routines::Due::Run(how) => go.push((routine.clone(), how)),
                        _ => {
                            index.runs.insert(
                                0,
                                Run {
                                    id: new_id(),
                                    routine_id: routine.id.clone(),
                                    bot_id: routine.bot_id.clone(),
                                    name: routine.name.clone(),
                                    how: "schedule".into(),
                                    status: "missed".into(),
                                    started_at: now as u64,
                                    ended_at: now as u64,
                                    summary: "NovaDesk was closed when it was due".into(),
                                },
                            );
                            index.runs.truncate(MAX_RUNS);
                        }
                    }
                }
                go
            })
            .unwrap_or_default();
        for (routine, how) in go {
            if routine.check.is_empty() {
                let _ = self.start_routine(&routine, how, "");
                continue;
            }
            // A check runs first, at no AI cost; only what it prints wakes the bot.
            let bots = self.clone();
            tauri::async_runtime::spawn(async move {
                let cwd = bots.store().library(&routine.bot_id);
                let _ = std::fs::create_dir_all(&cwd);
                match routines::run_check(&routine.check, &cwd).await {
                    routines::Check::Nothing => {}
                    routines::Check::Wake(said) => {
                        let _ = bots.start_routine(&routine, how, &said);
                    }
                    routines::Check::Failed(why) => {
                        let now = now_ms();
                        let _ = bots.store().write(|index| {
                            index.runs.insert(
                                0,
                                Run {
                                    id: new_id(),
                                    routine_id: routine.id.clone(),
                                    bot_id: routine.bot_id.clone(),
                                    name: routine.name.clone(),
                                    how: how.into(),
                                    status: "failed".into(),
                                    started_at: now,
                                    ended_at: now,
                                    summary: format!("Check failed: {why}"),
                                },
                            );
                            index.runs.truncate(MAX_RUNS);
                        });
                        runner::emit(&bots, json!({ "roster": true }));
                    }
                }
            });
        }
        // Next run times moved; the page re-reads the roster.
        runner::emit(self, json!({ "roster": true }));
    }

    /// Records a run and queues it on the routine's bot.
    pub fn start_routine(
        &self,
        routine: &Routine,
        how: &str,
        input: &str,
    ) -> Result<String, AppError> {
        let run = new_id();
        let record = Run {
            id: run.clone(),
            routine_id: routine.id.clone(),
            bot_id: routine.bot_id.clone(),
            name: routine.name.clone(),
            how: how.into(),
            status: "running".into(),
            started_at: now_ms(),
            ..Run::default()
        };
        self.store().write(|index| {
            index.runs.insert(0, record);
            index.runs.truncate(MAX_RUNS);
        })?;
        let previous = if routine.remember {
            routine.last_report.clone()
        } else {
            String::new()
        };
        let sent = self.send(
            &routine.bot_id,
            Trigger::Routine {
                name: routine.name.clone(),
                prompt: routine.prompt.clone(),
                run: run.clone(),
                previous,
                input: input.to_owned(),
            },
        );
        if let Err(error) = &sent {
            self.finish_run(&run, "failed", &error.to_string());
        }
        sent.map(|()| run)
    }

    pub fn set_goal(&self, bot_id: &str) {
        self.inner
            .goals
            .lock()
            .expect("bot goals mutex")
            .insert(bot_id.to_owned(), 0);
    }

    pub fn clear_goal(&self, bot_id: &str) -> bool {
        self.inner
            .goals
            .lock()
            .expect("bot goals mutex")
            .remove(bot_id)
            .is_some()
    }

    /// Counts a finished turn toward the bot's goal: None without one.
    fn goal_turn(&self, bot_id: &str) -> Option<u32> {
        self.inner
            .goals
            .lock()
            .expect("bot goals mutex")
            .get_mut(bot_id)
            .map(|turns| {
                *turns += 1;
                *turns
            })
    }

    pub fn goals(&self) -> Vec<String> {
        self.inner
            .goals
            .lock()
            .expect("bot goals mutex")
            .keys()
            .cloned()
            .collect()
    }

    pub fn hook_port(&self) -> u16 {
        self.inner.hook_port.load(Ordering::Relaxed)
    }

    /// Closes a run. A routine that remembers keeps what an ok run reported.
    pub(super) fn finish_run(&self, run: &str, status: &str, summary: &str) {
        let summary: String = summary.chars().take(REPORT_CHARS).collect();
        let _ = self.store().write(|index| {
            let Some(record) = index.runs.iter_mut().find(|r| r.id == run) else {
                return;
            };
            record.status = status.into();
            record.ended_at = now_ms();
            record.summary.clone_from(&summary);
            if status == "ok" {
                let id = record.routine_id.clone();
                if let Some(routine) = index.routines.iter_mut().find(|r| r.id == id) {
                    routine.last_report = summary;
                }
            }
        });
        runner::emit(self, json!({ "roster": true }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_goal_counts_turns_until_it_is_cleared() {
        let bots = BotsState::default();
        assert_eq!(bots.goal_turn("a"), None);
        bots.set_goal("a");
        assert_eq!(bots.goal_turn("a"), Some(1));
        assert_eq!(bots.goal_turn("a"), Some(2));
        assert_eq!(bots.goals(), vec!["a".to_owned()]);
        assert!(bots.clear_goal("a"));
        assert!(!bots.clear_goal("a"));
        assert_eq!(bots.goal_turn("a"), None);
    }
}
