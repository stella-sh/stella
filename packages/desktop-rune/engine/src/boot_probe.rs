//! `STELLA_RUNE_BOOT_TRACE=1` with a metrics file (`STELLA_RUNE_METRICS`): launch phases on one wall-clock timeline,
//! written to the metrics file as `{"metric":"boot","label":…,"at":…}` lines. It only observes, unless
//! `STELLA_RUNE_BOOT_TRACE_KEY=1` (disposable test copies): then once the composer is drawn it types into it, marks the
//! frame that shows the host's commit of that key into the composer, and removes what it typed.

use std::io::Write;
use std::sync::{Mutex, OnceLock};

use rune::WindowHandle;

const COMPOSER: &str = "composer-input";

#[derive(Clone, Copy, PartialEq, Eq, Default)]
enum Stage {
    #[default]
    Composer,
    Mounted,
    KeySent,
    Accepted,
    Done,
}

#[derive(Default)]
struct State {
    stage: Stage,
    key: String,
    target: Option<(WindowHandle, String)>,
    ready: bool,
    before: String,
    latest: String,
    retypes: u32,
}

struct Probe {
    file: Mutex<std::fs::File>,
    state: Mutex<State>,
    once: Mutex<std::collections::HashSet<&'static str>>,
    types: bool,
}

fn probe() -> Option<&'static Probe> {
    static P: OnceLock<Option<Probe>> = OnceLock::new();
    P.get_or_init(|| {
        if std::env::var("STELLA_RUNE_BOOT_TRACE").ok().as_deref() != Some("1") {
            return None;
        }
        let file = std::fs::OpenOptions::new().create(true).append(true).open(std::env::var("STELLA_RUNE_METRICS").ok()?).ok()?;
        let types = std::env::var("STELLA_RUNE_BOOT_TRACE_KEY").is_ok_and(|v| v == "1");
        Some(Probe { file: Mutex::new(file), state: Mutex::default(), once: Mutex::new(Default::default()), types })
    })
    .as_ref()
}

pub fn enabled() -> bool {
    probe().is_some()
}

fn write(p: &Probe, mut v: serde_json::Value) {
    v["metric"] = "boot".into();
    if let Ok(mut line) = serde_json::to_vec(&v) {
        line.push(b'\n');
        let _ = p.file.lock().unwrap_or_else(|e| e.into_inner()).write_all(&line);
    }
}

/// A phase reached at `at` (epoch ms); `extra` adds fields such as a build's timings.
pub fn mark_at(label: &str, at: f64, extra: serde_json::Value) {
    let Some(p) = probe() else { return };
    let mut v = serde_json::json!({ "label": label, "at": at, "since_main_ms": at - crate::metrics::process_start_epoch() });
    if let (Some(o), serde_json::Value::Object(extra)) = (v.as_object_mut(), extra) {
        o.extend(extra);
    }
    write(p, v);
}

pub fn mark(label: &str) {
    if enabled() {
        mark_at(label, crate::metrics::epoch_ms(), serde_json::Value::Null);
    }
}

/// `mark`, the first time only.
pub fn first(label: &'static str) {
    let Some(p) = probe() else { return };
    if p.once.lock().unwrap_or_else(|e| e.into_inner()).insert(label) {
        mark_at(label, crate::metrics::epoch_ms(), serde_json::Value::Null);
    }
}

/// After the host's batch is applied: the composer's node once it exists, and with the active key probe, whether the
/// host committed the probe's key into that same control (its value grew by the typed "x"s).
pub fn after_batch(e: &crate::engine::Engine) {
    let Some(p) = probe() else { return };
    let found = e.tree.nodes.iter().find(|(id, n)| n.props.id.as_deref().is_some_and(|k| k.starts_with(COMPOSER)) && !crate::last_frame::is_ours(**id));
    let Some((_, node)) = found else { return };
    let value = node.props.value.clone().unwrap_or_default();
    if !node.props.read_only {
        first("composer-editable");
    }
    let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
    s.latest = value.clone();
    match s.stage {
        Stage::Composer => {
            let Some(key) = node.props.id.clone() else { return };
            s.stage = Stage::Mounted;
            s.target = e.main_handle.clone().map(|h| (h, key.clone()));
            s.key = key;
            s.before = value;
            drop(s);
            mark("composer-mounted");
        }
        Stage::Mounted if s.target.is_none() => {
            let key = s.key.clone();
            s.target = e.main_handle.clone().map(|h| (h, key));
            s.before = value;
        }
        Stage::KeySent if typed_by_probe(&s.before, &value) => s.stage = Stage::Accepted,
        _ => {}
    }
}

/// `now` is `before` followed by one or more of the probe's "x".
fn typed_by_probe(before: &str, now: &str) -> bool {
    now.strip_prefix(before).is_some_and(|added| !added.is_empty() && added.bytes().all(|b| b == b'x'))
}

/// A drawn frame at `at`: the first one with the composer is "ui-ready" (and, with the key probe, the key goes in);
/// the first one after the host committed that key into the composer is "key-accepted".
pub fn on_drawn(at: f64) {
    let Some(p) = probe() else { return };
    let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
    match s.stage {
        Stage::Mounted => {
            if !s.ready {
                s.ready = true;
                mark_at("ui-ready", at, serde_json::Value::Null);
            }
            if !p.types {
                s.stage = Stage::Done;
                return;
            }
            let Some((handle, key)) = s.target.clone() else { return };
            s.stage = Stage::KeySent;
            let sent = handle.inject_script(serde_json::json!([{ "type": "tap", "key": key }, { "type": "type", "text": "x", "every": 0 }]));
            drop(s);
            mark_at("key-sent", crate::metrics::epoch_ms(), serde_json::json!({ "ok": sent.is_ok() }));
            let _ = std::thread::Builder::new().name("boot-probe".into()).spawn(move || retype(p, handle));
        }
        Stage::Accepted => {
            s.stage = Stage::Done;
            let retypes = s.retypes;
            drop(s);
            mark_at("key-accepted", at, serde_json::json!({ "retypes": retypes }));
            // Rune's own launch marks (event loop, GPU adapter/device/surface, CPU-first frames, handover) on the
            // same timeline, so a launch can be split between the host's commits and the window's frames.
            for (name, when) in rune::marks::marks() {
                mark_at(&format!("rune:{name}"), crate::metrics::epoch_of(when), serde_json::Value::Null);
            }
        }
        _ => {}
    }
}

/// Types "x" again until the host has taken one (the first may land before the composer has focus), then removes
/// exactly the "x"s that reached the composer, and only while its value is what it was plus those.
fn retype(p: &'static Probe, handle: WindowHandle) {
    for _ in 0..200 {
        std::thread::sleep(std::time::Duration::from_millis(25));
        let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
        if s.stage != Stage::KeySent {
            break;
        }
        s.retypes += 1;
        let _ = handle.inject_script(serde_json::json!([{ "type": "type", "text": "x", "every": 0 }]));
    }
    std::thread::sleep(std::time::Duration::from_millis(500));
    let s = p.state.lock().unwrap_or_else(|e| e.into_inner());
    if typed_by_probe(&s.before, &s.latest) {
        let extra = s.latest.len() - s.before.len();
        let _ = handle.inject_script(serde_json::Value::Array((0..extra).map(|_| serde_json::json!({ "type": "key", "name": "Backspace" })).collect()));
    }
}