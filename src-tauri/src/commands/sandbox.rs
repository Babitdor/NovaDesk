//! Where generated pages run: a chat's HTML preview and every live artifact.
//!
//! Model output is untrusted, so it never runs in the app's own document. The
//! frontend hands a page here and frames the URL it gets back with
//! `sandbox="allow-scripts ..."` and no `allow-same-origin`, so the page has an
//! opaque origin: no app IPC, no storage, no parent DOM. A `srcdoc` or `blob:`
//! frame would inherit the app's CSP (which forbids inline scripts), so the page
//! is served over loopback with its own policy instead:
//!
//! - scripts and styles may be inline, or come from a short CDN allow-list (a
//!   React artifact loads React and a JSX transform from there);
//! - `connect-src 'none'` and `form-action 'none'`: the page cannot fetch, post
//!   or open sockets, so it cannot send anything anywhere;
//! - images and media may be remote, so a generated page can show a picture.
//!
//! Pages live in memory only, by content hash (the same page framed twice is one
//! entry), at most `MAX_PAGES` of them; the URL carries a per-launch secret.

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::net::{TcpListener, TcpStream};

use super::preview::{headers, read_head, send};
use crate::error::AppError;
use crate::AppState;

const MAX_PAGES: usize = 64;
const MAX_PAGE: usize = 8 * 1024 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const CDNS: &str = "https://cdn.jsdelivr.net https://esm.sh https://unpkg.com";

fn policy() -> String {
    format!(
        "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: {CDNS}; \
         style-src 'unsafe-inline' {CDNS} https://fonts.googleapis.com; \
         font-src data: {CDNS} https://fonts.gstatic.com; img-src data: blob: https:; \
         media-src data: blob: https:; connect-src 'none'; form-action 'none'; \
         base-uri 'none'; worker-src blob:"
    )
}

#[derive(Default)]
struct Pages {
    by_id: HashMap<String, Arc<Vec<u8>>>,
    order: VecDeque<String>,
}

impl Pages {
    fn put(&mut self, html: Vec<u8>) -> String {
        let mut hasher = DefaultHasher::new();
        html.hash(&mut hasher);
        let id = format!("{:016x}", hasher.finish());
        if !self.by_id.contains_key(&id) {
            self.by_id.insert(id.clone(), Arc::new(html));
            self.order.push_back(id.clone());
            while self.order.len() > MAX_PAGES {
                if let Some(old) = self.order.pop_front() {
                    self.by_id.remove(&old);
                }
            }
        }
        id
    }
}

pub struct Sandbox {
    base: String,
    secret: String,
    pages: Arc<Mutex<Pages>>,
}

pub type SandboxSlot = Arc<tokio::sync::Mutex<Option<Sandbox>>>;

/// Registers a generated page and returns the URL to frame it at.
#[tauri::command]
pub async fn sandbox_page(
    html: String,
    state: tauri::State<'_, AppState>,
) -> Result<String, AppError> {
    if html.len() > MAX_PAGE {
        return Err(AppError::Io(
            "the generated page is too large to preview".into(),
        ));
    }
    let mut slot = state.sandbox.lock().await;
    if slot.is_none() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|err| AppError::Io(format!("could not open the sandbox server: {err}")))?;
        let port = listener
            .local_addr()
            .map_err(|err| AppError::Io(err.to_string()))?
            .port();
        let sandbox = Sandbox {
            base: format!("http://127.0.0.1:{port}"),
            secret: uuid::Uuid::new_v4().simple().to_string(),
            pages: Arc::default(),
        };
        tokio::spawn(serve(
            listener,
            sandbox.secret.clone(),
            sandbox.pages.clone(),
        ));
        *slot = Some(sandbox);
    }
    let sandbox = slot.as_ref().expect("sandbox started above");
    let id = sandbox
        .pages
        .lock()
        .expect("sandbox pages poisoned")
        .put(html.into_bytes());
    Ok(format!("{}/{}/{id}", sandbox.base, sandbox.secret))
}

async fn serve(listener: TcpListener, secret: String, pages: Arc<Mutex<Pages>>) {
    while let Ok((stream, _)) = listener.accept().await {
        let secret = secret.clone();
        let pages = pages.clone();
        tokio::spawn(async move {
            let _ = handle(stream, &secret, &pages).await;
        });
    }
}

/// The page id a request names, or `None`.
fn page_id<'a>(target: &'a str, secret: &str) -> Option<&'a str> {
    let path = target.split(['?', '#']).next()?;
    let id = path
        .strip_prefix('/')?
        .strip_prefix(secret)?
        .strip_prefix('/')?;
    (id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit())).then_some(id)
}

async fn handle(mut stream: TcpStream, secret: &str, pages: &Mutex<Pages>) -> std::io::Result<()> {
    let text = "text/plain; charset=utf-8";
    let Ok(Ok(head)) = tokio::time::timeout(READ_TIMEOUT, read_head(&mut stream)).await else {
        return send(&mut stream, &headers(400, text, 0, ""), b"", false).await;
    };
    let mut line = head.split("\r\n").next().unwrap_or_default().split(' ');
    let method = line.next().unwrap_or_default();
    let target = line.next().unwrap_or_default();
    if method != "GET" && method != "HEAD" {
        return send(&mut stream, &headers(405, text, 0, ""), b"", false).await;
    }
    let page = page_id(target, secret).and_then(|id| pages.lock().ok()?.by_id.get(id).cloned());
    let Some(page) = page else {
        return send(
            &mut stream,
            &headers(404, text, 0, ""),
            b"",
            method == "HEAD",
        )
        .await;
    };
    let extra = format!(
        "Content-Security-Policy: {}\r\nReferrer-Policy: no-referrer\r\n",
        policy()
    );
    send(
        &mut stream,
        &headers(200, "text/html; charset=utf-8", page.len(), &extra),
        &page,
        method == "HEAD",
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_is_named_by_its_content_and_old_pages_are_dropped() {
        let mut pages = Pages::default();
        let first = pages.put(b"<p>one</p>".to_vec());
        assert_eq!(first, pages.put(b"<p>one</p>".to_vec()));
        for n in 0..MAX_PAGES {
            pages.put(format!("<p>{n}</p>").into_bytes());
        }
        assert!(!pages.by_id.contains_key(&first));
        assert_eq!(pages.by_id.len(), MAX_PAGES);
    }

    #[test]
    fn only_the_secret_path_names_a_page() {
        let id = "0123456789abcdef";
        assert_eq!(page_id(&format!("/s3cret/{id}?v=1"), "s3cret"), Some(id));
        assert_eq!(page_id(&format!("/other/{id}"), "s3cret"), None);
        assert_eq!(page_id("/s3cret/../etc", "s3cret"), None);
        assert_eq!(page_id("/s3cret/", "s3cret"), None);
    }

    #[test]
    fn the_policy_blocks_every_way_out() {
        let csp = policy();
        assert!(csp.contains("connect-src 'none'"));
        assert!(csp.contains("form-action 'none'"));
        assert!(!csp.contains("allow-same-origin"));
    }
}
