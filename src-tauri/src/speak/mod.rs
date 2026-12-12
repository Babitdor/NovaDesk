//! Text-to-speech: what Nova can read aloud, and how it does it.
//!
//! Two destinations with nothing in common beyond this module: a Piper binary
//! downloaded next to its voices (engine.rs, one process per utterance), and a
//! hosted speech service (service.rs, one HTTPS POST per utterance). The
//! catalogue describes both, because the page has to show a voice's size before
//! the user has chosen anything.

pub mod catalog;
pub mod engine;
pub mod frontend;
pub mod kokoro;
pub mod onnx;
pub mod service;
pub mod supertonic;

/// How many threads a voice graph gets. ONNX Runtime's default is every logical
/// core and busy-waiting between operators, which on a laptop CPU with slow
/// efficiency cores (and a browser, a launcher, a VM running) made the same
/// sentence take up to 1.6x longer, and unpredictably so. Half the logical
/// cores, not spinning, measured the same as 4 or 8 and steady.
pub fn threads() -> usize {
    (std::thread::available_parallelism().map_or(4, std::num::NonZero::get) / 2).clamp(2, 8)
}

/// A session builder with the thread settings above.
pub fn tuned(
    builder: ort::session::builder::SessionBuilder,
) -> Result<ort::session::builder::SessionBuilder, crate::error::AppError> {
    let failed = |err: ort::Error<ort::session::builder::SessionBuilder>| {
        crate::error::AppError::Speak(format!("onnx session builder: {err}"))
    };
    builder
        .with_intra_threads(threads())
        .map_err(failed)?
        .with_intra_op_spinning(false)
        .map_err(failed)
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_voice_never_gets_less_than_two_or_more_than_eight_threads() {
        assert!((2..=8).contains(&super::threads()));
    }
}
