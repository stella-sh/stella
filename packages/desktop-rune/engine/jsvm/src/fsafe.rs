//! Filesystem rules for directories that hold code the VM runs (unit caches, graph snapshots): the directory must belong
//! to the user running the engine and be writable by nobody else, links never lead out of it, and walking or deleting
//! inside it never leaves it.

use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// What one directory entry is, read without following links.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    File,
    Dir,
    Other,
}

#[derive(Clone, Copy, Debug)]
pub struct Stat {
    pub kind: Kind,
    pub len: u64,
    pub modified: SystemTime,
}

/// `dir` when it passes `trusted`, created private when missing; otherwise a fresh private directory that only this
/// process uses (under the per-user runtime or temp directory), so the engine never runs what another account wrote.
pub fn trusted_root(dir: &Path) -> PathBuf {
    match make_trusted(dir) {
        Ok(()) => dir.to_path_buf(),
        Err(why) => match private_dir(dir.file_name().and_then(OsStr::to_str).unwrap_or("cache")) {
            Ok(fresh) => {
                eprintln!("[js-cache] not using {}: {why}; this run caches in {}", dir.display(), fresh.display());
                fresh
            }
            Err(e) => {
                eprintln!("[js-cache] not using {}: {why}; no private directory either ({e}): caching in memory only", dir.display());
                PathBuf::new()
            }
        },
    }
}

fn make_trusted(dir: &Path) -> Result<(), String> {
    let parent = dir.parent().filter(|p| !p.as_os_str().is_empty()).ok_or("no parent directory")?;
    if std::fs::symlink_metadata(parent).is_err() {
        create_private(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    check(parent, false)?;
    if std::fs::symlink_metadata(dir).is_err() {
        create_private(dir).map_err(|e| format!("cannot create it: {e}"))?;
    }
    check(dir, true)
}

/// Creates one directory readable and writable by this user only; an existing one is left as it is.
pub fn create_private(path: &Path) -> io::Result<()> {
    match create_private_new(path) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        r => r,
    }
}

#[cfg(unix)]
fn create_private_new(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().mode(0o700).create(path)
}

#[cfg(windows)]
fn create_private_new(path: &Path) -> io::Result<()> {
    win::create_private(path)
}

/// A fresh directory only this process uses: `<runtime or temp>/stella-<tag>-<pid>-<nanos>`, private to this user.
/// Ones left by processes that ended more than a day ago are removed first.
pub fn private_dir(tag: &str) -> io::Result<PathBuf> {
    let base = runtime_base();
    remove_old_private(&base);
    let nanos = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let path = base.join(format!("stella-{tag}-{}-{nanos}", std::process::id()));
    create_private_new(&path)?;
    check(&path, true).map_err(io::Error::other)?;
    Ok(path)
}

fn runtime_base() -> PathBuf {
    #[cfg(target_os = "linux")]
    if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|d| check(d, true).is_ok()) {
        return dir;
    }
    std::env::temp_dir()
}

fn remove_old_private(base: &Path) {
    const OLD: std::time::Duration = std::time::Duration::from_secs(24 * 3600);
    let Ok(dir) = Dir::open(base) else { return };
    for name in dir.names() {
        let Some(text) = name.to_str() else { continue };
        if !text.starts_with("stella-js-") {
            continue;
        }
        if let Some(st) = dir.stat(&name)
            && st.kind == Kind::Dir
            && st.modified.elapsed().is_ok_and(|age| age > OLD)
            && let Some(sub) = dir.sub(&name)
            && sub.owned()
        {
            sub.remove_all_files();
            let _ = std::fs::remove_dir(base.join(&name));
        }
    }
}

/// Whether `path` is a real directory (no link or reparse point) owned by this user (or, for an ancestor, by the
/// system) that no other account can write to.
#[cfg(unix)]
fn check(path: &Path, own: bool) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !m.file_type().is_dir() {
        return Err(format!("{} is a link or not a directory", path.display()));
    }
    let me = unsafe { libc::geteuid() };
    if m.uid() != me && (own || m.uid() != 0) {
        return Err(format!("{} belongs to uid {}, not {me}", path.display(), m.uid()));
    }
    let sticky = m.mode() & 0o1000 != 0;
    if m.mode() & 0o022 != 0 && (own || !sticky) {
        return Err(format!("{} is writable by other accounts (mode {:o})", path.display(), m.mode() & 0o7777));
    }
    Ok(())
}

#[cfg(windows)]
fn check(path: &Path, own: bool) -> Result<(), String> {
    use std::os::windows::fs::MetadataExt;
    let m = std::fs::symlink_metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if !m.file_type().is_dir() || m.file_attributes() & win::REPARSE_POINT != 0 {
        return Err(format!("{} is a link, junction or not a directory", path.display()));
    }
    win::check_acl(path, own)
}

/// Opens a file for reading without following a link at its last component (`Kind::File` entries only).
pub fn open_file(path: &Path) -> io::Result<std::fs::File> {
    let mut open = std::fs::OpenOptions::new();
    open.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        open.custom_flags(win::OPEN_REPARSE_POINT);
    }
    let file = open.open(path)?;
    let m = file.metadata()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & win::REPARSE_POINT != 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "a link in a code cache"));
        }
    }
    if !m.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "not a regular file"));
    }
    Ok(file)
}

/// Opens (creating it, private) a lock file without following a link.
pub fn open_lock(path: &Path) -> io::Result<std::fs::File> {
    let mut open = std::fs::OpenOptions::new();
    open.create(true).truncate(false).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600).custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        open.custom_flags(win::OPEN_REPARSE_POINT);
    }
    let file = open.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "not a regular file"));
    }
    Ok(file)
}

/// Whether `path` is a real directory (not a link or junction).
pub fn real_dir(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if m.file_attributes() & win::REPARSE_POINT != 0 {
                return false;
            }
        }
        m.file_type().is_dir()
    })
}

/// A directory opened once and then used only relative to itself: entries are read without following links, a
/// subdirectory is entered only when it is a real directory on the same device, and deletion unlinks a name inside
/// this directory (fd-relative on Unix), so a walk never leaves the directory it started in.
pub struct Dir {
    #[cfg(unix)]
    fd: std::os::fd::OwnedFd,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    uid: u32,
    #[cfg(not(unix))]
    path: PathBuf,
}

#[cfg(unix)]
fn cstr(name: &OsStr) -> io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(name.as_bytes()).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL in a name"))
}

#[cfg(unix)]
impl Dir {
    pub fn open(path: &Path) -> io::Result<Dir> {
        use std::os::fd::FromRawFd;
        let c = cstr(path.as_os_str())?;
        let fd = unsafe { libc::open(c.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let fd = unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) };
        let (dev, uid) = Self::fstat(&fd)?;
        Ok(Dir { fd, dev, uid })
    }

    fn fstat(fd: &std::os::fd::OwnedFd) -> io::Result<(u64, u32)> {
        use std::os::fd::AsRawFd;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd.as_raw_fd(), &mut st) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((st.st_dev as u64, st.st_uid))
    }

    fn owned(&self) -> bool {
        self.uid == unsafe { libc::geteuid() }
    }

    /// The subdirectory `name` when it is a real directory on this directory's device.
    pub fn sub(&self, name: &OsStr) -> Option<Dir> {
        use std::os::fd::{AsRawFd, FromRawFd};
        let c = cstr(name).ok()?;
        let fd = unsafe { libc::openat(self.fd.as_raw_fd(), c.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
        if fd < 0 {
            return None;
        }
        let fd = unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) };
        let (dev, uid) = Self::fstat(&fd).ok()?;
        (dev == self.dev).then_some(Dir { fd, dev, uid })
    }

    pub fn names(&self) -> Vec<OsString> {
        use std::os::fd::AsRawFd;
        use std::os::unix::ffi::OsStrExt;
        let dup = unsafe { libc::fcntl(self.fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
        if dup < 0 {
            return Vec::new();
        }
        let dirp = unsafe { libc::fdopendir(dup) };
        if dirp.is_null() {
            unsafe { libc::close(dup) };
            return Vec::new();
        }
        let mut out = Vec::new();
        loop {
            let ent = unsafe { libc::readdir(dirp) };
            if ent.is_null() {
                break;
            }
            let name = unsafe { std::ffi::CStr::from_ptr((*ent).d_name.as_ptr()) }.to_bytes();
            if name != b"." && name != b".." {
                out.push(OsStr::from_bytes(name).to_os_string());
            }
        }
        unsafe { libc::closedir(dirp) };
        out
    }

    pub fn stat(&self, name: &OsStr) -> Option<Stat> {
        use std::os::fd::AsRawFd;
        let c = cstr(name).ok()?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstatat(self.fd.as_raw_fd(), c.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
            return None;
        }
        let kind = match st.st_mode & libc::S_IFMT {
            libc::S_IFREG if st.st_dev as u64 == self.dev => Kind::File,
            libc::S_IFDIR if st.st_dev as u64 == self.dev => Kind::Dir,
            _ => Kind::Other,
        };
        let modified = SystemTime::UNIX_EPOCH + std::time::Duration::new(st.st_mtime.max(0) as u64, st.st_mtime_nsec.clamp(0, 999_999_999) as u32);
        Some(Stat { kind, len: st.st_size.max(0) as u64, modified })
    }

    /// Opens the regular file `name` inside this directory for reading, without following a link.
    pub fn open_file(&self, name: &OsStr) -> io::Result<std::fs::File> {
        use std::os::fd::{AsRawFd, FromRawFd};
        let c = cstr(name)?;
        let fd = unsafe { libc::openat(self.fd.as_raw_fd(), c.as_ptr(), libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let file = unsafe { std::fs::File::from_raw_fd(fd) };
        if !file.metadata()?.is_file() {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "not a regular file"));
        }
        Ok(file)
    }

    /// Unlinks the regular file `name` inside this directory.
    pub fn remove_file(&self, name: &OsStr) -> bool {
        use std::os::fd::AsRawFd;
        if self.stat(name).is_none_or(|s| s.kind != Kind::File) {
            return false;
        }
        let Ok(c) = cstr(name) else { return false };
        unsafe { libc::unlinkat(self.fd.as_raw_fd(), c.as_ptr(), 0) == 0 }
    }

    /// Marks the regular file `name` as modified now, without following a link.
    pub fn touch(&self, name: &OsStr) {
        use std::os::fd::AsRawFd;
        let Ok(c) = cstr(name) else { return };
        unsafe { libc::utimensat(self.fd.as_raw_fd(), c.as_ptr(), std::ptr::null(), libc::AT_SYMLINK_NOFOLLOW) };
    }
}

#[cfg(not(unix))]
impl Dir {
    pub fn open(path: &Path) -> io::Result<Dir> {
        if !real_dir(path) {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "not a real directory"));
        }
        Ok(Dir { path: path.to_path_buf() })
    }

    fn owned(&self) -> bool {
        check(&self.path, true).is_ok()
    }

    pub fn sub(&self, name: &OsStr) -> Option<Dir> {
        let path = self.path.join(name);
        real_dir(&path).then_some(Dir { path })
    }

    pub fn names(&self) -> Vec<OsString> {
        std::fs::read_dir(&self.path).into_iter().flatten().flatten().map(|e| e.file_name()).collect()
    }

    pub fn stat(&self, name: &OsStr) -> Option<Stat> {
        use std::os::windows::fs::MetadataExt;
        let m = std::fs::symlink_metadata(self.path.join(name)).ok()?;
        let kind = if m.file_attributes() & win::REPARSE_POINT != 0 {
            Kind::Other
        } else if m.file_type().is_file() {
            Kind::File
        } else if m.file_type().is_dir() {
            Kind::Dir
        } else {
            Kind::Other
        };
        Some(Stat { kind, len: m.len(), modified: m.modified().unwrap_or(SystemTime::UNIX_EPOCH) })
    }

    pub fn open_file(&self, name: &OsStr) -> io::Result<std::fs::File> {
        open_file(&self.path.join(name))
    }

    pub fn remove_file(&self, name: &OsStr) -> bool {
        self.stat(name).is_some_and(|s| s.kind == Kind::File) && std::fs::remove_file(self.path.join(name)).is_ok()
    }

    pub fn touch(&self, name: &OsStr) {
        use std::os::windows::fs::OpenOptionsExt;
        if self.stat(name).is_none_or(|s| s.kind != Kind::File) {
            return;
        }
        // FILE_WRITE_ATTRIBUTES: setting a file's times needs it on Windows; the contents stay read-only.
        if let Ok(file) = std::fs::OpenOptions::new().access_mode(0x100).custom_flags(win::OPEN_REPARSE_POINT).open(self.path.join(name)) {
            let _ = file.set_modified(SystemTime::now());
        }
    }
}

impl Dir {
    /// Removes every regular file in this directory and, one level down, in its real subdirectories (then those
    /// subdirectories when empty). Links are unlinked as names only when they are files; nothing they point to is touched.
    pub fn remove_all_files(&self) {
        for name in self.names() {
            match self.stat(&name).map(|s| s.kind) {
                Some(Kind::File) => {
                    self.remove_file(&name);
                }
                Some(Kind::Dir) => {
                    if let Some(sub) = self.sub(&name) {
                        for inner in sub.names() {
                            sub.remove_file(&inner);
                        }
                        self.remove_empty_dir(&name);
                    }
                }
                _ => {}
            }
        }
    }

    pub fn remove_empty_dir(&self, name: &OsStr) {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            if let Ok(c) = cstr(name) {
                unsafe { libc::unlinkat(self.fd.as_raw_fd(), c.as_ptr(), libc::AT_REMOVEDIR) };
            }
        }
        #[cfg(not(unix))]
        if self.stat(name).is_some_and(|s| s.kind == Kind::Dir) {
            let _ = std::fs::remove_dir(self.path.join(name));
        }
    }
}

#[cfg(windows)]
mod win {
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    use windows::Win32::Foundation::{HANDLE, HLOCAL, LocalFree};
    use windows::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT};
    use windows::Win32::Security::{ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, DACL_SECURITY_INFORMATION, GetAce, GetTokenInformation, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser};
    use windows::Win32::Storage::FileSystem::CreateDirectoryW;
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    use windows::core::{PCWSTR, PWSTR};

    pub const REPARSE_POINT: u32 = 0x400;
    pub const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const INHERIT_ONLY: u8 = 0x08;
    /// Rights that let an account change what a directory holds or who may: write/add file, append/add subdirectory,
    /// delete child, DELETE, WRITE_DAC, WRITE_OWNER, GENERIC_ALL, GENERIC_WRITE.
    const WRITES: u32 = 0x2 | 0x4 | 0x40 | 0x1_0000 | 0x4_0000 | 0x8_0000 | 0x1000_0000 | 0x4000_0000;
    const SYSTEM: &str = "S-1-5-18";
    const ADMINS: &str = "S-1-5-32-544";
    const CREATOR_OWNER: &str = "S-1-3-0";
    const OWNER_RIGHTS: &str = "S-1-3-4";

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain(Some(0)).collect()
    }

    fn sid_string(sid: PSID) -> Option<String> {
        let mut out = PWSTR::null();
        unsafe { ConvertSidToStringSidW(sid, &mut out) }.ok()?;
        let s = unsafe { out.to_string() }.ok();
        unsafe { LocalFree(Some(HLOCAL(out.0 as _))) };
        s
    }

    fn user_sid() -> Option<String> {
        let mut token = HANDLE::default();
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }.ok()?;
        let mut len = 0u32;
        let _ = unsafe { GetTokenInformation(token, TokenUser, None, 0, &mut len) };
        let mut buf = vec![0u8; len as usize];
        let got = unsafe { GetTokenInformation(token, TokenUser, Some(buf.as_mut_ptr() as _), len, &mut len) };
        let _ = unsafe { windows::Win32::Foundation::CloseHandle(token) };
        got.ok()?;
        let user = unsafe { &*(buf.as_ptr() as *const TOKEN_USER) };
        sid_string(user.User.Sid)
    }

    /// The owner is this user (or the system or Administrators), and no other account has an allow entry with a right
    /// that changes the directory (`WRITES`); entries that only pass to children are skipped.
    pub fn check_acl(path: &Path, own: bool) -> Result<(), String> {
        let me = user_sid().ok_or("cannot read this process's user")?;
        let name = wide(path);
        let mut owner = PSID::default();
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let status = unsafe { GetNamedSecurityInfoW(PCWSTR(name.as_ptr()), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, Some(&mut owner), None, Some(&mut dacl), None, &mut sd) };
        if status.0 != 0 {
            return Err(format!("{}: cannot read its security descriptor ({})", path.display(), status.0));
        }
        let result = (|| {
            let owner = sid_string(owner).unwrap_or_default();
            let trusted = |sid: &str| sid == me || sid == SYSTEM || sid == ADMINS || sid == CREATOR_OWNER || sid == OWNER_RIGHTS;
            if owner != me && (own || !trusted(&owner)) && owner != SYSTEM && owner != ADMINS {
                return Err(format!("{} belongs to {owner}, not {me}", path.display()));
            }
            if dacl.is_null() {
                return Err(format!("{} has no access list (everyone may write)", path.display()));
            }
            let count = unsafe { (*dacl).AceCount };
            for i in 0..u32::from(count) {
                let mut ace: *mut core::ffi::c_void = std::ptr::null_mut();
                if unsafe { GetAce(dacl, i, &mut ace) }.is_err() || ace.is_null() {
                    return Err(format!("{}: unreadable access entry", path.display()));
                }
                let header = unsafe { &*(ace as *const ACE_HEADER) };
                if header.AceFlags & INHERIT_ONLY != 0 {
                    continue;
                }
                match header.AceType {
                    0 | 9 => {
                        let allowed = unsafe { &*(ace as *const ACCESS_ALLOWED_ACE) };
                        if allowed.Mask & WRITES == 0 {
                            continue;
                        }
                        let sid = sid_string(PSID(&allowed.SidStart as *const u32 as *mut _)).unwrap_or_default();
                        if !trusted(&sid) {
                            return Err(format!("{} is writable by {sid}", path.display()));
                        }
                    }
                    1 | 2 | 3 | 6 | 7 | 8 | 10 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 => {}
                    _ => {
                        let mask = unsafe { *((ace as *const u8).add(4) as *const u32) };
                        if mask & WRITES != 0 {
                            return Err(format!("{} has an object access entry that may write", path.display()));
                        }
                    }
                }
            }
            Ok(())
        })();
        unsafe { LocalFree(Some(HLOCAL(sd.0))) };
        result
    }

    /// A directory whose access list is this user's, the system's and Administrators' only, not inherited.
    pub fn create_private(path: &Path) -> io::Result<()> {
        let me = user_sid().ok_or_else(|| io::Error::other("cannot read this process's user"))?;
        let sddl: Vec<u16> = format!("D:P(A;OICI;FA;;;{me})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)").encode_utf16().chain(Some(0)).collect();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(PCWSTR(sddl.as_ptr()), SDDL_REVISION_1, &mut sd, None) }.map_err(io::Error::other)?;
        let attrs = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: sd.0, bInheritHandle: false.into() };
        let name = wide(path);
        let made = unsafe { CreateDirectoryW(PCWSTR(name.as_ptr()), Some(&attrs)) };
        unsafe { LocalFree(Some(HLOCAL(sd.0))) };
        made.map_err(|e| io::Error::from_raw_os_error(e.code().0 & 0xFFFF))
    }
}
