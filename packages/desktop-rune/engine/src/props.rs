use rune::Color;
use serde::{Deserialize, Deserializer};
use serde_json::Value as J;

/// Reads a prop that takes one of several JSON shapes. Derived `#[serde(untagged)]` can't: rolldown (linked through the
/// in-engine transpiler) turns on serde_json's `arbitrary_precision`, which hands buffered fractional numbers to
/// untagged variants as maps, so every non-integer number failed the whole node's props.
pub(crate) fn one_of<'de, D: Deserializer<'de>, T>(d: D, expected: &'static str, pick: impl FnOnce(J) -> Option<T>) -> Result<T, D::Error> {
    pick(J::deserialize(d)?).ok_or_else(|| serde::de::Error::custom(format_args!("expected {expected}")))
}

pub(crate) fn json_f32(v: &J) -> Option<f32> {
    v.as_f64().map(|n| n as f32)
}

macro_rules! deserialize_one_of {
    ($ty:ty, $expected:literal, $pick:expr) => {
        impl<'de> serde::Deserialize<'de> for $ty {
            fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                $crate::props::one_of(d, $expected, $pick)
            }
        }
    };
}
pub(crate) use deserialize_one_of;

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
    Pdf,
    PdfPage,
    RuneGame,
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
            "pdf" => Kind::Pdf,
            "pdfpage" => Kind::PdfPage,
            "runegame" => Kind::RuneGame,
            "runepage" => Kind::RunePage,
            _ => Kind::Col,
        }
    }
}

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

#[derive(Clone, Debug)]
pub enum Size {
    Pt(f32),
    Str(String),
}
deserialize_one_of!(Size, "a number or a string", |v| match v {
    J::String(s) => Some(Size::Str(s)),
    v => json_f32(&v).map(Size::Pt),
});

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

#[derive(Clone, Copy, Debug)]
pub enum RadiusP {
    Circle(f32),
    Ellipse([f32; 2]),
}
deserialize_one_of!(RadiusP, "a radius or [rx, ry]", |v| json_f32(&v).map(RadiusP::Circle).or_else(|| serde_json::from_value(v).ok().map(RadiusP::Ellipse)));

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
    pub wheel_outside: bool,
    pub return_focus: Option<bool>,
    pub live_pages: bool,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct KeyboardP {
    pub lift: Option<f32>,
    pub slack: Option<f32>,
    pub pad: Option<[f32; 2]>,
    pub fade: Option<f32>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct EdgeDragP {
    pub left: Option<f32>,
    pub right: Option<f32>,
}

impl KeyboardP {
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

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StageP {
    pub x: Option<Vec<[f32; 2]>>,
    pub y: Option<Vec<[f32; 2]>>,
    pub scale: Option<Vec<[f32; 2]>>,
    pub opacity: Option<Vec<[f32; 2]>>,
    pub rotate: Option<Vec<[f32; 2]>>,
    pub radius: Option<Vec<[f32; 2]>>,
    pub blur: Option<Vec<[f32; 2]>>,
    pub tint: Option<Vec<[f32; 2]>>,
    pub signed: bool,
    pub hide_above: Option<f32>,
}

impl StageP {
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
            out.scale_in_flight = v.fract().abs() > 1e-4;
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

fn track_at(t: &[[f32; 2]], v: f32) -> f32 {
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

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct PressMotionP {
    pub down: CurveP,
    pub up: CurveP,
}

#[derive(Clone, Debug)]
pub enum PresenceP {
    Preset(String),
    Effect(EffectP),
}
deserialize_one_of!(PresenceP, "a preset name or an effect", |v| match v {
    J::String(s) => Some(PresenceP::Preset(s)),
    v @ J::Object(_) => serde_json::from_value(v).ok().map(PresenceP::Effect),
    _ => None,
});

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

#[derive(Clone, Copy, Debug)]
pub enum Offset {
    X(f32),
    Xy([f32; 2]),
}
deserialize_one_of!(Offset, "a number or [x, y]", |v| json_f32(&v).map(Offset::X).or_else(|| serde_json::from_value(v).ok().map(Offset::Xy)));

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
    #[serde(default)]
    pub essential: bool,
    #[serde(default)]
    pub live: bool,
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

#[derive(Clone, Debug)]
pub enum RaiseP {
    On(bool),
    Order(i16),
}
deserialize_one_of!(RaiseP, "a boolean or an order", |v| match v {
    J::Bool(b) => Some(RaiseP::On(b)),
    v => v.as_i64().and_then(|n| i16::try_from(n).ok()).map(RaiseP::Order),
});

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct GrowthSpecP {
    pub dur: Option<f32>,
    pub bounce: Option<f32>,
    pub edge: Option<String>,
    pub clip: Option<bool>,
}

#[derive(Clone, Debug)]
pub enum GrowthP {
    On(bool),
    Spec(GrowthSpecP),
}
deserialize_one_of!(GrowthP, "a boolean or a growth spec", |v| match v {
    J::Bool(b) => Some(GrowthP::On(b)),
    v @ J::Object(_) => serde_json::from_value(v).ok().map(GrowthP::Spec),
    _ => None,
});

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
    pub id: Option<String>,
    /// The document a subtree shows (a conversation, a dialog): input held across a host wake reaches a control only
    /// inside the same scopes.
    pub input_scope: Option<String>,
    pub on: Vec<String>,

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
    pub fixed: bool,
    pub dir: Option<String>,

    pub fill: Option<C>,
    pub gradient: Option<GradientP>,
    pub radial: Option<RadialP>,
    pub border: Option<C>,
    pub border_width: Option<f32>,
    pub border_sides: Option<[f32; 4]>,
    pub border_dash: Option<f32>,
    pub radius: Option<f32>,
    pub corners: Option<[f32; 4]>,
    pub clip: Option<f32>,
    pub clip_fade: Option<[f32; 4]>,
    pub shadow: Option<(f32, f32, C)>,
    pub shadows: Option<Vec<ShadowP>>,
    pub opacity: Option<f32>,
    pub blur: Option<f32>,
    pub backdrop_blur: Option<f32>,
    pub fx: Option<crate::fx::FxList>,
    pub light: Option<Box<crate::fx::LightSpec>>,
    pub lit: Option<crate::fx::LitSpec>,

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

    pub x: Option<f32>,
    pub y: Option<f32>,
    pub scale: Option<f32>,
    #[serde(skip)]
    pub scale_in_flight: bool,
    pub rotate: Option<f32>,
    pub origin: Option<[f32; 2]>,
    pub motion: Option<MotionP>,
    pub layout: Option<f32>,
    pub keyboard: Option<KeyboardP>,
    pub edge_drag: Option<EdgeDragP>,
    pub stage: Option<StageP>,
    pub stage_drag: Option<String>,
    pub enter: Option<PresenceP>,
    pub exit: Option<PresenceP>,
    #[serde(rename = "loop")]
    pub loop_: Option<LoopP>,
    pub instant: bool,
    pub fade_through: bool,
    pub matched: Option<String>,
    pub matched_in_place: bool,

    pub cursor: Option<String>,
    pub inert: bool,
    pub focusable: bool,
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

    pub role: Option<String>,
    pub label: Option<String>,
    pub checked: Option<bool>,
    pub expanded: Option<bool>,
    pub selected: Option<bool>,
    pub hidden: bool,
    pub a11y_hidden: bool,

    pub anchor: Option<AnchorP>,
    pub modal: Option<ModalP>,

    pub content: Option<String>,
    pub spans: Option<Vec<Run>>,
    pub size: Option<f32>,
    pub weight: Option<f32>,
    pub line_height: Option<f32>,
    pub tracking: Option<f32>,
    pub color: Option<C>,
    pub mono: bool,
    pub family: Option<String>,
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
    pub wrap_anywhere: bool,
    pub text_align: Option<String>,
    pub text_case: Option<String>,

    pub placeholder: Option<String>,
    pub placeholder_color: Option<C>,
    pub value: Option<String>,
    /// The engine `rev` of the last input report the host's `value` caught up with.
    pub input_seen: Option<u64>,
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

    pub src: Option<String>,
    pub fit: Option<String>,
    pub max_raster_pt: Option<f32>,
    pub local_thumbnail_revision: Option<String>,
    pub tint: Option<C>,
    pub svg: Option<String>,
    pub svg_key: Option<u64>,
    /// The content hash of an SVG sent as a shared text: what its rasters are cached under, so a host generation that
    /// sends the same drawing again (under its own text ids, as a woken one does) finds the raster the last one made.
    #[serde(skip)]
    pub svg_digest: u64,
    #[serde(skip)]
    pub drawing_rest: u64,
    #[serde(skip)]
    pub raw: Option<std::sync::Arc<[u8]>>,
    pub name: Option<String>,
    pub view: Option<f32>,
    pub view_box: Option<[f32; 2]>,
    pub paths: Option<Vec<VectorPathP>>,
    pub cache: bool,
    pub spin: Option<f32>,
    pub autoplay: bool,
    pub muted: bool,
    #[serde(rename = "loopMedia")]
    pub loop_media: bool,
    pub volume: Option<f32>,

    pub estimate: Option<f32>,
    pub overscan: Option<(f32, f32)>,
    pub growth: Option<GrowthP>,
    pub arrives_whole: bool,

    pub streaming: bool,
    pub md_style: Option<serde_json::Value>,
    pub link_styles: Option<Vec<LinkStyleP>>,
    pub images: Option<std::collections::HashMap<String, String>>,
    pub image_radius: Option<f32>,
    pub emotes: Option<std::collections::HashMap<String, String>>,

    pub url: Option<String>,
    /// `<pdf>`: the page it opens at; `<pdfpage>`: the page it draws (from 1).
    pub page: Option<u32>,
    pub html: Option<String>,
    pub game_source: Option<Box<str>>,
    pub rune_version: Option<u8>,
    pub rune_session: Option<Box<str>>,
    pub rune_source: Option<Box<str>>,
    pub rune_initial: Option<Box<str>>,
    pub transparent: bool,
    pub devtools: bool,
    pub user_agent: Option<String>,
    pub preload: Option<String>,
    pub protocols: Vec<String>,
    pub microphone: bool,
    /// `<htmlpage>`: a picture of the page (a chat card, a tool's shot): it settles, then holds still.
    pub still: bool,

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
    pub isolated: bool,
    pub visible: Option<bool>,
    pub activate: Option<bool>,
    pub bg: Option<C>,
    pub titlebar: Option<f32>,
    pub titlebar_controls: Option<bool>,
    pub traffic_lights: Option<[f32; 2]>,
    pub dark: Option<bool>,
    pub zoom: Option<f32>,
    pub font_smoothing: Option<String>,
}

impl Props {
    pub fn lifted(&self) -> bool {
        self.fixed || self.anchor.is_some()
    }

    pub fn listens(&self, name: &str) -> bool {
        self.on.iter().any(|n| n == name)
    }
}
