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
    reply: oneshot::Sender<Response<Body>>,
    upgrade: Option<(hyper::upgrade::OnUpgrade, String)>,
}

/// A server's accept loop and the stop signal its connections watch: dropping `stop` shuts them down gracefully
/// (in-flight requests finish, idle keep-alive connections close).
struct Listening {
    accept: AbortHandle,
    _stop: tokio::sync::watch::Sender<()>,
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

fn full(b: impl Into<Bytes>) -> Body {
    Full::new(b.into()).map_err(|e| match e {}).boxed()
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
        let me = self.clone();
        let handle_slot = Arc::new(std::sync::OnceLock::<u32>::new());
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(());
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
        let handle = self.servers.insert(Listening { accept: task.abort_handle(), _stop: stop_tx });
        let _ = handle_slot.set(handle);
        Ok((handle, port))
    }

    fn connection<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static>(&self, server: u32, stream: S, remote: String, (max_body, idle): (usize, f64), mut stop: tokio::sync::watch::Receiver<()>) {
        let me = self.clone();
        crate::rt::spawn(async move {
            let svc = hyper::service::service_fn(move |req| {
                let me = me.clone();
                let remote = remote.clone();
                async move { Ok::<_, Infallible>(me.request(server, req, remote, max_body).await) }
            });
            let mut b = hyper::server::conn::http1::Builder::new();
            b.timer(TokioTimer::new());
            if idle > 0.0 {
                b.header_read_timeout(Duration::from_secs_f64(idle));
            }
            let conn = b.serve_connection(TokioIo::new(stream), svc).with_upgrades();
            tokio::pin!(conn);
            tokio::select! {
                _ = conn.as_mut() => {}
                _ = stop.changed() => {
                    conn.as_mut().graceful_shutdown();
                    let _ = conn.await;
                }
            }
        });
    }

    async fn request(&self, server: u32, mut req: Request<Incoming>, remote: String, max_body: usize) -> Response<Body> {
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
        let body = if is_upgrade || method == "GET" || method == "HEAD" {
            None
        } else {
            match http_body_util::Limited::new(req.into_body(), max_body.max(1)).collect().await {
                Ok(b) => Some(b.to_bytes()),
                Err(e) if e.downcast_ref::<http_body_util::LengthLimitError>().is_some() => return status_only(413),
                Err(_) => return status_only(400),
            }
        };
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, Pending { reply: tx, upgrade });
        let event = Val::Obj(vec![
            ("id", Val::Num(id.into())),
            ("method", Val::Str(method)),
            ("url", Val::Str(url)),
            ("headers", Val::Strs(headers)),
            ("body", body.filter(|b| !b.is_empty()).map_or(Val::Null, |b| Val::Bytes(b.to_vec()))),
            ("remoteAddress", Val::Str(remote)),
            ("upgrade", Val::Bool(is_upgrade)),
        ]);
        self.sink.emit(server, "request", vec![event]);
        rx.await.unwrap_or_else(|_| status_only(500))
    }

    fn take(&self, id: u32) -> Result<Pending> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id).ok_or_else(|| NodeError::new("ERR_HTTP_HEADERS_SENT", format!("request {id} was already answered")))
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

    pub fn respond(&self, id: u32, status: u16, headers: &[(String, String)], body: Vec<u8>) -> Result<()> {
        let p = self.take(id)?;
        let _ = p.reply.send(Self::head(status, headers, full(body)));
        Ok(())
    }

    pub fn respond_head(&self, id: u32, status: u16, headers: &[(String, String)]) -> Result<()> {
        let p = self.take(id)?;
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
            if let Ok(upgraded) = on_upgrade.await {
                let mut builder = tokio_websockets::ServerBuilder::new();
                if let Some(max) = max_payload {
                    builder = builder.limits(tokio_websockets::Limits::default().max_payload_len(Some(max)));
                }
                let stream = builder.serve(TokioIo::new(upgraded));
                ws.serve(reserved, stream);
            }
        });
        Ok(handle)
    }

    pub fn close(&self, server: u32) {
        if let Some(l) = self.servers.remove(server) {
            l.accept.abort();
        }
    }

    pub fn close_all(&self) {
        for h in self.servers.keys() {
            self.close(h);
        }
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
        self.streams.lock().unwrap_or_else(|e| e.into_inner()).clear();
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