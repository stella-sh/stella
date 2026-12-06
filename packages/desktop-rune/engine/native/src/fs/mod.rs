//! `fs`: file system calls with Node's semantics and errors. Flags arrive as Linux `O_*` bits on every OS
//! (the shim's `fs.constants`) and are decoded here.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use crate::error::{NodeError, Result};

pub mod watch;

fn err(e: io::Error, syscall: &str, path: &str) -> NodeError {
    NodeError::io(&e, syscall, Some(path), None)
}

fn err2(e: io::Error, syscall: &str, path: &str, dest: &str) -> NodeError {
    NodeError::io(&e, syscall, Some(path), Some(dest))
}

pub type Stat = [f64; 14];

pub const O_WRONLY: u32 = 0o1;
pub const O_RDWR: u32 = 0o2;
pub const O_CREAT: u32 = 0o100;
pub const O_EXCL: u32 = 0o200;
pub const O_NOCTTY: u32 = 0o400;
pub const O_TRUNC: u32 = 0o1000;
pub const O_APPEND: u32 = 0o2000;
pub const O_NONBLOCK: u32 = 0o4000;
pub const O_DIRECTORY: u32 = 0o200000;
pub const O_NOFOLLOW: u32 = 0o400000;
pub const O_SYNC: u32 = 0o4010000;

pub const COPYFILE_EXCL: u32 = 1;

fn options(flags: u32, mode: u32) -> OpenOptions {
    let mut o = OpenOptions::new();
    match flags & 3 {
        0 => o.read(true),
        1 => o.write(true),
        _ => o.read(true).write(true),
    };
    if flags & O_APPEND != 0 {
        o.append(true);
    }
    if flags & O_CREAT != 0 {
        if flags & O_EXCL != 0 {
            o.create_new(true);
        } else {
            o.create(true);
        }
    }
    if flags & O_TRUNC != 0 {
        o.truncate(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(mode);
        let mut custom = 0;
        if flags & O_NOFOLLOW != 0 {
            custom |= libc::O_NOFOLLOW;
        }
        if flags & O_DIRECTORY != 0 {
            custom |= libc::O_DIRECTORY;
        }
        if flags & O_NONBLOCK != 0 {
            custom |= libc::O_NONBLOCK;
        }
        if flags & O_NOCTTY != 0 {
            custom |= libc::O_NOCTTY;
        }
        if flags & O_SYNC == O_SYNC {
            custom |= libc::O_SYNC;
        }
        o.custom_flags(custom);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        if flags & O_CREAT != 0 && mode & 0o200 == 0 {
            o.attributes(windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_READONLY);
        }
        o.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS);
    }
    o
}

pub fn stat(path: &str, follow: bool) -> Result<Stat> {
    let syscall = if follow { "stat" } else { "lstat" };
    stat_path(Path::new(path), follow).map_err(|e| err(e, syscall, path))
}

/// `None` when the path doesn't exist (`throwIfNoEntry: false`); other failures still throw.
pub fn stat_opt(path: &str, follow: bool) -> Result<Option<Stat>> {
    match stat_path(Path::new(path), follow) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == io::ErrorKind::NotFound || e.kind() == io::ErrorKind::NotADirectory => Ok(None),
        Err(e) => Err(err(e, if follow { "stat" } else { "lstat" }, path)),
    }
}

#[cfg(unix)]
fn stat_path(path: &Path, follow: bool) -> io::Result<Stat> {
    let m = if follow { fs::metadata(path)? } else { fs::symlink_metadata(path)? };
    Ok(stat_of(&m))
}

#[cfg(unix)]
fn stat_of(m: &fs::Metadata) -> Stat {
    use std::os::unix::fs::MetadataExt;
    let ms = |s: i64, ns: i64| s as f64 * 1000.0 + ns as f64 / 1e6;
    let birth = m.created().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0.0, |d| d.as_secs_f64() * 1000.0);
    [
        m.dev() as f64,
        m.ino() as f64,
        m.mode() as f64,
        m.nlink() as f64,
        m.uid() as f64,
        m.gid() as f64,
        m.rdev() as f64,
        m.size() as f64,
        m.blksize() as f64,
        m.blocks() as f64,
        ms(m.atime(), m.atime_nsec()),
        ms(m.mtime(), m.mtime_nsec()),
        ms(m.ctime(), m.ctime_nsec()),
        birth,
    ]
}

#[cfg(windows)]
fn stat_path(path: &Path, follow: bool) -> io::Result<Stat> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES};
    let mut o = OpenOptions::new();
    o.access_mode(FILE_READ_ATTRIBUTES).share_mode(7);
    o.custom_flags(FILE_FLAG_BACKUP_SEMANTICS | if follow { 0 } else { FILE_FLAG_OPEN_REPARSE_POINT });
    let f = o.open(path)?;
    stat_handle(&f)
}

#[cfg(windows)]
fn stat_handle(f: &File) -> io::Result<Stat> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT, GetFileInformationByHandle,
    };
    let mut i: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: a valid open handle and an out-struct.
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut i) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let ft = |t: windows_sys::Win32::Foundation::FILETIME| ((((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64) as f64 / 10_000.0) - 11_644_473_600_000.0;
    let readonly = i.dwFileAttributes & FILE_ATTRIBUTE_READONLY != 0;
    let perm = if readonly { 0o444 } else { 0o666 };
    let mode = if i.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        0o120000 | perm
    } else if i.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
        0o40000 | perm
    } else {
        0o100000 | perm
    };
    let size = ((i.nFileSizeHigh as u64) << 32 | i.nFileSizeLow as u64) as f64;
    Ok([
        i.dwVolumeSerialNumber as f64,
        ((i.nFileIndexHigh as u64) << 32 | i.nFileIndexLow as u64) as f64,
        mode as f64,
        i.nNumberOfLinks as f64,
        0.0,
        0.0,
        0.0,
        size,
        4096.0,
        (size / 4096.0).ceil() * 8.0,
        ft(i.ftLastAccessTime),
        ft(i.ftLastWriteTime),
        ft(i.ftLastWriteTime),
        ft(i.ftCreationTime),
    ])
}

pub fn access(path: &str, mode: u32) -> bool {
    #[cfg(unix)]
    {
        let Ok(c) = std::ffi::CString::new(path) else { return false };
        // SAFETY: a NUL-terminated path.
        unsafe { libc::access(c.as_ptr(), mode as i32) == 0 }
    }
    #[cfg(windows)]
    {
        match fs::metadata(path) {
            Ok(m) => mode & 2 == 0 || m.is_dir() || !m.permissions().readonly(),
            Err(_) => false,
        }
    }
}

pub fn access_check(path: &str, mode: u32) -> Result<()> {
    if access(path, mode) {
        return Ok(());
    }
    match fs::symlink_metadata(path) {
        Err(e) => Err(err(e, "access", path)),
        Ok(_) => Err(NodeError::sys(if cfg!(windows) { "EPERM" } else { "EACCES" }, "access", Some(path), None)),
    }
}

pub fn read_file(path: &str) -> Result<Vec<u8>> {
    let mut f = File::open(path).map_err(|e| {
        // Windows refuses to open a directory as a file (access denied); Node reports the read as EISDIR.
        if cfg!(windows) && e.kind() == io::ErrorKind::PermissionDenied && Path::new(path).is_dir() {
            return NodeError::sys("EISDIR", "read", None, None);
        }
        err(e, "open", path)
    })?;
    let hint = f.metadata().map(|m| m.len() as usize).unwrap_or(0);
    let mut out = Vec::with_capacity(hint);
    f.read_to_end(&mut out).map_err(|e| err(e, "read", path))?;
    Ok(out)
}

pub fn read_file_utf8(path: &str) -> Result<String> {
    let bytes = read_file(path)?;
    Ok(String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

pub fn write_file(path: &str, data: &[u8], flags: u32, mode: u32) -> Result<()> {
    let mut f = options(flags, mode).open(path).map_err(|e| err(e, "open", path))?;
    f.write_all(data).map_err(|e| err(e, "write", path))
}

pub fn open(path: &str, flags: u32, mode: u32) -> Result<File> {
    options(flags, mode).open(path).map_err(|e| err(e, "open", path))
}

pub fn fd_err(e: io::Error, syscall: &str) -> NodeError {
    NodeError::io(&e, syscall, None, None)
}

pub fn fstat(f: &File) -> Result<Stat> {
    #[cfg(unix)]
    let r = f.metadata().map(|m| stat_of(&m));
    #[cfg(windows)]
    let r = stat_handle(f);
    r.map_err(|e| fd_err(e, "fstat"))
}

/// Reads at `position` (or the cursor when negative) into `target`.
pub fn read(f: &File, target: &mut [u8], position: i64) -> Result<usize> {
    fd::read_at(f, target, position).map_err(|e| fd_err(e, "read"))
}

/// One write, which may be partial (`fs.write`).
pub fn write(f: &File, data: &[u8], position: i64) -> Result<usize> {
    fd::write_at(f, data, position).map_err(|e| fd_err(e, "write"))
}

/// Every byte or an error: `writeFile` on a descriptor, `FileHandle.writeFile`, write streams.
pub fn write_all(f: &File, data: &[u8], position: i64) -> Result<()> {
    fd::write_all_at(f, data, position).map_err(|e| fd_err(e, "write"))
}

pub fn fsync(f: &File) -> Result<()> {
    f.sync_all().map_err(|e| fd_err(e, "fsync"))
}

pub fn ftruncate(f: &File, len: u64) -> Result<()> {
    f.set_len(len).map_err(|e| fd_err(e, "ftruncate"))
}

pub fn fchmod(f: &File, mode: u32) -> Result<()> {
    f.set_permissions(permissions(mode, f.metadata().ok().as_ref())).map_err(|e| fd_err(e, "fchmod"))
}
fn permissions(mode: u32, current: Option<&fs::Metadata>) -> fs::Permissions {
    #[cfg(unix)]
    {
        let _ = current;
        use std::os::unix::fs::PermissionsExt;
        fs::Permissions::from_mode(mode)
    }
    #[cfg(windows)]
    {
        let mut p = current.map_or_else(|| fs::metadata(".").expect("cwd").permissions(), |m| m.permissions());
        p.set_readonly(mode & 0o200 == 0);
        p
    }
}

fn mkdir_one(path: &Path, mode: u32) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(mode).create(path)
    }
    #[cfg(windows)]
    {
        let _ = mode;
        fs::DirBuilder::new().create(path)
    }
}

/// The path mkdir reports as the first directory made: Node and Bun on Windows give the `\\?\` form.
fn verbatim(p: &str) -> String {
    if !cfg!(windows) || p.starts_with(r"\\?\") || p.starts_with(r"\\.\") {
        return p.to_owned();
    }
    match p.strip_prefix(r"\\") {
        Some(unc) => format!(r"\\?\UNC\{unc}"),
        None => format!(r"\\?\{p}"),
    }
}
/// Creates `path`; with `recursive`, its missing parents too, returning the first directory made.
pub fn mkdir(path: &str, recursive: bool, mode: u32) -> Result<Option<String>> {
    if !recursive {
        return mkdir_one(Path::new(path), mode).map(|_| None).map_err(|e| err(e, "mkdir", path));
    }
    let target = absolute(path);
    let mut missing = Vec::new();
    let mut at = target.as_path();
    loop {
        match fs::metadata(at) {
            Ok(m) if m.is_dir() => break,
            Ok(_) => return Err(NodeError::sys(if at == target { "EEXIST" } else { "ENOTDIR" }, "mkdir", Some(path), None)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                missing.push(at.to_path_buf());
                match at.parent() {
                    Some(p) => at = p,
                    None => break,
                }
            }
            Err(e) => return Err(err(e, "mkdir", path)),
        }
    }
    let first = missing.last().map(|p| verbatim(&p.to_string_lossy()));
    for dir in missing.iter().rev() {
        match mkdir_one(dir, mode) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists && dir.is_dir() => {}
            Err(e) => return Err(err(e, "mkdir", path)),
        }
    }
    Ok(first)
}

fn absolute(path: &str) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| PathBuf::from(path))
}

fn random_suffix() -> String {
    use std::hash::{BuildHasher, Hasher};
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let mut h = std::hash::RandomState::new().build_hasher();
    h.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos());
    let mut n = h.finish();
    (0..6)
        .map(|_| {
            let c = CHARS[(n % CHARS.len() as u64) as usize] as char;
            n /= CHARS.len() as u64;
            c
        })
        .collect()
}

pub fn mkdtemp(prefix: &str) -> Result<String> {
    for _ in 0..100 {
        let path = format!("{prefix}{}", random_suffix());
        match mkdir_one(Path::new(&path), 0o700) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(err(e, "mkdtemp", &format!("{prefix}XXXXXX"))),
        }
    }
    Err(NodeError::sys("EEXIST", "mkdtemp", Some(&format!("{prefix}XXXXXX")), None))
}

/// Entry names and, with `with_types`, their kinds: 1 file, 2 dir, 3 symlink, 4 other.
pub fn readdir(path: &str, with_types: bool) -> Result<(Vec<String>, Option<Vec<u8>>)> {
    #[cfg(target_os = "linux")]
    {
        linux_dir::read(path, with_types).map_err(|e| err(e, "scandir", path))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let entries = fs::read_dir(path).map_err(|e| err(e, "scandir", path))?;
        let mut names = Vec::new();
        let mut kinds = with_types.then(Vec::new);
        for entry in entries {
            let entry = entry.map_err(|e| err(e, "scandir", path))?;
            names.push(entry.file_name().to_string_lossy().into_owned());
            if let Some(k) = kinds.as_mut() {
                k.push(dirent_kind(entry.file_type().ok()));
            }
        }
        Ok((names, kinds))
    }
}

fn dirent_kind(t: Option<fs::FileType>) -> u8 {
    match t {
        Some(t) if t.is_symlink() => 3,
        Some(t) if t.is_file() => 1,
        Some(t) if t.is_dir() => 2,
        _ => 4,
    }
}

#[cfg(target_os = "linux")]
mod linux_dir {
    use std::ffi::CString;
    use std::io;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    const HEADER: usize = 19;

    struct Fd(i32);

    impl Drop for Fd {
        fn drop(&mut self) {
            // SAFETY: the descriptor was opened by `read` and is closed exactly once.
            unsafe { libc::close(self.0) };
        }
    }

    /// One `getdents64` pass with a 32 KiB buffer: std's `read_dir` allocates a `CString` per entry.
    pub fn read(path: &str, with_types: bool) -> io::Result<(Vec<String>, Option<Vec<u8>>)> {
        let c = CString::new(path).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        // SAFETY: `c` is a valid NUL-terminated path.
        let raw = unsafe { libc::open(c.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
        if raw < 0 {
            return Err(io::Error::last_os_error());
        }
        let fd = Fd(raw);
        let mut buf = vec![0u8; 32 * 1024];
        let mut names = Vec::new();
        let mut kinds = with_types.then(Vec::new);
        loop {
            // SAFETY: `buf` is writable for `buf.len()` bytes and `fd` is an open directory.
            let n = unsafe { libc::syscall(libc::SYS_getdents64, fd.0, buf.as_mut_ptr(), buf.len()) };
            if n < 0 {
                return Err(io::Error::last_os_error());
            }
            if n == 0 {
                break;
            }
            let mut off = 0usize;
            while off < n as usize {
                let rec = &buf[off..n as usize];
                let reclen = u16::from_ne_bytes([rec[16], rec[17]]) as usize;
                let name_field = &rec[HEADER..reclen];
                let name = &name_field[..name_field.iter().position(|&b| b == 0).unwrap_or(name_field.len())];
                off += reclen;
                if name == b"." || name == b".." {
                    continue;
                }
                if let Some(k) = kinds.as_mut() {
                    k.push(match rec[18] {
                        libc::DT_LNK => 3,
                        libc::DT_REG => 1,
                        libc::DT_DIR => 2,
                        libc::DT_UNKNOWN => {
                            let full = Path::new(path).join(std::ffi::OsStr::from_bytes(name));
                            super::dirent_kind(std::fs::symlink_metadata(full).ok().map(|m| m.file_type()))
                        }
                        _ => 4,
                    });
                }
                names.push(String::from_utf8_lossy(name).into_owned());
            }
        }
        Ok((names, kinds))
    }
}

pub fn rm(path: &str, recursive: bool, force: bool) -> Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if force && e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(err(e, "lstat", path)),
    };
    if meta.is_dir() {
        if !recursive {
            let mut e = NodeError::sys("EISDIR", "rm", Some(path), None);
            e.code = "ERR_FS_EISDIR".into();
            e.message = format!("Path is a directory: rm returned EISDIR (is a directory) {path}");
            e.name = "SystemError";
            return Err(e);
        }
        match fs::remove_dir_all(path) {
            Ok(()) => Ok(()),
            Err(e) if force && e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(err(e, "rm", path)),
        }
    } else {
        remove_entry(Path::new(path), &meta).map_err(|e| err(e, "rm", path))
    }
}

fn remove_entry(path: &Path, meta: &fs::Metadata) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY != 0 {
            return fs::remove_dir(path);
        }
        if meta.permissions().readonly() {
            let mut p = meta.permissions();
            #[expect(clippy::permissions_set_readonly_false, reason = "Windows: clears FILE_ATTRIBUTE_READONLY so the file can be deleted")]
            p.set_readonly(false);
            let _ = fs::set_permissions(path, p);
        }
    }
    #[cfg(unix)]
    let _ = meta;
    fs::remove_file(path)
}

pub fn rmdir(path: &str) -> Result<()> {
    fs::remove_dir(path).map_err(|e| err(e, "rmdir", path))
}

pub fn unlink(path: &str) -> Result<()> {
    let meta = fs::symlink_metadata(path).map_err(|e| err(e, "unlink", path))?;
    if meta.is_dir() {
        return Err(NodeError::sys(if cfg!(target_os = "linux") { "EISDIR" } else { "EPERM" }, "unlink", Some(path), None));
    }
    remove_entry(Path::new(path), &meta).map_err(|e| err(e, "unlink", path))
}

pub fn rename(from: &str, to: &str) -> Result<()> {
    fs::rename(from, to).map_err(|e| err2(e, "rename", from, to))
}

pub fn copy_file(from: &str, to: &str, flags: u32) -> Result<()> {
    if flags & COPYFILE_EXCL != 0 {
        return copy_exclusive(Path::new(from), Path::new(to)).map_err(|e| err2(e, "copyfile", from, to));
    }
    fs::copy(from, to).map(|_| ()).map_err(|e| err2(e, "copyfile", from, to))
}

/// Copies into a destination this call creates. An entry that exists, or appears while copying (a symlink included),
/// fails with EEXIST and is never opened, truncated or written.
#[cfg(unix)]
fn copy_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut src = File::open(from)?;
    let meta = src.metadata()?;
    if meta.is_dir() {
        return Err(io::Error::from_raw_os_error(libc::EISDIR));
    }
    let mode = meta.permissions().mode() & 0o7777;
    let mut dst = OpenOptions::new().write(true).create_new(true).mode(mode).open(to)?;
    let copied = io::copy(&mut src, &mut dst).and_then(|_| dst.set_permissions(fs::Permissions::from_mode(mode)));
    if let Err(e) = copied {
        drop(dst);
        let _ = fs::remove_file(to);
        return Err(e);
    }
    Ok(())
}

/// CopyFileW with bFailIfExists is the kernel's exclusive copy: it creates the destination with CREATE_NEW and copies
/// data, attributes and streams into that handle.
#[cfg(windows)]
fn copy_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    let wide = |p: &Path| p.as_os_str().encode_wide().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (f, t) = (wide(from), wide(to));
    // SAFETY: two NUL-terminated wide paths.
    if unsafe { windows_sys::Win32::Storage::FileSystem::CopyFileW(f.as_ptr(), t.as_ptr(), 1) } != 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}
/// fs.cp: files, directories (with `recursive`) and symlinks; `force` overwrites existing files.
pub fn cp(from: &str, to: &str, recursive: bool, force: bool) -> Result<()> {
    let meta = fs::symlink_metadata(from).map_err(|e| err(e, "lstat", from))?;
    if meta.is_dir() && !recursive {
        let mut e = NodeError::sys("EISDIR", "cp", Some(from), None);
        e.code = "ERR_FS_EISDIR".into();
        e.message = format!("Recursive option is required to copy a directory: cp returned EISDIR ({from} is a directory (not copied)) {from}");
        e.name = "SystemError";
        return Err(e);
    }
    if let Some(parent) = Path::new(to).parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent).map_err(|e| err2(e, "cp", from, to))?;
    }
    cp_tree(Path::new(from), Path::new(to), &meta, force).map_err(|e| err2(e, "cp", from, to))
}

fn cp_tree(from: &Path, to: &Path, meta: &fs::Metadata, force: bool) -> io::Result<()> {
    if meta.is_dir() {
        match fs::create_dir(to) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            let m = fs::symlink_metadata(entry.path())?;
            cp_tree(&entry.path(), &to.join(entry.file_name()), &m, force)?;
        }
        fs::set_permissions(to, meta.permissions())
    } else if meta.is_symlink() {
        let target = fs::read_link(from)?;
        if fs::symlink_metadata(to).is_ok() {
            if !force {
                return Ok(());
            }
            fs::remove_file(to)?;
        }
        make_symlink(&target, to, from.metadata().map(|m| m.is_dir()).unwrap_or(false))
    } else {
        if force {
            return fs::copy(from, to).map(|_| ());
        }
        match copy_exclusive(from, to) {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            r => r,
        }    }
}

fn make_symlink(target: &Path, path: &Path, dir: bool) -> io::Result<()> {
    #[cfg(unix)]
    {
        let _ = dir;
        std::os::unix::fs::symlink(target, path)
    }
    #[cfg(windows)]
    {
        if dir { std::os::windows::fs::symlink_dir(target, path) } else { std::os::windows::fs::symlink_file(target, path) }
    }
}

pub fn link(target: &str, path: &str) -> Result<()> {
    fs::hard_link(target, path).map_err(|e| err2(e, "link", target, path))
}

/// `kind` is Node's symlink type on Windows: "dir", "file", "junction", or None to follow the target.
pub fn symlink(target: &str, path: &str, kind: Option<&str>) -> Result<()> {
    #[cfg(unix)]
    let r = {
        let _ = kind;
        std::os::unix::fs::symlink(target, path)
    };
    #[cfg(windows)]
    let r = {
        let resolved = Path::new(path).parent().map_or_else(|| PathBuf::from(target), |p| p.join(target));
        match kind {
            Some("junction") => crate::sys::junction(&absolute(&resolved.to_string_lossy()), Path::new(path)),
            Some("dir") => std::os::windows::fs::symlink_dir(target, path),
            Some(_) => std::os::windows::fs::symlink_file(target, path),
            None => make_symlink(Path::new(target), Path::new(path), resolved.is_dir()),
        }
    };
    r.map_err(|e| err2(e, "symlink", target, path))
}

fn display(p: PathBuf) -> String {
    let s = p.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return rest.to_owned();
        }
    }
    s
}

pub fn readlink(path: &str) -> Result<String> {
    fs::read_link(path).map(display).map_err(|e| err(e, "readlink", path))
}

pub fn realpath(path: &str) -> Result<String> {
    fs::canonicalize(path).map(display).map_err(|e| err(e, "realpath", path))
}

pub fn chmod(path: &str, mode: u32) -> Result<()> {
    let current = fs::metadata(path).map_err(|e| err(e, "chmod", path))?;
    fs::set_permissions(path, permissions(mode, Some(&current))).map_err(|e| err(e, "chmod", path))
}

pub fn utimes(path: &str, atime_ms: f64, mtime_ms: f64) -> Result<()> {
    set_times(path, atime_ms, mtime_ms).map_err(|e| err(e, "utime", path))
}

#[cfg(unix)]
fn set_times(path: &str, atime_ms: f64, mtime_ms: f64) -> io::Result<()> {
    let c = std::ffi::CString::new(path).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    let ts = |ms: f64| {
        let s = (ms / 1000.0).floor();
        libc::timespec { tv_sec: s as libc::time_t, tv_nsec: ((ms - s * 1000.0) * 1e6) as _ }
    };
    let times = [ts(atime_ms), ts(mtime_ms)];
    // SAFETY: a NUL-terminated path and two timespecs.
    if unsafe { libc::utimensat(libc::AT_FDCWD, c.as_ptr(), times.as_ptr(), 0) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

#[cfg(windows)]
fn set_times(path: &str, atime_ms: f64, mtime_ms: f64) -> io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_WRITE_ATTRIBUTES};
    let at = |ms: f64| std::time::UNIX_EPOCH.checked_add(stella_jsvm::duration_from_ms(ms)).ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput));
    let (at, mt) = (at(atime_ms)?, at(mtime_ms)?);
    let f = OpenOptions::new().access_mode(FILE_WRITE_ATTRIBUTES).share_mode(7).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(path)?;
    f.set_times(fs::FileTimes::new().set_accessed(at).set_modified(mt))
}

/// File descriptors as JS sees them: one table per VM's module set owns every file it hands out. On Unix a number
/// is the OS descriptor of the file the table owns; on Windows it is the lowest free number from 3, as the C runtime
/// numbers them. An operation pins its file at submission, so neither a close nor a reused number can redirect it; a
/// VM generation's teardown closes everything it still owned, and an open that finishes after that is dropped.
pub mod fd {
    use std::collections::HashMap;
    use std::fs::File;
    use std::io;
    use std::sync::{Arc, Mutex};

    #[cfg(unix)]
    pub type Owned = std::os::fd::OwnedFd;
    #[cfg(windows)]
    pub type Owned = std::os::windows::io::OwnedHandle;

    #[derive(Default)]
    struct Table {
        files: HashMap<i32, Arc<File>>,
        generation: u64,
        #[cfg(windows)]
        lowest: i32,
    }

    #[derive(Clone, Default)]
    pub struct Fds(Arc<Mutex<Table>>);

    pub fn ebadf() -> io::Error {
        #[cfg(unix)]
        {
            io::Error::from_raw_os_error(libc::EBADF)
        }
        #[cfg(windows)]
        {
            // ERROR_INVALID_HANDLE: reported as EBADF under the caller's syscall.
            io::Error::from_raw_os_error(6)
        }
    }

    impl Fds {
        fn table(&self) -> std::sync::MutexGuard<'_, Table> {
            self.0.lock().unwrap_or_else(|e| e.into_inner())
        }

        /// The generation an open starts in; [`Fds::adopt`] takes it back.
        pub fn generation(&self) -> u64 {
            self.table().generation
        }

        /// Takes ownership of an opened file, or closes it when the generation it was opened for has ended.
        pub fn adopt(&self, file: File, generation: u64) -> io::Result<i32> {
            let mut t = self.table();
            if t.generation != generation {
                drop(t);
                drop(file);
                return Err(io::Error::from(io::ErrorKind::Interrupted));
            }
            #[cfg(unix)]
            let fd = std::os::fd::AsRawFd::as_raw_fd(&file);
            #[cfg(windows)]
            let fd = {
                let mut fd = t.lowest.max(3);
                while t.files.contains_key(&fd) {
                    fd += 1;
                }
                t.lowest = fd + 1;
                fd
            };
            t.files.insert(fd, Arc::new(file));
            Ok(fd)
        }

        /// The file behind `fd`, pinned for one operation. The process's own stdin, stdout and stderr, which the
        /// table doesn't own, are lent as duplicates.
        pub fn get(&self, fd: i32) -> io::Result<Arc<File>> {
            if let Some(f) = self.table().files.get(&fd) {
                return Ok(f.clone());
            }
            match fd {
                0..=2 => dup_std(fd).map(|o| Arc::new(File::from(o))),
                _ => Err(ebadf()),
            }
        }

        /// A duplicate of `fd` for a child's stdio slot or an adopted socket.
        pub fn dup(&self, fd: i32) -> io::Result<Owned> {
            let file = self.get(fd)?;
            #[cfg(unix)]
            {
                std::os::fd::AsFd::as_fd(&*file).try_clone_to_owned()
            }
            #[cfg(windows)]
            {
                std::os::windows::io::AsHandle::as_handle(&*file).try_clone_to_owned()
            }
        }

        /// Whether the table owns `fd`; the std descriptors it lends are not owned.
        pub fn owns(&self, fd: i32) -> bool {
            self.table().files.contains_key(&fd)
        }

        /// Gives up the table's ownership of `fd`: the file closes now, or when the last operation pinned to it
        /// finishes. A std descriptor the table doesn't own stays open.
        pub fn close(&self, fd: i32) -> io::Result<()> {
            let removed = {
                let mut t = self.table();
                let f = t.files.remove(&fd);
                #[cfg(windows)]
                if f.is_some() {
                    t.lowest = t.lowest.min(fd);
                }
                f
            };
            match removed {
                Some(f) => match Arc::try_unwrap(f) {
                    Ok(file) => close_reporting(file),
                    Err(_) => Ok(()),
                },
                None if (0..=2).contains(&fd) => Ok(()),
                None => Err(ebadf()),
            }
        }

        /// Ends the current generation: every file it owned is released, and opens still in flight are closed when they finish.
        pub fn close_all(&self) {
            let files = {
                let mut t = self.table();
                t.generation += 1;
                #[cfg(windows)]
                {
                    t.lowest = 3;
                }
                std::mem::take(&mut t.files)
            };
            drop(files);
        }
    }

    #[cfg(unix)]
    fn close_reporting(file: File) -> io::Result<()> {
        use std::os::fd::IntoRawFd;
        let raw = file.into_raw_fd();
        // SAFETY: the table owned this descriptor and nothing else holds it; it is closed exactly once.
        if unsafe { libc::close(raw) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
    }

    #[cfg(windows)]
    fn close_reporting(file: File) -> io::Result<()> {
        use std::os::windows::io::IntoRawHandle;
        let raw = file.into_raw_handle();
        // SAFETY: the table owned this handle and nothing else holds it; it is closed exactly once.
        if unsafe { windows_sys::Win32::Foundation::CloseHandle(raw as _) } != 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
    }

    /// A duplicate of the process's own stdin (0), stdout (1) or stderr (2).
    #[cfg(unix)]
    pub fn dup_std(fd: i32) -> io::Result<Owned> {
        use std::os::fd::FromRawFd;
        // SAFETY: F_DUPFD_CLOEXEC on a descriptor number; a closed one fails with EBADF.
        let raw = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 3) };
        if raw < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: `raw` is a fresh descriptor this function owns.
        Ok(unsafe { Owned::from_raw_fd(raw) })
    }

    #[cfg(windows)]
    pub fn dup_std(fd: i32) -> io::Result<Owned> {
        use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
        use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
        let id = match fd {
            0 => STD_INPUT_HANDLE,
            1 => STD_OUTPUT_HANDLE,
            _ => STD_ERROR_HANDLE,
        };
        // SAFETY: a pure query.
        let h = unsafe { GetStdHandle(id) };
        if h.is_null() || h == INVALID_HANDLE_VALUE {
            return Err(ebadf());
        }
        // SAFETY: the process's std handle stays open while it is duplicated.
        unsafe { std::os::windows::io::BorrowedHandle::borrow_raw(h as _) }.try_clone_to_owned()
    }

    #[cfg(unix)]
    pub fn read_at(f: &File, buf: &mut [u8], position: i64) -> io::Result<usize> {
        use std::io::Read;
        use std::os::unix::fs::FileExt;
        if position < 0 { (&*f).read(buf) } else { f.read_at(buf, position as u64) }
    }

    #[cfg(unix)]
    pub fn write_at(f: &File, data: &[u8], position: i64) -> io::Result<usize> {
        use std::io::Write;
        use std::os::unix::fs::FileExt;
        if position < 0 { (&*f).write(data) } else { f.write_at(data, position as u64) }
    }

    /// Every byte of `data`, at `position` (or the cursor when negative): retries interrupted and partial writes,
    /// and fails on the first error or on a write that makes no progress.
    #[cfg(unix)]
    pub fn write_all_at(f: &File, data: &[u8], position: i64) -> io::Result<()> {
        use std::io::Write;
        use std::os::unix::fs::FileExt;
        if position < 0 { (&*f).write_all(data) } else { f.write_all_at(data, position as u64) }
    }

    #[cfg(windows)]
    pub fn read_at(f: &File, buf: &mut [u8], position: i64) -> io::Result<usize> {
        use std::io::{Read, Seek, SeekFrom};
        use std::os::windows::fs::FileExt;
        if position < 0 {
            return (&*f).read(buf);
        }
        let cursor = (&*f).stream_position()?;
        let r = f.seek_read(buf, position as u64);
        (&*f).seek(SeekFrom::Start(cursor))?;
        r
    }

    #[cfg(windows)]
    pub fn write_at(f: &File, data: &[u8], position: i64) -> io::Result<usize> {
        use std::io::{Seek, SeekFrom, Write};
        use std::os::windows::fs::FileExt;
        if position < 0 {
            return (&*f).write(data);
        }
        let cursor = (&*f).stream_position()?;
        let r = f.seek_write(data, position as u64);
        (&*f).seek(SeekFrom::Start(cursor))?;
        r
    }

    #[cfg(windows)]
    pub fn write_all_at(f: &File, mut data: &[u8], mut position: i64) -> io::Result<()> {
        while !data.is_empty() {
            match write_at(f, data, position) {
                Ok(0) => return Err(io::Error::from(io::ErrorKind::WriteZero)),
                Ok(n) => {
                    data = &data[n..];
                    if position >= 0 {
                        position += n as i64;
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}