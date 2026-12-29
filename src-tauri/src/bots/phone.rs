//! NovaConnect's Bots: everything the Bots view does, as phone tools.
//!
//! `tools::mobile::call` hands a phone's tool call here first, on both
//! transports (the LAN endpoint and the end-to-end relay). Most tools are the
//! Bots view's own commands with the same arguments, so the phone and the
//! desktop cannot drift apart. What a relay frame cannot carry in one piece
//! (a screen frame, a spoken reply, a Library file) is stashed and read back
//! in `blob_read` pieces; a voice note arrives the same way through `upload`.

use std::io::Cursor;
use std::sync::Mutex;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::commands::bots as cmd;
use crate::commands::voice;
use crate::error::AppError;
use crate::transcribe::service;
use crate::voice::{audio, live};
use crate::AppState;

/// The tools a paired phone may call here.
const NAMES: &[&str] = &[
    "bots_list",
    "bots_search",
    "bot_rows",
    "bot_send",
    "bot_cancel",
    "bot_new_chat",
    "bot_save",
    "bot_delete",
    "bot_interrupt",
    "bot_respond",
    "bot_card_answer",
    "bot_app_connected",
    "routine_save",
    "routine_delete",
    "routine_run",
    "bot_policy_set",
    "composio_apps",
    "composio_connect",
    "composio_disconnect",
    "bot_computer",
    "bot_screen",
    "bot_frame",
    "bot_library",
    "bot_library_read",
    "bot_library_delete",
    "bot_memory",
    "bot_memory_save",
    "bot_memory_delete",
    "bot_skills",
    "bot_skill_save",
    "bot_skill_delete",
    "bot_speak",
    "bot_voices",
    "blob_read",
    "upload",
    "transcribe",
    "warm_voice",
    "voice_stream",
];

/// Base64 characters per piece: a piece and its envelope stay inside one relay
/// frame (see `PHONE_BYTES` in tools/mobile.rs).
const PIECE: usize = 96_000;
/// Serialized rows per `bot_rows` page.
const ROWS_BYTES: usize = 80_000;
/// Longest string a row keeps; tool output past it is cut.
const TEXT: usize = 8_000;
/// A voice note, as base64.
const UPLOAD_MAX: usize = 12 * 1024 * 1024;
const LIBRARY_MAX: u64 = 25 * 1024 * 1024;
/// Longest reply read aloud in one synthesis.
const SPEAK_MAX: usize = 2_000;
const FRAME_WIDTH: u32 = 1024;
/// How long the words of a live take wait for its last piece and phrase.
const STREAM_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// Stashed payloads, newest last. ponytail: a short list, not an LRU; a phone
/// reads a piece within seconds of asking.
static BLOBS: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());
static UPLOADS: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());
const KEPT: usize = 12;
const REPLY_MAX: usize = 130_000;
/// Catalog apps per `composio_apps` answer: the whole catalog is too big to send.
const APPS_SHOWN: usize = 40;

/// `None` when `name` is not a Bots tool, so tools/mobile.rs carries on.
pub async fn call(name: &str, args: &Value, app: &AppHandle) -> Option<Result<Value, AppError>> {
    if !NAMES.contains(&name) {
        return None;
    }
    Some(run(name, args, app).await.and_then(|value| {
        // A relay frame carries at most 256 KiB; big payloads go through `stash`.
        if value.to_string().len() > REPLY_MAX {
            return Err(AppError::Agent(
                "That is too large to show on the phone; open it in NovaDesk".into(),
            ));
        }
        Ok(value)
    }))
}

fn get<T: DeserializeOwned>(args: &Value, key: &str) -> Result<T, AppError> {
    serde_json::from_value(args.get(key).cloned().unwrap_or(Value::Null))
        .map_err(|error| AppError::Agent(format!("{key}: {error}")))
}

fn to<T: serde::Serialize>(value: T) -> Result<Value, AppError> {
    serde_json::to_value(value).map_err(|error| AppError::Agent(error.to_string()))
}

async fn run(name: &str, a: &Value, app: &AppHandle) -> Result<Value, AppError> {
    let s = || app.state::<AppState>();
    let id = || get::<String>(a, "id");
    match name {
        "bots_list" => cmd::bots_list(s()),
        "bots_search" => to(cmd::bots_search(get(a, "query")?, s())?),
        "bot_rows" => rows(app, a),
        "bot_send" => send(app, a).await,
        "bot_cancel" => to(cmd::bot_cancel(id()?, s())?),
        "bot_new_chat" => to(cmd::bot_new_chat(id()?, s())?),
        "bot_save" => to(cmd::bot_save(get(a, "draft")?, s())?),
        "bot_delete" => to(cmd::bot_delete(id()?, s()).await?),
        "bot_interrupt" => to(cmd::bot_interrupt(id()?, s())?),
        "bot_respond" => {
            to(cmd::bot_respond(id()?, get(a, "interruptId")?, get(a, "reply")?, s()).await?)
        }
        "bot_card_answer" => to(cmd::bot_card_answer(
            get(a, "cardId")?,
            get(a, "decision")?,
            s(),
        )?),
        "bot_app_connected" => to(cmd::bot_app_connected(
            id()?,
            get(a, "cardId")?,
            get(a, "toolkit")?,
            s(),
        )?),
        "routine_save" => to(cmd::routine_save(get(a, "draft")?, s())?),
        "routine_delete" => to(cmd::routine_delete(id()?, s())?),
        "routine_run" => to(cmd::routine_run(id()?, s())?),
        "bot_policy_set" => to(cmd::bot_policy_set(get(a, "slug")?, get(a, "mode")?, s())?),
        "composio_apps" => apps(cmd::composio_apps(s()).await?, a),
        "composio_connect" => to(cmd::composio_connect(get(a, "toolkit")?, s()).await?),
        "composio_disconnect" => to(cmd::composio_disconnect(get(a, "toolkit")?, s()).await?),
        "bot_computer" => cmd::bot_computer(id()?, get(a, "action")?, s()).await,
        "bot_screen" => {
            let action: String = get(a, "action")?;
            let mut input: Option<Value> = get(a, "input")?;
            if let (Some(input), "manual_action") = (input.as_mut(), action.as_str()) {
                unshrink(&id()?, input);
            }
            cmd::bot_screen(id()?, action, input, s()).await
        }
        "bot_frame" => frame(app, a).await,
        "bot_library" => to(cmd::bot_library(id()?, a["tree"].as_bool(), s())?),
        "bot_library_read" => library_read(app, a),
        "bot_library_delete" => to(cmd::bot_library_delete(id()?, get(a, "name")?, s())?),
        "bot_memory" => to(cmd::bot_memory(id()?, s())?),
        "bot_memory_save" => to(cmd::bot_memory_save(
            id()?,
            get(a, "name")?,
            get(a, "text")?,
            s(),
        )?),
        "bot_memory_delete" => to(cmd::bot_memory_delete(id()?, get(a, "name")?, s())?),
        "bot_skills" => to(cmd::bot_skills(id()?, s())?),
        "bot_skill_save" => to(cmd::bot_skill_save(
            id()?,
            get(a, "previous")?,
            get(a, "name")?,
            get(a, "description")?,
            get(a, "body")?,
            s(),
        )?),
        "bot_skill_delete" => to(cmd::bot_skill_delete(id()?, get(a, "slug")?, s())?),
        "bot_speak" => speak(app, a).await,
        "bot_voices" => to(crate::commands::speak::speak_installed(app.clone())?),
        "blob_read" => blob_read(a),
        "upload" => upload(a),
        // Speech to text for the composer: the words come back, nothing is sent.
        "transcribe" => {
            let text = heard(app, a)
                .await?
                .ok_or_else(|| AppError::Voice("No recording was sent".into()))?;
            Ok(json!({ "text": text }))
        }
        "warm_voice" => {
            warm(app);
            Ok(json!({ "ok": true }))
        }
        "voice_stream" => voice_stream(app, a),
        _ => Err(AppError::Agent(
            "that tool is not available to phones".into(),
        )),
    }
}

/// The connected apps, then up to `APPS_SHOWN` catalog apps matching `query`.
fn apps(mut all: Value, a: &Value) -> Result<Value, AppError> {
    let query = a["query"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let connected: Vec<String> =
        serde_json::from_value(all["connected"].take()).unwrap_or_default();
    let mut apps: Vec<Value> = serde_json::from_value(all["apps"].take()).unwrap_or_default();
    let on = |app: &Value| {
        connected
            .iter()
            .any(|slug| app["slug"].as_str() == Some(slug))
    };
    let hit = |app: &Value| {
        query.is_empty()
            || ["slug", "name", "description"].iter().any(|key| {
                app[key]
                    .as_str()
                    .unwrap_or_default()
                    .to_lowercase()
                    .contains(&query)
            })
    };
    apps.sort_by_key(|app| !on(app));
    let mut shown = 0;
    apps.retain(|app| {
        let keep = on(app) || (hit(app) && shown < APPS_SHOWN);
        shown += usize::from(keep && !on(app));
        keep
    });
    Ok(json!({ "apps": apps, "connected": connected }))
}

fn bots_state(app: &AppHandle) -> Result<crate::bots::BotsState, AppError> {
    let bots = app.state::<AppState>().bots.clone();
    if !bots.ready() {
        return Err(AppError::Agent("Bots are still starting".into()));
    }
    Ok(bots)
}

/// Cuts every string past `TEXT` characters: a tool's whole output does not
/// belong on a phone, and one row must fit a page.
fn clip(value: &mut Value) {
    match value {
        Value::String(text) if text.chars().count() > TEXT => {
            *text = text.chars().take(TEXT).collect::<String>() + "…";
        }
        Value::Array(items) => items.iter_mut().for_each(clip),
        Value::Object(fields) => fields.values_mut().for_each(clip),
        _ => {}
    }
}

/// One page of a bot's transcript from `offset`. Rows only ever append within
/// a generation, so a phone asks again from the count it holds; a new
/// `generation` means a new chat and starts it over.
fn rows(app: &AppHandle, a: &Value) -> Result<Value, AppError> {
    let id: String = get(a, "id")?;
    let offset = a["offset"].as_u64().unwrap_or(0) as usize;
    let generation = bots_state(app)?.store().bot(&id).map(|bot| bot.generation);
    let all = cmd::bot_rows(id, app.state::<AppState>())?;
    let total = all.len();
    let mut page = Vec::new();
    let mut size = 0;
    for entry in all.into_iter().skip(offset) {
        let mut row = to(entry)?;
        clip(&mut row);
        let bytes = row.to_string().len();
        if !page.is_empty() && size + bytes > ROWS_BYTES {
            break;
        }
        size += bytes;
        page.push(row);
    }
    let next = offset + page.len();
    Ok(json!({
        "rows": page,
        "nextOffset": (next < total).then_some(next),
        "total": total,
        "generation": generation,
    }))
}

/// A message, typed or spoken: a recording (see [`recording`]) is transcribed
/// here with the chosen speech-to-text model and sent as a voice turn.
async fn send(app: &AppHandle, a: &Value) -> Result<Value, AppError> {
    let id: String = get(a, "id")?;
    let mut text = a["text"].as_str().unwrap_or_default().trim().to_owned();
    let mut voice = a["voice"].as_bool().unwrap_or(false);
    if let Some(heard) = heard(app, a).await? {
        text = [text, heard].join("\n").trim().to_owned();
        voice = true;
    }
    if text.is_empty() {
        return Err(AppError::Voice(
            "Nothing was heard. Try again a little closer to the phone.".into(),
        ));
    }
    cmd::bot_send(id, text.clone(), Some(voice), app.state::<AppState>())?;
    Ok(json!({ "text": text }))
}

/// What the phone said, if it sent speech: a live stream (`voiceStream`, see
/// [`voice_stream`]) or a recording (see [`recording`]).
async fn heard(app: &AppHandle, a: &Value) -> Result<Option<String>, AppError> {
    if let Some(id) = a["voiceStream"].as_str() {
        return stream_words(app, id).await.map(Some);
    }
    match recording(a)? {
        Some(recording) => transcribe(app, &recording).await.map(Some),
        None => Ok(None),
    }
}

/// A phone's recording to words, by the model or service chosen in NovaDesk
/// Settings, Voice.
async fn transcribe(app: &AppHandle, base64: &str) -> Result<String, AppError> {
    let bytes = STANDARD
        .decode(base64)
        .map_err(|_| AppError::Voice("The recording arrived damaged".into()))?;
    let samples = tauri::async_runtime::spawn_blocking(move || {
        let (samples, rate, channels) = decode_audio(bytes)?;
        audio::to_model_input(&samples, channels, rate)
    })
    .await
    .map_err(|error| AppError::Voice(error.to_string()))??;
    words(app, samples).await
}

/// One piece of a phone's live microphone: `data` is base64 16-bit PCM at
/// `rate` (16 kHz unless said), `seq` counts the pieces from 0, `end` marks the
/// last and `cancel` drops the take. Phrases are transcribed as their pauses
/// arrive (voice/live.rs), so when the phone asks for the words (`voiceStream`
/// in `transcribe` or `bot_send`) only the last one is left.
fn voice_stream(app: &AppHandle, a: &Value) -> Result<Value, AppError> {
    let id: String = get(a, "id")?;
    if a["cancel"].as_bool().unwrap_or(false) {
        live::cancel(&id);
        return Ok(json!({ "ok": true }));
    }
    let seq: u64 = get(a, "seq")?;
    let rate = a["rate"]
        .as_u64()
        .map_or(audio::TARGET_RATE, |rate| rate as u32);
    let bytes = STANDARD
        .decode(a["data"].as_str().unwrap_or_default())
        .map_err(|_| AppError::Voice("The recording arrived damaged".into()))?;
    let pcm: Vec<f32> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| f32::from(i16::from_le_bytes(*pair)) / 32_768.0)
        .collect();
    let samples = audio::to_model_input(&pcm, 1, rate)?;
    if seq == 0 {
        warm(app);
    }
    if let Some(phrase) = live::push(&id, seq, samples, a["end"].as_bool().unwrap_or(false))
        .map_err(AppError::Voice)?
    {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut phrase = phrase;
            loop {
                let heard = words(&app, phrase).await.map_err(|error| error.to_string());
                match live::finished(&id, heard) {
                    Some(next) => phrase = next,
                    None => break,
                }
            }
        });
    }
    Ok(json!({ "ok": true }))
}

/// The whole of a live take's words, once its last piece is in: the phrases
/// already heard, then the rest. The phone asks right after sending the last
/// piece, so this waits for it (and for a phrase still being transcribed).
async fn stream_words(app: &AppHandle, id: &str) -> Result<String, AppError> {
    let started = std::time::Instant::now();
    loop {
        match live::take(id) {
            live::State::Ready { mut texts, rest } => {
                let last = words(app, rest).await?;
                texts.push(last);
                return Ok(live::join(&texts));
            }
            live::State::Failed(error) => return Err(AppError::Voice(error)),
            live::State::Missing => {
                return Err(AppError::Voice(
                    "That recording did not reach NovaDesk; try again".into(),
                ))
            }
            live::State::Waiting if started.elapsed() > STREAM_WAIT => {
                live::cancel(id);
                return Err(AppError::Voice(
                    "The end of the recording did not arrive; try again".into(),
                ));
            }
            live::State::Waiting => tokio::time::sleep(std::time::Duration::from_millis(20)).await,
        }
    }
}

/// 16 kHz mono speech to words, by the model or service chosen in NovaDesk
/// Settings, Voice, with the quiet before and after it cut off first.
async fn words(app: &AppHandle, samples: Vec<f32>) -> Result<String, AppError> {
    let samples = audio::trim_silence(&samples).to_vec();
    if samples.is_empty() {
        return Ok(String::new()); // the caller says nothing was heard
    }
    let choice = voice::phone_voice();
    let language = choice.as_ref().map(|choice| choice.language.clone());
    if let Some(profile) = service_profile(choice.as_ref()) {
        let language =
            language.filter(|code| !code.is_empty() && !code.eq_ignore_ascii_case("all"));
        let heard =
            service::transcribe(profile, &samples, audio::TARGET_RATE, language.as_deref()).await?;
        return Ok(heard.text.trim().to_owned());
    }
    let model = phone_model(app, choice.as_ref())?;
    let heard = voice::transcribe_samples(app, &model, language, samples).await?;
    Ok(heard.text.trim().to_owned())
}

/// The hosted service, when that is where the owner sends dictation.
fn service_profile(choice: Option<&voice::PhoneVoice>) -> Option<&service::Profile> {
    choice
        .filter(|choice| choice.destination == "service")
        .and_then(|choice| choice.profile.as_ref())
}

/// The owner's downloaded model, or the first one installed when the choice is
/// unknown (the page has not started yet) or no longer on disk.
fn phone_model(app: &AppHandle, choice: Option<&voice::PhoneVoice>) -> Result<String, AppError> {
    let installed = voice::voice_installed(app.clone())?;
    choice
        .map(|choice| choice.model.clone())
        .filter(|model| installed.contains(model))
        .or_else(|| installed.into_iter().next())
        .ok_or_else(|| {
            AppError::Voice("Install a speech-to-text model in NovaDesk Settings, Voice to talk to bots from the phone.".into())
        })
}

/// The phone has opened its microphone: load the model while the person talks.
/// Returns at once; a hosted service has nothing to load.
fn warm(app: &AppHandle) {
    let choice = voice::phone_voice();
    if service_profile(choice.as_ref()).is_some() {
        return;
    }
    let Some(model) = phone_model(app, choice.as_ref())
        .ok()
        .and_then(|id| crate::voice::catalog::find(&id))
    else {
        return;
    };
    let Ok(dir) = crate::voice::download::model_dir(app, model.id) else {
        return;
    };
    let engine = app.state::<AppState>().voice.clone();
    tauri::async_runtime::spawn_blocking(move || engine.warm(model, &dir));
}

/// The phone's recording (AAC in MP4, as expo-audio's preset writes it) as
/// interleaved f32 samples, its rate and its channel count.
fn decode_audio(bytes: Vec<u8>) -> Result<(Vec<f32>, u32, u16), AppError> {
    use symphonia::core::audio::SampleBuffer;
    use symphonia::core::codecs::DecoderOptions;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    let unreadable = |_| AppError::Voice("NovaDesk cannot read this recording".into());
    let stream = MediaSourceStream::new(Box::new(Cursor::new(bytes)), Default::default());
    let probed = symphonia::default::get_probe()
        .format(
            &Hint::new(),
            stream,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(unreadable)?;
    let mut format = probed.format;
    let track = format
        .default_track()
        .ok_or_else(|| AppError::Voice("The recording has no audio".into()))?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(unreadable)?;
    let (mut samples, mut rate, mut channels) = (Vec::new(), 0, 0);
    while let Ok(packet) = format.next_packet() {
        if packet.track_id() != track_id {
            continue;
        }
        let Ok(decoded) = decoder.decode(&packet) else {
            continue;
        };
        let spec = *decoded.spec();
        rate = spec.rate;
        channels = spec.channels.count() as u16;
        let mut buffer = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        buffer.copy_interleaved_ref(decoded);
        samples.extend_from_slice(buffer.samples());
    }
    if samples.is_empty() || rate == 0 {
        return Err(AppError::Voice("The recording has no audio".into()));
    }
    Ok((samples, rate, channels))
}

/// A width and a height in pixels.
type Size = (u32, u32);
/// A bot, the size of its last frame on a phone, and its screen's own size.
type Shown = (String, Size, Size);
/// Each bot's last frame sent to a phone.
static FRAMES: Mutex<Vec<Shown>> = Mutex::new(Vec::new());

/// The phone taps and reports the size of the shrunk frame; the computer wants
/// its own pixels, and refuses input whose frame size is not its screen's.
fn unshrink(id: &str, input: &mut Value) {
    let Some((_, shown, real)) = FRAMES
        .lock()
        .expect("phone frames")
        .iter()
        .find(|(bot, ..)| bot == id)
        .cloned()
    else {
        return;
    };
    if input["frame_width"].as_u64() != Some(shown.0 as u64) || shown == real {
        return;
    }
    let mut scale = |key: &str, from: u32, to: u32| {
        if let Some(at) = input[key].as_u64() {
            input[key] =
                json!((at * to as u64 / from.max(1) as u64).min(to.saturating_sub(1) as u64));
        }
    };
    scale("x", shown.0, real.0);
    scale("y", shown.1, real.1);
    input["frame_width"] = json!(real.0);
    input["frame_height"] = json!(real.1);
}

/// The live screen as a JPEG no wider than `FRAME_WIDTH`, with its size so the
/// phone can send taps in the same pixels.
async fn frame(app: &AppHandle, a: &Value) -> Result<Value, AppError> {
    let id: String = get(a, "id")?;
    let (status, body) = bots_state(app)?.screen(&id, "GET", "/frame", None).await?;
    if status != 200 {
        return Err(AppError::Agent("The bot's screen is unavailable".into()));
    }
    let (jpeg, width, height, real) = tauri::async_runtime::spawn_blocking(move || shrink(&body))
        .await
        .map_err(|error| AppError::Agent(error.to_string()))??;
    let mut frames = FRAMES.lock().expect("phone frames");
    frames.retain(|(bot, ..)| bot != &id);
    frames.push((id, (width, height), real));
    drop(frames);
    Ok(stash(
        STANDARD.encode(jpeg),
        json!({ "mime": "image/jpeg", "width": width, "height": height }),
    ))
}

/// The frame as a JPEG, its size, and the computer's own size.
type Shrunk = (Vec<u8>, u32, u32, Size);

fn shrink(png: &[u8]) -> Result<Shrunk, AppError> {
    let broken = |_| AppError::Agent("The bot's screen sent a broken frame".into());
    let mut image = image::load_from_memory(png).map_err(broken)?;
    let real = (image.width(), image.height());
    if image.width() > FRAME_WIDTH {
        let height = image.height() * FRAME_WIDTH / image.width();
        image = image.resize_exact(FRAME_WIDTH, height, image::imageops::FilterType::Triangle);
    }
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 70)
        .encode_image(&image.to_rgb8())
        .map_err(broken)?;
    Ok((out, image.width(), image.height(), real))
}

fn library_read(app: &AppHandle, a: &Value) -> Result<Value, AppError> {
    let id: String = get(a, "id")?;
    let name: String = get(a, "name")?;
    let path = cmd::library_path(&bots_state(app)?.store().library(&id), &name)?;
    let size = std::fs::metadata(&path)
        .map_err(|e| AppError::from_io(e, &path))?
        .len();
    if size > LIBRARY_MAX {
        return Err(AppError::Agent(
            "Files over 25 MiB stay on the computer".into(),
        ));
    }
    let bytes = std::fs::read(&path).map_err(|e| AppError::from_io(e, &path))?;
    Ok(stash(
        STANDARD.encode(bytes),
        json!({ "name": name, "size": size }),
    ))
}

/// A reply in the bot's own NovaDesk voice, as a 16-bit WAV. `{ none: true }`
/// when the bot has none, and the phone speaks with its own voice instead.
async fn speak(app: &AppHandle, a: &Value) -> Result<Value, AppError> {
    let id: String = get(a, "id")?;
    let text: String = get(a, "text")?;
    let bot = bots_state(app)?
        .store()
        .bot(&id)
        .ok_or_else(|| AppError::Agent("No such bot".into()))?;
    let Some(model) = bot.voice.clone() else {
        return Ok(json!({ "none": true }));
    };
    let text: String = text.chars().take(SPEAK_MAX).collect();
    let request = serde_json::from_value(json!({
        "destination": "local",
        "modelId": model,
        "text": text,
        "speed": bot.voice_speed.unwrap_or(1.0),
    }))
    .map_err(|error| AppError::Speak(error.to_string()))?;
    let audio =
        crate::commands::speak::speak_synthesize(app.clone(), request, app.state::<AppState>())
            .await?;
    let bytes = STANDARD
        .decode(&audio.audio)
        .map_err(|_| AppError::Speak("The voice sent broken audio".into()))?;
    let (bytes, mime) = match audio.kind {
        "samples" => (wav(&bytes, audio.sample_rate), "audio/wav"),
        "mp3" => (bytes, "audio/mpeg"),
        "ogg" => (bytes, "audio/ogg"),
        _ => (bytes, "audio/wav"),
    };
    Ok(stash(
        STANDARD.encode(bytes),
        json!({ "mime": mime, "ms": audio.ms }),
    ))
}

/// Little-endian f32 samples (mono) as a 16-bit PCM WAV file.
fn wav(samples: &[u8], rate: u32) -> Vec<u8> {
    let pcm: Vec<u8> = samples
        .as_chunks::<4>()
        .0
        .iter()
        .flat_map(|chunk| {
            let value = f32::from_le_bytes(*chunk);
            ((value.clamp(-1.0, 1.0) * i16::MAX as f32) as i16).to_le_bytes()
        })
        .collect();
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + pcm.len() as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
    out.extend_from_slice(&pcm);
    out
}

fn keep(store: &Mutex<Vec<(String, String)>>, key: String, data: String) {
    let mut kept = store.lock().expect("phone stash");
    kept.retain(|(other, _)| *other != key);
    kept.push((key, data));
    let excess = kept.len().saturating_sub(KEPT);
    kept.drain(..excess);
}

/// The phone's recording as base64: sent inline as `audioData` (a short one,
/// which saves the upload's round trip) or uploaded first and named by `audio`.
fn recording(a: &Value) -> Result<Option<String>, AppError> {
    if let Some(data) = a["audioData"].as_str() {
        return Ok(Some(data.to_owned()));
    }
    a["audio"]
        .as_str()
        .map(|key| take(&UPLOADS, key))
        .transpose()
}

fn take(store: &Mutex<Vec<(String, String)>>, key: &str) -> Result<String, AppError> {
    let mut kept = store.lock().expect("phone stash");
    let at = kept
        .iter()
        .position(|(other, _)| other == key)
        .ok_or_else(|| AppError::Agent("That upload is gone; send it again".into()))?;
    Ok(kept.remove(at).1)
}

/// The first piece of `data` with `head`, keeping the rest for `blob_read`.
fn stash(data: String, mut head: Value) -> Value {
    let key = uuid::Uuid::new_v4().to_string();
    head["key"] = json!(key);
    head["data"] = json!(data[..data.len().min(PIECE)]);
    head["next"] = json!((data.len() > PIECE).then_some(PIECE));
    if data.len() > PIECE {
        keep(&BLOBS, key, data);
    }
    head
}

fn blob_read(a: &Value) -> Result<Value, AppError> {
    let key: String = get(a, "key")?;
    let offset = a["offset"].as_u64().unwrap_or(0) as usize;
    let kept = BLOBS.lock().expect("phone stash");
    let data = kept
        .iter()
        .find(|(other, _)| *other == key)
        .map(|(_, data)| data)
        .ok_or_else(|| AppError::Agent("That download expired; ask again".into()))?;
    let start = offset.min(data.len());
    let end = (start + PIECE).min(data.len());
    Ok(json!({ "data": data[start..end], "next": (end < data.len()).then_some(end) }))
}

/// One piece of a voice note: the first call opens it, later ones name its id.
fn upload(a: &Value) -> Result<Value, AppError> {
    let piece = a["data"].as_str().unwrap_or_default();
    let mut kept = UPLOADS.lock().expect("phone stash");
    let id = match a["id"].as_str() {
        Some(id) => id.to_owned(),
        None => {
            let id = uuid::Uuid::new_v4().to_string();
            kept.push((id.clone(), String::new()));
            let excess = kept.len().saturating_sub(KEPT);
            kept.drain(..excess);
            id
        }
    };
    let entry = kept
        .iter_mut()
        .find(|(other, _)| *other == id)
        .ok_or_else(|| AppError::Agent("That upload is gone; send it again".into()))?;
    if entry.1.len() + piece.len() > UPLOAD_MAX {
        return Err(AppError::Agent("Voice notes stop at about 9 MB".into()));
    }
    entry.1.push_str(piece);
    Ok(json!({ "id": id }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_large_payload_comes_back_whole_piece_by_piece() {
        let data: String = "ab".repeat(PIECE);
        let head = stash(data.clone(), json!({ "mime": "x" }));
        let mut got = head["data"].as_str().unwrap().to_owned();
        let mut next = head["next"].as_u64();
        while let Some(offset) = next {
            let page = blob_read(&json!({ "key": head["key"], "offset": offset })).unwrap();
            got.push_str(page["data"].as_str().unwrap());
            next = page["next"].as_u64();
        }
        assert_eq!(got, data);
        let small = stash("tiny".into(), json!({}));
        assert_eq!(small["data"], "tiny");
        assert!(small["next"].is_null());
    }

    #[test]
    fn a_voice_note_is_assembled_and_used_once() {
        let first = upload(&json!({ "data": "AAAA" })).unwrap();
        let id = first["id"].as_str().unwrap().to_owned();
        upload(&json!({ "id": id, "data": "BBBB" })).unwrap();
        assert_eq!(take(&UPLOADS, &id).unwrap(), "AAAABBBB");
        assert!(take(&UPLOADS, &id).is_err());
    }

    #[test]
    fn long_text_is_clipped_everywhere_in_a_row() {
        let mut row =
            json!({ "event": { "output": "x".repeat(TEXT + 50), "list": ["y".repeat(TEXT + 1)] } });
        clip(&mut row);
        assert_eq!(
            row["event"]["output"].as_str().unwrap().chars().count(),
            TEXT + 1
        );
        assert_eq!(
            row["event"]["list"][0].as_str().unwrap().chars().count(),
            TEXT + 1
        );
    }

    #[test]
    fn apps_keep_the_connected_and_a_page_of_matches() {
        let catalog: Vec<Value> = (0..100)
            .map(|n| json!({ "slug": format!("app{n}"), "name": format!("App {n}") }))
            .collect();
        let all = || json!({ "apps": catalog, "connected": ["app99"] });
        let page = apps(all(), &json!({})).unwrap();
        assert_eq!(page["apps"].as_array().unwrap().len(), APPS_SHOWN + 1);
        assert_eq!(page["apps"][0]["slug"], "app99");
        let found = apps(all(), &json!({ "query": "app 4" })).unwrap();
        let slugs: Vec<&str> = found["apps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["slug"].as_str().unwrap())
            .collect();
        // "App 4" and "App 40" to "App 49" match, after the connected one.
        assert_eq!((&slugs[..2], slugs.len()), (&["app99", "app4"][..], 12));
    }

    #[test]
    fn a_phone_recording_decodes_to_samples() {
        // One second of a 440 Hz tone, AAC in MP4 as the phone records it.
        let (samples, rate, channels) =
            decode_audio(include_bytes!("fixtures/tone.m4a").to_vec()).unwrap();
        assert_eq!((rate, channels), (44_100, 2));
        let seconds = samples.len() as f32 / (rate as f32 * channels as f32);
        assert!((0.9..1.2).contains(&seconds), "{seconds}");
        assert!(samples.iter().any(|s| s.abs() > 0.3));
        assert!(decode_audio(b"not audio".to_vec()).is_err());
    }

    #[test]
    fn a_screen_frame_shrinks_to_a_jpeg() {
        let mut png = Vec::new();
        image::RgbImage::new(2048, 1024)
            .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let (jpeg, width, height, real) = shrink(&png).unwrap();
        assert_eq!((width, height, real), (FRAME_WIDTH, 512, (2048, 1024)));
        assert_eq!(&jpeg[..2], [0xFF, 0xD8]);
    }

    #[test]
    fn a_phone_tap_on_the_shrunk_frame_lands_in_the_computers_pixels() {
        FRAMES
            .lock()
            .unwrap()
            .push(("b9".into(), (1024, 640), (1280, 800)));
        let mut tap = json!({ "action": "click", "x": 512, "y": 639, "frame_width": 1024, "frame_height": 640 });
        unshrink("b9", &mut tap);
        assert_eq!(
            tap,
            json!({ "action": "click", "x": 640, "y": 798, "frame_width": 1280, "frame_height": 800 })
        );
        let mut typed =
            json!({ "action": "type", "text": "hi", "frame_width": 1024, "frame_height": 640 });
        unshrink("b9", &mut typed);
        assert_eq!(typed["frame_width"], json!(1280));
        let mut other = json!({ "action": "click", "x": 5, "frame_width": 1280 });
        unshrink("b0", &mut other);
        assert_eq!(other["x"], json!(5));
    }

    #[test]
    fn samples_become_a_playable_wav() {
        let samples: Vec<u8> = [0.0f32, 1.0, -1.0]
            .iter()
            .flat_map(|s| s.to_le_bytes())
            .collect();
        let file = wav(&samples, 24_000);
        assert_eq!(&file[..4], b"RIFF");
        assert_eq!(file.len(), 44 + 6);
        assert_eq!(i16::from_le_bytes([file[46], file[47]]), i16::MAX);
    }
}
