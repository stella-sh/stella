//! `<canvas>` 2D contexts for native pages. Page scripts record drawing calls (`page.js`'s
//! `CanvasRenderingContext2D`) into a numeric op stream; before a frame (or a read such as
//! `getImageData`) the stream is replayed here into a vello_cpu scene over the canvas's last pixels, and
//! the result becomes the canvas element's raster image, which Blitz lays out and paints like an `<img>`.
//! Text is shaped with the document's own fonts (Parley, the same `@font-face` fonts the page uses).

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

use anyrender::{AntiAliasing, Filter, ImageRenderer, PaintScene, Scene, filters::FilterEffect};
use anyrender_vello_cpu::VelloCpuImageRenderer;
use blitz_dom::node::{ImageData as DomImage, RasterImageData, SpecialElementData};
use blitz_dom::{BaseDocument, FontContext};
use blitz_traits::node_id::NodeId;
use kurbo::{
    Affine, Arc as KArc, BezPath, Cap, Join, PathEl, Point, Rect, RoundedRect, RoundedRectRadii,
    Shape, Stroke, Vec2,
};
use parley::{
    FontFamily, FontStyle, FontWeight, Layout, LayoutContext, PositionedLayoutItem, StyleProperty,
};
use peniko::color::{AlphaColor, Srgb, parse_color};
use peniko::{
    BlendMode, Compose, Extend, Fill, Gradient, ImageAlphaType, ImageBrush, ImageData, ImageFormat,
    ImageQuality, ImageSampler, Mix,
};

type Color = AlphaColor<Srgb>;

#[derive(Clone)]
enum Src {
    Color(Color),
    Gradient(u32),
    Pattern(u32),
}

#[derive(Clone)]
struct Font {
    family: String,
    size: f32,
    weight: f32,
    italic: bool,
}

impl Default for Font {
    fn default() -> Self {
        Font {
            family: "sans-serif".into(),
            size: 10.0,
            weight: 400.0,
            italic: false,
        }
    }
}

#[derive(Clone)]
struct State {
    t: Affine,
    fill: Src,
    stroke: Src,
    line_width: f64,
    cap: Cap,
    join: Join,
    miter: f64,
    dash: Vec<f64>,
    dash_offset: f64,
    alpha: f32,
    blend: BlendMode,
    font: Font,
    align: u8,
    baseline: u8,
    rtl: bool,
    letter_spacing: f32,
    word_spacing: f32,
    shadow_blur: f64,
    shadow_color: Color,
    shadow_dx: f64,
    shadow_dy: f64,
    smoothing: bool,
    /// Clip paths in canvas pixels, innermost last.
    clips: Vec<(BezPath, Fill)>,
}

impl Default for State {
    fn default() -> Self {
        State {
            t: Affine::IDENTITY,
            fill: Src::Color(Color::BLACK),
            stroke: Src::Color(Color::BLACK),
            line_width: 1.0,
            cap: Cap::Butt,
            join: Join::Miter,
            miter: 10.0,
            dash: Vec::new(),
            dash_offset: 0.0,
            alpha: 1.0,
            blend: BlendMode::default(),
            font: Font::default(),
            align: 0,
            baseline: 0,
            rtl: false,
            letter_spacing: 0.0,
            word_spacing: 0.0,
            shadow_blur: 0.0,
            shadow_color: Color::TRANSPARENT,
            shadow_dx: 0.0,
            shadow_dy: 0.0,
            smoothing: true,
            clips: Vec::new(),
        }
    }
}

/// Immutable paint source pinned by a queued drawImage or createPattern. Canvas
/// pixels are shared until the source is redrawn, resized or transferred.
#[derive(Clone)]
struct Capture {
    image: ImageData,
    tainted: bool,
}

struct Canvas {
    w: u32,
    h: u32,
    /// Premultiplied RGBA, `w * h * 4`; `None` while fully transparent.
    pixels: Option<Arc<Vec<u8>>>,
    opaque: bool,
    state: State,
    stack: Vec<State>,
    /// The current path, in canvas pixels (points are transformed as they're added).
    path: BezPath,
    saved_paths: Vec<BezPath>,
    gradients: HashMap<u32, Gradient>,
    patterns: HashMap<u32, (ImageData, Extend, Extend)>,
    renderer: Option<VelloCpuImageRenderer>,
    deferred: bool,
    /// It has drawn an image from a file or the network (or a canvas that had): its pixels can't be read back
    /// (`getImageData`, `toDataURL`), as a WebView's opaque-origin page can't read a cross-origin image's.
    tainted: bool,
}

impl Canvas {
    fn new(w: u32, h: u32) -> Canvas {
        Canvas {
            w,
            h,
            pixels: None,
            opaque: false,
            state: State::default(),
            stack: Vec::new(),
            path: BezPath::new(),
            saved_paths: Vec::new(),
            gradients: HashMap::new(),
            patterns: HashMap::new(),
            renderer: None,
            deferred: false,
            tainted: false,
        }
    }
    fn enforce_opaque(&mut self) {
        if self.opaque {
            let pixels = self
                .pixels
                .get_or_insert_with(|| Arc::new(vec![0; (self.w * self.h * 4) as usize]));
            for pixel in Arc::make_mut(pixels).chunks_exact_mut(4) {
                pixel[3] = 255;
            }
        }
    }
    fn bounds(&self) -> Rect {
        Rect::new(0.0, 0.0, self.w as f64, self.h as f64)
    }
}

struct Canvases {
    map: HashMap<u64, Canvas>,
    captures: HashMap<u64, Vec<Option<Capture>>>,
    lcx: LayoutContext<[u8; 0]>,
    measured: HashMap<(String, String, u32), [f64; 12]>,
}

thread_local! {
    static CANVASES: RefCell<Canvases> = RefCell::new(Canvases { map: HashMap::new(), captures: HashMap::new(), lcx: LayoutContext::new(), measured: HashMap::new() });
}

/// The pixels of canvases whose nodes were dropped (`innerHTML` replacing them): a page that redraws its charts
/// this way would otherwise keep every earlier one until it closes.
pub(crate) fn forget(gone: &[f64]) {
    CANVASES.with_borrow_mut(|cs| {
        for &id in gone {
            cs.map.remove(&(id as u64));
            cs.captures.remove(&(id as u64));
        }
    });
}

fn color(s: &str) -> Option<Color> {
    let s = s.trim();
    if s.eq_ignore_ascii_case("transparent") {
        return Some(Color::TRANSPARENT);
    }
    parse_color(s).ok().map(|c| c.to_alpha_color::<Srgb>())
}

/// Parses a CSS `font` shorthand ("italic 600 13px/1.2 'Mona Sans', sans-serif").
fn parse_font(s: &str, base: &Font) -> Option<Font> {
    let mut f = Font {
        family: base.family.clone(),
        size: base.size,
        weight: 400.0,
        italic: false,
    };
    let mut rest = s.trim();
    loop {
        let (tok, tail) = match rest.find(char::is_whitespace) {
            Some(i) => (&rest[..i], rest[i..].trim_start()),
            None => (rest, ""),
        };
        let lower = tok.to_ascii_lowercase();
        match lower.as_str() {
            "normal" | "small-caps" | "ultra-condensed" | "extra-condensed" | "condensed"
            | "semi-condensed" | "semi-expanded" | "expanded" | "extra-expanded"
            | "ultra-expanded" => {}
            "italic" | "oblique" => f.italic = true,
            "bold" | "bolder" => f.weight = 700.0,
            "lighter" => f.weight = 300.0,
            _ if !lower.is_empty() && lower.chars().all(|c| c.is_ascii_digit()) => {
                f.weight = lower.parse().ok()?
            }
            _ => {
                // The size, optionally with a line height, then the family list.
                let size = tok.split('/').next()?;
                let num = |suffix: &str| {
                    size.strip_suffix(suffix)
                        .and_then(|v| v.parse::<f32>().ok())
                };
                f.size = if let Some(v) = num("px") {
                    v
                } else if let Some(v) = num("pt") {
                    v * 4.0 / 3.0
                } else if let Some(v) = num("rem") {
                    v * 16.0
                } else if let Some(v) = num("em") {
                    v * base.size
                } else if let Some(v) = num("%") {
                    v * base.size / 100.0
                } else {
                    return None;
                };
                let fam = tail.trim();
                if fam.is_empty() {
                    return None;
                }
                f.family = fam.to_owned();
                return Some(f);
            }
        }
        if tail.is_empty() {
            return None;
        }
        rest = tail;
    }
}

fn blend(op: u32) -> BlendMode {
    let c = |c| BlendMode::new(Mix::Normal, c);
    let m = |m| BlendMode::new(m, Compose::SrcOver);
    match op {
        1 => c(Compose::SrcIn),
        2 => c(Compose::SrcOut),
        3 => c(Compose::SrcAtop),
        4 => c(Compose::DestOver),
        5 => c(Compose::DestIn),
        6 => c(Compose::DestOut),
        7 => c(Compose::DestAtop),
        8 => c(Compose::Plus),
        9 => c(Compose::Copy),
        10 => c(Compose::Xor),
        11 => m(Mix::Multiply),
        12 => m(Mix::Screen),
        13 => m(Mix::Overlay),
        14 => m(Mix::Darken),
        15 => m(Mix::Lighten),
        16 => m(Mix::ColorDodge),
        17 => m(Mix::ColorBurn),
        18 => m(Mix::HardLight),
        19 => m(Mix::SoftLight),
        20 => m(Mix::Difference),
        21 => m(Mix::Exclusion),
        22 => m(Mix::Hue),
        23 => m(Mix::Saturation),
        24 => m(Mix::Color),
        25 => m(Mix::Luminosity),
        _ => BlendMode::default(),
    }
}

/// Appends an arc (canvas `arc`/`ellipse` semantics, angles in radians) to `path` in user space, then
/// transformed by `t`; connects from the current point with a line.
fn add_arc(
    path: &mut BezPath,
    t: Affine,
    c: Point,
    rx: f64,
    ry: f64,
    rot: f64,
    a0: f64,
    a1: f64,
    ccw: bool,
) {
    use std::f64::consts::TAU;
    let mut sweep = a1 - a0;
    if !ccw {
        if sweep >= TAU {
            sweep = TAU;
        } else {
            sweep = sweep.rem_euclid(TAU);
            if sweep == 0.0 && a1 != a0 {
                sweep = 0.0;
            }
        }
    } else if -sweep >= TAU {
        sweep = -TAU;
    } else {
        sweep = -((-sweep).rem_euclid(TAU));
    }
    let arc = KArc {
        center: c,
        radii: Vec2::new(rx, ry),
        start_angle: a0,
        sweep_angle: sweep,
        x_rotation: rot,
    };
    let start = t * (c + Vec2::new(rx * a0.cos(), ry * a0.sin()).rotate(rot));
    if path.elements().is_empty() || matches!(path.elements().last(), Some(PathEl::ClosePath)) {
        path.move_to(start);
    } else {
        path.line_to(start);
    }
    arc.to_cubic_beziers(0.1, |p1, p2, p| path.curve_to(t * p1, t * p2, t * p));
}

trait V2Rotate {
    fn rotate(self, a: f64) -> Vec2;
}
impl V2Rotate for Vec2 {
    fn rotate(self, a: f64) -> Vec2 {
        let (s, c) = a.sin_cos();
        Vec2::new(self.x * c - self.y * s, self.x * s + self.y * c)
    }
}

fn current_point(path: &BezPath) -> Option<Point> {
    let mut start = None;
    let mut last = None;
    for el in path.elements() {
        match *el {
            PathEl::MoveTo(p) => {
                start = Some(p);
                last = Some(p);
            }
            PathEl::LineTo(p) | PathEl::QuadTo(_, p) | PathEl::CurveTo(_, _, p) => last = Some(p),
            PathEl::ClosePath => last = start,
        }
    }
    last
}

/// Ops read from the stream page.js writes; see `page.js` `OP`.
struct Reader<'a> {
    ops: &'a [f64],
    i: usize,
    strs: std::str::Split<'a, char>,
}
impl Reader<'_> {
    fn n(&mut self) -> f64 {
        let v = self.ops.get(self.i).copied().unwrap_or(0.0);
        self.i += 1;
        v
    }
    fn p(&mut self) -> Point {
        let x = self.n();
        let y = self.n();
        Point::new(x, y)
    }
    fn s(&mut self) -> &str {
        self.strs.next().unwrap_or("")
    }
}

/// Whether drawing node `id` taints a canvas: another canvas that is tainted, or an image that isn't a `data:` URL.
fn taints(doc: &BaseDocument, id: NodeId, canvases: &HashMap<u64, Canvas>) -> bool {
    if let Some(c) = canvases.get(&id.as_u64()) {
        return c.tainted;
    }
    let src = doc
        .get_node(id)
        .and_then(|n| n.element_data())
        .and_then(|e| e.attr(blitz_dom::LocalName::from("src")));
    !src.is_some_and(|s| {
        s.trim_start()
            .get(..5)
            .is_some_and(|p| p.eq_ignore_ascii_case("data:"))
    })
}

fn image_of(
    doc: &BaseDocument,
    id: NodeId,
    canvases: &HashMap<u64, Canvas>,
) -> Option<(ImageData, u32, u32)> {
    if let Some(c) = canvases.get(&id.as_u64()) {
        let px = c.pixels.clone()?;
        return Some((
            ImageData {
                data: peniko::Blob::new(px),
                format: ImageFormat::Rgba8,
                alpha_type: ImageAlphaType::AlphaPremultiplied,
                width: c.w,
                height: c.h,
            },
            c.w,
            c.h,
        ));
    }
    let el = doc.get_node(id)?.element_data()?;
    let img = el.raster_image_data()?;
    Some((
        ImageData {
            data: img.data.clone(),
            format: ImageFormat::Rgba8,
            alpha_type: ImageAlphaType::Alpha,
            width: img.width,
            height: img.height,
        },
        img.width,
        img.height,
    ))
}

/// Only a standalone OffscreenCanvas owns its detached node. The JS finalizer
/// for the last controller releases it, never a transferred DOM placeholder.
pub(crate) fn release(doc: &mut BaseDocument, id: NodeId) {
    let Some(node) = doc.get_node(id) else { return };
    if node.parent.is_some()
        || !node
            .element_data()
            .is_some_and(|e| &*e.name.local == "canvas")
    {
        return;
    }
    CANVASES.with_borrow_mut(|cs| {
        cs.map.remove(&id.as_u64());
        cs.captures.remove(&id.as_u64());
    });
    doc.mutate().remove_node_if_unparented(id);
}

/// Keep strides, allocations and Vello tile indices bounded on native entry too.
pub(crate) fn valid_size(w: u32, h: u32) -> bool {
    w <= 16384 && h <= 16384 && u64::from(w) * u64::from(h) <= 1 << 24
}

/// Return an index into this destination's next operation batch. The queued
/// paint must not observe a future frame of the source (or a closed bitmap).
pub(crate) fn capture(doc: &BaseDocument, dst: NodeId, src: NodeId) -> usize {
    CANVASES.with_borrow_mut(|cs| {
        let image = image_of(doc, src, &cs.map).map(|(image, _, _)| Capture {
            image,
            tainted: taints(doc, src, &cs.map),
        });
        let list = cs.captures.entry(dst.as_u64()).or_default();
        list.push(image);
        list.len() - 1
    })
}

pub(crate) fn capture_bitmap(dst: NodeId, w: u32, h: u32, data: Vec<u8>) -> usize {
    let image = ImageData {
        data: peniko::Blob::new(Arc::new(data)),
        format: ImageFormat::Rgba8,
        alpha_type: ImageAlphaType::Alpha,
        width: w,
        height: h,
    };
    CANVASES.with_borrow_mut(|cs| {
        let list = cs.captures.entry(dst.as_u64()).or_default();
        list.push(Some(Capture {
            image,
            tainted: false,
        }));
        list.len() - 1
    })
}

/// Copy straight-alpha pixels, optionally giving up the entire output bitmap.
/// A transfer clears only the bitmap, not the context's transform, path or styles.
pub(crate) fn snapshot(
    doc: &mut BaseDocument,
    id: NodeId,
    take: bool,
) -> Option<(u32, u32, Vec<u8>)> {
    let result = CANVASES.with_borrow_mut(|cs| {
        if let Some(c) = cs.map.get_mut(&id.as_u64()) {
            if c.tainted {
                return None;
            }
            let px = c
                .pixels
                .as_ref()
                .map_or_else(|| vec![0; (c.w * c.h * 4) as usize], |p| unpremultiply(p));
            if take {
                c.pixels = None;
                c.enforce_opaque();
            }
            return Some((c.w, c.h, px));
        }
        let el = doc.get_node(id)?.element_data()?;
        let img = el.raster_image_data()?;
        if take || !valid_size(img.width, img.height) || taints(doc, id, &cs.map) {
            return None;
        }
        Some((img.width, img.height, img.data.as_ref().to_vec()))
    });
    if take && result.is_some() {
        publish(doc, id);
    }
    result
}

/// bitmaprenderer replaces its output bitmap; it does not draw over the old
/// frame, and the next read or capture sees exactly the transferred image.
pub(crate) fn replace(
    doc: &mut BaseDocument,
    id: NodeId,
    w: u32,
    h: u32,
    bytes: Option<Vec<u8>>,
    alpha: bool,
) {
    let mut c = Canvas::new(w, h);
    c.opaque = !alpha;
    if let Some(mut data) = bytes {
        for p in data.chunks_exact_mut(4) {
            let a = p[3] as u32;
            if a != 255 {
                for ch in &mut p[..3] {
                    *ch = ((*ch as u32 * a + 127) / 255) as u8;
                }
            }
        }
        c.pixels = Some(Arc::new(data));
    }
    c.enforce_opaque();
    CANVASES.with_borrow_mut(|cs| {
        cs.map.insert(id.as_u64(), c);
    });
    publish(doc, id);
}

/// Shapes one line of canvas text.
fn shape(
    lcx: &mut LayoutContext<[u8; 0]>,
    fcx: &mut FontContext,
    f: &Font,
    ls: f32,
    ws: f32,
    text: &str,
) -> Layout<[u8; 0]> {
    let mut b = lcx.ranged_builder(fcx, text, 1.0, false);
    b.push_default(StyleProperty::FontFamily(FontFamily::Source(
        Cow::Borrowed(&f.family),
    )));
    b.push_default(StyleProperty::FontSize(f.size.max(0.0)));
    b.push_default(StyleProperty::FontWeight(FontWeight::new(f.weight)));
    b.push_default(StyleProperty::FontStyle(if f.italic {
        FontStyle::Italic
    } else {
        FontStyle::Normal
    }));
    if ls != 0.0 {
        b.push_default(StyleProperty::LetterSpacing(ls));
    }
    if ws != 0.0 {
        b.push_default(StyleProperty::WordSpacing(ws));
    }
    let mut layout = b.build(text);
    layout.break_all_lines(None);
    layout
}

/// The font's ascent and descent at its size (the first run's, else an estimate).
fn ascent_descent(layout: &Layout<[u8; 0]>, size: f32) -> (f64, f64) {
    for line in layout.lines() {
        for item in line.items() {
            if let PositionedLayoutItem::GlyphRun(g) = item {
                let m = g.run().font_metrics();
                return (m.ascent as f64, m.descent as f64);
            }
        }
    }
    (size as f64 * 0.8, size as f64 * 0.2)
}

/// `measureText`: width, actualBoundingBox left/right/ascent/descent, fontBoundingBox ascent/descent,
/// emHeight ascent/descent, hanging/alphabetic/ideographic baselines.
fn metrics(layout: &Layout<[u8; 0]>, f: &Font) -> [f64; 12] {
    let width = layout.full_width() as f64;
    let (a, d) = ascent_descent(layout, f.size);
    let em = f.size as f64;
    let ea = if a + d > 0.0 {
        em * a / (a + d)
    } else {
        em * 0.8
    };
    [width, 0.0, width, a, d, a, d, ea, em - ea, a * 0.8, 0.0, -d]
}

/// Builds the brush for `src` (with the canvas's gradients and patterns).
enum Brush {
    Solid(Color),
    Gradient(Gradient),
    Image(ImageBrush),
}

impl Canvas {
    fn brush(&self, src: &Src) -> Option<Brush> {
        Some(match src {
            Src::Color(c) => Brush::Solid(*c),
            Src::Gradient(g) => Brush::Gradient(self.gradients.get(g)?.clone()),
            Src::Pattern(p) => {
                let (img, x, y) = self.patterns.get(p)?;
                Brush::Image(ImageBrush {
                    image: img.clone(),
                    sampler: ImageSampler {
                        x_extend: *x,
                        y_extend: *y,
                        quality: ImageQuality::Medium,
                        alpha: 1.0,
                    },
                })
            }
        })
    }
}

fn paint_ref(b: &Brush) -> anyrender::PaintRef<'_> {
    match b {
        Brush::Solid(c) => (*c).into(),
        Brush::Gradient(g) => g.into(),
        Brush::Image(i) => anyrender::Paint::Image(i.as_ref()),
    }
}

/// Wraps a draw in the layer its compositing needs: global alpha, a non-default operator, a shadow.
fn with_layer(scene: &mut Scene, st: &State, bounds: Rect, draw: impl FnOnce(&mut Scene)) {
    let shadow = st.shadow_color.components[3] > 0.0
        && (st.shadow_blur > 0.0 || st.shadow_dx != 0.0 || st.shadow_dy != 0.0);
    let plain = st.alpha >= 1.0 && st.blend == BlendMode::default() && !shadow;
    if plain {
        draw(scene);
        return;
    }
    let filter = shadow.then(|| {
        Arc::new(Filter::linear_list(
            std::iter::once(FilterEffect::drop_shadow(
                st.shadow_dx as f32,
                st.shadow_dy as f32,
                st.shadow_blur as f32,
                st.shadow_color,
            )),
            bounds,
        ))
    });
    scene.push_layer(
        Fill::NonZero,
        st.blend,
        st.alpha.clamp(0.0, 1.0),
        Affine::IDENTITY,
        &bounds,
        filter,
        None,
    );
    draw(scene);
    scene.pop_layer();
}

fn stroke_style(st: &State) -> Stroke {
    let mut s = Stroke::new(st.line_width)
        .with_caps(st.cap)
        .with_join(st.join)
        .with_miter_limit(st.miter);
    if !st.dash.is_empty() {
        let mut d = st.dash.clone();
        if d.len() % 2 == 1 {
            d.extend_from_within(..);
        }
        s = s.with_dashes(st.dash_offset, d);
    }
    s
}

/// Runs a page's op stream for canvas `id`; true when its pixels changed.
pub(crate) fn run(doc: &mut BaseDocument, id: NodeId, ops: &[f64], strs: &str) -> bool {
    let fcx = doc.font_ctx();
    let changed = CANVASES.with_borrow_mut(|cs| {
        let Canvases {
            map, lcx, captures, ..
        } = cs;
        let key = id.as_u64();
        let images = captures.remove(&key).unwrap_or_default();
        let mut c = map.remove(&key).unwrap_or_else(|| Canvas::new(300, 150));
        let mut scene = Scene::new();
        let mut base = c.pixels.clone();
        let mut drew = false;
        let full = c.bounds();
        for (path, rule) in &c.state.clips {
            scene.push_layer(*rule, Mix::Normal, 1.0, Affine::IDENTITY, path, None, None);
        }
        let mut open = c.state.clips.len();
        let mut r = Reader {
            ops,
            i: 0,
            strs: strs.split('\u{0}'),
        };
        while r.i < ops.len() {
            let op = r.n() as u32;
            match op {
                // state
                1 => c.stack.push(c.state.clone()),
                2 => {
                    if let Some(s) = c.stack.pop() {
                        while open > s.clips.len() {
                            scene.pop_layer();
                            open -= 1;
                        }
                        c.state = s;
                    }
                }
                3 => {
                    let m = [r.n(), r.n(), r.n(), r.n(), r.n(), r.n()];
                    if m.iter().all(|v| v.is_finite()) {
                        c.state.t = Affine::new(m);
                    }
                }
                4 | 6 => {
                    let s = r.s().to_owned();
                    if let Some(col) = color(&s) {
                        if op == 4 {
                            c.state.fill = Src::Color(col)
                        } else {
                            c.state.stroke = Src::Color(col)
                        }
                    }
                }
                5 | 7 => {
                    let g = r.n() as u32;
                    if op == 5 {
                        c.state.fill = Src::Gradient(g)
                    } else {
                        c.state.stroke = Src::Gradient(g)
                    }
                }
                8 => {
                    let v = r.n();
                    if v > 0.0 && v.is_finite() {
                        c.state.line_width = v
                    }
                }
                9 => {
                    c.state.cap = match r.n() as u32 {
                        1 => Cap::Round,
                        2 => Cap::Square,
                        _ => Cap::Butt,
                    }
                }
                10 => {
                    c.state.join = match r.n() as u32 {
                        1 => Join::Round,
                        2 => Join::Bevel,
                        _ => Join::Miter,
                    }
                }
                11 => c.state.miter = r.n(),
                12 => {
                    let n = r.n() as usize;
                    c.state.dash = (0..n).map(|_| r.n()).collect();
                }
                13 => c.state.dash_offset = r.n(),
                14 => {
                    let a = r.n();
                    if (0.0..=1.0).contains(&a) {
                        c.state.alpha = a as f32
                    }
                }
                15 => c.state.blend = blend(r.n() as u32),
                16 => {
                    let s = r.s().to_owned();
                    if let Some(f) = parse_font(&s, &Font::default()) {
                        c.state.font = f
                    }
                }
                17 => c.state.align = r.n() as u8,
                18 => c.state.baseline = r.n() as u8,
                19 => c.state.letter_spacing = r.n() as f32,
                20 => c.state.shadow_blur = r.n().max(0.0),
                21 => {
                    let s = r.s().to_owned();
                    if let Some(col) = color(&s) {
                        c.state.shadow_color = col
                    }
                }
                22 => c.state.shadow_dx = r.n(),
                23 => c.state.shadow_dy = r.n(),
                24 => c.state.smoothing = r.n() != 0.0,
                25 => c.state.rtl = r.n() != 0.0,
                26 => c.state.word_spacing = r.n() as f32,
                27 => {
                    // gradient definition: id kind params… nstops (offset, colour string)…
                    let gid = r.n() as u32;
                    let kind = r.n() as u32;
                    let mut g = match kind {
                        0 => Gradient::new_linear(r.p(), r.p()),
                        1 => {
                            let (c0, r0, c1, r1) = (r.p(), r.n(), r.p(), r.n());
                            Gradient::new_two_point_radial(c0, r0 as f32, c1, r1 as f32)
                        }
                        _ => {
                            let a = r.n();
                            let p = r.p();
                            Gradient::new_sweep(p, a as f32, (a + std::f64::consts::TAU) as f32)
                        }
                    };
                    let n = r.n() as usize;
                    let mut stops: Vec<(f32, Color)> = Vec::with_capacity(n);
                    for _ in 0..n {
                        let off = r.n() as f32;
                        let col = color(r.s()).unwrap_or(Color::TRANSPARENT);
                        stops.push((off.clamp(0.0, 1.0), col));
                    }
                    stops
                        .sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
                    g = g.with_stops(stops.as_slice());
                    c.gradients.insert(gid, g);
                }
                28 => {
                    // pattern definition: id capture repeatX repeatY
                    let pid = r.n() as u32;
                    let capture = images.get(r.n() as usize).and_then(Option::as_ref);
                    let ext = |v: f64| {
                        if v != 0.0 {
                            Extend::Repeat
                        } else {
                            Extend::Pad
                        }
                    };
                    let (x, y) = (ext(r.n()), ext(r.n()));
                    if let Some(source) = capture {
                        c.tainted |= source.tainted;
                        c.patterns.insert(pid, (source.image.clone(), x, y));
                    }
                }
                29 => c.state.fill = Src::Pattern(r.n() as u32),
                62 => c.state.stroke = Src::Pattern(r.n() as u32),
                30 => c.path = BezPath::new(),
                31 => {
                    let p = c.state.t * r.p();
                    c.path.move_to(p);
                }
                32 => {
                    let p = c.state.t * r.p();
                    if c.path.elements().is_empty() {
                        c.path.move_to(p)
                    } else {
                        c.path.line_to(p)
                    }
                }
                33 => {
                    let (cp, p) = (c.state.t * r.p(), c.state.t * r.p());
                    if c.path.elements().is_empty() {
                        c.path.move_to(cp)
                    }
                    c.path.quad_to(cp, p);
                }
                34 => {
                    let (c1, c2, p) = (c.state.t * r.p(), c.state.t * r.p(), c.state.t * r.p());
                    if c.path.elements().is_empty() {
                        c.path.move_to(c1)
                    }
                    c.path.curve_to(c1, c2, p);
                }
                35 => {
                    let (ctr, rad, a0, a1, ccw) = (r.p(), r.n(), r.n(), r.n(), r.n() != 0.0);
                    if rad >= 0.0 {
                        add_arc(&mut c.path, c.state.t, ctr, rad, rad, 0.0, a0, a1, ccw)
                    }
                }
                36 => {
                    // arcTo x1 y1 x2 y2 r, in user space
                    let (p1, p2, rad) = (r.p(), r.p(), r.n());
                    let inv = c.state.t.inverse();
                    let p0 = current_point(&c.path).map(|p| inv * p);
                    match p0 {
                        None => c.path.move_to(c.state.t * p1),
                        Some(p0) => {
                            let (v0, v2) = (p0 - p1, p2 - p1);
                            let (l0, l2) = (v0.hypot(), v2.hypot());
                            let cross = v0.x * v2.y - v0.y * v2.x;
                            if rad <= 0.0 || l0 == 0.0 || l2 == 0.0 || cross.abs() < 1e-9 {
                                c.path.line_to(c.state.t * p1);
                            } else {
                                let (u0, u2) = (v0 / l0, v2 / l2);
                                let cos = (u0.dot(u2)).clamp(-1.0, 1.0);
                                let half = cos.acos() / 2.0;
                                let dist = rad / half.tan();
                                let t0 = p1 + u0 * dist;
                                let t2 = p1 + u2 * dist;
                                let bis = (u0 + u2).normalize();
                                let center = p1 + bis * (rad / half.sin());
                                let a0 = (t0 - center).atan2();
                                let a1 = (t2 - center).atan2();
                                c.path.line_to(c.state.t * t0);
                                add_arc(
                                    &mut c.path,
                                    c.state.t,
                                    center,
                                    rad,
                                    rad,
                                    0.0,
                                    a0,
                                    a1,
                                    cross > 0.0,
                                );
                            }
                        }
                    }
                }
                37 => {
                    let (ctr, rx, ry, rot, a0, a1, ccw) =
                        (r.p(), r.n(), r.n(), r.n(), r.n(), r.n(), r.n() != 0.0);
                    if rx >= 0.0 && ry >= 0.0 {
                        add_arc(&mut c.path, c.state.t, ctr, rx, ry, rot, a0, a1, ccw)
                    }
                }
                38 => {
                    let (p, w, h) = (r.p(), r.n(), r.n());
                    let t = c.state.t;
                    c.path.move_to(t * p);
                    c.path.line_to(t * (p + Vec2::new(w, 0.0)));
                    c.path.line_to(t * (p + Vec2::new(w, h)));
                    c.path.line_to(t * (p + Vec2::new(0.0, h)));
                    c.path.close_path();
                    c.path.move_to(t * p);
                }
                39 => {
                    let (p, w, h) = (r.p(), r.n(), r.n());
                    let radii = [r.n(), r.n(), r.n(), r.n()];
                    let rect = Rect::new(p.x, p.y, p.x + w, p.y + h).abs();
                    let rr = RoundedRect::from_rect(
                        rect,
                        RoundedRectRadii::new(radii[0], radii[1], radii[2], radii[3]),
                    );
                    let t = c.state.t;
                    for el in rr.path_elements(0.1) {
                        match el {
                            PathEl::MoveTo(q) => c.path.move_to(t * q),
                            PathEl::LineTo(q) => c.path.line_to(t * q),
                            PathEl::QuadTo(a, q) => c.path.quad_to(t * a, t * q),
                            PathEl::CurveTo(a, b, q) => c.path.curve_to(t * a, t * b, t * q),
                            PathEl::ClosePath => c.path.close_path(),
                        }
                    }
                    c.path.move_to(t * Point::new(rect.x0, rect.y0));
                }
                40 => {
                    if !c.path.elements().is_empty() {
                        c.path.close_path()
                    }
                }
                // drawing
                50 | 51 | 52 => {
                    let rule = if r.n() != 0.0 {
                        Fill::EvenOdd
                    } else {
                        Fill::NonZero
                    };
                    // A trailing lone moveTo (rect/roundRect leave one) draws nothing; drop it so it isn't stroked.
                    let mut path = c.path.clone();
                    while matches!(path.elements().last(), Some(PathEl::MoveTo(_))) {
                        path.pop();
                    }
                    if op == 52 {
                        scene.push_layer(
                            rule,
                            Mix::Normal,
                            1.0,
                            Affine::IDENTITY,
                            &path,
                            None,
                            None,
                        );
                        open += 1;
                        c.state.clips.push((path, rule));
                        continue;
                    }
                    let src = if op == 50 {
                        c.state.fill.clone()
                    } else {
                        c.state.stroke.clone()
                    };
                    let Some(brush) = c.brush(&src) else {
                        continue;
                    };
                    let st = &c.state;
                    let t = st.t;
                    with_layer(&mut scene, st, full, |s| {
                        if op == 50 {
                            s.fill(
                                rule,
                                Affine::IDENTITY,
                                paint_ref(&brush),
                                Some(t),
                                &path,
                                AntiAliasing::Enabled,
                            );
                        } else if t.determinant().abs() > 1e-12 {
                            let user = t.inverse() * path.clone();
                            s.stroke(
                                &stroke_style(st),
                                t,
                                paint_ref(&brush),
                                None,
                                &user,
                                AntiAliasing::Enabled,
                            );
                        }
                    });
                    drew = true;
                }
                53 | 54 | 55 => {
                    let (p, w, h) = (r.p(), r.n(), r.n());
                    let rect = Rect::new(p.x, p.y, p.x + w, p.y + h).abs();
                    let st = &c.state;
                    let t = st.t;
                    if op == 55 {
                        let dev = t.transform_rect_bbox(rect);
                        let axis = t.as_coeffs()[1].abs() < 1e-9 && t.as_coeffs()[2].abs() < 1e-9;
                        if axis
                            && open == 0
                            && dev.x0 <= 0.5
                            && dev.y0 <= 0.5
                            && dev.x1 >= full.x1 - 0.5
                            && dev.y1 >= full.y1 - 0.5
                        {
                            // Clears everything: what came before no longer shows.
                            scene.reset();
                            base = None;
                            drew = true;
                            continue;
                        }
                        scene.push_layer(
                            Fill::NonZero,
                            BlendMode::new(Mix::Normal, Compose::DestOut),
                            1.0,
                            t,
                            &rect,
                            None,
                            None,
                        );
                        scene.fill(
                            Fill::NonZero,
                            t,
                            Color::BLACK,
                            None,
                            &rect,
                            AntiAliasing::Enabled,
                        );
                        scene.pop_layer();
                        drew = true;
                        continue;
                    }
                    let src = if op == 53 {
                        st.fill.clone()
                    } else {
                        st.stroke.clone()
                    };
                    let Some(brush) = c.brush(&src) else {
                        continue;
                    };
                    with_layer(&mut scene, st, full, |s| {
                        if op == 53 {
                            s.fill(
                                Fill::NonZero,
                                t,
                                paint_ref(&brush),
                                None,
                                &rect,
                                AntiAliasing::Enabled,
                            );
                        } else {
                            s.stroke(
                                &stroke_style(st),
                                t,
                                paint_ref(&brush),
                                None,
                                &rect,
                                AntiAliasing::Enabled,
                            );
                        }
                    });
                    drew = true;
                }
                56 | 57 => {
                    let text = r.s().replace(['\n', '\r', '\t', '\u{c}'], " ");
                    let (p, max_w) = (r.p(), r.n());
                    if text.is_empty() || !p.x.is_finite() || !p.y.is_finite() {
                        continue;
                    }
                    let st = c.state.clone();
                    let layout = {
                        let mut f = fcx.lock().unwrap_or_else(|e| e.into_inner());
                        shape(
                            lcx,
                            &mut f,
                            &st.font,
                            st.letter_spacing,
                            st.word_spacing,
                            &text,
                        )
                    };
                    let width = layout.full_width() as f64;
                    let (a, d) = ascent_descent(&layout, st.font.size);
                    let em = st.font.size as f64;
                    let ea = if a + d > 0.0 {
                        em * a / (a + d)
                    } else {
                        em * 0.8
                    };
                    let ed = em - ea;
                    let dx = match (st.align, st.rtl) {
                        (2, _) => -width / 2.0,                    // center
                        (3, _) | (1, false) | (0, true) => -width, // right, end (ltr), start (rtl)
                        _ => 0.0,                                  // left, start (ltr), end (rtl)
                    };
                    let dy = match st.baseline {
                        1 => ea,              // top
                        2 => a * 0.8,         // hanging
                        3 => (ea - ed) / 2.0, // middle
                        4 => -d,              // ideographic
                        5 => -ed,             // bottom
                        _ => 0.0,             // alphabetic
                    };
                    let squeeze = if max_w.is_finite() && max_w > 0.0 && width > max_w {
                        max_w / width
                    } else {
                        1.0
                    };
                    let src = if op == 56 {
                        st.fill.clone()
                    } else {
                        st.stroke.clone()
                    };
                    let Some(brush) = c.brush(&src) else {
                        continue;
                    };
                    let t = st.t
                        * Affine::translate((p.x, p.y))
                        * Affine::scale_non_uniform(squeeze, 1.0)
                        * Affine::translate((-p.x, -p.y));
                    let stroke = stroke_style(&st);
                    with_layer(&mut scene, &st, full, |s| {
                        for line in layout.lines() {
                            let lb = line.metrics().baseline as f64;
                            for item in line.items() {
                                let PositionedLayoutItem::GlyphRun(g) = item else {
                                    continue;
                                };
                                let run = g.run();
                                let coords: &[i16] = bytemuck::cast_slice(run.normalized_coords());
                                let skew = run
                                    .synthesis()
                                    .skew()
                                    .map(|ang| Affine::skew(-(ang as f64).to_radians().tan(), 0.0));
                                let (ox, oy) = (p.x + dx, p.y + dy - lb);
                                let glyphs =
                                    g.positioned_glyphs().map(move |gl| anyrender::Glyph {
                                        id: gl.id as _,
                                        x: (gl.x as f64 + ox) as f32,
                                        y: (gl.y as f64 + oy) as f32,
                                    });
                                if op == 56 {
                                    s.draw_glyphs(
                                        run.font(),
                                        run.font_size(),
                                        false,
                                        coords,
                                        Vec2::ZERO,
                                        Fill::NonZero,
                                        paint_ref(&brush),
                                        1.0,
                                        t,
                                        skew,
                                        glyphs,
                                        AntiAliasing::Enabled,
                                    );
                                } else {
                                    s.draw_glyphs(
                                        run.font(),
                                        run.font_size(),
                                        false,
                                        coords,
                                        Vec2::ZERO,
                                        &stroke,
                                        paint_ref(&brush),
                                        1.0,
                                        t,
                                        skew,
                                        glyphs,
                                        AntiAliasing::Enabled,
                                    );
                                }
                            }
                        }
                    });
                    drew = true;
                }
                58 => {
                    // drawImage capture sx sy sw sh dx dy dw dh
                    let capture = images.get(r.n() as usize).and_then(Option::as_ref);
                    let v = [r.n(), r.n(), r.n(), r.n(), r.n(), r.n(), r.n(), r.n()];
                    let Some(source) = capture else { continue };
                    let img = source.image.clone();
                    let (iw, ih) = (img.width, img.height);
                    c.tainted |= source.tainted;
                    let [mut sx, mut sy, mut sw, mut sh, dx, dy, mut dw, mut dh] = v;
                    if sw.is_nan() {
                        (sx, sy, sw, sh) = (0.0, 0.0, iw as f64, ih as f64);
                    }
                    if dw.is_nan() {
                        (dw, dh) = (sw, sh);
                    }
                    if sw == 0.0 || sh == 0.0 || dw == 0.0 || dh == 0.0 {
                        continue;
                    }
                    let st = &c.state;
                    let quality = if st.smoothing {
                        ImageQuality::Medium
                    } else {
                        ImageQuality::Low
                    };
                    let brush = ImageBrush {
                        image: img,
                        sampler: ImageSampler {
                            x_extend: Extend::Pad,
                            y_extend: Extend::Pad,
                            quality,
                            alpha: 1.0,
                        },
                    };
                    let t = st.t
                        * Affine::translate((dx, dy))
                        * Affine::scale_non_uniform(dw / sw, dh / sh)
                        * Affine::translate((-sx, -sy));
                    let src_rect = Rect::new(sx, sy, sx + sw, sy + sh)
                        .intersect(Rect::new(0.0, 0.0, iw as f64, ih as f64));
                    with_layer(&mut scene, st, full, |s| {
                        s.fill(
                            Fill::NonZero,
                            t,
                            anyrender::Paint::Image(brush.as_ref()),
                            None,
                            &src_rect,
                            AntiAliasing::Enabled,
                        );
                    });
                    drew = true;
                }
                60 => c.saved_paths.push(std::mem::take(&mut c.path)),
                61 => {
                    if let Some(p) = c.saved_paths.pop() {
                        c.path = p
                    }
                }
                70 => {
                    // reset: new size, transparent, default state
                    let (w, h) = (r.n().max(0.0) as u32, r.n().max(0.0) as u32);
                    let (w, h) = if valid_size(w, h) { (w, h) } else { (0, 0) };
                    while open > 0 {
                        scene.pop_layer();
                        open -= 1;
                    }
                    scene.reset();
                    let renderer = c.renderer.take().filter(|_| (w, h) == (c.w, c.h));
                    c = Canvas::new(w, h);
                    c.opaque = r.n() == 0.;
                    c.renderer = renderer;
                    base = None;
                    drew = true;
                }
                _ => {
                    // An op this build doesn't know: the stream can't be read further.
                    break;
                }
            }
        }
        while open > 0 {
            scene.pop_layer();
            open -= 1;
        }
        if drew {
            c.pixels = raster(&mut c, base, scene);
            c.enforce_opaque();
        }
        map.insert(key, c);
        drew
    });
    if changed {
        publish(doc, id);
    }
    changed
}

/// Draws `scene` over `base` into the canvas's next pixels.
fn raster(c: &mut Canvas, base: Option<Arc<Vec<u8>>>, scene: Scene) -> Option<Arc<Vec<u8>>> {
    let (w, h) = (c.w, c.h);
    if w == 0 || h == 0 {
        return None;
    }
    if base.is_none() && scene.commands.is_empty() {
        return None;
    }
    let renderer = c
        .renderer
        .get_or_insert_with(|| VelloCpuImageRenderer::new(w, h));
    renderer.reset();
    let mut out = vec![0u8; (w * h * 4) as usize];
    renderer.render(
        |s| {
            if let Some(px) = &base {
                let img = ImageBrush {
                    image: ImageData {
                        data: peniko::Blob::new(px.clone()),
                        format: ImageFormat::Rgba8,
                        alpha_type: ImageAlphaType::AlphaPremultiplied,
                        width: w,
                        height: h,
                    },
                    sampler: ImageSampler {
                        x_extend: Extend::Pad,
                        y_extend: Extend::Pad,
                        quality: ImageQuality::Low,
                        alpha: 1.0,
                    },
                };
                s.fill(
                    Fill::NonZero,
                    Affine::IDENTITY,
                    anyrender::Paint::Image(img.as_ref()),
                    None,
                    &Rect::new(0.0, 0.0, w as f64, h as f64),
                    AntiAliasing::Disabled,
                );
            }
            s.append_scene(scene, Affine::IDENTITY);
        },
        &mut out,
    );
    Some(Arc::new(out))
}

fn unpremultiply(px: &[u8]) -> Vec<u8> {
    let mut out = px.to_vec();
    straight_alpha(&mut out);
    out
}

pub(crate) fn straight_alpha(data: &mut [u8]) {
    for p in data.chunks_exact_mut(4) {
        let a = p[3] as u32;
        if a != 0 && a != 255 {
            for ch in &mut p[..3] {
                *ch = ((*ch as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
}

pub(crate) fn attached(doc: &mut BaseDocument) {
    let connected = CANVASES.with_borrow_mut(|cs| {
        let mut result = Vec::new();
        for (&key, c) in &mut cs.map {
            let id = NodeId::from_u64(key);
            if c.deferred && doc.get_node(id).is_some_and(|n| n.flags.is_in_document()) {
                c.deferred = false;
                result.push(id);
            }
        }
        result
    });
    for id in connected {
        publish(doc, id);
    }
}

/// Makes the canvas's pixels the element's raster image.
fn publish(doc: &mut BaseDocument, id: NodeId) {
    // Texture sources are often very large, detached 2D canvases. The readable
    // backing store is sufficient for uploads and drawImage. Materialize the
    // document raster only if this canvas is actually inserted into the page.
    if !doc.get_node(id).is_some_and(|n| n.flags.is_in_document()) {

        CANVASES.with_borrow_mut(|cs| {
            if let Some(c) = cs.map.get_mut(&id.as_u64()) {
                c.deferred = true;
                c.renderer = None;
            }
        });
        return;
    }
    let (w, h, straight) = CANVASES
        .with_borrow(|cs| {
            let c = cs.map.get(&id.as_u64())?;
            let straight = match &c.pixels {
                Some(px) => unpremultiply(px),
                None => vec![0u8; (c.w * c.h * 4) as usize],
            };
            Some((c.w, c.h, straight))
        })
        .unwrap_or((0, 0, Vec::new()));
    let Some(node) = doc.get_node_mut(id) else {
        return;
    };
    let Some(el) = node.element_data_mut() else {
        return;
    };
    el.special_data = if w == 0 || h == 0 {
        SpecialElementData::None
    } else {
        SpecialElementData::Image(Box::new(DomImage::Raster(RasterImageData::new(
            w,
            h,
            Arc::new(straight),
        ))))
    };
    node.mark_ancestors_dirty();
}

/// Whether canvas `id`'s pixels may be read back (it never drew a file or network image).
pub(crate) fn readable(id: NodeId) -> bool {
    CANVASES.with_borrow(|cs| cs.map.get(&id.as_u64()).is_none_or(|c| !c.tainted))
}

/// `getImageData`: straight-alpha RGBA of a rectangle (transparent outside the canvas).
pub(crate) fn read(id: NodeId, x: i64, y: i64, w: u32, h: u32) -> Vec<u8> {
    CANVASES.with_borrow(|cs| {
        let len = (w as usize) * (h as usize) * 4;
        let Some(c) = cs.map.get(&id.as_u64()) else {
            return vec![0u8; len];
        };
        let Some(px) = &c.pixels else {
            return vec![0u8; len];
        };
        if x == 0 && y == 0 && w == c.w && h == c.h && px.len() == len {
            return if c.opaque {
                px.as_ref().clone()
            } else {
                unpremultiply(px)
            };
        }
        let mut out = vec![0u8; len];
        for row in 0..h as i64 {
            let sy = y + row;
            if sy < 0 || sy >= c.h as i64 {
                continue;
            }
            for col in 0..w as i64 {
                let sx = x + col;
                if sx < 0 || sx >= c.w as i64 {
                    continue;
                }
                let si = ((sy as usize) * c.w as usize + sx as usize) * 4;
                let di = ((row as usize) * w as usize + col as usize) * 4;
                let a = px[si + 3] as u32;
                out[di + 3] = a as u8;
                if a == 255 {
                    out[di..di + 3].copy_from_slice(&px[si..si + 3]);
                } else if a != 0 {
                    for k in 0..3 {
                        out[di + k] = ((px[si + k] as u32 * 255 + a / 2) / a).min(255) as u8;
                    }
                }
            }
        }
        out
    })
}

/// `putImageData`: writes straight-alpha RGBA at (x, y), unaffected by transform, clip and compositing.
pub(crate) fn write(
    doc: &mut BaseDocument,
    id: NodeId,
    data: &[u8],
    w: u32,
    h: u32,
    x: i64,
    y: i64,
) {
    CANVASES.with_borrow_mut(|cs| {
        let Some(c) = cs.map.get_mut(&id.as_u64()) else {
            return;
        };
        let mut px = c
            .pixels
            .as_deref()
            .cloned()
            .unwrap_or_else(|| vec![0u8; (c.w * c.h * 4) as usize]);
        for row in 0..h as i64 {
            let dy = y + row;
            if dy < 0 || dy >= c.h as i64 {
                continue;
            }
            for col in 0..w as i64 {
                let dx = x + col;
                if dx < 0 || dx >= c.w as i64 {
                    continue;
                }
                let si = ((row as usize) * w as usize + col as usize) * 4;
                let di = ((dy as usize) * c.w as usize + dx as usize) * 4;
                let Some(s) = data.get(si..si + 4) else {
                    continue;
                };
                let a = s[3] as u32;
                for k in 0..3 {
                    px[di + k] = ((s[k] as u32 * a + 127) / 255) as u8;
                }
                px[di + 3] = if c.opaque { 255 } else { a as u8 };
            }
        }
        c.pixels = Some(Arc::new(px));
    });
    publish(doc, id);
}

/// `isPointInPath` (kind 0) / `isPointInStroke` (kind 1) against the current path, `x`/`y` in canvas pixels.
pub(crate) fn hit(id: NodeId, kind: u32, x: f64, y: f64, evenodd: bool) -> bool {
    CANVASES.with_borrow(|cs| {
        let Some(c) = cs.map.get(&id.as_u64()) else {
            return false;
        };
        let p = Point::new(x, y);
        if kind == 0 {
            let w = c.path.winding(p);
            return if evenodd { w % 2 != 0 } else { w != 0 };
        }
        let st = &c.state;
        if st.t.determinant().abs() < 1e-12 {
            return false;
        }
        let user = st.t.inverse() * c.path.clone();
        let outline = kurbo::stroke(
            user.iter(),
            &stroke_style(st),
            &kurbo::StrokeOpts::default(),
            0.1,
        );
        outline.winding(st.t.inverse() * p) != 0
    })
}

/// `measureText` with a font shorthand, letter and word spacing.
pub(crate) fn measure(doc: &BaseDocument, font: &str, ls: f32, ws: f32, text: &str) -> [f64; 12] {
    let Some(f) = parse_font(font, &Font::default()) else {
        return [0.0; 12];
    };
    let fcx = doc.font_ctx();
    CANVASES.with_borrow_mut(|cs| {
        let key = (
            font.to_owned(),
            text.to_owned(),
            ls.to_bits() ^ ws.to_bits().rotate_left(16),
        );
        if let Some(m) = cs.measured.get(&key) {
            return *m;
        }
        let layout = {
            let mut f2 = fcx.lock().unwrap_or_else(|e| e.into_inner());
            shape(&mut cs.lcx, &mut f2, &f, ls, ws, text)
        };
        let m = metrics(&layout, &f);
        if cs.measured.len() > 4096 {
            cs.measured.clear();
        }
        cs.measured.insert(key, m);
        m
    })
}

/// `toDataURL` / `toBlob`: the canvas as PNG bytes.
pub(crate) fn png(id: NodeId) -> Vec<u8> {
    let (w, h) = CANVASES.with_borrow(|cs| {
        cs.map
            .get(&id.as_u64())
            .map(|c| (c.w, c.h))
            .unwrap_or((0, 0))
    });
    let data = read(id, 0, 0, w, h);
    let mut out = Vec::new();
    if w == 0 || h == 0 {
        return out;
    }
    let mut enc = png::Encoder::new(&mut out, w, h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    if let Ok(mut wr) = enc.write_header() {
        let _ = wr.write_image_data(&data);
    }
    out
}

/// Publish the resolved drawing buffer using the same image representation
/// as 2D. Don't retain a second full-size CPU copy on every animation tick.
/// A script requesting a PNG or drawImage gets a fresh snapshot separately.
pub(crate) fn webgl_frame(
    doc: &mut BaseDocument,
    id: NodeId,
    w: u32,
    h: u32,
    mut pixels: Vec<u8>,
    premultiplied: bool,
    alpha: bool,
    snapshot: bool,
) {
    if snapshot {
        if !premultiplied && alpha {
            for p in pixels.chunks_exact_mut(4) {
                let a = p[3] as u32;
                for c in &mut p[..3] {
                    *c = ((*c as u32 * a + 127) / 255) as u8;
                }
            }
        }
        CANVASES.with_borrow_mut(|cs| {
            let mut c = Canvas::new(w, h);
            c.pixels = Some(Arc::new(pixels));
            cs.map.insert(id.as_u64(), c);
        });
        return;
    }
    if alpha && premultiplied {
        straight_alpha(&mut pixels);
    }
    let Some(n) = doc.get_node_mut(id) else {
        return;
    };
    let Some(e) = n.element_data_mut() else {
        return;
    };
    e.special_data = if w == 0 || h == 0 {
        SpecialElementData::None
    } else {
        SpecialElementData::Image(Box::new(DomImage::Raster(RasterImageData::new(
            w,
            h,
            Arc::new(pixels),
        ))))
    };
    n.mark_ancestors_dirty();
}

/// Blitz uses the dimensions and stable image identity to place this canvas
/// in the normal CSS paint stream. The renderer intercepts that image rather
/// than sampling its transparent backing. Allocate once, not once per frame.
#[cfg(feature = "desktop")]
pub(crate) fn gpu_placeholder(doc: &mut BaseDocument, id: NodeId, w: u32, h: u32) -> Result<u64, String> {
    let node = doc.get_node_mut(id).ok_or("missing WebGL node")?;
    let el = node.element_data_mut().ok_or("missing WebGL canvas")?;
    let raster = RasterImageData::new(w,h,Arc::new(vec![0;w as usize * h as usize * 4]));
    let image_id = raster.data.id();
    el.special_data = SpecialElementData::Image(Box::new(DomImage::Raster(raster)));
    node.mark_ancestors_dirty();
    Ok(image_id)
}