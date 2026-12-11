//! The engine's handles on one page of the web host: `RemoteView` (its page, with a wry-like
//! API, as `webview` drives every OS's views) and `Child` (where it shows: its subsurface on the
//! engine window, through `crate::nest`).

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::c_void;

use serde_json::{Value, json};

use super::{nest, send, wire};

thread_local! {
    /// Each page's URL as its web host last told it, by view.
    static URLS: RefCell<HashMap<u32, String>> = RefCell::new(HashMap::new());
    /// Snapshots waiting for the web host, by id.
    static SNAPS: RefCell<HashMap<u64, Box<dyn FnOnce(Option<image::RgbaImage>)>>> = RefCell::new(HashMap::new());
    static NEXT_SNAP: Cell<u64> = const { Cell::new(1) };
}

/// A page in the web host `generation`, as view `n` (the node it was born for).
pub struct RemoteView {
    pub n: u32,
    pub generation: u64,
}

impl RemoteView {
    fn send(&self, mut v: Value) {
        v["n"] = json!(self.n);
        send(self.generation, v, Vec::new());
    }

    pub fn evaluate_script(&self, js: &str) -> Result<(), String> {
        self.send(json!({ "t": "eval", "js": js }));
        Ok(())
    }

    pub fn load_url(&self, url: &str) -> Result<(), String> {
        self.send(json!({ "t": "load", "url": url }));
        Ok(())
    }

    pub fn load_html(&self, html: &str) -> Result<(), String> {
        let fd = wire::memfd("stella-html", html.as_bytes()).map_err(|e| e.to_string())?;
        send(self.generation, json!({ "t": "loadHtml", "n": self.n }), vec![fd]);
        Ok(())
    }

    pub fn reload(&self) -> Result<(), String> {
        self.send(json!({ "t": "reload" }));
        Ok(())
    }

    pub fn zoom(&self, z: f64) -> Result<(), String> {
        self.send(json!({ "t": "zoom", "z": z }));
        Ok(())
    }

    pub fn focus(&self) { self.send(json!({ "t": "focus" })); }

    /// The page's URL, as the web host last told it.
    pub fn url(&self) -> Result<String, String> { URLS.with(|u| u.borrow().get(&self.n).cloned()).ok_or_else(|| "no URL yet".to_string()) }

    /// Wry's; the place and visibility are `Child`'s.
    pub fn set_bounds<T>(&self, _: T) -> Result<(), String> { Ok(()) }

    pub fn set_visible(&self, _: bool) -> Result<(), String> { Ok(()) }

    /// The page's visible pixels.
    pub fn snapshot(&self, done: impl FnOnce(Option<image::RgbaImage>) + 'static) {
        let id = NEXT_SNAP.with(|n| n.replace(n.get() + 1));
        SNAPS.with(|s| s.borrow_mut().insert(id, Box::new(done)));
        self.send(json!({ "t": "snapshot", "id": id }));
        if super::generation() != Some(self.generation) {
            snapshot_done(id, None);
        }
    }

    pub fn debug(&self, what: &str) { self.send(json!({ "t": "debug", "what": what })); }
}

impl Drop for RemoteView {
    fn drop(&mut self) {
        self.send(json!({ "t": "close" }));
        let _ = URLS.try_with(|u| u.borrow_mut().remove(&self.n));
    }
}

pub fn set_url(n: u32, url: Option<String>) {
    URLS.with(|u| match url {
        Some(url) => drop(u.borrow_mut().insert(n, url)),
        None => drop(u.borrow_mut().remove(&n)),
    });
}

/// The web host's answer to a snapshot: unpremultiplied RGBA in `fd`, `w`×`h`.
pub fn snapshot_reply(v: &Value, fd: Option<std::os::fd::OwnedFd>) {
    let id = v.get("id").and_then(Value::as_u64).unwrap_or(0);
    let (w, h) = (v.get("w").and_then(Value::as_u64).unwrap_or(0) as u32, v.get("h").and_then(Value::as_u64).unwrap_or(0) as u32);
    let image = fd.and_then(|fd| wire::read_all(fd).ok()).and_then(|px| image::RgbaImage::from_raw(w, h, px));
    snapshot_done(id, image);
}

fn snapshot_done(id: u64, image: Option<image::RgbaImage>) {
    if let Some(done) = SNAPS.with(|s| s.borrow_mut().remove(&id)) {
        done(image);
    }
}

/// Answers every snapshot still waiting (its web host is gone).
pub fn snapshots_gone() {
    let waiting: Vec<_> = SNAPS.with(|s| s.borrow_mut().drain().map(|(_, d)| d).collect());
    for done in waiting {
        done(None);
    }
}

/// Where view `n` shows: a subsurface of its engine window's surface.
pub struct Child {
    n: u32,
    generation: u64,
    parent: Cell<*mut c_void>,
    at: Cell<(i32, i32)>,
    size: Cell<(i32, i32)>,
    shown: Cell<bool>,
    /// The web host's window has been shown (GTK maps it once; hiding is the subsurface's).
    mapped: Cell<bool>,
    /// GTK's scale for the page's window, as the web host told it.
    scale: Cell<i32>,
}

impl Child {
    pub fn new(n: u32, generation: u64, parent: *mut c_void) -> Self {
        Self { n, generation, parent: Cell::new(parent), at: Cell::new((0, 0)), size: Cell::new((0, 0)), shown: Cell::new(false), mapped: Cell::new(false), scale: Cell::new(1) }
    }

    fn send(&self, mut v: Value) {
        v["n"] = json!(self.n);
        send(self.generation, v, Vec::new());
    }

    pub fn scale(&self) -> i32 { self.scale.get().max(1) }

    pub fn set_scale(&self, k: i32) { self.scale.set(k.max(1)) }

    /// The colour under the page, until it draws.
    pub fn set_background(&self, color: Option<[u8; 4]>) { self.send(json!({ "t": "background", "color": color })); }

    /// The engine window surface it belongs to; whether it changed (it hides until shown again).
    pub fn set_parent(&self, parent: *mut c_void) -> bool {
        if self.parent.get() == parent {
            return false;
        }
        self.set_visible(false);
        self.parent.set(parent);
        true
    }

    /// Places it at `(x, y)` in the engine window's logical units, `w`×`h`; whether it moved.
    pub fn set_bounds(&self, x: i32, y: i32, w: i32, h: i32) -> bool {
        let (w, h) = (w.max(1), h.max(1));
        if self.size.get() != (w, h) {
            self.size.set((w, h));
            self.send(json!({ "t": "size", "w": w, "h": h }));
        }
        if self.at.get() != (x, y) {
            self.at.set((x, y));
            if let Some(nest) = nest() {
                nest.move_to(self.n, x, y);
            }
            return self.shown.get();
        }
        false
    }

    pub fn move_to(&self, x: i32, y: i32) {
        if self.at.get() == (x, y) {
            return;
        }
        self.at.set((x, y));
        if let Some(nest) = nest() {
            nest.move_to(self.n, x, y);
        }
    }

    /// Has the engine surface's next commit redraw the page's box ([`crate::nest::Nest::damage_under`]).
    pub fn damage_under(&self) {
        if !self.shown.get() || !slot_damage() {
            return;
        }
        if let Some(nest) = nest() {
            let (w, h) = self.size.get();
            nest.damage_under(self.n, w, h);
        }
    }

    /// Shows or hides it; a shown one appears with the engine surface's next commit.
    pub fn set_visible(&self, visible: bool) {
        if self.shown.get() == visible {
            return;
        }
        self.shown.set(visible);
        if visible && !self.mapped.get() {
            self.mapped.set(true);
            self.send(json!({ "t": "visible", "on": true }));
        }
        let Some(nest) = nest() else { return };
        if visible && !self.parent.get().is_null() {
            let (x, y) = self.at.get();
            nest.show(self.n, self.parent.get(), x, y);
        } else {
            nest.hide(self.n);
        }
    }

    /// What of it shows (device-pixel rows at `scale` pixels a point, or `None`: all) and where
    /// it takes the pointer (logical rows; `None`: everywhere).
    pub fn set_mask(&self, shows: Option<(Vec<[i32; 4]>, f64)>, input: Option<Vec<[i32; 4]>>) {
        match shows {
            Some((rows, scale)) => self.send(json!({ "t": "mask", "shows": rows, "scale": scale })),
            None => self.send(json!({ "t": "mask" })),
        }
        if let Some(nest) = nest() {
            nest.set_input(self.n, input);
        }
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        if let Some(nest) = nest() {
            nest.forget(self.n);
        }
    }
}

/// `STELLA_WEB_SLOT_DAMAGE=0` stops [`Child::damage_under`], to compare against.
fn slot_damage() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("STELLA_WEB_SLOT_DAMAGE").is_none_or(|v| v != "0"))
}
