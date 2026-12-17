//! Mirror tree → Rune `El`, one window at a time, with the handlers each element listens to.

use std::borrow::Cow;

use rune::{El, GrowthSpec, Tx, col, el, row};
use serde_json::json;

use crate::engine::{Engine, element_event, utf16_of};
use crate::props::{Kind, Props, Size};
use crate::tree::Node;
use crate::windows::Win;
use crate::{keys, media, style, text};

pub fn rune_key(n: u32, p: &Props) -> String {
    p.id.clone().unwrap_or_else(|| format!("n{n}"))
}

/// The phone's scroll handoff (`mobile/handoff.rs`) reads these off the elements under a finger.
/// Each names its own element's Rune key, since a hit reads the nearest value of a type at or
/// above it: only the element whose key it names carries it itself.
///
/// `scrollHandoff`: element `node` hears the drags handed to it on its `drag` handler.
pub struct HandoffTarget {
    pub key: String,
    pub node: u32,
}

/// A scroll viewport, with where it last reported it was scrolled to: `[x, y, max_x, max_y]`
/// as `f32` bits (NaN until its first report).
pub struct ScrollAt {
    pub key: String,
    pub x: bool,
    pub y: bool,
    pub at: std::sync::Arc<[std::sync::atomic::AtomicU32; 4]>,
}

impl ScrollAt {
    pub fn get(&self) -> [f32; 4] {
        std::array::from_fn(|i| f32::from_bits(self.at[i].load(std::sync::atomic::Ordering::Relaxed)))
    }
}

/// An element that takes its own drags (`onDrag`): a finger on it stays Rune's.
pub struct OwnDrag {
    pub key: String,
}

thread_local! {
    /// Building an element painted over a webview: its painting descendants mark where they draw.
    static OVER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// The lowest window-layer order a page of the window being built paints at (`web_floor`),
    /// when it has pages.
    static WEB_FLOOR: std::cell::Cell<Option<i16>> = const { std::cell::Cell::new(None) };
    /// Building inside a `style::lands_whole` element: what sets no `enter`/`exit` lands whole too.
    static WHOLE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// The size each `size` listener last reported, so a rect that only moved (content scrolling
    /// under a viewport, a window move) sends nothing to the host.
    static SIZES: std::cell::RefCell<std::collections::HashMap<u32, [f32; 2]>> = std::cell::RefCell::new(std::collections::HashMap::new());
}

/** A destroyed node's `size` memory. */
pub fn forget_size(n: u32) {
    SIZES.with_borrow_mut(|m| m.remove(&n));
}

// Transforms a host moves frame by frame on its own: a pinch's zoom, a pull, a swipe's pages. Each
// set of them would otherwise build the window's view again and lay it out (the path down to the
// element, then Rune's commit), a few milliseconds a frame on a phone. Bound to `Live`s instead,
// a move publishes the new values and the window only draws them.

const LIVE_OFFSET: u8 = 1;
const LIVE_SCALE: u8 = 2;
const LIVE_OPACITY: u8 = 4;

struct LiveTransform {
    offset: rune::Live<[f32; 2]>,
    scale: rune::Live<f32>,
    opacity: rune::Live<f32>,
    /// What the next build binds: what has moved at once (a finger's move) since it started.
    want: u8,
    /// What the last build bound, and the spring it smooths them with (none: they land at once).
    bound: u8,
    bound_motion: Option<rune::Spring>,
    /// The spring the next build smooths them with: the last one a move glided with.
    motion: Option<rune::Spring>,
}

thread_local! {
    static LIVE: std::cell::RefCell<std::collections::HashMap<u32, LiveTransform>> = std::cell::RefCell::new(std::collections::HashMap::new());
}

/// Which of the transform props differ.
fn transform_moved(old: &Props, new: &Props) -> u8 {
    let mut m = 0;
    if old.x != new.x || old.y != new.y {
        m |= LIVE_OFFSET;
    }
    if old.scale != new.scale {
        m |= LIVE_SCALE;
    }
    if old.opacity != new.opacity {
        m |= LIVE_OPACITY;
    }
    m
}

/// The spring an element's own props give its changes, as `style::motion` builds it (`layout` after
/// `motion`): `Some(None)` when they land at once, `None` when it names none and inherits one.
pub fn own_motion(p: &Props) -> Option<Option<rune::Spring>> {
    if p.instant {
        return Some(None);
    }
    let s = match (p.layout, p.motion) {
        (Some(d), _) => style::spring(d, 0.0),
        (None, Some(m)) => style::spring(m.dur, m.bounce),
        (None, None) => return None,
    };
    Some((s.duration > 0.001).then_some(s))
}

/// The spring a set moves under, none when it lands at once: its own, else the one it inherits
/// (`inherited`, as the built tree hands it down).
fn transform_motion(p: &Props, inherited: &dyn Fn() -> Option<rune::Spring>) -> Option<rune::Spring> {
    own_motion(p).unwrap_or_else(inherited)
}

/// Whether two props give their element's changes different springs: a change of it is built, so
/// the element and what it holds lay out under the new one.
fn motion_differs(old: &Props, new: &Props) -> bool {
    old.instant != new.instant
        || old.layout != new.layout
        || old.motion.map(|m| (m.dur, m.bounce)) != new.motion.map(|m| (m.dur, m.bounce))
}

/// Kinds whose transform props only place what they draw. An image's `scale` also picks the size
/// it decodes at; inputs, media and web views keep native state the window moves with them.
fn transform_kind(kind: Kind) -> bool {
    matches!(kind, Kind::Row | Kind::Col | Kind::Box | Kind::Text | Kind::Icon | Kind::Vector | Kind::Markdown | Kind::List)
}

/// Shows node `id`'s props change through its live transform, if it has one; true when that is all
/// the change needs, so its window needn't build again: `only_transform` (nothing but `x`, `y`,
/// `scale`, `opacity` and `motion` changed), every moved one bound by the last build, landing at
/// once or under the spring they're bound with, and opacity not going to or from 0 (which changes
/// what the element is: unseen ones take no presses). A node starts one when the host first moves
/// only those at once; the build that follows binds them. Called for every props change of a node,
/// so the bound values always follow the props, whoever sets them.
pub fn live_props(id: u32, kind: Kind, old: &Props, new: &Props, only_transform: bool, inherited: &dyn Fn() -> Option<rune::Spring>) -> bool {
    let moved = transform_moved(old, new);
    let crosses = (old.opacity == Some(0.0)) != (new.opacity == Some(0.0));
    LIVE.with_borrow_mut(|m| {
        let motion = if m.contains_key(&id) || (only_transform && moved != 0) { transform_motion(new, inherited) } else { None };
        let Some(l) = m.get_mut(&id) else {
            if only_transform && motion.is_none() && moved != 0 && transform_kind(kind) {
                m.insert(
                    id,
                    LiveTransform {
                        offset: rune::Live::new([new.x.unwrap_or(0.0), new.y.unwrap_or(0.0)]),
                        scale: rune::Live::new(new.scale.unwrap_or(1.0)),
                        opacity: rune::Live::new(new.opacity.unwrap_or(1.0)),
                        want: moved,
                        bound: 0,
                        bound_motion: None,
                        motion: None,
                    },
                );
            }
            return false;
        };
        // Only what moved: publishing a value that stayed would cut short the glide it is on.
        let offset = [new.x.unwrap_or(0.0), new.y.unwrap_or(0.0)];
        let (scale, opacity) = (new.scale.unwrap_or(1.0), new.opacity.unwrap_or(1.0));
        if motion.is_none() {
            if moved & LIVE_OFFSET != 0 {
                l.offset.snap(offset);
            }
            if moved & LIVE_SCALE != 0 {
                l.scale.snap(scale);
            }
            if moved & LIVE_OPACITY != 0 {
                l.opacity.snap(opacity);
            }
            if only_transform {
                l.want |= moved;
            }
        } else {
            if moved & LIVE_OFFSET != 0 {
                l.offset.set(offset);
            }
            if moved & LIVE_SCALE != 0 {
                l.scale.set(scale);
            }
            if moved & LIVE_OPACITY != 0 {
                l.opacity.set(opacity);
            }
            if moved != 0 {
                l.motion = motion;
            }
        }
        let bound = moved & !l.bound == 0;
        let smoothed = motion.is_none() || moved == 0 || l.bound_motion == motion;
        only_transform && moved != 0 && !crosses && bound && smoothed && !motion_differs(old, new)
    })
}

/// Binds node `id`'s live transform to its element, if it has one and nothing else of the
/// element's moves the same properties (`free`).
fn attach_live(e: El, id: u32, kind: Kind, p: &Props, free: bool) -> El {
    LIVE.with_borrow_mut(|m| {
        let Some(l) = m.get_mut(&id) else { return e };
        if !free || !transform_kind(kind) || p.loop_.is_some() {
            l.bound = 0;
            return e;
        }
        // What its presence moves as it comes and goes stays the presence's; a hidden element's
        // opacity is its `hidden`'s, and a scroll indicator's is the indicator's.
        let mut owned = presence_moves(p.enter.as_ref()) | presence_moves(p.exit.as_ref());
        if p.hidden || p.scroll_indicator.is_some() {
            owned |= LIVE_OPACITY;
        }
        l.bound = l.want & !owned;
        l.bound_motion = l.motion;
        // A live scale multiplies the element's own, which it takes over: the built one stays 1.
        let mut e = if l.bound & LIVE_SCALE != 0 { e.scale(1.0) } else { e };
        match l.motion {
            Some(s) => {
                if l.bound & LIVE_OFFSET != 0 {
                    e = e.live_offset(l.offset.smooth(s));
                }
                if l.bound & LIVE_SCALE != 0 {
                    e = e.live_scale(l.scale.smooth(s));
                }
                if l.bound & LIVE_OPACITY != 0 {
                    e = e.live_opacity(l.opacity.smooth(s));
                }
            }
            None => {
                if l.bound & LIVE_OFFSET != 0 {
                    e = e.live_offset(&l.offset);
                }
                if l.bound & LIVE_SCALE != 0 {
                    e = e.live_scale(&l.scale);
                }
                if l.bound & LIVE_OPACITY != 0 {
                    e = e.live_opacity(&l.opacity);
                }
            }
        }
        e
    })
}

/// Which transform props an `enter` or `exit` presence animates: none for an identity effect (as
/// `{ opacity: 1 }`, a presence that only keeps the element whole) or the `none` preset.
fn presence_moves(p: Option<&crate::props::PresenceP>) -> u8 {
    match p {
        None => 0,
        Some(crate::props::PresenceP::Preset(name)) if name == "none" => 0,
        Some(crate::props::PresenceP::Preset(_)) => LIVE_OFFSET | LIVE_SCALE | LIVE_OPACITY,
        Some(crate::props::PresenceP::Effect(fx)) => {
            let mut m = 0;
            if fx.x.is_some_and(|x| x != 0.0) || fx.y.is_some_and(|y| y != 0.0) {
                m |= LIVE_OFFSET;
            }
            if fx.scale.is_some_and(|s| s != 1.0) {
                m |= LIVE_SCALE;
            }
            if fx.opacity.is_some_and(|o| o != 1.0) {
                m |= LIVE_OPACITY;
            }
            m
        }
    }
}

pub fn forget_live(n: u32) {
    LIVE.with_borrow_mut(|m| m.remove(&n));
}
/// Whether `r`'s size differs from what node `n` last reported; records it.
fn size_changed(n: u32, r: [f32; 4]) -> bool {
    SIZES.with_borrow_mut(|m| m.insert(n, [r[2], r[3]]) != Some([r[2], r[3]]))
}

fn size_event(n: u32, r: [f32; 4]) {
    if size_changed(n, r) {
        element_event(n, "size", json!({ "w": r[2], "h": r[3] }), None);
    }
}

/// Whether `n`'s build is reused while its version holds. An element with an `id`, and any
/// element holding others: the 200 rows of a chat view rebuilt every frame cost the window more
/// than everything else in it. Text stays out unless it has an id: it takes its style from its
/// parent, which can change without it. A bare leaf builds about as fast as it would look up.
fn memoized(n: &Node) -> bool {
    n.props.id.is_some() || (!n.children.is_empty() && n.kind != Kind::Text)
}

pub fn build(s: &Win, eng: &Engine, id: u32) -> El {
    let Some(n) = eng.tree.get(id) else { return el() };
    if !OVER.get() && memoized(n) && !eng.tree.live_above.contains(&id) && !matches!(n.kind, Kind::Input | Kind::Video | Kind::Audio | Kind::Webview) {
        let key = rune_key(id, &n.props);
        let hash = (if WHOLE.get() { n.ver ^ (1 << 63) } else { n.ver }) ^ crate::motion::memo_bits();
        // What it builds depends on the text scale it builds under, too.
        let hash = hash ^ ((text::scale_under(&n.props).to_bits() as u64) << 31);
        return rune::memo::memo_with_hash(key, hash, || build_node(s, eng, id, n));
    }
    build_node(s, eng, id, n)
}

pub fn children(s: &Win, eng: &Engine, id: u32, n: &Node, mut e: El) -> El {
    let toward_web: Vec<(usize, i16)> = if eng.tree.web_above.is_empty() {
        Vec::new()
    } else {
        n.children
            .iter()
            .enumerate()
            .filter_map(|(i, c)| eng.tree.get(*c).filter(|x| x.kind == Kind::Webview || eng.tree.web_above.contains(c)).map(|x| (i, paint_order(&x.props))))
            .collect()
    };
    let morph = crate::fx::morph_spring(&n.props);
    let kin_morph = morph.is_some() && crate::fx::is_kin_morph(eng, &n.props);
    let absorbed = eng.tree.morph_absorbed.contains(&id);
    let releasing = !absorbed && eng.tree.morph_releasing.contains_key(&id);
    // A menu or popover whose glass grows out of its button: its content rides in the blob, moved
    // every frame by `fx::Comp` on the glass's own clock, inside a box clipped to the blob.
    let rides = morph.is_some() && !kin_morph;
    // When a menu morphing out of its button (one glass, `fx::unified_trigger`) wraps one child
    // with no own enter/exit, bind its fade on `ride_clip` so the continuous rounded clip and
    // opacity compose in one isolated group instead of two.
    let ride_opacity_on_clip = rides
        && crate::fx::unified_trigger(&eng.tree, id).is_some()
        && n.children.len() == 1
        && eng.tree.get(n.children[0]).is_some_and(|c| !c.props.lifted() && c.props.enter.is_none() && c.props.exit.is_none());
    let mut inner = rides.then(|| {
        let w = match n.kind {
            Kind::Row => row(),
            Kind::Col | Kind::Window => col(),
            _ => el(),
        };
        let closing = eng.tree.closing.contains_key(&id);
        let clipped = closing || !crate::fx::ride_settled(id);
        // Lazily: a closing popover may have no children left.
        let opacity_node = n.children.first().copied().filter(|_| ride_opacity_on_clip);
        let w = crate::fx::ride_clip(style::apply(w, &inner_layout(&n.props)), id, n.props.radius.unwrap_or(0.0), clipped, opacity_node);
        // A popover that isn't its button's own glass lets its content go at once as it closes,
        // as `build_node` does for other closing glass.
        if closing && crate::fx::unified_trigger(&eng.tree, id).is_none() {
            w.child_exit(rune::Transition::opacity().springs(rune::SpringPair::new(CONTENT_OUT, CONTENT_OUT)))
        } else {
            w
        }
    });
    for (i, c) in n.children.iter().enumerate() {
        let Some(child) = eng.tree.get(*c) else {
            let ce = build(s, eng, *c);
            match inner.take() {
                Some(w) => inner = Some(w.child(ce)),
                None => e = e.child(ce),
            }
            continue;
        };
        if child.props.lifted() {
            continue;
        }
        let p = &child.props;
        let positioned = p.absolute.is_some() || p.inset.is_some() || paint_order(p) != 0;
        let over = (positioned
            && !toward_web.iter().any(|(j, _)| *j == i)
            && toward_web.iter().any(|(j, order)| paint_order(p) > *order || (paint_order(p) == *order && i > *j)))
            || (!eng.tree.web_above.contains(c) && raised_over_web(p));
        let mut ce = if over { build_over(s, eng, *c) } else { build(s, eng, *c) };
        if rides && p.enter.is_none() && p.exit.is_none() {
            ce = crate::fx::ride(ce, *c, !ride_opacity_on_clip);
        } else if let Some(spring) = morph.filter(|_| kin_morph && p.enter.is_none() && p.exit.is_none()) {
            ce = reveal_kin(ce, spring);
        } else if absorbed {
            // Gone at once, as UIKit's button icon is when its menu starts out of it.
            ce = ce.opacity(0.0).scale(0.65);
            if p.motion.is_none() {
                ce = ce.motion(rune::Spring::new(0.02, 0.0));
            }
        } else if releasing {
            ce = ce.opacity(p.opacity.unwrap_or(1.0)).scale(p.scale.unwrap_or(1.0));
            if p.motion.is_none() {
                ce = ce.motion(rune::Spring::new(0.105, 0.0));
            }
        }
        match inner.take() {
            Some(w) => inner = Some(w.child(ce)),
            None => e = e.child(ce),
        }
    }
    match inner {
        Some(w) => e.child(w),
        None => e,
    }
}

/// Whether `id` is a menu or popover growing out of its button, whose content rides in a box of
/// its own (`children`).
fn rides(eng: &Engine, p: &Props) -> bool {
    crate::fx::morph_spring(p).is_some() && !crate::fx::is_kin_morph(eng, p)
}

/// How a riding menu lays out its content: the box the content rides in takes it over, filling the
/// menu (a popover of fixed height keeps its scrolling list inside it) and hugging its content when
/// the menu does.
fn inner_layout(p: &Props) -> Props {
    Props {
        grow: Some(1.0),
        basis: Some(crate::props::Size::Str("auto".into())),
        shrink: true,
        min_w: Some(crate::props::Size::Pt(0.0)),
        min_h: Some(crate::props::Size::Pt(0.0)),
        self_align: Some("stretch".into()),
        pad: p.pad,
        px: p.px,
        py: p.py,
        pt: p.pt,
        pr: p.pr,
        pb: p.pb,
        pl: p.pl,
        gap: p.gap,
        row_gap: p.row_gap,
        align: p.align.clone(),
        justify: p.justify.clone(),
        center: p.center,
        wrap: p.wrap,
        columns: p.columns,
        dir: p.dir.clone(),
        ..Props::default()
    }
}

/// A riding menu itself, its content's layout left to the box inside (`inner_layout`).
fn outer_layout(p: &Props) -> Props {
    Props { pad: None, px: None, py: None, pt: None, pr: None, pb: None, pl: None, gap: None, row_gap: None, align: None, justify: None, center: false, wrap: false, columns: None, ..crate::fx::without_chrome(p) }
}

/// Before building `window`: the lowest layer order its pages paint at. A page's order is that of
/// its nearest lifted (`fixed`, anchored) or layer-raised (`raise: { order }`) ancestor; one in the
/// window's own flow paints under every layer.
pub fn set_web_floor(eng: &Engine, window: u32) {
    let floor = if eng.tree.web_above.is_empty() {
        None
    } else {
        eng.tree
            .live
            .iter()
            .filter(|&&l| eng.tree.get(l).is_some_and(|n| n.kind == Kind::Webview) && eng.tree.window_of(l) == Some(window))
            .map(|&l| web_layer_order(eng, l))
            .min()
    };
    WEB_FLOOR.set(floor);
}

fn web_layer_order(eng: &Engine, web: u32) -> i16 {
    let mut id = web;
    for _ in 0..4096 {
        let Some(n) = eng.tree.get(id) else { break };
        if n.props.lifted() || matches!(n.props.raise, Some(crate::props::RaiseP::Layer { .. })) {
            return paint_order(&n.props);
        }
        if n.parent == 0 || n.kind == Kind::Window {
            break;
        }
        id = n.parent;
    }
    i16::MIN
}

/// Whether `p` is raised to a window layer (`raise: { order }`, keeping its place in the tree)
/// above a page of its window: CSS would paint it over that page, as it does a `fixed` layer.
fn raised_over_web(p: &Props) -> bool {
    match (p.raise.as_ref(), WEB_FLOOR.get()) {
        (Some(crate::props::RaiseP::Layer { order }), Some(floor)) => *order > floor,
        _ => false,
    }
}

/// Builds an element CSS would paint over a webview (a positioned later sibling of the
/// webview or of an ancestor, or one with a higher paint order; a fixed layer).
pub fn build_over(s: &Win, eng: &Engine, id: u32) -> El {
    let was = OVER.replace(true);
    let e = build(s, eng, id);
    OVER.set(was);
    e
}

pub fn paint_order(p: &Props) -> i16 {
    match p.raise {
        Some(crate::props::RaiseP::Order(n) | crate::props::RaiseP::Layer { order: n }) => n,
        _ => 0,
    }
}

/// Whether the element itself draws something (rather than only holding children).
fn paints(kind: Kind, p: &Props) -> bool {
    !matches!(kind, Kind::Row | Kind::Col | Kind::Box | Kind::Window | Kind::List)
        || p.fill.is_some()
        || p.gradient.is_some()
        || p.radial.is_some()
        || p.border.is_some()
        || p.shadows.as_ref().is_some_and(|s| !s.is_empty())
        || p.backdrop_blur.is_some()
}

/// Whether the page under the element shows through it: it blurs what's behind it or its
/// fill is translucent, as a CSS `backdrop-filter` or a translucent background over a page.
fn sees_through(p: &Props) -> bool {
    p.backdrop_blur.is_some_and(|b| b > 0.0) || p.fill.as_ref().is_some_and(|c| c.0.a < 1.0)
}

/// Content inside a `kin` group pinch-off (e.g. scroll-to-bottom button budding out of the
/// composer): rides upward centered inside the emerging glass droplet while scaling & fading cleanly.
pub fn reveal_kin(e: El, spring: rune::Spring) -> El {
    let bud = rune::Transition::offset(0.0, 48.0)
        .combined(rune::Transition::scale(0.42).allow_small_scale())
        .combined(rune::Transition::opacity());
    let e = e.transition(bud.springs(rune::SpringPair::new(spring, CONTENT_OUT))).enter_delay(0.025);
    #[cfg(any(target_os = "ios", target_os = "android"))]
    let e = e.fade_through();
    e
}

/// A `morphFrom` glass's border and shadows, which only fit its own shape: they come in as the
/// glass nears it.
pub fn reveal_chrome(e: El, spring: rune::Spring) -> El {
    let fade = rune::Spring::new((spring.duration * 0.35).max(0.01), 0.0);
    e.transition(rune::Transition::opacity().springs(rune::SpringPair::new(fade, CONTENT_OUT))).enter_delay(spring.duration * 0.5)
}

/// How fast a closing `morphFrom` glass's content goes, ahead of the glass shrinking back.
const CONTENT_OUT: rune::Spring = rune::Spring::new(0.045, 0.0);

/// A closing `morphFrom` element (`Tree::closing`): its glass morphing back, nothing to press,
/// focus or dismiss.
fn closing_props(id: u32, p: &crate::props::Props) -> crate::props::Props {
    let mut c = p.clone();
    if let Some([w, h]) = crate::fx::whole_size(id) {
        (c.w, c.h, c.min_h, c.max_h) = (Some(Size::Pt(w)), Some(Size::Pt(h)), None, None);
        (c.min_w, c.max_w) = (None, None);
    }
    c.modal = None;
    c.inert = true;
    c.focusable = false;
    c.auto_focus = false;
    c.tab_index = None;
    c.keys.clear();
    c.on.clear();
    c.enter = None;
    c.exit = None;
    crate::fx::without_chrome(&c)
}

/// A unified morph trigger while absorbed into its open/morphing menu: keeps layout & fx slot
/// intact while suppressing any own fill/hover/border/shadow behind the morphing surface.
fn absorbed_props(p: &crate::props::Props) -> crate::props::Props {
    let mut c = crate::fx::without_chrome(p);
    c.fill = None;
    c.gradient = None;
    c.radial = None;
    c.hover = None;
    c
}

fn build_node(s: &Win, eng: &Engine, id: u32, n: &Node) -> El {
    let prev = text::enter(&n.props);
    let e = build_node_scaled(s, eng, id, n);
    text::leave(prev);
    e
}

fn build_node_scaled(s: &Win, eng: &Engine, id: u32, n: &Node) -> El {
    let held;
    #[cfg(any(target_os = "ios", target_os = "android"))]
    let stage_base: Option<Props>;
    let closing = eng.tree.closing.contains_key(&id);
    let absorbed = !closing && eng.tree.morph_absorbed.contains(&id);
    let p = if closing {
        #[cfg(any(target_os = "ios", target_os = "android"))]
        {
            stage_base = None;
        }
        held = closing_props(id, &n.props);
        &held
    } else if absorbed || n.props.keyboard.is_some() || n.props.stage.is_some() {
        let mut p = if absorbed { std::borrow::Cow::Owned(absorbed_props(&n.props)) } else { std::borrow::Cow::Borrowed(&*n.props) };
        if let Some(k) = n.props.keyboard {
            crate::windows::note_keyboard_rider(id);
            p = std::borrow::Cow::Owned(k.apply(&p, crate::windows::keyboard_live()));
        }
        #[cfg(any(target_os = "ios", target_os = "android"))]
        if let Some(st) = &n.props.stage {
            let base = p.into_owned();
            let stripped = crate::windows::strip_stage_props(&base, st);
            stage_base = Some(base);
            p = std::borrow::Cow::Owned(stripped);
        } else {
            stage_base = None;
        }
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        if let Some(st) = &n.props.stage {
            crate::windows::note_stage_rider(id);
            let (v, sign) = crate::windows::stage_live();
            p = std::borrow::Cow::Owned(st.apply(&p, v, sign));
        }
        held = p.into_owned();
        &held
    } else {
        #[cfg(any(target_os = "ios", target_os = "android"))]
        {
            stage_base = None;
        }
        &*n.props
    };
    if n.kind == Kind::Input {
        #[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(unused_mut))]
        let mut e = crate::input::build(s, id, p);
        #[cfg(any(target_os = "ios", target_os = "android"))]
        if let (Some(base), Some(st)) = (stage_base.as_ref(), n.props.stage.as_ref()) {
            e = crate::windows::attach_stage(e, id, n.kind, base, st);
        }
        #[cfg(feature = "webview")]
        if OVER.get() && !p.hidden {
            return crate::webview::over(e, s.node, id, p.corners.unwrap_or([p.radius.unwrap_or(0.0); 4]), true, sees_through(p));
        }
        return e;
    }
    let over = OVER.get();
    let unseen = p.hidden || p.opacity == Some(0.0);
    let marks = over && !unseen && paints(n.kind, p) && n.kind != Kind::Webview;
    let hits = over && !unseen && !marks && n.kind != Kind::Webview;
    if over && (marks || unseen) {
        OVER.set(false);
    }
    let whole = WHOLE.get();
    let asks_presence = p.enter.is_some() || p.exit.is_some();
    WHOLE.set(style::lands_whole(p) || (whole && !asks_presence));
    let e = build_kind(s, eng, id, n, p);
    WHOLE.set(whole);
    OVER.set(over);
    let e = if rides(eng, p) {
        style::apply(e, &outer_layout(p))
    } else if !closing && crate::fx::morphs(p) {
        style::apply(e, &crate::fx::without_chrome(p))
    } else if n.kind == Kind::Icon && p.rotate.is_some() && p.origin.is_none() {
        let mut p_no_rot = p.clone();
        p_no_rot.rotate = None;
        style::apply(e, &p_no_rot)
    } else {
        style::apply(e, p)
    };
    let mut e = handlers(e, id, p, false);
    #[cfg(any(target_os = "ios", target_os = "android"))]
    if let (Some(base), Some(st)) = (stage_base.as_ref(), n.props.stage.as_ref()) {
        e = crate::windows::attach_stage(e, id, n.kind, base, st);
    }
    if let Some(indicator) = &p.scroll_indicator {
        e = crate::scroll_indicator::attach(e, id, indicator);
    }
    #[cfg(any(target_os = "ios", target_os = "android"))]
    if marks {
        e = crate::webview::over(e, s.node, id, p.corners.unwrap_or([p.radius.unwrap_or(0.0); 4]));
    }
    #[cfg(feature = "webview")]
    if eng.tree.clippers.contains(&id) {
        e = crate::webview::clipper(e, id, if p.scroll_x || p.scroll_y { 0.0 } else { p.clip.unwrap_or(0.0) });
    } else if marks || hits {
        e = crate::webview::over(e, s.node, id, p.corners.unwrap_or([p.radius.unwrap_or(0.0); 4]), marks, marks && sees_through(p));
    }
    if !closing && ((p.enter.is_none() && (crate::fx::morphs(p) || crate::fx::has_glass(p))) || (whole && !asks_presence)) {
        e = e.transition(rune::Transition::none());
    }
    if closing {
        // A menu going back into its button keeps its rows riding in the shrinking glass
        // (`fx::move_content`); other closing glass just fades its content.
        e = e.transition(rune::Transition::none());
        if crate::fx::unified_trigger(&eng.tree, id).is_none() {
            e = e.child_exit(rune::Transition::opacity().springs(rune::SpringPair::new(CONTENT_OUT, CONTENT_OUT)));
        }
    }
    // Free when nothing else moves it: no morph, ride, keyboard or stage of its own, and no parent
    // that restyles its children (a riding or morphing menu's content, an absorbed trigger's).
    let parent_moves = eng.tree.get(n.parent).is_some_and(|q| rides(eng, &q.props) || crate::fx::morph_spring(&q.props).is_some() || eng.tree.morph_absorbed.contains(&n.parent));
    let free = !closing && !absorbed && !parent_moves && n.props.keyboard.is_none() && n.props.stage.is_none() && !rides(eng, &n.props) && !crate::fx::morphs(p) && !eng.tree.fx.contains(&id);
    let e = attach_live(e, id, n.kind, p, free);
    e.key(rune_key(id, p))
}

fn build_kind(s: &Win, eng: &Engine, id: u32, n: &Node, p: &Props) -> El {
    match n.kind {
        Kind::Row => crate::fx::over(children(s, eng, id, n, crate::fx::under(row(), id, p, rides(eng, &n.props))), id, p),
        Kind::Col | Kind::Window => crate::fx::over(children(s, eng, id, n, crate::fx::under(col(), id, p, rides(eng, &n.props))), id, p),
        Kind::Box => crate::fx::over(children(s, eng, id, n, crate::fx::under(el(), id, p, rides(eng, &n.props))), id, p),
        Kind::Text => match eng.tree.get(n.parent).filter(|x| x.kind != Kind::Text).and_then(|x| text::inherit(p, &x.props)) {
            Some(inherited) => text::build(&inherited),
            None => text::build(p),
        },
        Kind::Input => crate::input::build(s, id, p),
        Kind::Image => media::image(eng, id, p),
        Kind::Icon => media::icon(p),
        Kind::Vector => media::vector(id, p),
        Kind::Surface => crate::surface::build(eng, id, p),
        Kind::HtmlPage => crate::html_page::build(eng, id, p),
        Kind::RunePage => crate::rune_page::build(s, eng, id, n, p),
        Kind::Video => media::video(id, p),
        Kind::Audio => media::audio(id, p),
        Kind::Markdown => media::markdown(id, p),
        #[cfg(feature = "webview")]
        Kind::Webview => crate::webview::slot(id),
        #[cfg(any(target_os = "ios", target_os = "android"))]
        Kind::Webview => crate::webview::slot(s, id, p),
        #[cfg(not(any(feature = "webview", target_os = "ios", target_os = "android")))]
        Kind::Webview => el(),
        Kind::List => list(id, n),
    }
}

fn list(id: u32, n: &Node) -> El {
    let count = n.children.len();
    let est = n.props.estimate.unwrap_or(64.0);
    // Rows are built later, when they scroll into view, at the text scale the list is under.
    let scale = text::scale();
    let mut e = col();
    match &n.props.growth {
        Some(crate::props::GrowthP::On(false)) => e = e.growth(GrowthSpec { spring: crate::style::spring(0.0, 0.0), edge: rune::edge::NO_MASK }),
        Some(crate::props::GrowthP::Spec(g)) => e = e.growth(growth_spec(g)),
        _ => e = e.growth(GrowthSpec::default()),
    }
    let mut e = e.virtual_rows(
        count,
        est,
        move |_s: &Win, i| -> Cow<'_, str> {
            crate::engine::read(|eng| {
                let child = eng.tree.get(id).and_then(|l| l.children.get(i).copied()).unwrap_or(0);
                let key = eng.tree.get(child).map(|c| rune_key(child, &c.props)).unwrap_or_else(|| format!("n{child}"));
                Cow::Owned(key)
            })
        },
        move |s: &Win, i| {
            crate::engine::read(|eng| {
                let child = eng.tree.get(id).and_then(|l| l.children.get(i).copied()).unwrap_or(0);
                text::with_scale(scale, || build(s, eng, child))
            })
        },
    );
    if let Some((o, edge)) = n.props.overscan {
        e = e.virtual_overscan(o, edge);
    }
    if n.props.listens("visibleRows") {
        e = e.on_visible_rows(move |_s: &mut Win, r: std::ops::Range<usize>| {
            element_event(id, "visibleRows", json!({ "first": r.start, "last": r.end.saturating_sub(1), "end": r.end }), None);
            false
        });
    }
    e.virtual_rows_version(n.ver ^ ((scale.to_bits() as u64) << 31))
}

fn growth_spec(g: &crate::props::GrowthSpecP) -> GrowthSpec {
    let mut spec = GrowthSpec::default();
    if g.dur.is_some() || g.bounce.is_some() {
        spec.spring = crate::style::spring(g.dur.unwrap_or(0.3), g.bounce.unwrap_or(0.0));
    }
    let edges = rune::edge::ALL;
    if let Some(name) = g.edge.as_deref() {
        let want = match name {
            "fastFeather" => "fast-feather",
            "none" => "no-mask",
            "wordFade" => "word-fade",
            n => n,
        };
        if let Some(e) = edges.iter().find(|e| e.name == want) {
            spec.edge = *e;
        }
    }
    if let Some(clip) = g.clip {
        spec.edge.clip = clip;
    }
    spec
}

/// Wires every handler the element listens to (`props.on`).
pub fn handlers(mut e: El, n: u32, p: &Props, is_input: bool) -> El {
    for name in &p.on {
        e = match name.as_str() {
            // Return presses a focused control as Space does, as a DOM button's does.
            "press" => {
                let e = e.on_press(move |_s: &mut Win, tx: &mut Tx| {
                    let keys = tx.by_keys();
                    element_event(n, "press", json!({ "keys": keys }), Some(tx))
                }).press_on_return();
                if p.press_on_down { e.press_on_down() } else { e }
            }
            "doublePress" => e.on_double_press(move |_s: &mut Win, tx: &mut Tx| {
                // Where the second press landed, in the element's own points (a double tap zooms there).
                let at = tx.press_point().map(|p| json!({ "x": p.x, "y": p.y })).unwrap_or_else(|| json!({}));
                element_event(n, "doublePress", at, Some(tx))
            }),
            "contextMenu" => e.on_secondary_press(move |_s: &mut Win, at: rune::PointerPress, tx: &mut Tx| {
                element_event(n, "contextMenu", json!({ "x": at.x, "y": at.y }), Some(tx))
            }),
            "hover" => e.on_hover_change(move |_s: &mut Win, inside: bool, tx: &mut Tx| element_event(n, "hover", json!({ "inside": inside }), Some(tx))),
            "focus" => e.on_focus_change(move |_s: &mut Win, focused: bool, tx: &mut Tx| {
                element_event(n, "focus", json!({ "focused": focused, "visible": tx.focus_visible() }), Some(tx))
            }),
            "focusWithin" => e.on_focus_within_change(move |_s: &mut Win, within: bool, tx: &mut Tx| {
                element_event(n, "focusWithin", json!({ "within": within }), Some(tx))
            }),
            // On a webview this takes the place of its slot's own layout handler (`webview::slot`).
            // One layout handler per element serves both `layout` (every rect change) and `size`
            // (size changes only): a second `on_layout` would replace the first. A report only
            // tells TS, whose answer comes back as ops (`live_only`): inside a scroll viewport
            // it comes every frame, and the view would otherwise be built again each time.
            "layout" => {
                let sized = p.on.iter().any(|h| h == "size");
                e.on_layout_tx(move |s: &mut Win, r: [f32; 4], tx: &mut Tx| {
                    tx.live_only();
                    #[cfg(feature = "webview")]
                    crate::webview::laid_out(n, s.node, r);
                    crate::media::laid_out(n, s.node, r, tx);
                    element_event(n, "layout", json!({ "x": r[0], "y": r[1], "w": r[2], "h": r[3] }), None);
                    if sized {
                        size_event(n, r);
                    }
                })
            }
            "size" if p.on.iter().any(|h| h == "layout") => e,
            "size" => e.on_layout_tx(move |s: &mut Win, r: [f32; 4], tx: &mut Tx| {
                tx.live_only();
                #[cfg(feature = "webview")]
                crate::webview::laid_out(n, s.node, r);
                crate::media::laid_out(n, s.node, r, tx);
                size_event(n, r);
            }),
            "farFromBottom" => {
                let min = p.far_from_bottom.unwrap_or(180.0);
                e.on_far_from_bottom(min, move |_s: &mut Win, far: bool| element_event(n, "farFromBottom", json!({ "far": far }), None))
            }
            "atBottom" => e
                .on_at_bottom(move |_s: &mut Win, at: bool| element_event(n, "atBottom", json!({ "atBottom": at }), None)),
            "dropFiles" => e.on_drop_files(move |_s: &mut Win, paths: &[std::path::PathBuf], tx: &mut Tx| {
                let paths: Vec<String> = paths.iter().map(|p| p.to_string_lossy().into_owned()).collect();
                element_event(n, "dropFiles", json!({ "paths": paths }), Some(tx))
            }),
            "dropHover" => e.on_drop_hover(move |_s: &mut Win, over: bool, tx: &mut Tx| element_event(n, "dropHover", json!({ "over": over }), Some(tx))),
            "link" => e.on_link(move |_s: &mut Win, href: &str, tx: &mut Tx| element_event(n, "link", json!({ "href": href }), Some(tx))),
            "edgeDrag" => {
                let zones = p.edge_drag.unwrap_or_default();
                let mut e = e;
                for (edge, width, side) in [(rune::SwipeEdge::Left, zones.left, "left"), (rune::SwipeEdge::Right, zones.right, "right")] {
                    let Some(width) = width else { continue };
                    let stage = p.stage_drag.clone();
                    e = e.on_edge_drag(edge, width, move |_s: &mut Win, d: &mut rune::Drag, tx: &mut Tx| {
                        match stage.as_deref() {
                            Some("open") => {
                                tx.live_only();
                                return crate::windows::stage_open_drag(d.phase, d.dx, if side == "left" { 1.0 } else { -1.0 }, d.cancelled());
                            }
                            Some("close") => {
                                tx.live_only();
                                return crate::windows::stage_close_drag(d.phase, d.dx, d.dy, d.cancelled());
                            }
                            _ => {}
                        }
                        // Only tells TS, whose answer comes back as ops: nothing here changes what the
                        // view builds, and building it again after each finger move cost the window a
                        // build and a commit every frame of a gesture.
                        tx.live_only();
                        let phase = match d.phase {
                            rune::Phase::Down => "start",
                            rune::Phase::Move => "move",
                            rune::Phase::Up => "end",
                        };
                        element_event(n, "edgeDrag", json!({ "phase": phase, "dx": d.dx, "dy": d.dy, "x": d.x, "y": d.y, "edge": side, "cancelled": d.cancelled() }), Some(tx))
                    });
                }
                e
            }
            "magnify" => e.on_magnify(move |_s: &mut Win, m: rune::MagnifyEvent, tx: &mut Tx| {
                // Only tells TS (as `drag` does).
                tx.live_only();
                let phase = match m.phase {
                    rune::GesturePhase::Began => "start",
                    rune::GesturePhase::Moved => "move",
                    rune::GesturePhase::Ended => "end",
                };
                element_event(n, "magnify", json!({ "phase": phase, "delta": m.delta, "x": m.x, "y": m.y, "wheel": m.wheel }), Some(tx));
                true
            }),
            "drag" if p.stage_drag.as_deref() == Some("close") => {
                e.on_drag(move |_s: &mut Win, d: &mut rune::Drag, tx: &mut Tx| {
                    tx.live_only();
                    crate::windows::stage_close_drag(d.phase, d.dx, d.dy, d.cancelled())
                })
            }
            "drag" if p.scroll_handoff => e.data(HandoffTarget { key: rune_key(n, p), node: n }),
            "drag" => {
                #[cfg(any(target_os = "ios", target_os = "android"))]
                let e = e.data(OwnDrag { key: rune_key(n, p) });
                e.on_drag(move |_s: &mut Win, d: &mut rune::Drag, tx: &mut Tx| {
                    // Only tells TS, whose answer comes back as ops (`live_only`): built again after
                    // each move, the window paid a build and a commit every frame of a drag.
                    tx.live_only();
                    let phase = match d.phase {
                        rune::Phase::Down => "start",
                        rune::Phase::Move => "move",
                        rune::Phase::Up => "end",
                    };
                    element_event(n, "drag", json!({ "phase": phase, "dx": d.dx, "dy": d.dy, "x": d.x, "y": d.y, "cancelled": d.cancelled() }), Some(tx))
                })
            }
            _ => e,
        };
    }
    if p.selection_group {
        e = e.selection_group(true);
    }
    if (p.selection_group || p.selectable) && !is_input {
        e = e.on_selection_change(move |s: &mut Win, change: &rune::SelectionChange, tx: &mut Tx| {
            crate::windows::note_selection_change(s.node, n, change, tx);
        });
    }
    if p.scroll_x || p.scroll_y {
        let listens = p.listens("scroll");
        let key = rune_key(n, p);
        let last = std::cell::Cell::new([f32::NAN; 4]);
        let follow = p.stick_bottom;
        #[cfg(any(target_os = "ios", target_os = "android"))]
        let at = {
            let at: std::sync::Arc<[std::sync::atomic::AtomicU32; 4]> = std::sync::Arc::new(std::array::from_fn(|_| std::sync::atomic::AtomicU32::new(f32::NAN.to_bits())));
            e = e.data(ScrollAt { key: key.clone(), x: p.scroll_x, y: p.scroll_y, at: at.clone() });
            at
        };
        e = e.on_scroll_offset(move |pos: rune::ScrollPos| {
            #[cfg(any(target_os = "ios", target_os = "android"))]
            for (cell, v) in at.iter().zip([pos.offset[0], pos.offset[1], pos.max[0], pos.max[1]]) {
                cell.store(v.to_bits(), std::sync::atomic::Ordering::Relaxed);
            }
            crate::scroll_indicator::scrolled(&key, &pos, follow);
            let now = [pos.offset[0], pos.offset[1], pos.max[0], pos.max[1]];
            if now == last.get() {
                return;
            }
            last.set(now);
            let by_hand = matches!(pos.source, rune::ScrollSource::Direct);
            crate::swap_view::scrolled(n, now, by_hand);
            crate::control::note_scroll_max(&key, pos.max[1]);
            if listens {
                element_event(n, "scroll", json!({ "x": pos.offset[0], "y": pos.offset[1], "maxX": pos.max[0], "maxY": pos.max[1], "viewport": pos.viewport, "byHand": by_hand }), None);
            }
        });
    }
    if let Some(m) = p.modal {
        let listens = p.listens("dismiss");
        e = e.modal(m.click_outside, move |_s: &mut Win| {
            if listens {
                element_event(n, "dismiss", json!({}), None)
            }
        });
        if m.wheel_outside {
            e = e.modal_wheel_outside(true);
        }
        if m.return_focus == Some(false) {
            e = e.modal_return_focus(false);
        }
    }
    if !p.keys.is_empty() && !is_input {
        let chords = keys::Chords::new(&p.keys);
        e = e.on_key(move |_s: &mut Win, ev: &rune::KeyEvent, tx: &mut Tx| chords.take(n, ev, tx));
        if let Some(taps) = keys::ModifierTaps::new(&p.keys) {
            e = e.on_physical_input(move |_s: &mut Win, ev: &rune::PhysicalInput, tx: &mut Tx| taps.input(n, ev, tx));
        }
    }
    if let Some(d) = &p.drag_out {
        let paths: Vec<std::path::PathBuf> = d.paths.iter().map(std::path::PathBuf::from).collect();
        let text = d.text.clone();
        e = e.drag_out(move |_s: &Win| {
            if !paths.is_empty() {
                Some(paths.iter().fold(rune::DragItem::new(), |d, p| d.file(p.clone())))
            } else {
                text.as_ref().map(|t| rune::DragItem::new().text(t.clone()))
            }
        });
    }
    if let Some(exts) = &p.drop_exts {
        let exts: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
        e = e.accepts_extensions(&exts);
    }
    e
}

/// Selection of a text field in UTF-16 units: `(start, end)`.
pub fn selection16(edit: &rune::TextEdit) -> (usize, usize) {
    let (a, b) = (edit.anchor.min(edit.focus), edit.anchor.max(edit.focus));
    (utf16_of(&edit.text, a), utf16_of(&edit.text, b))
}
