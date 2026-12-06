//! Input that reaches a window while its host VM is hibernated, or before the woken generation owns the window again,
//! is held in arrival order and replayed into the same OS window once the fresh UI took it over, so a click or a key
//! that wakes the host lands on the UI that can act on it.
use rune::{El, KeyEvent, PointerButton, PointerEvent, Tx, WindowHandle};
use serde_json::{Value, json};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::windows::Win;

static HOLDING: AtomicBool = AtomicBool::new(false);
static HELD: Mutex<Vec<(WindowHandle, Value)>> = Mutex::new(Vec::new());
static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn holding() -> bool {
    HOLDING.load(Ordering::Acquire)
}

/// The host VM went dormant: every window's input is held from now until `replay`.
pub fn begin() {
    TAKEN_OVER.store(false, Ordering::Release);
    HOST_READY.store(false, Ordering::Release);
    RESTORED.store(false, Ordering::Release);
    DORMANCY.fetch_add(1, Ordering::AcqRel);
    HOLDING.store(true, Ordering::Release);
    repaint();
}

static TAKEN_OVER: AtomicBool = AtomicBool::new(false);
static HOST_READY: AtomicBool = AtomicBool::new(false);
static RESTORED: AtomicBool = AtomicBool::new(false);
static DEADLINE_ARMED: AtomicBool = AtomicBool::new(false);
static DORMANCY: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
/// How long held input waits for the woken UI to draw what it restores before it is replayed anyway.
const RESTORE_DEADLINE: std::time::Duration = std::time::Duration::from_secs(3);

/// The fresh generation's UI took over its windows.
pub fn taken_over() {
    TAKEN_OVER.store(true, Ordering::Release);
    try_replay();
}

/// The fresh generation said it is ready (its services booted).
pub fn host_ready() {
    HOST_READY.store(true, Ordering::Release);
    try_replay();
}

/// The fresh generation's UI drew what it restores (the active conversation), so held input lands where it was aimed.
pub fn restored() {
    RESTORED.store(true, Ordering::Release);
    try_replay();
}

fn try_replay() {
    if !holding() || !TAKEN_OVER.load(Ordering::Acquire) || !HOST_READY.load(Ordering::Acquire) {
        return;
    }
    if RESTORED.load(Ordering::Acquire) {
        replay();
        return;
    }
    if DEADLINE_ARMED.swap(true, Ordering::AcqRel) {
        return;
    }
    let dormancy = DORMANCY.load(Ordering::Acquire);
    let _ = std::thread::Builder::new().name("held-input".into()).spawn(move || {
        std::thread::sleep(RESTORE_DEADLINE);
        if DORMANCY.load(Ordering::Acquire) == dormancy {
            replay();
        }
    });
}

/// What arrived while held goes to the same OS windows, in order, once the fresh generation both owns its windows and
/// is ready; also when a hibernation is abandoned before the VM went.
pub fn replay() {
    if !HOLDING.swap(false, Ordering::AcqRel) {
        return;
    }
    crate::inputhook::ui_owned();
    TAKEN_OVER.store(false, Ordering::Release);
    HOST_READY.store(false, Ordering::Release);
    DEADLINE_ARMED.store(false, Ordering::Release);
    let held = std::mem::take(&mut *HELD.lock().unwrap_or_else(|e| e.into_inner()));
    repaint();
    if held.is_empty() {
        return;
    }
    let mut by_window: Vec<(WindowHandle, Vec<Value>)> = Vec::new();
    let mut dropped = 0;
    for (handle, mut event) in held {
        if event.get("dropped").is_some() || (event["type"] != "type" && event["type"] != "key" && event.get("key").is_none()) {
            dropped += 1;
            continue;
        }
        if let Some(o) = event.as_object_mut() {
            o.remove("seq");
        }
        match by_window.iter_mut().find(|(h, _)| h.key() == handle.key()) {
            Some((_, events)) => events.push(event),
            None => by_window.push((handle, vec![event])),
        }
    }
    if dropped > 0 {
        eprintln!("stella-engine: {dropped} presses held while the host was hibernated had no element under them to replay on");
    }
    for (handle, events) in by_window {
        let count = events.len();
        match handle.inject_script(Value::Array(events)) {
            Ok(()) => eprintln!("stella-engine: replayed {count} input events held while the host was hibernated"),
            Err(e) => eprintln!("stella-engine: {count} input events held while the host was hibernated could not be replayed: {e}"),
        }
    }
}

fn repaint() {
    crate::engine::with(|e| {
        for slot in e.windows.values_mut() {
            slot.dirty = true;
        }
    });
    crate::windows::wake_all();
}

fn hold(window: u32, mut event: Value) -> Option<u64> {
    let handle = crate::engine::read(|e| e.windows.get(&window).and_then(|w| w.handle.clone()))?;
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    event["seq"] = json!(seq);
    HELD.lock().unwrap_or_else(|e| e.into_inner()).push((handle, event));
    #[cfg(feature = "js-vm")]
    crate::js_host::wake("input");
    Some(seq)
}

/// Keys while held: taken before any element sees them.
pub fn key_capture(s: &mut Win, ev: &KeyEvent, _tx: &mut Tx) -> bool {
    if !holding() {
        return false;
    }
    let m = ev.mods;
    let event = match &ev.key {
        rune::Key::Text(text) if !m.cmd && !m.ctrl && !m.alt && !m.logo => json!({ "type": "type", "text": text, "every": 0 }),
        rune::Key::Command(c) => json!({ "type": "key", "name": c.to_string(), "cmd": true, "shift": m.shift, "alt": m.alt }),
        key => match rune::dom_key(key) {
            Some(name) => json!({ "type": "key", "name": name, "shift": m.shift, "ctrl": m.ctrl, "alt": m.alt, "logo": m.logo, "cmd": m.cmd }),
            None => return true,
        },
    };
    hold(s.node, event);
    true
}

const CATCHER_KEY: &str = "stella-held-input";
const FRAME_KEYS: [&str; 4] = [CATCHER_KEY, "stella-root", "stella-frame", "stella-band"];
/// How long a replayed press waits for its element to be shown by the fresh UI before it is dropped.
const TARGET_WAIT_S: f64 = 3.0;

/// A transparent layer over the whole window that takes every press while held. Each press is replayed on the element
/// that was under it (by key, once the fresh UI shows it), never blindly at a point of a different scene.
pub fn catcher() -> El {
    rune::el().key(CATCHER_KEY).absolute(0.0, 0.0).w_full().h_full().on_any_press(|s: &mut Win, button: PointerButton, p: PointerEvent, tx: &mut Tx| {
        let (x, y) = (p.window_x, p.window_y);
        let event = match button {
            PointerButton::Secondary => json!({ "type": "secondary-click" }),
            PointerButton::Middle => json!({ "type": "tap", "button": "middle" }),
            _ => json!({ "type": "tap" }),
        };
        let Some(seq) = hold(s.node, event) else { return };
        tx.read_elements(move |_s: &mut Win, els: &[rune::ElementInfo], _tx: &mut Tx| {
            let target = els.iter().rev().find(|e| {
                let [ex, ey, ew, eh] = e.rect;
                !e.exiting && x >= ex && y >= ey && x < ex + ew && y < ey + eh && e.key.as_deref().is_some_and(|k| !FRAME_KEYS.contains(&k))
            });
            let mut held = HELD.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((_, event)) = held.iter_mut().find(|(_, e)| e["seq"] == seq) {
                match target.and_then(|e| e.key.clone()) {
                    Some(key) => {
                        event["key"] = json!(key);
                        event["wait_s"] = json!(TARGET_WAIT_S);
                    }
                    None => event["dropped"] = json!(true),
                }
            }
        });
    })
}