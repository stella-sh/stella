//! Linux and macOS: each spawn leads its own process group; the supervisor tracks the spawn's whole tree
//! (descendants that made their own groups, and orphans reparented to it) and ends it before any respawn.
use super::{Exit, Member, SpawnSpec};
use crate::log;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io;
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::Arc;

pub type Conn = UnixStream;
pub type RawLock = RawFd;

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from)
}
pub fn plain_path(p: PathBuf) -> PathBuf {
    p
}
pub fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    std::fs::rename(from, to)
}
pub fn is_link(p: &Path) -> bool {
    std::fs::symlink_metadata(p).map(|m| m.file_type().is_symlink()).unwrap_or(false)
}
pub fn hide_window(_c: &mut Command) {}
pub fn private_file_ok(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).map(|m| m.permissions().mode() & 0o077 == 0).unwrap_or(false)
}
pub fn write_private(p: &Path, data: &[u8]) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = PathBuf::from(format!("{}.tmp-{}", p.display(), std::process::id()));
    std::fs::write(&tmp, data)?;
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    std::fs::rename(&tmp, p)
}
pub fn set_executable(p: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755));
}
pub fn pid_alive(pid: u32) -> bool {
    pid > 0 && (unsafe { libc::kill(pid as i32, 0) } == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
}

// ---- Instance lock (flock on <root>/launcher.lock; a launcher on trial is handed the parent's) ----
pub struct InstanceLock {
    pub file: File,
}
impl InstanceLock {
    pub fn acquire(path: &Path, adopted: Option<RawFd>) -> Option<InstanceLock> {
        if let Some(fd) = adopted {
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
            return Some(InstanceLock { file: unsafe { File::from_raw_fd(fd) } });
        }
        let file = std::fs::OpenOptions::new().create(true).read(true).write(true).open(path).ok()?;
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return None;
        }
        Some(InstanceLock { file })
    }
    pub fn raw(&self) -> RawFd {
        self.file.as_raw_fd()
    }
}

/// Whether fd is an open descriptor on the same file as path (a trial's handed-over lock).
pub fn fd_is_file(fd: RawFd, path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return false;
    }
    std::fs::metadata(path).map(|m| m.dev() == st.st_dev as u64 && m.ino() == st.st_ino as u64).unwrap_or(false)
}

// ---- The spawn ----
pub struct Child {
    pub pid: u32,
    status: Option<Exit>,
    known: HashSet<u32>,
    listener_stop: Arc<AtomicBool>,
    socket_path: Option<PathBuf>,
    pub output: Option<File>,
}

fn exit_of(status: i32) -> Exit {
    if libc::WIFEXITED(status) { Exit::Code(libc::WEXITSTATUS(status)) } else { Exit::Signal(libc::WTERMSIG(status)) }
}

/// Starts spec in its own process group with the channel on fd 3 (a socketpair, the channel every host
/// version opens first) and listens on the reconnect socket for the life of the spawn: every connection
/// goes to `accepted`.
pub fn spawn(spec: &SpawnSpec, accepted: Sender<Conn>) -> io::Result<(Child, Conn)> {
    let (ours, theirs) = UnixStream::pair()?;
    let child_fd = unsafe { libc::fcntl(theirs.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 10) };
    if child_fd < 0 {
        return Err(io::Error::last_os_error());
    }
    drop(theirs);
    let (out_r, out_w) = {
        let mut fds = [0; 2];
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        unsafe {
            libc::fcntl(fds[0], libc::F_SETFD, libc::FD_CLOEXEC);
            libc::fcntl(fds[1], libc::F_SETFD, libc::FD_CLOEXEC);
        }
        unsafe { (File::from_raw_fd(fds[0]), File::from_raw_fd(fds[1])) }
    };
    // macOS: posix_spawn with responsibility disclaimed, so Stella's permission prompts are Stella's.
    #[cfg(target_os = "macos")]
    let pid = {
        let r = super::spawn_disclaimed(spec, child_fd, out_w.as_raw_fd());
        drop(out_w);
        unsafe { libc::close(child_fd) };
        r?
    };
    #[cfg(not(target_os = "macos"))]
    let pid = {
        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args).current_dir(&spec.cwd).env_clear().envs(spec.env.iter().map(|(k, v)| (k, v)));
        use std::process::Stdio;
        cmd.stdin(Stdio::null()).stdout(Stdio::from(out_w.try_clone()?)).stderr(Stdio::from(out_w));
        unsafe {
            cmd.pre_exec(move || {
                if libc::setpgid(0, 0) != 0 {
                    return Err(io::Error::last_os_error());
                }
                if libc::dup2(child_fd, 3) < 0 {
                    return Err(io::Error::last_os_error());
                }
                let mut none: libc::sigset_t = std::mem::zeroed();
                libc::sigemptyset(&mut none);
                libc::sigprocmask(libc::SIG_SETMASK, &none, std::ptr::null_mut());
                for s in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP, libc::SIGPIPE, libc::SIGCHLD] {
                    libc::signal(s, libc::SIG_DFL);
                }
                Ok(())
            });
        }
        let child = cmd.spawn();
        unsafe { libc::close(child_fd) };
        let child = child?;
        let pid = child.id();
        std::mem::forget(child); // reaped by Child::try_wait / reap_orphans with waitpid
        pid
    };
    let stop = Arc::new(AtomicBool::new(false));
    let mut socket_path = None;
    if !spec.channel_name.is_empty() {
        let path = PathBuf::from(&spec.channel_name);
        let _ = std::fs::remove_file(&path);
        match UnixListener::bind(&path) {
            Ok(l) => {
                let _ = l.set_nonblocking(true);
                let stop2 = stop.clone();
                socket_path = Some(path.clone());
                std::thread::spawn(move || {
                    while !stop2.load(Ordering::Relaxed) {
                        match l.accept() {
                            Ok((s, _)) => {
                                let _ = s.set_nonblocking(false);
                                if accepted.send(s).is_err() {
                                    break;
                                }
                            }
                            Err(e) if e.kind() == io::ErrorKind::WouldBlock => std::thread::sleep(std::time::Duration::from_millis(100)),
                            Err(_) => std::thread::sleep(std::time::Duration::from_millis(250)),
                        }
                    }
                });
            }
            Err(e) => log!("channel: could not listen on {}: {e}; the host has only fd 3", path.display()),
        }
    }
    let mut known = HashSet::new();
    known.insert(pid);
    Ok((Child { pid, status: None, known, listener_stop: stop, socket_path, output: Some(out_r) }, ours))
}

impl Child {
    pub fn try_wait(&mut self) -> Option<Exit> {
        if self.status.is_none() {
            let mut st = 0;
            let r = unsafe { libc::waitpid(self.pid as i32, &mut st, libc::WNOHANG) };
            if r == self.pid as i32 {
                self.status = Some(exit_of(st));
            }
        }
        self.reap_orphans();
        self.status
    }
    /// Orphans of this spawn are reparented to the supervisor (subreaper); their zombies are reaped here.
    fn reap_orphans(&mut self) {
        loop {
            let mut st = 0;
            let r = unsafe { libc::waitpid(-1, &mut st, libc::WNOHANG) };
            if r <= 0 {
                break;
            }
            if r == self.pid as i32 && self.status.is_none() {
                self.status = Some(exit_of(st));
            }
        }
    }
    /// The spawn's live processes: its group, its descendants and its orphans.
    pub fn members(&mut self) -> Vec<Member> {
        let table = super::process_table();
        let me = std::process::id();
        let mut set: HashSet<u32> = HashSet::new();
        for (pid, p) in &table {
            if *pid == me {
                continue;
            }
            if p.pgid == self.pid || self.known.contains(pid) || p.ppid == me {
                set.insert(*pid);
            }
        }
        // descendants of anything in the set
        loop {
            let before = set.len();
            for (pid, p) in &table {
                if *pid != me && set.contains(&p.ppid) {
                    set.insert(*pid);
                }
            }
            if set.len() == before {
                break;
            }
        }
        self.known.extend(set.iter().copied());
        self.known.retain(|p| table.contains_key(p));
        let mut out: Vec<Member> = set.into_iter().filter_map(|pid| table.get(&pid).filter(|p| !p.zombie).map(|p| Member { pid, name: p.name.clone() })).collect();
        out.sort_by_key(|m| m.pid);
        out
    }
    pub fn owns_pid(&mut self, pid: u32) -> bool {
        pid == self.pid || self.members().iter().any(|m| m.pid == pid)
    }
    /// SIGSTOP the whole tree and wait (up to 1 s) until it is stopped: nothing in it can paint, write its
    /// status or answer while the supervisor decides.
    pub fn freeze(&mut self) -> bool {
        let members = self.members();
        unsafe { libc::kill(-(self.pid as i32), libc::SIGSTOP) };
        for m in &members {
            unsafe { libc::kill(m.pid as i32, libc::SIGSTOP) };
        }
        let until = crate::util::monotonic() + 1.0;
        loop {
            let table = super::process_table();
            if members.iter().all(|m| table.get(&m.pid).map(|p| p.stopped || p.zombie).unwrap_or(true)) {
                return true;
            }
            if crate::util::monotonic() > until {
                return false;
            }
            crate::util::sleep_ms(10);
        }
    }
    pub fn thaw(&mut self) {
        unsafe { libc::kill(-(self.pid as i32), libc::SIGCONT) };
        for m in self.members() {
            unsafe { libc::kill(m.pid as i32, libc::SIGCONT) };
        }
    }
    pub fn signal_main(&self, sig: i32) {
        if self.status.is_none() {
            unsafe { libc::kill(self.pid as i32, sig) };
        }
    }
    pub fn kill_main(&self) {
        self.signal_main(libc::SIGKILL);
    }
    pub fn term_main(&self) {
        self.signal_main(libc::SIGTERM);
    }
    /// Before any respawn, or when the supervisor ends the run: SIGTERM everything, 3 s, then SIGKILL every
    /// remaining non-git process and wait until none is left. git only ever gets SIGTERM (up to 5 s, then
    /// left running) so it removes its own lock files.
    pub fn end_tree(&mut self, why: &str) {
        let members = self.members();
        if members.is_empty() {
            return;
        }
        for m in &members {
            log!("containment: {why}: asking {} ({}) to end", m.pid, m.name);
            unsafe {
                libc::kill(m.pid as i32, libc::SIGTERM);
                libc::kill(m.pid as i32, libc::SIGCONT);
            }
        }
        let deadline = crate::util::monotonic() + 3.0;
        while crate::util::monotonic() < deadline {
            self.reap_orphans();
            if self.members().iter().all(|m| m.is_git()) {
                break;
            }
            crate::util::sleep_ms(50);
        }
        let mut rounds = 0;
        loop {
            self.reap_orphans();
            let left: Vec<Member> = self.members().into_iter().filter(|m| !m.is_git()).collect();
            if left.is_empty() {
                break;
            }
            for m in &left {
                if rounds == 0 {
                    log!("containment: {why}: {} ({}) didn't end within 3s; killing it", m.pid, m.name);
                }
                unsafe { libc::kill(m.pid as i32, libc::SIGKILL) };
            }
            rounds += 1;
            if rounds > 200 {
                log!("containment: {} process(es) survive SIGKILL (uninterruptible?); going on", left.len());
                break;
            }
            crate::util::sleep_ms(50);
        }
        let git_deadline = crate::util::monotonic() + 5.0;
        loop {
            self.reap_orphans();
            let git: Vec<Member> = self.members().into_iter().filter(|m| m.is_git()).collect();
            if git.is_empty() {
                break;
            }
            if crate::util::monotonic() > git_deadline {
                log!("containment: {} git process(es) still running 5s after SIGTERM ({}); leaving them so their locks are released by git itself", git.len(), git.iter().map(|m| format!("{} {}", m.pid, m.name)).collect::<Vec<_>>().join(", "));
                break;
            }
            crate::util::sleep_ms(100);
        }
    }
    /// A normal quit with no respawn: nothing is signalled; background work (git) finishes on its own.
    pub fn release(&mut self) {}
    pub fn close_channel(&mut self) {
        self.listener_stop.store(true, Ordering::Relaxed);
        if let Some(p) = self.socket_path.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        self.close_channel();
    }
}

pub fn conn_clone(c: &Conn) -> io::Result<Conn> {
    c.try_clone()
}
pub fn shutdown_conn(c: &Conn) {
    let _ = c.shutdown(std::net::Shutdown::Both);
}

pub struct ProcInfo {
    pub ppid: u32,
    pub pgid: u32,
    pub name: String,
    pub stopped: bool,
    pub zombie: bool,
}
pub type ProcTable = HashMap<u32, ProcInfo>;

static QUIT: AtomicBool = AtomicBool::new(false);
extern "C" fn on_signal(_: i32) {
    QUIT.store(true, Ordering::SeqCst);
}
pub fn install_signal_handlers() {
    unsafe {
        for s in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::signal(s, on_signal as usize);
        }
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
}
pub fn quit_requested() -> bool {
    QUIT.load(Ordering::SeqCst)
}

// ---- Trial descriptors (Linux and macOS speak the same: lock on fd 3, trial channel on fd 4) ----
pub fn take_trial_fds() -> (Option<RawFd>, Option<RawFd>) {
    let get = |n: &str| std::env::var(n).ok().and_then(|v| v.trim().parse::<RawFd>().ok());
    let lock = get("STELLA_LAUNCHER_LOCK_FD").filter(|&f| f > 2);
    let trial = get("STELLA_LAUNCHER_TRIAL_FD").filter(|&f| f > 2);
    std::env::remove_var("STELLA_LAUNCHER_LOCK_FD");
    std::env::remove_var("STELLA_LAUNCHER_TRIAL_FD");
    for fd in [lock, trial].into_iter().flatten() {
        unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    (lock, trial)
}
pub fn write_fd(fd: RawFd, data: &[u8]) -> bool {
    unsafe { libc::write(fd, data.as_ptr() as *const _, data.len()) == data.len() as isize }
}
pub fn close_fd(fd: RawFd) {
    unsafe { libc::close(fd) };
}
/// Blocks until the other end of a pipe or socket is closed (the launcher that started a trial exited).
pub fn wait_peer_gone(fd: RawFd) {
    let mut pfd = libc::pollfd { fd, events: 0, revents: 0 };
    loop {
        let r = unsafe { libc::poll(&mut pfd, 1, -1) };
        if r < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        if pfd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 || r < 0 {
            break;
        }
        // A socket that sent us something: read and drop it (macOS sends "reopen"/"link" lines).
        let mut buf = [0u8; 4096];
        let n = unsafe { libc::read(fd, buf.as_mut_ptr() as *mut _, buf.len()) };
        if n <= 0 {
            break;
        }
        #[cfg(target_os = "macos")]
        super::trial_parent_said(&buf[..n as usize]);
    }
}
// ---- Shared Unix pieces of the trial, hold window and channel naming ----
pub type TrialHandle = RawFd;

pub fn channel_name(run: &Path, me: u32, gen: u64) -> String {
    let p = run.join(format!("start-{me}-{gen}.sock"));
    let s = p.display().to_string();
    // sun_path holds 104 (macOS) / 108 (Linux) bytes; a longer root keeps only fd 3.
    if s.len() < 100 { s } else { String::new() }
}

pub fn wait_for_pid_exit(pid: u32, seconds: f64) {
    let until = crate::util::monotonic() + seconds;
    while pid_alive(pid) && crate::util::monotonic() < until {
        crate::util::sleep_ms(100);
    }
}

/// A launcher started on trial: the parent's lock (fd 3) and trial channel (fd 4).
pub fn trial_adopt(paths: &crate::paths::Paths, _o: &crate::cli::Options) -> (Option<TrialHandle>, Option<RawFd>) {
    #[cfg(target_os = "macos")]
    let installed = super::trial_installed_take();
    let (lock, trial) = take_trial_fds();
    let lock = match lock {
        Some(fd) if fd_is_file(fd, &paths.lock_file()) => Some(fd),
        Some(fd) => {
            log!("launcher: STELLA_LAUNCHER_LOCK_FD {fd} isn't {}; ignored", paths.lock_file().display());
            None
        }
        None => None,
    };
    let trial = if lock.is_some() { trial } else { None };
    #[cfg(target_os = "macos")]
    super::trial_adopted(trial.is_some(), installed, _o);
    (trial, lock)
}

pub fn trial_send_ready(fd: &TrialHandle) -> bool {
    write_fd(*fd, b"ready\n")
}

pub fn trial_wait_parent(fd: TrialHandle) {
    wait_peer_gone(fd);
    close_fd(fd);
}

pub enum TrialEnd {
    Promoted,
    Failed(String, Option<u32>),
}

/// Starts the staged candidate with this launcher's lock on fd 3 and a pipe on fd 4, and waits for
/// "ready\n" (Promoted: this launcher exits and the candidate moves itself into place).
pub fn run_trial(ctx: &mut crate::Ctx, candidate: &Path, show: bool, timeout: f64) -> TrialEnd {
    let Some(lock) = ctx._lock.as_ref().map(|l| l.raw()) else { return TrialEnd::Failed("no lock".into(), None) };
    let mut fds = [0; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return TrialEnd::Failed("pipe".into(), None);
    }
    let (rd, wr) = (fds[0], fds[1]);
    unsafe { libc::fcntl(rd, libc::F_SETFD, libc::FD_CLOEXEC) };
    let lock_dup = unsafe { libc::fcntl(lock, libc::F_DUPFD_CLOEXEC, 10) };
    let wr_dup = unsafe { libc::fcntl(wr, libc::F_DUPFD_CLOEXEC, 10) };
    unsafe { libc::close(wr) };
    let mut cmd = Command::new(super::launcher_executable(candidate));
    cmd.arg("--start");
    if show {
        cmd.arg("--show");
    }
    cmd.args(crate::cli::trial_args(&ctx.opts));
    cmd.env_remove("STELLA_LAUNCHER_LOCK_FD").env("STELLA_LAUNCHER_LOCK_FD", "3").env("STELLA_LAUNCHER_TRIAL_FD", "4");
    super::trial_env(&mut cmd, &ctx.paths);
    crate::quiet::pass_to(&mut cmd);
    for (i, l) in ctx.links.iter().enumerate() {
        cmd.env(format!("{}{i}", crate::cli::OPEN_URL_ENV), l);
    }
    unsafe {
        cmd.pre_exec(move || {
            if libc::dup2(lock_dup, 3) < 0 || libc::dup2(wr_dup, 4) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = cmd.spawn();
    unsafe {
        libc::close(lock_dup);
        libc::close(wr_dup);
    }
    let mut child = match child {
        Ok(c) => c,
        Err(e) => {
            unsafe { libc::close(rd) };
            return TrialEnd::Failed(format!("could not start: {e}"), None);
        }
    };
    let deadline = crate::util::monotonic() + timeout;
    let mut buf = Vec::new();
    loop {
        let mut pfd = libc::pollfd { fd: rd, events: libc::POLLIN, revents: 0 };
        let n = unsafe { libc::poll(&mut pfd, 1, 500) };
        if n > 0 {
            let mut chunk = [0u8; 64];
            let r = unsafe { libc::read(rd, chunk.as_mut_ptr() as *mut _, chunk.len()) };
            if r > 0 {
                buf.extend_from_slice(&chunk[..r as usize]);
                if buf.windows(6).any(|w| w == b"ready\n") {
                    return TrialEnd::Promoted;
                }
                continue;
            }
            if r < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            break;
        }
        if crate::util::monotonic() >= deadline {
            log!("update: the candidate didn't get Stella ready in {}s; stopping it", timeout as i64);
            unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
            break;
        }
    }
    unsafe { libc::close(rd) };
    let pid = child.id();
    let status = child.wait().map(|s| format!("{s}")).unwrap_or_default();
    TrialEnd::Failed(status, Some(pid))
}

#[cfg(not(target_os = "linux"))]
pub fn ask_running_launcher_to_show(paths: &crate::paths::Paths, links: &[String]) {
    if let Ok(mut s) = UnixStream::connect(paths.run_dir().join("launcher.sock")) {
        use std::io::Write;
        let _ = s.write_all(b"show\n");
        for l in links {
            let _ = s.write_all(format!("link {l}\n").as_bytes());
        }
    }
}