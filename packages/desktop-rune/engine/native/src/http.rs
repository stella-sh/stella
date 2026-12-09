//! `http`: the local HTTP/1.1 servers the host runs (Bun.serve, node:http createServer). Requests are parsed and
//! their bodies collected here; only complete requests reach JS. WebSocket upgrades hand the socket to `ws`.

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full, StreamBody, combinators::BoxBody};
use hyper::body::{Frame, Incoming};
use hyper::{Request, Response};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::sync::{mpsc, oneshot};
use tokio::task::AbortHandle;

use crate::error::{NodeError, Result};
use crate::events::{Done, SinkSlot, Val};
use crate::handles::Handles;

type Body = BoxBody<Bytes, Infallible>;

pub struct ServeOptions {
    pub host: String,
    pub port: u16,
    pub path: Option<String>,
    pub max_body_bytes: usize,
    pub idle_timeout_s: f64,
}

struct Pending {
    server: u32,
    reply: oneshot::Sender<Response<Body>>,
    upgrade: Option<(hyper::upgrade::OnUpgrade, String)>,
    /// Drops the request's connection at once (an upgrade the host refused by destroying its socket).
    kill: tokio::sync::watch::Sender<bool>,
}

/// A server's accept loop and what its connections watch: dropping `stop` shuts them down gracefully (in-flight
/// requests finish, idle keep-alive connections close); `kill` drops them at once. Each connection holds a clone of
/// `live`, so the server knows when the last one ended.
struct Listening {
    /// Path, host and port it serves, for a later generation to adopt it.
    bound: (Option<String>, String, u16),
    /// Closed unadopted after a hibernation: requests still arriving on its connections are answered 503.
    refused: bool,
    accept: AbortHandle,
    stop: Option<tokio::sync::watch::Sender<()>>,
    kill: tokio::sync::watch::Sender<bool>,
    live: Option<mpsc::Sender<()>>,
    drained: Option<mpsc::Receiver<()>>,
}

/// What one connection task watches and holds.
#[derive(Clone)]
struct ConnWatch {
    stop: tokio::sync::watch::Receiver<()>,
    kill: tokio::sync::watch::Receiver<bool>,
    _live: mpsc::Sender<()>,
}

#[derive(Clone, Default)]
pub struct Http {
    servers: Arc<Handles<Listening>>,
    pending: Arc<Mutex<HashMap<u32, Pending>>>,
    streams: Arc<Mutex<HashMap<u32, mpsc::Sender<Bytes>>>>,
    next_id: Arc<std::sync::atomic::AtomicU32>,
    pub sink: SinkSlot,
    pub ws: crate::ws::Ws,
}

/// Forgets a request whose connection went away before it was answered.
struct Unanswered(Arc<Mutex<HashMap<u32, Pending>>>, u32);

impl Drop for Unanswered {
    fn drop(&mut self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.1);
    }
}

fn full(b: impl Into<Bytes>) -> Body {
    Full::new(b.into()).map_err(|e| match e {}).boxed()
}

/// Bytes of request bodies collected and not yet run by JS, across every server. A body that would go past it is
/// answered 503 with Retry-After at once, so a slow upload can't hold other requests waiting.
const BODY_BUDGET: usize = 32 << 20;

fn bodies() -> &'static Arc<tokio::sync::Semaphore> {
    static S: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> = std::sync::OnceLock::new();
    S.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(BODY_BUDGET)))
}

fn busy() -> Response<Body> {
    let mut r = status_only(503);
    r.headers_mut().insert(hyper::header::RETRY_AFTER, hyper::header::HeaderValue::from_static("1"));
    r
}

fn status_only(code: u16) -> Response<Body> {
    let mut r = Response::new(full(Bytes::new()));
    *r.status_mut() = hyper::StatusCode::from_u16(code).unwrap_or(hyper::StatusCode::INTERNAL_SERVER_ERROR);
    r
}

impl Http {
    pub fn new(ws: crate::ws::Ws) -> Http {
        Http { ws, ..Http::default() }
    }

    pub fn serve(&self, o: ServeOptions) -> Result<(u32, u16)> {
        let _rt = crate::rt::handle().enter();
        if let Some(adopted) = self.adopt_carried(&o) {
            return Ok(adopted);
        }
        let me = self.clone();
        let handle_slot = Arc::new(std::sync::OnceLock::<u32>::new());
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(());
        let (kill_tx, kill_rx) = tokio::sync::watch::channel(false);
        let (live_tx, drained) = mpsc::channel::<()>(1);
        let stop_rx = ConnWatch { stop: stop_rx, kill: kill_rx, _live: live_tx.clone() };
        let (task, port) = match &o.path {
            #[cfg(unix)]
            Some(path) => {
                let l = tokio::net::UnixListener::bind(path).map_err(|e| NodeError::io(&e, "listen", Some(path), None))?;
                let (slot, me, stop) = (handle_slot.clone(), me.clone(), stop_rx.clone());
                let opts = (o.max_body_bytes, o.idle_timeout_s);
                (
                    crate::rt::spawn(async move {
                        while let Ok((s, _)) = l.accept().await {
                            me.connection(*slot.wait(), s, "127.0.0.1".into(), opts, stop.clone());
                        }
                    }),
                    0,
                )
            }
            #[cfg(windows)]
            Some(path) => return Err(NodeError::sys("ENOTSUP", "listen", Some(path), None)),
            None => {
                let std = std::net::TcpListener::bind((o.host.as_str(), o.port)).map_err(|e| {
                    let mut err = NodeError::io(&e, "listen", None, None);
                    err.message = format!("Failed to start server. Is port {} in use? ({})", o.port, err.code);
                    err
                })?;
                std.set_nonblocking(true).map_err(|e| NodeError::io(&e, "listen", None, None))?;
                let port = std.local_addr().map(|a| a.port()).unwrap_or(0);
                let l = tokio::net::TcpListener::from_std(std).map_err(|e| NodeError::io(&e, "listen", None, None))?;
                let (slot, me, stop) = (handle_slot.clone(), me.clone(), stop_rx.clone());
                let opts = (o.max_body_bytes, o.idle_timeout_s);
                (
                    crate::rt::spawn(async move {
                        while let Ok((s, peer)) = l.accept().await {
                            let _ = s.set_nodelay(true);
                            me.connection(*slot.wait(), s, peer.ip().to_string(), opts, stop.clone());
                        }
                    }),
                    port,
                )
            }
        };
        let handle = self.servers.insert(Listening { bound: (o.path.clone(), o.host.clone(), port), refused: false, accept: task.abort_handle(), stop: Some(stop_tx), kill: kill_tx, live: Some(live_tx), drained: Some(drained) });
        let _ = handle_slot.set(handle);
        Ok((handle, port))
    }

    fn connection<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static>(&self, server: u32, stream: S, remote: String, (max_body, idle): (usize, f64), watch: ConnWatch) {
        let me = self.clone();
        let ConnWatch { mut stop, kill: server_kill, _live: live } = watch;
        let (conn_kill, mut killed) = tokio::sync::watch::channel(false);
        let mut server_killed = server_kill.clone();
        crate::rt::spawn(async move {
            let _live = live;
            if *server_killed.borrow() {
                return;
            }
            let idle_limit = (idle > 0.0).then(|| stella_jsvm::duration_from_ms(idle * 1000.0));
            let svc = hyper::service::service_fn(move |req| {
                let me = me.clone();
                let remote = remote.clone();
                let kill = conn_kill.clone();
                async move { Ok::<_, Infallible>(me.request(server, req, remote, max_body, idle_limit, kill).await) }
            });
            let mut b = hyper::server::conn::http1::Builder::new();
            b.timer(TokioTimer::new()).half_close(true);
            if idle > 0.0 {
                b.header_read_timeout(stella_jsvm::duration_from_ms(idle * 1000.0));
            }
            let conn = b.serve_connection(TokioIo::new(stream), svc).with_upgrades();
            tokio::pin!(conn);
            let dropped = async {
                tokio::select! {
                    _ = killed.wait_for(|k| *k) => {}
                    _ = server_killed.wait_for(|k| *k) => {}
                }
            };
            tokio::pin!(dropped);
            tokio::select! {
                biased;
                _ = &mut dropped => {}
                _ = conn.as_mut() => {}
                _ = stop.changed() => {
                    conn.as_mut().graceful_shutdown();
                    tokio::select! {
                        biased;
                        _ = &mut dropped => {}
                        _ = conn.as_mut() => {}
                    }
                }
            }
        });
    }

    async fn request(&self, server: u32, mut req: Request<Incoming>, remote: String, max_body: usize, idle: Option<Duration>, kill: tokio::sync::watch::Sender<bool>) -> Response<Body> {
        let id = self.next_id.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        let is_upgrade = req.headers().get(hyper::header::UPGRADE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
        let upgrade = if is_upgrade {
            let key = req.headers().get(hyper::header::SEC_WEBSOCKET_KEY).and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
            Some((hyper::upgrade::on(&mut req), key))
        } else {
            None
        };
        let mut headers = Vec::with_capacity(req.headers().len() * 2);
        for (k, v) in req.headers() {
            headers.push(k.as_str().to_owned());
            headers.push(String::from_utf8_lossy(v.as_bytes()).into_owned());
        }
        let method = req.method().to_string();
        let url = req.uri().path_and_query().map_or_else(|| "/".to_owned(), |p| p.to_string());
        let mut admit = crate::custody::admit(&self.sink, server, url.len() + headers.iter().map(String::len).sum::<usize>()).await;
        let mut held = Vec::new();
        let body = if is_upgrade || method == "GET" || method == "HEAD" {
            None
        } else {
            match collect_body(req.into_body(), max_body.max(1), idle, admit.as_mut(), &mut held).await {
                Ok(b) => Some(b),
                Err(503) => return busy(),
                Err(status) => return status_only(status),
            }
        };
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            if self.servers.with(server, |l| l.refused) != Some(false) {
                return status_only(503);
            }
            pending.insert(id, Pending { server, reply: tx, upgrade, kill: kill.clone() });
        }
        let _unanswered = Unanswered(self.pending.clone(), id);
        let event = Val::Obj(vec![
            ("id", Val::Num(id.into())),
            ("method", Val::Str(method)),
            ("url", Val::Str(url)),
            ("headers", Val::Strs(headers)),
            ("body", body.filter(|b| !b.is_empty()).map_or(Val::Null, |b| Val::Bytes(b.to_vec()))),
            ("remoteAddress", Val::Str(remote)),
            ("upgrade", Val::Bool(is_upgrade)),
        ]);
        self.sink.send_for(server, crate::events::Event { handle: server, kind: "request", args: vec![event], credit: Some(crate::events::Credit::of(held)) }, admit);
        match rx.await {
            Ok(response) => response,
            Err(_) => {
                let _ = kill.send(true);
                std::future::pending().await
            }
        }
    }

    fn take(&self, id: u32) -> Result<Pending> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id).ok_or_else(|| NodeError::new("ERR_INVALID_STATE", format!("request {id} is no longer pending")))
    }

    fn head(status: u16, headers: &[(String, String)], body: Body) -> Response<Body> {
        let mut r = Response::new(body);
        *r.status_mut() = hyper::StatusCode::from_u16(status).unwrap_or(hyper::StatusCode::OK);
        for (k, v) in headers {
            if let (Ok(k), Ok(v)) = (hyper::header::HeaderName::from_bytes(k.as_bytes()), hyper::header::HeaderValue::from_str(v)) {
                r.headers_mut().append(k, v);
            }
        }
        r
    }

    /// Answering a request whose connection was already dropped (forced close, destroy) does nothing, as in Node.
    pub fn respond(&self, id: u32, status: u16, headers: &[(String, String)], body: Vec<u8>) -> Result<()> {
        let Some(p) = self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id) else { return Ok(()) };
        let _ = p.reply.send(Self::head(status, headers, full(body)));
        Ok(())
    }

    pub fn respond_head(&self, id: u32, status: u16, headers: &[(String, String)]) -> Result<()> {
        let Some(p) = self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id) else { return Ok(()) };
        let (tx, rx) = mpsc::channel::<Bytes>(1);
        let stream = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|b| (Ok::<_, Infallible>(Frame::data(b)), rx)) });
        let _ = p.reply.send(Self::head(status, headers, BodyExt::boxed(StreamBody::new(stream))));
        self.streams.lock().unwrap_or_else(|e| e.into_inner()).insert(id, tx);
        Ok(())
    }

    /// Resolves once the chunk is queued behind the previous one (one chunk in flight per response).
    pub fn respond_chunk(&self, id: u32, data: Vec<u8>, done: Done<()>) {
        let tx = self.streams.lock().unwrap_or_else(|e| e.into_inner()).get(&id).cloned();
        match tx {
            Some(tx) => {
                crate::rt::spawn(async move { done(tx.send(Bytes::from(data)).await.map_err(|_| NodeError::new("ERR_STREAM_DESTROYED", "the client went away"))) });
            }
            None => done(Err(NodeError::new("ERR_STREAM_WRITE_AFTER_END", "write after end"))),
        }
    }

    pub fn respond_end(&self, id: u32) {
        self.streams.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    }

    /// Answers 101 and hands the connection to `ws` as a server-side WebSocket; returns its ws handle.
    /// `max_payload` caps one message (None keeps tokio-websockets' 64 MiB).
    pub fn upgrade(&self, id: u32, protocol: Option<&str>, max_payload: Option<usize>) -> Result<u32> {
        let p = self.take(id)?;
        let Some((on_upgrade, key)) = p.upgrade else {
            return Err(NodeError::new("ERR_INVALID_STATE", "the request is not a WebSocket upgrade"));
        };
        let mut headers = vec![("upgrade".to_owned(), "websocket".to_owned()), ("connection".to_owned(), "Upgrade".to_owned()), ("sec-websocket-accept".to_owned(), accept_key(&key))];
        if let Some(p) = protocol.filter(|p| !p.is_empty()) {
            headers.push(("sec-websocket-protocol".to_owned(), p.to_owned()));
        }
        let _ = p.reply.send(Self::head(101, &headers, full(Bytes::new())));
        let reserved = self.ws.reserve();
        let handle = reserved.handle;
        let ws = self.ws.clone();
        crate::rt::spawn(async move {
            match on_upgrade.await {
                Ok(upgraded) => {
                    let mut builder = tokio_websockets::ServerBuilder::new();
                    if let Some(max) = max_payload {
                        builder = builder.limits(tokio_websockets::Limits::default().max_payload_len(Some(max)));
                    }
                    let stream = builder.serve(TokioIo::new(upgraded));
                    ws.serve(reserved, stream);
                }
                Err(_) => ws.abandon(reserved.handle, None),
            }
        });
        Ok(handle)
    }

    /// Drops a pending request's connection without answering (Node's socket.destroy() on an upgrade).
    pub fn destroy(&self, id: u32) {
        if let Some(p) = self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id) {
            let _ = p.kill.send(true);
        }
    }

    /// Stops accepting. Graceful (`force` false): in-flight requests are still delivered and answered, idle
    /// connections close. Forced: every connection drops now. Calling again with `force` upgrades a graceful close.
    /// (server, "closed") follows once the last connection ended.
    pub fn close(&self, server: u32, force: bool) {
        let drained = self.servers.with(server, |l| {
            l.accept.abort();
            l.stop = None;
            l.live = None;
            if force {
                let _ = l.kill.send(true);
            }
            l.drained.take()
        });
        if force {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            pending.retain(|_, p| p.server != server);
        }
        if let Some(Some(mut drained)) = drained {
            let (servers, sink) = (self.servers.clone(), self.sink.clone());
            crate::rt::spawn(async move {
                while drained.recv().await.is_some() {}
                servers.remove(server);
                sink.emit_for(server, server, "closed", vec![]);
            });
        }
    }

    /// Keeps a listening server and its unanswered requests through the next generation reset; `serve` on the same
    /// path, or host and port, adopts it. Released unadopted ones close.
    pub fn carry(&self, server: u32) -> bool {
        let listening = self.servers.with(server, |_| ()).is_some();
        if listening {
            crate::custody::carry(&self.sink, server);
        }
        listening
    }

    fn carried(&self, server: u32) -> bool {
        crate::custody::is_held(&self.sink, server)
    }

    /// Takes back a carried server serving the same target, with its held requests, in order (to the sink set now).
    fn adopt_carried(&self, o: &ServeOptions) -> Option<(u32, u16)> {
        let found = self.servers.keys().into_iter().filter(|h| self.carried(*h)).find_map(|h| {
            self.servers.with(h, |l| {
                let same = match &o.path {
                    Some(p) => l.bound.0.as_deref() == Some(p.as_str()),
                    None => l.bound.0.is_none() && o.port != 0 && o.port == l.bound.2 && o.host == l.bound.1,
                };
                same.then_some((h, l.bound.2))
            })?
        })?;
        crate::custody::adopt(&self.sink, found.0);
        Some(found)
    }

    /// Requests not answered yet.
    pub fn live(&self) -> usize {
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn carry_all(&self) -> usize {
        self.servers.keys().into_iter().filter(|h| self.carry(*h)).count()
    }

    /// Closes the carried servers no generation adopted: requests held for them are answered 503, then their connections close.
    pub fn close_carried(&self) {
        for h in self.servers.keys() {
            if crate::custody::drop_owner(&self.sink, h) {
                self.servers.with(h, |l| l.refused = true);
                let refused: Vec<Pending> = {
                    let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
                    let ids: Vec<u32> = pending.iter().filter(|(_, p)| p.server == h).map(|(id, _)| *id).collect();
                    ids.into_iter().filter_map(|id| pending.remove(&id)).collect()
                };
                for p in refused {
                    let _ = p.reply.send(status_only(503));
                }
                self.close(h, false);
            }
        }
    }

    pub fn close_all(&self) {
        let mut kept = std::collections::HashSet::new();
        for h in self.servers.keys() {
            if self.carried(h) {
                kept.insert(h);
            } else {
                self.close(h, true);
            }
        }
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).retain(|_, p| kept.contains(&p.server));
        self.streams.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

/// A request body up to `max` bytes (413 past it, 400 when the client breaks off), with at most `idle` between frames (408).
/// Every frame takes its share of `BODY_BUDGET` into `held` (one body never takes more than the whole budget, so a large
/// upload alone still completes; 503 when there is no room) and, while its server is carried, room in custody (`admit`),
/// so held bodies stay within that budget too.
async fn collect_body(mut body: Incoming, max: usize, idle: Option<Duration>, mut admit: Option<&mut crate::custody::Admit>, held: &mut Vec<tokio::sync::OwnedSemaphorePermit>) -> std::result::Result<Bytes, u16> {
    let mut out = bytes::BytesMut::new();
    loop {
        let next = body.frame();
        let frame = match idle {
            Some(d) => tokio::time::timeout(d, next).await.map_err(|_| 408u16)?,
            None => next.await,
        };
        match frame {
            None => return Ok(out.freeze()),
            Some(Err(_)) => return Err(400),
            Some(Ok(f)) => {
                if let Ok(data) = f.into_data() {
                    if out.len() + data.len() > max {
                        return Err(413);
                    }
                    let taken: usize = held.iter().map(|p| p.num_permits()).sum();
                    let want = data.len().min(BODY_BUDGET - taken);
                    if want > 0 {
                        held.push(bodies().clone().try_acquire_many_owned(want as u32).map_err(|_| 503u16)?);
                    }
                    if let Some(a) = admit.as_deref_mut() {
                        a.grow(data.len()).await;
                    }
                    out.extend_from_slice(&data);
                }
            }
        }
    }
}

/// RFC 6455 Sec-WebSocket-Accept: base64(sha1(key + GUID)).
fn accept_key(key: &str) -> String {
    let mut h = sha1_smol::Sha1::new();
    h.update(key.as_bytes());
    h.update(b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
    base64(&h.digest().bytes())
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (u32::from(c[0]) << 16) | (u32::from(*c.get(1).unwrap_or(&0)) << 8) | u32::from(*c.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= c.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}