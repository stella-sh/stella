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

thread_local! {
    /// Building an element painted over a webview: its painting descendants mark where they draw.
    static OVER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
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
        let hash = (if WHOLE.get() { n.ver ^ (1 << 63) } else { n.ver }) ^ crate::motion::memo_bits();
        // An element without an id is keyed by its node number: a reuse (most of a big view's rows each
        // commit) hashes the number, and the `n{id}` text is made only when it builds.
        return match &n.props.id {
            Some(key) => rune::memo::memo_with_hash(key.clone(), hash, || build_node(s, eng, id, n)),
            None => rune::memo::memo_hashed(u64::from(id), || format!("n{id}"), hash, || build_node(s, eng, id, n)),
        };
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
    let mut inner = rides.then(|| {
        let w = match n.kind {
            Kind::Row => row(),
            Kind::Col | Kind::Window => col(),
            _ => el(),
        };
        let closing = eng.tree.closing.contains_key(&id);
        let clipped = closing || !crate::fx::ride_settled(id);
        let w = crate::fx::ride_clip(style::apply(w, &inner_layout(&n.props)), id, n.props.radius.unwrap_or(0.0), clipped);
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
        let over = positioned
            && !toward_web.iter().any(|(j, _)| *j == i)
            && toward_web.iter().any(|(j, order)| paint_order(p) > *order || (paint_order(p) == *order && i > *j));
        let mut ce = if over { build_over(s, eng, *c) } else { build(s, eng, *c) };
        if rides && p.enter.is_none() && p.exit.is_none() {
            ce = crate::fx::ride(ce, *c);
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
        Some(crate::props::RaiseP::Order(n)) => n,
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
    e.transition(bud.springs(rune::SpringPair::new(spring, CONTENT_OUT))).enter_delay(0.025)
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
    let held;
    let closing = eng.tree.closing.contains_key(&id);
    let absorbed = !closing && eng.tree.morph_absorbed.contains(&id);
    let p = if closing {
        held = closing_props(id, &n.props);
        &held
    } else if absorbed {
        held = absorbed_props(&n.props);
        &held
    } else if n.props.keyboard.is_some() || n.props.stage.is_some() {
        let mut p = std::borrow::Cow::Borrowed(&*n.props);
        if let Some(st) = &n.props.stage {
            crate::windows::note_stage_rider(id);
            let (v, sign) = crate::windows::stage_live();
            p = std::borrow::Cow::Owned(st.apply(&p, v, sign));
        }
        if let Some(k) = n.props.keyboard {
            crate::windows::note_keyboard_rider(id);
            p = std::borrow::Cow::Owned(k.apply(&p, crate::windows::keyboard_live()));
        }
        held = p.into_owned();
        &held
    } else {
        &*n.props
    };
    if n.kind == Kind::Input {
        let e = crate::input::build(s, id, p);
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
    } else {
        style::apply(e, p)
    };
    let mut e = handlers(e, id, p, false);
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
                build(s, eng, child)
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
    e.virtual_rows_version(n.ver)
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
                let e = e.on_press_tx(move |_s: &mut Win, tx: &mut Tx| {
                    let keys = tx.by_keys();
                    element_event(n, "press", json!({ "keys": keys }), Some(tx))
                }).press_on_return();
                if p.press_on_down { e.press_on_down() } else { e }
            }
            "doublePress" => e.on_double_press_tx(move |_s: &mut Win, tx: &mut Tx| {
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
                    #[cfg(not(feature = "webview"))]
                    let _ = s;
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
                #[cfg(not(feature = "webview"))]
                let _ = s;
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
            // A right-click on a text's link run takes the press from the menus around it (as `<markdown>` does).
            "linkContextMenu" => e.on_link_secondary(move |_s: &mut Win, href: &str, at: rune::PointerPress, tx: &mut Tx| {
                element_event(n, "linkContextMenu", json!({ "href": href, "x": at.x, "y": at.y }), Some(tx))
            }),
            "edgeDrag" => {
                let zones = p.edge_drag.unwrap_or_default();
                let mut e = e;
                for (edge, width, side) in [(rune::SwipeEdge::Left, zones.left, "left"), (rune::SwipeEdge::Right, zones.right, "right")] {
                    let Some(width) = width else { continue };
                    let stage = p.stage_drag.clone();
                    e = e.on_edge_drag(edge, width, move |_s: &mut Win, d: &mut rune::Drag, tx: &mut Tx| {
                        match stage.as_deref() {
                            Some("open") => return crate::windows::stage_open_drag(d.phase, d.dx, if side == "left" { 1.0 } else { -1.0 }, d.cancelled()),
                            Some("close") => return crate::windows::stage_close_drag(d.phase, d.dx, d.dy, d.cancelled()),
                            _ => {}
                        }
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
                let phase = match m.phase {
                    rune::GesturePhase::Began => "start",
                    rune::GesturePhase::Moved => "move",
                    rune::GesturePhase::Ended => "end",
                };
                element_event(n, "magnify", json!({ "phase": phase, "delta": m.delta, "x": m.x, "y": m.y, "wheel": m.wheel }), Some(tx));
                true
            }),
            "drag" if p.stage_drag.as_deref() == Some("close") => {
                e.on_drag(move |_s: &mut Win, d: &mut rune::Drag, _tx: &mut Tx| crate::windows::stage_close_drag(d.phase, d.dx, d.dy, d.cancelled()))
            }
            "drag" => e.on_drag(move |_s: &mut Win, d: &mut rune::Drag, tx: &mut Tx| {
                let phase = match d.phase {
                    rune::Phase::Down => "start",
                    rune::Phase::Move => "move",
                    rune::Phase::Up => "end",
                };
                element_event(n, "drag", json!({ "phase": phase, "dx": d.dx, "dy": d.dy, "x": d.x, "y": d.y }), Some(tx))
            }),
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
        e = e.on_scroll_offset(move |pos: rune::ScrollPos| {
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
