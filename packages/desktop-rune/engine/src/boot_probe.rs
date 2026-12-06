//! `STELLA_RUNE_BOOT_TRACE=1` with a metrics file (`STELLA_RUNE_METRICS`): launch phases on one wall-clock timeline,
//! written to the metrics file as `{"metric":"boot","label":…,"at":…}` lines. Once the composer is drawn the probe
//! types one key into it and marks the frame that shows the host's commit for that key, then clears it again.

use std::io::Write;
use std::sync::{Mutex, OnceLock};

use rune::WindowHandle;

const COMPOSER: &str = "composer-input";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    Composer,
    Mounted,
    KeySent,
    Done,
}

struct Probe {
    file: Mutex<std::fs::File>,
    state: Mutex<(Stage, Option<(WindowHandle, String)>)>,
    once: Mutex<std::collections::HashSet<&'static str>>,
    typed: std::sync::atomic::AtomicUsize,
}

fn probe() -> Option<&'static Probe> {
    static P: OnceLock<Option<Probe>> = OnceLock::new();
    P.get_or_init(|| {
        if std::env::var("STELLA_RUNE_BOOT_TRACE").ok().as_deref() != Some("1") {
            return None;
        }
        let file = std::fs::OpenOptions::new().create(true).append(true).open(std::env::var("STELLA_RUNE_METRICS").ok()?).ok()?;
        Some(Probe { file: Mutex::new(file), state: Mutex::new((Stage::Composer, None)), once: Mutex::new(Default::default()), typed: Default::default() })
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

/// After the host's batch is applied: the composer's node, once it exists.
pub fn after_batch(e: &crate::engine::Engine) {
    let Some(p) = probe() else { return };
    let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
    if s.0 != Stage::Composer {
        return;
    }
    let found = e.tree.nodes.iter().find(|(id, n)| n.props.id.as_deref().is_some_and(|k| k.starts_with(COMPOSER)) && !crate::last_frame::is_ours(**id));
    let Some(key) = found.and_then(|(_, n)| n.props.id.clone()) else { return };
    let Some(handle) = e.main_handle.clone() else { return };
    s.0 = Stage::Mounted;
    s.1 = Some((handle, key));
    drop(s);
    mark("composer-mounted");
}

/// A drawn frame at `at`: the first one with the composer is "ui-ready", and the key goes in.
pub fn on_drawn(at: f64) {
    let Some(p) = probe() else { return };
    let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
    if s.0 != Stage::Mounted {
        return;
    }
    let Some((handle, key)) = s.1.clone() else { return };
    s.0 = Stage::KeySent;
    drop(s);
    mark_at("ui-ready", at, serde_json::Value::Null);
    p.typed.store(1, std::sync::atomic::Ordering::Relaxed);
    let sent = handle.inject_script(serde_json::json!([{ "type": "tap", "key": key }, { "type": "type", "text": "x", "every": 0 }]));
    mark_at("key-sent", crate::metrics::epoch_ms(), serde_json::json!({ "ok": sent.is_ok() }));
    let _ = std::thread::Builder::new().name("boot-probe".into()).spawn(move || {
        for _ in 0..200 {
            std::thread::sleep(std::time::Duration::from_millis(25));
            if p.state.lock().unwrap_or_else(|e| e.into_inner()).0 != Stage::KeySent {
                return;
            }
            p.typed.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let _ = handle.inject_script(serde_json::json!([{ "type": "type", "text": "x", "every": 0 }]));
        }
    });
}

/// A drawn frame at `at` that shows a commit acknowledging an `event` the engine sent the host.
pub fn on_acked(event: &str, at: f64, input_at: f64) {
    let Some(p) = probe() else { return };
    let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
    if s.0 != Stage::KeySent || event != "input" {
        return;
    }
    s.0 = Stage::Done;
    let handle = s.1.take();
    drop(s);
    mark_at("key-accepted", at, serde_json::json!({ "input_to_frame_ms": at - input_at }));
    if let Some((handle, _)) = handle {
        let typed = p.typed.load(std::sync::atomic::Ordering::Relaxed);
        let _ = handle.inject_script(serde_json::Value::Array((0..typed).map(|_| serde_json::json!({ "type": "key", "name": "Backspace" })).collect()));
    }
}