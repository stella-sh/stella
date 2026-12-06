//! `ws`: WebSocket client connections and server-side upgrades (from `http.upgrade`). Protocol pings are answered
//! here without waking JS; `keepalive` sends the app-level ping from this side too.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use tokio::task::AbortHandle;
use tokio_websockets::{CloseCode, Message, WebSocketStream};

use crate::error::{NodeError, Result};
use crate::events::{Event, Flow, SinkSlot, Val};
use crate::handles::Handles;

pub enum Cmd {
    Text(String),
    Binary(Vec<u8>),
    Close(u16, String),
    Keepalive(Keepalive),
    AutoReply(String, Option<String>),
}

/// An engine-side keepalive: `text` every `interval_ms`; text frames equal to `pong` are consumed here; after `silence_ms` without any frame, one "silent" event.
pub struct Keepalive {
    pub interval_ms: u64,
    pub text: String,
    pub pong: Option<String>,
    pub silence_ms: u64,
}

struct Conn {
    tx: mpsc::UnboundedSender<Cmd>,
    buffered: Arc<AtomicUsize>,
    task: Option<AbortHandle>,
    /// A client still connecting: close() cancels the attempt through it instead of queueing a close frame.
    connecting: Option<Arc<tokio::sync::Notify>>,
    /// Set (under the table lock) by close() while connecting, so a connection finishing at that moment is dropped.
    cancelled: bool,
    /// A carried connection whose transport ended before a generation adopted it: kept (with its held messages and close)
    /// until one adopts it or its grace ends.
    ended: bool,
}

/// TCP, TLS and the upgrade must finish within this; the `ws` package and browsers give up on a stalled handshake too.
const HANDSHAKE_DEADLINE: Duration = Duration::from_secs(30);
/// After our close frame, the peer gets this long to answer before the connection is dropped (the `ws` package's closeTimeout).
const CLOSE_DEADLINE: Duration = Duration::from_secs(30);

#[derive(Clone, Default)]
pub struct Ws {
    conns: Arc<Handles<Conn>>,
    droppable: Arc<std::sync::Mutex<std::collections::HashSet<u32>>>,
    pub sink: SinkSlot,
}

pub struct Reserved {
    pub handle: u32,
    rx: mpsc::UnboundedReceiver<Cmd>,
    buffered: Arc<AtomicUsize>,
}

impl Ws {
    /// A handle whose connection arrives later (`run`); sends made before then are queued.
    pub fn reserve(&self) -> Reserved {
        let (tx, rx) = mpsc::unbounded_channel();
        let buffered = Arc::new(AtomicUsize::new(0));
        let handle = self.conns.insert(Conn { tx, buffered: buffered.clone(), task: None, connecting: None, cancelled: false, ended: false });
        Reserved { handle, rx, buffered }
    }

    pub fn open(&self, url: &str, protocols: Vec<String>, headers: Vec<(String, String)>) -> Result<u32> {
        let uri: http::Uri = url.parse().map_err(|_| NodeError::new("ERR_INVALID_URL", format!("Invalid URL: {url}")))?;
        let secure = match uri.scheme_str() {
            Some("wss") | Some("https") => true,
            Some("ws") | Some("http") => false,
            _ => return Err(NodeError::new("SyntaxError", format!("The URL's scheme must be either 'ws' or 'wss'. '{url}' is not allowed."))),
        };
        let host = uri.host().unwrap_or("").trim_start_matches('[').trim_end_matches(']').to_owned();
        let port = uri.port_u16().unwrap_or(if secure { 443 } else { 80 });
        let mut builder = tokio_websockets::ClientBuilder::from_uri(uri);
        if !protocols.is_empty() {
            builder = builder.add_header(http::header::SEC_WEBSOCKET_PROTOCOL, protocols.join(", ").parse().map_err(|_| NodeError::new("SyntaxError", "invalid subprotocol"))?).map_err(|e| NodeError::new("SyntaxError", e.to_string()))?;
        }
        for (k, v) in headers {
            let (Ok(k), Ok(v)) = (http::HeaderName::from_bytes(k.as_bytes()), http::HeaderValue::from_str(&v)) else { continue };
            builder = builder.add_header(k, v).map_err(|e| NodeError::new("SyntaxError", e.to_string()))?;
        }
        let r = self.reserve();
        let handle = r.handle;
        let cancel = Arc::new(tokio::sync::Notify::new());
        self.conns.with(handle, |c| c.connecting = Some(cancel.clone()));
        let me = self.clone();
        let task = crate::rt::spawn(async move {
            let connected = async {
                let tcp = tokio::net::TcpStream::connect((host.as_str(), port)).await.map_err(|e| e.to_string())?;
                let _ = tcp.set_nodelay(true);
                let stream: Box<dyn Io> = if secure {
                    let config = crate::tls::http1_config()?;
                    let name = rustls::pki_types::ServerName::try_from(host.clone()).map_err(|e| e.to_string())?;
                    Box::new(tokio_rustls::TlsConnector::from(config).connect(name, tcp).await.map_err(|e| e.to_string())?)
                } else {
                    Box::new(tcp)
                };
                builder.connect_on(stream).await.map_err(|e| e.to_string())
            };
            let outcome = tokio::select! {
                r = tokio::time::timeout(HANDSHAKE_DEADLINE, connected) => r.unwrap_or_else(|_| Err("WebSocket opening handshake timed out".to_owned())),
                _ = cancel.notified() => Err("WebSocket was closed before the connection was established".to_owned()),
            };
            match outcome {
                Ok((stream, response)) => {
                    let open = me.conns.with(handle, |c| {
                        c.connecting = None;
                        !c.cancelled
                    });
                    if open != Some(true) {
                        me.abandon(handle, Some("WebSocket was closed before the connection was established".to_owned()));
                        return;
                    }
                    let protocol = response.headers().get(http::header::SEC_WEBSOCKET_PROTOCOL).and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
                    me.sink.emit_for(handle, handle, "open", vec![Val::Str(protocol), Val::Str(String::new())]);
                    me.drive(r, stream).await;
                }
                Err(message) => me.abandon(handle, Some(message)),
            }
        });
        self.conns.with(handle, |c| c.task = Some(task.abort_handle()));
        Ok(handle)
    }

    /// Runs an accepted (server-side) connection on a reserved handle.
    pub fn serve<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(&self, r: Reserved, stream: WebSocketStream<S>) {
        let me = self.clone();
        let handle = r.handle;
        let task = crate::rt::spawn(async move { me.drive(r, stream).await });
        self.conns.with(handle, |c| c.task = Some(task.abort_handle()));
    }

    async fn drive<S: AsyncRead + AsyncWrite + Unpin>(&self, r: Reserved, mut stream: WebSocketStream<S>) {
        let Reserved { handle, mut rx, buffered } = r;
        let flow = Flow::ingress();
        let mut keepalive: Option<(tokio::time::Interval, String)> = None;
        let mut pong: Option<String> = None;
        let mut silence: Option<(Duration, std::pin::Pin<Box<tokio::time::Sleep>>)> = None;
        let mut silence_armed = false;
        let mut deliver_pong = false;
        let mut replies: Vec<(String, String)> = Vec::new();
        let mut close: Option<(u16, String)> = None;
        let mut error: Option<String> = None;
        let mut closing = false;
        let mut sent_close: Option<(u16, String)> = None;
        let mut close_deadline: Option<std::pin::Pin<Box<tokio::time::Sleep>>> = None;
        loop {
            let unanswered = async {
                match close_deadline.as_mut() {
                    Some(d) => d.as_mut().await,
                    None => std::future::pending().await,
                }
            };
            let tick = async {
                match keepalive.as_mut() {
                    Some((i, _)) => {
                        i.tick().await;
                    }
                    None => std::future::pending().await,
                }
            };
            let silent = async {
                match silence.as_mut() {
                    Some((_, s)) if silence_armed => s.as_mut().await,
                    _ => std::future::pending().await,
                }
            };
            tokio::select! {
                incoming = stream.next() => match incoming {
                    None => break,
                    Some(Err(e)) => {
                        let code = match &e {
                            tokio_websockets::Error::PayloadTooLong { .. } => Some(1009),
                            tokio_websockets::Error::Protocol(_) => Some(1002),
                            _ => None,
                        };
                        match code {
                            Some(code) => {
                                let _ = stream.flush().await;
                                close = Some((code, e.to_string()));
                            }
                            None => error = Some(e.to_string()),
                        }
                        break;
                    }
                    Some(Ok(m)) => {
                        if silence.is_some() && !silence_armed {
                            deliver_pong = true;
                        }
                        if let Some((d, s)) = silence.as_mut() {
                            s.as_mut().reset(tokio::time::Instant::now() + *d);
                            silence_armed = true;
                        }
                        if m.is_close() {
                            close = Some(m.as_close().map_or((1005, String::new()), |(c, r)| (u16::from(c), r.to_owned())));
                            continue;
                        }
                        let val = if m.is_text() {
                            let text = m.as_text().unwrap_or("");
                            if pong.as_deref() == Some(text) && !std::mem::take(&mut deliver_pong) {
                                continue;
                            }
                            if let Some((_, response)) = replies.iter().find(|(r, _)| r == text) {
                                if let Err(e) = stream.send(Message::text(response.clone())).await {
                                    error = Some(e.to_string());
                                    break;
                                }
                                continue;
                            }
                            Val::Str(text.to_owned())
                        } else if m.is_binary() {
                            Val::Bytes(Vec::from(bytes::Bytes::from(m.into_payload())))
                        } else {
                            continue;
                        };
                        let len = match &val { Val::Str(s) => s.len(), Val::Bytes(b) => b.len(), _ => 0 };
                        let admit = crate::custody::admit(&self.sink, handle, len).await;
                        let credit = flow.ready(len).await;
                        self.sink.send_for(handle, Event { handle, kind: "message", args: vec![val], credit }, admit);
                    }
                },
                cmd = rx.recv(), if !closing => match cmd {
                    None => closing = true,
                    Some(Cmd::Keepalive(k)) => {
                        let ms = k.interval_ms;
                        keepalive = (ms > 0).then(|| {
                            let mut i = tokio::time::interval_at(tokio::time::Instant::now() + Duration::from_millis(ms), Duration::from_millis(ms));
                            i.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                            (i, k.text)
                        });
                        pong = k.pong.filter(|_| ms > 0);
                        silence = (ms > 0 && k.silence_ms > 0).then(|| {
                            let d = Duration::from_millis(k.silence_ms);
                            (d, Box::pin(tokio::time::sleep(d)))
                        });
                        silence_armed = silence.is_some();
                    }
                    Some(Cmd::AutoReply(request, response)) => {
                        replies.retain(|(r, _)| *r != request);
                        if let Some(response) = response {
                            replies.push((request, response));
                        }
                    }
                    Some(Cmd::Close(code, reason)) => {
                        closing = true;
                        sent_close = Some((code, reason.clone()));
                        close_deadline = Some(Box::pin(tokio::time::sleep(CLOSE_DEADLINE)));
                        let code = CloseCode::try_from(code).unwrap_or(CloseCode::NORMAL_CLOSURE);
                        let _ = stream.send(Message::close(Some(code), &reason)).await;
                    }
                    Some(cmd) => {
                        let (msg, len) = match cmd {
                            Cmd::Text(t) => {
                                if keepalive.as_ref().is_some_and(|(_, k)| *k == t) {
                                    deliver_pong = true;
                                }
                                let n = t.len();
                                (Message::text(t), n)
                            }
                            Cmd::Binary(b) => { let n = b.len(); (Message::binary(b), n) }
                            _ => unreachable!(),
                        };
                        let sent = stream.send(msg).await;
                        buffered.fetch_sub(len, Ordering::AcqRel);
                        if let Err(e) = sent {
                            error = Some(e.to_string());
                            break;
                        }
                    }
                },
                _ = unanswered => {
                    error = None;
                    close = None;
                    sent_close = None;
                    break;
                },
                _ = silent => {
                    silence_armed = false;
                    self.sink.emit_for(handle, handle, "silent", vec![]);
                },
                _ = tick => {
                    if let Some((_, text)) = keepalive.as_ref() {
                        let text = text.clone();
                        if let Err(e) = stream.send(Message::text(text)).await {
                            error = Some(e.to_string());
                            break;
                        }
                    }
                },
            }
        }
        let kept = self.conns.with(handle, |c| {
            c.task = None;
            c.ended = crate::custody::is_held(&self.sink, handle);
            c.ended
        });
        match kept {
            None => return,
            Some(false) => {
                self.conns.remove(handle);
            }
            Some(true) => {}
        }
        if let Some(e) = &error {
            self.sink.emit_for(handle, handle, "error", vec![Val::Str(e.clone())]);
        }
        let (code, reason, clean) = match sent_close.or(close) {
            Some((c, r)) if error.is_none() => (c, r, true),
            _ => (1006, String::new(), false),
        };
        self.sink.emit_for(handle, handle, "close", vec![Val::Num(code.into()), Val::Str(reason), Val::Bool(clean)]);
    }

    fn command(&self, handle: u32, cmd: Cmd, len: usize) {
        self.conns.with(handle, |c| {
            c.buffered.fetch_add(len, Ordering::AcqRel);
            if c.tx.send(cmd).is_err() {
                c.buffered.fetch_sub(len, Ordering::AcqRel);
            }
        });
    }

    pub fn send_text(&self, handle: u32, text: String) {
        let n = text.len();
        self.command(handle, Cmd::Text(text), n);
    }

    pub fn send_binary(&self, handle: u32, data: Vec<u8>) {
        let n = data.len();
        self.command(handle, Cmd::Binary(data), n);
    }

    /// A graceful close; while the client is still connecting it cancels the attempt instead.
    pub fn close(&self, handle: u32, code: u16, reason: String) {
        let connecting = self.conns.with(handle, |c| {
            let pending = c.connecting.take();
            if pending.is_some() {
                c.cancelled = true;
            }
            pending
        });
        match connecting.flatten() {
            Some(cancel) => cancel.notify_one(),
            None => self.command(handle, Cmd::Close(code, reason), 0),
        }
    }

    /// Drops the connection at once (no closing handshake): one "close" (1006) follows.
    pub fn terminate(&self, handle: u32) {
        if let Some(c) = self.conns.remove(handle) {
            if let Some(t) = c.task {
                t.abort();
            }
            self.sink.emit(handle, "close", vec![Val::Num(1006.0), Val::Str(String::new()), Val::Bool(false)]);
        }
    }

    /// Releases a handle whose connection never came (a cancelled dial or a failed server upgrade): "error" (when given) then "close" (1006).
    pub fn abandon(&self, handle: u32, error: Option<String>) {
        if self.conns.remove(handle).is_some() {
            if let Some(e) = error {
                self.sink.emit(handle, "error", vec![Val::Str(e)]);
            }
            self.sink.emit(handle, "close", vec![Val::Num(1006.0), Val::Str(String::new()), Val::Bool(false)]);
        }
    }

    pub fn buffered_amount(&self, handle: u32) -> usize {
        self.conns.with(handle, |c| c.buffered.load(Ordering::Acquire)).unwrap_or(0)
    }

    pub fn keepalive(&self, handle: u32, keepalive: Keepalive) {
        self.command(handle, Cmd::Keepalive(keepalive), 0);
    }

    /// Answers text frames equal to `request` with `response` here, without delivering them (None stops).
    pub fn auto_reply(&self, handle: u32, request: String, response: Option<String>) {
        self.command(handle, Cmd::AutoReply(request, response), 0);
    }

    /// Keeps an open connection through the next generation reset (its keepalive keeps running here); `adopt` takes it back.
    pub fn carry(&self, handle: u32) -> bool {
        self.conns
            .with(handle, |c| {
                let open = c.connecting.is_none() && !c.ended && c.task.is_some();
                if open {
                    crate::custody::carry(&self.sink, handle);
                }
                open
            })
            .unwrap_or(false)
    }

    fn carried(&self, handle: u32) -> bool {
        crate::custody::is_held(&self.sink, handle)
    }

    /// A connection whose loss at hibernation costs nothing (the next generation fetches what it carried again): it does not
    /// count as live.
    pub fn droppable(&self, handle: u32) {
        self.droppable.lock().unwrap_or_else(|e| e.into_inner()).insert(handle);
    }

    /// Open connections that are neither carried nor droppable.
    pub fn live(&self) -> usize {
        let droppable = self.droppable.lock().unwrap_or_else(|e| e.into_inner());
        self.conns.keys().into_iter().filter(|h| !droppable.contains(h) && !self.carried(*h) && self.conns.with(*h, |c| !c.ended) == Some(true)).count()
    }

    /// A later generation takes a carried connection back, and with it the messages and close held for it, in order (to
    /// the sink set now); false when it was never carried or its grace ended. One whose transport already ended is
    /// retired once its close is handed over.
    pub fn adopt(&self, handle: u32) -> bool {
        let taken = self.conns.with(handle, |c| (crate::custody::adopt(&self.sink, handle), c.ended));
        match taken {
            Some((true, ended)) => {
                if ended {
                    self.conns.remove(handle);
                }
                true
            }
            _ => false,
        }
    }

    /// Drops the carried connections no generation adopted, with what was held for them.
    pub fn close_carried(&self) {
        for h in self.conns.keys() {
            if crate::custody::drop_owner(&self.sink, h)
                && let Some(Some(t)) = self.conns.remove(h).map(|c| c.task)
            {
                t.abort();
            }
        }
    }

    pub fn close_all(&self) {
        for h in self.conns.keys() {
            if self.carried(h) {
                continue;
            }
            if let Some(Some(t)) = self.conns.remove(h).map(|c| c.task) {
                t.abort();
            }
        }
        self.droppable.lock().unwrap_or_else(|e| e.into_inner()).retain(|h| self.conns.with(*h, |_| ()).is_some());
    }
}

trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}