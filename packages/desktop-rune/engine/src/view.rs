use std::borrow::Cow;

use rune::{El, GrowthSpec, Tx, col, el, row};
use serde_json::json;

use crate::engine::{Engine, element_event, utf16_of};
use crate::props::{Kind, Props, Size};
use crate::tree::Node;
use crate::windows::Win;
use crate::{keys, media, style, text};

#[derive(Clone, Debug, PartialEq)]
pub enum Above {
    Nothing,
    All,
    Of(std::rc::Rc<[u32]>),
}

impl Above {
    pub fn any(&self) -> bool {
        !matches!(self, Above::Nothing)
    }

    fn and(&self, more: Above) -> Above {
        match (self, more) {
            (Above::Nothing, m) => m,
            (Above::All, _) | (_, Above::All) => Above::All,
            (s, Above::Nothing) => s.clone(),
            (Above::Of(a), Above::Of(b)) => Above::Of(a.iter().chain(b.iter()).copied().collect::<std::collections::BTreeSet<u32>>().into_iter().collect()),
        }
    }

    pub fn covers(&self, lineage: &std::collections::HashSet<u32>) -> bool {
        match self {
            Above::Nothing => false,
            Above::All => true,
            Above::Of(nodes) => nodes.iter().any(|n| lineage.contains(n)),
        }
    }
}

fn over_now() -> Above {
    OVER.with_borrow(|o| o.clone())
}

pub fn rune_key(n: u32, p: &Props) -> String {
    p.id.clone().unwrap_or_else(|| format!("n{n}"))
}

thread_local! {
    static OVER: std::cell::RefCell<Above> = const { std::cell::RefCell::new(Above::Nothing) };
    static WHOLE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static ROWS: std::cell::RefCell<std::collections::HashMap<u32, rune::rows::Rows>> = std::cell::RefCell::new(std::collections::HashMap::new());
    static SIZES: std::cell::RefCell<std::collections::HashMap<u32, [f32; 2]>> = std::cell::RefCell::new(std::collections::HashMap::new());
}

pub fn forget_size(n: u32) {
    SIZES.with_borrow_mut(|m| m.remove(&n));
    ROWS.with_borrow_mut(|m| m.remove(&n));
}

const ROWS_MIN: usize = 32;

fn row_version(eng: &Engine, parent: &Node, c: u32) -> u64 {
    thread_local! { static LIVE: std::cell::Cell<u64> = const { std::cell::Cell::new(1 << 62) }; }
    let Some(x) = eng.tree.get(c) else { return 0 };
    if eng.tree.live_above.contains(&c) || matches!(x.kind, Kind::Video | Kind::Audio | Kind::Webview | Kind::Pdf) {
        return LIVE.with(|l| {
            l.set(l.get() + 1);
            l.get()
        });
    }
    let ver = if memoized(x) { x.ver } else { x.ver.rotate_left(29) ^ parent.ver };
    (if WHOLE.get() { ver ^ (1 << 63) } else { ver }) ^ crate::motion::memo_bits()
}

fn size_changed(n: u32, r: [f32; 4]) -> bool {
    SIZES.with_borrow_mut(|m| m.insert(n, [r[2], r[3]]) != Some([r[2], r[3]]))
}

fn size_event(n: u32, r: [f32; 4]) {
    if size_changed(n, r) {
        element_event(n, "size", json!({ "w": r[2], "h": r[3] }), None);
    }
}

fn memoized(n: &Node) -> bool {
    n.props.id.is_some() || (!n.children.is_empty() && n.kind != Kind::Text)
}

pub fn build(s: &Win, eng: &Engine, id: u32) -> El {
    let Some(n) = eng.tree.get(id) else { return el() };
    if !OVER.with_borrow(|o| o.any()) && memoized(n) && !eng.tree.live_above.contains(&id) && !matches!(n.kind, Kind::Video | Kind::Audio | Kind::Webview | Kind::Pdf) {
        let hash = (if WHOLE.get() { n.ver ^ (1 << 63) } else { n.ver }) ^ crate::motion::memo_bits();
        return match &n.props.id {
            Some(key) => rune::memo::memo_with_hash(key.clone(), hash, || build_node(s, eng, id, n)),
            None => rune::memo::memo_hashed(u64::from(id), || format!("n{id}"), hash, || build_node(s, eng, id, n)),
        };
    }
    build_node(s, eng, id, n)
}

pub fn children(s: &Win, eng: &Engine, id: u32, n: &Node, mut e: El) -> El {
    let toward_web: Vec<(usize, i16, u32)> = if eng.tree.web_above.is_empty() {
        Vec::new()
    } else {
        n.children
            .iter()
            .enumerate()
            .filter_map(|(i, c)| eng.tree.get(*c).filter(|x| x.kind == Kind::Webview || eng.tree.web_above.contains(c)).map(|x| (i, paint_order(&x.props), *c)))
            .collect()
    };
    let morph = crate::fx::morph_spring(&n.props);
    let kin_morph = morph.is_some() && crate::fx::is_kin_morph(eng, &n.props);
    let absorbed = eng.tree.morph_absorbed.contains(&id);
    let releasing = !absorbed && eng.tree.morph_releasing.contains_key(&id);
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
        if closing && crate::fx::unified_trigger(&eng.tree, id).is_none() {
            w.child_exit(rune::Transition::opacity().springs(rune::SpringPair::new(CONTENT_OUT, CONTENT_OUT)))
        } else {
            w
        }
    });
    let plain = n.children.len() >= ROWS_MIN
        && inner.is_none()
        && morph.is_none()
        && !absorbed
        && !releasing
        && toward_web.is_empty()
        && !OVER.with_borrow(|o| o.any())
        && n.props.fx.is_none()
        && n.props.lit.is_none()
        && n.props.light.is_none()
        && (eng.tree.lifted.is_empty() || !n.children.iter().any(|c| eng.tree.lifted.contains(c)));
    if plain {
        let mut rows = ROWS.with_borrow_mut(|m| m.remove(&id)).unwrap_or_default();
        rows.sync(n.children.iter().map(|c| (u64::from(*c), row_version(eng, n, *c))), |_, key| build(s, eng, key as u32));
        let e = e.rows(&rows);
        ROWS.with_borrow_mut(|m| m.insert(id, rows));
        return e;
    }
    ROWS.with_borrow_mut(|m| m.remove(&id));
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
        let under: Vec<u32> = if positioned {
            toward_web.iter().filter(|(j, order, _)| *j != i && (paint_order(p) > *order || (paint_order(p) == *order && i > *j))).map(|(_, _, node)| *node).collect()
        } else {
            Vec::new()
        };
        let mut ce = if under.is_empty() { build(s, eng, *c) } else { build_over(s, eng, *c, Above::Of(under.into())) };
        if rides && p.enter.is_none() && p.exit.is_none() {
            ce = crate::fx::ride(ce, *c);
        } else if let Some(spring) = morph.filter(|_| kin_morph && p.enter.is_none() && p.exit.is_none()) {
            ce = reveal_kin(ce, spring);
        } else if absorbed {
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

fn rides(eng: &Engine, p: &Props) -> bool {
    crate::fx::morph_spring(p).is_some() && !crate::fx::is_kin_morph(eng, p)
}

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

fn outer_layout(p: &Props) -> Props {
    Props { pad: None, px: None, py: None, pt: None, pr: None, pb: None, pl: None, gap: None, row_gap: None, align: None, justify: None, center: false, wrap: false, columns: None, ..crate::fx::without_chrome(p) }
}

pub fn build_over(s: &Win, eng: &Engine, id: u32, above: Above) -> El {
    let was = over_now();
    OVER.set(was.and(above));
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

fn paints(kind: Kind, p: &Props) -> bool {
    !matches!(kind, Kind::Row | Kind::Col | Kind::Box | Kind::Window | Kind::List)
        || p.fill.is_some()
        || p.gradient.is_some()
        || p.radial.is_some()
        || p.border.is_some()
        || p.shadows.as_ref().is_some_and(|s| !s.is_empty())
        || p.backdrop_blur.is_some()
}

fn sees_through(p: &Props) -> bool {
    p.backdrop_blur.is_some_and(|b| b > 0.0) || p.fill.as_ref().is_some_and(|c| c.0.a < 1.0)
}

pub fn reveal_kin(e: El, spring: rune::Spring) -> El {
    let bud = rune::Transition::offset(0.0, 48.0)
        .combined(rune::Transition::scale(0.42).allow_small_scale())
        .combined(rune::Transition::opacity());
    e.transition(bud.springs(rune::SpringPair::new(spring, CONTENT_OUT))).enter_delay(0.025)
}

pub fn reveal_chrome(e: El, spring: rune::Spring) -> El {
    let fade = rune::Spring::new((spring.duration * 0.35).max(0.01), 0.0);
    e.transition(rune::Transition::opacity().springs(rune::SpringPair::new(fade, CONTENT_OUT))).enter_delay(spring.duration * 0.5)
}

const CONTENT_OUT: rune::Spring = rune::Spring::new(0.045, 0.0);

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
        {
            let above = over_now();
            if above.any() && !p.hidden {
                return crate::webview::over(e, s.node, id, p.corners.unwrap_or([p.radius.unwrap_or(0.0); 4]), true, sees_through(p), above, None);
            }
        }
        return e;
    }
    let above = over_now();
    let over = above.any();
    let unseen = p.hidden || p.opacity == Some(0.0);
    let marks = over && !unseen && paints(n.kind, p) && n.kind != Kind::Webview;
    let hits = over && !unseen && !marks && n.kind != Kind::Webview;
    if over && (marks || unseen) {
        OVER.set(Above::Nothing);
    }
    let whole = WHOLE.get();
    let asks_presence = p.enter.is_some() || p.exit.is_some();
    WHOLE.set(style::lands_whole(p) || (whole && !asks_presence));
    let e = build_kind(s, eng, id, n, p);
    WHOLE.set(whole);
    OVER.set(above.clone());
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
    {
        let clips = eng.tree.clippers.contains(&id).then(|| if p.scroll_x || p.scroll_y { 0.0 } else { p.clip.unwrap_or(0.0) });
        if marks || hits {
            e = crate::webview::over(e, s.node, id, p.corners.unwrap_or([p.radius.unwrap_or(0.0); 4]), marks, marks && sees_through(p), above, clips);
        } else if let Some(radius) = clips {
            e = crate::webview::clipper(e, id, radius);
        }
    }
    if !closing && ((p.enter.is_none() && (crate::fx::morphs(p) || crate::fx::has_glass(p))) || (whole && !asks_presence)) {
        e = e.transition(rune::Transition::none());
    }
    if closing {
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
        Kind::Pdf => crate::pdf_view::build(s, id, p),
        Kind::PdfPage => crate::pdf_view::page(id, p),
        Kind::HtmlPage | Kind::RuneGame => crate::html_page::build(s.node, eng, id, p, n.kind == Kind::RuneGame),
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
        Kind::List => list(eng, id, n),
    }
}

fn list(eng: &Engine, id: u32, n: &Node) -> El {
    let count = n.children.len();
    let est = n.props.estimate.unwrap_or(64.0);
    let children: std::rc::Rc<[u32]> = n.children.as_slice().into();
    let keys: std::rc::Rc<[String]> = n
        .children
        .iter()
        .map(|&child| eng.tree.get(child).map(|c| rune_key(child, &c.props)).unwrap_or_else(|| format!("n{child}")))
        .collect::<Vec<_>>()
        .into();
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
            keys.get(i).map_or(Cow::Borrowed(""), |k| Cow::Owned(k.clone()))
        },
        move |s: &Win, i| {
            let child = children.get(i).copied().unwrap_or(0);
            crate::engine::read(|eng| build(s, eng, child))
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

pub fn handlers(mut e: El, n: u32, p: &Props, is_input: bool) -> El {
    for name in &p.on {
        e = match name.as_str() {
            "press" => {
                let e = e.on_press(move |_s: &mut Win, tx: &mut Tx| {
                    let keys = tx.by_keys();
                    element_event(n, "press", json!({ "keys": keys }), Some(tx))
                }).press_on_return();
                if p.press_on_down { e.press_on_down() } else { e }
            }
            "doublePress" => e.on_double_press(move |_s: &mut Win, tx: &mut Tx| {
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
            "dropText" => e.on_drop_text(move |_s: &mut Win, text: &str, tx: &mut Tx| element_event(n, "dropText", json!({ "text": text }), Some(tx))),
            "dropHover" => e.on_drop_hover(move |_s: &mut Win, over: bool, tx: &mut Tx| element_event(n, "dropHover", json!({ "over": over }), Some(tx))),
            "link" => e.on_link(move |_s: &mut Win, href: &str, tx: &mut Tx| element_event(n, "link", json!({ "href": href }), Some(tx))),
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
            "drag" => {
                let separator = p.role.as_deref() == Some("separator");
                e.on_drag(move |s: &mut Win, d: &mut rune::Drag, tx: &mut Tx| {
                    if separator {
                        crate::windows::note_split_drag(s.node, d.phase);
                    }
                    let phase = match d.phase {
                        rune::Phase::Down => "start",
                        rune::Phase::Move => "move",
                        rune::Phase::Up => "end",
                    };
                    element_event(n, "drag", json!({ "phase": phase, "dx": d.dx, "dy": d.dy, "x": d.x, "y": d.y }), Some(tx))
                })
            },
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
        let listens_edge = p.listens("scrollEdge");
        let key = rune_key(n, p);
        let last = std::cell::Cell::new([f32::NAN; 5]);
        let follow = p.stick_bottom;
        let prev_edge = std::cell::Cell::new((f32::NAN, f32::NAN, f32::NAN, false, false, false));
        let last_hand = std::cell::Cell::new(Option::<std::time::Instant>::None);
        e = e.on_scroll_offset(move |pos: rune::ScrollPos| {
            crate::scroll_indicator::scrolled(&key, &pos, follow);
            let now = [pos.offset[0], pos.offset[1], pos.max[0], pos.max[1], pos.viewport[1]];
            if now == last.get() {
                return;
            }
            last.set(now);
            let by_hand = matches!(pos.source, rune::ScrollSource::Direct);
            crate::swap_view::scrolled(n, [now[0], now[1], now[2], now[3]], by_hand);
            crate::control::note_scroll_max(&key, pos.max[1]);
            if listens {
                element_event(n, "scroll", json!({ "x": pos.offset[0], "y": pos.offset[1], "maxX": pos.max[0], "maxY": pos.max[1], "viewport": pos.viewport, "byHand": by_hand }), None);
            }
            if listens_edge {
                let (py, pmax, pvp, p_nt, p_nb, p_away) = prev_edge.get();
                let (y, max_y, vp) = (pos.offset[1], pos.max[1], pos.viewport[1]);
                let first = pvp.is_nan();
                let dist_end = (max_y - y).max(0.0);
                let threshold = (vp * 2.0).max(240.0);
                let near_top = y <= threshold;
                let near_bottom = dist_end <= threshold;
                let dy = if first { 0.0 } else { y - py };
                let dmax = if first { 0.0 } else { max_y - pmax };
                let dvp = if first { 0.0 } else { vp - pvp };
                let by_content = !first && (dy - dmax).abs() < 0.5 && dmax != 0.0;
                let resized = !first && dvp.abs() > 0.5;
                let moved_by_user = by_hand && !by_content && !resized && dy.abs() > 0.5;
                let user_away = if dist_end <= 2.0 {
                    false
                } else if moved_by_user && dy < -0.5 && dist_end > 64.0 {
                    true
                } else {
                    p_away
                };
                let now_inst = std::time::Instant::now();
                let hand_start = by_hand && last_hand.get().is_none_or(|t| now_inst.duration_since(t) > std::time::Duration::from_millis(200));
                if by_hand {
                    last_hand.set(Some(now_inst));
                }
                let overscrolled_end = !first && dvp > 0.5 && y > max_y + 0.5 && !by_hand;
                let entered_near_top = !first && near_top && !p_nt && by_hand && dy < -0.5;
                let entered_near_bottom = !first && near_bottom && !p_nb && by_hand && dy > 0.5;
                let away_flipped = user_away && !p_away;
                prev_edge.set((y, max_y, vp, near_top, near_bottom, user_away));
                if first || hand_start || away_flipped || entered_near_top || entered_near_bottom || overscrolled_end {
                    element_event(
                        n,
                        "scrollEdge",
                        json!({
                            "x": pos.offset[0],
                            "y": y,
                            "maxX": pos.max[0],
                            "maxY": max_y,
                            "viewport": pos.viewport,
                            "byHand": by_hand,
                            "handStart": hand_start,
                            "userAway": away_flipped,
                            "nearTop": entered_near_top,
                            "nearBottom": entered_near_bottom,
                            "overscrolledEnd": overscrolled_end,
                            "first": first
                        }),
                        None,
                    );
                }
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

pub fn selection16(edit: &rune::TextEdit) -> (usize, usize) {
    let (a, b) = (edit.anchor.min(edit.focus), edit.anchor.max(edit.focus));
    let u16_a = utf16_of(&edit.text, a);
    let u16_b = if a == b { u16_a } else { utf16_of(&edit.text, b) };
    (u16_a, u16_b)
}
