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
    Keepalive(u64, String),
}

struct Conn {
    tx: mpsc::UnboundedSender<Cmd>,
    buffered: Arc<AtomicUsize>,
    task: Option<AbortHandle>,
}

#[derive(Clone, Default)]
pub struct Ws {
    conns: Arc<Handles<Conn>>,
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
        let handle = self.conns.insert(Conn { tx, buffered: buffered.clone(), task: None });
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
            match connected.await {
                Ok((stream, response)) => {
                    let protocol = response.headers().get(http::header::SEC_WEBSOCKET_PROTOCOL).and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
                    me.sink.emit(handle, "open", vec![Val::Str(protocol), Val::Str(String::new())]);
                    me.drive(r, stream).await;
                }
                Err(message) => {
                    me.conns.remove(handle);
                    me.sink.emit(handle, "error", vec![Val::Str(message)]);
                    me.sink.emit(handle, "close", vec![Val::Num(1006.0), Val::Str(String::new()), Val::Bool(false)]);
                }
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
        let flow = Flow::default();
        let mut keepalive: Option<(tokio::time::Interval, String)> = None;
        let mut close: Option<(u16, String)> = None;
        let mut error: Option<String> = None;
        let mut closing = false;
        loop {
            let tick = async {
                match keepalive.as_mut() {
                    Some((i, _)) => {
                        i.tick().await;
                    }
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                incoming = stream.next() => match incoming {
                    None => break,
                    Some(Err(e)) => {
                        error = Some(e.to_string());
                        break;
                    }
                    Some(Ok(m)) => {
                        if m.is_close() {
                            close = Some(m.as_close().map_or((1005, String::new()), |(c, r)| (u16::from(c), r.to_owned())));
                            continue;
                        }
                        let val = if m.is_text() {
                            Val::Str(m.as_text().unwrap_or("").to_owned())
                        } else if m.is_binary() {
                            Val::Bytes(m.as_payload().to_vec())
                        } else {
                            continue;
                        };
                        let len = match &val { Val::Str(s) => s.len(), Val::Bytes(b) => b.len(), _ => 0 };
                        let credit = flow.ready(len).await;
                        self.sink.get().emit(Event { handle, kind: "message", args: vec![val], credit });
                    }
                },
                cmd = rx.recv(), if !closing => match cmd {
                    None => closing = true,
                    Some(Cmd::Keepalive(ms, text)) => {
                        keepalive = (ms > 0).then(|| {
                            let mut i = tokio::time::interval_at(tokio::time::Instant::now() + Duration::from_millis(ms), Duration::from_millis(ms));
                            i.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                            (i, text)
                        });
                    }
                    Some(Cmd::Close(code, reason)) => {
                        closing = true;
                        let code = CloseCode::try_from(code).unwrap_or(CloseCode::NORMAL_CLOSURE);
                        let _ = stream.send(Message::close(Some(code), &reason)).await;
                    }
                    Some(cmd) => {
                        let (msg, len) = match cmd {
                            Cmd::Text(t) => { let n = t.len(); (Message::text(t), n) }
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
        if self.conns.remove(handle).is_none() {
            return;
        }
        if let Some(e) = &error {
            self.sink.emit(handle, "error", vec![Val::Str(e.clone())]);
        }
        let (code, reason, clean) = match close {
            Some((c, r)) if error.is_none() => (c, r, true),
            _ => (1006, String::new(), false),
        };
        self.sink.emit(handle, "close", vec![Val::Num(code.into()), Val::Str(reason), Val::Bool(clean)]);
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

    pub fn close(&self, handle: u32, code: u16, reason: String) {
        self.command(handle, Cmd::Close(code, reason), 0);
    }

    pub fn buffered_amount(&self, handle: u32) -> usize {
        self.conns.with(handle, |c| c.buffered.load(Ordering::Acquire)).unwrap_or(0)
    }

    pub fn keepalive(&self, handle: u32, interval_ms: u64, text: String) {
        self.command(handle, Cmd::Keepalive(interval_ms, text), 0);
    }

    pub fn close_all(&self) {
        for h in self.conns.keys() {
            if let Some(Some(t)) = self.conns.remove(h).map(|c| c.task) {
                t.abort();
            }
        }
    }
}

trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}