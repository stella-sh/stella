//! `core`: process info, environment, stdio, resource usage, signals, priority.

use std::io::Write;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use crate::error::{NodeError, Result};

pub struct Info {
    pub pid: u32,
    pub ppid: u32,
    pub platform: &'static str,
    pub arch: &'static str,
    pub exec_path: String,
    pub argv: Vec<String>,
    pub uid: u32,
    pub gid: u32,
    pub hostname: String,
    pub homedir: String,
    pub tmpdir: String,
    pub username: String,
    pub shell: Option<String>,
    pub os_release: String,
    pub os_type: &'static str,
    pub os_version: String,
    pub totalmem: f64,
    pub cpu_count: u32,
    pub cpu_model: String,
    pub time_zone: String,
    pub locale: String,
}

pub const PLATFORM: &str = if cfg!(windows) {
    "win32"
} else if cfg!(target_os = "macos") {
    "darwin"
} else {
    "linux"
};
pub const ARCH: &str = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };

pub fn info() -> Info {
    let os = crate::sys::os_info();
    Info {
        pid: std::process::id(),
        ppid: crate::sys::ppid(),
        platform: PLATFORM,
        arch: ARCH,
        exec_path: std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
        argv: std::env::args_os().map(|a| a.to_string_lossy().into_owned()).collect(),
        uid: os.uid,
        gid: os.gid,
        hostname: os.hostname,
        homedir: os.homedir,
        tmpdir: tmpdir(),
        username: os.username,
        shell: os.shell,
        os_release: os.release,
        os_type: if cfg!(windows) {
            "Windows_NT"
        } else if cfg!(target_os = "macos") {
            "Darwin"
        } else {
            "Linux"
        },
        os_version: os.version,
        totalmem: os.totalmem as f64,
        cpu_count: std::thread::available_parallelism().map_or(1, |n| n.get() as u32),
        cpu_model: os.cpu_model,
        time_zone: time_zone(),
        locale: crate::sys::locale(),
    }
}

fn tmpdir() -> String {
    let vars: &[&str] = if cfg!(windows) { &["TEMP", "TMP"] } else { &["TMPDIR", "TMP", "TEMP"] };
    let found = vars.iter().find_map(|v| get_env(v).filter(|s| !s.is_empty()));
    let dir = found.unwrap_or_else(|| std::env::temp_dir().to_string_lossy().into_owned());
    let trimmed = dir.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() { "/".into() } else { trimmed.into() }
}

/// The environment children inherit. Kept here instead of in libc's `environ`: `setenv` while other threads read the
/// environment (getaddrinfo, TLS, the GPU driver) is undefined behaviour on glibc.
static ENV: OnceLock<RwLock<Vec<(String, String)>>> = OnceLock::new();

fn env_table() -> &'static RwLock<Vec<(String, String)>> {
    ENV.get_or_init(|| RwLock::new(std::env::vars_os().map(|(k, v)| (k.to_string_lossy().into_owned(), v.to_string_lossy().into_owned())).collect()))
}

fn same_key(a: &str, b: &str) -> bool {
    if cfg!(windows) { a.eq_ignore_ascii_case(b) } else { a == b }
}

pub fn env() -> Vec<String> {
    env_table().read().unwrap_or_else(|e| e.into_inner()).iter().map(|(k, v)| format!("{k}={v}")).collect()
}

pub fn env_pairs() -> Vec<(String, String)> {
    env_table().read().unwrap_or_else(|e| e.into_inner()).clone()
}

pub fn get_env(key: &str) -> Option<String> {
    env_table().read().unwrap_or_else(|e| e.into_inner()).iter().find(|(k, _)| same_key(k, key)).map(|(_, v)| v.clone())
}

pub fn set_env(key: &str, value: Option<&str>) {
    let mut table = env_table().write().unwrap_or_else(|e| e.into_inner());
    let at = table.iter().position(|(k, _)| same_key(k, key));
    match (at, value) {
        (Some(i), Some(v)) => table[i].1 = v.to_owned(),
        (None, Some(v)) => table.push((key.to_owned(), v.to_owned())),
        (Some(i), None) => {
            table.remove(i);
        }
        (None, None) => {}
    }
}

pub fn cwd() -> Result<String> {
    std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).map_err(|e| NodeError::io(&e, "uv_cwd", None, None))
}

pub fn chdir(dir: &str) -> Result<()> {
    std::env::set_current_dir(dir).map_err(|e| {
        let mut err = NodeError::io(&e, "chdir", Some(dir), None);
        err.message = format!("{}: {}, chdir {} -> '{dir}'", err.code, crate::error::describe(&err.code), cwd().unwrap_or_default());
        err
    })
}

pub fn write_std(fd: u8, data: &[u8]) {
    if fd == 1 {
        let mut out = std::io::stdout().lock();
        let _ = out.write_all(data);
        let _ = out.flush();
    } else {
        let _ = std::io::stderr().lock().write_all(data);
    }
}

pub struct MemoryUsage {
    pub rss: f64,
}

pub fn memory_usage() -> MemoryUsage {
    MemoryUsage { rss: crate::sys::rss() as f64 }
}

/// Microseconds of [user, system] CPU time.
pub fn cpu_usage() -> (f64, f64) {
    let r = crate::sys::rusage();
    (r.user_us, r.system_us)
}

pub fn resource_usage() -> Vec<(&'static str, f64)> {
    let r = crate::sys::rusage();
    vec![
        ("userCPUTime", r.user_us),
        ("systemCPUTime", r.system_us),
        ("maxRSS", r.max_rss_kb),
        ("sharedMemorySize", 0.0),
        ("unsharedDataSize", 0.0),
        ("unsharedStackSize", 0.0),
        ("minorPageFault", r.minor_faults),
        ("majorPageFault", r.major_faults),
        ("swappedOut", 0.0),
        ("fsRead", r.fs_read),
        ("fsWrite", r.fs_write),
        ("ipcSent", 0.0),
        ("ipcReceived", 0.0),
        ("signalsCount", 0.0),
        ("voluntaryContextSwitches", r.voluntary_switches),
        ("involuntaryContextSwitches", r.involuntary_switches),
    ]
}

fn base() -> Instant {
    static BASE: OnceLock<Instant> = OnceLock::new();
    *BASE.get_or_init(Instant::now)
}

/// [seconds, nanoseconds] on a monotonic clock.
pub fn hrtime() -> (f64, f64) {
    let d = base().elapsed() + Duration::from_secs(1);
    (d.as_secs() as f64, d.subsec_nanos() as f64)
}

/// A signal as its name and this OS's number.
pub fn signal_number(signal: &str) -> Option<i32> {
    crate::sys::SIGNALS.iter().find(|(n, _)| *n == signal).map(|(_, v)| *v)
}

pub fn signal_name(number: i32) -> Option<&'static str> {
    crate::sys::SIGNALS.iter().find(|(_, v)| *v == number).map(|(n, _)| *n)
}

pub fn parse_signal(signal: SignalArg<'_>) -> Result<i32> {
    match signal {
        SignalArg::Number(n) => Ok(n),
        SignalArg::Name(name) => signal_number(name).ok_or_else(|| NodeError::type_error("ERR_UNKNOWN_SIGNAL", format!("Unknown signal: {name}"))),
    }
}

#[derive(Clone, Copy)]
pub enum SignalArg<'a> {
    Name(&'a str),
    Number(i32),
}

pub fn kill(pid: i32, signal: SignalArg<'_>) -> Result<()> {
    let sig = parse_signal(signal)?;
    crate::sys::kill(pid, sig).map_err(|e| short_error(&e, "kill"))
}

/// Node's `errnoException` shape: message "<syscall> <CODE>".
pub fn short_error(e: &std::io::Error, syscall: &str) -> NodeError {
    let mut err = NodeError::io(e, syscall, None, None);
    err.message = format!("{syscall} {}", err.code);
    err
}

type ExitHook = Box<dyn Fn(i32) + Send + Sync>;
static EXIT_HOOK: OnceLock<ExitHook> = OnceLock::new();

/// Lets the engine shut down its own way when JS calls `process.exit`; without a hook the process exits.
pub fn set_exit_hook(hook: impl Fn(i32) + Send + Sync + 'static) {
    let _ = EXIT_HOOK.set(Box::new(hook));
}

#[cfg(feature = "intl")]
fn time_zone() -> String {
    crate::intl::system_time_zone()
}

#[cfg(not(feature = "intl"))]
fn time_zone() -> String {
    crate::sys::time_zone()
}

type ExitFn = Box<dyn Fn(i32)>;

thread_local! {
    static THREAD_EXIT: std::cell::RefCell<Option<ExitFn>> = const { std::cell::RefCell::new(None) };
}

/// On a worker's JS thread, `exit` ends that worker instead of the process.
pub fn set_thread_exit(hook: Box<dyn Fn(i32)>) {
    THREAD_EXIT.with_borrow_mut(|h| *h = Some(hook));
}

pub fn exit(code: i32) {
    let _ = std::io::stdout().flush();
    if THREAD_EXIT.with_borrow(|h| h.as_ref().map(|f| f(code)).is_some()) {
        return;
    }
    match EXIT_HOOK.get() {
        Some(hook) => hook(code),
        None => std::process::exit(code),
    }
}

pub type SignalSink = Arc<dyn Fn(&'static str) + Send + Sync>;

static SIGNAL_SINKS: Mutex<Vec<(&'static str, SignalSink, u64)>> = Mutex::new(Vec::new());
static SIGNAL_WATCHES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// How many signal watches were registered so far; a sink stamp above it was set later.
pub fn signal_watches() -> u64 {
    SIGNAL_WATCHES.load(std::sync::atomic::Ordering::Acquire)
}

/// Which watch last set the sink for `name` (changes each time a host registers it), or None while nothing listens.
pub fn signal_sink_stamp(name: &str) -> Option<u64> {
    SIGNAL_SINKS.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(n, ..)| *n == name).map(|(.., stamp)| *stamp)
}

/// Delivers each named signal to `sink` (replacing an earlier sink for that name) from the io runtime.
pub fn watch_signals(names: &[String], sink: SignalSink) -> Result<()> {
    let mut sinks = SIGNAL_SINKS.lock().unwrap_or_else(|e| e.into_inner());
    let stamp = SIGNAL_WATCHES.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
    for name in names {
        let Some((name, _)) = crate::sys::SIGNALS.iter().find(|(n, _)| n == name) else {
            return Err(NodeError::type_error("ERR_UNKNOWN_SIGNAL", format!("Unknown signal: {name}")));
        };
        let name: &'static str = name;
        if let Some(slot) = sinks.iter_mut().find(|(n, ..)| *n == name) {
            slot.1 = sink.clone();
            slot.2 = stamp;
            continue;
        }
        sinks.push((name, sink.clone(), stamp));
        let _guard = crate::rt::handle().enter();
        let mut stream = crate::sys::signal_stream(name).map_err(|e| NodeError::io(&e, "uv_signal_start", None, None))?;
        crate::rt::spawn(async move {
            while stream.recv().await.is_some() {
                let sink = SIGNAL_SINKS.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(n, ..)| *n == name).map(|(_, s, _)| s.clone());
                if let Some(sink) = sink {
                    sink(name);
                }
            }
        });
    }
    Ok(())
}

/// Hands a signal the embedder caught itself (its own sigwait thread) to the JS listeners of `process.on(name)`; false when none listens.
pub fn deliver_signal(name: &'static str) -> bool {
    let sink = SIGNAL_SINKS.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(n, ..)| *n == name).map(|(_, s, _)| s.clone());
    match sink {
        Some(sink) => {
            sink(name);
            true
        }
        None => false,
    }
}

pub fn set_priority(pid: i32, priority: i32) -> Result<()> {
    crate::sys::set_priority(pid, priority).map_err(|e| {
        let mut err = NodeError::io(&e, "uv_os_setpriority", None, None);
        err.message = format!("A system error occurred: uv_os_setpriority returned {} ({})", err.code, crate::error::describe(&err.code));
        err.code = "ERR_SYSTEM_ERROR".into();
        err
    })
}

pub fn get_priority(pid: i32) -> Result<i32> {
    crate::sys::get_priority(pid).map_err(|e| {
        let mut err = NodeError::io(&e, "uv_os_getpriority", None, None);
        err.message = format!("A system error occurred: uv_os_getpriority returned {} ({})", err.code, crate::error::describe(&err.code));
        err.code = "ERR_SYSTEM_ERROR".into();
        err
    })
}

pub fn sleep_sync(ms: f64) {
    std::thread::sleep(stella_jsvm::duration_from_ms(ms));
}

/// Returns freed native heap pages to the OS after a JS collection (Bun.shrink).
pub fn trim_native_heap() {
    crate::sys::trim_heap();
}