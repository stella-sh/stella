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

/// Whether pid runs one of Stella's own executables (super::is_stella_image), as /proc/<pid>/exe names it; a
/// binary replaced or deleted while it runs reads "<path> (deleted)" and still counts.
pub fn is_own_exe(pid: u32) -> bool {
    exe_of(pid).map(|exe| super::is_stella_image(&exe)).unwrap_or(false)
}

/// The executable pid runs, without the " (deleted)" a replaced binary's path carries.
pub fn exe_of(pid: u32) -> Option<String> {
    let exe = std::fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    let exe = exe.to_string_lossy();
    Some(exe.strip_suffix(" (deleted)").unwrap_or(&exe).to_string())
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

#[repr(C)]
struct GList {
    data: *mut c_void,
    next: *mut GList,
    prev: *mut GList,
}

struct Secret {
    lookup: LookupFn,
    store: StoreFn,
    free: unsafe extern "C" fn(*mut c_char),
    attributes: unsafe extern "C" fn(*const SecretSchema, ...) -> *mut c_void,
    search: unsafe extern "C" fn(*mut c_void, *const SecretSchema, *mut c_void, c_int, *mut c_void, *mut *mut GError) -> *mut GList,
    service: unsafe extern "C" fn(c_int, *mut c_void, *mut *mut GError) -> *mut c_void,
    collections: unsafe extern "C" fn(*mut c_void) -> *mut GList,
    collection: unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *mut c_void, *mut *mut GError) -> *mut c_void,
    locked: unsafe extern "C" fn(*mut c_void) -> c_int,
    item_locked: unsafe extern "C" fn(*mut c_void) -> c_int,
    unlock: unsafe extern "C" fn(*mut c_void, *mut GList, *mut c_void, *mut *mut GList, *mut *mut GError) -> c_int,
    value: unsafe extern "C" fn(*const c_char, isize, *const c_char) -> *mut c_void,
    create: unsafe extern "C" fn(*mut c_void, *const SecretSchema, *mut c_void, *const c_char, *mut c_void, c_int, *mut c_void, *mut *mut GError) -> *mut c_void,
    schema: Box<SecretSchema>,
}

fn libsecret() -> Option<Secret> {
    unsafe {
        let h = libc::dlopen(c"libsecret-1.so.0".as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
        if h.is_null() {
            return None;
        }
        macro_rules! symbol {
            ($name:literal) => {{
                let p = libc::dlsym(h, $name.as_ptr());
                if p.is_null() {
                    return None;
                }
                std::mem::transmute(p)
            }};
        }
        let mut schema: Box<SecretSchema> = Box::new(std::mem::zeroed());
        schema.name = c"sh.stella.launcher.TreeSigning".as_ptr();
        schema.attributes[0] = SecretSchemaAttribute { name: c"service".as_ptr(), kind: 0 };
        schema.attributes[1] = SecretSchemaAttribute { name: c"account".as_ptr(), kind: 0 };
        Some(Secret {
            lookup: symbol!(c"secret_password_lookup_sync"),
            store: symbol!(c"secret_password_store_sync"),
            free: symbol!(c"secret_password_free"),
            attributes: symbol!(c"secret_attributes_build"),
            search: symbol!(c"secret_service_search_sync"),
            service: symbol!(c"secret_service_get_sync"),
            collections: symbol!(c"secret_service_get_collections"),
            collection: symbol!(c"secret_collection_for_alias_sync"),
            locked: symbol!(c"secret_collection_get_locked"),
            item_locked: symbol!(c"secret_item_get_locked"),
            unlock: symbol!(c"secret_service_unlock_sync"),
            value: symbol!(c"secret_value_new"),
            create: symbol!(c"secret_item_create_sync"),
            schema,
        })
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

enum Found {
    Key(String),
    Locked(&'static str),
    Missing,
}

/// The service with its keyrings, and the default one, null where there is none yet. libsecret (0.20.5 and 0.21.4) finds
/// no default keyring without the service in hand.
fn keyrings(s: &Secret) -> Result<(*mut c_void, *mut c_void), String> {
    const LOAD_COLLECTIONS: c_int = 1 << 2;
    let mut err: *mut GError = std::ptr::null_mut();
    unsafe {
        let service = (s.service)(LOAD_COLLECTIONS, std::ptr::null_mut(), &mut err);
        if !err.is_null() || service.is_null() {
            return Err("the keyrings can't be read".into());
        }
        let default = (s.collection)(service, c"default".as_ptr(), 0, std::ptr::null_mut(), &mut err);
        if err.is_null() { Ok((service, default)) } else { Err("the default keyring can't be read".into()) }
    }
}

/// "Nothing found" isn't yet "no key": KeePassXC shows what a database holds only once it is open, and GNOME's keyring
/// doesn't find a locked entry by its schema. So the default keyring is opened and asked again, and a key that may still
/// be in a locked one is `Locked`. `recorded`: launcher-state.json says that the key is in a keyring.
fn secret_find(s: &Secret, account: &str, recorded: bool) -> Result<Found, String> {
    if let Some(v) = secret_lookup(s, account)? {
        return Ok(Found::Key(v));
    }
    let null = std::ptr::null_mut();
    let mut err: *mut GError = std::ptr::null_mut();
    let (service, default) = keyrings(s)?;
    if !default.is_null() && unsafe { (s.locked)(default) } != 0 {
        let mut one = GList { data: default, next: std::ptr::null_mut(), prev: std::ptr::null_mut() };
        let mut opened: *mut GList = std::ptr::null_mut();
        if unsafe { (s.unlock)(service, &mut one, null, &mut opened, &mut err) } < 1 {
            return Ok(Found::Locked("the keyring is locked"));
        }
        if let Some(v) = secret_lookup(s, account)? {
            return Ok(Found::Key(v));
        }
    }
    let acct = CString::new(account).unwrap();
    unsafe {
        const DONT_MATCH_NAME: c_int = 1 << 1;
        const SEARCH_ALL: c_int = 1 << 1;
        let mut any: SecretSchema = std::ptr::read(&*s.schema);
        any.flags = DONT_MATCH_NAME;
        let attributes = (s.attributes)(&any, c"service".as_ptr(), c"sh.stella.launcher.tree-signing".as_ptr(), c"account".as_ptr(), acct.as_ptr(), std::ptr::null::<c_char>());
        let hidden = (s.search)(service, &any, attributes, SEARCH_ALL, null, &mut err);
        if !err.is_null() {
            return Err("the keyrings can't be searched".into());
        }
        let mut keyring = (s.collections)(service);
        while recorded && !keyring.is_null() && ((*keyring).data == default || (s.locked)((*keyring).data) == 0) {
            keyring = (*keyring).next;
        }
        // KDE Wallet now and then hands libsecret nothing for a key that it holds, open: ask once more.
        if !hidden.is_null() && (s.item_locked)((*hidden).data) == 0 {
            return Ok(secret_lookup(s, account)?.map_or(Found::Locked("Stella's signing key is in the keyring, but it couldn't be read"), Found::Key));
        }
        Ok(if !hidden.is_null() {
            Found::Locked("Stella's signing key is in another keyring, which is locked")
        } else if recorded && !keyring.is_null() {
            Found::Locked("Stella's signing key wasn't found, but another keyring is locked and may hold it")
        } else {
            Found::Missing
        })
    }
}

/// Adds the key; nothing that is stored is replaced.
fn secret_store(s: &Secret, account: &str, label: &str, value: &str) -> Result<(), String> {
    let (acct, lab, val) = (CString::new(account).unwrap(), CString::new(label).unwrap(), CString::new(value).unwrap());
    let mut err: *mut GError = std::ptr::null_mut();
    let (_, default) = keyrings(s)?;
    if !default.is_null() {
        let added = unsafe {
            let attributes = (s.attributes)(&*s.schema, c"service".as_ptr(), c"sh.stella.launcher.tree-signing".as_ptr(), c"account".as_ptr(), acct.as_ptr(), std::ptr::null::<c_char>());
            (s.create)(default, &*s.schema, attributes, lab.as_ptr(), (s.value)(val.as_ptr(), -1, c"text/plain".as_ptr()), 0, std::ptr::null_mut(), &mut err)
        };
        return if added.is_null() { Err("could not store the signing key in the Secret Service".into()) } else { Ok(()) };
    }
    // No keyring yet: libsecret offers to make one.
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
    let key = match secret_find(&s, "p256", store == "secret") {
        Ok(Found::Key(pem)) => crate::signing::key_from_pem(&pem).ok_or("the signing key in the Secret Service is unreadable")?,
        // A key file that is already there stays in use; none is made while a keyring is locked.
        Ok(Found::Locked(why)) if store.is_empty() && paths.root.join("signing.key").exists() => return file_fallback(why.into()),
        Ok(Found::Locked(why)) => return Err(format!("{why}. No other key is made; until a start with that keyring open nothing is signed, and changes of the person's own can't go in.")),
        Ok(Found::Missing) => {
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
    let seed = match secret_find(&s, "mldsa44-seed", store == "secret") {
        Ok(Found::Key(t)) => b64.decode(t.trim()).ok().and_then(|v| v.try_into().ok()),
        Ok(Found::Missing) => {
            let mut seed = [0u8; 32];
            crate::signing::random_bytes(&mut seed);
            secret_store(&s, "mldsa44-seed", "Stella app signing key (post-quantum)", &b64.encode(seed)).ok().map(|_| seed)
        }
        Ok(Found::Locked(_)) | Err(_) => None,
    };
    Ok((key, seed))
}

/// The key in the keyring beside a key file in use, when it can be read without a question.
pub fn earlier_keyring_key(root: &Path) -> Option<crate::signing::Signer> {
    use base64::Engine;
    if !root.join("signing.key").exists() {
        return None;
    }
    let s = libsecret()?;
    let (_, default) = keyrings(&s).ok()?;
    if default.is_null() || unsafe { (s.locked)(default) } != 0 {
        return None;
    }
    let key = crate::signing::key_from_pem(&secret_lookup(&s, "p256").ok()??)?;
    let seed = secret_lookup(&s, "mldsa44-seed").ok().flatten().and_then(|t| base64::engine::general_purpose::STANDARD.decode(t.trim()).ok()).and_then(|v| v.try_into().ok());
    crate::signing::Signer::new(key, seed).ok()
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
    let sig_text = crate::updater::fetch(&format!("{base}/SHA256SUMS.sig")).ok().map(|b| String::from_utf8_lossy(&b).trim().to_string());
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