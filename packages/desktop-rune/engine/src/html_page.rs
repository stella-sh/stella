//! `<htmlpage>`: an HTML document drawn natively (stella-htmlpage: Blitz, vello_cpu, Hermes for its
//! scripts) in Rune's own frame, instead of an OS WebView. The page opens once the
//! element has a size; a page the engine can't draw (refused by the check, or failing while it loads)
//! is reported as `pageState` `{ state: "fallback", reason }` and the UI shows it in a `<webview>`.
//!
//! The UI and the page talk through `window.__stellaBridge`: `htmlpage.post` `{ target | n, data }` reaches the page's
//! `receive` (queued here until the page opens), and the page's `post(data)` arrives as `pageMessage` `{ data }`.
//! `pagePress` goes out on each primary-button press and non-modifier key down the element gets from real input, never
//! from page scripts, so the UI can tell a user acted.
//!
//! `pageSleep` lets a page the UI scrolled away stop costing anything: 1 freezes it (its thread waits; no timers, frames,
//! animations or paints) and drops its renderer, keeping the picture Rune shows, so scrolling back slides a picture that
//! is already there; 2 lets the picture go too. A page nobody pressed or posted to since it opened is closed at 2 and
//! opened again from its document when it's wanted (a page first built at 2 isn't opened until then), so a chat with
//! any number of pages keeps only the ones near the screen. `pageState` `{ state: "content", h }` reports the
//! document's height (CSS px) for a page sized to its content, and `{ state: "resized", w, h }` the first frame
//! painted at a new size.
//!
//! Interactive pages keep a band of raster tiles around the viewport. Rune pans those pixels with the same
//! touch physics as chat and sends the displayed offset to the page, without waiting for a page frame.
//! Taps, horizontal drags, nested scrollers and gestures the page can cancel stay with the DOM. Inline pages
//! and still cards keep their single raster. A page that fits hands a vertical drag to its parent (e.g. chat).
//!
//! Frames: once a page has painted it draws only when its window runs a frame (the display's refresh: each display-link
//! tick is counted by `frame_ran`, and frames are handed out in the window's `poll`), one page frame per window frame
//! and outside interactive scrolling on a phone at most 60 a second, so an animating page never runs faster
//! than the display. A page runs only while it shows: on screen (any part of it, inside its scrollers and clips), drawn
//! (not hidden or faded out) and in a window that is on screen (on a phone, the app in front). One that doesn't show is
//! frozen as at `pageSleep` 1 (no timers, frames or paints; its picture stays) until it shows again.

#[path = "html_page/scroll.rs"]
mod scroll;
pub(crate) use scroll::updates;

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rune::{El, KeyEvent, PointerButton, Tx, el};
use serde_json::{Value, json};
use stella_htmlpage::{Button, Embed, Input, Open, PageHost, PageState, Sleep, TouchPhase};

use crate::engine::Engine;
use crate::props::{Kind, Props};
use crate::windows::Win;

struct Slot {
    key: u64,
    host: Option<PageHost>,
    pixels: rune::Pixels,
    scroll: scroll::Surface,
    /// Full interactive documents, not the inline chat surfaces or inert previews.
    scrollable: bool,
    size: (u32, u32, f32),
    /// The document, where it resolves its links, dark and transparent, until it opens.
    doc: Option<(String, Option<String>, bool, bool)>,
    refused: bool,
    /// Messages (JSON text) for the page, posted before it opened; delivered right after it does.
    outbox: Vec<String>,
    /// Whether what the open page reports still belongs to this slot: cleared when it's replaced or forgotten, so a
    /// closing page's late messages and states don't reach the UI.
    live: Arc<AtomicBool>,
    /// The document as last given, to open again after a close at sleep 2.
    src: Option<(String, Option<String>, bool, bool)>,
    sleep: Sleep,
    /// The document's height (CSS px, f32 bits) as the page last reported it, so a wheel over a page that fits goes on to
    /// what scrolls around it (a chat).
    content_h: Arc<std::sync::atomic::AtomicU32>,
    /// The element's height in CSS px (f32 bits), beside `content_h` for whether the document fits.
    box_h: Arc<std::sync::atomic::AtomicU32>,
    /// Pressed or posted to since it opened: its state is its own, so it's frozen at sleep 2, never closed.
    touched: bool,
    /// The page asked for a frame (set from its thread; see `poll`).
    want: Arc<AtomicBool>,
    /// The window (node) the page is in, once laid out.
    window: Option<u32>,
    /// Any part of the element is on screen.
    on_screen: bool,
    /// The element is drawn where it shows: not hidden, faded out or clipped away.
    drawn: bool,
    /// Its window is on screen (as of that window's last poll).
    window_shown: bool,
    /// The window frame (see `FRAMES`) the page last got a frame in, and when.
    fed: u64,
    fed_at: Option<Instant>,
}

/// The shortest time between two frames of a page. Phones run their display at up to 120 Hz; a page there runs at most
/// 60 frames a second outside scrolling (fed_at resets on scroll), every other refresh, which halves what an animating
/// page costs in heat and battery. The desktop runs pages at its display's rate.
#[cfg(any(target_os = "ios", target_os = "android"))]
const MIN_FRAME_GAP: Duration = Duration::from_micros(15_000);
#[cfg(not(any(target_os = "ios", target_os = "android")))]
const MIN_FRAME_GAP: Duration = Duration::ZERO;

/// Whether the app is in front (a phone's; always on the desktop, whose windows say it themselves).
static APP_SHOWN: AtomicBool = AtomicBool::new(true);

/// Whether the app is in front, as [`set_app_visible`] last said.
pub fn app_visible() -> bool {
    APP_SHOWN.load(Ordering::Acquire)
}

/// The app left the screen or came back (a phone: `sme_rest` for everything, then its next display-link frame): its
/// pages freeze or run again. Engine thread.
pub fn set_app_visible(visible: bool) {
    APP_SHOWN.store(visible, Ordering::Release);
    // At once: an app out of sight runs no window frames, so no poll would freeze its pages.
    PAGES.with(|m| {
        for slot in m.borrow_mut().values_mut() {
            slot.window_shown = visible;
            slot.tell();
        }
    });
    crate::windows::wake_all();
}

/// Whether a document `content` CSS px tall fits a box `box_bits` (f32 bits, CSS px) tall: nothing to scroll up or down.
fn fits_in(content: f32, box_bits: u32) -> bool {
    content <= f32::from_bits(box_bits) + 1.0
}

/// Messages a page may post to the UI, as JSON text; larger ones are dropped.
const MAX_MESSAGE: usize = 1 << 20;
/// Messages kept for a page that hasn't opened yet; the oldest go first.
const MAX_OUTBOX: usize = 256;

impl Slot {
    fn retire(&mut self) {
        self.live.store(false, Ordering::Release);
        self.live = Arc::new(AtomicBool::new(true));
        self.host = None;
        self.scroll = scroll::Surface::default();
        self.touched = false;
        self.want = Arc::new(AtomicBool::new(false));
    }

    /// The element shows: on screen, drawn and in a window that is.
    fn seen(&self) -> bool {
        self.on_screen && self.drawn && self.window_shown
    }

    /// How far the open page sleeps: as the UI asked, and frozen (as at 1) while it doesn't show.
    fn level(&self) -> Sleep {
        match self.sleep {
            Sleep::Awake if !self.seen() => Sleep::Paused,
            level => level,
        }
    }

    /// Runs frames: open, awake and showing.
    fn shows(&self) -> bool {
        self.host.is_some() && self.level() == Sleep::Awake
    }

    /// Tells the open page how far it sleeps now (cheap when that didn't change).
    fn tell(&self) {
        if let Some(host) = &self.host {
            host.sleep(self.level());
        }
    }

    /// Applies the sleep level the UI asked for: freezes or wakes the open page, closes an untouched one at 2, and opens
    /// a closed one that's wanted again.
    fn apply_sleep(&mut self, n: u32, level: Sleep) {
        self.sleep = level;
        if self.refused {
            return;
        }
        match &self.host {
            Some(_) if level == Sleep::Released && !self.touched => {
                self.retire();
                self.pixels.set(0, 0, Vec::new());
                self.doc = self.src.clone();
            }
            Some(_) => self.tell(),
            None if level != Sleep::Released && self.doc.is_some() && self.size.0 > 0 => open(n, self),
            None => {}
        }
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.live.store(false, Ordering::Release);
    }
}

/// Pages whose document started or stopped fitting their box since they were built (from any thread). The window's poll
/// builds them again (`refits`, beside the images that decoded), so a finger's vertical drag goes where it should.
static REFIT: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());

fn refit(n: u32) {
    REFIT.lock().unwrap_or_else(|e| e.into_inner()).push(n);
    crate::windows::wake_all();
}

/// The pages to build again (see `REFIT`).
pub fn refits() -> Vec<u32> {
    std::mem::take(&mut *REFIT.lock().unwrap_or_else(|e| e.into_inner()))
}

thread_local! {
    static PAGES: RefCell<HashMap<u32, Slot>> = RefCell::new(HashMap::new());
    /// Frames each window has run (drawn, or due with nothing new to draw), by window node: a page gets at most one frame
    /// per window frame.
    static FRAMES: RefCell<HashMap<u32, u64>> = RefCell::new(HashMap::new());
}

/// From a window's poll, which runs at the start of each of its frames: freezes or wakes its pages as their window
/// shows or not, and gives a page that shows and asked for a frame one, at most one per window frame and
/// `MIN_FRAME_GAP` apart (so never faster than the display; what it draws lands in a later window frame). Keeps the
/// window running frames while such a page waits for one.
pub fn poll(window: u32, tx: &mut Tx) {
    let visible = tx.window_visible() && APP_SHOWN.load(Ordering::Acquire);
    let now = Instant::now();
    let seq = FRAMES.with(|f| f.borrow().get(&window).copied().unwrap_or(0));
    let wake = PAGES.with(|m| {
        let mut wake: Option<Duration> = None;
        for slot in m.borrow_mut().values_mut() {
            if slot.window != Some(window) {
                continue;
            }
            if slot.window_shown != visible {
                slot.window_shown = visible;
                slot.tell();
            }
            if !slot.shows() || !slot.want.load(Ordering::Acquire) {
                continue;
            }
            // A canvas animation can replace a whole screen of tiles on every frame. Leave its
            // frame request pending while the iOS keyboard moves; the display link polls us as
            // it lands. Keep a wake for interrupted moves. First paint and scrolling stay live.
            #[cfg(target_os = "ios")]
            if slot.fed_at.is_some() && crate::windows::keyboard_moving() {
                let retry = Duration::from_millis(50);
                wake = Some(wake.map_or(retry, |w| w.min(retry)));
                continue;
            }
            let wait = slot.fed_at.map_or(Duration::ZERO, |t| (t + MIN_FRAME_GAP).saturating_duration_since(now));
            if seq > slot.fed && wait.is_zero() {
                if slot.want.swap(false, Ordering::AcqRel)
                    && let Some(host) = &slot.host
                {
                    slot.fed = seq;
                    slot.fed_at = Some(now);
                    host.frame();
                }
            } else {
                // Asked, but this window frame (or the gap) isn't over yet: a later frame hands it out.
                wake = Some(wake.map_or(wait, |w| w.min(wait)));
            }
        }
        wake
    });
    if let Some(after) = wake {
        tx.wake_after(after);
    }
}

/// A window ran a frame (drawn, or due with nothing new to draw; on a phone, each display-link tick): a page that asked
/// may get its next one.
pub fn frame_ran(window: u32) {
    FRAMES.with(|f| *f.borrow_mut().entry(window).or_insert(0) += 1);
}

pub fn forget(n: u32) {
    let slot = PAGES.with(|m| m.borrow_mut().remove(&n));
    drop(slot);
}

fn event(n: u32, state: Value) {
    emit(n, "pageState", state);
}

/// An event from any thread (the page's own, for what the page reports).
fn emit(n: u32, name: &str, extra: Value) {
    let mut v = json!({ "t": "ev", "n": n, "e": name, "seq": 0, "at": crate::metrics::epoch_ms() });
    if let (Some(o), Value::Object(extra)) = (v.as_object_mut(), extra) {
        o.extend(extra);
    }
    crate::windows::send_any_thread(v);
}

fn key_of(html: &str, base: Option<&str>, dark: bool, transparent: bool) -> u64 {
    let mut h = xxhash_rust::xxh3::Xxh3::new();
    h.update(html.as_bytes());
    h.update(base.unwrap_or("").as_bytes());
    h.update(&[dark as u8, transparent as u8]);
    h.digest()
}

fn open(n: u32, slot: &mut Slot) {
    if slot.sleep == Sleep::Released {
        // Opened when it's wanted (sleep below 2).
        return;
    }
    let Some((html, base, dark, transparent)) = slot.doc.take() else { return };
    let html = if html.is_empty() { base.as_deref().and_then(stella_htmlpage::net::read_file_url).unwrap_or_default() } else { html };
    let (width, height, scale) = slot.size;
    let pixels = slot.pixels.clone();
    let live = slot.live.clone();
    let painted_size = std::sync::Mutex::new((0u32, 0u32));
    let content_h = slot.content_h.clone();
    let box_h = slot.box_h.clone();
    let want = slot.want.clone();
    let embed = Embed {
        frame: Arc::new(move |w, h, rgba| pixels.set(w, h, rgba)),
        state: Arc::new(move |s| {
            if !live.load(Ordering::Acquire) {
                return;
            }
            match s {
                PageState::Painted { first, ms, w, h } => {
                    let mut last = painted_size.lock().unwrap_or_else(|e| e.into_inner());
                    let resized = *last != (w, h);
                    *last = (w, h);
                    drop(last);
                    if first {
                        event(n, json!({ "state": "painted", "ms": ms, "w": w, "h": h }));
                    } else if resized {
                        event(n, json!({ "state": "resized", "w": w, "h": h }));
                    }
                }
                PageState::Content { h } => {
                    let was = f32::from_bits(content_h.swap(h.to_bits(), Ordering::AcqRel));
                    if fits_in(was, box_h.load(Ordering::Acquire)) != fits_in(h, box_h.load(Ordering::Acquire)) {
                        refit(n);
                    }
                    event(n, json!({ "state": "content", "h": h }));
                }
                PageState::Cursor(_) => {}
                PageState::Fallback(reason) => event(n, json!({ "state": "fallback", "reason": reason })),
                PageState::Navigate(url) => event(n, json!({ "state": "navigate", "url": url })),
                PageState::Message(text) if text.len() <= MAX_MESSAGE => {
                    if let Ok(data) = serde_json::from_str::<Value>(&text) {
                        emit(n, "pageMessage", json!({ "data": data }));
                    }
                }
                PageState::Message(_) => {}
            }
        }),
        custom: None,
        remote: true,
        clipboard: None,
        frames: Some(Arc::new(move || {
            want.store(true, Ordering::Release);
            crate::windows::wake_all();
        })),
    };
    let document = Open { html, base_url: base, width, height, scale, dark, transparent };
    let page = if slot.scrollable {
        PageHost::open_scrolling(document, embed, slot.scroll.publisher())
    } else {
        PageHost::open(document, embed)
    };
    match page {
        Ok(host) => {
            if !slot.outbox.is_empty() {
                slot.touched = true;
            }
            for json in slot.outbox.drain(..) {
                host.post(json);
            }
            if slot.level() != Sleep::Awake {
                host.sleep(slot.level());
            }
            slot.host = Some(host);
        }
        Err(reasons) => {
            slot.refused = true;
            slot.outbox.clear();
            event(n, json!({ "state": "fallback", "reason": reasons.join(", ") }));
        }
    }
}

/// `htmlpage.post` `{ target | n, data }`: `data` goes to the page's `__stellaBridge.receive` as it is (JSON).
pub fn command(cmd: &str, n: u32, v: &Value) -> Result<Value, String> {
    match cmd {
        "htmlpage.post" => {
            let json = v.get("data").cloned().unwrap_or(Value::Null).to_string();
            if !crate::engine::read(|e| e.tree.get(n).is_some_and(|node| node.kind == Kind::HtmlPage)) {
                return Err("no such htmlpage".into());
            }
            PAGES.with(|m| {
                let mut m = m.borrow_mut();
                let slot = m.entry(n).or_insert_with(Slot::new);
                match &slot.host {
                    Some(host) => {
                        slot.touched = true;
                        host.post(json);
                    }
                    // A page the engine refused is shown in a <webview>, which the UI posts to instead.
                    None if slot.refused => {}
                    None => {
                        if slot.outbox.len() >= MAX_OUTBOX {
                            slot.outbox.remove(0);
                        }
                        slot.outbox.push(json);
                    }
                }
            });
            Ok(Value::Null)
        }
        other => Err(format!("unknown command {other}")),
    }
}

impl Slot {
    fn new() -> Slot {
        Slot {
            key: 0,
            host: None,
            pixels: rune::Pixels::new(),
            scroll: scroll::Surface::default(),
            scrollable: false,
            size: (0, 0, 1.0),
            doc: None,
            refused: false,
            outbox: Vec::new(),
            live: Arc::new(AtomicBool::new(true)),
            src: None,
            sleep: Sleep::Awake,
            content_h: Arc::new(std::sync::atomic::AtomicU32::new(f32::INFINITY.to_bits())),
            box_h: Arc::new(std::sync::atomic::AtomicU32::new(0f32.to_bits())),
            touched: false,
            want: Arc::new(AtomicBool::new(false)),
            window: None,
            on_screen: false,
            drawn: false,
            window_shown: true,
            fed: 0,
            fed_at: None,
        }
    }
}

impl Slot {
    /// The document fits the element (nothing to scroll up or down in it), as the page last reported its height.
    fn fits(&self) -> bool {
        fits_in(f32::from_bits(self.content_h.load(Ordering::Acquire)), self.box_h.load(Ordering::Acquire))
    }
}

/// A finger on the page. It counts as the user acting (`pagePress`, focus) once it taps or drags the page itself, not
/// when it lands: a touch that goes on to scroll the chat around the page was never the page's.
fn touch(n: u32, d: &mut rune::Drag, mods: u32, tx: &mut Tx, focus_key: &str) {
    let phase = match d.phase {
        rune::Phase::Down => {
            d.data = 0.0;
            TouchPhase::Down
        }
        rune::Phase::Move => {
            if d.data == 0.0 {
                d.data = 1.0;
                press(n, tx);
            }
            TouchPhase::Move
        }
        rune::Phase::Up if d.cancelled() => TouchPhase::Cancel,
        rune::Phase::Up => {
            if d.data == 0.0 {
                press(n, tx);
                tx.focus(focus_key.to_owned(), false);
            }
            TouchPhase::Up
        }
    };
    send(n, Input::Touch { phase, x: d.x, y: d.y, mods });
}

/// The element came on screen or left, or started or stopped being drawn: the page freezes or runs on, and a page that
/// waits for a frame gets one at the window's next frame.
fn shown_changed(n: u32, tx: &mut Tx, f: impl FnOnce(&mut Slot)) {
    let waiting = with_slot(n, |slot| {
        f(slot);
        slot.tell();
        slot.shows() && slot.want.load(Ordering::Acquire)
    });
    if waiting == Some(true) {
        tx.wake_after(Duration::ZERO);
    }
    tx.live_only();
}

fn with_slot<R>(n: u32, f: impl FnOnce(&mut Slot) -> R) -> Option<R> {
    PAGES.with(|m| m.borrow_mut().get_mut(&n).map(f))
}

fn send(n: u32, input: Input) {
    with_slot(n, |s| {
        if let Some(h) = &s.host {
            if matches!(input, Input::Touch { phase: TouchPhase::Move, .. }) {
                s.fed_at = None;
            }
            h.input(input);
        }
    });
}

fn mods(tx: &Tx) -> u32 {
    let m = tx.mods();
    let mut bits = 0;
    // keyboard-types Modifiers: ALT 0x1, CONTROL 0x8, META 0x40, SHIFT 0x200
    if m.alt {
        bits |= 0x1;
    }
    if m.ctrl {
        bits |= 0x8;
    }
    if m.logo {
        bits |= 0x40;
    }
    if m.shift {
        bits |= 0x200;
    }
    bits
}

fn button(b: PointerButton) -> Button {
    match b {
        PointerButton::Secondary => Button::Right,
        PointerButton::Middle => Button::Middle,
        _ => Button::Left,
    }
}

fn bit(b: PointerButton) -> u8 {
    match b {
        PointerButton::Primary => 1,
        PointerButton::Secondary => 2,
        PointerButton::Middle => 4,
        _ => 0,
    }
}

fn key(n: u32, down: bool, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if down && !matches!(ev.key, rune::Key::Modifier { .. }) {
        press(n, tx);
    }
    let text = match &ev.key {
        rune::Key::Text(t) if !ev.is_command_chord() => Some(t.clone()),
        _ => None,
    };
    let Some(name) = crate::keys::name(&ev.key).or_else(|| text.clone()) else { return false };
    let key = match name.as_str() {
        "Space" => " ".to_owned(),
        _ => name,
    };
    send(n, Input::Key { down, key, text, mods: mods(tx), repeat: false });
    true
}

/// A user pressed something in the page: sent only from the element's real input handlers.
fn press(n: u32, tx: &mut Tx) {
    with_slot(n, |s| s.touched = true);
    crate::engine::element_event(n, "pagePress", json!({}), Some(tx));
}

fn drag(n: u32, d: &mut rune::Drag, tx: &mut Tx, focus_key: &str) {
    let m = mods(tx);
    if d.touch() {
        touch(n, d, m, tx, focus_key);
        return;
    }
    let b = tx.button();
    match d.phase {
        rune::Phase::Down => {
            if b == PointerButton::Primary {
                press(n, tx);
            }
            tx.focus(focus_key.to_owned(), false);
            send(n, Input::Down { x: d.x, y: d.y, button: button(b), buttons: bit(b), mods: m });
        }
        rune::Phase::Move => send(n, Input::Move { x: d.x, y: d.y, buttons: bit(b), mods: m }),
        rune::Phase::Up => send(n, Input::Up { x: d.x, y: d.y, button: button(b), buttons: 0, mods: m }),
    }
}

pub fn build(_eng: &Engine, n: u32, p: &Props) -> El {
    let focus_key = crate::view::rune_key(n, p);
    let html = p.html.clone().unwrap_or_default();
    let base = p.url.clone();
    let dark = p.dark.unwrap_or(false);
    let transparent = p.transparent;
    let scrollable = !transparent && !p.inert;
    let k = key_of(&html, base.as_deref(), dark, transparent);
    let level = match p.page_sleep.unwrap_or(0) {
        0 => Sleep::Awake,
        1 => Sleep::Paused,
        _ => Sleep::Released,
    };
    let (page, hand_off_vertical) = PAGES.with(|m| {
        let mut m = m.borrow_mut();
        let slot = m.entry(n).or_insert_with(Slot::new);
        if slot.key != k || slot.scrollable != scrollable {
            slot.scrollable = scrollable;
            slot.sleep = level;
            // A page re-opened for new html, url or dark starts with nothing queued; the first open keeps what was
            // posted before it.
            if slot.key != 0 {
                slot.outbox.clear();
            }
            slot.key = k;
            slot.retire();
            slot.refused = false;
            slot.src = Some((html.clone(), base.clone(), dark, transparent));
            slot.doc = Some((html, base, dark, transparent));
            if slot.size.0 > 0 {
                open(n, slot);
            }
        } else if slot.sleep != level {
            slot.apply_sleep(n, level);
        }
        // A drag over a nested scroller or a CSS touch-action region still belongs to Blitz. Its
        // target follows the same layer as its pixels; events need coordinates in the page viewport.
        let page = slot.scroll.build(n, |area, offset| {
            let focus_key = focus_key.clone();
            area.pointer_buttons([PointerButton::Secondary, PointerButton::Middle])
                .on_drag(move |_s: &mut Win, d: &mut rune::Drag, tx: &mut Tx| {
                    let [x, y] = offset.get();
                    d.x += x;
                    d.y += y;
                    drag(n, d, tx, &focus_key);
                })
        });
        (page.unwrap_or_else(|| el().pixels(&slot.pixels)), slot.fits() || slot.scroll.touch())
    });
    // A vertical drag goes to the native viewport or to the chat around a page that fits.
    // The DOM still hears taps, horizontal drags, and the cancellation when Rune takes over.
    let page = if hand_off_vertical { page.touch_drag_axis(true) } else { page };
    page.on_layout_tx(move |s: &mut Win, r: [f32; 4], tx: &mut Tx| {
            let scale = tx.scale();
            let (w, h) = ((r[2] * scale).round().max(1.0) as u32, (r[3] * scale).round().max(1.0) as u32);
            with_slot(n, |slot| {
                slot.window = Some(s.node);
                if slot.size == (w, h, scale) {
                    return;
                }
                let fitted = slot.fits();
                slot.size = (w, h, scale);
                slot.box_h.store(r[3].to_bits(), Ordering::Release);
                if slot.fits() != fitted {
                    refit(n);
                }
                match &slot.host {
                    Some(host) => host.resize(w, h, scale, false),
                    None if !slot.refused => open(n, slot),
                    None => {}
                }
            });
        })
        .on_intersection(rune::IntersectionSpec::new(), move |_s: &mut Win, e: rune::IntersectionEntry, tx: &mut Tx| {
            // Any part on screen counts: a page half scrolled away still animates where it shows.
            shown_changed(n, tx, |slot| slot.on_screen = e.is_intersecting);
        })
        .on_drawn_shows(move |_s: &mut Win, on: bool, tx: &mut Tx| {
            shown_changed(n, tx, |slot| slot.drawn = on);
        })
        .pointer_buttons([PointerButton::Secondary, PointerButton::Middle])
        .on_pointer_move_local(move |_s: &mut Win, ev: rune::PointerEvent, tx: &mut Tx| {
            if !ev.pressing {
                send(n, Input::Move { x: ev.x, y: ev.y, buttons: 0, mods: mods(tx) });
            }
        })
        .on_drag(move |_s: &mut Win, d: &mut rune::Drag, tx: &mut Tx| {
            drag(n, d, tx, &focus_key);
        })
        .on_hover_change(move |_s: &mut Win, inside: bool, _tx: &mut Tx| {
            if !inside {
                send(n, Input::Leave);
            }
        })
        .on_wheel(move |_s: &mut Win, w: rune::WheelEvent, tx: &mut Tx| {
            if !w.touch && w.dy.abs() >= w.dx.abs() && with_slot(n, |s| s.scroll.wheel(w.x, w.y)) == Some(true) {
                return false;
            }
            let (dx, dy) = match w.lines.filter(|_| !w.precise) {
                Some((lx, ly)) => (lx as f64 * 40.0, ly as f64 * 40.0),
                None => (w.dx as f64, w.dy as f64),
            };
            // A page whose document fits has nothing to scroll up or down: the wheel scrolls what holds it.
            let fits = with_slot(n, |s| {
                let content = f32::from_bits(s.content_h.load(Ordering::Acquire));
                content <= s.size.1 as f32 / s.size.2.max(0.01) + 1.0
            });
            if fits == Some(true) && dy.abs() >= dx.abs() {
                return false;
            }
            send(n, Input::Wheel { x: w.x, y: w.y, dx: -dx, dy: -dy, mods: mods(tx) });
            true
        })
        .focusable(true)
        .on_key(move |_s: &mut Win, ev: &KeyEvent, tx: &mut Tx| key(n, true, ev, tx))
        .on_key_up(move |_s: &mut Win, ev: &KeyEvent, tx: &mut Tx| key(n, false, ev, tx))
}