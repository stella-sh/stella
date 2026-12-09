//! Resource loading for a page: `data:` decoded in place, `file:` read from disk, `http(s):` fetched on a
//! small pool of threads, anything else (Stella's own schemes) handed to the embedder.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use blitz_traits::net::{Bytes, NetHandler, NetProvider, Request};

/// Largest response a page may load (a deliverable's images, CSS and scripts).
pub const MAX_BYTES: u64 = 32 << 20;

/// Fetches a URL the built-in schemes don't know; calls `done` with the bytes or an error, from any thread.
pub type Custom = Arc<dyn Fn(String, Box<dyn FnOnce(Result<Vec<u8>, String>) + Send>) + Send + Sync>;

pub struct Net {
    /// Called after every finished load, so the page's thread resolves again.
    wake: Arc<dyn Fn() + Send + Sync>,
    custom: Option<Custom>,
    /// Loads in flight; the page reports itself loaded once this is back at zero.
    pub pending: Arc<AtomicUsize>,
    /// Whether pages may reach the network at all.
    remote: bool,
}

impl Net {
    pub fn new(wake: Arc<dyn Fn() + Send + Sync>, custom: Option<Custom>, remote: bool) -> Net {
        Net { wake, custom, pending: Arc::new(AtomicUsize::new(0)), remote }
    }
}

type Job = Box<dyn FnOnce() + Send>;

/// A few threads shared by every page for blocking loads.
fn pool() -> &'static Mutex<Sender<Job>> {
    static POOL: OnceLock<Mutex<Sender<Job>>> = OnceLock::new();
    POOL.get_or_init(|| {
        let (tx, rx) = channel::<Job>();
        let rx = Arc::new(Mutex::new(rx));
        for i in 0..4 {
            let rx = rx.clone();
            let _ = std::thread::Builder::new().name(format!("html-net-{i}")).spawn(move || {
                loop {
                    let job = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
                    match job {
                        Ok(job) => job(),
                        Err(_) => return,
                    }
                }
            });
        }
        Mutex::new(tx)
    })
}

pub(crate) fn spawn(job: Job) {
    let _ = pool().lock().unwrap_or_else(|e| e.into_inner()).send(job);
}

fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(15)))
            .user_agent("Mozilla/5.0 (X11; Linux x86_64) Stella")
            .build()
            .into()
    })
}

/// A blocking GET of an http(s) URL, at most [`MAX_BYTES`].
pub fn get(url: &str) -> Result<Vec<u8>, String> {
    let mut res = agent().get(url).call().map_err(|e| e.to_string())?;
    res.body_mut().with_config().limit(MAX_BYTES).read_to_vec().map_err(|e| e.to_string())
}

/// The bytes of a `data:` URL.
pub fn data_url(url: &str) -> Result<Vec<u8>, String> {
    let d = data_url::DataUrl::process(url).map_err(|e| format!("{e:?}"))?;
    d.decode_to_vec().map(|(b, _)| b).map_err(|e| format!("{e:?}"))
}

impl NetProvider for Net {
    fn fetch(&self, _doc_id: usize, request: Request, handler: Box<dyn NetHandler>) {
        let url = request.url.to_string();
        let wake = self.wake.clone();
        let pending = self.pending.clone();
        pending.fetch_add(1, Ordering::AcqRel);
        let finish = move |handler: Box<dyn NetHandler>, url: String, r: Result<Vec<u8>, String>| {
            match r {
                Ok(b) => handler.bytes(url, Bytes::from(b)),
                Err(e) => handler.error(url, e),
            }
            pending.fetch_sub(1, Ordering::AcqRel);
            wake();
        };
        match request.url.scheme() {
            "data" => {
                let r = data_url(&url);
                finish(handler, url, r);
            }
            "file" => match request.url.to_file_path() {
                Ok(path) => spawn(Box::new(move || {
                    let r = std::fs::read(&path).map_err(|e| e.to_string());
                    finish(handler, url, r);
                })),
                Err(()) => finish(handler, url, Err("not a file path".into())),
            },
            "http" | "https" if self.remote => spawn(Box::new(move || {
                let r = get(&url);
                finish(handler, url, r);
            })),
            _ => match &self.custom {
                Some(custom) => {
                    let u = url.clone();
                    custom(u, Box::new(move |r| finish(handler, url, r)));
                }
                None => finish(handler, url, Err("unsupported scheme".into())),
            },
        }
    }
}
/// The text of a `file:` URL's document, for an embedder that has only the URL.
pub fn read_file_url(url: &str) -> Option<String> {
    let path = url::Url::parse(url).ok()?.to_file_path().ok()?;
    let bytes = std::fs::read(path).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}
