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
