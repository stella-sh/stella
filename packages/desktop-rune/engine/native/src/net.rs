//! `net`: TCP, Unix domain sockets and Windows named pipes on the io runtime.

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio::task::AbortHandle;

use crate::error::{NodeError, Result};
use crate::events::{Done, Event, Flow, SinkSlot, Val};
use crate::handles::Handles;

type NoDelay = Arc<dyn Fn(bool) + Send + Sync>;

pub trait Stream: AsyncRead + AsyncWrite + Unpin + Send + 'static {
    fn no_delay(&self) -> Option<NoDelay> {
        None
    }
    /// A named pipe's handle: pipes cannot half-close, so end() flushes and then closes the pipe (as libuv does).
    #[cfg(windows)]
    fn pipe_handle(&self) -> Option<isize> {
        None
    }
}
impl Stream for tokio::net::TcpStream {
    fn no_delay(&self) -> Option<NoDelay> {
        #[cfg(unix)]
        let raw = std::os::fd::AsRawFd::as_raw_fd(self);
        #[cfg(windows)]
        let raw = std::os::windows::io::AsRawSocket::as_raw_socket(self);
        Some(Arc::new(move |on| {
            #[cfg(unix)]
            // SAFETY: borrowed only while the socket is registered (it is looked up first).
            let b = unsafe { std::os::fd::BorrowedFd::borrow_raw(raw) };
            #[cfg(windows)]
            // SAFETY: as above.
            let b = unsafe { std::os::windows::io::BorrowedSocket::borrow_raw(raw) };
            let _ = socket2::SockRef::from(&b).set_tcp_nodelay(on);
        }))
    }
}
#[cfg(unix)]
impl Stream for tokio::net::UnixStream {}
#[cfg(windows)]
impl Stream for tokio::net::windows::named_pipe::NamedPipeClient {
    fn pipe_handle(&self) -> Option<isize> {
        Some(std::os::windows::io::AsRawHandle::as_raw_handle(self) as isize)
    }
}
#[cfg(windows)]
impl Stream for tokio::net::windows::named_pipe::NamedPipeServer {
    fn pipe_handle(&self) -> Option<isize> {
        Some(std::os::windows::io::AsRawHandle::as_raw_handle(self) as isize)
    }
}

/// An AF_UNIX stream socket on Windows. tokio has no Windows AF_UNIX type, so the socket rides a TcpStream for
/// IOCP readiness and plain reads and writes (no TCP-only calls are made on it).
#[cfg(windows)]
struct WinUnixStream(tokio::net::TcpStream);
#[cfg(windows)]
impl WinUnixStream {
    fn adopt(sock: socket2::Socket) -> std::io::Result<Self> {
        use std::os::windows::io::{FromRawSocket, IntoRawSocket};
        sock.set_nonblocking(true)?;
        // SAFETY: the raw socket is owned by `sock` and moves into the TcpStream.
        let std = unsafe { std::net::TcpStream::from_raw_socket(sock.into_raw_socket()) };
        Ok(Self(tokio::net::TcpStream::from_std(std)?))
    }
}
#[cfg(windows)]
impl AsyncRead for WinUnixStream {
    fn poll_read(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &mut tokio::io::ReadBuf<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_read(cx, buf)
    }
}
#[cfg(windows)]
impl AsyncWrite for WinUnixStream {
    fn poll_write(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &[u8]) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.0).poll_write(cx, buf)
    }
    fn poll_flush(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_shutdown(cx)
    }
}
#[cfg(windows)]
impl Stream for WinUnixStream {}

/// `\\.\pipe\…` and `\\?\pipe\…` name named pipes; any other path is an AF_UNIX socket file, as in Bun.
#[cfg(windows)]
fn is_pipe_name(path: &str) -> bool {
    let p = path.as_bytes();
    p.len() > 9 && (p.starts_with(br"\\.\") || p.starts_with(br"\\?\")) && p[4..9].eq_ignore_ascii_case(br"pipe\")
}

enum Write {
    Data(Vec<u8>, Done<()>),
    End,
}

struct Socket {
    writer: mpsc::UnboundedSender<Write>,
    flow: Arc<Flow>,
    no_delay: Option<NoDelay>,
    tasks: Vec<AbortHandle>,
    writer_task: Option<AbortHandle>,
    gone: tokio::sync::watch::Sender<bool>,
    /// The carried server that accepted it while held, until a generation adopts that server (0: none). Its events are
    /// held with the server's, and closing the server unadopted closes it.
    owner: Arc<AtomicU32>,
}

/// A socket's write queue and its destroyed signal, handed from reserve() to start().
struct Queue {
    rx: mpsc::UnboundedReceiver<Write>,
    gone: tokio::sync::watch::Receiver<bool>,
    owner: Arc<AtomicU32>,
}

/// Runs `op` until the socket is destroyed; once it is, `op` gets a single poll (None when that does not finish it).
async fn until_gone<T>(gone: &mut tokio::sync::watch::Receiver<bool>, op: impl std::future::Future<Output = T>) -> Option<T> {
    tokio::select! {
        biased;
        r = op => Some(r),
        _ = gone.wait_for(|g| *g) => None,
    }
}

struct Server {
    accept: Option<AbortHandle>,
    /// A socket file the server created, removed when it closes.
    path: Option<String>,
    /// What it listens on, for a later generation to adopt it.
    bound: (Option<String>, Option<String>, u16, String),
}

#[derive(Clone)]
pub struct Net {
    sockets: Arc<Handles<Socket>>,
    servers: Arc<Handles<Server>>,
    /// Taken by an accept and by `close_all`, so a connection is either accepted for a server still registered or
    /// dropped, never left over from a generation that ended.
    gate: Arc<std::sync::Mutex<()>>,
    /// Sockets over inherited descriptors (stdio and pipes the process was given), which every generation adopts again.
    inherited: Arc<std::sync::Mutex<std::collections::HashSet<u32>>>,
    /// Connections the engine keeps across VM generations, by name (`keep`).
    kept: Arc<std::sync::Mutex<std::collections::HashMap<String, u32>>>,
    pub sink: SinkSlot,
}

impl Default for Net {
    fn default() -> Self {
        let sockets = Handles::default();
        let servers = Handles::sharing(&sockets);
        Net { sockets: Arc::new(sockets), servers: Arc::new(servers), gate: Arc::default(), inherited: Arc::default(), kept: Arc::default(), sink: SinkSlot::default() }
    }
}

pub struct Target {
    pub path: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
}

const READ_CHUNK: usize = 64 << 10;

fn connect_error(e: &std::io::Error, at: &str) -> NodeError {
    let mut err = NodeError::io(e, "connect", None, None);
    err.message = format!("connect {} {at}", err.code);
    err
}

fn read_failed(sink: &SinkSlot, owner: u32, handle: u32, failed: &std::sync::atomic::AtomicBool, e: &std::io::Error) {
    let err = NodeError::io(e, "read", None, None);
    failed.store(true, std::sync::atomic::Ordering::Release);
    sink.emit_for(owner, handle, "error", vec![Val::Str(err.code.clone()), Val::Str(format!("read {}", err.code))]);
}

impl Net {
    /// A socket handle whose stream arrives later (`start`); writes and end() made before then wait in its queue.
    fn reserve(&self, owner: u32) -> (u32, Queue, Arc<Flow>) {
        let flow = Arc::new(Flow::ingress());
        let (tx, rx) = mpsc::unbounded_channel::<Write>();
        let (gone, gone_rx) = tokio::sync::watch::channel(false);
        let owner = Arc::new(AtomicU32::new(owner));
        let handle = self.sockets.insert(Socket { writer: tx, flow: flow.clone(), no_delay: None, tasks: Vec::new(), writer_task: None, gone, owner: owner.clone() });
        (handle, Queue { rx, gone: gone_rx, owner }, flow)
    }

    /// Registers a connected stream as a socket handle; data, end, close and errors go to the net sink.
    pub fn attach(&self, stream: impl Stream) -> u32 {
        let (handle, rx, flow) = self.reserve(0);
        self.start(handle, stream, rx, flow, || {});
        handle
    }

    /// Room in custody for the next connection on `server` while it is carried; waits while custody is full, so the
    /// accept loop stops accepting and the backlog pushes back on clients.
    async fn admit_connection(&self, server: u32) -> Option<crate::custody::Admit> {
        crate::custody::admit(&self.sink, server, 256).await
    }

    /// Accepts `stream` for `server` while it is registered: announced as a "connection" before any of its data (held
    /// with the server's events while it is carried), or dropped when the server was closed.
    fn accepted(&self, server: u32, stream: impl Stream, peer: Option<std::net::SocketAddr>, admit: Option<crate::custody::Admit>) {
        let _gate = self.gate.lock().unwrap_or_else(|e| e.into_inner());
        if self.servers.with(server, |_| ()).is_none() {
            return;
        }
        let owner = if crate::custody::is_held(&self.sink, server) { server } else { 0 };
        let (handle, rx, flow) = self.reserve(owner);
        let sink = self.sink.clone();
        self.start(handle, stream, rx, flow, move || {
            let (address, port) = peer.map_or((Val::Undefined, Val::Undefined), |p| (Val::Str(p.ip().to_string()), Val::Num(p.port().into())));
            sink.send_for(server, Event { handle: server, kind: "connection", args: vec![Val::Num(handle.into()), address, port], credit: None }, admit);
        });
    }

    /// Runs the reserved socket `handle` over `stream` unless it was destroyed meanwhile; `announce` runs first.
    /// False when the handle is gone (the stream is dropped).
    fn start(&self, handle: u32, stream: impl Stream, queue: Queue, flow: Arc<Flow>, announce: impl FnOnce()) -> bool {
        let Queue { mut rx, mut gone, owner } = queue;
        let key = move || match owner.load(Ordering::Acquire) {
            0 => handle,
            o => o,
        };
        let no_delay = stream.no_delay();
        #[cfg(windows)]
        let pipe = stream.pipe_handle();
        #[cfg(not(windows))]
        let pipe: Option<isize> = None;
        // Set once end() has flushed a named pipe: the reader then takes 50 ms without data as EOF and drops the pipe.
        let (ended_tx, ended_rx) = tokio::sync::watch::channel(false);
        let (mut r, mut w) = tokio::io::split(stream);
        let failed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let sink = self.sink.clone();
        let writer = {
            let (sink, failed, key) = (sink.clone(), failed.clone(), key.clone());
            crate::rt::spawn(async move {
                while let Some(m) = rx.recv().await {
                    match m {
                        Write::Data(data, done) => match until_gone(&mut gone, w.write_all(&data)).await {
                            Some(Ok(())) => done(Ok(())),
                            Some(Err(e)) => {
                                let err = NodeError::io(&e, "write", None, None);
                                failed.store(true, std::sync::atomic::Ordering::Release);
                                if !*gone.borrow() {
                                    sink.emit_for(key(), handle, "error", vec![Val::Str(err.code.clone()), Val::Str(format!("write {}", err.code))]);
                                }
                                done(Err(err));
                                return;
                            }
                            None => done(Err(NodeError::new("ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed"))),
                        },
                        Write::End => {
                            let _ = until_gone(&mut gone, w.shutdown()).await;
                            #[cfg(windows)]
                            if let Some(h) = pipe {
                                // SAFETY: the pipe stays open while `w` is held; FlushFileBuffers waits for the peer to read what was written.
                                let _ = tokio::task::spawn_blocking(move || unsafe { windows_sys::Win32::Storage::FileSystem::FlushFileBuffers(h as _) }).await;
                            }
                            let _ = ended_tx.send(true);
                            return;
                        }
                    }
                }
            })
        };
        let writer_abort = writer.abort_handle();
        let sockets = self.sockets.clone();
        let reader = async move {
            let mut busy = false;
            loop {
                let Some(own) = flow.ready_own(READ_CHUNK).await else { break };
                let mut buf = vec![0u8; READ_CHUNK];
                let mut have = 0;
                if !busy {
                    let first = if pipe.is_some() {
                        let mut ended = ended_rx.clone();
                        tokio::select! {
                            res = r.read(&mut buf[..1]) => res,
                            _ = async move {
                                if ended.wait_for(|e| *e).await.is_err() {
                                    std::future::pending::<()>().await;
                                }
                                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                            } => Ok(0),
                        }
                    } else {
                        r.read(&mut buf[..1]).await
                    };
                    match first {
                        Ok(0) => {
                            sink.emit_for(key(), handle, "end", vec![]);
                            break;
                        }
                        Ok(n) => have = n,
                        Err(e) => {
                            read_failed(&sink, key(), handle, &failed, &e);
                            break;
                        }
                    }
                }
                let mut admit = crate::custody::admit(&sink, key(), READ_CHUNK).await;
                let mut shared = flow.shared_room(READ_CHUNK).await;
                let mut ended = false;
                let mut error = None;
                match futures_util::FutureExt::now_or_never(r.read(&mut buf[have..])) {
                    Some(Ok(0)) => ended = true,
                    Some(Ok(n)) => have += n,
                    Some(Err(e)) => error = Some(e),
                    None => {}
                }
                busy = have == READ_CHUNK;
                if have > 0 {
                    buf.truncate(have);
                    let mut own = own;
                    crate::events::fit_permit(&mut own, have);
                    if let Some(p) = shared.as_mut() {
                        crate::events::fit_permit(p, have);
                    }
                    if let Some(a) = admit.as_mut() {
                        a.fit(have);
                    }
                    let credit = Some(crate::events::Credit::of(std::iter::once(own).chain(shared).collect()));
                    sink.send_for(key(), Event { handle, kind: "data", args: vec![Val::Bytes(buf)], credit }, admit);
                }
                if let Some(e) = error {
                    read_failed(&sink, key(), handle, &failed, &e);
                    break;
                }
                if ended {
                    sink.emit_for(key(), handle, "end", vec![]);
                    break;
                }
            }
            if failed.load(std::sync::atomic::Ordering::Acquire) {
                writer.abort();
            } else {
                let _ = writer.await;
            }
            if sockets.remove(handle).is_some() {
                sink.emit_for(key(), handle, "close", vec![Val::Bool(failed.load(std::sync::atomic::Ordering::Acquire))]);
            }
        };
        let started = self.sockets.with(handle, |s| {
            s.no_delay = no_delay;
            announce();
            s.tasks.push(crate::rt::spawn(reader).abort_handle());
            s.writer_task = Some(writer_abort.clone());
        });
        if started.is_none() {
            writer_abort.abort();
        }
        started.is_some()
    }

    /// Reserves a socket handle and dials on the io runtime: (h, "connect", remoteAddress, remotePort) once connected, or
    /// (h, "error", code, message, errno) and (h, "close", true). destroy() and a VM reset cancel the dial; a stream that
    /// connects after that is dropped.
    pub fn connect(&self, t: Target) -> Result<u32> {
        if t.path.is_none() && t.port.is_none() {
            return Err(NodeError::type_error("ERR_MISSING_ARGS", "The \"options\" or \"port\" or \"path\" argument must be specified"));
        }
        let carried_paths = self.carried_paths();
        let (handle, rx, flow) = self.reserve(0);
        let me = self.clone();
        let dial = crate::rt::spawn(async move {
            let dialed = match (&t.path, &t.host, t.port) {
                (Some(path), ..) if carried_paths.iter().any(|p| p == path) => Err(connect_error(&std::io::Error::from(std::io::ErrorKind::ConnectionRefused), path)),
                (Some(path), ..) => connect_path(path).await.map(|s| (BoxStream(s), None)).map_err(|e| connect_error(&e, path)),
                (None, host, port) => {
                    let host = host.clone().unwrap_or_else(|| "localhost".into());
                    let port = port.unwrap_or(0);
                    match tokio::net::TcpStream::connect((host.as_str(), port)).await {
                        Ok(s) => {
                            let peer = s.peer_addr().ok();
                            Ok((BoxStream(Box::new(s)), peer))
                        }
                        Err(e) => Err(connect_error(&e, &format!("{host}:{port}"))),
                    }
                }
            };
            match dialed {
                Ok((stream, peer)) => {
                    let sink = me.sink.clone();
                    me.start(handle, stream, rx, flow, move || {
                        let (address, port) = peer.map_or((Val::Undefined, Val::Undefined), |p| (Val::Str(p.ip().to_string()), Val::Num(p.port().into())));
                        sink.emit(handle, "connect", vec![address, port]);
                    });
                }
                Err(err) => {
                    if me.sockets.remove(handle).is_some() {
                        me.sink.emit(handle, "error", vec![Val::Str(err.code.clone()), Val::Str(err.message.clone()), err.errno.map_or(Val::Undefined, |n| Val::Num(n.into()))]);
                        me.sink.emit(handle, "close", vec![Val::Bool(true)]);
                    }
                }
            }
        });
        self.sockets.with(handle, |s| s.tasks.push(dial.abort_handle()));
        Ok(handle)
    }

    fn attach_boxed(&self, s: Box<dyn Stream>) -> u32 {
        self.attach(BoxStream(s))
    }

    /// Binds now (so the port is known) and accepts on the io runtime.
    pub fn listen(&self, t: Target) -> Result<(u32, u16, String)> {
        let _rt = crate::rt::handle().enter();
        if let Some(adopted) = self.adopt_carried(&t) {
            return Ok(adopted);
        }
        if let Some(path) = t.path.clone() {
            let listener = bind_path(&path)?;
            #[cfg(unix)]
            let file = Some(path.clone());
            #[cfg(windows)]
            let file = (!is_pipe_name(&path)).then(|| path.clone());
            let handle = self.servers.insert(Server { accept: None, path: file, bound: (Some(path.clone()), None, 0, path.clone()) });
            let task = accept_path(listener, self.clone(), handle);
            self.servers.with(handle, |s| s.accept = Some(task));
            return Ok((handle, 0, path));
        }
        let host = t.host.clone().unwrap_or_else(|| "::".into());
        let port_in = t.port.unwrap_or(0);
        let listen_error = |e: std::io::Error| {
            let mut err = NodeError::io(&e, "listen", None, None);
            err.message = format!("listen {} {host}:{port_in}", err.code);
            err
        };
        let std_listener = std::net::TcpListener::bind((host.as_str(), port_in))
            .or_else(|e| if host == "::" { std::net::TcpListener::bind(("0.0.0.0", port_in)) } else { Err(e) })
            .map_err(listen_error)?;
        std_listener.set_nonblocking(true).map_err(|e| NodeError::io(&e, "listen", None, None))?;
        let local = std_listener.local_addr().map_err(|e| NodeError::io(&e, "listen", None, None))?;
        let listener = tokio::net::TcpListener::from_std(std_listener).map_err(|e| NodeError::io(&e, "listen", None, None))?;
        let handle = self.servers.insert(Server { accept: None, path: None, bound: (None, t.host.clone(), port_in, local.ip().to_string()) });
        let me = self.clone();
        let task = crate::rt::spawn(async move {
            loop {
                let admit = me.admit_connection(handle).await;
                match listener.accept().await {
                    Ok((s, peer)) => me.accepted(handle, s, Some(peer), admit),
                    Err(e) => {
                        let err = NodeError::io(&e, "accept", None, None);
                        me.sink.emit(handle, "error", vec![Val::Str(err.code.clone())]);
                    }
                }
            }
        });
        self.servers.with(handle, |s| {
            s.accept = Some(task.abort_handle());
            s.bound.2 = local.port();
        });
        Ok((handle, local.port(), local.ip().to_string()))
    }

    /// Keeps a listening server (and the connections it accepts meanwhile) through the next generation reset, holding
    /// their events from now on; `listen` on the same path, or host and port, adopts it. Released unadopted ones close.
    pub fn carry(&self, handle: u32) -> bool {
        let listening = self.servers.with(handle, |_| ()).is_some();
        if listening {
            crate::custody::carry(&self.sink, handle);
        }
        listening
    }

    fn carried(&self, handle: u32) -> bool {
        crate::custody::is_held(&self.sink, handle)
    }

    /// Paths of carried servers no generation adopted yet: this process reaching one is a probe of its own old socket, refused.
    fn carried_paths(&self) -> Vec<String> {
        self.servers.keys().into_iter().filter(|h| self.carried(*h)).filter_map(|h| self.servers.with(h, |s| s.bound.0.clone()).flatten()).collect()
    }

    /// Whether this process carries a listener on `path` that no generation adopted yet (`listen` on it takes it back).
    pub fn carries(&self, path: &str) -> bool {
        self.carried_paths().iter().any(|p| p == path)
    }

    fn adopt_carried(&self, t: &Target) -> Option<(u32, u16, String)> {
        #[cfg(windows)]
        let file_backed = t.path.as_deref().is_some_and(|p| !is_pipe_name(p));
        #[cfg(not(windows))]
        let file_backed = t.path.is_some();
        if file_backed
            && let Some(path) = &t.path
            && std::fs::symlink_metadata(path).is_err()
        {
            for h in self.servers.keys() {
                if self.carried(h) && self.servers.with(h, |s| s.bound.0.as_deref() == Some(path.as_str())) == Some(true) {
                    self.servers.with(h, |s| s.path = None);
                    self.close_unadopted(h);
                }
            }
            return None;
        }
        let wanted = |s: &Server| match &t.path {
            Some(path) => s.bound.0.as_deref() == Some(path.as_str()),
            None => s.bound.0.is_none() && t.port.is_some_and(|p| p != 0 && p == s.bound.2) && t.host.as_deref().unwrap_or("::") == s.bound.1.as_deref().unwrap_or("::"),
        };
        let (h, port, address) = self.servers.keys().into_iter().filter(|h| self.carried(*h)).find_map(|h| self.servers.with(h, |s| wanted(s).then(|| (h, s.bound.2, s.bound.3.clone()))).flatten())?;
        crate::custody::adopt(&self.sink, h);
        for c in self.sockets.keys() {
            self.sockets.with(c, |s| {
                let _ = s.owner.compare_exchange(h, 0, Ordering::AcqRel, Ordering::Acquire);
            });
        }
        Some((h, port, address))
    }

    /// Connected or dialing sockets, not counting servers or sockets over inherited descriptors.
    pub fn live(&self) -> usize {
        let inherited = self.inherited.lock().unwrap_or_else(|e| e.into_inner());
        self.sockets.keys().into_iter().filter(|h| !inherited.contains(h)).count()
    }

    /// Carries every listening server (see `carry`) and every kept connection (see `keep`).
    pub fn carry_all(&self) -> usize {
        let kept = self.kept_handles();
        for &h in &kept {
            crate::custody::carry(&self.sink, h);
        }
        self.servers.keys().into_iter().filter(|h| self.carry(*h)).count() + kept.len()
    }

    /// Keeps the connection `handle` open across VM generations under `name`, for a later generation to take back with
    /// `kept`: it is not live work (`live`), a reset leaves it open and holds its events (as a carried server's, so one
    /// arriving while the host hibernates wakes it), and the generation that takes it gets them first. False when it is gone.
    pub fn keep(&self, handle: u32, name: String) -> bool {
        if self.sockets.with(handle, |_| ()).is_none() {
            return false;
        }
        self.inherited.lock().unwrap_or_else(|e| e.into_inner()).insert(handle);
        self.kept.lock().unwrap_or_else(|e| e.into_inner()).insert(name, handle);
        true
    }

    /// The connection kept under `name` (`keep`), now this generation's with the events held for it; None once it closed.
    pub fn kept(&self, name: &str) -> Option<u32> {
        let mut kept = self.kept.lock().unwrap_or_else(|e| e.into_inner());
        let handle = *kept.get(name)?;
        if self.sockets.with(handle, |_| ()).is_none() {
            kept.remove(name);
            return None;
        }
        drop(kept);
        crate::custody::adopt(&self.sink, handle);
        Some(handle)
    }

    fn kept_handles(&self) -> Vec<u32> {
        let mut kept = self.kept.lock().unwrap_or_else(|e| e.into_inner());
        kept.retain(|_, h| self.sockets.with(*h, |_| ()).is_some());
        kept.values().copied().collect()
    }

    /// Closes the carried servers no generation adopted, with the connections they accepted meanwhile and their held events.
    pub fn close_carried(&self) {
        for h in self.servers.keys() {
            if self.carried(h) {
                self.close_unadopted(h);
            }
        }
    }

    fn close_unadopted(&self, server: u32) {
        crate::custody::drop_owner(&self.sink, server);
        self.close_server(server);
    }

    /// Ends sockets no generation will hear of: no events, the peer sees the connection close.
    fn discard(&self, handle: u32) {
        if let Some(s) = self.sockets.remove(handle) {
            let _ = s.gone.send(true);
            for t in s.tasks.iter().chain(&s.writer_task) {
                t.abort();
            }
        }
    }

    pub fn adopt(&self, fd: crate::fs::fd::Owned) -> Result<u32> {
        let _rt = crate::rt::handle().enter();
        let handle = adopt_fd(fd).map(|s| self.attach_boxed(s)).map_err(|e| NodeError::io(&e, "adopt", None, None))?;
        self.inherited.lock().unwrap_or_else(|e| e.into_inner()).insert(handle);
        Ok(handle)
    }

    pub fn write(&self, handle: u32, data: Vec<u8>, done: Done<()>) {
        let tx = self.sockets.with(handle, |s| s.writer.clone());
        match tx {
            Some(tx) => {
                if let Err(mpsc::error::SendError(Write::Data(_, done))) = tx.send(Write::Data(data, done)) {
                    done(Err(NodeError::new("ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed")));
                }
            }
            None => done(Err(NodeError::new("ERR_STREAM_DESTROYED", "Cannot call write after a stream was destroyed"))),
        }
    }

    pub fn end(&self, handle: u32) {
        if let Some(tx) = self.sockets.with(handle, |s| s.writer.clone()) {
            let _ = tx.send(Write::End);
        }
    }

    /// Closes the socket now, like Node's destroy(): what is already queued gets one write attempt (the bytes the kernel
    /// takes at once go out), the rest is dropped.
    pub fn destroy(&self, handle: u32) {
        if let Some(s) = self.sockets.remove(handle) {
            let _ = s.gone.send(true);
            for t in &s.tasks {
                t.abort();
            }
            self.sink.emit(handle, "close", vec![Val::Bool(false)]);
        }
    }

    pub fn pause(&self, handle: u32) {
        self.sockets.with(handle, |s| s.flow.pause());
    }

    pub fn resume(&self, handle: u32) {
        self.sockets.with(handle, |s| s.flow.resume());
    }

    pub fn set_no_delay(&self, handle: u32, on: bool) {
        if let Some(Some(f)) = self.sockets.with(handle, |s| s.no_delay.clone()) {
            f(on);
        }
    }

    /// Stops a server; connections it accepted while carried that no generation took over (its adoption) close with it.
    pub fn close_server(&self, handle: u32) {
        for c in self.sockets.keys() {
            if self.sockets.with(c, |s| s.owner.load(Ordering::Acquire) == handle) == Some(true) {
                self.discard(c);
            }
        }
        if let Some(s) = self.servers.remove(handle) {
            if let Some(a) = s.accept {
                a.abort();
            }
            if let Some(path) = s.path {
                let _ = std::fs::remove_file(path);
            }
        }
    }

    /// Ends the VM generation: servers stop accepting, and every socket (dialing, connected or just accepted) closes,
    /// except carried servers and the connections they accepted for the next generation, and kept connections, whose
    /// events are held for the generation that takes them back.
    pub fn close_all(&self) {
        let _gate = self.gate.lock().unwrap_or_else(|e| e.into_inner());
        for h in self.servers.keys() {
            if !self.carried(h) {
                self.close_server(h);
            }
        }
        let kept = self.kept_handles();
        for &h in &kept {
            crate::custody::carry(&self.sink, h);
        }
        for h in self.sockets.keys() {
            let pending = self.sockets.with(h, |s| s.owner.load(Ordering::Acquire)).is_some_and(|o| o != 0 && self.carried(o));
            if !pending && !kept.contains(&h) {
                self.discard(h);
            }
        }
        self.inherited.lock().unwrap_or_else(|e| e.into_inner()).retain(|h| self.sockets.with(*h, |_| ()).is_some());
    }
}

/// Resolves `host` like dns.lookup: every address, optionally one family (4 or 6), in the resolver's order.
pub fn lookup(host: String, family: u8, done: Done<Vec<(String, u8)>>) {
    crate::rt::spawn(async move {
        let r = match tokio::net::lookup_host((host.as_str(), 0)).await {
            Ok(addrs) => {
                let list: Vec<(String, u8)> = addrs
                    .map(|a| (a.ip().to_string(), if a.is_ipv4() { 4 } else { 6 }))
                    .filter(|(_, f)| family == 0 || *f == family)
                    .collect();
                if list.is_empty() { Err(not_found(&host)) } else { Ok(list) }
            }
            Err(_) => Err(not_found(&host)),
        };
        done(r);
    });
}

fn not_found(host: &str) -> NodeError {
    let mut e = NodeError::new("ENOTFOUND", format!("getaddrinfo ENOTFOUND {host}"));
    e.syscall = Some("getaddrinfo".into());
    e.errno = Some(-3008);
    e
}

struct BoxStream(Box<dyn Stream>);

impl AsyncRead for BoxStream {
    fn poll_read(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &mut tokio::io::ReadBuf<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut *self.0).poll_read(cx, buf)
    }
}

impl AsyncWrite for BoxStream {
    fn poll_write(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &[u8]) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut *self.0).poll_write(cx, buf)
    }
    fn poll_flush(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut *self.0).poll_flush(cx)
    }
    fn poll_shutdown(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut *self.0).poll_shutdown(cx)
    }
}

impl Stream for BoxStream {
    fn no_delay(&self) -> Option<NoDelay> {
        self.0.no_delay()
    }
    #[cfg(windows)]
    fn pipe_handle(&self) -> Option<isize> {
        self.0.pipe_handle()
    }
}

#[cfg(unix)]
async fn connect_path(path: &str) -> std::io::Result<Box<dyn Stream>> {
    Ok(Box::new(tokio::net::UnixStream::connect(path).await?))
}

#[cfg(windows)]
async fn connect_path(path: &str) -> std::io::Result<Box<dyn Stream>> {
    use tokio::net::windows::named_pipe::ClientOptions;
    if !is_pipe_name(path) {
        let sock = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)?;
        if let Err(e) = sock.connect(&socket2::SockAddr::unix(path)?) {
            // A missing socket file refuses the connection on Windows; Node and Bun report ENOENT.
            return Err(if e.kind() == std::io::ErrorKind::ConnectionRefused && !std::path::Path::new(path).exists() { std::io::Error::from_raw_os_error(2) } else { e });
        }
        return Ok(Box::new(WinUnixStream::adopt(sock)?));
    }
    const ERROR_PIPE_BUSY: i32 = 231;
    let mut tries = 0;
    loop {
        match ClientOptions::new().open(path) {
            Ok(c) => return Ok(Box::new(c)),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && tries < 100 => {
                tries += 1;
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            Err(e) => return Err(e),
        }
    }
}
#[cfg(unix)]
fn bind_path(path: &str) -> Result<tokio::net::UnixListener> {
    tokio::net::UnixListener::bind(path).map_err(|e| {
        let mut err = NodeError::io(&e, "listen", None, None);
        err.message = format!("listen {} {path}", err.code);
        err
    })
}

#[cfg(unix)]
fn accept_path(listener: tokio::net::UnixListener, net: Net, server: u32) -> AbortHandle {
    crate::rt::spawn(async move {
        loop {
            let admit = net.admit_connection(server).await;
            match listener.accept().await {
                Ok((s, _)) => net.accepted(server, s, None, admit),
                Err(e) => {
                    let err = NodeError::io(&e, "accept", None, None);
                    net.sink.emit(server, "error", vec![Val::Str(err.code.clone())]);
                }
            }
        }
    })
    .abort_handle()
}

#[cfg(windows)]
enum WinListener {
    Pipe(String, tokio::net::windows::named_pipe::NamedPipeServer),
    /// The listening AF_UNIX socket, registered as a TcpStream only for accept readiness.
    Unix(tokio::net::TcpStream),
}

#[cfg(windows)]
fn bind_path(path: &str) -> Result<WinListener> {
    let listen_error = |e: std::io::Error| {
        let mut err = NodeError::io(&e, "listen", None, None);
        err.message = format!("listen {} {path}", err.code);
        err
    };
    if !is_pipe_name(path) {
        let bind = || -> std::io::Result<WinListener> {
            use std::os::windows::io::{FromRawSocket, IntoRawSocket};
            let sock = socket2::Socket::new(socket2::Domain::UNIX, socket2::Type::STREAM, None)?;
            sock.bind(&socket2::SockAddr::unix(path)?)?;
            sock.listen(511)?;
            sock.set_nonblocking(true)?;
            // SAFETY: the raw socket is owned by `sock` and moves into the TcpStream.
            let std = unsafe { std::net::TcpStream::from_raw_socket(sock.into_raw_socket()) };
            Ok(WinListener::Unix(tokio::net::TcpStream::from_std(std)?))
        };
        return bind().map_err(listen_error);
    }
    // Another process owning the name refuses the first instance with access denied: Node reports EADDRINUSE.
    let first = tokio::net::windows::named_pipe::ServerOptions::new()
        .first_pipe_instance(true)
        .create(path)
        .map_err(|e| listen_error(if e.raw_os_error() == Some(5) { std::io::Error::from_raw_os_error(10048) } else { e }))?;
    Ok(WinListener::Pipe(path.to_owned(), first))
}

#[cfg(windows)]
fn accept_path(listener: WinListener, net: Net, handle: u32) -> AbortHandle {
    let (path, mut server) = match listener {
        WinListener::Pipe(path, server) => (path, server),
        WinListener::Unix(sock) => return accept_unix(sock, net, handle),
    };
    crate::rt::spawn(async move {
        loop {
            let admit = net.admit_connection(handle).await;
            if let Err(e) = server.connect().await {
                let err = NodeError::io(&e, "accept", None, None);
                net.sink.emit(handle, "error", vec![Val::Str(err.code.clone())]);
                return;
            }
            let next = match tokio::net::windows::named_pipe::ServerOptions::new().create(&path) {
                Ok(n) => n,
                Err(e) => {
                    let err = NodeError::io(&e, "accept", None, None);
                    net.sink.emit(handle, "error", vec![Val::Str(err.code.clone())]);
                    return;
                }
            };
            let connected = std::mem::replace(&mut server, next);
            net.accepted(handle, connected, None, admit);
        }
    })
    .abort_handle()
}

#[cfg(windows)]
fn accept_unix(listener: tokio::net::TcpStream, net: Net, handle: u32) -> AbortHandle {
    use std::os::windows::io::AsRawSocket;
    crate::rt::spawn(async move {
        let raw = listener.as_raw_socket();
        loop {
            let admit = net.admit_connection(handle).await;
            if listener.readable().await.is_err() {
                return;
            }
            let accepted = listener.try_io(tokio::io::Interest::READABLE, || {
                // SAFETY: the listening socket stays open for the whole loop (`listener` owns it).
                let borrowed = unsafe { std::os::windows::io::BorrowedSocket::borrow_raw(raw) };
                socket2::SockRef::from(&borrowed).accept()
            });
            match accepted.and_then(|(s, _)| WinUnixStream::adopt(s)) {
                Ok(s) => net.accepted(handle, s, None, admit),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                Err(e) => {
                    let err = NodeError::io(&e, "accept", None, None);
                    net.sink.emit(handle, "error", vec![Val::Str(err.code.clone())]);
                }
            }
        }
    })
    .abort_handle()
}

#[cfg(unix)]
enum Pipe {
    Read(tokio::net::unix::pipe::Receiver),
    Write(tokio::net::unix::pipe::Sender),
}
#[cfg(unix)]
impl AsyncRead for Pipe {
    fn poll_read(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &mut tokio::io::ReadBuf<'_>) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Pipe::Read(r) => std::pin::Pin::new(r).poll_read(cx, buf),
            Pipe::Write(_) => std::task::Poll::Ready(Ok(())),
        }
    }
}
#[cfg(unix)]
impl AsyncWrite for Pipe {
    fn poll_write(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &[u8]) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Pipe::Write(w) => std::pin::Pin::new(w).poll_write(cx, buf),
            Pipe::Read(_) => std::task::Poll::Ready(Err(std::io::Error::from_raw_os_error(libc::EBADF))),
        }
    }
    fn poll_flush(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Pipe::Write(w) => std::pin::Pin::new(w).poll_flush(cx),
            Pipe::Read(_) => std::task::Poll::Ready(Ok(())),
        }
    }
    fn poll_shutdown(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Pipe::Write(w) => std::pin::Pin::new(w).poll_shutdown(cx),
            Pipe::Read(_) => std::task::Poll::Ready(Ok(())),
        }
    }
}
#[cfg(unix)]
impl Stream for Pipe {}

#[cfg(unix)]
fn adopt_fd(owned: crate::fs::fd::Owned) -> std::io::Result<Box<dyn Stream>> {
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::fs::FileTypeExt;
    let file = std::fs::File::from(owned);
    if file.metadata()?.file_type().is_fifo() {
        // SAFETY: fcntl(F_GETFL) on a descriptor this function owns.
        let mode = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETFL) } & libc::O_ACCMODE;
        return Ok(if mode == libc::O_WRONLY {
            Box::new(Pipe::Write(tokio::net::unix::pipe::Sender::from_file(file)?))
        } else {
            Box::new(Pipe::Read(tokio::net::unix::pipe::Receiver::from_file(file)?))
        });
    }
    let owned = std::os::fd::OwnedFd::from(file);
    let sock = socket2::Socket::from(owned);
    let family = sock.local_addr()?;
    sock.set_nonblocking(true)?;
    // SAFETY: the duplicate is a socket we own.
    let raw = std::os::fd::IntoRawFd::into_raw_fd(sock);
    if family.as_socket().is_some() {
        Ok(Box::new(tokio::net::TcpStream::from_std(unsafe { std::net::TcpStream::from_raw_fd(raw) })?))
    } else {
        Ok(Box::new(tokio::net::UnixStream::from_std(unsafe { std::os::unix::net::UnixStream::from_raw_fd(raw) })?))
    }
}

#[cfg(windows)]
fn adopt_fd(_fd: crate::fs::fd::Owned) -> std::io::Result<Box<dyn Stream>> {
    Err(std::io::Error::other(NodeError::sys("ENOTSUP", "adopt", None, None)))
}

/// What a synchronous request over a local socket or named pipe saw.
pub struct SyncReply {
    pub connected: bool,
    pub reply: Vec<u8>,
    pub closed: bool,
    pub timed_out: bool,
}

/// Connects to a unix socket path or Windows named pipe, writes \`message\` (then half-closes on unix), and reads until EOF or \`until\` appears,
/// within \`timeout\`; blocks the caller. For startup handshakes such as the single-instance lock.
pub fn request_sync(target: &str, message: Vec<u8>, timeout: std::time::Duration, until: Option<Vec<u8>>) -> SyncReply {
    use std::sync::atomic::{AtomicBool, Ordering};
    let connected = Arc::new(AtomicBool::new(false));
    let reply = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (tx, rx) = std::sync::mpsc::channel();
    let (path, c, r) = (target.to_owned(), connected.clone(), reply.clone());
    let task = crate::rt::spawn(async move {
        let Ok(mut s) = connect_path(&path).await else { return };
        c.store(true, Ordering::Release);
        if s.write_all(&message).await.is_err() {
            return;
        }
        #[cfg(unix)]
        let _ = s.shutdown().await;
        let mut buf = vec![0u8; 4096];
        loop {
            match s.read(&mut buf).await {
                Ok(0) | Err(_) => {
                    let _ = tx.send(true);
                    return;
                }
                Ok(n) => {
                    let mut all = r.lock().unwrap_or_else(|e| e.into_inner());
                    all.extend_from_slice(&buf[..n]);
                    if until.as_ref().is_some_and(|u| all.windows(u.len()).any(|w| w == u.as_slice())) {
                        let _ = tx.send(false);
                        return;
                    }
                }
            }
        }
    });
    let outcome = rx.recv_timeout(timeout);
    task.abort();
    let reply = std::mem::take(&mut *reply.lock().unwrap_or_else(|e| e.into_inner()));
    SyncReply { connected: connected.load(Ordering::Acquire), reply, closed: outcome == Ok(true), timed_out: outcome == Err(std::sync::mpsc::RecvTimeoutError::Timeout) }
}