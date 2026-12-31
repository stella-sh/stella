#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

#[cfg(target_os = "linux")]
mod aac;
mod analyze;
mod audio;
mod audio_file;
mod avif;
mod backdrop;
mod boot_probe;
mod retained_host;
mod capture;
mod dormant_input;
mod inputhook;
mod commands;
mod control;
#[cfg(target_os = "linux")]
mod desktop_fonts;
mod dictation;
#[cfg(target_os = "linux")]
mod driver_env;
mod display_watch;
#[cfg(windows)]
mod dxbc;
mod engine;
mod font_files;
mod fx;
mod html_page;
mod pdf_view;
mod rune_page;
#[cfg(feature = "hermes")]
mod gl_compositor;
#[cfg(feature = "hermes")]
mod gl_paint;
mod input;
mod js_host;
#[cfg(feature = "js-vm")]
mod graph_snapshot;
#[cfg(feature = "js-vm")]
mod js_modules;
mod keys;
mod last_frame;
#[cfg(target_os = "macos")]
mod keychain;
mod location;
mod p2p;
mod look_up;
mod markdown;
mod media;
mod metrics;
mod mic;
mod motion;
mod open_with;
mod props;
mod protocol;
mod pump;
mod scroll_indicator;
mod services;
mod sleep_block;
mod stacking;
mod style;
mod surface;
mod swap_view;
mod swapfx;
mod text;
mod text_services;
mod to_host;
mod trim;
mod tree;
mod unsaved_input;
mod view;
mod views;
mod wake;
#[cfg(feature = "webview")]
mod webview;
#[cfg(feature = "webview")]
mod webview_look;
#[cfg(all(target_os = "linux", feature = "webview"))]
mod webview_input;
#[cfg(all(target_os = "linux", feature = "webview"))]
mod webview_popups;
#[cfg(all(target_os = "linux", feature = "webview"))]
mod nest;
#[cfg(all(target_os = "linux", feature = "webview"))]
mod webhost;
mod windows;

use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};

use rune::{App, Waker};

use crate::metrics::METRICS;
use crate::windows::Win;

struct Boot {
    rx: mpsc::Receiver<protocol::Msg>,
    to_host: Box<dyn std::io::Write + Send>,
    child: Option<Child>,
    waker: Arc<Mutex<Option<Waker>>>,
}

#[cfg(unix)]
fn spawn_host(cmd: &mut Command) -> std::io::Result<(Child, Box<dyn std::io::Read + Send>, Box<dyn std::io::Write + Send>)> {
    let (child, from_host, to_host) = spawn_piped_host(cmd)?;
    *host_group() = child.id() as i32;
    end_host_on_signals();
    Ok((child, Box::new(from_host), Box::new(to_host)))
}

#[cfg(unix)]
fn spawn_piped_host(cmd: &mut Command) -> std::io::Result<(Child, std::io::PipeReader, std::io::PipeWriter)> {
    use std::os::fd::{AsFd, AsRawFd};
    use std::os::unix::process::CommandExt;
    let (from_host, host_out) = std::io::pipe().expect("bridge pipe");
    let (host_in, to_host) = std::io::pipe().expect("bridge pipe");
    let (out_fd, in_fd) = (host_out.as_raw_fd(), host_in.as_raw_fd());
    let stderr = std::io::stderr().as_fd().try_clone_to_owned().expect("dup stderr");
    cmd.env("STELLA_RUNE_BRIDGE_OUT_FD", "4").env("STELLA_RUNE_BRIDGE_IN_FD", "5").stdin(Stdio::null()).stdout(Stdio::from(stderr));
    // SAFETY: only async-signal-safe fcntl/dup2 calls between fork and exec. Both ends move
    // above 9 first so neither is clobbered when it already sits on 4 or 5.
    unsafe {
        cmd.pre_exec(move || {
            let hi_out = libc::fcntl(out_fd, libc::F_DUPFD, 10);
            let hi_in = libc::fcntl(in_fd, libc::F_DUPFD, 10);
            if hi_out < 0 || hi_in < 0 || libc::dup2(hi_out, 4) < 0 || libc::dup2(hi_in, 5) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            libc::close(hi_out);
            libc::close(hi_in);
            libc::setpgid(0, 0);
            #[cfg(target_os = "linux")]
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            Ok(())
        });
    }
    let child = cmd.spawn()?;
    Ok((child, from_host, to_host))
}

#[cfg(not(unix))]
fn spawn_host(cmd: &mut Command) -> std::io::Result<(Child, Box<dyn std::io::Read + Send>, Box<dyn std::io::Write + Send>)> {
    let (child, out, inp) = spawn_piped_host(cmd)?;
    Ok((child, Box::new(out), Box::new(inp)))
}

#[cfg(not(unix))]
fn spawn_piped_host(cmd: &mut Command) -> std::io::Result<(Child, std::process::ChildStdout, std::process::ChildStdin)> {
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped());
    let mut child = cmd.spawn()?;
    let out = child.stdout.take().expect("piped stdout");
    let inp = child.stdin.take().expect("piped stdin");
    Ok((child, out, inp))
}

#[cfg(unix)]
static HOST_GROUP: std::sync::Mutex<i32> = std::sync::Mutex::new(0);

#[cfg(unix)]
fn host_group() -> std::sync::MutexGuard<'static, i32> {
    HOST_GROUP.lock().unwrap_or_else(|e| e.into_inner())
}

/// Signals the host's group while its leader is still this process's child, never after it was reaped.
#[cfg(unix)]
fn signal_host_group(sig: libc::c_int) {
    let g = host_group();
    if *g > 0 {
        // SAFETY: the group's leader is this process's unreaped child (the lock is held), so the id is the host's.
        unsafe { libc::killpg(*g, sig) };
    }
}

#[cfg(unix)]
pub fn end_host_group() {
    signal_host_group(libc::SIGTERM);
}

#[cfg(unix)]
fn host_ended(g: i32) -> bool {
    // SAFETY: a non-blocking, non-reaping wait on this process's own child, into a zeroed siginfo.
    let (r, pid) = unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        let r = libc::waitid(libc::P_PID, g as libc::id_t, &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT);
        #[cfg(target_os = "linux")]
        let pid = info.si_pid();
        #[cfg(not(target_os = "linux"))]
        let pid = info.si_pid;
        (r, pid)
    };
    r != 0 || pid != 0
}

/// Reaps the host if it has ended. What it left in its group is sent SIGTERM first, while the unreaped leader still
/// holds the group's id; from the reaping on, the group is no longer signalled.
pub fn reap_host(c: &mut std::process::Child) -> std::io::Result<Option<std::process::ExitStatus>> {
    #[cfg(unix)]
    {
        let mut g = host_group();
        if *g > 0 && *g == c.id() as i32 {
            if !host_ended(*g) {
                return Ok(None);
            }
            // SAFETY: as in signal_host_group; the leader has ended but isn't reaped yet.
            unsafe { libc::killpg(*g, libc::SIGTERM) };
            // Cleared before the reaping below: from here on nothing signals the group.
            *g = 0;
        }
    }
    c.try_wait()
}

pub fn kill_host(c: &mut std::process::Child) {
    #[cfg(unix)]
    let mut g = host_group();
    let _ = c.kill();
    let _ = c.wait();
    #[cfg(unix)]
    if *g == c.id() as i32 {
        *g = 0;
    }
}

#[cfg(unix)]
const HOST_QUIT_GRACE: std::time::Duration = std::time::Duration::from_secs(HOST_QUIT_GRACE_S);

pub fn end_host(mut c: std::process::Child) {
    #[cfg(unix)]
    {
        end_host_group();
        let until = std::time::Instant::now() + HOST_QUIT_GRACE;
        while std::time::Instant::now() < until {
            if !matches!(reap_host(&mut c), Ok(None)) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    kill_host(&mut c);
}

#[cfg(unix)]
const QUIT_SIGNALS: [libc::c_int; 3] = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP];

pub const EXIT_DEADLINE: std::time::Duration = std::time::Duration::from_secs(HOST_QUIT_GRACE_S + 4);
const HOST_QUIT_GRACE_S: u64 = 8;

pub fn exit_deadline(after: std::time::Duration, code: i32) {
    let armed = std::thread::Builder::new().name("stella-exit-deadline".into()).spawn(move || {
        std::thread::sleep(after);
        eprintln!("stella-engine: exiting took longer than {}s; ending now", after.as_secs());
        exit_now(code);
    });
    if armed.is_err() {
        exit_now(code);
    }
}

/// Ends the process of an engine with a Bun host. Not through libc's exit on unix: its handlers tear the graphics
/// driver down while the threads of painted HTML pages still free their WebGL contexts (NVIDIA on Linux crashed there,
/// seconds into a quit).
pub fn leave(code: i32) -> ! {
    #[cfg(unix)]
    end_process(code);
    #[cfg(not(unix))]
    std::process::exit(code)
}

/// Ends the process once output is flushed, without libc exit handlers: the VM host's threads (JSC GC and JIT workers, the window thread) are still running while static destructors would tear their state down.
pub fn end_process(code: i32) -> ! {
    use std::io::Write;
    let _ = std::io::stdout().flush();
    let _ = std::io::stderr().flush();
    #[cfg(unix)]
    // SAFETY: flushes every C stdio stream; no stream is being closed concurrently.
    unsafe {
        libc::fflush(std::ptr::null_mut());
    }
    exit_now(code)
}

fn exit_now(code: i32) -> ! {
    #[cfg(unix)]
    {
        // SAFETY: leaves without running exit handlers.
        unsafe { libc::_exit(code) }
    }
    #[cfg(windows)]
    {
        use ::windows::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
        // SAFETY: terminates this process; the pseudo-handle needs no closing.
        let _ = unsafe { TerminateProcess(GetCurrentProcess(), code as u32) };
        std::process::abort()
    }
}

#[cfg(unix)]
static QUIT_PIPE_READ: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);
#[cfg(unix)]
static QUIT_PIPE_WRITE: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);

#[cfg(any(target_os = "linux", target_os = "android"))]
unsafe fn errno_slot() -> *mut libc::c_int {
    // SAFETY: the calling thread's errno.
    unsafe { libc::__errno_location() }
}

#[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
unsafe fn errno_slot() -> *mut libc::c_int {
    // SAFETY: the calling thread's errno.
    unsafe { libc::__error() }
}

#[cfg(unix)]
extern "C" fn note_quit_signal(sig: libc::c_int) {
    // SAFETY: only async-signal-safe calls (write on a non-blocking pipe); errno is restored for the interrupted code.
    unsafe {
        let slot = errno_slot();
        let saved = *slot;
        let byte = sig as u8;
        libc::write(QUIT_PIPE_WRITE.load(std::sync::atomic::Ordering::Relaxed), (&raw const byte).cast(), 1);
        *slot = saved;
    }
}

/// Quit signals are caught by a handler that writes them to a pipe the quit-signal threads read, never blocked: a blocked
/// mask would be inherited by every child the engine starts (exec keeps it), while caught signals reset to default on exec.
#[cfg(unix)]
fn catch_quit_signals() {
    let mut fds = [-1 as libc::c_int; 2];
    // SAFETY: a fresh pipe whose descriptors are made close-on-exec (the write end non-blocking), then sigaction with a
    // handler that only writes to it; runs before the engine starts any thread or child.
    unsafe {
        if libc::pipe(fds.as_mut_ptr()) != 0 {
            eprintln!("stella-engine: no quit-signal pipe: {}", std::io::Error::last_os_error());
            return;
        }
        for fd in fds {
            libc::fcntl(fd, libc::F_SETFD, libc::fcntl(fd, libc::F_GETFD) | libc::FD_CLOEXEC);
        }
        libc::fcntl(fds[1], libc::F_SETFL, libc::fcntl(fds[1], libc::F_GETFL) | libc::O_NONBLOCK);
        QUIT_PIPE_READ.store(fds[0], std::sync::atomic::Ordering::Relaxed);
        QUIT_PIPE_WRITE.store(fds[1], std::sync::atomic::Ordering::Relaxed);
        for sig in QUIT_SIGNALS {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = note_quit_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
            action.sa_flags = libc::SA_RESTART;
            libc::sigemptyset(&mut action.sa_mask);
            libc::sigaction(sig, &action, std::ptr::null_mut());
        }
    }
}

#[cfg(unix)]
fn end_host_on_signals() {
    let spawned = std::thread::Builder::new().name("stella-quit-signals".into()).spawn(|| {
        let sig = wait_quit_signal();
        exit_deadline(EXIT_DEADLINE, 128 + sig);
        let _ = std::thread::Builder::new().name("stella-second-signal".into()).spawn(|| {
            let again = wait_quit_signal();
            eprintln!("stella-engine: a second quit signal ({again}); ending now");
            if let Ok(g) = HOST_GROUP.try_lock()
                && *g > 0
            {
                // SAFETY: the leader is this process's unreaped child while the lock is held.
                unsafe { libc::killpg(*g, libc::SIGKILL) };
            }
            exit_now(128 + again);
        });
        p2p::close();
        let g = *host_group();
        if g > 0 {
            signal_host_group(libc::SIGTERM);
            let until = std::time::Instant::now() + HOST_QUIT_GRACE;
            // The host leads its group (pid = group id). It is never reaped here, so the group id stays the host's
            // while what it left behind is killed below.
            while std::time::Instant::now() < until && !host_ended(g) {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            signal_host_group(libc::SIGKILL);
        }
        leave(128 + sig);
    });
    if let Err(e) = spawned {
        eprintln!("stella-engine: no quit-signal thread: {e}");
    }
}

/// The host in the engine's VM quits through its own `process.on(signal)` listeners, under the same deadline as a Bun host.
#[cfg(all(unix, feature = "js-vm"))]
fn end_vm_host_on_signals() {
    let spawned = std::thread::Builder::new().name("stella-quit-signals".into()).spawn(|| {
        let sig = wait_quit_signal();
        exit_deadline(EXIT_DEADLINE, 128 + sig);
        let _ = std::thread::Builder::new().name("stella-second-signal".into()).spawn(|| {
            let again = wait_quit_signal();
            eprintln!("stella-engine: a second quit signal ({again}); ending now");
            exit_now(128 + again);
        });
        p2p::close();
        let name = match sig {
            libc::SIGINT => "SIGINT",
            libc::SIGHUP => "SIGHUP",
            _ => "SIGTERM",
        };
        if !deliver_quit(name, || std::thread::sleep(std::time::Duration::from_millis(20))) {
            end_process(128 + sig);
        }
    });
    if let Err(e) = spawned {
        eprintln!("stella-engine: no quit-signal thread: {e}");
    }
}

/// An OS or native quit with the host in the engine's VM: the host quits through its own quit listeners (cleanup, then
/// `cmd:quit`, which ends the process), with the bridge served meanwhile, under the same deadline as a signal.
#[cfg(feature = "js-vm")]
fn quit_vm_host() -> ! {
    exit_deadline(EXIT_DEADLINE, 0);
    let serve = || {
        windows::drain_now();
        to_host::flush(std::time::Duration::from_millis(50));
        std::thread::sleep(std::time::Duration::from_millis(10));
    };
    if !deliver_quit("SIGTERM", serve) {
        end_process(0);
    }
    loop {
        serve();
    }
}

/// Hands a quit to the host's own listeners. While the host is hibernated, being disposed or booting again, the quit is
/// latched: the host is woken and `serve` runs until a generation booted after the hibernation listens for `name`, so its
/// quit cleanup runs. False when nothing listens or the host did not come back in time.
#[cfg(feature = "js-vm")]
fn deliver_quit(name: &'static str, serve: impl Fn()) -> bool {
    if js_host::quit_must_wait() {
        let until = std::time::Instant::now() + std::time::Duration::from_secs(8);
        loop {
            js_host::wake("quit");
            if !js_host::quit_must_wait() && js_host::quit_sink_current(name) {
                break;
            }
            if std::time::Instant::now() >= until {
                eprintln!("stella-engine: the hibernated host did not wake to quit in time");
                return false;
            }
            serve();
        }
    }
    stella_native::core::deliver_signal(name)
}

#[cfg(unix)]
fn wait_quit_signal() -> libc::c_int {
    let fd = QUIT_PIPE_READ.load(std::sync::atomic::Ordering::Relaxed);
    loop {
        let mut byte = 0u8;
        // SAFETY: reads one byte into a local from the quit pipe's read end.
        let n = unsafe { libc::read(fd, (&raw mut byte).cast(), 1) };
        if n == 1 {
            return byte.into();
        }
        if n < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        loop {
            std::thread::park();
        }
    }
}

fn pinned_bun_version(root: &str) -> Option<String> {
    let pins = std::fs::read_to_string(std::path::Path::new(root).join("../desktop/launcher.json")).ok()?;
    let pins: serde_json::Value = serde_json::from_str(&pins).ok()?;
    Some(pins.get("bun")?.get("version")?.as_str()?.to_owned())
}

pub(crate) fn launcher_root() -> Option<std::path::PathBuf> {
    let home = || std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(std::path::PathBuf::from);
    Some(match std::env::var_os("STELLA_LAUNCHER_ROOT").filter(|r| !r.is_empty()) {
        Some(r) => std::path::PathBuf::from(r),
        None if cfg!(windows) => std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from).or_else(|| home().map(|h| h.join("AppData/Local")))?.join("Stella"),
        None if cfg!(target_os = "macos") => home()?.join("Library/Application Support/Stella"),
        None => match std::env::var_os("XDG_DATA_HOME").filter(|x| !x.is_empty()) {
            Some(x) => std::path::PathBuf::from(x).join("stella"),
            None => home()?.join(".local/share/stella"),
        },
    })
}

fn pinned_bun(root: &str) -> Option<String> {
    let version = pinned_bun_version(root)?;
    let bin = launcher_root()?.join("runtimes").join(format!("bun-{version}")).join(if cfg!(windows) { "bun.exe" } else { "bun" });
    bin.is_file().then(|| bin.to_string_lossy().into_owned())
}

fn shared_exe(root: &str) -> Option<std::path::PathBuf> {
    if std::env::var_os("STELLA_RUNE_HOST_EXE").is_some_and(|v| v == "0") {
        return None;
    }
    if std::env::var_os("STELLA_AOT_HOST").is_some_and(|v| v == "0") {
        return None;
    }
    let dir = std::path::Path::new(root).join("../desktop/dist/runtime-aot");
    let record: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("current.json")).ok()?).ok()?;
    let file = record.get("file")?.as_str()?;
    let plain = file.strip_suffix(".exe").unwrap_or(file);
    let valid = plain.strip_prefix("worker-").is_some_and(|id| id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()));
    let platform = if cfg!(windows) { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" };
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    if !valid
        || record.get("platform")?.as_str()? != platform
        || record.get("arch")?.as_str()? != arch
        || record.get("host")?.get("bun")?.as_str()? != pinned_bun_version(root)?
    {
        return None;
    }
    let same_root = |a: &std::path::Path, b: &std::path::Path| match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    if !same_root(std::path::Path::new(record.get("appRoot")?.as_str()?), &std::path::Path::new(root).join("../..")) {
        return None;
    }
    let exe = dir.join(file);
    let failed = dir.join(format!("failed-host-{plain}"));
    let tried = dir.join(format!(".host-try-{plain}"));
    if !exe.is_file() || failed.exists() || dir.join(format!(".host-stale-{plain}")).exists() {
        return None;
    }
    if let Ok(owner) = std::fs::read_to_string(&tried) {
        if owner.trim().parse::<u32>().is_ok_and(|pid| pid != std::process::id() && process_alive(pid)) {
            return Some(exe);
        }
        let _ = std::fs::rename(&tried, &failed);
        eprintln!("[engine] the host did not start from {file} last time: it runs on Bun");
        return None;
    }
    let staged = dir.join(format!(".host-tmp-{plain}-{}", std::process::id()));
    std::fs::write(&staged, std::process::id().to_string()).ok()?;
    let published = std::fs::hard_link(&staged, &tried);
    let _ = std::fs::remove_file(&staged);
    match published {
        Ok(()) => Some(exe),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Some(exe),
        Err(_) => {
            std::fs::write(&tried, std::process::id().to_string()).ok()?;
            Some(exe)
        }
    }
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    let r = unsafe { libc::kill(pid as libc::pid_t, 0) };
    r == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}
#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use ::windows::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use ::windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    // SAFETY: a handle opened here, queried and closed.
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return false };
        let mut code = 0u32;
        let alive = GetExitCodeProcess(handle, &mut code).is_ok() && code == STILL_ACTIVE.0 as u32;
        let _ = CloseHandle(handle);
        alive
    }
}
/// Words only builds with page scripts (Hermes) have: `html-page-bridge` is `<htmlpage>`'s message bridge
/// (`htmlpage.post`, `pageMessage`, `pagePress`); `html-page-schemes` is its `protocols` the UI answers (`pageRequest`,
/// `htmlpage.respond`). `html-page-webgl2` adds the verified binary App route and native renderer.
#[cfg(feature = "hermes")]
macro_rules! hermes_features {
    () => { " html-page-bridge html-page-schemes html-page-webgl2 rune-game-v1" };
}
#[cfg(not(feature = "hermes"))]
macro_rules! hermes_features {
    () => {
        ""
    };
}
/// `html-page-confined`: `<htmlpage>` pages load only what the WebView let them (their own folder, the WebView's
/// origins, the public internet; stella_htmlpage::policy), so the UI may draw local HTML and HTML Views natively.
#[cfg(not(target_os = "macos"))]
const ENGINE_FEATURES: &str = concat!("layer-pages mic-prepare webview-sync-safe audio-stream tinyasr-dictation wake-word fx-prewarm open-on-content warm-gpu-cache scroll-edge views-native-raf views-direct-canvas input-echo-rev transpile-server vector-drawn html-page-confined rune-page-v1 pdf-view", hermes_features!());
#[cfg(target_os = "macos")]
const ENGINE_FEATURES: &str = concat!("layer-pages mic-prepare webview-sync-safe audio-stream tinyasr-dictation wake-word fx-prewarm open-on-content scroll-edge views-native-raf views-direct-canvas input-echo-rev transpile-server vector-drawn html-page-confined rune-page-v1 pdf-view", hermes_features!());

pub fn rune_root() -> String {
    std::env::var("STELLA_RUNE_ROOT").unwrap_or_else(|_| {
        let exe = std::env::current_exe().ok();
        exe.and_then(|p| p.ancestors().nth(4).map(|p| p.to_string_lossy().into_owned())).unwrap_or_else(|| ".".into())
    })
}

fn spawn_ts() -> Boot {
    let root = rune_root();
    #[cfg(feature = "js-vm")]
    if js_host::wanted() {
        let (rx, to_host, waker) = js_host::boot(&root);
        #[cfg(unix)]
        end_vm_host_on_signals();
        return Boot { rx, to_host, child: None, waker };
    }
    let bun = std::env::var("STELLA_RUNE_BUN").ok().filter(|b| !b.is_empty()).or_else(|| pinned_bun(&root)).unwrap_or_else(|| "bun".into());
    retained_host::configure(&root, &bun);
    let host = js_host::entry_override().unwrap_or_else(|| format!("{root}/host/main.tsx"));
    let exe = if js_host::entry_override().is_some() { None } else { shared_exe(&root) };
    let launch = |exe| spawn_host(host_command(&root, &bun, &host, exe).args(std::env::args_os().skip(1)));
    let (child, from_host, to_host) = match exe.as_deref().map(|exe| launch(Some(exe))) {
        Some(Ok(spawned)) => {
            if let Some(exe) = exe.clone() {
                let _ = HOST_EXE.set(exe);
            }
            spawned
        }
        Some(Err(e)) => {
            eprintln!("[engine] could not start the host from {}: {e}; it runs on Bun", exe.as_deref().map(|p| p.display().to_string()).unwrap_or_default());
            if let Some(exe) = exe.as_deref() {
                let plain = exe.file_name().map(|n| n.to_string_lossy().trim_end_matches(".exe").to_owned()).unwrap_or_default();
                if let Some(dir) = exe.parent() {
                    let _ = std::fs::rename(dir.join(format!(".host-try-{plain}")), dir.join(format!("failed-host-{plain}")));
                }
            }
            launch(None).unwrap_or_else(|e| panic!("could not start the TS host: {e}"))
        }
        None => launch(None).unwrap_or_else(|e| panic!("could not start the TS host: {e}")),
    };
    #[cfg(unix)]
    retained_host::release_launcher_channel();
    let waker: Arc<Mutex<Option<Waker>>> = Arc::new(Mutex::new(None));
    let rx = host_reader(from_host, waker.clone(), None).expect("bridge thread");
    Boot { rx, to_host, child: Some(child), waker }
}

fn host_reader(from_host: impl std::io::Read + Send + 'static, w2: Arc<Mutex<Option<Waker>>>, reset: Option<u32>) -> std::io::Result<mpsc::Receiver<protocol::Msg>> {
    let (tx, rx) = mpsc::channel();
    if let Some(base) = reset {
        let _ = tx.send(protocol::Msg::Reset(base));
    }
    std::thread::Builder::new().name("ts-bridge".into()).spawn(move || protocol::read_loop_with(from_host, tx, w2, |ops: &mut Vec<protocol::Op>| {
        windows::HOST_SPOKE.store(true, std::sync::atomic::Ordering::Release);
        trim::active();
        views::take_fast(ops)
    }))?;
    Ok(rx)
}

static HOST_EXE: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

pub fn release_shared_exe_hold(pid: u32) {
    if let Some(exe) = HOST_EXE.get() {
        if let (Some(dir), Some(name)) = (exe.parent(), exe.file_name()) {
            let _ = std::fs::remove_file(dir.join(format!(".held-{}-{pid}", name.to_string_lossy())));
        }
    }
}

pub fn release_shared_exe_try() {
    if let Some(exe) = HOST_EXE.get() {
        let plain = exe.file_name().map(|n| n.to_string_lossy().trim_end_matches(".exe").to_owned()).unwrap_or_default();
        if let Some(dir) = exe.parent() {
            let marker = dir.join(format!(".host-try-{plain}"));
            if std::fs::read_to_string(&marker).is_ok_and(|pid| pid.trim() == std::process::id().to_string()) {
                let _ = std::fs::remove_file(marker);
            }
        }
    }
}

fn host_command(root: &str, bun: &str, host: &str, exe: Option<&std::path::Path>) -> Command {
    let mut cmd = match exe {
        Some(exe) => {
            let mut cmd = Command::new(exe);
            cmd.env("STELLA_AOT_ROLE", "host").env("STELLA_BUN_PATH", bun);
            cmd
        }
        None => Command::new(bun),
    };
    cmd.arg(host).current_dir(root).stderr(Stdio::inherit());
    cmd.envs(host_env()).env_remove("STELLA_RUNE_RETAINED_HOST").env_remove("STELLA_RUNE_RETAINED_HOST_ID").env_remove("STELLA_RUNE_ID_BASE");
    if retained_host::supported() {
        cmd.env("STELLA_RUNE_ENGINE_FEATURES", format!("{ENGINE_FEATURES} retained-host-v1"));
        #[cfg(windows)]
        cmd.env("STELLA_RUNE_BRIDGE_IN_FD", "0").env("STELLA_RUNE_BRIDGE_OUT_FD", "1");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// What the engine tells its host on top of its own environment, as a child's env (Bun host) or in-process (`STELLA_JS_HOST`).
fn host_env() -> Vec<(&'static str, std::ffi::OsString)> {
    let mut env = vec![("STELLA_RUNE_ENGINE_FEATURES", ENGINE_FEATURES.into())];
    if let Ok(exe) = std::env::current_exe() {
        env.push(("STELLA_RUNE_ENGINE_EXE", exe.clone().into_os_string()));
        let bundled = exe.to_string_lossy().contains(".app/Contents/MacOS/");
        // TCC prompts name the responsible app: only a bundled engine (Stella.app) may ask.
        if cfg!(target_os = "macos") && std::env::var_os("STELLA_RUNE_MEDIA_PROMPTS").is_none() && bundled {
            env.push(("STELLA_RUNE_MEDIA_PROMPTS", "1".into()));
        }
        // The Keychain trusts the signed Stella.app, not /usr/bin/security: the host reads
        // safeStorage's key through this executable (`keychain.rs`) so it opens without a prompt.
        if cfg!(target_os = "macos") && bundled {
            env.push(("STELLA_RUNE_KEYCHAIN_HELPER", exe.into_os_string()));
        }
    }
    env
}

/// The in-engine host reads its environment from this process: give it what a Bun host gets, and the Bun its tools run on.
#[cfg(feature = "js-vm")]
fn export_host_env() {
    let root = rune_root();
    let mut env = host_env();
    if std::env::var_os("STELLA_BUN_PATH").is_none()
        && let Some(bun) = std::env::var("STELLA_RUNE_BUN").ok().filter(|b| !b.is_empty()).or_else(|| pinned_bun(&root))
    {
        env.push(("STELLA_BUN_PATH", bun.into()));
    }
    for (name, value) in env {
        // SAFETY: called from main before any other thread is started.
        unsafe { std::env::set_var(name, value) };
    }
}

fn hidden_until_content(mut options: rune::WindowOptions, p: &props::Props) -> rune::WindowOptions {
    if p.visible.is_some() {
        return options;
    }
    options.visible = false;
    windows::OPENS_ON_CONTENT.store(true, std::sync::atomic::Ordering::Release);
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(1));
        if windows::HOST_SPOKE.load(std::sync::atomic::Ordering::Acquire) {
            let until = std::time::Instant::now() + std::time::Duration::from_secs(4);
            while std::time::Instant::now() < until && !windows::MAIN_BOUND.load(std::sync::atomic::Ordering::Acquire) {
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
        }
        if !windows::MAIN_BOUND.load(std::sync::atomic::Ordering::Acquire)
            && windows::OPENS_ON_CONTENT.swap(false, std::sync::atomic::Ordering::AcqRel)
            && let Some(app) = services::APP.get()
        {
            match windows::quiet_relaunch() {
                Some("minimized" | "hidden") => {}
                _ if windows::MAIN_OPEN_ASKED.swap(true, std::sync::atomic::Ordering::AcqRel) => {}
                Some(_) => app.show_behind(windows::quiet_above()),
                _ if windows::opens_inactive() => app.show(),
                _ => app.open(),
            }
        }
    });
    options
}

/// Windows: render pipelines come from (and new ones go to) an on-disk D3D12 pipeline library
/// under the launcher root's `cache`, one file per engine build: a launch or GPU wake makes its
/// pipelines without converting DXBC or running the driver's compiler
/// (`rune_gpu::dx12::pipeline_store`; the Vulkan one is in `trim::init`). Files of other builds
/// go. `STELLA_GPU_PIPELINE_CACHE` names the file instead, `0` turns it off.
#[cfg(windows)]
fn dx12_pipeline_store() {
    match std::env::var_os("STELLA_GPU_PIPELINE_CACHE") {
        Some(v) if v == "0" => return,
        Some(path) if !path.is_empty() => return rune_gpu::dx12::pipeline_store::set_file(path.into()),
        _ => {}
    }
    let Some(dir) = launcher_root().map(|r| r.join("cache")) else { return };
    let exe = std::env::current_exe().map(|e| e.to_string_lossy().into_owned()).unwrap_or_default();
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in exe.bytes().chain(env!("CARGO_PKG_VERSION").bytes()) {
        h = (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3);
    }
    let name = format!("dx12-pipelines-{h:016x}.bin");
    rune_gpu::dx12::pipeline_store::set_file(dir.join(&name));
    let _ = std::thread::Builder::new().name("dx12-pipelines-tidy".into()).spawn(move || {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let other = entry.file_name().to_string_lossy().into_owned();
            if other.starts_with("dx12-pipelines-") && other != name {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    });
}

fn main() {
    #[cfg(feature = "hermes")]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--webgl-worker")) {
        stella_htmlpage::run_webgl_worker();
        return;
    }
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new(pdf_view::worker::ARG)) {
        std::process::exit(pdf_view::worker::run());
    }
    match std::env::args().nth(1).as_deref() {
        Some("--version" | "-V") => {
            println!("stella-engine {}", env!("CARGO_PKG_VERSION"));
            return;
        }
        Some("--help" | "-h") => {
            println!("stella-engine {}: Stella's desktop engine, started by Stella's launcher.\n\n  --version  print the version\n  --help     print this", env!("CARGO_PKG_VERSION"));
            return;
        }
        _ => {}
    }
    if std::env::args().nth(1).as_deref() == Some("--transpile-server") {
        stella_transpile::serve_stdio();
        return;
    }
    #[cfg(feature = "js-vm")]
    if std::env::args().nth(1).as_deref() == Some("--warm-units") {
        let root = std::env::args().nth(2).unwrap_or_else(rune_root);
        std::process::exit(js_modules::warm_units(std::path::Path::new(&root)));
    }
    #[cfg(feature = "js-vm")]
    if std::env::args().nth(1).as_deref() == Some("--graph-status") {
        let root = std::env::args().nth(2).unwrap_or_else(rune_root);
        std::process::exit(js_modules::graph_status(std::path::Path::new(&root)));
    }
    // Both warm-up paths run before App::compositor installs the WGSL compiler.
    rune_gpu::register_wgsl_compiler();
    #[cfg(windows)]
    {
        dx12_pipeline_store();
        // Register before either the headless cache warm-up or normal GPU startup.
        dxbc::register();
    }
    // Headless background pre-warm for staged updates, without a Bun host: on Windows it warms
    // Windows Defender's binary scan and the D3D12 per-exe shader cache DB (a window never shown);
    // on Linux the driver's per-executable shader cache (NVIDIA's), with no window or display.
    #[cfg(any(windows, target_os = "linux"))]
    if std::env::args().nth(1).as_deref() == Some("--warm-gpu-cache") {
        let ok = rune::warm_gpu_cache_with(fx::Comp::warm_cache).is_ok();
        #[cfg(windows)]
        rune_gpu::dx12::pipeline_store::save();
        std::process::exit(if ok { 0 } else { 1 });
    }
    #[cfg(all(target_os = "linux", feature = "webview"))]
    if std::env::args().nth(1).as_deref() == Some("--web-host") {
        std::process::exit(webhost::host::run());
    }
    #[cfg(target_os = "macos")]
    if let Some(code) = keychain::run_from_args() {
        std::process::exit(code);
    }
    // Keep in Dock pins the running Stella.app (this versioned engine), not the
    // background launcher. A cold click has none of the launcher's slot or Bun
    // settings. Ask Launch Services for the launcher just as Spotlight does; it
    // chooses the active slot or focuses the running copy. Never forward args.
    // Helper invocations above and bare development binaries aren't Dock opens.
    #[cfg(target_os = "macos")]
    if std::env::var_os("STELLA_RUNE_ROOT").is_none()
        && std::env::current_exe().is_ok_and(|exe| exe.ends_with("Stella.app/Contents/MacOS/stella-engine"))
    {
        use std::os::unix::process::CommandExt;
        let error = Command::new("/usr/bin/open").args(["-b", "com.stella.launcher"]).exec();
        eprintln!("stella-engine: could not open the Stella launcher: {error}");
        std::process::exit(1);
    }
    #[cfg(target_os = "linux")]
    if let Err(e) = aac::configure() {
        eprintln!("stella-engine: bundled AAC unavailable: {e}");
    }
    // SAFETY: no other thread has started yet.
    unsafe { windows::take_quiet_launch() };
    trim::init();
    avif::register();
    #[cfg(target_os = "linux")]
    driver_env::narrow();
    #[cfg(feature = "js-vm")]
    if js_host::wanted() {
        export_host_env();
    }
    #[cfg(unix)]
    catch_quit_signals();
    metrics::mark_process_start();
    windows::seed_appearance();
    let last_frame = (cfg!(any(windows, target_os = "linux", target_os = "macos"))
        && windows::quiet_relaunch().is_none()
        && std::env::var_os("RUNE_UNSEEN").is_none()
        && std::env::var("STELLA_RUNE_WINDOW").map_or(true, |j| !j.contains("\"visible\"")))
    .then(|| std::thread::spawn(last_frame::load));
    std::sync::LazyLock::force(&metrics::METRICS);
    #[cfg(target_os = "linux")]
    let desktop_fonts = desktop_fonts::start();
    #[cfg(target_os = "macos")]
    rune::text::set_fallback_base(Some("Lucida Grande"));
    #[cfg(target_os = "linux")]
    {
        rune::set_app_id("stella-v2");
        rune::set_accessibility_app_name("electron");
        let _ = rune_notify::register(&rune_notify::Identity::new("stella", "Stella"));
    }
    // Electron Stella's AppUserModelID (STELLA_WINDOWS_APP_USER_MODEL_ID), taken before any window
    // opens so the windows group under the launcher's Start-menu shortcut, which also names the toasts.
    #[cfg(windows)]
    if rune_notify::adopt(&rune_notify::Identity::new("com.stella.app", "Stella")).is_ok() {
        // Electron writes its own shortcut for the id with a toast activator class, which then
        // takes the toasts' clicks: serve that class here, as Electron does, so they reach Stella.
        std::thread::spawn(|| {
            for clsid in rune_notify::shortcut_activators() {
                let _ = rune_notify::serve_activations(&clsid);
            }
        });
    }
    let boot = spawn_ts();
    boot_probe::mark(if js_host::active() { "vm-up" } else { "host-spawned" });
    {
        rune::render::warm_gpu(rune_gpu::Features::empty());
        let root = rune_root();
        for rel in ["ui/theme/fonts/manrope.ttf", "ui/theme/fonts/mona-sans.ttf"] {
            if let Ok(bytes) = font_files::load(&format!("{root}/{rel}")) {
                let _ = rune::text::add_font(bytes);
            }
        }
    }
    display_watch::start();
    engine::set_out(boot.to_host);
    engine::with(|e| {
        e.rx = Some(boot.rx);
        e.child = boot.child;
        e.main_waker = boot.waker;
    });
    // The harness is not the only caller. Rust accepts "NaN" and "inf" as floats;
    // ignore unusable overrides before they reach layout or the native window.
    let env_size = |k: &str| std::env::var(k).ok()?.parse::<f32>().ok().filter(|v| (1.0..=16384.0).contains(v));
    let (env_w, env_h) = (env_size("STELLA_RUNE_W"), env_size("STELLA_RUNE_H"));
    let main_props: props::Props = std::env::var("STELLA_RUNE_WINDOW")
        .ok()
        .and_then(|j| serde_json::from_str(&j).map_err(|e| eprintln!("stella-engine: STELLA_RUNE_WINDOW: {e}")).ok())
        .unwrap_or_default();
    let mut p = main_props.clone();
    let given = match (&p.w, &p.h) {
        (Some(props::Size::Pt(w)), Some(props::Size::Pt(h))) => Some((*w, *h)),
        _ => None,
    };
    let min = p.min_size.map_or(windows::MAIN_MIN_SIZE, |[w, h]| (w, h));
    let open = windows::MainOpen {
        size: given.unwrap_or((env_w.unwrap_or(windows::FULL_WINDOW.0), env_h.unwrap_or(windows::FULL_WINDOW.1))),
        fit: given.is_none() && env_w.is_none() && env_h.is_none(),
        min,
    };
    p.w = Some(props::Size::Pt(open.size.0));
    p.h = Some(props::Size::Pt(open.size.1));
    #[cfg(windows)]
    let made_at = p.position.is_none().then(windows::primary_work_area).flatten().map(|(work, k)| {
        let ([x, y], size) = open.bounds(work);
        p.w = Some(props::Size::Pt(size.0));
        p.h = Some(props::Size::Pt(size.1));
        ((x * k).round() as i32, (y * k).round() as i32)
    });
    #[cfg(not(windows))]
    let made_at: Option<(i32, i32)> = None;
    if p.title.is_none() {
        p.title = Some("Stella".into());
    }
    windows::main_opened(&p, min);
    let mut spec = windows::app_spec(&p);
    spec.min_size = Some(min);
    let app = App::new(spec).init(|| Win { node: 0, main: true, inputs: Default::default(), rune_fields: Default::default(), pdfs: Default::default(), spoken: false, watching: false, bg: None }).keep_running().allow_unmodified_shortcuts().on_key_capture(dormant_input::key_capture);
    let app = match release_gpu_after() {
        Some(after) => app.release_gpu_after(after),
        None => app,
    };
    let app = match release_gpu_minimized_after() {
        Some(after) => app.release_gpu_when_minimized(after),
        None => app,
    };
    // A visible window nobody touches lands its decorative loops, then holds its last frame
    // without the GPU (RUNE_LAND_LOOPS_AFTER_S / RUNE_VISIBLE_GPU_SLEEP_AFTER_S override, 0 = never).
    #[cfg(target_os = "macos")]
    let app = app.land_loops_after(std::time::Duration::from_secs(20)).visible_gpu_sleep_after(std::time::Duration::from_secs(10));
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    let app = app.land_loops_after(std::time::Duration::from_secs(30)).visible_gpu_sleep_after(std::time::Duration::from_secs(120));
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    rune::set_on_gpu_frozen(Some(Box::new(trim::gpu_released)));
    // A window's GPU on a software renderer (WARP, llvmpipe) or moved to another adapter goes to the host's error
    // reporting: a window stuck on WARP burned 4-5 cores on Windows for two releases with nothing in any log.
    rune::on_gpu_notice(|notice| {
        let kind = match notice.kind {
            rune::GpuNoticeKind::SoftwareRenderer => "software",
            rune::GpuNoticeKind::AdapterChanged => "adapter-changed",
            _ => "other",
        };
        engine::send(serde_json::json!({ "t": "gpu-notice", "kind": kind, "adapter": notice.adapter, "backend": notice.backend, "previous": notice.previous }));
    });
    let mut options = windows::options(&p);
    if let Some(at) = made_at {
        options.position = Some(at);
        options.logical_position = None;
    }
    let options = hidden_until_content(options, &p);
    #[cfg(target_os = "linux")]
    let options = {
        let mut options = options;
        if matches!(windows::quiet_relaunch(), Some("minimized" | "hidden")) {
            options.visible = false;
        }
        options
    };
    let app = windows::decorate_main(app, &p).window_options(options);
    // An unattended relaunch never activates the app at launch (macOS activates a launching app otherwise).
    let app = if windows::quiet_relaunch().is_some() { app.open_inactive() } else { app };
    #[cfg(target_os = "linux")]
    let app = if windows::quiet_relaunch() == Some("hidden") { app } else { app.prepare_hidden_window() };
    #[cfg(target_os = "linux")]
    let app = {
        let desktop = desktop_fonts::wait(&desktop_fonts, std::time::Duration::from_millis(250));
        rune::text::set_fallback_base(desktop.ui_family.as_deref());
        let (mode, why) = desktop_fonts::smoothing(&desktop, 1.0);
        eprintln!("stella-engine: text {mode:?} ({why}, system-ui {:?})", desktop.ui_family);
        app.font_smoothing(mode)
    };
    #[cfg(target_os = "macos")]
    let app = app.font_smoothing(windows::font_smoothing(None));
    let schemes = std::env::var("STELLA_RUNE_URL_SCHEMES").unwrap_or_else(|_| "stella".into());
    rune::url_schemes(schemes.split(',').map(str::trim).filter(|s| !s.is_empty()));
    let app = app.on_open_url(|_s: &mut Win, url: &str, _tx| engine::send(serde_json::json!({ "t": "open-url", "url": url })));
    let app = app.on_reopen(|s: &mut Win, visible, _tx| {
        if !s.main || (engine::read(|e| e.child.is_none()) && !js_host::active()) {
            return false;
        }
        engine::send(serde_json::json!({ "t": "reopen", "visible": visible }));
        true
    });
    #[cfg(not(windows))]
    let app = app.on_displays(display_watch::changed);
    let _ = services::APP.set(app.handle());
    pump::app_ready();
    if let Some(kept) = last_frame.and_then(|t| t.join().ok()).flatten() {
        if let Some(fonts) = kept.fonts {
            last_frame::note_fonts(&fonts);
            let _ = commands::fonts(&fonts);
        }
        windows::preload(kept.ops);
        if let Some(app) = services::APP.get() {
            app.update_if(|_, _| {
                windows::drain_now();
                false
            });
        }
    }
    let place = std::cell::Cell::new((p.position.is_none() && made_at.is_none()).then_some(open));
    app.on_window(move |h| {
        boot_probe::first("window");
        if let Some(open) = place.take() {
            windows::place_main(h, open);
        }
        let h = h.clone();
        engine::with(|e| {
            e.main_handle = Some(h.clone());
            if let Some(n) = e.main_node
                && let Some(slot) = e.windows.get_mut(&n)
            {
                if slot.handle.is_none() {
                    slot.dirty = true;
                }
                slot.handle = Some(h);
            }
        });
        windows::note_boot_window_state();
        if let Some(n) = engine::read(|e| e.main_node) {
            engine::wake(n);
        }
        services::apply_pending_badge();
    })
    .on_frame_encoded(|f| {
        METRICS.lock().unwrap_or_else(|e| e.into_inner()).on_frame(f);
        crate::views::on_frame(f);
        crate::html_page::on_frame(f);
    })
    .on_frame_presented(|p| METRICS.lock().unwrap_or_else(|e| e.into_inner()).on_presented(p))
    .on_power(|_s: &mut Win, event, _| {
        let (kind, user) = match event {
            rune::PowerEvent::WillSleep => ("suspend", None),
            rune::PowerEvent::DidWake { user } => ("resume", Some(user)),
            rune::PowerEvent::ScreenLocked => ("lock-screen", None),
            rune::PowerEvent::ScreenUnlocked => ("unlock-screen", None),
            _ => return,
        };
        let mut msg = serde_json::json!({ "t": "power", "kind": kind });
        if let Some(user) = user {
            msg["user"] = user.into();
        }
        engine::send(msg);
    })
    .on_quit(|_s: &mut Win, _| {
        last_frame::write_now(true);
        p2p::close();
        to_host::flush(std::time::Duration::from_millis(200));
        if let Some(c) = engine::with(|e| e.child.take()) {
            end_host(c);
        }
        #[cfg(feature = "js-vm")]
        if js_host::active() {
            quit_vm_host();
        }
    })
    .run();
    #[cfg(unix)]
    leave(0);
}

fn release_gpu_after() -> Option<std::time::Duration> {
    secs_from_env("STELLA_RUNE_RELEASE_GPU_AFTER_S", std::time::Duration::from_secs(5 * 60))
}

/// How long the window stays minimized before its GPU goes: long enough that minimizing for a moment costs nothing.
fn release_gpu_minimized_after() -> Option<std::time::Duration> {
    secs_from_env("STELLA_RUNE_RELEASE_GPU_MINIMIZED_AFTER_S", std::time::Duration::from_secs(30))
}

/// The seconds `key` sets (0 never), or `default`.
fn secs_from_env(key: &str, default: std::time::Duration) -> Option<std::time::Duration> {
    match std::env::var(key).ok().and_then(|s| s.trim().parse::<f64>().ok()) {
        Some(secs) if secs == 0.0 => None,
        Some(secs) => Some(std::time::Duration::try_from_secs_f64(secs).unwrap_or(default)),
        None => Some(default),
    }
}
