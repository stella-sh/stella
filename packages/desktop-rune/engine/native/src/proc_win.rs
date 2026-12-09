//! Windows children with descriptors past stderr (extra pipes, Node's IPC channel on NODE_CHANNEL_FD). The C runtime
//! rebuilds its descriptor table at startup from STARTUPINFO.lpReserved2; std::process cannot pass that table, so these
//! children start through CreateProcessW here, with their stdio on fresh named pipes as libuv does.

use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, IntoRawHandle, OwnedHandle, RawHandle};
use std::sync::Arc;

use tokio::net::windows::named_pipe::NamedPipeServer;
use windows_sys::Win32::Foundation::{DUPLICATE_SAME_ACCESS, DuplicateHandle, GENERIC_READ, GENERIC_WRITE, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, SetHandleInformation};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_CHAR, FILE_TYPE_PIPE, FILE_WRITE_ATTRIBUTES,
    GetFileType, OPEN_EXISTING, PIPE_ACCESS_DUPLEX, PIPE_ACCESS_INBOUND, PIPE_ACCESS_OUTBOUND,
};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::Pipes::{CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT};
use windows_sys::Win32::System::Threading::{
    CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, DETACHED_PROCESS, DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT,
    GetCurrentProcess, InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROCESS_INFORMATION,
    STARTF_USESHOWWINDOW, STARTF_USESTDHANDLES, STARTUPINFOEXW, UpdateProcThreadAttribute,
};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

use super::{SpawnOptions, StdioSpec};
use crate::sys::wide;

pub struct Spawned {
    pub pid: u32,
    pub process: Arc<OwnedHandle>,
    pub stdin: Option<NamedPipeServer>,
    pub stdout: Option<NamedPipeServer>,
    pub stderr: Option<NamedPipeServer>,
    pub ipc: Option<NamedPipeServer>,
    /// The parent ends of the extra pipes, by descriptor from 3.
    pub extra: Vec<Option<NamedPipeServer>>,
}

const FOPEN: u8 = 0x01;
const FPIPE: u8 = 0x08;
const FDEV: u8 = 0x40;

enum Dir {
    /// The child reads (its stdin).
    ToChild,
    /// The child writes (stdout, stderr).
    FromChild,
    Duplex,
    /// A duplex channel the child reads with overlapped I/O (libuv's IPC).
    OverlappedDuplex,
}

/// An overlapped server end for this process and the child's client end, as libuv pairs them.
fn pipe_pair(dir: Dir) -> io::Result<(NamedPipeServer, OwnedHandle)> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.subsec_nanos());
    let name = format!(r"\\.\pipe\stella-child-{}-{}-{nanos:x}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed));
    let w = wide(&name);
    // libuv reads an IPC channel with overlapped I/O only, so that child end is overlapped; other ends are not, as the
    // child may read them synchronously.
    let client_flags = if matches!(dir, Dir::OverlappedDuplex) { FILE_FLAG_OVERLAPPED } else { 0 };
    let (server_access, client_access) = match dir {
        Dir::ToChild => (PIPE_ACCESS_OUTBOUND, GENERIC_READ | FILE_WRITE_ATTRIBUTES),
        Dir::FromChild => (PIPE_ACCESS_INBOUND, GENERIC_WRITE | FILE_READ_ATTRIBUTES),
        Dir::Duplex | Dir::OverlappedDuplex => (PIPE_ACCESS_DUPLEX, GENERIC_READ | GENERIC_WRITE),
    };
    // SAFETY: a fresh, uniquely named pipe; both handles are owned right after creation.
    unsafe {
        let server = CreateNamedPipeW(
            w.as_ptr(),
            server_access | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            65536,
            65536,
            0,
            std::ptr::null(),
        );
        if server == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let server_owned = OwnedHandle::from_raw_handle(server as RawHandle);
        let client = CreateFileW(w.as_ptr(), client_access, 0, std::ptr::null(), OPEN_EXISTING, client_flags, std::ptr::null_mut());
        if client == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let client = OwnedHandle::from_raw_handle(client as RawHandle);
        let server = NamedPipeServer::from_raw_handle(server_owned.into_raw_handle())?;
        Ok((server, client))
    }
}

fn duplicate(h: HANDLE) -> io::Result<OwnedHandle> {
    let mut out: HANDLE = std::ptr::null_mut();
    // SAFETY: duplicates a handle this process holds into a new owned handle.
    unsafe {
        if DuplicateHandle(GetCurrentProcess(), h, GetCurrentProcess(), &mut out, 0, 0, DUPLICATE_SAME_ACCESS) == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(OwnedHandle::from_raw_handle(out as RawHandle))
    }
}

fn null_device(write: bool) -> io::Result<OwnedHandle> {
    let name = wide("NUL");
    // SAFETY: opens the null device; the handle is owned at once.
    unsafe {
        let h = CreateFileW(name.as_ptr(), if write { GENERIC_WRITE } else { GENERIC_READ }, FILE_SHARE_READ | FILE_SHARE_WRITE, std::ptr::null(), OPEN_EXISTING, 0, std::ptr::null_mut());
        if h == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(OwnedHandle::from_raw_handle(h as RawHandle))
    }
}

/// This process's own stdio handle for descriptor 0, 1 or 2, duplicated; the null device when it has none.
pub fn std_handle(fd: i32) -> io::Result<OwnedHandle> {
    let id = match fd {
        0 => STD_INPUT_HANDLE,
        1 => STD_OUTPUT_HANDLE,
        _ => STD_ERROR_HANDLE,
    };
    // SAFETY: a pure query; the handle is borrowed for the duplicate only.
    let h = unsafe { GetStdHandle(id) };
    if h.is_null() || h == INVALID_HANDLE_VALUE { null_device(fd != 0) } else { duplicate(h) }
}

fn crt_flags(h: &OwnedHandle) -> u8 {
    // SAFETY: a query on a live handle.
    match unsafe { GetFileType(h.as_raw_handle() as HANDLE) } {
        FILE_TYPE_PIPE => FOPEN | FPIPE,
        FILE_TYPE_CHAR => FOPEN | FDEV,
        _ => FOPEN,
    }
}

/// MSVC argv quoting (what CommandLineToArgvW and the C runtime undo).
fn quote(arg: &str, out: &mut String) {
    if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\u{b}', '"']) {
        out.push_str(arg);
        return;
    }
    out.push('"');
    let mut backslashes = 0;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            _ => {
                out.extend(std::iter::repeat_n('\\', backslashes));
                out.push(c);
                backslashes = 0;
            }
        }
    }
    out.extend(std::iter::repeat_n('\\', backslashes * 2));
    out.push('"');
}

fn env_of(o: &SpawnOptions) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = match &o.env {
        Some(list) => list
            .iter()
            .filter_map(|line| match line.strip_prefix('=') {
                Some(rest) => rest.split_once('=').map(|(k, v)| (format!("={k}"), v.to_owned())),
                None => line.split_once('=').filter(|(k, _)| !k.is_empty()).map(|(k, v)| (k.to_owned(), v.to_owned())),
            })
            .collect(),
        None => crate::core::env_pairs(),
    };
    if let Some(fd) = o.ipc_fd() {
        env.retain(|(k, _)| !k.eq_ignore_ascii_case("NODE_CHANNEL_FD") && !k.eq_ignore_ascii_case("NODE_CHANNEL_SERIALIZATION_MODE"));
        env.push(("NODE_CHANNEL_FD".into(), fd.to_string()));
        env.push(("NODE_CHANNEL_SERIALIZATION_MODE".into(), "json".into()));
    }
    // Windows wants the block sorted case-insensitively, one entry per name (the last one given wins).
    let mut seen = std::collections::HashSet::new();
    let mut unique: Vec<(String, String)> = env.into_iter().rev().filter(|(k, _)| seen.insert(k.to_uppercase())).collect();
    unique.sort_by_key(|(k, _)| k.to_uppercase());
    unique
}

/// The executable CreateProcessW runs: a path as given (".exe" added when it has no extension), or a bare name
/// searched on the child's PATH, then this process's.
fn resolve(file: &str, env: &[(String, String)]) -> io::Result<std::path::PathBuf> {
    use std::path::{Path, PathBuf};
    let with_exe = |p: PathBuf| -> Option<PathBuf> {
        if p.is_file() {
            return Some(p);
        }
        if p.extension().is_none() {
            let e = p.with_extension("exe");
            if e.is_file() {
                return Some(e);
            }
        }
        None
    };
    if file.contains(['\\', '/']) || Path::new(file).is_absolute() {
        return with_exe(PathBuf::from(file)).ok_or_else(|| io::Error::from_raw_os_error(2));
    }
    let child_path = env.iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH")).map(|(_, v)| v.clone());
    for list in [child_path, crate::core::get_env("PATH")].into_iter().flatten() {
        for dir in std::env::split_paths(&list) {
            if let Some(p) = with_exe(dir.join(file)) {
                return Ok(p);
            }
        }
    }
    Err(io::Error::from_raw_os_error(2))
}

/// Starts `o` with stdio on named pipes and the IPC pipe on CRT descriptor 3.
pub fn spawn(o: &SpawnOptions, breakaway: bool) -> io::Result<Spawned> {
    // NUL would end a field early in the NUL-terminated command line, cwd and environment block built below.
    let fields = [Some(o.file.as_str()), o.argv0.as_deref(), o.cwd.as_deref()].into_iter().flatten().chain(o.args.iter().map(String::as_str)).chain(o.env.iter().flatten().map(String::as_str));
    if fields.into_iter().any(|f| f.contains('\0')) {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    let env = env_of(o);
    let exe = resolve(&o.file, &env)?;
    let mut parent_ends: [Option<NamedPipeServer>; 3] = [None, None, None];
    let mut child_ends: Vec<Option<OwnedHandle>> = Vec::with_capacity(3 + o.extra.len());
    for (i, spec) in o.stdio.iter().enumerate() {
        let handle = match spec {
            None | Some(StdioSpec::Pipe) => {
                let (server, client) = pipe_pair(if i == 0 { Dir::ToChild } else { Dir::FromChild })?;
                parent_ends[i] = Some(server);
                client
            }
            Some(StdioSpec::Ignore) => null_device(i != 0)?,
            Some(StdioSpec::Inherit) => std_handle(i as i32)?,
            Some(StdioSpec::Std(fd)) => std_handle(*fd)?,
            Some(StdioSpec::File(owned)) => owned.try_clone()?,
            Some(StdioSpec::Ipc) => return Err(io::Error::from(io::ErrorKind::InvalidInput)),
        };
        child_ends.push(Some(handle));
    }
    let mut ipc = None;
    let mut extra = Vec::with_capacity(o.extra.len());
    for spec in &o.extra {
        let (parent, handle) = match spec {
            Some(StdioSpec::Pipe) => {
                let (server, client) = pipe_pair(Dir::Duplex)?;
                (Some(server), Some(client))
            }
            Some(StdioSpec::Ipc) => {
                let (server, client) = pipe_pair(Dir::OverlappedDuplex)?;
                ipc = Some(server);
                (None, Some(client))
            }
            Some(StdioSpec::Std(fd)) => (None, Some(std_handle(*fd)?)),
            Some(StdioSpec::File(owned)) => (None, Some(owned.try_clone()?)),
            None | Some(StdioSpec::Ignore) | Some(StdioSpec::Inherit) => (None, None),
        };
        extra.push(parent);
        child_ends.push(handle);
    }

    // The C runtime's inherited descriptor table: a count, one flag byte per descriptor, then the handles.
    let count = child_ends.len();
    let mut crt = Vec::with_capacity(4 + count * 9);
    crt.extend((count as i32).to_le_bytes());
    for h in &child_ends {
        crt.push(h.as_ref().map_or(0, crt_flags));
    }
    for h in &child_ends {
        crt.extend((h.as_ref().map_or(INVALID_HANDLE_VALUE, |h| h.as_raw_handle() as HANDLE) as usize).to_le_bytes());
    }
    let crt_len = u16::try_from(crt.len()).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;

    let mut line = String::new();
    quote(o.argv0.as_deref().unwrap_or(&o.file), &mut line);
    for a in &o.args {
        line.push(' ');
        if o.windows_verbatim_arguments {
            line.push_str(a);
        } else {
            quote(a, &mut line);
        }
    }
    let mut cmdline = wide(&line);
    let app = wide(&exe.to_string_lossy());
    let mut block: Vec<u16> = Vec::new();
    for (k, v) in &env {
        block.extend(format!("{k}={v}").encode_utf16());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    let cwd = o.cwd.as_deref().map(wide);

    let raw: Vec<HANDLE> = child_ends.iter().map(|h| h.as_ref().map_or(INVALID_HANDLE_VALUE, |h| h.as_raw_handle() as HANDLE)).collect();
    let mut unique: Vec<HANDLE> = raw.iter().copied().filter(|h| *h != INVALID_HANDLE_VALUE).collect();
    unique.sort();
    unique.dedup();
    // SAFETY: the attribute list is sized by the first call, lives until DeleteProcThreadAttributeList, and names only
    // handles in child_ends, which outlive CreateProcessW. Inheritance is switched on only around the call.
    unsafe {
        let mut size = 0usize;
        InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size);
        let mut attr_buf = vec![0u8; size];
        let attrs = attr_buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
        if InitializeProcThreadAttributeList(attrs, 1, 0, &mut size) == 0 {
            return Err(io::Error::last_os_error());
        }
        let result = (|| {
            if UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize, unique.as_ptr().cast(), unique.len() * std::mem::size_of::<HANDLE>(), std::ptr::null_mut(), std::ptr::null()) == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut si: STARTUPINFOEXW = std::mem::zeroed();
            si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
            si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            if o.windows_hide {
                si.StartupInfo.dwFlags |= STARTF_USESHOWWINDOW;
                si.StartupInfo.wShowWindow = SW_HIDE as u16;
            }
            si.StartupInfo.hStdInput = raw[0];
            si.StartupInfo.hStdOutput = raw[1];
            si.StartupInfo.hStdError = raw[2];
            si.StartupInfo.cbReserved2 = crt_len;
            si.StartupInfo.lpReserved2 = crt.as_mut_ptr();
            si.lpAttributeList = attrs;
            for h in &unique {
                SetHandleInformation(*h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            }
            let mut create = |flags: u32| {
                let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
                let ok = CreateProcessW(
                    app.as_ptr(),
                    cmdline.as_mut_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    1,
                    flags | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
                    block.as_ptr().cast(),
                    cwd.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()),
                    &si.StartupInfo,
                    &mut pi,
                );
                if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(pi) }
            };
            const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
            let flags = if o.detached { DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP } else { CREATE_NO_WINDOW };
            let pi = match create(flags | if o.detached && breakaway { CREATE_BREAKAWAY_FROM_JOB } else { 0 }) {
                Err(e) if o.detached && breakaway && e.kind() == io::ErrorKind::PermissionDenied => create(flags),
                other => other,
            };
            for h in &unique {
                SetHandleInformation(*h, HANDLE_FLAG_INHERIT, 0);
            }
            pi
        })();
        DeleteProcThreadAttributeList(attrs);
        let pi = result?;
        drop(OwnedHandle::from_raw_handle(pi.hThread as RawHandle));
        let process = Arc::new(OwnedHandle::from_raw_handle(pi.hProcess as RawHandle));
        drop(child_ends);
        let [stdin, stdout, stderr] = parent_ends;
        Ok(Spawned { pid: pi.dwProcessId, process, stdin, stdout, stderr, ipc, extra })
    }
}