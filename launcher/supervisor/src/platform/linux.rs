//! Linux specifics: /proc, the child subreaper, xattrs for the download address, the Secret Service key store.
use super::unix::{ProcInfo, ProcTable};
use crate::log;
use std::ffi::{c_char, c_int, c_void, CString};
use std::path::{Path, PathBuf};

pub fn default_root() -> PathBuf {
    match std::env::var("XDG_DATA_HOME") {
        Ok(x) if !x.is_empty() => PathBuf::from(x).join("stella"),
        _ => super::home_dir().unwrap_or_else(|| PathBuf::from("/tmp")).join(".local/share/stella"),
    }
}
pub fn bundle_info_plist() -> Option<String> {
    None
}
pub fn platform_key() -> &'static str {
    if cfg!(target_arch = "aarch64") { "linux-arm64" } else { "linux-x64" }
}
pub fn own_exe() -> PathBuf {
    std::fs::read_link("/proc/self/exe").unwrap_or_else(|_| PathBuf::from(std::env::args().next().unwrap_or_default()))
}
pub fn installed_launcher(paths: &crate::paths::Paths) -> PathBuf {
    paths.bin_dir().join("stella-launcher")
}
pub fn candidate_launcher(paths: &crate::paths::Paths) -> PathBuf {
    paths.bin_dir().join("stella-launcher.candidate")
}

/// Every orphan of a spawn comes back to the supervisor, so it can end them (TLA+ M2).
pub fn become_subreaper() {
    unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) };
}

pub fn process_table() -> ProcTable {
    let mut t = ProcTable::new();
    let Ok(dir) = std::fs::read_dir("/proc") else { return t };
    for e in dir.flatten() {
        let Ok(pid) = e.file_name().to_string_lossy().parse::<u32>() else { continue };
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { continue };
        let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else { continue };
        let name = stat[open + 1..close].to_string();
        let rest: Vec<&str> = stat[close + 1..].split_whitespace().collect();
        if rest.len() < 3 {
            continue;
        }
        let state = rest[0].chars().next().unwrap_or('?');
        t.insert(pid, ProcInfo { ppid: rest[1].parse().unwrap_or(0), pgid: rest[2].parse().unwrap_or(0), sid: rest[3].parse().unwrap_or(0), start: rest.get(19).and_then(|s| s.parse().ok()).unwrap_or(0), name, stopped: matches!(state, 'T' | 't'), zombie: matches!(state, 'Z' | 'X') });
    }
    t
}

/// The pid of a channel connection's other end.
pub fn peer_pid(c: &super::Conn) -> Option<u32> {
    use std::os::unix::io::AsRawFd;
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let r = unsafe { libc::getsockopt(c.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, &mut cred as *mut _ as *mut c_void, &mut len) };
    (r == 0 && cred.pid > 0).then_some(cred.pid as u32)
}

/// The addresses the browser recorded on the downloaded launcher (user.xdg.origin.url / referrer.url).
pub fn download_source_urls() -> Vec<String> {
    let mut out = vec![];
    let exe = CString::new("/proc/self/exe").unwrap();
    for name in ["user.xdg.origin.url", "user.xdg.referrer.url"] {
        let n = CString::new(name).unwrap();
        let mut buf = vec![0u8; 2049];
        let len = unsafe { libc::getxattr(exe.as_ptr(), n.as_ptr(), buf.as_mut_ptr() as *mut c_void, buf.len() - 1) };
        if len > 0 {
            out.push(String::from_utf8_lossy(&buf[..len as usize]).trim_end_matches(['\n', '\r', ' ', '\0']).to_string());
        }
    }
    out
}

/// Opens Stella's logs folder in the file manager.
pub fn open_path(p: &Path) {
    let _ = std::process::Command::new("xdg-open").arg(p).spawn();
}

// ---- Secret Service (libsecret, loaded at run time like the C launcher did) ----
#[repr(C)]
struct SecretSchemaAttribute {
    name: *const c_char,
    kind: c_int,
}
#[repr(C)]
struct SecretSchema {
    name: *const c_char,
    flags: c_int,
    attributes: [SecretSchemaAttribute; 32],
    reserved: c_int,
    reserved1: *mut c_void,
    reserved2: *mut c_void,
    reserved3: *mut c_void,
    reserved4: *mut c_void,
    reserved5: *mut c_void,
    reserved6: *mut c_void,
    reserved7: *mut c_void,
}
#[repr(C)]
struct GError {
    domain: u32,
    code: c_int,
    message: *const c_char,
}
type LookupFn = unsafe extern "C" fn(*const SecretSchema, *mut c_void, *mut *mut GError, ...) -> *mut c_char;
type StoreFn = unsafe extern "C" fn(*const SecretSchema, *const c_char, *const c_char, *const c_char, *mut c_void, *mut *mut GError, ...) -> c_int;

struct Secret {
    lookup: LookupFn,
    store: StoreFn,
    free: unsafe extern "C" fn(*mut c_char),
    schema: Box<SecretSchema>,
}

fn libsecret() -> Option<Secret> {
    unsafe {
        let h = libc::dlopen(c"libsecret-1.so.0".as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
        if h.is_null() {
            return None;
        }
        let lookup = libc::dlsym(h, c"secret_password_lookup_sync".as_ptr());
        let store = libc::dlsym(h, c"secret_password_store_sync".as_ptr());
        let free = libc::dlsym(h, c"secret_password_free".as_ptr());
        if lookup.is_null() || store.is_null() || free.is_null() {
            return None;
        }
        let mut schema: Box<SecretSchema> = Box::new(std::mem::zeroed());
        schema.name = c"sh.stella.launcher.TreeSigning".as_ptr();
        schema.attributes[0] = SecretSchemaAttribute { name: c"service".as_ptr(), kind: 0 };
        schema.attributes[1] = SecretSchemaAttribute { name: c"account".as_ptr(), kind: 0 };
        Some(Secret { lookup: std::mem::transmute(lookup), store: std::mem::transmute(store), free: std::mem::transmute(free), schema })
    }
}

fn secret_lookup(s: &Secret, account: &str) -> Result<Option<String>, String> {
    let acct = CString::new(account).unwrap();
    let mut err: *mut GError = std::ptr::null_mut();
    let v = unsafe { (s.lookup)(&*s.schema, std::ptr::null_mut(), &mut err, c"service".as_ptr(), c"sh.stella.launcher.tree-signing".as_ptr(), c"account".as_ptr(), acct.as_ptr(), std::ptr::null::<c_char>()) };
    if !err.is_null() {
        return Err(format!("the Secret Service is unavailable: {}", crate::ffi::borrow_c(unsafe { (*err).message })));
    }
    if v.is_null() {
        return Ok(None);
    }
    let out = crate::ffi::borrow_c(v);
    unsafe { (s.free)(v) };
    Ok(Some(out))
}

fn secret_store(s: &Secret, account: &str, label: &str, value: &str) -> Result<(), String> {
    let (acct, lab, val) = (CString::new(account).unwrap(), CString::new(label).unwrap(), CString::new(value).unwrap());
    let mut err: *mut GError = std::ptr::null_mut();
    let ok = unsafe { (s.store)(&*s.schema, c"default".as_ptr(), lab.as_ptr(), val.as_ptr(), std::ptr::null_mut(), &mut err, c"service".as_ptr(), c"sh.stella.launcher.tree-signing".as_ptr(), c"account".as_ptr(), acct.as_ptr(), std::ptr::null::<c_char>()) };
    if ok == 0 || !err.is_null() {
        return Err("could not store the signing key in the Secret Service".into());
    }
    Ok(())
}

/// The P-256 key and ML-DSA-44 seed in the Secret Service (made there when missing), else a key file
/// beside the install (recorded as keyStore "file" in launcher-state.json, as the C launcher did).
pub fn keystore_load(paths: &crate::paths::Paths, store: &str) -> Result<(p256::ecdsa::SigningKey, Option<[u8; 32]>), String> {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD;
    let secret = libsecret();
    let file_fallback = |why: String| -> Result<(p256::ecdsa::SigningKey, Option<[u8; 32]>), String> {
        log!("signing: {why}; using a key file");
        let path = paths.root.join("signing.key");
        let key = crate::signing::file_key(&path)?;
        let mut state = crate::util::read_json(&paths.state_file()).unwrap_or_else(|| serde_json::json!({}));
        state["keyStore"] = "file".into();
        let _ = crate::util::durable_write(&paths.state_file(), serde_json::to_string_pretty(&state).unwrap().as_bytes());
        let seed_path = PathBuf::from(format!("{}.mldsa44", path.display()));
        let seed = std::fs::read_to_string(&seed_path).ok().and_then(|t| b64.decode(t.trim()).ok()).and_then(|v| v.try_into().ok());
        Ok((key, seed))
    };
    let Some(s) = secret else {
        if store == "secret" {
            return Err("Stella's signing key is in the keyring, but libsecret isn't installed.".into());
        }
        return file_fallback("libsecret is not installed".into());
    };
    let key = match secret_lookup(&s, "p256") {
        Ok(Some(pem)) => crate::signing::key_from_pem(&pem).ok_or("the signing key in the Secret Service is unreadable")?,
        Ok(None) => {
            let mut raw = [0u8; 32];
            let key = loop {
                crate::signing::random_bytes(&mut raw);
                if let Ok(k) = p256::ecdsa::SigningKey::from_slice(&raw) {
                    break k;
                }
            };
            if let Err(e) = secret_store(&s, "p256", "Stella app signing key", &crate::signing::key_to_pem(&key)) {
                return file_fallback(e);
            }
            let mut state = crate::util::read_json(&paths.state_file()).unwrap_or_else(|| serde_json::json!({}));
            state["keyStore"] = "secret".into();
            let _ = crate::util::durable_write(&paths.state_file(), serde_json::to_string_pretty(&state).unwrap().as_bytes());
            log!("signing: generated a key in the Secret Service");
            key
        }
        Err(e) if store.is_empty() => return file_fallback(e),
        Err(e) => return Err(format!("Stella's signing key is in the keyring, which isn't available right now ({e}).")),
    };
    let seed = match secret_lookup(&s, "mldsa44-seed") {
        Ok(Some(t)) => b64.decode(t.trim()).ok().and_then(|v| v.try_into().ok()),
        Ok(None) => {
            let mut seed = [0u8; 32];
            crate::signing::random_bytes(&mut seed);
            secret_store(&s, "mldsa44-seed", "Stella app signing key (post-quantum)", &b64.encode(seed)).ok().map(|_| seed)
        }
        Err(_) => None,
    };
    Ok((key, seed))
}
pub fn launcher_executable(candidate: &Path) -> PathBuf {
    candidate.to_path_buf()
}
pub fn trial_env(_cmd: &mut std::process::Command, _paths: &crate::paths::Paths) {}

/// The candidate became the installed launcher: rename bin/stella-launcher.candidate over bin/stella-launcher.
pub fn promote_self(paths: &crate::paths::Paths) -> bool {
    use std::os::unix::fs::MetadataExt;
    let slot = candidate_launcher(paths);
    let installed = installed_launcher(paths);
    let own = std::fs::metadata("/proc/self/exe").ok();
    let at_slot = std::fs::metadata(&slot).ok();
    match (own, at_slot) {
        (Some(o), Some(s)) if o.dev() == s.dev() && o.ino() == s.ino() => match std::fs::rename(&slot, &installed) {
            Ok(_) => {
                crate::util::fsync_dir(&paths.bin_dir());
                log!("update: the launcher that started this one has exited; {} is the installed launcher now", crate::config::get().version);
                true
            }
            Err(e) => {
                log!("update: could not move {} into place: {e}", slot.display());
                false
            }
        },
        _ => {
            log!("update: {} isn't this launcher any more; not moving it into place", slot.display());
            false
        }
    }
}

pub fn engine_binary(dir: &Path, _app: Option<&str>) -> PathBuf {
    dir.join("stella-engine")
}
pub fn install_engine_app(_zip: &Path, _dir: &Path, app: &str) -> Result<(), String> {
    Err(format!("{app} is a macOS engine"))
}
/// Linux bundles keep their symlinks in the tar; nothing to make.
pub fn make_links(_dir: &Path, _marker: &serde_json::Value) -> Result<(), String> {
    Ok(())
}
/// The update hold window is Windows' and macOS'; Linux restarts are drawn by the compositor.
pub fn start_hold(_msg: &serde_json::Value, _paths: &crate::paths::Paths) -> Option<u32> {
    None
}
pub fn end_hold(_pid: u32) {}
pub fn hold_window_main(_h: &crate::cli::HoldWindow) -> i32 {
    0
}

/// The GTK window (native/linux_window.c).
pub mod window {
    use crate::ffi::Lui;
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
        fn sw_copy_text(text: *const std::os::raw::c_char);
        fn sw_take_close() -> i32;
        fn sw_set_quiet(mode: i32);
    }
    #[cfg(not(sup_no_native))]
    mod imp {
        use super::*;
        pub fn init(ui: *mut Lui) -> bool { unsafe { sw_init(ui) != 0 } }
        pub fn show(focus: bool) { unsafe { sw_show(focus as i32) } }
        pub fn hide() { unsafe { sw_hide() } }
        pub fn invalidate() { unsafe { sw_invalidate() } }
        pub fn lock() { unsafe { sw_lock() } }
        pub fn unlock() { unsafe { sw_unlock() } }
        pub fn drag() { unsafe { sw_begin_drag() } }
        /// The compositor closed (hid) the window since the last call.
        pub fn take_close() -> bool { unsafe { sw_take_close() != 0 } }
        /// A quiet relaunch's mode ("" none): the window maps without focus, minimized, or not at all.
        pub fn set_quiet(mode: &str) {
            unsafe { sw_set_quiet(match mode { "behind" => 1, "minimized" => 2, "hidden" => 3, _ => 0 }) }
        }
        pub fn copy_text(t: &str) {
            let c = std::ffi::CString::new(t.replace('\0', "")).unwrap();
            unsafe { sw_copy_text(c.as_ptr()) }
        }
        /// With a display, the GTK loop runs on this thread and the launcher on a worker; without, the
        /// launcher runs here with no windows.
        pub fn run_with(worker: impl FnOnce() + Send + 'static) {
            if unsafe { sw_open_display() } == 0 {
                crate::log!("launcher: no display; running without windows");
                worker();
                return;
            }
            std::thread::spawn(worker);
            unsafe { sw_run() };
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
        pub fn set_quiet(_mode: &str) {}
        pub fn copy_text(_t: &str) {}
        pub fn run_with(worker: impl FnOnce() + Send + 'static) { worker() }
    }
    pub use imp::*;
}
// ---- Stella opened again: the running launcher's socket (the C launcher's protocol, so either answers) ----

/// In the runtime dir, named for the install root (a root's own path can be longer than a socket path may be).
fn reopen_socket(paths: &crate::paths::Paths) -> std::path::PathBuf {
    match std::env::var("XDG_RUNTIME_DIR") {
        Ok(r) if !r.is_empty() => {
            let h = crate::util::hex(&<sha2::Sha256 as sha2::Digest>::digest(paths.root.display().to_string().as_bytes()));
            std::path::Path::new(&r).join(format!("stella-launcher-{}.sock", &h[..16]))
        }
        _ => paths.root.join("launcher.sock"),
    }
}

/// Listens for another launch of Stella ('f': bring it forward, then its activation token and stella:// links,
/// one per line; 'w': show the window) and hands each ask to crate::reopen.
pub fn listen_reopen(paths: &crate::paths::Paths) {
    use std::io::Read;
    use std::os::unix::net::UnixListener;
    let path = reopen_socket(paths);
    if path.as_os_str().len() >= 108 {
        log!("ui: could not listen on {} (the path is too long)", path.display());
        return;
    }
    let _ = std::fs::remove_file(&path);
    let listener = match UnixListener::bind(&path) {
        Ok(l) => l,
        Err(e) => {
            log!("ui: could not listen on {}: {e}", path.display());
            return;
        }
    };
    std::thread::spawn(move || {
        for conn in listener.incoming().flatten() {
            let _ = conn.set_read_timeout(Some(std::time::Duration::from_millis(1000)));
            let mut buf = Vec::new();
            let mut conn = conn;
            let mut chunk = [0u8; 4096];
            while buf.len() < 64 * 1024 {
                match conn.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                }
            }
            let Some((&ask, rest)) = buf.split_first() else { continue };
            let text = String::from_utf8_lossy(rest);
            let mut lines = text.split('\n');
            let (token, links) = if ask == b'f' {
                let token = lines.next().map(str::to_string).filter(|t| crate::reopen::valid_token(t));
                (token, lines.filter(|l| !l.is_empty()).take(crate::reopen::LINK_LIMIT).map(str::to_string).collect())
            } else {
                (None, vec![])
            };
            crate::reopen::ask(ask == b'f', token, links);
        }
    });
}

/// This launch found another launcher running: ask it to bring Stella forward, with this launch's activation
/// token (Wayland gives the focus only to the process the user started) and its stella:// links.
pub fn ask_running_launcher_to_show(paths: &crate::paths::Paths, links: &[String]) {
    use std::io::Write;
    use std::os::unix::net::UnixStream;
    let path = reopen_socket(paths);
    let deadline = crate::util::monotonic() + if links.is_empty() { 0.0 } else { 5.0 };
    let mut s = loop {
        match UnixStream::connect(&path) {
            Ok(s) => break s,
            Err(_) if crate::util::monotonic() < deadline => crate::util::sleep_ms(100),
            Err(_) => {
                if !links.is_empty() {
                    log!("launcher: no running launcher answered; the stella:// link is dropped");
                }
                return;
            }
        }
    };
    let token = std::env::var("XDG_ACTIVATION_TOKEN").ok().filter(|t| !t.is_empty()).or_else(|| std::env::var("DESKTOP_STARTUP_ID").ok()).filter(|t| crate::reopen::valid_token(t));
    let mut msg = String::from("f");
    msg.push_str(token.as_deref().unwrap_or(""));
    msg.push('\n');
    for l in links {
        msg.push_str(l);
        msg.push('\n');
    }
    if s.write_all(msg.as_bytes()).is_err() {
        log!("launcher: could not ask the running launcher");
        return;
    }
    if !links.is_empty() {
        log!("launcher: handed {} stella:// link{} to the running launcher", links.len(), if links.len() == 1 { "" } else { "s" });
    }
    log!("launcher: asked the running launcher to bring Stella forward");
}
// ---- The launcher's own updates (crate::updater): Linux's asset, its classical signature, its staging ----

pub fn update_asset() -> &'static str {
    if cfg!(target_arch = "aarch64") { "stella-launcher-linux-arm64" } else { "stella-launcher-linux-x64" }
}

/// SHA256SUMS.sig: Ed25519 (the pinned STELLA_LINUX_UPDATE_PUBLIC_KEY) over
/// "stella-launcher-update\n<VERSION>\n" + the exact SHA256SUMS bytes.
pub fn classical_update_check(version: i64, sums: &str, base: &str) -> Result<(), String> {
    use base64::Engine;
    extern "C" {
        fn crypto_ed25519_check(signature: *const u8, public_key: *const u8, message: *const u8, len: usize) -> i32;
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let key = b64.decode(crate::config::get().linux_update_public_key.trim()).ok().filter(|k| k.len() == 32).ok_or("this launcher pins no update key; updates are refused")?;
    let sig_text = std::process::Command::new("curl").args(["-fsSL", "--max-time", "60", &format!("{base}/SHA256SUMS.sig")]).output().ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    let sig = sig_text.and_then(|t| b64.decode(t.as_bytes()).ok()).filter(|s| s.len() == 64).ok_or("SHA256SUMS.sig is missing or malformed")?;
    let message = format!("stella-launcher-update\n{version}\n{sums}");
    if unsafe { crypto_ed25519_check(sig.as_ptr(), key.as_ptr(), message.as_ptr(), message.len()) } != 0 {
        return Err("SHA256SUMS.sig does not verify against the pinned key".into());
    }
    Ok(())
}

/// The verified download becomes bin/stella-launcher.candidate once it reports the published version.
pub fn stage_update(paths: &crate::paths::Paths, download: &Path, version: i64) -> Result<PathBuf, String> {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(download, std::fs::Permissions::from_mode(0o755));
    if let Ok(f) = std::fs::File::open(download) {
        let _ = f.sync_all();
    }
    let probed = crate::trial::probe_version(download);
    if probed != version {
        return Err(format!("the download reports version {probed}, not {version}; discarded"));
    }
    log!("update: verified {version}");
    let candidate = candidate_launcher(paths);
    std::fs::rename(download, &candidate).map_err(|e| format!("could not stage {}: {e}", candidate.display()))?;
    crate::util::fsync_dir(&paths.bin_dir());
    Ok(candidate)
}