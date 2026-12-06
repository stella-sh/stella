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

pub fn open(path: &str, flags: u32, mode: u32) -> Result<i32> {
    let f = options(flags, mode).open(path).map_err(|e| err(e, "open", path))?;
    Ok(fd::adopt_file(f))
}

pub fn close(fd: i32) -> Result<()> {
    fd::close(fd).map_err(|e| NodeError::io(&e, "close", None, None))
}

pub fn fstat(fd: i32) -> Result<Stat> {
    fd::with(fd, |f| {
        #[cfg(unix)]
        {
            f.metadata().map(|m| stat_of(&m))
        }
        #[cfg(windows)]
        {
            stat_handle(f)
        }
    })
    .map_err(|e| NodeError::io(&e, "fstat", None, None))
}

/// Reads at `position` (or the cursor when negative) into `target`.
pub fn read(fd: i32, target: &mut [u8], position: i64) -> Result<usize> {
    fd::with(fd, |f| fd::read_at(f, target, position)).map_err(|e| NodeError::io(&e, "read", None, None))
}

pub fn write(fd: i32, data: &[u8], position: i64) -> Result<usize> {
    fd::with(fd, |f| fd::write_at(f, data, position)).map_err(|e| NodeError::io(&e, "write", None, None))
}

pub fn fsync(fd: i32) -> Result<()> {
    fd::with(fd, |f| f.sync_all()).map_err(|e| NodeError::io(&e, "fsync", None, None))
}

pub fn ftruncate(fd: i32, len: u64) -> Result<()> {
    fd::with(fd, |f| f.set_len(len)).map_err(|e| NodeError::io(&e, "ftruncate", None, None))
}

pub fn fchmod(fd: i32, mode: u32) -> Result<()> {
    fd::with(fd, |f| f.set_permissions(permissions(mode, f.metadata().ok().as_ref()))).map_err(|e| NodeError::io(&e, "fchmod", None, None))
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
    if flags & COPYFILE_EXCL != 0 && fs::symlink_metadata(to).is_ok() {
        return Err(NodeError::sys("EEXIST", "copyfile", Some(from), Some(to)));
    }
    fs::copy(from, to).map(|_| ()).map_err(|e| err2(e, "copyfile", from, to))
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
        if !force && fs::symlink_metadata(to).is_ok() {
            return Ok(());
        }
        fs::copy(from, to).map(|_| ())
    }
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
    let at = |ms: f64| std::time::UNIX_EPOCH + std::time::Duration::from_secs_f64((ms / 1000.0).max(0.0));
    let f = OpenOptions::new().access_mode(FILE_WRITE_ATTRIBUTES).share_mode(7).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(path)?;
    f.set_times(fs::FileTimes::new().set_accessed(at(atime_ms)).set_modified(at(mtime_ms)))
}

/// File descriptors as JS sees them: real fds on Unix, a table of handles numbered from 3 on Windows.
pub mod fd {
    use std::fs::File;
    use std::io;

    #[cfg(unix)]
    pub fn adopt_file(f: File) -> i32 {
        use std::os::fd::IntoRawFd;
        f.into_raw_fd()
    }

    #[cfg(unix)]
    pub fn close(fd: i32) -> io::Result<()> {
        // SAFETY: JS owns this descriptor and closes it once.
        if unsafe { libc::close(fd) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
    }

    #[cfg(unix)]
    pub fn with<R>(fd: i32, f: impl FnOnce(&File) -> io::Result<R>) -> io::Result<R> {
        use std::os::fd::FromRawFd;
        if fd < 0 {
            return Err(io::Error::from_raw_os_error(libc::EBADF));
        }
        // SAFETY: borrowed for the call only; ManuallyDrop keeps the descriptor open.
        let file = std::mem::ManuallyDrop::new(unsafe { File::from_raw_fd(fd) });
        f(&file)
    }

    /// A duplicate of `fd` for a child's stdio slot.
    #[cfg(unix)]
    pub fn dup(fd: i32) -> io::Result<std::os::fd::OwnedFd> {
        use std::os::fd::BorrowedFd;
        if fd < 0 {
            return Err(io::Error::from_raw_os_error(libc::EBADF));
        }
        // SAFETY: borrowed for the duplicate only.
        unsafe { BorrowedFd::borrow_raw(fd) }.try_clone_to_owned()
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

    #[cfg(windows)]
    mod table {
        use std::collections::HashMap;
        use std::fs::File;
        use std::sync::{Arc, Mutex};

        type Table = (i32, HashMap<i32, Arc<File>>);

        pub static FILES: Mutex<Option<Table>> = Mutex::new(None);

        pub fn insert(f: File) -> i32 {
            let mut t = FILES.lock().unwrap_or_else(|e| e.into_inner());
            let (lowest, map) = t.get_or_insert_with(|| (3, HashMap::new()));
            // The lowest free descriptor, as the C runtime (and so Node and Bun) hands them out.
            let mut fd = *lowest;
            while map.contains_key(&fd) {
                fd += 1;
            }
            *lowest = fd + 1;
            map.insert(fd, Arc::new(f));
            fd
        }
        pub fn get(fd: i32) -> Option<Arc<File>> {
            FILES.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|(_, m)| m.get(&fd).cloned())
        }
        pub fn remove(fd: i32) -> Option<Arc<File>> {
            let mut t = FILES.lock().unwrap_or_else(|e| e.into_inner());
            let (lowest, map) = t.as_mut()?;
            let f = map.remove(&fd)?;
            *lowest = (*lowest).min(fd);
            Some(f)
        }
    }

    #[cfg(windows)]
    fn ebadf() -> io::Error {
        // ERROR_INVALID_HANDLE: reported as EBADF under the caller's syscall.
        io::Error::from_raw_os_error(6)
    }

    #[cfg(windows)]
    pub fn adopt_file(f: File) -> i32 {
        table::insert(f)
    }

    #[cfg(windows)]
    pub fn close(fd: i32) -> io::Result<()> {
        table::remove(fd).map(|_| ()).ok_or_else(ebadf)
    }

    #[cfg(windows)]
    pub fn with<R>(fd: i32, f: impl FnOnce(&File) -> io::Result<R>) -> io::Result<R> {
        match fd {
            0..=2 => Err(ebadf()),
            _ => {
                let file = table::get(fd).ok_or_else(ebadf)?;
                f(&file)
            }
        }
    }

    #[cfg(windows)]
    pub fn dup(fd: i32) -> io::Result<std::os::windows::io::OwnedHandle> {
        use std::os::windows::io::AsHandle;
        with(fd, |f| f.as_handle().try_clone_to_owned())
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
}