//! The C API the phone app links (`include/stella_mobile_engine.h`).
//!
//! Threads: `sme_push` from any thread (the JS thread); everything else on the main thread,
//! where the `LayerHost` and the engine's thread-local state live. Engine events (the JSON lines
//! the desktop host reads) and native messages (text fields, haptics, ...) come back through
//! the callbacks given to `sme_init`, on the main thread.

#![allow(unsafe_code)]
#![allow(clippy::missing_safety_doc)]

use std::ffi::c_void;
use std::io::Write;
use std::sync::{Arc, Mutex, OnceLock, mpsc};

use rune::embed::LayerHost;
use rune::{TouchPhase, Waker};
use serde_json::json;

use crate::engine;
use crate::protocol::Msg;
use crate::windows::{self, Win};

pub type EventCb = extern "C" fn(ctx: *mut c_void, json: *const u8, len: usize);
pub type WakeCb = extern "C" fn(ctx: *mut c_void);

/// The bridge's sending end and the main window's waker, shared with the JS thread.
struct Bridge {
    tx: Mutex<mpsc::Sender<Msg>>,
    waker: Arc<Mutex<Option<Waker>>>,
}

static BRIDGE: OnceLock<Bridge> = OnceLock::new();

/// Engine → TS lines, handed to the app's event callback one line at a time.
struct LineOut {
    cb: EventCb,
    ctx: usize,
    buf: Vec<u8>,
}

impl Write for LineOut {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.buf.extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        while let Some(i) = self.buf.iter().position(|c| *c == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=i).collect();
            (self.cb)(self.ctx as *mut c_void, line.as_ptr(), line.len() - 1);
        }
        Ok(())
    }
}

/// Sets up the engine on the main thread: `events` gets engine → TS JSON lines, `native` the
/// engine's messages for the app. Once per process, before `sme_create`: a later call changes
/// nothing, so the bridge JS pushes into stays the one the engine reads (an Android activity
/// the system recreates comes back to the same engine).
#[unsafe(no_mangle)]
pub extern "C" fn sme_init(events: EventCb, native: EventCb, ctx: *mut c_void) {
    let (tx, rx) = mpsc::channel();
    let waker: Arc<Mutex<Option<Waker>>> = Arc::new(Mutex::new(None));
    if BRIDGE.set(Bridge { tx: Mutex::new(tx), waker: waker.clone() }).is_err() {
        eprintln!("stella-mobile-engine: sme_init called again; keeping the engine as it is");
        return;
    }
    engine::set_out(Box::new(LineOut { cb: events, ctx: ctx as usize, buf: Vec::new() }));
    crate::native::set_callback(native, ctx);
    engine::with(|e| {
        e.rx = Some(rx);
        e.main_waker = waker;
    });
    crate::metrics::mark_process_start();
    // Before any shader is made: Stella's effects are WGSL text, which Rune's own backends compile through this.
    rune_gpu::register_wgsl_compiler();
    // The GPU work and time counters (`sme_gpu_busy_us`, the frame trace) are off until asked for.
    #[cfg(target_vendor = "apple")]
    rune_gpu::work::enable();
}

/// Hands the engine frames from the TS side: one or more `[u32 LE length][ops…]` frames, as
/// the desktop host writes them to its pipe. Any thread; the bytes are copied.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sme_push(bytes: *const u8, len: usize) {
    let Some(b) = BRIDGE.get() else { return };
    if bytes.is_null() || len == 0 {
        return;
    }
    // SAFETY: the caller passes `len` readable bytes.
    let data = unsafe { std::slice::from_raw_parts(bytes, len) };
    let tx = b.tx.lock().unwrap_or_else(|e| e.into_inner()).clone();
    crate::protocol::read_loop(data, tx, b.waker.clone());
}

/// `views.deliver` (`{id, messages}`, JSON) from the JS thread straight to the view's run, which
/// queues the messages for its own thread. Through the bridge they would wait for the next display
/// frame's poll, so a `useFrame` view would lose a frame on every step. Any thread.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sme_views_deliver(json: *const u8, len: usize) {
    if json.is_null() || len == 0 {
        return;
    }
    // SAFETY: the caller passes `len` readable bytes.
    let data = unsafe { std::slice::from_raw_parts(json, len) };
    match serde_json::from_slice::<serde_json::Value>(data) {
        Ok(v) => crate::views::command("views.deliver", None, &v),
        Err(e) => eprintln!("stella-mobile-engine: views.deliver: {e}"),
    }
}

/// The JS was stopped for a new run (`App.reload`): what the old run mounted leaves the tree, as
/// its own `render(null)` would, after anything it sent last. The new run's window then becomes
/// the main one even when the old run couldn't unmount (it failed, or showed its error screen).
#[unsafe(no_mangle)]
pub extern "C" fn sme_reset_tree() {
    let Some(b) = BRIDGE.get() else { return };
    let tx = b.tx.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let _ = tx.send(Msg::Batch(vec![crate::protocol::Op::Cmd(json!({ "cmd": crate::windows::RESET_TREE }))], crate::metrics::epoch_ms()));
    if let Some(w) = b.waker.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        w();
    }
}

/// The shared texts the engine keeps for the JS (`{"$text": id}`), and their UTF-8 bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sme_kept_texts(count: *mut u64, bytes: *mut u64) {
    let (n, b) = crate::protocol::kept_texts();
    // SAFETY: the caller passes writable pointers or null.
    unsafe {
        if let Some(c) = count.as_mut() {
            *c = n as u64;
        }
        if let Some(c) = bytes.as_mut() {
            *c = b as u64;
        }
    }
}

/// One Metal layer (iOS) or `ANativeWindow` (Android) showing the main window.
pub struct Host {
    host: LayerHost<Win>,
    /// The `ANativeWindow` the host draws into, held (acquired) until its surface is detached.
    #[cfg(target_os = "android")]
    window: *mut c_void,
}

#[repr(C)]
pub struct SmeFrame {
    pub drew: bool,
    pub animating: bool,
    /// Seconds until the engine wants another frame (negative: none scheduled).
    pub wake_after: f64,
    pub cpu_us: u64,
    /// A finger, momentum or a glide moves a scroll viewport: the display link's fast rate.
    pub scrolling: bool,
}

/// Process-wide engine settings both phones take before their host is made; `font` is the
/// platform's fallback text family.
fn phone_engine_setup(font: &'static str) {
    // A photo and the page sliding in beside it can exceed the mobile upload worker’s
    // 32 MiB LRU. That cache can evict a texture the same frame needs, so the two
    // pages keep re-uploading each other (the pager's incoming photo stayed blank mid-swipe).
    // Budget off-screen images instead: Rune protects visible heads through submission and
    // lets the system reclaim older textures.
    rune::ImageCache::set_gpu_budget(Some(rune::GpuBudget { resident: 96 << 20, volatile: 48 << 20 }));
    rune::text::set_fallback_base(Some(font));
}

/// Attaches the engine to `layer` (a `CAMetalLayer *`) at `w`×`h` points and `scale`.
/// `wake` is called (any thread) whenever the engine wants a frame.
#[cfg(target_vendor = "apple")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sme_create(layer: *mut c_void, w: f32, h: f32, scale: f32, dark: bool, wake: WakeCb, ctx: *mut c_void) -> *mut Host {
    phone_engine_setup("Helvetica Neue");
    let ctx = ctx as usize;
    let waker: Waker = Arc::new(move || wake(ctx as *mut c_void));
    let spec = windows::app_spec((w, h));
    let state = Win { main: true, ..Win::default() };
    // Started before the host builds its own pipelines so the two compile side by side. Metal
    // layers draw `Bgra8Unorm` (sRGB-encoded by the renderer); a different format just builds anew.
    let comp = match rune::embed::shared_device() {
        Ok(device) => crate::fx::Comp::prewarmed(None, device, rune_gpu::TextureFormat::Bgra8Unorm, vec![crate::fx::Comp::frosted_glass()]),
        Err(_) => crate::fx::Comp::new(None),
    };
    // SAFETY: the app passes its view's live CAMetalLayer and calls on the main thread.
    let host = unsafe { LayerHost::from_core_animation_layer(layer, &spec, state, (w, h), scale, dark, waker) };
    match host {
        Ok(host) => {
            // Rune's own copy and paste (a selection's Copy, ⌘C/⌘V on a hardware keyboard) go
            // through UIPasteboard. It reads the pasteboard only for a paste, so no paste banner.
            let mut host = host.with_compositor(comp).with_system_clipboard();
            // The drawers blur the page and panel (layer blur on isolated layers) and the glass
            // blurs its backdrop: compiled after the first frame instead of on the first open.
            host.set_prewarm_effects(rune::PrewarmEffects::ALL);
            Box::into_raw(Box::new(Host { host }))
        }
        Err(e) => {
            eprintln!("stella-mobile-engine: no Metal layer host: {e}");
            std::ptr::null_mut()
        }
    }
}

/// Attaches the engine to `window` (an `ANativeWindow *` the caller acquired, e.g. with
/// `ANativeWindow_fromSurface`; the host owns that reference from here on) at `w`×`h` dp and
/// `scale` (the display density). `wake` is called (any thread) whenever the engine wants a frame.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sme_create_android(window: *mut c_void, w: f32, h: f32, scale: f32, dark: bool, wake: WakeCb, ctx: *mut c_void) -> *mut Host {
    phone_engine_setup("Roboto");
    let ctx = ctx as usize;
    let waker: Waker = Arc::new(move || wake(ctx as *mut c_void));
    let spec = windows::app_spec((w, h));
    let state = Win { main: true, ..Win::default() };
    // SAFETY: the app passes a live, acquired ANativeWindow and calls on the main thread.
    let host = unsafe { LayerHost::from_native_window(window, &spec, state, (w, h), scale, dark, waker) };
    match host {
        Ok(host) => {
            // Compile frosted glass Vulkan pipelines on a background thread while JS finishes
            // evaluating; Android surfaces use Rgba8Unorm (a different format builds anew).
            let comp = match rune::embed::shared_device() {
                Ok(device) => crate::fx::Comp::prewarmed(None, device, rune_gpu::TextureFormat::Rgba8Unorm, vec![crate::fx::Comp::frosted_glass()]),
                Err(_) => crate::fx::Comp::new(None),
            };
            let mut host = host.with_compositor(comp);
            host.set_prewarm_effects(rune::PrewarmEffects::ALL);
            Box::into_raw(Box::new(Host { host, window }))
        }
        Err(e) => {
            eprintln!("stella-mobile-engine: no Vulkan surface host: {e}");
            // SAFETY: the reference handed over above.
            unsafe { crate::android::release_window(window) };
            std::ptr::null_mut()
        }
    }
}

/// The view's surface is going away (`surfaceDestroyed`): drops the GPU surface and releases
/// the window before the app returns from that callback. The engine keeps its state.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "C" fn sme_surface_destroyed(h: *mut Host) {
    if let Some(h) = host(h) {
        h.host.detach_surface();
        if !h.window.is_null() {
            // SAFETY: the reference the host held.
            unsafe { crate::android::release_window(h.window) };
            h.window = std::ptr::null_mut();
        }
    }
}

/// A new surface for the view (`surfaceCreated`/`surfaceChanged` after a destroy): `window` is
/// acquired by the caller and owned by the host from here on.
#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sme_surface_created(h: *mut Host, window: *mut c_void, w: f32, ht: f32, scale: f32) -> bool {
    let Some(h) = host(h) else {
        // SAFETY: the reference handed over.
        unsafe { crate::android::release_window(window) };
        return false;
    };
    h.host.detach_surface();
    if !h.window.is_null() {
        // SAFETY: the reference the host held for its previous surface.
        unsafe { crate::android::release_window(h.window) };
        h.window = std::ptr::null_mut();
    }
    // SAFETY: the app passes a live, acquired ANativeWindow on the main thread.
    match unsafe { h.host.attach_native_window(window, (w, ht), scale) } {
        Ok(()) => {
            h.window = window;
            windows::wake_all();
            true
        }
        Err(e) => {
            eprintln!("stella-mobile-engine: new surface refused: {e}");
            // SAFETY: as above.
            unsafe { crate::android::release_window(window) };
            false
        }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sme_destroy(h: *mut Host) {
    if !h.is_null() {
        #[cfg(target_os = "android")]
        sme_surface_destroyed(h);
        // SAFETY: made by sme_create.
        drop(unsafe { Box::from_raw(h) });
    }
}

fn host<'a>(h: *mut Host) -> Option<&'a mut Host> {
    // SAFETY: made by sme_create and used on the main thread only.
    unsafe { h.as_mut() }
}

/// Steps layout and motion and presents one frame (the app's display link).
#[unsafe(no_mangle)]
pub extern "C" fn sme_frame(h: *mut Host) -> SmeFrame {
    sme_frame_at(h, -1.0)
}

/// [`sme_frame`] for a frame that reaches the screen `ahead` seconds from now (the display
/// link's `targetTimestamp - CACurrentMediaTime()`): motion steps to when it shows, not to when
/// the callback ran. Zero or negative steps to now.
#[unsafe(no_mangle)]
pub extern "C" fn sme_frame_at(h: *mut Host, ahead: f64) -> SmeFrame {
    let Some(h) = host(h) else { return SmeFrame { drew: false, animating: false, wake_after: -1.0, cpu_us: 0, scrolling: false } };
    // A frame means the app is on screen again (the display link runs only then): native HTML pages run on.
    if !crate::html_page::app_visible() {
        crate::html_page::set_app_visible(true);
    }
    let t0 = crate::trace::begin();
    crate::stage::step();
    let t_frame = crate::trace::begin();
    // At most 0.1 s ahead: a link target further off is a stall, not a frame to step towards.
    let ahead = if ahead.is_finite() && ahead > 0.0 { ahead.min(0.1) } else { 0.0 };
    let f = h.host.frame_at(rune::time::now() + std::time::Duration::from_secs_f64(ahead));
    let t_sync = crate::trace::begin();
    #[cfg(any(target_os = "ios", target_os = "android"))]
    crate::webview::check_seen();
    // Before the views are placed: one this frame covers hides with it.
    let covers_wake = crate::native::check_covers(h.host.runtime(), f.drew, f.animating || crate::stage::moving());
    crate::native::sync();
    #[cfg(any(target_os = "ios", target_os = "android"))]
    crate::webview::sync();
    if let (Some(t0), Some(t_frame), Some(t_sync)) = (t0, t_frame, t_sync) {
        let us = |a: std::time::Instant, b: std::time::Instant| b.saturating_duration_since(a).as_micros().min(u32::MAX as u128) as u32;
        let now = std::time::Instant::now();
        crate::trace::frame(crate::trace::Tick { total: us(t0, now), stage: us(t0, t_frame), sync: us(t_sync, now), drew: f.drew, animating: f.animating || crate::stage::moving(), phases: f.phases });
    }
    if f.drew {
        crate::metrics::METRICS.lock().unwrap_or_else(|e| e.into_inner()).forget_pending();
    }
    crate::view_frames::after_frame();
    // Native HTML pages step with the display link too (html_page.rs): this tick was a frame of the app's window.
    if let Some(main) = crate::engine::read(|e| e.main_node) {
        crate::html_page::frame_ran(main);
    }
    if f.drew && crate::a11y::active() {
        crate::a11y::update(h.host.runtime_mut());
    }
    let haptics = h.host.take_haptics();
    for hp in haptics {
        crate::native::send(json!({ "t": "haptic", "kind": format!("{hp:?}") }));
    }
    let stage_moving = crate::stage::moving();
    let scrolling = h.host.runtime().scroll_active() || crate::stage::active();
    let wake_after = match (f.wake_after_secs, covers_wake) {
        (Some(a), Some(b)) => a.min(b),
        (a, b) => a.or(b).unwrap_or(-1.0),
    };
    SmeFrame { drew: f.drew, animating: f.animating || stage_moving, wake_after, cpu_us: f.cpu_us, scrolling }
}

#[unsafe(no_mangle)]
pub extern "C" fn sme_resize(h: *mut Host, w: f32, ht: f32, scale: f32) {
    if let Some(h) = host(h) {
        h.host.resize((w, ht), scale);
    }
}

/// The status bar was tapped (`UIScrollView.scrollsToTop`): the focused element's viewport, or
/// else the largest one scrolled down, glides back to its top (`Runtime::scroll_to_top`), as
/// UIKit's does.
#[unsafe(no_mangle)]
pub extern "C" fn sme_status_bar_tap(h: *mut Host) {
    if let Some(h) = host(h) && h.host.runtime_mut().scroll_to_top() {
        windows::wake_all();
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn sme_safe_area(h: *mut Host, top: f32, right: f32, bottom: f32, left: f32) {
    if let Some(h) = host(h) {
        h.host.runtime_mut().set_safe_area([top, right, bottom, left]);
        windows::wake_all();
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn sme_set_dark(h: *mut Host, dark: bool) {
    if let Some(h) = host(h) {
        h.host.runtime_mut().set_system_dark(dark);
        windows::wake_all();
    }
}

/// Where the keyboard is headed (its overlap with the window once it settles, in points; 0
/// hidden). Call as a keyboard move starts; TS hears it.
#[unsafe(no_mangle)]
pub extern "C" fn sme_keyboard(_h: *mut Host, height: f32) {
    windows::set_keyboard(height);
}

/// Where the keyboard is on the frame about to be drawn (points), from the display link right
/// before `sme_frame`; elements with a `keyboard` prop follow it within that frame.
#[unsafe(no_mangle)]
pub extern "C" fn sme_keyboard_frame(_h: *mut Host, height: f32) {
    windows::set_keyboard_live(height);
}

/// A touch: phase 0 began, 1 moved, 2 ended, 3 cancelled; `x`,`y` in points; `time` seconds.
#[unsafe(no_mangle)]
pub extern "C" fn sme_touch(h: *mut Host, id: u64, phase: u32, x: f32, y: f32, time: f64) {
    crate::stage::note_touch_time(time);
    if let Some(h) = host(h) {
        let phase = match phase {
            0 => TouchPhase::Started,
            1 => TouchPhase::Moved,
            2 => TouchPhase::Ended,
            _ => TouchPhase::Cancelled,
        };
        // Through the scroll handoff, which gives the file viewer's pager what its documents don't scroll.
        crate::handoff::touch(h.host.runtime_mut(), id, phase, x, y, time);
    }
}

/// The platform lost the gesture under way (the app left the screen, or a new first finger came
/// down while others were still marked down): the touches in flight end cancelled, and a page the
/// file viewer's pager was dragging springs home without turning. `time` seconds.
#[unsafe(no_mangle)]
pub extern "C" fn sme_touch_reset(h: *mut Host, time: f64) {
    if let Some(h) = host(h) {
        crate::handoff::reset(h.host.runtime_mut(), time);
    }
}

/// Whether a tap ending at window point (`x`, `y`) lands on a control marked `keepsKeyboard`,
/// so the native side leaves the focused text field focused instead of ending editing.
#[unsafe(no_mangle)]
pub extern "C" fn sme_keeps_keyboard(h: *mut Host, x: f32, y: f32) -> bool {
    let Some(h) = host(h) else { return false };
    h.host
        .runtime()
        .element_at_with(x, y, rune::Pick::new().interactive(true))
        .is_some_and(|p| p.data::<crate::style::KeepsKeyboard>().is_some())
}

/// Whether a touch at window point (`x`, `y`) is for web view `node`'s page rather than for
/// something Rune draws over it.
#[unsafe(no_mangle)]
pub extern "C" fn sme_web_hit(h: *mut Host, node: u32, x: f32, y: f32) -> bool {
    let Some(h) = host(h) else { return true };
    crate::native::web_hit(h.host.runtime().element_at(x, y).as_ref(), node)
}

/// `<video>` node `node`'s next picture from player `owner` (Playback.swift): a CVPixelBufferRef.
/// Main thread.
#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sme_video_pixel_buffer(node: u32, owner: u64, pixel_buffer: *mut c_void) -> bool {
    // SAFETY: Swift passes a live, finished CVPixelBufferRef from AVPlayerItemVideoOutput.
    match unsafe { crate::video::pixel_buffer(node, owner, pixel_buffer) } {
        Ok(()) => true,
        Err(e) => {
            eprintln!("stella-engine: video frame: {e}");
            false
        }
    }
}

/// Player `owner` now plays into `<video>` node `node`: only its pictures show there.
#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub extern "C" fn sme_video_claim(node: u32, owner: u64) {
    crate::video::claim(node, owner);
}

/// Player `owner` is gone (or its clip moved to another node): its picture on `node` goes.
#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub extern "C" fn sme_video_clear(node: u32, owner: u64) {
    crate::video::clear(node, owner);
}

/// Web view `node`'s page event, as JSON: `{"e":"message","data":…,"targetOrigin":…}` (what the
/// page posted to its host), `{"e":"load","phase":"started"|"finished","url":…}`,
/// `{"e":"title","title":…}`. The element gets it as the desktop's webview gives it.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sme_web_event(node: u32, json: *const u8, len: usize) {
    if json.is_null() {
        return;
    }
    // SAFETY: the caller passes `len` readable bytes.
    let data = unsafe { std::slice::from_raw_parts(json, len) };
    let Ok(serde_json::Value::Object(mut v)) = serde_json::from_slice::<serde_json::Value>(data) else { return };
    let Some(serde_json::Value::String(name)) = v.remove("e") else { return };
    windows::post(Box::new(move |_s: &mut Win, tx: &mut rune::Tx| engine::element_event(node, &name, serde_json::Value::Object(v), Some(tx))));
}

/// A native text field's event, as JSON: `{"e":"input","value":…,"start":…,"end":…}`,
/// `{"e":"focus","focused":bool}`, `{"e":"submit"}`, `{"e":"key","key":"Enter",…}`,
/// `{"e":"height","height":pt}`, `{"e":"scroll","y":pt}`, `{"e":"paste","files":[path…],"text":…}`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sme_field_event(node: u32, json: *const u8, len: usize) {
    if json.is_null() {
        return;
    }
    // SAFETY: the caller passes `len` readable bytes.
    let data = unsafe { std::slice::from_raw_parts(json, len) };
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(data) else { return };
    windows::post_quiet(Box::new(move |s: &mut Win, tx: &mut rune::Tx| field_event(s, tx, node, v)));
}

/// Typing and the caret only go to TS (the text view shows them itself; TS's echo of the text
/// changes nothing either, `input::echo`), so they draw nothing; the rest draws the frame they
/// come in, as any posted job does.
fn field_event(s: &mut Win, tx: &mut rune::Tx, n: u32, v: serde_json::Value) {
    if crate::rune_page::is_field(n) {
        return crate::rune_page::field_event(s, tx, n, &v);
    }
    let e = v.get("e").and_then(|x| x.as_str()).unwrap_or("");
    if !matches!(e, "input" | "selection") {
        windows::redraw();
    }
    match e {
        "input" => {
            let value = v.get("value").and_then(|x| x.as_str()).unwrap_or("").to_owned();
            let sel = match (v.get("start").and_then(|x| x.as_u64()), v.get("end").and_then(|x| x.as_u64())) {
                (Some(a), Some(b)) => Some((a as usize, b as usize)),
                _ => None,
            };
            let st = s.inputs.entry(n).or_insert_with(|| crate::input::InputState::new(n, ""));
            let reported = st.typed(&value, sel);
            crate::swap_view::typed(s.node, n, &reported);
            engine::element_event(n, "input", json!({ "value": reported }), Some(tx));
        }
        "selection" => {
            let (a, b) = (v.get("start").cloned().unwrap_or(json!(0)), v.get("end").cloned().unwrap_or(json!(0)));
            engine::element_event(n, "selection", json!({ "start": a, "end": b }), Some(tx));
        }
        "focus" => {
            let focused = v.get("focused").and_then(|x| x.as_bool()).unwrap_or(false);
            engine::element_event(n, "focus", json!({ "focused": focused, "visible": false }), Some(tx));
        }
        "submit" => {
            let value = s.inputs.get(&n).map(|st| st.edit.text.clone()).unwrap_or_default();
            engine::element_event(n, "submit", json!({ "value": value }), Some(tx));
        }
        "paste" => {
            // Pictures and files pasted into the field, staged as picked ones: the desktop's paste event.
            let files = v.get("files").cloned().unwrap_or_else(|| json!([]));
            let text = v.get("text").and_then(|x| x.as_str()).unwrap_or("").to_owned();
            engine::element_event(n, "paste", json!({ "files": files, "image": null, "text": text }), Some(tx));
        }
        "key" => {
            let mut extra = v.clone();
            if let Some(o) = extra.as_object_mut() {
                o.remove("e");
            }
            engine::element_event(n, "key", extra, Some(tx));
        }
        "scroll" => {
            let y = v.get("y").and_then(|x| x.as_f64()).unwrap_or(0.0) as f32;
            crate::native::set_scroll(n, y);
        }
        "height" => {
            let h = v.get("height").and_then(|x| x.as_f64()).unwrap_or(0.0) as f32;
            if crate::native::set_height(n, h) {
                engine::with(|e| e.tree.touch(n));
                engine::with(|e| {
                    let d: Vec<u32> = e.tree.dirty.drain().collect();
                    for w in d {
                        if let Some(slot) = e.windows.get_mut(&w) {
                            slot.dirty = true;
                        }
                    }
                });
            }
        }
        _ => {}
    }
}

/// The display accessibility settings that change materials and motion: Reduce Transparency
/// (glass turns solid), Increase Contrast (stronger edges), Reduce Motion.
#[unsafe(no_mangle)]
pub extern "C" fn sme_accessibility(h: *mut Host, reduce_transparency: bool, increase_contrast: bool, reduce_motion: bool) {
    if let Some(h) = host(h) {
        let rt = h.host.runtime_mut();
        rt.set_system_reduced_transparency(reduce_transparency);
        rt.set_system_increased_contrast(increase_contrast);
        rt.set_system_reduced_motion(reduce_motion);
        windows::wake_all();
    }
}

/// A screen reader (VoiceOver, TalkBack, Switch Control, Voice Control) started or stopped
/// asking for the app's elements: while one does, each frame keeps the accessibility tree
/// (`mobile/a11y.rs`) and the app hears `a11yDirty` when it changed. Main thread.
#[unsafe(no_mangle)]
pub extern "C" fn sme_a11y_active(h: *mut Host, on: bool) {
    if let Some(h) = host(h) {
        crate::a11y::set_active(h.host.runtime_mut(), on);
        windows::wake_all();
    }
}

/// The list a screen reader moves through (`a11y::elements`), as one JSON object handed to
/// `out`. Main thread.
#[unsafe(no_mangle)]
pub extern "C" fn sme_a11y_elements(h: *mut Host, out: EventCb, ctx: *mut c_void) {
    let v = a11y_elements(h);
    out(ctx, v.as_ptr(), v.len());
}

pub(crate) fn a11y_elements(h: *mut Host) -> String {
    host(h).map_or_else(String::new, |h| crate::a11y::elements(h.host.runtime_mut()).to_string())
}

/// Runs what a screen reader asks of item `id` (`a11y::act`); false when it can't. Main thread.
#[unsafe(no_mangle)]
pub extern "C" fn sme_a11y_action(h: *mut Host, id: u64, action: u32) -> bool {
    host(h).is_some_and(|h| crate::a11y::act(h.host.runtime_mut(), id, action))
}

/// The system's text size as a factor of the default (Android's font scale). iOS Dynamic Type
/// reaches the runtime by itself. Main thread.
#[unsafe(no_mangle)]
pub extern "C" fn sme_text_scale(h: *mut Host, scale: f32) {
    if let Some(h) = host(h) {
        h.host.runtime_mut().set_system_text_scale(scale);
        windows::wake_all();
    }
}

/// The last tick's main-thread phases and what it drew (`mobile/trace.rs`), kept in every build
/// for the app's lag recorder. Main thread.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sme_last_tick(out: *mut crate::trace::SmeTick) {
    if !out.is_null() {
        // SAFETY: the caller passes a writable SmeTick.
        unsafe { *out = crate::trace::last() };
    }
}

/// GPU time of every command buffer completed so far, in microseconds (Metal's own
/// GPUStartTime..GPUEndTime per command buffer); the lag recorder reads it each tick and
/// subtracts. 0 where the backend doesn't count it. Any thread.
#[unsafe(no_mangle)]
pub extern "C" fn sme_gpu_busy_us() -> u64 {
    #[cfg(target_vendor = "apple")]
    {
        rune_gpu::work::gpu_busy_us()
    }
    #[cfg(not(target_vendor = "apple"))]
    {
        0
    }
}

#[cfg(target_os = "android")]
fn purge_native_heap() {
    unsafe extern "C" {
        fn mallopt(param: libc::c_int, value: libc::c_int) -> libc::c_int;
    }
    // Bionic Scudo caches freed pages until explicitly purged: try M_PURGE_ALL (-104, API 34+),
    // falling back to M_PURGE (-101, API 28+).
    // SAFETY: standard Android bionic mallopt purge parameters with ignored value 0.
    unsafe {
        if mallopt(-104, 0) == 0 {
            mallopt(-101, 0);
        }
    }
}

/// The app has been left alone for a while (`all` false), or left the screen (`all` true): the
/// engine gives back the GPU textures and caches its next frames can make again
/// (`LayerHost::trim_memory`). On a phone those textures are most of the app's memory.
#[unsafe(no_mangle)]
pub extern "C" fn sme_rest(h: *mut Host, all: bool) {
    if all {
        // Left the screen: native HTML pages freeze now (no window frame runs to tell them) until the next frame.
        crate::html_page::set_app_visible(false);
    }
    if let Some(h) = host(h) {
        h.host.trim_memory(all);
    }
    crate::media::trim_idle_images(all);
    #[cfg(target_os = "android")]
    if all {
        purge_native_heap();
    }
}

/// The system is short of memory: everything [`sme_rest`] gives back when the app leaves the
/// screen (`LayerHost::trim_memory(true)`), and every decoded image nothing draws. Main thread.
#[unsafe(no_mangle)]
pub extern "C" fn sme_memory_low(h: *mut Host) {
    if let Some(h) = host(h) {
        h.host.trim_memory(true);
    }
    crate::media::trim_idle_images(true);
    #[cfg(target_os = "android")]
    purge_native_heap();
}

/// Gives back what the last frame didn't use while the screen keeps moving (a mascot turning, a
/// reply streaming in): the next frame costs what it did. Main thread.
#[unsafe(no_mangle)]
pub extern "C" fn sme_trim(h: *mut Host) {
    if let Some(h) = host(h) {
        h.host.trim();
    }
    crate::media::trim_idle_images(false);
}

/// Hands `out` a JSON account of what the engine holds (dev measurements): decoded images kept
/// and the ones nothing draws, per-node rasters, the tree's nodes, the bytes of the host's blobs,
/// the image atlas, and the GPU textures by label. Main thread.
#[unsafe(no_mangle)]
pub extern "C" fn sme_account(h: *mut Host, out: EventCb, ctx: *mut c_void) {
    let s = account_json(h);
    out(ctx, s.as_ptr(), s.len());
}

pub(crate) fn account_json(h: *mut Host) -> String {
    let (nodes, blobs, blob_bytes) = crate::engine::read(|e| (e.tree.nodes.len(), e.blobs.len(), e.blobs.values().map(|b| b.len() as u64).sum::<u64>()));
    let mut s = format!("{{{},\"nodes\":{nodes},\"blobs\":{blobs},\"blobBytes\":{blob_bytes}", crate::media::account());
    if let Some(h) = host(h) {
        let rt = h.host.runtime();
        s.push_str(&format!(",\"instances\":{},\"atlasPages\":{},\"atlasCpuBytes\":{}", rt.instances.len(), rt.images.pages.len(), rt.images.cpu_bytes()));
    }
    #[cfg(target_vendor = "apple")]
    {
        let textures = rune_gpu::work::textures();
        let mut by: std::collections::BTreeMap<String, (u32, u64)> = std::collections::BTreeMap::new();
        for (what, bytes) in &textures {
            let e = by.entry(what.split(|c: char| c.is_ascii_digit()).next().unwrap_or("").trim().to_owned()).or_default();
            e.0 += 1;
            e.1 += bytes;
        }
        s.push_str(&format!(",\"textureBytes\":{},\"textures\":{{", textures.iter().map(|t| t.1).sum::<u64>()));
        s.push_str(&by.iter().map(|(k, (n, b))| format!("{:?}:[{n},{b}]", k)).collect::<Vec<_>>().join(","));
        s.push_str("}");
    }
    s.push('}');
    s
}

/// Keeps one line per GPU pass and copy from now (`on`), or stops and hands the lines kept to
/// `out` (dev measurements: what a frame is made of).
#[unsafe(no_mangle)]
pub extern "C" fn sme_pass_log(on: bool, out: EventCb, ctx: *mut c_void) {
    #[cfg(target_vendor = "apple")]
    {
        if on {
            rune_gpu::work::log(true);
        } else {
            let mut lines = rune_gpu::work::take_log();
            let textures = rune_gpu::work::textures();
            lines.push(format!("--- textures: {} holding {:.1} MB", textures.len(), textures.iter().map(|t| t.1).sum::<u64>() as f64 / 1_048_576.0));
            lines.extend(textures.iter().map(|(what, bytes)| format!("{:8.2} MB  {what}", *bytes as f64 / 1_048_576.0)));
            let s = lines.join("\n");
            rune_gpu::work::log(false);
            out(ctx, s.as_ptr(), s.len());
        }
    }
    #[cfg(not(target_vendor = "apple"))]
    {
        let _ = (on, out, ctx);
    }
}

/// Starts recording the frame trace (`mobile/trace.rs`).
#[unsafe(no_mangle)]
pub extern "C" fn sme_trace_start() {
    crate::trace::start();
}

/// Stops the frame trace and hands its JSON to `out` (synchronously, on this thread).
#[unsafe(no_mangle)]
pub extern "C" fn sme_trace_stop(out: EventCb, ctx: *mut c_void) {
    let s = crate::trace::stop();
    out(ctx, s.as_ptr(), s.len());
}
