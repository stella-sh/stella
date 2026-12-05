use std::io;

use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, FILETIME, HANDLE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows_sys::Win32::System::SystemInformation::{ComputerNamePhysicalDnsHostname, GetComputerNameExW, GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::{
    ABOVE_NORMAL_PRIORITY_CLASS, BELOW_NORMAL_PRIORITY_CLASS, GetCurrentProcess, GetCurrentProcessId, GetExitCodeProcess, GetPriorityClass, GetProcessIoCounters, GetProcessTimes,
    HIGH_PRIORITY_CLASS, IDLE_PRIORITY_CLASS, IO_COUNTERS, NORMAL_PRIORITY_CLASS, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION, PROCESS_TERMINATE,
    REALTIME_PRIORITY_CLASS, SetPriorityClass, TerminateProcess,
};
use windows_sys::Win32::System::Time::{DYNAMIC_TIME_ZONE_INFORMATION, GetDynamicTimeZoneInformation};

use super::{OsInfo, Rusage};
use crate::error::NodeError;

pub(crate) fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

pub(crate) fn from_wide(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

pub fn ppid() -> u32 {
    // SAFETY: Toolhelp walks a snapshot it owns; the handle is closed after.
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap.is_null() || snap as isize == -1 {
            return 0;
        }
        let me = GetCurrentProcessId();
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut parent = 0;
        let mut ok = Process32FirstW(snap, &mut entry) != 0;
        while ok {
            if entry.th32ProcessID == me {
                parent = entry.th32ParentProcessID;
                break;
            }
            ok = Process32NextW(snap, &mut entry) != 0;
        }
        CloseHandle(snap);
        parent
    }
}

fn registry(key: &str, value: &str) -> Option<String> {
    crate::platform::registry_string("HKLM", key, value).ok().flatten()
}

pub fn os_info() -> OsInfo {
    let mut host = [0u16; 256];
    let mut len = host.len() as u32;
    // SAFETY: buffers are sized by `len`.
    unsafe { GetComputerNameExW(ComputerNamePhysicalDnsHostname, host.as_mut_ptr(), &mut len) };
    let mut mem: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    mem.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    // SAFETY: dwLength is set.
    unsafe { GlobalMemoryStatusEx(&mut mem) };
    let nt = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let build = registry(nt, "CurrentBuildNumber").unwrap_or_default();
    let major = crate::platform::registry_dword("HKLM", nt, "CurrentMajorVersionNumber").unwrap_or(10);
    let minor = crate::platform::registry_dword("HKLM", nt, "CurrentMinorVersionNumber").unwrap_or(0);
    let mut product = registry(nt, "ProductName").unwrap_or_else(|| "Windows".into());
    if build.parse::<u32>().is_ok_and(|b| b >= 22000) {
        product = product.replacen("Windows 10", "Windows 11", 1);
    }
    OsInfo {
        uid: u32::MAX,
        gid: u32::MAX,
        hostname: String::from_utf16_lossy(&host[..len as usize]),
        homedir: crate::core::get_env("USERPROFILE").unwrap_or_else(|| "C:\\".into()),
        username: crate::core::get_env("USERNAME").unwrap_or_default(),
        shell: None,
        release: format!("{major}.{minor}.{build}"),
        version: product,
        totalmem: mem.ullTotalPhys,
        cpu_model: registry(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0", "ProcessorNameString").map(|s| s.trim().to_owned()).unwrap_or_default(),
    }
}

pub fn time_zone() -> String {
    if let Some(tz) = crate::core::get_env("TZ").filter(|t| !t.is_empty()) {
        return tz;
    }
    let mut info: DYNAMIC_TIME_ZONE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: fills the struct.
    unsafe { GetDynamicTimeZoneInformation(&mut info) };
    crate::tz::windows_to_iana(&from_wide(&info.TimeZoneKeyName)).unwrap_or_else(|| "UTC".to_owned())
}

pub fn locale() -> String {
    let mut buf = [0u16; 85];
    // SAFETY: the buffer holds LOCALE_NAME_MAX_LENGTH characters.
    let n = unsafe { windows_sys::Win32::Globalization::GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
    if n > 1 { from_wide(&buf) } else { "en-US".into() }
}

fn memory() -> PROCESS_MEMORY_COUNTERS {
    let mut m: PROCESS_MEMORY_COUNTERS = unsafe { std::mem::zeroed() };
    m.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    // SAFETY: cb is set; the pseudo handle needs no closing.
    unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut m, m.cb) };
    m
}

pub fn rss() -> u64 {
    memory().WorkingSetSize as u64
}

fn ft_us(t: FILETIME) -> f64 {
    (((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64) as f64 / 10.0
}

pub fn rusage() -> Rusage {
    let z = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut c, mut e, mut k, mut u) = (z, z, z, z);
    let mut io: IO_COUNTERS = unsafe { std::mem::zeroed() };
    // SAFETY: out-params on the current process pseudo handle.
    unsafe {
        GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u);
        GetProcessIoCounters(GetCurrentProcess(), &mut io);
    }
    let m = memory();
    Rusage {
        user_us: ft_us(u),
        system_us: ft_us(k),
        max_rss_kb: m.PeakWorkingSetSize as f64 / 1024.0,
        minor_faults: m.PageFaultCount as f64,
        fs_read: io.ReadOperationCount as f64,
        fs_write: io.WriteOperationCount as f64,
        ..Rusage::default()
    }
}

pub const SIGNALS: &[(&str, i32)] = &[
    ("SIGHUP", 1),
    ("SIGINT", 2),
    ("SIGQUIT", 3),
    ("SIGILL", 4),
    ("SIGFPE", 8),
    ("SIGKILL", 9),
    ("SIGSEGV", 11),
    ("SIGTERM", 15),
    ("SIGBREAK", 21),
    ("SIGABRT", 22),
    ("SIGWINCH", 28),
];

fn esrch() -> io::Error {
    io::Error::other(NodeError::sys("ESRCH", "kill", None, None))
}

pub fn kill(pid: i32, sig: i32) -> io::Result<()> {
    if !SIGNALS.iter().any(|(_, n)| *n == sig) && sig != 0 {
        return Err(io::Error::other(NodeError::sys("ENOSYS", "kill", None, None)));
    }
    // SAFETY: the opened handle is closed on every path.
    unsafe {
        let access = if sig == 0 { PROCESS_QUERY_LIMITED_INFORMATION } else { PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION };
        let h: HANDLE = OpenProcess(access, 0, pid as u32);
        if h.is_null() {
            let e = io::Error::last_os_error();
            return Err(if e.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) { esrch() } else { e });
        }
        let mut code = 0u32;
        let alive = GetExitCodeProcess(h, &mut code) != 0 && code == 259;
        let r = if !alive {
            Err(esrch())
        } else if sig == 0 || TerminateProcess(h, 1) != 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        };
        CloseHandle(h);
        r
    }
}

pub enum SignalStream {
    CtrlC(tokio::signal::windows::CtrlC),
    CtrlBreak(tokio::signal::windows::CtrlBreak),
    CtrlClose(tokio::signal::windows::CtrlClose),
    Never,
}

impl SignalStream {
    pub async fn recv(&mut self) -> Option<()> {
        match self {
            SignalStream::CtrlC(s) => s.recv().await,
            SignalStream::CtrlBreak(s) => s.recv().await,
            SignalStream::CtrlClose(s) => s.recv().await,
            SignalStream::Never => std::future::pending().await,
        }
    }
}

pub fn signal_stream(name: &str) -> io::Result<SignalStream> {
    Ok(match name {
        "SIGINT" => SignalStream::CtrlC(tokio::signal::windows::ctrl_c()?),
        "SIGBREAK" => SignalStream::CtrlBreak(tokio::signal::windows::ctrl_break()?),
        "SIGHUP" => SignalStream::CtrlClose(tokio::signal::windows::ctrl_close()?),
        _ => SignalStream::Never,
    })
}

fn open_for(pid: i32, access: u32) -> io::Result<HANDLE> {
    // SAFETY: pid 0 means this process (a pseudo handle that needs no close).
    unsafe {
        if pid == 0 {
            return Ok(GetCurrentProcess());
        }
        let h = OpenProcess(access, 0, pid as u32);
        if h.is_null() { Err(io::Error::last_os_error()) } else { Ok(h) }
    }
}

pub fn set_priority(pid: i32, priority: i32) -> io::Result<()> {
    let class = match priority {
        p if p < -14 => REALTIME_PRIORITY_CLASS,
        p if p < -7 => HIGH_PRIORITY_CLASS,
        p if p < 0 => ABOVE_NORMAL_PRIORITY_CLASS,
        p if p < 10 => NORMAL_PRIORITY_CLASS,
        p if p < 19 => BELOW_NORMAL_PRIORITY_CLASS,
        _ => IDLE_PRIORITY_CLASS,
    };
    let h = open_for(pid, PROCESS_SET_INFORMATION)?;
    // SAFETY: valid handle, closed unless it is the pseudo handle.
    unsafe {
        let ok = SetPriorityClass(h, class) != 0;
        let err = io::Error::last_os_error();
        if pid != 0 {
            CloseHandle(h);
        }
        if ok { Ok(()) } else { Err(err) }
    }
}

pub fn get_priority(pid: i32) -> io::Result<i32> {
    let h = open_for(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
    // SAFETY: as above.
    unsafe {
        let class = GetPriorityClass(h);
        let err = io::Error::last_os_error();
        if pid != 0 {
            CloseHandle(h);
        }
        Ok(match class {
            0 => return Err(err),
            REALTIME_PRIORITY_CLASS => -20,
            HIGH_PRIORITY_CLASS => -14,
            ABOVE_NORMAL_PRIORITY_CLASS => -7,
            BELOW_NORMAL_PRIORITY_CLASS => 10,
            IDLE_PRIORITY_CLASS => 19,
            _ => 0,
        })
    }
}

pub fn trim_heap() {}
pub fn kill_pid(pid: u32, sig: i32) {
    let _ = kill(pid as i32, if sig == 0 { 15 } else { sig });
}

/// A directory junction (mount-point reparse point) at `link` pointing to the absolute `target`.
pub fn junction(target: &std::path::Path, link: &std::path::Path) -> io::Result<()> {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, OPEN_EXISTING};
    use windows_sys::Win32::System::IO::DeviceIoControl;
    use windows_sys::Win32::System::Ioctl::FSCTL_SET_REPARSE_POINT;
    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    let target = target.to_string_lossy();
    let target = target.strip_prefix(r"\\?\").unwrap_or(&target);
    let substitute: Vec<u16> = format!(r"\??\{target}").encode_utf16().collect();
    let print: Vec<u16> = target.encode_utf16().collect();
    let names = (substitute.len() + print.len() + 2) * 2;
    let mut buf: Vec<u8> = Vec::with_capacity(16 + names);
    buf.extend(IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes());
    buf.extend(((8 + names) as u16).to_le_bytes());
    buf.extend(0u16.to_le_bytes());
    buf.extend(0u16.to_le_bytes());
    buf.extend(((substitute.len() * 2) as u16).to_le_bytes());
    buf.extend((((substitute.len() + 1) * 2) as u16).to_le_bytes());
    buf.extend(((print.len() * 2) as u16).to_le_bytes());
    for c in substitute.iter().chain(&[0]).chain(print.iter()).chain(&[0]) {
        buf.extend(c.to_le_bytes());
    }
    std::fs::create_dir(link)?;
    let path = wide(&link.to_string_lossy());
    // SAFETY: the handle is opened on the directory just created and closed below; buf is a complete REPARSE_DATA_BUFFER.
    let result = unsafe {
        let h = CreateFileW(path.as_ptr(), GENERIC_WRITE, 0, std::ptr::null(), OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, std::ptr::null_mut());
        if h == INVALID_HANDLE_VALUE {
            Err(io::Error::last_os_error())
        } else {
            let mut returned = 0u32;
            let ok = DeviceIoControl(h, FSCTL_SET_REPARSE_POINT, buf.as_ptr().cast(), buf.len() as u32, std::ptr::null_mut(), 0, &mut returned, std::ptr::null_mut());
            let r = if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) };
            CloseHandle(h);
            r
        }
    };
    if result.is_err() {
        let _ = std::fs::remove_dir(link);
    }
    result
}