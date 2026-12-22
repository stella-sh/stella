//! Resource loading for a page: `data:` decoded in place, `file:` read from disk, `http(s):` fetched on a
//! small pool of threads, anything else (Stella's own schemes) handed to the embedder. Every load, the page's own
//! (Blitz's) and its scripts', first passes the page's [`Policy`].

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use blitz_traits::net::{Bytes, NetHandler, NetProvider, Request};
use url::Url;

use crate::policy::{Allowed, Dest, Policy};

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
    policy: Arc<Policy>,
}

impl Net {
    pub fn new(wake: Arc<dyn Fn() + Send + Sync>, custom: Option<Custom>, remote: bool, policy: Arc<Policy>) -> Net {
        Net { wake, custom, pending: Arc::new(AtomicUsize::new(0)), remote, policy }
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

/// Resolves as usual, then refuses a host with any address a page may not reach (so a name can't point at the LAN or
/// this computer, before or after a redirect).
#[derive(Debug, Default)]
struct PublicOnly(ureq::unversioned::resolver::DefaultResolver);

impl ureq::unversioned::resolver::Resolver for PublicOnly {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: ureq::unversioned::transport::NextTimeout,
    ) -> Result<ureq::unversioned::resolver::ResolvedSocketAddrs, ureq::Error> {
        let addrs = self.0.resolve(uri, config, timeout)?;
        if addrs.iter().any(|a| !crate::policy::reachable(a.ip())) {
            let host = uri.host().unwrap_or("");
            return Err(ureq::Error::Io(std::io::Error::new(std::io::ErrorKind::PermissionDenied, format!("pages reach only the public internet, not {host}"))));
        }
        Ok(addrs)
    }
}

fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        let config = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(15)))
            .user_agent("Mozilla/5.0 (X11; Linux x86_64) Stella")
            // Redirects are followed here, each checked against the page's policy; no proxy (it would be the one
            // address resolved, and could be on the LAN).
            .max_redirects(0)
            .proxy(None)
            .build();
        ureq::Agent::with_parts(config, ureq::unversioned::transport::DefaultConnector::default(), PublicOnly::default())
    })
}

const MAX_REDIRECTS: usize = 10;

/// A blocking GET of an http(s) URL for `dest`, at most [`MAX_BYTES`]; every redirect is checked against `policy`.
pub fn get(url: &Url, dest: Dest, policy: &Policy) -> Result<Vec<u8>, String> {
    let mut url = url.clone();
    for _ in 0..=MAX_REDIRECTS {
        let mut res = agent().get(url.as_str()).call().map_err(|e| e.to_string())?;
        if res.status().is_redirection()
            && let Some(location) = res.headers().get("location").and_then(|v| v.to_str().ok())
        {
            let next = url.join(location).map_err(|e| e.to_string())?;
            match policy.check(&next, dest)? {
                Allowed::Network => {
                    url = next;
                    continue;
                }
                _ => return Err(format!("redirected to {next}, which this page may not load")),
            }
        }
        return res.body_mut().with_config().limit(MAX_BYTES).read_to_vec().map_err(|e| e.to_string());
    }
    Err("too many redirects".into())
}
/// The bytes of a `data:` URL.
pub fn data_url(url: &str) -> Result<Vec<u8>, String> {
    let d = data_url::DataUrl::process(url).map_err(|e| format!("{e:?}"))?;
    d.decode_to_vec().map(|(b, _)| b).map_err(|e| format!("{e:?}"))
}

fn refused(url: &Url, dest: Dest, why: &str) {
    let mut shown = url.as_str().to_owned();
    if shown.len() > 200 {
        shown.truncate(200);
    }
    eprintln!("[htmlpage] refused {dest:?} {shown}: {why}");
}

/// Loads `url` for `dest` under `policy`, on the pool; `done` gets the bytes or why not, from any thread.
pub(crate) fn load(
    policy: &Arc<Policy>,
    remote: bool,
    custom: Option<&Custom>,
    url: Url,
    dest: Dest,
    done: Box<dyn FnOnce(Result<Vec<u8>, String>) + Send>,
) {
    match policy.check(&url, dest) {
        Err(why) => {
            refused(&url, dest, &why);
            done(Err(why));
        }
        Ok(Allowed::Data) => done(data_url(url.as_str())),
        Ok(Allowed::Asset(assets)) => spawn(Box::new(move || {
            done(assets.url(url.as_str()).map(|(_, bytes)| bytes.to_vec()).ok_or_else(|| "no such asset".into()));
        })),
        Ok(Allowed::File(path)) => spawn(Box::new(move || {
            let r = std::fs::metadata(&path)
                .map_err(|e| e.to_string())
                .and_then(|m| if m.len() > MAX_BYTES { Err("too large".to_string()) } else { std::fs::read(&path).map_err(|e| e.to_string()) });
            done(r);
        })),
        Ok(Allowed::Network) if remote => {
            let policy = policy.clone();
            spawn(Box::new(move || {
                let r = get(&url, dest, &policy);
                if let Err(why) = &r {
                    refused(&url, dest, why);
                }
                done(r);
            }))
        }
        Ok(Allowed::Network) => done(Err("this page may not reach the network".into())),
        Ok(Allowed::Embedder) => match custom {
            Some(custom) => custom(url.to_string(), done),
            None => done(Err(format!("unsupported scheme {}", url.scheme()))),
        },
    }
}

impl NetProvider for Net {
    fn fetch(&self, _doc_id: usize, request: Request, handler: Box<dyn NetHandler>) {
        let url = request.url.to_string();
        let dest = Dest::from_header(request.headers.get(crate::policy::DEST_HEADER).and_then(|v| v.to_str().ok()));
        let wake = self.wake.clone();
        let pending = self.pending.clone();
        pending.fetch_add(1, Ordering::AcqRel);
        let done = Box::new(move |r: Result<Vec<u8>, String>| {
            match r {
                Ok(b) => handler.bytes(url, Bytes::from(b)),
                Err(e) => handler.error(url, e),
            }
            pending.fetch_sub(1, Ordering::AcqRel);
            wake();
        });
        load(&self.policy, self.remote, self.custom.as_ref(), request.url, dest, done);
    }
}/// The text of a `file:` URL's document, for an embedder that has only the URL.
pub fn read_file_url(url: &str) -> Option<String> {
    let path = url::Url::parse(url).ok()?.to_file_path().ok()?;
    let bytes = std::fs::read(path).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}
