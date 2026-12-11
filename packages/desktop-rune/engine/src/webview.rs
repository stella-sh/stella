//! `<webview>`: lazy OS WebViews (wry) placed on their slot's drawn rect. Nothing WebView-related
//! exists until one mounts. macOS: WKWebView subview; Windows: WebView2 child HWND; Linux: a
//! WebKitGTK page in the web host process (`crate::webhost`), shown as a Wayland subsurface of the
//! engine window's through the engine's own display for it (`crate::nest`).
//!
//! A page that stops (its web process, or on Linux its web host, ends or stops answering) fails
//! in place: its slot shows that it stopped, with a reload, and the app goes on (`fail`).
//!
//! Pages keep working as they did in an Electron `<iframe>`: `window.parent.postMessage` and
//! `window.top.postMessage` reach TS as `message` events, and TS posts back with
//! `webview.post`, which the page hears as a `message` event. Custom schemes are answered by TS
//! (`request` event → `webview.respond`).

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use rune::{El, el};
use serde_json::json;
use wry::dpi::{LogicalPosition, LogicalSize};
#[cfg(not(target_os = "linux"))]
use wry::http::{Request, Response};
use wry::Rect;
#[cfg(not(target_os = "linux"))]
use wry::RequestAsyncResponder;
#[cfg(not(target_os = "linux"))]
use wry::{PageLoadEvent, WebView, WebViewBuilder};

use crate::engine::{self, element_event};
use crate::props::Props;
use crate::windows::Win;

/// Linux pages run in the web host (`webview_remote`): a view is a handle on its page there
/// (`Wv`) and on where it shows (`Native`, its subsurface on the engine window).
#[cfg(target_os = "linux")]
#[path = "webview_remote.rs"]
mod remote;
#[cfg(target_os = "linux")]
use remote::{KEYS, Native, Wv, keys_end, keys_start};
#[cfg(not(target_os = "linux"))]
type Native = ();
#[cfg(not(target_os = "linux"))]
type Wv = WebView;

struct View {
    view: Wv,
    /// Dropped after `view`, as fields drop in order.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    native: Native,
    window: u32,
    /// The node it was created for, which its page's events and scheme requests name.
    born: u32,
    /// The element's `id` and the props fixed at creation, which a remount must match to keep it.
    key: Option<String>,
    baked: Baked,
    protocols: Arc<[String]>,
    url: Option<String>,
    html: Option<String>,
    rect: [f32; 4],
    visible: bool,
    corners: [f32; 4],
    /// An overlay (a modal layer, a popover, a menu) covers it: the native view is hidden and its
    /// slot draws the page's last snapshot, so engine-drawn layers above it stay on top.
    covered: bool,
    /// A layer that leaves the page live overlaps it: its slot draws the page's snapshot under
    /// the live view, for what that layer and the elements cut into the page blur and blend over.
    backed: bool,
    /// Why its page stopped (its web process or web host ended, or stopped answering): the
    /// native view is hidden and its slot shows that it stopped, with a reload (`revive`).
    failed: Option<String>,
    /// What of it shows, as last applied to the native view, with the rect, corners and scale
    /// it was applied for.
    applied: Option<(Shape, [f32; 4], [f32; 4], f32)>,
    /// The page zoom TS asked for (`webview.zoom`), and the window scale and UI zoom it was
    /// applied at.
    zoom: f64,
    zoomed_at: (f32, f32),
    #[cfg(target_os = "linux")]
    backdrop: Option<[u8; 4]>,
}

/// The part of a placed webview that shows, in window coordinates: inside its clipping
/// ancestors (`vis`, rounded by `round` where a rounded clip's corner reaches it), less the
/// elements painted over it (`cuts`: rect and corner radii). `hits`: boxes over it that draw
/// nothing but take the pointer, as CSS boxes over a page do.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Shape {
    pub vis: [f32; 4],
    pub round: [f32; 4],
    pub cuts: Vec<Cut>,
    pub hits: Vec<Cut>,
}

/// A rect over a view and its corner radii.
pub type Cut = ([f32; 4], [f32; 4]);

/// The clipped area of a view at `r` inside its clipping ancestors `chain`: the rect and the
/// radius of each of its corners that a rounded clip's corner cuts (top-left, top-right,
/// bottom-right, bottom-left). `None` when nothing of it is inside.
fn clipped(r: [f32; 4], chain: &[u32]) -> Option<([f32; 4], [f32; 4])> {
    let clips: Vec<([f32; 4], f32)> = CLIPS.with(|m| chain.iter().filter_map(|c| m.borrow().get(c).copied()).collect());
    let mut vis = r;
    for (c, _) in &clips {
        vis = intersect(vis, *c)?;
    }
    let mut round = [0.0f32; 4];
    for (c, radius) in clips.iter().filter(|(_, radius)| *radius > 0.0) {
        let corners = [(vis[0] - c[0], vis[1] - c[1]), (c[0] + c[2] - vis[0] - vis[2], vis[1] - c[1]), (c[0] + c[2] - vis[0] - vis[2], c[1] + c[3] - vis[1] - vis[3]), (vis[0] - c[0], c[1] + c[3] - vis[1] - vis[3])];
        for (i, (dx, dy)) in corners.into_iter().enumerate() {
            let inset = dx.max(dy);
            if inset < *radius {
                round[i] = round[i].max(radius - inset);
            }
        }
    }
    Some((vis, round))
}

/// An element painted over a window's webviews, by node: where it was drawn, and the window
/// build that last made it one (an older build's entry no longer applies).
struct Over {
    window: u32,
    rect: Option<[f32; 4]>,
    corners: [f32; 4],
    build: u64,
    paints: bool,
    /// Whether it shows (Rune's `on_drawn_shows`): one that paints but doesn't (faded out, a
    /// hover-only control at rest) still takes the pointer, as CSS's does, but shows the page.
    shows: bool,
    /// The page under it shows through it (a blur or a translucent fill): the view it is cut
    /// into draws the page's snapshot under it (`backed`).
    sees: bool,
}

/// Props a native view takes only when it is created.
#[derive(Clone, PartialEq)]
struct Baked {
    protocols: Vec<String>,
    preload: Option<String>,
    user_agent: Option<String>,
    microphone: bool,
    transparent: bool,
    devtools: bool,
}

fn baked(p: &Props) -> Baked {
    Baked { protocols: p.protocols.clone(), preload: p.preload.clone(), user_agent: p.user_agent.clone(), microphone: p.microphone, transparent: p.transparent, devtools: p.devtools }
}

/// What a page has told its element so far, replayed to the element that keeps it.
#[derive(Default)]
struct Page {
    node: u32,
    title: Option<String>,
    loaded: Option<String>,
}

/// Pages by the node their view was born for.
static PAGES: Mutex<Option<HashMap<u32, Page>>> = Mutex::new(None);

fn pages<R>(f: impl FnOnce(&mut HashMap<u32, Page>) -> R) -> R {
    f(PAGES.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new))
}

/// The node now holding the view born for `born`.
fn live(born: u32) -> u32 {
    pages(|p| p.get(&born).map(|x| x.node)).unwrap_or(born)
}

/// An event of the page born for `born`, sent to the element holding it now.
fn page_event(born: u32, name: &str, extra: serde_json::Value) {
    let node = pages(|p| {
        let page = p.entry(born).or_insert_with(|| Page { node: born, ..Page::default() });
        match name {
            "title" => page.title = extra.get("title").and_then(|t| t.as_str()).map(str::to_owned),
            "load" if extra.get("phase").and_then(|v| v.as_str()) == Some("finished") => page.loaded = extra.get("url").and_then(|u| u.as_str()).map(str::to_owned),
            "load" => page.loaded = None,
            _ => {}
        }
        page.node
    });
    element_event(node, name, extra, None);
}

thread_local! {
    static VIEWS: RefCell<HashMap<u32, View>> = RefCell::new(HashMap::new());
    /// Views placed before their window had a native handle, with where they go.
    static WAITING: RefCell<HashMap<u32, (u32, [f32; 4])>> = RefCell::new(HashMap::new());
    /// Views started at their slot's laid-out rect before it was drawn there (`slot`), with their
    /// window and that rect: they load hidden while the slot is on its way (a viewer opening).
    static EARLY: RefCell<HashMap<u32, (u32, [f32; 4])>> = RefCell::new(HashMap::new());
    /// Where each frame draws each webview's slot (`El::drawn_rect_into`), read when its page loads.
    static DRAWN: RefCell<HashMap<u32, rune::Live<[f32; 4]>>> = RefCell::new(HashMap::new());
    /// Views whose WebView couldn't be made, with where they go: their slot shows the stopped page
    /// and its Reload, and nothing makes them again by itself (no loop on a page that can't open).
    static UNOPENED: RefCell<HashMap<u32, (u32, [f32; 4])>> = RefCell::new(HashMap::new());
}

#[cfg(not(target_os = "linux"))]
thread_local! {
    /// The WebView each page has now, by the node it was born for: a failure its old WebView
    /// reports late is dropped.
    static BUILT: RefCell<HashMap<u32, u64>> = RefCell::new(HashMap::new());
    /// Pages whose process ended, as WebKit or WebView2 told it from inside their callbacks;
    /// `pump` fails them, outside any of the engine's borrows.
    static ENDED: RefCell<Vec<(u32, u64, &'static str)>> = const { RefCell::new(Vec::new()) };
}
#[cfg(not(target_os = "linux"))]
static NEXT_BUILT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// The page born for `born` lost its process (`why`) in its WebView `built`: it fails in place
/// at the next pump.
#[cfg(not(target_os = "linux"))]
fn ended(born: u32, built: u64, why: &'static str) {
    ENDED.with(|e| e.borrow_mut().push((born, built, why)));
    crate::windows::wake_all();
}

/// Runs one of our handlers inside a WebView callback. WebKit and WebView2 call them through C,
/// where a panic can't unwind: it would abort the whole app, so a handler that panics is
/// dropped (`otherwise`) and the app goes on.
#[cfg(not(target_os = "linux"))]
fn guarded<R>(what: &str, otherwise: R, f: impl FnOnce() -> R) -> R {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).unwrap_or_else(|_| {
        eprintln!("stella-engine: a webview {what} handler panicked");
        otherwise
    })
}

#[cfg(not(target_os = "linux"))]
static PENDING: Mutex<Option<HashMap<u64, RequestAsyncResponder>>> = Mutex::new(None);
static NEXT_RID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub(crate) const PARENT_SHIM: &str = r#"(() => {
  if (window.__stellaBridge) return;
  const post = (data, targetOrigin) => window.ipc.postMessage(JSON.stringify({ data, targetOrigin: targetOrigin ?? "*" }));
  const host = { postMessage: post };
  window.__stellaBridge = { post, receive(data, origin) { window.dispatchEvent(new MessageEvent("message", { data, origin: origin ?? "stella://host" })); } };
  if (window.parent === window) {
    try { Object.defineProperty(window, "parent", { get: () => host, configurable: true }); } catch {}
    try { Object.defineProperty(window, "top", { get: () => host, configurable: true }); } catch {}
  }
})();"#;

/// Tells the engine when the page scrolls, once a frame, for a snapshot under the elements
/// over it (`reback`).
pub(crate) const SCROLL_SHIM: &str = r#"(() => {
  if (!window.ipc || window.__stellaScrolls) return;
  window.__stellaScrolls = true;
  let queued = false;
  addEventListener("scroll", () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; window.ipc.postMessage('{"stellaScroll":true}'); });
  }, { capture: true, passive: true });
})();"#;

thread_local! {
    /// Drawn rects of the scroll viewports and clipping boxes webviews sit in, with the radius
    /// they round their clip to.
    static CLIPS: RefCell<HashMap<u32, ([f32; 4], f32)>> = RefCell::new(HashMap::new());
    static OVER: RefCell<HashMap<u32, Over>> = RefCell::new(HashMap::new());
    /// Each window's view build count.
    static BUILDS: RefCell<HashMap<u32, u64>> = RefCell::new(HashMap::new());
}

/// Starts a build of `window`'s view: elements over its webviews mark themselves again.
pub fn begin_build(window: u32) {
    BUILDS.with(|b| *b.borrow_mut().entry(window).or_default() += 1);
}

fn build_of(window: u32) -> u64 {
    BUILDS.with(|b| b.borrow().get(&window).copied().unwrap_or(0))
}

/// An element over a webview: the native view leaves its drawn rect (rounded by its corners)
/// to the engine, in what takes the pointer and, when the element `paints`, in what shows.
pub fn over(e: El, window: u32, n: u32, corners: [f32; 4], paints: bool, sees: bool) -> El {
    let build = build_of(window);
    OVER.with(|o| {
        let mut o = o.borrow_mut();
        let entry = o.entry(n).or_insert(Over { window, rect: None, corners, build, paints, shows: false, sees });
        entry.window = window;
        entry.corners = corners;
        entry.build = build;
        entry.paints = paints;
        entry.sees = sees;
    });
    e.on_drawn_layout_tx(move |s: &mut Win, r: [f32; 4], tx: &mut rune::Tx| {
        tx.live_only();
        OVER.with(|o| {
            if let Some(entry) = o.borrow_mut().get_mut(&n) {
                entry.rect = Some(r);
            }
        });
        refresh(s.node);
        if BACKERS.with(|b| b.borrow().contains(&n)) || OVER.with(|o| o.borrow().get(&n).is_some_and(|x| x.sees)) {
            reconcile(s.node);
        }
    })
    .on_drawn_shows(move |s: &mut Win, on: bool, tx: &mut rune::Tx| {
        tx.live_only();
        let sees = OVER.with(|o| {
            o.borrow_mut().get_mut(&n).map(|entry| {
                entry.shows = on;
                entry.sees
            })
        });
        refresh(s.node);
        if sees == Some(true) {
            reconcile(s.node);
        }
    })
}

pub fn forget_over(n: u32) {
    if let Some(gone) = OVER.with(|o| o.borrow_mut().remove(&n)) {
        refresh(gone.window);
        reconcile(gone.window);
    }
}

/// Re-places `window`'s views (every window's with `None`) whose shape changed.
pub fn refresh_all() {
    let views: Vec<(u32, u32, [f32; 4])> = VIEWS.with(|v| v.borrow().iter().map(|(n, x)| (*n, x.window, x.rect)).collect());
    for (n, window, r) in views {
        place(n, window, r);
    }
}

fn refresh(window: u32) {
    let views: Vec<(u32, [f32; 4])> = VIEWS.with(|v| v.borrow().iter().filter(|(_, x)| x.window == window).map(|(n, x)| (*n, x.rect)).collect());
    for (n, r) in views {
        place(n, window, r);
    }
}

fn intersect(a: [f32; 4], b: [f32; 4]) -> Option<[f32; 4]> {
    let (x0, y0) = (a[0].max(b[0]), a[1].max(b[1]));
    let (x1, y1) = ((a[0] + a[2]).min(b[0] + b[2]), (a[1] + a[3]).min(b[1] + b[3]));
    (x1 - x0 >= 0.5 && y1 - y0 >= 0.5).then_some([x0, y0, x1 - x0, y1 - y0])
}

fn contains(outer: [f32; 4], inner: [f32; 4]) -> bool {
    let eps = 0.5;
    inner[0] >= outer[0] - eps && inner[1] >= outer[1] - eps && inner[0] + inner[2] <= outer[0] + outer[2] + eps && inner[1] + inner[3] <= outer[1] + outer[3] + eps
}

/// Whether window point (x, y) falls on what shows of a view with this shape.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn shows(s: &Shape, x: f32, y: f32) -> bool {
    let within = |r: [f32; 4]| x >= r[0] && y >= r[1] && x < r[0] + r[2] && y < r[1] + r[3];
    within(s.vis) && in_corners(x - s.vis[0], y - s.vis[1], s.vis[2], s.vis[3], s.round) && !s.cuts.iter().chain(&s.hits).any(|(r, c)| within(*r) && in_corners(x - r[0], y - r[1], r[2], r[3], *c))
}

/// Whether (x, y) inside a w×h box lies within its corner radii (top-left, top-right,
/// bottom-right, bottom-left).
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn in_corners(x: f32, y: f32, w: f32, h: f32, c: [f32; 4]) -> bool {
    let c = c.map(|r| r.min(w / 2.0).min(h / 2.0));
    let corner = if x < c[0] && y < c[0] {
        Some((c[0], c[0], c[0]))
    } else if x > w - c[1] && y < c[1] {
        Some((c[1], w - c[1], c[1]))
    } else if x > w - c[2] && y > h - c[2] {
        Some((c[2], w - c[2], h - c[2]))
    } else if x < c[3] && y > h - c[3] {
        Some((c[3], c[3], h - c[3]))
    } else {
        None
    };
    corner.is_none_or(|(r, cx, cy)| (x - cx).powi(2) + (y - cy).powi(2) <= r * r)
}

/// The shown webview of `window` under window point (x, y): its node and placed rect.
#[cfg(target_os = "linux")]
pub fn at(window: u32, x: f32, y: f32) -> Option<(u32, [f32; 4])> {
    VIEWS.with(|v| {
        v.borrow()
            .iter()
            .find(|(_, view)| view.window == window && view.visible && view.applied.as_ref().is_some_and(|a| shows(&a.0, x, y)))
            .map(|(n, view)| (*n, view.rect))
    })
}

/// The UI zoom of view `n`'s window (`webview_input`'s points to the page's units).
#[cfg(target_os = "linux")]
pub fn zoom_of(n: u32) -> f32 { VIEWS.with(|v| v.borrow().get(&n).map(|x| x.window)).map(ui_zoom).unwrap_or(1.0) }

/// Input for view `n` from `control.input`, due at `at`.
#[cfg(target_os = "linux")]
pub fn inject(n: u32, at: std::time::Instant, ev: crate::nest::Inject) { remote::inject(n, at, ev) }

/// What of view `n` at `r` in `window` shows; `None` when nothing does.
fn shape(n: u32, window: u32, r: [f32; 4]) -> Option<Shape> {
    let chain = engine::read(|e| e.tree.clip_of.get(&n).cloned()).unwrap_or_default();
    let (vis, round) = clipped(r, &chain)?;
    let build = build_of(window);
    let keys: Vec<u32> = OVER.with(|o| o.borrow().iter().filter(|(_, x)| x.window == window && x.build == build).map(|(k, _)| *k).collect());
    let under = beneath(n, keys);
    let mut all: Vec<(Cut, bool)> = OVER.with(|o| {
        o.borrow()
            .iter()
            .filter(|(k, x)| x.window == window && x.build == build && !under.contains(k))
            .filter_map(|(_, x)| {
                let rect = x.rect?;
                let inside = intersect(rect, vis)?;
                Some((if contains(vis, rect) { (rect, x.corners) } else { (inside, [0.0; 4]) }, x.paints && x.shows))
            })
            .collect()
    });
    all.sort_by(|a, b| b.1.cmp(&a.1).then((b.0.0[2] * b.0.0[3]).total_cmp(&(a.0.0[2] * a.0.0[3]))));
    let (mut cuts, mut hits): (Vec<Cut>, Vec<Cut>) = (Vec::new(), Vec::new());
    for (c, paints) in all {
        if cuts.iter().chain(&hits).any(|k| contains(k.0, c.0)) {
            continue;
        }
        if paints { cuts.push(c) } else { hits.push(c) }
    }
    if cuts.iter().any(|k| contains(k.0, vis)) {
        return None;
    }
    Some(Shape { vis, round, cuts, hits })
}

/// The slot element: an empty box whose drawn rect the WebView follows, showing the page's
/// snapshot while an overlay covers or backs it.
///
/// Its drawn rect is reported once every motion of it and its ancestors rests, including the
/// tail of an opening viewer's fade, most of a second after the fade looks done. So a slot's
/// first WebView starts at the slot's laid-out rect as soon as layout places it, loads hidden,
/// and shows when its page has loaded if the slot is drawn there by then (an opacity fade moves
/// nothing); otherwise the drawn rect shows it where it rests.
pub fn slot(n: u32) -> El {
    let failed = VIEWS.with(|v| v.borrow().get(&n).and_then(|x| x.failed.clone())).or_else(|| UNOPENED.with(|u| u.borrow().contains_key(&n)).then(|| "unopened".to_owned()));
    let e = match (failed, COVERS.with(|c| c.borrow().get(&n).cloned())) {
        (Some(_), _) => stopped(n),
        (None, Some(pixels)) => el().pixels(&pixels),
        (None, None) => el(),
    };
    let drawn = DRAWN.with(|d| d.borrow_mut().entry(n).or_insert_with(|| rune::Live::new([0.0; 4])).clone());
    e.drawn_rect_into(&drawn)
        .on_layout_tx(move |s: &mut Win, r: [f32; 4], tx: &mut rune::Tx| {
            tx.live_only();
            laid_out(n, s.node, r);
        })
        .on_drawn_layout_tx(move |s: &mut Win, r: [f32; 4], tx: &mut rune::Tx| {
            tx.live_only();
            EARLY.with(|e| e.borrow_mut().remove(&n));
            place(n, s.node, r);
            reconcile(s.node);
        })
}

/// What a stopped page's slot shows: that it stopped, and a button that loads it again.
fn stopped(n: u32) -> El {
    let dark = crate::webview_look::scheme().unwrap_or(false);
    let c = |hex: &str| crate::props::parse_color(hex).unwrap_or(rune::Color::TRANSPARENT);
    let (fill, ink, weak, button) = if dark { (c("#1c1c1e"), c("#ebebf0"), c("#96969e"), c("#3a3a3e")) } else { (c("#f5f5f7"), c("#1c1c1e"), c("#6e6e76"), c("#e4e4e8")) };
    let label = |t: &str, size: f32, color: rune::Color, weight: Option<f32>| {
        crate::text::build(&Props { content: Some(t.to_owned()), size: Some(size), color: Some(crate::props::C(color)), weight, ..Default::default() })
    };
    let reload = el()
        .key("reload")
        .role("button")
        .label("Reload")
        .cursor(rune::Cursor::Pointer)
        .h(30.0)
        .px(14.0)
        .radius(8.0)
        .fill(button)
        .center()
        .child(label("Reload", 13.0, ink, Some(500.0)))
        .on_press_tx(move |_s: &mut Win, _tx: &mut rune::Tx| revive(n));
    rune::col()
        .key("stopped")
        .w_full()
        .h_full()
        .fill(fill)
        .center()
        .gap(12.0)
        .child(label("This page stopped", 14.0, weak, None))
        .child(reload)
}

/// Node `n` was laid out at `r` in `window`: a webview with no WebView yet starts it there,
/// hidden, unless it shows nowhere yet, and one started early follows its layout. (An element's
/// `layout` handler calls this too, since a webview that reports its layout to the UI has that
/// handler in place of its slot's.)
pub fn laid_out(n: u32, window: u32, r: [f32; 4]) {
    if r[2] < 1.0 || r[3] < 1.0 || WAITING.with(|w| w.borrow().contains_key(&n)) || UNOPENED.with(|u| u.borrow().contains_key(&n)) {
        return;
    }
    let early = EARLY.with(|e| e.borrow().contains_key(&n));
    if !early && VIEWS.with(|v| v.borrow().contains_key(&n)) {
        return;
    }
    if !early && (!engine::read(|e| e.tree.get(n).is_some_and(|node| node.kind == crate::props::Kind::Webview)) || unseen(n)) {
        return;
    }
    EARLY.with(|e| e.borrow_mut().insert(n, (window, r)));
    place(n, window, r);
}

/// Node `n`'s page loaded: a WebView started early shows now if its slot is drawn where it was
/// laid out, within the half point Rune's drawn reports tell apart.
fn loaded(n: u32) {
    let Some((window, r)) = EARLY.with(|e| e.borrow().get(&n).copied()) else { return };
    let Some(drawn) = DRAWN.with(|d| d.borrow().get(&n).map(|l| l.get())) else { return };
    if drawn.iter().zip(r).any(|(a, b)| (a - b).abs() > 0.5) {
        return;
    }
    EARLY.with(|e| e.borrow_mut().remove(&n));
    place(n, window, drawn);
    reconcile(window);
}

thread_local! {
    /// Drawn rects of the overlay layers (modal layers, anchored popovers and menus), by node.
    static OVERLAYS: RefCell<HashMap<u32, (u32, [f32; 4])>> = RefCell::new(HashMap::new());
    /// The layers that leave the pages under them live (popovers): elements over the webviews,
    /// whose drawn rects `OVER` holds.
    static BACKERS: RefCell<std::collections::HashSet<u32>> = RefCell::new(std::collections::HashSet::new());
    /// The snapshot each covered or backed webview's slot draws.
    static COVERS: RefCell<HashMap<u32, rune::Pixels>> = RefCell::new(HashMap::new());
}

/// A lifted layer, tracked as an overlay when it is anchored or holds a modal: native webviews
/// draw above every engine layer, so one it overlaps steps aside for it.
pub fn overlay(layer: El, eng: &engine::Engine, n: u32) -> El {
    if !active() {
        return layer;
    }
    if leaves_pages_live(eng, n) {
        BACKERS.with(|b| b.borrow_mut().insert(n));
        return layer;
    }
    if !is_overlay(eng, n) {
        return layer;
    }
    layer.on_drawn_layout_tx(move |s: &mut Win, r: [f32; 4], tx: &mut rune::Tx| {
        tx.live_only();
        OVERLAYS.with(|o| o.borrow_mut().insert(n, (s.node, r)));
        reconcile(s.node);
    })
}

fn leaves_pages_live(eng: &engine::Engine, n: u32) -> bool {
    eng.tree.get(n).and_then(|node| node.props.modal).is_some_and(|m| m.live_pages)
}

pub fn is_overlay(eng: &engine::Engine, n: u32) -> bool {
    if leaves_pages_live(eng, n) {
        return false;
    }
    let Some(node) = eng.tree.get(n) else { return false };
    node.props.anchor.is_some() || node.props.modal.is_some() || node.children.iter().any(|c| eng.tree.get(*c).is_some_and(|c| c.props.modal.is_some()))
}

pub fn forget_overlay(n: u32) {
    if BACKERS.with(|b| b.borrow_mut().remove(&n)) {
        let windows: std::collections::HashSet<u32> = VIEWS.with(|v| v.borrow().values().map(|x| x.window).collect());
        windows.into_iter().for_each(reconcile);
    }
    let window = OVERLAYS.with(|o| o.borrow_mut().remove(&n)).map(|(w, _)| w);
    if let Some(w) = window {
        reconcile(w);
    }
}

/// Of elements `keys`, those drawn under webview `n`, which never cover, back or cut it: the ones
/// holding it, and those in a layer painted below its own (a dialog's scrim, for a page in the
/// dialog). A page in the window's base layer has every layer over it.
fn beneath(n: u32, keys: impl IntoIterator<Item = u32>) -> std::collections::HashSet<u32> {
    engine::read(|e| {
        let tree = &e.tree;
        let mut holders = std::collections::HashSet::new();
        let mut at = n;
        while let Some(node) = tree.get(at) {
            if node.parent == 0 || !holders.insert(node.parent) {
                break;
            }
            at = node.parent;
        }
        let layer = |mut at: u32| -> Option<(i16, u32)> {
            for _ in 0..4096 {
                let node = tree.get(at)?;
                if tree.lifted.contains(&at) {
                    return Some((crate::view::paint_order(&node.props), at));
                }
                if node.parent == 0 || node.parent == at {
                    return None;
                }
                at = node.parent;
            }
            None
        };
        let own = layer(n);
        keys.into_iter().filter(|k| holders.contains(k) || own.is_some_and(|o| layer(*k).is_none_or(|l| l < o))).collect()
    })
}

fn overlaps(a: [f32; 4], b: [f32; 4]) -> bool {
    a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3] && a[2] > 0.0 && a[3] > 0.0 && b[2] > 0.0 && b[3] > 0.0
}

/// Covers each of `window`'s webviews an overlay overlaps, backs the live ones a layer that
/// leaves pages live overlaps, and uncovers the rest.
fn reconcile(window: u32) {
    let overlays: Vec<(u32, [f32; 4])> = OVERLAYS.with(|o| o.borrow().iter().filter(|(_, (w, _))| *w == window).map(|(n, (_, r))| (*n, *r)).collect());
    let build = build_of(window);
    let backers: Vec<(u32, [f32; 4])> = BACKERS.with(|b| {
        let b = b.borrow();
        OVER.with(|o| {
            o.borrow()
                .iter()
                .filter(|(n, x)| x.window == window && (b.contains(n) || (x.sees && x.shows && x.build == build)))
                .filter_map(|(n, x)| Some((*n, x.rect?)))
                .collect()
        })
    });
    let changes: Vec<(u32, bool, bool)> = VIEWS.with(|v| {
        v.borrow()
            .iter()
            .filter(|(_, x)| x.window == window)
            .filter_map(|(n, x)| {
                let under = beneath(*n, overlays.iter().chain(&backers).map(|(k, _)| *k));
                let over = |(k, r): &(u32, [f32; 4])| !under.contains(k) && overlaps(*r, x.rect);
                let covered = overlays.iter().any(over);
                let backed = !covered && backers.iter().any(over);
                (covered != x.covered || backed != x.backed).then_some((*n, covered, backed))
            })
            .collect()
    });
    for (n, covered, backed) in changes {
        VIEWS.with(|v| {
            if let Some(view) = v.borrow_mut().get_mut(&n) {
                view.covered = covered;
                view.backed = backed;
            }
        });
        if covered {
            cover(n, window);
        } else if backed {
            back(n, window, || {});
        } else {
            COVERS.with(|c| c.borrow_mut().remove(&n));
            let rect = VIEWS.with(|v| v.borrow().get(&n).map(|x| x.rect));
            if let Some(r) = rect {
                place(n, window, r);
            }
            redraw(window);
        }
    }
}

fn cover(n: u32, window: u32) {
    let hide = move || {
        let still = VIEWS.with(|v| v.borrow().get(&n).is_some_and(|x| x.covered));
        if !still {
            return;
        }
        let rect = VIEWS.with(|v| v.borrow().get(&n).map(|x| x.rect));
        if let Some(r) = rect {
            place(n, window, r);
        }
        redraw(window);
    };
    let sent = with_view(n, |view| {
        snap(&view.view, move |image| {
            if let Some(image) = image {
                let pixels = rune::Pixels::new();
                pixels.set(image.width(), image.height(), image.into_raw());
                COVERS.with(|c| c.borrow_mut().insert(n, pixels));
            }
            hide();
        })
    });
    if sent.is_err() {
        hide();
    }
}

fn back(n: u32, window: u32, done: impl FnOnce() + 'static) {
    let done = std::cell::Cell::new(Some(done));
    let sent = with_view(n, |view| {
        let done = done.take();
        snap(&view.view, move |image| {
            let still = VIEWS.with(|v| v.borrow().get(&n).is_some_and(|x| x.backed));
            if let (true, Some(image)) = (still, image) {
                let pixels = rune::Pixels::new();
                pixels.set(image.width(), image.height(), image.into_raw());
                COVERS.with(|c| c.borrow_mut().insert(n, pixels));
                redraw(window);
            }
            if let Some(done) = done {
                done();
            }
        })
    });
    if sent.is_err()
        && let Some(done) = done.take()
    {
        done();
    }
}

thread_local! {
    /// Backed views whose snapshot is being taken again, and whether the page scrolled since.
    static REBACKING: RefCell<HashMap<u32, bool>> = RefCell::new(HashMap::new());
}

/// The page of a backed view loaded or scrolled: its snapshot is taken again, one at a time, so what
/// shows through the elements over it follows the page.
fn reback(n: u32) {
    let Some(window) = VIEWS.with(|v| v.borrow().get(&n).filter(|x| x.backed).map(|x| x.window)) else { return };
    let busy = REBACKING.with(|r| {
        let mut r = r.borrow_mut();
        match r.get_mut(&n) {
            Some(again) => {
                *again = true;
                true
            }
            None => {
                r.insert(n, false);
                false
            }
        }
    });
    if !busy {
        back(n, window, move || {
            if REBACKING.with(|r| r.borrow_mut().remove(&n)) == Some(true) {
                reback(n);
            }
        });
    }
}

fn redraw(window: u32) {
    engine::with(|e| {
        if let Some(slot) = e.windows.get_mut(&window) {
            slot.dirty = true;
        }
    });
    engine::wake(window);
}

/// Records a scroll viewport's or clipping box's drawn rect and re-places the webviews inside it.
pub fn clipper(e: El, id: u32, radius: f32) -> El {
    e.on_drawn_layout_tx(move |s: &mut Win, r: [f32; 4], tx: &mut rune::Tx| {
        tx.live_only();
        CLIPS.with(|c| c.borrow_mut().insert(id, (r, radius)));
        let inside: Vec<(u32, [f32; 4])> = engine::read(|e| e.tree.clip_of.iter().filter(|(_, c)| c.contains(&id)).map(|(w, _)| *w).collect::<Vec<_>>())
            .into_iter()
            .filter_map(|w| VIEWS.with(|v| v.borrow().get(&w).map(|view| (w, view.rect))))
            .collect();
        for (w, rect) in inside {
            place(w, s.node, rect);
        }
    })
}

/// Whether the view lies wholly inside its scroll viewport. Off macOS a native view can't be
/// clipped, so it shows only then.
fn fits(n: u32, r: [f32; 4]) -> bool {
    let chain = engine::read(|e| e.tree.clip_of.get(&n).cloned()).unwrap_or_default();
    clipped(r, &chain).is_some_and(|(vis, _)| contains(vis, r))
}

fn rect(window: u32, r: [f32; 4]) -> Rect {
    let r = r.map(|v| v * ui_zoom(window));
    Rect { position: LogicalPosition::new(r[0] as f64, r[1] as f64).into(), size: LogicalSize::new(r[2] as f64, r[3] as f64).into() }
}

fn handle_of(window: u32) -> Option<rune::WindowHandle> {
    engine::read(|e| e.windows.get(&window).and_then(|w| w.handle.clone()))
}

#[cfg(target_os = "windows")]
fn hwnd_of(window: u32) -> windows::Win32::Foundation::HWND {
    use rune::raw_window_handle::RawWindowHandle;
    let raw = handle_of(window).and_then(|h| h.with_raw_handle(|raw| match raw.as_raw() {
        RawWindowHandle::Win32(w) => Some(w.hwnd.get()),
        _ => None,
    }).ok().flatten());
    windows::Win32::Foundation::HWND(raw.unwrap_or_default() as *mut _)
}

/// The window's UI zoom (`<window zoom>`), 1 unzoomed: webview rects and shapes are in the
/// zoomed view's points, `zoom` window points each.
fn ui_zoom(window: u32) -> f32 {
    let z = engine::read(|e| e.tree.get(window).and_then(|n| n.props.zoom)).unwrap_or(1.0);
    if z.is_finite() { z.clamp(0.1, 10.0) } else { 1.0 }
}

/// The engine window's Wayland display and surface.
#[cfg(target_os = "linux")]
fn wayland_of(window: u32) -> Result<(*mut std::ffi::c_void, *mut std::ffi::c_void), String> {
    use rune::raw_window_handle::{RawDisplayHandle, RawWindowHandle};
    if engine::read(|e| e.tree.get(window).is_some_and(|n| crate::windows::surfaceless(&n.props))) {
        return Err("the webview's window has no surface for it".to_string());
    }
    let h = handle_of(window).ok_or("the webview's window isn't open")?;
    let surface = h.with_raw_handle(|raw| match raw.as_raw() {
        RawWindowHandle::Wayland(w) => Some(w.surface.as_ptr()),
        _ => None,
    })?;
    let display = h.with_raw_display_handle(|raw| match raw.as_raw() {
        RawDisplayHandle::Wayland(d) => Some(d.display.as_ptr()),
        _ => None,
    })?;
    match (display, surface) {
        (Some(d), Some(s)) => Ok((d, s)),
        _ => Err("webviews need a Wayland session".to_string()),
    }
}

/// The Wayland display and surface of the first engine window that has a surface.
#[cfg(target_os = "linux")]
fn any_wayland() -> Option<(*mut std::ffi::c_void, *mut std::ffi::c_void)> {
    let windows: Vec<u32> = engine::read(|e| e.windows.keys().copied().collect());
    windows.into_iter().find_map(|w| wayland_of(w).ok())
}

/// Whether the window's views run without its surface (a hidden window, a Linux background
/// one): until it has one, or for good where it is never on screen (`windows::surfaceless`).
#[cfg(target_os = "linux")]
fn detached(window: u32) -> bool {
    engine::read(|e| e.tree.get(window).is_some_and(|n| crate::windows::surfaceless(&n.props)))
}

/// Places the views that waited for GTK to have a display, in windows that never open.
#[cfg(target_os = "linux")]
fn place_detached() {
    let waiting: Vec<(u32, (u32, [f32; 4]))> = WAITING.with(|w| {
        let mut w = w.borrow_mut();
        let ids: Vec<u32> = w.iter().filter(|(_, (window, _))| detached(*window)).map(|(n, _)| *n).collect();
        ids.into_iter().filter_map(|n| w.remove(&n).map(|at| (n, at))).collect()
    });
    for (n, (window, r)) in waiting {
        place(n, window, r);
    }
}

/// Before a window presents: each shown view's subsurface goes where this frame drew its slot,
/// so it moves with the commit that moves the UI around it (a resize, a scroll, a spring), not a
/// frame behind it, as the slot's drawn-layout report (`place`) would. Only its position: its
/// size and shape still follow with `place`, as a page re-laid out at a new size draws a frame
/// later anyway, and resizing it here shifts the page's last frame inside it meanwhile. And the
/// view's box joins the commit's damage, so the compositor redraws the page with it.
#[cfg(target_os = "linux")]
fn follow_drawn() {
    VIEWS.with(|v| {
        let Ok(v) = v.try_borrow() else { return };
        for (n, view) in v.iter().filter(|(_, x)| x.visible && !x.covered) {
            if let Some(r) = DRAWN.with(|d| d.borrow().get(n).map(|l| l.get()))
                && r != view.rect
                && r[2] >= 1.0
                && r[3] >= 1.0
            {
                let [x, y] = native_origin(r, ui_zoom(view.window));
                view.native.move_to(x, y);
            }
            view.native.damage_under();
        }
    });
}

/// WebView2 serves a custom scheme only as `https://<scheme>.<host>/…` (wry's mapping, which also
/// gives pages a secure context); everything outside this module sees `<scheme>://<host>/…`.
mod scheme_url {
    #[cfg(target_os = "windows")]
    pub fn to_view(protocols: &[String], url: &str) -> String {
        protocols
            .iter()
            .find_map(|s| url.strip_prefix(&format!("{s}://")).map(|rest| format!("https://{s}.{rest}")))
            .unwrap_or_else(|| url.to_owned())
    }

    #[cfg(target_os = "windows")]
    pub fn from_view(protocols: &[String], url: &str) -> String {
        protocols
            .iter()
            .find_map(|s| url.strip_prefix(&format!("https://{s}.")).map(|rest| format!("{s}://{rest}")))
            .unwrap_or_else(|| url.to_owned())
    }

    #[cfg(not(target_os = "windows"))]
    pub fn to_view(_: &[String], url: &str) -> String {
        url.to_owned()
    }

    #[cfg(not(target_os = "windows"))]
    pub fn from_view(_: &[String], url: &str) -> String {
        url.to_owned()
    }
}

#[cfg(target_os = "windows")]
thread_local! {
    static WIN_CONTEXT: RefCell<Option<wry::WebContext>> = const { RefCell::new(None) };
}

/// Linux views are pages in the web host, which shares one WebKit context among them, like
/// Electron's default session.
fn create(n: u32, window: u32, p: &Props, r: [f32; 4]) -> Result<(Wv, Native), String> {
    #[cfg(target_os = "linux")]
    return remote::create(n, window, p, r);
    #[cfg(target_os = "windows")]
    {
        use wry::WebViewBuilderExtWindows;
        match win_env::get() {
            Some(env) => build(n, window, p, r, WebViewBuilder::new().with_environment(env), &p.protocols),
            // The shared environment failed to start: wry starts its own, in the same named
            // folder (never WebView2's default beside the engine binary).
            None => {
                let dir = win_env::folder().ok_or("WebView2's data folder isn't named yet")?;
                WIN_CONTEXT.with(|c| {
                    let mut c = c.borrow_mut();
                    let context = c.get_or_insert_with(|| wry::WebContext::new(Some(dir)));
                    build(n, window, p, r, WebViewBuilder::new_with_web_context(context), &p.protocols)
                })
            }
        }
    }
    #[cfg(target_os = "macos")]
    build(n, window, p, r, WebViewBuilder::new(), &p.protocols)
}

/// Where pages keep their storage, cookies and cache: a folder under Stella's user data the host
/// names once it settles userData. Only WebView2 takes one, and it is fixed for the process: the
/// environment (the hidden warm controller included) never starts before it is named, so no page
/// lands in WebView2's default folder beside the engine binary or in another profile's. Naming a
/// different folder afterwards is refused. `prewarm: false` (low-memory devices) leaves WebView2
/// down until the first page asks for it.
pub fn set_data_dir(dir: &str, prewarm: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        win_env::set_data_dir(dir, prewarm)?;
        // The main window's next update starts the warm environment it held back.
        crate::windows::wake_all();
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (dir, prewarm);
        Ok(())
    }
}

/// Starts WebView2 a second after the main window first commits, so the first page anyone opens
/// (the welcome guide, a canvas, an app) doesn't wait seconds for it. The warm controller keeps
/// WebView2's browser and one renderer up until the first view, the memory Electron spends on
/// Chromium from launch; a launch with no page open still shows as soon as without it.
#[cfg(target_os = "windows")]
pub fn prewarm(window: u32, tx: &mut rune::Tx) {
    const AFTER: std::time::Duration = std::time::Duration::from_secs(1);
    thread_local! {
        static SINCE: std::cell::Cell<Option<Option<std::time::Instant>>> = const { std::cell::Cell::new(None) };
    }
    let since = match SINCE.get() {
        Some(None) => return,
        Some(Some(at)) => at,
        None => {
            if !engine::read(|e| e.windows.get(&window).is_some_and(|w| w.committed)) || hwnd_of(window).0.is_null() {
                return;
            }
            let now = std::time::Instant::now();
            SINCE.set(Some(Some(now)));
            now
        }
    };
    match AFTER.checked_sub(since.elapsed()) {
        Some(left) if !left.is_zero() => tx.wake_after(left),
        // Until the host names the data folder (set_data_dir wakes this window again).
        _ if !win_env::named() => {}
        _ => {
            SINCE.set(Some(None));
            if win_env::prewarms() {
                win_env::ready(hwnd_of(window));
            }
        }
    }
}

/// WebView2 takes seconds to start cold: its environment, then the browser and renderer the
/// first controller brings up. wry would do both inside `build_as_child`, blocking the UI thread,
/// so the engine starts the environment asynchronously with the options wry would set, warms it
/// with a hidden controller in the main window (`prewarm`, or the first view's window if that
/// comes sooner), and holds views back until then (they wait like views whose window has no
/// native handle yet). Views share the environment; the warm
/// controller closes once the first view is up. If the environment fails, wry makes its own.
#[cfg(target_os = "windows")]
mod win_env {
    use std::cell::RefCell;
    use std::path::PathBuf;
    use std::time::Instant;

    use webview2_com::Microsoft::Web::WebView2::Win32::{CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2Controller, ICoreWebView2Environment, ICoreWebView2EnvironmentOptions};
    use webview2_com::{CoreWebView2EnvironmentOptions, CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Globalization::{GetUserDefaultUILanguage, LCIDToLocaleName, LOCALE_ALLOW_NEUTRAL_NAMES, MAX_LOCALE_NAME};
    use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};
    use windows::core::{HSTRING, PCWSTR};

    enum State {
        Idle,
        Starting,
        Ready(ICoreWebView2Environment, Option<ICoreWebView2Controller>),
        /// Its browser process ended: views wait until it has fully exited (WebView2 can't start
        /// another in the same data folder before), then a new environment starts.
        Lost(ICoreWebView2Environment),
        Failed,
    }

    thread_local! {
        static ENV: RefCell<State> = const { RefCell::new(State::Idle) };
        static DATA_DIR: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
        static PREWARM: std::cell::Cell<bool> = const { std::cell::Cell::new(true) };
    }

    /// Names the data folder once per process. The same folder again is fine (a reloaded host);
    /// another one is refused, since a started environment can't move and a page must never
    /// see a second profile.
    pub fn set_data_dir(dir: &str, prewarm: bool) -> Result<(), String> {
        let dir = dir.trim();
        if dir.is_empty() || !std::path::Path::new(dir).is_absolute() {
            return Err(format!("WebView2 data folder must be an absolute path, not {dir:?}"));
        }
        let dir = PathBuf::from(dir);
        DATA_DIR.with(|d| {
            let mut d = d.borrow_mut();
            match &*d {
                Some(set) if !same_path(set, &dir) => Err(format!("WebView2 data folder is already {}; refusing {}", set.display(), dir.display())),
                Some(_) => Ok(()),
                None => {
                    *d = Some(dir);
                    PREWARM.set(prewarm);
                    Ok(())
                }
            }
        })
    }

    /// Whether the host has named the data folder (nothing starts WebView2 before that).
    pub fn named() -> bool {
        DATA_DIR.with(|d| d.borrow().is_some())
    }

    /// The folder the host named.
    pub fn folder() -> Option<PathBuf> {
        DATA_DIR.with(|d| d.borrow().clone())
    }

    /// Whether the main window warms WebView2 ahead of the first page.
    pub fn prewarms() -> bool {
        PREWARM.get()
    }

    fn same_path(a: &std::path::Path, b: &std::path::Path) -> bool {
        let canon = |p: &std::path::Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let lower = |p: PathBuf| p.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase();
        lower(canon(a)) == lower(canon(b))
    }

    /// The data folder the environment starts with. The first time, it takes over the folder
    /// WebView2 kept beside an earlier engine binary of the same launcher install (`<exe>.WebView2`
    /// in this or a sibling `stella-engine-<version>` folder, newest first), so sign-ins and
    /// storage survive the move.
    fn data_dir() -> Option<PathBuf> {
        let dir = DATA_DIR.with(|d| d.borrow().clone())?;
        if !dir.exists()
            && let Some(old) = legacy_data_dir()
        {
            if let Some(parent) = dir.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            match std::fs::rename(&old, &dir) {
                Ok(()) => eprintln!("stella-engine: WebView2 data moved from {} to {}", old.display(), dir.display()),
                Err(e) => match copy_legacy(&old, &dir) {
                    Ok(()) => {
                        eprintln!("stella-engine: WebView2 data copied from {} to {} (move failed: {e})", old.display(), dir.display());
                        let _ = std::fs::remove_dir_all(&old);
                    }
                    // `dir` stays missing, so the next start tries again; this one keeps the
                    // sign-ins and storage by running from the old folder in place.
                    Err(copy) => {
                        eprintln!("stella-engine: WebView2 data stays at {} this time (move: {e}; copy: {copy})", old.display());
                        return Some(old);
                    }
                },
            }
        }
        if let Err(e) = std::fs::create_dir_all(&dir) {
            eprintln!("stella-engine: WebView2 data folder {} unavailable ({e})", dir.display());
            return None;
        }
        Some(dir)
    }

    /// Copies a legacy data folder to `dir` when it can't be renamed there (another volume, a
    /// file held open): into a sibling `.partial` folder first, renamed into place only once the
    /// whole copy landed, so a failed copy never leaves a `dir` that ends the migration. Caches
    /// WebView2 rebuilds by itself stay behind.
    fn copy_legacy(old: &std::path::Path, dir: &std::path::Path) -> std::io::Result<()> {
        const CACHES: &[&str] = &["Cache", "Code Cache", "GPUCache", "GrShaderCache", "ShaderCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache", "Crashpad"];
        fn copy_tree(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
            std::fs::create_dir_all(to)?;
            for entry in std::fs::read_dir(from)? {
                let entry = entry?;
                let kind = entry.file_type()?;
                let target = to.join(entry.file_name());
                if kind.is_dir() {
                    if CACHES.iter().any(|c| entry.file_name() == *c) {
                        continue;
                    }
                    copy_tree(&entry.path(), &target)?;
                } else if kind.is_file() {
                    std::fs::copy(entry.path(), &target)?;
                }
            }
            Ok(())
        }
        let mut partial = dir.as_os_str().to_owned();
        partial.push(".partial");
        let partial = PathBuf::from(partial);
        let _ = std::fs::remove_dir_all(&partial);
        let copied = copy_tree(old, &partial).and_then(|()| std::fs::rename(&partial, dir));
        if copied.is_err() {
            let _ = std::fs::remove_dir_all(&partial);
        }
        copied
    }

    /// Only an engine the launcher installed into its own root (`<STELLA_LAUNCHER_DATA_DIR>\runtimes\
    /// stella-engine-<version>\`) migrates, and only from that same `runtimes` folder: those
    /// folders held this install's pages and nobody else's. A harness or development engine
    /// (a build folder several profiles share) never takes another profile's data.
    fn legacy_data_dir() -> Option<PathBuf> {
        let exe = std::env::current_exe().ok()?;
        let name = format!("{}.WebView2", exe.file_name()?.to_string_lossy());
        let own = exe.parent()?.to_path_buf();
        let runtimes = own.parent()?;
        let root = std::env::var_os("STELLA_LAUNCHER_DATA_DIR").map(PathBuf::from)?;
        if !own.file_name()?.to_string_lossy().starts_with("stella-engine-") || !same_path(runtimes, &root.join("runtimes")) {
            return None;
        }
        let mut candidates = vec![own.join(&name)];
        for entry in std::fs::read_dir(runtimes).into_iter().flatten().flatten() {
            let path = entry.path();
            if path != own && entry.file_name().to_string_lossy().starts_with("stella-engine-") {
                candidates.push(path.join(&name));
            }
        }
        let modified = |p: &PathBuf| std::fs::metadata(p.join("EBWebView")).or_else(|_| std::fs::metadata(p)).and_then(|m| m.modified()).ok();
        candidates.into_iter().filter(|p| p.is_dir()).max_by_key(|p| modified(p))
    }

    /// Whether views can be built now; on first ask once the data folder is named, starts the
    /// environment, warmed in `parent`. Views wait (like views whose window has no native handle
    /// yet) until then.
    pub fn ready(parent: HWND) -> bool {
        if !named() {
            return false;
        }
        if ENV.with(|e| matches!(*e.borrow(), State::Idle)) {
            start(parent);
        }
        ENV.with(|e| !matches!(*e.borrow(), State::Starting | State::Lost(_)))
    }

    /// The browser process of `env` ended (WebView2's ProcessFailed): every page in it fails
    /// (each view hears it too), and the next page waits for a new environment.
    pub fn lost(env: &ICoreWebView2Environment) {
        ENV.with(|e| {
            let mut e = e.borrow_mut();
            if let State::Ready(cur, _) = &*e
                && cur == env
            {
                eprintln!("stella-engine: WebView2's browser process ended");
                *e = State::Lost(cur.clone());
            }
        });
    }

    /// `env`'s browser process has exited, whether or not a page was open to hear it end: the
    /// next page starts a new environment.
    fn exited(env: &ICoreWebView2Environment) {
        ENV.with(|e| {
            let mut e = e.borrow_mut();
            if let State::Ready(cur, _) | State::Lost(cur) = &*e
                && cur == env
            {
                eprintln!("stella-engine: WebView2's browser process exited; the next page starts it again");
                *e = State::Idle;
            }
        });
        crate::windows::wake_all();
    }

    /// The pid of the browser process of the shared environment, and of its page processes.
    pub fn pids() -> (Option<u32>, Vec<u32>) {
        use webview2_com::Microsoft::Web::WebView2::Win32::{COREWEBVIEW2_PROCESS_KIND, COREWEBVIEW2_PROCESS_KIND_BROWSER, COREWEBVIEW2_PROCESS_KIND_RENDERER, ICoreWebView2Environment8};
        use windows::core::Interface;
        let Some(env) = get() else { return (None, Vec::new()) };
        let (mut browser, mut pages) = (None, Vec::new());
        // SAFETY: plain queries on the UI thread.
        unsafe {
            let Ok(infos) = env.cast::<ICoreWebView2Environment8>().and_then(|e| e.GetProcessInfos()) else { return (None, pages) };
            let mut count = 0;
            let _ = infos.Count(&mut count);
            for i in 0..count {
                let Ok(info) = infos.GetValueAtIndex(i) else { continue };
                let (mut pid, mut kind) = (0, COREWEBVIEW2_PROCESS_KIND::default());
                if info.ProcessId(&mut pid).is_err() || info.Kind(&mut kind).is_err() {
                    continue;
                }
                if kind == COREWEBVIEW2_PROCESS_KIND_BROWSER {
                    browser = Some(pid as u32);
                } else if kind == COREWEBVIEW2_PROCESS_KIND_RENDERER {
                    pages.push(pid as u32);
                }
            }
        }
        (browser, pages)
    }

    pub fn get() -> Option<ICoreWebView2Environment> {
        ENV.with(|e| match &*e.borrow() {
            State::Ready(env, _) => Some(env.clone()),
            _ => None,
        })
    }

    /// Closes the warm controller once a view keeps the browser up.
    pub fn cool() {
        let warm = ENV.with(|e| match &mut *e.borrow_mut() {
            State::Ready(_, warm) => warm.take(),
            _ => None,
        });
        if let Some(c) = warm {
            // SAFETY: on the UI thread that created it.
            let _ = unsafe { c.Close() };
        }
    }

    fn metric(name: &str, t0: Instant) {
        eprintln!("stella-engine metric {{\"metric\":\"{name}\",\"ms\":{:.1}}}", t0.elapsed().as_secs_f64() * 1000.0);
    }

    fn start(parent: HWND) {
        ENV.with(|e| *e.borrow_mut() = State::Starting);
        let t0 = Instant::now();
        let done = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |status, env| {
            metric("webview_environment", t0);
            match (status, env) {
                (Ok(()), Some(env)) => warm(env, parent, t0),
                (status, _) => {
                    eprintln!("stella-engine: WebView2 environment failed: {status:?}");
                    ENV.with(|e| *e.borrow_mut() = State::Failed);
                }
            }
            Ok(())
        }));
        // Same arguments and language as wry's `create_environment` (autoplay on), in Stella's own data folder.
        let options = CoreWebView2EnvironmentOptions::default();
        // No folder, no environment: an empty one would put pages in WebView2's default beside
        // the engine binary, shared by every profile that runs it.
        let Some(data) = data_dir().map(|d| HSTRING::from(d.as_os_str())) else {
            ENV.with(|e| *e.borrow_mut() = State::Failed);
            return;
        };
        // SAFETY: COM calls on the UI thread, an STA like wry's; handlers run from its message loop.
        let started = unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            options.set_additional_browser_arguments("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required".to_string());
            let mut lang = [0u16; MAX_LOCALE_NAME as usize];
            let len = LCIDToLocaleName(u32::from(GetUserDefaultUILanguage()), Some(&mut lang), LOCALE_ALLOW_NEUTRAL_NAMES);
            options.set_language(String::from_utf16_lossy(&lang[..(len.max(1) as usize - 1)]));
            CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &data, &ICoreWebView2EnvironmentOptions::from(options), &done)
        };
        if let Err(e) = started {
            eprintln!("stella-engine: WebView2 environment failed: {e}");
            ENV.with(|e| *e.borrow_mut() = State::Failed);
        }
    }

    fn warm(env: ICoreWebView2Environment, parent: HWND, t0: Instant) {
        {
            use webview2_com::BrowserProcessExitedEventHandler;
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment5;
            use windows::core::Interface;
            let handler = BrowserProcessExitedEventHandler::create(Box::new(|env, _| {
                if let Some(env) = env {
                    exited(&env);
                }
                Ok(())
            }));
            let mut token = 0;
            // SAFETY: on the UI thread, which the handler runs on.
            if let Ok(env5) = env.cast::<ICoreWebView2Environment5>() {
                let _ = unsafe { env5.add_BrowserProcessExited(&handler, &mut token) };
            }
        }
        let shared = env.clone();
        let done = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(move |status, controller| {
            metric("webview_warm", t0);
            let warm = status.ok().and(controller);
            if let Some(c) = &warm {
                // SAFETY: on the UI thread, in the controller's completion.
                let _ = unsafe { c.SetIsVisible(false) };
            }
            ENV.with(|e| *e.borrow_mut() = State::Ready(shared, warm));
            Ok(())
        }));
        // SAFETY: on the UI thread; `parent` is the view's live window.
        if unsafe { env.CreateCoreWebView2Controller(parent, &done) }.is_err() {
            ENV.with(|e| *e.borrow_mut() = State::Ready(env, None));
        }
    }
}

/// A page's processes ending in WebView2: its renderer (the page crashed or was killed) fails
/// that page in place; the browser process (every page with it) fails them all, and the next page
/// starts a new one. The GPU and utility processes WebView2 restarts by itself, and a subframe's
/// renderer shows its own error inside the page.
#[cfg(target_os = "windows")]
mod win_fail {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED, ICoreWebView2_2,
    };
    use webview2_com::ProcessFailedEventHandler;
    use windows::core::Interface;
    use wry::WebViewExtWindows;

    pub fn watch(view: &wry::WebView, n: u32, built: u64) {
        let handler = ProcessFailedEventHandler::create(Box::new(move |core, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            // SAFETY: reading the event's arguments in its handler, on the UI thread.
            unsafe { args.ProcessFailedKind(&mut kind)? };
            if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
                // SAFETY: as above.
                if let Some(env) = core.and_then(|c| c.cast::<ICoreWebView2_2>().ok()).and_then(|c| unsafe { c.Environment() }.ok()) {
                    super::win_env::lost(&env);
                }
                super::ended(n, built, "host");
            } else if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                super::ended(n, built, "crashed");
            }
            Ok(())
        }));
        let mut token = 0;
        // SAFETY: on the UI thread that made the view, which the handler runs on.
        if let Err(e) = unsafe { view.webview().add_ProcessFailed(&handler, &mut token) } {
            eprintln!("stella-engine: webview {n}: can't watch its processes: {e}");
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn build(n: u32, window: u32, p: &Props, r: [f32; 4], b: WebViewBuilder<'_>, schemes: &[String]) -> Result<(WebView, Native), String> {
    let id = format!("stella-{n}");
    let protocols: Arc<[String]> = p.protocols.clone().into();
    let load_protocols = protocols.clone();
    let built = NEXT_BUILT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut b = b
        .with_id(&id)
        .with_bounds(rect(window, r))
        .with_transparent(p.transparent)
        .with_focused(false)
        .with_devtools(p.devtools || cfg!(debug_assertions))
        .with_initialization_script(PARENT_SHIM)
        .with_initialization_script(SCROLL_SHIM)
        .with_ipc_handler(move |req: Request<String>| {
            guarded("message", (), || {
                let body: serde_json::Value = serde_json::from_str(req.body()).unwrap_or(serde_json::Value::Null);
                if body.get("stellaScroll").is_some() {
                    reback(live(n));
                    return;
                }
                element_event(live(n), "message", json!({ "data": body.get("data"), "targetOrigin": body.get("targetOrigin") }), None);
            })
        })
        .with_document_title_changed_handler(move |title: String| guarded("title", (), || page_event(n, "title", json!({ "title": title }))))
        .with_on_page_load_handler(move |ev: PageLoadEvent, url: String| {
            guarded("load", (), || {
                let phase = match ev {
                    PageLoadEvent::Started => "started",
                    PageLoadEvent::Finished => "finished",
                };
                page_event(n, "load", json!({ "phase": phase, "url": scheme_url::from_view(&load_protocols, &url) }));
                if matches!(ev, PageLoadEvent::Finished) {
                    reback(live(n));
                    loaded(live(n));
                }
            })
        });
    {
        let protocols = protocols.clone();
        b = b.with_navigation_handler(move |url: String| {
            guarded("navigation", true, || {
                let mut ev = json!({ "url": scheme_url::from_view(&protocols, &url) });
                if let Some(main) = main_frame_only() {
                    ev["mainFrame"] = json!(main);
                }
                element_event(live(n), "navigate", ev, None);
                true
            })
        });
    }
    // The page's web content process ended (crashed, killed, or out of memory): WebKit leaves the
    // view blank, so it fails in place with a Reload instead.
    #[cfg(target_os = "macos")]
    {
        use wry::WebViewBuilderExtDarwin;
        b = b.with_on_web_content_process_terminate_handler(move || ended(n, built, "crashed"));
    }
    #[cfg(target_os = "windows")]
    {
        use wry::WebViewBuilderExtWindows;
        b = b.with_https_scheme(true);
    }
    #[cfg(not(target_os = "macos"))]
    if p.microphone {
        b = b.with_permission_handler(|kind| match kind {
            wry::PermissionKind::Microphone => wry::PermissionResponse::Allow,
            _ => wry::PermissionResponse::Default,
        });
    }
    if let Some(ua) = &p.user_agent {
        b = b.with_user_agent(ua.clone());
    }
    if let Some(js) = &p.preload {
        b = b.with_initialization_script(js.clone());
    }
    for scheme in schemes {
        let scheme = scheme.clone();
        let name = scheme.clone();
        b = b.with_asynchronous_custom_protocol(name, move |id, req: Request<Vec<u8>>, responder: RequestAsyncResponder| guarded("request", (), || {
            let n = live(id.strip_prefix("stella-").and_then(|v| v.parse().ok()).unwrap_or(n));
            let rid = NEXT_RID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            PENDING.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(rid, responder);
            let headers: serde_json::Map<String, serde_json::Value> =
                req.headers().iter().map(|(k, v)| (k.to_string(), json!(v.to_str().unwrap_or("")))).collect();
            let body = String::from_utf8(req.body().clone()).ok();
            element_event(
                n,
                "request",
                json!({ "rid": rid, "scheme": scheme, "url": req.uri().to_string(), "method": req.method().as_str(), "headers": headers, "body": body }),
                None,
            );
        }));
    }
    b = match (&p.url, &p.html) {
        (Some(u), _) => b.with_url(scheme_url::to_view(&protocols, u)),
        (None, Some(h)) => b.with_html(h),
        (None, None) => b.with_url("about:blank"),
    };
    let handle = handle_of(window).ok_or("the webview's window isn't open")?;
    let view = handle.with_raw_handle(|raw| b.build_as_child(&raw).map_err(|e| e.to_string()))??;
    BUILT.with(|b| b.borrow_mut().insert(n, built));
    #[cfg(target_os = "windows")]
    win_fail::watch(&view, n, built);
    #[cfg(target_os = "macos")]
    mac::track_main_frame(&view);
    crate::webview_look::prepare(&view);
    Ok((view, ()))
}

/// Runs `f` on every open view.
#[cfg(not(target_os = "linux"))]
pub fn each(f: impl Fn(&WebView)) {
    VIEWS.with(|v| v.borrow().values().for_each(|view| f(&view.view)));
}

/// WebView2's NavigationStarting is main-frame only; WKWebView's policy also asks for subframes,
/// so there the flag is the frame of the action being decided.
#[cfg(not(target_os = "linux"))]
fn main_frame_only() -> Option<bool> {
    #[cfg(target_os = "macos")]
    return mac::deciding_main_frame();
    #[cfg(not(target_os = "macos"))]
    Some(true)
}

/// The pointer over WebView2 is the browser's child windows', in another process, so Rune
/// would never light what holds the view, where Chromium's `:hover` holds for an iframe's
/// ancestors. A hook on the system's cursor moves (no work while the pointer rests) tells Rune
/// where the pointer is as it enters a view and as it moves (at most every 50 ms), and moves Rune's
/// pointer off the window when it leaves a view for another app. Leaving for Rune's own area,
/// Rune hears it from its window.
#[cfg(target_os = "windows")]
mod win_hover {
    use std::sync::Mutex;
    use std::sync::Once;
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{HWND, POINT};
    use windows::Win32::Graphics::Gdi::ScreenToClient;
    use windows::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook};
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, EVENT_OBJECT_LOCATIONCHANGE, GA_ROOT, GetAncestor, GetCursorPos, GetMessageW, GetWindowRect, GetWindowThreadProcessId,
        IsWindowVisible, MSG, OBJID_CURSOR, WINEVENT_OUTOFCONTEXT, WindowFromPoint,
    };
    use windows::Win32::Foundation::RECT;

    #[derive(Clone, Copy)]
    enum Pointer {
        Over { root: isize, x: i32, y: i32 },
        Left { root: isize },
    }

    static LATEST: Mutex<Option<Pointer>> = Mutex::new(None);

    struct Seen {
        over: Option<isize>,
        told: Option<Instant>,
    }
    static SEEN: Mutex<Seen> = Mutex::new(Seen { over: None, told: None });

    /// Click-through windows that still hear the pointer move (Electron's
    /// `setIgnoreMouseEvents(true, { forward: true })`): Windows sends a WS_EX_TRANSPARENT window
    /// no mouse messages, so this hook tells Rune of every move over one. By window node.
    static FORWARD: Mutex<Vec<(u32, isize)>> = Mutex::new(Vec::new());

    pub fn forward(node: u32, root: Option<isize>) {
        let mut f = FORWARD.lock().unwrap_or_else(|e| e.into_inner());
        f.retain(|(n, _)| *n != node);
        if let Some(root) = root {
            f.push((node, root));
            drop(f);
            start();
        }
    }

    fn forwarding_at(at: POINT) -> Option<isize> {
        let f = FORWARD.lock().unwrap_or_else(|e| e.into_inner());
        f.iter().map(|(_, r)| *r).find(|r| {
            let h = HWND(*r as *mut _);
            let mut rc = RECT::default();
            // SAFETY: plain queries of a window this process made; a closed one fails them.
            let live = unsafe { IsWindowVisible(h).as_bool() && GetWindowRect(h, &mut rc).is_ok() };
            live && at.x >= rc.left && at.x < rc.right && at.y >= rc.top && at.y < rc.bottom
        })
    }

    pub fn start() {
        static ONCE: Once = Once::new();
        ONCE.call_once(|| {
            std::thread::spawn(|| {
                // SAFETY: an out-of-context hook delivered to this thread's own message loop.
                unsafe {
                    let hook = SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE, None, Some(moved), 0, 0, WINEVENT_OUTOFCONTEXT);
                    if hook.is_invalid() {
                        return;
                    }
                    let mut msg = MSG::default();
                    while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                        DispatchMessageW(&msg);
                    }
                }
            });
        });
    }

    unsafe extern "system" fn moved(_: HWINEVENTHOOK, _: u32, _: HWND, object: i32, _: i32, _: u32, _: u32) {
        if object != OBJID_CURSOR.0 {
            return;
        }
        let mut at = POINT::default();
        // SAFETY: plain queries of the cursor and the window under it.
        let (over, root) = unsafe {
            if GetCursorPos(&mut at).is_err() {
                return;
            }
            let hit = WindowFromPoint(at);
            let root = GetAncestor(hit, GA_ROOT);
            let mut pid = 0;
            GetWindowThreadProcessId(root, Some(&mut pid as *mut u32));
            let ours = !root.is_invalid() && pid == std::process::id();
            (ours && hit != root, ours.then_some(root.0 as isize))
        };
        let forwarded = forwarding_at(at);
        let (over, root) = match forwarded {
            Some(r) => (true, Some(r)),
            None => (over, root),
        };
        let mut seen = SEEN.lock().unwrap_or_else(|e| e.into_inner());
        let tell = if over {
            let root = root.unwrap_or_default();
            let entered = seen.over != Some(root);
            if !entered && forwarded.is_none() && seen.told.is_some_and(|t| t.elapsed() < Duration::from_millis(50)) {
                return;
            }
            seen.over = Some(root);
            seen.told = Some(Instant::now());
            Pointer::Over { root, x: at.x, y: at.y }
        } else {
            let Some(was) = seen.over.take() else { return };
            if root == Some(was) {
                return;
            }
            Pointer::Left { root: was }
        };
        drop(seen);
        *LATEST.lock().unwrap_or_else(|e| e.into_inner()) = Some(tell);
        crate::windows::wake_all();
    }

    /// On the UI thread: hands Rune the latest pointer the hook saw over a view.
    pub fn drain() {
        let Some(p) = LATEST.lock().unwrap_or_else(|e| e.into_inner()).take() else { return };
        let root = match p {
            Pointer::Over { root, .. } | Pointer::Left { root } => root,
        };
        let windows: Vec<u32> = crate::engine::read(|e| e.windows.keys().copied().collect());
        let Some(window) = windows.into_iter().find(|w| super::hwnd_of(*w).0 as isize == root) else { return };
        let Some(h) = super::handle_of(window) else { return };
        let at = match p {
            Pointer::Over { x, y, .. } => {
                let mut pt = POINT { x, y };
                // SAFETY: `root` is this window's live handle, on its own thread.
                if !unsafe { ScreenToClient(HWND(root as *mut _), &mut pt) }.as_bool() {
                    return;
                }
                let k = h.scale().unwrap_or(1.0) as f32 * super::ui_zoom(window);
                [pt.x as f32 / k, pt.y as f32 / k]
            }
            Pointer::Left { .. } => [-100_000.0, -100_000.0],
        };
        let _ = h.inject_script(serde_json::json!([{ "type": "move", "x": at[0], "y": at[1] }]));
    }
}

/// WebKitGTK ships WebRTC off (Chromium and WKWebView have it on) and reads the setting when a
/// document is created, so it is set before the view's first load.
/// A view's top-left corner in the engine window's logical units, at UI zoom `z`: where its
/// subsurface sits.
#[cfg(target_os = "linux")]
fn native_origin(r: [f32; 4], z: f32) -> [i32; 2] { [(r[0] * z).round() as i32, (r[1] * z).round() as i32] }

/// A view's box in the engine window's logical units at UI zoom `z`: `[x, y, w, h]`, its edges
/// rounded where its subsurface and its page's window sit.
#[cfg(target_os = "linux")]
fn native_box(r: [f32; 4], z: f32) -> [i32; 4] {
    let [x, y] = native_origin(r, z);
    let w = ((r[0] + r[2]) * z).round() as i32 - x;
    let h = ((r[1] + r[3]) * z).round() as i32 - y;
    [x, y, w.max(1), h.max(1)]
}

/// Places view `native` of `window` at `r`: its subsurface moves with the engine surface's next
/// commit, which a redraw brings.
#[cfg(target_os = "linux")]
fn native_bounds(native: &crate::webhost::view::Child, window: u32, r: [f32; 4]) {
    let [x, y, w, h] = native_box(r, ui_zoom(window));
    if native.set_bounds(x, y, w, h) {
        redraw(window);
    }
}

/// The host's answer to `open_menu`.
pub fn menu_picked(v: &serde_json::Value) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "linux")]
    return remote::menu_picked(v);
    #[cfg(not(target_os = "linux"))]
    {
        let _ = v;
        Ok(serde_json::Value::Null)
    }
}

/// The app focused one of its own elements in `window` (`focus`, with no press on Rune's surface
/// to end the redirect): the view holding the window's keys gives them back.
pub fn keys_to_window(window: u32) {
    #[cfg(target_os = "linux")]
    if let Some(n) = KEYS.with(|k| k.borrow().get(&window).copied()) {
        keys_end(n);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = window;
}

/// Creates the WebView of node `n` in a hidden window, at `r` until the window shows and draws.
pub fn place_hidden(n: u32, window: u32, r: [f32; 4]) {
    if VIEWS.with(|v| v.borrow().contains_key(&n)) {
        return;
    }
    #[cfg(not(target_os = "linux"))]
    if WAITING.with(|w| w.borrow().contains_key(&n)) {
        return;
    }
    // Linux views start without the window, once any window has a Wayland display.
    #[cfg(target_os = "linux")]
    WAITING.with(|w| w.borrow_mut().remove(&n));
    place(n, window, r);
}

/// Places (creating on first use) the WebView for node `n` at its slot's drawn rect.
pub fn place(n: u32, window: u32, r: [f32; 4]) {
    let exists = VIEWS.with(|v| v.borrow().contains_key(&n));
    if !exists && UNOPENED.with(|u| u.borrow().contains_key(&n)) {
        return;
    }
    let open = handle_of(window).is_some_and(|h| h.with_raw_handle(|_| ()).is_ok());
    #[cfg(target_os = "linux")]
    let open = open || (detached(window) && any_wayland().is_some());
    if !exists && !open {
        WAITING.with(|w| w.borrow_mut().insert(n, (window, r)));
        return;
    }
    #[cfg(target_os = "windows")]
    if !exists && !win_env::ready(hwnd_of(window)) {
        WAITING.with(|w| w.borrow_mut().insert(n, (window, r)));
        return;
    }
    let props = if exists { None } else { engine::read(|e| e.tree.get(n).map(|node| (*node.props).clone())) };
    let exists = exists || props.as_ref().is_some_and(|p| claim_parked(n, window, p));
    if !exists {
        let Some(p) = props else { return };
        let t0 = std::time::Instant::now();
        match create(n, window, &p, r) {
            Ok((view, native)) => {
                let _ = view.set_bounds(rect(window, r));
                #[cfg(target_os = "linux")]
                native_bounds(&native, window, r);
                #[cfg(target_os = "macos")]
                mac::round(&view, corners(&p));
                #[cfg(target_os = "windows")]
                {
                    win_env::cool();
                    win_hover::start();
                }
                eprintln!("stella-engine metric {{\"metric\":\"webview_created\",\"ms\":{:.1},\"node\":{n}}}", t0.elapsed().as_secs_f64() * 1000.0);
                VIEWS.with(|v| {
                    v.borrow_mut().insert(n, View { view, native, window, born: n, key: p.id.clone(), baked: baked(&p), protocols: p.protocols.clone().into(), url: p.url.clone(), html: p.html.clone(), rect: r, visible: true, corners: corners(&p), covered: false, backed: false, failed: None, applied: None, zoom: 1.0, zoomed_at: (0.0, 0.0), #[cfg(target_os = "linux")] backdrop: backdrop(n) })
                });
                #[cfg(target_os = "linux")]
                remote::a11y();
                element_event(n, "ready", json!({}), None);
                #[cfg(target_os = "linux")]
                place_detached();
            }
            Err(e) => {
                eprintln!("stella-engine: webview failed: {e}");
                element_event(n, "error", json!({ "error": e }), None);
                UNOPENED.with(|u| u.borrow_mut().insert(n, (window, r)));
                redraw(window);
                return;
            }
        }
    }
    let shape = shape(n, window, r);
    let unseen = unseen(n);
    #[cfg(target_os = "linux")]
    let surface = wayland_of(window).ok().map(|(_, s)| s);
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
    let (hid, showed) = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let Some(view) = v.get_mut(&n) else { return (false, false) };
        #[cfg(not(target_os = "linux"))]
        let k = handle_of(window).and_then(|h| h.scale()).unwrap_or(1.0) as f32;
        // GTK draws a view at its own integer scale, in logical units like the engine's surface.
        #[cfg(target_os = "linux")]
        let k = view.native.scale() as f32;
        let z = ui_zoom(window);
        if view.rect != r || view.zoomed_at.1 != z {
            let _ = view.view.set_bounds(rect(window, r));
            #[cfg(target_os = "linux")]
            native_bounds(&view.native, window, r);
            view.rect = r;
        }
        // A view takes its window's surface once it has one, and shows anew there.
        #[cfg(target_os = "linux")]
        if let Some(s) = surface
            && view.native.set_parent(s)
        {
            view.visible = false;
            view.applied = None;
        }
        let hidden = r[2] < 1.0 || r[3] < 1.0 || shape.is_none() || view.covered || unseen || EARLY.with(|e| e.borrow().contains_key(&n));
        // Without a surface, nothing lays the view out or covers it: it runs, unseen.
        #[cfg(target_os = "linux")]
        let hidden = if surface.is_none() { r[2] < 1.0 || r[3] < 1.0 || unseen } else { hidden };
        // A stopped page's slot shows that it stopped, never the page.
        let hidden = hidden || view.failed.is_some();
        // A view starts marked visible; one without a surface maps here.
        #[cfg(target_os = "linux")]
        if surface.is_none() && !hidden {
            view.native.set_visible(true);
        }
        if view.zoomed_at != (k, z) {
            view.zoomed_at = (k, z);
            zoom(view, k, z);
            #[cfg(target_os = "macos")]
            mac::round(&view.view, view.corners.map(|c| c * z));
        }
        #[cfg(target_os = "linux")]
        if let Some(color) = backdrop(n)
            && view.backdrop != Some(color)
        {
            view.backdrop = Some(color);
            view.native.set_background(Some(color));
        }
        if !hidden && let Some(s) = shape {
            let key = (s, r, view.corners, k * z);
            if view.applied.as_ref() != Some(&key) {
                #[cfg(target_os = "macos")]
                mac::mask(&view.view, r, Some(&key.0), z);
                #[cfg(target_os = "windows")]
                native_shape::apply(&view.view, r, &key.0, view.corners, k * z);
                #[cfg(target_os = "linux")]
                native_shape::apply(&view.native, r, &key.0, view.corners, z, k);
                view.applied = Some(key);
            }
        }
        if view.visible == hidden {
            let _ = view.view.set_visible(!hidden);
            #[cfg(target_os = "linux")]
            view.native.set_visible(!hidden);
            view.visible = !hidden;
            return (hidden, !hidden);
        }
        (false, false)
    });
    // A subsurface shows with the engine surface's next commit.
    if showed && cfg!(target_os = "linux") {
        redraw(window);
    }
    #[cfg(target_os = "linux")]
    if hid {
        keys_end(n);
    }
}

/// Whether `n` or an ancestor is `hidden` or fully transparent (a retained tab in the
/// background), where the engine draws nothing and a page would still show.
fn unseen(n: u32) -> bool {
    engine::read(|e| {
        let mut at = n;
        while let Some(node) = e.tree.get(at) {
            if node.props.hidden || node.props.opacity == Some(0.0) {
                return true;
            }
            if node.parent == at || at == 0 {
                return false;
            }
            at = node.parent;
        }
        false
    })
}

/// What shows of a native view that can't be masked by layers: a region of device-pixel rects,
/// set as the view's window shape (Windows) or drawn as its alpha and input region (Wayland), so
/// it neither draws nor takes the pointer outside it.
#[cfg(any(target_os = "linux", target_os = "windows"))]
mod native_shape {
    /// Rows of the view's own rounded rect, of what its clips leave, of what is cut out, and of
    /// what only takes the pointer from it.
    #[cfg(target_os = "windows")]
    type Region<'a> = (&'a [[i32; 4]], &'a [[i32; 4]], &'a [[i32; 4]], &'a [[i32; 4]]);
    /// Device-pixel rows `[x, y, w, h]` covering a rect with corner radii (top-left, top-right,
    /// bottom-right, bottom-left), relative to `origin`; rows with the same span are merged.
    fn rows(r: [f32; 4], c: [f32; 4], k: f32, origin: [i32; 2]) -> Vec<[i32; 4]> {
        let (x0, y0) = ((r[0] * k).round() as i32, (r[1] * k).round() as i32);
        let (x1, y1) = (((r[0] + r[2]) * k).round() as i32, ((r[1] + r[3]) * k).round() as i32);
        let (w, h) = ((x1 - x0) as f32, (y1 - y0) as f32);
        let c = c.map(|v| (v * k).clamp(0.0, w.min(h) / 2.0));
        let inset = |rad: f32, d: f32| if d <= 0.0 || rad <= 0.0 { 0.0 } else { rad - (rad * rad - d * d).max(0.0).sqrt() };
        let mut out: Vec<[i32; 4]> = Vec::new();
        for y in y0..y1 {
            let yc = (y - y0) as f32 + 0.5;
            let left = inset(c[0], c[0] - yc).max(inset(c[3], yc - (h - c[3])));
            let right = inset(c[1], c[1] - yc).max(inset(c[2], yc - (h - c[2])));
            let (a, b) = (x0 + left.round() as i32, x1 - right.round() as i32);
            if b <= a {
                continue;
            }
            let row = [a - origin[0], y - origin[1], b - a, 1];
            match out.last_mut() {
                Some(last) if last[0] == row[0] && last[2] == row[2] && last[1] + last[3] == row[1] => last[3] += 1,
                _ => out.push(row),
            }
        }
        out
    }

    /// The view at `r` shows `shape` (window coordinates), rounded by its own `corners`.
    #[cfg(target_os = "windows")]
    pub fn apply(view: &wry::WebView, r: [f32; 4], shape: &super::Shape, corners: [f32; 4], k: f32) {
        let origin = [(r[0] * k).round() as i32, (r[1] * k).round() as i32];
        let whole = shape.cuts.is_empty() && shape.hits.is_empty() && super::contains(shape.vis, r) && corners.iter().chain(&shape.round).all(|c| *c <= 0.0);
        if whole {
            platform::set(view, None);
            return;
        }
        let own = rows(r, corners, k, origin);
        let vis = rows(shape.vis, shape.round, k, origin);
        let cuts: Vec<[i32; 4]> = shape.cuts.iter().flat_map(|(c, radii)| rows(*c, *radii, k, origin)).collect();
        let hits: Vec<[i32; 4]> = shape.hits.iter().flat_map(|(c, radii)| rows(*c, *radii, k, origin)).collect();
        platform::set(view, Some((&own, &vis, &cuts, &hits)));
    }

    /// The view at `r` shows `shape` (window coordinates), rounded by its own `corners`: drawn
    /// at GTK's scale `gs` (device pixels a logical unit), its input region in logical units, at
    /// the window's UI zoom `z`.
    #[cfg(target_os = "linux")]
    pub fn apply(native: &crate::webhost::view::Child, r: [f32; 4], shape: &super::Shape, corners: [f32; 4], z: f32, gs: f32) {
        let whole = shape.cuts.is_empty() && shape.hits.is_empty() && super::contains(shape.vis, r) && corners.iter().chain(&shape.round).all(|c| *c <= 0.0);
        if whole {
            native.set_mask(None, None);
            return;
        }
        let at = super::native_origin(r, z);
        let region = |k: f32, pass: bool| {
            let origin = [at[0] * k as i32, at[1] * k as i32];
            let make = |rows: Vec<[i32; 4]>| {
                let region = gtk::cairo::Region::create();
                for q in rows {
                    let _ = region.union_rectangle(&gtk::cairo::RectangleInt::new(q[0], q[1], q[2], q[3]));
                }
                region
            };
            let shows = make(rows(r, corners, k * z, origin));
            let _ = shows.intersect(&make(rows(shape.vis, shape.round, k * z, origin)));
            for (c, radii) in &shape.cuts {
                let _ = shows.subtract(&make(rows(*c, *radii, k * z, origin)));
            }
            if pass {
                for (c, radii) in &shape.hits {
                    let _ = shows.subtract(&make(rows(*c, *radii, k * z, origin)));
                }
            }
            (0..shows.num_rectangles()).map(|i| shows.rectangle(i)).map(|q| [q.x(), q.y(), q.width(), q.height()]).collect::<Vec<_>>()
        };
        native.set_mask(Some((region(gs, false), f64::from(gs))), Some(region(1.0, true)));
    }

    #[cfg(target_os = "windows")]
    mod platform {
        use windows::Win32::Graphics::Gdi::{CombineRgn, CreateRectRgn, DeleteObject, HRGN, RGN_AND, RGN_DIFF, RGN_OR, SetWindowRgn};
        use wry::WebViewExtWindows;

        fn region(rects: &[[i32; 4]]) -> HRGN {
            // SAFETY: plain GDI region calls on regions made here.
            unsafe {
                let out = CreateRectRgn(0, 0, 0, 0);
                for q in rects {
                    let one = CreateRectRgn(q[0], q[1], q[0] + q[2], q[1] + q[3]);
                    CombineRgn(Some(out), Some(out), Some(one), RGN_OR);
                    let _ = DeleteObject(one.into());
                }
                out
            }
        }

        /// Sets the window region of wry's WebView2 container: Windows clips the container and
        /// its child windows (the browser's) to it, in drawing and hit testing. A window region
        /// can't take the pointer without hiding what it covers, so input-only boxes stay the
        /// page's: its input belongs to the browser's own child windows, in another process.
        pub fn set(view: &wry::WebView, rows: Option<super::Region<'_>>) {
            let hwnd = view.hwnd();
            // SAFETY: `hwnd` is wry's live container; the system owns a region once it is set.
            unsafe {
                match rows {
                    None => {
                        SetWindowRgn(hwnd, None, true);
                    }
                    Some((own, vis, cuts, _)) => {
                        let (a, b, c) = (region(own), region(vis), region(cuts));
                        CombineRgn(Some(a), Some(a), Some(b), RGN_AND);
                        CombineRgn(Some(a), Some(a), Some(c), RGN_DIFF);
                        let _ = DeleteObject(b.into());
                        let _ = DeleteObject(c.into());
                        SetWindowRgn(hwnd, Some(a), true);
                    }
                }
            }
        }
    }
}

/// Applies the view's page zoom at window scale `k` and the window's UI zoom `z`: a CSS pixel is
/// one engine point, which the UI zoom enlarges as Electron's page zoom does its iframes.
fn zoom(view: &View, k: f32, z: f32) {
    let _ = k;
    let _ = view.view.zoom(f64::from(z) * view.zoom);
}

/// The webview's corner radii (top-left, top-right, bottom-right, bottom-left).
fn corners(p: &Props) -> [f32; 4] {
    p.corners.unwrap_or([p.radius.unwrap_or(0.0); 4])
}

/// A shown webview's pixels at its placed rect, for drawing into a captured frame: only inside
/// `clip` and outside `cuts`, as on screen.
pub struct Shot {
    pub rect: [f32; 4],
    pub corners: [f32; 4],
    pub clip: Option<[f32; 4]>,
    /// The corner radii a rounded clip gives `clip`.
    pub clip_round: [f32; 4],
    pub cuts: Vec<([f32; 4], [f32; 4])>,
    pub image: image::RgbaImage,
}

/// Snapshots still to come, those taken, and who hears them all.
type Gathering = (usize, Vec<Shot>, Option<Box<dyn FnOnce(Vec<Shot>) + Send>>);

type SnapDone = std::rc::Rc<RefCell<Option<Box<dyn FnOnce(Option<image::RgbaImage>)>>>>;

/// How long a page may take to hand over its pixels. A page that is frozen (its web process
/// suspended or stuck, not crashed) never answers WebKit's or WebView2's capture; past this, the
/// snapshot is answered with none, so a cover hides the page, a backed view can be backed again
/// and a captured frame goes out without it.
const SNAP_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

thread_local! {
    /// Snapshots not yet answered, with when each gives up.
    static SNAPS: RefCell<Vec<(std::time::Instant, SnapDone)>> = const { RefCell::new(Vec::new()) };
}

/// Takes the page's current pixels, at the view's size in device pixels or larger. `done` hears
/// once: the pixels, or none if the page didn't answer within `SNAP_WAIT` (a late answer is
/// dropped).
fn snap(view: &Wv, done: impl FnOnce(Option<image::RgbaImage>) + 'static) {
    let slot: SnapDone = std::rc::Rc::new(RefCell::new(Some(Box::new(done))));
    SNAPS.with(|s| s.borrow_mut().push((std::time::Instant::now() + SNAP_WAIT, slot.clone())));
    let done = move |image: Option<image::RgbaImage>| {
        let done = slot.borrow_mut().take();
        if let Some(done) = done {
            done(image);
        }
    };
    #[cfg(target_os = "macos")]
    mac::snapshot(view, done);
    #[cfg(target_os = "linux")]
    view.snapshot(done);
    #[cfg(target_os = "windows")]
    win_snap::snapshot(view, done);
}

/// Answers, with none, the snapshots whose page didn't answer in time; forgets answered ones.
fn expire_snaps() {
    let now = std::time::Instant::now();
    let late: Vec<SnapDone> = SNAPS.with(|s| {
        let mut s = s.borrow_mut();
        let mut late = Vec::new();
        s.retain(|(until, slot)| {
            let open = slot.borrow().is_some();
            if open && *until <= now {
                late.push(slot.clone());
            }
            open && *until > now
        });
        late
    });
    for slot in late {
        let done = slot.borrow_mut().take();
        if let Some(done) = done {
            done(None);
        }
    }
}

/// Snapshots every shown webview of `window` and hands them to `done` once all have answered.
pub fn snapshots(window: u32, done: Box<dyn FnOnce(Vec<Shot>) + Send>) {
    let targets: Vec<(u32, [f32; 4], Option<Shape>)> = VIEWS.with(|v| {
        v.borrow().iter().filter(|(_, x)| x.window == window && x.visible).map(|(n, x)| (*n, x.rect, x.applied.as_ref().map(|a| a.0.clone()))).collect()
    });
    if targets.is_empty() {
        done(Vec::new());
        return;
    }
    let pending = std::rc::Rc::new(RefCell::new((targets.len(), Vec::new(), Some(done))));
    let answer = |pending: &std::rc::Rc<RefCell<Gathering>>, shot: Option<Shot>| {
        let mut p = pending.borrow_mut();
        p.0 -= 1;
        p.1.extend(shot);
        if p.0 == 0
            && let Some(done) = p.2.take()
        {
            done(std::mem::take(&mut p.1));
        }
    };
    // Captured frames are in window points.
    let z = ui_zoom(window);
    let at = |q: [f32; 4]| q.map(|v| v * z);
    for (n, rect, shape) in targets {
        let c = engine::read(|e| e.tree.get(n).map(|node| corners(&node.props)).unwrap_or_default()).map(|v| v * z);
        let (clip, clip_round, cuts) = match shape {
            Some(s) => (Some(at(s.vis)), at(s.round), s.cuts.iter().map(|(q, k)| (at(*q), at(*k))).collect()),
            None => (None, [0.0; 4], Vec::new()),
        };
        let rect = at(rect);
        let pending = pending.clone();
        let sent = with_view(n, |view| {
            let pending = pending.clone();
            snap(&view.view, move |image| answer(&pending, image.map(|image| Shot { rect, corners: c, clip, clip_round, cuts, image })));
        });
        if sent.is_err() {
            answer(&pending, None);
        }
    }
}

/// WebView2's capture of the page as a PNG, decoded on a worker. Its answer, or a capture that
/// couldn't start, reaches `done` from the window's next poll: never inside the caller, which
/// holds the views (`cover` places the view from `done`).
#[cfg(target_os = "windows")]
mod win_snap {
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::rc::Rc;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering};
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};
    use wry::WebViewExtWindows;

    type Done = Box<dyn FnOnce(Option<image::RgbaImage>)>;

    thread_local! {
        static WAITING: RefCell<HashMap<u64, Done>> = RefCell::new(HashMap::new());
    }
    static READY: Mutex<Vec<(u64, Option<image::RgbaImage>)>> = Mutex::new(Vec::new());
    static NEXT: AtomicU64 = AtomicU64::new(1);

    fn ready(id: u64, image: Option<image::RgbaImage>) {
        READY.lock().unwrap_or_else(|e| e.into_inner()).push((id, image));
        crate::windows::wake_all();
    }

    pub fn snapshot(view: &wry::WebView, done: impl FnOnce(Option<image::RgbaImage>) + 'static) {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        WAITING.with(|w| w.borrow_mut().insert(id, Box::new(done)));
        let answered = Rc::new(Cell::new(false));
        let started = {
            let answered = answered.clone();
            // SAFETY: on the UI thread with wry's live controller; the stream is kept by the
            // completion, which reads it back.
            unsafe {
                view.controller().CoreWebView2().and_then(|web| {
                    let stream: IStream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
                    let png = stream.clone();
                    let handler = CapturePreviewCompletedHandler::create(Box::new(move |status| {
                        answered.set(true);
                        let bytes = status.ok().and_then(|_| read(&png));
                        let spawned = std::thread::Builder::new()
                            .name("stella-snapshot".into())
                            .spawn(move || ready(id, bytes.and_then(|b| image::load_from_memory_with_format(&b, image::ImageFormat::Png).ok()).map(|i| i.to_rgba8())));
                        if spawned.is_err() {
                            ready(id, None);
                        }
                        Ok(())
                    }));
                    web.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler)
                })
            }
        };
        if started.is_err() && !answered.get() {
            ready(id, None);
        }
    }

    fn read(stream: &IStream) -> Option<Vec<u8>> {
        // SAFETY: reading back the memory stream the capture wrote, on its own thread.
        unsafe {
            stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
            let mut bytes = Vec::new();
            let mut buf = vec![0u8; 1 << 16];
            loop {
                let mut got = 0u32;
                stream.Read(buf.as_mut_ptr().cast(), buf.len() as u32, Some(&mut got as *mut u32)).ok().ok()?;
                if got == 0 {
                    break;
                }
                bytes.extend_from_slice(&buf[..got as usize]);
            }
            Some(bytes)
        }
    }

    /// On the UI thread, from the window's poll.
    pub fn answer() {
        let ready = std::mem::take(&mut *READY.lock().unwrap_or_else(|e| e.into_inner()));
        for (id, image) in ready {
            if let Some(done) = WAITING.with(|w| w.borrow_mut().remove(&id)) {
                done(image);
            }
        }
    }
}

/// A click-through window `node` hears the pointer move over it while `on`.
#[cfg(target_os = "windows")]
pub fn forward_pointer(node: u32, on: bool) {
    let root = on.then(|| hwnd_of(node).0 as isize).filter(|r| *r != 0);
    win_hover::forward(node, root);
}

/// What other threads left for the UI thread: snapshots and the pointer over a view.
#[cfg(target_os = "windows")]
pub fn tick() {
    win_snap::answer();
    win_hover::drain();
}

#[cfg(target_os = "macos")]
mod mac {
    use std::cell::{Cell, RefCell};
    use std::sync::OnceLock;

    use objc2::runtime::{AnyObject, Imp, Sel};
    use objc2::sel;
    use objc2_web_kit::WKNavigationAction;

    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};

    use block2::RcBlock;
    use dispatch2::DispatchQueue;
    use objc2_app_kit::NSImage;
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_core_graphics::{CGBitmapContextCreate, CGColorSpace, CGContext, CGImage, CGImageAlphaInfo, CGImageByteOrderInfo, CGMutablePath, kCGColorSpaceSRGB};
    use objc2_foundation::NSError;
    use objc2_quartz_core::{CACornerMask, CAShapeLayer, CATransaction, kCAFillRuleEvenOdd};
    use wry::WebViewExtMacOS;

    thread_local! {
        static DECIDING: Cell<Option<bool>> = const { Cell::new(None) };
    }

    type Decide = unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject, *mut WKNavigationAction, *mut AnyObject);
    static WRY_DECIDE: OnceLock<Decide> = OnceLock::new();

    /// Whether the navigation whose policy is being decided targets a main frame, while wry's
    /// navigation handler runs inside that decision.
    pub fn deciding_main_frame() -> Option<bool> {
        DECIDING.get()
    }

    unsafe extern "C-unwind" fn decide(this: &AnyObject, sel: Sel, web: *mut AnyObject, action: *mut WKNavigationAction, handler: *mut AnyObject) {
        // SAFETY: WebKit passes a valid action (or null) for the call's duration.
        let main = unsafe { action.as_ref() }.map(|a| unsafe { a.targetFrame() }.is_some_and(|f| unsafe { f.isMainFrame() }));
        let outer = DECIDING.replace(main);
        if let Some(wry_decide) = WRY_DECIDE.get() {
            // SAFETY: the original implementation of this selector, called with its own arguments.
            unsafe { wry_decide(this, sel, web, action, handler) };
        }
        DECIDING.set(outer);
    }

    /// wry's navigation handler is given only the URL, so its delegate's policy method is wrapped
    /// once (all wry views share the delegate class) to expose the action's target frame.
    /// The pid of the view's web content process (WebKit's `_webProcessIdentifier`, private but
    /// long stable), for tests; none if this WebKit lacks it or the process is gone.
    pub fn page_pid(view: &wry::WebView) -> Option<i32> {
        let wk = view.webview();
        let object: &AnyObject = wk.as_ref();
        // SAFETY: a getter taking nothing and returning pid_t, asked only where WebKit has it.
        unsafe {
            let has: bool = objc2::msg_send![object, respondsToSelector: objc2::sel!(_webProcessIdentifier)];
            if !has {
                return None;
            }
            let pid: i32 = objc2::msg_send![object, _webProcessIdentifier];
            (pid > 0).then_some(pid)
        }
    }

    pub fn track_main_frame(view: &wry::WebView) {
        if WRY_DECIDE.get().is_some() {
            return;
        }
        // SAFETY: called on the main thread with a live WKWebView.
        let Some(delegate) = (unsafe { view.webview().navigationDelegate() }) else { return };
        let object: &AnyObject = delegate.as_ref();
        let Some(method) = object.class().instance_method(sel!(webView:decidePolicyForNavigationAction:decisionHandler:)) else { return };
        // SAFETY: `decide` has the selector's exact signature and forwards to the replaced IMP,
        // which is stored before any decision can run on this (the main) thread.
        unsafe {
            let wrapped: Imp = std::mem::transmute::<Decide, Imp>(decide);
            let original = method.set_implementation(wrapped);
            let _ = WRY_DECIDE.set(std::mem::transmute::<Imp, Decide>(original));
        }
    }

    type Done = Box<dyn FnOnce(Option<image::RgbaImage>)>;

    thread_local! {
        static WAITING: RefCell<HashMap<u64, Done>> = RefCell::new(HashMap::new());
    }
    static NEXT: AtomicU64 = AtomicU64::new(1);

    struct Image(objc2::rc::Retained<CGImage>);
    // SAFETY: a CGImage is immutable, and Quartz allows reading one from any thread.
    unsafe impl Send for Image {}

    /// The page's pixels as `done` gets them on the main thread; the decode runs on a worker, so
    /// a recording's snapshot every frame leaves the main thread to WebKit and the host.
    pub fn snapshot(view: &wry::WebView, done: impl FnOnce(Option<image::RgbaImage>) + 'static) {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        WAITING.with(|w| w.borrow_mut().insert(id, Box::new(done)));
        let block = RcBlock::new(move |img: *mut NSImage, _err: *mut NSError| {
            // SAFETY: WebKit passes a valid NSImage or null for the call's duration; a null rect
            // asks for the image's own size.
            let cg = unsafe { img.as_ref() }.and_then(|i| unsafe { i.CGImageForProposedRect_context_hints(std::ptr::null_mut(), None, None) }).map(Image);
            let spawned = std::thread::Builder::new().name("stella-snapshot".into()).spawn(move || {
                let decoded = cg.and_then(|c| decode(&c.0));
                DispatchQueue::main().exec_async(move || {
                    if let Some(done) = WAITING.with(|w| w.borrow_mut().remove(&id)) {
                        done(decoded);
                    }
                });
            });
            if spawned.is_err()
                && let Some(done) = WAITING.with(|w| w.borrow_mut().remove(&id))
            {
                done(None);
            }
        });
        // SAFETY: called on the main thread; a nil configuration snapshots the visible bounds.
        unsafe { view.webview().takeSnapshotWithConfiguration_completionHandler(None, &block) };
    }

    fn decode(cg: &CGImage) -> Option<image::RgbaImage> {
        let (w, h) = (CGImage::width(Some(cg)), CGImage::height(Some(cg)));
        if w == 0 || h == 0 {
            return None;
        }
        let mut px = vec![0u8; w * h * 4];
        // SAFETY: a static CoreGraphics constant.
        let space = CGColorSpace::with_name(Some(unsafe { kCGColorSpaceSRGB }))?;
        let info = CGImageAlphaInfo::PremultipliedLast.0 | CGImageByteOrderInfo::Order32Big.0;
        // SAFETY: `px` holds `h` rows of `w * 4` bytes and outlives the context.
        let ctx = unsafe { CGBitmapContextCreate(px.as_mut_ptr().cast(), w, h, 8, w * 4, Some(&space), info) }?;
        CGContext::draw_image(Some(&ctx), CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(w as f64, h as f64)), Some(cg));
        drop(ctx);
        for p in px.as_chunks_mut::<4>().0 {
            let a = u16::from(p[3]);
            if a > 0 && a < 255 {
                for c in &mut p[..3] {
                    *c = ((u16::from(*c) * 255 + a / 2) / a).min(255) as u8;
                }
            }
        }
        image::RgbaImage::from_raw(w as u32, h as u32, px)
    }

    thread_local! {
        /// What each masked WKWebView shows, in its own top-left coordinates, by view pointer.
        static HOLES: RefCell<HashMap<usize, super::Shape>> = RefCell::new(HashMap::new());
    }

    type HitTest = unsafe extern "C-unwind" fn(&AnyObject, Sel, CGPoint) -> *mut AnyObject;
    static SUPER_HIT: OnceLock<HitTest> = OnceLock::new();

    /// The masked parts of a WKWebView pass the pointer to the engine's view under it.
    unsafe extern "C-unwind" fn hit_test(this: &AnyObject, sel: Sel, point: CGPoint) -> *mut AnyObject {
        let key = this as *const AnyObject as usize;
        let shape = HOLES.try_with(|h| h.borrow().get(&key).cloned()).ok().flatten();
        if let Some(shape) = shape {
            // SAFETY: AppKit calls `hitTest:` on the main thread with the receiver alive.
            let local: CGPoint = unsafe {
                let parent: *mut AnyObject = objc2::msg_send![this, superview];
                objc2::msg_send![this, convertPoint: point, fromView: parent]
            };
            // SAFETY: as above.
            let (bounds, flipped): (CGRect, bool) = unsafe { (objc2::msg_send![this, bounds], objc2::msg_send![this, isFlipped]) };
            let x = (local.x - bounds.origin.x) as f32;
            let y = if flipped { local.y - bounds.origin.y } else { bounds.origin.y + bounds.size.height - local.y } as f32;
            if x >= 0.0 && y >= 0.0 && x < bounds.size.width as f32 && y < bounds.size.height as f32 && !super::shows(&shape, x, y) {
                return std::ptr::null_mut();
            }
        }
        match SUPER_HIT.get() {
            // SAFETY: the inherited `hitTest:` implementation, with its own arguments.
            Some(f) => unsafe { f(this, sel, point) },
            None => std::ptr::null_mut(),
        }
    }

    /// wry's WKWebView class inherits `hitTest:`; it gets one that asks the mask first.
    fn install_hit_test(wk: &AnyObject) {
        static DONE: OnceLock<bool> = OnceLock::new();
        DONE.get_or_init(|| {
            let class = wk.class();
            let Some(parent) = class.superclass() else { return false };
            let (Some(own), Some(inherited)) = (class.instance_method(sel!(hitTest:)), parent.instance_method(sel!(hitTest:))) else { return false };
            if !std::ptr::eq(own, inherited) {
                return false;
            }
            // SAFETY: `hit_test` has `hitTest:`'s exact signature; the inherited IMP is stored
            // before the method is added, both on the main thread.
            unsafe {
                let _ = SUPER_HIT.set(std::mem::transmute::<Imp, HitTest>(inherited.implementation()));
                let imp: Imp = std::mem::transmute::<HitTest, Imp>(hit_test);
                objc2::ffi::class_addMethod(class as *const _ as *mut _, sel!(hitTest:), imp, c"@@:{CGPoint=dd}".as_ptr()).as_bool()
            }
        });
    }

    /// Shows only `shape` of the WKWebView placed at `r` (all of it with `None`), and lets the
    /// pointer through where it doesn't show.
    pub fn mask(view: &wry::WebView, r: [f32; 4], shape: Option<&super::Shape>, z: f32) {
        let wk = view.webview();
        let key = objc2::rc::Retained::as_ptr(&wk) as usize;
        let at = |q: [f32; 4]| [(q[0] - r[0]) * z, (q[1] - r[1]) * z, q[2] * z, q[3] * z];
        let local = shape.map(|s| super::Shape {
            vis: at(s.vis),
            round: s.round.map(|c| c * z),
            cuts: s.cuts.iter().map(|(c, k)| (at(*c), k.map(|v| v * z))).collect(),
            hits: s.hits.iter().map(|(c, k)| (at(*c), k.map(|v| v * z))).collect(),
        });
        let whole = local.as_ref().is_none_or(|s| s.cuts.is_empty() && s.hits.is_empty() && s.round.iter().all(|c| *c <= 0.0) && s.vis[0] <= 0.5 && s.vis[1] <= 0.5 && s.vis[2] >= r[2] * z - 0.5 && s.vis[3] >= r[3] * z - 0.5);
        wk.setWantsLayer(true);
        let Some(layer) = wk.layer() else { return };
        CATransaction::begin();
        CATransaction::setDisableActions(true);
        match local.filter(|_| !whole) {
            None => {
                HOLES.with(|h| h.borrow_mut().remove(&key));
                // SAFETY: main thread; clearing the layer's mask.
                unsafe { layer.setMask(None) };
            }
            Some(s) => {
                install_hit_test(wk.as_ref());
                let bounds = layer.bounds();
                let top_down = layer.contentsAreFlipped();
                let h = bounds.size.height;
                let to_layer = |q: [f32; 4]| {
                    let y = if top_down { f64::from(q[1]) } else { h - f64::from(q[1]) - f64::from(q[3]) };
                    CGRect::new(CGPoint::new(bounds.origin.x + f64::from(q[0]), bounds.origin.y + y), CGSize::new(f64::from(q[2]), f64::from(q[3])))
                };
                let path = CGMutablePath::new();
                let flip = |radii: [f32; 4]| if top_down { radii } else { [radii[3], radii[2], radii[1], radii[0]] };
                rounded(&path, to_layer(s.vis), flip(s.round));
                for (c, radii) in &s.cuts {
                    rounded(&path, to_layer(*c), flip(*radii));
                }
                let shaped = layer.mask().and_then(|m| m.downcast::<CAShapeLayer>().ok());
                let m = shaped.unwrap_or_else(|| {
                    let m = CAShapeLayer::new();
                    // SAFETY: a static CoreAnimation constant.
                    m.setFillRule(unsafe { kCAFillRuleEvenOdd });
                    // SAFETY: main thread; `m` is a fresh layer nothing else holds.
                    unsafe { layer.setMask(Some(&m)) };
                    m
                });
                m.setFrame(bounds);
                m.setPath(Some(&path));
                HOLES.with(|h| h.borrow_mut().insert(key, s));
            }
        }
        CATransaction::commit();
    }

    /// Adds a rect with per-corner radii, listed from the corner at its lowest x and y going
    /// round through increasing x.
    fn rounded(path: &CGMutablePath, r: CGRect, radii: [f32; 4]) {
        let (x0, y0) = (r.origin.x, r.origin.y);
        let (x1, y1) = (x0 + r.size.width, y0 + r.size.height);
        let cap = (r.size.width.min(r.size.height) / 2.0).max(0.0);
        let [a, b, c, d] = radii.map(|v| f64::from(v).clamp(0.0, cap));
        // SAFETY: `path` is a live mutable path; no transform.
        unsafe {
            CGMutablePath::move_to_point(Some(path), std::ptr::null(), x0 + a, y0);
            CGMutablePath::add_arc_to_point(Some(path), std::ptr::null(), x1, y0, x1, y0 + b, b);
            CGMutablePath::add_arc_to_point(Some(path), std::ptr::null(), x1, y1, x1 - c, y1, c);
            CGMutablePath::add_arc_to_point(Some(path), std::ptr::null(), x0, y1, x0, y1 - d, d);
            CGMutablePath::add_arc_to_point(Some(path), std::ptr::null(), x0, y0, x0 + a, y0, a);
        }
        CGMutablePath::close_subpath(Some(path));
    }

    /// Forgets a closing view's mask.
    pub fn unmask(view: &wry::WebView) {
        let key = objc2::rc::Retained::as_ptr(&view.webview()) as usize;
        HOLES.with(|h| h.borrow_mut().remove(&key));
    }

    /// Rounds the WKWebView's own layer, which clips the page drawn in its sublayers.
    pub fn round(view: &wry::WebView, c: [f32; 4]) {
        let wk = view.webview();
        let r = c.iter().copied().fold(0.0f32, f32::max);
        if r <= 0.0 && wk.layer().is_none() {
            return;
        }
        wk.setWantsLayer(true);
        let Some(layer) = wk.layer() else { return };
        let (tl, tr, bl, br) = if layer.contentsAreFlipped() {
            (CACornerMask::LayerMinXMinYCorner, CACornerMask::LayerMaxXMinYCorner, CACornerMask::LayerMinXMaxYCorner, CACornerMask::LayerMaxXMaxYCorner)
        } else {
            (CACornerMask::LayerMinXMaxYCorner, CACornerMask::LayerMaxXMaxYCorner, CACornerMask::LayerMinXMinYCorner, CACornerMask::LayerMaxXMinYCorner)
        };
        let mut mask = CACornerMask::empty();
        for (radius, corner) in [(c[0], tl), (c[1], tr), (c[2], br), (c[3], bl)] {
            if radius > 0.0 {
                mask |= corner;
            }
        }
        layer.setCornerRadius(f64::from(r));
        layer.setMaskedCorners(mask);
        layer.setMasksToBounds(r > 0.0);
    }
}

/// A transparent view's page background on Linux: what the engine draws under it (its own and its
/// ancestors' fills down to the first opaque one, over Electron's default white): a WebKitGTK
/// view made transparent redraws only its last damage on a full repaint, leaving the rest black.
#[cfg(target_os = "linux")]
fn backdrop(n: u32) -> Option<[u8; 4]> {
    engine::read(|e| {
        if !e.tree.get(n)?.props.transparent {
            return None;
        }
        let mut layers = Vec::new();
        let mut at = n;
        while let Some(node) = e.tree.get(at) {
            if let Some(c) = node.props.fill.as_ref().map(|c| c.0).filter(|c| c.a > 0.0) {
                layers.push(c);
                if c.a >= 1.0 {
                    break;
                }
            }
            if at == 0 || node.parent == at {
                break;
            }
            at = node.parent;
        }
        let rgb = layers.iter().rev().fold([1.0f32; 3], |under, c| [0, 1, 2].map(|i| [c.r, c.g, c.b][i] * c.a + under[i] * (1.0 - c.a)));
        Some([rgb[0], rgb[1], rgb[2], 1.0].map(|v| (rune::color::srgb_encode(v).clamp(0.0, 1.0) * 255.0).round() as u8))
    })
}

/// Follows prop changes (url, html, corners) of live views.
pub fn sync(n: u32, p: &Props) {
    VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let Some(view) = v.get_mut(&n) else { return };
        // A stopped page loads what its element names when it is reloaded (`revive`).
        if view.failed.is_some() {
            return;
        }
        #[cfg(target_os = "macos")]
        if corners(p) != view.corners {
            view.corners = corners(p);
            mac::round(&view.view, view.corners.map(|c| c * ui_zoom(view.window)));
        }
        if p.url.is_some() && p.url != view.url {
            if let Some(u) = &p.url {
                let _ = view.view.load_url(&scheme_url::to_view(&view.protocols, u));
            }
            view.url = p.url.clone();
        } else if p.url.is_none() && p.html.is_some() && p.html != view.html {
            if let Some(h) = &p.html {
                let _ = view.view.load_html(h);
            }
            view.html = p.html.clone();
        }
    });
}

pub fn active() -> bool {
    VIEWS.with(|v| !v.borrow().is_empty())
        || WAITING.with(|w| !w.borrow().is_empty())
        || PARKED.with(|p| !p.borrow().is_empty())
        || SNAPS.with(|s| !s.borrow().is_empty())
        || TEARDOWN.with(|t| t.get().is_some_and(|until| std::time::Instant::now() < until))
}

/// How soon the loop must tick again without a frame of its own: a view waiting for its window's
/// native handle retries on it, parked views expire on it, and an unanswered snapshot gives up
/// on it. (Linux pages run in the web host,
/// whose messages wake the windows themselves.)
pub fn tick_every() -> Option<std::time::Duration> {
    const SHOWN: std::time::Duration = std::time::Duration::from_millis(8);
    if WAITING.with(|w| !w.borrow().is_empty()) || PARKED.with(|p| !p.borrow().is_empty()) {
        return Some(SHOWN);
    }
    // A snapshot that may still go unanswered wakes the loop when it gives up.
    SNAPS.with(|s| s.borrow().iter().filter(|(_, slot)| slot.borrow().is_some()).map(|(until, _)| *until).min()).map(|until| until.saturating_duration_since(std::time::Instant::now()))
}

/// Creates the views whose window had no native handle yet when they were first placed (a
/// launch window's handle arrives with its first frame on macOS), and closes parked views that
/// waited too long.
pub fn retry_waiting() {
    expire_parked();
    expire_snaps();
    let waiting: Vec<(u32, (u32, [f32; 4]))> = WAITING.with(|w| w.borrow_mut().drain().collect());
    for (n, (window, r)) in waiting {
        if engine::read(|e| e.tree.get(n).is_some()) {
            place(n, window, r);
        }
    }
}

/// How long a view of a remounted window waits for its `<webview>` to mount again (one that waits
/// on an async source, like a registered canvas URL).
const PARK_FOR: std::time::Duration = std::time::Duration::from_secs(3);

thread_local! {
    static TEARDOWN: std::cell::Cell<Option<std::time::Instant>> = const { std::cell::Cell::new(None) };
    /// Views of remounted windows that no remounted `<webview>` has claimed yet, hidden, with when
    /// they were parked.
    static PARKED: RefCell<Vec<(std::time::Instant, View)>> = const { RefCell::new(Vec::new()) };
}

/// Whether the remounted element with props `p` takes over `view`: the same `id` (without ids,
/// the same page) and the same creation-time props.
fn same_page(view: &View, p: &Props) -> bool {
    baked(p) == view.baked
        && match &view.key {
            Some(k) => p.id.as_ref() == Some(k),
            None => p.id.is_none() && p.url == view.url && p.html == view.html,
        }
}

/// A window remounted onto its native window (`windows::windows_changed`) keeps its pages: each
/// view of `old` moves to the remounted `window`'s `<webview>` that is the same page (`same_page`),
/// now or when that element first lays out within `PARK_FOR`; the rest close then.
pub fn take_over(old: u32, window: u32) {
    UNOPENED.with(|u| u.borrow_mut().retain(|_, (w, _)| *w != old));
    let mut views: Vec<(u32, View)> = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let ids: Vec<u32> = v.iter().filter(|(_, x)| x.window == old).map(|(n, _)| *n).collect();
        ids.into_iter().filter_map(|n| v.remove(&n).map(|x| (n, x))).collect()
    });
    if views.is_empty() {
        return;
    }
    views.sort_by_key(|v| v.0);
    let mut fresh: Vec<(u32, Props)> = engine::read(|e| {
        e.tree
            .nodes
            .iter()
            .filter(|(id, n)| n.kind == crate::props::Kind::Webview && e.tree.window_of(**id) == Some(window))
            .map(|(id, n)| (*id, (*n.props).clone()))
            .collect()
    });
    fresh.retain(|(id, _)| VIEWS.with(|v| !v.borrow().contains_key(id)));
    fresh.sort_by_key(|f| f.0);
    let now = std::time::Instant::now();
    for (n, mut view) in views {
        view.window = window;
        view.applied = None;
        #[cfg(target_os = "linux")]
        {
            keys_end(n);
            if view.visible {
                let _ = view.view.set_visible(false);
                view.native.set_visible(false);
                view.visible = false;
            }
            if let Ok((_, s)) = wayland_of(window) {
                view.native.set_parent(s);
            }
        }
        match fresh.iter().position(|(_, p)| same_page(&view, p)) {
            Some(i) => {
                let to = fresh.remove(i).0;
                if let Some(pixels) = COVERS.with(|c| c.borrow_mut().remove(&n)) {
                    COVERS.with(|c| c.borrow_mut().insert(to, pixels));
                }
                #[cfg(target_os = "linux")]
                crate::webview_input::rekey(n, to);
                adopt(to, view);
            }
            None => {
                COVERS.with(|c| c.borrow_mut().remove(&n));
                #[cfg(target_os = "linux")]
                crate::webview_input::forget(n);
                if view.visible {
                    let _ = view.view.set_visible(false);
                    #[cfg(target_os = "linux")]
                    view.native.set_visible(false);
                    view.visible = false;
                }
                PARKED.with(|p| p.borrow_mut().push((now, view)));
            }
        }
    }
}

/// Node `to` holds `view` from now on and hears the page's state again (`ready`, its title, a
/// finished load marked `kept`).
fn adopt(to: u32, view: View) {
    let born = view.born;
    VIEWS.with(|v| v.borrow_mut().insert(to, view));
    let (title, loaded) = pages(|p| {
        let page = p.entry(born).or_insert_with(Page::default);
        page.node = to;
        (page.title.clone(), page.loaded.clone())
    });
    element_event(to, "ready", json!({}), None);
    if let Some(title) = title {
        element_event(to, "title", json!({ "title": title }), None);
    }
    if let Some(url) = loaded {
        element_event(to, "load", json!({ "phase": "finished", "url": url, "kept": true }), None);
    }
}

/// A parked view that `n` (in `window`, props `p`) is the same page as, now held by `n`.
fn claim_parked(n: u32, window: u32, p: &Props) -> bool {
    let view = PARKED.with(|parked| {
        let mut parked = parked.borrow_mut();
        let i = parked.iter().position(|(_, v)| v.window == window && same_page(v, p))?;
        Some(parked.remove(i).1)
    });
    view.map(|v| adopt(n, v)).is_some()
}

/// Closes parked views nothing claimed in time.
fn expire_parked() {
    let gone: Vec<View> = PARKED.with(|parked| {
        let mut parked = parked.borrow_mut();
        let (old, keep): (Vec<_>, Vec<_>) = parked.drain(..).partition(|(at, _)| at.elapsed() >= PARK_FOR);
        *parked = keep;
        old.into_iter().map(|(_, v)| v).collect()
    });
    destroy(gone);
}

/// Drops the WebView (and its web process) of a removed node.
pub fn close(n: u32) {
    EARLY.with(|e| e.borrow_mut().remove(&n));
    UNOPENED.with(|u| u.borrow_mut().remove(&n));
    DRAWN.with(|d| d.borrow_mut().remove(&n));
    #[cfg(target_os = "linux")]
    keys_end(n);
    let gone = VIEWS.with(|v| v.borrow_mut().remove(&n));
    #[cfg(target_os = "linux")]
    crate::webview_input::forget(n);
    if gone.is_some() {
        destroy(gone.into_iter().collect());
        eprintln!("stella-engine: webview {n} closed");
    }
}

/// Drops every view of a window that is closing, before its native window goes.
pub fn close_window(window: u32) {
    UNOPENED.with(|u| u.borrow_mut().retain(|_, (w, _)| *w != window));
    let gone: Vec<View> = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let ids: Vec<u32> = v.iter().filter(|(_, view)| view.window == window).map(|(n, _)| *n).collect();
        ids.into_iter().filter_map(|n| v.remove(&n)).collect()
    });
    let parked: Vec<View> = PARKED.with(|p| {
        let mut p = p.borrow_mut();
        let (gone, keep): (Vec<_>, Vec<_>) = p.drain(..).partition(|(_, v)| v.window == window);
        *p = keep;
        gone.into_iter().map(|(_, v)| v).collect()
    });
    destroy(gone.into_iter().chain(parked).collect());
}

/// Drops views and lets GTK finish their teardown.
fn destroy(views: Vec<View>) {
    if views.is_empty() {
        return;
    }
    pages(|p| views.iter().for_each(|v| drop(p.remove(&v.born))));
    #[cfg(target_os = "linux")]
    {
        drop(views);
        remote::keys_gone();
        remote::a11y();
    }
    #[cfg(target_os = "macos")]
    for v in &views {
        mac::unmask(&v.view);
    }
    #[cfg(not(target_os = "linux"))]
    drop(views);
}

/// What the web host said since the last poll (Linux), from `s`'s poll.
pub fn pump(s: &mut Win, tx: &mut rune::Tx) {
    #[cfg(target_os = "linux")]
    remote::tick(s, tx);
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (s, tx);
        for (born, built, why) in ENDED.with(|e| std::mem::take(&mut *e.borrow_mut())) {
            if BUILT.with(|b| b.borrow().get(&born) == Some(&built)) {
                fail(live(born), why);
            }
        }
    }
}

/// View `n`'s page stopped (`why`: its web process ended, or the web host ended or stopped
/// answering): its native view hides and gives the keys back, and its slot shows that it stopped
/// with a reload. The app goes on; nothing restarts the page by itself, so a page that crashes as
/// it loads can't loop.
fn fail(n: u32, why: &str) {
    let Some(window) = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let view = v.get_mut(&n).filter(|x| x.failed.is_none())?;
        view.failed = Some(why.to_owned());
        if view.visible {
            let _ = view.view.set_visible(false);
            #[cfg(target_os = "linux")]
            view.native.set_visible(false);
            view.visible = false;
        }
        view.applied = None;
        Some(view.window)
    }) else {
        return;
    };
    #[cfg(target_os = "linux")]
    keys_end(n);
    EARLY.with(|e| e.borrow_mut().remove(&n));
    COVERS.with(|c| c.borrow_mut().remove(&n));
    eprintln!("stella-engine: webview {n} stopped: {why}");
    element_event(n, "crashed", json!({ "reason": why }), None);
    redraw(window);
}

/// Parked views whose web host is gone close (nothing can claim a stopped page).
#[cfg(target_os = "linux")]
fn fail_parked(generation: u64) {
    let gone: Vec<View> = PARKED.with(|parked| {
        let mut parked = parked.borrow_mut();
        let (gone, keep): (Vec<_>, Vec<_>) = parked.drain(..).partition(|(_, v)| v.view.generation == generation);
        *parked = keep;
        gone.into_iter().map(|(_, v)| v).collect()
    });
    destroy(gone);
}

/// Loads a stopped page again: a new view (and on Linux a new web host, if the old one is gone
/// or stopped answering) where the old one was, with its element's props now.
fn revive(n: u32) {
    if let Some((window, rect)) = UNOPENED.with(|u| u.borrow_mut().remove(&n)) {
        eprintln!("stella-engine: webview {n} opening again");
        place(n, window, rect);
        reconcile(window);
        redraw(window);
        return;
    }
    let Some((window, rect)) = VIEWS.with(|v| v.borrow().get(&n).filter(|x| x.failed.is_some()).map(|x| (x.window, x.rect))) else { return };
    let gone = VIEWS.with(|v| v.borrow_mut().remove(&n));
    if let Some(view) = gone {
        // Keep the page's record (its node) for the new view's events.
        let born = view.born;
        pages(|p| drop(p.remove(&born)));
        #[cfg(target_os = "linux")]
        crate::webview_input::forget(n);
        destroy(vec![view]);
    }
    eprintln!("stella-engine: webview {n} reloading");
    place(n, window, rect);
    reconcile(window);
    redraw(window);
}

/// `webview.debugHost {what}`.
fn debug_host(n: u32, what: &str) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "linux")]
    {
        if what == "pid" {
            return Ok(json!({ "pid": crate::webhost::pid() }));
        }
        // A touchscreen's sequences on the page's middle, through the web host's seat as the
        // real seat's touch would send them (a test display has no touchscreen): "touchOn" gives
        // the seat touch, then "touchTap", "touchSwipe" (upward, scrolling the page) or
        // "touchCancel" (down, then the compositor takes it back).
        if let Some(kind) = what.strip_prefix("touch") {
            use crate::nest::{Inject, TouchStep as T};
            let r = with_view(n, |w| w.rect)?;
            let z = f64::from(zoom_of(n));
            let (x, y) = (f64::from(r[2]) * z / 2.0, f64::from(r[3]) * z / 2.0);
            let ms = |k: u64| std::time::Instant::now() + std::time::Duration::from_millis(k);
            let steps: Vec<T> = match kind {
                "On" => vec![T::Frame],
                "Tap" => vec![T::Down(7, x, y), T::Frame, T::Up(7), T::Frame],
                "Swipe" => {
                    let mut v = vec![T::Down(8, x, y + 150.0), T::Frame];
                    for i in 1..=15 {
                        v.extend([T::Motion(8, x, y + 150.0 - 20.0 * f64::from(i)), T::Frame]);
                    }
                    v.extend([T::Up(8), T::Frame]);
                    v
                }
                "Cancel" => vec![T::Down(9, x, y), T::Frame, T::Motion(9, x, y - 40.0), T::Frame, T::Cancel],
                _ => return Err(format!("webview.debugHost: {what}?")),
            };
            for (k, s) in steps.into_iter().enumerate() {
                inject(n, ms(16 * k as u64), Inject::Touch(s));
            }
            return Ok(serde_json::Value::Null);
        }
        with_view(n, |w| w.view.debug(what))?;
        Ok(serde_json::Value::Null)
    }
    // No web host of our own here: a page's processes are WebKit's or WebView2's, and tests end
    // or stop them from outside by these pids.
    #[cfg(target_os = "macos")]
    {
        if what != "pid" {
            return Err(format!("webview.debugHost: {what}: only pid on this OS"));
        }
        Ok(json!({ "pid": with_view(n, |w| mac::page_pid(&w.view))? }))
    }
    #[cfg(target_os = "windows")]
    {
        if what != "pid" {
            return Err(format!("webview.debugHost: {what}: only pid on this OS"));
        }
        with_view(n, |_| ())?;
        let (browser, pages) = win_env::pids();
        Ok(json!({ "pid": browser, "pages": pages }))
    }
}

fn with_view<R>(n: u32, f: impl FnOnce(&View) -> R) -> Result<R, String> {
    VIEWS.with(|v| v.borrow().get(&n).map(f).ok_or_else(|| "no such webview".to_string()))
}

/// `webview.*` commands from TS.
/// `blob`: the bytes of the blob the command names (`blob` id), read before the command runs so
/// no engine state is borrowed while it does (a reload makes the page again, which reads it).
pub fn command(cmd: &str, n: u32, v: &serde_json::Value, blob: Option<std::sync::Arc<[u8]>>) -> Result<serde_json::Value, String> {
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_owned();
    match cmd {
        "webview.post" => {
            let data = v.get("data").cloned().unwrap_or(serde_json::Value::Null);
            let js = format!("window.__stellaBridge && window.__stellaBridge.receive({}, {});", data, json!(v.get("origin")));
            with_view(n, |w| w.view.evaluate_script(&js).map_err(|e| e.to_string()))??;
        }
        "webview.eval" => with_view(n, |w| w.view.evaluate_script(&s("js")).map_err(|e| e.to_string()))??,
        "webview.load" => with_view(n, |w| w.view.load_url(&scheme_url::to_view(&w.protocols, &s("url"))).map_err(|e| e.to_string()))??,
        "webview.loadHtml" => with_view(n, |w| w.view.load_html(&s("html")).map_err(|e| e.to_string()))??,
        "webview.reload" if with_view(n, |w| w.failed.is_some())? => revive(n),
        "webview.reload" => with_view(n, |w| w.view.reload().map_err(|e| e.to_string()))??,
        // Failures the isolation is proven against (`abort`, `hang` and `protocolError` of the
        // Linux web host; `killPage`, its page's web process, on every OS), and the web host's
        // pid, for tests.
        "webview.debugHost" => return debug_host(n, &s("what")),
        "webview.back" => with_view(n, |w| w.view.evaluate_script("history.back()").map_err(|e| e.to_string()))??,
        "webview.forward" => with_view(n, |w| w.view.evaluate_script("history.forward()").map_err(|e| e.to_string()))??,
        #[cfg(not(target_os = "linux"))]
        "webview.focus" => with_view(n, |w| w.view.focus().map_err(|e| e.to_string()))??,
        #[cfg(not(target_os = "linux"))]
        "webview.blur" => with_view(n, |w| w.view.focus_parent().map_err(|e| e.to_string()))??,
        #[cfg(target_os = "linux")]
        "webview.focus" => {
            with_view(n, |_| ())?;
            keys_start(n);
        }
        #[cfg(target_os = "linux")]
        "webview.blur" => {
            with_view(n, |_| ())?;
            keys_end(n);
        }
        "webview.zoom" => {
            let factor = v.get("factor").and_then(|f| f.as_f64()).unwrap_or(1.0);
            VIEWS.with(|views| {
                let mut views = views.borrow_mut();
                let w = views.get_mut(&n).ok_or("no such webview")?;
                w.zoom = factor;
                zoom(w, w.zoomed_at.0, w.zoomed_at.1);
                Ok::<(), String>(())
            })?;
        }
        "webview.state" => {
            let clip: Vec<serde_json::Value> = engine::read(|e| e.tree.clip_of.get(&n).cloned())
                .unwrap_or_default()
                .into_iter()
                .map(|c| json!({ "node": c, "rect": CLIPS.with(|m| m.borrow().get(&c).map(|x| x.0)), "radius": CLIPS.with(|m| m.borrow().get(&c).map(|x| x.1)) }))
                .collect();
            let under = beneath(n, OVERLAYS.with(|o| o.borrow().keys().copied().collect::<Vec<_>>()));
            return with_view(n, |w| {
                let covering: Vec<serde_json::Value> = OVERLAYS.with(|o| {
                    o.borrow().iter().filter(|(k, (win, r))| *win == w.window && !under.contains(k) && overlaps(*r, w.rect)).map(|(k, (_, r))| json!({ "node": k, "rect": r })).collect()
                });
                json!({ "rect": w.rect, "shown": w.visible, "covered": w.covered, "covering": covering, "fits": fits(n, w.rect), "clip": clip, "shape": w.applied.as_ref().map(|a| json!({ "vis": a.0.vis, "round": a.0.round, "cuts": a.0.cuts, "hits": a.0.hits })) })
            });
        }
        "webview.url" => return with_view(n, |w| json!(w.view.url().ok().map(|u| scheme_url::from_view(&w.protocols, &u)))),
        #[cfg(target_os = "linux")]
        "webview.respond" => {
            let rid = v.get("req").and_then(|r| r.as_u64()).ok_or("webview.respond: needs req")?;
            let body: Vec<u8> = match v.get("blob").and_then(|b| b.as_u64()) {
                Some(_) => blob.map(|b| b.to_vec()).unwrap_or_default(),
                None => s("body").into_bytes(),
            };
            remote::respond(rid, v.get("status").and_then(|x| x.as_u64()).unwrap_or(200) as u16, v.get("headers").and_then(|h| h.as_object()), body)?;
        }
        #[cfg(not(target_os = "linux"))]
        "webview.respond" => {
            let rid = v.get("req").and_then(|r| r.as_u64()).ok_or("webview.respond: needs req")?;
            let responder = PENDING.lock().unwrap_or_else(|e| e.into_inner()).as_mut().and_then(|m| m.remove(&rid)).ok_or("no such request")?;
            let body: Vec<u8> = match v.get("blob").and_then(|b| b.as_u64()) {
                Some(_) => blob.map(|b| b.to_vec()).unwrap_or_default(),
                None => s("body").into_bytes(),
            };
            let mut res = Response::builder().status(v.get("status").and_then(|x| x.as_u64()).unwrap_or(200) as u16);
            if let Some(h) = v.get("headers").and_then(|h| h.as_object()) {
                for (k, val) in h {
                    if let Some(val) = val.as_str() {
                        res = res.header(k.as_str(), val);
                    }
                }
            }
            responder.respond(res.body(body).map_err(|e| e.to_string())?);
        }
        other => return Err(format!("unknown command {other}")),
    }
    Ok(serde_json::Value::Null)
}
