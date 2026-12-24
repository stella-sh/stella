//! The install's tree-signing key (P-256, with an ML-DSA-44 seed for the hybrid half) and the source keeper
//! host that lets launcher/common/source_keeper.c sign and verify commits in <root>/app for the app's
//! `sign` / `sign-commit` requests, exactly as the earlier launchers did.
use crate::ffi::{self, *};
use crate::log;
use crate::paths::Paths;
use base64::Engine;
use p256::ecdsa::{signature::Signer as _, signature::Verifier as _, Signature, SigningKey, VerifyingKey};
use p256::pkcs8::{DecodePrivateKey, EncodePrivateKey, EncodePublicKey, LineEnding};
use std::ffi::CString;
use std::os::raw::{c_char, c_double, c_int, c_uchar};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

pub struct Signer {
    pub key: SigningKey,
    pub seed: Option<[u8; 32]>,
    pub spki_base64: String,
}

const B64: base64::engine::general_purpose::GeneralPurpose = base64::engine::general_purpose::STANDARD;

fn tree_message(tree: &str) -> Vec<u8> {
    format!("stella-tree-v1\n{tree}\n").into_bytes()
}

pub fn key_from_pem(pem: &str) -> Option<SigningKey> {
    SigningKey::from_pkcs8_pem(pem).ok().or_else(|| {
        use p256::elliptic_curve::SecretKey;
        SecretKey::<p256::NistP256>::from_sec1_pem(pem).ok().map(SigningKey::from)
    })
}

pub fn key_to_pem(key: &SigningKey) -> String {
    key.to_pkcs8_pem(LineEnding::LF).map(|z| z.to_string()).unwrap_or_default()
}

pub fn random_bytes(out: &mut [u8]) -> bool {
    getrandom::getrandom(out).is_ok()
}

fn key_file_override() -> Option<PathBuf> {
    let raw = std::env::var("STELLA_LAUNCHER_KEY_FILE").ok()?;
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if let (Some(rest), Some(home)) = (raw.strip_prefix('~'), crate::platform::home_dir()) {
        return Some(PathBuf::from(format!("{}{}", home.display(), rest)));
    }
    Some(PathBuf::from(raw))
}

/// A PEM key file (0600), made when missing.
pub fn file_key(path: &Path) -> Result<SigningKey, String> {
    if path.exists() {
        if !crate::platform::private_file_ok(path) {
            return Err(format!("{} must not be readable by other users (chmod 600).", path.display()));
        }
        let pem = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
        return key_from_pem(&pem).ok_or_else(|| format!("{} is not a P-256 private key.", path.display()));
    }
    let mut raw = [0u8; 32];
    let key = loop {
        if !random_bytes(&mut raw) {
            return Err("could not generate a signing key".into());
        }
        if let Ok(k) = SigningKey::from_slice(&raw) {
            break k;
        }
    };
    crate::platform::write_private(path, key_to_pem(&key).as_bytes()).map_err(|e| format!("could not write {}: {e}", path.display()))?;
    log!("signing: generated a key file at {}", path.display());
    Ok(key)
}

fn file_seed(path: &Path) -> Option<[u8; 32]> {
    if path.exists() {
        if !crate::platform::private_file_ok(path) {
            log!("signing: {} must not be readable by other users (chmod 600)", path.display());
            return None;
        }
        let raw = B64.decode(std::fs::read_to_string(path).ok()?.trim()).ok()?;
        return raw.try_into().ok();
    }
    let mut seed = [0u8; 32];
    if !random_bytes(&mut seed) {
        return None;
    }
    if crate::platform::write_private(path, B64.encode(seed).as_bytes()).is_ok() {
        log!("signing: generated a post-quantum key file at {}", path.display());
        Some(seed)
    } else {
        None
    }
}

/// The key every earlier launcher made for this install: the key file override, the file key the state
/// file names, else the OS key store (Secret Service / Keychain / DPAPI-protected file).
pub fn load(paths: &Paths) -> Result<Signer, String> {
    let state = crate::util::read_json(&paths.state_file());
    let store = state.as_ref().and_then(|s| s.get("keyStore")).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let (key, seed) = if let Some(path) = key_file_override() {
        let key = file_key(&path)?;
        (key, file_seed(&PathBuf::from(format!("{}.mldsa44", path.display()))))
    } else if store == "file" || cfg!(windows) && false {
        let path = paths.root.join("signing.key");
        let key = file_key(&path)?;
        (key, file_seed(&PathBuf::from(format!("{}.mldsa44", path.display()))))
    } else {
        crate::platform::keystore_load(paths, &store)?
    };
    let signer = Signer::new(key, seed)?;
    signer.write_public(paths);
    Ok(signer)
}

impl Signer {
    pub fn new(key: SigningKey, seed: Option<[u8; 32]>) -> Result<Signer, String> {
        let spki = key.verifying_key().to_public_key_der().map_err(|e| e.to_string())?;
        Ok(Signer { key, seed, spki_base64: B64.encode(spki.as_bytes()) })
    }
    fn write_public(&self, paths: &Paths) {
        if let Ok(pem) = self.key.verifying_key().to_public_key_pem(LineEnding::LF) {
            if crate::util::read_string(&paths.signing_pub()).as_deref() != Some(pem.as_str()) {
                let _ = crate::util::durable_write(&paths.signing_pub(), pem.as_bytes());
            }
        }
    }
    pub fn sign_tree(&self, tree: &str) -> String {
        let sig: Signature = self.key.sign(&tree_message(tree));
        B64.encode(sig.to_der().as_bytes())
    }
    pub fn verify_tree(&self, tree: &str, note: &str) -> bool {
        let Ok(der) = B64.decode(note.trim()) else { return false };
        let Ok(sig) = Signature::from_der(&der) else { return false };
        VerifyingKey::from(&self.key).verify(&tree_message(tree), &sig).is_ok()
    }
    pub fn p256_public(&self) -> [u8; 65] {
        let point = self.key.verifying_key().to_encoded_point(false);
        let mut out = [0u8; 65];
        out.copy_from_slice(point.as_bytes());
        out
    }
}

// ---- The source keeper host ----

pub struct KeeperCtx {
    pub app: PathBuf,
    pub root: PathBuf,
    pub git: PathBuf,
    pub signer: Signer,
    pub error: Mutex<CString>,
}

pub struct Keeper {
    host: Box<SkHost>,
    ctx: Box<KeeperCtx>,
    _strings: Vec<CString>,
}

unsafe fn ctx<'a>(h: HostP) -> &'a KeeperCtx {
    &*((*h).ctx as *const KeeperCtx)
}

fn args_of(p: *const *const c_char) -> Vec<String> {
    let mut out = Vec::new();
    if p.is_null() {
        return out;
    }
    let mut i = 0;
    loop {
        let a = unsafe { *p.add(i) };
        if a.is_null() {
            break;
        }
        out.push(borrow_c(a));
        i += 1;
    }
    out
}

unsafe extern "C" fn h_git(h: HostP, args: *const *const c_char, env: *const *const c_char, out: *mut SkRun) -> c_int {
    let c = ctx(h);
    let mut cmd = Command::new(&c.git);
    cmd.args(args_of(args)).current_dir(&c.app);
    for pair in args_of(env) {
        if let Some((k, v)) = pair.split_once('=') {
            cmd.env(k, v);
        }
    }
    for (k, v) in [("GIT_AUTHOR_NAME", "Stella"), ("GIT_AUTHOR_EMAIL", "stella@localhost"), ("GIT_COMMITTER_NAME", "Stella"), ("GIT_COMMITTER_EMAIL", "stella@localhost"), ("GIT_TERMINAL_PROMPT", "0")] {
        cmd.env(k, v);
    }
    crate::platform::hide_window(&mut cmd);
    match cmd.output() {
        Ok(o) => {
            (*out).code = o.status.code().unwrap_or(-1);
            (*out).out_len = o.stdout.len();
            (*out).out = c_owned(&o.stdout);
            (*out).err = c_owned(&o.stderr);
            0
        }
        Err(e) => {
            h_fail(h, CString::new(format!("git could not run: {e}")).unwrap().as_ptr());
            -1
        }
    }
}
unsafe extern "C" fn h_sign(h: HostP, tree: *const c_char) -> *mut c_char {
    c_owned(ctx(h).signer.sign_tree(&borrow_c(tree)).as_bytes())
}
unsafe extern "C" fn h_verify(h: HostP, tree: *const c_char, note: *const c_char) -> c_int {
    ctx(h).signer.verify_tree(&borrow_c(tree), &borrow_c(note)) as c_int
}
unsafe extern "C" fn h_log(_h: HostP, line: *const c_char) {
    log!("{}", borrow_c(line));
}
unsafe extern "C" fn h_progress(_h: HostP, _s: *const c_char, _a: c_double, _b: c_double) {}
unsafe extern "C" fn h_fail(h: HostP, msg: *const c_char) {
    let m = borrow_c(msg);
    *ctx(h).error.lock().unwrap() = CString::new(m.replace('\0', "")).unwrap_or_default();
}
unsafe extern "C" fn h_error(h: HostP) -> *const c_char {
    ctx(h).error.lock().unwrap().as_ptr()
}
unsafe extern "C" fn h_read_file(_h: HostP, path: *const c_char, len: *mut usize) -> *mut c_char {
    match std::fs::read(borrow_c(path)) {
        Ok(d) => {
            if !len.is_null() {
                *len = d.len();
            }
            c_owned(&d)
        }
        Err(_) => std::ptr::null_mut(),
    }
}
unsafe extern "C" fn h_write_file(_h: HostP, path: *const c_char, data: *const c_char, len: usize) -> c_int {
    let d = std::slice::from_raw_parts(data as *const u8, len);
    if crate::util::durable_write(Path::new(&borrow_c(path)), d).is_ok() { 0 } else { -1 }
}
unsafe extern "C" fn h_append_file(_h: HostP, path: *const c_char, data: *const c_char, len: usize) -> c_int {
    use std::io::Write;
    let d = std::slice::from_raw_parts(data as *const u8, len);
    match std::fs::OpenOptions::new().create(true).append(true).open(borrow_c(path)) {
        Ok(mut f) => if f.write_all(d).is_ok() { 0 } else { -1 },
        Err(_) => -1,
    }
}
unsafe extern "C" fn h_remove_file(_h: HostP, path: *const c_char) -> c_int {
    let p = borrow_c(path);
    match std::fs::remove_file(&p) {
        Ok(_) => 0,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(_) => -1,
    }
}
unsafe extern "C" fn h_remove_dir(_h: HostP, path: *const c_char) -> c_int {
    crate::util::remove_tree(Path::new(&borrow_c(path)));
    0
}
unsafe extern "C" fn h_file_kind(_h: HostP, path: *const c_char) -> c_int {
    match std::fs::symlink_metadata(borrow_c(path)) {
        Ok(m) if m.is_file() => 1,
        Ok(_) => 2,
        Err(_) => 0,
    }
}
unsafe extern "C" fn h_copy_file(_h: HostP, from: *const c_char, to: *const c_char) -> c_int {
    if std::fs::copy(borrow_c(from), borrow_c(to)).is_ok() { 0 } else { -1 }
}
unsafe extern "C" fn h_now_ms(_h: HostP) -> c_double {
    crate::util::wall_ms() as f64
}
unsafe extern "C" fn h_common_dir(h: HostP) -> *mut c_char {
    let c = ctx(h);
    let o = crate::util::quiet(&c.git).args(["rev-parse", "--path-format=absolute", "--git-common-dir"]).current_dir(&c.app).output();
    match o {
        Ok(o) if o.status.success() => c_owned(String::from_utf8_lossy(&o.stdout).trim().as_bytes()),
        _ => std::ptr::null_mut(),
    }
}
unsafe extern "C" fn h_fetch_published(h: HostP) -> *mut c_char {
    h_fail(h, c"this install takes releases as signed bundles; no published branch is fetched".as_ptr());
    std::ptr::null_mut()
}
unsafe extern "C" fn h_ref_fast(h: HostP, r: *const c_char, commit: *mut *mut c_char) -> c_int {
    let c = ctx(h);
    let o = crate::util::quiet(&c.git).args(["rev-parse", "--verify", "--quiet", &format!("{}^{{commit}}", borrow_c(r))]).current_dir(&c.app).output();
    match o {
        Ok(o) if o.status.success() => {
            *commit = c_owned(String::from_utf8_lossy(&o.stdout).trim().as_bytes());
            1
        }
        Ok(_) => 0,
        Err(_) => -1,
    }
}
unsafe extern "C" fn h_note_returned_from(_h: HostP, _head: *const c_char) {}
unsafe extern "C" fn h_forget_deps(_h: HostP) {}
unsafe extern "C" fn h_iso_now(_h: HostP) -> *mut c_char {
    c_owned(crate::util::iso_now().as_bytes())
}
unsafe extern "C" fn h_has_known_good(h: HostP) -> c_int {
    let mut out = std::ptr::null_mut();
    let r = h_ref_fast(h, c"refs/stella/known-good".as_ptr(), &mut out);
    take_c(out);
    (r == 1) as c_int
}
unsafe extern "C" fn h_go_back(_h: HostP, _automatic: c_int) -> c_int {
    -1
}
/// source_keeper.c's tree_key: 2 with the P-256 public point and the ML-DSA-44 seed, 1 with the point only (no seed
/// here), 0 without a tree key. Only a 2 signs a hybrid note, which a checkout whose tree record is ratcheted needs
/// for every version it moves onto.
unsafe extern "C" fn h_tree_key(h: HostP, public: *mut c_uchar, seed: *mut c_uchar) -> c_int {
    let s = &ctx(h).signer;
    std::ptr::copy_nonoverlapping(s.p256_public().as_ptr(), public, 65);
    let Some(sd) = s.seed else { return 1 };
    std::ptr::copy_nonoverlapping(sd.as_ptr(), seed, 32);
    2
}
unsafe extern "C" fn h_p256_sign(h: HostP, msg: *const c_uchar, len: usize, out: *mut c_uchar) -> c_int {
    let m = std::slice::from_raw_parts(msg, len);
    let sig: Signature = ctx(h).signer.key.sign(m);
    let bytes = sig.to_bytes();
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, 64);
    spq_p256_make_low_s(out);
    1
}
unsafe extern "C" fn h_p256_verify(h: HostP, msg: *const c_uchar, len: usize, raw: *const c_uchar) -> c_int {
    let m = std::slice::from_raw_parts(msg, len);
    let Ok(sig) = Signature::from_slice(std::slice::from_raw_parts(raw, 64)) else { return 0 };
    VerifyingKey::from(&ctx(h).signer.key).verify(m, &sig).is_ok() as c_int
}
unsafe extern "C" fn h_random(_h: HostP, out: *mut c_uchar, len: usize) -> c_int {
    random_bytes(std::slice::from_raw_parts_mut(out, len)) as c_int
}

impl Keeper {
    pub fn new(app: &Path, root: &Path, git: &Path, signer: Signer) -> Keeper {
        let app_c = CString::new(app.to_string_lossy().as_bytes()).unwrap();
        let root_c = CString::new(root.to_string_lossy().as_bytes()).unwrap();
        let published = CString::new("refs/remotes/stella-upstream/main").unwrap();
        let ctx = Box::new(KeeperCtx { app: app.into(), root: root.into(), git: git.into(), signer, error: Mutex::new(CString::default()) });
        let kind = if cfg!(windows) { SK_HOST_WINDOWS } else if cfg!(target_os = "macos") { SK_HOST_MACOS } else { SK_HOST_LINUX };
        let host = Box::new(SkHost {
            ctx: &*ctx as *const KeeperCtx as *mut _,
            kind,
            app: app_c.as_ptr(),
            sep: if cfg!(windows) { b'\\' as c_char } else { b'/' as c_char },
            pid: std::process::id() as _,
            git: Some(h_git),
            sign: Some(h_sign),
            verify: Some(h_verify),
            log: Some(h_log),
            progress: Some(h_progress),
            fail: Some(h_fail),
            error: Some(h_error),
            read_file: Some(h_read_file),
            write_file: Some(h_write_file),
            remove_file: Some(h_remove_file),
            remove_dir: Some(h_remove_dir),
            file_kind: Some(h_file_kind),
            copy_file: Some(h_copy_file),
            now_ms: Some(h_now_ms),
            common_dir: Some(h_common_dir),
            published_ref: published.as_ptr(),
            fetch_published: Some(h_fetch_published),
            ref_fast: Some(h_ref_fast),
            note_returned_from: Some(h_note_returned_from),
            forget_deps: Some(h_forget_deps),
            iso_now: Some(h_iso_now),
            root: root_c.as_ptr(),
            has_known_good: Some(h_has_known_good),
            go_back: Some(h_go_back),
            restoring: Some(h_progress),
            append_file: Some(h_append_file),
            tree_key: Some(h_tree_key),
            p256_sign: Some(h_p256_sign),
            p256_verify: Some(h_p256_verify),
            random: Some(h_random),
            take_published: None,
            known_good_allowed: None,
        });
        Keeper { host, ctx, _strings: vec![app_c, root_c, published] }
    }
    fn h(&self) -> HostP {
        &*self.host as *const SkHost
    }
    fn last_error(&self) -> String {
        self.ctx.error.lock().unwrap().to_string_lossy().to_string()
    }
    /// `sign-commit` (ahead = true) or `sign`: the signed commit, or why it was refused.
    pub fn sign(&self, commit: Option<&str>, ahead: bool) -> Result<String, String> {
        let arg = commit.map(|c| CString::new(c).unwrap_or_default());
        let p = arg.as_ref().map(|c| c.as_ptr()).unwrap_or(std::ptr::null());
        let out = unsafe { if ahead { sk_sign_commit(self.h(), p) } else { sk_sign_head(self.h(), p) } };
        take_c(out).ok_or_else(|| {
            let e = self.last_error();
            if e.is_empty() { "signing failed".into() } else { e }
        })
    }
    pub fn tree_public_key(&self) -> Option<String> {
        take_c(unsafe { sk_tree_public_key(self.h()) })
    }
    #[cfg(target_os = "linux")]
    fn signed(&self, commit: &std::ffi::CStr) -> bool {
        unsafe { sk_commit_is_signed(self.h(), commit.as_ptr()) == 1 }
    }
    /// Launchers up to 375 replaced their P-256 key, or went on with a key file, when the keyring was locked at the
    /// start, and Stella then refused every change to a version signed before. The ML-DSA-44 seed stayed in the keyring:
    /// when it proves that the launcher itself signed the commit HEAD names, that same commit is signed again. Beside a
    /// key file the whole earlier key stayed: when that one signed it, the launcher goes back to it.
    #[cfg(target_os = "linux")]
    pub fn after_lost_key(self, paths: &Paths) -> Keeper {
        let c = &self.ctx;
        let Some(head) = crate::slots::git_head(&c.git, &c.app) else { return self };
        let Ok(commit) = CString::new(head.as_str()) else { return self };
        if self.signed(&commit) {
            return self;
        }
        if unsafe { sk_commit_keeps_seed_signature(self.h(), commit.as_ptr()) == 1 } {
            match self.sign(Some(&head), true) {
                Ok(_) => log!("signing: the launcher signed {head} before its key was replaced; signed again with the present key"),
                Err(e) => log!("signing: the launcher signed {head} before its key was replaced, but it couldn't be signed again: {e}"),
            }
            return self;
        }
        let earlier = crate::platform::earlier_keyring_key(&paths.root).map(|s| Keeper::new(&c.app, &c.root, &c.git, s));
        let Some(earlier) = earlier.filter(|k| k.signed(&commit)) else { return self };
        let Some(mut state) = crate::util::read_json(&paths.state_file()).filter(|s| s.is_object()) else {
            log!("signing: the key in the keyring signed {head}, but launcher-state.json can't be read; it stays as it is, and so does the key file in use");
            return self;
        };
        state["keyStore"] = "secret".into();
        if let Err(e) = crate::util::durable_write(&paths.state_file(), serde_json::to_string_pretty(&state).unwrap().as_bytes()) {
            log!("signing: the key in the keyring signed {head}, but launcher-state.json can't be written ({e}); the key file stays in use");
            return self;
        }
        earlier.ctx.signer.write_public(paths);
        log!("signing: the key in the keyring signed {head}, the key file didn't; back to the key in the keyring");
        earlier
    }
    pub fn settle_interrupted_move(&self) {
        unsafe { sk_settle_interrupted_move(self.h()) }
    }
    pub fn spki(&self) -> &str {
        &self.ctx.signer.spki_base64
    }
}

#[allow(dead_code)]
fn _unused(_: ffi::SarStatement) {}