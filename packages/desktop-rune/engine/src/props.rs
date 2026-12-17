//! Element props as sent by the TS host (JSON, parsed on the bridge thread). Every field maps onto
//! a Rune builder in `style.rs`, `text.rs` or `view.rs`; `host/ELEMENTS.md` documents them.

use rune::Color;
use serde::Deserialize;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Kind {
    #[default]
    Col,
    Row,
    Box,
    Text,
    Input,
    Window,
    Image,
    Icon,
    Webview,
    List,
    Markdown,
    Video,
    Audio,
    Vector,
    Surface,
    HtmlPage,
    RunePage,
}

impl Kind {
    pub fn parse(s: &str) -> Kind {
        match s {
            "row" => Kind::Row,
            "box" => Kind::Box,
            "text" => Kind::Text,
            "input" => Kind::Input,
            "window" => Kind::Window,
            "image" => Kind::Image,
            "icon" => Kind::Icon,
            "webview" => Kind::Webview,
            "list" => Kind::List,
            "markdown" => Kind::Markdown,
            "video" => Kind::Video,
            "audio" => Kind::Audio,
            "vector" => Kind::Vector,
            "surface" => Kind::Surface,
            "htmlpage" => Kind::HtmlPage,
            "runepage" => Kind::RunePage,
            _ => Kind::Col,
        }
    }
}

/// A colour from `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()/rgba()` or `transparent`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct C(pub Color);

impl<'de> Deserialize<'de> for C {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct ColorVisitor;
        impl serde::de::Visitor<'_> for ColorVisitor {
            type Value = C;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a CSS colour string")
            }
            #[inline]
            fn visit_str<E: serde::de::Error>(self, s: &str) -> Result<Self::Value, E> {
                Ok(C(parse_color(s).unwrap_or(Color::TRANSPARENT)))
            }
        }
        d.deserialize_str(ColorVisitor)
    }
}

pub fn parse_color(s: &str) -> Option<Color> {
    let s = s.trim();
    if s.eq_ignore_ascii_case("transparent") {
        return Some(Color::TRANSPARENT);
    }
    if let Some(h) = s.strip_prefix('#') {
        let hb = h.as_bytes();
        if !hb.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        if hb.len() == 4 {
            let buf = [b'#', hb[0], hb[0], hb[1], hb[1], hb[2], hb[2], hb[3], hb[3]];
            return std::str::from_utf8(&buf).ok().and_then(rune::color::hex);
        }
        if hb.len() == 1 || hb.len() == 2 {
            let mut buf = [0u8; 9];
            buf[0] = b'#';
            let mut j = 1;
            for &b in hb {
                buf[j] = b;
                buf[j + 1] = b;
                j += 2;
            }
            return std::str::from_utf8(&buf[..j]).ok().and_then(rune::color::hex);
        }
        return rune::color::hex(s);
    }
    let inner = s.strip_prefix("rgba(").or_else(|| s.strip_prefix("rgb("))?.strip_suffix(')')?;
    let mut parts = [0.0f32; 4];
    let mut n = 0usize;
    for p in inner.split([',', ' ', '/']) {
        let p = p.trim();
        if p.is_empty() {
            continue;
        }
        if let Ok(v) = p.parse::<f32>()
            && n < 4
        {
            parts[n] = v;
            n += 1;
        }
    }
    if n < 3 {
        return None;
    }
    let a = if n >= 4 { parts[3] } else { 1.0 };
    let byte = |v: f32| v.clamp(0.0, 255.0).round() as u8;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let (r, g, b, al) = (byte(parts[0]), byte(parts[1]), byte(parts[2]), byte(a * 255.0));
    let buf = [
        b'#',
        HEX[(r >> 4) as usize], HEX[(r & 0xF) as usize],
        HEX[(g >> 4) as usize], HEX[(g & 0xF) as usize],
        HEX[(b >> 4) as usize], HEX[(b & 0xF) as usize],
        HEX[(al >> 4) as usize], HEX[(al & 0xF) as usize],
    ];
    std::str::from_utf8(&buf).ok().and_then(rune::color::hex)
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum Size {
    Pt(f32),
    Str(String),
}

/// One inline run of a `<text>`.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Run {
    pub t: String,
    pub w: Option<f32>,
    pub c: Option<C>,
    #[serde(default)]
    pub m: bool,
    pub bg: Option<C>,
    #[serde(default)]
    pub i: bool,
    pub u: Option<C>,
    pub s: Option<f32>,
    #[serde(default)]
    pub st: bool,
    pub href: Option<String>,
    #[serde(rename = "box")]
    pub bx: Option<RunBox>,
}

/// A run's `bg` drawn as a CSS inline background: the font's content area, widened by `pad`,
/// with `margin` of room outside it, both taking room in the line.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct RunBox {
    pub pad: f32,
    pub margin: f32,
    pub radius: f32,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Insets {
    pub left: Option<f32>,
    pub top: Option<f32>,
    pub right: Option<f32>,
    pub bottom: Option<f32>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct ShadowP {
    #[serde(default)]
    pub x: f32,
    #[serde(default)]
    pub y: f32,
    #[serde(default)]
    pub blur: f32,
    #[serde(default)]
    pub spread: f32,
    pub color: C,
    #[serde(default)]
    pub inset: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct GradientP {
    /// Degrees, CSS convention (0 = to top, 90 = to right, 180 = to bottom).
    #[serde(default = "deg180")]
    pub angle: f32,
    pub stops: Vec<(f32, C)>,
}
fn deg180() -> f32 {
    180.0
}

#[derive(Clone, Debug, Deserialize)]
pub struct RadialP {
    #[serde(default = "half")]
    pub center: [f32; 2],
    pub radius: RadiusP,
    pub stops: Vec<(f32, C)>,
}
fn half() -> [f32; 2] {
    [0.5, 0.5]
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(untagged)]
pub enum RadiusP {
    Circle(f32),
    Ellipse([f32; 2]),
}

#[derive(Clone, Debug, Deserialize)]
pub struct AnchorP {
    pub to: String,
    #[serde(default)]
    pub side: Option<String>,
    #[serde(default)]
    pub align: Option<String>,
    #[serde(default)]
    pub gap: f32,
    #[serde(default)]
    pub fit: bool,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ModalP {
    pub click_outside: bool,
    /// Background wheel dismisses the modal (menus).
    pub wheel_outside: bool,
    /// `false`: closing leaves nothing focused instead of returning focus to what had it.
    pub return_focus: Option<bool>,
    /// Native pages under it stay live and take their own presses, as under a non-modal Radix
    /// popover, instead of showing their snapshot.
    pub live_pages: bool,
}

/// Follows the phone's keyboard as it moves, applied by the engine on each display frame (no TS
/// round trip), so what rides it stays locked to the keyboard. `kb` = the keyboard's overlap with
/// the window (points, 0 on desktops):
/// - `lift`: moves the element up by `max(0, kb - lift)` (added to `y`), less what `slack` takes;
/// - `slack`: with `lift`, up to this much of that move becomes bottom padding instead (the empty
///   space under a short chat, so its messages stay put while the composer rises);
/// - `pad`: `[min, add]` makes its bottom padding `max(kb, min) + add`;
/// - `fade`: fades it out over the keyboard's first `fade` points.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct KeyboardP {
    pub lift: Option<f32>,
    /// With `lift`: empty space at the bottom of the content the keyboard takes first, by
    /// padding (the element shrinks from below), before what is left lifts it.
    pub slack: Option<f32>,
    pub pad: Option<[f32; 2]>,
    pub fade: Option<f32>,
}

/// `edgeDrag`: zones (points in from the window's left and right edges) where a finger that
/// first moves away from that edge drives the element's `onEdgeDrag`, ahead of the scroll view
/// under it (a phone's swipe to open a drawer). A row that scrolls sideways keeps its own pan.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct EdgeDragP {
    pub left: Option<f32>,
    pub right: Option<f32>,
}

impl KeyboardP {
    /// The props with the keyboard's current overlap applied.
    pub fn apply(&self, p: &Props, kb: f32) -> Props {
        let mut out = p.clone();
        out.keyboard = None;
        if let Some(base) = self.lift {
            let over = (kb - base).max(0.0);
            let take = over.min(self.slack.unwrap_or(0.0).max(0.0));
            if take > 0.0 {
                out.pb = Some(p.pb.unwrap_or(0.0) + take);
            }
            out.y = Some(p.y.unwrap_or(0.0) - (over - take));
        }
        if let Some([min, add]) = self.pad {
            out.pb = Some(kb.max(min) + add);
        }
        if let Some(range) = self.fade.filter(|r| *r > 0.0) {
            let k = (1.0 - kb / range).clamp(0.0, 1.0);
            out.opacity = Some(p.opacity.unwrap_or(1.0) * k);
            if k <= 0.0 {
                out.inert = true;
            }
        }
        out
    }
}

/// Follows the phone's drawer stage (packages/mobile's DrawerStage): its progress `v`, 0 shut to
/// 1 open (a little past 1 while a finger pulls it open beyond its travel), applied by the engine
/// on each display frame, so what rides it moves with the finger and the stage's spring with no
/// TS round trip. Each track is `[v, value]` points, linear between them and carried on past the
/// ends along the end segments, and its value replaces the prop's. On desktops `v` stays 0.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StageP {
    pub x: Option<Vec<[f32; 2]>>,
    pub y: Option<Vec<[f32; 2]>>,
    pub scale: Option<Vec<[f32; 2]>>,
    pub opacity: Option<Vec<[f32; 2]>>,
    pub rotate: Option<Vec<[f32; 2]>>,
    pub radius: Option<Vec<[f32; 2]>>,
    /// The backdrop blur's standard deviation in points (`backdropBlur`), so a blur deepens or
    /// clears with the stage as a system material does over its animator's fraction, rather
    /// than fading a fixed blur in and out.
    pub blur: Option<Vec<[f32; 2]>>,
    /// Scales the fill's alpha (a blur's tint, which deepens with it).
    pub tint: Option<Vec<[f32; 2]>>,
    /// `x` and `rotate` follow the open drawer's side: they are given for the start (left)
    /// drawer and mirrored for the end one.
    pub signed: bool,
    /// Hidden at or above this progress.
    pub hide_above: Option<f32>,
}

impl StageP {
    /// The props with the stage at progress `v`, its drawer on side `sign` (1 start, -1 end).
    pub fn apply(&self, p: &Props, v: f32, sign: f32) -> Props {
        let mut out = p.clone();
        out.stage = None;
        let s = if self.signed { sign } else { 1.0 };
        let at = |t: &Option<Vec<[f32; 2]>>| t.as_deref().filter(|t| !t.is_empty()).map(|t| track_at(t, v));
        if let Some(x) = at(&self.x) {
            out.x = Some(x * s);
        }
        if let Some(y) = at(&self.y) {
            out.y = Some(y);
        }
        if let Some(k) = at(&self.scale) {
            out.scale = Some(k);
            // Keep `scale_in_flight` on any non-1.0 resting stage scale (e.g. the 0.9x blurred/veiled
            // chat strip beside an open drawer) so landing doesn't rasterize a duplicate 0.9x glyph set.
            out.scale_in_flight = v.fract().abs() > 1e-4 || (v > 1e-4 && (k - 1.0).abs() > 1e-4);
        }
        if let Some(o) = at(&self.opacity) {
            out.opacity = Some(o.clamp(0.0, 1.0));
        }
        if let Some(r) = at(&self.rotate) {
            out.rotate = Some(r * s);
        }
        if let Some(r) = at(&self.radius) {
            out.radius = Some(r.max(0.0));
        }
        if let Some(b) = at(&self.blur) {
            out.backdrop_blur = Some(b.max(0.0));
        }
        if let Some(k) = at(&self.tint)
            && let Some(c) = out.fill.as_mut()
        {
            c.0.a *= k.clamp(0.0, 1.0);
        }
        if self.hide_above.is_some_and(|h| v >= h) {
            out.hidden = true;
        }
        out
    }
}

/// A piecewise-linear track at `v`, carried on past its ends along the end segments.
pub(crate) fn track_at(t: &[[f32; 2]], v: f32) -> f32 {
    if t.len() == 1 {
        return t[0][1];
    }
    let seg = t.windows(2).position(|w| v <= w[1][0]).unwrap_or(t.len() - 2);
    let [a, b] = [t[seg], t[seg + 1]];
    let span = b[0] - a[0];
    if span.abs() < 1e-6 {
        return b[1];
    }
    a[1] + (b[1] - a[1]) * (v - a[0]) / span
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct MotionP {
    #[serde(default = "dur_default")]
    pub dur: f32,
    #[serde(default)]
    pub bounce: f32,
}
fn dur_default() -> f32 {
    0.3
}

/// One curve: a tween when `ease` (a cubic Bézier) is given, a stiffness/damping spring when
/// `stiffness` is, else a duration/bounce spring; `delay` holds it back that many seconds.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct CurveP {
    pub dur: Option<f32>,
    pub bounce: Option<f32>,
    pub ease: Option<[f32; 4]>,
    pub delay: f32,
    pub stiffness: Option<f32>,
    pub damping: Option<f32>,
    pub mass: Option<f32>,
}

/// `pressMotion`: the curves `pressScale` sinks on (`down`) and comes back on (`up`).
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct PressMotionP {
    pub down: CurveP,
    pub up: CurveP,
}

/// A presence effect: a named preset or explicit values (`opacity`, `scale`, `x`, `y`, `blur`).
#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum PresenceP {
    Preset(String),
    Effect(EffectP),
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct EffectP {
    pub opacity: Option<f32>,
    pub scale: Option<f32>,
    pub x: Option<f32>,
    pub y: Option<f32>,
    pub blur: Option<f32>,
    pub dur: Option<f32>,
    pub bounce: Option<f32>,
}

/// A slide end: an x offset, or `[x, y]`.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(untagged)]
pub enum Offset {
    X(f32),
    Xy([f32; 2]),
}

impl Offset {
    pub fn xy(self) -> [f32; 2] {
        match self {
            Offset::X(x) => [x, 0.0],
            Offset::Xy(p) => p,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct LoopP {
    pub kind: String,
    #[serde(default = "one")]
    pub period: f32,
    #[serde(default)]
    pub low: Option<f32>,
    #[serde(default)]
    pub high: Option<f32>,
    #[serde(default)]
    pub from: Option<Offset>,
    #[serde(default)]
    pub to: Option<Offset>,
    #[serde(default)]
    pub times: Option<u32>,
    #[serde(default)]
    pub delay: Option<f32>,
    #[serde(default)]
    pub frames: Vec<FrameP>,
    #[serde(default)]
    pub origin: Option<[f32; 2]>,
    #[serde(default)]
    pub ease: Option<String>,
    /// A status indicator's loop: plays on under the system's reduced motion (`motion.rs`).
    #[serde(default)]
    pub essential: bool,
    /// A `sequence` starts on the animation clock's next multiple of this many seconds, so
    /// sequences on the same beat step on the same frames (`Sequence::on_beat`).
    #[serde(default)]
    pub beat: Option<f32>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FrameP {
    pub at: f32,
    pub x: Option<f32>,
    pub y: Option<f32>,
    pub scale: Option<f32>,
    pub scale_x: Option<f32>,
    pub scale_y: Option<f32>,
    pub opacity: Option<f32>,
    pub rotate: Option<f32>,
}
fn one() -> f32 {
    1.0
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct FocusRingP {
    #[serde(default = "two")]
    pub width: f32,
    #[serde(default)]
    pub offset: f32,
    pub color: C,
    #[serde(default)]
    pub radius: Option<f32>,
}
fn two() -> f32 {
    2.0
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum TruncateP {
    On(bool),
    Mode(String),
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum RaiseP {
    On(bool),
    Order(i16),
    /// `{ order }`: painted above everything in the window at that order, as a `fixed` layer
    /// is, while keeping its place in the tree (its layout, state and native views stay put, so
    /// turning it on or off rebuilds nothing).
    Layer { order: i16 },
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct GrowthSpecP {
    pub dur: Option<f32>,
    pub bounce: Option<f32>,
    /// `feather` (default), `fastFeather`, `none`, `wordFade`.
    pub edge: Option<String>,
    pub clip: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum GrowthP {
    On(bool),
    Spec(GrowthSpecP),
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct FadeEdgeP {
    pub size: f32,
    pub stops: Option<Vec<[f32; 2]>>,
    pub linear: bool,
    pub feather: bool,
    pub full_at: Option<f32>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct ScrollFadeP {
    pub top: Option<FadeEdgeP>,
    pub bottom: Option<FadeEdgeP>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct VectorPathP {
    pub d: String,
    pub fill: Option<C>,
    pub stroke: Option<C>,
    pub stroke_width: Option<f32>,
    /// `round` (default) or `butt`.
    pub cap: Option<String>,
    pub opacity: Option<f32>,
    pub even_odd: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LinkPaintP {
    pub color: Option<C>,
    pub bg: Option<C>,
    pub underline: Option<C>,
    pub ring: Option<(C, f32)>,
}

/// A look for markdown links whose destination starts with `prefix`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LinkStyleP {
    pub prefix: String,
    pub color: Option<C>,
    pub weight: Option<f32>,
    pub bg: Option<C>,
    pub pad: Option<f32>,
    pub underline: Option<C>,
    pub ring: Option<(C, f32)>,
    pub hover: Option<LinkPaintP>,
    pub help: Option<String>,
}

/// A highlight over UTF-16 range `start..end` of an input's value.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MarkP {
    pub start: usize,
    pub end: usize,
    pub bg: Option<C>,
    pub color: Option<C>,
    pub radius: Option<f32>,
    pub pad: Option<f32>,
    pub vpad: Option<f32>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PasteAsEventP {
    pub min_chars: Option<usize>,
    pub min_lines: Option<usize>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DragOutP {
    pub paths: Vec<String>,
    pub text: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Props {
    /// Stable identity: Rune key, memo id, anchor and command target. Survives a React remount.
    pub id: Option<String>,
    /// Handler names this element listens to (`press`, `hover`, …); the reconciler fills it.
    pub on: Vec<String>,

    // Layout
    pub w: Option<Size>,
    pub h: Option<Size>,
    pub min_w: Option<Size>,
    pub max_w: Option<Size>,
    pub min_h: Option<Size>,
    pub max_h: Option<Size>,
    pub grow: Option<f32>,
    pub basis: Option<Size>,
    pub shrink: bool,
    pub pad: Option<f32>,
    pub px: Option<f32>,
    pub py: Option<f32>,
    pub pt: Option<f32>,
    pub pr: Option<f32>,
    pub pb: Option<f32>,
    pub pl: Option<f32>,
    pub mt: Option<f32>,
    pub mb: Option<f32>,
    pub ml: Option<f32>,
    pub mr: Option<f32>,
    pub mx: Option<f32>,
    pub my: Option<f32>,
    pub gap: Option<f32>,
    pub row_gap: Option<f32>,
    pub align: Option<String>,
    pub justify: Option<String>,
    pub self_align: Option<String>,
    pub center: bool,
    pub wrap: bool,
    pub aspect: Option<f32>,
    pub columns: Option<usize>,
    pub column: Option<usize>,
    pub absolute: Option<Insets>,
    pub inset: Option<f32>,
    pub raise: Option<RaiseP>,
    /// position:fixed: placed against the window and painted in its top layer.
    pub fixed: bool,
    pub dir: Option<String>,

    // Paint
    pub fill: Option<C>,
    pub gradient: Option<GradientP>,
    pub radial: Option<RadialP>,
    pub border: Option<C>,
    pub border_width: Option<f32>,
    /// Per-side widths `[top, right, bottom, left]`.
    pub border_sides: Option<[f32; 4]>,
    pub border_dash: Option<f32>,
    pub radius: Option<f32>,
    /// Per-corner radii `[topLeft, topRight, bottomRight, bottomLeft]`.
    pub corners: Option<[f32; 4]>,
    pub clip: Option<f32>,
    /// Soft clip `[left, top, right, bottom]`: content fades out over each width to the edge.
    pub clip_fade: Option<[f32; 4]>,
    pub shadow: Option<(f32, f32, C)>,
    pub shadows: Option<Vec<ShadowP>>,
    pub opacity: Option<f32>,
    pub blur: Option<f32>,
    pub backdrop_blur: Option<f32>,
    /// Effect layers (`crate::fx`): Liquid Glass lenses and rune-fx fills, under or over the children.
    pub fx: Option<crate::fx::FxList>,
    /// Lights over the element's box (`crate::fx`), lighting what is painted inside it.
    pub light: Option<Box<crate::fx::LightSpec>>,
    /// How the element stands under an enclosing `light`.
    pub lit: Option<crate::fx::LitSpec>,

    // State styles
    pub hover: Option<C>,
    pub press: Option<C>,
    pub hover_fill: Option<C>,
    pub press_fill: Option<C>,
    pub hover_border: Option<C>,
    pub press_border: Option<C>,
    pub hover_color: Option<C>,
    pub hover_opacity: Option<(f32, f32)>,
    pub hover_group: bool,
    pub press_scale: Option<f32>,
    pub press_motion: Option<PressMotionP>,
    pub hold_after: Option<f32>,
    pub focus_ring: Option<FocusRingP>,
    pub focus_fill: Option<C>,
    pub focus_border: Option<C>,
    pub disabled: bool,

    // Transform and motion
    pub x: Option<f32>,
    pub y: Option<f32>,
    pub scale: Option<f32>,
    /// Set by the stage while it moves `scale` between rests (`StageP::apply`).
    #[serde(skip)]
    pub scale_in_flight: bool,
    pub rotate: Option<f32>,
    pub origin: Option<[f32; 2]>,
    pub motion: Option<MotionP>,
    pub layout: Option<f32>,
    /// Rides the phone's keyboard frame by frame (`KeyboardP`).
    pub keyboard: Option<KeyboardP>,
    /// Edge swipe zones for `onEdgeDrag` (`EdgeDragP`).
    pub edge_drag: Option<EdgeDragP>,
    /// A drag or wheel over this element scrolls the viewport with this id (`El::wheel_scrolls`),
    /// as it would over that viewport: a tap shield over a list still lets the list be scrolled.
    pub wheel_scrolls: Option<String>,
    /// On the phone, a tap here leaves the focused text field focused (its keyboard up) instead of
    /// ending editing as a tap outside the field does: the composer's mic and dictation controls.
    pub keeps_keyboard: Option<bool>,
    /// Follows the phone's drawer stage frame by frame (`StageP`).
    pub stage: Option<StageP>,
    /// `"open"` on an `edgeDrag` element, `"close"` on a `drag` one: the finger drives the
    /// phone's drawer stage in the engine, and TS hears only where it settles.
    pub stage_drag: Option<String>,
    /// On the phone, with `drag`: Rune never gives this element a drag itself; the touches the
    /// scroll views inside it don't use (sideways where they can't scroll that way, down while
    /// they're at their top) are handed to it (`mobile/handoff.rs`). The file viewer's pager.
    pub scroll_handoff: bool,
    pub enter: Option<PresenceP>,
    pub exit: Option<PresenceP>,
    #[serde(rename = "loop")]
    pub loop_: Option<LoopP>,
    pub instant: bool,
    /// Its opacity applies to each paint beneath it rather than as one layer (`El::fade_through`),
    /// so Liquid Glass inside fades with its glyphs instead of vanishing until the fade lands.
    pub fade_through: bool,
    /// Shared-element motion (`El::matched`): mounting with the id of an element that leaves in
    /// the same commit, it starts where that one was drawn and springs (on `motion`) to its place.
    pub matched: Option<String>,
    /// The `matched` element flies in its destination's paint order and clips (a selection pill
    /// staying under the labels drawn after it) rather than above the window.
    pub matched_in_place: bool,

    // Interaction
    pub cursor: Option<String>,
    pub inert: bool,
    pub focusable: bool,
    /// A menu trigger: a mouse's primary button presses it as it goes down (`El::press_on_down`).
    pub press_on_down: bool,
    pub tab_index: Option<i32>,
    pub auto_focus: bool,
    pub focus_group: bool,
    pub keys: Vec<String>,
    pub keys_pass: Vec<String>,
    pub window_drag: bool,
    pub no_window_drag: bool,
    pub window_resize: Option<String>,
    pub title: Option<String>,
    pub title_side: Option<String>,
    pub drag_out: Option<DragOutP>,
    pub drop_exts: Option<Vec<String>>,

    // Scroll
    pub scroll_y: bool,
    pub scroll_x: bool,
    pub stick_bottom: bool,
    pub edge_fade: Option<f32>,
    pub scroll_fade: Option<ScrollFadeP>,
    pub no_scroll_anchor: bool,
    pub follow_stop: Option<f32>,
    pub far_from_bottom: Option<f32>,
    pub sticky: Option<String>,
    pub sticky_inset: Option<f32>,
    pub scroll_indicator: Option<crate::scroll_indicator::ScrollIndicatorP>,

    // Accessibility
    pub role: Option<String>,
    pub label: Option<String>,
    pub checked: Option<bool>,
    pub expanded: Option<bool>,
    pub selected: Option<bool>,
    /// Laid out but not drawn, hit-tested or announced (visibility:hidden).
    pub hidden: bool,
    pub a11y_hidden: bool,
    /// Text inside follows the system's text size (iOS Dynamic Type, Android font scale) up to
    /// this factor (`text::follow`).
    pub text_scale: Option<f32>,

    // Overlays
    pub anchor: Option<AnchorP>,
    pub modal: Option<ModalP>,

    // Text
    pub content: Option<String>,
    pub spans: Option<Vec<Run>>,
    pub size: Option<f32>,
    pub weight: Option<f32>,
    pub line_height: Option<f32>,
    pub tracking: Option<f32>,
    pub color: Option<C>,
    pub mono: bool,
    pub family: Option<String>,
    /// CSS `font-feature-settings`, e.g. `"'ss01' 1, 'tnum' 1"`.
    pub features: Option<String>,
    pub italic: bool,
    pub underline: bool,
    pub strike: bool,
    pub selectable: bool,
    pub selection_group: bool,
    pub selection_color: Option<C>,
    pub max_lines: Option<usize>,
    pub truncate: Option<TruncateP>,
    pub nowrap: bool,
    pub balance: bool,
    /// `<text>` and `<markdown>`: CSS `overflow-wrap: anywhere`, so a word wider than the line (a
    /// URL, hash or token) breaks inside itself instead of running past the element's edge.
    pub wrap_anywhere: bool,
    pub text_align: Option<String>,
    pub text_case: Option<String>,

    // Input
    pub placeholder: Option<String>,
    pub placeholder_color: Option<C>,
    pub value: Option<String>,
    pub multiline: bool,
    pub secure: bool,
    pub spellcheck: Option<bool>,
    /// HTML `inputmode` (`text`, `email`, `url`, `search`, `numeric`, `decimal`, `tel`, `none`): the
    /// on-screen keyboard a phone shows, and whether the field holds prose.
    pub input_mode: Option<String>,
    /// HTML `autocapitalize` (`none`, `words`, `sentences`, `characters`); unset follows `input_mode`.
    pub autocapitalize: Option<String>,
    /// HTML `autocorrect`: the on-screen keyboard's corrections and suggestions; unset follows `input_mode`.
    pub autocorrect: Option<bool>,
    /// HTML `autocomplete` token (`email`, `username`, `one-time-code`, `postal-code`, …) the OS fills from.
    pub autofill: Option<String>,
    pub read_only: bool,
    pub select_on_focus: bool,
    pub caret_color: Option<C>,
    pub min_lines: Option<usize>,
    pub marks: Option<Vec<MarkP>>,
    pub paste_as_event: Option<PasteAsEventP>,

    // Image, icon, video, surface
    pub src: Option<String>,
    pub fit: Option<String>,
    pub touch: Option<String>,
    pub max_raster_pt: Option<f32>,
    pub warm_image: Option<bool>,
    pub local_thumbnail_revision: Option<String>,
    pub tint: Option<C>,
    pub svg: Option<String>,
    /// `<vector>`: names its `svg`, so a drawing sent before comes back as its key alone
    /// (`media::keep_drawing`).
    pub svg_key: Option<u64>,
    /// The shared text (`protocol::TEXTS`) `svg` came as, 0 when it came inline: two vectors
    /// showing the same one show the same drawing.
    #[serde(skip)]
    pub svg_text: u32,
    /// For a `<vector>`, a hash of every prop but its drawing (`svg`, else `paths`) as the host
    /// sent them, so a set that changes only the drawing redraws it in place without rebuilding
    /// the window (`media::redraw_vector`). 0 when it has neither.
    #[serde(skip)]
    pub drawing_rest: u64,
    /// A hash of every prop but the ones a host moves frame by frame on its own (`x`, `y`,
    /// `scale`, `opacity`, `motion`) as it sent them: two sets with the same one differ only in
    /// where and how the element is drawn, which its live transform shows without building its
    /// window again (`view::live_props`). 0 when the props weren't an object.
    #[serde(skip)]
    pub transform_rest: u64,
    /// A hash of every prop but `value`, made like `transform_rest`: two sets of a field with the
    /// same one differ only in its text (`tree::Tree::apply` lets a field's echo of its own typing go).
    #[serde(skip)]
    pub value_rest: u64,
    pub name: Option<String>,
    pub view: Option<f32>,
    pub view_box: Option<[f32; 2]>,
    pub paths: Option<Vec<VectorPathP>>,
    /// `<vector>`: its `paths` are drawn once into a texture, which is shown until they change.
    pub cache: bool,
    pub spin: Option<f32>,
    pub autoplay: bool,
    pub muted: bool,
    #[serde(rename = "loopMedia")]
    pub loop_media: bool,
    /// 0–1; left out is full volume.
    pub volume: Option<f32>,

    // List
    pub estimate: Option<f32>,
    pub overscan: Option<(f32, f32)>,
    pub growth: Option<GrowthP>,
    pub arrives_whole: bool,

    // Markdown
    pub streaming: bool,
    pub md_style: Option<serde_json::Value>,
    pub link_styles: Option<Vec<LinkStyleP>>,
    /// Markdown image sources as written → what to load (path, `file://`, `blob:N`).
    pub images: Option<std::collections::HashMap<String, String>>,
    pub image_radius: Option<f32>,
    /// `:name:` shortcodes drawn as pictures (custom emoji): name → what to load (`blob:N`).
    pub emotes: Option<std::collections::HashMap<String, String>>,

    // Webview
    pub url: Option<String>,
    pub html: Option<String>,
    pub rune_version: Option<u8>,
    pub rune_active: Option<bool>,
    pub rune_session: Option<Box<str>>,
    pub rune_source: Option<Box<str>>,
    pub rune_initial: Option<Box<str>>,
    pub still: bool,
    /// `<htmlpage>` while it isn't seen: 0 runs, 1 frozen with its picture kept, 2 frozen with its picture let go (and,
    /// for a page nobody touched, closed until it's wanted again).
    pub page_sleep: Option<u8>,
    pub transparent: bool,
    pub devtools: bool,
    pub user_agent: Option<String>,
    pub preload: Option<String>,
    /// Custom URL schemes this webview serves through TS (`request` events).
    pub protocols: Vec<String>,
    /// The page may capture the microphone without a prompt.
    pub microphone: bool,

    // Window
    pub kind: Option<String>,
    pub min_size: Option<[f32; 2]>,
    pub max_size: Option<[f32; 2]>,
    pub position: Option<[i32; 2]>,
    pub resizable: Option<bool>,
    pub frameless: bool,
    pub always_on_top: bool,
    pub click_through: bool,
    pub forward_mouse: bool,
    pub content_protection: bool,
    /// Its elements' `id`s are its own: a command reaches them only by naming this window, and one
    /// that names none never finds them (the draft preview's copy of the interface).
    pub isolated: bool,
    pub visible: Option<bool>,
    pub bg: Option<C>,
    pub titlebar: Option<f32>,
    pub titlebar_controls: Option<bool>,
    pub traffic_lights: Option<[f32; 2]>,
    pub dark: Option<bool>,
    /// The window's page zoom (Electron's `setZoomFactor`), 1 unzoomed.
    pub zoom: Option<f32>,
    /// CSS `-webkit-font-smoothing` for the window's text on macOS, `antialiased` unset.
    pub font_smoothing: Option<String>,
}

impl Props {
    /// Built at the window root rather than in place: fixed layers and anchored overlays.
    pub fn lifted(&self) -> bool {
        self.fixed || self.anchor.is_some()
    }

    pub fn listens(&self, name: &str) -> bool {
        self.on.iter().any(|n| n == name)
    }
}
