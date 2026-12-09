//! `fetch`: one pooled HTTP/1.1 + HTTP/2 client per (redirect, proxy, reach) on the io runtime, streaming both bodies.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use futures_util::{FutureExt, StreamExt};
use tokio::sync::mpsc;
use tokio::task::AbortHandle;

use crate::error::{NodeError, Result};
use crate::events::{Done, Event, Flow, SinkSlot, Val};
use crate::handles::Handles;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Redirect {
    Follow,
    Manual,
    Error,
}

#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub enum Proxy {
    Env,
    None,
    Url(String),
}

pub struct Start {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub body_file: Option<String>,
    pub streaming_body: bool,
    pub redirect: Redirect,
    pub timeout_ms: Option<f64>,
    pub proxy: Proxy,
    pub decompress: bool,
    pub public_only: bool,
    /// Connect only to these addresses (already resolved and vetted by the caller): a fresh client, no proxy.
    pub pin: Option<Vec<IpAddr>>,
}

struct Request {
    task: Option<AbortHandle>,
    body: Option<mpsc::Sender<std::io::Result<Bytes>>>,
    flow: Arc<Flow>,
    collect: Arc<AtomicBool>,
}

type ClientKey = (Redirect, Proxy, bool);

struct Pooled {
    client: reqwest::Client,
    active: usize,
    expiry: Option<AbortHandle>,
}

type Clients = HashMap<ClientKey, Pooled>;

/// Idle pooled connections close this long after a client's last request ends: one timer per quiet period
/// instead of hyper's pool interval, which wakes the process forever.
const IDLE_CLOSE: Duration = Duration::from_secs(30);

/// Holds a client busy while a request runs; the last one out arms the idle close.
struct InUse {
    clients: Arc<Mutex<Clients>>,
    key: ClientKey,
}

impl Drop for InUse {
    fn drop(&mut self) {
        let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        let Some(p) = clients.get_mut(&self.key) else { return };
        p.active -= 1;
        if p.active > 0 {
            return;
        }
        let (all, key) = (self.clients.clone(), self.key.clone());
        p.expiry = Some(crate::rt::spawn(async move {
            tokio::time::sleep(IDLE_CLOSE).await;
            let mut clients = all.lock().unwrap_or_else(|e| e.into_inner());
            if clients.get(&key).is_some_and(|p| p.active == 0) {
                clients.remove(&key);
            }
        }).abort_handle());
    }
}

#[derive(Clone, Default)]
pub struct Fetch {
    requests: Arc<Handles<Request>>,
    clients: Arc<Mutex<Clients>>,
    pub sink: SinkSlot,
}

impl Fetch {
    /// Requests in flight.
    pub fn live(&self) -> usize {
        self.requests.len()
    }
}

const MAX_REDIRECTS: usize = 20;
/// Body bytes already buffered by the connection are coalesced into one event up to this size.
const BODY_BATCH: usize = 64 << 10;

/// Room reserved up front for a whole body; past it the buffer grows as bytes arrive.
const WHOLE_PREALLOC: usize = 8 << 20;

/// The largest body delivered in one piece (a JS ArrayBuffer stays below 2 GiB on both VMs).
const WHOLE_MAX: usize = i32::MAX as usize;

impl Fetch {
    fn client(&self, redirect: Redirect, proxy: &Proxy, public_only: bool) -> Result<(reqwest::Client, Option<InUse>)> {
        let proxy_key = match proxy {
            Proxy::Env => Proxy::Url(env_proxy_key()),
            p => p.clone(),
        };
        let key = (redirect, proxy_key, public_only);
        let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = clients.get_mut(&key) {
            p.active += 1;
            if let Some(t) = p.expiry.take() {
                t.abort();
            }
            return Ok((p.client.clone(), Some(InUse { clients: self.clients.clone(), key })));
        }
        let mut b = builder(redirect, public_only)?.pool_idle_timeout(None);
        if public_only {
            b = b.dns_resolver(Arc::new(PublicOnly));
        } else {
            for p in proxies(proxy)? {
                b = b.proxy(p);
            }
        }
        let c = b.build().map_err(|e| NodeError::new("ERR_INVALID_ARG_VALUE", e.to_string()))?;
        clients.insert(key.clone(), Pooled { client: c.clone(), active: 1, expiry: None });
        Ok((c, Some(InUse { clients: self.clients.clone(), key })))
    }

    /// A one-request client that reaches `url`'s host only at `pin`.
    fn pinned(redirect: Redirect, url: &reqwest::Url, pin: &[IpAddr]) -> Result<reqwest::Client> {
        let host = url.host_str().unwrap_or("").trim_start_matches('[').trim_end_matches(']');
        let addrs: Vec<SocketAddr> = pin.iter().map(|ip| SocketAddr::new(*ip, 0)).collect();
        builder(redirect, false)?
            .pool_max_idle_per_host(0)
            .resolve_to_addrs(host, &addrs)
            .build()
            .map_err(|e| NodeError::new("ERR_INVALID_ARG_VALUE", e.to_string()))
    }


    /// Starts a request; its head, body chunks, end or error arrive as events on the fetch sink.
    pub fn start(&self, s: Start) -> Result<u32> {
        let url = reqwest::Url::parse(&s.url).map_err(|e| NodeError::type_error("ERR_INVALID_URL", format!("Invalid URL: {} ({e})", s.url)))?;
        if s.public_only && literal_private(&url) {
            return Err(NodeError::new("ERR_PRIVATE_ADDRESS", format!("{} resolves to a private address", url.host_str().unwrap_or(""))));
        }
        let (client, in_use) = match &s.pin {
            Some(pin) => (Self::pinned(s.redirect, &url, pin)?, None),
            None => self.client(s.redirect, &s.proxy, s.public_only)?,
        };
        let method = reqwest::Method::from_bytes(s.method.as_bytes()).map_err(|_| NodeError::type_error("ERR_INVALID_HTTP_TOKEN", format!("Invalid method: {}", s.method)))?;
        let mut req = client.request(method, url.clone());
        let mut has_encoding = false;
        for (k, v) in &s.headers {
            has_encoding |= k.eq_ignore_ascii_case("accept-encoding");
            req = req.header(k.as_str(), v.as_str());
        }
        if s.decompress && !has_encoding {
            req = req.header("accept-encoding", "gzip, deflate, br");
        }
        if let Some(ms) = s.timeout_ms.filter(|m| *m > 0.0) {
            req = req.timeout(stella_jsvm::duration_from_ms(ms));
        }
        let mut body_tx = None;
        if s.streaming_body {
            let (tx, rx) = mpsc::channel::<std::io::Result<Bytes>>(1);
            body_tx = Some(tx);
            req = req.body(reqwest::Body::wrap_stream(tokio_stream_from(rx)));
        } else if let Some(path) = s.body_file.clone() {
            req = req.body(reqwest::Body::wrap_stream(file_stream(path)));
        } else if let Some(b) = s.body {
            req = req.body(b);
        }
        let flow = Arc::new(Flow::default());
        let collect = Arc::new(AtomicBool::new(false));
        let handle = self.requests.insert(Request { task: None, body: body_tx, flow: flow.clone(), collect: collect.clone() });
        let sink = self.sink.clone();
        let requests = self.requests.clone();
        let decompress = s.decompress;
        let task = crate::rt::spawn(async move {
            let settle = Unsettled { requests, sink, handle };
            let outcome = run(req, &url, handle, &settle.sink, &flow, &collect, decompress).await;
            drop(in_use);
            match outcome {
                Ok(()) => settle.finish("end", vec![]),
                Err((code, message)) => settle.finish("error", vec![Val::Str(code), Val::Str(message)]),
            }
        });
        self.requests.with(handle, |r| r.task = Some(task.abort_handle()));
        Ok(handle)
    }

    pub fn send_body(&self, handle: u32, data: Vec<u8>, done: Done<()>) {
        let Some(tx) = self.requests.with(handle, |r| r.body.clone()).flatten() else {
            done(Err(NodeError::new("ERR_STREAM_WRITE_AFTER_END", "write after end")));
            return;
        };
        crate::rt::spawn(async move {
            done(tx.send(Ok(Bytes::from(data))).await.map_err(|_| NodeError::new("ERR_STREAM_DESTROYED", "the request body is closed")));
        });
    }

    pub fn end_body(&self, handle: u32) {
        self.requests.with(handle, |r| r.body = None);
    }

    /// The caller wants the whole body: from the next batch on it is read into one buffer and delivered as a single
    /// "whole" event, with a zeroed gap for the bytes already sent when the length is known.
    pub fn collect(&self, handle: u32) {
        self.requests.with(handle, |r| {
            r.collect.store(true, Ordering::Release);
            r.flow.resume();
        });
    }

    pub fn pause(&self, handle: u32) {
        self.requests.with(handle, |r| r.flow.pause());
    }

    pub fn resume(&self, handle: u32) {
        self.requests.with(handle, |r| r.flow.resume());
    }

    pub fn abort(&self, handle: u32) {
        if let Some(r) = self.requests.remove(handle) {
            if let Some(t) = r.task {
                t.abort();
            }
            self.sink.emit(handle, "error", vec![Val::from("AbortError"), Val::from("The operation was aborted.")]);
        }
    }

    pub fn close_all(&self) {
        for h in self.requests.keys() {
            if let Some(Some(t)) = self.requests.remove(h).map(|r| r.task) {
                t.abort();
            }
        }
        for (_, p) in self.clients.lock().unwrap_or_else(|e| e.into_inner()).drain() {
            if let Some(t) = p.expiry {
                t.abort();
            }
        }
    }
}

/// Ends a request exactly once: with its outcome, or with an error when its task stops without one (a panic).
struct Unsettled {
    requests: Arc<Handles<Request>>,
    sink: SinkSlot,
    handle: u32,
}

impl Unsettled {
    fn finish(self, kind: &'static str, args: Vec<Val>) {
        if self.requests.remove(self.handle).is_some() {
            self.sink.emit(self.handle, kind, args);
        }
    }
}

impl Drop for Unsettled {
    fn drop(&mut self) {
        if self.requests.remove(self.handle).is_some() {
            self.sink.emit(self.handle, "error", vec![Val::from("ERR_INTERNAL_ASSERTION"), Val::from("the request ended without a response")]);
        }
    }
}

fn body_error(e: std::io::Error) -> (String, String) {
    ("Z_DATA_ERROR".to_owned(), e.to_string())
}

/// The next network batch: one chunk plus whatever the connection already holds, up to BODY_BATCH; None at the end.
async fn next_batch<S>(stream: &mut S) -> std::result::Result<Option<(Vec<Bytes>, bool)>, (String, String)>
where
    S: futures_util::Stream<Item = reqwest::Result<Bytes>> + Unpin,
{
    let Some(first) = stream.next().await else { return Ok(None) };
    let mut chunks = vec![first.map_err(classify)?];
    let mut len = chunks[0].len();
    while len < BODY_BATCH {
        match stream.next().now_or_never() {
            Some(Some(c)) => {
                let c = c.map_err(classify)?;
                len += c.len();
                chunks.push(c);
            }
            Some(None) => return Ok(Some((chunks, true))),
            None => break,
        }
    }
    Ok(Some((chunks, false)))
}

async fn run(req: reqwest::RequestBuilder, url: &reqwest::Url, handle: u32, sink: &SinkSlot, flow: &Flow, collect: &AtomicBool, decompress: bool) -> std::result::Result<(), (String, String)> {
    let res = req.send().await.map_err(classify)?;
    let status = res.status();
    let mut headers = Vec::with_capacity(res.headers().len() * 2);
    for (k, v) in res.headers() {
        headers.push(k.as_str().to_owned());
        headers.push(String::from_utf8_lossy(v.as_bytes()).into_owned());
    }
    let final_url = (res.url() != url).then(|| res.url().to_string());
    let encoding = res.headers().get("content-encoding").and_then(|v| v.to_str().ok()).map(|v| v.trim().to_ascii_lowercase());
    sink.emit(handle, "head", vec![Val::Num(status.as_u16().into()), Val::Str(status.canonical_reason().unwrap_or("").into()), Val::Strs(headers), final_url.map_or(Val::Null, Val::Str)]);
    let length = res.content_length().filter(|_| encoding.is_none() || !decompress);
    let mut inflater = if decompress { encoding.as_deref().and_then(crate::zlib::Inflater::for_encoding) } else { None };
    let mut stream = res.bytes_stream();
    let mut net_done = false;
    let mut sent = 0usize;
    let mut whole: Option<(Vec<u8>, usize)> = None;
    loop {
        let credit = if whole.is_none() { flow.ready(BODY_BATCH).await } else { None };
        let data = match inflater.as_mut() {
            Some(inf) => loop {
                let out = inf.pull(BODY_BATCH).map_err(body_error)?;
                if !out.is_empty() || net_done {
                    break out;
                }
                match next_batch(&mut stream).await? {
                    Some((chunks, ended)) => {
                        for c in &chunks {
                            inf.push(c);
                        }
                        if ended {
                            net_done = true;
                            inf.finish();
                        }
                    }
                    None => {
                        net_done = true;
                        inf.finish();
                    }
                }
            },
            None if net_done => Vec::new(),
            None => match next_batch(&mut stream).await? {
                Some((mut chunks, ended)) => {
                    net_done = ended;
                    if chunks.len() == 1 { chunks.pop().map(Vec::from).unwrap_or_default() } else { chunks.concat() }
                }
                None => {
                    net_done = true;
                    Vec::new()
                }
            },
        };
        if data.is_empty() {
            if net_done {
                break;
            }
            continue;
        }
        if whole.is_none() && collect.load(Ordering::Acquire) {
            let gap = if length.is_some() { sent } else { 0 };
            let expected = length.map_or(0, |l| usize::try_from(l).unwrap_or(usize::MAX)).max(gap + data.len());
            let mut buf = Vec::new();
            buf.try_reserve_exact(expected.min(WHOLE_PREALLOC)).map_err(|_| too_large())?;
            buf.resize(gap, 0);
            whole = Some((buf, gap));
        }
        match whole.as_mut() {
            Some((buf, _)) => {
                if buf.len() + data.len() > WHOLE_MAX {
                    return Err(too_large());
                }
                buf.try_reserve(data.len()).map_err(|_| too_large())?;
                buf.extend_from_slice(&data);
            }
            None => {
                sent += data.len();
                sink.get().emit(Event { handle, kind: "body", args: vec![Val::Bytes(data)], credit });
            }
        }
    }
    if let Some((buf, gap)) = whole {
        sink.emit(handle, "whole", vec![Val::Bytes(buf), Val::Num(gap as f64)]);
    }
    Ok(())
}

/// The shared client settings: TLS roots, redirect policy (refusing private hops when public-only), no ambient proxy.
fn builder(redirect: Redirect, public_only: bool) -> Result<reqwest::ClientBuilder> {
    let tls = crate::tls::client_config().map_err(|e| NodeError::new("ERR_TLS_INIT", e))?;
    let policy = match redirect {
        Redirect::Manual => reqwest::redirect::Policy::none(),
        Redirect::Error => reqwest::redirect::Policy::custom(|a| a.error("unexpected redirect")),
        Redirect::Follow => reqwest::redirect::Policy::custom(move |a| {
            if a.previous().len() >= MAX_REDIRECTS {
                a.error("too many redirects")
            } else if public_only && literal_private(a.url()) {
                a.error("redirect to a private address")
            } else {
                a.follow()
            }
        }),
    };
    Ok(reqwest::Client::builder().tls_backend_preconfigured((*tls).clone()).redirect(policy).no_proxy().connect_timeout(Duration::from_secs(30)))
}

fn too_large() -> (String, String) {
    ("ERR_BUFFER_TOO_LARGE".to_owned(), format!("The response body is larger than {WHOLE_MAX} bytes, the most one buffer holds"))
}

/// Node's code for a TLS failure (OpenSSL verify names for certificates).
fn tls_code(e: &rustls::Error) -> &'static str {
    use rustls::CertificateError as C;
    match e {
        rustls::Error::InvalidCertificate(c) => match c {
            C::Expired | C::ExpiredContext { .. } => "CERT_HAS_EXPIRED",
            C::NotValidYet | C::NotValidYetContext { .. } => "CERT_NOT_YET_VALID",
            C::NotValidForName | C::NotValidForNameContext { .. } => "ERR_TLS_CERT_ALTNAME_INVALID",
            C::UnknownIssuer => "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
            C::Revoked => "CERT_REVOKED",
            C::BadSignature => "CERT_SIGNATURE_FAILURE",
            _ => "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        },
        _ => "EPROTO",
    }
}

/// (code, message) for a failed request: the OS error's code when there is one.
fn classify(e: reqwest::Error) -> (String, String) {
    let message = {
        let mut m = e.to_string();
        let mut src = std::error::Error::source(&e);
        while let Some(s) = src {
            m.push_str(": ");
            m.push_str(&s.to_string());
            src = s.source();
        }
        m
    };
    if e.is_timeout() {
        return ("TimeoutError".into(), message);
    }
    if e.is_redirect() {
        return ("ERR_FETCH_REDIRECT".into(), message);
    }
    let mut src: Option<&dyn std::error::Error> = Some(&e);
    while let Some(s) = src {
        if let Some(io) = s.downcast_ref::<std::io::Error>() {
            return (crate::error::code_of(io).0.into(), message);
        }
        if let Some(n) = s.downcast_ref::<NodeError>() {
            return (n.code.clone(), message);
        }
        if let Some(t) = s.downcast_ref::<rustls::Error>() {
            return (tls_code(t).into(), message);
        }
        src = s.source();
    }
    if e.is_connect() {
        return ("ECONNREFUSED".into(), message);
    }
    ("ECONNRESET".into(), message)
}

fn env_proxy_key() -> String {
    ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"].iter().map(|k| crate::core::get_env(k).unwrap_or_default()).collect::<Vec<_>>().join("\u{1}")
}

/// Proxies as undici's EnvHttpProxyAgent reads them: HTTPS_PROXY for https, HTTP_PROXY for http, NO_PROXY exclusions.
fn proxies(p: &Proxy) -> Result<Vec<reqwest::Proxy>> {
    let invalid = |e: reqwest::Error| NodeError::new("ERR_INVALID_ARG_VALUE", format!("invalid proxy: {e}"));
    match p {
        Proxy::None => Ok(Vec::new()),
        Proxy::Url(u) => Ok(vec![reqwest::Proxy::all(u.as_str()).map_err(invalid)?]),
        Proxy::Env => {
            let get = |a: &str, b: &str| crate::core::get_env(a).or_else(|| crate::core::get_env(b)).filter(|v| !v.is_empty());
            let no = get("NO_PROXY", "no_proxy").and_then(|n| reqwest::NoProxy::from_string(&n));
            let mut out = Vec::new();
            let http = get("HTTP_PROXY", "http_proxy");
            if let Some(https) = get("HTTPS_PROXY", "https_proxy").or_else(|| http.clone()) {
                out.push(reqwest::Proxy::https(https.as_str()).map_err(invalid)?.no_proxy(no.clone()));
            }
            if let Some(http) = http {
                out.push(reqwest::Proxy::http(http.as_str()).map_err(invalid)?.no_proxy(no));
            }
            Ok(out)
        }
    }
}

pub fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || o[0] == 0
                || (o[0] == 100 && (64..128).contains(&o[1]))
                || (o[0] == 192 && o[1] == 0 && o[2] == 0)
                || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
                || o[0] >= 240
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_private(IpAddr::V4(v4));
            }
            let s = v6.segments();
            v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() || (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80 || (s[0] == 0x64 && s[1] == 0xff9b)
        }
    }
}

fn literal_private(url: &reqwest::Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(v4)) => is_private(IpAddr::V4(v4)),
        Some(url::Host::Ipv6(v6)) => is_private(IpAddr::V6(v6)),
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost") || d.to_ascii_lowercase().ends_with(".localhost"),
        None => true,
    }
}

/// Resolves, refuses private, loopback and link-local results, and hands the vetted addresses to the connector.
struct PublicOnly;

impl reqwest::dns::Resolve for PublicOnly {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            if addrs.is_empty() || addrs.iter().any(|a| is_private(a.ip())) {
                let mut e = NodeError::new("ERR_PRIVATE_ADDRESS", format!("{host} resolves to a private address"));
                e.syscall = Some("getaddrinfo".into());
                return Err(Box::new(e) as Box<dyn std::error::Error + Send + Sync>);
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn tokio_stream_from(rx: mpsc::Receiver<std::io::Result<Bytes>>) -> impl futures_util::Stream<Item = std::io::Result<Bytes>> + Send + 'static {
    futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|c| (c, rx)) })
}

fn file_stream(path: String) -> impl futures_util::Stream<Item = std::io::Result<Bytes>> + Send + 'static {
    use tokio::io::AsyncReadExt;
    futures_util::stream::unfold((None::<tokio::fs::File>, path, false), |(file, path, done)| async move {
        if done {
            return None;
        }
        let mut f = match file {
            Some(f) => f,
            None => match tokio::fs::File::open(&path).await {
                Ok(f) => f,
                Err(e) => return Some((Err(e), (None, path, true))),
            },
        };
        let mut buf = vec![0u8; 64 << 10];
        match f.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok(Bytes::from(buf)), (Some(f), path, false)))
            }
            Err(e) => Some((Err(e), (None, path, true))),
        }
    })
}