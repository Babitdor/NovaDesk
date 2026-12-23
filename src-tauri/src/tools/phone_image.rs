//! Images a task or a bot read, previewed on a paired phone.
//!
//! The phone names an image as `desk:<task>:<path>` or `bot:<bot>:<path>`, the
//! path taken from a tool call in that transcript, or `bot:<bot>:call:<id>` for
//! a screenshot a bot's tool returned inline. A file is served only when
//! that transcript did read it, only when it is a PNG or JPEG that decodes, and
//! only as a re-encoded JPEG thumbnail, so a phone cannot use this to read an
//! arbitrary file.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};

use crate::error::AppError;

/// Base64 characters per reply: one relay frame holds about 120 kB.
const CHUNK: usize = 100_000;
const MAX_FILE: u64 = 30 * 1024 * 1024;
const WIDTH: u32 = 1280;
const KEPT: usize = 6;
/// Encoded thumbnails by id, newest last: the phone reads one in several calls.
static CACHE: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

pub fn is_image(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

pub enum Owner<'a> {
    Task(&'a str),
    Bot(&'a str),
}

/// `desk:<task>:<path>` or `bot:<bot>:<path>`; the path may itself hold colons.
/// A bot's `call:<id>` names an inline image instead of a path.
pub fn parse(id: &str) -> Option<(Owner<'_>, &str)> {
    let (kind, rest) = id.split_once(':')?;
    let (owner, path) = rest.split_once(':')?;
    let inline = kind == "bot" && path.starts_with("call:");
    if owner.is_empty() || !(inline || is_image(path)) || path.contains('\0') {
        return None;
    }
    match kind {
        "desk" => Some((Owner::Task(owner), path)),
        "bot" => Some((Owner::Bot(owner), path)),
        _ => None,
    }
}

/// Whether a transcript's text mentions `path`, raw or as a JSON string (where
/// a Windows path's backslashes are doubled).
pub fn mentions(transcript: &str, path: &str) -> bool {
    let escaped = serde_json::to_string(path).unwrap_or_default();
    transcript.contains(path) || transcript.contains(escaped.trim_matches('"'))
}

/// A relative path is relative to the folder the agent worked in.
pub fn resolve(path: &str, base: Option<&Path>) -> PathBuf {
    let path = Path::new(path);
    match base {
        Some(base) if path.is_relative() => base.join(path),
        _ => path.to_path_buf(),
    }
}

/// Where the first inline image in a tool's output sits: a `data:image/…;base64,`
/// URL, or a JSON `"data"` string (MCP and Anthropic image blocks) that decodes
/// to an image. The span is the base64 itself.
fn inline_span(output: &str) -> Option<(usize, usize, Vec<u8>)> {
    let base64_end = |from: usize| {
        output[from..]
            .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=')))
            .map_or(output.len(), |end| from + end)
    };
    let mut starts: Vec<usize> = output
        .match_indices("data:image/")
        .filter_map(|(at, _)| output[at..].find(";base64,").map(|to| at + to + 8))
        .collect();
    for key in ["\"data\":\"", "\"data\": \""] {
        starts.extend(output.match_indices(key).map(|(at, _)| at + key.len()));
    }
    starts.sort_unstable();
    starts.into_iter().find_map(|start| {
        let end = base64_end(start);
        let bytes = STANDARD.decode(&output[start..end]).ok()?;
        image::guess_format(&bytes).ok()?;
        Some((start, end, bytes))
    })
}

/// The first image a tool returned inline, decoded.
pub fn inline_image(output: &str) -> Option<Vec<u8>> {
    inline_span(output).map(|(_, _, bytes)| bytes)
}

/// Saves the images a tool returned inline (a screenshot) to files and puts
/// `[image: <path>]` first in its output instead: a chat keeps only the start of
/// a tool's output, which the base64 would fill, and a phone previews the file.
pub fn stash_inline(mut output: String) -> String {
    let directory = std::env::temp_dir().join("novadesk-captures");
    let mut saved = String::new();
    // ponytail: four per result; the rest stay inline and get clipped like before.
    for _ in 0..4 {
        let Some((start, end, bytes)) = inline_span(&output) else {
            break;
        };
        let extension = match image::guess_format(&bytes) {
            Ok(image::ImageFormat::Jpeg) => "jpg",
            _ => "png",
        };
        let path = directory.join(format!("inline-{}.{extension}", uuid::Uuid::new_v4()));
        if std::fs::create_dir_all(&directory).is_err() || std::fs::write(&path, &bytes).is_err() {
            break;
        }
        saved.push_str(&format!("[image: {}]\n", path.display()));
        output.replace_range(start..end, "…");
    }
    saved + &output
}

/// A file a tool read or saved, or the bytes of an image it returned.
pub enum Source {
    File(PathBuf),
    Bytes(Vec<u8>),
}

fn thumbnail(source: Source) -> Result<String, AppError> {
    let bytes = match source {
        Source::Bytes(bytes) => bytes,
        Source::File(path) => {
            let size = std::fs::metadata(&path)
                .map_err(|_| AppError::Agent("That image is gone".into()))?
                .len();
            if size > MAX_FILE {
                return Err(AppError::Agent("That image is too large to preview".into()));
            }
            std::fs::read(&path).map_err(|_| AppError::Agent("That image is gone".into()))?
        }
    };
    let mut image = image::load_from_memory(&bytes)
        .map_err(|_| AppError::Agent("That file is not an image NovaDesk can show".into()))?;
    if image.width() > WIDTH {
        image = image.resize(WIDTH, u32::MAX, image::imageops::FilterType::Triangle);
    }
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 80)
        .encode_image(&image.to_rgb8())
        .map_err(|error| AppError::Agent(error.to_string()))?;
    Ok(STANDARD.encode(out))
}

/// One piece of the thumbnail, the way NovaCode's `read_image` answers:
/// `{ data, next, mime }`, `next` being the offset to ask for or null.
pub async fn piece(id: &str, source: Source, offset: usize) -> Result<Value, AppError> {
    let known = CACHE
        .lock()
        .expect("phone images")
        .iter()
        .find(|(key, _)| key == id)
        .map(|(_, data)| data.clone());
    let data = match known {
        Some(data) => data,
        None => {
            let data = tauri::async_runtime::spawn_blocking(move || thumbnail(source))
                .await
                .map_err(|error| AppError::Agent(error.to_string()))??;
            let mut cache = CACHE.lock().expect("phone images");
            cache.push((id.to_owned(), data.clone()));
            let excess = cache.len().saturating_sub(KEPT);
            cache.drain(..excess);
            data
        }
    };
    let start = offset.min(data.len());
    let end = (start + CHUNK).min(data.len());
    Ok(
        json!({ "data": &data[start..end], "next": (end < data.len()).then_some(end), "mime": "image/jpeg" }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_name_an_owner_and_an_image_path() {
        assert!(matches!(
            parse("desk:t1:C:\\pics\\a.PNG"),
            Some((Owner::Task("t1"), "C:\\pics\\a.PNG"))
        ));
        assert!(matches!(
            parse("bot:b2:shots/x.jpeg"),
            Some((Owner::Bot("b2"), "shots/x.jpeg"))
        ));
        assert!(parse("desk:t1:C:\\secrets\\.env").is_none());
        assert!(parse("other:t1:a.png").is_none());
        assert!(parse("desk::a.png").is_none());
        assert!(matches!(
            parse("bot:b2:call:c9"),
            Some((Owner::Bot("b2"), "call:c9"))
        ));
        assert!(parse("desk:t1:call:c9").is_none());
    }

    #[test]
    fn a_path_counts_only_when_the_transcript_names_it() {
        let input = r#"{"file_path":"C:\\pics\\a.png"}"#;
        assert!(mentions(input, "C:\\pics\\a.png"));
        assert!(!mentions(input, "C:\\pics\\b.png"));
        assert_eq!(
            resolve("x.png", Some(Path::new("/w"))),
            Path::new("/w").join("x.png")
        );
    }

    #[tokio::test]
    async fn a_thumbnail_comes_in_pieces_and_a_non_image_is_refused() {
        let dir = std::env::temp_dir().join(format!("phone-image-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let png = dir.join("big.png");
        image::RgbImage::from_fn(2400, 1600, |x, y| {
            image::Rgb([(x % 251) as u8, (y % 241) as u8, ((x * y) % 239) as u8])
        })
        .save(&png)
        .unwrap();
        let first = piece("t:big", Source::File(png.clone()), 0).await.unwrap();
        let mut data = first["data"].as_str().unwrap().to_owned();
        let mut next = first["next"].as_u64();
        while let Some(at) = next {
            let more = piece("t:big", Source::File(png.clone()), at as usize)
                .await
                .unwrap();
            data.push_str(more["data"].as_str().unwrap());
            next = more["next"].as_u64();
        }
        let jpeg = image::load_from_memory(&STANDARD.decode(data).unwrap()).unwrap();
        assert_eq!((jpeg.width(), jpeg.height()), (1280, 853));
        let fake = dir.join("fake.png");
        std::fs::write(&fake, b"not an image").unwrap();
        assert!(piece("t:fake", Source::File(fake), 0).await.is_err());
        let mut small = Vec::new();
        image::RgbImage::new(8, 4)
            .write_to(
                &mut std::io::Cursor::new(&mut small),
                image::ImageFormat::Png,
            )
            .unwrap();
        let output = format!(
            "{{\"type\": \"text\"}}\n{{\"type\": \"image_url\", \"image_url\": {{\"url\": \"data:image/png;base64,{}\"}}}}",
            STANDARD.encode(&small)
        );
        let inline = inline_image(&output).unwrap();
        assert_eq!(inline, small);
        assert!(piece("b:call", Source::Bytes(inline), 0).await.is_ok());
        assert!(inline_image("no image here").is_none());
        let claude = format!(
            "[{{\"type\":\"image\",\"source\":{{\"type\":\"base64\",\"media_type\":\"image/png\",\"data\":\"{}\"}}}}]",
            STANDARD.encode(&small)
        );
        let stashed = stash_inline(claude);
        let path = stashed
            .strip_prefix("[image: ")
            .and_then(|rest| rest.split_once("]\n"))
            .unwrap()
            .0;
        assert_eq!(std::fs::read(path).unwrap(), small);
        assert!(stashed.ends_with(r#""data":"…"}}]"#));
        let _ = std::fs::remove_file(path);
        assert_eq!(
            stash_inline("{\"data\":\"aGk=\"}".into()),
            "{\"data\":\"aGk=\"}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
