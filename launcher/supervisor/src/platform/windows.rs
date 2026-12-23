//! Windows specifics: a Job Object per spawn (freeze, end, release), the named pipe the host reconnects to,
//! the exclusive-open instance lock, the trial handover by inherited handles, DPAPI for the tree-signing key
//! (byte-compatible with what launcher/windows/stella-launcher.cpp wrote), the Mark of the Web, NTFS
//! junctions for a bundle's links, and the Win32 + GDI+ windows (windows_window.rs).
#![allow(clippy::missing_safety_doc, non_snake_case)]
use super::{Exit, Member, SpawnSpec};
use crate::log;
use crate::setup::file_error;
use std::collections::{HashMap, HashSet};
use std::ffi::{c_void, OsStr};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::FromRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW};
use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB};
use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER};
use windows_sys::Win32::Storage::FileSystem::*;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows_sys::Win32::System::JobObjects::*;
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows_sys::Win32::System::Ioctl::{DISK_PERFORMANCE, IOCTL_DISK_PERFORMANCE, IOCTL_DISK_PERFORMANCE_OFF};
use windows_sys::Win32::System::Pipes::*;
use windows_sys::Win32::System::ProcessStatus::{K32EnumProcessModulesEx, K32GetModuleBaseNameW, LIST_MODULES_ALL};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::*;
use windows_sys::Win32::System::IO::{CancelIoEx, DeviceIoControl, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, FindWindowExW, GetPropW, GetWindowThreadProcessId, PostMessageW, SendMessageTimeoutW, SMTO_ABORTIFHUNG, WM_CLOSE, WM_COPYDATA};

#[path = "windows_window.rs"]
pub mod window;
#[path = "windows_install.rs"]
pub mod install;
#[path = "windows_runtime.rs"]
mod runtime;

// ---- Small helpers ----

pub(crate) fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain(std::iter::once(0)).collect()
}

pub(crate) fn from_wide(p: *const u16) -> String {
    if p.is_null() {
        return String::new();
    }
    let mut n = 0;
    unsafe {
        while *p.add(n) != 0 {
            n += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p, n))
    }
}

/// An owned kernel handle.
pub(crate) struct Handle(pub HANDLE);
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}
impl Handle {
    fn valid(&self) -> bool {
        !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        if self.valid() {
            unsafe { CloseHandle(self.0) };
        }
    }
}

fn last_error() -> u32 {
    unsafe { GetLastError() }
}

fn env_trimmed(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

// ---- Paths and layout ----

pub fn home_dir() -> Option<PathBuf> {
    if let Some(p) = env_trimmed("USERPROFILE") {
        return Some(PathBuf::from(p));
    }
    match (env_trimmed("HOMEDRIVE"), env_trimmed("HOMEPATH")) {
        (Some(d), Some(p)) => Some(PathBuf::from(format!("{d}{p}"))),
        _ => None,
    }
}

/// %LOCALAPPDATA% as the shell knows it (FOLDERID_LocalAppData), the folder every Windows launcher used.
pub(crate) fn local_app_data() -> PathBuf {
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::{SHGetKnownFolderPath, FOLDERID_LocalAppData, KF_FLAG_CREATE};
    let mut p: *mut u16 = std::ptr::null_mut();
    let hr = unsafe { SHGetKnownFolderPath(&FOLDERID_LocalAppData, KF_FLAG_CREATE as u32, std::ptr::null_mut(), &mut p) };
    let out = if hr >= 0 && !p.is_null() { Some(PathBuf::from(from_wide(p))) } else { None };
    if !p.is_null() {
        unsafe { CoTaskMemFree(p as *const c_void) };
    }
    out.or_else(|| env_trimmed("LOCALAPPDATA").map(PathBuf::from))
        .unwrap_or_else(|| home_dir().unwrap_or_else(|| PathBuf::from("C:\\")).join("AppData").join("Local"))
}

pub fn default_root() -> PathBuf {
    local_app_data().join("Stella")
}

/// canonicalize() gives \\?\C:\…; the rest of Stella (and the earlier launcher) use plain paths.
pub fn plain_path(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy().to_string();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        if rest.len() >= 2 && rest.as_bytes()[1] == b':' {
            return PathBuf::from(rest);
        }
    }
    p
}

pub fn bundle_info_plist() -> Option<String> {
    None
}
pub fn platform_key() -> &'static str {
    if cfg!(target_arch = "aarch64") { "win-arm64" } else { "win-x64" }
}
pub fn own_exe() -> PathBuf {
    std::env::current_exe().map(plain_path).unwrap_or_else(|_| PathBuf::from(std::env::args().next().unwrap_or_default()))
}

/// Where Stella.exe is installed: STELLA_LAUNCHER_INSTALL_DIR, else %LOCALAPPDATA%\Programs\Stella. A test
/// root (STELLA_LAUNCHER_ROOT) without an install dir keeps its launcher in <root>\bin, so a test never
/// stages or promotes over the real install.
pub fn install_dir(paths: &crate::paths::Paths) -> PathBuf {
    if let Some(d) = env_trimmed("STELLA_LAUNCHER_INSTALL_DIR") {
        return PathBuf::from(d.trim_end_matches(['\\', '/']));
    }
    if paths.isolated {
        return paths.bin_dir();
    }
    local_app_data().join("Programs").join("Stella")
}
pub fn installed_launcher(paths: &crate::paths::Paths) -> PathBuf {
    install_dir(paths).join("Stella.exe")
}
pub fn candidate_launcher(paths: &crate::paths::Paths) -> PathBuf {
    install_dir(paths).join("Stella.exe.update")
}
pub fn launcher_executable(candidate: &Path) -> PathBuf {
    candidate.to_path_buf()
}
pub fn trial_env(_cmd: &mut std::process::Command, _paths: &crate::paths::Paths) {}

/// The Job Object holds every descendant of a spawn; there is nothing to reparent.
pub fn become_subreaper() {}

pub fn engine_binary(dir: &Path, _app: Option<&str>) -> PathBuf {
    dir.join("stella-engine.exe")
}
pub fn install_engine_app(_zip: &Path, _dir: &Path, app: &str) -> Result<(), String> {
    Err(format!("{app} is a macOS engine"))
}

// ---- Files ----

/// How Windows refuses a file, or a folder with a file in it, that another program has open.
pub fn held_elsewhere(e: &io::Error) -> bool {
    matches!(e.raw_os_error().map(|c| c as u32), Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION))
}

/// MoveFileEx over the target, retried while an indexer or antivirus holds either file for a moment.
pub fn replace_file(from: &Path, to: &Path) -> io::Result<()> {
    let (f, t) = (wide(from), wide(to));
    let mut attempt = 0;
    loop {
        if unsafe { MoveFileExW(f.as_ptr(), t.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) } != 0 {
            return Ok(());
        }
        let e = last_error();
        attempt += 1;
        let e = io::Error::from_raw_os_error(e as i32);
        if attempt >= 6 || !held_elsewhere(&e) {
            return Err(e);
        }
        crate::util::sleep_ms(50 * attempt);
    }
}

/// A symbolic link or a junction (both are name surrogates; neither is followed when removing a tree).
pub fn is_link(p: &Path) -> bool {
    std::fs::symlink_metadata(p).map(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0).unwrap_or(false)
}

pub fn hide_window(c: &mut std::process::Command) {
    c.creation_flags(CREATE_NO_WINDOW);
}

/// Files under %LOCALAPPDATA% inherit the profile's owner-only ACL; there is no mode to check.
pub fn private_file_ok(p: &Path) -> bool {
    p.exists()
}
pub fn write_private(p: &Path, data: &[u8]) -> io::Result<()> {
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = PathBuf::from(format!("{}.tmp-{}", p.display(), std::process::id()));
    {
        let mut f = File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
    }
    replace_file(&tmp, p).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e
    })
}
pub fn set_executable(_p: &Path) {}

pub fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let h = Handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
    if !h.valid() {
        return last_error() == ERROR_ACCESS_DENIED;
    }
    let mut code = 0u32;
    unsafe { GetExitCodeProcess(h.0, &mut code) != 0 && code == STILL_ACTIVE as u32 }
}

pub fn wait_for_pid_exit(pid: u32, seconds: f64) {
    let h = Handle(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) });
    if !h.valid() {
        return;
    }
    if unsafe { WaitForSingleObject(h.0, (seconds * 1000.0) as u32) } == WAIT_TIMEOUT {
        log!("update: launcher {pid} is still running after {}s", seconds as i64);
    } else {
        log!("update: launcher {pid} has exited");
    }
}

/// Opens Stella's logs folder in Explorer.
pub fn open_path(p: &Path) {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let (verb, file) = (wide("open"), wide(p));
    unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL) };
}

/// A browser may drop the Zone.Identifier stream on open or number repeated downloads.
/// Hand the app the *running* download's token, even if it was saved outside Downloads.
fn download_token(exe: &Path) -> Option<String> {
    let name = exe.file_name()?.to_str()?.to_ascii_lowercase();
    let stem = name.strip_prefix("stella-")?.strip_suffix(".exe")?;
    let (token, suffix) = stem.split_at_checked(12)?;
    if !token.bytes().all(|b| b.is_ascii_lowercase() || (b'2'..=b'7').contains(&b)) {
        return None;
    }
    if !suffix.is_empty() {
        let number = suffix.trim_start().strip_prefix('(')?.strip_suffix(')')?;
        if !(1..=3).contains(&number.len()) || !number.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
    }
    Some(token.to_owned())
}

pub fn download_source_urls() -> Vec<String> {
    let exe = own_exe();
    let mut out = Vec::new();
    if let Some(token) = download_token(&exe) {
        out.push(format!("https://stella.sh/download/source/{token}"));
    }
    let stream = format!("{}:Zone.Identifier", exe.display());
    let Ok(raw) = std::fs::read(&stream) else { return out };
    let text = String::from_utf8_lossy(&raw);
    for line in text.lines() {
        let Some((k, v)) = line.trim().split_once('=') else { continue };
        let k = k.trim();
        if k.eq_ignore_ascii_case("HostUrl") || k.eq_ignore_ascii_case("ReferrerUrl") {
            let v = v.trim();
            if !v.is_empty() {
                out.push(v.to_string());
            }
        }
    }
    out
}

/// Whether handle is open on the file at path (same volume and file index). The path is opened for
/// attributes only, which no sharing mode refuses, so the exclusively held lock file can still be compared.
fn handle_is_file(h: HANDLE, path: &Path) -> bool {
    let p = wide(path);
    let other = Handle(unsafe {
        CreateFileW(p.as_ptr(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, std::ptr::null(), OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, std::ptr::null_mut())
    });
    if !other.valid() {
        return false;
    }
    let mut a: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let mut b: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    (unsafe { GetFileInformationByHandle(h, &mut a) != 0 && GetFileInformationByHandle(other.0, &mut b) != 0 })
        && a.dwVolumeSerialNumber == b.dwVolumeSerialNumber
        && a.nFileIndexHigh == b.nFileIndexHigh
        && a.nFileIndexLow == b.nFileIndexLow
}

// ---- Workspace links: NTFS junctions (no Developer Mode or elevation needed, unlike symlinks) ----

fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// A directory junction at link pointing at target (an absolute directory).
pub fn make_junction(link: &Path, target: &Path) -> io::Result<()> {
    let target = plain_path(target.to_path_buf());
    let print: Vec<u16> = target.as_os_str().encode_wide().collect();
    let subst: Vec<u16> = OsStr::new(r"\??\").encode_wide().chain(print.iter().copied()).collect();
    std::fs::create_dir(link)?;
    let l = wide(link);
    let h = Handle(unsafe {
        CreateFileW(l.as_ptr(), GENERIC_WRITE, 0, std::ptr::null(), OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, std::ptr::null_mut())
    });
    if !h.valid() {
        let e = io::Error::last_os_error();
        let _ = std::fs::remove_dir(link);
        return Err(e);
    }
    // REPARSE_DATA_BUFFER, MountPointReparseBuffer: tag, data length, reserved, then the substitute and print
    // names (offset/length in bytes) and the path buffer holding both, each NUL-terminated.
    let (sb, pb) = (subst.len() * 2, print.len() * 2);
    let path_bytes = sb + 2 + pb + 2;
    let data_len = 8 + path_bytes;
    let mut buf: Vec<u8> = Vec::with_capacity(8 + data_len);
    buf.extend_from_slice(&0xA000_0003u32.to_le_bytes()); // IO_REPARSE_TAG_MOUNT_POINT
    buf.extend_from_slice(&(data_len as u16).to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes()); // SubstituteNameOffset
    buf.extend_from_slice(&(sb as u16).to_le_bytes());
    buf.extend_from_slice(&((sb + 2) as u16).to_le_bytes()); // PrintNameOffset
    buf.extend_from_slice(&(pb as u16).to_le_bytes());
    for u in subst.iter().chain(std::iter::once(&0u16)).chain(print.iter()).chain(std::iter::once(&0u16)) {
        buf.extend_from_slice(&u.to_le_bytes());
    }
    let mut n = 0u32;
    let ok = unsafe {
        DeviceIoControl(h.0, windows_sys::Win32::System::Ioctl::FSCTL_SET_REPARSE_POINT, buf.as_ptr() as *const c_void, buf.len() as u32, std::ptr::null_mut(), 0, &mut n, std::ptr::null_mut())
    };
    if ok == 0 {
        let e = io::Error::last_os_error();
        drop(h);
        let _ = std::fs::remove_dir(link);
        return Err(e);
    }
    Ok(())
}

/// The bundle's workspace links (.stella-prebuilt-release.json "links": [{ path, target }], tar symlinks
/// that Windows extraction skips), made as junctions. path is relative to the bundle, target relative to
/// the link's folder (as a symlink's is); neither may leave the bundle. A link to a file is a copy.
pub fn make_links(dir: &Path, marker: &serde_json::Value) -> Result<(), String> {
    let Some(links) = marker.get("links").and_then(|l| l.as_array()) else { return Ok(()) };
    let root = normalize(&std::fs::canonicalize(dir).map(plain_path).unwrap_or_else(|_| dir.to_path_buf()));
    let rel_ok = |s: &str| !s.is_empty() && !s.starts_with('/') && !s.starts_with('\\') && !s.contains(':');
    let mut made = 0;
    for l in links {
        let (Some(path), Some(target)) = (l.get("path").and_then(|v| v.as_str()), l.get("target").and_then(|v| v.as_str())) else {
            return Err("a link in the bundle marker has no path or target".into());
        };
        if !rel_ok(path) || !rel_ok(target) {
            return Err(format!("the bundle link {path} -> {target} isn't relative"));
        }
        let link = normalize(&root.join(path.replace('/', "\\")));
        let parent = link.parent().map(Path::to_path_buf).unwrap_or_else(|| root.clone());
        let to = normalize(&parent.join(target.replace('/', "\\")));
        if !link.starts_with(&root) || link == root || !to.starts_with(&root) {
            return Err(format!("the bundle link {path} -> {target} leaves the bundle"));
        }
        if std::fs::symlink_metadata(&link).is_ok() {
            if is_link(&link) {
                let now = std::fs::read_link(&link).map(|t| normalize(&plain_path(t)));
                if now.map(|t| t.to_string_lossy().eq_ignore_ascii_case(&to.to_string_lossy())).unwrap_or(false) && to.is_dir() {
                    continue; // already a junction to its target
                }
                let _ = std::fs::remove_dir(&link).or_else(|_| std::fs::remove_file(&link));
            } else {
                continue; // something real is there already
            }
        }
        if let Some(p) = link.parent() {
            std::fs::create_dir_all(p).map_err(|e| format!("{}: {}", p.display(), file_error("links", &e)))?;
        }
        if to.is_dir() {
            make_junction(&link, &to).map_err(|e| format!("could not link {path} to {target}: {}", file_error("links", &e)))?;
        } else if to.is_file() {
            std::fs::copy(&to, &link).map_err(|e| format!("could not copy {target} to {path}: {}", file_error("links", &e)))?;
        } else {
            return Err(format!("the bundle link {path} points at {target}, which the bundle doesn't have"));
        }
        made += 1;
    }
    if made > 0 {
        log!("install: made {made} workspace link(s) as junctions");
    }
    Ok(())
}

// ---- Tree-signing key: DPAPI-protected, as stella-launcher.cpp's TreeSigner kept it ----

const KEY_ENTROPY: &[u8] = b"stella-launcher-tree-signing";
const SEED_ENTROPY: &[u8] = b"stella-launcher-tree-signing-mldsa44";
const BCRYPT_ECDSA_PRIVATE_P256_MAGIC: u32 = 0x3253_4345; // "ECS2"
const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

fn dpapi_unprotect(data: &[u8], entropy: &[u8]) -> Result<Vec<u8>, u32> {
    let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
    let ent = CRYPT_INTEGER_BLOB { cbData: entropy.len() as u32, pbData: entropy.as_ptr() as *mut u8 };
    let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let ok = unsafe { CryptUnprotectData(&input, std::ptr::null_mut(), &ent, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
    if ok == 0 {
        return Err(last_error());
    }
    let v = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize) }.to_vec();
    unsafe {
        std::ptr::write_bytes(out.pbData, 0, out.cbData as usize);
        LocalFree(out.pbData as HLOCAL);
    }
    Ok(v)
}

fn dpapi_protect(data: &[u8], entropy: &[u8], description: &str) -> Result<Vec<u8>, u32> {
    let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
    let ent = CRYPT_INTEGER_BLOB { cbData: entropy.len() as u32, pbData: entropy.as_ptr() as *mut u8 };
    let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let desc = wide(description);
    let ok = unsafe { CryptProtectData(&input, desc.as_ptr(), &ent, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
    if ok == 0 {
        return Err(last_error());
    }
    let v = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize) }.to_vec();
    unsafe { LocalFree(out.pbData as HLOCAL) };
    Ok(v)
}

/// BCRYPT_ECCKEY_BLOB (magic, cbKey) + X + Y + d.
fn key_to_blob(key: &p256::ecdsa::SigningKey) -> Vec<u8> {
    let point = key.verifying_key().to_encoded_point(false);
    let mut blob = Vec::with_capacity(8 + 96);
    blob.extend_from_slice(&BCRYPT_ECDSA_PRIVATE_P256_MAGIC.to_le_bytes());
    blob.extend_from_slice(&32u32.to_le_bytes());
    blob.extend_from_slice(&point.as_bytes()[1..65]);
    blob.extend_from_slice(&key.to_bytes());
    blob
}

fn key_from_blob(blob: &[u8]) -> Result<p256::ecdsa::SigningKey, String> {
    if blob.len() != 8 + 96 {
        return Err("the signing key is malformed".into());
    }
    let magic = u32::from_le_bytes(blob[0..4].try_into().unwrap());
    let size = u32::from_le_bytes(blob[4..8].try_into().unwrap());
    if magic != BCRYPT_ECDSA_PRIVATE_P256_MAGIC || size != 32 {
        return Err("the signing key is not P-256".into());
    }
    let key = p256::ecdsa::SigningKey::from_slice(&blob[72..104]).map_err(|_| "the signing key could not be imported".to_string())?;
    let point = key.verifying_key().to_encoded_point(false);
    if point.as_bytes()[1..65] != blob[8..72] {
        return Err("the signing key's public half doesn't match it".into());
    }
    Ok(key)
}

/// The install's P-256 key (<root>\signing.key, DPAPI over a BCRYPT_ECCKEY_BLOB) and ML-DSA-44 seed
/// (<root>\signing.key.mldsa44, DPAPI over its base64), made when missing, exactly as the C++ launcher
/// did, so an existing install signs with the key it always had.
pub fn keystore_load(paths: &crate::paths::Paths, _store: &str) -> Result<(p256::ecdsa::SigningKey, Option<[u8; 32]>), String> {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD;
    let key_path = paths.root.join("signing.key");
    let key = match std::fs::read(&key_path) {
        Ok(stored) => {
            let mut blob = dpapi_unprotect(&stored, KEY_ENTROPY).map_err(|e| format!("Could not unlock the signing key (error {e})."))?;
            let k = key_from_blob(&blob);
            blob.iter_mut().for_each(|b| *b = 0);
            k?
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let mut raw = [0u8; 32];
            let key = loop {
                if !crate::signing::random_bytes(&mut raw) {
                    return Err("key generation failed".into());
                }
                if let Ok(k) = p256::ecdsa::SigningKey::from_slice(&raw) {
                    break k;
                }
            };
            raw.iter_mut().for_each(|b| *b = 0);
            let mut blob = key_to_blob(&key);
            let sealed = dpapi_protect(&blob, KEY_ENTROPY, "Stella app signing key");
            blob.iter_mut().for_each(|b| *b = 0);
            let sealed = sealed.map_err(|e| format!("Could not protect the signing key (error {e})."))?;
            write_private(&key_path, &sealed).map_err(|e| format!("Could not write {}: {e}", key_path.display()))?;
            log!("signing: generated a DPAPI-protected key");
            key
        }
        Err(e) => return Err(format!("Could not read {}: {e}", key_path.display())),
    };
    let seed_path = PathBuf::from(format!("{}.mldsa44", key_path.display()));
    let seed = match std::fs::read(&seed_path) {
        Ok(stored) => match dpapi_unprotect(&stored, SEED_ENTROPY) {
            Ok(mut text) => {
                let s = b64.decode(String::from_utf8_lossy(&text).trim()).ok().and_then(|v| <[u8; 32]>::try_from(v).ok());
                text.iter_mut().for_each(|b| *b = 0);
                if s.is_none() {
                    log!("signing: {} is not an ML-DSA-44 seed", seed_path.display());
                }
                s
            }
            Err(e) => {
                log!("signing: could not unlock the post-quantum key (error {e}); signing with the classical key only");
                None
            }
        },
        Err(_) => {
            let mut seed = [0u8; 32];
            if !crate::signing::random_bytes(&mut seed) {
                None
            } else {
                let text = b64.encode(seed);
                match dpapi_protect(text.as_bytes(), SEED_ENTROPY, "Stella app signing key (post-quantum)").ok().and_then(|sealed| write_private(&seed_path, &sealed).ok()) {
                    Some(()) => {
                        log!("signing: generated a post-quantum key at {}", seed_path.display());
                        Some(seed)
                    }
                    None => {
                        log!("signing: could not write {}; signing with the classical key only", seed_path.display());
                        None
                    }
                }
            }
        }
    };
    Ok((key, seed))
}

// ---- Instance lock: <root>\launcher.lock opened with no sharing; a launcher on trial is handed the parent's ----

pub type RawLock = isize;

pub struct InstanceLock {
    h: isize,
}
unsafe impl Send for InstanceLock {}
impl InstanceLock {
    pub fn acquire(path: &Path, adopted: Option<RawLock>) -> Option<InstanceLock> {
        if let Some(h) = adopted {
            return Some(InstanceLock { h });
        }
        if let Some(d) = path.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let p = wide(path);
        let h = unsafe { CreateFileW(p.as_ptr(), GENERIC_READ | GENERIC_WRITE, 0, std::ptr::null(), OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, std::ptr::null_mut()) };
        if h == INVALID_HANDLE_VALUE {
            return None;
        }
        Some(InstanceLock { h: h as isize })
    }
    pub fn raw(&self) -> RawLock {
        self.h
    }
}
impl Drop for InstanceLock {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.h as HANDLE) };
    }
}

// ---- Processes ----

fn quote_arg(arg: &str, out: &mut String) {
    if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '\x0b', '"']) {
        out.push_str(arg);
        return;
    }
    out.push('"');
    let mut slashes = 0;
    for c in arg.chars() {
        if c == '\\' {
            slashes += 1;
            continue;
        }
        if c == '"' {
            out.extend(std::iter::repeat('\\').take(slashes * 2 + 1));
        } else {
            out.extend(std::iter::repeat('\\').take(slashes));
        }
        slashes = 0;
        out.push(c);
    }
    out.extend(std::iter::repeat('\\').take(slashes * 2));
    out.push('"');
}

fn command_line(program: &Path, args: &[String]) -> Vec<u16> {
    let mut s = String::new();
    quote_arg(&program.display().to_string(), &mut s);
    for a in args {
        s.push(' ');
        quote_arg(a, &mut s);
    }
    wide(s)
}

fn environment_block(env: &[(String, String)]) -> Vec<u16> {
    let mut map: Vec<(String, String)> = vec![];
    for (k, v) in env {
        if k.is_empty() || k.contains('=') && !k.starts_with('=') {
            continue;
        }
        map.retain(|(x, _)| !x.eq_ignore_ascii_case(k));
        map.push((k.clone(), v.clone()));
    }
    map.sort_by(|a, b| a.0.to_uppercase().cmp(&b.0.to_uppercase()));
    let mut block: Vec<u16> = vec![];
    for (k, v) in map {
        block.extend(OsStr::new(&format!("{k}={v}")).encode_wide());
        block.push(0);
    }
    block.push(0);
    block
}

pub(crate) struct Proc {
    pub process: Handle,
    pub thread: Handle,
    pub pid: u32,
}

/// CreateProcessW passing only `inherit` (PROC_THREAD_ATTRIBUTE_HANDLE_LIST), so a concurrent spawn never
/// picks up the trial pipe, the lock or another spawn's output pipe.
pub(crate) fn create_process(program: &Path, args: &[String], cwd: Option<&Path>, env: Option<&[(String, String)]>, inherit: &[HANDLE], stdio: Option<[HANDLE; 3]>, flags: u32, show: Option<u16>) -> io::Result<Proc> {
    let mut handles: Vec<HANDLE> = vec![];
    for h in inherit.iter().copied().chain(stdio.iter().flatten().copied()) {
        if !h.is_null() && h != INVALID_HANDLE_VALUE && !handles.contains(&h) {
            handles.push(h);
        }
    }
    let mut size = 0usize;
    unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size) };
    let mut attr = vec![0u8; size.max(64)];
    let list = attr.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
    let use_list = !handles.is_empty();
    if use_list {
        if unsafe { InitializeProcThreadAttributeList(list, 1, 0, &mut size) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if unsafe { UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize, handles.as_ptr() as *const c_void, handles.len() * std::mem::size_of::<HANDLE>(), std::ptr::null_mut(), std::ptr::null()) } == 0 {
            let e = io::Error::last_os_error();
            unsafe { DeleteProcThreadAttributeList(list) };
            return Err(e);
        }
    }
    let mut si: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
    if let Some([i, o, e]) = stdio {
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = i;
        si.StartupInfo.hStdOutput = o;
        si.StartupInfo.hStdError = e;
    }
    if let Some(sw) = show {
        si.StartupInfo.dwFlags |= STARTF_USESHOWWINDOW;
        si.StartupInfo.wShowWindow = sw;
    }
    if use_list {
        si.lpAttributeList = list;
    }
    let app = wide(program);
    let mut cmd = command_line(program, args);
    let block = env.map(environment_block);
    let dir = cwd.map(wide);
    let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        CreateProcessW(
            app.as_ptr(),
            cmd.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            use_list as i32,
            flags | EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            block.as_ref().map(|b| b.as_ptr() as *const c_void).unwrap_or(std::ptr::null()),
            dir.as_ref().map(|d| d.as_ptr()).unwrap_or(std::ptr::null()),
            &si.StartupInfo,
            &mut pi,
        )
    };
    let err = io::Error::last_os_error();
    if use_list {
        unsafe { DeleteProcThreadAttributeList(list) };
    }
    if ok == 0 {
        return Err(err);
    }
    Ok(Proc { process: Handle(pi.hProcess), thread: Handle(pi.hThread), pid: pi.dwProcessId })
}

fn create_job(kill_on_close: bool) -> io::Result<Handle> {
    let job = Handle(unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) });
    if !job.valid() {
        return Err(io::Error::last_os_error());
    }
    if !arm_job(job.0, kill_on_close) {
        return Err(io::Error::last_os_error());
    }
    Ok(job)
}

/// Every job of Stella's lets processes break away (BREAKAWAY_OK): Bun spawns its detached children (the
/// runtime worker, an app opened for the person) with CREATE_BREAKAWAY_FROM_JOB, which fails with
/// ERROR_ACCESS_DENIED in a job that doesn't allow it. kill: the job ends what is in it when it closes.
fn arm_job(job: HANDLE, kill: bool) -> bool {
    if job.is_null() {
        return false;
    }
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK | if kill { JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE } else { 0 };
    unsafe { SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits as *const _ as *const c_void, std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32) != 0 }
}

// Stella's job: every process Stella starts runs in it for this launcher's whole life (across relaunches, so a
// runtime worker the next start reuses stays in it). While an engine runs it kills what is in it when it
// closes: a launcher that is killed or crashes takes the whole tree along. Once Stella has ended (a quit, or
// after end_tree) it doesn't, so what Stella let go (git finishing) lives on. A launcher on trial also holds
// the job of the launcher that started it (STELLA_LAUNCHER_TRIAL_JOB, inherited), where the previous run's
// runtime is, and arms it and sweeps it with its own.
static STELLA_JOB: Mutex<isize> = Mutex::new(0);
static EARLIER_JOB: Mutex<isize> = Mutex::new(0);
/// An engine of this launcher's runs (or a relaunch keeps its runtime): Stella's jobs kill on close.
static ENGINE_RUNNING: AtomicBool = AtomicBool::new(false);
pub const TRIAL_JOB_ENV: &str = "STELLA_LAUNCHER_TRIAL_JOB";

fn stella_job() -> Option<HANDLE> {
    let mut j = STELLA_JOB.lock().unwrap();
    if *j == 0 {
        match create_job(false) {
            Ok(mut h) => *j = std::mem::replace(&mut h.0, std::ptr::null_mut()) as isize,
            Err(e) => {
                log!("supervisor: could not make a job for Stella ({e}); its processes are followed one by one");
                return None;
            }
        }
    }
    Some(*j as HANDLE)
}

/// Arms Stella's job (never while on trial, so the launcher that started this one can adopt a working Stella
/// if this one dies, TLA+ M9) and the earlier launcher's (whose own handle keeps it open meanwhile).
fn arm_stella_jobs() {
    let running = ENGINE_RUNNING.load(Ordering::SeqCst);
    let own = *STELLA_JOB.lock().unwrap();
    if own != 0 {
        arm_job(own as HANDLE, running && !ON_TRIAL.load(Ordering::SeqCst));
    }
    let earlier = *EARLIER_JOB.lock().unwrap();
    if earlier != 0 {
        arm_job(earlier as HANDLE, running);
    }
}

fn engine_running(on: bool) {
    ENGINE_RUNNING.store(on, Ordering::SeqCst);
    arm_stella_jobs();
}

/// At startup: the job handed over by the launcher that started this one on trial, kept so that what its
/// last run left (a runtime this start reuses) ends with this launcher too.
pub fn adopt_earlier() {
    let value = std::env::var(TRIAL_JOB_ENV).unwrap_or_default();
    std::env::remove_var(TRIAL_JOB_ENV);
    if value.is_empty() {
        return;
    }
    let job = value.trim().parse::<usize>().unwrap_or(0) as HANDLE;
    let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
    if job.is_null() || unsafe { QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &mut info as *mut _ as *mut c_void, std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, std::ptr::null_mut()) } == 0 {
        log!("launcher: the job handed over isn't one; not using it");
        return;
    }
    unsafe { SetHandleInformation(job, HANDLE_FLAG_INHERIT, 0) };
    *EARLIER_JOB.lock().unwrap() = job as isize;
    log!("launcher: holding the job of the launcher that started this one ({} process(es) in it)", info.ActiveProcesses);
}

/// What an earlier launcher's run left in its job (swept with this launcher's own in end_tree).
fn end_earlier_job(why: &str) {
    let earlier = *EARLIER_JOB.lock().unwrap();
    if earlier != 0 && !job_members(earlier as HANDLE).is_empty() {
        end_job(earlier as HANDLE, 0, why);
    }
}
/// The pids in a job, now.
fn job_pids(job: HANDLE) -> Vec<u32> {
    let mut cap = 256usize;
    loop {
        let mut buf = vec![0usize; 2 + cap];
        let bytes = (buf.len() * std::mem::size_of::<usize>()) as u32;
        let ok = unsafe { QueryInformationJobObject(job, JobObjectBasicProcessIdList, buf.as_mut_ptr() as *mut c_void, bytes, std::ptr::null_mut()) };
        let hdr = buf.as_ptr() as *const u32;
        let (assigned, listed) = unsafe { (*hdr as usize, *hdr.add(1) as usize) };
        if ok == 0 && last_error() != ERROR_MORE_DATA {
            return vec![];
        }
        if assigned > listed && cap < 65536 {
            cap = assigned + 64;
            continue;
        }
        let ids = unsafe { std::slice::from_raw_parts((buf.as_ptr() as *const u8).add(8) as *const usize, listed.min(cap)) };
        return ids.iter().map(|p| *p as u32).filter(|p| *p != 0).collect();
    }
}

/// pid -> executable name and pid -> parent pid, from one process snapshot.
fn process_snapshot() -> (HashMap<u32, String>, HashMap<u32, u32>) {
    let mut names = HashMap::new();
    let mut parents = HashMap::new();
    let snap = Handle(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) });
    if !snap.valid() {
        return (names, parents);
    }
    let mut e: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut more = unsafe { Process32FirstW(snap.0, &mut e) } != 0;
    while more {
        let n = e.szExeFile.iter().position(|c| *c == 0).unwrap_or(e.szExeFile.len());
        names.insert(e.th32ProcessID, String::from_utf16_lossy(&e.szExeFile[..n]));
        parents.insert(e.th32ProcessID, e.th32ParentProcessID);
        more = unsafe { Process32NextW(snap.0, &mut e) } != 0;
    }
    (names, parents)
}

/// pid -> executable name, from one process snapshot.
fn process_names() -> HashMap<u32, String> {
    process_snapshot().0
}

/// A process's full executable path (empty when it can't be read).
fn process_image(h: HANDLE) -> String {
    let mut buf = vec![0u16; 32768];
    let mut n = buf.len() as u32;
    if unsafe { QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut n) } == 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..(n as usize).min(buf.len())])
}

/// When a process started (FILETIME ticks; 0 when it can't be read).
fn process_start_time(h: HANDLE) -> u64 {
    let mut times: [FILETIME; 4] = unsafe { std::mem::zeroed() };
    let [created, exited, kernel, user] = &mut times;
    if unsafe { GetProcessTimes(h, created, exited, kernel, user) } == 0 {
        return 0;
    }
    ((times[0].dwHighDateTime as u64) << 32) | times[0].dwLowDateTime as u64
}

/// Whether a process in Stella's job is Stella's own: it runs one of Stella's executables (super::is_stella_image),
/// and so does each process above it up to the engine (main_pid), or up to one that is gone (or whose id a later
/// process took). The engine itself always counts. Everything else in the job is left running: an app Stella opened
/// for the person that didn't leave the job, what a person's agent started, even Stella's own Bun (on the agent's
/// PATH) running a dev server under the agent's shell.
fn stella_own(pid: u32, main_pid: u32, parents: &HashMap<u32, u32>) -> bool {
    if main_pid != 0 && pid == main_pid {
        return true;
    }
    let h = Handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
    if !h.valid() {
        return false;
    }
    let mut image = process_image(h.0);
    let mut at = process_start_time(h.0);
    drop(h);
    let mut pid = pid;
    for _ in 0..32 {
        if !super::is_stella_image(&image) {
            return false;
        }
        let Some(&parent) = parents.get(&pid) else { return true };
        if (main_pid != 0 && parent == main_pid) || parent == 0 || parent == pid || parent == std::process::id() {
            return true;
        }
        let p = Handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, parent) });
        if !p.valid() {
            return true;
        }
        let parent_at = process_start_time(p.0);
        let parent_image = process_image(p.0);
        let exited = unsafe { WaitForSingleObject(p.0, 0) } != WAIT_TIMEOUT;
        // A parent that has exited (a handle still open to it opens, but its image can't be read any more), or whose id
        // a later process took, is gone.
        if exited || parent_image.is_empty() || parent_at == 0 || at == 0 || parent_at > at {
            return true;
        }
        pid = parent;
        image = parent_image;
        at = parent_at;
    }
    true
}

/// Which of a job's members the supervisor may act on, decided once per process for one sweep (a fresh parent
/// snapshot for processes it hasn't seen): git (never terminated, only waited for) and Stella's own programs
/// (stella_own). The others are logged once, when `place` is set, and left alone.
struct OwnSweep {
    main_pid: u32,
    place: Option<&'static str>,
    decided: HashMap<u32, bool>,
    logged: HashSet<u32>,
    left: usize,
}
impl OwnSweep {
    fn new(main_pid: u32, place: Option<&'static str>) -> OwnSweep {
        OwnSweep { main_pid, place, decided: HashMap::new(), logged: HashSet::new(), left: 0 }
    }
    fn filter(&mut self, members: Vec<Member>) -> Vec<Member> {
        if members.iter().any(|m| !m.is_git() && !self.decided.contains_key(&m.pid)) {
            let (_, parents) = process_snapshot();
            for m in &members {
                if !m.is_git() && !self.decided.contains_key(&m.pid) {
                    let own = stella_own(m.pid, self.main_pid, &parents);
                    self.decided.insert(m.pid, own);
                }
            }
        }
        let mut out = vec![];
        for m in members {
            if m.is_git() || self.decided.get(&m.pid).copied().unwrap_or(false) {
                out.push(m);
            } else if let Some(place) = self.place {
                if !self.logged.contains(&m.pid) {
                    self.left += 1;
                }
                super::note_left(&mut self.logged, &m, place);
            }
        }
        out
    }
}
fn job_members(job: HANDLE) -> Vec<Member> {
    let pids = job_pids(job);
    if pids.is_empty() {
        return vec![];
    }
    let names = process_names();
    let mut out: Vec<Member> = pids.into_iter().map(|pid| Member { pid, name: names.get(&pid).cloned().unwrap_or_default() }).collect();
    out.sort_by_key(|m| m.pid);
    out
}

/// Asks a process to end the way a Windows app is asked: WM_CLOSE to its top-level windows.
fn post_close(pid: u32) {
    unsafe extern "system" fn each(hwnd: HWND, param: LPARAM) -> BOOL {
        let mut owner = 0u32;
        GetWindowThreadProcessId(hwnd, &mut owner);
        if owner == param as u32 {
            PostMessageW(hwnd, WM_CLOSE, 0, 0);
        }
        1
    }
    unsafe { EnumWindows(Some(each), pid as LPARAM) };
}

fn terminate_pid(pid: u32) -> bool {
    let h = Handle(unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) });
    h.valid() && unsafe { TerminateProcess(h.0, 1) } != 0
}

type NtProcessFn = unsafe extern "system" fn(HANDLE) -> i32;
fn nt_process_fns() -> Option<(NtProcessFn, NtProcessFn)> {
    static FNS: std::sync::OnceLock<Option<(usize, usize)>> = std::sync::OnceLock::new();
    let f = FNS.get_or_init(|| unsafe {
        let ntdll = GetModuleHandleW(wide("ntdll.dll").as_ptr());
        if ntdll.is_null() {
            return None;
        }
        let s = GetProcAddress(ntdll, c"NtSuspendProcess".as_ptr() as *const u8)?;
        let r = GetProcAddress(ntdll, c"NtResumeProcess".as_ptr() as *const u8)?;
        Some((s as usize, r as usize))
    });
    f.map(|(s, r)| unsafe { (std::mem::transmute::<usize, NtProcessFn>(s), std::mem::transmute::<usize, NtProcessFn>(r)) })
}

/// Ends what of Stella's own is left in a job: WM_CLOSE, 3 s, then TerminateProcess for every non-git one until
/// none is left; git is never terminated (a killed git leaves index.lock behind) and gets up to 5 s more. The rest
/// of the job (an app Stella opened for the person, what a person's agent started: OwnSweep) is never touched.
fn end_job(job: HANDLE, main_pid: u32, why: &str) {
    let mut own = OwnSweep::new(main_pid, Some("job"));
    let members = own.filter(job_members(job));
    if members.is_empty() {
        if own.left > 0 {
            log!("supervisor: left {} process(es) that aren't Stella's own running", own.left);
        }
        return;
    }
    for m in &members {
        if m.is_git() {
            log!("containment: {why}: letting git finish ({} {})", m.pid, m.name);
        } else {
            log!("containment: {why}: asking {} ({}) to end", m.pid, m.name);
            post_close(m.pid);
        }
    }
    let deadline = crate::util::monotonic() + 3.0;
    while crate::util::monotonic() < deadline {
        if own.filter(job_members(job)).iter().all(|m| m.is_git()) {
            break;
        }
        crate::util::sleep_ms(50);
    }
    let mut rounds = 0;
    loop {
        let left: Vec<Member> = own.filter(job_members(job)).into_iter().filter(|m| !m.is_git()).collect();
        if left.is_empty() {
            break;
        }
        for m in &left {
            if rounds == 0 {
                log!("containment: {why}: {} ({}) didn't end within 3s; terminating it", m.pid, m.name);
            }
            terminate_pid(m.pid);
        }
        rounds += 1;
        if rounds > 200 {
            log!("containment: {} process(es) survive TerminateProcess; going on", left.len());
            break;
        }
        crate::util::sleep_ms(50);
    }
    let git_deadline = crate::util::monotonic() + 5.0;
    loop {
        let git: Vec<Member> = job_members(job).into_iter().filter(|m| m.is_git()).collect();
        if git.is_empty() {
            break;
        }
        if crate::util::monotonic() > git_deadline {
            log!("containment: {} git process(es) still running 5s later ({}); leaving them so git releases its own locks", git.len(), git.iter().map(|m| format!("{} {}", m.pid, m.name)).collect::<Vec<_>>().join(", "));
            break;
        }
        crate::util::sleep_ms(100);
    }
    if own.left > 0 {
        log!("supervisor: left {} process(es) that aren't Stella's own running", own.left);
    }
}

/// The current spawn's job, for the update hold (which window is Stella's) and for a launcher on trial,
/// whose spawns become kill-on-close once it is the installed launcher.
static CURRENT_JOB: Mutex<isize> = Mutex::new(0);
/// A launcher on trial: its spawns' jobs don't kill on close, so if it dies, the launcher that started it
/// can adopt a working Stella (TLA+ M9) from the trial job that holds them too.
static ON_TRIAL: AtomicBool = AtomicBool::new(false);

pub(crate) fn current_job_pids() -> Vec<u32> {
    let j = CURRENT_JOB.lock().unwrap();
    if *j == 0 { vec![] } else { job_pids(*j as HANDLE) }
}

// ---- The control channel: a named pipe, reconnectable for the life of the spawn ----

struct PipeShared {
    name: Vec<u16>,
    stop: Handle,
    first_connected: Handle,
    job: Handle,
    main_pid: AtomicU32,
    sd: isize,
}
impl Drop for PipeShared {
    fn drop(&mut self) {
        if self.sd != 0 {
            unsafe { LocalFree(self.sd as HLOCAL) };
        }
    }
}
impl PipeShared {
    fn security(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: self.sd as *mut c_void, bInheritHandle: 0 }
    }
    fn create(&self, first: bool) -> io::Result<Handle> {
        let sa = self.security();
        let mut mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
        if first {
            mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
        }
        let h = Handle(unsafe { CreateNamedPipeW(self.name.as_ptr(), mode, PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, &sa) });
        if !h.valid() {
            return Err(io::Error::last_os_error());
        }
        Ok(h)
    }
    fn stopped(&self) -> bool {
        unsafe { WaitForSingleObject(self.stop.0, 0) == WAIT_OBJECT_0 }
    }
    /// Whether pid is part of this spawn's tree.
    fn owns(&self, pid: u32) -> bool {
        if pid == self.main_pid.load(Ordering::Relaxed) {
            return true;
        }
        let h = Handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
        let mut r: BOOL = 0;
        h.valid() && unsafe { IsProcessInJob(h.0, self.job.0, &mut r) } != 0 && r != 0
    }
}

/// Waits for an overlapped operation (or the channel's stop); Ok(bytes) or the error.
fn wait_io(h: HANDLE, ov: &mut OVERLAPPED, stop: HANDLE) -> io::Result<u32> {
    let events = [ov.hEvent, stop];
    let w = unsafe { WaitForMultipleObjects(2, events.as_ptr(), 0, INFINITE) };
    let mut n = 0u32;
    if w != WAIT_OBJECT_0 {
        unsafe {
            CancelIoEx(h, ov);
            GetOverlappedResult(h, ov, &mut n, 1);
        }
        return Err(io::Error::new(io::ErrorKind::Interrupted, "channel closed"));
    }
    if unsafe { GetOverlappedResult(h, ov, &mut n, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(n)
}

fn new_event() -> Handle {
    Handle(unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) })
}

/// Connects instance h to a client (blocking until one comes or the channel stops). Ok(true) connected.
fn connect_instance(h: HANDLE, shared: &PipeShared) -> bool {
    let ev = new_event();
    let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
    ov.hEvent = ev.0;
    if unsafe { ConnectNamedPipe(h, &mut ov) } != 0 {
        return true;
    }
    match last_error() {
        ERROR_PIPE_CONNECTED => true,
        ERROR_IO_PENDING => wait_io(h, &mut ov, shared.stop.0).is_ok(),
        _ => false,
    }
}

struct PipeInst {
    h: Handle,
    shared: Arc<PipeShared>,
    connected: AtomicBool,
    connecting: Mutex<()>,
}

/// One connection of the channel. Clones share the pipe instance (reads and writes are overlapped, so the
/// reader thread never blocks a write).
pub struct Conn {
    inst: Arc<PipeInst>,
}

impl PipeInst {
    /// The first instance is handed out before Stella's host connects: its first read waits for the host
    /// (any client not in this spawn's job is let go, up to 16 times).
    fn ensure_connected(&self) -> bool {
        if self.connected.load(Ordering::Acquire) {
            return true;
        }
        let _g = self.connecting.lock().unwrap();
        if self.connected.load(Ordering::Acquire) {
            return true;
        }
        let mut refused = 0;
        loop {
            if self.shared.stopped() || !connect_instance(self.h.0, &self.shared) {
                return false;
            }
            let mut client = 0u32;
            let known = unsafe { GetNamedPipeClientProcessId(self.h.0, &mut client) } != 0 && client != 0;
            if known && self.shared.owns(client) {
                self.connected.store(true, Ordering::Release);
                unsafe { SetEvent(self.shared.first_connected.0) };
                return true;
            }
            log!("channel: refused a client {} that isn't part of this start", if known { format!("pid {client}") } else { "whose process can't be told".to_string() });
            unsafe { DisconnectNamedPipe(self.h.0) };
            refused += 1;
            if refused > 16 {
                return false;
            }
        }
    }
}

impl Read for Conn {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let inst = &self.inst;
        if !inst.ensure_connected() {
            return Ok(0);
        }
        let ev = new_event();
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = ev.0;
        let mut n = 0u32;
        let len = buf.len().min(u32::MAX as usize) as u32;
        if unsafe { ReadFile(inst.h.0, buf.as_mut_ptr(), len, &mut n, &mut ov) } != 0 {
            return Ok(n as usize);
        }
        let r = match last_error() {
            ERROR_IO_PENDING => wait_io(inst.h.0, &mut ov, inst.shared.stop.0),
            e => Err(io::Error::from_raw_os_error(e as i32)),
        };
        match r {
            Ok(n) => Ok(n as usize),
            Err(e) if matches!(e.raw_os_error().map(|c| c as u32), Some(ERROR_BROKEN_PIPE) | Some(ERROR_PIPE_NOT_CONNECTED) | Some(ERROR_OPERATION_ABORTED)) => Ok(0),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => Ok(0),
            Err(e) => Err(e),
        }
    }
}

impl Write for Conn {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let inst = &self.inst;
        if !inst.connected.load(Ordering::Acquire) {
            return Err(io::Error::new(io::ErrorKind::NotConnected, "Stella's host hasn't connected"));
        }
        let ev = new_event();
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = ev.0;
        let mut n = 0u32;
        let len = buf.len().min(u32::MAX as usize) as u32;
        if unsafe { WriteFile(inst.h.0, buf.as_ptr(), len, &mut n, &mut ov) } != 0 {
            return Ok(n as usize);
        }
        match last_error() {
            ERROR_IO_PENDING => wait_io(inst.h.0, &mut ov, inst.shared.stop.0).map(|n| n as usize),
            e => Err(io::Error::from_raw_os_error(e as i32)),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub fn conn_clone(c: &Conn) -> io::Result<Conn> {
    Ok(Conn { inst: c.inst.clone() })
}
pub fn shutdown_conn(c: &Conn) {
    unsafe {
        CancelIoEx(c.inst.h.0, std::ptr::null());
        DisconnectNamedPipe(c.inst.h.0);
    }
}
/// The pid of a channel connection's other end.
pub fn peer_pid(c: &Conn) -> Option<u32> {
    let mut pid = 0u32;
    (unsafe { GetNamedPipeClientProcessId(c.inst.h.0, &mut pid) } != 0 && pid != 0).then_some(pid)
}

fn current_user_sid() -> Option<String> {
    let mut token: HANDLE = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return None;
    }
    let token = Handle(token);
    let mut size = 0u32;
    unsafe { GetTokenInformation(token.0, TokenUser, std::ptr::null_mut(), 0, &mut size) };
    let mut buf = vec![0u8; size as usize + 16];
    if unsafe { GetTokenInformation(token.0, TokenUser, buf.as_mut_ptr() as *mut c_void, buf.len() as u32, &mut size) } == 0 {
        return None;
    }
    let user = unsafe { &*(buf.as_ptr() as *const TOKEN_USER) };
    let mut s: *mut u16 = std::ptr::null_mut();
    if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut s) } == 0 {
        return None;
    }
    let out = from_wide(s);
    unsafe { LocalFree(s as HLOCAL) };
    Some(out)
}

/// Only this user may open the pipe (as the C++ launcher's D:P(A;;GA;;;<sid>)).
fn owner_only_descriptor() -> isize {
    let Some(sid) = current_user_sid() else { return 0 };
    let sddl = wide(format!("D:P(A;;GA;;;{sid})"));
    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), 1, &mut sd, std::ptr::null_mut()) } == 0 {
        return 0;
    }
    sd as isize
}

pub fn channel_name(_run: &Path, me: u32, gen: u64) -> String {
    format!(r"\\.\pipe\stella-launcher-{me}-{gen}")
}

// ---- The spawn ----

pub struct Child {
    pub pid: u32,
    pub output: Option<File>,
    process: Handle,
    /// Stella's job (not owned: it lives as long as the launcher).
    job: Option<isize>,
    status: Option<Exit>,
    frozen: Vec<Handle>,
    channel: Option<Arc<PipeShared>>,
}

/// Starts spec suspended in a fresh Job Object (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, no breakaway), with its
/// output on a pipe and the named pipe STELLA_LAUNCHER_PIPE served for the life of the spawn: the first
/// instance is returned (the host's first connection), reconnections go to `accepted`.
pub fn spawn(spec: &SpawnSpec, accepted: Sender<Conn>) -> io::Result<(Child, Conn)> {
    let job = stella_job();
    let shared = Arc::new(PipeShared {
        name: wide(&spec.channel_name),
        stop: new_event(),
        first_connected: new_event(),
        job: {
            let mut dup: HANDLE = std::ptr::null_mut();
            if let Some(j) = job {
                unsafe { DuplicateHandle(GetCurrentProcess(), j, GetCurrentProcess(), &mut dup, 0, 0, DUPLICATE_SAME_ACCESS) };
            }
            Handle(dup)
        },
        main_pid: AtomicU32::new(0),
        sd: owner_only_descriptor(),
    });
    let first = shared.create(true)?;

    let sa = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: std::ptr::null_mut(), bInheritHandle: 1 };
    let (mut out_r, mut out_w): (HANDLE, HANDLE) = (std::ptr::null_mut(), std::ptr::null_mut());
    if unsafe { CreatePipe(&mut out_r, &mut out_w, &sa, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let (out_r, out_w) = (Handle(out_r), Handle(out_w));
    unsafe { SetHandleInformation(out_r.0, HANDLE_FLAG_INHERIT, 0) };
    let nul_name = wide("NUL");
    let nul = Handle(unsafe { CreateFileW(nul_name.as_ptr(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, std::ptr::null_mut()) });

    // A quiet relaunch (an unattended update restart) must never take the foreground: Stella's first window
    // shows without activating, minimized for "minimized".
    let quiet = spec.env.iter().find(|(k, _)| k == crate::quiet::ENGINE_ENV).map(|(_, v)| v.trim().to_string()).filter(|v| !v.is_empty());
    let show = quiet.as_deref().map(|q| {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SW_SHOWMINNOACTIVE, SW_SHOWNOACTIVATE};
        (if q == "minimized" { SW_SHOWMINNOACTIVE } else { SW_SHOWNOACTIVATE }) as u16
    });
    let proc_ = create_process(&spec.program, &spec.args, Some(&spec.cwd), Some(&spec.env), &[], Some([nul.0, out_w.0, out_w.0]), CREATE_SUSPENDED, show)?;
    drop(out_w);
    drop(nul);
    let contained = job.map(|j| unsafe { AssignProcessToJobObject(j, proc_.process.0) } != 0).unwrap_or(false);
    if contained {
        engine_running(true);
    } else {
        log!("containment: could not put pid {} in its job (error {}); only it is tracked", proc_.pid, last_error());
    }
    unsafe { ResumeThread(proc_.thread.0) };
    let pid = proc_.pid;
    shared.main_pid.store(pid, Ordering::Relaxed);
    *CURRENT_JOB.lock().unwrap() = job.map(|j| j as isize).unwrap_or(0);

    // Reconnections: once the host has connected, a new instance always waits for the next connection.
    let listener = shared.clone();
    std::thread::spawn(move || {
        let waits = [listener.first_connected.0, listener.stop.0];
        if unsafe { WaitForMultipleObjects(2, waits.as_ptr(), 0, INFINITE) } != WAIT_OBJECT_0 {
            return;
        }
        loop {
            let h = match listener.create(false) {
                Ok(h) => h,
                Err(e) => {
                    log!("channel: could not make another pipe instance: {e}");
                    return;
                }
            };
            if !connect_instance(h.0, &listener) || listener.stopped() {
                return;
            }
            let c = Conn { inst: Arc::new(PipeInst { h, shared: listener.clone(), connected: AtomicBool::new(true), connecting: Mutex::new(()) }) };
            if accepted.send(c).is_err() {
                return;
            }
        }
    });

    let first = Conn { inst: Arc::new(PipeInst { h: first, shared: shared.clone(), connected: AtomicBool::new(false), connecting: Mutex::new(()) }) };
    let output = Some(unsafe { File::from_raw_handle(std::mem::replace(&mut { out_r }.0, std::ptr::null_mut())) });
    Ok((Child { pid, output, process: proc_.process, job: job.filter(|_| contained).map(|j| j as isize), status: None, frozen: vec![], channel: Some(shared) }, first))
}

impl Child {
    fn job_handle(&self) -> Option<HANDLE> {
        self.job.map(|j| j as HANDLE)
    }
    pub fn try_wait(&mut self) -> Option<Exit> {
        if self.status.is_none() && unsafe { WaitForSingleObject(self.process.0, 0) } == WAIT_OBJECT_0 {
            let mut code = 0u32;
            unsafe { GetExitCodeProcess(self.process.0, &mut code) };
            self.status = Some(Exit::Code(code as i32));
        }
        self.status
    }
    fn running(&mut self) -> bool {
        self.try_wait().is_none()
    }
    /// The spawn's live processes: everything in its job.
    pub fn members(&mut self) -> Vec<Member> {
        match self.job_handle() {
            Some(j) => job_members(j),
            None if self.running() => vec![Member { pid: self.pid, name: process_names().remove(&self.pid).unwrap_or_default() }],
            None => vec![],
        }
    }
    pub fn owns_pid(&mut self, pid: u32) -> bool {
        pid == self.pid || self.job_handle().map(|j| job_pids(j).contains(&pid)).unwrap_or(false)
    }
    /// NtSuspendProcess the engine and each of Stella's own processes in the job (again for any started
    /// meanwhile): nothing of Stella's can paint, write its status or answer while the supervisor decides. What
    /// else is in the job (an app Stella opened for the person, OwnSweep) keeps running.
    pub fn freeze(&mut self) -> bool {
        let Some((suspend, _)) = nt_process_fns() else { return false };
        let mut done: HashSet<u32> = HashSet::new();
        let mut own = OwnSweep::new(self.pid, None);
        let mut all = true;
        for _ in 0..4 {
            let pids: Vec<u32> = match self.job_handle() {
                Some(j) => own.filter(job_members(j)).into_iter().map(|m| m.pid).collect(),
                None => vec![self.pid],
            };
            let fresh: Vec<u32> = pids.into_iter().filter(|p| !done.contains(p)).collect();
            if fresh.is_empty() {
                return all;
            }
            for pid in fresh {
                done.insert(pid);
                let h = Handle(unsafe { OpenProcess(PROCESS_SUSPEND_RESUME | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
                if !h.valid() || unsafe { suspend(h.0) } < 0 {
                    all = false;
                    continue;
                }
                self.frozen.push(h);
            }
        }
        false
    }
    pub fn thaw(&mut self) {
        if let Some((_, resume)) = nt_process_fns() {
            for h in self.frozen.drain(..) {
                unsafe { resume(h.0) };
            }
        }
    }
    /// After Stella announced its exit and is still tearing down: WM_CLOSE, then TerminateProcess after 8 s.
    pub fn term_main(&self) {
        if self.status.is_some() {
            return;
        }
        post_close(self.pid);
        let mut dup: HANDLE = std::ptr::null_mut();
        if unsafe { DuplicateHandle(GetCurrentProcess(), self.process.0, GetCurrentProcess(), &mut dup, 0, 0, DUPLICATE_SAME_ACCESS) } != 0 {
            let h = Handle(dup);
            std::thread::spawn(move || {
                let h = h;
                if unsafe { WaitForSingleObject(h.0, 8000) } == WAIT_TIMEOUT {
                    unsafe { TerminateProcess(h.0, 1) };
                }
            });
        }
    }
    pub fn kill_main(&self) {
        if self.status.is_none() {
            unsafe { TerminateProcess(self.process.0, 1) };
        }
    }
    /// Before any respawn, or when the supervisor ends the run: everything in the job is asked to close,
    /// then every non-git process is terminated and waited for until the job holds none (TLA+ M2).
    pub fn end_tree(&mut self, why: &str) {
        self.thaw();
        match self.job_handle() {
            Some(j) => end_job(j, self.pid, why),
            None => {
                if self.running() {
                    log!("containment: {why}: ending {}", self.pid);
                    post_close(self.pid);
                    if unsafe { WaitForSingleObject(self.process.0, 3000) } == WAIT_TIMEOUT {
                        unsafe { TerminateProcess(self.process.0, 1) };
                        unsafe { WaitForSingleObject(self.process.0, 5000) };
                    }
                }
            }
        }
        end_earlier_job(why);
        engine_running(false);
    }
    /// A normal quit with no respawn: the job stops killing on close, so background work (git fetch)
    /// finishes on its own.
    pub fn release(&mut self) {
        self.thaw();
        engine_running(false);
    }
    /// A clean relaunch: what the run leaves (its runtime) stays in Stella's job, still armed.
    pub fn keep_for_next(&mut self) {
        self.thaw();
    }
    pub fn close_channel(&mut self) {
        if let Some(s) = self.channel.take() {
            unsafe { SetEvent(s.stop.0) };
        }
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        self.close_channel();
        self.thaw();
        let mut cur = CURRENT_JOB.lock().unwrap();
        if let Some(j) = self.job_handle() {
            if *cur == j as isize {
                *cur = 0;
            }
        }
    }
}

// ---- Quiet relaunch (an unattended update restart: nothing of Stella's or the launcher's takes focus) ----

/// "behind" | "minimized" | "hidden" while a quiet relaunch is under way (crate::quiet holds it).
pub fn launch_quiet() -> Option<String> {
    crate::quiet::get()
}

// ---- Quit requests (console control events; session end comes to the window) ----

static QUIT: AtomicBool = AtomicBool::new(false);
pub(crate) fn request_quit() {
    QUIT.store(true, Ordering::SeqCst);
}
unsafe extern "system" fn on_console(kind: u32) -> BOOL {
    use windows_sys::Win32::System::Console::{CTRL_BREAK_EVENT, CTRL_CLOSE_EVENT, CTRL_C_EVENT, CTRL_SHUTDOWN_EVENT};
    if matches!(kind, CTRL_C_EVENT | CTRL_BREAK_EVENT | CTRL_CLOSE_EVENT | CTRL_SHUTDOWN_EVENT) {
        request_quit();
        return 1;
    }
    0
}
pub fn install_signal_handlers() {
    unsafe { windows_sys::Win32::System::Console::SetConsoleCtrlHandler(Some(on_console), 1) };
}
pub fn quit_requested() -> bool {
    QUIT.load(Ordering::SeqCst)
}

// ---- Trial: a launcher on trial (--trial <lock>:<pipe>:<parent>[:links]) ----

pub struct TrialHandle {
    pipe: isize,
    parent: isize,
}
unsafe impl Send for TrialHandle {}

pub fn trial_adopt(paths: &crate::paths::Paths, o: &crate::cli::Options) -> (Option<TrialHandle>, Option<RawLock>) {
    let Some((lock, pipe, parent, _links)) = o.trial else { return (None, None) };
    let (lock_h, pipe_h) = (lock as usize as HANDLE, pipe as usize as HANDLE);
    unsafe {
        SetHandleInformation(lock_h, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(pipe_h, HANDLE_FLAG_INHERIT, 0);
    }
    if !handle_is_file(lock_h, &paths.lock_file()) {
        log!("launcher: the handle handed over isn't {}; not using it", paths.lock_file().display());
        unsafe { CloseHandle(pipe_h) };
        return (None, None);
    }
    let parent_h = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, parent) };
    ON_TRIAL.store(true, Ordering::SeqCst);
    (Some(TrialHandle { pipe: pipe_h as isize, parent: parent_h as isize }), Some(lock_h as isize))
}

pub fn trial_send_ready(t: &TrialHandle) -> bool {
    let mut n = 0u32;
    unsafe { WriteFile(t.pipe as HANDLE, b"ready\n".as_ptr(), 6, &mut n, std::ptr::null_mut()) != 0 && n == 6 }
}

/// Waits for the launcher that started this one to exit; from then on this launcher's spawns are contained
/// as the installed launcher's are (kill on job close).
pub fn trial_wait_parent(t: TrialHandle) {
    unsafe { CloseHandle(t.pipe as HANDLE) };
    let parent = Handle(t.parent as HANDLE);
    if parent.valid() && unsafe { WaitForSingleObject(parent.0, 60_000) } == WAIT_TIMEOUT {
        log!("update: the previous launcher is still running after 60s; taking Stella.exe once it exits");
        unsafe { WaitForSingleObject(parent.0, INFINITE) };
    }
    ON_TRIAL.store(false, Ordering::SeqCst);
    arm_stella_jobs();
}

/// This launcher (Stella.exe.update, on trial) becomes Stella.exe once the launcher that started it exited.
pub fn promote_self(paths: &crate::paths::Paths) -> bool {
    let own = own_exe();
    let slot = candidate_launcher(paths);
    let installed = installed_launcher(paths);
    if !own.to_string_lossy().eq_ignore_ascii_case(&slot.to_string_lossy()) {
        log!("update: {} isn't this launcher ({}); not moving it into place", slot.display(), own.display());
        return false;
    }
    let (from, to) = (wide(&own), wide(&installed));
    for attempt in 0..20 {
        if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) } != 0 {
            log!("update: {} is now the installed launcher {}", crate::config::get().version, installed.display());
            return true;
        }
        if attempt == 19 {
            log!("update: could not put {} in place of {} (error {}); running from {} until the next start", crate::config::get().version, installed.display(), last_error(), own.display());
        }
        crate::util::sleep_ms(250);
    }
    false
}

pub enum TrialEnd {
    Promoted,
    Failed(String, Option<u32>),
}

/// The newest status record a launcher (pid) wrote for its spawns, if its Stella is working: painted,
/// ready, or running a turn.
fn working_status(paths: &crate::paths::Paths, launcher_pid: u32, job: HANDLE) -> Option<(String, u32)> {
    let prefix = format!("start-{launcher_pid}-");
    let mut best: Option<(u64, serde_json::Value)> = None;
    for e in std::fs::read_dir(paths.run_dir()).ok()?.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(gen) = name.strip_prefix(&prefix).and_then(|r| r.strip_suffix(".json")).and_then(|g| g.parse::<u64>().ok()) else { continue };
        if best.as_ref().map(|(g, _)| gen > *g).unwrap_or(true) {
            if let Some(v) = crate::util::read_json(&e.path()) {
                best = Some((gen, v));
            }
        }
    }
    let (_, v) = best?;
    let pid = v.get("pid").and_then(|p| p.as_u64())? as u32;
    if !job_pids(job).contains(&pid) {
        return None;
    }
    let phase = v.get("phase").and_then(|p| p.as_str()).unwrap_or("").to_string();
    let turn = v.get("turn").and_then(|t| t.as_bool()).unwrap_or(false);
    (phase == "window-painted" || phase == "ready" || turn).then_some((if turn { "a turn is running".into() } else { phase }, pid))
}

/// A Stella the dead candidate left working (TLA+ M9): it keeps running, contained in the trial job, and
/// this launcher holds the lock until its engine exits; then the job is emptied before anything starts
/// again (M2). Stella quitting (exit 0) ends this launcher too.
fn adopt(job: &Handle, version: i64, why: &str) {
    let names = process_names();
    let engine = job_pids(job.0).into_iter().find(|p| names.get(p).map(|n| n.eq_ignore_ascii_case("stella-engine.exe")).unwrap_or(false));
    log!("update: {version} stopped ({why}) while its Stella works; keeping that Stella running instead of ending it");
    let engine_h = engine.map(|p| Handle(unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, p) }));
    let mut code = 1u32;
    match engine_h.filter(|h| h.valid()) {
        Some(h) => loop {
            if quit_requested() {
                end_job(job.0, 0, "a quit signal while Stella was adopted");
                break;
            }
            if unsafe { WaitForSingleObject(h.0, 500) } == WAIT_OBJECT_0 {
                unsafe { GetExitCodeProcess(h.0, &mut code) };
                break;
            }
        },
        None => {
            while job_members(job.0).iter().any(|m| !m.is_git()) && !quit_requested() {
                crate::util::sleep_ms(500);
            }
            code = 0;
        }
    }
    end_job(job.0, 0, "the adopted Stella ended");
    if code == 0 || quit_requested() {
        log!("update: the adopted Stella quit; this launcher exits");
        crate::setup::flush();
        std::process::exit(0);
    }
    log!("update: the adopted Stella ended (exit {code}); starting Stella here");
}

/// Starts the staged candidate with this launcher's lock and a pipe's write end inherited
/// (--trial <lock>:<pipe>:<pid>:1), in a trial job, and waits for "ready\n" (Promoted: this launcher
/// exits and the candidate moves itself into place).
pub fn run_trial(ctx: &mut crate::Ctx, candidate: &Path, show: bool, timeout: f64) -> TrialEnd {
    let Some(lock) = ctx._lock.as_ref().map(|l| l.raw() as HANDLE) else { return TrialEnd::Failed("no lock".into(), None) };
    let version = crate::trial::probe_version(candidate);
    let sa = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: std::ptr::null_mut(), bInheritHandle: 1 };
    let (mut rd, mut wr): (HANDLE, HANDLE) = (std::ptr::null_mut(), std::ptr::null_mut());
    if unsafe { CreatePipe(&mut rd, &mut wr, &sa, 0) } == 0 {
        return TrialEnd::Failed("pipe".into(), None);
    }
    let (rd, wr) = (Handle(rd), Handle(wr));
    unsafe { SetHandleInformation(rd.0, HANDLE_FLAG_INHERIT, 0) };
    let mut lock_dup: HANDLE = std::ptr::null_mut();
    if unsafe { DuplicateHandle(GetCurrentProcess(), lock, GetCurrentProcess(), &mut lock_dup, 0, 1, DUPLICATE_SAME_ACCESS) } == 0 {
        return TrialEnd::Failed("could not hand over the lock".into(), None);
    }
    let lock_dup = Handle(lock_dup);
    let mut args = vec!["--start".to_string(), "--trial".to_string(), format!("{}:{}:{}:1", lock_dup.0 as usize, wr.0 as usize, std::process::id())];
    if show {
        args.push("--show".into());
    }
    if let Some(b) = &ctx.opts.backend {
        args.push("--backend".into());
        args.push(b.clone());
    }
    let links: Vec<String> = ctx.links.drain(..).collect();
    args.extend(links.iter().cloned());
    let job = match create_job(false) {
        Ok(j) => j,
        Err(e) => return TrialEnd::Failed(format!("no job: {e}"), None),
    };
    let cwd = candidate.parent().map(Path::to_path_buf);
    // A quiet relaunch stays quiet across the handover (the candidate reads STELLA_LAUNCHER_QUIET).
    let quiet = launch_quiet();
    // Stella's job goes along (inherited, STELLA_LAUNCHER_TRIAL_JOB): what the run that just ended left (a
    // runtime the candidate's start reuses) stays in a live, armed job whichever launcher ends up installed.
    let job_for_child = stella_job().and_then(|own| {
        let mut dup: HANDLE = std::ptr::null_mut();
        (unsafe { DuplicateHandle(GetCurrentProcess(), own, GetCurrentProcess(), &mut dup, 0, 1, DUPLICATE_SAME_ACCESS) } != 0).then(|| Handle(dup))
    });
    let env: Option<Vec<(String, String)>> = (quiet.is_some() || job_for_child.is_some()).then(|| {
        let mut e: Vec<(String, String)> = std::env::vars().filter(|(k, _)| !k.eq_ignore_ascii_case(crate::quiet::LAUNCHER_ENV) && !k.eq_ignore_ascii_case(TRIAL_JOB_ENV)).collect();
        if let Some(q) = &quiet {
            e.push((crate::quiet::LAUNCHER_ENV.into(), q.clone()));
        }
        if let Some(j) = &job_for_child {
            e.push((TRIAL_JOB_ENV.into(), (j.0 as usize).to_string()));
        }
        e
    });
    let show = quiet.as_ref().map(|_| windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNOACTIVATE as u16);
    let inherit: Vec<HANDLE> = [Some(lock_dup.0), Some(wr.0), job_for_child.as_ref().map(|j| j.0)].into_iter().flatten().collect();
    let p = match create_process(candidate, &args, cwd.as_deref(), env.as_deref(), &inherit, None, CREATE_SUSPENDED, show) {
        Ok(p) => p,
        Err(e) => {
            ctx.links.extend(links);
            return TrialEnd::Failed(format!("could not start: {e}"), None);
        }
    };
    drop(lock_dup);
    drop(wr);
    drop(job_for_child);
    if unsafe { AssignProcessToJobObject(job.0, p.process.0) } == 0 {
        log!("update: could not put the candidate in a job (error {})", last_error());
    }
    unsafe { ResumeThread(p.thread.0) };
    if quiet.is_none() {
        unsafe { windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(p.pid) };
    }
    log!("update: {version} is on trial (pid {})", p.pid);
    let deadline = crate::util::monotonic() + timeout;
    let mut got: Vec<u8> = vec![];
    let mut exited = false;
    let mut timed_out = false;
    loop {
        let mut avail = 0u32;
        if unsafe { PeekNamedPipe(rd.0, std::ptr::null_mut(), 0, std::ptr::null_mut(), &mut avail, std::ptr::null_mut()) } == 0 {
            break;
        }
        if avail > 0 {
            let mut buf = [0u8; 4096];
            let mut n = 0u32;
            if unsafe { ReadFile(rd.0, buf.as_mut_ptr(), buf.len() as u32, &mut n, std::ptr::null_mut()) } != 0 && n > 0 {
                got.extend_from_slice(&buf[..n as usize]);
            }
            while let Some(nl) = got.iter().position(|b| *b == b'\n') {
                let line = String::from_utf8_lossy(&got[..nl]).to_string();
                got.drain(..=nl);
                if line == "ready" {
                    return TrialEnd::Promoted;
                }
                if let Some(l) = line.strip_prefix("link ") {
                    if crate::cli::is_stella_link(l) {
                        ctx.links.push(l.to_string());
                    }
                }
            }
            if got.len() > 32768 {
                got.clear();
            }
            continue;
        }
        if exited {
            break;
        }
        if unsafe { WaitForSingleObject(p.process.0, 250) } == WAIT_OBJECT_0 {
            exited = true;
        }
        if crate::util::monotonic() >= deadline {
            log!("update: the candidate didn't get Stella ready in {}s; stopping it", timeout as i64);
            timed_out = true;
            break;
        }
    }
    let mut code = 0u32;
    if !timed_out {
        unsafe {
            WaitForSingleObject(p.process.0, 10_000);
            GetExitCodeProcess(p.process.0, &mut code);
        }
        if let Some((state, _)) = working_status(&ctx.paths, p.pid, job.0) {
            let why = format!("exit {code}");
            let _ = state;
            adopt(&job, version, &why);
            return TrialEnd::Failed(why, Some(p.pid));
        }
    }
    end_job(job.0, p.pid, "the candidate launcher's trial ended");
    unsafe { GetExitCodeProcess(p.process.0, &mut code) };
    TrialEnd::Failed(if timed_out { "timeout".into() } else { format!("exit {code}") }, Some(p.pid))
}

// ---- A second start: the running launcher's window takes its links and comes forward ----

const WINDOW_CLASS: &str = "StellaLauncherWindow";
const ROOT_PROPERTY: &str = "StellaLauncherRoot";
const OPEN_URL_COPYDATA: usize = 0x5354_4c4b;
const WM_UI_ACTIVATE: u32 = windows_sys::Win32::UI::WindowsAndMessaging::WM_APP + 6;

/// The tag a launcher window carries for its install root (FNV-1a over the lower-cased path, as the C++
/// launcher computed it, so either finds the other).
pub(crate) fn root_tag(root: &Path) -> usize {
    let mut h: u32 = 2_166_136_261;
    for u in root.as_os_str().encode_wide() {
        let lower = char::from_u32(u as u32).map(|c| {
            let mut l = c.to_lowercase();
            match (l.next(), l.next()) {
                (Some(x), None) if (x as u32) <= 0xffff => x as u32,
                _ => u as u32,
            }
        });
        h ^= lower.unwrap_or(u as u32);
        h = h.wrapping_mul(16_777_619);
    }
    (h | 1) as usize
}

fn find_launcher_window(root: &Path) -> HWND {
    let class = wide(WINDOW_CLASS);
    let prop = wide(ROOT_PROPERTY);
    let tag = root_tag(root);
    let mut after: HWND = std::ptr::null_mut();
    loop {
        let w = unsafe { FindWindowExW(std::ptr::null_mut(), after, class.as_ptr(), std::ptr::null()) };
        if w.is_null() {
            return w;
        }
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(w, &mut pid) };
        if pid != std::process::id() && unsafe { GetPropW(w, prop.as_ptr()) } as usize == tag {
            return w;
        }
        after = w;
    }
}

pub fn ask_running_launcher_to_show(paths: &crate::paths::Paths, links: &[String]) {
    use windows_sys::Win32::System::DataExchange::COPYDATASTRUCT;
    let until = crate::util::monotonic() + 10.0;
    let w = loop {
        let w = find_launcher_window(&paths.root);
        if !w.is_null() || crate::util::monotonic() > until {
            break w;
        }
        crate::util::sleep_ms(200);
    };
    if w.is_null() {
        log!("launcher: the running launcher shows no window");
        return;
    }
    for l in links {
        let text: Vec<u16> = OsStr::new(l).encode_wide().collect();
        let data = COPYDATASTRUCT { dwData: OPEN_URL_COPYDATA, cbData: (text.len() * 2) as u32, lpData: text.as_ptr() as *mut c_void };
        let mut taken = 0usize;
        if unsafe { SendMessageTimeoutW(w, WM_COPYDATA, 0, &data as *const _ as LPARAM, SMTO_ABORTIFHUNG, 5000, &mut taken) } == 0 || taken == 0 {
            log!("launcher: the running launcher didn't take the stella:// link");
        }
    }
    unsafe {
        windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(windows_sys::Win32::UI::WindowsAndMessaging::ASFW_ANY);
        PostMessageW(w, WM_UI_ACTIVATE, 1, 0);
    }
    log!("launcher: another launcher owns {}; showed its window", paths.root.display());
}

// ---- The update hold (a separate process: Stella.exe --hold-window) ----

pub fn start_hold(msg: &serde_json::Value, _paths: &crate::paths::Paths) -> Option<u32> {
    window::start_hold(msg)
}
pub fn end_hold(pid: u32) {
    window::end_hold(pid)
}
pub fn hold_window_main(h: &crate::cli::HoldWindow) -> i32 {
    window::hold_main(h)
}
// ---- The launcher's own updates (crate::updater): Windows' asset, its signature check, its staging ----

pub fn update_asset() -> &'static str {
    "Stella.exe"
}

/// Windows' classical check is Authenticode on the download itself (stage_update), as the C++ launcher did;
/// SHA256SUMS carries no separate classical signature here.
pub fn classical_update_check(_version: i64, _sums: &str, _base: &str) -> Result<(), String> {
    Ok(())
}

/// The signer as the C++ launcher pinned it when the build named none.
const DEFAULT_UPDATE_SIGNER: &str = "FromYou, LLC";

/// A publisher name reduced to what identifies the company: no case, commas, periods or repeated spaces.
/// "FromYou, LLC" (the DigiCert certificate) and "FROMYOU, LLC" or "FromYou LLC" (the same validated company as
/// another CA writes it) all match, so a launcher installed today still takes updates signed through a
/// different signing service.
fn publisher_key(name: &str) -> String {
    let mut key = String::new();
    for c in name.chars() {
        if c == ',' || c == '.' {
            continue;
        }
        if c.is_whitespace() {
            if !key.is_empty() && !key.ends_with(' ') {
                key.push(' ');
            }
            continue;
        }
        key.extend(c.to_lowercase());
    }
    key.trim_end().to_string()
}

/// WinVerifyTrust (Authenticode, whole-chain revocation except the root) and the leaf signer's display name,
/// which must be the pinned publisher.
fn verify_signer(path: &Path, pinned: &str) -> Result<(), String> {
    use windows_sys::Win32::Security::Cryptography::{CertGetNameStringW, CERT_NAME_SIMPLE_DISPLAY_TYPE};
    use windows_sys::Win32::Security::WinTrust::*;
    let p = wide(path);
    let mut file: WINTRUST_FILE_INFO = unsafe { std::mem::zeroed() };
    file.cbStruct = std::mem::size_of::<WINTRUST_FILE_INFO>() as u32;
    file.pcwszFilePath = p.as_ptr();
    let mut data: WINTRUST_DATA = unsafe { std::mem::zeroed() };
    data.cbStruct = std::mem::size_of::<WINTRUST_DATA>() as u32;
    data.dwUIChoice = WTD_UI_NONE;
    data.fdwRevocationChecks = WTD_REVOKE_WHOLECHAIN;
    data.dwUnionChoice = WTD_CHOICE_FILE;
    data.Anonymous = WINTRUST_DATA_0 { pFile: &mut file };
    data.dwStateAction = WTD_STATEACTION_VERIFY;
    data.dwProvFlags = WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT;
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    let hwnd = INVALID_HANDLE_VALUE as _;
    let status = unsafe { WinVerifyTrust(hwnd, &mut action, &mut data as *mut WINTRUST_DATA as *mut c_void) };
    let mut signer = String::new();
    if status == 0 {
        unsafe {
            let provider = WTHelperProvDataFromStateData(data.hWVTStateData);
            let sgnr = if provider.is_null() { std::ptr::null_mut() } else { WTHelperGetProvSignerFromChain(provider, 0, 0, 0) };
            let cert = if sgnr.is_null() { std::ptr::null_mut() } else { WTHelperGetProvCertFromChain(sgnr, 0) };
            if !cert.is_null() && !(*cert).pCert.is_null() {
                let mut name = [0u16; 256];
                let n = CertGetNameStringW((*cert).pCert, CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, std::ptr::null(), name.as_mut_ptr(), name.len() as u32);
                if n > 1 {
                    signer = String::from_utf16_lossy(&name[..(n as usize - 1)]);
                }
            }
        }
    }
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    unsafe { WinVerifyTrust(hwnd, &mut action, &mut data as *mut WINTRUST_DATA as *mut c_void) };
    if status != 0 {
        return Err(format!("its signature does not verify (0x{:08x})", status as u32));
    }
    if signer.is_empty() || publisher_key(&signer) != publisher_key(pinned) {
        return Err(format!("it is signed by \"{signer}\", not {pinned}"));
    }
    Ok(())
}

/// The verified download becomes Stella.exe.update once its Authenticode signature is the pinned publisher's
/// and it reports the published version. STELLA_LAUNCHER_UPDATE_SKIP_SIGNATURE=1 skips the signature only
/// together with an STELLA_LAUNCHER_UPDATE_URL override (testing), as before.
pub fn stage_update(paths: &crate::paths::Paths, download: &Path, version: i64) -> Result<PathBuf, String> {
    let overridden = std::env::var("STELLA_LAUNCHER_UPDATE_URL").map(|u| !u.trim().is_empty()).unwrap_or(false);
    let skip = overridden && std::env::var("STELLA_LAUNCHER_UPDATE_SKIP_SIGNATURE").map(|v| v.trim() == "1").unwrap_or(false);
    let configured = crate::config::get().update_signer.trim().to_string();
    let pinned = if configured.is_empty() { DEFAULT_UPDATE_SIGNER.to_string() } else { configured };
    if skip {
        log!("update: not checking the signature (STELLA_LAUNCHER_UPDATE_SKIP_SIGNATURE)");
    } else {
        verify_signer(download, &pinned).map_err(|e| format!("Stella.exe {e}; discarded"))?;
    }
    let probed = crate::trial::probe_version(download);
    if probed != version {
        return Err(format!("the download reports version {probed}, not {version}; discarded"));
    }
    log!("update: verified {version}{}", if skip { String::new() } else { format!(", signed by {pinned}") });
    let candidate = candidate_launcher(paths);
    if let Some(d) = candidate.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    replace_file(download, &candidate).map_err(|e| format!("could not stage the update at {}: {e}", candidate.display()))?;
    Ok(candidate)
}
/// Windows: an engine a killed launcher leaves ends with Stella's job (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE), so there is
/// nothing to record or to end at the next start.
pub struct ActiveEngine;
impl ActiveEngine {
    pub fn note(_paths: &crate::paths::Paths, _pid: u32, _slot: &Path, _engine: &Path, _bun: &Path) -> ActiveEngine {
        ActiveEngine
    }
}
#[allow(dead_code)]
pub fn forget_active_engine(_paths: &crate::paths::Paths) {}
pub fn end_orphaned_engines(_paths: &crate::paths::Paths) {}

// ---- What a start that is about to run out of time is doing (stuck.rs) ----

fn ticks(t: &FILETIME) -> u64 {
    (t.dwHighDateTime as u64) << 32 | t.dwLowDateTime as u64
}

/// Processor time these processes have used, in 100 ns.
fn used_by(processes: &[Handle]) -> u64 {
    let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    processes
        .iter()
        .map(|p| {
            let (mut born, mut ended, mut kernel, mut user) = (zero, zero, zero, zero);
            if unsafe { GetProcessTimes(p.0, &mut born, &mut ended, &mut kernel, &mut user) } == 0 { 0 } else { ticks(&kernel) + ticks(&user) }
        })
        .sum()
}

/// The whole computer's (idle, total) processor time.
fn system_times() -> Option<(u64, u64)> {
    let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut idle, mut kernel, mut user) = (zero, zero, zero);
    // The kernel time includes the idle time.
    (unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } != 0).then(|| (ticks(&idle), ticks(&kernel) + ticks(&user)))
}

/// The (idle, now) times of the volume Stella is on. Opened without any access, which needs no administrator.
struct Disk(Handle);
impl Disk {
    fn open(root: &Path) -> Option<Disk> {
        let drive = root.to_str().filter(|r| r.as_bytes().get(1) == Some(&b':'))?.chars().next()?;
        let h = Handle(unsafe { CreateFileW(wide(format!("\\\\.\\{drive}:")).as_ptr(), 0, FILE_SHARE_READ | FILE_SHARE_WRITE, std::ptr::null(), OPEN_EXISTING, 0, std::ptr::null_mut()) });
        h.valid().then_some(Disk(h))
    }
    fn times(&self) -> Option<(i64, i64)> {
        let mut p: DISK_PERFORMANCE = unsafe { std::mem::zeroed() };
        let mut n = 0u32;
        let ok = unsafe { DeviceIoControl(self.0 .0, IOCTL_DISK_PERFORMANCE, std::ptr::null(), 0, &mut p as *mut _ as *mut c_void, std::mem::size_of::<DISK_PERFORMANCE>() as u32, &mut n, std::ptr::null_mut()) };
        (ok != 0).then_some((p.IdleTime, p.QueryTime))
    }
}
impl Drop for Disk {
    fn drop(&mut self) {
        // Asking switched the volume's counters on.
        let mut n = 0u32;
        unsafe { DeviceIoControl(self.0 .0, IOCTL_DISK_PERFORMANCE_OFF, std::ptr::null(), 0, std::ptr::null_mut(), 0, &mut n, std::ptr::null_mut()) };
    }
}

/// Which graphics code the engine has loaded, by the names display drivers use.
fn graphics_loaded(engine: u32) -> Option<&'static str> {
    let h = Handle(unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, engine) });
    if !h.valid() {
        return None;
    }
    let mut modules: Vec<HMODULE> = vec![std::ptr::null_mut(); 1024];
    let mut bytes = 0u32;
    if unsafe { K32EnumProcessModulesEx(h.0, modules.as_mut_ptr(), (modules.len() * std::mem::size_of::<HMODULE>()) as u32, &mut bytes, LIST_MODULES_ALL) } == 0 {
        return None;
    }
    modules.truncate(bytes as usize / std::mem::size_of::<HMODULE>());
    let names: Vec<String> = modules
        .iter()
        .map(|m| {
            let mut name = [0u16; 128];
            let n = unsafe { K32GetModuleBaseNameW(h.0, *m, name.as_mut_ptr(), name.len() as u32) };
            String::from_utf16_lossy(&name[..n as usize]).to_ascii_lowercase()
        })
        .collect();
    let any = |starts: &[&str]| names.iter().any(|n| starts.iter().any(|s| n.starts_with(s)));
    Some(if any(&["nvwgf2um", "nvldumd", "nvoglv", "atidxx", "aticfx", "atiuxp", "amdxx", "amdxn", "amdxc", "amdvlk", "igd10", "igd11", "igd12", "igdumd", "igvk", "igxelp", "qcdx", "qcvk"]) {
        "driver"
    } else if any(&["d3d10warp"]) {
        "software"
    } else if any(&["d3d11", "d3d12", "vulkan-1"]) {
        "system"
    } else {
        "none"
    })
}

impl Child {
    /// Reads what this start is doing on its own thread; nothing here holds the supervisor up.
    pub fn stuck_reading(&self, root: &Path) -> Option<std::sync::mpsc::Receiver<crate::stuck::Reading>> {
        let mut dup: HANDLE = std::ptr::null_mut();
        if unsafe { DuplicateHandle(GetCurrentProcess(), self.job_handle()?, GetCurrentProcess(), &mut dup, 0, 0, DUPLICATE_SAME_ACCESS) } == 0 {
            return None;
        }
        let (job, engine, root) = (Handle(dup), self.pid, root.to_path_buf());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let job = job;
            let members = job_members(job.0);
            // The job can hold a program Stella opened for the person: only Stella's own are looked at.
            let own = OwnSweep::new(engine, None).filter(members.iter().map(|m| Member { pid: m.pid, name: m.name.clone() }).collect());
            let open: Vec<Handle> = own.iter().map(|m| Handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, m.pid) })).filter(|h| h.valid()).collect();
            let names: Vec<String> = members.into_iter().map(|m| m.name).collect();
            let disk = Disk::open(&root);
            let (app0, system0, disk0) = (used_by(&open), system_times(), disk.as_ref().and_then(Disk::times));
            std::thread::sleep(std::time::Duration::from_millis(crate::stuck::SAMPLE_MS));
            let (app1, system1, disk1) = (used_by(&open), system_times(), disk.as_ref().and_then(Disk::times));
            let share = |part: u64, all: u64| (all > 0).then(|| (part.min(all) * 100 / all) as u32);
            let mut memory: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
            memory.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
            let _ = tx.send(crate::stuck::Reading {
                reached: crate::stuck::reached(&names),
                // Busy: more than a twentieth of one processor.
                app: (!open.is_empty()).then_some(if app1.saturating_sub(app0) > crate::stuck::SAMPLE_MS * 10_000 / 20 { "busy" } else { "idle" }),
                cpu_free: system0.zip(system1).and_then(|(a, b)| share(b.0.saturating_sub(a.0), b.1.saturating_sub(a.1))),
                memory_free: (unsafe { GlobalMemoryStatusEx(&mut memory) } != 0).then(|| share(memory.ullAvailPhys, memory.ullTotalPhys)).flatten(),
                disk: disk0.zip(disk1).and_then(|(a, b)| share((b.0 - a.0).max(0) as u64, (b.1 - a.1).max(0) as u64)).map(|idle| if idle < 20 { "busy" } else { "quiet" }),
                graphics: graphics_loaded(engine),
            });
        });
        Some(rx)
    }
}

/// Ends what a relaunch kept for the next start, when no start follows: its runtime, asked to quit (it saves running work
/// and ends its tasks, for at most 4 s and 5 s), then what is left in Stella's jobs. `waiting` is called while it waits. Returns what still
/// runs.
pub fn end_kept(paths: &crate::paths::Paths, waiting: &mut dyn FnMut()) -> Vec<String> {
    let left = runtime::quit_runtimes(paths, waiting);
    let why = "nothing starts after it";
    let own = *STELLA_JOB.lock().unwrap();
    if own != 0 {
        end_job(own as HANDLE, 0, why);
    }
    end_earlier_job(why);
    engine_running(false);
    left
}
