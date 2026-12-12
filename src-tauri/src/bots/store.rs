//! Bots on disk: one index file and one append-only transcript per conversation.
//!
//! ```text
//! <app data>/bots/index.json          bots, groups, routines, app policies
//! <app data>/bots/<id>/rows-g<N>.jsonl transcript of conversation N
//! <app data>/bots/<id>/library/        the bot's Library and its Nova cwd
//! ```
//!
//! Plain JSON, not SQLite: one user, a few dozen bots, and the index is
//! rewritten atomically (temp file, then rename) on every change.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::AppError;
use crate::events::AgentEvent;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BotKind {
    #[default]
    Agent,
    /// A group chat: never runs a turn of its own, fans messages out to members.
    Room,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Bot {
    pub id: String,
    pub name: String,
    /// A short role, e.g. "Research".
    pub label: String,
    /// Who the bot is, in the owner's words.
    pub description: String,
    /// Standing instructions from the owner.
    pub instructions: String,
    pub avatar_shape: String,
    pub avatar_color: String,
    /// `provider:model`; None uses Nova's default.
    pub model: Option<String>,
    /// Nova session to resume with `--continue`.
    pub session_id: Option<String>,
    /// Bumped by "New chat": a new transcript file and a new Nova session.
    pub generation: u32,
    pub kind: BotKind,
    pub members: Vec<String>,
    pub primary: bool,
    /// A local voice id for read-aloud; None uses the owner's speech settings.
    pub voice: Option<String>,
    /// 0.5 to 2; None uses the owner's speech settings.
    pub voice_speed: Option<f32>,
    /// Tool and plan approvals, and app approval cards, are allowed without asking.
    /// Questions still wait for the owner, and a tool the owner blocked stays blocked.
    pub auto_approve: bool,
    pub created_at: u64,
    /// The other conversations (and any renamed or filed one), by generation.
    /// The active conversation's session lives in `session_id`, not here.
    pub threads: BTreeMap<u32, Thread>,
}

/// What a conversation keeps besides its transcript file.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Thread {
    /// Empty: named after the first message.
    pub title: String,
    /// A label to group threads under; empty is "No folder".
    pub folder: String,
    /// The Nova session to resume when the thread is opened again.
    pub session_id: Option<String>,
}

impl Bot {
    /// Makes conversation `to` the active one. The one being left keeps its
    /// session when it has a transcript (`keep`); an empty one is forgotten.
    pub fn move_to(&mut self, to: u32, keep: bool) {
        let leaving = self.generation;
        if keep {
            self.threads.entry(leaving).or_default().session_id = self.session_id.take();
        } else if leaving != to {
            self.threads.remove(&leaving);
        }
        self.session_id = self
            .threads
            .get_mut(&to)
            .and_then(|thread| thread.session_id.take());
        self.generation = to;
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RoutineSpec {
    /// Runs once at `next_at`.
    Once,
    /// Every day (or Monday to Friday) at a local `HH:MM`.
    Daily {
        time: String,
        weekdays: bool,
    },
    Every {
        minutes: u32,
    },
    /// Runs when something calls its URL (`hooks.rs`); `secret` is the key.
    Webhook {
        secret: String,
    },
}

/// A key for a webhook: 244 bits from the system's random source.
pub fn new_secret() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Routine {
    pub id: String,
    pub bot_id: String,
    pub name: String,
    pub prompt: String,
    pub spec: RoutineSpec,
    /// Epoch ms of the next run.
    pub next_at: i64,
    pub enabled: bool,
    pub created_at: u64,
    /// Each run starts with the last run's report.
    #[serde(default)]
    pub remember: bool,
    /// Also runs once whenever the app starts.
    #[serde(default)]
    pub on_start: bool,
    /// What the last finished run reported (up to `REPORT_CHARS`).
    #[serde(default)]
    pub last_report: String,
    /// A shell command run on each tick before the bot wakes, at no AI cost.
    /// What it prints wakes the bot with that text; printing nothing lets the
    /// tick pass. Only the owner can set it.
    #[serde(default)]
    pub check: String,
}

/// How much of the last report the next run is given.
pub const REPORT_CHARS: usize = 2000;
/// How many run records are kept, newest first.
pub const MAX_RUNS: usize = 200;

/// One run of a routine: what started it and how it ended.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Run {
    pub id: String,
    pub routine_id: String,
    pub bot_id: String,
    pub name: String,
    /// schedule, startup or manual.
    pub how: String,
    /// running, ok, quiet (nothing to tell), failed or missed.
    pub status: String,
    pub started_at: u64,
    pub ended_at: u64,
    /// The report, or why it failed or was missed.
    pub summary: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyMode {
    AlwaysAllow,
    NeedsApproval,
    Blocked,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Index {
    pub bots: Vec<Bot>,
    pub routines: Vec<Routine>,
    /// Composio tool slug (upper case) → mode.
    pub policies: BTreeMap<String, PolicyMode>,
    pub tasks: Vec<Task>,
    /// Newest first, at most `MAX_RUNS`.
    pub runs: Vec<Run>,
}

/// A piece of work a bot tracks for the owner (track_task, update_tracked_task).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Task {
    pub id: String,
    pub bot_id: String,
    pub title: String,
    /// working, needs_input or done.
    pub state: String,
    pub note: String,
    pub updated_at: u64,
}

/// One line of a transcript. Agent output is stored as the same events the
/// task chat renders, so the page replays them through its own reducer.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Entry {
    User {
        text: String,
        /// Who sent it when it was not the owner typing: another bot, a routine, a voice call.
        from: Option<String>,
        at: u64,
    },
    Event {
        turn: String,
        event: AgentEvent,
    },
    /// A member's message in a group chat (post_to_group).
    Post {
        from: String,
        text: String,
        at: u64,
    },
    Card {
        card: Value,
    },
    /// A later status for a card, by its id.
    CardStatus {
        id: String,
        status: String,
    },
}

/// Whether an event is worth keeping. Streaming previews and timings are live
/// only: the final message carries the whole text.
pub fn persisted(event: &AgentEvent) -> bool {
    !matches!(
        event,
        AgentEvent::MessagePreview { .. }
            | AgentEvent::MessageDelta { .. }
            | AgentEvent::FinalAnswerDelta { .. }
            | AgentEvent::ReasoningDelta { .. }
            | AgentEvent::TextDiscard
            | AgentEvent::Timing { .. }
            | AgentEvent::ProcessOutput { .. }
            | AgentEvent::ApprovalRequired { .. }
            | AgentEvent::ApprovalResolved { .. }
            | AgentEvent::Usage { .. }
            | AgentEvent::SubagentPreview { .. }
    )
}

pub struct Store {
    root: PathBuf,
    index: Mutex<Index>,
}

impl Store {
    pub fn open(root: PathBuf) -> Self {
        let index = std::fs::read(root.join("index.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice(&raw).ok())
            .unwrap_or_default();
        Self {
            root,
            index: Mutex::new(index),
        }
    }

    pub fn read<T>(&self, f: impl FnOnce(&Index) -> T) -> T {
        f(&self.index.lock().expect("bots index mutex"))
    }

    /// Changes the index and saves it before anyone else can read the change.
    pub fn write<T>(&self, f: impl FnOnce(&mut Index) -> T) -> Result<T, AppError> {
        let mut index = self.index.lock().expect("bots index mutex");
        let out = f(&mut index);
        let body = serde_json::to_vec_pretty(&*index).map_err(|e| AppError::Io(e.to_string()))?;
        atomic_write(&self.root.join("index.json"), &body)?;
        Ok(out)
    }

    pub fn bot(&self, id: &str) -> Option<Bot> {
        self.read(|index| index.bots.iter().find(|bot| bot.id == id).cloned())
    }

    pub fn update_bot(&self, id: &str, f: impl FnOnce(&mut Bot)) -> Result<Option<Bot>, AppError> {
        self.write(|index| {
            index.bots.iter_mut().find(|bot| bot.id == id).map(|bot| {
                f(bot);
                bot.clone()
            })
        })
    }

    pub fn dir(&self, id: &str) -> PathBuf {
        self.root.join(id)
    }

    pub fn library(&self, id: &str) -> PathBuf {
        self.dir(id).join("library")
    }

    /// The conversations that have a transcript, oldest first.
    pub fn generations(&self, id: &str) -> Vec<u32> {
        let mut found: Vec<u32> = std::fs::read_dir(self.dir(id))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                name.strip_prefix("rows-g")?
                    .strip_suffix(".jsonl")?
                    .parse()
                    .ok()
            })
            .collect();
        found.sort_unstable();
        found
    }

    /// When the conversation last changed, in epoch ms.
    pub fn changed_at(&self, id: &str, generation: u32) -> u64 {
        std::fs::metadata(self.rows_path(id, generation))
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |since| since.as_millis() as u64)
    }

    /// The first thing the owner said there, for a title.
    pub fn first_words(&self, id: &str, generation: u32) -> Option<String> {
        let file = std::fs::File::open(self.rows_path(id, generation)).ok()?;
        std::io::BufRead::lines(std::io::BufReader::new(file))
            .map_while(Result::ok)
            .filter_map(|line| serde_json::from_str::<Entry>(&line).ok())
            .find_map(|entry| match entry {
                Entry::User {
                    text, from: None, ..
                } => Some(text),
                _ => None,
            })
    }

    pub fn remove_rows(&self, id: &str, generation: u32) {
        let _ = std::fs::remove_file(self.rows_path(id, generation));
    }

    fn rows_path(&self, id: &str, generation: u32) -> PathBuf {
        self.dir(id).join(format!("rows-g{generation}.jsonl"))
    }

    pub fn append(&self, id: &str, generation: u32, entry: &Entry) -> Result<(), AppError> {
        let path = self.rows_path(id, generation);
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| AppError::from_io(e, dir))?;
        }
        let mut line = serde_json::to_string(entry).map_err(|e| AppError::Io(e.to_string()))?;
        line.push('\n');
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut file| file.write_all(line.as_bytes()))
            .map_err(|e| AppError::from_io(e, &path))
    }

    /// The conversation's entries; a torn last line (crash mid-write) is skipped.
    pub fn rows(&self, id: &str, generation: u32) -> Vec<Entry> {
        std::fs::read_to_string(self.rows_path(id, generation))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }

    pub fn remove_bot_files(&self, id: &str) {
        let _ = std::fs::remove_dir_all(self.dir(id));
    }
}

fn atomic_write(path: &Path, body: &[u8]) -> Result<(), AppError> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| AppError::from_io(e, dir))?;
    }
    let temp = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4().simple()));
    std::fs::write(&temp, body).map_err(|e| AppError::from_io(e, &temp))?;
    std::fs::rename(&temp, path).map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        AppError::from_io(e, path)
    })
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testtmp::TempDir;

    #[test]
    fn a_bot_saved_before_auto_approve_loads_with_it_off() {
        let bot: Bot = serde_json::from_str(r#"{"id":"b1","name":"Amy"}"#).unwrap();
        assert!(!bot.auto_approve);
    }

    #[test]
    fn a_routine_saved_before_run_history_loads_with_it_off() {
        let index: Index = serde_json::from_str(
            r#"{"routines":[{"id":"r","botId":"b","name":"n","prompt":"p","spec":{"kind":"once"},"nextAt":1,"enabled":true,"createdAt":1}]}"#,
        )
        .unwrap();
        let routine = &index.routines[0];
        assert!(!routine.remember && !routine.on_start && routine.last_report.is_empty());
        assert!(index.runs.is_empty());
    }

    #[test]
    fn leaving_a_thread_keeps_its_session_and_coming_back_restores_it() {
        let mut bot = Bot {
            generation: 1,
            session_id: Some("s1".into()),
            ..Bot::default()
        };
        bot.move_to(2, true);
        assert_eq!((bot.generation, bot.session_id.clone()), (2, None));
        bot.session_id = Some("s2".into());
        bot.move_to(1, true);
        assert_eq!((bot.generation, bot.session_id.as_deref()), (1, Some("s1")));
        assert_eq!(bot.threads[&2].session_id.as_deref(), Some("s2"));
        // An empty conversation left behind is forgotten, not filed.
        bot.move_to(3, false);
        assert!(!bot.threads.contains_key(&1));
        assert_eq!(bot.session_id, None);
    }

    #[test]
    fn threads_are_the_transcripts_on_disk_and_start_from_the_first_user_words() {
        let dir = TempDir::new("bots-threads");
        let store = Store::open(dir.path().to_path_buf());
        for (generation, text) in [(0, "first chat"), (2, "third chat")] {
            store
                .append(
                    "b1",
                    generation,
                    &Entry::User {
                        text: text.into(),
                        from: None,
                        at: 1,
                    },
                )
                .unwrap();
        }
        assert_eq!(store.generations("b1"), vec![0, 2]);
        assert_eq!(store.first_words("b1", 2).as_deref(), Some("third chat"));
        assert_eq!(store.first_words("b1", 1), None);
        store.remove_rows("b1", 0);
        assert_eq!(store.generations("b1"), vec![2]);
    }

    #[test]
    fn index_and_rows_round_trip() {
        let dir = TempDir::new("bots-store");
        let store = Store::open(dir.path().to_path_buf());
        store
            .write(|index| {
                index.bots.push(Bot {
                    id: "b1".into(),
                    name: "Ada".into(),
                    ..Bot::default()
                })
            })
            .unwrap();
        store
            .append(
                "b1",
                0,
                &Entry::User {
                    text: "hi".into(),
                    from: None,
                    at: 1,
                },
            )
            .unwrap();
        store
            .append(
                "b1",
                0,
                &Entry::Event {
                    turn: "t".into(),
                    event: AgentEvent::MessageFinal {
                        text: "hello".into(),
                        author: None,
                        replace_preview: true,
                        plain: false,
                    },
                },
            )
            .unwrap();
        // A torn line from a crash does not hide the rest.
        std::fs::OpenOptions::new()
            .append(true)
            .open(dir.path().join("b1/rows-g0.jsonl"))
            .unwrap()
            .write_all(b"{\"kind\":\"us")
            .unwrap();

        let reopened = Store::open(dir.path().to_path_buf());
        assert_eq!(reopened.bot("b1").unwrap().name, "Ada");
        assert_eq!(reopened.rows("b1", 0).len(), 2);
        assert!(reopened.rows("b1", 1).is_empty());
    }

    #[test]
    fn previews_are_live_only() {
        assert!(!persisted(&AgentEvent::MessagePreview { text: "x".into() }));
        assert!(persisted(&AgentEvent::ToolCall {
            call_id: "c".into(),
            name: "n".into(),
            input: String::new()
        }));
    }
}
