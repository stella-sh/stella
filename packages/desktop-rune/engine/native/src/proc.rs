//! `proc`: child processes with piped stdio, Node's JSON-lines IPC on fd 3, and spawnSync.

use std::io::{Read, Write};
use std::process::Stdio;
use std::sync::{Arc, Mutex};

#[cfg(unix)]
use tokio::io::AsyncBufReadExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::error::{NodeError, Result};
use crate::events::{Done, Flow, SinkSlot, Val, emit_data};
use crate::handles::Handles;

#[cfg(windows)]
#[path = "proc_win.rs"]
mod win;

#[derive(Clone, Debug)]
pub enum StdioSpec {
    Pipe,
    Ignore,
    Inherit,
    /// The process's own stdin (0), stdout (1) or stderr (2).
    Std(i32),
    /// A file the VM owns, duplicated for the child.
    File(Arc<crate::fs::fd::Owned>),
    /// Node's IPC channel (descriptor 3 and up only); the child finds it through NODE_CHANNEL_FD.
    Ipc,
}

#[derive(Clone, Debug, Default)]
pub struct SpawnOptions {
    pub file: String,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<Vec<String>>,
    pub stdio: [Option<StdioSpec>; 3],
    /// Descriptors 3 and up: a pipe is a duplex socket (a named pipe on Windows), "ignore" and "inherit" leave the descriptor closed.
    pub extra: Vec<Option<StdioSpec>>,
    pub detached: bool,
    pub windows_hide: bool,
    pub windows_verbatim_arguments: bool,
    pub argv0: Option<String>,
}

impl SpawnOptions {
    pub fn ipc_fd(&self) -> Option<usize> {
        self.extra.iter().position(|s| matches!(s, Some(StdioSpec::Ipc))).map(|i| i + 3)
    }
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
    owned: Arc<Owned>,
    stdin: Option<mpsc::UnboundedSender<StdinMsg>>,
    ipc: Option<mpsc::UnboundedSender<String>>,
    ipc_tasks: Vec<tokio::task::AbortHandle>,
    detached: bool,
    /// stdout, stderr.
    flows: [Arc<Flow>; 2],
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
        #[cfg(windows)]
        Some(StdioSpec::Std(fd)) => Stdio::from(win::std_handle(*fd)?),
        #[cfg(unix)]
        Some(StdioSpec::Std(fd)) => Stdio::from(crate::fs::fd::dup_std(*fd)?),
        Some(StdioSpec::File(owned)) => Stdio::from(owned.try_clone()?),
        Some(StdioSpec::Ipc) => return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput)),
    })
}

fn command(o: &SpawnOptions, breakaway: bool) -> std::io::Result<std::process::Command> {
    // Node and Bun refuse batch files without a shell (CVE-2024-27980): cmd.exe would re-parse their arguments.
    #[cfg(windows)]
    if std::path::Path::new(&o.file).extension().is_some_and(|e| e.eq_ignore_ascii_case("bat") || e.eq_ignore_ascii_case("cmd")) {
        return Err(std::io::Error::from_raw_os_error(87));
    }
    #[cfg(unix)]
    let mut c = match program_on_path(o) {
        Some(found) => {
            let mut c = std::process::Command::new(found);
            if o.argv0.is_none() {
                use std::os::unix::process::CommandExt;
                c.arg0(&o.file);
            }
            c
        }
        None => std::process::Command::new(&o.file),
    };
    #[cfg(windows)]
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

/// A bare program name found on the child's PATH (its own environment's, else ours; relative entries against its cwd),
/// as libuv resolves it. Spawning the resolved path lets std use posix_spawn (vfork): with a bare name and a PATH of the
/// child's own, std falls back to fork + exec, and forking the engine's address space took 8-9 ms on the calling thread.
#[cfg(unix)]
fn program_on_path(o: &SpawnOptions) -> Option<std::path::PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    if o.file.is_empty() || o.file.contains('/') {
        return None;
    }
    let path = match &o.env {
        Some(list) => list.iter().find_map(|l| l.strip_prefix("PATH=")).map(str::to_owned)?,
        None => std::env::var("PATH").ok()?,
    };
    path.split(':').find_map(|dir| {
        let dir = std::path::Path::new(if dir.is_empty() { "." } else { dir });
        let dir = match &o.cwd {
            Some(cwd) if dir.is_relative() => std::path::Path::new(cwd).join(dir),
            _ => dir.to_path_buf(),
        };
        let candidate = dir.join(&o.file);
        let meta = std::fs::metadata(&candidate).ok()?;
        (meta.is_file() && meta.permissions().mode() & 0o111 != 0).then_some(candidate)
    })
}

#[cfg(unix)]
fn exit_of(status: std::process::ExitStatus) -> (Option<i32>, Option<&'static str>) {
    use std::os::unix::process::ExitStatusExt;
    (status.code(), status.signal().and_then(crate::core::signal_name))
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
    sink.emit(handle, "end", vec![Val::from(kind)]);
}

type Exit = (Option<i32>, Option<&'static str>);
type BoxRead = Box<dyn tokio::io::AsyncRead + Unpin + Send>;
type BoxWrite = Box<dyn tokio::io::AsyncWrite + Unpin + Send>;

/// The one owner of a child's identity. Signals and the reap take the same lock and a signal is sent only while the
/// child is unreaped, so its PID (or Windows handle) can't name a recycled process.
pub struct Owned {
    pid: u32,
    reaped: Mutex<bool>,
    #[cfg(windows)]
    process: Arc<std::os::windows::io::OwnedHandle>,
    /// The signal kill() ended the child with: Windows has no signals, so the exit reports it as libuv does.
    #[cfg(windows)]
    killed: std::sync::atomic::AtomicI32,
}

impl Owned {
    #[cfg(unix)]
    fn adopt(child: std::process::Child) -> Owned {
        Owned { pid: child.id(), reaped: Mutex::new(false) }
    }

    #[cfg(windows)]
    fn adopt(child: std::process::Child) -> Owned {
        let pid = child.id();
        Owned::from_handle(pid, Arc::new(std::os::windows::io::OwnedHandle::from(child)))
    }

    #[cfg(windows)]
    fn from_handle(pid: u32, process: Arc<std::os::windows::io::OwnedHandle>) -> Owned {
        Owned { pid, reaped: Mutex::new(false), process, killed: std::sync::atomic::AtomicI32::new(0) }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, bool> {
        self.reaped.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Sends `sig` (0 probes); false once the child is gone.
    pub fn signal(&self, sig: i32) -> std::io::Result<bool> {
        let reaped = self.lock();
        if *reaped {
            return Ok(false);
        }
        #[cfg(unix)]
        {
            // SAFETY: the child is unreaped while the lock is held, so the PID still names it.
            if unsafe { libc::kill(self.pid as i32, sig) } == 0 {
                return Ok(true);
            }
            let e = std::io::Error::last_os_error();
            if e.raw_os_error() == Some(libc::ESRCH) { Ok(false) } else { Err(e) }
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            if sig == 0 {
                return Ok(true);
            }
            // SAFETY: the handle is owned by `self` and open for its whole life.
            let ok = unsafe { windows_sys::Win32::System::Threading::TerminateProcess(self.process.as_raw_handle() as _, 1) } != 0;
            if ok {
                self.killed.store(sig, std::sync::atomic::Ordering::Release);
            }
            Ok(ok)
        }
    }

    /// Collects the exit of a child that has already ended (or blocks until it does), under the signal lock.
    #[cfg(unix)]
    fn reap(&self) -> Exit {
        use std::os::unix::process::ExitStatusExt;
        let mut reaped = self.lock();
        if *reaped {
            return (None, None);
        }
        let mut status = 0;
        let r = loop {
            // SAFETY: waits on our own unreaped child.
            let r = unsafe { libc::waitpid(self.pid as i32, &mut status, 0) };
            if r < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            break r;
        };
        *reaped = true;
        if r != self.pid as i32 {
            return (None, None);
        }
        exit_of(std::process::ExitStatus::from_raw(status))
    }

    /// Blocks until the child ends, then reaps it.
    fn wait_blocking(&self) -> Exit {
        #[cfg(unix)]
        {
            loop {
                // SAFETY: a zeroed siginfo is a valid out-parameter; WNOWAIT leaves the child to `reap`.
                let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
                let r = unsafe { libc::waitid(libc::P_PID, self.pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOWAIT) };
                if r == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
                    break;
                }
            }
            self.reap()
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::System::Threading::{GetExitCodeProcess, INFINITE, WaitForSingleObject};
            let h = self.process.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
            let mut code = 0u32;
            // SAFETY: the handle is owned by `self` and open for its whole life.
            let got = unsafe {
                WaitForSingleObject(h, INFINITE);
                GetExitCodeProcess(h, &mut code) != 0
            };
            *self.lock() = true;
            match crate::core::signal_name(self.killed.load(std::sync::atomic::Ordering::Acquire)) {
                Some(name) => (None, Some(name)),
                None => (got.then_some(code as i32), None),
            }
        }
    }

    /// Waits for the exit without holding a thread where the OS lets the reactor watch the child (Linux pidfd).
    async fn wait(self: Arc<Self>) -> Exit {
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::FromRawFd;
            // SAFETY: pidfd_open on our own unreaped child; a valid result is a fresh descriptor we own.
            let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, self.pid as libc::pid_t, 0) };
            if fd >= 0 {
                let fd = unsafe { std::os::fd::OwnedFd::from_raw_fd(fd as i32) };
                // SAFETY: the AsyncFd owns the pidfd, so it stays open for as long as it is registered.
                if let Ok(watch) = unsafe { tokio::io::unix::AsyncFd::register_with_interest(fd, tokio::io::Interest::READABLE) } {
                    let _ = watch.readable().await;
                    return self.reap();
                }
            }
        }
        let me = self.clone();
        tokio::task::spawn_blocking(move || me.wait_blocking()).await.unwrap_or((None, None))
    }
}

/// A child just started, before it is tracked.
struct Started {
    owned: Arc<Owned>,
    stdin: Option<BoxWrite>,
    stdout: Option<BoxRead>,
    stderr: Option<BoxRead>,
    ipc: Option<ipc::Sock>,
    /// The parent ends of the extra pipes, by descriptor from 3.
    extra: Vec<Option<ExtraPipe>>,
    detached: bool,
}

#[cfg(unix)]
pub type ExtraPipe = std::os::unix::net::UnixStream;
#[cfg(windows)]
pub type ExtraPipe = tokio::net::windows::named_pipe::NamedPipeServer;

/// Puts the extra descriptors in place for `c`: the child ends of new socket pairs (pipes and the IPC channel), duplicates
/// of the given files, nothing for "ignore". Returns the parent ends of the IPC channel and of each pipe.
#[cfg(unix)]
fn attach_extra(c: &mut std::process::Command, o: &SpawnOptions) -> std::io::Result<(Option<ipc::Sock>, Vec<Option<ExtraPipe>>)> {
    use std::os::fd::{AsRawFd, OwnedFd};
    use std::os::unix::net::UnixStream;
    use std::os::unix::process::CommandExt;
    let mut ipc = None;
    let mut parents = Vec::with_capacity(o.extra.len());
    let mut sources: Vec<(OwnedFd, i32)> = Vec::new();
    for (i, spec) in o.extra.iter().enumerate() {
        let target = i32::try_from(i + 3).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        let (parent, source): (Option<ExtraPipe>, Option<OwnedFd>) = match spec {
            Some(StdioSpec::Pipe) => {
                let (parent, child) = UnixStream::pair()?;
                parent.set_nonblocking(true)?;
                (Some(parent), Some(child.into()))
            }
            Some(StdioSpec::Ipc) => {
                let (parent, child) = UnixStream::pair()?;
                parent.set_nonblocking(true)?;
                ipc = Some(parent);
                (None, Some(child.into()))
            }
            Some(StdioSpec::Std(fd)) => (None, Some(crate::fs::fd::dup_std(*fd)?)),
            Some(StdioSpec::File(owned)) => (None, Some(owned.try_clone()?)),
            None | Some(StdioSpec::Ignore) | Some(StdioSpec::Inherit) => (None, None),
        };
        parents.push(parent);
        if let Some(s) = source {
            sources.push((s, target));
        }
    }
    if let Some(fd) = o.ipc_fd() {
        c.env("NODE_CHANNEL_FD", fd.to_string()).env("NODE_CHANNEL_SERIALIZATION_MODE", "json");
    }
    if !sources.is_empty() {
        let base = i32::try_from(3 + o.extra.len()).unwrap_or(i32::MAX);
        let mut moved = vec![-1i32; sources.len()];
        // SAFETY: only fcntl and dup2 (async-signal-safe) run between fork and exec, on descriptors `sources` keeps open;
        // `moved` is allocated before the fork. Every source first moves above the highest target so no dup2 overwrites
        // a source still to be placed; the moved copies are close-on-exec, the placed targets are not.
        unsafe {
            c.pre_exec(move || {
                for (k, (src, _)) in sources.iter().enumerate() {
                    let fd = libc::fcntl(src.as_raw_fd(), libc::F_DUPFD_CLOEXEC, base);
                    if fd < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    moved[k] = fd;
                }
                for (k, (_, target)) in sources.iter().enumerate() {
                    if libc::dup2(moved[k], *target) < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }
    }
    Ok((ipc, parents))
}

fn start(o: &SpawnOptions) -> std::io::Result<Started> {
    #[cfg(windows)]
    if !o.extra.is_empty() {
        let s = win::spawn(o, true)?;
        return Ok(Started {
            owned: Arc::new(Owned::from_handle(s.pid, s.process)),
            stdin: s.stdin.map(|p| Box::new(p) as BoxWrite),
            stdout: s.stdout.map(|p| Box::new(p) as BoxRead),
            stderr: s.stderr.map(|p| Box::new(p) as BoxRead),
            ipc: s.ipc,
            extra: s.extra,
            detached: o.detached,
        });
    }
    #[cfg(unix)]
    let (mut c, ipc_parent, extra) = {
        let mut c = command(o, true)?;
        let (ipc, extra) = attach_extra(&mut c, o)?;
        (c, ipc, extra)
    };
    #[cfg(windows)]
    let (mut c, ipc_parent, extra): (_, Option<ipc::Sock>, Vec<Option<ExtraPipe>>) = (command(o, true)?, None, Vec::new());
    let mut child = match c.spawn() {
        Err(e) if cfg!(windows) && o.detached && e.kind() == std::io::ErrorKind::PermissionDenied => command(o, false)?.spawn()?,
        other => other?,
    };
    let stdin = child.stdin.take().map(tokio::process::ChildStdin::from_std).transpose()?;
    let stdout = child.stdout.take().map(tokio::process::ChildStdout::from_std).transpose()?;
    let stderr = child.stderr.take().map(tokio::process::ChildStderr::from_std).transpose()?;
    Ok(Started {
        owned: Arc::new(Owned::adopt(child)),
        stdin: stdin.map(|p| Box::new(p) as BoxWrite),
        stdout: stdout.map(|p| Box::new(p) as BoxRead),
        stderr: stderr.map(|p| Box::new(p) as BoxRead),
        ipc: ipc_parent,
        extra,
        detached: o.detached,
    })
}

impl Procs {
    /// Children not yet reaped.
    pub fn live(&self) -> usize {
        self.children.len()
    }

    /// Lets go of every child the JS side can no longer reach: output keeps draining so no child blocks on a
    /// full pipe, stdin and IPC close for attached children, and detached ones keep their channels.
    pub fn release_all(&self) {
        for h in self.children.keys() {
            let detached = self.children.with(h, |c| {
                for f in &c.flows {
                    f.resume();
                }
                c.detached
            });
            if detached == Some(false)
                && let Some(c) = self.children.remove(h)
            {
                for t in c.ipc_tasks {
                    t.abort();
                }
            }
        }
    }

    /// Starts a child. Its stdio data and EOF, IPC messages and disconnect, exit (as soon as the child dies) and
    /// close (once its stdio and IPC have also ended) arrive as events on the proc sink.
    /// Also returns the parent ends of the extra pipes (descriptor 3 and up), for the caller to adopt as sockets.
    pub fn spawn(&self, o: &SpawnOptions) -> Result<(u32, u32, Vec<Option<ExtraPipe>>)> {
        let syscall = format!("spawn {}", o.file);
        let _rt = crate::rt::handle().enter();
        let mut started = start(o).map_err(|e| spawn_error(&e, &syscall, &o.file))?;
        let extra = std::mem::take(&mut started.extra);
        let (handle, pid) = self.track(started);
        Ok((handle, pid, extra))
    }

    fn track(&self, started: Started) -> (u32, u32) {
        let Started { owned, stdin, stdout, stderr, ipc: ipc_parent, extra: _, detached } = started;
        let pid = owned.pid;
        let stdin = stdin.map(|mut w| {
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
        let flows = [Arc::new(Flow::default()), Arc::new(Flow::default())];
        let handle = self.children.insert(Child { owned: owned.clone(), stdin, ipc: ipc_tx, ipc_tasks: Vec::new(), detached, flows: flows.clone() });
        let sink = self.sink.clone();
        let mut readers = Vec::new();
        if let Some(out) = stdout {
            readers.push(crate::rt::spawn(pump(out, sink.clone(), flows[0].clone(), handle, "stdout")));
        }
        if let Some(err) = stderr {
            readers.push(crate::rt::spawn(pump(err, sink.clone(), flows[1].clone(), handle, "stderr")));
        }
        if let Some((sock, rx)) = ipc_rx {
            let (reader, writer) = ipc::run(sock, rx, sink.clone(), handle);
            self.children.with(handle, |c| c.ipc_tasks = vec![reader.abort_handle(), writer]);
            readers.push(reader);
        }
        let children = self.children.clone();
        crate::rt::spawn(async move {
            let (code, signal) = owned.wait().await;
            sink.emit(handle, "exit", vec![code.map_or(Val::Null, |c| Val::Num(c.into())), signal.map_or(Val::Null, Val::from)]);
            for r in readers {
                let _ = r.await;
            }
            children.remove(handle);
            sink.emit(handle, "close", vec![]);
        });
        (handle, pid)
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

    /// Stops reading the child's stdout (fd 1) or stderr (fd 2) until `resume`: the child blocks on a full pipe.
    pub fn pause(&self, handle: u32, fd: u32) {
        self.children.with(handle, |c| c.flows.get(fd.wrapping_sub(1) as usize).map(|f| f.pause()));
    }

    pub fn resume(&self, handle: u32, fd: u32) {
        self.children.with(handle, |c| c.flows.get(fd.wrapping_sub(1) as usize).map(|f| f.resume()));
    }

    pub fn send_ipc(&self, handle: u32, json: String) -> Result<()> {
        match self.children.with(handle, |c| c.ipc.clone()).flatten() {
            Some(tx) => tx.send(json).map_err(|_| NodeError::new("ERR_IPC_CHANNEL_CLOSED", "Channel closed")),
            None => Err(NodeError::new("ERR_IPC_CHANNEL_CLOSED", "Channel closed")),
        }
    }

    /// Closes the IPC channel (the child sees it end); idempotent.
    pub fn disconnect(&self, handle: u32) {
        self.children.with(handle, |c| {
            c.ipc = None;
            for t in c.ipc_tasks.drain(..) {
                t.abort();
            }
        });
    }

    /// Signals a running child; false once it has exited.
    pub fn kill(&self, handle: u32, signal: crate::core::SignalArg<'_>) -> Result<bool> {
        let sig = crate::core::parse_signal(signal)?;
        let Some(owned) = self.children.with(handle, |c| c.owned.clone()) else { return Ok(false) };
        owned.signal(sig).map_err(|e| NodeError::io(&e, "kill", None, None))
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
    let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    let owned = Arc::new(Owned::adopt(child));
    let limit = o.max_buffer.filter(|m| m.is_finite() && *m > 0.0).map(|m| m as usize);
    let overflow = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let term = crate::core::signal_number("SIGTERM").unwrap_or(15);
    let input = o.input.clone();
    let writer = stdin.map(|mut w| {
        std::thread::spawn(move || {
            if let Some(data) = input {
                let _ = w.write_all(&data);
            }
        })
    });
    let read = |pipe: Option<Box<dyn Read + Send>>| {
        pipe.map(|mut r| {
            let (overflow, owned) = (overflow.clone(), owned.clone());
            std::thread::spawn(move || {
                let mut out = Vec::new();
                let mut buf = [0u8; 64 << 10];
                while let Ok(n @ 1..) = r.read(&mut buf) {
                    out.extend_from_slice(&buf[..n]);
                    if limit.is_some_and(|l| out.len() > l) {
                        overflow.store(true, std::sync::atomic::Ordering::Release);
                        let _ = owned.signal(term);
                        break;
                    }
                }
                out
            })
        })
    };
    let out_t = read(stdout.map(|p| Box::new(p) as Box<dyn Read + Send>));
    let err_t = read(stderr.map(|p| Box::new(p) as Box<dyn Read + Send>));
    let (tx, rx) = std::sync::mpsc::channel();
    {
        let owned = owned.clone();
        std::thread::spawn(move || {
            let _ = tx.send(owned.wait_blocking());
        });
    }
    let mut timed_out = false;
    let kill_sig = o.kill_signal.as_deref().and_then(crate::core::signal_number).unwrap_or(term);
    let (status, signal) = match o.timeout_ms.filter(|t| *t > 0.0) {
        Some(ms) => match rx.recv_timeout(stella_jsvm::duration_from_ms(ms)) {
            Ok(s) => s,
            Err(_) => {
                timed_out = owned.signal(kill_sig).unwrap_or(false);
                rx.recv().unwrap_or((None, None))
            }
        },
        None => rx.recv().unwrap_or((None, None)),
    };
    if let Some(w) = writer {
        let _ = w.join();
    }
    let stdout = out_t.and_then(|t| t.join().ok());
    let stderr = err_t.and_then(|t| t.join().ok());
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
/// Node's IPC channel: a socket on the child's descriptor named by NODE_CHANNEL_FD, one JSON value per line.
#[cfg(unix)]
mod ipc {
    use std::os::unix::net::UnixStream;

    use super::*;

    pub type Sock = UnixStream;

    /// The reader (it ends with the channel, emitting "disconnect") and the writer; aborting both closes the channel.
    pub fn run(sock: UnixStream, mut outgoing: mpsc::UnboundedReceiver<String>, sink: SinkSlot, handle: u32) -> (tokio::task::JoinHandle<()>, tokio::task::AbortHandle) {
        let sock = tokio::net::UnixStream::from_std(sock).map(|s| s.into_split());
        let (r, mut w) = match sock {
            Ok(halves) => (Some(halves.0), Some(halves.1)),
            Err(_) => (None, None),
        };
        let writer = crate::rt::spawn(async move {
            let Some(w) = w.as_mut() else { return };
            while let Some(mut line) = outgoing.recv().await {
                line.push('\n');
                if w.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
            }
        });
        let reader = crate::rt::spawn(async move {
            if let Some(r) = r {
                let mut lines = tokio::io::BufReader::new(r).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if !line.is_empty() {
                        sink.emit(handle, "message", vec![Val::Str(line)]);
                    }
                }
            }
            sink.emit(handle, "disconnect", vec![]);
        });
        (reader, writer.abort_handle())
    }
}

#[cfg(windows)]
mod ipc {
    use super::*;

    pub type Sock = tokio::net::windows::named_pipe::NamedPipeServer;

    /// libuv frames every IPC write on Windows: flags, reserved, data length, reserved (u32 LE each), then any
    /// transferred-socket info, then the data. Node and Bun children speak this; the JSON lines ride in the data.
    const HAS_DATA: u32 = 0x01;
    const HAS_SOCKET_XFER: u32 = 0x02;
    const VALID_FLAGS: u32 = 0x07;
    /// sizeof(uv__ipc_socket_xfer_info_t): a WSAPROTOCOL_INFOW and a u32.
    const SOCKET_XFER_INFO: usize = 632;

    /// The reader (it ends with the channel, emitting "disconnect") and the writer; aborting both closes the channel.
    pub fn run(sock: Sock, mut outgoing: mpsc::UnboundedReceiver<String>, sink: SinkSlot, handle: u32) -> (tokio::task::JoinHandle<()>, tokio::task::AbortHandle) {
        let (mut r, mut w) = tokio::io::split(sock);
        let writer = crate::rt::spawn(async move {
                while let Some(mut line) = outgoing.recv().await {
                    line.push('\n');
                    let mut frame = Vec::with_capacity(16 + line.len());
                    for v in [HAS_DATA, 0, line.len() as u32, 0] {
                        frame.extend(v.to_le_bytes());
                    }
                    frame.extend(line.as_bytes());
                    if w.write_all(&frame).await.is_err() {
                        break;
                    }
                }
        });
        let reader = crate::rt::spawn(async move {
            let mut pending = Vec::new();
            let mut header = [0u8; 16];
            loop {
                if r.read_exact(&mut header).await.is_err() {
                    break;
                }
                let word = |i: usize| u32::from_le_bytes([header[i], header[i + 1], header[i + 2], header[i + 3]]);
                let (flags, len) = (word(0), word(8) as usize);
                if flags & !VALID_FLAGS != 0 || word(12) != 0 {
                    break;
                }
                if flags & HAS_SOCKET_XFER != 0 {
                    let mut skip = vec![0u8; SOCKET_XFER_INFO];
                    if r.read_exact(&mut skip).await.is_err() {
                        break;
                    }
                }
                if flags & HAS_DATA == 0 || len == 0 {
                    continue;
                }
                let start = pending.len();
                pending.resize(start + len, 0);
                if r.read_exact(&mut pending[start..]).await.is_err() {
                    break;
                }
                while let Some(nl) = pending.iter().position(|&b| b == b'\n') {
                    let line: Vec<u8> = pending.drain(..=nl).collect();
                    let text = String::from_utf8_lossy(&line[..nl]).trim_end_matches('\r').to_owned();
                    if !text.is_empty() {
                        sink.emit(handle, "message", vec![Val::Str(text)]);
                    }
                }
            }
            sink.emit(handle, "disconnect", vec![]);
        });
        (reader, writer.abort_handle())
    }
}