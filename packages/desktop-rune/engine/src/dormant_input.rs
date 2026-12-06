//! Input that reaches a window while its host VM is hibernated, or before the woken generation shows what it restores,
//! is held with what it was aimed at in the frame the person saw, and delivered after the wake only to that same
//! control: one queue across windows in arrival order, one gesture at a time with its original spacing, each checked
//! against the rebuilt scene on the window thread right before it is dispatched. Anything whose target is gone, moved,
//! covered or changed is dropped, together with the keys that depended on it; nothing waits past a deadline.
use rune::{El, KeyEvent, Pick, PointerButton, PointerEvent, Tx};
use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use crate::engine::{self, Engine};
use crate::props::Kind;
use crate::windows::Win;

/// From the first held event until the woken UI took over and was ready, or the whole session is dropped.
const PRESENT_DEADLINE: Duration = Duration::from_secs(20);
/// How long held input waits for the woken UI to draw what it restores once it took over and is ready.
const RESTORE_DEADLINE: Duration = Duration::from_secs(3);
/// From the start of delivery until the last held event is dispatched or dropped.
const REPLAY_DEADLINE: Duration = Duration::from_secs(8);
const MAX_GAP: Duration = Duration::from_millis(1000);
const TAP_HOLD_S: f64 = 0.06;
const TAP_SETTLE: Duration = Duration::from_millis(260);
const KEYS_SETTLE: Duration = Duration::from_millis(60);
/// Held keys are delivered no faster than this apart, so a controlled field's host sees each value before the next key.
const KEY_FLOOR: Duration = Duration::from_millis(30);
/// How long keys typed after a delivered press wait for the field it presses to take focus (an injected tap waits for
/// its element and the woken UI's next frame).
const FOCUS_WAIT: Duration = Duration::from_millis(1500);
const MAX_EVENTS: usize = 256;
const MAX_TEXT_BYTES: usize = 4096;
const PLACE_TOLERANCE: f32 = 16.0;
const CATCHER_KEY: &str = "stella-held-input";
const FRAME_KEYS: [&str; 4] = [CATCHER_KEY, "stella-root", "stella-frame", "stella-band"];

#[derive(Clone, Copy, PartialEq, Debug)]
enum Phase {
    Off,
    /// Taking every key and press into the queue (the catcher covers each window).
    Holding,
    /// Dispatching the queue on the window threads; keys still queue behind it, presses reach the live UI.
    Delivering,
    /// The woken UI never became usable in time: input is swallowed until it takes over.
    Discarding,
}

/// Text held for a field, overwritten when it is dropped so a secure field's characters do not outlive the replay.
struct Secret(String);

impl Drop for Secret {
    fn drop(&mut self) {
        // SAFETY: zero bytes are valid UTF-8, and the string is dropped right after.
        for b in unsafe { self.0.as_bytes_mut() } {
            unsafe { std::ptr::write_volatile(b, 0) };
        }
    }
}

enum Gesture {
    Press { button: PointerButton, x: f32, y: f32 },
    Text(Secret),
    Key { name: String, shift: bool, ctrl: bool, alt: bool, logo: bool, cmd: bool, command: bool },
}

/// What a held event was aimed at in the frame the person saw.
#[derive(Clone, PartialEq, Debug)]
struct Target {
    ident: String,
    rect: [f32; 4],
    field: bool,
    secure: bool,
}

#[derive(Clone, Debug)]
enum Aim {
    /// Waiting for the frame read that names it (same turn).
    Pending,
    /// Nothing that can be verified again: dropped at delivery.
    Lost(&'static str),
    Press(Target),
    /// The control that had keyboard focus, with its text and selection as the key arrived.
    Focus { target: Target, state: Option<(u64, Option<[usize; 2]>)> },
    /// Typed after a held press in the same window: goes only where that press focused.
    AfterPress(u64),
}

struct Held {
    seq: u64,
    window: String,
    at: Instant,
    gesture: Gesture,
    aim: Aim,
}

struct Session {
    phase: Phase,
    epoch: u64,
    events: VecDeque<Held>,
    text_bytes: usize,
    first_at: Option<Instant>,
    taken_over: bool,
    host_ready: bool,
    restored: bool,
    ready_at: Option<Instant>,
    started: Option<Instant>,
    busy_until: Option<Instant>,
    reading: Option<Instant>,
    last: Option<(Instant, Instant)>,
    pressed: BTreeMap<u64, Option<Target>>,
    /// The last delivered press that targets a field, until its field has focus or `FOCUS_WAIT` passed: keys typed in
    /// that window meanwhile follow it.
    focusing: Option<(String, u64, Instant)>,
    pass: BTreeMap<String, VecDeque<String>>,
    delivered: usize,
    dropped: Vec<&'static str>,
}

static SESSION: Mutex<Session> = Mutex::new(Session {
    phase: Phase::Off,
    epoch: 0,
    events: VecDeque::new(),
    text_bytes: 0,
    first_at: None,
    taken_over: false,
    host_ready: false,
    restored: false,
    ready_at: None,
    started: None,
    busy_until: None,
    reading: None,
    last: None,
    pressed: BTreeMap::new(),
    focusing: None,
    pass: BTreeMap::new(),
    delivered: 0,
    dropped: Vec::new(),
});
/// Keys typed right after held keys that were dropped depended on them: they are dropped too, held or live, until a
/// press, a pause of MAX_GAP, or focus moving elsewhere.
struct Cut {
    window: String,
    focus: Option<String>,
    last: Instant,
}
static CUT: Mutex<Option<Cut>> = Mutex::new(None);
static CUTTING: AtomicBool = AtomicBool::new(false);
static CATCHING: AtomicBool = AtomicBool::new(false);
static ACTIVE: AtomicBool = AtomicBool::new(false);
static CATCH_EPOCH: AtomicU64 = AtomicU64::new(0);
static SEQ: AtomicU64 = AtomicU64::new(0);

fn session() -> std::sync::MutexGuard<'static, Session> {
    SESSION.lock().unwrap_or_else(|e| e.into_inner())
}

fn cut_after(window: &str, focus: Option<String>, at: Instant) {
    let mut c = CUT.lock().unwrap_or_else(|e| e.into_inner());
    let focus = match c.take() {
        Some(prev) if prev.window == window && focus.is_none() => prev.focus,
        _ => focus,
    };
    *c = Some(Cut { window: window.to_owned(), focus, last: at });
    CUTTING.store(true, Ordering::Release);
}

fn end_cut() {
    *CUT.lock().unwrap_or_else(|e| e.into_inner()) = None;
    CUTTING.store(false, Ordering::Release);
}

/// Whether a key at `at` in `window` continues keys that were dropped (with `focus`, when it is known); extends the
/// cut when it does.
fn continues_cut(window: &str, focus: Option<Option<&str>>, at: Instant) -> bool {
    if !CUTTING.load(Ordering::Acquire) {
        return false;
    }
    let mut c = CUT.lock().unwrap_or_else(|e| e.into_inner());
    let Some(cut) = c.as_mut() else { return false };
    if cut.window != window {
        return false;
    }
    let follows = at.saturating_duration_since(cut.last) <= MAX_GAP && focus.is_none_or(|now| cut.focus.as_deref().is_none_or(|f| Some(f) == now));
    if follows {
        cut.last = cut.last.max(at);
    } else {
        *c = None;
        CUTTING.store(false, Ordering::Release);
    }
    follows
}

/// Whether windows show the catcher: input is being held.
pub fn holding() -> bool {
    CATCHING.load(Ordering::Acquire)
}

impl Session {
    fn reset(&mut self, phase: Phase) {
        self.phase = phase;
        self.events.clear();
        self.text_bytes = 0;
        self.first_at = None;
        self.taken_over = false;
        self.host_ready = false;
        self.restored = false;
        self.ready_at = None;
        self.started = None;
        self.busy_until = None;
        self.reading = None;
        self.last = None;
        self.pressed.clear();
        self.focusing = None;
        self.pass.clear();
        self.delivered = 0;
        self.dropped.clear();
        CATCHING.store(matches!(phase, Phase::Holding | Phase::Discarding), Ordering::Release);
        ACTIVE.store(phase != Phase::Off, Ordering::Release);
        CATCH_EPOCH.store(self.epoch, Ordering::Release);
    }

    fn drop_event(&mut self, why: &'static str) {
        if let Some(e) = self.events.pop_front() {
            if let Gesture::Text(t) = &e.gesture {
                self.text_bytes = self.text_bytes.saturating_sub(t.0.len());
            }
            if matches!(e.gesture, Gesture::Press { .. }) {
                self.pressed.insert(e.seq, None);
            } else {
                cut_after(&e.window, None, e.at);
            }
            self.dropped.push(why);
        }
    }

    fn discard(&mut self, why: &'static str) {
        let n = self.events.len();
        if n > 0 {
            eprintln!("stella-engine: held input: dropped {n} events ({why})");
        }
        let live = self.taken_over;
        self.epoch += 1;
        self.reset(if live { Phase::Off } else { Phase::Discarding });
    }

    fn finish(&mut self) {
        if self.delivered > 0 || !self.dropped.is_empty() {
            let mut reasons: Vec<&str> = self.dropped.clone();
            reasons.sort_unstable();
            reasons.dedup();
            eprintln!("stella-engine: held input: delivered {} events to their own targets, dropped {}{}", self.delivered, self.dropped.len(), if reasons.is_empty() { String::new() } else { format!(" ({})", reasons.join(", ")) });
        }
        self.epoch += 1;
        self.reset(Phase::Off);
    }
}

/// The host VM goes dormant: input from now on is held for the next generation (a fresh session; anything left from an
/// earlier one is dropped).
pub fn begin() {
    let mut s = session();
    s.epoch += 1;
    s.reset(Phase::Holding);
    drop(s);
    crate::windows::wake_all();
}

/// A hibernation was abandoned before the VM went: the scene the input was aimed at is still the live one.
pub fn abandon() {
    let mut s = session();
    if s.phase == Phase::Holding {
        s.taken_over = true;
        s.host_ready = true;
        s.restored = true;
    }
    drop(s);
    crate::windows::wake_all();
}

/// The fresh generation's UI took over its windows.
pub fn taken_over() {
    let mut s = session();
    s.taken_over = true;
    let released = s.phase == Phase::Discarding;
    if released {
        s.epoch += 1;
        s.reset(Phase::Off);
    }
    drop(s);
    if released {
        crate::inputhook::ui_owned();
    }
    crate::windows::wake_all();
}

/// The fresh generation said it is ready (its services booted).
pub fn host_ready() {
    session().host_ready = true;
    crate::windows::wake_all();
}

/// The fresh generation's UI drew what it restores (the active conversation).
pub fn restored() {
    session().restored = true;
    crate::windows::wake_all();
}

fn os_key(s: &Win) -> Option<String> {
    crate::windows::os_key(s)
}

fn admit(s: &mut Session, window: String, gesture: Gesture, aim: Aim) -> Option<u64> {
    let bytes = match &gesture {
        Gesture::Text(t) => t.0.len(),
        _ => 0,
    };
    if s.events.len() >= MAX_EVENTS || s.text_bytes + bytes > MAX_TEXT_BYTES {
        s.discard("more input than a wake holds");
        return None;
    }
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let at = Instant::now();
    s.first_at.get_or_insert(at);
    s.text_bytes += bytes;
    s.events.push_back(Held { seq, window, at, gesture, aim });
    Some(seq)
}

fn arm_deadline(epoch: u64, after: Duration) {
    let _ = std::thread::Builder::new().name("held-input".into()).spawn(move || {
        std::thread::sleep(after);
        if session().epoch == epoch {
            crate::windows::wake_all();
        }
    });
}

fn key_name(ev: &KeyEvent) -> Option<(Gesture, Vec<String>)> {
    let m = ev.mods;
    match &ev.key {
        rune::Key::Text(text) if !m.cmd && !m.ctrl && !m.alt && !m.logo => {
            let sigs = text.chars().map(|c| c.to_lowercase().collect::<String>()).collect();
            Some((Gesture::Text(Secret(text.clone())), sigs))
        }
        rune::Key::Command(c) => Some((Gesture::Key { name: c.to_string(), shift: m.shift, ctrl: m.ctrl, alt: m.alt, logo: m.logo, cmd: m.cmd, command: true }, vec![sig(&ev.key)])),
        key => rune::dom_key(key).map(|name| (Gesture::Key { name: name.into_owned(), shift: m.shift, ctrl: m.ctrl, alt: m.alt, logo: m.logo, cmd: m.cmd, command: false }, vec![sig(key)])),
    }
}

fn sig(key: &rune::Key) -> String {
    rune::dom_key(key).unwrap_or_default().to_lowercase()
}

/// Scripted input (the control port) while input is held: a scripted paste reaches the focused field without a key
/// event, so its text is typed instead and is held and delivered like keys; a paste with no text is dropped.
pub fn scripted(events: Vec<Value>) -> Vec<Value> {
    if !ACTIVE.load(Ordering::Acquire) {
        return events;
    }
    events
        .into_iter()
        .filter_map(|e| {
            let paste = if e["type"] == "paste" {
                e.clone()
            } else if e["paste"].is_string() {
                json!({ "text": e["paste"] })
            } else if !e["paste"].is_null() {
                e["paste"].clone()
            } else {
                return Some(e);
            };
            let text = paste["text"].as_str().filter(|t| !t.is_empty())?;
            let mut typed = json!({ "type": "type", "text": text, "every": 0 });
            if let Some(t) = e.get("t").filter(|t| t.is_number()) {
                typed["t"] = t.clone();
            }
            Some(typed)
        })
        .collect()
}

/// Keys while input is held, taken before any element sees them. While held input is being delivered, the keys it
/// dispatches pass and real ones queue behind it, so typing stays in order.
pub fn key_capture(w: &mut Win, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let active = ACTIVE.load(Ordering::Acquire);
    if !active && !CUTTING.load(Ordering::Acquire) {
        return false;
    }
    let Some(window) = os_key(w) else { return false };
    if !active {
        return continues_cut(&window, Some(tx.focused()), Instant::now());
    }
    let mut s = session();
    match s.phase {
        Phase::Off => {
            drop(s);
            return continues_cut(&window, Some(tx.focused()), Instant::now());
        }
        Phase::Discarding => return true,
        Phase::Delivering => {
            if tx.physical_key().is_none()
                && let Some(q) = s.pass.get_mut(&window)
                && q.front() == Some(&sig(&ev.key))
            {
                q.pop_front();
                return false;
            }
        }
        Phase::Holding => {}
    }
    let Some((gesture, _)) = key_name(ev) else { return true };
    let after_press = s
        .events
        .iter()
        .rev()
        .find(|e| e.window == window && matches!(e.gesture, Gesture::Press { .. }))
        .map(|e| e.seq)
        .or_else(|| s.focusing.as_ref().filter(|(w, _, at)| *w == window && at.elapsed() < FOCUS_WAIT).map(|(_, seq, _)| *seq));
    let aim = match after_press {
        Some(p) => Aim::AfterPress(p),
        None if tx.focused().is_none() => Aim::Lost("no control had focus"),
        None => Aim::Pending,
    };
    let pending = matches!(aim, Aim::Pending);
    let first_of_run = s.phase == Phase::Holding && !matches!(s.events.back(), Some(prev) if prev.window == window && !matches!(prev.gesture, Gesture::Press { .. }));
    let epoch = s.epoch;
    let Some(seq) = admit(&mut s, window, gesture, aim) else { return true };
    let starting = s.events.len() == 1;
    drop(s);
    if starting {
        arm_deadline(epoch, PRESENT_DEADLINE);
    }
    if pending {
        let focused = tx.focused().map(str::to_owned);
        tx.read_elements(move |w: &mut Win, els: &[rune::ElementInfo], _tx: &mut Tx| {
            let aim = focused.as_deref().and_then(|k| els.iter().find(|e| e.focused && e.key.as_deref() == Some(k))).and_then(|e| {
                let target = engine::read(|eng| target_of(eng, w, e.key.as_deref()?, e.rect))?;
                let state = first_of_run.then(|| (hash(e.text.as_deref().unwrap_or("")), e.edit_range));
                Some(Aim::Focus { target, state })
            });
            settle_aim(epoch, seq, aim.unwrap_or(Aim::Lost("the focused control has no lasting identity")));
        });
    }
    #[cfg(feature = "js-vm")]
    crate::js_host::wake("input");
    true
}

fn settle_aim(epoch: u64, seq: u64, aim: Aim) {
    let mut s = session();
    if s.epoch != epoch {
        return;
    }
    if let Some(e) = s.events.iter_mut().find(|e| e.seq == seq) {
        e.aim = aim;
    }
}

/// A layer over the whole window that observes every press while input is held (Rune press observers do not consume),
/// noting the control the press would have reached in this frame.
pub fn catcher() -> El {
    let epoch = CATCH_EPOCH.load(Ordering::Acquire);
    rune::el().key(CATCHER_KEY).absolute(0.0, 0.0).w_full().h_full().raise().paint_order(i16::MAX).on_any_press(move |w: &mut Win, button: PointerButton, p: PointerEvent, tx: &mut Tx| {
        let (x, y) = (p.window_x, p.window_y);
        let Some(window) = os_key(w) else { return };
        let mut s = session();
        if s.epoch != epoch || s.phase != Phase::Holding {
            drop(s);
            crate::windows::wake_all();
            return;
        }
        let Some(seq) = admit(&mut s, window, Gesture::Press { button, x, y }, Aim::Pending) else { return };
        let starting = s.events.len() == 1;
        drop(s);
        if starting {
            arm_deadline(epoch, PRESENT_DEADLINE);
        }
        tx.elements_at_with(x, y, Pick::new().interactive(true), move |w: &mut Win, stack: Vec<rune::Picked>, _tx: &mut Tx| {
            let aim = match first_target(w, &stack) {
                Some(t) => Aim::Press(t),
                None => Aim::Lost("nothing under the press has a lasting identity"),
            };
            settle_aim(epoch, seq, aim);
        });
        #[cfg(feature = "js-vm")]
        crate::js_host::wake("input");
    })
}

/// An element of the frozen scene (the dormant or dead generation's, before the woken UI took over) raised an event: it
/// never reaches a host, which has no such element. A press on it is held, aimed at that element, unless the catcher
/// already holds the same press; a window whose GPU slept still hit-tests its last frame, which has no catcher until it
/// repaints.
pub fn frozen_event(node: u32, name: &str, tx: &mut Option<&mut Tx>) -> bool {
    if !holding() {
        return false;
    }
    let mut s = session();
    if s.phase != Phase::Holding || s.taken_over {
        return s.phase == Phase::Discarding;
    }
    if !matches!(name, "press" | "contextMenu") {
        return true;
    }
    let Some(tx) = tx.as_deref_mut() else { return true };
    let Some(p) = tx.press_point() else { return true };
    let (x, y) = (p.window_x, p.window_y);
    let window = engine::read(|e| e.tree.window_of(node).and_then(|w| e.windows.get(&w)).and_then(|slot| slot.handle.as_ref()).map(|h| h.key().to_owned()));
    let Some(window) = window else { return true };
    let button = if name == "contextMenu" { PointerButton::Secondary } else { PointerButton::Primary };
    let caught = s.events.iter().rev().find(|e| e.window == window && matches!(e.gesture, Gesture::Press { .. })).is_some_and(|e| {
        matches!(e.gesture, Gesture::Press { x: px, y: py, .. } if (px - x).abs() < 1.0 && (py - y).abs() < 1.0) && e.at.elapsed() < MAX_GAP
    });
    if caught {
        return true;
    }
    let epoch = s.epoch;
    let Some(seq) = admit(&mut s, window, Gesture::Press { button, x, y }, Aim::Pending) else { return true };
    let starting = s.events.len() == 1;
    drop(s);
    if starting {
        arm_deadline(epoch, PRESENT_DEADLINE);
    }
    let key = engine::read(|e| e.tree.get(node).map(|n| crate::view::rune_key(node, &n.props)));
    tx.read_elements(move |w: &mut Win, els: &[rune::ElementInfo], _tx: &mut Tx| {
        let aim = key.as_deref().and_then(|k| els.iter().find(|e| e.key.as_deref() == Some(k) && !e.exiting)).and_then(|e| engine::read(|eng| target_of(eng, w, e.key.as_deref()?, e.rect)));
        settle_aim(epoch, seq, aim.map(Aim::Press).unwrap_or(Aim::Lost("nothing under the press has a lasting identity")));
    });
    #[cfg(feature = "js-vm")]
    crate::js_host::wake("input");
    true
}

fn first_target(w: &Win, stack: &[rune::Picked]) -> Option<Target> {
    let picked = stack.iter().find(|p| !p.key().is_some_and(|k| FRAME_KEYS.contains(&k)))?;
    engine::read(|eng| target_of(eng, w, picked.key()?, picked.rect()))
}

fn hash(s: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut h);
    h.finish()
}

fn node_of(eng: &Engine, w: &Win, key: &str) -> Option<u32> {
    if let Some(n) = key.strip_prefix('n').and_then(|d| d.parse::<u32>().ok()) {
        return eng.tree.get(n).filter(|x| x.props.id.is_none()).map(|_| n);
    }
    let window = eng.window_now(w.node);
    let mut found = eng.tree.nodes.iter().filter(|(_, x)| x.props.id.as_deref() == Some(key)).map(|(n, _)| *n).filter(|n| eng.tree.window_of(*n) == Some(window));
    let one = found.next()?;
    found.next().is_none().then_some(one)
}

/// What makes a control the same one after the UI is rebuilt by another VM generation: its kind and declared names, the
/// text it shows, and the ids and input scopes (the conversation, the dialog) of everything it sits in.
fn target_of(eng: &Engine, w: &Win, key: &str, rect: [f32; 4]) -> Option<Target> {
    let node = node_of(eng, w, key)?;
    let n = eng.tree.get(node)?;
    let p = &n.props;
    let mut ident = format!("{:?}|{}|{}|{}|{}|{}|{}", n.kind, p.id.as_deref().unwrap_or(""), p.role.as_deref().unwrap_or(""), p.label.as_deref().unwrap_or(""), p.placeholder.as_deref().unwrap_or(""), p.name.as_deref().unwrap_or(""), p.secure);
    if n.kind != Kind::Input {
        ident.push('|');
        text_of(eng, node, &mut ident, &mut 0);
    }
    let anonymous = n.kind != Kind::Input && p.id.is_none() && p.label.is_none() && ident.ends_with('|');
    let mut at = n.parent;
    let mut scoped = false;
    for _ in 0..4096 {
        let Some(a) = eng.tree.get(at) else { break };
        if let Some(scope) = &a.props.input_scope {
            ident.push_str("@");
            ident.push_str(scope);
            scoped = true;
        }
        if let Some(id) = &a.props.id {
            ident.push('#');
            ident.push_str(id);
        }
        if at == 0 || a.parent == at {
            break;
        }
        at = a.parent;
    }
    if anonymous && !scoped {
        return None;
    }
    let field = n.kind == Kind::Input && !p.read_only && !p.disabled;
    Some(Target { ident, rect, field, secure: p.secure })
}

fn text_of(eng: &Engine, node: u32, out: &mut String, seen: &mut usize) {
    if *seen > 200 || out.len() > 512 {
        return;
    }
    *seen += 1;
    let Some(n) = eng.tree.get(node) else { return };
    if let Some(c) = &n.props.content {
        out.push_str(c);
    }
    if let Some(spans) = &n.props.spans {
        for r in spans {
            out.push_str(&r.t);
        }
    }
    for c in &n.children {
        text_of(eng, *c, out, seen);
    }
}

fn same_place(a: [f32; 4], b: [f32; 4]) -> bool {
    (a[0] - b[0]).abs() <= PLACE_TOLERANCE && (a[1] - b[1]).abs() <= PLACE_TOLERANCE && (a[2] - b[2]).abs() <= PLACE_TOLERANCE
}

/// Called from every window's poll on the window thread: moves the session along and dispatches the next held event
/// when it belongs to this window.
pub fn poll(w: &mut Win, tx: &mut Tx) {
    if !ACTIVE.load(Ordering::Acquire) {
        return;
    }
    let now = Instant::now();
    let mut s = session();
    match s.phase {
        Phase::Off | Phase::Discarding => return,
        Phase::Holding => {
            if s.first_at.is_some_and(|t| now.duration_since(t) > PRESENT_DEADLINE) && !(s.taken_over && s.host_ready) {
                let why = if s.taken_over { "the woken host did not get ready in time" } else { "the woken UI did not take over its windows in time" };
                s.discard(why);
                drop(s);
                crate::windows::repaint_all();
                return;
            }
            if !(s.taken_over && s.host_ready) {
                return;
            }
            let ready_at = *s.ready_at.get_or_insert(now);
            if !s.restored && now.duration_since(ready_at) < RESTORE_DEADLINE {
                let epoch = s.epoch;
                if ready_at == now {
                    arm_deadline(epoch, RESTORE_DEADLINE);
                }
                return;
            }
            s.phase = Phase::Delivering;
            s.started = Some(now);
            ACTIVE.store(true, Ordering::Release);
            CATCHING.store(false, Ordering::Release);
            if s.events.is_empty() {
                s.finish();
            } else {
                arm_deadline(s.epoch, REPLAY_DEADLINE);
            }
            drop(s);
            crate::inputhook::ui_owned();
            crate::windows::repaint_all();
            return;
        }
        Phase::Delivering => {}
    }
    drive(&mut s, w, tx, now);
}

fn drive(s: &mut Session, w: &mut Win, tx: &mut Tx, now: Instant) {
    if s.started.is_some_and(|t| now.duration_since(t) > REPLAY_DEADLINE) {
        while !s.events.is_empty() {
            s.drop_event("past the delivery deadline");
        }
    }
    if s.reading.is_some_and(|t| now.duration_since(t) < Duration::from_millis(250)) {
        return;
    }
    s.reading = None;
    if let Some(until) = s.busy_until {
        if now < until {
            tx.wake_after(until - now);
            return;
        }
        s.busy_until = None;
    }
    let here = os_key(w);
    loop {
        let Some(head) = s.events.front() else {
            if let Some((_, _, at)) = s.focusing
                && now.duration_since(at) < FOCUS_WAIT
            {
                tx.wake_after((FOCUS_WAIT - now.duration_since(at)).min(Duration::from_millis(100)));
                return;
            }
            s.finish();
            drop_lock_and_repaint();
            return;
        };
        let window = head.window.clone();
        let at = head.at;
        let aim = head.aim.clone();
        if matches!(head.gesture, Gesture::Press { .. }) {
            if CUT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|c| c.window == window) {
                end_cut();
            }
        } else if continues_cut(&window, None, at) {
            s.drop_event("it followed keys that were dropped");
            continue;
        }
        let alive = engine::read(|e| e.windows.values().any(|slot| slot.handle.as_ref().is_some_and(|h| h.key() == window)) || e.main_handle.as_ref().is_some_and(|h| h.key() == window));
        if !alive {
            s.drop_event("its window closed");
            continue;
        }
        match aim {
            Aim::Pending => {
                tx.wake_after(Duration::from_millis(16));
                return;
            }
            Aim::Lost(why) => {
                s.drop_event(why);
                continue;
            }
            Aim::AfterPress(p) if !matches!(s.pressed.get(&p), Some(Some(t)) if t.field) => {
                s.drop_event(if s.pressed.contains_key(&p) { "the press it followed did not focus a field" } else { "the press it followed is gone" });
                continue;
            }
            _ => {}
        }
        if here.as_deref() != Some(window.as_str()) {
            crate::windows::wake_os(&window);
            return;
        }
        let node = engine::read(|e| if w.main { e.main_node.unwrap_or(w.node) } else { e.window_now(w.node) });
        if crate::swap_view::waiting(node) {
            tx.wake_after(Duration::from_millis(16));
            return;
        }
        if let Some((last_at, last_real)) = s.last {
            let due = last_real + at.saturating_duration_since(last_at).min(MAX_GAP);
            if now < due {
                tx.wake_after(due - now);
                return;
            }
        }
        break;
    }
    s.reading = Some(now);
    let epoch = s.epoch;
    let press = match &s.events.front().map(|e| &e.gesture) {
        Some(Gesture::Press { x, y, .. }) => Some((*x, *y)),
        _ => None,
    };
    let focused = tx.focused().map(str::to_owned);
    match press {
        Some((x, y)) => tx.elements_at_with(x, y, Pick::new().interactive(true), move |w: &mut Win, stack: Vec<rune::Picked>, tx: &mut Tx| {
            if stack.iter().any(|p| p.key() == Some(CATCHER_KEY)) {
                let mut s = session();
                s.reading = None;
                tx.wake_after(Duration::from_millis(16));
                return;
            }
            let live = first_target(w, &stack);
            dispatch(epoch, w, tx, Live::Press(live));
        }),
        None => tx.read_elements(move |w: &mut Win, els: &[rune::ElementInfo], tx: &mut Tx| {
            let live = focused.as_deref().and_then(|k| els.iter().find(|e| e.focused && e.key.as_deref() == Some(k))).and_then(|e| {
                let t = engine::read(|eng| target_of(eng, w, e.key.as_deref()?, e.rect))?;
                Some((t, (hash(e.text.as_deref().unwrap_or("")), e.edit_range)))
            });
            dispatch(epoch, w, tx, Live::Focus(live, focused));
        }),
    }
}

enum Live {
    Press(Option<Target>),
    Focus(Option<(Target, (u64, Option<[usize; 2]>))>, Option<String>),
}

fn dispatch(epoch: u64, w: &mut Win, tx: &mut Tx, live: Live) {
    let mut s = session();
    if s.epoch != epoch || s.phase != Phase::Delivering {
        return;
    }
    s.reading = None;
    let now = Instant::now();
    let handle = engine::read(|e| if w.main { e.main_handle.clone() } else { e.windows.get(&e.window_now(w.node)).and_then(|slot| slot.handle.clone()) });
    let Some(handle) = handle else {
        s.drop_event("its window closed");
        tx.wake_after(Duration::from_millis(1));
        return;
    };
    match live {
        Live::Press(live) => {
            let Some(head) = s.events.front() else { return };
            let (seq, at, window_key) = (head.seq, head.at, head.window.clone());
            let Gesture::Press { button, x, y } = head.gesture else { return };
            let ok = match (&head.aim, &live) {
                (Aim::Press(want), Some(now_t)) => want.ident == now_t.ident && same_place(want.rect, now_t.rect),
                _ => false,
            };
            if !ok {
                s.drop_event("its control is not where it was");
                tx.wake_after(Duration::from_millis(1));
                return;
            }
            let target = live;
            s.events.pop_front();
            let script = match button {
                PointerButton::Secondary => json!([{ "type": "secondary-click", "x": x, "y": y, "hold": TAP_HOLD_S }]),
                PointerButton::Middle => json!([{ "type": "tap", "button": "middle", "x": x, "y": y, "hold": TAP_HOLD_S }]),
                _ => json!([{ "type": "tap", "x": x, "y": y, "hold": TAP_HOLD_S }]),
            };
            match handle.inject_script(script) {
                Ok(()) => {
                    s.delivered += 1;
                    s.focusing = target.as_ref().filter(|t| t.field).map(|_| (window_key.clone(), seq, now));
                    s.pressed.insert(seq, target);
                    s.busy_until = Some(now + TAP_SETTLE);
                    s.last = Some((at, now));
                    tx.wake_after(TAP_SETTLE);
                }
                Err(e) => {
                    eprintln!("stella-engine: held input: a verified press could not be dispatched: {e}");
                    s.pressed.insert(seq, None);
                    s.dropped.push("dispatch failed");
                }
            }
        }
        Live::Focus(live, focused) => {
            let want = match &s.events.front().map(|e| &e.aim) {
                Some(Aim::Focus { target, state }) => Some((target.clone(), *state)),
                Some(Aim::AfterPress(p)) => s.pressed.get(p).cloned().flatten().map(|t| (t, None)),
                _ => None,
            };
            let refused: Option<&'static str> = match (&want, &live) {
                (None, _) => Some("the press before it focused no field"),
                (_, None) => Some("no field is focused now"),
                (Some((want, _)), Some((now_t, _))) if want.ident != now_t.ident || want.secure != now_t.secure => Some("a different field is focused now"),
                (Some((want, _)), Some((now_t, _))) if !same_place(want.rect, now_t.rect) => Some("the field it was typed into moved"),
                (Some((_, Some(st))), Some((_, now_state))) if st != now_state => Some("the field it was typed into changed"),
                _ => None,
            };
            let head_aim_key = |e: &Held| match &e.aim {
                Aim::Focus { target, .. } => Some(target.ident.clone()),
                Aim::AfterPress(p) => Some(format!("after:{p}")),
                _ => None,
            };
            let Some(run_key) = s.events.front().and_then(head_aim_key) else { return };
            let awaited = match s.events.front().map(|e| &e.aim) {
                Some(Aim::AfterPress(p)) => s.focusing.as_ref().is_some_and(|(_, seq, at)| seq == p && now.duration_since(*at) < FOCUS_WAIT),
                _ => false,
            };
            if refused.is_some() && awaited {
                tx.wake_after(Duration::from_millis(16));
                return;
            }
            if refused.is_none() && awaited {
                s.focusing = None;
            }
            let window = s.events.front().map(|e| e.window.clone()).unwrap_or_default();
            let mut run: Vec<Held> = Vec::new();
            while let Some(e) = s.events.front() {
                if e.window != window || matches!(e.gesture, Gesture::Press { .. }) || head_aim_key(e).as_deref() != Some(run_key.as_str()) || (!run.is_empty() && matches!(e.aim, Aim::Focus { state: Some(_), .. })) {
                    break;
                }
                let e = s.events.pop_front().expect("front exists");
                if let Gesture::Text(t) = &e.gesture {
                    s.text_bytes = s.text_bytes.saturating_sub(t.0.len());
                }
                run.push(e);
            }
            let Some(last) = run.last() else { return };
            let at = last.at;
            if let Some(reason) = refused {
                for _ in &run {
                    s.dropped.push(reason);
                }
                cut_after(&window, focused, at);
                tx.wake_after(Duration::from_millis(1));
                return;
            }
            let mut script = Vec::new();
            let mut sigs = Vec::new();
            let mut t = Duration::ZERO;
            let mut prev: Option<Instant> = None;
            let mut first = true;
            let mut step = |at: Option<Instant>| {
                if !std::mem::take(&mut first) {
                    t += at.zip(prev).map_or(KEY_FLOOR, |(a, p)| a.saturating_duration_since(p)).clamp(KEY_FLOOR, MAX_GAP);
                }
                if at.is_some() {
                    prev = at;
                }
                t.as_secs_f64()
            };
            for e in &run {
                match &e.gesture {
                    Gesture::Text(text) => {
                        for (i, c) in text.0.chars().enumerate() {
                            let t = step((i == 0).then_some(e.at));
                            script.push(json!({ "type": "type", "text": c.to_string(), "every": 0, "t": t }));
                            sigs.push(c.to_lowercase().collect::<String>());
                        }
                    }
                    Gesture::Key { name, shift, ctrl, alt, logo, cmd, command } => {
                        let t = step(Some(e.at));
                        script.push(if *command { json!({ "type": "key", "name": name, "cmd": true, "shift": shift, "alt": alt, "t": t }) } else { json!({ "type": "key", "name": name, "shift": shift, "ctrl": ctrl, "alt": alt, "logo": logo, "cmd": cmd, "t": t }) });
                        sigs.push(name.to_lowercase());
                    }
                    Gesture::Press { .. } => {}
                }
            }
            let count = run.len();
            drop(run);
            let script = Value::Array(script);
            s.pass.entry(window).or_default().extend(sigs);
            let span = t;
            match handle.inject_script(script) {
                Ok(()) => {
                    s.delivered += count;
                    s.busy_until = Some(now + span + KEYS_SETTLE);
                    s.last = Some((at, now + span));
                    tx.wake_after(span + KEYS_SETTLE);
                }
                Err(e) => {
                    eprintln!("stella-engine: held input: verified keys could not be dispatched: {e}");
                    s.pass.clear();
                    for _ in 0..count {
                        s.dropped.push("dispatch failed");
                    }
                }
            }
        }
    }
}
fn drop_lock_and_repaint() {
    crate::windows::wake_all();
}
