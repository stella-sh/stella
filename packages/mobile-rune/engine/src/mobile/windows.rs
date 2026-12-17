//! The phone has one window: the app's Metal layer, driven by `rune::embed::LayerHost`. The
//! first `<window>` root child (or the one with `kind="main"`) shows in it; other `<window>`s
//! (detached viewers, the desktop's companion and overlays) have nowhere to open and draw
//! nothing. The shape follows the desktop's windows.rs so the shared modules (view, input,
//! swap_view, fx, markdown) find what they reach for.

use std::collections::HashMap;
use std::sync::Mutex;

use rune::{AppSpec, Cx, El, Spring, Tx, Waker, col};
use serde_json::json;

use crate::engine::{self, Applied, Engine, WinCmd, window_event};
use crate::input::InputState;
use crate::metrics::{METRICS, epoch_ms};
use crate::props::{Kind, Props};
use crate::protocol::{Msg, Op};
use crate::view::build;

pub use crate::stage::{attach_stage, stage_close_drag, stage_live, stage_open_drag, strip_stage_props};

#[derive(Default)]
pub struct Win {
    pub node: u32,
    pub main: bool,
    pub inputs: HashMap<u32, InputState>,
    pub rune_fields: crate::rune_page::Fields,
    /// Set by the `bg` command; wins over the `<window>`'s own `bg`.
    pub bg: Option<rune::Color>,
}

/// Every window's waker, for work that lands off the UI thread (images, decoded media).
pub static WAKERS: Mutex<Vec<Waker>> = Mutex::new(Vec::new());
pub fn wake_all() {
    for w in WAKERS.lock().unwrap_or_else(|e| e.into_inner()).iter() {
        w();
    }
}

/// Sends an event from any thread. The host's line queue (`to_host`) takes lines from every
/// thread, so a view's posts and a reply made off the UI thread reach the JS at once instead of
/// waiting for the next display frame's poll.
pub fn send_any_thread(v: serde_json::Value) {
    engine::send(v);
}

fn bg(eng: &Engine, node: u32) -> rune::Color {
    eng.tree
        .get(node)
        .and_then(|n| n.props.bg.or(n.props.fill))
        .map(|c| c.0)
        .unwrap_or_else(|| rune::color::hex("#0b0b0d").unwrap_or(rune::Color::TRANSPARENT))
}

pub fn view(s: &Win, cx: &mut Cx<Win>) -> El {
    let t = crate::trace::begin();
    let el = view_inner(s, cx);
    crate::trace::view_done(t);
    el
}

fn view_inner(s: &Win, cx: &mut Cx<Win>) -> El {
    let dark = cx.system_dark();
    // What the OS reports, read before Stella's own Reduce motion setting (motion.rs) overrides
    // what the window does with it, as on desktops; the host is told the OS's own preference.
    let system_reduced = cx.system_reduced_motion();
    match crate::motion::pref() {
        crate::motion::Pref::On => cx.reduced_motion(true),
        crate::motion::Pref::Off => cx.reduced_motion(false),
        crate::motion::Pref::System => {}
    }
    let node = s.node;
    #[cfg(any(target_os = "ios", target_os = "android"))]
    crate::webview::begin_build(node);
    let safe = cx.safe_area();
    crate::text::set_system_scale(cx.system_text_scale());
    let root = engine::read(|eng| {
        let mut root = col().key("stella-root").w_full().h_full().fill(s.bg.unwrap_or_else(|| bg(eng, node)));
        if let Some(n) = eng.tree.get(node).filter(|_| node != 0) {
            if let Some(k) = n.props.zoom {
                cx.zoom(k);
            }
            let p = &*n.props;
            let mut inner = Props { fill: None, bg: None, ..p.clone() };
            inner.w = None;
            inner.h = None;
            inner.id = None;
            root = crate::style::paint(root, &inner);
            crate::view::set_web_floor(eng, node);
            root = crate::view::children(s, eng, node, n, root);
            // A layer lifted above one showing a page (a popover or the persistent bottom bar,
            // raised above a webview regardless of mount order) paints over the page, as CSS would.
            let paint_order = |id: u32| match eng.tree.get(id).and_then(|n| n.props.raise.as_ref()) {
                Some(crate::props::RaiseP::Order(order)) => *order,
                _ => 0,
            };
            let lifted = eng.tree.lifted_in(node);
            let web_layers: Vec<(usize, i16)> = lifted
                .iter()
                .enumerate()
                .filter_map(|(i, l)| {
                    let has_page = eng.tree.web_above.contains(l) || eng.tree.get(*l).is_some_and(|n| n.kind == Kind::Webview);
                    has_page.then(|| (i, paint_order(*l)))
                })
                .collect();
            for (i, l) in lifted.into_iter().enumerate() {
                let has_page = web_layers.iter().any(|(j, _)| *j == i);
                let order = paint_order(l);
                let over = !has_page && web_layers.iter().any(|(j, wo)| order > *wo || (order == *wo && i > *j));
                let mut layer = if over { crate::view::build_over(s, eng, l) } else { build(s, eng, l) };
                if eng.tree.get(l).is_some_and(|n| n.props.dir.is_none()) {
                    match eng.tree.dir_of(l) {
                        Some("rtl") => layer = layer.dir(rune::Direction::Rtl),
                        Some("ltr") => layer = layer.dir(rune::Direction::Ltr),
                        _ => {}
                    }
                }
                root = root.child(layer);
            }
        }
        root
    });
    note_state(node, dark, safe, [cx.system_reduced_transparency(), cx.system_increased_contrast(), cx.system_contrast().is_some(), system_reduced]);
    // As in CSS, a change lands at once unless its element asks for motion (`motion`, `layout`).
    let root = root.motion(rune::Spring::NONE);
    root.on_layout(move |s: &mut Win, r: [f32; 4]| {
        if s.node == 0 {
            return;
        }
        let (w, h, changed) = engine::with(|e| {
            let k = e.tree.get(s.node).and_then(|n| n.props.zoom).unwrap_or(1.0);
            let (w, h) = (r[2] * k, r[3] * k);
            let slot = e.windows.entry(s.node).or_default();
            let size = Some((w, h));
            let changed = slot.size != size;
            slot.size = size;
            (w, h, changed)
        });
        if changed {
            window_event(s.node, "resize", json!({ "w": w, "h": h }));
        }
    })
}

thread_local! {
    static SYSTEM_DARK: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    static SAFE: std::cell::Cell<[f32; 4]> = const { std::cell::Cell::new([0.0; 4]) };
    static KEYBOARD: std::cell::Cell<f32> = const { std::cell::Cell::new(0.0) };
    /// Where the keyboard is on the frame being built (KEYBOARD is where it is headed, for TS).
    static KEYBOARD_LIVE: std::cell::Cell<f32> = const { std::cell::Cell::new(0.0) };
    #[cfg(target_os = "ios")]
    static KEYBOARD_STARTED: std::cell::Cell<Option<std::time::Instant>> = const { std::cell::Cell::new(None) };
    /// Elements with a `keyboard` prop, rebuilt whenever the live keyboard moves.
    static RIDERS: std::cell::RefCell<std::collections::HashSet<u32>> = std::cell::RefCell::new(std::collections::HashSet::new());
    static A11Y: std::cell::Cell<[bool; 4]> = const { std::cell::Cell::new([false; 4]) };
    static TEXT_SCALE: std::cell::Cell<f32> = const { std::cell::Cell::new(1.0) };
}

pub fn reduced_motion() -> bool {
    crate::motion::reduced(A11Y.with(|a| a.get()[3]))
}

pub fn system_dark() -> Option<bool> {
    SYSTEM_DARK.with(|d| d.get())
}

/// What `appearance.get` answers and `appearance` events carry, plus the phone's insets.
pub fn appearance() -> serde_json::Value {
    let [t, r, b, l] = SAFE.with(|s| s.get());
    let [reduce_transparency, increase_contrast, forced_colors, reduced_motion] = A11Y.with(|a| a.get());
    json!({
        "dark": system_dark().unwrap_or(false),
        "accentColor": null,
        "reducedMotion": reduced_motion,
        "reduceTransparency": reduce_transparency,
        "increaseContrast": increase_contrast,
        "forcedColors": forced_colors,
        "safeArea": { "top": t, "right": r, "bottom": b, "left": l },
        "keyboard": KEYBOARD.with(|k| k.get()),
        "textScale": crate::text::system_scale(),
    })
}

fn note_state(_node: u32, dark: bool, safe: [f32; 4], a11y: [bool; 4]) {
    let safe_changed = SAFE.with(|s| s.replace(safe)) != safe;
    let a11y_changed = A11Y.with(|a| a.replace(a11y)) != a11y;
    let scale = crate::text::system_scale();
    let scale_changed = TEXT_SCALE.with(|k| k.replace(scale)) != scale;
    if SYSTEM_DARK.with(|d| d.replace(Some(dark))) != Some(dark) || safe_changed || a11y_changed || scale_changed {
        let mut ev = appearance();
        ev["t"] = json!("appearance");
        engine::send(ev);
    }
}

/// Where the keyboard is headed: its overlap with the window (points) once its animation ends,
/// from the app's keyboard notifications. TS hears it once per move, as it starts.
pub fn set_keyboard(h: f32) {
    if KEYBOARD.with(|k| k.replace(h)) != h {
        #[cfg(target_os = "ios")]
        KEYBOARD_STARTED.with(|t| t.set(Some(std::time::Instant::now())));
        let mut ev = appearance();
        ev["t"] = json!("appearance");
        engine::send(ev);
    }
}

/// From the will-change notification until the live, device-pixel-rounded height lands.
/// Bound the wait in case the move is interrupted without a matching final height.
#[cfg(target_os = "ios")]
pub fn keyboard_moving() -> bool {
    (KEYBOARD.with(|k| k.get()) - keyboard_live()).abs() > 0.5
        && KEYBOARD_STARTED.with(|t| t.get().is_some_and(|start| start.elapsed().as_millis() < 500))
}

/// Where the keyboard is on the frame about to be drawn, set by the app's display link just
/// before `sme_frame`: elements with a `keyboard` prop follow it in that same frame.
pub fn set_keyboard_live(h: f32) {
    if KEYBOARD_LIVE.with(|k| k.replace(h)) == h {
        return;
    }
    let riders: Vec<u32> = RIDERS.with(|r| r.borrow().iter().copied().collect());
    if riders.is_empty() {
        return;
    }
    let gone: Vec<u32> = engine::with(|e| {
        let mut gone = Vec::new();
        for id in riders {
            if e.tree.get(id).is_some_and(|n| n.props.keyboard.is_some()) {
                e.tree.touch(id);
            } else {
                gone.push(id);
            }
        }
        gone
    });
    RIDERS.with(|r| gone.iter().for_each(|id| {
        r.borrow_mut().remove(id);
    }));
    mark_dirty();
    // Through the host's waker, which tells it the app has something for this frame: without
    // it, a frame while only a loop runs (the mascot over running tasks, a shimmer) steps the
    // loop alone and never polls the app, so the riders stayed where they were drawn last
    // while the keyboard slid on.
    wake_all();
}

pub fn keyboard_live() -> f32 {
    KEYBOARD_LIVE.with(|k| k.get())
}

/// Limits an effect slot's backdrop copy to its rect grown by `pt` points: a lens reads only
/// its neighbourhood, and a full 3× copy per glass element is most of a frame's GPU time.
pub fn backdrop_reach(e: rune::El, pt: f32) -> rune::El {
    e.effect_backdrop_reach(pt)
}

/// What the compositor's effect slots read below them this frame (`Renderer::set_backdrop_reads`):
/// a glass group's lead copies around the whole union it draws and the members it draws none,
/// so the group's glass shares one split with the bars'.
pub fn backdrop_reads(ui: &mut rune::render::Renderer, reads: impl IntoIterator<Item = (u32, Option<[f32; 4]>)>) {
    ui.set_backdrop_reads(reads);
}

pub fn touch_hold_after(e: rune::El, secs: f32) -> rune::El {
    e.touch_hold_after(secs)
}

pub fn note_keyboard_rider(id: u32) {
    RIDERS.with(|r| {
        r.borrow_mut().insert(id);
    });
}

pub fn on_key(s: &mut Win, ev: &rune::KeyEvent, tx: &mut Tx) -> bool {
    let keys = engine::read(|e| e.tree.get(s.node).map(|n| n.props.keys.clone()).unwrap_or_default());
    if keys.is_empty() {
        return false;
    }
    crate::keys::Chords::new(&keys).take(s.node, ev, tx)
}

pub fn setup(s: &mut Win, waker: Waker) {
    WAKERS.lock().unwrap_or_else(|e| e.into_inner()).push(waker.clone());
    s.main = true;
    let slot = engine::read(|e| e.main_waker.clone());
    *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(waker.clone());
    crate::media::init(std::sync::Arc::new(wake_all));
    waker();
}

fn leak(s: &str) -> &'static str {
    Box::leak(s.to_owned().into_boxed_str())
}

pub fn app_spec(size: (f32, f32)) -> AppSpec<Win> {
    let mut spec = AppSpec::new(leak("Stella"), size, || Win { main: true, ..Win::default() }, view);
    spec.min_size = Some((0.0, 0.0));
    spec.setup = Some(setup);
    spec.poll = Some(poll);
    spec.on_key = Some(on_key);
    spec
}

/// Whether the host's tree has a main window yet.
pub static MAIN_BOUND: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn windows_changed(added: Vec<u32>, removed: Vec<u32>) {
    for node in removed {
        let slot = engine::with(|e| {
            if e.main_node == Some(node) {
                e.main_node = None;
            }
            e.windows.remove(&node)
        });
        if slot.is_some() {
            window_event(node, "closed", json!({}));
        }
    }
    for node in added {
        let bind_main = engine::read(|e| {
            let p = e.tree.get(node).map(|n| (*n.props).clone()).unwrap_or_default();
            e.main_node.is_none() && matches!(p.kind.as_deref(), None | Some("main"))
        });
        if !bind_main {
            continue;
        }
        MAIN_BOUND.store(true, std::sync::atomic::Ordering::Release);
        engine::with(|e| {
            e.main_node = Some(node);
            let waker = e.main_waker.lock().unwrap_or_else(|x| x.into_inner()).clone();
            let slot = e.windows.entry(node).or_default();
            slot.waker = waker;
            slot.is_main = true;
            slot.dirty = true;
            slot.focused = true;
            slot.applied = Applied { dark: Some(None), ..Applied::default() };
        });
        window_event(node, "focus", json!({}));
    }
}

/// A command `sme_reset_tree` queues behind whatever the JS sent last: a reload's new run starts
/// on an empty tree, whatever the old one left mounted (an error screen it never unmounted).
pub const RESET_TREE: &str = "engine.resetTree";

const SWAP_SETTLE: std::time::Duration = std::time::Duration::from_millis(600);

/// Drains the bridge: applies ops, runs global commands, queues window commands.
fn drain() {
    let mut batches = Vec::new();
    engine::with(|e| {
        let Some(rx) = e.rx.as_ref() else { return };
        while let Ok(m) = rx.try_recv() {
            batches.push(m);
        }
    });
    if batches.is_empty() {
        return;
    }
    let t = crate::trace::begin();
    let n_ops: usize = batches.iter().map(|Msg::Batch(ops, _)| ops.len()).sum();
    let mut cmds: Vec<serde_json::Value> = Vec::new();
    let mut added = Vec::new();
    let mut gone = Vec::new();
    for Msg::Batch(ops, received_at) in batches {
        engine::with(|e| {
            if ops.iter().any(|op| matches!(op, Op::Commit { kind: 1, .. })) {
                crate::swap_view::remember(e);
                e.swap_settle = Some((std::time::Instant::now() + SWAP_SETTLE, crate::swap_view::USER_INPUT.load(std::sync::atomic::Ordering::Relaxed)));
            }
            for op in ops {
                match op {
                    Op::Commit { generation, ack, t0, kind } => {
                        METRICS.lock().unwrap_or_else(|x| x.into_inner()).on_commit(generation, ack, t0, kind, received_at, epoch_ms());
                    }
                    // Where it falls among the ops, so a new run's window, after it, stays.
                    Op::Cmd(v) if v.get("cmd").and_then(|c| c.as_str()) == Some(RESET_TREE) => {
                        for child in e.tree.get(0).map(|n| n.children.clone()).unwrap_or_default() {
                            gone.push(child);
                            added.retain(|a| *a != child);
                            e.tree.apply(Op::Remove { parent: 0, child });
                        }
                    }
                    Op::Cmd(v) => cmds.push(v),
                    Op::Blob { id, bytes } => {
                        e.blobs.insert(id, bytes);
                    }
                    Op::FreeBlob { id } => {
                        e.blobs.remove(&id);
                    }
                    op => {
                        let root_child = match &op {
                            Op::Append { parent: 0, child } | Op::Insert { parent: 0, child, .. } => Some(*child),
                            _ => None,
                        };
                        if let Op::Remove { parent: 0, child } = &op {
                            gone.push(*child);
                            added.retain(|a| a != child);
                        }
                        e.tree.apply(op);
                        if let Some(c) = root_child
                            && e.tree.get(c).is_some_and(|n| n.kind == Kind::Window)
                            && !e.windows.contains_key(&c)
                            && !added.contains(&c)
                        {
                            added.push(c);
                        }
                    }
                }
            }
        });
    }
    engine::with(|e| e.tree.settle());
    windows_changed(added, gone);
    let removed = engine::with(|e| std::mem::take(&mut e.tree.removed));
    for n in &removed {
        crate::media::forget(*n);
        crate::surface::forget(*n);
        crate::native::forget(*n);
        crate::stage::forget(*n);
        crate::html_page::forget(*n);
        crate::rune_page::forget(*n);
        #[cfg(any(target_os = "ios", target_os = "android"))]
        crate::webview::forget(*n);
        #[cfg(any(target_os = "android", target_os = "ios"))]
        crate::video::forget(*n);
        forget_selection(*n);
    }
    for v in cmds {
        crate::commands::route(v);
    }
    mark_dirty();
    crate::trace::drain_done(t, n_ops);
}

pub(crate) fn mark_dirty() {
    engine::with(|e| {
        let d: Vec<u32> = e.tree.dirty.drain().collect();
        for w in &d {
            if let Some(slot) = e.windows.get_mut(w) {
                slot.dirty = true;
            }
        }
    });
}


fn apply_window_props(node: u32, tx: &mut Tx) {
    let Some((p, applied)) = engine::read(|e| {
        let n = e.tree.get(node)?;
        let slot = e.windows.get(&node)?;
        Some(((*n.props).clone(), slot.applied.clone()))
    }) else {
        return;
    };
    let mut next = applied.clone();
    if Some(p.dark) != applied.dark {
        tx.set_color_scheme(match p.dark {
            Some(true) => rune::ColorScheme::Dark,
            Some(false) => rune::ColorScheme::Light,
            None => rune::ColorScheme::System,
        });
        next.dark = Some(p.dark);
        crate::native::send(json!({ "t": "colorScheme", "dark": p.dark }));
    }
    if next != applied {
        engine::with(|e| {
            if let Some(slot) = e.windows.get_mut(&node) {
                slot.applied = next;
            }
        });
    }
}

fn apply_fonts(node: u32, tx: &mut Tx) {
    let (fonts, families, families_gen) = engine::read(|e| {
        let slot = e.windows.get(&node);
        let from = slot.map(|s| s.fonts_applied).unwrap_or(0);
        let gen_applied = slot.map(|s| s.families_applied).unwrap_or(0);
        let fonts: Vec<_> = e.fonts.iter().skip(from).cloned().collect();
        let fam = (e.families_gen != gen_applied).then(|| e.families.clone()).flatten();
        (fonts, fam, e.families_gen)
    });
    if fonts.is_empty() && families.is_none() {
        return;
    }
    for f in &fonts {
        tx.add_font(f.clone());
    }
    if let Some((sans, mono)) = families {
        tx.set_font_families(sans, mono);
    }
    engine::with(|e| {
        let total = e.fonts.len();
        if let Some(slot) = e.windows.get_mut(&node) {
            slot.fonts_applied = total;
            slot.families_applied = families_gen;
        }
    });
}

fn sync_inputs(s: &mut Win) {
    let node = s.node;
    let fields: Vec<(u32, Option<String>)> = engine::read(|e| {
        e.tree
            .live
            .iter()
            .filter_map(|id| e.tree.nodes.get(id).filter(|n| n.kind == Kind::Input).map(|n| (*id, n)))
            .filter(|(id, _)| e.tree.window_of(*id) == Some(node))
            .map(|(id, n)| (id, n.props.value.clone()))
            .collect()
    });
    let live: std::collections::HashSet<u32> = fields.iter().map(|(id, _)| *id).collect();
    s.inputs.retain(|id, _| live.contains(id));
    for (id, value) in fields {
        match s.inputs.get_mut(&id) {
            Some(st) => st.control(value.as_deref()),
            None => {
                s.inputs.insert(id, InputState::new(id, value.as_deref().unwrap_or("")));
            }
        }
    }
    push_inputs(s);
}

/// Sends the native views the text that changed on this side.
pub fn push_inputs(s: &mut Win) {
    for (id, st) in s.inputs.iter_mut().filter(|(_, st)| st.push) {
        st.push = false;
        crate::native::set_text(*id, &st.edit.text);
    }
}

/// Work the app hands the UI thread between frames (native field events), run in the next poll.
pub type Job = Box<dyn FnOnce(&mut Win, &mut Tx) + Send>;
pub static JOBS: Mutex<Vec<Job>> = Mutex::new(Vec::new());

/// A job came through `post`: the poll that runs it builds and draws the window.
static JOBS_DRAW: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

thread_local! {
    /// A quiet job changed what the window draws (`redraw`).
    static JOB_REDRAW: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub fn post(job: Job) {
    JOBS.lock().unwrap_or_else(|e| e.into_inner()).push(job);
    JOBS_DRAW.store(true, std::sync::atomic::Ordering::Release);
    wake_all();
}

/// Like `post`, for work that only tells TS something (a native field's typing and caret): the
/// frame it runs in builds and draws nothing for it unless the work changes what shows (`redraw`).
/// TS's answer, if it changes anything, comes as a commit that draws by itself.
pub fn post_quiet(job: Job) {
    JOBS.lock().unwrap_or_else(|e| e.into_inner()).push(job);
    wake_all();
}

/// From a quiet job (`post_quiet`): what the window draws changed, so this frame draws.
pub fn redraw() {
    JOB_REDRAW.with(|r| r.set(true));
}

pub fn poll(s: &mut Win, now: f64, tx: &mut Tx) -> bool {
    let t = crate::trace::begin();
    let changed = poll_inner(s, now, tx);
    crate::trace::poll_done(t);
    changed
}

fn poll_inner(s: &mut Win, _now: f64, tx: &mut Tx) -> bool {
    drain();
    // Taken before the jobs: one posted meanwhile draws this frame or the next, never neither.
    let loud = JOBS_DRAW.swap(false, std::sync::atomic::Ordering::Acquire);
    let jobs = std::mem::take(&mut *JOBS.lock().unwrap_or_else(|e| e.into_inner()));
    for job in jobs {
        job(s, tx);
    }
    let mut changed = loud || JOB_REDRAW.with(|r| r.replace(false));
    let closed = crate::fx::take_closed();
    let trigger_sync = crate::fx::take_trigger_sync();
    let lens_sync = crate::fx::take_lens_sync();
    if engine::with(|e| {
        let closed_any = !e.tree.closing.is_empty() && e.tree.finish_closing(&closed);
        let triggers_changed = !trigger_sync.is_empty() && e.tree.sync_morph_triggers(&trigger_sync);
        let lens_changed = !lens_sync.is_empty();
        for &n in &lens_sync {
            e.tree.touch(n);
        }
        closed_any || triggers_changed || lens_changed
    }) {
        mark_dirty();
    }
    let mut decoded = crate::media::decoded_since_built();
    decoded.extend(crate::html_page::refits());
    decoded.extend(crate::html_page::updates(s.node, tx));
    let sized = !decoded.is_empty();
    if sized {
        engine::with(|e| decoded.into_iter().for_each(|n| e.tree.touch(n)));
        mark_dirty();
    }
    if let Some(m) = engine::read(|e| e.main_node)
        && s.node != m
    {
        s.node = m;
    }
    let node = s.node;
    let focus = crate::swap_view::seen(s, tx);
    engine::with(|e| {
        if let Some(slot) = e.windows.get_mut(&node)
            && slot.focus != focus
        {
            slot.focus = focus;
        }
    });
    let taken = engine::with(|e| {
        let settling = e.swap_settle.is_some_and(|(until, input)| std::time::Instant::now() < until && crate::swap_view::USER_INPUT.load(std::sync::atomic::Ordering::Relaxed) == input);
        let slot = e.windows.get_mut(&node)?;
        let dirty = std::mem::take(&mut slot.dirty);
        let cmds = std::mem::take(&mut slot.cmds);
        let first_commit = dirty && !slot.committed;
        if dirty {
            slot.committed = true;
            e.first_commit = true;
        }
        Some((dirty, cmds, first_commit, settling))
    });
    if let Some((dirty, cmds, first_commit, settling)) = taken {
        if dirty {
            apply_window_props(node, tx);
            sync_inputs(s);
            if first_commit || sized || settling {
                tx.instant();
            } else {
                tx.animated();
                if let Some(d) = engine::read(|e| e.color_motion) {
                    tx.color_motion(Spring::new(d, 0.0));
                }
            }
            changed = true;
        }
        apply_fonts(node, tx);
        if !cmds.is_empty() && !first_commit && !settling {
            tx.animated();
        }
        for WinCmd::Req(rid, v) in cmds {
            crate::commands::run(s, tx, rid, v);
            changed = true;
        }
        if crate::swap_view::waiting(node) {
            crate::swap_view::place(s, tx, dirty);
        }
        push_inputs(s);
    }
    crate::view_frames::poll(tx);
    crate::html_page::poll(node, tx);
    changed |= crate::rune_page::poll(s, tx);
    changed
}

/// Queues a command for the window showing `node` and wakes it.
pub fn queue(window: u32, rid: Option<u64>, v: serde_json::Value) -> bool {
    let ok = engine::with(|e| match e.windows.get_mut(&window) {
        Some(slot) => {
            slot.cmds.push(WinCmd::Req(rid, v));
            true
        }
        None => false,
    });
    if ok {
        engine::wake(window);
    }
    ok
}

thread_local! {
    /// The text selected in the window, by the selectable element or group holding it.
    static SELECTIONS: std::cell::RefCell<HashMap<u32, HashMap<u32, String>>> = std::cell::RefCell::new(HashMap::new());
}

/// Text selection in a reply: tell TS (which may show its own copy bar) and the app (whose
/// edit menu copies it).
pub fn note_selection_change(window: u32, element: u32, change: &rune::SelectionChange, _tx: &mut Tx) {
    note_selection(window, element, change.selection().map(|t| t.text().to_owned()));
    if !change.dragging() {
        match selected_text(window) {
            Some(text) => {
                engine::send(json!({ "t": "selection", "window": window_id(window), "n": window, "text": text }));
                crate::native::send(json!({ "t": "selection", "text": text }));
            }
            None => engine::send(json!({ "t": "selection", "window": window_id(window), "n": window, "cleared": true })),
        }
    }
}

fn window_id(window: u32) -> Option<String> {
    engine::read(|e| e.tree.get(window).and_then(|n| n.props.id.clone()))
}

pub fn selection_rect(_window: u32) -> Option<serde_json::Value> {
    None
}

pub fn note_selection(window: u32, element: u32, text: Option<String>) {
    SELECTIONS.with(|m| {
        let mut m = m.borrow_mut();
        let w = m.entry(window).or_default();
        match text.filter(|t| !t.is_empty()) {
            Some(t) => {
                w.insert(element, t);
            }
            None => {
                w.remove(&element);
            }
        }
    });
}

pub fn forget_selection(element: u32) {
    SELECTIONS.with(|m| {
        m.borrow_mut().values_mut().for_each(|w| {
            w.remove(&element);
        })
    });
}

pub fn selected_text(window: u32) -> Option<String> {
    SELECTIONS.with(|m| m.borrow().get(&window).and_then(|w| w.values().max_by_key(|t| t.len()).cloned()))
}

pub fn first_window() -> Option<u32> {
    engine::read(|e| e.main_node.or_else(|| e.windows.keys().min().copied()))
}
