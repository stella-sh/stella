use std::cell::RefCell;
use std::collections::HashMap;
use std::io::Write;
use std::sync::{Arc, Mutex, mpsc};

use rune::{Tx, Waker, WindowHandle};

use crate::metrics::{METRICS, epoch_ms, epoch_of};
use crate::protocol::Msg;
use crate::tree::Tree;

pub enum WinCmd {
    Req(Option<u64>, serde_json::Value),
}

#[derive(Default)]
pub struct WinSlot {
    pub handle: Option<WindowHandle>,
    pub waker: Option<Waker>,
    pub dirty: bool,
    pub committed: bool,
    pub cmds: Vec<WinCmd>,
    pub is_main: bool,
    pub applied: Applied,
    pub fonts_applied: usize,
    pub families_applied: u64,
    // Size belongs to the native surface; whether it has been sent belongs to this node.
    pub size: Option<(f32, f32)>,
    pub size_reported: bool,
    pub resized_at: Option<std::time::Instant>,
    pub split_drag_at: Option<std::time::Instant>,
    pub focused: bool,
    pub focus: Option<crate::swap_view::Seen>,
    pub typed: HashMap<u32, String>,
    pub swap_view: Option<crate::swap_view::View>,
    pub shown_through_wake: Option<std::time::Instant>,
    pub baked: Option<String>,
    #[cfg(target_os = "linux")]
    pub smoothing_scale: Option<f64>,
}

pub type SizeLimits = (Option<[f32; 2]>, Option<[f32; 2]>);

#[derive(Default, PartialEq, Clone)]
pub struct Applied {
    pub title: Option<String>,
    pub size: Option<(f32, f32)>,
    pub visible: Option<bool>,
    pub on_top: Option<bool>,
    pub position: Option<[i32; 2]>,
    pub dark: Option<Option<bool>>,
    pub titlebar: Option<f32>,
    pub click_through: Option<bool>,
    pub content_protection: Option<bool>,
    pub font_smoothing: Option<Option<String>>,
    pub size_limits: Option<SizeLimits>,
}

pub struct Engine {
    pub tree: Tree,
    pub rx: Option<mpsc::Receiver<Msg>>,
    pub windows: HashMap<u32, WinSlot>,
    pub main_node: Option<u32>,
    pub rebound: HashMap<u32, u32>,
    pub main_handle: Option<WindowHandle>,
    pub main_waker: Arc<Mutex<Option<Waker>>>,
    pub blobs: HashMap<u32, Arc<[u8]>>,
    pub fonts: Vec<rune::text::FontBytes>,
    pub font_files: HashMap<String, (u64, Option<std::time::SystemTime>)>,
    pub families: Option<(String, String)>,
    pub families_gen: u64,
    pub color_motion: Option<f32>,
    pub ts_dead: bool,
    pub first_commit: bool,
    pub swap_settle: Option<(std::time::Instant, u64)>,
    pub child: Option<std::process::Child>,
    pub scrolled: HashMap<u32, [f32; 4]>,
}

impl Engine {
    pub fn window_now(&self, node: u32) -> u32 {
        self.rebound.get(&node).copied().unwrap_or(node)
    }

    fn new() -> Self {
        Engine {
            tree: Tree::new(),
            rx: None,
            windows: HashMap::new(),
            rebound: HashMap::new(),
            main_node: None,
            main_handle: None,
            main_waker: Arc::new(Mutex::new(None)),
            blobs: HashMap::new(),
            fonts: Vec::new(),
            font_files: HashMap::new(),
            families: None,
            families_gen: 0,
            color_motion: None,
            ts_dead: false,
            first_commit: false,
            swap_settle: None,
            child: None,
            scrolled: HashMap::new(),
        }
    }
}

thread_local! {
    pub static ENGINE: RefCell<Engine> = RefCell::new(Engine::new());
}

pub fn with<R>(f: impl FnOnce(&mut Engine) -> R) -> R {
    ENGINE.with(|e| f(&mut e.borrow_mut()))
}

pub fn read<R>(f: impl FnOnce(&Engine) -> R) -> R {
    ENGINE.with(|e| f(&e.borrow()))
}

pub fn try_touch(id: u32) {
    ENGINE.with(|e| {
        if let Ok(mut e) = e.try_borrow_mut() {
            e.tree.touch(id);
        }
    });
}

pub fn set_out(w: Box<dyn Write + Send>) {
    crate::to_host::start(w);
}

pub fn send(v: serde_json::Value) {
    send_keyed(v, None);
}

fn send_keyed(v: serde_json::Value, key: Option<crate::to_host::Key>) {
    let mut line = v.to_string().into_bytes();
    line.push(b'\n');
    if !crate::to_host::push(line, key) {
        ENGINE.with(|e| {
            if let Ok(mut e) = e.try_borrow_mut() {
                e.ts_dead = true;
            }
        });
    }
}

const ACKED_EVENTS: &[&str] = &[
    "press", "doublePress", "dismiss", "input", "submit", "key", "keyRaw", "paste", "link", "linkContextMenu", "contextMenu", "dropFiles", "dropText", "focus",
    "focusWithin", "selection",
];

pub fn element_event(node: u32, name: &str, extra: serde_json::Value, mut tx: Option<&mut Tx>) {
    if crate::dormant_input::frozen_event(node, name, &mut tx) {
        return;
    }
    let input = tx.and_then(|t| t.input_time()).map(epoch_of);
    if input.is_some() {
        crate::swap_view::USER_INPUT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
    let Some(node) = crate::last_frame::host_node(node, name) else {
        crate::last_frame::queue_event(node, name, &extra);
        return;
    };
    let now = epoch_ms();
    let seq = {
        let mut m = METRICS.lock().unwrap_or_else(|e| e.into_inner());
        m.event_seq += 1;
        let seq = m.event_seq;
        if ACKED_EVENTS.contains(&name) {
            m.remember_event(seq, input.unwrap_or(now), now, name);
        }
        seq
    };
    let mut v = serde_json::json!({ "t": "ev", "n": node, "e": name, "seq": seq, "at": now, "input": input });
    if let (Some(o), serde_json::Value::Object(extra)) = (v.as_object_mut(), extra) {
        o.extend(extra);
    }
    let key = crate::to_host::SUPERSEDED.iter().find(|k| **k == name).map(|k| (node, *k));
    send_keyed(v, key);
}

pub fn reply_any_thread(rid: Option<u64>, result: Result<serde_json::Value, String>) {
    match (rid, result) {
        (Some(rid), Ok(value)) => crate::windows::send_any_thread(serde_json::json!({ "t": "reply", "rid": rid, "ok": true, "value": value })),
        (Some(rid), Err(error)) => crate::windows::send_any_thread(serde_json::json!({ "t": "reply", "rid": rid, "ok": false, "error": error })),
        (None, Err(e)) => eprintln!("stella-engine: command failed: {e}"),
        (None, Ok(_)) => {}
    }
}

pub fn reply(rid: Option<u64>, result: Result<serde_json::Value, String>) {
    let Some(rid) = rid else {
        if let Err(e) = result {
            eprintln!("stella-engine: command failed: {e}");
        }
        return;
    };
    send(match result {
        Ok(value) => serde_json::json!({ "t": "reply", "rid": rid, "ok": true, "value": value }),
        Err(error) => serde_json::json!({ "t": "reply", "rid": rid, "ok": false, "error": error }),
    });
}

pub fn window_event(node: u32, kind: &str, extra: serde_json::Value) {
    let Some(node) = crate::last_frame::host_node(node, kind) else { return };
    let id = read(|e| e.tree.get(node).and_then(|n| n.props.id.clone()));
    let mut v = serde_json::json!({ "t": "window", "id": id, "n": node, "kind": kind });
    if let (Some(o), serde_json::Value::Object(extra)) = (v.as_object_mut(), extra) {
        o.extend(extra);
    }
    send(v);
}

pub fn wake(node: u32) {
    let w = read(|e| e.windows.get(&node).and_then(|s| s.waker.clone()));
    if let Some(w) = w {
        w();
    }
}

pub fn utf16_of(s: &str, byte: usize) -> usize {
    let end = byte.min(s.len());
    if s.is_ascii() {
        return end;
    }
    s[..end].encode_utf16().count()
}

pub fn byte_of(s: &str, u16: usize) -> usize {
    let mut n = 0;
    for (i, c) in s.char_indices() {
        if n >= u16 {
            return i;
        }
        n += c.len_utf16();
    }
    s.len()
}
