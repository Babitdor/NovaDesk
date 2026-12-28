//! Voice commands: catalogue, downloads and transcription.

use std::sync::Mutex;

use serde::Deserialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tokio_util::sync::CancellationToken;

use crate::error::AppError;
use crate::transcribe::service::Profile;
use crate::voice::audio;
use crate::voice::catalog::{self, ModelView};
use crate::voice::download::{self, Progress};
use crate::voice::engine::Transcription;
use crate::AppState;

#[tauri::command]
pub fn voice_catalog() -> Vec<ModelView> {
    catalog::MODELS.iter().map(catalog::Model::view).collect()
}

#[tauri::command]
pub fn voice_installed(app: AppHandle) -> Result<Vec<String>, AppError> {
    download::installed(&app)
}

/// Streams a model into the app data folder, reporting bytes as they land.
/// Resolves when the model is installed or the transfer failed.
#[tauri::command]
pub async fn voice_download(
    app: AppHandle,
    id: String,
    on_event: Channel<Progress>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    let cancel = CancellationToken::new();
    // One writer per model. A second transfer into the same folder would
    // interleave two partial files, and the UI can lose track of the first
    // one; refusing here makes a double click harmless.
    if state
        .voice_downloads
        .lock()
        .expect("voice downloads mutex poisoned")
        .insert(id.clone(), cancel.clone())
        .is_some()
    {
        return Err(AppError::Voice("this model is already downloading".into()));
    }

    let result = download::install(&app, &id, &cancel, &on_event).await;

    state
        .voice_downloads
        .lock()
        .expect("voice downloads mutex poisoned")
        .remove(&id);
    result
}

#[tauri::command]
pub fn voice_cancel(id: String, state: State<'_, AppState>) -> bool {
    stop(&state, &id)
}

fn stop(state: &State<'_, AppState>, id: &str) -> bool {
    match state
        .voice_downloads
        .lock()
        .expect("voice downloads mutex poisoned")
        .get(id)
        .cloned()
    {
        Some(token) => {
            token.cancel();
            true
        }
        None => false,
    }
}

#[tauri::command]
pub async fn voice_delete(
    app: AppHandle,
    id: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    // A live download would recreate the folder as it streams, so stop it first.
    stop(&state, &id);
    download::remove(&app, &id).await
}

/// Transcribe one recording.
///
/// "samples" is base64 of little-endian f32, interleaved at the device rate;
/// the downmix and the resample to 16 kHz happen here, on a blocking thread,
/// because that is where they can be tested.
#[tauri::command]
pub async fn voice_transcribe(
    app: AppHandle,
    model_id: String,
    language: Option<String>,
    samples: String,
    sample_rate: u32,
    channels: u16,
) -> Result<Transcription, AppError> {
    let model = catalog::find(&model_id)
        .ok_or_else(|| AppError::Voice(format!("Nova does not know a model called {model_id}")))?;
    if !model.supported {
        return Err(AppError::Voice(
            model
                .unsupported_reason
                .unwrap_or("this model cannot run on this build")
                .to_string(),
        ));
    }
    let prepared = std::time::Instant::now();
    let samples = audio::decode_ipc(&samples, channels, sample_rate)?;
    let prep_ms = prepared.elapsed().as_millis() as u64;
    transcribe_samples(&app, &model_id, language, samples)
        .await
        .map(|done| Transcription { prep_ms, ..done })
}

/// 16 kHz mono samples through a downloaded model, off the async runtime.
pub async fn transcribe_samples(
    app: &AppHandle,
    model_id: &str,
    language: Option<String>,
    samples: Vec<f32>,
) -> Result<Transcription, AppError> {
    let model = catalog::find(model_id)
        .ok_or_else(|| AppError::Voice(format!("Nova does not know a model called {model_id}")))?;
    let dir = download::model_dir(app, model.id)?;
    let language = language.filter(|code| !code.is_empty() && !code.eq_ignore_ascii_case("all"));
    let engine = app.state::<AppState>().voice.clone();
    tauri::async_runtime::spawn_blocking(move || {
        engine.transcribe(model, &dir, language.as_deref(), &samples)
    })
    .await
    .map_err(|err| AppError::Voice(format!("the transcription task failed: {err}")))?
}

/// The page's dictation choice. Settings live in the page's storage, so the
/// page sends this whenever it loads or the choice changes, and a phone talking
/// to this computer is heard by the same model or service the owner picked.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneVoice {
    /// "off", "local" or "service", as the page names them.
    pub destination: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub language: String,
    #[serde(default)]
    pub profile: Option<Profile>,
}

// ponytail: in memory only; the page sends it again every time it starts.
static PHONE: Mutex<Option<PhoneVoice>> = Mutex::new(None);

#[tauri::command]
pub fn voice_phone_set(choice: PhoneVoice) {
    *PHONE.lock().expect("phone voice") = Some(choice);
}

pub fn phone_voice() -> Option<PhoneVoice> {
    PHONE.lock().ok()?.clone()
}

/// Whether ONNX Runtime actually starts in this process.
///
/// The runtime is linked into the executable, so there is no dll to look for;
/// asking ort for its global environment is what makes the library initialise,
/// and a failure there means every transcription in this build will fail. The
/// answer is cached: the environment is a process-wide singleton.
#[tauri::command]
pub fn voice_engine_ready() -> bool {
    static READY: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *READY.get_or_init(|| ort::environment::Environment::current().is_ok())
}
