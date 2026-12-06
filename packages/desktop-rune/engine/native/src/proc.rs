//! `proc`: child processes with piped stdio, Node's JSON-lines IPC on fd 3, and spawnSync.

use std::io::{Read, Write};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(unix)]
use tokio::io::AsyncBufReadExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::error::{NodeError, Result};
use crate::events::{Done, Flow, SinkSlot, Val, emit_data};
use crate::handles::Handles;

#[derive(Clone, Debug)]
pub enum StdioSpec {
    Pipe,
    Ignore,
    Inherit,
    Fd(i32),
}

#[derive(Clone, Debug, Default)]
pub struct SpawnOptions {
    pub file: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<Vec<String>>,
    pub stdio: [Option<StdioSpec>; 3],
    pub ipc: bool,
    pub detached: bool,
    pub windows_hide: bool,
    pub windows_verbatim_arguments: bool,
    pub argv0: Option<String>,
}

pub struct SpawnSyncOptions {
    pub spawn: SpawnOptions,
    pub input: Option<Vec<u8>>,
    pub timeout_ms: Option<f64>,
    pub max_buffer: Option<f64>,
    pub kill_signal: Option<String>,
}

pub struct SpawnSyncResult {
    pub pid: u32,
    pub status: Option<i32>,
    pub signal: Option<&'static str>,
    pub stdout: Option<Vec<u8>>,
    pub stderr: Option<Vec<u8>>,
    pub error: Option<NodeError>,
}

enum StdinMsg {
    Write(Vec<u8>, Done<()>),
    Close,
}

struct Child {
    pid: u32,
    stdin: Option<mpsc::UnboundedSender<StdinMsg>>,
    ipc: Option<mpsc::UnboundedSender<String>>,
    exited: Arc<Mutex<bool>>,
    detached: bool,
    flow: Arc<Flow>,
    #[cfg(windows)]
    process: isize,
}

#[derive(Clone, Default)]
pub struct Procs {
    children: Arc<Handles<Child>>,
    pub sink: SinkSlot,
}

fn spawn_error(e: &std::io::Error, syscall: &str, file: &str) -> NodeError {
    let mut err = NodeError::io(e, syscall, Some(file), None);
    err.message = format!("{syscall} {}", err.code);
    err
}

fn stdio(spec: &Option<StdioSpec>) -> std::io::Result<Stdio> {
    Ok(match spec {
        None | Some(StdioSpec::Pipe) => Stdio::piped(),
        Some(StdioSpec::Ignore) => Stdio::null(),
        Some(StdioSpec::Inherit) => Stdio::inherit(),
        Some(StdioSpec::Fd(fd)) => Stdio::from(crate::fs::fd::dup(*fd)?),
    })
}

fn command(o: &SpawnOptions, breakaway: bool) -> std::io::Result<std::process::Command> {
    let mut c = std::process::Command::new(&o.file);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if o.windows_verbatim_arguments {
            for a in &o.args {
                c.raw_arg(a);
            }
        } else {
            c.args(&o.args);
        }
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        let _ = o.windows_hide;
        let breakaway = if breakaway { CREATE_BREAKAWAY_FROM_JOB } else { 0 };
        c.creation_flags(if o.detached { DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | breakaway } else { CREATE_NO_WINDOW });
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let _ = breakaway;
        c.args(&o.args);
        if let Some(a0) = &o.argv0 {
            c.arg0(a0);
        }
        if o.detached {
            // SAFETY: setsid is async-signal-safe, the only call between fork and exec.
            unsafe {
                c.pre_exec(|| if libc::setsid() < 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) });
            }
        }
    }
    if let Some(cwd) = &o.cwd {
        c.current_dir(cwd);
    }
    c.env_clear();
    match &o.env {
        Some(list) => {
            for line in list {
                if let Some((k, v)) = line.split_once('=').filter(|(k, _)| !k.is_empty()) {
                    c.env(k, v);
                } else if let Some(rest) = line.strip_prefix('=')
                    && let Some((k, v)) = rest.split_once('=')
                {
                    c.env(format!("={k}"), v);
                }
            }
        }
        None => {
            c.envs(crate::core::env_pairs());
        }
    }
    c.stdin(stdio(&o.stdio[0])?).stdout(stdio(&o.stdio[1])?).stderr(stdio(&o.stdio[2])?);
    Ok(c)
}

#[cfg(unix)]
fn exit_of(status: std::process::ExitStatus) -> (Option<i32>, Option<&'static str>) {
    use std::os::unix::process::ExitStatusExt;
    (status.code(), status.signal().and_then(crate::core::signal_name))
}

#[cfg(windows)]
fn exit_of(status: std::process::ExitStatus) -> (Option<i32>, Option<&'static str>) {
    (status.code(), None)
}

/// Reads into a fresh buffer each time so a large read reaches JS without a copy; small reads are trimmed so a
/// short line doesn't pin a whole read buffer in the JS heap.
async fn pump(mut from: impl tokio::io::AsyncRead + Unpin, sink: SinkSlot, flow: Arc<Flow>, handle: u32, kind: &'static str) {
    const READ: usize = 64 << 10;
    loop {
        let mut buf = Vec::with_capacity(READ);
        match from.read_buf(&mut buf).await {
            Ok(1..) => {
                if buf.len() < READ / 4 {
                    buf.shrink_to_fit();
                }
                emit_data(&sink, &flow, handle, kind, buf).await;
            }
            _ => break,
        }
    }
}

impl Procs {
    /// Lets go of every child the JS side can no longer reach: output keeps draining so no child blocks on a
    /// full pipe, stdin and IPC close for attached children, and detached ones keep their channels.
    pub fn release_all(&self) {
        for h in self.children.keys() {
            let detached = self.children.with(h, |c| {
                c.flow.resume();
                c.detached
            });
            if detached == Some(false) {
                self.children.remove(h);
            }
        }
    }

    /// Starts a child; its stdio, IPC messages and exit arrive as events on the proc sink.
    pub fn spawn(&self, o: &SpawnOptions) -> Result<(u32, u32)> {
        let syscall = format!("spawn {}", o.file);
        let mut c = command(o, true).map_err(|e| spawn_error(&e, &syscall, &o.file))?;
        let ipc_parent = if o.ipc { Some(ipc::attach(&mut c).map_err(|e| spawn_error(&e, &syscall, &o.file))?) } else { None };
        let _rt = crate::rt::handle().enter();
        let spawned = match tokio::process::Command::from(c).kill_on_drop(false).spawn() {
            Err(e) if cfg!(windows) && o.detached && e.kind() == std::io::ErrorKind::PermissionDenied => {
                tokio::process::Command::from(command(o, false).map_err(|e| spawn_error(&e, &syscall, &o.file))?).kill_on_drop(false).spawn()
            }
            other => other,
        };
        let mut child = spawned.map_err(|e| spawn_error(&e, &syscall, &o.file))?;
        let pid = child.id().unwrap_or(0);
        let exited = Arc::new(Mutex::new(false));
        let stdin = child.stdin.take().map(|mut w| {
            let (tx, mut rx) = mpsc::unbounded_channel::<StdinMsg>();
            crate::rt::spawn(async move {
                while let Some(m) = rx.recv().await {
                    match m {
                        StdinMsg::Write(data, done) => done(w.write_all(&data).await.map_err(|e| NodeError::io(&e, "write", None, None))),
                        StdinMsg::Close => break,
                    }
                }
                let _ = w.shutdown().await;
            });
            tx
        });
        let (ipc_tx, ipc_rx) = match ipc_parent {
            Some(sock) => {
                let (tx, rx) = mpsc::unbounded_channel::<String>();
                (Some(tx), Some((sock, rx)))
            }
            None => (None, None),
        };
        let flow = Arc::new(Flow::default());
        let handle = self.children.insert(Child {
            pid,
            stdin,
            ipc: ipc_tx,
            exited: exited.clone(),
            detached: o.detached,
            flow: flow.clone(),
            #[cfg(windows)]
            process: child.raw_handle().map_or(0, |h| h as isize),
        });
        let sink = self.sink.clone();
        let mut readers = Vec::new();
        if let Some(out) = child.stdout.take() {
            readers.push(crate::rt::spawn(pump(out, sink.clone(), flow.clone(), handle, "stdout")));
        }
        if let Some(err) = child.stderr.take() {
            readers.push(crate::rt::spawn(pump(err, sink.clone(), flow.clone(), handle, "stderr")));
        }
        if let Some((sock, rx)) = ipc_rx {
            readers.push(ipc::run(sock, rx, sink.clone(), handle));
        }
        let children = self.children.clone();
        crate::rt::spawn(async move {
            let status = child.wait().await;
            *exited.lock().unwrap_or_else(|e| e.into_inner()) = true;
            for r in readers {
                let _ = r.await;
            }
            children.remove(handle);
            let (code, signal) = match status {
                Ok(s) => exit_of(s),
                Err(_) => (None, None),
            };
            sink.emit(handle, "exit", vec![code.map_or(Val::Null, |c| Val::Num(c.into())), signal.map_or(Val::Null, Val::from)]);
        });
        Ok((handle, pid))
    }

    pub fn write_stdin(&self, handle: u32, data: Vec<u8>, done: Done<()>) {
        let tx = self.children.with(handle, |c| c.stdin.clone()).flatten();
        match tx {
            Some(tx) => {
                if let Err(mpsc::error::SendError(StdinMsg::Write(_, done))) = tx.send(StdinMsg::Write(data, done)) {
                    done(Err(NodeError::sys("EPIPE", "write", None, None)));
                }
            }
            None => done(Err(NodeError::sys("EPIPE", "write", None, None))),
        }
    }

    pub fn close_stdin(&self, handle: u32) {
        if let Some(Some(tx)) = self.children.with(handle, |c| c.stdin.take()) {
            let _ = tx.send(StdinMsg::Close);
        }
    }

    pub fn send_ipc(&self, handle: u32, json: String) -> Result<()> {
        match self.children.with(handle, |c| c.ipc.clone()).flatten() {
            Some(tx) => tx.send(json).map_err(|_| NodeError::new("ERR_IPC_CHANNEL_CLOSED", "Channel closed")),
            None => Err(NodeError::new("ERR_IPC_CHANNEL_CLOSED", "Channel closed")),
        }
    }

    /// Signals a running child; false once it has exited.
    pub fn kill(&self, handle: u32, signal: crate::core::SignalArg<'_>) -> Result<bool> {
        let sig = crate::core::parse_signal(signal)?;
        let target = self.children.with(handle, |c| {
            #[cfg(windows)]
            let t = (c.pid, c.exited.clone(), c.process);
            #[cfg(unix)]
            let t = (c.pid, c.exited.clone());
            t
        });
        #[cfg(unix)]
        let Some((pid, exited)) = target else { return Ok(false) };
        #[cfg(windows)]
        let Some((pid, exited, process)) = target else { return Ok(false) };
        let exited = exited.lock().unwrap_or_else(|e| e.into_inner());
        if *exited {
            return Ok(false);
        }
        #[cfg(unix)]
        {
            Ok(crate::sys::kill(pid as i32, sig).is_ok())
        }
        #[cfg(windows)]
        {
            let _ = pid;
            if sig == 0 {
                return Ok(true);
            }
            // SAFETY: the handle stays open while `exited` (held) is false: the wait task owns the child until then.
            Ok(unsafe { windows_sys::Win32::System::Threading::TerminateProcess(process as _, 1) } != 0)
        }
    }
}

/// Runs a child to completion on the calling thread (execFileSync, spawnSync).
pub fn spawn_sync(o: SpawnSyncOptions) -> SpawnSyncResult {
    let syscall = format!("spawnSync {}", o.spawn.file);
    let failed = |e: std::io::Error| SpawnSyncResult { pid: 0, status: None, signal: None, stdout: None, stderr: None, error: Some(spawn_error(&e, &syscall, &o.spawn.file)) };
    let mut c = match command(&o.spawn, false) {
        Ok(c) => c,
        Err(e) => return failed(e),
    };
    if o.input.is_some() && matches!(o.spawn.stdio[0], None | Some(StdioSpec::Pipe)) {
        c.stdin(Stdio::piped());
    }
    let mut child = match c.spawn() {
        Ok(c) => c,
        Err(e) => return failed(e),
    };
    let pid = child.id();
    let limit = o.max_buffer.filter(|m| m.is_finite() && *m > 0.0).map(|m| m as usize);
    let overflow = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let input = o.input.clone();
    let writer = child.stdin.take().map(|mut w| {
        std::thread::spawn(move || {
            if let Some(data) = input {
                let _ = w.write_all(&data);
            }
        })
    });
    let read = |pipe: Option<Box<dyn Read + Send>>, overflow: Arc<std::sync::atomic::AtomicBool>| {
        pipe.map(|mut r| {
            std::thread::spawn(move || {
                let mut out = Vec::new();
                let mut buf = [0u8; 64 << 10];
                while let Ok(n @ 1..) = r.read(&mut buf) {
                    out.extend_from_slice(&buf[..n]);
                    if limit.is_some_and(|l| out.len() > l) {
                        out.truncate(limit.unwrap_or(0));
                        overflow.store(true, std::sync::atomic::Ordering::Release);
                        crate::sys::kill_pid(pid, crate::core::signal_number("SIGTERM").unwrap_or(15));
                        break;
                    }
                }
                out
            })
        })
    };
    let out_t = read(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>), overflow.clone());
    let err_t = read(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>), overflow.clone());
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait());
    });
    let mut timed_out = false;
    let status = match o.timeout_ms.filter(|t| *t > 0.0) {
        Some(ms) => match rx.recv_timeout(Duration::from_secs_f64(ms / 1000.0)) {
            Ok(s) => s,
            Err(_) => {
                timed_out = true;
                let sig = o.kill_signal.as_deref().and_then(crate::core::signal_number).unwrap_or(crate::core::signal_number("SIGTERM").unwrap_or(15));
                crate::sys::kill_pid(pid, sig);
                rx.recv().unwrap_or_else(|_| Err(std::io::Error::other("wait failed")))
            }
        },
        None => rx.recv().unwrap_or_else(|_| Err(std::io::Error::other("wait failed"))),
    };
    if let Some(w) = writer {
        let _ = w.join();
    }
    let stdout = out_t.and_then(|t| t.join().ok());
    let stderr = err_t.and_then(|t| t.join().ok());
    let (status, signal) = match status {
        Ok(s) => exit_of(s),
        Err(_) => (None, None),
    };
    let error = if timed_out {
        Some(NodeError::sys("ETIMEDOUT", &syscall, None, None)).map(|mut e| {
            e.message = format!("{syscall} ETIMEDOUT");
            e
        })
    } else if overflow.load(std::sync::atomic::Ordering::Acquire) {
        Some(NodeError::sys("ENOBUFS", &syscall, None, None)).map(|mut e| {
            e.message = format!("{syscall} ENOBUFS");
            e
        })
    } else {
        None
    };
    let stdout = stdout.or_else(|| matches!(o.spawn.stdio[1], None | Some(StdioSpec::Pipe)).then(Vec::new));
    let stderr = stderr.or_else(|| matches!(o.spawn.stdio[2], None | Some(StdioSpec::Pipe)).then(Vec::new));
    SpawnSyncResult { pid, status, signal, stdout, stderr, error }
}

/// Node's IPC channel: a socket on the child's fd 3 named by NODE_CHANNEL_FD, one JSON value per line.
#[cfg(unix)]
mod ipc {
    use std::os::fd::{AsRawFd, OwnedFd};
    use std::os::unix::net::UnixStream;
    use std::os::unix::process::CommandExt;

    use super::*;

    pub fn attach(c: &mut std::process::Command) -> std::io::Result<UnixStream> {
        let (parent, child) = UnixStream::pair()?;
        let child: OwnedFd = child.into();
        let raw = child.as_raw_fd();
        c.env("NODE_CHANNEL_FD", "3").env("NODE_CHANNEL_SERIALIZATION_MODE", "json");
        // SAFETY: only async-signal-safe calls between fork and exec.
        unsafe {
            c.pre_exec(move || {
                let _keep = &child;
                let r = if raw == 3 { libc::fcntl(3, libc::F_SETFD, 0) } else { libc::dup2(raw, 3) };
                if r < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        parent.set_nonblocking(true)?;
        Ok(parent)
    }

    pub fn run(sock: UnixStream, mut outgoing: mpsc::UnboundedReceiver<String>, sink: SinkSlot, handle: u32) -> tokio::task::JoinHandle<()> {
        crate::rt::spawn(async move {
            let Ok(sock) = tokio::net::UnixStream::from_std(sock) else { return };
            let (r, mut w) = sock.into_split();
            crate::rt::spawn(async move {
                while let Some(mut line) = outgoing.recv().await {
                    line.push('\n');
                    if w.write_all(line.as_bytes()).await.is_err() {
                        break;
                    }
                }
            });
            let mut lines = tokio::io::BufReader::new(r).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if !line.is_empty() {
                    sink.emit(handle, "message", vec![Val::Str(line)]);
                }
            }
        })
    }
}

#[cfg(windows)]
mod ipc {
    use super::*;

    pub struct Unsupported;

    pub fn attach(_c: &mut std::process::Command) -> std::io::Result<Unsupported> {
        Err(std::io::Error::other(NodeError::sys("ENOTSUP", "spawn", None, None)))
    }

    pub fn run(_sock: Unsupported, _outgoing: mpsc::UnboundedReceiver<String>, _sink: SinkSlot, _handle: u32) -> tokio::task::JoinHandle<()> {
        crate::rt::spawn(async {})
    }
}