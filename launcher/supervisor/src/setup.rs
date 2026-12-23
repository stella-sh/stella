//! The anonymous setup counts: install, hydrate and start outcomes queued in <root>/setup-counts.jsonl and sent
//! to the telemetry worker (workers/telemetry/src/counts.ts), as every launcher always did. What a line looks
//! like, what a batch holds, what an answer removes and when to try again are launcher/common/setup_queue.h and
//! setup_report.h (through native/setup_shim.c); this side keeps the files, the lock, the POST and the sender.
//! Only while the counts are on: an off switch, a "no", or a place that asks first (OPT_IN_COUNTRIES and
//! OPT_IN_TIME_ZONES, packages/node-shared/preferences/telemetry-opt-in-region.ts) without a recorded yes holds
//! everything back.
use crate::log;
use crate::util;
use serde_json::Value;
use std::ffi::{CStr, CString};
use std::fs;
use std::os::raw::{c_char, c_int, c_longlong, c_uint, c_ulong, c_void};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock};

extern "C" {
    fn ss_free(p: *mut c_void);
    fn ss_gen_parse(text: *const c_char, len: usize, out: *mut c_char) -> c_int;
    fn ss_compact(text: *const c_char, add: *const c_char, add_gen: *const c_char, now: c_longlong, gen: *const c_char, dropped: *mut c_int, stale: *mut c_int) -> *mut c_char;
    fn ss_without(text: *const c_char, ids: *const c_char, count: c_int) -> *mut c_char;
    fn ss_has(text: *const c_char, id: *const c_char) -> c_int;
    fn ss_pick(text: *const c_char, gen: *const c_char, ids_out: *mut c_char, events: *mut *mut c_char) -> c_int;
    fn ss_answer(status: c_int, body: *const c_char, ids: *const c_char, count: c_int, remove_out: *mut c_char, removed: *mut c_int, deferred: *mut c_int) -> c_int;
    fn ss_seed(seed: c_uint);
    fn ss_backoff(retry_after_ms: c_longlong) -> c_longlong;
    fn ss_after(verdict: c_int, count: c_int, removed: c_int, retry_after_ms: c_longlong) -> c_longlong;
    fn ss_failure_cause(message: *const c_char) -> *const c_char;
    fn ss_step_name(step: *const c_char) -> *const c_char;
    fn ss_exit_code(code: c_ulong) -> *const c_char;
    #[cfg(unix)]
    fn ss_signal(signal_number: c_int) -> *const c_char;
    fn ss_is_install_id(id: *const c_char) -> c_int;
    fn ss_json_string(s: *const c_char) -> *mut c_char;
    fn ss_start_kind(ready_text: *const c_char, version: *const c_char) -> *const c_char;
}

/// Places that ask before any count (OPT_IN_COUNTRIES in telemetry-opt-in-region.ts).
pub const OPT_IN_COUNTRIES: &[&str] = &[
    "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT",
    "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE", "IS", "LI", "NO", "GB", "GG", "JE", "IM", "GI", "KR", "CN",
];
/// Their time zones (OPT_IN_TIME_ZONES), plus old names of the same zones the app reads resolved.
pub const OPT_IN_TIME_ZONES: &[&str] = &[
    "Europe/Amsterdam", "Europe/Athens", "Europe/Berlin", "Europe/Bratislava", "Europe/Brussels", "Europe/Bucharest",
    "Europe/Budapest", "Europe/Busingen", "Europe/Copenhagen", "Europe/Dublin", "Europe/Helsinki", "Europe/Lisbon",
    "Europe/Ljubljana", "Europe/Luxembourg", "Europe/Madrid", "Europe/Malta", "Europe/Mariehamn", "Europe/Nicosia",
    "Europe/Oslo", "Europe/Paris", "Europe/Prague", "Europe/Riga", "Europe/Rome", "Europe/Sofia", "Europe/Stockholm",
    "Europe/Tallinn", "Europe/Vaduz", "Europe/Vienna", "Europe/Vilnius", "Europe/Warsaw", "Europe/Zagreb",
    "Europe/London", "Europe/Belfast", "Europe/Guernsey", "Europe/Isle_of_Man", "Europe/Jersey", "Europe/Gibraltar",
    "Asia/Nicosia", "Asia/Famagusta", "Atlantic/Azores", "Atlantic/Canary", "Atlantic/Madeira", "Atlantic/Reykjavik",
    "Africa/Ceuta", "Arctic/Longyearbyen", "America/Cayenne", "America/Guadeloupe", "America/Martinique",
    "America/Marigot", "Indian/Reunion", "Indian/Mayotte",
    "Eire", "GB", "GB-Eire", "Iceland", "Poland", "Portugal", "CET", "EET", "MET", "WET",
    "Asia/Seoul", "ROK",
    "Asia/Shanghai", "Asia/Chongqing", "Asia/Chungking", "Asia/Harbin", "Asia/Urumqi", "Asia/Kashgar", "PRC",
    "America/Montreal", "America/Toronto", "America/Blanc-Sablon", "America/Nipigon", "America/Thunder_Bay",
    "Canada/Eastern", "Atlantic/Jan_Mayen",
];

/// The note Stella reads after the launcher went back from a version (update-outcomes.ts RETURNED_FROM_FILE).
pub const RETURNED_FROM_NOTE: &str = "stella-returned-from.json";

const GEN_TAG_MAX: usize = 64;
const GEN_UNKNOWN: &str = "?";
const ID_SETTLE_MS: i64 = 30_000;
const ATTEMPTS_MAX: u32 = 99;
const MAX_EVENTS: usize = 20;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Stage {
    Install = 0,
    Hydrate = 1,
    Start = 2,
}
const STAGE_NAMES: [&str; 3] = ["install", "hydrate", "start"];

#[derive(PartialEq, Eq, Clone, Copy)]
enum Counts {
    Off,
    On,
    Unsure,
    Hold,
}
fn noted(s: Counts) -> bool {
    s == Counts::On || s == Counts::Hold
}

/// What a start got to (setup_report.h SetupStartup), sent with a failed install or start.
#[derive(Clone, Debug)]
pub struct Startup {
    pub app_release: String,
    pub engine_version: String,
    pub termination: String,
    pub phase: String,
    /// It ran out of time: what it was doing (stuck.rs).
    pub stuck: Option<crate::stuck::Stuck>,
}

/// A file operation of the install the system refused: where, and the system's own error code. Never the path.
static FILE_ERROR: Mutex<Option<(&'static str, i32)>> = Mutex::new(None);

/// Notes it for the failed install's count, and says it in words with its code (tar names only the file).
pub fn file_error(at: &'static str, e: &std::io::Error) -> String {
    let mut code = e.raw_os_error();
    let mut source = std::error::Error::source(e);
    while let (None, Some(s)) = (code, source) {
        code = s.downcast_ref::<std::io::Error>().and_then(|e| e.raw_os_error());
        source = s.source();
    }
    let Some(code) = code else { return e.to_string() };
    *FILE_ERROR.lock().unwrap_or_else(|e| e.into_inner()) = Some((at, code));
    log!("install: {at} was refused (os error {code})");
    if e.raw_os_error().is_some() { e.to_string() } else { format!("{e}: {}", std::io::Error::from_raw_os_error(code)) }
}

#[derive(Default, Clone)]
struct StageState {
    active: bool,
    step: String,
    started_ms: i64,
    event_id: String,
    gen: String,
}

struct Setup {
    root: PathBuf,
    data: PathBuf,
    isolated: bool,
    stages: Mutex<[StageState; 3]>,
    startup: Mutex<Option<Startup>>,
    queue: Mutex<()>,
    send: Mutex<()>,
    kick: (Mutex<(bool, bool)>, Condvar),
}

static SETUP: OnceLock<Setup> = OnceLock::new();

fn s() -> &'static Setup {
    SETUP.get_or_init(|| {
        let p = crate::paths::Paths::resolve();
        Setup {
            root: p.root.clone(),
            data: p.data_dir(),
            isolated: p.isolated,
            stages: Mutex::new(Default::default()),
            startup: Mutex::new(None),
            queue: Mutex::new(()),
            send: Mutex::new(()),
            kick: (Mutex::new((false, false)), Condvar::new()),
        }
    })
}

fn cstr(s: &str) -> CString {
    CString::new(s.replace('\0', "")).unwrap()
}
fn take(p: *mut c_char) -> String {
    if p.is_null() {
        return String::new();
    }
    let out = unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned();
    unsafe { ss_free(p as *mut c_void) };
    out
}
fn borrowed(p: *const c_char) -> String {
    if p.is_null() { String::new() } else { unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned() }
}

pub fn failure_cause(message: &str) -> String {
    let m = cstr(message);
    borrowed(unsafe { ss_failure_cause(m.as_ptr()) })
}
pub fn step_name(step: &str) -> String {
    let m = cstr(step);
    borrowed(unsafe { ss_step_name(m.as_ptr()) })
}
/// The contract's name for how a start ended (exit-1, signal-segv, windows-access-violation, …), or its exact code
/// when it has none (exit-101, signal-31, windows-c000026b).
pub fn exit_name(code: i64) -> String {
    let name = borrowed(unsafe { ss_exit_code(code as c_ulong) });
    match name.as_str() {
        "exit-other" => format!("exit-{}", code as u32),
        "windows-other-exception" => format!("windows-{:08x}", code as u32),
        _ => name,
    }
}
#[cfg(unix)]
pub fn signal_name(sig: i32) -> String {
    let name = borrowed(unsafe { ss_signal(sig) });
    if name == "signal-other" { format!("signal-{sig}") } else { name }
}
/// An exact code as versions of Stella from before exact codes know it.
fn known_termination(exact: &str) -> &str {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    match exact.split_once('-') {
        Some(("exit", code)) if digits(code) && !["0", "1", "126", "127"].contains(&code) => "exit-other",
        Some(("signal", code)) if digits(code) => "signal-other",
        Some(("windows", code)) if code.len() == 8 && code.bytes().all(|b| b.is_ascii_hexdigit()) => "windows-other-exception",
        _ => exact,
    }
}
#[cfg(not(unix))]
pub fn signal_name(_sig: i32) -> String {
    "other".into()
}

fn uuid() -> String {
    let mut b = [0u8; 16];
    if getrandom::getrandom(&mut b).is_err() {
        let t = util::wall_ms() as u128 ^ ((std::process::id() as u128) << 64);
        b = t.to_le_bytes();
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = util::hex(&b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

fn is_install_id(id: &str) -> bool {
    let c = cstr(id);
    unsafe { ss_is_install_id(c.as_ptr()) != 0 }
}

/// Read a small file: Ok(Some) its text, Ok(None) not there, Err can't tell right now.
fn read_small(path: &Path) -> Result<Option<String>, ()> {
    match fs::read(path) {
        Ok(b) => Ok(Some(String::from_utf8_lossy(&b).into_owned())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound || e.raw_os_error() == Some(20) => Ok(None),
        Err(_) => Err(()),
    }
}

fn zone_name() -> String {
    let mut zone = String::new();
    let tz = std::env::var("TZ").unwrap_or_default();
    let tz = tz.strip_prefix(':').unwrap_or(&tz).to_string();
    if !tz.is_empty() {
        zone = tz.split_once("zoneinfo/").map(|(_, z)| z.to_string()).unwrap_or(tz);
    } else {
        #[cfg(unix)]
        if let Ok(link) = fs::read_link("/etc/localtime") {
            if let Some((_, z)) = link.to_string_lossy().split_once("zoneinfo/") {
                zone = z.to_string();
            }
        }
    }
    zone.strip_prefix("posix/").map(str::to_string).unwrap_or(zone)
}

/// Whether this place asks before any count (the time zone, else the locale's region; fr-CA too).
fn opt_in_region() -> bool {
    let zone = zone_name();
    if !zone.is_empty() && OPT_IN_TIME_ZONES.contains(&zone.as_str()) {
        return true;
    }
    // The OS's own region setting (Windows' home location, macOS' region), as the C++ and Swift launchers read.
    if let Some(r) = crate::platform::region_code() {
        if OPT_IN_COUNTRIES.contains(&r.to_ascii_uppercase().as_str()) {
            return true;
        }
    }
    let loc = ["LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .filter_map(|n| std::env::var(n).ok())
        .find(|v| !v.is_empty() && v != "C" && v != "POSIX" && !v.starts_with("C."));
    let Some(loc) = loc else { return false };
    let b = loc.as_bytes();
    let (mut lang, mut region) = (String::new(), String::new());
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1].is_ascii_alphabetic() {
        lang = loc[..2].to_ascii_lowercase();
        if b.len() >= 5 && (b[2] == b'_' || b[2] == b'-') && b[3].is_ascii_alphabetic() && b[4].is_ascii_alphabetic() {
            region = loc[3..5].to_ascii_uppercase();
        }
    }
    if !region.is_empty() && OPT_IN_COUNTRIES.contains(&region.as_str()) {
        return true;
    }
    lang == "fr" && region == "CA"
}

fn counts_state() -> Counts {
    // Nothing is counted for a person with their own server, and what waits isn't sent.
    if crate::server::chosen().is_some() {
        return Counts::Off;
    }
    let d = s().data.join("telemetry");
    match fs::metadata(d.join("counts-off")) {
        Ok(_) => return Counts::Off,
        Err(e) if e.kind() != std::io::ErrorKind::NotFound && e.raw_os_error() != Some(20) => return Counts::Unsure,
        _ => {}
    }
    if let Err(e) = fs::metadata(d.join("counts-allowed")) {
        if e.kind() != std::io::ErrorKind::NotFound && e.raw_os_error() != Some(20) {
            return Counts::Unsure;
        }
    }
    let mut state = Counts::On;
    let mut granted = false;
    match read_small(&s().data.join("preferences.json")) {
        Ok(None) => {}
        Err(()) => state = Counts::Unsure,
        Ok(Some(text)) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(prefs)) => {
                let flag = prefs.get("anonymousCountsEnabled").filter(|v| v.is_boolean()).or_else(|| prefs.get("telemetryEnabled"));
                if flag == Some(&Value::Bool(false)) {
                    state = Counts::Off;
                }
                if let Some(Value::String(o)) = prefs.get("telemetryOptIn") {
                    if o != "granted" {
                        state = Counts::Off;
                    }
                    granted = o == "granted";
                }
            }
            _ => state = Counts::Unsure,
        },
    }
    if state == Counts::On && !granted && opt_in_region() { Counts::Hold } else { state }
}

/// The counts generation now (None while it can't be read): <data>/telemetry/anonymous-counts-consent's gen,
/// "" with no file.
fn counts_gen() -> Option<String> {
    match read_small(&s().data.join("telemetry/anonymous-counts-consent")) {
        Ok(None) => Some(String::new()),
        Err(()) => None,
        Ok(Some(text)) => {
            let mut out = [0 as c_char; GEN_TAG_MAX + 1];
            let ok = unsafe { ss_gen_parse(text.as_ptr() as *const c_char, text.len(), out.as_mut_ptr()) } != 0;
            ok.then(|| borrowed(out.as_ptr()))
        }
    }
}

fn stage_gen() -> String {
    if !noted(counts_state()) {
        return GEN_UNKNOWN.into();
    }
    for _ in 0..4 {
        if let Some(g) = counts_gen() {
            return g;
        }
        util::sleep_ms(50);
    }
    GEN_UNKNOWN.into()
}

// ---- the install id (setup_report.h's rules, shared with the app's install-identity.ts) ----

enum Id {
    Found(String),
    Missing,
    Unknown,
    Damaged,
}

fn settled(path: &Path) -> Id {
    match fs::metadata(path).and_then(|m| m.modified()) {
        Ok(t) => {
            let age = std::time::SystemTime::now().duration_since(t).map(|d| d.as_millis() as i64).unwrap_or(0);
            if age >= ID_SETTLE_MS { Id::Damaged } else { Id::Unknown }
        }
        Err(_) => Id::Unknown,
    }
}

fn read_install_id(path: &Path) -> Id {
    match read_small(path) {
        Ok(None) => Id::Missing,
        Err(()) => Id::Unknown,
        Ok(Some(t)) => {
            let t = t.trim_end_matches(['\n', '\r', ' ', '\t']);
            if t.len() == 36 && is_install_id(t) { Id::Found(t.to_string()) } else { settled(path) }
        }
    }
}

fn read_legacy_id(path: &Path) -> Id {
    match read_small(path) {
        Ok(None) => Id::Missing,
        Err(()) => Id::Unknown,
        Ok(Some(t)) => match serde_json::from_str::<Value>(&t) {
            Err(_) => settled(path),
            Ok(v) => match v.get("installId").and_then(|i| i.as_str()) {
                Some(id) if is_install_id(id) => Id::Found(id.to_string()),
                _ => Id::Missing,
            },
        },
    }
}

/// Publishes `body` at `path` only if nothing is there: 1 made, 0 already there, -1 failed.
fn publish(path: &Path, body: &str) -> i32 {
    use std::io::Write;
    let tmp = PathBuf::from(format!("{}.{}.{}.tmp", path.display(), std::process::id(), uuid()));
    let mut rc = -1;
    if let Ok(mut f) = fs::OpenOptions::new().write(true).create_new(true).open(&tmp) {
        if f.write_all(body.as_bytes()).is_ok() && f.sync_all().is_ok() {
            rc = 0;
        }
    }
    if rc == 0 {
        rc = match fs::hard_link(&tmp, path) {
            Ok(()) => 1,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => 0,
            Err(_) => match fs::OpenOptions::new().write(true).create_new(true).open(path) {
                Ok(mut f) => {
                    let ok = f.write_all(body.as_bytes()).is_ok();
                    let _ = f.sync_all();
                    if ok { 1 } else { -1 }
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => 0,
                Err(_) => -1,
            },
        };
    }
    let _ = fs::remove_file(&tmp);
    rc
}

fn install_id() -> Option<String> {
    let folder = s().data.join("telemetry");
    let path = folder.join("install-id");
    let legacy_path = folder.join("anonymous-counts.json");
    let mut out = None;
    'resolve: {
        let found = read_install_id(&path);
        let damaged = matches!(found, Id::Damaged);
        match found {
            Id::Found(id) => {
                out = Some(id);
                break 'resolve;
            }
            Id::Unknown => break 'resolve,
            _ => {}
        }
        let legacy = read_legacy_id(&legacy_path);
        if matches!(legacy, Id::Unknown) {
            break 'resolve;
        }
        if damaged {
            match read_install_id(&path) {
                Id::Found(id) => {
                    out = Some(id);
                    break 'resolve;
                }
                Id::Damaged => {
                    let aside = PathBuf::from(format!("{}.damaged-{}", path.display(), util::wall_ms()));
                    if fs::rename(&path, aside).is_err() {
                        break 'resolve;
                    }
                    log!("counts: install id file held no id; moved aside");
                }
                _ => break 'resolve,
            }
        }
        let _ = fs::create_dir_all(&folder);
        let carried = matches!(legacy, Id::Found(_));
        let id = match legacy {
            Id::Found(id) => id,
            _ => uuid(),
        };
        match publish(&path, &format!("{id}\n")) {
            1 => {
                log!("counts: install id {}", if carried { "carried over" } else if damaged { "replaced" } else { "made" });
                out = Some(id);
            }
            0 => {
                if let Id::Found(id) = read_install_id(&path) {
                    out = Some(id);
                }
            }
            _ => {}
        }
    }
    if let Some(id) = &out {
        if matches!(read_small(&legacy_path), Ok(None)) {
            publish(&legacy_path, &format!("{{\"installId\":\"{id}\",\"recorded\":{{}},\"lastActiveDay\":null,\"queue\":[]}}"));
        }
    }
    out
}

fn claim_attempt(id: Option<&str>) -> u32 {
    let Some(id) = id.filter(|i| is_install_id(i)) else { return 0 };
    let folder = s().data.join("telemetry/setup-attempts").join(id);
    if fs::create_dir_all(&folder).is_err() {
        return 0;
    }
    for n in 1..=ATTEMPTS_MAX {
        match fs::OpenOptions::new().write(true).create_new(true).open(folder.join(n.to_string())) {
            Ok(_) => return n,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return 0,
        }
    }
    ATTEMPTS_MAX
}

// ---- the queue ----

fn queue_file() -> PathBuf {
    s().root.join("setup-counts.jsonl")
}
fn stage_file(stage: usize) -> PathBuf {
    s().root.join(format!("setup-{}.json", STAGE_NAMES[stage]))
}

struct QueueLock<'a> {
    _guard: std::sync::MutexGuard<'a, ()>,
    _file: Option<fs::File>,
}
fn queue_lock() -> QueueLock<'static> {
    let guard = s().queue.lock().unwrap_or_else(|e| e.into_inner());
    let file = fs::OpenOptions::new().create(true).truncate(false).read(true).write(true).open(s().root.join("setup-counts.lock")).ok();
    if let Some(f) = &file {
        let _ = f.lock();
    }
    QueueLock { _guard: guard, _file: file }
}

/// Durable write; empty text removes the file.
fn write_durable(path: &Path, text: &str) -> bool {
    if text.is_empty() {
        let ok = match fs::remove_file(path) {
            Ok(()) => true,
            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        };
        if let Some(d) = path.parent() {
            util::fsync_dir(d);
        }
        return ok;
    }
    util::durable_write(path, text.as_bytes()).is_ok()
}

fn log_dropped(dropped: i32, stale: i32) {
    if stale > 0 {
        log!("counts: left out {stale} setup event(s) counted before anonymous counts were last turned off");
    }
    if dropped > stale {
        log!("counts: left out {} queued setup event(s) the worker would not take (too old, unreadable, or past the queue's size)", dropped - stale);
    }
}

fn compact(text: &str, add: Option<&str>, add_gen: Option<&str>, gen_now: Option<&str>) -> (String, i32, i32) {
    let t = cstr(text);
    let a = add.map(cstr);
    let ag = add_gen.map(cstr);
    let g = gen_now.map(cstr);
    let (mut dropped, mut stale) = (0, 0);
    let out = unsafe {
        ss_compact(
            t.as_ptr(),
            a.as_ref().map(|c| c.as_ptr()).unwrap_or(std::ptr::null()),
            ag.as_ref().map(|c| c.as_ptr()).unwrap_or(std::ptr::null()),
            util::wall_ms(),
            g.as_ref().map(|c| c.as_ptr()).unwrap_or(std::ptr::null()),
            &mut dropped,
            &mut stale,
        )
    };
    (take(out), dropped, stale)
}

fn queue_add_locked(line: &str, gen: &str) {
    let queue = queue_file();
    let text = fs::read_to_string(&queue).unwrap_or_default();
    let now_gen = counts_gen();
    let (next, dropped, stale) = compact(&text, Some(line), Some(gen), now_gen.as_deref());
    if next != text && !write_durable(&queue, &next) {
        log!("counts: could not save a setup event");
    }
    log_dropped(dropped, stale);
}

fn count_line(event_id: &str, stage: &str, outcome: &str, step: Option<&str>, cause: Option<&str>, ms: i64, startup: Option<&Startup>, attempt: u32, file_error: Option<(&str, i32)>) -> String {
    let seconds = if ms < 0 { 0 } else { ((ms + 500) / 1000).min(7 * 24 * 3600) };
    let step = step.filter(|st| !(stage == "start" && *st == "other"));
    let (wire, numbered) = if attempt > 0 { (format!(",\"attempt\":{attempt}"), format!(" (attempt {attempt})")) } else { (String::new(), String::new()) };
    let fields = startup
        .map(|st| format!(",\"startup\":{{\"appRelease\":\"{}\",\"engineVersion\":\"{}\",\"termination\":\"{}\",\"phase\":\"{}\"}}", st.app_release, st.engine_version, st.termination, st.phase))
        .unwrap_or_default();
    let stuck = startup.filter(|st| outcome == "failed" && st.termination == "timeout").and_then(|st| st.stuck.as_ref()).map(|s| format!(",\"stuck\":{}", s.json())).unwrap_or_default();
    let file = file_error.map(|(at, code)| format!(",\"fileError\":{{\"at\":\"{at}\",\"code\":{code}}}")).unwrap_or_default();
    let line = format!(
        "{{\"eventId\":\"{event_id}\",\"occurredAtMs\":{},\"event\":{{\"type\":\"setup_outcome\",\"stage\":\"{stage}\",\"outcome\":\"{outcome}\"{}{},\"seconds\":{seconds}{wire}{fields}{stuck}{file}}}}}\n",
        util::wall_ms(),
        step.map(|s| format!(",\"step\":\"{s}\"")).unwrap_or_default(),
        cause.map(|c| format!(",\"cause\":\"{c}\"")).unwrap_or_default(),
    );
    log!(
        "counts: setup {stage} {outcome}{}{}{} after {seconds}s{numbered}",
        step.map(|s| format!(" at {s}")).unwrap_or_default(),
        cause.map(|c| format!(" {c}")).unwrap_or_default(),
        file_error.map(|(at, code)| format!(" ({at}, os error {code})")).unwrap_or_default()
    );
    line
}

fn save_stage(stage: usize, st: &StageState, pending: Option<&str>) {
    let quoted = pending.map(|p| take(unsafe { ss_json_string(cstr(p).as_ptr()) }));
    let body = format!(
        "{{\"step\":\"{}\",\"startedAtMs\":{},\"atMs\":{},\"pid\":{},\"eventId\":\"{}\",\"gen\":\"{}\"{}}}\n",
        st.step,
        st.started_ms,
        util::wall_ms(),
        std::process::id(),
        st.event_id,
        st.gen,
        quoted.map(|q| format!(",\"pending\":{q}")).unwrap_or_default()
    );
    write_durable(&stage_file(stage), &body);
}

/// A setup stage begins (install: also queues install:started with this install's attempt number).
pub fn begin(stage: Stage, step: &str) {
    {
        let mut stages = s().stages.lock().unwrap_or_else(|e| e.into_inner());
        let i = stage as usize;
        if stages[i].active {
            return;
        }
        *FILE_ERROR.lock().unwrap_or_else(|e| e.into_inner()) = None;
        let st = StageState { active: true, step: step_name(step), started_ms: util::wall_ms(), event_id: uuid(), gen: stage_gen() };
        if stage != Stage::Install {
            save_stage(i, &st, None);
        } else {
            let state = counts_state();
            let mut line = None;
            if noted(state) {
                let id = install_id();
                let attempt = claim_attempt(id.as_deref());
                line = Some(count_line(&uuid(), "install", "started", None, None, 0, None, attempt, None));
            }
            let _l = queue_lock();
            if let Some(line) = &line {
                save_stage(i, &st, Some(line));
                queue_add_locked(line, &st.gen);
            }
            save_stage(i, &st, None);
        }
        stages[i] = st;
    }
    flush_later();
}

/// The step the install (or hydrate) is at now.
pub fn step(step: &str) {
    let mut stages = s().stages.lock().unwrap_or_else(|e| e.into_inner());
    let i = if stages[Stage::Hydrate as usize].active { 1 } else if stages[0].active { 0 } else { return };
    let name = step_name(step);
    if stages[i].step != name {
        *FILE_ERROR.lock().unwrap_or_else(|e| e.into_inner()) = None;
        stages[i].step = name;
        save_stage(i, &stages[i], None);
    }
}

pub fn active(stage: Stage) -> bool {
    s().stages.lock().unwrap_or_else(|e| e.into_inner())[stage as usize].active
}

/// A stage ends: done, failed (with the failure, for its cause), abandoned, or None (not counted).
pub fn end(stage: Stage, outcome: Option<&str>, failure: Option<&str>) {
    {
        let mut stages = s().stages.lock().unwrap_or_else(|e| e.into_inner());
        let i = stage as usize;
        if !stages[i].active {
            return;
        }
        stages[i].active = false;
        let st = stages[i].clone();
        let failed = outcome == Some("failed");
        let mut line = None;
        if let Some(outcome) = outcome {
            if noted(counts_state()) {
                let startup = s().startup.lock().unwrap_or_else(|e| e.into_inner()).clone();
                let with_startup = (stage == Stage::Install && failed) || (stage == Stage::Start && outcome != "done");
                let default_startup = Startup { app_release: "none".into(), engine_version: "none".into(), termination: "none".into(), phase: "not-started".into(), stuck: None };
                let su = if with_startup { Some(startup.unwrap_or(default_startup)) } else { None };
                let step = if outcome != "done" || stage == Stage::Start { Some(st.step.as_str()) } else { None };
                let cause = failure.map(failure_cause);
                let refused = if stage == Stage::Install && failed { *FILE_ERROR.lock().unwrap_or_else(|e| e.into_inner()) } else { None };
                line = Some(count_line(&st.event_id, STAGE_NAMES[i], outcome, step, cause.as_deref(), util::wall_ms() - st.started_ms, su.as_ref(), 0, refused));
            }
        }
        let _l = queue_lock();
        if let Some(line) = &line {
            queue_add_locked(line, &st.gen);
        }
        write_durable(&stage_file(i), "");
    }
    flush_later();
}

// ---- a start (setup_report.h SetupStartup) ----

/// A start begins: what it runs (the published release when it is one, else "other"), and the engine.
pub fn startup_begin(app_release: Option<&str>, engine_version: &str) {
    let rev = |r: Option<&str>, app: bool| -> String {
        match r {
            Some(r) if ((app && (r.len() == 40 || r.len() == 64)) || (!app && r.len() == 12)) && r.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) => r[..12].to_string(),
            _ => "other".into(),
        }
    };
    *s().startup.lock().unwrap_or_else(|e| e.into_inner()) = Some(Startup {
        app_release: rev(app_release, true),
        engine_version: rev(Some(engine_version), false),
        termination: "other".into(),
        phase: "launching".into(),
        stuck: None,
    });
}

/// The start moved on: spawned, host-connected, window-painted; or how it ended.
pub fn startup_phase(phase: &str) {
    if let Some(st) = s().startup.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        match phase {
            "spawned" => st.phase = "spawned".into(),
            "window-painted" => st.phase = "window-painted".into(),
            "host-connected" if st.phase == "spawned" || st.phase == "launching" => st.phase = "host-connected".into(),
            _ => {}
        }
    }
}
pub fn startup_termination(termination: &str) {
    if let Some(st) = s().startup.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        st.termination = termination.into();
    }
}

/// The start ran out of time: what it was doing, and how long closing it took.
pub fn startup_stuck(stuck: crate::stuck::Stuck) {
    log!("supervisor: at the ready timeout: {}", stuck.json());
    if let Some(st) = s().startup.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        st.stuck = Some(stuck);
    }
}

fn start_ready_file() -> PathBuf {
    s().root.join("start-ready")
}
/// "<commit> <engine>": what a start ran, to tell an ordinary start from the first after an update.
pub fn start_version(commit: &str, engine: &str) -> String {
    format!("{} {}", &commit[..commit.len().min(80)], &engine[..engine.len().min(40)])
}

pub fn start_begin(version: &str) {
    if !noted(counts_state()) {
        return;
    }
    let ready = fs::read_to_string(start_ready_file()).ok();
    let kind = ready.as_deref().map(|r| borrowed(unsafe { ss_start_kind(cstr(r).as_ptr(), cstr(version).as_ptr()) })).unwrap_or_default();
    begin(Stage::Start, &kind);
}

pub fn start_ready(version: &str) {
    let after_update = {
        let st = s().stages.lock().unwrap_or_else(|e| e.into_inner());
        st[2].active && st[2].step == "after_update"
    };
    let ready = fs::read_to_string(start_ready_file()).ok();
    let kind = ready.as_deref().map(|r| borrowed(unsafe { ss_start_kind(cstr(r).as_ptr(), cstr(version).as_ptr()) }));
    if kind.as_deref() != Some("ordinary") && util::durable_write(&start_ready_file(), format!("{version}\n").as_bytes()).is_err() {
        log!("counts: could not save which version reached ready");
    }
    end(Stage::Start, if after_update { Some("done") } else { None }, None);
}

/// A start that didn't reach ready: a relaunch or a plain quit isn't counted, a shutdown is abandoned, the rest
/// failed.
pub fn start_unready(relaunch_or_plain_quit: bool, shutdown: bool, reason: &str) {
    if relaunch_or_plain_quit {
        end(Stage::Start, None, None);
    } else if shutdown {
        end(Stage::Start, Some("abandoned"), None);
    } else {
        end(Stage::Start, Some("failed"), Some(if reason.is_empty() { "other" } else { reason }));
    }
}

/// <git dir>/stella-returned-from.json after going back from `commit`: how its last start ended.
pub fn returned_from_note(commit: &str) -> String {
    let st = s().startup.lock().unwrap_or_else(|e| e.into_inner()).clone();
    match st {
        Some(st) => format!("{{\"commit\":\"{commit}\",\"termination\":\"{}\",\"exact\":\"{}\",\"phase\":\"{}\",\"engine\":\"{}\"}}\n", known_termination(&st.termination), st.termination, st.phase, st.engine_version),
        None => format!("{{\"commit\":\"{commit}\",\"termination\":\"none\",\"phase\":\"not-started\",\"engine\":\"none\"}}\n"),
    }
}

/// At launch: stages an earlier launcher left open (it stopped mid-way) are counted abandoned.
pub fn note_abandoned() {
    let state = counts_state();
    let queue = queue_file();
    {
        let _l = queue_lock();
        for i in 0..3 {
            let file = stage_file(i);
            let Ok(text) = fs::read_to_string(&file) else { continue };
            if let (Ok(json), true) = (serde_json::from_str::<Value>(&text), noted(state)) {
                let gen = match json.get("gen") {
                    None => String::new(),
                    Some(Value::String(g)) if g.len() <= GEN_TAG_MAX && !g.contains(['\t', '\r', '\n']) => g.clone(),
                    Some(_) => GEN_UNKNOWN.into(),
                };
                match counts_gen() {
                    Some(now) if now != gen => {
                        log!("counts: setup {} started before anonymous counts were last turned off; not counted", STAGE_NAMES[i]);
                    }
                    _ => {
                        if let Some(p) = json.get("pending").and_then(|p| p.as_str()) {
                            queue_add_locked(p, &gen);
                        }
                        let queued = fs::read_to_string(&queue).unwrap_or_default();
                        let ended = json.get("eventId").and_then(|e| e.as_str()).filter(|e| is_install_id(e)).map(str::to_string).unwrap_or_else(uuid);
                        if unsafe { ss_has(cstr(&queued).as_ptr(), cstr(&ended).as_ptr()) } != 0 {
                            log!("counts: setup {} had ended before the launcher stopped; its count waits", STAGE_NAMES[i]);
                        } else {
                            let num = |k: &str| json.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
                            let step = step_name(json.get("step").and_then(|v| v.as_str()).unwrap_or(""));
                            let line = count_line(&ended, STAGE_NAMES[i], "abandoned", Some(&step), None, (num("atMs") - num("startedAtMs")) as i64, None, 0, None);
                            queue_add_locked(&line, &gen);
                        }
                    }
                }
            }
            write_durable(&file, "");
        }
    }
    flush_later();
}

// ---- sending ----

fn post(endpoint: &str, payload: &str) -> (i32, String, i64) {
    let queue = queue_file();
    let batch = PathBuf::from(format!("{}.batch", queue.display()));
    let answer = PathBuf::from(format!("{}.answer", queue.display()));
    let headers = PathBuf::from(format!("{}.answer-headers", queue.display()));
    let mut status = 0;
    let mut body = String::new();
    let mut retry_after = 0i64;
    if util::durable_write(&batch, payload.as_bytes()).is_ok() {
        let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
        let mut cmd = std::process::Command::new(curl);
        cmd.args(["-sS", "-o"]).arg(&answer).arg("-D").arg(&headers).args(["-w", "%{http_code}", "--max-time", "10", "-X", "POST", "-H", "Content-Type: application/json", "--data-binary"]).arg(format!("@{}", batch.display())).arg(endpoint);
        cmd.stdin(std::process::Stdio::null());
        crate::platform::hide_window(&mut cmd);
        if let Ok(o) = cmd.output() {
            status = String::from_utf8_lossy(&o.stdout).trim().parse().unwrap_or(0);
            body = fs::read_to_string(&answer).unwrap_or_default();
            // Retry-After in seconds (the worker sends no dates).
            for line in fs::read_to_string(&headers).unwrap_or_default().lines() {
                if let Some((k, v)) = line.split_once(':') {
                    if k.trim().eq_ignore_ascii_case("retry-after") {
                        if let Ok(secs) = v.trim().parse::<i64>() {
                            retry_after = secs.max(0) * 1000;
                        }
                    }
                }
            }
        }
    }
    for f in [&batch, &answer, &headers] {
        let _ = fs::remove_file(f);
    }
    (status, body, retry_after)
}

fn platform_name() -> &'static str {
    if cfg!(windows) { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" }
}

/// One send: Some(0) go again now, Some(ms) try again after, None nothing to send until something is added.
fn round() -> Option<i64> {
    let _send = s().send.lock().unwrap_or_else(|e| e.into_inner());
    unsafe { ss_seed((util::wall_ms() as u32) ^ std::process::id()) };
    let cfg = crate::config::get();
    let internal = std::env::var("STELLA_COUNTS_INTERNAL").map(|v| v == "1").unwrap_or(false)
        || crate::platform::home_dir().map(|h| h.join(".stella-internal").exists()).unwrap_or(false);
    let production = cfg.published && cfg.version != 0 && !s().isolated && !internal;
    let queue = queue_file();
    let state = counts_state();
    let (gen, events, ids, count) = {
        let _l = queue_lock();
        let text = fs::read_to_string(&queue).ok();
        if state == Counts::Off {
            if text.is_some() {
                write_durable(&queue, "");
                log!("counts: anonymous counts are off; removed the waiting setup events");
            }
            return None;
        }
        let gen = counts_gen();
        let (kept, dropped, stale) = compact(text.as_deref().unwrap_or(""), None, None, gen.as_deref());
        if dropped > 0 {
            write_durable(&queue, &kept);
            log_dropped(dropped, stale);
        }
        if kept.is_empty() || state != Counts::On || gen.is_none() {
            if !kept.is_empty() && state == Counts::Hold && gen.is_some() {
                log!("counts: held until the user's yes is on record (this place asks first); setup events wait");
            } else if !kept.is_empty() {
                log!("counts: can't read whether anonymous counts are on{}; setup events wait", if gen.is_some() { "" } else { " (or since when)" });
            }
            return if kept.is_empty() { None } else { Some(unsafe { ss_backoff(0) }) };
        }
        let gen = gen.unwrap();
        let mut ids = vec![0 as c_char; MAX_EVENTS * 37];
        let mut events: *mut c_char = std::ptr::null_mut();
        let count = unsafe { ss_pick(cstr(&kept).as_ptr(), cstr(&gen).as_ptr(), ids.as_mut_ptr(), &mut events) };
        (gen, take(events), ids, count)
    };
    if count == 0 {
        return None;
    }
    let id = install_id();
    let Some(id) = id.filter(|_| counts_state() == Counts::On && counts_gen().as_deref() == Some(gen.as_str())) else {
        return Some(unsafe { ss_backoff(0) });
    };
    let payload = format!(
        "{{\"schemaVersion\":1,\"environment\":\"{}\",\"installId\":\"{id}\",\"release\":\"0.0.0+l{}\",\"platform\":\"{}\",\"events\":[{events}]}}",
        if production { "production" } else { "development" },
        cfg.version,
        platform_name()
    );
    let endpoint = std::env::var("STELLA_ANONYMOUS_COUNTS_ENDPOINT").ok().filter(|e| !e.is_empty()).unwrap_or_else(|| {
        if production { "https://stella-v2-telemetry.fromyou.workers.dev/v1/counts".into() } else { "https://stella-v2-telemetry-dev.fromyou.workers.dev/v1/counts".into() }
    });
    let (status, answer, retry_after) = post(&endpoint, &payload);
    let mut remove = vec![0 as c_char; MAX_EVENTS * 37];
    let (mut removed, mut deferred) = (0, 0);
    let verdict = unsafe { ss_answer(status, cstr(&answer).as_ptr(), ids.as_ptr(), count, remove.as_mut_ptr(), &mut removed, &mut deferred) };
    if removed > 0 {
        let _l = queue_lock();
        let text = fs::read_to_string(&queue).unwrap_or_default();
        let kept = take(unsafe { ss_without(cstr(&text).as_ptr(), remove.as_ptr(), removed) });
        write_durable(&queue, &kept);
    }
    let next = unsafe { ss_after(verdict, count, removed, retry_after) };
    log!(
        "counts: {count} setup event(s) to {endpoint}: HTTP {status}; {removed} done{}, next try {}{}s",
        if deferred > 0 { ", some deferred" } else { "" },
        if next == 0 { "now " } else { "in " },
        if next > 0 { (next + 500) / 1000 } else { 0 }
    );
    Some(next)
}

/// Sends what's queued now, a few rounds at most (before the launcher exits).
pub fn flush() {
    for _ in 0..8 {
        if round() != Some(0) {
            break;
        }
    }
}

/// Wakes (or starts) the sender thread, which keeps retrying while the launcher runs.
pub fn flush_later() {
    let (m, cv) = &s().kick;
    let mut g = m.lock().unwrap_or_else(|e| e.into_inner());
    if !g.0 {
        g.0 = true;
        std::thread::spawn(|| loop {
            let next = round();
            let (m, cv) = &s().kick;
            let mut g = m.lock().unwrap_or_else(|e| e.into_inner());
            if next != Some(0) {
                let until = next.map(|ms| std::time::Instant::now() + std::time::Duration::from_millis(ms as u64));
                while !g.1 {
                    match until {
                        Some(t) => {
                            let now = std::time::Instant::now();
                            if now >= t {
                                break;
                            }
                            g = cv.wait_timeout(g, t - now).unwrap_or_else(|e| e.into_inner()).0;
                        }
                        None => g = cv.wait(g).unwrap_or_else(|e| e.into_inner()),
                    }
                }
            }
            g.1 = false;
        });
    }
    g.1 = true;
    cv.notify_one();
}