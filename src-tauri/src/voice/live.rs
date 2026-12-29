//! A phone's microphone as it streams in, so speech is transcribed while the
//! person is still talking.
//!
//! The phone sends 16 kHz PCM in numbered pieces. Each pause in the speech
//! closes a phrase, and the phrase is handed out to be transcribed while more
//! audio arrives; when the phone says it is done, only the words after the last
//! pause are left to recognise. On a laptop CPU that turns a wait as long as a
//! third of the take into a wait for its last phrase.
//!
//! This module only keeps the streams and decides where phrases end. Whoever
//! transcribes asks [`push`] and [`finished`] for the next phrase, one at a time
//! per stream, so the phrases' words come back in order.

use std::collections::{BTreeMap, HashMap};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::voice::audio::{frame_levels, quiet_level, FRAME, TARGET_RATE};

/// A pause this long (in 20 ms frames) ends a phrase: longer than the gap
/// between words, shorter than the one between sentences.
const PAUSE_FRAMES: usize = 18;
/// Where in the pause the phrase is cut, keeping the end of the last word.
const CUT_INTO_PAUSE: usize = 8;
/// A phrase is at least this long; a pause before it does not cut.
const MIN_PHRASE: usize = TARGET_RATE as usize;
/// Speech with no pause is cut anyway after this long, at its quietest moment
/// in the last two seconds, so one long breath does not all wait for the end.
const MAX_PHRASE: usize = 20 * TARGET_RATE as usize;
const QUIETEST_IN: usize = 2 * TARGET_RATE as usize;
/// A stream nobody has touched for this long was abandoned (the app closed).
const ABANDONED: Duration = Duration::from_secs(120);
/// The longest take a stream keeps, as in a recording (`audio::MAX_SECONDS`).
const MAX_SAMPLES: usize = crate::voice::audio::MAX_SECONDS as usize * TARGET_RATE as usize;

#[derive(Default)]
struct Live {
    samples: Vec<f32>,
    /// The next piece expected; later ones wait in `early` (calls can overtake).
    next: u64,
    early: BTreeMap<u64, (Vec<f32>, bool)>,
    /// Audio before this sample has been handed out as phrases.
    cut: usize,
    texts: Vec<String>,
    /// A phrase is out being transcribed.
    working: bool,
    ended: bool,
    failure: Option<String>,
    touched: Option<Instant>,
}

static STREAMS: Mutex<Option<HashMap<String, Live>>> = Mutex::new(None);

fn with<T>(f: impl FnOnce(&mut HashMap<String, Live>) -> T) -> T {
    let mut guard = STREAMS.lock().expect("voice streams");
    f(guard.get_or_insert_with(HashMap::new))
}

/// Adds piece `seq` of stream `id` (`end`: the phone stopped listening). Returns
/// a phrase to transcribe when one is complete and none is out already; the
/// caller then reports it with [`finished`].
pub fn push(id: &str, seq: u64, samples: Vec<f32>, end: bool) -> Result<Option<Vec<f32>>, String> {
    with(|streams| {
        streams.retain(|_, live| live.touched.is_none_or(|at| at.elapsed() < ABANDONED));
        let live = streams.entry(id.to_owned()).or_default();
        live.touched = Some(Instant::now());
        if seq < live.next || live.early.contains_key(&seq) {
            return Ok(None); // a piece sent twice
        }
        live.early.insert(seq, (samples, end));
        while let Some((samples, end)) = live.early.remove(&live.next) {
            if live.samples.len() + samples.len() > MAX_SAMPLES {
                return Err("That recording is too long; keep it under five minutes".into());
            }
            live.samples.extend_from_slice(&samples);
            live.ended |= end;
            live.next += 1;
        }
        Ok(take_phrase(live))
    })
}

/// The words of the phrase [`push`] or this handed out (`Err`: it could not be
/// transcribed). Returns the next phrase when one is ready.
pub fn finished(id: &str, words: Result<String, String>) -> Option<Vec<f32>> {
    with(|streams| {
        let live = streams.get_mut(id)?;
        live.working = false;
        match words {
            Ok(text) if !text.trim().is_empty() => live.texts.push(text.trim().to_owned()),
            Ok(_) => {}
            Err(error) => live.failure = Some(error),
        }
        take_phrase(live)
    })
}

/// Where stream `id` stands for the caller waiting on its words.
pub enum State {
    /// Unknown: never started, abandoned or already read.
    Missing,
    /// Pieces or a phrase are still on their way.
    Waiting,
    /// Every piece is in and every phrase done: what was heard before the last
    /// pause, and the audio after it, still to transcribe. The stream is gone.
    Ready {
        texts: Vec<String>,
        rest: Vec<f32>,
    },
    Failed(String),
}

pub fn take(id: &str) -> State {
    with(|streams| {
        let Some(live) = streams.get(id) else {
            return State::Missing;
        };
        if let Some(error) = &live.failure {
            let error = error.clone();
            streams.remove(id);
            return State::Failed(error);
        }
        if !live.ended || live.working {
            return State::Waiting;
        }
        let live = streams.remove(id).expect("just found");
        State::Ready {
            rest: live.samples[live.cut..].to_vec(),
            texts: live.texts,
        }
    })
}

/// A take's phrases as one text. Each was transcribed alone, so one that
/// follows a finished sentence may start in lower case; it is capitalised.
pub fn join(phrases: &[String]) -> String {
    let mut text = String::new();
    for phrase in phrases
        .iter()
        .map(|phrase| phrase.trim())
        .filter(|p| !p.is_empty())
    {
        if text.is_empty() {
            text.push_str(phrase);
            continue;
        }
        let sentence_ended = text.ends_with(['.', '?', '!']);
        text.push(' ');
        let mut chars = phrase.chars();
        match chars.next() {
            Some(first) if sentence_ended => text.extend(first.to_uppercase().chain(chars)),
            _ => text.push_str(phrase),
        }
    }
    text
}

/// The phone gave up on the take.
pub fn cancel(id: &str) {
    with(|streams| streams.remove(id));
}

fn take_phrase(live: &mut Live) -> Option<Vec<f32>> {
    if live.working || live.failure.is_some() {
        return None;
    }
    let end = phrase_end(&live.samples[live.cut..])? + live.cut;
    let phrase = live.samples[live.cut..end].to_vec();
    live.cut = end;
    live.working = true;
    Some(phrase)
}

/// Where the first phrase of `samples` ends, if it has: in its first pause
/// after [`MIN_PHRASE`], or at the quietest moment once it runs past
/// [`MAX_PHRASE`] without one. `None` while the phrase is still going.
fn phrase_end(samples: &[f32]) -> Option<usize> {
    if samples.len() < MIN_PHRASE {
        return None;
    }
    let levels = frame_levels(samples);
    // Only whole frames: the last one may still be filling.
    let whole = samples.len() / FRAME;
    let quiet = quiet_level(&levels);
    let mut spoke = false;
    let mut run = 0;
    for (frame, &level) in levels.iter().enumerate().take(whole) {
        if level > quiet {
            spoke = true;
            run = 0;
            continue;
        }
        run += 1;
        let start = frame + 1 - run;
        if spoke && run >= PAUSE_FRAMES && start * FRAME >= MIN_PHRASE - CUT_INTO_PAUSE * FRAME {
            return Some((start + CUT_INTO_PAUSE) * FRAME);
        }
    }
    if samples.len() < MAX_PHRASE {
        return None;
    }
    let from = (whole * FRAME - QUIETEST_IN) / FRAME;
    let quietest = (from..whole).min_by(|&a, &b| levels[a].total_cmp(&levels[b]))?;
    Some((quietest + 1) * FRAME)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn speech(seconds: f32) -> Vec<f32> {
        let len = (seconds * TARGET_RATE as f32) as usize;
        (0..len).map(|i| 0.4 * (i as f32 * 0.3).sin()).collect()
    }

    fn quiet(seconds: f32) -> Vec<f32> {
        vec![0.0005; (seconds * TARGET_RATE as f32) as usize]
    }

    #[test]
    fn a_pause_after_a_phrase_cuts_it_but_a_breath_does_not() {
        let breath = [speech(1.5), quiet(0.15), speech(0.5)].concat();
        assert_eq!(phrase_end(&breath), None);

        let take = [speech(1.5), quiet(0.6), speech(0.5)].concat();
        let end = phrase_end(&take).expect("the pause ends the phrase");
        assert!(
            end > 24_000 && end < 24_000 + 9_600,
            "cut inside the pause, at {end}"
        );
    }

    #[test]
    fn a_short_word_then_a_pause_waits_for_more() {
        assert_eq!(phrase_end(&[speech(0.3), quiet(0.5)].concat()), None);
    }

    #[test]
    fn speech_without_a_pause_is_cut_once_it_runs_long() {
        assert_eq!(phrase_end(&speech(10.0)), None);
        let end = phrase_end(&speech(21.0)).expect("cut at the quietest moment");
        assert!(end <= speech(21.0).len());
    }

    #[test]
    fn phrases_go_out_one_at_a_time_and_in_order() {
        let id = "test-order";
        // Piece 1 overtakes piece 0; nothing is out until both are in.
        assert_eq!(
            push(id, 1, [quiet(0.6), speech(1.0)].concat(), false),
            Ok(None)
        );
        let first = push(id, 0, speech(1.5), false)
            .unwrap()
            .expect("the first phrase");
        assert!(first.len() < 24_000 + 9_600, "cut inside the pause");
        // While it is out, a second pause queues the second phrase.
        assert_eq!(push(id, 2, quiet(0.6), false), Ok(None));
        let second = finished(id, Ok("Open the settings.".into())).expect("the second phrase");
        assert!(!second.is_empty());
        assert!(matches!(take(id), State::Waiting));

        assert_eq!(push(id, 3, speech(0.4), true), Ok(None));
        assert_eq!(finished(id, Ok("Change the port.".into())), None);
        match take(id) {
            State::Ready { texts, rest } => {
                assert_eq!(texts, ["Open the settings.", "Change the port."]);
                assert!(!rest.is_empty(), "the words after the last pause");
            }
            _ => panic!("the stream is ready"),
        }
        assert!(matches!(take(id), State::Missing));
    }

    #[test]
    fn phrases_join_into_sentences() {
        let phrases = [
            "Open the settings.",
            "change the port,",
            "then restart it",
            "",
        ]
        .map(String::from);
        assert_eq!(
            join(&phrases),
            "Open the settings. Change the port, then restart it"
        );
    }

    #[test]
    fn a_failed_phrase_fails_the_take() {
        let id = "test-failure";
        let phrase = push(id, 0, [speech(1.5), quiet(0.6)].concat(), true).unwrap();
        assert!(phrase.is_some());
        assert_eq!(finished(id, Err("no model".into())), None);
        assert!(matches!(take(id), State::Failed(error) if error == "no model"));
    }

    /// Streams a WAV (16 kHz mono 16-bit) into a live take in real time, with
    /// an installed model transcribing each phrase as it is handed out, and
    /// prints how long the words took after the last piece against
    /// transcribing the whole take at the end. Run by hand:
    /// `NOVA_LIVE_WAV=take.wav NOVA_LIVE_MODEL=canary-180m-flash NOVA_LIVE_DIR=<model folder>
    /// cargo test --lib live_take_with_a_real_model -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_take_with_a_real_model() {
        use crate::voice::audio::trim_silence;
        use crate::voice::engine::VoiceEngine;
        use std::path::PathBuf;
        use std::sync::{mpsc, Arc};

        let env = |key: &str| std::env::var(key).expect(key);
        let bytes = std::fs::read(env("NOVA_LIVE_WAV")).expect("wav");
        let at = bytes.windows(4).position(|w| w == b"data").expect("data") + 8;
        let clip: Vec<f32> = bytes[at..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| f32::from(i16::from_le_bytes(*pair)) / 32_768.0)
            .collect();
        let model = crate::voice::catalog::find(&env("NOVA_LIVE_MODEL")).expect("model");
        let dir = PathBuf::from(env("NOVA_LIVE_DIR"));
        let engine = Arc::new(VoiceEngine::default());
        engine.warm(model, &dir);
        let words = {
            let (engine, dir) = (engine.clone(), dir.clone());
            move |samples: &[f32]| -> Result<String, String> {
                let samples = trim_silence(samples);
                if samples.is_empty() {
                    return Ok(String::new());
                }
                engine
                    .transcribe(model, &dir, Some("en"), samples)
                    .map(|heard| heard.text)
                    .map_err(|error| error.to_string())
            }
        };

        let id = "real-model";
        let (phrases, inbox) = mpsc::channel::<Vec<f32>>();
        let worker = {
            let words = words.clone();
            std::thread::spawn(move || {
                for phrase in inbox {
                    let mut phrase = Some(phrase);
                    while let Some(samples) = phrase {
                        phrase = finished(id, words(&samples));
                    }
                }
            })
        };
        let piece = TARGET_RATE as usize / 2;
        let pieces: Vec<&[f32]> = clip.chunks(piece).collect();
        for (seq, samples) in pieces.iter().enumerate() {
            std::thread::sleep(Duration::from_millis(500));
            let end = seq + 1 == pieces.len();
            if let Some(phrase) = push(id, seq as u64, samples.to_vec(), end).expect("push") {
                phrases.send(phrase).expect("worker");
            }
        }
        let stopped = Instant::now();
        let text = loop {
            match take(id) {
                State::Ready { mut texts, rest } => {
                    texts.push(words(&rest).expect("rest"));
                    break join(&texts);
                }
                State::Waiting => std::thread::sleep(Duration::from_millis(5)),
                _ => panic!("the take failed"),
            }
        };
        let live = stopped.elapsed();
        drop(phrases);
        worker.join().expect("worker");
        let whole = Instant::now();
        let all = words(&clip).expect("whole");
        println!("take {:.1} s", clip.len() as f32 / TARGET_RATE as f32);
        println!(
            "live: words {:.2} s after the end: {text}",
            live.as_secs_f32()
        );
        println!("whole: {:.2} s: {all}", whole.elapsed().as_secs_f32());
    }
}
