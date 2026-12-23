//! A page served on a thread of its own: the document, its raster and (with `js`) its Hermes VM live
//! there; the embedder talks to it through [`PageHost`] from any thread and gets frames and state back
//! through [`Embed`].

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex};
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
    #[cfg(feature = "desktop")]
    Gpu(Arc<crate::GpuPage>),
    /// A frame went out; `first` once, with the time from [`PageHost::open`] to it.
    Painted { first: bool, ms: f64 },
    /// The picture stands still while a graphics process works (true), and moves again.
    Waiting(bool),
    /// The page can't stay native (a script failed while loading, or used what this engine lacks).
    Fallback(String),
    Cursor(Option<CursorIcon>),
    /// A link or form asked to go somewhere else.
    Navigate(String),
    /// The page called `__stellaBridge.post(data)`: `data` as JSON text.
    Message(String),
}

pub struct Embed {
    /// A new raster: physical width, height, straight-alpha RGBA.
    pub frame: Arc<dyn Fn(u32, u32, Vec<u8>) + Send + Sync>,
    pub state: Arc<dyn Fn(PageState) + Send + Sync>,
    /// Loads for schemes other than data:, file: and http(s):.
    pub custom: Option<crate::net::Custom>,
    /// Whether the page may fetch from the network at all (where it may go is the page's [`crate::policy::Policy`]).
    pub remote: bool,
    pub clipboard: Option<Arc<dyn Fn(String) + Send + Sync>>,
    /// The embedder's display clock. Called, on the page's thread, once the page has painted and wants another frame
    /// (animation frame callbacks, a change to draw, a running CSS animation or scroll glide); the embedder answers
    /// with one [`PageHost::frame`] at its display's next refresh, and only while the page shows. Until then the page
    /// draws nothing, so it never draws faster than the display. `None`: the page paces itself at 60 Hz.
    pub frames: Option<Arc<dyn Fn() + Send + Sync>>,
}

/// A Rune game is a script, not a document. A verified offline module has no bridge or origin.
pub struct Game {
    pub source: String,
    pub width: u32,
    pub height: u32,
    pub scale: f32,
    pub dark: bool,
    /// The owner's own pinned file, checked by its hash.
    pub pinned: Option<Pinned>,
}
pub struct Pinned {
    pub assets: crate::assets::Assets,
    /// Where what the game saves is kept; without it the game has no storage.
    pub save: Option<std::path::PathBuf>,
}
/// A game on its way to its page's thread.
pub(crate) struct Module {
    pub source: String,
    pub assets: Option<Arc<crate::assets::Assets>>,
    pub save: Option<std::path::PathBuf>,
}

pub struct Open {
    pub html: String,
    pub base_url: Option<String>,
    /// Physical pixels.
    pub width: u32,
    pub height: u32,
    pub scale: f32,
    pub dark: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Button {
    Left,
    Middle,
    Right,
}

/// A channel for a single interval of focused, visible game input. The window discards
/// it on blur, so a late VM request can never capture a different surface or window.
#[derive(Debug, Default)]
pub struct GameControls {
    pub lock: AtomicBool,
    pub pads: AtomicBool,
}

#[derive(Debug, Clone)]
pub enum GameInput {
    Focus(Option<Arc<GameControls>>),
    Key { down: bool, code: String, key: String, mods: u32, repeat: bool },
    Lock(bool),
    Motion { dx: f32, dy: f32, mods: u32 },
    Cancel,
    Pad { index: u32, values: Option<Vec<f64>> },
}

/// Input in CSS pixels relative to the page's top left; `mods` as keyboard-types bits.
#[derive(Debug, Clone)]
pub enum Input {
    Move { x: f32, y: f32, buttons: u8, mods: u32 },
    Down { x: f32, y: f32, button: Button, buttons: u8, mods: u32 },
    Up { x: f32, y: f32, button: Button, buttons: u8, mods: u32 },
    Leave,
    /// Pixel deltas in the DOM's sign (a page's `deltaY`): positive scrolls the content down/right, as the wheel
    /// turned toward the user or fingers pushed up without natural scrolling do. `kind` and `phase` say where it came
    /// from: Blitz locks a finger gesture to its axis, and whole notches ease (see [`WheelKind::Notch`]).
    Wheel { x: f32, y: f32, dx: f64, dy: f64, mods: u32, kind: WheelKind, phase: WheelPhase },
    /// `key`: a DOM key name ("Enter", "ArrowLeft") or the produced text.
    Key { down: bool, key: String, text: Option<String>, mods: u32, repeat: bool },
    Paste(String),
    Game(GameInput),
}

/// Where a wheel delta comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WheelKind {
    #[default]
    Unknown,
    /// Whole notches of a mouse wheel: each is one wheel event for the page, and its default scroll glides there over
    /// 100–200 ms (Chromium's wheel ease, as Stella's own scroll views do) instead of jumping a notch per frame.
    Notch,
    /// Fingers on a trackpad (or a touchscreen pan): point-precise and applied as they come.
    Finger,
    /// The system coasting after the fingers lifted.
    Momentum,
}

/// Where a wheel delta falls in its gesture; devices without gestures send every delta as `Moved`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WheelPhase {
    Began,
    #[default]
    Moved,
    Ended,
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
    pub game: bool,
    pub embed: Embed,
    pub scroll: Option<crate::scroll::Scroll>,
    /// What the page may load (its folder, the origins it may reach), fixed when it opens.
    #[cfg_attr(not(feature = "js"), allow(dead_code))]
    pub policy: Arc<crate::policy::Policy>,
    pub opened: Instant,
    pub painted: bool,
    pub dirty: bool,
    pub failed: bool,
    #[cfg_attr(not(feature = "js"), allow(dead_code))]
    pub pending: Arc<AtomicUsize>,
    pub runner: Runner,
    #[cfg_attr(not(feature = "js"), allow(dead_code))]
    pub pump_queued: Arc<AtomicBool>,
    /// Page scripts are still loading: nothing is painted until they, DOMContentLoaded and load have run.
    pub booting: bool,
    /// A notch scroll easing toward where the wheel sent it.
    pub glide: Option<Glide>,
    /// Where frames come from: the embedder's display or the page's own 60 Hz clock.
    clock: Clock,
    /// A frame was asked for and hasn't come yet.
    asked: bool,
    /// A frame is running: what changes in it is drawn by it, without asking for another.
    in_frame: bool,
    /// Whether the embedder shows the page (see [`PageHost::set_visible`]).
    shown: Arc<AtomicBool>,
    /// Whether the page's timers are held now (after its first frame, while it doesn't show).
    held: bool,
}

const REFILL_DELAY: Duration = Duration::from_millis(100);

#[derive(Default)]
struct ResizeState {
    pending: Mutex<Option<(u32, u32, f32, bool)>>,
    queued: AtomicBool,
    refill_at: Mutex<Option<Instant>>,
    refill_running: AtomicBool,
}

impl ResizeState {

    fn schedule_refill(self: &Arc<Self>, runner: &Runner, closed: &Arc<AtomicBool>) {
        *self.refill_at.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now() + REFILL_DELAY);
        if self.refill_running.swap(true, Ordering::AcqRel) {
            return;
        }
        let state = self.clone();
        let runner = runner.clone();
        let closed = closed.clone();
        let _ = std::thread::Builder::new().name("html-page-refill".into()).spawn(move || {
            loop {
                if closed.load(Ordering::Acquire) {
                    state.refill_running.store(false, Ordering::Release);
                    return;
                }
                let deadline = *state.refill_at.lock().unwrap_or_else(|e| e.into_inner());
                let Some(deadline) = deadline else {
                    state.refill_running.store(false, Ordering::Release);
                    return;
                };
                let now = Instant::now();
                if deadline > now {
                    std::thread::sleep(deadline - now);
                    continue;
                }
                *state.refill_at.lock().unwrap_or_else(|e| e.into_inner()) = None;
                state.refill_running.store(false, Ordering::Release);
                if state.refill_at.lock().unwrap_or_else(|e| e.into_inner()).is_some()
                    && !state.refill_running.swap(true, Ordering::AcqRel)
                {
                    continue;
                }
                if closed.load(Ordering::Acquire) {
                    return;
                }
                runner.post(Box::new(|| {
                    if let Some(c) = ctx()
                        && !c.failed
                        && !c.dirty
                        && !c.booting
                        && let Some(scroll) = &mut c.scroll
                        && scroll.is_tight()
                        && !scroll.present(&mut c.page, false)
                    {
                        invalidate();
                    }
                }));
                return;
            }
        });
    }
}

/// Where a page's frames come from.
enum Clock {
    Display(Arc<dyn Fn() + Send + Sync>),
    Own(Arc<Ticker>),
}

/// Posts frames to the page's thread, one at a time: a frame that is waiting to run takes no other.
struct Frames {
    runner: Runner,
    queued: AtomicBool,
}

impl Frames {
    /// False once the page's thread is gone.
    fn post(self: &Arc<Self>) -> bool {
        if self.queued.swap(true, Ordering::AcqRel) {
            return true;
        }
        let me = self.clone();
        self.runner.post(Box::new(move || {
            me.queued.store(false, Ordering::Release);
            if let Some(c) = ctx() {
                c.asked = false;
            }
            draw();
        }))
    }
}

/// The page's own frame clock for an embedder without a display clock: one thread that ticks at 60 Hz while the page
/// wants frames and shows, and sleeps otherwise.
struct Ticker {
    want: AtomicBool,
    stop: AtomicBool,
    thread: std::sync::OnceLock<std::thread::Thread>,
}

impl Ticker {
    const PERIOD: Duration = Duration::from_micros(16_667);

    fn start(frames: Arc<Frames>, shown: Arc<AtomicBool>) -> Arc<Ticker> {
        let t = Arc::new(Ticker { want: AtomicBool::new(false), stop: AtomicBool::new(false), thread: std::sync::OnceLock::new() });
        let me = t.clone();
        let spawned = std::thread::Builder::new().name("html-page-clock".into()).spawn(move || {
            let mut next = Instant::now();
            loop {
                if me.stop.load(Ordering::Acquire) {
                    return;
                }
                if !me.want.load(Ordering::Acquire) || !shown.load(Ordering::Acquire) {
                    std::thread::park();
                    continue;
                }
                let now = Instant::now();
                if next > now {
                    std::thread::sleep(next - now);
                }
                next = (next + Self::PERIOD).max(Instant::now());
                if me.stop.load(Ordering::Acquire) {
                    return;
                }
                me.want.store(false, Ordering::Release);
                if !frames.post() {
                    return;
                }
            }
        });
        if let Ok(handle) = spawned {
            let _ = t.thread.set(handle.thread().clone());
        }
        t
    }

    fn nudge(&self) {
        if let Some(t) = self.thread.get() {
            t.unpark();
        }
    }

    fn want(&self) {
        self.want.store(true, Ordering::Release);
        self.nudge();
    }

    fn stop(&self) {
        self.stop.store(true, Ordering::Release);
        self.nudge();
    }
}

/// A mouse-wheel notch scroll easing to its target (CSS pixels, DOM sign), stepped once per pump.
pub(crate) struct Glide {
    x: f32,
    y: f32,
    mods: u32,
    total: (f64, f64),
    done: (f64, f64),
    start: Instant,
    secs: f64,
    curve: Bezier,
}

#[derive(Clone, Copy)]
struct Bezier(f64, f64, f64, f64);

impl Bezier {
    /// Chromium's wheel ease (`kEaseInOut`, cubic-bezier(0.42, 0, 0.58, 1)) for a glide from rest.
    const START: Bezier = Bezier(0.42, 0.0, 0.58, 1.0);
    /// A notch that lands mid-glide carries on from its speed rather than starting from rest again.
    const RETARGET: Bezier = Bezier(0.0, 0.0, 0.58, 1.0);

    fn at(self, t: f64) -> f64 {
        let Bezier(x1, y1, x2, y2) = self;
        let coord = |a: f64, b: f64, s: f64| 3.0 * a * s * (1.0 - s).powi(2) + 3.0 * b * s * s * (1.0 - s) + s.powi(3);
        let slope = |a: f64, b: f64, s: f64| 3.0 * a * (1.0 - s).powi(2) + 6.0 * (b - a) * s * (1.0 - s) + 3.0 * (1.0 - b) * s * s;
        if t <= 0.0 {
            return 0.0;
        }
        if t >= 1.0 {
            return 1.0;
        }
        let mut s = t;
        for _ in 0..8 {
            let d = slope(x1, x2, s);
            if d.abs() < 1e-6 {
                break;
            }
            s = (s - (coord(x1, x2, s) - t) / d).clamp(0.0, 1.0);
        }
        coord(y1, y2, s)
    }
}

/// Chromium's notch duration: 12 frames (200 ms) up to 120 physical pixels, falling to 6 frames at 480 and beyond.
fn glide_secs(dx: f64, dy: f64, scale: f64) -> f64 {
    let (longest, shortest, ramp_start, ramp_end) = (12.0, 6.0, 120.0, 480.0);
    let slope = (shortest - longest) / (ramp_end - ramp_start);
    let d = dx.abs().max(dy.abs()) * scale;
    (longest - ramp_start * slope + d * slope).clamp(shortest, longest) / 60.0
}

/// Starts a notch glide, or folds the notch into the one under way (what is left of it plus the new notch).
fn glide_add(c: &mut Ctx, x: f32, y: f32, dx: f64, dy: f64, mods: u32) {
    let scale = c.page.scale() as f64;
    let (rest, curve) = match c.glide.take() {
        Some(g) if g.mods == mods => ((g.total.0 - g.done.0, g.total.1 - g.done.1), Bezier::RETARGET),
        Some(g) => {
            // Other modifiers make another gesture: what the old one had left lands now.
            c.glide = Some(Glide { start: Instant::now() - Duration::from_secs(1), ..g });
            glide_step(c);
            ((0.0, 0.0), Bezier::START)
        }
        None => ((0.0, 0.0), Bezier::START),
    };
    let total = (rest.0 + dx, rest.1 + dy);
    c.glide = Some(Glide { x, y, mods, total, done: (0.0, 0.0), start: Instant::now(), secs: glide_secs(total.0, total.1, scale), curve });
}

/// Moves the glide to where its curve is now, as a wheel event for the page (whose default action scrolls).
fn glide_step(c: &mut Ctx) {
    let Some(g) = c.glide.as_mut() else { return };
    let t = g.start.elapsed().as_secs_f64() / g.secs;
    let p = g.curve.at(t);
    let want = if t >= 1.0 { g.total } else { (g.total.0 * p, g.total.1 * p) };
    let step = (want.0 - g.done.0, want.1 - g.done.1);
    g.done = want;
    let (x, y, mods) = (g.x, g.y, g.mods);
    if t >= 1.0 {
        c.glide = None;
    }
    if step.0 != 0.0 || step.1 != 0.0 {
        dispatch(wheel_event(x, y, step.0, step.1, mods, BlitzWheelSource::Wheel, BlitzWheelPhase::Moved));
    }
}

thread_local! {
    static CTX: Cell<*mut Ctx> = const { Cell::new(std::ptr::null_mut()) };
}

/// How long a page's picture may stand still for its graphics process before the embedder hears of it.
#[cfg(feature = "js")]
pub(crate) const NOTICED: Duration = Duration::from_secs(1);
#[cfg(feature = "js")]
#[derive(Default)]
struct Held {
    state: Option<Arc<dyn Fn(PageState) + Send + Sync>>,
    /// By this page's script since its last frame.
    waited: Duration,
    /// 0 for the page's own script, else a worker's id.
    by: std::collections::BTreeSet<u32>,
}
#[cfg(feature = "js")]
thread_local! {
    static HELD: RefCell<Held> = RefCell::default();
}
/// The page's script, or a worker that draws for it, started or stopped waiting for its graphics process.
#[cfg(feature = "js")]
pub(crate) fn waiting(who: u32, on: bool) {
    let change = HELD.with_borrow_mut(|h| {
        let before = h.by.is_empty();
        if on { h.by.insert(who); } else { h.by.remove(&who); }
        (h.by.is_empty() != before).then(|| h.state.clone()).flatten()
    });
    if let Some(state) = change {
        state(PageState::Waiting(on));
        if on {
            // It ends with the next frame, also when nothing changed.
            invalidate();
        }
    }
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

/// Marks the page changed: drawn by the frame running now, else by the next one (asked for here), or at once while
/// the page hasn't painted yet.
#[cfg_attr(not(feature = "js"), allow(dead_code))]
pub(crate) fn invalidate() {
    #[cfg(feature = "js")]
    if ctx().is_none() {
        crate::js::worker::invalidate();
        return;
    }
    if let Some(c) = ctx() {
        c.dirty = true;
        if c.in_frame {
            return;
        }
        if c.painted {
            ask_frame(c);
        } else {
            schedule_pump(c);
        }
    }
}

fn schedule_pump(c: &Ctx) {
    if !c.pump_queued.swap(true, Ordering::AcqRel) {
        let q = c.pump_queued.clone();
        c.runner.post(Box::new(move || {
            q.store(false, Ordering::Release);
            pump();
        }));
    }
}

/// Asks the page's clock for a frame, once until it comes.
fn ask_frame(c: &mut Ctx) {
    if c.asked {
        return;
    }
    c.asked = true;
    match &c.clock {
        Clock::Display(f) => f(),
        Clock::Own(t) => t.want(),
    }
}

/// A worker needs the display clock; the page doesn't need repainting until pixels arrive.
#[cfg(feature = "js")]
pub(crate) fn worker_frame() {
    if let Some(c) = ctx() && !c.failed && !c.held { ask_frame(c); }
}

/// Takes in what changed (input, a message, a resize, a load). Until the first frame is out the page paints at once,
/// so it shows as soon as it can; after that what changed waits for the next frame.
pub(crate) fn pump() {
    let Some(c) = ctx() else { return };
    if c.failed || c.booting {
        return;
    }
    if !c.painted {
        draw();
    } else if c.dirty {
        ask_frame(c);
    }
}

/// During continuous animation, request the next display tick while this frame's
/// GPU work is in flight. Waiting until after readback can miss every other vsync.
/// Frames::post coalesces ticks; at most one frame can wait on the page thread.
#[cfg(feature = "js")]
pub(crate) fn next_gpu_frame() {
    if let Some(c) = ctx() && c.painted && !c.failed && c.shown.load(Ordering::Acquire) && crate::js_wants_frames() {
        ask_frame(c);
    }
}

/// A picture the compositor had no room for goes out with the next display tick, even if nothing else changes.
#[cfg(feature = "desktop")]
pub(crate) fn retry_frame() {
    if let Some(c) = ctx() && !c.failed {
        ask_frame(c);
    }
}

/// One frame: animation frame callbacks, observers and canvas drawing, then style, layout and the raster when something
/// changed or animates. Asks for the next frame while the document animates or scripts want frames.
fn draw() {
    draw_with_tight(false);
}

fn draw_with_tight(tight: bool) {
    let Some(c) = ctx() else { return };
    if c.failed || c.booting {
        return;
    }
    c.in_frame = true;
    if c.glide.is_some() {
        glide_step(c);
        if let Some(c) = ctx() {
            c.dirty = true;
        }
    }
    #[cfg(feature = "js")]
    {
        crate::js::before_frame();
        HELD.with_borrow_mut(|h| h.waited = Duration::ZERO);
        waiting(0, false);
    }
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
    c.in_frame = false;
    if c.failed {
        return;
    }
    let animating = c.page.animating() || c.glide.is_some();
    if c.page.blocked() && c.opened.elapsed() < Duration::from_secs(5) {
        // Stylesheets or fonts still loading: their arrival wakes the page; animation keeps asking meanwhile.
        if c.painted && (animating || crate::js_wants_frames()) {
            ask_frame(c);
        }
        return;
    }
    if c.dirty || animating || !c.painted {
        c.dirty = false;
        #[cfg(feature = "desktop")]
        let presented = match crate::js::webgl::display_page(&mut c.page) {
            Ok(Some(page)) => { (c.embed.state)(PageState::Gpu(Arc::new(page))); true }
            Ok(None) => false,
            Err(reason) => { fail(reason); return; }
        };
        #[cfg(not(feature = "desktop"))]
        let presented = false;
        if !presented && !c.scroll.as_mut().is_some_and(|scroll| scroll.present(&mut c.page, tight)) {
            c.page.render();
            let (w, h) = c.page.size();
            (c.embed.frame)(w, h, std::mem::take(&mut c.page.frame));
            if let Some(scroll) = &mut c.scroll {
                scroll.clear();
            }
        }
        let first = !c.painted;
        c.painted = true;
        (c.embed.state)(PageState::Painted { first, ms: c.opened.elapsed().as_secs_f64() * 1000.0 });
        if first {
            hold_timers(c);
        }
    }
    let Some(c) = ctx() else { return };
    if animating || c.dirty || crate::js_wants_frames() {
        ask_frame(c);
    }
}

/// Holds the page's timers while it doesn't show, from its first frame on (until then they run, so what a page sets
/// up with them is in its first picture).
fn hold_timers(c: &mut Ctx) {
    let hold = c.painted && !c.shown.load(Ordering::Acquire);
    if hold == c.held {
        return;
    }
    c.held = hold;
    #[cfg(feature = "js")]
    if let Runner::Js(vm) = &c.runner {
        vm.handle.hold_timers(hold);
        crate::js::worker::hold(hold);
        // Notify the document after releasing the host borrow. Listeners can
        // change audio and issue other synchronous DOM calls.
        c.runner.post(Box::new(move || {
            crate::webaudio::visibility(!hold);
            crate::js::visibility(!hold);
        }));
    }
}

/// Page scripts asked for animation frames.
#[cfg_attr(not(feature = "js"), allow(dead_code))]
pub(crate) fn want_frames() {
    invalidate();
}

/// Tells the embedder the page must leave; nothing more is painted.
#[cfg_attr(not(feature = "js"), allow(dead_code))]
pub(crate) fn fail(reason: String) {
    #[cfg(feature = "js")]
    if crate::js::worker::report(&reason) { return; }
    if let Some(c) = ctx()
        && !c.failed
    {
        c.failed = true;
        #[cfg(feature = "js")]
        crate::js::worker::stop_all();
        #[cfg(feature = "js")]
        crate::webaudio::destroy();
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
    inbox: Arc<Inbox>,
    offsets: crate::scroll::Offsets,
    frames: Arc<Frames>,
    shown: Arc<AtomicBool>,
    ticker: Option<Arc<Ticker>>,
    resize: Arc<ResizeState>,
}

/// Input waiting for the page's thread. One task takes all of it, so input that arrives while a frame renders is
/// handled together before the next one instead of queueing a render each (a hi-res wheel sends one every few ms).
#[derive(Default)]
struct Inbox {
    queue: Mutex<VecDeque<Input>>,
    posted: AtomicBool,
}

/// Folds `next` into `last` when they mean the same thing together: pointer moves (the last position counts) and
/// wheel deltas of one kind and modifiers in the middle of a gesture (their sum counts).
fn merge(last: &mut Input, next: &Input) -> bool {
    match (last, next) {
        (Input::Game(GameInput::Motion { dx, dy, mods }), Input::Game(GameInput::Motion { dx: nx, dy: ny, mods: nm })) if mods == nm => {
            *dx += nx;
            *dy += ny;
            true
        }
        (Input::Move { x, y, buttons, mods }, Input::Move { x: nx, y: ny, buttons: nb, mods: nm }) if buttons == nb && mods == nm => {
            (*x, *y) = (*nx, *ny);
            true
        }
        (
            Input::Wheel { x, y, dx, dy, mods, kind, phase: WheelPhase::Moved },
            Input::Wheel { x: nx, y: ny, dx: ndx, dy: ndy, mods: nm, kind: nk, phase: WheelPhase::Moved },
        ) if mods == nm && kind == nk => {
            (*x, *y) = (*nx, *ny);
            *dx += ndx;
            *dy += ndy;
            true
        }
        _ => false,
    }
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

fn wheel_event(x: f32, y: f32, dx: f64, dy: f64, mods: u32, source: BlitzWheelSource, phase: BlitzWheelPhase) -> UiEvent {
    let p = pointer(x, y, None, 0, mods);
    // Blitz takes winit's sign (positive moves the content down, scrolling toward the top); Input's is the DOM's.
    UiEvent::Wheel(BlitzWheelEvent { delta: BlitzWheelDelta::Pixels(-dx, -dy), phase, source, coords: p.coords, buttons: p.buttons, mods: p.mods, element: Default::default() })
}

/// Hands one UI event to the document (and page scripts).
fn dispatch(ev: UiEvent) {
    #[cfg(feature = "js")]
    crate::js::dispatch_ui(ev);
    #[cfg(not(feature = "js"))]
    if let Some(c) = ctx() {
        c.page.ui_event(ev, blitz_dom::NoopEventHandler);
    }
}

fn ui_event(input: Input) -> Option<UiEvent> {
    Some(match input {
        Input::Move { x, y, buttons, mods } => UiEvent::PointerMove(pointer(x, y, None, buttons, mods)),
        Input::Down { x, y, button, buttons, mods } => UiEvent::PointerDown(pointer(x, y, Some(button), buttons, mods)),
        Input::Up { x, y, button, buttons, mods } => UiEvent::PointerUp(pointer(x, y, Some(button), buttons, mods)),
        Input::Leave => UiEvent::PointerLeave(pointer(-1.0, -1.0, None, 0, 0)),
        Input::Wheel { x, y, dx, dy, mods, kind, phase } => wheel_event(
            x,
            y,
            dx,
            dy,
            mods,
            match kind {
                WheelKind::Unknown => BlitzWheelSource::Unknown,
                WheelKind::Notch => BlitzWheelSource::Wheel,
                WheelKind::Finger => BlitzWheelSource::Finger,
                WheelKind::Momentum => BlitzWheelSource::Momentum,
            },
            match phase {
                WheelPhase::Began => BlitzWheelPhase::Started,
                WheelPhase::Moved => BlitzWheelPhase::Moved,
                WheelPhase::Ended => BlitzWheelPhase::Ended,
            },
        ),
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
        Input::Game(_) => return None,
    })
}

impl PageHost {
    /// Opens a page natively, or says why it can't (the caller then uses the WebView).
    pub fn open(o: Open, embed: Embed) -> Result<PageHost, Vec<String>> {
        let policy = crate::policy::Policy::for_page(o.base_url.as_deref());
        Self::open_with_policy(o, embed, policy, None, None)
    }

    /// For a full-page embedder with a native scroll viewport.
    pub fn open_scrolling(o: Open, embed: Embed, publish: crate::scroll::Publish) -> Result<PageHost, Vec<String>> {
        let policy = crate::policy::Policy::for_page(o.base_url.as_deref());
        Self::open_with_policy(o, embed, policy, Some(publish), None)
    }

    /// Position already displayed by the compositor, in CSS pixels.
    pub fn scrolled(&self, epoch: u64, y: f32) {
        self.offsets.post(&self.runner, epoch, y);
    }

    /// A single integrity-checked document, not a local file or a View with a bridge.
    pub fn open_offline(o: Open, embed: Embed) -> Result<PageHost, Vec<String>> {
        Self::isolated(o, embed, None)
    }

    /// Desktop games install the same standard graphics, timing and audio APIs, but have no
    /// document source to parse, scan or execute. GL is allocated lazily at getContext().
    pub fn open_game(g: Game, embed: Embed) -> Result<PageHost, Vec<String>> {
        if !cfg!(feature = "js") || g.source.is_empty() {
            return Err(vec!["Rune game script unavailable".into()]);
        }
        let o = Open { html: String::new(), base_url: None, width: g.width, height: g.height, scale: g.scale, dark: g.dark };
        if let Some(Pinned { assets, save }) = g.pinned {
            let assets = Some(Arc::new(assets));
            Self::isolated(o, embed, Some(Module { source: g.source, assets, save }))
        } else {
            let game = Module { source: g.source, assets: None, save: None };
            Self::open_with_policy(o, embed, crate::policy::Policy::for_page(None), None, Some(game))
        }
    }

    fn isolated(mut o: Open, mut embed: Embed, game: Option<Module>) -> Result<PageHost, Vec<String>> {
        o.base_url = None;
        embed.remote = false;
        embed.custom = None;
        embed.clipboard = None;
        let state = embed.state;
        embed.state = Arc::new(move |event| {
            if !matches!(event, PageState::Message(_) | PageState::Navigate(_)) {
                state(event);
            }
        });
        let assets = game.as_ref().and_then(|g| g.assets.clone());
        Self::open_with_policy(o, embed, crate::policy::Policy::offline(assets), None, game)
    }

    fn open_with_policy(mut o: Open, embed: Embed, policy: crate::policy::Policy, publish: Option<crate::scroll::Publish>, game: Option<Module>) -> Result<PageHost, Vec<String>> {
        let (verdict, inert) = if game.is_some() {
            (crate::Verdict { scripts: true, webgl: true, reasons: Vec::new() }, crate::inert::InertScripts::default())
        } else {
            let (html, inert) = crate::inert::extract(o.html);
            o.html = html;
            (crate::scan(&o.html, cfg!(feature = "js")), inert)
        };
        if policy.is_offline() && !verdict.webgl {
            return Err(vec!["standalone page requires the WebView".into()]);
        }
        if !verdict.native() {
            return Err(verdict.reasons);
        }
        let closed = Arc::new(AtomicBool::new(false));
        let opened = Instant::now();
        let policy = Arc::new(policy);
        let webgl = verdict.webgl;
        let runner = start_runner(verdict.scripts, webgl)?;
        let r2 = runner.clone();
        let scripts = verdict.scripts;
        let frames = Arc::new(Frames { runner: runner.clone(), queued: AtomicBool::new(false) });
        let shown = Arc::new(AtomicBool::new(true));
        let ticker = embed.frames.is_none().then(|| Ticker::start(frames.clone(), shown.clone()));
        let clock = match (&embed.frames, &ticker) {
            (Some(f), _) => Clock::Display(f.clone()),
            (None, Some(t)) => Clock::Own(t.clone()),
            (None, None) => unreachable!("a page without a display clock has its own"),
        };
        let shown2 = shown.clone();
        let resize = Arc::new(ResizeState::default());
        #[cfg(feature = "js")]
        let (until, state) = (closed.clone(), embed.state.clone());
        runner.post(Box::new(move || {
            #[cfg(feature = "js")]
            {
                HELD.with_borrow_mut(|h| h.state = Some(state));
                stella_webgl::for_page(until, |more| {
                    if HELD.with_borrow_mut(|h| { h.waited += more; h.waited >= NOTICED }) {
                        waiting(0, true);
                    }
                });
            }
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
            let net = Arc::new(crate::net::Net::new(wake.clone(), embed.custom.clone(), embed.remote, policy.clone()));
            let pending = net.pending.clone();
            let shell = Arc::new(Shell { redraw: wake, cursor: Mutex::new(None), clipboard: embed.clipboard.clone() });
            let config = PageConfig { html: o.html, base_url: o.base_url, width: o.width, height: o.height, scale: o.scale, dark: o.dark, net, shell };
            let mut page = Page::surface_with_inert(config, inert, game.is_some());
            page.doc.set_navigation_provider(Arc::new(Nav(embed.state.clone())));
            let scroll = publish.filter(|_| !webgl).map(crate::scroll::Scroll::new);
            let c = Box::new(Ctx { page, game: game.is_some(), embed, scroll, policy, opened, painted: false, dirty: true, failed: false, pending, runner: r2, pump_queued, booting: false, glide: None, clock, asked: false, in_frame: false, shown: shown2, held: false });
            CTX.with(|p| p.set(Box::into_raw(c)));
            if scripts {
                #[cfg(feature = "js")]
                if let Err(e) = crate::js::boot(webgl, game) {
                    fail(e);
                    return;
                }
            }
            pump();
        }));
        Ok(PageHost { runner, closed, offsets: Default::default(), inbox: Arc::default(), frames, shown, ticker, resize })
    }

    /// A display refresh for a page that asked for a frame ([`Embed::frames`]): it runs its animation frame callbacks
    /// and draws. A frame still waiting to run takes this one in, so a slow page drops refreshes instead of queueing them.
    pub fn frame(&self) {
        self.frames.post();
    }

    /// Whether the page shows: on screen, in a window that is. A page that doesn't show holds its timers (after its
    /// first frame) and, with its own clock, draws nothing; with the embedder's clock the embedder sends it no frames.
    pub fn set_visible(&self, shown: bool) {
        if self.shown.swap(shown, Ordering::AcqRel) == shown {
            return;
        }
        if let Some(t) = &self.ticker {
            t.nudge();
        }
        self.runner.post(Box::new(|| {
            if let Some(c) = ctx() {
                hold_timers(c);
            }
        }));
    }

    pub fn resize(&self, width: u32, height: u32, scale: f32, dark: bool) {
        let (width, height) = (width.max(1), height.max(1));
        *self.resize.pending.lock().unwrap_or_else(|e| e.into_inner()) = Some((width, height, scale, dark));
        if self.resize.queued.swap(true, Ordering::AcqRel) {
            return;
        }
        let state = self.resize.clone();
        let closed = self.closed.clone();
        if !self.runner.post(Box::new(move || {
            loop {
                state.queued.store(false, Ordering::Release);
                let Some((w, h, scale, dark)) = state.pending.lock().unwrap_or_else(|e| e.into_inner()).take() else {
                    return;
                };
                let Some(c) = ctx() else {
                    return;
                };
                if c.failed {
                    return;
                }
                if c.page.set_viewport(w, h, scale, dark) {
                    c.dirty = true;
                    #[cfg(feature = "js")]
                    crate::js::resized();
                    if let Some(c) = ctx() {
                        if c.painted && !c.failed && !c.booting && !c.game && c.scroll.is_some() {
                            draw_with_tight(true);
                            if let Some(c) = ctx()
                                && c.scroll.as_ref().is_some_and(|s| s.is_tight())
                            {
                                state.schedule_refill(&c.runner, &closed);
                            }
                        } else {
                            pump();
                        }
                    }
                }
                if state.pending.lock().unwrap_or_else(|e| e.into_inner()).is_none() {
                    return;
                }
                if state.queued.swap(true, Ordering::AcqRel) {
                    return;
                }
            }
        })) {
            self.resize.queued.store(false, Ordering::Release);
        }
    }

    pub fn input(&self, input: Input) {
        {
            let mut queue = self.inbox.queue.lock().unwrap_or_else(|e| e.into_inner());
            if !queue.back_mut().is_some_and(|last| merge(last, &input)) {
                queue.push_back(input);
            }
        }
        if self.inbox.posted.swap(true, Ordering::AcqRel) {
            return;
        }
        let inbox = self.inbox.clone();
        self.runner.post(Box::new(move || {
            inbox.posted.store(false, Ordering::Release);
            let batch = std::mem::take(&mut *inbox.queue.lock().unwrap_or_else(|e| e.into_inner()));
            let Some(c) = ctx() else { return };
            if c.failed {
                return;
            }
            let before = c.page.cursor();
            #[cfg(feature = "js")]
            let game = c.game;
            for input in batch {
                #[cfg(feature = "js")]
                if matches!(input, Input::Down { .. } | Input::Key { down: true, repeat: false, .. } | Input::Game(GameInput::Key { down: true, repeat: false, .. }))
                    && ctx().is_some_and(|c| c.shown.load(Ordering::Acquire))
                {
                    crate::webaudio::activate();
                }
                #[cfg(feature = "js")]
                if game {
                    crate::js::game_input::dispatch(input);
                    continue;
                }
                if let Input::Wheel { x, y, dx, dy, mods, kind: WheelKind::Notch, .. } = input {
                    let Some(c) = ctx() else { return };
                    glide_add(c, x, y, dx, dy, mods);
                    continue;
                }
                if let Some(ev) = ui_event(input) {
                    dispatch(ev);
                }
            }
            let Some(c) = ctx() else { return };
            let after = c.page.cursor();
            if after != before {
                (c.embed.state)(PageState::Cursor(after));
            }
            // One pump for the batch, shared with the redraw the document asked for while it scrolled.
            c.dirty = true;
            schedule_pump(c);
        }));
    }

    /// Delivers a message (JSON text) to the page's `__stellaBridge.receive`, from any thread. Messages that arrive
    /// before the page set `receive` wait in the page (the newest 256) and go to it, in order, once it does. A page
    /// without scripts has nobody to receive them and drops them.
    pub fn post(&self, json: String) {
        self.runner.post(Box::new(move || {
            let Some(c) = ctx() else { return };
            if c.failed || c.policy.is_offline() {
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
        if let Some(t) = &self.ticker {
            t.stop();
        }
        self.runner.post(Box::new(|| {
            #[cfg(feature = "js")]
            crate::webaudio::destroy();
            #[cfg(feature = "js")]
            crate::js::worker::stop_all();
            let p = CTX.with(|p| p.replace(std::ptr::null_mut()));
            if !p.is_null() {
                // SAFETY: the Box this thread made in `open`; nothing else holds it once CTX is cleared.
                drop(unsafe { Box::from_raw(p) });
            }
        }));
        #[cfg(feature = "js")]
        if let Runner::Js(vm) = &self.runner {
            vm.stop();
        }
    }
}

fn start_runner(scripts: bool, _webgl: bool) -> Result<Runner, Vec<String>> {
    #[cfg(feature = "js")]
    if scripts {
        return crate::js::start(_webgl).map(Runner::Js).map_err(|e| vec![e]);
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