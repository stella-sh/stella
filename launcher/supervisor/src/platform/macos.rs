//! macOS specifics: Stella.app bundles (Info.plist settings, the candidate beside the installed launcher and
//! the RENAME_SWAP that promotes it), libproc for the process table, the keychain items every Swift launcher
//! made, the download address macOS keeps on the bundle, ditto for the engine's .app, and the AppKit window
//! (native/macos_window.m): the 380x460 launcher window and the update hold window, both in this process.
use super::unix::{ProcInfo, ProcTable};
use crate::log;
use std::ffi::{c_char, c_int, c_void, CString};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const TRIAL_INSTALLED_ENV: &str = "STELLA_LAUNCHER_TRIAL_INSTALLED";
const QUIET_ENV: &str = "STELLA_LAUNCHER_QUIET";
const KEYCHAIN_SERVICE: &str = "sh.stella.launcher.tree-signing";
const KEYCHAIN_ACCOUNT: &str = "p256";
const KEYCHAIN_SEED_ACCOUNT: &str = "mldsa44-seed";
const TOOL_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

pub fn default_root() -> PathBuf {
    super::home_dir().unwrap_or_else(|| PathBuf::from("/tmp")).join("Library/Application Support/Stella")
}

pub fn platform_key() -> &'static str {
    if cfg!(target_arch = "aarch64") { "darwin-arm64" } else { "darwin-x64" }
}

// ---- Where this launcher is: its executable, its bundle, the installed bundle and the candidate ----

/// After a promotion the running bundle was swapped into the installed path; everything this process starts
/// from its own executable (the hold window) starts from there.
static PROMOTED_EXE: Mutex<Option<PathBuf>> = Mutex::new(None);
/// The installed Stella.app a launcher on trial was told about (STELLA_LAUNCHER_TRIAL_INSTALLED).
static TRIAL_INSTALLED: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn own_exe() -> PathBuf {
    if let Some(p) = PROMOTED_EXE.lock().unwrap().clone() {
        return p;
    }
    // current_exe is _NSGetExecutablePath; canonical so the bundle around it is found through symlinks.
    if let Ok(raw) = std::env::current_exe() {
        return std::fs::canonicalize(&raw).unwrap_or(raw);
    }
    PathBuf::from(std::env::args().next().unwrap_or_default())
}

/// The .app this executable runs from (<x>.app/Contents/MacOS/<exe>), or None for a bare binary.
fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let bundle = exe.parent()?.parent()?.parent()?;
    let is_app = bundle.extension().map(|e| e == "app").unwrap_or(false);
    (is_app && bundle.join("Contents/Info.plist").is_file()).then(|| bundle.to_path_buf())
}

fn own_bundle() -> Option<PathBuf> {
    bundle_of(&own_exe())
}

/// `.<name>-candidate.app` -> `<name>.app` beside it.
fn installed_of_candidate(bundle: &Path) -> Option<PathBuf> {
    let name = bundle.file_name()?.to_str()?;
    let base = name.strip_prefix('.')?.strip_suffix("-candidate.app")?;
    Some(bundle.with_file_name(format!("{base}.app")))
}

/// The installed Stella.app: the one a launcher on trial was handed, else the bundle this one runs from.
fn installed_bundle() -> Option<PathBuf> {
    if let Some(p) = TRIAL_INSTALLED.lock().unwrap().clone() {
        return Some(p);
    }
    own_bundle()
}

pub fn installed_launcher(paths: &crate::paths::Paths) -> PathBuf {
    installed_bundle().unwrap_or_else(|| paths.bin_dir().join("Stella.app"))
}

/// The launcher update waits beside the installed bundle as .Stella-candidate.app (what every Swift launcher
/// staged and looks for).
pub fn candidate_launcher(paths: &crate::paths::Paths) -> PathBuf {
    let installed = installed_launcher(paths);
    let stem = installed.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "Stella".into());
    installed.with_file_name(format!(".{stem}-candidate.app"))
}

pub fn launcher_executable(candidate: &Path) -> PathBuf {
    if candidate.extension().map(|e| e == "app").unwrap_or(false) {
        candidate.join("Contents/MacOS/StellaLauncher")
    } else {
        candidate.to_path_buf()
    }
}

/// The candidate is told which bundle it replaces once Stella is ready under it.
/// A quiet relaunch stays quiet under the candidate (STELLA_LAUNCHER_QUIET).
pub fn trial_env(cmd: &mut std::process::Command, paths: &crate::paths::Paths) {
    cmd.env(TRIAL_INSTALLED_ENV, installed_launcher(paths));
    match window::quiet() {
        Some(mode) => cmd.env(QUIET_ENV, mode),
        None => cmd.env_remove(QUIET_ENV),
    };
}

/// The Info.plist of this launcher's bundle as XML (build.sh writes the release settings into it).
pub fn bundle_info_plist() -> Option<String> {
    let plist = own_bundle()?.join("Contents/Info.plist");
    let bytes = std::fs::read(&plist).ok()?;
    if bytes.starts_with(b"bplist") {
        let out = std::process::Command::new("/usr/bin/plutil").args(["-convert", "xml1", "-o", "-"]).arg(&plist).env_clear().env("PATH", TOOL_PATH).output().ok()?;
        return out.status.success().then(|| String::from_utf8_lossy(&out.stdout).to_string());
    }
    Some(String::from_utf8_lossy(&bytes).to_string())
}

fn bundle_version(bundle: &Path) -> u32 {
    let Ok(xml) = std::fs::read_to_string(bundle.join("Contents/Info.plist")) else { return 0 };
    crate::config::plist_string(&xml, "CFBundleVersion").and_then(|v| v.trim().parse().ok()).unwrap_or(0)
}

// ---- Processes ----

/// macOS has no subreaper: every spawn leads its own process group, and orphans keep that group.
pub fn become_subreaper() {}

fn c_name(raw: &[c_char]) -> String {
    let bytes: Vec<u8> = raw.iter().take_while(|&&c| c != 0).map(|&c| c as u8).collect();
    String::from_utf8_lossy(&bytes).to_string()
}

/// Whether pid runs one of Stella's own executables (super::is_stella_image), as proc_pidpath names it.
pub fn is_own_exe(pid: u32) -> bool {
    exe_of(pid).map(|exe| super::is_stella_image(&exe)).unwrap_or(false)
}

/// The executable pid runs, as proc_pidpath names it.
pub fn exe_of(pid: u32) -> Option<String> {
    let mut buf = [0u8; 4096];
    let n = unsafe { libc::proc_pidpath(pid as c_int, buf.as_mut_ptr() as *mut c_void, buf.len() as u32) };
    if n <= 0 {
        return None;
    }
    Some(String::from_utf8_lossy(&buf[..(n as usize).min(buf.len())]).to_string())
}
/// Every process this user can inspect: libproc's pid list and each one's BSD info (parent, group, name,
/// stopped / zombie).
pub fn process_table() -> ProcTable {
    let mut t = ProcTable::new();
    let n = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if n <= 0 {
        return t;
    }
    let mut pids = vec![0 as libc::pid_t; n as usize + 256];
    let bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as c_int;
    let got = unsafe { libc::proc_listallpids(pids.as_mut_ptr() as *mut c_void, bytes) };
    if got <= 0 {
        return t;
    }
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as c_int;
    for &pid in &pids[..(got as usize).min(pids.len())] {
        if pid <= 0 {
            continue;
        }
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let r = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, &mut info as *mut _ as *mut c_void, size) };
        if r != size {
            continue;
        }
        let mut name = c_name(&info.pbi_name);
        if name.is_empty() {
            name = c_name(&info.pbi_comm);
        }
        let sid = unsafe { libc::getsid(pid) };
        let start = info.pbi_start_tvsec as u64 * 1_000_000 + info.pbi_start_tvusec as u64;
        t.insert(pid as u32, ProcInfo { ppid: info.pbi_ppid, pgid: info.pbi_pgid, sid: if sid > 0 { sid as u32 } else { 0 }, start, name, stopped: info.pbi_status == libc::SSTOP, zombie: info.pbi_status == libc::SZOMB });
    }
    t
}

/// The pid of a channel connection's other end.
pub fn peer_pid(c: &super::Conn) -> Option<u32> {
    use std::os::unix::io::AsRawFd;
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let r = unsafe { libc::getsockopt(c.as_raw_fd(), libc::SOL_LOCAL, libc::LOCAL_PEERPID, &mut pid as *mut _ as *mut c_void, &mut len) };
    (r == 0 && pid > 0).then_some(pid as u32)
}

/// Starts a spawn the way the Swift launcher did: posix_spawn into its own process group with every
/// descriptor closed but stdin (/dev/null), stdout/stderr (the output pipe) and the channel on fd 3, signals
/// reset, and responsibility disclaimed so macOS attributes Stella's permission prompts (microphone, screen,
/// files) to Stella itself rather than to the launcher.
pub fn spawn_disclaimed(spec: &super::SpawnSpec, channel_fd: c_int, output_fd: c_int) -> std::io::Result<u32> {
    use std::os::unix::ffi::OsStrExt;
    let cstr = |b: &[u8]| CString::new(b.iter().copied().filter(|&c| c != 0).collect::<Vec<u8>>()).unwrap();
    let program = cstr(spec.program.as_os_str().as_bytes());
    let cwd = cstr(spec.cwd.as_os_str().as_bytes());
    let mut argv_c = vec![program.clone()];
    argv_c.extend(spec.args.iter().map(|a| cstr(a.as_bytes())));
    let env_c: Vec<CString> = spec.env.iter().map(|(k, v)| cstr(format!("{k}={v}").as_bytes())).collect();
    let mut argv: Vec<*mut c_char> = argv_c.iter().map(|c| c.as_ptr() as *mut c_char).collect();
    argv.push(std::ptr::null_mut());
    let mut envp: Vec<*mut c_char> = env_c.iter().map(|c| c.as_ptr() as *mut c_char).collect();
    envp.push(std::ptr::null_mut());
    unsafe {
        let mut actions: libc::posix_spawn_file_actions_t = std::ptr::null_mut();
        let mut attr: libc::posix_spawnattr_t = std::ptr::null_mut();
        libc::posix_spawn_file_actions_init(&mut actions);
        libc::posix_spawnattr_init(&mut attr);
        libc::posix_spawn_file_actions_addopen(&mut actions, 0, c"/dev/null".as_ptr(), libc::O_RDONLY, 0);
        libc::posix_spawn_file_actions_adddup2(&mut actions, output_fd, 1);
        libc::posix_spawn_file_actions_adddup2(&mut actions, output_fd, 2);
        libc::posix_spawn_file_actions_adddup2(&mut actions, channel_fd, 3);
        libc::posix_spawn_file_actions_addchdir_np(&mut actions, cwd.as_ptr());
        let mut none: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut none);
        libc::posix_spawnattr_setsigmask(&mut attr, &none);
        let mut all: libc::sigset_t = std::mem::zeroed();
        libc::sigfillset(&mut all);
        libc::posix_spawnattr_setsigdefault(&mut attr, &all);
        // The engine leads its own session (POSIX_SPAWN_SETSID): what outlives it is found by session id.
        const POSIX_SPAWN_SETSID: c_int = 0x0400;
        let flags = libc::POSIX_SPAWN_CLOEXEC_DEFAULT as c_int | libc::POSIX_SPAWN_SETSIGMASK as c_int | libc::POSIX_SPAWN_SETSIGDEF as c_int | POSIX_SPAWN_SETSID;
        libc::posix_spawnattr_setflags(&mut attr, flags as libc::c_short);
        let disclaim = libc::dlsym(libc::RTLD_DEFAULT, c"responsibility_spawnattrs_setdisclaim".as_ptr());
        if disclaim.is_null() {
            log!("supervisor: responsibility_spawnattrs_setdisclaim unavailable");
        } else {
            let f: unsafe extern "C" fn(*mut libc::posix_spawnattr_t, c_int) -> c_int = std::mem::transmute(disclaim);
            f(&mut attr, 1);
        }
        let mut pid: libc::pid_t = 0;
        let r = libc::posix_spawn(&mut pid, program.as_ptr(), &actions, &attr, argv.as_ptr(), envp.as_ptr());
        libc::posix_spawn_file_actions_destroy(&mut actions);
        libc::posix_spawnattr_destroy(&mut attr);
        if r != 0 {
            return Err(std::io::Error::from_raw_os_error(r));
        }
        Ok(pid as u32)
    }
}

/// Opens Stella's logs folder in Finder.
pub fn open_path(p: &Path) {
    let _ = std::process::Command::new("/usr/bin/open").arg(p).spawn();
}

// ---- Core Foundation, Security and Launch Services ----
type CFTypeRef = *const c_void;
type CFIndex = isize;
type OSStatus = i32;
#[repr(C)]
struct CFDictionaryCallBacks {
    _opaque: [usize; 6],
}
const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
const ERR_SEC_SUCCESS: OSStatus = 0;
const ERR_SEC_ITEM_NOT_FOUND: OSStatus = -25300;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFTypeDictionaryKeyCallBacks: CFDictionaryCallBacks;
    static kCFTypeDictionaryValueCallBacks: CFDictionaryCallBacks;
    static kCFBooleanTrue: CFTypeRef;
    fn CFDictionaryCreate(alloc: CFTypeRef, keys: *const CFTypeRef, values: *const CFTypeRef, n: CFIndex, kcb: *const CFDictionaryCallBacks, vcb: *const CFDictionaryCallBacks) -> CFTypeRef;
    fn CFStringCreateWithBytes(alloc: CFTypeRef, bytes: *const u8, len: CFIndex, encoding: u32, external: u8) -> CFTypeRef;
    fn CFDataCreate(alloc: CFTypeRef, bytes: *const u8, len: CFIndex) -> CFTypeRef;
    fn CFDataGetLength(data: CFTypeRef) -> CFIndex;
    fn CFDataGetBytePtr(data: CFTypeRef) -> *const u8;
    fn CFDataGetTypeID() -> usize;
    fn CFGetTypeID(t: CFTypeRef) -> usize;
    fn CFRelease(t: CFTypeRef);
    fn CFURLCreateFromFileSystemRepresentation(alloc: CFTypeRef, path: *const u8, len: CFIndex, is_dir: u8) -> CFTypeRef;
}
#[link(name = "Security", kind = "framework")]
extern "C" {
    static kSecClass: CFTypeRef;
    static kSecClassGenericPassword: CFTypeRef;
    static kSecAttrService: CFTypeRef;
    static kSecAttrAccount: CFTypeRef;
    static kSecAttrLabel: CFTypeRef;
    static kSecValueData: CFTypeRef;
    static kSecReturnData: CFTypeRef;
    static kSecMatchLimit: CFTypeRef;
    static kSecMatchLimitOne: CFTypeRef;
    fn SecItemCopyMatching(query: CFTypeRef, result: *mut CFTypeRef) -> OSStatus;
    fn SecItemAdd(attributes: CFTypeRef, result: *mut CFTypeRef) -> OSStatus;
}
#[link(name = "CoreServices", kind = "framework")]
extern "C" {
    fn LSRegisterURL(url: CFTypeRef, update: u8) -> OSStatus;
}
// CAGradientLayer and the rest of Core Animation the hold window uses.
#[link(name = "QuartzCore", kind = "framework")]
extern "C" {}

/// CF objects made here, released together.
struct Owned(Vec<CFTypeRef>);
impl Owned {
    fn keep(&mut self, t: CFTypeRef) -> CFTypeRef {
        if !t.is_null() {
            self.0.push(t);
        }
        t
    }
    fn string(&mut self, s: &str) -> CFTypeRef {
        self.keep(unsafe { CFStringCreateWithBytes(std::ptr::null(), s.as_ptr(), s.len() as CFIndex, K_CF_STRING_ENCODING_UTF8, 0) })
    }
    fn data(&mut self, b: &[u8]) -> CFTypeRef {
        self.keep(unsafe { CFDataCreate(std::ptr::null(), b.as_ptr(), b.len() as CFIndex) })
    }
    fn dict(&mut self, pairs: &[(CFTypeRef, CFTypeRef)]) -> CFTypeRef {
        let keys: Vec<CFTypeRef> = pairs.iter().map(|p| p.0).collect();
        let values: Vec<CFTypeRef> = pairs.iter().map(|p| p.1).collect();
        self.keep(unsafe { CFDictionaryCreate(std::ptr::null(), keys.as_ptr(), values.as_ptr(), pairs.len() as CFIndex, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks) })
    }
}
impl Drop for Owned {
    fn drop(&mut self) {
        for t in self.0.drain(..).rev() {
            unsafe { CFRelease(t) };
        }
    }
}

/// The generic password (service sh.stella.launcher.tree-signing, the given account): Ok(None) when the
/// keychain has none, Err(status) when it can't be read.
fn keychain_get(account: &str) -> Result<Option<Vec<u8>>, OSStatus> {
    let mut o = Owned(vec![]);
    unsafe {
        let (service, acct) = (o.string(KEYCHAIN_SERVICE), o.string(account));
        let query = o.dict(&[(kSecClass, kSecClassGenericPassword), (kSecAttrService, service), (kSecAttrAccount, acct), (kSecReturnData, kCFBooleanTrue), (kSecMatchLimit, kSecMatchLimitOne)]);
        let mut item: CFTypeRef = std::ptr::null();
        let status = SecItemCopyMatching(query, &mut item);
        if status == ERR_SEC_ITEM_NOT_FOUND {
            return Ok(None);
        }
        if status != ERR_SEC_SUCCESS {
            return Err(status);
        }
        if item.is_null() {
            return Ok(None);
        }
        o.keep(item);
        if CFGetTypeID(item) != CFDataGetTypeID() {
            return Err(-1);
        }
        let len = CFDataGetLength(item).max(0) as usize;
        let ptr = CFDataGetBytePtr(item);
        Ok(Some(if ptr.is_null() { vec![] } else { std::slice::from_raw_parts(ptr, len).to_vec() }))
    }
}

fn keychain_add(account: &str, label: &str, value: &[u8]) -> Result<(), OSStatus> {
    let mut o = Owned(vec![]);
    let status = unsafe {
        let (service, acct, lab, data) = (o.string(KEYCHAIN_SERVICE), o.string(account), o.string(label), o.data(value));
        let attrs = o.dict(&[(kSecClass, kSecClassGenericPassword), (kSecAttrService, service), (kSecAttrAccount, acct), (kSecAttrLabel, lab), (kSecValueData, data)]);
        SecItemAdd(attrs, std::ptr::null_mut())
    };
    if status == ERR_SEC_SUCCESS { Ok(()) } else { Err(status) }
}

/// The install's P-256 key (raw 32-byte scalar) and ML-DSA-44 seed (raw 32 bytes) in the login keychain, the
/// same items every Swift launcher made; made there when missing. The search list is never touched.
pub fn keystore_load(_paths: &crate::paths::Paths, _store: &str) -> Result<(p256::ecdsa::SigningKey, Option<[u8; 32]>), String> {
    let key = match keychain_get(KEYCHAIN_ACCOUNT) {
        Ok(Some(raw)) => p256::ecdsa::SigningKey::from_slice(&raw).map_err(|_| "The signing key in the keychain is unreadable.".to_string())?,
        Ok(None) => {
            let mut raw = [0u8; 32];
            let key = loop {
                if !crate::signing::random_bytes(&mut raw) {
                    return Err("could not generate a signing key".into());
                }
                if let Ok(k) = p256::ecdsa::SigningKey::from_slice(&raw) {
                    break k;
                }
            };
            keychain_add(KEYCHAIN_ACCOUNT, "Stella app signing key", &key.to_bytes()[..]).map_err(|s| format!("Could not store the signing key in the keychain ({s})."))?;
            log!("signing: generated a keychain key");
            key
        }
        Err(s) => return Err(format!("Could not read the signing key from the keychain ({s}).")),
    };
    let seed = match keychain_get(KEYCHAIN_SEED_ACCOUNT) {
        Ok(Some(d)) if d.len() == 32 => d.try_into().ok(),
        Ok(None) => {
            let mut seed = [0u8; 32];
            if !crate::signing::random_bytes(&mut seed) {
                log!("signing: no randomness for a post-quantum key; signing with the classical key only");
                None
            } else {
                match keychain_add(KEYCHAIN_SEED_ACCOUNT, "Stella app signing key (post-quantum)", &seed) {
                    Ok(()) => {
                        log!("signing: generated a post-quantum keychain key");
                        Some(seed)
                    }
                    Err(s) => {
                        log!("signing: could not store the post-quantum key in the keychain ({s}); signing with the classical key only");
                        None
                    }
                }
            }
        }
        Ok(Some(_)) => {
            log!("signing: the post-quantum key in the keychain isn't 32 bytes; signing with the classical key only");
            None
        }
        Err(s) => {
            log!("signing: the post-quantum key isn't readable from the keychain ({s}); signing with the classical key only");
            None
        }
    };
    Ok((key, seed))
}

/// stella:// links go to the installed launcher: Launch Services picks among every copy of this bundle id it
/// knows, and the one registered last is the one it sees.
fn register_links(bundle: &Path) {
    use std::os::unix::ffi::OsStrExt;
    let b = bundle.as_os_str().as_bytes();
    unsafe {
        let url = CFURLCreateFromFileSystemRepresentation(std::ptr::null(), b.as_ptr(), b.len() as CFIndex, 1);
        if url.is_null() {
            return;
        }
        let status = LSRegisterURL(url, 1);
        CFRelease(url);
        if status != 0 {
            log!("launcher: could not register {} for stella:// links ({status})", bundle.display());
        }
    }
}

fn registrable(bundle: &Path) -> bool {
    let p = bundle.to_string_lossy();
    bundle.extension().map(|e| e == "app").unwrap_or(false) && !p.starts_with("/Volumes/") && !p.contains("/AppTranslocation/")
}

// ---- Trial (the protocol every macOS launcher speaks) ----

/// Called by trial_adopt before it takes the descriptors: notes the installed bundle a launcher on trial was
/// handed (and clears the variable so nothing this launcher starts inherits it).
pub fn trial_installed_take() -> Option<PathBuf> {
    let v = std::env::var(TRIAL_INSTALLED_ENV).ok().filter(|v| !v.trim().is_empty()).map(|v| PathBuf::from(v.trim()));
    std::env::remove_var(TRIAL_INSTALLED_ENV);
    v
}

/// Called by trial_adopt once it knows whether this launcher is on trial. On trial: remembers the installed
/// bundle it replaces. Not on trial: a staged candidate opened by Launch Services (it opens stella:// links
/// with any copy of this bundle id) passes its links to the installed launcher and exits; the installed
/// launcher re-registers itself for stella:// links.
pub fn trial_adopted(on_trial: bool, installed: Option<PathBuf>, o: &crate::cli::Options) {
    if let Ok(mode) = std::env::var(QUIET_ENV) {
        std::env::remove_var(QUIET_ENV);
        window::set_quiet(&mode);
    }
    if on_trial {
        let installed = installed.filter(|p| p.extension().map(|e| e == "app").unwrap_or(false)).or_else(|| own_bundle().and_then(|b| installed_of_candidate(&b)));
        *TRIAL_INSTALLED.lock().unwrap() = installed;
        return;
    }
    let Some(bundle) = own_bundle() else { return };
    if let Some(installed) = installed_of_candidate(&bundle).filter(|p| p.exists()) {
        let mut links = o.links.clone();
        links.extend(window::collect_launch_links());
        log!("launcher: opened from the staged candidate; passing {} link(s) to {}", links.len(), installed.display());
        let mut cmd = std::process::Command::new("/usr/bin/open");
        if links.is_empty() {
            cmd.arg("-g").arg(&installed);
        } else {
            cmd.arg("-a").arg(&installed).args(&links);
        }
        if let Err(e) = cmd.env_clear().env("PATH", TOOL_PATH).status() {
            log!("launcher: could not open {}: {e}", installed.display());
        }
        std::process::exit(0);
    }
    if !o.self_test && registrable(&bundle) {
        std::thread::spawn(move || register_links(&bundle));
    }
}

static TRIAL_LINES: Mutex<Vec<u8>> = Mutex::new(Vec::new());
static REOPENED: Mutex<bool> = Mutex::new(false);
static LINKS: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// What the launcher that started this one passes on while it waits to exit: "reopen" (Stella was opened
/// again) and "link <stella://…>" (a link Launch Services handed it).
pub fn trial_parent_said(bytes: &[u8]) {
    let mut buf = TRIAL_LINES.lock().unwrap();
    buf.extend_from_slice(bytes);
    while let Some(nl) = buf.iter().position(|&b| b == b'\n') {
        let line: Vec<u8> = buf.drain(..=nl).collect();
        let line = String::from_utf8_lossy(&line[..line.len() - 1]).to_string();
        if line == "reopen" {
            log!("launcher: the launcher that started this one was opened again");
            *REOPENED.lock().unwrap() = true;
        } else if let Some(link) = line.strip_prefix("link ") {
            if crate::cli::is_stella_link(link) {
                LINKS.lock().unwrap().push(link.to_string());
            }
        }
    }
    if buf.len() > 65536 {
        buf.clear();
    }
}

/// stella:// links that arrived while running (Launch Services' open-URL events, or passed on by the
/// launcher that started this one), oldest first.
pub fn opened_links() -> Vec<String> {
    let mut out: Vec<String> = std::mem::take(&mut *LINKS.lock().unwrap());
    out.extend(window::take_links());
    out.truncate(16);
    out
}

/// Whether Stella was opened again (Dock, Finder, Spotlight) since the last call.
pub fn reopen_requested() -> bool {
    let a = std::mem::replace(&mut *REOPENED.lock().unwrap(), false);
    window::take_reopen() || a
}

/// Once Stella is ready under a launcher on trial and the launcher that started it has exited: one
/// renamex_np(RENAME_SWAP) exchanges this bundle and the installed one, so the installed path always holds a
/// whole launcher, and the one it replaced is kept in <root>/launcher-previous/Stella.app.
pub fn promote_self(paths: &crate::paths::Paths) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let version = crate::config::get().version;
    let (Some(own), Some(installed)) = (own_bundle(), TRIAL_INSTALLED.lock().unwrap().clone()) else {
        log!("update: this launcher doesn't know the installed bundle; not moving it into place");
        return false;
    };
    let same = std::fs::canonicalize(&own).ok() == std::fs::canonicalize(&installed).ok();
    if same || bundle_version(&own) != version {
        log!("update: {} isn't the launcher on trial any more; not moving it into place", own.display());
        return false;
    }
    let (from, to) = (CString::new(own.as_os_str().as_bytes()).unwrap(), CString::new(installed.as_os_str().as_bytes()).unwrap());
    if unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_SWAP) } != 0 {
        log!("update: could not swap {version} into {} ({}); it runs this time and isn't tried again", installed.display(), std::io::Error::last_os_error());
        return false;
    }
    if let Some(dir) = installed.parent() {
        crate::util::fsync_dir(dir);
    }
    *PROMOTED_EXE.lock().unwrap() = Some(installed.join("Contents/MacOS/StellaLauncher"));
    log!("update: {version} is the installed launcher now");
    register_links(&installed);
    let previous = paths.root.join("launcher-previous");
    crate::util::remove_tree(&previous);
    let aside = previous.join("Stella.app");
    if std::fs::create_dir_all(&previous).is_ok() && std::fs::rename(&own, &aside).is_ok() {
        log!("update: the launcher it replaced is in {}", aside.display());
    } else {
        log!("update: could not keep the launcher it replaced in {}; removing it", previous.display());
        crate::util::remove_tree(&own);
    }
    true
}

// ---- The launcher's own updates (core src/updater.rs fetches and verifies; this places them) ----

/// The release asset: a zip holding Stella.app (what every macOS launcher published and fetched).
pub fn update_asset() -> &'static str {
    "Stella-macos.zip"
}

/// macOS' classical check is the Apple code signature stage_update requires, as before; nothing to fetch.
pub fn classical_update_check(_version: i64, _sums: &str, _base: &str) -> Result<(), String> {
    Ok(())
}

/// The code requirement an update must meet: Stella's team and the launcher's identifier. A test update
/// server (STELLA_LAUNCHER_UPDATE_URL) may name its own (STELLA_LAUNCHER_UPDATE_REQUIREMENT).
fn update_requirement() -> Option<String> {
    let env = |k: &str| std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    if env("STELLA_LAUNCHER_UPDATE_URL").is_some() {
        if let Some(r) = env("STELLA_LAUNCHER_UPDATE_REQUIREMENT") {
            return Some(r);
        }
    }
    let team = crate::config::get().apple_team_id.trim().to_string();
    (!team.is_empty()).then(|| format!("anchor apple generic and certificate leaf[subject.OU] = \"{team}\" and identifier \"com.stella.launcher\""))
}

fn writable(p: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    CString::new(p.as_os_str().as_bytes()).map(|c| unsafe { libc::access(c.as_ptr(), libc::W_OK) } == 0).unwrap_or(false)
}

/// The verified Stella-macos.zip becomes .Stella-candidate.app beside the installed bundle: unpacked with
/// ditto next to it (one volume, so the last step is a rename), its Apple signature checked against Stella's
/// team and identifier, and its CFBundleVersion and --version both the published version.
pub fn stage_update(paths: &crate::paths::Paths, download: &Path, version: i64) -> Result<PathBuf, String> {
    let result = stage_update_inner(paths, download, version);
    let _ = std::fs::remove_file(download);
    result
}

fn stage_update_inner(paths: &crate::paths::Paths, download: &Path, version: i64) -> Result<PathBuf, String> {
    let Some(installed) = installed_bundle().filter(|b| b.extension().map(|e| e == "app").unwrap_or(false)) else {
        return Err("this launcher isn't running from an app bundle; not updating it".into());
    };
    let folder = installed.parent().ok_or("the installed bundle has no folder")?.to_path_buf();
    if !writable(&installed) || !writable(&folder) {
        return Err(format!("{} is not writable; not updating this run", installed.display()));
    }
    let candidate = candidate_launcher(paths);
    let stem = installed.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "Stella".into());
    let staging = folder.join(format!(".{stem}-update.partial"));
    crate::util::remove_tree(&staging);
    let placed = (|| {
        let unzip = std::process::Command::new("/usr/bin/ditto").args(["-x", "-k"]).arg(download).arg(&staging).env_clear().env("PATH", TOOL_PATH).output().map_err(|e| format!("could not run ditto: {e}"))?;
        if !unzip.status.success() {
            return Err(format!("could not unpack {}: {}", update_asset(), String::from_utf8_lossy(&unzip.stderr).trim()));
        }
        let app = staging.join("Stella.app");
        if !app.join("Contents/Info.plist").is_file() {
            return Err(format!("{} has no Stella.app", update_asset()));
        }
        let mut verify = std::process::Command::new("/usr/bin/codesign");
        verify.args(["--verify", "--deep", "--strict"]);
        match update_requirement() {
            Some(r) => {
                verify.arg(format!("-R={r}"));
            }
            None => log!("update: this launcher was built without an Apple team; checking only that the update's signature is intact"),
        }
        let v = verify.arg(&app).env_clear().env("PATH", TOOL_PATH).output().map_err(|e| format!("could not run codesign: {e}"))?;
        if !v.status.success() {
            return Err(format!("signature check failed: {}", String::from_utf8_lossy(&v.stderr).trim()));
        }
        let plist_version = bundle_version(&app) as i64;
        let probed = crate::trial::probe_version(&launcher_executable(&app));
        if plist_version != version || probed != version {
            return Err(format!("the new launcher says version {probed} (Info.plist {plist_version}), not {version}; discarded"));
        }
        log!("update: verified {version}");
        crate::util::remove_tree(&candidate);
        std::fs::rename(&app, &candidate).map_err(|e| format!("could not put the update beside {}: {e}", installed.display()))?;
        crate::util::fsync_dir(&folder);
        Ok(candidate.clone())
    })();
    crate::util::remove_tree(&staging);
    placed
}
// ---- Where the launcher was downloaded from ----

fn xattr(path: &Path, name: &str) -> Option<Vec<u8>> {
    use std::os::unix::ffi::OsStrExt;
    let p = CString::new(path.as_os_str().as_bytes()).ok()?;
    let n = CString::new(name).ok()?;
    let size = unsafe { libc::getxattr(p.as_ptr(), n.as_ptr(), std::ptr::null_mut(), 0, 0, 0) };
    if size <= 0 || size > 1 << 16 {
        return None;
    }
    let mut buf = vec![0u8; size as usize];
    let read = unsafe { libc::getxattr(p.as_ptr(), n.as_ptr(), buf.as_mut_ptr() as *mut c_void, buf.len(), 0, 0) };
    (read > 0).then(|| {
        buf.truncate(read as usize);
        buf
    })
}

/// The strings of a binary property list whose top object is an array (kMDItemWhereFroms).
fn bplist_strings(d: &[u8]) -> Vec<String> {
    let mut out = vec![];
    if d.len() < 40 || !d.starts_with(b"bplist00") {
        return out;
    }
    let tr = &d[d.len() - 32..];
    let (off_size, ref_size) = (tr[6] as usize, tr[7] as usize);
    let be = |b: &[u8]| b.iter().fold(0u64, |a, &x| (a << 8) | x as u64);
    let (count, top, table) = (be(&tr[8..16]) as usize, be(&tr[16..24]) as usize, be(&tr[24..32]) as usize);
    if off_size == 0 || off_size > 8 || ref_size == 0 || ref_size > 8 || count > 4096 || top >= count {
        return out;
    }
    let offset = |i: usize| -> Option<usize> {
        let at = table.checked_add(i.checked_mul(off_size)?)?;
        d.get(at..at + off_size).map(|b| be(b) as usize)
    };
    // An object's length: the low nibble, or an int object after the marker when it is 0xF.
    let length = |at: usize| -> Option<(usize, usize)> {
        let m = *d.get(at)?;
        if m & 0x0F != 0x0F {
            return Some(((m & 0x0F) as usize, at + 1));
        }
        let im = *d.get(at + 1)?;
        if im >> 4 != 1 {
            return None;
        }
        let n = 1usize << (im & 0x0F);
        Some((be(d.get(at + 2..at + 2 + n)?) as usize, at + 2 + n))
    };
    let string_at = |at: usize| -> Option<String> {
        let m = *d.get(at)?;
        let (n, start) = length(at)?;
        match m >> 4 {
            0x5 => Some(String::from_utf8_lossy(d.get(start..start + n)?).to_string()),
            0x6 => {
                let units: Vec<u16> = d.get(start..start + n * 2)?.chunks(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
                Some(String::from_utf16_lossy(&units))
            }
            _ => None,
        }
    };
    let Some(at) = offset(top) else { return out };
    if d.get(at).map(|m| m >> 4) != Some(0xA) {
        return out;
    }
    let Some((n, start)) = length(at) else { return out };
    for i in 0..n.min(64) {
        let Some(r) = d.get(start + i * ref_size..start + (i + 1) * ref_size) else { break };
        if let Some(s) = offset(be(r) as usize).and_then(string_at) {
            out.push(s);
        }
    }
    out
}

/// The download and page address of the quarantine event com.apple.quarantine names.
fn quarantine_urls(bundle: &Path) -> Vec<String> {
    let Some(raw) = xattr(bundle, "com.apple.quarantine") else { return vec![] };
    let text = String::from_utf8_lossy(&raw).to_string();
    let fields: Vec<&str> = text.split(';').collect();
    let Some(event) = fields.get(3).map(|e| e.trim().to_ascii_uppercase()) else { return vec![] };
    if event.len() != 36 || !event.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return vec![];
    }
    let Some(home) = super::home_dir() else { return vec![] };
    let db = home.join("Library/Preferences/com.apple.LaunchServices.QuarantineEventsV2");
    if !db.is_file() {
        return vec![];
    }
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = rusqlite::Connection::open_with_flags(&db, flags) else { return vec![] };
    let _ = conn.busy_timeout(std::time::Duration::from_secs(4));
    let row = conn.query_row(
        "SELECT LSQuarantineDataURLString, LSQuarantineOriginURLString FROM LSQuarantineEvent WHERE LSQuarantineEventIdentifier = ?1",
        [&event],
        |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?)),
    );
    match row {
        Ok((a, b)) => [a, b].into_iter().flatten().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
        Err(_) => vec![],
    }
}

/// The addresses macOS keeps with the downloaded app: Where From (kMDItemWhereFroms, when it was unpacked
/// from a download) and the quarantine event's (a copy out of the downloaded disk image).
pub fn download_source_urls() -> Vec<String> {
    let target = own_bundle().unwrap_or_else(own_exe);
    let mut out: Vec<String> = vec![];
    let where_froms = xattr(&target, "com.apple.metadata:kMDItemWhereFroms").map(|d| bplist_strings(&d)).unwrap_or_default();
    for u in where_froms.into_iter().chain(quarantine_urls(&target)) {
        if !out.contains(&u) {
            out.push(u);
        }
    }
    out.truncate(8);
    out
}

// ---- The engine ----

pub fn engine_binary(dir: &Path, app: Option<&str>) -> PathBuf {
    match app {
        Some(a) => dir.join(a).join("Contents/MacOS/stella-engine"),
        None => dir.join("stella-engine"),
    }
}

/// A signed engine bundle ("app": "Stella.app" in launcher.json): unpacked with ditto (which keeps its
/// signature, symlinks and extended attributes), its code signature checked against Stella's team, and moved
/// into runtimes/stella-engine-<version>/<app>.
pub fn install_engine_app(zip: &Path, dir: &Path, app: &str) -> Result<(), String> {
    let app_c = CString::new(app).map_err(|_| "the engine's app name is not a plain name")?;
    if app.is_empty() || app.contains('/') || app.starts_with('.') || !app.ends_with(".app") || unsafe { crate::ffi::sar_member_ok(app_c.as_ptr()) } == 0 {
        return Err(format!("stella-engine's app {app} is not a plain name"));
    }
    let name = dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "stella-engine".into());
    let staging = dir.parent().unwrap_or(dir).join(format!(".{name}.partial"));
    crate::util::remove_tree(&staging);
    let unzip = std::process::Command::new("/usr/bin/ditto").args(["-x", "-k"]).arg(zip).arg(&staging).env_clear().env("PATH", TOOL_PATH).output().map_err(|e| format!("Could not run ditto: {e}"))?;
    let result = (|| {
        if !unzip.status.success() {
            return Err(format!("Could not unpack stella-engine: {}", String::from_utf8_lossy(&unzip.stderr).trim()));
        }
        let unpacked = staging.join(app);
        if !engine_binary(&staging, Some(app)).is_file() {
            return Err(format!("the engine archive holds no {app}/Contents/MacOS/stella-engine"));
        }
        let team = crate::config::get().apple_team_id.clone();
        let unsigned_ok = std::env::var("STELLA_LAUNCHER_UNSIGNED_ELECTRON").map(|v| v.trim() == "1").unwrap_or(false);
        if unsigned_ok {
            log!("install: STELLA_LAUNCHER_UNSIGNED_ELECTRON=1; not checking {app}'s signature");
        } else if team.is_empty() {
            log!("install: this launcher was built without an Apple team; not checking {app}'s signature");
        } else {
            let req = format!("-R=anchor apple generic and identifier \"com.stella.app\" and certificate leaf[subject.OU] = \"{team}\"");
            let v = std::process::Command::new("/usr/bin/codesign").args(["--verify", "--deep", "--strict"]).arg(&req).arg(&unpacked).env_clear().env("PATH", TOOL_PATH).output().map_err(|e| format!("Could not run codesign: {e}"))?;
            if !v.status.success() {
                return Err(format!("stella-engine's signature check failed: {}", String::from_utf8_lossy(&v.stderr).trim()));
            }
        }
        let target = dir.join(app);
        crate::util::remove_tree(&target);
        std::fs::rename(&unpacked, &target).map_err(|e| format!("Could not move {app} into place: {e}"))?;
        crate::util::fsync_dir(dir);
        Ok(())
    })();
    crate::util::remove_tree(&staging);
    result
}

/// The release tar keeps its symlinks; nothing to make.
pub fn make_links(_dir: &Path, _marker: &serde_json::Value) -> Result<(), String> {
    Ok(())
}

// ---- The update hold window ----

#[cfg_attr(sup_no_native, allow(dead_code))]
pub(in crate::platform) struct Hold {
    image: String,
    mark: String,
    label: String,
    frame: [f64; 4],
    since_ms: f64,
    dark: bool,
}

fn hold_from(msg: &serde_json::Value) -> Option<Hold> {
    let f = msg.get("frame")?;
    let n = |k: &str| f.get(k).and_then(|v| v.as_f64());
    let frame = [n("x")?, n("y")?, n("width")?, n("height")?];
    if frame[2] <= 0.0 || frame[3] <= 0.0 {
        return None;
    }
    Some(Hold {
        image: msg.get("image")?.as_str()?.to_string(),
        mark: msg.get("mark").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        label: msg.get("label").and_then(|v| v.as_str()).unwrap_or("Updating Stella").to_string(),
        frame,
        since_ms: msg.get("since").and_then(|v| v.as_f64()).unwrap_or_else(|| crate::util::wall_ms() as f64),
        dark: msg.get("dark").and_then(|v| v.as_bool()).unwrap_or(false),
    })
}

/// Shows the hold window Stella asked for before it restarts (its last frame, where its window was), in this
/// process; the number returned ends it.
pub fn start_hold(msg: &serde_json::Value, _paths: &crate::paths::Paths) -> Option<u32> {
    if let Some(mode) = window::quiet() {
        log!("supervisor: quiet relaunch ({mode}); no hold window");
        return None;
    }
    let hold = hold_from(msg)?;
    let generation = window::hold_show(&hold, 30.0)?;
    log!("supervisor: holding the window for a restart");
    Some(generation)
}

pub fn end_hold(generation: u32) {
    window::hold_hide(generation, 0.25);
}

/// --hold-window <picture|hold.json> <x> <y> <w> <h>: only the hold window, for up to 30 s.
pub fn hold_window_main(h: &crate::cli::HoldWindow) -> i32 {
    let msg = if h.screenshot.ends_with(".json") {
        crate::util::read_json(Path::new(&h.screenshot)).unwrap_or_default()
    } else {
        let [x, y, w, hh] = h.rect;
        serde_json::json!({ "image": h.screenshot, "frame": { "x": x, "y": y, "width": w, "height": hh } })
    };
    let Some(hold) = hold_from(&msg) else {
        log!("launcher: --hold-window {}: nothing to show", h.screenshot);
        return 1;
    };
    if !window::open_display() || window::hold_show(&hold, 30.0).is_none() {
        return 1;
    }
    std::thread::spawn(|| {
        crate::util::sleep_ms(30_500);
        std::process::exit(0);
    });
    window::run_main();
    0
}

/// The AppKit window (native/macos_window.m): NSApplication on the main thread, the launcher on a worker.
pub mod window {
    use crate::ffi::Lui;
    use std::os::raw::{c_char, c_int};
    use std::sync::Mutex;

    static QUIET: Mutex<String> = Mutex::new(String::new());

    /// An unattended update restart ("behind", "minimized" or "hidden"; "" clears it): no window of the
    /// launcher's takes focus or comes forward, the hold window isn't shown, and a window that must open (a
    /// failure) opens behind the others (miniaturized for "minimized") without activating the launcher.
    pub fn set_quiet(mode: &str) {
        let mode = match mode.trim() {
            m @ ("behind" | "minimized" | "hidden") => m,
            _ => "",
        };
        let mut q = QUIET.lock().unwrap();
        if *q != mode {
            crate::log!("ui: {}", if mode.is_empty() { "windows may come forward again".to_string() } else { format!("quiet relaunch ({mode}): no window comes forward") });
        }
        *q = mode.to_string();
        imp::apply_quiet(match mode { "behind" => 1, "minimized" => 2, "hidden" => 3, _ => 0 });
    }
    /// The quiet mode in effect, if any.
    pub fn quiet() -> Option<String> {
        let q = QUIET.lock().unwrap();
        (!q.is_empty()).then(|| q.clone())
    }
    #[cfg(not(sup_no_native))]
    extern "C" {
        fn sw_init(ui: *mut Lui) -> i32;
        fn sw_open_display() -> i32;
        fn sw_run();
        fn sw_show(focus: i32);
        fn sw_hide();
        fn sw_invalidate();
        fn sw_lock();
        fn sw_unlock();
        fn sw_begin_drag();
        fn sw_copy_text(text: *const c_char);
        fn sw_set_fonts_dir(dir: *const c_char);
        fn sw_take_link() -> *mut c_char;
        fn sw_take_reopen() -> i32;
        fn sw_take_close() -> i32;
        fn sw_set_quiet(mode: i32);
        fn sw_collect_launch_events(seconds: f64);
        fn sw_hold_show(image: *const c_char, mark: *const c_char, label: *const c_char, x: f64, y: f64, w: f64, h: f64, since_ms: f64, dark: i32, limit: f64) -> i32;
        fn sw_hold_hide(generation: i32, delay: f64);
    }

    #[cfg(not(sup_no_native))]
    mod imp {
        use super::*;
        use std::ffi::CString;
        use std::sync::Mutex;

        type Worker = Box<dyn FnOnce() + Send + 'static>;
        static WORKER: Mutex<Option<Worker>> = Mutex::new(None);

        /// AppKit finished launching (the links a cold launch was opened with have arrived): the launcher's
        /// worker starts now.
        #[no_mangle]
        pub extern "C" fn sup_mac_launched() -> c_int {
            match WORKER.lock().unwrap().take() {
                Some(w) => {
                    std::thread::spawn(w);
                    1
                }
                None => 0,
            }
        }

        #[no_mangle]
        pub extern "C" fn sup_mac_log(line: *const c_char) {
            crate::log!("{}", crate::ffi::borrow_c(line));
        }

        fn c(s: &str) -> CString {
            CString::new(s.replace('\0', "")).unwrap()
        }

        pub fn init(ui: *mut Lui) -> bool { unsafe { sw_init(ui) != 0 } }
        pub fn show(focus: bool) { unsafe { sw_show(focus as i32) } }
        pub fn hide() { unsafe { sw_hide() } }
        pub fn invalidate() { unsafe { sw_invalidate() } }
        pub fn lock() { unsafe { sw_lock() } }
        pub fn unlock() { unsafe { sw_unlock() } }
        pub fn drag() { unsafe { sw_begin_drag() } }
        /// The user closed (hid) the window (its close button, Cmd+W, Quit in the menu) since the last call.
        pub fn take_close() -> bool { unsafe { sw_take_close() != 0 } }
        pub fn copy_text(t: &str) {
            let t = c(t);
            unsafe { sw_copy_text(t.as_ptr()) }
        }
        pub fn open_display() -> bool {
            let ok = unsafe { sw_open_display() } != 0;
            if ok {
                let fonts = c(crate::config::FONTS_DIR);
                unsafe { sw_set_fonts_dir(fonts.as_ptr()) };
            }
            ok
        }
        /// With a window server, AppKit runs on this (the main) thread and the launcher on a worker started
        /// once AppKit has finished launching; without one (an ssh session), the launcher runs here.
        pub fn run_with(worker: impl FnOnce() + Send + 'static) {
            if !open_display() {
                crate::log!("launcher: no window server; running without windows");
                worker();
                return;
            }
            *WORKER.lock().unwrap() = Some(Box::new(worker));
            unsafe { sw_run() };
        }
        pub fn run_main() {
            unsafe { sw_run() };
        }
        pub fn take_links() -> Vec<String> {
            let mut out = vec![];
            loop {
                let p = unsafe { sw_take_link() };
                match crate::ffi::take_c(p) {
                    Some(l) => out.push(l),
                    None => break,
                }
            }
            out
        }
        pub fn take_reopen() -> bool {
            unsafe { sw_take_reopen() != 0 }
        }
        pub(super) fn apply_quiet(mode: i32) {
            unsafe { sw_set_quiet(mode) }
        }
        /// Runs AppKit just long enough to receive the open-URL events a launch carries.
        pub fn collect_launch_links() -> Vec<String> {
            if !open_display() {
                return vec![];
            }
            unsafe { sw_collect_launch_events(1.0) };
            take_links()
        }
        pub(in crate::platform) fn hold_show(h: &super::super::Hold, limit: f64) -> Option<u32> {
            if !open_display() {
                return None;
            }
            let (image, mark, label) = (c(&h.image), c(&h.mark), c(&h.label));
            let [x, y, w, hh] = h.frame;
            let g = unsafe { sw_hold_show(image.as_ptr(), mark.as_ptr(), label.as_ptr(), x, y, w, hh, h.since_ms, h.dark as i32, limit) };
            (g > 0).then_some(g as u32)
        }
        pub fn hold_hide(generation: u32, delay: f64) {
            unsafe { sw_hold_hide(generation as i32, delay) }
        }
    }

    #[cfg(sup_no_native)]
    mod imp {
        use super::*;
        pub fn init(_ui: *mut Lui) -> bool { false }
        pub fn show(_f: bool) {}
        pub fn hide() {}
        pub fn invalidate() {}
        pub fn lock() {}
        pub fn unlock() {}
        pub fn drag() {}
        pub fn take_close() -> bool { false }
        pub fn copy_text(_t: &str) {}
        pub fn open_display() -> bool { false }
        pub fn run_with(worker: impl FnOnce() + Send + 'static) { worker() }
        pub fn run_main() {}
        pub fn take_links() -> Vec<String> { vec![] }
        pub fn take_reopen() -> bool { false }
        pub(super) fn apply_quiet(_mode: i32) {}
        pub fn collect_launch_links() -> Vec<String> { vec![] }
        pub(in crate::platform) fn hold_show(_h: &super::super::Hold, _limit: f64) -> Option<u32> {
            let _: Option<*const c_char> = None;
            None
        }
        pub fn hold_hide(_generation: u32, _delay: f64) {}
    }
    pub use imp::*;
}