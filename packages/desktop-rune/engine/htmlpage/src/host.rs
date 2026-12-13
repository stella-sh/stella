//! A page served on a thread of its own: the document, its raster and (with `js`) its Hermes VM live
//! there; the embedder talks to it through [`PageHost`] from any thread and gets frames and state back
//! through [`Embed`].

use std::cell::Cell;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use blitz_traits::events::{
    BlitzKeyEvent, BlitzPointerEvent, BlitzPointerId, BlitzWheelDelta, BlitzWheelEvent, BlitzWheelPhase, BlitzWheelSource, KeyState, MouseEventButton,
    MouseEventButtons, PointerCoords, PointerDetails, UiEvent,
};
use blitz_traits::navigation::{NavigationOptions, NavigationProvider};
use keyboard_types::{Code, Key, Location, Modifiers};

use crate::page::{CursorIcon, Page, PageConfig, Shell};

/// What a page tells its embedder.
#[derive(Debug, Clone)]
pub enum PageState {
    /// A frame went out; `first` once, with the time from [`PageHost::open`] to it; `w`×`h` its physical size.
    Painted { first: bool, ms: f64, w: u32, h: u32 },
    /// The document's height in CSS pixels changed (the bottom of its body's margin box, or of what overflows it),
    /// for an embedder that sizes the page to its content.
    Content { h: f32 },
    /// The page can't stay native (a script failed while loading, or used what this engine lacks).
    Fallback(String),
    Cursor(Option<CursorIcon>),
    /// A link or form asked to go somewhere else.
    Navigate(String),
    /// The page called `__stellaBridge.post(data)`: `data` as JSON text.
    Message(String),
}

pub struct Embed {
    /// A new raster: physical width, height, straight-alpha RGBA, handed over (the page keeps no copy of it). An empty
    /// raster (0×0) means the page let its picture go while it sleeps ([`Sleep::Released`]).
    pub frame: Arc<dyn Fn(u32, u32, Vec<u8>) + Send + Sync>,
    pub state: Arc<dyn Fn(PageState) + Send + Sync>,
    /// Loads for schemes other than data:, file: and http(s):.
    pub custom: Option<crate::net::Custom>,
    /// Whether the page may fetch from the network.
    pub remote: bool,
    pub clipboard: Option<Arc<dyn Fn(String) + Send + Sync>>,
    /// The display's clock: the page asks for a frame with it, and gets one when the embedder calls [`PageHost::frame`]
    /// (at the display's next refresh). Once a page has painted, its animation frame callbacks and what changed in it
    /// (from timers, messages or input) are drawn only in those frames, so it never draws faster than the display.
    /// Without one (examples, CI), a 16 ms ticker runs the page's animation and changes paint at once.
    pub frames: Option<Arc<dyn Fn() + Send + Sync>>,
}

pub struct Open {
    pub html: String,
    pub base_url: Option<String>,
    /// Physical pixels.
    pub width: u32,
    pub height: u32,
    pub scale: f32,
    pub dark: bool,
    /// Clear where the page paints nothing (see [`PageConfig::transparent`](crate::PageConfig)).
    pub transparent: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Button {
    Left,
    Middle,
    Right,
}

/// Input in CSS pixels relative to the page's top left; `mods` as keyboard-types bits.
#[derive(Debug, Clone)]
pub enum Input {
    Move { x: f32, y: f32, buttons: u8, mods: u32 },
    Down { x: f32, y: f32, button: Button, buttons: u8, mods: u32 },
    Up { x: f32, y: f32, button: Button, buttons: u8, mods: u32 },
    Leave,
    /// One finger on a touchscreen (the primary pointer, a finger to Blitz): a drag pans what scrolls under it (with a
    /// fling) unless `touch-action` says otherwise, and a tap clicks. `Cancel` lets go without a click (the
    /// embedder gave the touch to something else, a chat scrolling around the page).
    Touch { phase: TouchPhase, x: f32, y: f32, mods: u32 },
    /// Pixel deltas, positive to scroll content down/right.
    Wheel { x: f32, y: f32, dx: f64, dy: f64, mods: u32 },
    /// `key`: a DOM key name ("Enter", "ArrowLeft") or the produced text.
    Key { down: bool, key: String, text: Option<String>, mods: u32, repeat: bool },
    Paste(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TouchPhase {
    Down,
    Move,
    Up,
    Cancel,
}

/// How much of a page runs while it isn't seen (an inline page scrolled away).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sleep {
    /// Runs and paints.
    Awake,
    /// Frozen: no timers, animation frames, CSS animations or paints; its renderer is dropped, the last picture stays.
    /// A page asked to pause before its first frame paints that frame first.
    Paused,
    /// Frozen like `Paused`, and the picture goes too (an empty raster to the embedder). Back to `Paused` paints one
    /// frame and freezes again; back to `Awake` runs on.
    Released,
}

/// Where a page's thread waits while it sleeps.
#[derive(Default)]
struct GateState {
    level: Option<Sleep>,
    closed: bool,
    /// A freeze task is queued or running on the page's thread.
    frozen: bool,
}

#[derive(Default)]
pub(crate) struct Gate {
    state: Mutex<GateState>,
    cv: Condvar,
}

impl Gate {
    fn lock(&self) -> std::sync::MutexGuard<'_, GateState> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn level(st: &GateState) -> Sleep {
        st.level.unwrap_or(Sleep::Awake)
    }
}

pub(crate) type Task = Box<dyn FnOnce() + Send>;

/// Posts work to a page's thread, from any thread.
#[derive(Clone)]
pub(crate) enum Runner {
    Plain(Sender<Task>),
    #[cfg(feature = "js")]
    Js(Arc<crate::js::Vm>),
}

impl Runner {
    pub(crate) fn post(&self, f: Task) -> bool {
        match self {
            Runner::Plain(tx) => tx.send(f).is_ok(),
            #[cfg(feature = "js")]
            Runner::Js(vm) => vm.handle.run(move |ctl| crate::js::with_control(ctl, f)),
        }
    }
}

/// The page's state on its thread.
pub(crate) struct Ctx {
    pub page: Page,
    pub embed: Embed,
    pub scroll: Option<crate::scroll::Scroll>,
    pub opened: Instant,
    pub painted: bool,
    pub dirty: bool,
    pub failed: bool,
    #[cfg_attr(not(feature = "js"), allow(dead_code))]
    pub pending: Arc<AtomicUsize>,
    pub runner: Runner,
    #[cfg_attr(not(feature = "js"), allow(dead_code))]
    pub pump_queued: Arc<AtomicBool>,
    pub animating: bool,
    /// Page scripts are still loading: nothing is painted until they, DOMContentLoaded and load have run.
    pub booting: bool,
    pub gate: Arc<Gate>,
    /// Asked to sleep before the first frame: freeze right after painting it.
    pub freeze_after_paint: bool,
    /// The animation ticker that may run: a ticker from before a freeze stops instead of doubling the new one.
    pub tick_gen: u64,
    /// The content height last reported, CSS pixels.
    pub content_h: f32,
    /// A frame was asked of the display clock ([`Embed::frames`]) and hasn't come yet.
    pub asked: bool,
}

thread_local! {
    static CTX: Cell<*mut Ctx> = const { Cell::new(std::ptr::null_mut()) };
    /// The pump running is the animation ticker's frame.
    static TICK: Cell<bool> = const { Cell::new(false) };
}

/// The page served on this thread, while one is.
///
/// # Safety
/// Single-threaded and never held across a call that can re-enter another `ctx()` borrow for the same field.
pub(crate) fn ctx() -> Option<&'static mut Ctx> {
    let p = CTX.with(Cell::get);
    // SAFETY: set only on the page's own thread, to a Box this thread owns until `close`.
    if p.is_null() { None } else { Some(unsafe { &mut *p }) }
}

/// Marks the page changed and makes sure a pump follows.
#[cfg_attr(not(feature = "js"), allow(dead_code))]
pub(crate) fn invalidate() {
    if let Some(c) = ctx() {
        c.dirty = true;
        schedule_pump(c);
    }
}

#[cfg_attr(not(feature = "js"), allow(dead_code))]
fn schedule_pump(c: &Ctx) {
    if !c.pump_queued.swap(true, Ordering::AcqRel) {
        let q = c.pump_queued.clone();
        c.runner.post(Box::new(move || {
            q.store(false, Ordering::Release);
            pump();
        }));
    }
}

/// Takes in what loaded, resolves and paints when something changed.
pub(crate) fn pump() {
    let Some(c) = ctx() else { return };
    if c.failed || c.booting {
        return;
    }
    // Frame callbacks and animations advance on the ticker's frames (and the first); other pumps paint what changed.
    let tick = TICK.get() || !c.painted;
    #[cfg(feature = "js")]
    crate::js::before_frame(tick);
    let Some(c) = ctx() else { return };
    c.page.resolve();
    #[cfg(feature = "js")]
    {
        crate::js::after_resolve();
        let Some(c) = ctx() else { return };
        if c.dirty && !c.failed {
            c.page.resolve();
        }
    }
    let Some(c) = ctx() else { return };
    if c.failed {
        return;
    }
    if c.page.blocked() && c.opened.elapsed() < Duration::from_secs(5) {
        return;
    }
    let animating = c.page.animating();
    // With the display's clock, what changed since the last frame waits for the next one: a page that changes itself
    // from timers (or many messages) draws at the display's rate at most, not once per change.
    let wait_for_frame = c.embed.frames.is_some() && c.painted && !tick;
    if wait_for_frame || !(c.dirty || (animating && tick) || !c.painted) {
        if animating || (wait_for_frame && c.dirty) {
            next_frame(c);
        }
        return;
    }
    c.dirty = false;
    paint(c);
    let content = c.page.content_height();
    if (content - c.content_h).abs() >= 0.5 {
        c.content_h = content;
        (c.embed.state)(PageState::Content { h: content });
    }
    if c.freeze_after_paint {
        c.freeze_after_paint = false;
        freeze();
        return;
    }
    if animating {
        next_frame(c);
    }
    c.animating = animating;
}

/// Makes sure the page's next animation frame comes: asks the display's clock once (see [`Embed::frames`]), or starts
/// the page's own ticker if it isn't running.
fn next_frame(c: &mut Ctx) {
    if let Some(ask) = &c.embed.frames {
        if !c.asked {
            c.asked = true;
            ask();
        }
    } else if !c.animating {
        c.animating = true;
        tick_while_animating(c.runner.clone(), c.tick_gen);
    }
}

/// A frame from the display's clock: animation frame callbacks run, then what changed is drawn. Asks for the next one
/// while the document animates or scripts want frames.
fn display_frame() {
    let Some(c) = ctx() else { return };
    c.asked = false;
    TICK.set(true);
    pump();
    TICK.set(false);
    #[cfg(feature = "js")]
    if crate::js_wants_frames() {
        want_frames();
    }
}

/// Renders and hands the raster over.
fn paint(c: &mut Ctx) {
    let (w, h) = c.page.size();
    if !c.scroll.as_mut().is_some_and(|scroll| scroll.present(&mut c.page)) {
        c.page.render();
        (c.embed.frame)(w, h, std::mem::take(&mut c.page.frame));
        if let Some(scroll) = &mut c.scroll {
            scroll.clear();
        }
    }
    let first = !c.painted;
    c.painted = true;
    (c.embed.state)(PageState::Painted { first, ms: c.opened.elapsed().as_secs_f64() * 1000.0, w, h });
}

/// Runs on the page's thread while it sleeps: holds it (so no timer, frame callback, CSS animation, input or message
/// runs; they wait in order) until [`PageHost::sleep`] wakes it or the page closes. What arrives meanwhile runs after.
pub(crate) fn freeze() {
    let Some(c) = ctx() else { return };
    let gate = c.gate.clone();
    if !c.painted && !c.failed {
        // The first frame first: a page asleep before it ever painted would come back blank.
        c.freeze_after_paint = true;
        return;
    }
    c.animating = false;
    c.tick_gen += 1;
    c.page.release_raster();
    if let Some(scroll) = &mut c.scroll {
        scroll.pause();
    }
    trim_soon();
    let mut released = false;
    let mut st = gate.lock();
    loop {
        let level = Gate::level(&st);
        if st.closed || level == Sleep::Awake {
            st.frozen = false;
            break;
        }
        drop(st);
        if let Some(c) = ctx() {
            match level {
                Sleep::Released if !released => {
                    if let Some(scroll) = &mut c.scroll {
                        scroll.clear();
                    }
                    (c.embed.frame)(0, 0, Vec::new());
                    released = true;
                }
                Sleep::Paused if released => {
                    c.page.resolve();
                    paint(c);
                    c.page.release_raster();
                    if let Some(scroll) = &mut c.scroll {
                        scroll.pause();
                    }
                    released = false;
                }
                _ => {}
            }
        }
        st = gate.lock();
        while !st.closed && Gate::level(&st) == level {
            st = gate.cv.wait(st).unwrap_or_else(|e| e.into_inner());
        }
    }
    let closed = st.closed;
    drop(st);
    if closed {
        return;
    }
    if let Some(c) = ctx() {
        c.dirty = true;
    }
    pump();
    #[cfg(feature = "js")]
    if crate::js_wants_frames() {
        want_frames();
    }
}

/// Re-pumps every 16 ms while the document animates (CSS transitions and animations, rAF).
fn tick_while_animating(runner: Runner, generation: u64) {
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_millis(16));
            let (tx, rx) = channel::<bool>();
            let ok = runner.post(Box::new(move || {
                if ctx().is_none_or(|c| c.tick_gen != generation) {
                    let _ = tx.send(false);
                    return;
                }
                let more = ctx().map(|c| c.animating || crate::js_wants_frames());
                TICK.set(true);
                pump();
                TICK.set(false);
                let _ = tx.send(more.unwrap_or(false) && ctx().is_some_and(|c| c.animating || crate::js_wants_frames()));
            }));
            if !ok || !rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false) {
                return;
            }
        }
    });
}

/// Starts the animation ticker if it isn't running (a script asked for frames).
#[cfg_attr(not(feature = "js"), allow(dead_code))]
pub(crate) fn want_frames() {
    if let Some(c) = ctx()
        && Gate::level(&c.gate.lock()) == Sleep::Awake
    {
        next_frame(c);
    }
}

/// Gives freed memory back to the system soon after pages close or let their rasters go: glibc keeps what a page's
/// threads freed in its arenas otherwise (a chat that closed 50 pages kept ~300 MB). Debounced; one trim per quiet half
/// second. On Android, Scudo holds freed blocks in its caches until purged. Other platforms' allocators return it themselves.
pub(crate) fn trim_soon() {
    #[cfg(any(all(target_os = "linux", target_env = "gnu"), target_os = "android"))]
    {
        use std::sync::OnceLock;
        static TRIM: OnceLock<Sender<()>> = OnceLock::new();
        let tx = TRIM.get_or_init(|| {
            let (tx, rx) = channel::<()>();
            let _ = std::thread::Builder::new().name("html-page-trim".into()).spawn(move || {
                while rx.recv().is_ok() {
                    while rx.recv_timeout(Duration::from_millis(500)).is_ok() {}
                    // SAFETY: malloc_trim only walks the allocator's own arenas.
                    #[cfg(target_env = "gnu")]
                    unsafe { libc::malloc_trim(0) };
                    // SAFETY: bionic's mallopt purge only releases free memory. M_PURGE_ALL (-104, Android 14+) also
                    // empties the per-thread caches; older releases refuse it, so M_PURGE (-101) follows.
                    #[cfg(target_os = "android")]
                    unsafe {
                        unsafe extern "C" {
                            fn mallopt(param: libc::c_int, value: libc::c_int) -> libc::c_int;
                        }
                        if mallopt(-104, 0) == 0 {
                            mallopt(-101, 0);
                        }
                    }
                }
            });
            tx
        });
        let _ = tx.send(());
    }
}

/// Tells the embedder the page must leave; nothing more is painted.
#[cfg_attr(not(feature = "js"), allow(dead_code))]
pub(crate) fn fail(reason: String) {
    if let Some(c) = ctx()
        && !c.failed
    {
        c.failed = true;
        (c.embed.state)(PageState::Fallback(reason));
    }
}

struct Nav(Arc<dyn Fn(PageState) + Send + Sync>);
impl NavigationProvider for Nav {
    fn navigate_to(&self, options: NavigationOptions) {
        (self.0)(PageState::Navigate(options.url.to_string()));
    }
}

pub struct PageHost {
    runner: Runner,
    closed: Arc<AtomicBool>,
    offsets: crate::scroll::Offsets,
    gate: Arc<Gate>,
    /// A display frame is queued on the page's thread (see [`PageHost::frame`]).
    frame_queued: Arc<AtomicBool>,
}

fn pointer(x: f32, y: f32, button: Option<Button>, buttons: u8, mods: u32) -> BlitzPointerEvent {
    let scroll = ctx().map(|c| { let s = c.page.doc.viewport_scroll(); (s.x, s.y) }).unwrap_or((0.0, 0.0));
    BlitzPointerEvent {
        id: BlitzPointerId::mouse(),
        is_primary: true,
        coords: PointerCoords { screen_x: x, screen_y: y, client_x: x, client_y: y, page_x: x + scroll.0 as f32, page_y: y + scroll.1 as f32 },
        button: match button {
            Some(Button::Middle) => MouseEventButton::Auxiliary,
            Some(Button::Right) => MouseEventButton::Secondary,
            _ => MouseEventButton::Main,
        },
        buttons: MouseEventButtons::from_bits_truncate(buttons),
        mods: Modifiers::from_bits_truncate(mods),
        details: PointerDetails::default(),
        element: Default::default(),
        active_pointers: Default::default(),
    }
}

fn finger(x: f32, y: f32, pressed: bool, mods: u32) -> BlitzPointerEvent {
    let mut p = pointer(x, y, Some(Button::Left), if pressed { 1 } else { 0 }, mods);
    p.id = BlitzPointerId::finger(0);
    p
}

fn ui_event(input: Input) -> Option<UiEvent> {
    Some(match input {
        Input::Touch { phase, x, y, mods } => match phase {
            TouchPhase::Down => UiEvent::PointerDown(finger(x, y, true, mods)),
            TouchPhase::Move => UiEvent::PointerMove(finger(x, y, true, mods)),
            TouchPhase::Up => UiEvent::PointerUp(finger(x, y, false, mods)),
            TouchPhase::Cancel => UiEvent::PointerCancel(finger(x, y, false, mods)),
        },
        Input::Move { x, y, buttons, mods } => UiEvent::PointerMove(pointer(x, y, None, buttons, mods)),
        Input::Down { x, y, button, buttons, mods } => UiEvent::PointerDown(pointer(x, y, Some(button), buttons, mods)),
        Input::Up { x, y, button, buttons, mods } => UiEvent::PointerUp(pointer(x, y, Some(button), buttons, mods)),
        Input::Leave => UiEvent::PointerLeave(pointer(-1.0, -1.0, None, 0, 0)),
        Input::Wheel { x, y, dx, dy, mods } => {
            let p = pointer(x, y, None, 0, mods);
            UiEvent::Wheel(BlitzWheelEvent {
                delta: BlitzWheelDelta::Pixels(dx, dy),
                phase: BlitzWheelPhase::Moved,
                source: BlitzWheelSource::Unknown,
                coords: p.coords,
                buttons: p.buttons,
                mods: p.mods,
                element: Default::default(),
            })
        }
        Input::Key { down, key, text, mods, repeat } => {
            let k = Key::from_str(&key).unwrap_or_else(|_| Key::Character(key.clone()));
            let ev = BlitzKeyEvent {
                key: k,
                code: Code::Unidentified,
                modifiers: Modifiers::from_bits_truncate(mods),
                location: Location::Standard,
                is_auto_repeating: repeat,
                is_composing: false,
                state: if down { KeyState::Pressed } else { KeyState::Released },
                text: text.map(Into::into),
            };
            if down { UiEvent::KeyDown(ev) } else { UiEvent::KeyUp(ev) }
        }
        Input::Paste(text) => UiEvent::Paste(text),
    })
}

impl PageHost {
    /// Opens a page natively, or says why it can't (the caller then uses the WebView).
    pub fn open(o: Open, embed: Embed) -> Result<PageHost, Vec<String>> {
        Self::open_inner(o, embed, None)
    }

    /// For a full-page embedder with a native scroll viewport.
    pub fn open_scrolling(o: Open, embed: Embed, publish: crate::scroll::Publish) -> Result<PageHost, Vec<String>> {
        Self::open_inner(o, embed, Some(publish))
    }

    /// Position already displayed by the compositor, in CSS pixels.
    pub fn scrolled(&self, epoch: u64, y: f32) {
        self.offsets.post(&self.runner, epoch, y);
    }

    fn open_inner(o: Open, embed: Embed, publish: Option<crate::scroll::Publish>) -> Result<PageHost, Vec<String>> {
        let verdict = crate::scan(&o.html, cfg!(feature = "js"));
        if !verdict.native() {
            return Err(verdict.reasons);
        }
        let closed = Arc::new(AtomicBool::new(false));
        let gate = Arc::new(Gate::default());
        let g2 = gate.clone();
        let opened = Instant::now();
        let runner = start_runner(verdict.scripts)?;
        let r2 = runner.clone();
        let scripts = verdict.scripts;
        runner.post(Box::new(move || {
            let pump_queued = Arc::new(AtomicBool::new(false));
            let waker_runner = r2.clone();
            let wq = pump_queued.clone();
            let wake: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                if !wq.swap(true, Ordering::AcqRel) {
                    let q = wq.clone();
                    waker_runner.post(Box::new(move || {
                        q.store(false, Ordering::Release);
                        if let Some(c) = ctx() {
                            c.dirty = true;
                        }
                        pump();
                    }));
                }
            });
            let net = Arc::new(crate::net::Net::new(wake.clone(), embed.custom.clone(), embed.remote));
            let pending = net.pending.clone();
            let shell = Arc::new(Shell { redraw: wake, cursor: Mutex::new(None), clipboard: embed.clipboard.clone() });
            let mut page = Page::new(PageConfig { html: o.html, base_url: o.base_url, width: o.width, height: o.height, scale: o.scale, dark: o.dark, transparent: o.transparent, net, shell });
            page.doc.set_navigation_provider(Arc::new(Nav(embed.state.clone())));
            let c = Box::new(Ctx {
                page,
                embed,
                scroll: publish.map(crate::scroll::Scroll::new),
                opened,
                painted: false,
                dirty: true,
                failed: false,
                pending,
                runner: r2,
                pump_queued,
                animating: false,
                booting: false,
                gate: g2,
                freeze_after_paint: false,
                tick_gen: 0,
                content_h: 0.0,
                asked: false,
            });
            CTX.with(|p| p.set(Box::into_raw(c)));
            if scripts {
                #[cfg(feature = "js")]
                if let Err(e) = crate::js::boot() {
                    fail(e);
                    return;
                }
            }
            pump();
        }));
        Ok(PageHost { runner, closed, gate, offsets: Default::default(), frame_queued: Arc::new(AtomicBool::new(false)) })
    }

    /// The display refreshed for a page that asked for a frame ([`Embed::frames`]): it runs its animation frame
    /// callbacks and draws. A frame still waiting to run takes this one in, so a slow page drops refreshes instead of
    /// queueing them.
    pub fn frame(&self) {
        if self.frame_queued.swap(true, Ordering::AcqRel) {
            return;
        }
        let q = self.frame_queued.clone();
        self.runner.post(Box::new(move || {
            q.store(false, Ordering::Release);
            display_frame();
        }));
    }

    /// Freezes the page or lets it run again (see [`Sleep`]). Cheap to call with the level it already has.
    pub fn sleep(&self, level: Sleep) {
        let mut st = self.gate.lock();
        if st.closed || st.level.unwrap_or(Sleep::Awake) == level {
            return;
        }
        st.level = Some(level);
        let post = level != Sleep::Awake && !st.frozen;
        if post {
            st.frozen = true;
        }
        drop(st);
        self.gate.cv.notify_all();
        if post {
            // The VM gives back what it can before it stops: a collection runs ahead of the freeze.
            #[cfg(feature = "js")]
            if let Runner::Js(vm) = &self.runner {
                vm.handle.collect();
            }
            self.runner.post(Box::new(freeze));
        }
    }

    pub fn resize(&self, width: u32, height: u32, scale: f32, dark: bool) {
        self.runner.post(Box::new(move || {
            if let Some(c) = ctx()
                && c.page.set_viewport(width, height, scale, dark)
            {
                c.dirty = true;
                #[cfg(feature = "js")]
                crate::js::resized();
                pump();
            }
        }));
    }

    pub fn input(&self, input: Input) {
        self.runner.post(Box::new(move || {
            let Some(c) = ctx() else { return };
            if c.failed {
                return;
            }
            let Some(ev) = ui_event(input) else { return };
            let before = c.page.cursor();
            #[cfg(feature = "js")]
            crate::js::dispatch_ui(ev);
            #[cfg(not(feature = "js"))]
            c.page.ui_event(ev, blitz_dom::NoopEventHandler);
            let Some(c) = ctx() else { return };
            let after = c.page.cursor();
            if after != before {
                (c.embed.state)(PageState::Cursor(after));
            }
            c.dirty = true;
            pump();
        }));
    }

    /// Delivers a message (JSON text) to the page's `__stellaBridge.receive`, from any thread. Messages that arrive
    /// before the page set `receive` wait in the page (the newest 256) and go to it, in order, once it does. A page
    /// without scripts has nobody to receive them and drops them.
    pub fn post(&self, json: String) {
        self.runner.post(Box::new(move || {
            let Some(c) = ctx() else { return };
            if c.failed {
                return;
            }
            #[cfg(feature = "js")]
            {
                crate::js::message(json);
                // What receive changed paints as after input: microtasks and timers run on the VM's loop after this
                // task, and their DOM changes schedule their own pump.
                if let Some(c) = ctx() {
                    c.dirty = true;
                }
                pump();
            }
            #[cfg(not(feature = "js"))]
            drop(json);
        }));
    }

    /// Ends the page and frees its thread (and VM).
    pub fn close(self) {
        drop(self);
    }
}

impl Drop for PageHost {
    fn drop(&mut self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        // A sleeping page's thread waits on its gate: let it go so the close below can run.
        self.gate.lock().closed = true;
        self.gate.cv.notify_all();
        self.runner.post(Box::new(|| {
            let p = CTX.with(|p| p.replace(std::ptr::null_mut()));
            if !p.is_null() {
                // SAFETY: the Box this thread made in `open`; nothing else holds it once CTX is cleared.
                drop(unsafe { Box::from_raw(p) });
                trim_soon();
            }
        }));
        #[cfg(feature = "js")]
        if let Runner::Js(vm) = &self.runner {
            vm.stop();
        }
    }
}

fn start_runner(scripts: bool) -> Result<Runner, Vec<String>> {
    #[cfg(feature = "js")]
    if scripts {
        return crate::js::start().map(Runner::Js).map_err(|e| vec![e]);
    }
    let _ = scripts;
    let (tx, rx) = channel::<Task>();
    std::thread::Builder::new()
        .name("html-page".into())
        .spawn(move || {
            for task in rx {
                task();
                if ctx().is_none() {
                    // Closed (or failed to open): the thread ends with the page.
                    if CTX.with(Cell::get).is_null() {
                        continue;
                    }
                }
            }
        })
        .map_err(|e| vec![e.to_string()])?;
    Ok(Runner::Plain(tx))
}