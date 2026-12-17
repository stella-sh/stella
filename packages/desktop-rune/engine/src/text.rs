//! `<text>` and text props: styles, inline runs, links, truncation.

use std::cell::RefCell;
use std::collections::HashMap;

use rune::tok::{Family, TextStyle, type_};
use rune::{Align, El, Link, Span, TextCase};

use crate::props::{Props, Run, TruncateP};

thread_local! {
    static FAMILIES: RefCell<HashMap<String, &'static str>> = RefCell::new(HashMap::new());
    /// The system's text size preference as a factor of the default (iOS Dynamic Type, Android
    /// font scale), set by the host each build; 1 where none applies.
    static SYSTEM_SCALE: std::cell::Cell<f32> = const { std::cell::Cell::new(1.0) };
    /// The factor text built now is drawn at: 1 except under an element with `textScale`.
    static SCALE: std::cell::Cell<f32> = const { std::cell::Cell::new(1.0) };
}

#[allow(dead_code, reason = "only the phone engine follows a system text size")]
pub fn set_system_scale(k: f32) {
    SYSTEM_SCALE.with(|s| s.set(if k.is_finite() && k > 0.0 { k } else { 1.0 }));
}

pub fn system_scale() -> f32 {
    SYSTEM_SCALE.with(|s| s.get())
}

/// The factor an element with `textScale: max` draws its text at: the system's, down to a
/// little smaller than the default and up to `max`.
pub fn follow(max: f32) -> f32 {
    system_scale().clamp(0.85, max.max(1.0))
}

/// The factor text under `p` draws at.
pub fn scale_under(p: &Props) -> f32 {
    p.text_scale.map(follow).unwrap_or_else(scale)
}

pub fn scale() -> f32 {
    SCALE.with(|s| s.get())
}

/// Builds under `p`'s text scale; returns the one to put back after.
pub fn enter(p: &Props) -> f32 {
    let k = scale_under(p);
    SCALE.with(|s| s.replace(k))
}

pub fn leave(prev: f32) {
    SCALE.with(|s| s.set(prev));
}

/// Runs `f` at text scale `k` (a part built later than its parent, as a list's rows are).
pub fn with_scale<T>(k: f32, f: impl FnOnce() -> T) -> T {
    let prev = SCALE.with(|s| s.replace(k));
    let out = f();
    SCALE.with(|s| s.set(prev));
    out
}

/// Rune keeps family names as `&'static str`; each distinct name is leaked once.
pub fn family_name(name: &str) -> &'static str {
    FAMILIES.with(|f| *f.borrow_mut().entry(name.to_owned()).or_insert_with(|| Box::leak(name.to_owned().into_boxed_str())))
}

pub fn style_of(p: &Props) -> TextStyle {
    let mut s = type_::BODY;
    if let Some(v) = p.size {
        s.size = v;
    }
    if let Some(v) = p.weight {
        s.weight = v;
    }
    if let Some(v) = p.line_height {
        s.line_height = v;
    }
    if let Some(v) = p.tracking {
        s.tracking = v;
    }
    let k = scale();
    if k != 1.0 {
        s.size *= k;
        s.line_height *= k;
        s.tracking *= k;
    }
    if let Some(f) = &p.features {
        s.features = family_name(f);
    }
    if p.mono {
        s.family = Family::Mono;
    } else if let Some(f) = &p.family {
        s.family = match f.as_str() {
            "mono" => Family::Mono,
            "sans" => Family::Sans,
            "system-mono" => Family::SystemMono,
            other => Family::Named(family_name(other)),
        };
    }
    s
}

/// Text props that apply to `<text>` and `<input>` alike.
pub fn apply(mut e: El, p: &Props, content_len: usize) -> El {
    e = e.font(style_of(p));
    if let Some(c) = p.color {
        e = e.color(c.0);
    }
    if p.selectable {
        e = e.selectable(true);
    }
    if let Some(c) = p.selection_color {
        e = e.selection_color(c.0);
    } else if p.selectable {
        // Selectable text without its own colour selects as Chromium's default `::selection`, as desktop-ui's does.
        e = e.selection_style(rune::SelectionStyle::chromium());
    }
    match (&p.truncate, p.max_lines) {
        (_, Some(n)) => e = e.max_lines(n),
        (Some(TruncateP::On(true)), _) => e = e.truncate(),
        (Some(TruncateP::Mode(m)), _) if m == "middle" => e = e.truncate_middle(),
        (Some(TruncateP::Mode(m)), _) if m == "head" => e = e.truncate_head(),
        (Some(TruncateP::Mode(m)), _) if m == "fade" => e = e.truncate_fade(),
        (Some(TruncateP::Mode(_)), _) => e = e.truncate(),
        _ if p.nowrap => e = e.nowrap(),
        _ if p.balance => e = e.wrap().wrap_balance(),
        _ => e = e.wrap(),
    }
    // Only text that wraps: a single-line truncation or `nowrap` stays on its one line.
    if p.wrap_anywhere && e.wraps() {
        e = e.wrap_anywhere();
    }
    match p.text_align.as_deref() {
        Some("center") => e = e.align(Align::Center),
        Some("end") | Some("right") => e = e.align(Align::End),
        _ => {}
    }
    match p.text_case.as_deref() {
        Some("upper") => e = e.text_case(TextCase::Uppercase),
        Some("lower") => e = e.text_case(TextCase::Lowercase),
        _ => {}
    }
    if p.strike && content_len > 0 {
        e = e.strike(0, content_len, None);
    }
    e
}

/// The text style a `<text>` takes from its parent element where it sets none itself, as CSS
/// inherits it: a bare string in `<row color size weight>` is a text node with only `content`,
/// and without this it drew in the engine's default ink, which follows the system appearance
/// rather than the app's theme. Only the parent: a text node is rebuilt whenever its parent is,
/// so the inherited style can't go stale behind a memoized element.
pub fn inherit(p: &Props, parent: &Props) -> Option<Props> {
    let takes = (p.size.is_none() && parent.size.is_some())
        || (p.weight.is_none() && parent.weight.is_some())
        || (p.line_height.is_none() && parent.line_height.is_some())
        || (p.tracking.is_none() && parent.tracking.is_some())
        || (p.color.is_none() && parent.color.is_some())
        || (!p.mono && p.family.is_none() && (parent.mono || parent.family.is_some()))
        || (p.features.is_none() && parent.features.is_some())
        || (!p.italic && parent.italic)
        || (p.text_align.is_none() && parent.text_align.is_some())
        || (p.text_case.is_none() && parent.text_case.is_some())
        || (p.selection_color.is_none() && parent.selection_color.is_some());
    if !takes {
        return None;
    }
    let mut c = p.clone();
    c.size = c.size.or(parent.size);
    c.weight = c.weight.or(parent.weight);
    c.line_height = c.line_height.or(parent.line_height);
    c.tracking = c.tracking.or(parent.tracking);
    c.color = c.color.or(parent.color);
    if !c.mono && c.family.is_none() {
        c.mono = parent.mono;
        c.family = parent.family.clone();
    }
    if c.features.is_none() {
        c.features = parent.features.clone();
    }
    c.italic |= parent.italic;
    if c.text_align.is_none() {
        c.text_align = parent.text_align.clone();
    }
    if c.text_case.is_none() {
        c.text_case = parent.text_case.clone();
    }
    c.selection_color = c.selection_color.or(parent.selection_color);
    Some(c)
}

/// The content and spans of a `<text>`, with links (`href` runs) as byte ranges.
pub struct Rich {
    pub content: String,
    pub spans: Vec<Span>,
    pub links: Vec<(usize, usize, String)>,
    pub strikes: Vec<(usize, usize)>,
    pub boxes: Vec<(std::ops::Range<usize>, rune::SpanBox)>,
}

pub fn rich(runs: &[Run], whole: &Props) -> Rich {
    let mut out = Rich { content: String::new(), spans: Vec::new(), links: Vec::new(), strikes: Vec::new(), boxes: Vec::new() };
    for r in runs {
        let start = out.content.len();
        out.content.push_str(&r.t);
        let end = out.content.len();
        if let Some(h) = &r.href {
            out.links.push((start, end, h.clone()));
        }
        if r.st {
            out.strikes.push((start, end));
        }
        let boxed = match (r.bg, r.bx) {
            (Some(bg), Some(b)) if end > start => {
                let style = rune::SpanBox::new().bg(bg.0).pad(b.pad).margin_x(b.margin, b.margin).vpad(0.0).radius(b.radius);
                out.boxes.push((start..end, style));
                true
            }
            _ => false,
        };
        let italic = r.i || whole.italic;
        let underline = r.u.map(|c| c.0).or(if whole.underline { whole.color.map(|c| c.0) } else { None });
        if r.w.is_none() && r.c.is_none() && !r.m && (r.bg.is_none() || boxed) && !italic && underline.is_none() && r.s.is_none() {
            continue;
        }
        let mut s = Span::new(start, end);
        s.weight = r.w;
        s.color = r.c.map(|c| c.0);
        s.mono = r.m;
        s.size = r.s.map(|v| v * scale());
        if let Some(bg) = r.bg.filter(|_| !boxed) {
            s.bg = Some(bg.0);
            s.bg_pad = 3.0;
        }
        s.italic = italic;
        s.underline = underline;
        out.spans.push(s);
    }
    out
}

pub fn build(p: &Props) -> El {
    let (e, len) = match &p.spans {
        Some(runs) => {
            let r = rich(runs, p);
            let len = r.content.len();
            let mut e = rune::rich(r.content, r.spans);
            for (i, (s, end, href)) in r.links.into_iter().enumerate() {
                e = e.link(Link::new(s..end, format!("l{i}")).href(href));
            }
            if !r.strikes.is_empty() {
                e = e.strikes(r.strikes.into_iter().map(|(s, end)| (s, end, None)));
            }
            if !r.boxes.is_empty() {
                e = e.span_boxes(r.boxes);
            }
            (e, len)
        }
        None => {
            let content = p.content.clone().unwrap_or_default();
            let len = content.len();
            if p.italic || p.underline {
                let mut s = Span::new(0, len);
                s.italic = p.italic;
                s.underline = if p.underline { p.color.map(|c| c.0) } else { None };
                (rune::rich(content, vec![s]), len)
            } else {
                (rune::text(content), len)
            }
        }
    };
    apply(e, p, len).shrink()
}
