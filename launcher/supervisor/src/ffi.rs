//! The launchers' shared C (launcher/common), linked by build.rs. Layouts match the headers exactly.
#![allow(non_camel_case_types, dead_code)]
use std::os::raw::{c_char, c_double, c_float, c_int, c_long, c_uchar, c_void};

// ---- launcher_ui.h ----
pub const LUI_WIDTH: i32 = 380;
pub const LUI_HEIGHT: i32 = 460;
#[repr(C)]
pub struct Lui {
    _p: [u8; 0],
}
#[repr(C)]
pub struct LuiChange {
    pub path: *const c_char,
    pub kind: *const c_char,
}
#[repr(C)]
pub struct LuiState {
    pub phase: c_int,
    pub status: *const c_char,
    pub reason: *const c_char,
    pub title: *const c_char,
    pub version: *const c_char,
    pub progress: c_double,
    pub progress_to: c_double,
    pub offer_recovery: c_int,
    pub can_repair: c_int,
    pub has_known_good: c_int,
    pub output: *const *const c_char,
    pub output_count: c_int,
    pub changes: *const LuiChange,
    pub change_count: c_int,
    pub more_changes: c_int,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct LuiAction {
    pub kind: c_int,
    pub index: c_int,
}
pub const LUI_LINUX: c_int = 0;
pub const LUI_MACOS: c_int = 1;
pub const LUI_WINDOWS: c_int = 2;
pub const LUI_IDLE: c_int = 0;
pub const LUI_STARTING: c_int = 1;
pub const LUI_RUNNING: c_int = 2;
pub const LUI_STOPPING: c_int = 3;
pub const LUI_FAILED: c_int = 4;
pub const LUI_CHANGED: c_int = 5;
// LuiActionKind
pub const LUI_ACT_NONE: c_int = 0;
pub const LUI_ACT_START: c_int = 1;
pub const LUI_ACT_REPAIR: c_int = 2;
pub const LUI_ACT_RETURN: c_int = 3;
pub const LUI_ACT_REINSTALL: c_int = 4;
pub const LUI_ACT_ACCEPT: c_int = 5;
pub const LUI_ACT_SHUTDOWN: c_int = 6;
pub const LUI_ACT_OPEN_LOGS: c_int = 7;
pub const LUI_ACT_CLOSE: c_int = 8;
pub const LUI_ACT_REVEAL: c_int = 9;
pub const LUI_ACT_DRAG: c_int = 10;
pub const LUI_ACT_COPY: c_int = 11;

extern "C" {
    pub fn lui_action_name(kind: c_int) -> *const c_char;
    pub fn lui_log_text(ui: *const Lui) -> *const c_char;
}

// ---- app_release.h ----
pub const SAR_INVALID: c_int = -1;
pub const SAR_ABSENT: c_int = 0;
pub const SAR_VALID: c_int = 1;
#[repr(C)]
#[derive(Clone, Copy)]
pub struct SarStatement {
    pub key_id: [c_char; 96],
    pub ns: [c_char; 96],
    pub branch: [c_char; 64],
    pub commit: [c_char; 65],
    pub tree: [c_char; 65],
    pub issued_at: i64,
    pub generation: i64,
    pub archive_sha256: [c_char; 65],
    pub history_sha256: [c_char; 65],
    pub engine: c_int,
    pub engine_version: [c_char; 64],
    pub engine_sha256: [c_char; 65],
    pub engine_member: [c_char; 256],
}
impl SarStatement {
    pub fn zeroed() -> Self {
        unsafe { std::mem::zeroed() }
    }
}
pub fn cstr_field(f: &[c_char]) -> String {
    let bytes: Vec<u8> = f.iter().take_while(|&&c| c != 0).map(|&c| c as u8).collect();
    String::from_utf8_lossy(&bytes).to_string()
}

extern "C" {
    pub fn sar_pins_valid(pins: *const c_char) -> c_int;
    pub fn sar_pins_present(pins: *const c_char) -> c_int;
    pub fn sar_namespace_from_url(url: *const c_char, out: *mut c_char, out_len: usize) -> c_int;
    pub fn sar_engine_version_ok(version: *const c_char) -> c_int;
    pub fn sar_member_ok(member: *const c_char) -> c_int;
    pub fn sar_check_manifest(
        manifest: *const c_char,
        len: usize,
        pins: *const c_char,
        platform: *const c_char,
        ns: *const c_char,
        branch: *const c_char,
        out: *mut SarStatement,
        why: *mut c_char,
        why_len: usize,
    ) -> c_int;
    pub fn sar_engaged(root: *const c_char) -> c_int;
    pub fn sar_admit(
        root: *const c_char,
        pins: *const c_char,
        ns: *const c_char,
        branch: *const c_char,
        verdict: c_int,
        st: *const SarStatement,
        apply: c_int,
        why: *mut c_char,
        why_len: usize,
    ) -> c_int;
}

// ---- pq/stella_pq.h ----
pub const SPQ_SEED_BYTES: usize = 32;
extern "C" {
    pub fn spq_p256_make_low_s(signature: *mut c_uchar);
    pub fn spq_release_verify(
        public_key: *const c_uchar,
        public_len: usize,
        version: u64,
        sums: *const c_void,
        sums_len: usize,
        signature: *const c_uchar,
        signature_len: usize,
    ) -> c_int;
}

// ---- source_keeper.h ----
#[repr(C)]
pub struct SkRun {
    pub code: c_int,
    pub out: *mut c_char,
    pub err: *mut c_char,
    pub out_len: usize,
}
pub type HostP = *const SkHost;
#[repr(C)]
pub struct SkHost {
    pub ctx: *mut c_void,
    pub kind: c_int,
    pub app: *const c_char,
    pub sep: c_char,
    pub pid: c_long,
    pub git: Option<unsafe extern "C" fn(HostP, *const *const c_char, *const *const c_char, *mut SkRun) -> c_int>,
    pub sign: Option<unsafe extern "C" fn(HostP, *const c_char) -> *mut c_char>,
    pub verify: Option<unsafe extern "C" fn(HostP, *const c_char, *const c_char) -> c_int>,
    pub log: Option<unsafe extern "C" fn(HostP, *const c_char)>,
    pub progress: Option<unsafe extern "C" fn(HostP, *const c_char, c_double, c_double)>,
    pub fail: Option<unsafe extern "C" fn(HostP, *const c_char)>,
    pub error: Option<unsafe extern "C" fn(HostP) -> *const c_char>,
    pub read_file: Option<unsafe extern "C" fn(HostP, *const c_char, *mut usize) -> *mut c_char>,
    pub write_file: Option<unsafe extern "C" fn(HostP, *const c_char, *const c_char, usize) -> c_int>,
    pub remove_file: Option<unsafe extern "C" fn(HostP, *const c_char) -> c_int>,
    pub remove_dir: Option<unsafe extern "C" fn(HostP, *const c_char) -> c_int>,
    pub file_kind: Option<unsafe extern "C" fn(HostP, *const c_char) -> c_int>,
    pub copy_file: Option<unsafe extern "C" fn(HostP, *const c_char, *const c_char) -> c_int>,
    pub now_ms: Option<unsafe extern "C" fn(HostP) -> c_double>,
    pub common_dir: Option<unsafe extern "C" fn(HostP) -> *mut c_char>,
    pub published_ref: *const c_char,
    pub fetch_published: Option<unsafe extern "C" fn(HostP) -> *mut c_char>,
    pub ref_fast: Option<unsafe extern "C" fn(HostP, *const c_char, *mut *mut c_char) -> c_int>,
    pub note_returned_from: Option<unsafe extern "C" fn(HostP, *const c_char)>,
    pub forget_deps: Option<unsafe extern "C" fn(HostP)>,
    pub iso_now: Option<unsafe extern "C" fn(HostP) -> *mut c_char>,
    pub root: *const c_char,
    pub has_known_good: Option<unsafe extern "C" fn(HostP) -> c_int>,
    pub go_back: Option<unsafe extern "C" fn(HostP, c_int) -> c_int>,
    pub restoring: Option<unsafe extern "C" fn(HostP, *const c_char, c_double, c_double)>,
    pub append_file: Option<unsafe extern "C" fn(HostP, *const c_char, *const c_char, usize) -> c_int>,
    pub tree_key: Option<unsafe extern "C" fn(HostP, *mut c_uchar, *mut c_uchar) -> c_int>,
    pub p256_sign: Option<unsafe extern "C" fn(HostP, *const c_uchar, usize, *mut c_uchar) -> c_int>,
    pub p256_verify: Option<unsafe extern "C" fn(HostP, *const c_uchar, usize, *const c_uchar) -> c_int>,
    pub random: Option<unsafe extern "C" fn(HostP, *mut c_uchar, usize) -> c_int>,
    pub take_published: Option<unsafe extern "C" fn(HostP, *const c_char) -> c_int>,
    pub known_good_allowed: Option<unsafe extern "C" fn(HostP, *const c_char) -> c_int>,
}
pub const SK_HOST_LINUX: c_int = 0;
pub const SK_HOST_WINDOWS: c_int = 1;
pub const SK_HOST_MACOS: c_int = 2;
extern "C" {
    pub fn sk_sign_head(h: HostP, expected: *const c_char) -> *mut c_char;
    pub fn sk_sign_commit(h: HostP, commit: *const c_char) -> *mut c_char;
    pub fn sk_tree_public_key(h: HostP) -> *mut c_char;
    pub fn sk_tree_ratchet(h: HostP) -> c_int;
    pub fn sk_commit_is_signed(h: HostP, commit: *const c_char) -> c_int;
    pub fn sk_settle_interrupted_move(h: HostP);
    #[cfg(target_os = "linux")]
    pub fn sk_commit_keeps_seed_signature(h: HostP, commit: *const c_char) -> c_int;
}

extern "C" {
    pub fn malloc(n: usize) -> *mut c_void;
    pub fn free(p: *mut c_void);
}

/// A malloc'd C string the shared C frees.
pub fn c_owned(s: &[u8]) -> *mut c_char {
    unsafe {
        let p = malloc(s.len() + 1) as *mut u8;
        if p.is_null() {
            return std::ptr::null_mut();
        }
        std::ptr::copy_nonoverlapping(s.as_ptr(), p, s.len());
        *p.add(s.len()) = 0;
        p as *mut c_char
    }
}

/// Takes ownership of a malloc'd C string from the shared C.
pub fn take_c(p: *mut c_char) -> Option<String> {
    if p.is_null() {
        return None;
    }
    let s = unsafe { std::ffi::CStr::from_ptr(p) }.to_string_lossy().to_string();
    unsafe { free(p as *mut c_void) };
    Some(s)
}

pub fn borrow_c(p: *const c_char) -> String {
    if p.is_null() {
        return String::new();
    }
    unsafe { std::ffi::CStr::from_ptr(p) }.to_string_lossy().to_string()
}

pub type c_flt = c_float;