use std::ffi::CStr;
use std::io;

use super::{OsInfo, Rusage};

pub fn ppid() -> u32 {
    // SAFETY: getppid has no preconditions.
    unsafe { libc::getppid() as u32 }
}

fn cstr(buf: &[libc::c_char]) -> String {
    // SAFETY: the OS NUL-terminates these fixed buffers.
    unsafe { CStr::from_ptr(buf.as_ptr()) }.to_string_lossy().into_owned()
}

pub fn os_info() -> OsInfo {
    // SAFETY: plain libc queries into owned buffers.
    unsafe {
        let mut u: libc::utsname = std::mem::zeroed();
        libc::uname(&mut u);
        let uid = libc::getuid();
        let (mut username, mut homedir, mut shell) = (String::new(), String::new(), None);
        let mut pw: libc::passwd = std::mem::zeroed();
        let mut buf = vec![0 as libc::c_char; 16 << 10];
        let mut out = std::ptr::null_mut();
        if libc::getpwuid_r(uid, &mut pw, buf.as_mut_ptr(), buf.len(), &mut out) == 0 && !out.is_null() {
            username = CStr::from_ptr(pw.pw_name).to_string_lossy().into_owned();
            homedir = CStr::from_ptr(pw.pw_dir).to_string_lossy().into_owned();
            shell = (!pw.pw_shell.is_null()).then(|| CStr::from_ptr(pw.pw_shell).to_string_lossy().into_owned());
        }
        if let Some(home) = crate::core::get_env("HOME").filter(|h| !h.is_empty()) {
            homedir = home;
        }
        let mut host = [0 as libc::c_char; 256];
        libc::gethostname(host.as_mut_ptr(), host.len());
        OsInfo {
            uid,
            gid: libc::getgid(),
            hostname: cstr(&host),
            homedir,
            username,
            shell,
            release: cstr(&u.release),
            version: cstr(&u.version),
            totalmem: totalmem(),
            cpu_model: cpu_model(),
        }
    }
}

#[cfg(target_os = "linux")]
fn totalmem() -> u64 {
    // SAFETY: sysinfo fills the struct.
    unsafe {
        let mut s: libc::sysinfo = std::mem::zeroed();
        if libc::sysinfo(&mut s) == 0 { s.totalram as u64 * s.mem_unit as u64 } else { 0 }
    }
}

#[cfg(target_os = "macos")]
fn sysctl_bytes(name: &CStr) -> Vec<u8> {
    let mut len = 0usize;
    // SAFETY: the first call sizes, the second fills a buffer of that size.
    unsafe {
        if libc::sysctlbyname(name.as_ptr(), std::ptr::null_mut(), &mut len, std::ptr::null_mut(), 0) != 0 {
            return Vec::new();
        }
        let mut buf = vec![0u8; len];
        if libc::sysctlbyname(name.as_ptr(), buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) != 0 {
            return Vec::new();
        }
        buf.truncate(len);
        buf
    }
}

#[cfg(target_os = "macos")]
fn totalmem() -> u64 {
    let b = sysctl_bytes(c"hw.memsize");
    b.get(..8).map_or(0, |b| u64::from_ne_bytes(b.try_into().unwrap_or_default()))
}

#[cfg(target_os = "macos")]
fn cpu_model() -> String {
    let b = sysctl_bytes(c"machdep.cpu.brand_string");
    String::from_utf8_lossy(b.split(|&c| c == 0).next().unwrap_or_default()).into_owned()
}

#[cfg(target_os = "linux")]
fn cpu_model() -> String {
    let text = std::fs::read_to_string("/proc/cpuinfo").unwrap_or_default();
    text.lines().find_map(|l| l.strip_prefix("model name").and_then(|r| r.split_once(':')).map(|(_, v)| v.trim().to_owned())).unwrap_or_default()
}

#[cfg(not(feature = "intl"))]
pub fn time_zone() -> String {
    if let Some(tz) = crate::core::get_env("TZ").filter(|t| !t.is_empty()) {
        return tz.trim_start_matches(':').to_owned();
    }
    std::fs::read_link("/etc/localtime")
        .ok()
        .and_then(|p| p.to_string_lossy().split_once("zoneinfo/").map(|(_, z)| z.to_owned()))
        .or_else(|| std::fs::read_to_string("/etc/timezone").ok().map(|s| s.trim().to_owned()))
        .unwrap_or_else(|| "UTC".into())
}

pub fn locale() -> String {
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Some(v) = crate::core::get_env(var).filter(|v| !v.is_empty()) {
            return super::bcp47(&v);
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(l) = mac_locale() {
        return l;
    }
    "en-US".into()
}

#[cfg(target_os = "macos")]
fn mac_locale() -> Option<String> {
    let id = objc2_foundation::NSLocale::currentLocale().localeIdentifier().to_string();
    (!id.is_empty()).then(|| super::bcp47(&id))
}

#[cfg(target_os = "linux")]
pub fn rss() -> u64 {
    let statm = std::fs::read_to_string("/proc/self/statm").unwrap_or_default();
    let pages: u64 = statm.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    // SAFETY: sysconf has no preconditions.
    pages * unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as u64
}

#[cfg(target_os = "macos")]
pub fn rss() -> u64 {
    // SAFETY: proc_pidinfo fills a proc_taskinfo of the given size.
    unsafe {
        let mut info: libc::proc_taskinfo = std::mem::zeroed();
        let size = std::mem::size_of::<libc::proc_taskinfo>() as i32;
        if libc::proc_pidinfo(libc::getpid(), libc::PROC_PIDTASKINFO, 0, (&mut info as *mut libc::proc_taskinfo).cast(), size) == size {
            info.pti_resident_size
        } else {
            0
        }
    }
}

pub fn rusage() -> Rusage {
    // SAFETY: getrusage fills the struct.
    let r = unsafe {
        let mut r: libc::rusage = std::mem::zeroed();
        libc::getrusage(libc::RUSAGE_SELF, &mut r);
        r
    };
    let us = |t: libc::timeval| t.tv_sec as f64 * 1e6 + t.tv_usec as f64;
    let max_rss = if cfg!(target_os = "macos") { r.ru_maxrss as f64 / 1024.0 } else { r.ru_maxrss as f64 };
    Rusage {
        user_us: us(r.ru_utime),
        system_us: us(r.ru_stime),
        max_rss_kb: max_rss,
        minor_faults: r.ru_minflt as f64,
        major_faults: r.ru_majflt as f64,
        fs_read: r.ru_inblock as f64,
        fs_write: r.ru_oublock as f64,
        voluntary_switches: r.ru_nvcsw as f64,
        involuntary_switches: r.ru_nivcsw as f64,
    }
}

pub const SIGNALS: &[(&str, i32)] = &[
    ("SIGHUP", libc::SIGHUP),
    ("SIGINT", libc::SIGINT),
    ("SIGQUIT", libc::SIGQUIT),
    ("SIGILL", libc::SIGILL),
    ("SIGTRAP", libc::SIGTRAP),
    ("SIGABRT", libc::SIGABRT),
    ("SIGBUS", libc::SIGBUS),
    ("SIGFPE", libc::SIGFPE),
    ("SIGKILL", libc::SIGKILL),
    ("SIGUSR1", libc::SIGUSR1),
    ("SIGSEGV", libc::SIGSEGV),
    ("SIGUSR2", libc::SIGUSR2),
    ("SIGPIPE", libc::SIGPIPE),
    ("SIGALRM", libc::SIGALRM),
    ("SIGTERM", libc::SIGTERM),
    ("SIGCHLD", libc::SIGCHLD),
    ("SIGCONT", libc::SIGCONT),
    ("SIGSTOP", libc::SIGSTOP),
    ("SIGTSTP", libc::SIGTSTP),
    ("SIGTTIN", libc::SIGTTIN),
    ("SIGTTOU", libc::SIGTTOU),
    ("SIGURG", libc::SIGURG),
    ("SIGXCPU", libc::SIGXCPU),
    ("SIGXFSZ", libc::SIGXFSZ),
    ("SIGVTALRM", libc::SIGVTALRM),
    ("SIGPROF", libc::SIGPROF),
    ("SIGWINCH", libc::SIGWINCH),
    ("SIGIO", libc::SIGIO),
    ("SIGSYS", libc::SIGSYS),
];

pub fn kill(pid: i32, sig: i32) -> io::Result<()> {
    // SAFETY: kill has no memory preconditions.
    if unsafe { libc::kill(pid, sig) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

pub struct SignalStream(tokio::signal::unix::Signal);

impl SignalStream {
    pub async fn recv(&mut self) -> Option<()> {
        self.0.recv().await
    }
}

pub fn signal_stream(name: &str) -> io::Result<SignalStream> {
    let n = SIGNALS.iter().find(|(s, _)| *s == name).map(|(_, n)| *n).ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
    tokio::signal::unix::signal(tokio::signal::unix::SignalKind::from_raw(n)).map(SignalStream)
}

pub fn set_priority(pid: i32, priority: i32) -> io::Result<()> {
    // SAFETY: setpriority has no memory preconditions.
    if unsafe { libc::setpriority(libc::PRIO_PROCESS, pid as libc::id_t, priority) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

pub fn get_priority(pid: i32) -> io::Result<i32> {
    // SAFETY: errno is reset first because -1 is also a valid priority.
    unsafe {
        *errno() = 0;
        let p = libc::getpriority(libc::PRIO_PROCESS, pid as libc::id_t);
        if p == -1 && *errno() != 0 { Err(io::Error::last_os_error()) } else { Ok(p) }
    }
}

#[cfg(target_os = "linux")]
unsafe fn errno() -> *mut i32 {
    // SAFETY: the thread's errno slot.
    unsafe { libc::__errno_location() }
}

#[cfg(target_os = "macos")]
unsafe fn errno() -> *mut i32 {
    // SAFETY: the thread's errno slot.
    unsafe { libc::__error() }
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn trim_heap() {
    // SAFETY: malloc_trim only returns free pages.
    unsafe { libc::malloc_trim(0) };
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub fn trim_heap() {}
pub fn kill_pid(pid: u32, sig: i32) {
    let _ = kill(pid as i32, sig);
}
