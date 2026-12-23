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
pub fn held_elsewhere(_e: &io::Error) -> bool {
    false
}
pub fn is_link(p: &Path) -> bool {
    std::fs::symlink_metadata(p).map(|m| m.file_type().is_symlink()).unwrap_or(false)
}
pub fn hide_window(_c: &mut Command) {}

#[cfg(target_os = "linux")]
mod own_args {
    use std::ffi::{c_char, c_int};
    use std::sync::atomic::{AtomicI32, AtomicPtr, Ordering};
    static ARGC: AtomicI32 = AtomicI32::new(0);
    static ARGV: AtomicPtr<*mut c_char> = AtomicPtr::new(std::ptr::null_mut());
    // glibc hands main's arguments to every initialiser; std keeps them to itself.
    #[used]
    #[link_section = ".init_array"]
    static KEEP: extern "C" fn(c_int, *mut *mut c_char, *mut *mut c_char) = keep;
    extern "C" fn keep(argc: c_int, argv: *mut *mut c_char, _env: *mut *mut c_char) {
        ARGC.store(argc, Ordering::Relaxed);
        ARGV.store(argv, Ordering::Relaxed);
    }
    pub fn get() -> (c_int, *mut *mut c_char) {
        (ARGC.load(Ordering::Relaxed), ARGV.load(Ordering::Relaxed))
    }
}
#[cfg(target_os = "macos")]
mod own_args {
    use std::ffi::{c_char, c_int};
    extern "C" {
        fn _NSGetArgc() -> *mut c_int;
        fn _NSGetArgv() -> *mut *mut *mut c_char;
    }
    pub fn get() -> (c_int, *mut *mut c_char) {
        unsafe { (*_NSGetArgc(), *_NSGetArgv()) }
    }
}

/// Blanks a variable's value where this process was given it; taking the variable out of the environment leaves it
/// there.
pub fn blank_env(name: &str) {
    let Ok(name) = std::ffi::CString::new(name) else { return };
    unsafe {
        let value = libc::getenv(name.as_ptr());
        if !value.is_null() {
            std::ptr::write_bytes(value, 0, libc::strlen(value));
        }
    }
}

/// Blanks the stella: arguments in this process's own command line, as the C launcher did. What follows a link that
/// comes first may be the rest of it, cut at a space, so it goes too. Read the arguments first.
pub fn wipe_link_args() {
    let (argc, argv) = own_args::get();
    if argv.is_null() {
        return;
    }
    let mut first = false;
    for i in 1..argc.max(1) as usize {
        unsafe {
            let arg = *argv.add(i);
            if arg.is_null() {
                break;
            }
            let link = libc::strncasecmp(arg.add(libc::strspn(arg, c" \t\r\n".as_ptr())), c"stella:".as_ptr(), 7) == 0;
            first |= link && i == 1;
            if link || first {
                std::ptr::write_bytes(arg, 0, libc::strlen(arg));
            }
        }
    }
}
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
                if libc::setsid() < 0 {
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
    if let Some(p) = super::process_table().get(&pid) {
        session_remember(pid, p.start);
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
        set.extend(session_leftovers(&table));
        set.extend(kept_alive(&table));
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
    /// Whether the supervisor may signal m: the engine itself, git (only ever asked to end), or one of Stella's
    /// own programs (is_own_exe). Anything else in the tree (an app Stella opened for the person in the engine's
    /// session, a program a person's agent started) is never stopped, asked to end or killed.
    fn ours(main: u32, m: &Member) -> bool {
        m.pid == main || m.is_git() || super::is_own_exe(m.pid)
    }
    /// The tree's members the supervisor may signal; the others are logged once per sweep (logged).
    fn own_members(&mut self, logged: Option<&mut HashSet<u32>>) -> Vec<Member> {
        let main = self.pid;
        let members = self.members();
        let (own, others): (Vec<Member>, Vec<Member>) = members.into_iter().partition(|m| Self::ours(main, m));
        if let Some(logged) = logged {
            for m in &others {
                super::note_left(logged, m, "session");
            }
        }
        own
    }
    /// SIGSTOP the engine and each of Stella's own processes in its tree, and wait (up to 1 s) until they are
    /// stopped: nothing of Stella's can paint, write its status or answer while the supervisor decides. Each is
    /// stopped by pid, never the engine's whole group, which can hold an app Stella opened for the person.
    pub fn freeze(&mut self) -> bool {
        let members = self.own_members(None);
        if self.status.is_none() {
            unsafe { libc::kill(self.pid as i32, libc::SIGSTOP) };
        }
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
        if self.status.is_none() {
            unsafe { libc::kill(self.pid as i32, libc::SIGCONT) };
        }
        for m in self.own_members(None) {
            unsafe { libc::kill(m.pid as i32, libc::SIGCONT) };
        }
    }    pub fn signal_main(&self, sig: i32) {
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
    /// Before any respawn, or when the supervisor ends the run: SIGTERM each of Stella's own processes in the
    /// tree, 3 s, then SIGKILL every remaining non-git one and wait until none is left. git only ever gets SIGTERM
    /// (up to 5 s, then left running) so it removes its own lock files. Whatever else is in the tree isn't
    /// Stella's (an app it opened for the person, what a person's agent started): it is logged and left running,
    /// and neither signalled nor waited for.
    pub fn end_tree(&mut self, why: &str) {
        let mut logged: HashSet<u32> = HashSet::new();
        let members = self.own_members(Some(&mut logged));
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
            if self.own_members(Some(&mut logged)).iter().all(|m| m.is_git()) {
                break;
            }
            crate::util::sleep_ms(50);
        }
        let mut rounds = 0;
        loop {
            self.reap_orphans();
            let left: Vec<Member> = self.own_members(Some(&mut logged)).into_iter().filter(|m| !m.is_git()).collect();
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
            let git: Vec<Member> = self.own_members(Some(&mut logged)).into_iter().filter(|m| m.is_git()).collect();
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
    /// A clean relaunch: what the run leaves (the runtime worker, in a session of its own) is remembered by
    /// pid and start time, so the next start's members include it wherever it was reparented.
    pub fn keep_for_next(&mut self) {
        let table = super::process_table();
        let members = self.members();
        let mut k = KEPT.lock().unwrap();
        for m in members {
            // Only git and Stella's own programs are followed into the next start: a session whose only member left
            // is an app Stella opened for the person is forgotten instead of kept forever.
            if m.pid == self.pid || !(m.is_git() || super::is_own_exe(m.pid)) {
                continue;
            }
            if let Some(p) = table.get(&m.pid) {
                if !k.iter().any(|&(pid, _)| pid == m.pid) {
                    k.push((m.pid, p.start));
                }
            }
        }
    }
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
    /// Session id and start time (Linux: clock ticks after boot; macOS: microseconds since the epoch).
    pub sid: u32,
    pub start: u64,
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
/// Only Windows has an uninstall of its own.
pub fn being_uninstalled(_paths: &crate::paths::Paths) -> bool {
    false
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
/// POLLIN, not just POLLHUP: macOS reports a UNIX socket whose peer closed only as readable (read returns 0),
/// never as POLLHUP, so a Swift launcher's trial socket would otherwise never be seen to close.
pub fn wait_peer_gone(fd: RawFd) {
    let mut pfd = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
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

pub struct ChannelDir(PathBuf);
impl Drop for ChannelDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir(&self.0);
    }
}

pub fn channel_name(run: &Path, me: u32, gen: u64) -> (String, Option<ChannelDir>) {
    let name = format!("start-{me}-{gen}.sock");
    let s = run.join(&name).display().to_string();
    // sun_path holds 104 (macOS) / 108 (Linux) bytes. A replacement host has no inherited fd 3.
    if s.len() < 100 { return (s, None); }
    use std::os::unix::fs::DirBuilderExt;
    let mut random = [0u8; 16];
    if getrandom::getrandom(&mut random).is_ok() {
        let dir = Path::new("/tmp").join(format!("stella-{}", crate::util::hex(&random)));
        if std::fs::DirBuilder::new().mode(0o700).create(&dir).is_ok() {
            return (dir.join(name).display().to_string(), Some(ChannelDir(dir)));
        }
    }
    (String::new(), None)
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
    for (name, value) in [(EARLIER_SESSIONS_ENV, sessions_env()), (EARLIER_PROCESSES_ENV, kept_env())] {
        if !value.is_empty() {
            cmd.env(name, value);
        }
    }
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

// ---- Stella opened again: the running launcher's socket (the C launcher's protocol, so either answers) ----
// Linux and macOS. On macOS a normal second open arrives as an Apple Event instead; this catches a second
// launcher process (open -n, a script), whose stella:// links would otherwise be dropped.

/// In the runtime dir, named for the install root (a root's own path can be longer than a socket path may be).
fn reopen_socket(paths: &crate::paths::Paths) -> std::path::PathBuf {
    match std::env::var("XDG_RUNTIME_DIR") {
        Ok(r) if !r.is_empty() => {
            let h = crate::util::hex(&<sha2::Sha256 as sha2::Digest>::digest(paths.root.display().to_string().as_bytes()));
            std::path::Path::new(&r).join(format!("stella-launcher-{}.sock", &h[..16]))
        }
        _ => paths.root.join("launcher.sock"),
    }
}

/// The listener's answer to an ask it took; any other means this launcher is exiting.
const REOPEN_TAKEN: u8 = b'k';

/// Listens for another launch of Stella ('f': bring it forward, then its activation token and stella:// links,
/// one per line; 'w': show the window) and hands each ask to crate::reopen.
pub fn listen_reopen(paths: &crate::paths::Paths) {
    use std::io::Read;
    use std::os::unix::net::UnixListener;
    let path = reopen_socket(paths);
    if path.as_os_str().len() >= if cfg!(target_os = "macos") { 104 } else { 108 } {
        log!("ui: could not listen on {} (the path is too long)", path.display());
        return;
    }
    let _ = std::fs::remove_file(&path);
    let listener = match UnixListener::bind(&path) {
        Ok(l) => l,
        Err(e) => {
            log!("ui: could not listen on {}: {e}", path.display());
            return;
        }
    };
    std::thread::spawn(move || {
        for conn in listener.incoming().flatten() {
            let _ = conn.set_read_timeout(Some(std::time::Duration::from_millis(1000)));
            let mut buf = Vec::new();
            let mut conn = conn;
            let mut chunk = [0u8; 4096];
            while buf.len() < 64 * 1024 {
                match conn.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                }
            }
            let Some((&ask, rest)) = buf.split_first() else { continue };
            let text = String::from_utf8_lossy(rest);
            let mut lines = text.split('\n');
            let (token, links) = if ask == b'f' {
                let token = lines.next().map(str::to_string).filter(|t| crate::reopen::valid_token(t));
                (token, lines.filter(|l| !l.is_empty()).take(crate::reopen::LINK_LIMIT).map(str::to_string).collect())
            } else {
                (None, vec![])
            };
            let taken = crate::reopen::ask(ask == b'f', token, links);
            let _ = std::io::Write::write_all(&mut conn, &[if taken { REOPEN_TAKEN } else { b'n' }]);
        }
    });
}

/// Asks the launcher that holds the lock to bring Stella forward, with this launch's activation token (Wayland gives
/// the focus only to the process the user started) and its stella:// links. The lock, when that launcher was exiting
/// and this one is to start Stella itself.
pub fn ask_running_launcher(paths: &crate::paths::Paths, links: &[String]) -> Option<InstanceLock> {
    use std::io::{Read, Write};
    use std::os::unix::net::UnixStream;
    let path = reopen_socket(paths);
    let token = std::env::var("XDG_ACTIVATION_TOKEN").ok().filter(|t| !t.is_empty()).or_else(|| std::env::var("DESKTOP_STARTUP_ID").ok()).filter(|t| crate::reopen::valid_token(t));
    let mut msg = String::from("f");
    msg.push_str(token.as_deref().unwrap_or(""));
    msg.push('\n');
    for l in links {
        msg.push_str(l);
        msg.push('\n');
    }
    let mut deadline = crate::util::monotonic() + 5.0;
    let mut asked = false;
    let mut ask_at = 0.0;
    loop {
        if !asked && crate::util::monotonic() >= ask_at {
            if let Ok(mut s) = UnixStream::connect(&path) {
                let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(5)));
                let mut answer = [0u8; 1];
                let sent = s.write_all(msg.as_bytes()).is_ok() && s.shutdown(std::net::Shutdown::Write).is_ok();
                let answered = sent && matches!(s.read(&mut answer), Ok(1));
                if answered && answer[0] == REOPEN_TAKEN {
                    if !links.is_empty() {
                        log!("launcher: handed {} stella:// link{} to the running launcher", links.len(), if links.len() == 1 { "" } else { "s" });
                    }
                    log!("launcher: asked the running launcher to bring Stella forward");
                    return None;
                }
                if answered {
                    // It is going: this launch waits until it has gone, or another launcher took its place.
                    ask_at = crate::util::monotonic() + 1.0;
                    deadline = deadline.max(crate::util::monotonic() + crate::reopen::GONE_SECONDS);
                }
                if sent && !answered {
                    // A launcher from before the answer took it, or it exited just now: its lock tells.
                    asked = true;
                    deadline = crate::util::monotonic() + 1.0;
                }
            }
        }
        if let Some(lock) = InstanceLock::acquire(&paths.lock_file(), None) {
            return Some(lock);
        }
        if crate::util::monotonic() >= deadline {
            log!("launcher: {}", if asked { "asked the running launcher to bring Stella forward" } else { "the running launcher didn't answer" });
            return None;
        }
        crate::util::sleep_ms(100);
    }
}

// ---- Sessions: each engine leads its own session (setsid), so what outlives it is found by session id ----

/// The sessions of the engines this launcher started and, on trial, of the launcher that started it
/// (STELLA_LAUNCHER_EARLIER_SESSIONS, "sid:start,..."): a runtime one start leaves for the next to reuse (kept
/// across a relaunch) stays in an earlier engine's session, so the next start's members include it and
/// end_tree sweeps it. A session counts only once its leader is gone; a member must have started after the
/// engine that led it, so a reused session id is never mistaken for Stella's.
static SESSIONS: std::sync::Mutex<Vec<(u32, u64)>> = std::sync::Mutex::new(Vec::new());
pub const EARLIER_SESSIONS_ENV: &str = "STELLA_LAUNCHER_EARLIER_SESSIONS";

fn session_remember(sid: u32, start: u64) {
    let own = unsafe { libc::getsid(0) } as u32;
    if sid <= 1 || start == 0 || sid == own || sid == std::process::id() {
        return;
    }
    let mut s = SESSIONS.lock().unwrap();
    if s.contains(&(sid, start)) {
        return;
    }
    if s.len() >= 8 {
        s.remove(0);
    }
    s.push((sid, start));
}

/// At startup: the sessions a launcher that started this one on trial handed over (the variable is cleared so
/// nothing Stella starts inherits it).
pub fn adopt_earlier() {
    let kept = std::env::var(EARLIER_PROCESSES_ENV).unwrap_or_default();
    std::env::remove_var(EARLIER_PROCESSES_ENV);
    {
        let mut k = KEPT.lock().unwrap();
        for item in kept.split(',') {
            if let Some((pid, start)) = item.trim().split_once(':') {
                if let (Ok(pid), Ok(start)) = (pid.parse::<u32>(), start.parse::<u64>()) {
                    if pid > 1 && pid != std::process::id() {
                        k.push((pid, start));
                    }
                }
            }
        }
        if !k.is_empty() {
            log!("launcher: following {} process(es) an earlier Stella start kept running (its runtime)", k.len());
        }
    }
    let value = std::env::var(EARLIER_SESSIONS_ENV).unwrap_or_default();
    std::env::remove_var(EARLIER_SESSIONS_ENV);
    let mut n = 0;
    for item in value.split(',') {
        if let Some((sid, start)) = item.trim().split_once(':') {
            if let (Ok(sid), Ok(start)) = (sid.parse::<u32>(), start.parse::<u64>()) {
                session_remember(sid, start);
                n += 1;
            }
        }
    }
    if n > 0 {
        log!("launcher: following {n} session(s) of earlier Stella starts the launcher that started this one handed over");
    }
}

/// Processes a clean relaunch kept (pid, start): the runtime worker Bun detaches into a session of its own, so
/// neither the engine's session nor (on macOS, or once the launcher that adopted it is gone) its parent
/// finds it. Handed to a launcher on trial as STELLA_LAUNCHER_EARLIER_PROCESSES ("pid:start,...").
static KEPT: std::sync::Mutex<Vec<(u32, u64)>> = std::sync::Mutex::new(Vec::new());
pub const EARLIER_PROCESSES_ENV: &str = "STELLA_LAUNCHER_EARLIER_PROCESSES";

fn kept_alive(table: &ProcTable) -> Vec<u32> {
    let mut k = KEPT.lock().unwrap();
    k.retain(|&(pid, start)| table.get(&pid).map(|p| !p.zombie && p.start == start).unwrap_or(false));
    k.iter().map(|&(pid, _)| pid).collect()
}

pub fn kept_env() -> String {
    let table = super::process_table();
    kept_alive(&table).iter().filter_map(|pid| table.get(pid).map(|p| format!("{pid}:{}", p.start))).collect::<Vec<_>>().join(",")
}

/// "sid:start,..." for a launcher this one starts on trial.
pub fn sessions_env() -> String {
    SESSIONS.lock().unwrap().iter().map(|(s, t)| format!("{s}:{t}")).collect::<Vec<_>>().join(",")
}

/// The live processes left in remembered sessions whose leader (an engine) is gone: git and Stella's own
/// programs only. Sessions with neither a leader nor such members are forgotten (an app Stella opened for the
/// person, left in an older engine's session, doesn't keep it remembered).
fn session_leftovers(table: &ProcTable) -> Vec<u32> {
    let me = std::process::id();
    let mut s = SESSIONS.lock().unwrap();
    let mut out = vec![];
    let mut keep = vec![];
    for &(sid, start) in s.iter() {
        let live = table.get(&sid).map(|p| !p.zombie && p.sid == sid).unwrap_or(false);
        let mut members = 0;
        if !live {
            for (pid, p) in table {
                if *pid != sid && *pid != me && p.sid == sid && !p.zombie && p.start >= start && (super::is_git_name(&p.name) || super::is_own_exe(*pid)) {
                    out.push(*pid);
                    members += 1;
                }
            }
        }
        if live || members > 0 {
            keep.push((sid, start));
        }
    }
    *s = keep;
    out
}
// ---- An engine a killed launcher left running ----
// Each engine leads its own session and is reparented away from a launcher that dies (kill -9), so nothing would end
// it: it keeps Stella's single-instance lock, and the next launch's Stella quits at once ("Stella quit before it
// finished starting"). The launcher keeps <root>/run/active-engine.json while an engine of its runs, and a launcher
// that starts with the root's lock (no other launcher of this root lives) ends what an earlier one left.

fn active_engine_file(paths: &crate::paths::Paths) -> PathBuf {
    paths.run_dir().join("active-engine.json")
}

/// The record of the engine that runs now, removed when it is dropped (the engine has ended).
pub struct ActiveEngine {
    file: PathBuf,
}
impl ActiveEngine {
    pub fn note(paths: &crate::paths::Paths, pid: u32, slot: &Path, engine: &Path, bun: &Path) -> ActiveEngine {
        let file = active_engine_file(paths);
        let start = super::process_table().get(&pid).map(|p| p.start).unwrap_or(0);
        let record = serde_json::json!({
            "pid": pid,
            "sid": pid,
            "start": start,
            "slot": slot.display().to_string(),
            "engine": engine.display().to_string(),
            "bun": bun.display().to_string(),
        });
        if let Err(e) = write_private(&file, record.to_string().as_bytes()) {
            log!("supervisor: could not write {}: {e}", file.display());
        }
        ActiveEngine { file }
    }
}
impl Drop for ActiveEngine {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.file);
    }
}
pub fn forget_active_engine(paths: &crate::paths::Paths) {
    let _ = std::fs::remove_file(active_engine_file(paths));
}

/// A stella-engine executable: Linux's binary, or the app macOS runs it as.
fn engine_like(exe: &str) -> bool {
    exe.rsplit('/').next() == Some("stella-engine") || (cfg!(target_os = "macos") && exe.contains(".app/Contents/MacOS/"))
}

/// At a start that holds the root's lock (not on trial): ends the engine an earlier launcher of this root left
/// running when it was killed, with what of Stella's own is left in its session (its host, git). The recorded engine
/// (active-engine.json, by pid and start time), and any stella-engine running from <root>/runtimes/ (an engine a
/// killed C or Swift launcher left, which never wrote the record). Only git (asked to end, never killed) and Stella's
/// own programs are signalled: an app Stella opened for the person in that session keeps running.
pub fn end_orphaned_engines(paths: &crate::paths::Paths) {
    let file = active_engine_file(paths);
    let record = crate::util::read_json(&file);
    let text = |k: &str| record.as_ref().and_then(|r| r.get(k)).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(PathBuf::from);
    let (slot, engine, bun) = (text("slot"), text("engine"), text("bun"));
    let mut roots: Vec<&Path> = vec![&paths.root];
    roots.extend(slot.as_deref());
    let exes: Vec<&Path> = [engine.as_deref(), bun.as_deref()].into_iter().flatten().collect();
    super::set_own_programs(&roots, &exes);
    let table = super::process_table();
    let me = std::process::id();
    let mut found: HashSet<u32> = HashSet::new();
    let mut leaders: Vec<(u32, u64)> = vec![];
    if let Some(r) = &record {
        let num = |k: &str| r.get(k).and_then(|v| v.as_u64()).unwrap_or(0);
        let (pid, sid, start) = (num("pid") as u32, num("sid") as u32, num("start"));
        if pid > 1 && pid != me && start != 0 && table.get(&pid).map(|p| !p.zombie && p.start == start).unwrap_or(false) {
            found.insert(pid);
        }
        if sid > 1 && start != 0 {
            leaders.push((sid, start));
        }
    }
    let runtimes = std::fs::canonicalize(paths.runtimes()).unwrap_or_else(|_| paths.runtimes()).display().to_string();
    let runtimes = runtimes.trim_end_matches('/').to_string();
    for (pid, p) in &table {
        if *pid == me || p.zombie || found.contains(pid) {
            continue;
        }
        let Some(exe) = super::exe_of(*pid) else { continue };
        if exe.len() > runtimes.len() + 1 && exe.starts_with(&runtimes) && exe[runtimes.len()..].starts_with('/') && engine_like(&exe) {
            found.insert(*pid);
            if p.sid == *pid {
                leaders.push((*pid, p.start));
            }
        }
    }
    let mut left_alone: HashSet<u32> = HashSet::new();
    for &(sid, start) in &leaders {
        for (pid, p) in &table {
            if *pid == me || *pid == sid || p.zombie || p.sid != sid || p.start < start || found.contains(pid) {
                continue;
            }
            if super::is_git_name(&p.name) || super::is_own_exe(*pid) {
                found.insert(*pid);
            } else {
                super::note_left(&mut left_alone, &Member { pid: *pid, name: p.name.clone() }, "session");
            }
        }
    }
    if found.is_empty() {
        let _ = std::fs::remove_file(&file);
        return;
    }
    end_followed(&found, &table, "orphaned stella-engine tree from an earlier launcher", 3.0, &mut || {});
    log!("supervisor: the orphaned stella-engine tree is ended");
    let _ = std::fs::remove_file(&file);
}

/// Ends what a relaunch kept for the next start (its runtime, git), when no start follows: those processes alone, by pid
/// and start time. SIGTERM is a quit to the runtime: it saves running work and ends its tasks, for at most 4 s and 5 s
/// (runtime/worker lifecycle-server.ts, entry.ts), so it is only killed after 20. `waiting` is called while it waits.
/// Returns what still runs.
pub fn end_kept(_paths: &crate::paths::Paths, waiting: &mut dyn FnMut()) -> Vec<String> {
    let table = super::process_table();
    let found: HashSet<u32> = kept_alive(&table).into_iter().collect();
    if found.is_empty() {
        return vec![];
    }
    let mut under = found.clone();
    loop {
        let before = under.len();
        under.extend(table.iter().filter(|(_, p)| under.contains(&p.ppid)).map(|(pid, _)| *pid).collect::<Vec<_>>());
        if under.len() == before {
            break;
        }
    }
    let mut left = end_followed(&found, &table, "what the last start of Stella kept running", 20.0, waiting);
    // Its tasks end with it. One that outlives it, however it ended, is asked to end, never killed.
    let tasks: Vec<(u32, u64)> = under.difference(&found).filter_map(|pid| table.get(pid).map(|p| (*pid, p.start))).collect();
    let live = || {
        let t = super::process_table();
        tasks.iter().filter_map(|(pid, start)| t.get(pid).filter(|p| !p.zombie && p.start == *start).map(|p| Member { pid: *pid, name: p.name.clone() })).collect::<Vec<_>>()
    };
    for m in live() {
        log!("supervisor: {} ({}) outlived the runtime that started it; asking it to end", m.pid, m.name);
        unsafe { libc::kill(m.pid as i32, libc::SIGTERM) };
    }
    let until = crate::util::monotonic() + 3.0;
    while !live().is_empty() && crate::util::monotonic() < until {
        waiting();
        crate::util::sleep_ms(50);
    }
    left.extend(live());
    left.iter().map(|m| format!("{} ({})", m.pid, m.name)).collect()
}

/// SIGTERM, then SIGKILL after `grace` seconds; git is only ever asked to end. Returns what still runs.
fn end_followed(found: &HashSet<u32>, table: &ProcTable, what: &str, grace: f64, waiting: &mut dyn FnMut()) -> Vec<Member> {
    // Followed by pid and start time, so a pid a later process takes is never signalled.
    let members: Vec<(Member, u64)> = found.iter().filter_map(|pid| table.get(pid).map(|p| (Member { pid: *pid, name: p.name.clone() }, p.start))).collect();
    log!("supervisor: ending {what}: {}", members.iter().map(|(m, _)| format!("{} ({})", m.pid, m.name)).collect::<Vec<_>>().join(", "));
    let live = |git: bool| -> Vec<Member> {
        let t = super::process_table();
        members.iter().filter(|(m, start)| m.is_git() == git && t.get(&m.pid).map(|p| !p.zombie && p.start == *start).unwrap_or(false)).map(|(m, _)| m.clone()).collect()
    };
    let asked = crate::util::monotonic();
    for (m, _) in &members {
        unsafe {
            libc::kill(m.pid as i32, libc::SIGTERM);
            libc::kill(m.pid as i32, libc::SIGCONT);
        }
    }
    let mut wait = |git: bool, seconds: f64| {
        let until = crate::util::monotonic() + seconds;
        while !live(git).is_empty() && crate::util::monotonic() < until {
            waiting();
            crate::util::sleep_ms(50);
        }
        live(git)
    };
    let stuck = wait(false, grace);
    log!("supervisor: {} after {:.1}s", if stuck.is_empty() { "ended" } else { "still running" }, crate::util::monotonic() - asked);
    for m in &stuck {
        log!("supervisor: {} ({}) didn't end within {grace}s; killing it", m.pid, m.name);
        unsafe { libc::kill(m.pid as i32, libc::SIGKILL) };
    }
    let survived = if stuck.is_empty() { vec![] } else { wait(false, 2.0) };
    let git = wait(true, 5.0);
    if !survived.is_empty() {
        log!("supervisor: {} process(es) survive SIGKILL; going on", survived.len());
    }
    if !git.is_empty() {
        log!("supervisor: leaving {} git process(es) to finish", git.len());
    }
    survived.into_iter().chain(git).collect()
}