use std::collections::HashMap;
use std::sync::Mutex;

use rune::{AppSpec, CloseResponse, Cx, El, Spring, Tx, Waker, WindowOptions, WindowSpec, col};
use serde_json::json;

use crate::engine::{self, Applied, Engine, WinCmd, window_event};
use crate::input::InputState;
use crate::metrics::{METRICS, epoch_ms};
use crate::props::{Kind, Props};
use crate::protocol::{Msg, Op};
use crate::view::build;

#[derive(Default)]
pub struct Win {
    pub node: u32,
    pub main: bool,
    pub inputs: HashMap<u32, InputState>,
    pub rune_fields: crate::rune_page::Fields,
    pub pdfs: HashMap<u32, crate::pdf_view::Slot>,
    /// Whether a screen reader is on while a PDF is open: its lines are then in the accessibility tree.
    pub spoken: bool,
    /// What `Tx::watch_uncover` was last told.
    pub watching: bool,
    pub bg: Option<rune::Color>,
}

pub static WAKERS: Mutex<Vec<(u32, Waker)>> = Mutex::new(Vec::new());
pub static OUTBOX: Mutex<Vec<serde_json::Value>> = Mutex::new(Vec::new());

pub fn wake_all() {
    let wakers: Vec<Waker> = WAKERS.lock().unwrap_or_else(|e| e.into_inner()).iter().map(|(_, w)| w.clone()).collect();
    for w in wakers {
        w();
    }
}

fn wake_one() {
    let waker = WAKERS.lock().unwrap_or_else(|e| e.into_inner()).first().map(|(_, w)| w.clone());
    if let Some(w) = waker {
        w();
    }
}

pub fn send_any_thread(v: serde_json::Value) {
    OUTBOX.lock().unwrap_or_else(|e| e.into_inner()).push(v);
    wake_one();
    crate::pump::note_waiting();
}

fn bg(eng: &Engine, node: u32) -> rune::Color {
    eng.tree
        .get(node)
        .and_then(|n| n.props.bg.or(n.props.fill))
        .map(|c| c.0)
        .unwrap_or_else(|| rune::color::hex("#0b0b0d").unwrap_or(rune::Color::TRANSPARENT))
}

pub fn view(s: &Win, cx: &mut Cx<Win>) -> El {
    let dark = cx.system_dark();
    let reduced = cx.system_reduced_motion();
    match crate::motion::pref() {
        crate::motion::Pref::On => cx.reduced_motion(true),
        crate::motion::Pref::Off => cx.reduced_motion(false),
        crate::motion::Pref::System => {}
    }
    let accent = cx.accent();
    let a11y = A11y { reduce_transparency: cx.system_reduced_transparency(), increase_contrast: cx.system_increased_contrast(), forced_colors: cx.system_contrast().is_some() };
    let maximized = cx.is_maximized();
    let full = cx.is_full_screen();
    let node = s.node;
    #[cfg(feature = "webview")]
    crate::webview::begin_build(node);
    let root = engine::read(|eng| {
        let mut root = col().key("stella-root").w_full().h_full().fill(s.bg.unwrap_or_else(|| bg(eng, node)));
        if let Some(n) = eng.tree.get(node).filter(|_| node != 0) {
            if let Some(k) = n.props.zoom {
                cx.zoom(k);
            }
            if let Some(h) = n.props.titlebar {
                let mut t = titlebar(h, n.props.titlebar_controls);
                if let Some([x, y]) = n.props.traffic_lights {
                    t = t.traffic_lights(x, y);
                }
                cx.set_titlebar(t);
            }
            let p = &*n.props;
            let mut inner = Props { fill: None, bg: None, ..p.clone() };
            inner.w = None;
            inner.h = None;
            inner.id = None;
            root = crate::style::paint(root, &inner);
            root = crate::view::children(s, eng, node, n, root);
            for l in eng.tree.lifted_in(node) {
                #[cfg(feature = "webview")]
                let mut layer = if !eng.tree.web_above.is_empty() && !crate::webview::is_overlay(eng, l) { crate::view::build_over(s, eng, l, crate::view::Above::All) } else { build(s, eng, l) };
                #[cfg(not(feature = "webview"))]
                let mut layer = build(s, eng, l);
                if eng.tree.get(l).is_some_and(|n| n.props.dir.is_none()) {
                    match eng.tree.dir_of(l) {
                        Some("rtl") => layer = layer.dir(rune::Direction::Rtl),
                        Some("ltr") => layer = layer.dir(rune::Direction::Ltr),
                        _ => {}
                    }
                }
                #[cfg(feature = "webview")]
                let layer = crate::webview::overlay(layer, eng, l);
                root = root.child(layer);
            }
        }
        root
    });
    let root = match default_band(s, cx) {
        Some(band) => {
            let fill = s.bg.unwrap_or_else(|| engine::read(|eng| bg(eng, node)));
            col().key("stella-frame").w_full().h_full().fill(fill).child(rune::el().key("stella-band").w_full().h(band).window_drag()).child(root.grow(1.0).min_h(0.0))
        }
        None => root,
    };
    let root = match crate::swapfx::slot().filter(|_| s.main) {
        Some(slot) => root.child(slot),
        None => root,
    };
    let catching = crate::dormant_input::holding();
    CATCHER_BUILT.with_borrow_mut(|m| m.insert(node, catching));
    let root = if catching { root.child(crate::dormant_input::catcher()) } else { root };
    note_state(node, dark, reduced, maximized, full, accent, a11y);
    settle_rect(node, cx);
    let root = root.motion(rune::Spring::NONE);
    root.on_window_focus(move |s: &mut Win, focused: bool, _tx: &mut Tx| {
        if let Some(key) = os_key(s) {
            crate::js_host::note_attention(&key, true, focused);
        }
        let node = node_now(s);
        if node != 0 {
            engine::with(|e| e.windows.entry(node).or_default().focused = focused);
            window_event(node, if focused { "focus" } else { "blur" }, json!({}));
        }
    })
    .on_hover_change(move |s: &mut Win, hovered: bool, _tx: &mut Tx| {
        if let Some(key) = os_key(s) {
            crate::js_host::note_attention(&key, false, hovered);
        }
    })
    .on_layout(move |s: &mut Win, r: [f32; 4]| {
        if s.node == 0 {
            return;
        }
        let (w, h, changed, initial) = engine::with(|e| {
            let k = e.tree.get(s.node).and_then(|n| n.props.zoom).unwrap_or(1.0);
            let (w, h) = (r[2] * k, r[3] * k);
            let slot = e.windows.entry(s.node).or_default();
            let size = Some((w, h));
            let initial = !slot.size_reported;
            let changed = initial || slot.size != size;
            if changed && !initial {
                slot.resized_at = Some(std::time::Instant::now());
            }
            slot.size = size;
            slot.size_reported = true;
            (w, h, changed, initial)
        });
        if changed {
            window_event(s.node, "resize", if initial { json!({ "w": w, "h": h, "initial": true }) } else { json!({ "w": w, "h": h }) });
        }
    })
}

/// The OS window a window's state belongs to, which stays the same while a woken host's UI rebinds it to new nodes.
pub fn os_key(s: &Win) -> Option<String> {
    engine::read(|e| {
        let handle = if s.main { e.main_handle.as_ref() } else { e.windows.get(&e.window_now(s.node)).and_then(|w| w.handle.as_ref()) };
        handle.map(|h| h.key().to_owned())
    })
}

/// Rebuilds every window's view on this (the windows') thread.
pub fn repaint_all() {
    engine::with(|e| {
        for slot in e.windows.values_mut() {
            slot.dirty = true;
        }
    });
    wake_all();
}

/// Wakes the window whose OS window is `key`.
pub fn wake_os(key: &str) {
    let waker = engine::read(|e| {
        e.windows.values().find(|w| w.handle.as_ref().is_some_and(|h| h.key() == key)).and_then(|w| w.waker.clone()).or_else(|| e.main_handle.as_ref().filter(|h| h.key() == key).and_then(|_| e.main_waker.lock().unwrap_or_else(|x| x.into_inner()).clone()))
    });
    match waker {
        Some(w) => w(),
        None => wake_all(),
    }
}

thread_local! {
    static CATCHER_BUILT: std::cell::RefCell<HashMap<u32, bool>> = std::cell::RefCell::new(HashMap::new());
    static SEEN: std::cell::RefCell<HashMap<u32, (bool, bool, bool)>> = std::cell::RefCell::new(HashMap::new());
    static MINIMIZED: std::cell::RefCell<HashMap<u32, bool>> = std::cell::RefCell::new(HashMap::new());
    static MINIMIZE_ON_SHOW: std::cell::RefCell<HashMap<u32, ParkedMinimize>> = std::cell::RefCell::new(HashMap::new());
    static SHOWN_AT: std::cell::RefCell<HashMap<u32, std::time::Instant>> = std::cell::RefCell::new(HashMap::new());
    static CHORD_CACHE: std::cell::RefCell<HashMap<u32, (Vec<String>, crate::keys::Chords)>> = std::cell::RefCell::new(HashMap::new());
    #[cfg(all(feature = "webview", target_os = "windows"))]
    static FORWARD_POINTER: std::cell::RefCell<HashMap<u32, bool>> = std::cell::RefCell::new(HashMap::new());
    static SYSTEM_DARK: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    static SYSTEM_REDUCED_MOTION: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    static ACCENT_COLOR: std::cell::Cell<Option<rune::Color>> = const { std::cell::Cell::new(None) };
    static ACCENT: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
    static A11Y: std::cell::Cell<A11y> = const { std::cell::Cell::new(A11y { reduce_transparency: false, increase_contrast: false, forced_colors: false }) };
}

#[derive(Clone, Copy, PartialEq)]
struct A11y {
    reduce_transparency: bool,
    increase_contrast: bool,
    forced_colors: bool,
}

/// Gives Rune the desktop appearance its portal answered last run (`rune::last_appearance`), kept beside the launcher's
/// other launch state, and takes it as the appearance until the first window reports one, so an ask before any window
/// is up gets what the desktop last said rather than a default. Main thread, before the first window.
pub fn seed_appearance() {
    let file = crate::launcher_root().map(|root| root.join("appearance.json"));
    let last = file
        .as_ref()
        .and_then(|f| std::fs::read(f).ok())
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .map(|v| rune::Appearance { dark: v["dark"].as_bool(), reduced_motion: v["reducedMotion"].as_bool().unwrap_or(false) });
    if let Some(a) = last {
        SYSTEM_DARK.with(|d| d.set(a.dark));
        SYSTEM_REDUCED_MOTION.with(|r| r.set(Some(a.reduced_motion)));
    }
    if system_dark().is_some() {
        *BOOT_APPEARANCE.lock().unwrap_or_else(|e| e.into_inner()) = Some(appearance().to_string());
    }
    rune::last_appearance(last, move |a| {
        let Some(file) = &file else { return };
        let tmp = file.with_extension(format!("tmp{}", std::process::id()));
        let text = json!({ "dark": a.dark, "reducedMotion": a.reduced_motion }).to_string();
        if std::fs::write(&tmp, text).and_then(|_| std::fs::rename(&tmp, file)).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    });
}

/// What `appearance.get` answers right after `seed_appearance` (None while the appearance is unknown), for a host on the
/// engine's VM to read synchronously when it draws its launch frame instead of waiting for the engine loop to answer.
static BOOT_APPEARANCE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub fn boot_appearance() -> Option<serde_json::Value> {
    BOOT_APPEARANCE.lock().unwrap_or_else(|e| e.into_inner()).as_deref().and_then(|s| serde_json::from_str(s).ok())
}

pub fn system_dark() -> Option<bool> {
    SYSTEM_DARK.with(|d| d.get())
}

pub fn reduced_motion() -> bool {
    crate::motion::reduced(SYSTEM_REDUCED_MOTION.with(|r| r.get()).unwrap_or(false))
}

pub fn appearance() -> serde_json::Value {
    let accent = ACCENT.with(|a| a.borrow().clone());
    let reduced = SYSTEM_REDUCED_MOTION.with(|r| r.get()).unwrap_or(false);
    let a = A11Y.with(|a| a.get());
    json!({
        "dark": system_dark().unwrap_or(false),
        "accentColor": (!accent.is_empty()).then_some(accent),
        "reducedMotion": reduced,
        "reduceTransparency": a.reduce_transparency,
        "increaseContrast": a.increase_contrast,
        "forcedColors": a.forced_colors,
    })
}

fn note_state(node: u32, dark: bool, reduced: bool, maximized: bool, full: bool, accent: rune::Color, a11y: A11y) {
    let accent_changed = if ACCENT_COLOR.with(|c| c.get()) != Some(accent) {
        ACCENT_COLOR.with(|c| c.set(Some(accent)));
        let hex = accent.hex();
        ACCENT.with(|a| {
            let changed = *a.borrow() != hex;
            if changed {
                *a.borrow_mut() = hex;
            }
            changed
        })
    } else {
        false
    };
    let reduced_changed = SYSTEM_REDUCED_MOTION.with(|r| r.replace(Some(reduced))) != Some(reduced);
    let a11y_changed = A11Y.with(|a| a.replace(a11y)) != a11y;
    if SYSTEM_DARK.with(|d| d.replace(Some(dark))) != Some(dark) || accent_changed || reduced_changed || a11y_changed {
        let mut ev = appearance();
        ev["t"] = json!("appearance");
        engine::send(ev);
    }
    note_boot_window_state();
    if node == 0 {
        return;
    }
    let prev = SEEN.with(|m| m.borrow_mut().insert(node, (dark, maximized, full)));
    if let Some((_, m0, f0)) = prev {
        if m0 != maximized {
            window_event(node, if maximized { "maximize" } else { "unmaximize" }, json!({}));
        }
        if f0 != full {
            window_event(node, if full { "enter-full-screen" } else { "leave-full-screen" }, json!({}));
        }
    }
}

pub fn on_key(s: &mut Win, ev: &rune::KeyEvent, tx: &mut Tx) -> bool {
    if crate::look_up::is_shortcut(ev) && (crate::look_up::show(s.node) || crate::look_up::show_field(s, tx)) {
        return true;
    }
    let node = s.node;
    CHORD_CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        let entry = cache.entry(node).or_default();
        let updated = engine::read(|e| {
            let keys = e.tree.get(node).map(|n| n.props.keys.as_slice()).unwrap_or(&[]);
            (keys != entry.0.as_slice()).then(|| keys.to_vec())
        });
        if let Some(keys) = updated {
            entry.1 = crate::keys::Chords::new(&keys);
            entry.0 = keys;
        }
        if entry.0.is_empty() {
            return false;
        }
        entry.1.take(node, ev, tx)
    })
}

fn close_request(s: &mut Win, _tx: &mut Tx) -> CloseResponse {
    if s.node == 0 {
        return CloseResponse::Close;
    }
    window_event(s.node, "close-requested", json!({}));
    CloseResponse::Defer
}

pub fn setup(s: &mut Win, waker: Waker) {
    crate::look_up::install();
    crate::text_services::install();
    let key = if s.main { 0 } else { s.node };
    {
        let mut wakers = WAKERS.lock().unwrap_or_else(|e| e.into_inner());
        wakers.retain(|(id, _)| *id != key);
        if s.main {
            wakers.insert(0, (0, waker.clone()));
        } else {
            wakers.push((key, waker.clone()));
        }
    }
    if s.main {
        let slot = engine::read(|e| e.main_waker.clone());
        *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(waker.clone());
        crate::media::init(std::sync::Arc::new(wake_all));
        waker();
    } else {
        engine::with(|e| e.windows.entry(s.node).or_default().waker = Some(waker.clone()));
        waker();
    }
}

fn intern_title(s: &str) -> (&'static str, bool) {
    if s == "Stella" {
        return ("Stella", true);
    }
    static INTERNED: Mutex<Vec<&'static str>> = Mutex::new(Vec::new());
    let mut pool = INTERNED.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(&existing) = pool.iter().find(|&&item| item == s) {
        return (existing, true);
    }
    if pool.len() < 128 {
        let leaked: &'static str = Box::leak(s.to_owned().into_boxed_str());
        pool.push(leaked);
        return (leaked, true);
    }
    ("Stella", false)
}

/// The node a native window shows now: a woken host generation rebinds windows to fresh nodes, and a focus or hover
/// change can arrive before the window's next frame catches `s.node` up (noted under the gone node, it stayed attended).
fn node_now(s: &Win) -> u32 {
    engine::read(|e| if s.main { e.main_node.unwrap_or(s.node) } else { e.window_now(s.node) })
}

fn forget_window_locals(node: u32) {
    SEEN.with(|m| m.borrow_mut().remove(&node));
    CATCHER_BUILT.with_borrow_mut(|m| m.remove(&node));
    MINIMIZED.with(|m| m.borrow_mut().remove(&node));
    MINIMIZE_ON_SHOW.with(|m| m.borrow_mut().remove(&node));
    SHOWN_AT.with(|m| m.borrow_mut().remove(&node));
    CHORD_CACHE.with(|m| m.borrow_mut().remove(&node));
    SELECTIONS.with(|m| m.borrow_mut().remove(&node));
    SETTLES.with(|m| m.borrow_mut().remove(&node));
    #[cfg(all(feature = "webview", target_os = "windows"))]
    FORWARD_POINTER.with(|m| m.borrow_mut().remove(&node));
}

fn cancel_pending_cmds(cmds: Vec<WinCmd>) {
    for WinCmd::Req(rid, _) in cmds {
        engine::reply(rid, Err("window closed".into()));
    }
}

fn size_of(p: &Props) -> (f32, f32) {
    let (dw, dh) = if is_background(p) { (1.0, 1.0) } else { (800.0, 600.0) };
    let w = match &p.w {
        Some(crate::props::Size::Pt(v)) => *v,
        _ => dw,
    };
    let h = match &p.h {
        Some(crate::props::Size::Pt(v)) => *v,
        _ => dh,
    };
    (w, h)
}

pub static MAIN_BOUND: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub static HOST_SPOKE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub static OPENS_ON_CONTENT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn unseen_run() -> bool {
    static UNSEEN: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *UNSEEN.get_or_init(|| cfg!(target_os = "macos") && std::env::var_os("RUNE_UNSEEN").is_some_and(|v| !v.is_empty() && v != "0"))
}

fn takes_no_clicks(p: &Props) -> bool {
    p.click_through || is_background(p) || unseen_run()
}

pub fn opens_inactive() -> bool {
    std::env::var_os("RUNE_OPEN_INACTIVE").is_some() || std::env::var_os("RUNE_UNSEEN").is_some() || quiet_relaunch().is_some()
}

static QUIET_SHOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

const QUIET_RELAUNCH_RECORD: &str = ".cache/update-relaunch-quiet.json";
const QUIET_RELAUNCH_RUN_RECORD: &str = "run/update-relaunch-quiet.json";
const QUIET_RELAUNCH_MAX_AGE_MS: u64 = 60_000;
const QUIET_RELAUNCH_SAME_LAUNCHER_MAX_AGE_MS: u64 = 30 * 60_000;

fn launcher_instance() -> Option<String> {
    if let Some(instance) = std::env::var("STELLA_LAUNCHER_INSTANCE").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        return Some(instance);
    }
    if !cfg!(windows) {
        return None;
    }
    let pipe = std::env::var("STELLA_LAUNCHER_PIPE").ok()?;
    let rest = &pipe[pipe.find("stella-launcher-")? + "stella-launcher-".len()..];
    let pid = &rest[..rest.find('-')?];
    (!pid.is_empty() && pid.bytes().all(|b| b.is_ascii_digit())).then(|| format!("pipe-{pid}"))
}

fn quiet_kind(shown: &str) -> Option<&'static str> {
    match shown {
        "minimized" => Some("minimized"),
        "behind" => Some("behind"),
        "hidden" => Some("hidden"),
        _ => None,
    }
}

/// A quiet relaunch record the host wrote before it restarted (`{shown, since, launcher, above?}`), if fresh.
fn quiet_record(saved: &serde_json::Value) -> Option<(&'static str, Option<u64>)> {
    let since = saved.get("since")?.as_u64()?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
    let age = now.abs_diff(since);
    if age > QUIET_RELAUNCH_MAX_AGE_MS {
        let same_launcher = saved.get("launcher").and_then(|v| v.as_str()).is_some_and(|saved| launcher_instance().as_deref() == Some(saved));
        if !same_launcher || age > QUIET_RELAUNCH_SAME_LAUNCHER_MAX_AGE_MS {
            return None;
        }
    }
    let above = saved.get("above").and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))).filter(|n| *n != 0);
    Some((quiet_kind(saved.get("shown")?.as_str()?)?, above))
}

/// How an unattended relaunch comes back: the launcher's `STELLA_LAUNCH_QUIET`, else the record the host
/// wrote in the launcher's data dir (`run/`, the same across app slots), else the one under `.cache`. Both
/// records are consumed; a record still gives the window to show behind (`above`) when the launcher named the
/// kind. Read once, at the start of `main`, which then drops the variable so nothing the engine starts inherits it.
fn quiet_launch() -> Option<(&'static str, Option<u64>)> {
    static QUIET: std::sync::OnceLock<Option<(&'static str, Option<u64>)>> = std::sync::OnceLock::new();
    *QUIET.get_or_init(|| {
        let from_env = std::env::var("STELLA_LAUNCH_QUIET").ok().and_then(|v| quiet_kind(v.trim()));
        let files = [
            std::env::var_os("STELLA_LAUNCHER_DATA_DIR").filter(|d| !d.is_empty()).map(|d| std::path::Path::new(&d).join(QUIET_RELAUNCH_RUN_RECORD)),
            Some(std::path::Path::new(&crate::rune_root()).join(QUIET_RELAUNCH_RECORD)),
        ];
        let mut record = None;
        for file in files.into_iter().flatten() {
            let Ok(text) = std::fs::read_to_string(&file) else { continue };
            let _ = std::fs::remove_file(&file);
            if record.is_none() {
                record = serde_json::from_str::<serde_json::Value>(&text).ok().as_ref().and_then(quiet_record);
            }
        }
        match (from_env, record) {
            (Some(kind), Some((_, above))) => Some((kind, above)),
            (Some(kind), None) => Some((kind, None)),
            (None, record) => record,
        }
    })
}

/// Reads the quiet relaunch intent and drops `STELLA_LAUNCH_QUIET` from the environment.
///
/// # Safety
/// Called from `main` before any other thread is started.
pub unsafe fn take_quiet_launch() {
    let _ = quiet_launch();
    unsafe { std::env::remove_var("STELLA_LAUNCH_QUIET") };
}

pub fn quiet_relaunch() -> Option<&'static str> {
    quiet_launch().map(|(kind, _)| kind)
}

/// The window of another app that was right above Stella's main window when the host asked for the relaunch
/// (an HWND on Windows, a window number on macOS): the quiet show goes just below it.
pub fn quiet_above() -> Option<u64> {
    quiet_launch().and_then(|(_, above)| above)
}

pub fn options(p: &Props) -> WindowOptions {
    let overlay = p.kind.as_deref() == Some("overlay");
    let background = is_background(p);
    let mut o = WindowOptions::default()
        .transparent(p.transparent || overlay || background)
        .borderless(p.frameless || overlay || background)
        .click_through(takes_no_clicks(p))
        .always_on_top(p.always_on_top || overlay)
        .visible(opens(p))
        .resizable(p.resizable.unwrap_or(true) && !background);
    o.logical_position = placed(p).map(|[x, y]| (f64::from(x), f64::from(y)));
    o.min_size = if background { Some((0.0, 0.0)) } else { p.min_size.map(|[w, h]| (w, h)) };
    o.max_size = p.max_size.map(|[w, h]| (w, h));
    o
}

fn is_background(p: &Props) -> bool {
    p.kind.as_deref() == Some("background")
}

/// Whether the window opens. A Linux background window doesn't: Wayland has no window that stays
/// out of the compositor's way, so its views run without one (`webview_wayland`). An unseen one
/// does, never on screen.
pub fn opens(p: &Props) -> bool {
    p.visible.unwrap_or(true) && !(cfg!(target_os = "linux") && is_background(p) && !unseen(p))
}

/// An `isolated` background window draws an app nobody sees (the draft preview reads its frames).
/// On macOS a window off every screen, or one AppKit reports occluded, gets no frames, so it sits
/// on screen unseen (`MacWindowOptions::unseen`) wherever the system puts it. On Linux it draws
/// offscreen (`LinuxWindowOptions::offscreen`): its surface never gets a buffer, so the
/// compositor never maps it.
pub fn unseen(p: &Props) -> bool {
    cfg!(any(target_os = "macos", target_os = "linux")) && is_background(p) && p.isolated
}

pub fn surfaceless(p: &Props) -> bool {
    !opens(p) || (cfg!(target_os = "linux") && unseen(p))
}

fn placed(p: &Props) -> Option<[i32; 2]> {
    p.position.filter(|_| !unseen(p))
}

fn background_window(app: rune::App<Win>, unseen: bool) -> rune::App<Win> {
    const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
    const STATIONARY: usize = 1 << 4;
    const IGNORES_CYCLE: usize = 1 << 6;
    const FULL_SCREEN_AUXILIARY: usize = 1 << 8;
    app.macos_window(
        rune::MacWindowOptions::default()
            .nonactivating_panel(true)
            .shadow(false)
            .accepts_first_mouse(false)
            .collection_behavior(CAN_JOIN_ALL_SPACES | STATIONARY | IGNORES_CYCLE | FULL_SCREEN_AUXILIARY)
            .unseen(unseen),
    )
    .windows_window(rune::WindowsWindowOptions::default().no_activate(true).tool_window(true))
    .linux_window(rune::LinuxWindowOptions::default().unmanaged(true).offscreen(unseen))
    .exclude_from_capture(true)
    .accessible(false)
}

pub fn app_spec(p: &Props) -> AppSpec<Win> {
    let (title, _) = intern_title(p.title.as_deref().unwrap_or("Stella"));
    let mut spec = AppSpec::new(title, size_of(p), Win::default, view);
    spec.min_size = Some(p.min_size.filter(|_| !is_background(p)).map_or((0.0, 0.0), |[w, h]| (w, h)));
    spec.setup = Some(setup);
    spec.poll = Some(poll);
    spec.on_key = Some(on_key);
    spec
}

/// The band the main window opens with, before the tree says what titlebar it wants: a
/// titlebar fixed at open can only be changed later, never added.
const DEFAULT_BAND: f32 = if cfg!(target_os = "macos") { 28.0 } else { 32.0 };

/// The main window draws its own window controls (the Window Controls button), so it opens
/// without the system's (macOS traffic lights, Windows and Linux caption buttons) whatever the
/// view later sets: a window opened with them relies on the shell catching the view's change.
pub fn decorate_main(app: rune::App<Win>, p: &Props) -> rune::App<Win> {
    let p = &Props { titlebar_controls: Some(p.titlebar_controls.unwrap_or(false)), ..p.clone() };
    let app = decorate(app, p, None);
    if p.titlebar.is_none() && !p.frameless && p.kind.as_deref() != Some("overlay") {
        app.titlebar(titlebar(DEFAULT_BAND, p.titlebar_controls))
    } else {
        app
    }
}

fn titlebar(height: f32, controls: Option<bool>) -> rune::Titlebar {
    rune::Titlebar::new(height).controls(controls.unwrap_or(!cfg!(windows)))
}

const MINIMIZE_BEFORE_SHOW_MAX: std::time::Duration = std::time::Duration::from_secs(10);
const MINIMIZE_AFTER_SHOW_MAX: std::time::Duration = std::time::Duration::from_secs(10);

#[derive(Clone, Copy)]
struct ParkedMinimize {
    at: std::time::Instant,
    shown_at: Option<std::time::Instant>,
}

pub fn show_pending(node: u32, tx: &Tx) -> bool {
    let (shown, drawn) = engine::read(|e| {
        e.windows.get(&node).map(|w| (w.applied.visible == Some(true), w.handle.as_ref().is_some_and(|h| h.is_ready())))
    })
    .unwrap_or((false, false));
    if !shown {
        return !tx.window_visible();
    }
    if is_minimized(node) {
        return false;
    }
    SHOWN_AT.with(|m| m.borrow().get(&node).is_some_and(|t| t.elapsed() < MINIMIZE_AFTER_SHOW_MAX)) && (!drawn || !tx.window_visible())
}

pub fn park_minimize(node: u32) {
    let shown_at = engine::read(|e| e.windows.get(&node).map(|w| w.applied.visible == Some(true)))
        .unwrap_or(false)
        .then(|| SHOWN_AT.with(|m| m.borrow().get(&node).copied()))
        .flatten();
    MINIMIZE_ON_SHOW.with(|m| m.borrow_mut().insert(node, ParkedMinimize { at: std::time::Instant::now(), shown_at }));
    engine::wake(node);
}

pub fn supersedes_minimize(cmd: &str) -> bool {
    matches!(cmd, "window.show" | "window.restore" | "window.focus" | "window.activate" | "window.hide" | "window.close")
}

fn park_minimize_shown(node: u32) -> bool {
    let now = std::time::Instant::now();
    MINIMIZE_ON_SHOW.with(|m| m.borrow_mut().insert(node, ParkedMinimize { at: now, shown_at: Some(now) }));
    engine::wake(node);
    true
}

pub fn cancel_minimize(node: u32) {
    MINIMIZE_ON_SHOW.with(|m| m.borrow_mut().remove(&node));
}

pub fn is_minimized(node: u32) -> bool {
    MINIMIZED.with(|m| m.borrow().get(&node).copied().unwrap_or(false))
}

fn minimize_on_this_show(node: u32) -> bool {
    MINIMIZE_ON_SHOW.with(|m| {
        let mut m = m.borrow_mut();
        match m.get_mut(&node) {
            Some(p) if p.at.elapsed() < MINIMIZE_BEFORE_SHOW_MAX => {
                p.shown_at = Some(std::time::Instant::now());
                true
            }
            Some(_) => {
                m.remove(&node);
                false
            }
            None => false,
        }
    })
}

fn minimize_when_shown(node: u32, tx: &mut Tx) {
    let Some(p) = MINIMIZE_ON_SHOW.with(|m| m.borrow().get(&node).copied()) else { return };
    let Some(shown_at) = p.shown_at else {
        if p.at.elapsed() >= MINIMIZE_BEFORE_SHOW_MAX {
            cancel_minimize(node);
        }
        return;
    };
    if is_minimized(node) {
        cancel_minimize(node);
        return;
    }
    if shown_at.elapsed() >= MINIMIZE_AFTER_SHOW_MAX {
        cancel_minimize(node);
        tx.minimize();
        return;
    }
    let drawn = engine::read(|e| e.windows.get(&node).and_then(|w| w.handle.as_ref()).is_some_and(|h| h.is_ready()));
    if drawn {
        cancel_minimize(node);
        tx.minimize();
        return;
    }
    tx.wake_after(std::time::Duration::from_millis(16));
}
#[cfg(target_os = "linux")]
pub fn retained_window_state(node: u32) -> (bool, bool, bool) {
    let (_, maximized, full) = SEEN.with_borrow(|m| m.get(&node).copied().unwrap_or_default());
    (is_minimized(node), maximized, full)
}

fn note_minimized(node: u32, minimized: bool) {
    if MINIMIZED.with(|m| m.borrow_mut().insert(node, minimized)).unwrap_or(false) != minimized {
        window_event(node, if minimized { "minimize" } else { "restore" }, json!({}));
    }
}

fn visibility(s: &mut Win, shown: bool, _tx: &mut Tx) {
    let minimized = !shown && engine::read(|e| e.windows.get(&s.node).and_then(|w| w.handle.as_ref()).and_then(|h| h.placement())).is_some_and(|p| p.minimized);
    if shown || minimized {
        note_minimized(s.node, minimized);
    }
}

fn placement(s: &mut Win, p: rune::WindowPlacement, _tx: &mut Tx) -> bool {
    note_minimized(s.node, p.minimized);
    false
}

fn moved(node: Option<u32>, h: &rune::WindowHandle) {
    let Some(node) = engine::read(|e| node.map(|n| e.window_now(n)).or(e.main_node)) else { return };
    // A minimized window sits off screen at -32000 on Windows; Electron reports no move there.
    let Some(p) = h.placement().filter(|p| !p.minimized) else { return };
    let k = if p.scale > 0.0 { p.scale } else { 1.0 };
    let pt = |v: f64| (v / k).round();
    let bounds = json!({ "x": pt(p.position.0 as f64), "y": pt(p.position.1 as f64), "width": pt(p.content_size.0 as f64), "height": pt(p.content_size.1 as f64) });
    window_event(node, "move", json!({ "bounds": bounds }));
}

pub const FULL_WINDOW: (f32, f32) = (1400.0, 940.0);

#[derive(Clone, Copy)]
pub struct MainOpen {
    pub size: (f32, f32),
    pub fit: bool,
    pub min: (f32, f32),
}

impl MainOpen {
    pub fn bounds(&self, work: [f64; 4]) -> ([f64; 2], (f32, f32)) {
        // The minimum only raises a size that still fits: on a display smaller than the minimum
        // (1080p at 175 %) the window opens at the work area, not under the taskbar.
        let fit = |want: f32, room: f64, min: f32| if self.fit { f64::from(want).min(room).max(f64::from(min).min(room)) } else { f64::from(want) };
        let (w, h) = (fit(self.size.0, work[2], self.min.0), fit(self.size.1, work[3], self.min.1));
        let x = (work[0] + ((work[2] - w) / 2.0).max(0.0)).round();
        let y = (work[1] + ((work[3] - h) / 2.0).max(0.0)).round();
        ([x, y], (w as f32, h as f32))
    }
}

#[cfg(windows)]
pub fn primary_work_area() -> Option<([f64; 4], f64)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MONITOR_DEFAULTTOPRIMARY, MONITORINFO, MonitorFromPoint};
    use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForMonitor, MDT_EFFECTIVE_DPI, SetThreadDpiAwarenessContext};
    // Per-Monitor-V2 for this query only, before winit makes the process DPI aware, so the
    // rect is in the desktop pixels winit and `rune::displays` use.
    // SAFETY: plain Win32 queries on the primary monitor into locals; the thread's previous
    // awareness is put back.
    unsafe {
        let prev = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let monitor = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        let (mut dx, mut dy) = (0u32, 0u32);
        let ok = !monitor.is_invalid() && GetMonitorInfoW(monitor, &mut info).as_bool() && GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dx, &mut dy).is_ok() && dx > 0;
        if !prev.is_invalid() {
            SetThreadDpiAwarenessContext(prev);
        }
        if !ok {
            return None;
        }
        let k = f64::from(dx) / 96.0;
        let r = info.rcWork;
        let pt = |v: i32| (f64::from(v) / k).round();
        Some(([pt(r.left), pt(r.top), pt(r.right - r.left), pt(r.bottom - r.top)], k))
    }
}

pub const MAIN_MIN_SIZE: (f32, f32) = (480.0, 600.0);

static MAIN_OPENED: Mutex<Option<((f32, f32), crate::engine::SizeLimits)>> = Mutex::new(None);

pub fn main_opened(p: &Props, min: (f32, f32)) {
    *MAIN_OPENED.lock().unwrap_or_else(|e| e.into_inner()) = Some((size_of(p), (Some([min.0, min.1]), p.max_size)));
}

pub fn place_main(h: &rune::WindowHandle, open: MainOpen) {
    if cfg!(target_os = "macos") {
        h.center();
        return;
    }
    let Some(d) = rune::displays().into_iter().find(|d| d.primary) else { return };
    let k = if d.scale > 0.0 { d.scale } else { 1.0 };
    let ((wx, wy), (ww, wh)) = d.work_area();
    let pt = |v: f64| (v / k).round();
    let ([x, y], size) = open.bounds([pt(f64::from(wx)), pt(f64::from(wy)), pt(f64::from(ww)), pt(f64::from(wh))]);
    if size == open.size {
        h.set_position(((x * k).round() as i32, (y * k).round() as i32));
    } else {
        h.set_bounds((x as f32, y as f32), size);
        if let Some((opened, _)) = MAIN_OPENED.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            *opened = size;
        }
    }
}

fn default_band(s: &Win, cx: &Cx<Win>) -> Option<f32> {
    if !s.main || engine::read(|e| e.tree.get(s.node).filter(|_| s.node != 0).and_then(|n| n.props.titlebar)).is_some() {
        return None;
    }
    Some(cx.chrome_insets().height).filter(|h| *h > 0.0)
}

pub fn decorate(app: rune::App<Win>, p: &Props, node: Option<u32>) -> rune::App<Win> {
    #[cfg(windows)]
    let app = app.resize_sync(rune::ResizeSync::On);
    let mut app = app.on_close_request(close_request).on_visibility(visibility).on_placement(placement).on_moved(move |h| moved(node, h)).compositor(crate::fx::Comp::new(node));
    #[cfg(target_os = "linux")]
    {
        app = app.on_field_menu(crate::commands::field_menu);
    }
    if let Some(h) = p.titlebar {
        app = app.titlebar(titlebar(h, p.titlebar_controls));
    }
    if let Some([x, y]) = p.traffic_lights {
        app = app.chrome(rune::Chrome { traffic_lights: Some((x, y)), ..rune::Chrome::DEFAULT });
    }
    if is_background(p) {
        app = background_window(app, unseen(p));
    } else if p.content_protection {
        app = app.exclude_from_capture(true);
    }
    app
}

fn open(node: u32, p: &Props) {
    let props = p.clone();
    let spec = WindowSpec::new(format!("w{node}"), app_spec(p))
        .options(options(p))
        .state(Win { node, main: false, inputs: HashMap::new(), rune_fields: Default::default(), pdfs: HashMap::new(), spoken: false, watching: false, bg: None })
        .map_app(move |a| decorate(a, &props, Some(node)).on_key_capture(crate::dormant_input::key_capture).on_frame_encoded(crate::html_page::on_frame));
    let handle = rune::open_window(spec);
    engine::with(|e| {
        let slot = e.windows.entry(node).or_default();
        slot.handle = Some(handle);
        slot.dirty = true;
        slot.applied = applied_at_open(p);
        slot.baked = baked(p);
    });
}

fn baked(p: &Props) -> Option<String> {
    let id = p.id.as_deref()?;
    Some(format!("{id}|{:?}|{}|{}|{}|{:?}|{:?}|{:?}|{:?}", p.kind, p.transparent, p.frameless, p.content_protection, p.visible == Some(false), p.titlebar, p.titlebar_controls, p.traffic_lights))
}

fn applied_at_open(p: &Props) -> Applied {
    let (_, exact_title) = intern_title(p.title.as_deref().unwrap_or("Stella"));
    Applied {
        title: if exact_title { p.title.clone() } else { Some("Stella".into()) },
        size: Some(size_of(p)),
        visible: Some(opens(p)),
        on_top: Some(p.always_on_top),
        position: p.position,
        dark: Some(p.dark),
        titlebar: p.titlebar,
        click_through: Some(takes_no_clicks(p)),
        content_protection: Some(p.content_protection || is_background(p)),
        font_smoothing: None,
        size_limits: Some((p.min_size, p.max_size)),
    }
}

fn windows_changed(added: Vec<u32>, removed: Vec<u32>) {
    let taking_over = REBOUND_RESTORE.get();
    let mut freed: Vec<(u32, engine::WinSlot)> = Vec::new();
    for node in removed {
        let slot = engine::with(|e| {
            if e.main_node == Some(node) {
                e.main_node = None;
            }
            e.windows.remove(&node)
        });
        crate::last_frame::removed(node);
        if let Some(slot) = slot {
            if !crate::last_frame::is_ours(node) {
                window_event(node, "closed", json!({}));
            }
            freed.push((node, slot));
        }
    }
    for node in added {
        let (props, bind_main) = engine::read(|e| {
            let p = e.tree.get(node).map(|n| (*n.props).clone()).unwrap_or_default();
            let main = e.main_node.is_none() && matches!(p.kind.as_deref(), None | Some("main"));
            (p, main)
        });
        if crate::last_frame::hold_live(node, props.id.as_deref(), matches!(props.kind.as_deref(), None | Some("main"))) {
            continue;
        }
        let key = baked(&props);
        let same = |s: &engine::WinSlot| s.handle.is_some() && if bind_main { s.is_main } else { !s.is_main && key.is_some() && s.baked == key };
        if let Some(i) = freed.iter().position(|(_, s)| same(s)) {
            let (old, mut slot) = freed.swap_remove(i);
            // A window on screen that a new tree takes over (a new host generation's, or on the main window the host's
            // own after its launch frame) stays there through that tree's first props: its host shows it once it has
            // painted (`ready-to-show`), and hiding it meanwhile unmaps it (on Wayland, destroys the window and makes it
            // again on the GPU) between two frames of the same content (`holds_shown`).
            slot.shown_through_wake = ((taking_over || slot.is_main) && slot.applied.visible == Some(true)).then(std::time::Instant::now);
            if taking_over && slot.is_main {
                slot.applied.size = Some(size_of(&props));
                slot.applied.position = props.position;
            }
            slot.dirty = true;
            slot.committed = false;
            // An unchanged surface need not get another layout. Keep its measured size for
            // subsequent Wayland handoffs, but the next resize still initializes this node.
            slot.size_reported = false;
            let dropped_cmds = if crate::last_frame::is_ours(old) { Vec::new() } else { std::mem::take(&mut slot.cmds) };
            let (focused, waker) = (slot.focused, slot.waker.clone());
            engine::with(|e| {
                if slot.is_main {
                    e.main_node = Some(node);
                } else {
                    for now in e.rebound.values_mut().filter(|n| **n == old) {
                        *now = node;
                    }
                    e.rebound.insert(old, node);
                    for (id, _) in WAKERS.lock().unwrap_or_else(|x| x.into_inner()).iter_mut() {
                        if *id == old {
                            *id = node;
                        }
                    }
                }
                e.windows.insert(node, slot);
            });
            forget_window_locals(old);
            cancel_pending_cmds(dropped_cmds);
            if focused {
                window_event(node, "focus", json!({}));
            }
            #[cfg(feature = "webview")]
            crate::webview::take_over(old, node);
            if let Some(w) = waker {
                w();
            }
            continue;
        }
        if bind_main {
            let swap_view = freed.iter_mut().find(|(_, s)| s.is_main).and_then(|(_, s)| s.swap_view.take());
            MAIN_BOUND.store(true, std::sync::atomic::Ordering::Release);
            if crate::last_frame::is_ours(node) {
                crate::last_frame::showing(node, props.id.clone());
            }
            engine::with(|e| {
                e.main_node = Some(node);
                let handle = e.main_handle.clone();
                let waker = e.main_waker.lock().unwrap_or_else(|x| x.into_inner()).clone();
                let slot = e.windows.entry(node).or_default();
                slot.handle = handle;
                slot.waker = waker;
                slot.is_main = true;
                slot.dirty = true;
                let opened = *MAIN_OPENED.lock().unwrap_or_else(|x| x.into_inner());
                slot.applied = Applied { dark: Some(None), size: opened.map(|o| o.0), size_limits: opened.map(|o| o.1), ..Applied::default() };
                slot.swap_view = swap_view;
            });
            let focused = engine::read(|e| e.main_handle.as_ref().is_some_and(|h| crate::js_host::focused(h.key())));
            if focused {
                engine::with(|e| e.windows.entry(node).or_default().focused = true);
                window_event(node, "focus", json!({}));
            }
            if crate::last_frame::is_ours(node) {
                let field = engine::read(|e| {
                    e.tree.nodes.iter().find(|(n, x)| crate::last_frame::is_ours(**n) && x.kind == crate::props::Kind::Input && x.props.auto_focus && e.tree.window_of(**n) == Some(node)).map(|(n, _)| *n)
                });
                if let Some(n) = field {
                    self::queue(node, None, json!({ "cmd": "focus", "n": n }));
                }
            }
        } else {
            open(node, &props);
        }
    }
    let had_closed = !freed.is_empty();
    for (node, slot) in freed {
        engine::with(|e| e.rebound.retain(|_, now| *now != node));
        if !slot.is_main {
            WAKERS.lock().unwrap_or_else(|e| e.into_inner()).retain(|(id, _)| *id != node);
        }
        forget_window_locals(node);
        cancel_pending_cmds(slot.cmds);
        #[cfg(feature = "webview")]
        crate::webview::close_window(node);
        if let Some(h) = slot.handle {
            crate::js_host::window_gone(h.key());
            if slot.is_main {
                h.hide();
            } else {
                h.close();
            }
        }
    }
    if had_closed {
        crate::trim::schedule();
    }
}

thread_local! {
    static HELD: std::cell::Cell<Vec<Msg>> = const { std::cell::Cell::new(Vec::new()) };
    static BRIDGE_CLOSED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static RETIRE_BELOW: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    /// The rebooted host's UI just took over its windows: their remembered fields, focus and scroll go back in.
    static REBOUND_RESTORE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// After a VM death the dead host's windows keep their last frame until the fresh host's UI binds a main window;
/// then they leave in the same pass, so every OS window the new UI asks for again is rebound instead of reopened.
fn retire_dead_host(added: &[u32], gone: &mut Vec<u32>) {
    let below = RETIRE_BELOW.get();
    if below == 0 {
        return;
    }
    let binds_main = engine::read(|e| added.iter().any(|n| *n >= below && e.tree.get(*n).is_some_and(|x| matches!(x.props.kind.as_deref(), None | Some("main")))));
    if !binds_main {
        return;
    }
    RETIRE_BELOW.set(0);
    crate::dormant_input::taken_over();
    crate::retained_host::taken_over();
    REBOUND_RESTORE.set(true);
    if let Some(after) = crate::js_host::took_over() {
        eprintln!("stella-engine: the rebooted host's UI took over its windows {:.0} ms after the previous host exited", after.as_secs_f64() * 1000.0);
    }
    let dead_blobs = engine::with(|e| {
        crate::swap_view::remember(e);
        let dead: Vec<u32> = e.tree.get(0).map(|root| root.children.iter().copied().filter(|c| *c < below && !crate::last_frame::is_ours(*c)).collect()).unwrap_or_default();
        for child in dead {
            e.tree.apply(Op::Remove { parent: 0, child });
            gone.push(child);
        }
        let blobs: Vec<u32> = e.blobs.keys().copied().filter(|id| *id < below && !crate::last_frame::is_ours(*id)).collect();
        for id in &blobs {
            e.blobs.remove(id);
        }
        e.blobs.shrink_to_fit();
        blobs
    });
    for id in &dead_blobs {
        crate::media::forget_blob(*id);
    }
    crate::protocol::forget_texts_below(below);
    eprintln!("stella-engine: released {} blobs of the dead host", dead_blobs.len());
    crate::trim::schedule();
}

pub(crate) const SWAP_SETTLE: std::time::Duration = std::time::Duration::from_millis(600);

/// A window the woken host took over while it was on screen stays shown until that host first shows it (a host builds
/// its windows hidden and shows them once ready), so the OS window is not unmapped mid-wake and keys typed into it are
/// not lost; a hide the woken host keeps asking for lands after this wait.
const WAKE_SHOW_WAIT: std::time::Duration = std::time::Duration::from_millis(2000);

fn holds_shown(node: u32, visible: Option<bool>) -> bool {
    let held = engine::with(|e| {
        let slot = e.windows.get_mut(&node)?;
        let at = slot.shown_through_wake?;
        let left = WAKE_SHOW_WAIT.checked_sub(at.elapsed()).filter(|_| visible == Some(false));
        if left.is_none() {
            slot.shown_through_wake = None;
        }
        left
    });
    let Some(left) = held else { return false };
    let _ = std::thread::Builder::new().name("wake-show".into()).spawn(move || {
        std::thread::sleep(left);
        let waker = engine::with(|e| {
            let slot = e.windows.get_mut(&node)?;
            slot.dirty = true;
            slot.waker.clone()
        });
        if let Some(w) = waker {
            w();
        }
    });
    true
}

pub const RESIZE_ECHO: std::time::Duration = std::time::Duration::from_millis(250);

pub fn note_split_drag(node: u32, phase: rune::Phase) {
    engine::with(|e| {
        if let Some(slot) = e.windows.get_mut(&node) {
            slot.split_drag_at = match phase {
                rune::Phase::Down | rune::Phase::Move => Some(std::time::Instant::now()),
                rune::Phase::Up => None,
            };
        }
    });
}

/// The displays and appearance the main window reported once it opened, as JSON for the first generation's first render (`rune.windowState`).
pub static BOOT_WINDOW_STATE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

static BOOT_WINDOW_STATE_DONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn note_boot_window_state() {
    if BOOT_WINDOW_STATE_DONE.load(std::sync::atomic::Ordering::Relaxed) || !engine::read(|e| e.main_handle.is_some()) {
        return;
    }
    let displays = crate::commands::displays();
    if displays.as_array().is_none_or(|list| list.is_empty()) {
        return;
    }
    let appearance = system_dark().is_some().then(appearance);
    BOOT_WINDOW_STATE_DONE.store(appearance.is_some(), std::sync::atomic::Ordering::Relaxed);
    let state = json!({ "displays": displays, "appearance": appearance });
    *BOOT_WINDOW_STATE.lock().unwrap_or_else(|e| e.into_inner()) = Some(state.to_string());
}

fn drain(polling: u32) {
    note_boot_window_state();
    if drain_bridge(polling) {
        crate::commands::host_gone();
    }
}

pub fn replace_bridge(rx: std::sync::mpsc::Receiver<Msg>, child: std::process::Child) {
    BRIDGE_CLOSED.set(false);
    HELD.take();
    engine::with(|e| {
        e.rx = Some(rx);
        e.child = Some(child);
        e.ts_dead = false;
        for slot in e.windows.values_mut() {
            slot.cmds.clear();
        }
    });
}

fn drain_bridge(polling: u32) -> bool {
    let mut batches = Vec::new();
    let disconnected = engine::with(|e| {
        let Some(rx) = e.rx.as_ref() else { return false };
        loop {
            match rx.try_recv() {
                Ok(m) => batches.push(m),
                Err(std::sync::mpsc::TryRecvError::Empty) => return false,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => return true,
            }
        }
    });
    let host_left = disconnected && !BRIDGE_CLOSED.replace(true);
    if host_left {
        engine::with(|e| e.ts_dead = true);
        eprintln!("stella-engine: TS host disconnected");
    }
    if crate::retained_host::retiring() {
        for msg in batches {
            if let Msg::Batch(ops, _) = msg {
                for op in ops {
                    if let Op::Cmd(v) = op {
                        crate::commands::route(v);
                    }
                }
            }
        }
        return host_left;
    }
    let mut held = HELD.take();
    if held.is_empty() && batches.is_empty() && !crate::last_frame::active() {
        return host_left;
    }
    held.extend(batches);
    if let Some(at) = held.iter().rposition(|m| matches!(m, Msg::Reset(_))) {
        for m in &mut held[..at] {
            if let Msg::Batch(ops, _) = m {
                ops.retain(|op| !matches!(op, Op::Cmd(_)));
            }
        }
        if let Msg::Reset(base) = held.remove(at) {
            RETIRE_BELOW.set(base);
            crate::js_host::end_dead_generation();
        }
        held.retain(|m| !matches!(m, Msg::Reset(_)));
    }
    let mut cmds: Vec<serde_json::Value> = Vec::new();
    let mut added = Vec::new();
    let mut gone = Vec::new();
    let mut freed_blobs = Vec::new();
    let mut queue = held.into_iter();
    while let Some(Msg::Batch(ops, received_at)) = queue.next() {
        if crate::swapfx::hold_commit() && ops.iter().any(|op| {
            matches!(op, Op::Commit { kind: 1, .. }) || (RETIRE_BELOW.get() > 0 && matches!(op, Op::Append { parent: 0, .. } | Op::Insert { parent: 0, .. }))
        }) {
            HELD.set(std::iter::once(Msg::Batch(ops, received_at)).chain(queue).collect());
            std::thread::spawn(|| {
                std::thread::sleep(crate::swapfx::WANT_MAX);
                wake_all();
            });
            break;
        }
        if ops.iter().any(|op| !matches!(op, Op::Commit { .. } | Op::Cmd(_) | Op::Blob { .. } | Op::FreeBlob { .. })) {
            crate::swapfx::note_ops();
        }
        engine::with(|e| {
            if ops.iter().any(|op| matches!(op, Op::Commit { kind: 1, .. })) {
                crate::swapfx::landed();
                crate::swap_view::remember(e);
                e.swap_settle = Some((std::time::Instant::now() + SWAP_SETTLE, crate::swap_view::USER_INPUT.load(std::sync::atomic::Ordering::Relaxed)));
            }
            for op in ops {
                match op {
                    Op::Commit { generation, ack, t0, kind } => {
                        METRICS.lock().unwrap_or_else(|x| x.into_inner()).on_commit(generation, ack, t0, kind, received_at, epoch_ms());
                    }
                    Op::Cmd(v) => cmds.push(v),
                    Op::Blob { id, bytes } => {
                        e.blobs.insert(id, bytes);
                    }
                    Op::FreeBlob { id } => {
                        if e.blobs.remove(&id).is_some() {
                            freed_blobs.push(id);
                        }
                    }
                    op => {
                        let root_child = match &op {
                            Op::Append { parent: 0, child } | Op::Insert { parent: 0, child, .. } => Some(*child),
                            _ => None,
                        };
                        if let Op::Remove { parent: 0, child } = &op {
                            gone.push(*child);
                            added.retain(|a| a != child);
                        }
                        e.tree.apply(op);
                        if let Some(c) = root_child
                            && e.tree.get(c).is_some_and(|n| n.kind == Kind::Window)
                            && !e.windows.contains_key(&c)
                            && !added.contains(&c)
                        {
                            added.push(c);
                        }
                    }
                }
            }
        });
    }
    if !freed_blobs.is_empty() {
        for id in freed_blobs {
            crate::media::forget_blob(id);
        }
        crate::trim::schedule();
    }
    let handed = engine::with(|e| {
        let (shown, live) = crate::last_frame::due(e)?;
        crate::swap_view::remember_in(e, Some(shown));
        crate::swapfx::landed();
        crate::swapfx::note_ops();
        e.swap_settle = Some((std::time::Instant::now() + SWAP_SETTLE, crate::swap_view::USER_INPUT.load(std::sync::atomic::Ordering::Relaxed)));
        e.tree.apply(Op::Remove { parent: 0, child: shown });
        crate::last_frame::forget_images(e);
        Some((shown, live))
    });
    if let Some((shown, live)) = handed {
        gone.push(shown);
        added.retain(|a| *a != live);
        added.push(live);
    }
    retire_dead_host(&added, &mut gone);
    engine::with(|e| e.tree.settle());
    crate::html_page::pre_resize();
    if crate::boot_probe::enabled() {
        engine::with(|e| crate::boot_probe::after_batch(e));
    }
    windows_changed(added, gone);
    if REBOUND_RESTORE.replace(false) {
        let restore: Vec<u32> = engine::read(|e| e.windows.iter().filter(|(_, s)| s.swap_view.as_ref().is_some_and(|v| !v.armed())).map(|(n, _)| *n).collect());
        for node in restore {
            self::queue(node, None, json!({ "cmd": "view.restore" }));
        }
    }
    if let Some((_, live)) = handed {
        self::queue(live, None, json!({ "cmd": "view.restore" }));
        self::queue(live, None, json!({ "cmd": "lastFrame.replay" }));
    }
    let removed = engine::with(|e| {
        let removed = std::mem::take(&mut e.tree.removed);
        for n in &removed {
            crate::unsaved_input::forget(*n);
            e.scrolled.remove(n);
            for slot in e.windows.values_mut() {
                slot.typed.remove(n);
            }
        }
        removed
    });
    for n in &removed {
        #[cfg(feature = "webview")]
        crate::webview::close(*n);
        #[cfg(feature = "webview")]
        crate::webview::forget_overlay(*n);
        #[cfg(feature = "webview")]
        crate::webview::forget_over(*n);
        #[cfg(all(feature = "webview", target_os = "windows"))]
        crate::webview::forward_pointer(*n, false);
        crate::media::forget(*n);
        crate::surface::forget(*n);
        crate::html_page::forget(*n);
        crate::pdf_view::forget(*n);
        crate::rune_page::forget(*n);
        forget_selection(*n);
    }
    for v in cmds {
        crate::commands::route(v);
    }
    wake_dirty(polling);
    host_left
}

fn wake_dirty(polling: u32) {
    let dirty: Vec<u32> = engine::with(|e| {
        let d: Vec<u32> = e.tree.dirty.drain().collect();
        if e.main_node.is_some_and(|m| d.contains(&m) && !crate::last_frame::is_ours(m)) {
            crate::last_frame::touched();
        }
        for w in &d {
            if let Some(slot) = e.windows.get_mut(w) {
                slot.dirty = true;
            }
        }
        d
    });
    for w in dirty.into_iter().filter(|w| *w != polling) {
        engine::wake(w);
    }
}

pub fn preload(ops: Vec<Op>) {
    HELD.set(vec![Msg::Batch(ops, crate::metrics::epoch_ms())]);
}

pub fn drain_now() {
    flush_outbox();
    drain(0);
}

/// The bridge drained and the outbox written with no window polling (`pump.rs`): a shown window
/// the compositor gives no frames never polls.
pub fn pump_unpolled(token: u64) {
    if !crate::pump::take(token) {
        return;
    }
    flush_outbox();
    drain(0);
}

fn flush_outbox() {
    let out = std::mem::take(&mut *OUTBOX.lock().unwrap_or_else(|e| e.into_inner()));
    for v in out {
        engine::send(v);
    }
}

pub fn main_unopened(node: u32) -> bool {
    engine::read(|e| e.main_node == Some(node) && e.main_handle.is_none())
}

pub static MAIN_OPEN_ASKED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(target_os = "linux")]
fn open_held_main(node: u32) {
    let Some(inactive) = engine::read(|e| {
        let n = e.tree.get(node)?;
        (e.main_node == Some(node) && e.main_handle.is_none() && opens(&n.props)).then_some(n.props.activate == Some(false))
    }) else {
        return;
    };
    let Some(app) = crate::services::APP.get() else { return };
    if MAIN_OPEN_ASKED.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return;
    }
    let launch = OPENS_ON_CONTENT.swap(false, std::sync::atomic::Ordering::AcqRel);
    if launch && !inactive && !opens_inactive() { app.open() } else { app.show() }
}

fn apply_window_props(node: u32, tx: &mut Tx) {
    #[cfg(target_os = "linux")]
    open_held_main(node);
    let Some((p, applied, handle)) = engine::read(|e| {
        let n = e.tree.get(node)?;
        let slot = e.windows.get(&node)?;
        let p = &*n.props;
        let a = &slot.applied;
        let size = matches!((&p.w, &p.h), (Some(crate::props::Size::Pt(_)), Some(crate::props::Size::Pt(_)))).then(|| size_of(p));
        let mut dirty = p.title != a.title
            || (size.is_some() && size != a.size)
            || Some(p.dark) != a.dark;
        #[cfg(target_os = "macos")]
        {
            dirty |= a.font_smoothing.as_ref() != Some(&p.font_smoothing);
        }
        if !dirty && slot.handle.is_some() {
            let bg = is_background(p);
            let click_through = takes_no_clicks(p);
            let protect = p.content_protection || bg;
            dirty = Some(opens(p)) != a.visible
                || Some(p.always_on_top) != a.on_top
                || (placed(p).is_some() && p.position != a.position)
                || Some(click_through) != a.click_through
                || (!bg && Some((p.min_size, p.max_size)) != a.size_limits)
                || Some(protect) != a.content_protection;
            #[cfg(all(feature = "webview", target_os = "windows"))]
            if !dirty {
                let forward = click_through && p.forward_mouse;
                dirty = FORWARD_POINTER.with(|m| m.borrow().get(&node).copied() != Some(forward));
            }
        }
        if !dirty {
            return None;
        }
        Some((p.clone(), a.clone(), slot.handle.clone()))
    }) else {
        return;
    };
    let mut next = applied.clone();
    if p.title != applied.title {
        tx.set_title(p.title.clone().unwrap_or_default());
        next.title = p.title.clone();
    }
    let size = matches!((&p.w, &p.h), (Some(crate::props::Size::Pt(_)), Some(crate::props::Size::Pt(_)))).then(|| size_of(&p));
    if size.is_some() && size != applied.size {
        if let Some(sz) = size {
            tx.resize_window(sz);
        }
        next.size = size;
    }
    if let Some(h) = &handle {
        let visible = Some(opens(&p));
        if visible != applied.visible && !holds_shown(node, visible) {
            let opening = visible == Some(true)
                && engine::read(|e| e.main_node == Some(node))
                && OPENS_ON_CONTENT.swap(false, std::sync::atomic::Ordering::AcqRel);
            let minimizing = visible == Some(true) && minimize_on_this_show(node);
            let quiet = visible == Some(true)
                && quiet_relaunch().is_some()
                && engine::read(|e| e.main_node == Some(node))
                && !QUIET_SHOWN.swap(true, std::sync::atomic::Ordering::AcqRel);
            let minimizing = minimizing || (quiet && quiet_relaunch() == Some("minimized") && park_minimize_shown(node));
            if visible == Some(true) {
                SHOWN_AT.with(|m| m.borrow_mut().insert(node, std::time::Instant::now()));
            }
            let inactive = p.activate == Some(false);
            if opening && !opens_inactive() && !minimizing && !inactive {
                h.open();
            } else if quiet {
                // Never on top of the window the user is in (a full-screen game): below it, unactivated.
                h.show_behind(quiet_above());
            } else {
                h.set_visible(visible == Some(true));
            }
            if visible == Some(true) && applied.visible.is_some() && !is_background(&p) && !minimizing && !quiet && !inactive && !(opening && opens_inactive()) {
                h.focus();
            }
            next.visible = visible;
        }
        if Some(p.always_on_top) != applied.on_top {
            h.set_always_on_top(p.always_on_top);
            next.on_top = Some(p.always_on_top);
        }
        if placed(&p).is_some() && p.position != applied.position {
            if let Some([x, y]) = placed(&p)
                && let Some(k) = h.scale()
            {
                h.set_position(((f64::from(x) * k).round() as i32, (f64::from(y) * k).round() as i32));
            }
            next.position = p.position;
        }
        let click_through = takes_no_clicks(&p);
        if Some(click_through) != applied.click_through {
            if let Err(e) = h.set_click_through(click_through) {
                eprintln!("stella-engine: click-through: {e}");
            }
            next.click_through = Some(click_through);
        }
        #[cfg(all(feature = "webview", target_os = "windows"))]
        {
            let forward = click_through && p.forward_mouse;
            if FORWARD_POINTER.with(|m| m.borrow_mut().insert(node, forward)) != Some(forward) {
                crate::webview::forward_pointer(node, forward);
            }
        }
        let limits = Some((p.min_size, p.max_size));
        if limits != applied.size_limits && !is_background(&p) {
            let main = engine::read(|e| e.main_node == Some(node));
            let min = p.min_size.map(|[w, ht]| (w, ht)).or_else(|| main.then_some(MAIN_MIN_SIZE));
            h.set_size_limits(min, p.max_size.map(|[w, ht]| (w, ht)));
            next.size_limits = limits;
        }
        let protect = p.content_protection || is_background(&p);
        if Some(protect) != applied.content_protection {
            if applied.content_protection.is_some() || protect {
                h.set_exclude_from_capture(protect);
            }
            next.content_protection = Some(protect);
        }
    }
    if Some(p.dark) != applied.dark {
        tx.set_color_scheme(match p.dark {
            Some(true) => rune::ColorScheme::Dark,
            Some(false) => rune::ColorScheme::Light,
            None => rune::ColorScheme::System,
        });
        next.dark = Some(p.dark);
    }
    #[cfg(target_os = "macos")]
    if applied.font_smoothing.as_ref() != Some(&p.font_smoothing) {
        tx.set_font_smoothing(font_smoothing(p.font_smoothing.as_deref()));
        next.font_smoothing = Some(p.font_smoothing.clone());
    }
    if next != applied {
        engine::with(|e| {
            if let Some(slot) = e.windows.get_mut(&node) {
                slot.applied = next;
            }
        });
    }
}

#[cfg(target_os = "macos")]
pub fn font_smoothing(css: Option<&str>) -> rune::FontSmoothing {
    match css {
        Some("subpixel-antialiased" | "auto") => rune::FontSmoothing::On,
        _ => rune::FontSmoothing::Off,
    }
}

#[cfg(target_os = "linux")]
fn smoothing_at_scale(node: u32, tx: &mut Tx) {
    let Some(k) = engine::read(|e| e.windows.get(&node).and_then(|w| w.handle.as_ref()?.scale())) else { return };
    let changed = engine::with(|e| match e.windows.get_mut(&node) {
        Some(w) if w.smoothing_scale != Some(k) => {
            w.smoothing_scale = Some(k);
            true
        }
        _ => false,
    });
    if changed && let Some(mode) = crate::desktop_fonts::smoothing_at(k) {
        tx.set_font_smoothing(mode);
    }
}

fn apply_fonts(node: u32, tx: &mut Tx) {
    let (fonts, families, families_gen) = engine::read(|e| {
        let slot = e.windows.get(&node);
        let from = slot.map(|s| s.fonts_applied).unwrap_or(0);
        let gen_applied = slot.map(|s| s.families_applied).unwrap_or(0);
        let fonts: Vec<_> = e.fonts.iter().skip(from).cloned().collect();
        let fam = (e.families_gen != gen_applied).then(|| e.families.clone()).flatten();
        (fonts, fam, e.families_gen)
    });
    if fonts.is_empty() && families.is_none() {
        return;
    }
    for f in &fonts {
        tx.add_font(f.clone());
    }
    if let Some((sans, mono)) = families {
        tx.set_font_families(sans, mono);
    }
    engine::with(|e| {
        let total = e.fonts.len();
        if let Some(slot) = e.windows.get_mut(&node) {
            slot.fonts_applied = total;
            slot.families_applied = families_gen;
        }
    });
}

fn sync_inputs(s: &mut Win) {
    let node = s.node;
    let fields: Vec<(u32, u64, Option<u64>, Option<Option<String>>)> = engine::read(|e| {
        e.tree
            .inputs
            .iter()
            .filter(|id| e.tree.window_of(**id) == Some(node))
            .filter_map(|id| {
                let n = e.tree.get(*id)?;
                let value = match s.inputs.get(id) {
                    Some(st) if st.last_prop_ver == n.prop_ver => None,
                    _ => Some(n.props.value.clone()),
                };
                Some((*id, n.prop_ver, n.props.input_seen, value))
            })
            .collect()
    });
    if fields.len() <= 8 {
        s.inputs.retain(|id, _| fields.iter().any(|(f, _, _, _)| f == id));
    } else {
        let live: std::collections::HashSet<u32> = fields.iter().map(|(id, _, _, _)| *id).collect();
        s.inputs.retain(|id, _| live.contains(id));
    }
    let mut touched = Vec::new();
    for (id, prop_ver, seen, value) in fields {
        let Some(value) = value else { continue };
        match s.inputs.get_mut(&id) {
            Some(st) => {
                if st.control(value.as_deref(), prop_ver, seen) {
                    touched.push(id);
                    crate::swap_view::typed(s.node, id, &st.edit.text);
                    crate::unsaved_input::note(id, st);
                }
            }
            None => {
                let mut st = InputState::new(value.as_deref().unwrap_or(""));
                st.last_prop_ver = prop_ver;
                s.inputs.insert(id, st);
                touched.push(id);
            }
        }
    }
    if !touched.is_empty() {
        engine::with(|e| {
            for id in touched {
                e.tree.touch(id);
            }
        });
    }
}

pub fn poll(s: &mut Win, _now: f64, tx: &mut Tx) -> bool {
    crate::pump::taken();
    flush_outbox();
    #[cfg(target_os = "windows")]
    crate::webview::tick();
    drain(s.node);
    let closed = crate::fx::take_closed();
    let trigger_sync = crate::fx::take_trigger_sync();
    let lens_sync = crate::fx::take_lens_sync();
    if engine::with(|e| {
        let held = !e.tree.closing.is_empty();
        if held {
            e.tree.finish_closing(&closed);
        }
        let triggers_changed = !trigger_sync.is_empty() && e.tree.sync_morph_triggers(&trigger_sync);
        let lens_changed = !lens_sync.is_empty();
        for &n in &lens_sync {
            e.tree.touch(n);
        }
        held || triggers_changed || lens_changed
    }) {
        wake_dirty(s.node);
    }
    if s.main && crate::swapfx::take_rebuild() {
        engine::with(|e| {
            if let Some(m) = e.main_node {
                e.tree.touch(m);
            }
        });
        wake_dirty(s.node);
    }
    crate::media::tell_drawn();
    let decoded = crate::media::decoded_since_built();
    let sized = !decoded.is_empty();
    let page_updates = crate::html_page::updates(s.node, tx);
    if sized || !page_updates.is_empty() {
        engine::with(|e| {
            for n in decoded.into_iter().chain(page_updates) {
                e.tree.touch(n);
            }
        });
        wake_dirty(s.node);
    }
    if s.main && s.node == 0
        && let Some(m) = engine::read(|e| e.main_node)
    {
        s.node = m;
    }
    if s.main && let Some(m) = engine::read(|e| e.main_node) && s.node != m {
        s.node = m;
    }
    if !s.main {
        s.node = engine::read(|e| e.window_now(s.node));
    }
    let node = s.node;
    #[cfg(target_os = "linux")]
    smoothing_at_scale(node, tx);
    let focus = crate::swap_view::seen(s, tx);
    crate::text_services::note(s, tx);
    engine::with(|e| {
        if let Some(slot) = e.windows.get_mut(&node)
            && slot.focus != focus
        {
            slot.focus = focus;
        }
    });
    crate::control::refresh_recording(node);
    if engine::read(|e| e.ts_dead && e.windows.is_empty()) {
        return false;
    }
    if CATCHER_BUILT.with_borrow(|m| m.get(&node).copied()).is_some_and(|built| built != crate::dormant_input::holding()) {
        engine::with(|e| {
            if let Some(slot) = e.windows.get_mut(&node)
                && slot.applied.visible != Some(false)
            {
                slot.dirty = true;
            }
        });
    }
    let taken = engine::with(|e| {
        let settling = e.swap_settle.is_some_and(|(until, input)| std::time::Instant::now() < until && crate::swap_view::USER_INPUT.load(std::sync::atomic::Ordering::Relaxed) == input);
        let slot = e.windows.get_mut(&node)?;
        let resizing = slot.resized_at.is_some_and(|at| at.elapsed() < RESIZE_ECHO)
            || slot.split_drag_at.is_some_and(|at| at.elapsed() < RESIZE_ECHO);
        let dirty = std::mem::take(&mut slot.dirty);
        let cmds = std::mem::take(&mut slot.cmds);
        let first_commit = dirty && !slot.committed;
        if dirty {
            slot.committed = true;
            e.first_commit = true;
        }
        Some((dirty, cmds, first_commit, settling, resizing))
    });
    let mut changed = false;
    if let Some((dirty, cmds, first_commit, settling, resizing)) = taken {
        for WinCmd::Req(_, v) in &cmds {
            match v.get("cmd").and_then(serde_json::Value::as_str) {
                Some("window.minimize") if show_pending(node, tx) => park_minimize(node),
                Some(c) if supersedes_minimize(c) => cancel_minimize(node),
                _ => {}
            }
        }
        if dirty {
            crate::html_page::note_commit(node);
            apply_window_props(node, tx);
            sync_inputs(s);
            crate::pdf_view::sync(s);
            #[cfg(feature = "webview")]
            sync_webviews(node);
            if first_commit || sized || settling {
                tx.instant();
            } else {
                tx.animated();
                if let Some(d) = engine::read(|e| e.color_motion) {
                    tx.color_motion(Spring::new(d, 0.0));
                }
                if resizing {
                    tx.follows_resize();
                }
            }
            changed = true;
        }
        apply_fonts(node, tx);
        if !cmds.is_empty() && !first_commit && !settling {
            tx.animated();
        }
        for WinCmd::Req(rid, v) in cmds {
            let inspects = v.get("cmd").and_then(serde_json::Value::as_str).is_some_and(|c| c.starts_with("control."));
            crate::commands::run(s, tx, rid, v);
            changed |= !inspects;
        }
        if crate::swap_view::waiting(node) {
            crate::swap_view::place(s, tx, dirty);
        }
    }
    minimize_when_shown(node, tx);
    crate::html_page::poll(node, tx);
    changed |= crate::pdf_view::poll(s, tx);
    changed |= crate::rune_page::poll(s, tx);
    let watching = crate::html_page::live(node) || crate::rune_page::live(node);
    if s.watching != watching {
        s.watching = watching;
        tx.watch_uncover(watching);
    }
    crate::control::tick(s, tx);
    crate::dormant_input::poll(s, tx);
    if s.main {
        crate::views::poll(tx);
        #[cfg(all(feature = "webview", target_os = "windows"))]
        crate::webview::prewarm(s.node, tx);
    }
    #[cfg(feature = "webview")]
    if crate::webview::active() {
        crate::webview::retry_waiting();
        crate::webview::refresh_all();
        crate::webview::pump(s, tx);
        if let Some(every) = crate::webview::tick_every() {
            tx.wake_after(every);
        }
    }
    changed
}

#[cfg(feature = "webview")]
fn sync_webviews(node: u32) {
    let views: Vec<(u32, Props)> = engine::read(|e| {
        e.tree
            .webviews
            .iter()
            .filter(|id| e.tree.window_of(**id) == Some(node))
            .filter_map(|id| e.tree.get(*id).map(|n| (*id, (*n.props).clone())))
            .collect()
    });
    for (id, p) in &views {
        crate::webview::sync(*id, p);
    }
    let hidden = engine::read(|e| e.tree.get(node).filter(|n| surfaceless(&n.props)).map(|n| size_of(&n.props)));
    if let Some((w, h)) = hidden {
        for (id, _) in &views {
            crate::webview::place_hidden(*id, node, [0.0, 0.0, w, h]);
        }
    }
}

pub fn queue(window: u32, rid: Option<u64>, v: serde_json::Value) -> bool {
    let window = crate::last_frame::window_for(window);
    let ok = engine::with(|e| match e.windows.get_mut(&window) {
        Some(slot) => {
            slot.cmds.push(WinCmd::Req(rid, v));
            true
        }
        None => false,
    });
    if ok {
        engine::wake(window);
    }
    ok
}

thread_local! {
    static SELECTIONS: std::cell::RefCell<HashMap<u32, HashMap<u32, String>>> = std::cell::RefCell::new(HashMap::new());
}

#[derive(Default)]
struct Settle {
    settled: bool,
    pending: bool,
    rect: Option<[f32; 4]>,
    rects: Vec<[f32; 4]>,
    font: Option<rune::ResolvedTextStyle>,
    baseline: Option<f32>,
}

thread_local! {
    static SETTLES: std::cell::RefCell<HashMap<u32, Settle>> = std::cell::RefCell::new(HashMap::new());
}

pub fn note_selection_change(window: u32, element: u32, change: &rune::SelectionChange, tx: &mut Tx) {
    note_selection(window, element, change.selection().map(|t| t.text().to_owned()));
    let any = selected_text(window).is_some();
    let was = SETTLES.with(|m| {
        let mut m = m.borrow_mut();
        let st = m.entry(window).or_default();
        let was = st.settled || st.rect.is_some();
        if !any || change.dragging() {
            *st = Settle::default();
        } else if change.selection().is_some() {
            st.settled = true;
            st.pending = true;
        }
        was
    });
    let start = change.selection().filter(|_| any && !change.dragging()).and_then(|t| t.texts().iter().find(|t| !t.range().is_empty()).map(|t| t.path().to_owned()));
    if let Some(path) = start {
        tx.read_elements(move |_: &mut Win, els, _| {
            let font = els.iter().find(|e| e.path == path).and_then(|e| e.text_style.clone());
            SETTLES.with(|m| m.borrow_mut().entry(window).or_default().font = font);
        });
        tx.selection_lines(move |_: &mut Win, lines, _| {
            let baseline = lines.first().map(|l| l.baseline - l.rect[1]);
            SETTLES.with(|m| m.borrow_mut().entry(window).or_default().baseline = baseline);
        });
    }
    if !any && was {
        engine::send(json!({ "t": "selection", "window": window_id(window), "n": window, "cleared": true }));
    }
}

fn window_id(window: u32) -> Option<String> {
    engine::read(|e| e.tree.get(window).and_then(|n| n.props.id.clone()))
}

fn settle_rect(window: u32, cx: &mut Cx<Win>) {
    if !SETTLES.with(|m| m.borrow().get(&window).is_some_and(|s| s.settled)) {
        return;
    }
    let rects = cx.selection_client_rects();
    let rect = rects.iter().copied().reduce(|a, b| {
        let (x, y) = (a[0].min(b[0]), a[1].min(b[1]));
        [x, y, (a[0] + a[2]).max(b[0] + b[2]) - x, (a[1] + a[3]).max(b[1] + b[3]) - y]
    });
    let emit = SETTLES.with(|m| {
        let mut m = m.borrow_mut();
        let st = m.entry(window).or_default();
        st.rect = rect;
        st.rects = rects;
        let emit = st.pending && rect.is_some();
        if emit {
            st.pending = false;
        }
        emit.then_some(rect).flatten()
    });
    if let (Some(r), Some(text)) = (emit, selected_text(window)) {
        engine::send(json!({ "t": "selection", "window": window_id(window), "n": window, "text": text, "rect": rect_json(r) }));
    }
}

fn rect_json(r: [f32; 4]) -> serde_json::Value {
    json!({ "x": r[0], "y": r[1], "w": r[2], "h": r[3] })
}

pub fn selection_rect(window: u32) -> Option<serde_json::Value> {
    SETTLES.with(|m| m.borrow().get(&window).and_then(|s| s.rect)).map(rect_json)
}

pub fn look_up_target(window: u32) -> Option<crate::look_up::Target> {
    let text = selected_text(window)?;
    SETTLES.with(|m| m.borrow().get(&window).and_then(|s| crate::look_up::Target::new(text, s.font.clone()?, s.baseline?, s.rects.clone())))
}

pub fn note_selection(window: u32, element: u32, text: Option<String>) {
    SELECTIONS.with(|m| {
        let mut m = m.borrow_mut();
        let w = m.entry(window).or_default();
        match text.filter(|t| !t.is_empty()) {
            Some(t) => {
                w.insert(element, t);
            }
            None => {
                w.remove(&element);
            }
        }
    });
}

pub fn forget_selection(element: u32) {
    SELECTIONS.with(|m| m.borrow_mut().values_mut().for_each(|w| {
        w.remove(&element);
    }));
}

pub fn selected_text(window: u32) -> Option<String> {
    SELECTIONS.with(|m| m.borrow().get(&window).and_then(|w| w.values().max_by_key(|t| t.len()).cloned()))
}

pub fn first_window() -> Option<u32> {
    engine::read(|e| e.main_node.or_else(|| e.windows.keys().min().copied()))
}


pub fn keyboard_live() -> f32 {
    0.0
}

pub fn backdrop_reach(e: rune::El, pt: f32) -> rune::El {
    e.effect_backdrop_reach(pt)
}

pub fn backdrop_reads(ui: &mut rune::render::Renderer, reads: impl IntoIterator<Item = (u32, Option<[f32; 4]>)>) {
    ui.set_backdrop_reads(reads);
}

pub fn touch_hold_after(e: rune::El, _secs: f32) -> rune::El {
    e
}

pub fn note_keyboard_rider(_id: u32) {}

pub fn stage_live() -> (f32, f32) {
    (0.0, 1.0)
}

pub fn note_stage_rider(_id: u32) {}

pub fn stage_open_drag(_phase: rune::Phase, _dx: f32, _sign: f32, _cancelled: bool) {}

pub fn stage_close_drag(_phase: rune::Phase, _dx: f32, _dy: f32, _cancelled: bool) {}
