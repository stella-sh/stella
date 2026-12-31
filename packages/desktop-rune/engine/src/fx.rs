use std::cell::Cell;
use std::collections::{HashMap, HashSet};

use rune::{El, Spring};
use rune::compose::{Compositor, DeviceKey, Frame, GpuHandle};
use rune::render::{EffectPhase, EffectSite, Instance, KIND_EFFECT, KIND_LAYER, KIND_LAYER_END};
use rune_fx::{Fx, FxBlend, FxFrame, FxLayer, FxOptions, FxRenderer, FxSlot, GlassUnion, LensParams, ParamKind, Rgb, Shape, Stops, Value};
use rune_light::{Light, LightRenderer, Prim, Scene, Settings};
use serde::Deserialize;
use serde_json::Value as J;

use crate::props::{C, Props};
use crate::windows::Win;

type Look = (FxLayer, FxSlot, Option<[f32; 4]>, Option<rune_fx::BlurPlace>);
type SlotKey = (u32, u32, u32);

const LAYER: f32 = 1.0;
const LIGHT: f32 = 2.0;
const OCCLUDER: f32 = 3.0;
const CONTENT_LENS: f32 = 4.0;

const GLASS_BLEED: f32 = 24.0;
const GLASS_BLEED_SHADOWLESS: f32 = 2.0;
const GLASS_REACH: f32 = GLASS_BLEED + 16.0;
const GLASS_REACH_SHADOWLESS: f32 = GLASS_BLEED_SHADOWLESS + 16.0;
const UNION_BRIDGE: f32 = 28.0;

fn effective_frost_pt(lens: &LensParams, w: f32, h: f32) -> f32 {
    let size_k = if lens.perceptual && lens.veil >= 0.25 {
        let min_dim = w.min(h);
        let t = ((min_dim - 50.0) / 60.0).clamp(0.0, 1.0);
        0.62 + 0.38 * (t * t * (3.0 - 2.0 * t))
    } else {
        1.0
    };
    lens.frost_blur_pt() * size_k
}

fn rect_gap(a: rune_fx::Rect, b: rune_fx::Rect) -> f32 {
    let dx = (a.x - (b.x + b.w)).max(b.x - (a.x + a.w)).max(0.0);
    let dy = (a.y - (b.y + b.h)).max(b.y - (a.y + a.h)).max(0.0);
    dx.hypot(dy)
}

fn union_k_of(layer_idx: usize, layers: &[FxLayer]) -> f32 {
    match layers[layer_idx].fx {
        Fx::Distort(rune_fx::DistortParams::Lens(l)) => l.union_k.max(0.0),
        _ => 0.0,
    }
}

const GLASS_PRESS_FLASH: f32 = 0.4;

#[derive(Clone, Debug)]
pub enum Effect {
    Glass {
        lens: LensParams,
        merge: Option<[f32; 5]>,
        group: Option<String>,
        plane: Option<String>,
        morph: Option<MorphSpec>,
        interactive: Option<bool>,
    },
    Fill(rune_fx::FillParams),
}

#[derive(Clone, Debug)]
pub struct MorphSpec {
    pub from: Option<String>,
    pub spring: Spring,
    pub unified: Option<bool>,
}

const MORPH_SPRING: Spring = Spring::new(0.252, 0.17);

const OPEN_TIME_SCALE: f32 = 0.80;

const UNIFIED_CLOSE_DUR: f32 = 0.2835;
const CLOSE_DUR: f32 = 0.2457;

const UNIFIED_CLOSE_SPRING: Spring = Spring::new(UNIFIED_CLOSE_DUR, 0.20);

fn first_arrival(spring: Spring) -> f32 {
    let damping = 1.0 - spring.bounce;
    let damped = (1.0 - damping * damping).sqrt();
    spring.duration * (std::f32::consts::PI - (damped / damping).atan()) / (damped * std::f32::consts::TAU)
}

const CLOSE_OVERSHOOT_CAP: f32 = 6.0;

fn close_overshoot(extent: f32) -> f32 {
    let size_t = ((extent - 80.0) / (520.0 - 80.0)).clamp(0.0, 1.0);
    CLOSE_OVERSHOOT_CAP * (0.35 + 0.65 * size_t)
}

fn unified_close_spring(open: Spring) -> Spring {
    let scale = (open.duration / MORPH_SPRING.duration).clamp(0.4, 2.5);
    Spring::new((UNIFIED_CLOSE_SPRING.duration * scale).max(0.04), UNIFIED_CLOSE_SPRING.bounce)
}

fn impulse(t: f32, duration: f32, bounce: f32) -> f32 {
    if t <= 0.0 {
        return 0.0;
    }
    let w = std::f32::consts::TAU / duration.max(1e-3);
    let z = (1.0 - bounce).clamp(0.05, 0.95);
    let wd = w * (1.0 - z * z).sqrt();
    let tp = wd.atan2(z * w) / wd;
    let peak = (-z * w * tp).exp() * (wd * tp).sin();
    (-z * w * t).exp() * (wd * t).sin() / peak
}

fn centre(s: Shape) -> [f32; 2] {
    [s.rect.x + s.rect.w * 0.5, s.rect.y + s.rect.h * 0.5]
}

fn crit(t: f32, duration: f32) -> f32 {
    if t <= 0.0 {
        return 0.0;
    }
    let w = std::f32::consts::TAU / duration.max(1e-3);
    1.0 - (1.0 + w * t) * (-w * t).exp()
}

fn close_spring(open: Spring) -> Spring {
    let scale = (open.duration / MORPH_SPRING.duration).clamp(0.4, 2.5);
    Spring::new((CLOSE_DUR * scale).max(0.04), 0.0)
}

const UNIFIED_LANDING: f64 = 0.44;

const MORPH_HIDDEN: f32 = 0.03;
const MORPH_SHOWN: f32 = 0.24;

fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn morph_alpha(at: f32) -> f32 {
    smoothstep(MORPH_HIDDEN, MORPH_SHOWN, at)
}

#[derive(Clone, Debug)]
pub struct FxSpec {
    pub effect: Effect,
    pub over: bool,
    pub inset: f32,
    pub opacity: f32,
    pub seed: u32,
    pub blend: FxBlend,
}

impl FxSpec {
    fn backdrop(&self) -> bool {
        match &self.effect {
            Effect::Glass { .. } => true,
            Effect::Fill(f) => f.needs_backdrop() || self.blend.needs_backdrop(),
        }
    }
}

fn hash_json(v: &J, h: &mut impl std::hash::Hasher) {
    use std::hash::Hash;
    match v {
        J::Null => 0u8.hash(h),
        J::Bool(b) => { 1u8.hash(h); b.hash(h); }
        J::Number(n) => {
            2u8.hash(h);
            if let Some(i) = n.as_i64() {
                0u8.hash(h);
                i.hash(h);
            } else if let Some(u) = n.as_u64() {
                1u8.hash(h);
                u.hash(h);
            } else if let Some(f) = n.as_f64() {
                2u8.hash(h);
                f.to_bits().hash(h);
            }
        }
        J::String(s) => { 3u8.hash(h); s.hash(h); }
        J::Array(a) => {
            4u8.hash(h);
            a.len().hash(h);
            for item in a {
                hash_json(item, h);
            }
        }
        J::Object(m) => {
            5u8.hash(h);
            m.len().hash(h);
            for (k, val) in m {
                k.hash(h);
                hash_json(val, h);
            }
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct FxList(pub Vec<FxSpec>, pub u64);

impl<'de> Deserialize<'de> for FxList {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        use std::hash::Hasher;
        let v = J::deserialize(d)?;
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        hash_json(&v, &mut hasher);
        let look_hash = hasher.finish();
        let items: Vec<&J> = match &v {
            J::Array(a) => a.iter().collect(),
            J::Null | J::Bool(false) => Vec::new(),
            one => vec![one],
        };
        let mut out = Vec::new();
        for item in items {
            match spec(item) {
                Ok(s) => out.push(s),
                Err(e) => eprintln!("stella-engine: fx: {e}"),
            }
        }
        Ok(FxList(out, look_hash))
    }
}

fn snake(k: &str) -> String {
    let mut s = String::with_capacity(k.len() + 4);
    for c in k.chars() {
        if c.is_ascii_uppercase() {
            s.push('_');
            s.push(c.to_ascii_lowercase());
        } else {
            s.push(c);
        }
    }
    s
}

fn num(o: &serde_json::Map<String, J>, k: &str) -> Option<f32> {
    o.get(k).and_then(J::as_f64).map(|v| v as f32).filter(|v| v.is_finite())
}

fn rgb(v: &J) -> Option<Rgb> {
    let c = crate::props::parse_color(v.as_str()?)?;
    Some(Rgb([c.r, c.g, c.b]))
}

fn spec(v: &J) -> Result<FxSpec, String> {
    let o = v.as_object().ok_or("a layer is an object")?;
    let effect = if let Some(g) = o.get("glass") {
        glass(g)?
    } else if let Some(name) = o.get("fill").and_then(J::as_str) {
        Effect::Fill(fill(name, o)?)
    } else {
        return Err("a layer needs `glass` or `fill`".into());
    };
    let blend = match o.get("blend").and_then(J::as_str) {
        None | Some("normal") => FxBlend::Normal,
        Some("multiply") => FxBlend::Multiply,
        Some("screen") => FxBlend::Screen,
        Some("overlay") => FxBlend::Overlay,
        Some("softLight") => FxBlend::SoftLight,
        Some(b) => return Err(format!("unknown blend `{b}`")),
    };
    Ok(FxSpec {
        effect,
        over: o.get("place").and_then(J::as_str) == Some("over"),
        inset: num(o, "inset").unwrap_or(0.0),
        opacity: num(o, "opacity").unwrap_or(1.0).clamp(0.0, 1.0),
        seed: o.get("seed").and_then(J::as_u64).unwrap_or(1) as u32,
        blend,
    })
}

fn glass(v: &J) -> Result<Effect, String> {
    let mut lens = LensParams { continuous: true, ..LensParams::default() };
    let mut merge = None;
    let mut group = None;
    let mut plane = None;
    let mut morph: Option<MorphSpec> = None;
    let mut interactive: Option<bool> = None;
    let Some(o) = v.as_object() else {
        return match v {
            J::Bool(true) => Ok(Effect::Glass { lens, merge, group, plane, morph, interactive }),
            _ => Err("`glass` is true or an object".into()),
        };
    };
    for (k, val) in o {
        let n = val.as_f64().map(|x| x as f32).filter(|x| x.is_finite());
        match (k.as_str(), n) {
            ("bevel", Some(x)) => lens.bevel = x,
            ("depth", Some(x)) => lens.depth = x,
            ("dispersion", Some(x)) => lens.dispersion = x,
            ("magnification", Some(x)) => lens.magnification = x,
            ("presence", Some(x)) => lens.presence = x,
            ("frost", Some(x)) => lens.frost = x,
            ("frostSigma", Some(x)) => lens.frost_sigma = x,
            ("shadow", Some(x)) => lens.shadow = x,
            ("rim", Some(x)) => lens.rim = x,
            ("lightAngle", Some(x)) => lens.light_angle = x,
            ("tintAmount", Some(x)) => lens.tint_amount = x,
            ("veil", Some(x)) => lens.veil = x,
            ("adapt", Some(x)) => lens.adapt = x,
            ("saturation", Some(x)) => lens.saturation = x,
            ("perceptual", _) => lens.perceptual = val.as_bool().ok_or("glass `perceptual` is true or false")?,
            ("continuous", _) => lens.continuous = val.as_bool().ok_or("glass `continuous` is true or false")?,
            ("interactive", _) => interactive = Some(val.as_bool().ok_or("glass `interactive` is true or false")?),
            ("unionK" | "spacing", Some(x)) => lens.union_k = x,
            ("group", _) => group = Some(val.as_str().ok_or("glass `group` is a string")?.to_owned()),
            ("plane", _) => {
                if !val.is_null() {
                    plane = Some(val.as_str().ok_or("glass `plane` is a string")?.to_owned());
                }
            }
            ("morphFrom", _) => {
                let from = match val {
                    J::String(k) => Some(k.clone()),
                    J::Bool(true) => None,
                    _ => return Err("glass `morphFrom` is an element id or true (the anchor)".into()),
                };
                morph = Some(MorphSpec {
                    from,
                    spring: morph.as_ref().map_or(MORPH_SPRING, |m| m.spring),
                    unified: morph.as_ref().and_then(|m| m.unified),
                });
            }
            ("morphMotion", _) => {
                let m = val.as_object().ok_or("glass `morphMotion` is {dur, bounce}")?;
                let spring = crate::style::spring(num(m, "dur").unwrap_or(MORPH_SPRING.duration), num(m, "bounce").unwrap_or(MORPH_SPRING.bounce));
                morph = Some(MorphSpec {
                    spring,
                    from: morph.as_ref().and_then(|m| m.from.clone()),
                    unified: morph.as_ref().and_then(|m| m.unified),
                });
            }
            ("morphUnified", _) => {
                let u = val.as_bool().ok_or("glass `morphUnified` is true or false")?;
                morph = Some(MorphSpec {
                    unified: Some(u),
                    spring: morph.as_ref().map_or(MORPH_SPRING, |m| m.spring),
                    from: morph.as_ref().and_then(|m| m.from.clone()),
                });
            }
            ("morph", Some(x)) => lens.morph = x,
            ("tint", _) => lens.tint = rgb(val).ok_or("glass `tint` is a colour")?,
            ("merge", _) => {
                let m = val.as_object().ok_or("glass `merge` is {x, y, w, h, radius}")?;
                let (x, y, w, h) = (num(m, "x").unwrap_or(0.0), num(m, "y").unwrap_or(0.0), num(m, "w").unwrap_or(0.0), num(m, "h").unwrap_or(0.0));
                if x.is_finite() && y.is_finite() && w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 {
                    let r = num(m, "radius").unwrap_or(w.min(h) * 0.5);
                    merge = Some([x, y, w, h, if r.is_finite() { r.max(0.0) } else { w.min(h) * 0.5 }]);
                }
            }
            (k, _) => return Err(format!("glass has no `{k}`")),
        }
    }
    if morph.is_some() && !o.contains_key("morphFrom") {
        return Err("glass `morphMotion` / `morphUnified` needs `morphFrom`".into());
    }
    Ok(Effect::Glass { lens, merge, group, plane, morph, interactive })
}

const RESERVED: &[&str] = &["fill", "preset", "place", "inset", "opacity", "seed", "blend"];

fn fill(name: &str, o: &serde_json::Map<String, J>) -> Result<rune_fx::FillParams, String> {
    let id = snake(name);
    let style = rune_fx::fill_style(&id).ok_or_else(|| format!("unknown fill `{name}`"))?;
    let mut f = match o.get("preset").and_then(J::as_str) {
        Some(p) => style.preset(&snake(p)).ok_or_else(|| format!("{name} has no preset `{p}`"))?.fill(),
        None => style.default_fill(),
    };
    for (k, v) in o {
        if RESERVED.contains(&k.as_str()) {
            continue;
        }
        let pid = snake(k);
        let param = style.params.iter().chain(rune_fx::FillParams::COMMON).find(|p| p.id == pid).ok_or_else(|| format!("{name} has no `{k}`"))?;
        let value = value(param.kind, v).ok_or_else(|| format!("{name} `{k}`: wrong kind of value"))?;
        if !f.set(&pid, value) {
            return Err(format!("{name} `{k}`: not accepted"));
        }
    }
    Ok(f)
}

fn point(v: &J) -> Option<[f32; 2]> {
    let a = v.as_array()?;
    Some([a.first()?.as_f64()? as f32, a.get(1)?.as_f64()? as f32])
}

fn value(kind: ParamKind, v: &J) -> Option<Value> {
    Some(match kind {
        ParamKind::Number { .. } => Value::Number(v.as_f64()? as f32),
        ParamKind::Count { .. } => Value::Count(v.as_f64()?.round().max(0.0) as u32),
        ParamKind::Toggle => Value::Toggle(v.as_bool()?),
        ParamKind::Choice(choices) => match v {
            J::Number(n) => Value::Choice(n.as_u64()? as usize),
            J::String(s) => Value::Choice(choices.iter().position(|c| c.id == snake(s))?),
            _ => return None,
        },
        ParamKind::Color => Value::Color(rgb(v)?),
        ParamKind::Colors { .. } => {
            let list: Option<Vec<Rgb>> = v.as_array()?.iter().map(rgb).collect();
            Value::Colors(Stops::new(&list?))
        }
        ParamKind::Point => Value::Point(point(v)?),
        ParamKind::Points { .. } => {
            let mut out = [[0.5f32; 2]; rune_fx::MAX_STOPS];
            for (slot, p) in out.iter_mut().zip(v.as_array()?) {
                *slot = point(p)?;
            }
            Value::Points(out)
        }
    })
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LightSpec {
    pub lights: Vec<LightP>,
    pub ambient: Option<AmbientP>,
    pub exposure: Option<f32>,
    pub contact_ao: Option<f32>,
    pub rim: Option<f32>,
    pub background_gloss: Option<f32>,
    pub background_roughness: Option<f32>,
    pub albedo_floor: Option<f32>,
    pub shafts_over: Option<f32>,
}

#[derive(Clone, Debug)]
pub enum AmbientP {
    Grey(f32),
    Rgb([f32; 3]),
}
crate::props::deserialize_one_of!(AmbientP, "a grey level or [r, g, b]", |v| crate::props::json_f32(&v).map(AmbientP::Grey).or_else(|| serde_json::from_value(v).ok().map(AmbientP::Rgb)));

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LightP {
    pub x: f32,
    pub y: f32,
    pub z: Option<f32>,
    pub color: Option<C>,
    pub intensity: Option<f32>,
    pub radius: Option<f32>,
    pub range: Option<f32>,
    pub bulb: Option<f32>,
    pub specular: Option<f32>,
    pub softness: Option<f32>,
    pub shafts: Option<f32>,
    pub spot: Option<SpotP>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SpotP {
    pub axis: [f32; 3],
    pub angle: f32,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LitSpec {
    pub raised: Option<f32>,
    pub floating: Option<[f32; 2]>,
    pub bevel: Option<[f32; 2]>,
    pub gloss: Option<[f32; 2]>,
    pub emissive: Option<C>,
    pub unlit: bool,
}

pub fn has_fx(p: &Props) -> bool {
    p.fx.as_ref().is_some_and(|f| !f.0.is_empty()) || p.light.is_some() || p.lit.is_some()
}

pub fn has_glass(p: &Props) -> bool {
    p.fx.as_ref().is_some_and(|f| f.0.iter().any(|s| matches!(s.effect, Effect::Glass { .. })))
}

fn slot(id: u32, index: usize, role: f32, inset: f32, p: &Props) -> El {
    let mut e = rune::effect(id).effect_data([index as f32, role, 0.0, 0.0]).pin(Some(inset), Some(inset), Some(inset), Some(inset)).key(format!("fx{id}.{role}.{index}"));
    if let Some(c) = p.corners {
        e = e.corners(c.map(|r| (r - inset).max(0.0)));
    } else if let Some(r) = p.radius {
        e = e.radius((r - inset).max(0.0));
    }
    e
}

fn morph_chrome(id: u32, p: &Props) -> El {
    let chrome = Props { border: p.border, border_width: p.border_width, border_sides: p.border_sides, border_dash: p.border_dash, radius: p.radius, corners: p.corners, shadow: p.shadow, shadows: p.shadows.clone(), ..Props::default() };
    crate::style::paint(rune::el(), &chrome).pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).key(format!("fx{id}.chrome"))
}

pub fn without_chrome(p: &Props) -> Props {
    Props { border: None, border_sides: None, border_dash: None, shadow: None, shadows: None, ..p.clone() }
}

pub fn under(mut e: El, id: u32, p: &Props, rides: bool) -> El {
    if let Some(spring) = morph_spring(p)
        && (p.border.is_some() || p.shadow.is_some() || p.shadows.is_some())
    {
        e = e.child(if rides { morph_chrome(id, p).live_opacity(&chrome_live(id)) } else { crate::view::reveal_chrome(morph_chrome(id, p), spring) });
    }
    if p.lit.is_some() {
        e = e.child(slot(id, 0, OCCLUDER, 0.0, p));
    }
    if let Some(list) = &p.fx {
        for (i, s) in list.0.iter().enumerate().filter(|(_, s)| !s.over) {
            e = e.child(layer_slot(id, i, s, p));
        }
    }
    e
}

pub fn over(mut e: El, id: u32, p: &Props) -> El {
    if let Some(list) = &p.fx {
        for (i, s) in list.0.iter().enumerate().filter(|(_, s)| s.over) {
            e = e.child(layer_slot(id, i, s, p));
        }
        if LENSED.with(|l| l.borrow().values().any(|w| w.contains(&id)))
            && let Some((i, s)) = list.0.iter().enumerate().find(|(_, s)| matches!(s.effect, Effect::Glass { morph: Some(_), .. }))
        {
            e = e.child(slot(id, i, CONTENT_LENS, s.inset, p).effect_backdrop(true).transition(rune::Transition::none()));
        }
    }
    if p.light.is_some() {
        e = e.child(slot(id, 0, LIGHT, 0.0, p).effect_backdrop(true));
    }
    e
}

fn layer_slot(id: u32, i: usize, s: &FxSpec, p: &Props) -> El {
    let mut e = slot(id, i, LAYER, s.inset, p);
    if s.backdrop() {
        e = e.effect_backdrop(true).effect_applies_opacity(true);
    }
    if let Effect::Glass { lens, morph, interactive, .. } = &s.effect {
        let bleed = if lens.shadow > 0.0 {
            GLASS_BLEED
        } else if is_interactive_glass(*interactive, p) {
            8.0
        } else {
            GLASS_BLEED_SHADOWLESS
        };
        let reach = if lens.shadow > 0.0 { GLASS_REACH } else { GLASS_REACH_SHADOWLESS };
        e = e.effect_bleed(bleed);
        if morph.is_none() && lens.magnification >= 1.0 {
            e = crate::windows::backdrop_reach(e, reach + 4.0 * lens.frost_blur_pt());
        }
        e = e.transition(rune::Transition::none());
    }
    e
}

fn window_has_fx(window: Option<u32>) -> Option<bool> {
    crate::engine::ENGINE.with(|e| {
        let e = e.try_borrow().ok()?;
        let w = window.map(|w| e.window_now(w)).or(e.main_node)?;
        #[cfg(all(feature = "hermes", not(any(target_os = "ios", target_os = "android"))))]
        if crate::html_page::needs_gpu(w) { return Some(true) }
        Some(e.tree.fx.iter().any(|n| e.tree.window_of(*n) == Some(w)))
    })
}

pub(crate) fn effect_mark(i: &Instance) -> u32 {
    (i.border[0] as u32 & 0xFFFF) | ((i.border[1] as u32 & 0xFFFF) << 16)
}

#[derive(Clone, Copy)]
struct Reach {
    bounds: [f32; 4],
    pt: f32,
    scale: f32,
}

impl Reach {
    fn cover(&mut self, r: rune_fx::Rect, by: f32) {
        let b = &mut self.bounds;
        *b = [b[0].min(r.x - by), b[1].min(r.y - by), b[2].max(r.x + r.w + by), b[3].max(r.y + r.h + by)];
    }

    fn px(&self) -> [f32; 4] {
        let (b, e, k) = (self.bounds, self.pt, self.scale);
        [(b[0] - e) * k, (b[1] - e) * k, (b[2] + e) * k, (b[3] + e) * k]
    }
}

fn paint_extent(layer: &FxLayer, reach: Option<&Reach>, i: &Instance) -> [f32; 4] {
    let k = i.params[3].max(1e-3);
    let bleed = i.params[2].max(0.0);
    let mut e = [i.rect[0] - bleed, i.rect[1] - bleed, i.rect[0] + i.rect[2] + bleed, i.rect[1] + i.rect[3] + bleed];
    let mut cover = |r: [f32; 4]| e = [e[0].min(r[0]), e[1].min(r[1]), e[2].max(r[2]), e[3].max(r[3])];
    match reach {
        Some(r) => cover(r.px()),
        None => {
            let by = GLASS_REACH * k;
            let shape = |s: &Shape| [s.rect.x * k - by, s.rect.y * k - by, (s.rect.x + s.rect.w) * k + by, (s.rect.y + s.rect.h) * k + by];
            cover(shape(&layer.shape));
            if let Fx::Distort(rune_fx::DistortParams::Lens(l)) = &layer.fx
                && let Some(second) = &l.second
            {
                cover(shape(second));
            }
        }
    }
    let c = i.clip;
    [e[0].max(c[0]).floor(), e[1].max(c[1]).floor(), e[2].min(c[2]).ceil(), e[3].min(c[3]).ceil()]
}

fn past_quad(layer: &FxLayer, i: &Instance) -> Option<bool> {
    let k = i.params[3].max(1e-3);
    let bleed = i.params[2].max(0.0);
    let q = [i.rect[0] - bleed, i.rect[1] - bleed, i.rect[0] + i.rect[2] + bleed, i.rect[1] + i.rect[3] + bleed];
    let inside = |s: &Shape| s.rect.x * k >= q[0] - 0.5 && s.rect.y * k >= q[1] - 0.5 && (s.rect.x + s.rect.w) * k <= q[2] + 0.5 && (s.rect.y + s.rect.h) * k <= q[3] + 0.5;
    let second = match &layer.fx {
        Fx::Distort(rune_fx::DistortParams::Lens(l)) => l.second.as_ref(),
        _ => None,
    };
    if inside(&layer.shape) && second.is_none_or(inside) {
        return None;
    }
    let c = i.clip;
    Some(q[0].max(c[0]).floor() < q[2].min(c[2]).ceil() && q[1].max(c[1]).floor() < q[3].min(c[3]).ceil())
}

struct OnScreen {
    instance: u32,
    layer: usize,
}

struct Lighting {
    instance: u32,
    node: u32,
    rect: [f32; 4],
    radii: [f32; 4],
    scale: f32,
    spec: LightSpec,
    prims: Vec<Prim>,
}

struct Lit {
    renderer: LightRenderer,
    size: (u32, u32),
    view: rune_gpu::TextureView,
    uniform: rune_gpu::Buffer,
    bind: Option<rune_gpu::BindGroup>,
    drew: bool,
    seen: bool,
}

struct Gpu {
    #[cfg(all(feature = "hermes", not(any(target_os = "ios", target_os = "android"))))]
    pages: crate::gl_compositor::Pages,
    key: DeviceKey,
    device: rune_gpu::Device,
    format: rune_gpu::TextureFormat,
    fx: FxRenderer,
    lights: HashMap<u32, Lit>,
    blit: Option<Blit>,
    clear: rune_gpu::TextureView,
}

struct SlideTrack {
    cx: f32,
    cy: f32,
    t: f64,
    stretch_x: f32,
    stretch_y: f32,
    seen: bool,
}

struct PressState {
    x: f32,
    y: f32,
    start_t: f64,
    e_x0: f32,
    e_v0: f32,
    e_target: f32,
    e_t0: f64,
    e_spring: Spring,
    s_x0: f32,
    s_v0: f32,
    s_target: f32,
    s_t0: f64,
    s_spring: Spring,
    seen: bool,
}

const PRESS_ENERGY_IN: Spring = Spring::new(0.14, 0.0);
const PRESS_ENERGY_OUT: Spring = Spring::new(0.20, 0.0);
const PRESS_SWELL_IN: Spring = Spring::new(0.22, 0.28);
const PRESS_SWELL_OUT: Spring = Spring::new(0.30, 0.34);

impl PressState {
    fn new(x: f32, y: f32, now: f64) -> Self {
        PressState {
            x,
            y,
            start_t: now,
            e_x0: 0.0,
            e_v0: 0.0,
            e_target: 1.0,
            e_t0: now,
            e_spring: PRESS_ENERGY_IN,
            s_x0: 0.0,
            s_v0: 0.0,
            s_target: 1.0,
            s_t0: now,
            s_spring: PRESS_SWELL_IN,
            seen: true,
        }
    }

    fn energy(&self, now: f64) -> (f32, f32) {
        self.e_spring.sample(self.e_x0, self.e_v0, self.e_target, (now - self.e_t0).max(0.0) as f32)
    }

    fn swell(&self, now: f64) -> (f32, f32) {
        self.s_spring.sample(self.s_x0, self.s_v0, self.s_target, (now - self.s_t0).max(0.0) as f32)
    }

    fn go_energy(&mut self, target: f32, now: f64) {
        if (self.e_target - target).abs() < 1e-4 {
            return;
        }
        let (x, v) = self.energy(now);
        (self.e_x0, self.e_v0, self.e_target, self.e_t0) = (x, v, target, now);
        self.e_spring = if target > x { PRESS_ENERGY_IN } else { PRESS_ENERGY_OUT };
    }

    fn go_swell(&mut self, target: f32, now: f64) {
        if (self.s_target - target).abs() < 1e-4 {
            return;
        }
        let (x, v) = self.swell(now);
        (self.s_x0, self.s_v0, self.s_target, self.s_t0) = (x, v, target, now);
        self.s_spring = if target > x { PRESS_SWELL_IN } else { PRESS_SWELL_OUT };
    }

    fn settled(&self, now: f64) -> bool {
        let e_done = (now - self.e_t0) as f32 >= self.e_spring.settling_duration_from(self.e_x0, self.e_v0, self.e_target, 1e-3);
        let s_done = (now - self.s_t0) as f32 >= self.s_spring.settling_duration_from(self.s_x0, self.s_v0, self.s_target, 1e-3);
        e_done && s_done
    }

    fn idle(&self, now: f64) -> bool {
        self.e_target == 0.0 && self.s_target == 0.0 && self.settled(now)
    }
}

pub struct Comp {
    window: Option<u32>,
    engaged: Cell<bool>,
    gpu: Option<Gpu>,
    animating: bool,
    morphs: HashMap<u32, Morph>,
    swap: crate::swapfx::Swap,
    warming: Option<std::sync::mpsc::Receiver<(rune_gpu::Device, rune_gpu::TextureFormat, FxRenderer)>>,
    ahead_for: Option<(DeviceKey, rune_gpu::TextureFormat)>,
    looks: HashMap<SlotKey, Look>,
    painted: HashMap<SlotKey, (usize, [f32; 4])>,
    order: Vec<SlotKey>,
    slides: HashMap<String, SlideTrack>,
    presses: HashMap<u32, PressState>,
    active_press: Option<u32>,
    was_down: bool,
    press_count: Option<u32>,
    replay_until: Option<f64>,
    /// The glass the last frame drew: a press replayed after the GPU was away only swells glass
    /// that was there when it went down, not what its action opened under the point.
    glass_drawn: HashSet<u32>,
    /// Window input counts as activity for the idle release (`trim`) as host traffic does: a
    /// window scrolled or hovered natively sends the host nothing.
    last_input: Option<rune::time::Instant>,
}

impl Drop for Comp {
    fn drop(&mut self) {
        let w = self.window;
        let _ = RIDDEN.try_with(|r| r.borrow_mut().remove(&w));
        let _ = SETTLED.try_with(|r| r.borrow_mut().remove(&w));
        let _ = LENSED.try_with(|r| r.borrow_mut().remove(&w));
    }
}

impl Comp {
    pub fn new(window: Option<u32>) -> Comp {
        Comp {
            window,
            engaged: Cell::new(false),
            gpu: None,
            animating: false,
            morphs: HashMap::new(),
            looks: HashMap::new(),
            painted: HashMap::new(),
            order: Vec::new(),
            slides: HashMap::new(),
            presses: HashMap::new(),
            active_press: None,
            was_down: false,
            press_count: None,
            replay_until: None,
            glass_drawn: HashSet::new(),
            last_input: None,
            swap: Default::default(),
            warming: None,
            ahead_for: None,
        }
    }

    /// Like `new`, compiling the pipelines `effects` (each in its slot) draw with for `format`
    /// on `device` on another thread meanwhile. On a cold Metal shader cache (the first launch
    /// after an update) the first frame would otherwise compile them on the drawing thread.
    #[cfg(any(target_os = "ios", target_os = "android"))]
    pub fn prewarmed(window: Option<u32>, device: rune_gpu::Device, format: rune_gpu::TextureFormat, effects: Vec<(Fx, FxSlot)>) -> Comp {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let built = std::thread::Builder::new().name("fx-prewarm".into()).spawn(move || {
            let mut fx = FxRenderer::new(&device, format, FxOptions { dither: true });
            fx.add_format(&device, rune_gpu::TextureFormat::Rgba16Float);
            fx.warm(&effects);
            tx.send((device, format, fx)).ok();
        });
        let mut comp = Comp::new(window);
        comp.warming = built.is_ok().then_some(rx);
        comp
    }

    #[cfg(any(windows, target_os = "linux"))]
    pub fn warm_cache(device: &rune_gpu::Device, format: rune_gpu::TextureFormat) {
        let mut fx = FxRenderer::new(device, format, FxOptions { dither: true });
        fx.add_format(device, rune_gpu::TextureFormat::Rgba16Float);
        fx.warm(&[Comp::frosted_glass()]);
    }

    pub fn frosted_glass() -> (Fx, FxSlot) {
        (Fx::lens(LensParams { frost: 1.0, ..LensParams::default() }), FxSlot::default().measure(true))
    }

    fn take_warmed(&mut self, device: &rune_gpu::Device, format: rune_gpu::TextureFormat, wait: bool) -> Result<Option<FxRenderer>, ()> {
        let Some(rx) = self.warming.take() else { return Ok(None) };
        let built = if wait {
            rx.recv().ok()
        } else {
            match rx.try_recv() {
                Ok(built) => Some(built),
                Err(std::sync::mpsc::TryRecvError::Empty) => {
                    self.warming = Some(rx);
                    return Err(());
                }
                Err(std::sync::mpsc::TryRecvError::Disconnected) => None,
            }
        };
        Ok(built.and_then(|(d, f, fx)| (d == *device && f == format).then_some(fx)))
    }
}

thread_local! {
    static CLOSED: std::cell::RefCell<Vec<u32>> = const { std::cell::RefCell::new(Vec::new()) };
    static WHOLE: std::cell::RefCell<HashMap<u32, [f32; 2]>> = std::cell::RefCell::new(HashMap::new());
    static TRIGGER_SYNC: std::cell::RefCell<HashMap<u32, HashSet<u32>>> = std::cell::RefCell::new(HashMap::new());
    static LENSED: std::cell::RefCell<HashMap<Option<u32>, HashSet<u32>>> = std::cell::RefCell::new(HashMap::new());
    static LENS_SYNC: std::cell::RefCell<Vec<u32>> = const { std::cell::RefCell::new(Vec::new()) };
    static CONTENT: std::cell::RefCell<HashMap<u32, std::rc::Rc<ContentLive>>> = std::cell::RefCell::new(HashMap::new());
    static CLIPS: std::cell::RefCell<HashMap<u32, std::rc::Rc<ClipLive>>> = std::cell::RefCell::new(HashMap::new());
    static CHROME: std::cell::RefCell<HashMap<u32, rune::Live<f32>>> = std::cell::RefCell::new(HashMap::new());
    static SETTLED: std::cell::RefCell<HashMap<Option<u32>, HashSet<u32>>> = std::cell::RefCell::new(HashMap::new());
    static RIDDEN: std::cell::RefCell<HashMap<Option<u32>, Ridden>> = std::cell::RefCell::new(HashMap::new());
}

#[derive(Default)]
struct Ridden {
    content: HashSet<u32>,
    clips: HashSet<u32>,
    chrome: HashSet<u32>,
}

pub struct ClipLive {
    rect: rune::Live<[f32; 4]>,
    radius: rune::Live<f32>,
}

fn clip_live(node: u32) -> std::rc::Rc<ClipLive> {
    CLIPS.with(|c| c.borrow_mut().entry(node).or_insert_with(|| std::rc::Rc::new(ClipLive { rect: rune::Live::new([0.0; 4]), radius: rune::Live::new(0.0) })).clone())
}

pub fn ride_settled(node: u32) -> bool {
    SETTLED.with(|s| s.borrow().values().any(|w| w.contains(&node)))
}

pub fn ride_clip(w: El, node: u32, radius: f32, clipped: bool) -> El {
    let w = w.key(format!("ride-clip-{node}"));
    if !clipped {
        return w;
    }
    let c = clip_live(node);
    let r = radius.max(1.0);
    w.radius(r).continuous_corners().clip_rounded(r).live_rect(&c.rect).live_radius(&c.radius)
}

pub struct ContentLive {
    pub scale: rune::Live<f32>,
    pub offset: rune::Live<[f32; 2]>,
    pub blur: rune::Live<f32>,
    pub opacity: rune::Live<f32>,
    applied: Cell<[f32; 2]>,
    home: Cell<Option<[f32; 2]>>,
}

const RIDE_BLUR: f32 = 0.0;

impl ContentLive {
    fn new(hidden: bool) -> ContentLive {
        ContentLive {
            scale: rune::Live::new(if hidden { 0.3 } else { 1.0 }),
            offset: rune::Live::new([0.0; 2]),
            blur: rune::Live::new(if hidden { RIDE_BLUR } else { 0.0 }),
            opacity: rune::Live::new(if hidden { 0.0 } else { 1.0 }),
            applied: Cell::new([0.0; 2]),
            home: Cell::new(None),
        }
    }

    fn set(&self, scale: f32, offset: [f32; 2], blur: f32, opacity: f32) {
        self.scale.set(scale);
        self.offset.set(offset);
        self.blur.set(blur);
        self.opacity.set(opacity);
        self.applied.set(offset);
    }
}

pub fn content_live(node: u32, hidden: bool) -> std::rc::Rc<ContentLive> {
    CONTENT.with(|c| c.borrow_mut().entry(node).or_insert_with(|| std::rc::Rc::new(ContentLive::new(hidden))).clone())
}

fn chrome_live(node: u32) -> rune::Live<f32> {
    CHROME.with(|c| c.borrow_mut().entry(node).or_insert_with(|| rune::Live::new(0.0)).clone())
}

struct Ride {
    node: u32,
    to: Shape,
    next: Option<Pose>,
    closing: bool,
    chrome: f32,
    fit: bool,
}

fn chrome_shown(spring: Spring, tau: f32) -> f32 {
    smoothstep(spring.duration * 0.5, spring.duration * 0.85, tau)
}

pub fn ride(e: El, node: u32) -> El {
    let l = content_live(node, true);
    let e = e.live_scale(&l.scale).live_offset(&l.offset).live_opacity(&l.opacity);
    if RIDE_BLUR > 0.0 { e.live_blur(&l.blur) } else { e }
}

fn move_content(rt: &rune::Runtime<Win>, eng: &crate::engine::Engine, window: Option<u32>, rides: &[Ride]) {
    let mut live: HashSet<u32> = HashSet::new();
    let mut clips: HashSet<u32> = HashSet::new();
    let mut chromes: HashSet<u32> = HashSet::new();
    for r in rides {
        let Some(n) = eng.tree.get(r.node) else { continue };
        chromes.insert(r.node);
        chrome_live(r.node).set(r.chrome);
        let Some(([ex, ey, ew, eh], _)) = rt.presented(&crate::view::rune_key(r.node, &n.props)) else { continue };
        clips.insert(r.node);
        let clip = clip_live(r.node);
        let drawn = rt.presented(&format!("ride-clip-{}", r.node)).map_or([ex, ey], |([x, y, _, _], _)| [x, y]);
        let shift = match &r.next {
            Some(pose) => {
                let s = pose.shape;
                clip.rect.set([s.rect.x - ex, s.rect.y - ey, s.rect.w, s.rect.h]);
                clip.radius.set(s.radius);
                [s.rect.x - ex, s.rect.y - ey]
            }
            None => {
                clip.rect.set([0.0, 0.0, ew, eh]);
                clip.radius.set(n.props.radius.unwrap_or(0.0));
                [0.0; 2]
            }
        };
        let [tw, th] = [r.to.rect.w.max(1.0), r.to.rect.h.max(1.0)];
        let (ax, ay) = match &n.props.anchor {
            Some(a) => {
                let along = match a.align.as_deref() {
                    Some("center") => 0.5,
                    Some("end") => 1.0,
                    _ => 0.0,
                };
                match a.side.as_deref() {
                    Some("top") => (along, 1.0),
                    Some("left") => (1.0, along),
                    Some("right") => (0.0, along),
                    _ => (along, 0.0),
                }
            }
            None => (0.5, 0.5),
        };
        let p_ref = [r.to.rect.x + ax * tw, r.to.rect.y + ay * th];
        for &c in &n.children {
            let Some(child) = eng.tree.get(c) else { continue };
            live.insert(c);
            let l = content_live(c, true);
            let Some(pose) = &r.next else {
                l.set(1.0, [0.0; 2], 0.0, 1.0);
                l.home.set(None);
                continue;
            };
            let home = match l.home.get() {
                Some(h) => h,
                None => {
                    let Some(([x, y, w, h], _)) = rt.presented(&crate::view::rune_key(c, &child.props)) else { continue };
                    let a = l.applied.get();
                    let h = [x + w * 0.5 - a[0] - (drawn[0] - ex), y + h * 0.5 - a[1] - (drawn[1] - ey)];
                    l.home.set(Some(h));
                    h
                }
            };
            let b_ref = [pose.shape.rect.x + ax * pose.shape.rect.w, pose.shape.rect.y + ay * pose.shape.rect.h];
            let fit = (pose.shape.rect.w / tw).min(pose.shape.rect.h / th).clamp(0.0, 1.0);
            let k = if r.fit {
                fit.max(0.05)
            } else if r.closing {
                0.84 + 0.16 * fit
            } else {
                0.86 + 0.14 * fit
            };
            let offset = [
                b_ref[0] - p_ref[0] + (k - 1.0) * (home[0] - p_ref[0]) - shift[0],
                b_ref[1] - p_ref[1] + (k - 1.0) * (home[1] - p_ref[1]) - shift[1],
            ];
            let (blur, opacity) = if r.closing {
                let t = pose.tau;
                (RIDE_BLUR, 1.0 - smoothstep(0.0, 0.13, t))
            } else {
                (RIDE_BLUR, smoothstep(0.0, 0.16 * OPEN_TIME_SCALE, pose.tau))
            };
            l.set(k, offset, blur, opacity);
        }
    }
    let (was, others) = RIDDEN.with(|r| {
        let mut r = r.borrow_mut();
        let was = r.insert(window, Ridden { content: live.clone(), clips: clips.clone(), chrome: chromes.clone() }).unwrap_or_default();
        let mut others = Ridden::default();
        for (_, o) in r.iter().filter(|(w, _)| **w != window) {
            others.content.extend(&o.content);
            others.clips.extend(&o.clips);
            others.chrome.extend(&o.chrome);
        }
        (was, others)
    });
    let keeps = |n: &u32, mine: &HashSet<u32>, was: &HashSet<u32>, others: &HashSet<u32>| {
        mine.contains(n) || (eng.tree.get(*n).is_some() && (others.contains(n) || !was.contains(n)))
    };
    CLIPS.with(|m| m.borrow_mut().retain(|n, _| keeps(n, &clips, &was.clips, &others.clips)));
    CHROME.with(|m| {
        m.borrow_mut().retain(|n, l| {
            let keep = keeps(n, &chromes, &was.chrome, &others.chrome);
            if !keep {
                l.set(1.0);
            }
            keep
        })
    });
    CONTENT.with(|m| {
        m.borrow_mut().retain(|n, l| {
            let keep = keeps(n, &live, &was.content, &others.content);
            if !keep && eng.tree.get(*n).is_some() {
                l.set(1.0, [0.0; 2], 0.0, 1.0);
            }
            keep
        })
    });
}

pub fn take_lens_sync() -> Vec<u32> {
    LENS_SYNC.with(|l| std::mem::take(&mut *l.borrow_mut()))
}

fn content_bulge(_tau: f32) -> f32 {
    0.0
}

fn content_lens(bulge: f32) -> LensParams {
    LensParams {
        bevel: 22.0,
        depth: 44.0 * (bulge / 0.38).min(1.0),
        dispersion: 0.0,
        magnification: 1.0,
        frost: 0.0,
        shadow: 0.0,
        rim: 0.0,
        tint: Rgb([0.0, 0.0, 0.0]),
        tint_amount: 0.0,
        veil: 0.0,
        adapt: 0.0,
        saturation: 1.0,
        perceptual: true,
        continuous: true,
        bulge,
        ..LensParams::default()
    }
}

pub fn take_trigger_sync() -> HashMap<u32, HashSet<u32>> {
    TRIGGER_SYNC.with(|t| std::mem::take(&mut *t.borrow_mut()))
}

pub fn whole_size(node: u32) -> Option<[f32; 2]> {
    WHOLE.with(|w| w.borrow().get(&node).copied())
}

pub const CLOSE_MAX: std::time::Duration = std::time::Duration::from_secs(3);

pub fn take_closed() -> Vec<u32> {
    CLOSED.with(|c| std::mem::take(&mut *c.borrow_mut()))
}

struct Morph {
    from: Shape,
    to: Shape,
    from_lens: Option<LensParams>,
    key: String,
    trigger_node: Option<u32>,
    unified: bool,
    spring: Spring,
    open: Spring,
    x0: f32,
    v0: f32,
    target: f32,
    t0: f64,
    round0: f32,
    posed: Option<f64>,
    shown: bool,
    seen: bool,
}

struct Pose {
    shape: Shape,
    tau: f32,
}

impl Morph {
    fn at(&self, now: f64) -> (f32, f32) {
        self.spring.sample(self.x0, self.v0, self.target, (now - self.t0).max(0.0) as f32)
    }

    fn go(&mut self, target: f32, now: f64) {
        if self.target == target {
            return;
        }
        let (x, v) = self.at(now);
        self.round0 = self.roundness((now - self.t0).max(0.0) as f32);
        (self.x0, self.v0, self.target, self.t0) = (x, v, target, now);
        self.spring = match (target == 0.0, self.unified) {
            (true, true) => unified_close_spring(self.open),
            (true, false) => close_spring(self.open),
            _ => self.open,
        };
    }

    fn done(&self, now: f64) -> bool {
        if self.unified {
            return self.settled(now) && (self.target == 1.0 || (now - self.t0) >= UNIFIED_LANDING);
        }
        self.settled(now) || (self.target == 0.0 && self.at(now).0 <= MORPH_HIDDEN)
    }

    fn roundness(&self, tau: f32) -> f32 {
        if self.target == 1.0 {
            1.0 - crit(tau - 0.13 * OPEN_TIME_SCALE, 0.22 * OPEN_TIME_SCALE)
        } else {
            self.round0 + (1.0 - self.round0) * crit(tau, 0.2)
        }
    }

    fn pose(&self, from: Shape, to: Shape, axis: Option<usize>, now: f64) -> Pose {
        let tau = (now - self.t0).max(0.0) as f32;
        let raw_p = self.at(now).0;
        let p = if self.target == 0.0 { raw_p.max(0.0) } else { raw_p };
        let mut s = mix_shape(from, to, p);
        let (fc, tc) = (centre(from), centre(to));
        let ax = axis.unwrap_or(if (tc[1] - fc[1]).abs() >= (tc[0] - fc[0]).abs() { 1 } else { 0 });
        let travel = tc[ax] - fc[ax];
        let dir = travel.signum();
        let extent = if ax == 0 { to.rect.w } else { to.rect.h };
        let across = tc[1 - ax] - fc[1 - ax];
        if self.target == 1.0 {
            let lift = (travel.abs() * 0.527).min(0.221 * extent) * dir * impulse(tau + 0.01 * OPEN_TIME_SCALE, 0.38 * OPEN_TIME_SCALE, 0.222);
            let stretch = 0.22 * smoothstep(-0.01, 0.06 * OPEN_TIME_SCALE, tau) * (1.0 - smoothstep(0.05 * OPEN_TIME_SCALE, 0.19 * OPEN_TIME_SCALE, tau));
            let stretch = (travel.abs() * stretch).min(0.3 * extent);
            let lead = across * (0.145 * (1.0 - p.clamp(0.0, 1.0)) * smoothstep(0.0, 0.04, p));
            if ax == 0 {
                s.rect.x += lift - stretch * 0.5;
                s.rect.w += stretch;
                s.rect.y += lead;
            } else {
                s.rect.y += lift - stretch * 0.5;
                s.rect.h += stretch;
                s.rect.x += lead;
            }
        } else {
            let mid = smoothstep(0.0, 0.25, p) * smoothstep(1.0, 0.55, p);
            let lift = (travel.abs() * 0.14).min(24.0) * dir * mid;
            let stretch = (travel.abs() * 0.18).min(28.0) * mid;
            let lead = across * (0.08 * mid);
            let eff = close_overshoot(extent);
            let jelly = impulse(tau - (first_arrival(UNIFIED_CLOSE_SPRING) - 0.010), 0.21, 0.42) * smoothstep(0.10, 0.0, p);
            let (from_along, from_across) = if ax == 0 { (from.rect.w, from.rect.h) } else { (from.rect.h, from.rect.w) };
            let squash = (from_along * 0.13).min(eff * 0.55) * jelly;
            let spread = (from_across * 0.12).min(eff * 0.90) * jelly;
            let push = eff * jelly;
            let edge_shift = if -dir > 0.0 { push + squash } else { -push };
            if ax == 0 {
                s.rect.x += lift - stretch * 0.5 + edge_shift;
                s.rect.w = (s.rect.w + stretch - squash).max(1.0);
                s.rect.y += lead - spread * 0.5;
                s.rect.h = (s.rect.h + spread).max(1.0);
            } else {
                s.rect.y += lift - stretch * 0.5 + edge_shift;
                s.rect.h = (s.rect.h + stretch - squash).max(1.0);
                s.rect.x += lead - spread * 0.5;
                s.rect.w = (s.rect.w + spread).max(1.0);
            }
        }
        let half = s.rect.w.min(s.rect.h) * 0.5;
        let k = self.roundness(tau) * smoothstep(0.0, 0.04, p.abs());
        s.radius = (s.radius + (half - s.radius) * k).clamp(0.0, half);
        Pose { shape: s, tau }
    }

    fn settled(&self, now: f64) -> bool {
        (now - self.t0) as f32 >= self.spring.settling_duration_from(self.x0, self.v0, self.target, 1e-3)
    }
}

pub fn unified_trigger(tree: &crate::tree::Tree, node: u32) -> Option<u32> {
    let p = &tree.get(node)?.props;
    let list = p.fx.as_ref()?;
    for s in &list.0 {
        if let Effect::Glass { group, morph: Some(ms), .. } = &s.effect {
            let key = ms.from.as_deref().or_else(|| p.anchor.as_ref().map(|a| a.to.as_str()))?;
            let t_id = tree.find_key(key)?;
            if t_id == node {
                continue;
            }
            let tp = &tree.get(t_id)?.props;
            let t_glass = tp.fx.as_ref().and_then(|l| {
                l.0.iter().find_map(|ts| match &ts.effect {
                    Effect::Glass { group: tg, .. } => Some(tg.as_deref()),
                    Effect::Fill(_) => None,
                })
            });
            let kin = group.is_some() && t_glass.flatten() == group.as_deref();
            if kin {
                continue;
            }
            let unified = ms.unified.unwrap_or(t_glass.is_some());
            if unified {
                return Some(t_id);
            }
        }
    }
    None
}

fn is_interactive_glass(interactive: Option<bool>, p: &Props) -> bool {
    interactive.unwrap_or_else(|| p.on.iter().any(|h| h == "press" || h == "drag"))
}

fn source_shape(rt: &rune::Runtime<Win>, eng: &crate::engine::Engine, node: u32, key: &str) -> Option<(Shape, Option<LensParams>)> {
    let ([x, y, w, h], _) = rt.presented(key)?;
    let found = eng.tree.window_of(node).and_then(|w| eng.tree.find_key_in(key, w)).or_else(|| eng.tree.find_key(key));
    let p = found.and_then(|n| eng.tree.get(n)).map(|n| &*n.props);
    let r = p.and_then(|p| p.corners.map(|c| c.iter().fold(0.0f32, |a, v| a.max(*v))).or(p.radius)).unwrap_or(0.0);
    let lens = p.and_then(|p| p.fx.as_ref()).and_then(|l| {
        l.0.iter().find_map(|s| match &s.effect {
            Effect::Glass { lens, .. } => Some(*lens),
            Effect::Fill(_) => None,
        })
    });
    Some((Shape::rounded(x, y, w, h, r), lens))
}

fn source_group(eng: &crate::engine::Engine, key: &str) -> Option<String> {
    let p = eng.tree.find_key(key).and_then(|n| eng.tree.get(n)).map(|n| &*n.props)?;
    p.fx.as_ref()?.0.iter().find_map(|s| match &s.effect {
        Effect::Glass { group, .. } => group.clone(),
        Effect::Fill(_) => None,
    })
}

fn tucked(source: Shape, own: Shape) -> Shape {
    let (s, o) = (source.rect, own.rect);
    let fit = |at: f32, len: f32, lo: f32, room: f32| if len >= room { lo + (room - len) * 0.5 } else { at.clamp(lo, lo + room - len) };
    Shape::rounded(fit(o.x, o.w, s.x, s.w), fit(o.y, o.h, s.y, s.h), o.w, o.h, own.radius)
}

fn mix_shape(a: Shape, b: Shape, t: f32) -> Shape {
    let m = |x: f32, y: f32| x + (y - x) * t;
    let (ra, rb) = (a.rect, b.rect);
    let (w, h) = (m(ra.w, rb.w).max(1.0), m(ra.h, rb.h).max(1.0));
    let r = m(a.radius.min(ra.w.min(ra.h) * 0.5), b.radius.min(rb.w.min(rb.h) * 0.5));
    Shape::rounded(m(ra.x, rb.x), m(ra.y, rb.y), w, h, r.clamp(0.0, w.min(h) * 0.5))
}

fn mix_lens(a: &LensParams, b: &LensParams, t: f32) -> LensParams {
    let m = |x: f32, y: f32| x + (y - x) * t;
    let tint = Rgb([m(a.tint.0[0], b.tint.0[0]), m(a.tint.0[1], b.tint.0[1]), m(a.tint.0[2], b.tint.0[2])]);
    LensParams {
        bevel: m(a.bevel, b.bevel),
        depth: m(a.depth, b.depth),
        dispersion: m(a.dispersion, b.dispersion),
        magnification: m(a.magnification, b.magnification),
        frost: m(a.frost, b.frost),
        frost_sigma: m(a.frost_sigma, b.frost_sigma),
        shadow: m(a.shadow, b.shadow),
        rim: m(a.rim, b.rim),
        light_angle: m(a.light_angle, b.light_angle),
        tint,
        tint_amount: m(a.tint_amount, b.tint_amount),
        veil: m(a.veil, b.veil),
        saturation: m(a.saturation, b.saturation),
        adapt: m(a.adapt, b.adapt),
        ..*b
    }
}

pub fn morphs(p: &Props) -> bool {
    morph_spring(p).is_some()
}

pub fn is_kin_morph(eng: &crate::engine::Engine, p: &Props) -> bool {
    let Some(list) = &p.fx else { return false };
    list.0.iter().any(|s| match &s.effect {
        Effect::Glass { group: Some(g), morph: Some(m), .. } => {
            let key = m.from.as_deref().or_else(|| p.anchor.as_ref().map(|a| a.to.as_str()));
            key.and_then(|k| source_group(eng, k)).as_deref() == Some(g.as_str())
        }
        _ => false,
    })
}

pub fn morph_spring(p: &Props) -> Option<Spring> {
    p.fx.as_ref()?.0.iter().find_map(|s| match &s.effect {
        Effect::Glass { morph: Some(m), .. } => Some(m.spring),
        _ => None,
    })
}

impl Compositor<Win> for Comp {
    fn engaged(&self) -> bool {
        if let Some(on) = window_has_fx(self.window) {
            self.engaged.set(on || !self.morphs.is_empty());
        }
        self.engaged.get() || (self.window.is_none() && (self.swap.engaged() || crate::swapfx::warm_wanted()))
    }

    fn animating(&self) -> bool {
        self.animating || (self.window.is_none() && self.swap.animating())
    }

    fn gpu_ahead(&mut self, gpu: &GpuHandle, format: rune_gpu::TextureFormat) {
        #[cfg(all(feature = "hermes", not(any(target_os = "ios", target_os = "android"))))]
        crate::gl_compositor::remember(gpu);
        let ahead = (gpu.key(), format);
        if self.window.is_some() || self.engaged.get() || self.gpu.is_some() || self.ahead_for == Some(ahead) {
            return;
        }
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let gpu = gpu.clone();
        let built = std::thread::Builder::new().name("fx-ahead".into()).spawn(move || {
            gpu.with(|device, _| {
                let mut fx = FxRenderer::new(device, format, FxOptions { dither: true });
                fx.add_format(device, rune_gpu::TextureFormat::Rgba16Float);
                fx.warm(&[Comp::frosted_glass()]);
                tx.send((device.clone(), format, fx)).ok();
            });
        });
        self.warming = built.is_ok().then_some(rx);
        self.ahead_for = built.is_ok().then_some(ahead);
    }

    fn partial_frames(&self) -> bool {
        true
    }

    fn slot_look(&self, mark: u32) -> Option<u64> {
        crate::engine::read(|eng| {
            let p = &*eng.tree.get(mark)?.props;
            let fx_hash = p.fx.as_ref().map_or(0u64, |l| l.1);
            let pressed = if self.presses.contains_key(&mark) { 0x9e37_79b9_7f4a_7c15u64 } else { 0 };
            Some(fx_hash ^ pressed)
        })
    }

    fn slot_reach(&self, mark: u32, data: [f32; 4], size: [f32; 2]) -> Option<f32> {
        if data[1] != LAYER || self.morphs.contains_key(&mark) {
            return None;
        }
        crate::engine::read(|eng| {
            let p = &*eng.tree.get(mark)?.props;
            let Effect::Glass { lens, .. } = &p.fx.as_ref()?.0.get(data[0] as usize)?.effect else { return None };
            let reach = if lens.shadow > 0.0 { GLASS_REACH } else { GLASS_REACH_SHADOWLESS } + 4.0 * lens.frost_blur_pt();
            // The lens samples `(local + bend) / magnification` from its centre: below 1 it reaches past its shape.
            let m = lens.magnification.clamp(0.05, 1.0);
            Some(reach / m + size[0].max(size[1]) * 0.5 * (1.0 / m - 1.0))
        })
    }

    /// Active and plain rest shrink the glass buffers; a window nobody sees, or a memory warning, also drops the caches.
    fn trim_caches(&mut self, trim: rune::CacheTrim) -> bool {
        let all = !matches!(trim, rune::CacheTrim::Active | rune::CacheTrim::Rest { all: false });
        let mut dropped = false;
        if let Some(Gpu { device, fx, lights, .. }) = &mut self.gpu {
            fx.trim(device);
            if all {
                fx.give_back();
                for lit in lights.values_mut() {
                    lit.renderer.give_back();
                }
            }
            dropped = true;
        }
        if !crate::swapfx::active() && !crate::swapfx::legacy_keep() {
            self.swap.settle();
        }
        dropped
    }

    fn release_gpu(&mut self) {
        self.gpu = None;
        self.warming = None;
        self.ahead_for = None;
        self.swap.release_gpu();
    }

    fn render(&mut self, f: &mut Frame<'_, Win>) {
        let (device, queue, size) = (f.device, f.queue, f.size);
        let t = f.rt.t as f32;
        let reduced = crate::motion::reduced(f.rt.system_reduced_motion());
        let mut layers: Vec<FxLayer> = Vec::new();
        let mut slots: Vec<FxSlot> = Vec::new();
        let mut shown: Vec<OnScreen> = Vec::new();
        let mut lights: Vec<Lighting> = Vec::new();
        let mut occluders: Vec<(u32, Prim)> = Vec::new();
        let mut watched: Vec<(usize, u32)> = Vec::new();
        let input = rune::last_input();
        if input != self.last_input {
            self.last_input = input;
            crate::trim::active();
        }
        let now = f.rt.t;
        let ptr = f.rt.pointer();
        let is_down = f.rt.pressing() || f.rt.primary_down();
        let press = f.rt.primary_press();
        let missed = press.filter(|p| !is_down && p.held_s.is_some() && self.press_count.is_some_and(|c| c != p.count));
        if let Some(p) = missed {
            self.replay_until = p.held_s.map(|h| now + h);
        }
        let replaying = self.replay_until.is_some_and(|t| now < t);
        let press_ptr = if replaying { press.map(|p| p.at) } else { ptr };
        let just_pressed = (is_down && !self.was_down) || missed.is_some();
        if just_pressed {
            crate::metrics::METRICS.lock().unwrap_or_else(|e| e.into_inner()).log(serde_json::json!({ "metric": "pointer_down_frame", "at": crate::metrics::epoch_ms() }));
        }
        if !is_down && !replaying {
            self.active_press = None;
        }
        let morphs = &mut self.morphs;
        let slides = &mut self.slides;
        let presses = &mut self.presses;
        let active_press = &mut self.active_press;
        let mut closed: Vec<u32> = Vec::new();
        let mut moving = false;
        let mut press_moving = false;
        let mut grouped: Vec<(String, usize, Shape)> = Vec::new();
        let mut reaches: Vec<Option<Reach>> = Vec::new();
        let mut planes: Vec<Option<u32>> = Vec::new();
        let mut plane_names: Vec<String> = Vec::new();
        let mut glass_layer_nodes: Vec<(usize, u32)> = Vec::new();
        let mut absorbed_glass_nodes: HashSet<u32> = HashSet::new();
        let mut want_hidden_triggers: HashSet<u32> = HashSet::new();
        let mut rides: Vec<Ride> = Vec::new();
        let mut handed: Vec<(u32, u32)> = Vec::new();
        let mut lensing: HashMap<u32, (Shape, f32)> = HashMap::new();
        let frame_dt = f.dt.clamp(1.0 / 120.0, 1.0 / 30.0);
        let window = self.window;
        let replayed = missed.is_some();
        let glass_drawn = &mut self.glass_drawn;
        crate::engine::read(|eng| {
            let mut isolated = 0u32;
            if just_pressed
                && let Some((px, py)) = press_ptr
            {
                let mut hit: Option<u32> = None;
                for i in &f.rt.instances {
                    if i.params[1] != KIND_EFFECT || i.uv[1] != LAYER {
                        continue;
                    }
                    let node = effect_mark(i);
                    let Some(p) = eng.tree.get(node).map(|n| &*n.props) else { continue };
                    let Some(s) = p.fx.as_ref().and_then(|l| l.0.get(i.uv[0] as usize)) else { continue };
                    if let Effect::Glass { interactive, .. } = &s.effect
                        && is_interactive_glass(*interactive, p)
                        && (!replayed || glass_drawn.contains(&node))
                        && !eng.tree.closing.contains_key(&node)
                        && !eng.tree.morph_absorbed.contains(&node)
                    {
                        let k = i.params[3].max(1e-3);
                        let [x, y, w, h] = i.rect.map(|v| v / k);
                        if px >= x && px <= x + w && py >= y && py <= y + h {
                            hit = Some(node);
                        }
                    }
                }
                *active_press = hit;
                if let Some(node) = hit {
                    match presses.get_mut(&node) {
                        Some(ps) => {
                            ps.x = px;
                            ps.y = py;
                            ps.start_t = now;
                            ps.go_energy(1.0, now);
                            ps.go_swell(1.0, now);
                            ps.seen = true;
                        }
                        None => {
                            presses.insert(node, PressState::new(px, py, now));
                        }
                    }
                }
            }
            glass_drawn.clear();
            glass_drawn.extend(f.rt.instances.iter().filter(|i| i.params[1] == KIND_EFFECT && i.uv[1] == LAYER).map(effect_mark));
            for (n, i) in f.rt.instances.iter().enumerate() {
                if i.params[1] == KIND_LAYER {
                    isolated += 1;
                } else if i.params[1] == KIND_LAYER_END {
                    isolated = isolated.saturating_sub(1);
                }
                if i.params[1] != KIND_EFFECT {
                    continue;
                }
                let node = effect_mark(i);
                let Some(p) = eng.tree.get(node).map(|n| &*n.props) else { continue };
                let k = i.params[3].max(1e-3);
                let [x, y, w, h] = i.rect.map(|v| v / k);
                let r = i.radii.iter().fold(0.0f32, |a, v| a.max(v.abs())) / k;
                match i.uv[1] {
                    LAYER => {
                        let Some(s) = p.fx.as_ref().and_then(|l| l.0.get(i.uv[0] as usize)) else { continue };
                        let watch = isolated == 0 && matches!(s.effect, Effect::Glass { .. }) && p.on.iter().any(|h| h == "backdrop") && !watched.iter().any(|w| w.1 == node);
                        let mut shape = Shape::rounded(x, y, w, h, r);
                        let mut alpha = 1.0;
                        let mut reach = None;
                        let mut layer_plane = None;
                        let mut blur_reserve = [0.0f32; 2];
                        let mut is_glass = false;
                        let fx = match &s.effect {
                            Effect::Glass { lens, merge, group, plane, morph, interactive } => {
                                is_glass = true;
                                let mut plane_eligible = isolated == 0 && morph.is_none();
                                let mut lens = *lens;
                                lens.second = merge.map(|[mx, my, mw, mh, mr]| Shape::rounded(x - s.inset + mx, y - s.inset + my, mw, mh, mr));
                                let closing = eng.tree.closing.contains_key(&node);
                                if let Some(ms) = morph {
                                    let source = ms.from.clone().or_else(|| p.anchor.as_ref().map(|a| a.to.clone()));
                                    let m = match (morphs.contains_key(&node), source) {
                                        (true, _) => morphs.get_mut(&node),
                                        (false, Some(key)) if !closing => source_shape(f.rt, eng, node, &key).map(|(from, from_lens)| {
                                            let (mut x0, mut v0) = (if reduced { 1.0 } else { 0.0 }, 0.0);
                                            let back = morphs.iter().find(|(n, m)| m.key == key && m.target == 0.0 && eng.tree.closing.contains_key(*n)).map(|(n, _)| *n);
                                            if let Some(old) = back.filter(|_| !reduced).and_then(|n| morphs.remove(&n).map(|m| (n, m))) {
                                                (x0, v0) = old.1.at(now);
                                                closed.push(old.0);
                                            }
                                            let kin = group.is_some() && source_group(eng, &key) == *group;
                                            let trigger_node = eng.tree.find_key(&key).filter(|&t_id| t_id != node);
                                            let unified = !kin && trigger_node.is_some() && ms.unified.unwrap_or(from_lens.is_some());
                                            WHOLE.with(|w| w.borrow_mut().insert(node, [shape.rect.w, shape.rect.h]));
                                            crate::metrics::METRICS.lock().unwrap_or_else(|e| e.into_inner()).log(serde_json::json!({ "metric": "glass_morph_start", "node": node, "at": crate::metrics::epoch_ms() }));
                                            morphs.entry(node).or_insert(Morph {
                                                from,
                                                to: shape,
                                                from_lens,
                                                key,
                                                trigger_node,
                                                unified,
                                                spring: ms.spring,
                                                open: ms.spring,
                                                x0,
                                                v0,
                                                target: 1.0,
                                                t0: now,
                                                round0: 1.0,
                                                posed: None,
                                                shown: false,
                                                seen: false,
                                            })
                                        }),
                                        _ => None,
                                    };
                                    match m {
                                        None if closing => {
                                            closed.push(node);
                                            continue;
                                        }
                                        None => {
                                            plane_eligible = isolated == 0;
                                            if !is_kin_morph(eng, p) {
                                                rides.push(Ride { node, to: shape, next: None, closing: false, chrome: 1.0, fit: true });
                                            }
                                        }
                                        Some(m) => {
                                            m.seen = true;
                                            if closing {
                                                m.go(0.0, now);
                                                shape = m.to;
                                            } else if m.to != shape {
                                                m.to = shape;
                                                WHOLE.with(|w| w.borrow_mut().insert(node, [shape.rect.w, shape.rect.h]));
                                            }
                                            blur_reserve = [m.to.rect.w, m.to.rect.h];
                                            let settled = reduced || m.done(now);
                                            if settled && m.target == 0.0 {
                                                morphs.remove(&node);
                                                closed.push(node);
                                                continue;
                                            }
                                            if !settled && let Some((from, lens)) = source_shape(f.rt, eng, node, &m.key) {
                                                m.from = from;
                                                // A trigger can gain or lose its backing while the menu is up.
                                                if closing && m.unified {
                                                    m.from_lens = lens;
                                                }
                                            }
                                            let at = if settled { m.target } else { m.at(now).0 };
                                            if !m.shown && m.target == 1.0 && (settled || at > 0.02) {
                                                m.shown = true;
                                                let ms = crate::metrics::epoch_ms();
                                                crate::metrics::METRICS.lock().unwrap_or_else(|e| e.into_inner()).log(serde_json::json!({
                                                    "metric": "glass_morph", "node": node, "at": ms, "since_start_ms": (now - m.t0) * 1000.0, "progress": at,
                                                }));
                                            }
                                            let at_c = at.clamp(0.0, 1.0);
                                            let kin = group.is_some() && source_group(eng, &m.key) == *group;
                                            if isolated == 0 && settled {
                                                plane_eligible = true;
                                            }
                                            if m.unified {
                                                // Only a glass source has a layer beneath its children to take
                                                // the returning lens. Otherwise dissolve it during contraction,
                                                // spanning the trigger reveal, not after the spring lands.
                                                if closing && m.from_lens.is_none() {
                                                    alpha = smoothstep(0.12, 0.52, at_c);
                                                }
                                                if let Some(t_id) = m.trigger_node {
                                                    absorbed_glass_nodes.insert(t_id);
                                                    if !closing || at > 0.3 {
                                                        want_hidden_triggers.insert(t_id);
                                                    } else {
                                                        handed.push((node, t_id));
                                                    }
                                                }
                                                moving |= !settled;
                                                let axis = match p.anchor.as_ref().and_then(|a| a.side.as_deref()) {
                                                    Some("top" | "bottom") => Some(1),
                                                    Some("left" | "right" | "start" | "end") => Some(0),
                                                    _ => None,
                                                };
                                                let from = m.from;
                                                let pose = (!settled).then(|| m.pose(from, shape, axis, now));
                                                lens = mix_lens(&m.from_lens.unwrap_or(lens), &lens, smoothstep(0.0, 0.2, at_c));
                                                if let Some(pose) = &pose {
                                                    shape = pose.shape;
                                                    if !closing && !reduced && content_bulge(pose.tau) > 1e-3 {
                                                        lensing.insert(node, (pose.shape, content_bulge(pose.tau)));
                                                    }
                                                    if closing && at > 0.03 && at <= 0.3 && pose.tau < first_arrival(UNIFIED_CLOSE_SPRING) {
                                                        let g = smoothstep(0.3, 0.12, at);
                                                        let (c, r) = (centre(from), from.rect);
                                                        let (w, h) = (r.w * g, r.h * g);
                                                        lens.second = Some(Shape::rounded(c[0] - w * 0.5, c[1] - h * 0.5, w, h, from.radius * g));
                                                        lens.union_k = 16.0 * smoothstep(0.03, 0.16, at);
                                                        lens.morph = 0.0;
                                                    }
                                                }
                                                let next = pose.map(|_| m.pose(from, m.to, axis, now + frame_dt));
                                                let chrome = match &next {
                                                    _ if closing => 0.0,
                                                    Some(n) => chrome_shown(m.open, n.tau),
                                                    None => 1.0,
                                                };
                                                rides.push(Ride { node, to: m.to, next, closing, chrome, fit: !m.unified });
                                            } else if !kin {
                                                alpha = morph_alpha(at);
                                            }
                                            if !m.unified {
                                            moving |= !settled;
                                            let from = if kin { tucked(m.from, shape) } else { m.from };
                                            let (at, at_c) = if !kin && !settled {
                                                let shown = m.posed.filter(|&t| t >= m.t0).unwrap_or(now);
                                                let at = m.at(shown).0;
                                                (at, at.clamp(0.0, 1.0))
                                            } else {
                                                (at, at_c)
                                            };
                                            if !kin {
                                                let posed = now + frame_dt;
                                                m.posed = (!settled).then_some(posed);
                                                let next = (!settled).then(|| {
                                                    let a = m.at(posed).0;
                                                    Pose { shape: mix_shape(from, m.to, if closing { a.max(0.0) } else { a }), tau: (posed - m.t0).max(0.0) as f32 }
                                                });
                                                let chrome = match &next {
                                                    _ if closing => 0.0,
                                                    Some(n) => chrome_shown(m.open, n.tau),
                                                    None => 1.0,
                                                };
                                                rides.push(Ride { node, to: m.to, next, closing, chrome, fit: !m.unified });
                                            }
                                            let mut morphed = mix_shape(from, shape, if closing { at.max(0.0) } else { at });
                                            if closing && !kin && !settled {
                                                let (fc, tc) = (centre(from), centre(shape));
                                                let vert = (tc[1] - fc[1]).abs() >= (tc[0] - fc[0]).abs();
                                                let extent = if vert { shape.rect.h } else { shape.rect.w };
                                                let tuck = close_overshoot(extent) * 0.45 * smoothstep(0.28, 0.04, at_c);
                                                if vert {
                                                    morphed.rect.y += tuck * (fc[1] - tc[1]).signum();
                                                } else {
                                                    morphed.rect.x += tuck * (fc[0] - tc[0]).signum();
                                                }
                                            }
                                            lens = mix_lens(&m.from_lens.unwrap_or(lens), &lens, at_c);
                                            if !settled {
                                                let energy = (4.0 * at_c * (1.0 - at_c)).clamp(0.0, 1.0);
                                                lens.veil *= 1.0 - 0.22 * energy;
                                                lens.rim *= 1.0 + 0.28 * energy;
                                                lens.depth *= 1.0 + 0.22 * energy;
                                            }
                                            if !kin && !settled && m.from_lens.is_some() && at_c < 0.62 {
                                                let bridge_t = smoothstep(0.04, 0.62, at_c);
                                                shape = m.from;
                                                lens.second = Some(morphed);
                                                lens.union_k = 20.0 * (1.0 - bridge_t * 0.75);
                                                lens.morph = bridge_t;
                                            } else {
                                                shape = morphed;
                                            }
                                            }
                                        }
                                    }
                                } else if !reduced && let Some(mid) = p.matched.as_deref() {
                                    let cx = shape.rect.x + shape.rect.w * 0.5;
                                    let cy = shape.rect.y + shape.rect.h * 0.5;
                                    let tr = slides.entry(mid.to_owned()).or_insert(SlideTrack { cx, cy, t: now, stretch_x: 0.0, stretch_y: 0.0, seen: false });
                                    let dt = (now - tr.t).clamp(1e-4, 0.1) as f32;
                                    let vx = (cx - tr.cx) / dt;
                                    let vy = (cy - tr.cy) / dt;
                                    let target_sx = (vx.abs() * 0.008).min(5.5);
                                    let target_sy = (vy.abs() * 0.008).min(5.5);
                                    let blend = (1.0 - (-dt * 28.0).exp()).clamp(0.0, 1.0);
                                    tr.stretch_x += (target_sx - tr.stretch_x) * blend;
                                    tr.stretch_y += (target_sy - tr.stretch_y) * blend;
                                    tr.cx = cx;
                                    tr.cy = cy;
                                    tr.t = now;
                                    tr.seen = true;
                                    let speed_k = ((tr.stretch_x + tr.stretch_y) / 5.5).clamp(0.0, 1.0);
                                    if speed_k > 0.01 {
                                        let dx = tr.stretch_x - tr.stretch_y * 0.25;
                                        let dy = tr.stretch_y - tr.stretch_x * 0.25;
                                        shape.rect.x -= dx;
                                        shape.rect.w = (shape.rect.w + dx * 2.0).max(4.0);
                                        shape.rect.y -= dy;
                                        shape.rect.h = (shape.rect.h + dy * 2.0).max(4.0);
                                        lens.veil *= 1.0 - 0.35 * speed_k;
                                        lens.rim *= 1.0 + 0.35 * speed_k;
                                        lens.magnification += 0.05 * speed_k;
                                        moving = true;
                                    }
                                }
                                if is_interactive_glass(*interactive, p) && !closing
                                    && let Some(ps) = presses.get_mut(&node)
                                {
                                    ps.seen = true;
                                    let held = (is_down || replaying) && *active_press == Some(node);
                                    if held {
                                        if let Some((px, py)) = press_ptr {
                                            let r = shape.rect;
                                            let clamped_x = px.clamp(r.x - 16.0, r.x + r.w + 16.0);
                                            let clamped_y = py.clamp(r.y - 16.0, r.y + r.h + 16.0);
                                            ps.x += (clamped_x - ps.x) * 0.45;
                                            ps.y += (clamped_y - ps.y) * 0.45;
                                            let near = px >= r.x - 28.0 && px <= r.x + r.w + 28.0 && py >= r.y - 28.0 && py <= r.y + r.h + 28.0;
                                            ps.go_energy(if near { 1.0 } else { 0.35 }, now);
                                            ps.go_swell(if near { 1.0 } else { 0.25 }, now);
                                        }
                                    } else {
                                        ps.go_energy(0.0, now);
                                        ps.go_swell(0.0, now);
                                    }
                                    let (energy, _) = ps.energy(now);
                                    let (swell, _) = ps.swell(now);
                                    let energy_c = energy.clamp(0.0, 1.35);
                                    let active = !ps.idle(now);
                                    if active {
                                        press_moving = true;
                                    }
                                    if !reduced && swell.abs() > 0.002 {
                                        let sx = (shape.rect.w * 0.048).clamp(2.2, 5.2) * swell;
                                        let sy = (shape.rect.h * 0.056).clamp(1.6, 4.6) * swell;
                                        let cx = shape.rect.x + shape.rect.w * 0.5;
                                        let cy = shape.rect.y + shape.rect.h * 0.5;
                                        let lean_x = ((ps.x - cx) / (shape.rect.w * 0.5).max(1.0)).clamp(-1.0, 1.0) * 1.4 * swell;
                                        let lean_y = ((ps.y - cy) / (shape.rect.h * 0.5).max(1.0)).clamp(-1.0, 1.0) * 1.0 * swell;
                                        shape.rect.x -= sx - lean_x;
                                        shape.rect.y -= sy - lean_y;
                                        shape.rect.w = (shape.rect.w + sx * 2.0).max(4.0);
                                        shape.rect.h = (shape.rect.h + sy * 2.0).max(4.0);
                                        shape.radius = (shape.radius + sx.min(sy)).clamp(0.0, shape.rect.w.min(shape.rect.h) * 0.5);
                                    }
                                    if energy_c > 0.002 {
                                        lens.magnification += 0.03 * energy_c;
                                        lens.depth *= 1.0 + 0.16 * energy_c;
                                        let flash_energy = energy_c * GLASS_PRESS_FLASH;
                                        if flash_energy > 0.002 {
                                            lens.press = [ps.x, ps.y, flash_energy, (now - ps.start_t).max(0.0) as f32];
                                        }
                                    }
                                }
                                if plane_eligible && lens.second.is_none()
                                    && let Some(name) = plane.as_deref()
                                {
                                    let id = match plane_names.iter().position(|n| n == name) {
                                        Some(idx) => (idx + 1) as u32,
                                        None => {
                                            plane_names.push(name.to_owned());
                                            plane_names.len() as u32
                                        }
                                    };
                                    layer_plane = Some(id);
                                }
                                if let Some(g) = group {
                                    grouped.push((g.clone(), layers.len(), shape));
                                }
                                if lens.magnification >= 1.0 {
                                    let base_reach = if lens.shadow > 0.0 { GLASS_REACH } else { GLASS_REACH_SHADOWLESS };
                                    let frost_pt = effective_frost_pt(&lens, shape.rect.w, shape.rect.h);
                                    let mut r = Reach { bounds: [f32::MAX, f32::MAX, f32::MIN, f32::MIN], pt: base_reach + 3.5 * frost_pt, scale: k };
                                    r.cover(shape.rect, 0.0);
                                    if let Some(second) = lens.second {
                                        r.cover(second.rect, 0.0);
                                    }
                                    reach = Some(r);
                                }
                                Fx::lens(lens)
                            }
                            Effect::Fill(fill) => Fx::fill(*fill),
                        };
                        let mut l = fx.on(shape).at(t).seed(s.seed).reduced(reduced).opacity(s.opacity * alpha * i.fill[3].clamp(0.0, 1.0));
                        l.place = rune_fx::Place::Over;
                        if is_glass {
                            glass_layer_nodes.push((layers.len(), node));
                        }
                        if watch {
                            watched.push((layers.len(), node));
                        }
                        shown.push(OnScreen { instance: n as u32, layer: layers.len() });
                        reaches.push(reach);
                        planes.push(layer_plane);
                        layers.push(l);
                        #[cfg(not(any(target_os = "ios", target_os = "android")))]
                        let mut fx_slot = FxSlot::default().scale(k).clip(i.clip, i.fade).blend(s.blend).measure(watch);
                        #[cfg(any(target_os = "ios", target_os = "android"))]
                        let fx_slot = FxSlot::default().scale(k).clip(i.clip, i.fade).blend(s.blend).measure(watch);
                        #[cfg(not(any(target_os = "ios", target_os = "android")))]
                        if blur_reserve[0] > 0.0 && blur_reserve[1] > 0.0 {
                            fx_slot = fx_slot.blur_reserve(blur_reserve[0], blur_reserve[1]);
                        }
                        #[cfg(any(target_os = "ios", target_os = "android"))]
                        let _ = blur_reserve;
                        slots.push(fx_slot);
                    }
                    CONTENT_LENS => {
                        let Some(&(shape, bulge)) = lensing.get(&node) else { continue };
                        let mut l = Fx::lens(content_lens(bulge)).on(shape).at(t).reduced(reduced);
                        l.place = rune_fx::Place::Over;
                        shown.push(OnScreen { instance: n as u32, layer: layers.len() });
                        reaches.push(None);
                        planes.push(None);
                        layers.push(l);
                        slots.push(FxSlot::default().scale(k).clip(i.clip, i.fade));
                    }
                    LIGHT => {
                        let Some(spec) = p.light.as_deref() else { continue };
                        lights.push(Lighting { instance: n as u32, node, rect: i.rect, radii: i.radii, scale: k, spec: spec.clone(), prims: Vec::new() });
                    }
                    OCCLUDER => {
                        let Some(l) = &p.lit else { continue };
                        let mut prim = Prim::from_rune(i.rect, i.radii.map(f32::abs));
                        if let Some([b, top]) = l.floating {
                            prim = prim.floating(b * k, top * k);
                        } else if let Some(h) = l.raised {
                            prim = prim.raised(h * k);
                        }
                        if let Some([bw, bh]) = l.bevel {
                            prim = prim.bevel(bw * k, bh * k);
                        }
                        if let Some([g, rough]) = l.gloss {
                            prim = prim.gloss(g, rough);
                        }
                        if let Some(c) = l.emissive {
                            prim = prim.emissive([c.0.r * c.0.a, c.0.g * c.0.a, c.0.b * c.0.a]);
                        }
                        if l.unlit {
                            prim = prim.unlit();
                        }
                        occluders.push((node, prim));
                    }
                    _ => {}
                }
            }
            for l in &mut lights {
                l.prims = occluders.iter().filter(|(n, _)| *n != l.node && inside(&eng.tree, *n, l.node)).map(|(_, p)| *p).collect();
            }
            if !watched.is_empty() {
                crate::backdrop::forget(|n| eng.tree.get(n).is_some());
            }
            move_content(f.rt, eng, window, &rides);
        });
        self.was_down = is_down;
        self.press_count = Some(press.map_or(0, |p| p.count));
        if !replaying {
            self.replay_until = None;
        }
        morphs.retain(|_, m| std::mem::take(&mut m.seen));
        slides.retain(|_, s| std::mem::take(&mut s.seen));
        presses.retain(|_, p| std::mem::take(&mut p.seen) && !p.idle(now));
        WHOLE.with(|w| w.borrow_mut().retain(|n, _| morphs.contains_key(n)));
        if !closed.is_empty() {
            CLOSED.with(|c| c.borrow_mut().extend(closed));
            moving = true;
        }
        if !absorbed_glass_nodes.is_empty() {
            for &(layer_idx, node) in &glass_layer_nodes {
                if absorbed_glass_nodes.contains(&node) {
                    layers[layer_idx].opacity = 0.0;
                }
            }
        }
        for (menu, trigger) in handed {
            let at = |n: u32| glass_layer_nodes.iter().find(|g| g.1 == n).map(|g| g.0);
            if let (Some(mi), Some(ti)) = (at(menu), at(trigger)) {
                layers[ti] = layers[mi].clone();
                reaches[ti] = reaches[mi];
                planes[ti] = planes[mi];
                layers[mi].opacity = 0.0;
            }
        }
        let want_settled: HashSet<u32> = rides.iter().filter(|r| !r.closing && r.next.is_none()).map(|r| r.node).collect();
        SETTLED.with(|l| {
            let mut l = l.borrow_mut();
            let l = l.entry(window).or_default();
            if *l != want_settled {
                LENS_SYNC.with(|s| s.borrow_mut().extend(l.symmetric_difference(&want_settled).copied()));
                *l = want_settled;
                moving = true;
            }
        });
        let want_lensed: HashSet<u32> = lensing.keys().copied().collect();
        LENSED.with(|l| {
            let mut l = l.borrow_mut();
            let l = l.entry(window).or_default();
            if *l != want_lensed {
                LENS_SYNC.with(|s| s.borrow_mut().extend(l.symmetric_difference(&want_lensed).copied()));
                *l = want_lensed;
                moving = true;
            }
        });
        let differs = crate::engine::read(|eng| {
            let win = window.or(eng.main_node)?;
            let hidden_here = eng.tree.morph_absorbed.iter().filter(|&&t| eng.tree.window_of(t) == Some(win)).count();
            let same = hidden_here == want_hidden_triggers.len() && want_hidden_triggers.iter().all(|t| eng.tree.morph_absorbed.contains(t));
            (!same).then_some(win)
        });
        if let Some(win) = differs {
            TRIGGER_SYNC.with(|sync| sync.borrow_mut().insert(win, want_hidden_triggers));
            moving = true;
        }
        grouped.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
        let node_at = |l: usize| glass_layer_nodes.iter().find(|g| g.0 == l).map(|g| g.1);
        for run in grouped.chunk_by(|a, b| a.0 == b.0) {
            let active: Vec<(usize, Shape)> = run.iter().filter(|m| layers[m.1].opacity > 0.0).map(|m| (m.1, m.2)).collect();
            if active.len() < 2 {
                continue;
            }
            let mut visited = vec![false; active.len()];
            for seed in 0..active.len() {
                if visited[seed] {
                    continue;
                }
                let mut stack = vec![seed];
                let mut comp: Vec<(usize, Shape)> = Vec::new();
                visited[seed] = true;
                while let Some(i) = stack.pop() {
                    comp.push(active[i]);
                    let (li, si) = active[i];
                    let ki = union_k_of(li, &layers);
                    for j in 0..active.len() {
                        if visited[j] {
                            continue;
                        }
                        let (lj, sj) = active[j];
                        let k = ki.max(union_k_of(lj, &layers));
                        if k > 0.0 && rect_gap(si.rect, sj.rect) < k + 1.0 {
                            visited[j] = true;
                            stack.push(j);
                        }
                    }
                }
                if comp.len() < 2 {
                    continue;
                }
                comp.sort_by_key(|m| m.0);
                let lead = comp[0].0;
                let grown_from = |l: usize| {
                    let Some(n) = node_at(l) else { return false };
                    comp.iter().any(|o| o.0 != l && node_at(o.0).and_then(|on| morphs.get(&on)).is_some_and(|m| m.trigger_node == Some(n)))
                };
                let body = comp.iter().map(|m| m.0).find(|&l| l != lead && grown_from(l));
                if let Some(body) = body {
                    layers.swap(lead, body);
                    slots.swap(lead, body);
                    reaches.swap(lead, body);
                    planes.swap(lead, body);
                    for w in watched.iter_mut() {
                        w.0 = if w.0 == lead { body } else if w.0 == body { lead } else { w.0 };
                    }
                    let (a, b) = (comp.iter().position(|m| m.0 == lead), comp.iter().position(|m| m.0 == body));
                    if let (Some(a), Some(b)) = (a, b) {
                        let (sa, sb) = (comp[a].1, comp[b].1);
                        comp[a].1 = sb;
                        comp[b].1 = sa;
                    }
                }
                let mut union = GlassUnion::EMPTY;
                for &(l, shape) in &comp {
                    if l != lead {
                        union.push(shape);
                        layers[l].opacity = 0.0;
                        if let Some(r) = reaches[lead].as_mut() {
                            r.cover(shape.rect, UNION_BRIDGE);
                        }
                    }
                }
                if !union.is_empty() {
                    slots[lead] = slots[lead].union(union);
                    planes[lead] = None;
                }
            }
        }
        let layer_animating = layers.iter().any(FxLayer::is_animating);
        self.animating = moving || press_moving || layer_animating;
        let key = f.device_key();
        if self.gpu.as_ref().is_none_or(|g| g.key != key || g.format != f.format) {
            self.gpu = None;
            let draws_fx = !layers.is_empty() || !lights.is_empty() || (self.window.is_none() && (crate::swapfx::active() || crate::swapfx::warm_wanted()));
            if self.ahead_for.is_some_and(|a| a != (key, f.format)) {
                self.warming = None;
                self.ahead_for = None;
            }
            let wait = draws_fx && cfg!(any(target_os = "ios", target_os = "android"));
            let Ok(warmed) = self.take_warmed(device, f.format, wait) else {
                if draws_fx { f.request_redraw(); }
                let clear = f.rt.clear_color();
                f.prepare_ui();
                f.ui.draw_with_backdrop(f.encoder, f.target, clear, &mut |_, _| {});
                return;
            };
            let mut fx = warmed.unwrap_or_else(|| FxRenderer::new(device, f.format, FxOptions { dither: true }));
            fx.add_format(device, rune_gpu::TextureFormat::Rgba16Float);
            let clear = device
                .create_texture(&rune_gpu::TextureDescriptor {
                    label: Some("fx clear"),
                    size: rune_gpu::Extent3d { width: 1, height: 1, depth_or_array_layers: 1 },
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: rune_gpu::TextureDimension::D2,
                    format: rune_gpu::TextureFormat::Rgba16Float,
                    usage: rune_gpu::TextureUsages::TEXTURE_BINDING | rune_gpu::TextureUsages::COPY_DST,
                    view_formats: &[],
                })
                .create_view(&Default::default());
            #[cfg(all(feature = "hermes", not(any(target_os = "ios", target_os = "android"))))]
            if let Some(handle) = f.gpu_handle() { crate::gl_compositor::remember(&handle); }
            self.gpu = Some(Gpu {
                #[cfg(all(feature = "hermes", not(any(target_os = "ios", target_os = "android"))))]
                pages: Default::default(),
                key, device: device.clone(), format: f.format, fx, lights: HashMap::new(), blit: None, clear
            });
        }
        let Some(gpu) = self.gpu.as_mut() else { return };
        gpu.fx.set_srgb_blend(f.srgb_blend());
        gpu.fx.set_fade_stops(f.fade_stops());
        gpu.fx.prepare_with_encoder(device, queue, f.encoder, &FxFrame { viewport: [size.0, size.1], scale: 1.0, layers: &layers, backdrop: None, sources: &[] }, &slots);
        for lit in gpu.lights.values_mut() {
            lit.seen = false;
        }
        let swapping = self.window.is_none() && crate::swapfx::active();
        if swapping {
            self.swap.prepare(f);
        } else {
            self.swap.settle();
        }
        if self.window.is_none() && crate::swapfx::warm_wanted() {
            self.swap.warm(f);
        }
        #[cfg(any(target_os = "ios", target_os = "android"))]
        let swap_busy = self.window.is_none() && (self.swap.animating() || crate::swapfx::warm_wanted());
        let swap_at = if swapping {
            f.rt.instances.iter().rposition(|i| i.params[1] == KIND_EFFECT && effect_mark(i) == crate::swapfx::MARK).map(|k| k as u32)
        } else {
            None
        };
        let swap_word = self.swap.word();
        let swap_vouch = match (swapping, swap_at) {
            (false, _) => Some(false),
            (true, Some(_)) => swap_word.vouch,
            (true, None) => None,
        };
        let swap = &mut self.swap;
        let clear = f.rt.clear_color();
        let join = |a: [f32; 4], b: Option<[f32; 4]>| b.map_or(a, |b| [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])]);
        crate::windows::backdrop_reads(
            f.ui,
            shown
                .iter()
                .filter_map(|o| match (layers[o.layer].opacity > 0.0, &reaches[o.layer]) {
                    (false, _) => Some((o.instance, None)),
                    (true, Some(r)) => Some((o.instance, Some(join(r.px(), gpu.fx.staging_reads(o.layer))))),
                    (true, None) => {
                        let i = f.rt.instances.get(o.instance as usize)?;
                        let fx = gpu.fx.staging_reads(o.layer)?;
                        let reach = i.params[0] - 2.0;
                        (reach >= 0.0).then(|| (o.instance, Some(join([i.rect[0] - reach, i.rect[1] - reach, i.rect[0] + i.rect[2] + reach, i.rect[1] + i.rect[3] + reach], Some(fx)))))
                    }
                })
                .chain(swap_at.zip(swap_word.read)),
        );
        f.ui.set_effect_paints(swap_at.zip(swap_word.paint));
        f.ui.set_backdrop_cohorts(
            shown.iter().filter(|o| layers[o.layer].opacity > 0.0).filter_map(|o| planes[o.layer].map(|id| (o.instance, id))),
        );
        {
            let mut rim: Vec<[f32; 4]> = Vec::new();
            let mut sharp: Vec<(u32, [f32; 4])> = Vec::new();
            for o in shown.iter().filter(|o| layers[o.layer].opacity > 0.0) {
                rim.clear();
                if gpu.fx.sharp_reads(o.layer, &mut rim) {
                    sharp.extend(rim.iter().map(|r| (o.instance, *r)));
                }
            }
            f.ui.set_backdrop_sharp(sharp);
        }
        {
            let mut looks: HashMap<SlotKey, Look> = HashMap::with_capacity(shown.len());
            let mut painted: HashMap<SlotKey, (usize, [f32; 4])> = HashMap::with_capacity(shown.len());
            let mut changed: Vec<u32> = Vec::new();
            #[cfg(all(feature = "hermes", not(any(target_os = "ios", target_os = "android"))))]
            gpu.pages.prepare(f, &mut changed);
            let mut reach: Vec<(u32, [f32; 4])> = Vec::new();
            let mut offered: Vec<u32> = Vec::new();
            let mut order: Vec<SlotKey> = Vec::with_capacity(shown.len());
            let mut unbounded = false;
            for o in &shown {
                let Some(i) = f.rt.instances.get(o.instance as usize) else { continue };
                let key = (effect_mark(i), i.uv[0].to_bits(), i.uv[1].to_bits());
                let below_same = self.order.get(order.len()) == Some(&key) && self.order[..order.len()] == order[..];
                order.push(key);
                let mut layer = layers[o.layer].clone();
                if !layer.is_animating() {
                    layer.time = 0.0;
                }
                let extent = paint_extent(&layer, reaches[o.layer].as_ref(), i);
                let last = self.painted.get(&key).copied();
                let look: Look = (layer, slots[o.layer], reaches[o.layer].as_ref().map(Reach::px), gpu.fx.blur_place(o.layer));
                let outside = past_quad(&layers[o.layer], i);
                if outside.is_some_and(|quad_shows| !quad_shows) {
                    unbounded = true;
                }
                if self.looks.get(&key) != Some(&look) {
                    changed.push(o.instance);
                    reach.push((o.instance, extent));
                    if let Some((_, was)) = last {
                        reach.push((if below_same { o.instance } else { 0 }, was));
                    }
                } else if outside.is_some() {
                    reach.push((o.instance, extent));
                }
                if gpu.fx.holds(o.layer) && last.is_some_and(|(at, _)| at == o.layer) {
                    offered.push(o.instance);
                }
                looks.insert(key, look);
                painted.insert(key, (o.layer, extent));
            }
            for (key, (_, was)) in &self.painted {
                if !painted.contains_key(key) {
                    reach.push((0, *was));
                }
            }
            let frosted = |looks: &HashMap<SlotKey, Look>, k: &SlotKey| looks.get(k).is_some_and(|l| l.3.is_some());
            let repacked = looks.len() != self.looks.len()
                || looks.keys().chain(self.looks.keys()).any(|k| !looks.contains_key(k) || !self.looks.contains_key(k) || frosted(&looks, k) != frosted(&self.looks, k));
            self.looks = looks;
            self.painted = painted;
            self.order = order;
            #[cfg(any(target_os = "ios", target_os = "android"))]
            let exact = !moving && !layer_animating && !swapping && !swap_busy && lights.is_empty() && !repacked;
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            let exact = swap_vouch.is_some() && lights.is_empty() && !unbounded && !repacked;
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            if let (Some(true), Some(at)) = (swap_vouch, swap_at) {
                changed.push(at);
            }
            if exact {
                #[cfg(any(target_os = "ios", target_os = "android"))]
                {
                    let _ = (reach, unbounded);
                    f.ui.set_effect_damage(changed);
                }
                #[cfg(not(any(target_os = "ios", target_os = "android")))]
                f.ui.set_effect_damage_within(changed, reach);
                f.ui.set_effect_held(offered);
            }
        }
        f.prepare_ui();
        #[cfg(any(target_os = "ios", target_os = "android"))]
        {
            let ls = f.ui.layer_stats();
            crate::trace::render(crate::trace::Render {
                effects: shown.len() as u32,
                effect_layers: layers.len() as u32,
                instances: f.rt.instances.len() as u32,
                layer_targets: ls.targets as u32,
                layer_passes: ls.extra_passes as u32,
                layer_mb: (ls.bytes >> 20) as u32,
                fx_animating: self.animating,
                areas: if crate::trace::on() { crate::trace::areas(&f.rt.instances, size) } else { [0.0; crate::trace::AREAS] },
            });
        }
        #[cfg(all(feature = "hermes", not(any(target_os = "ios", target_os = "android"))))]
        let pages = &mut gpu.pages;
        let Gpu { fx, lights: lits, blit, clear: clear_tex, .. } = gpu;
        f.ui.draw_with_backdrop(f.encoder, f.target, clear, &mut |phase, s: &EffectSite<'_>| {
                        let phase = match phase {
                EffectPhase::BackdropsDone(enc) => {
                    fx.blur_staged(enc);
                    return;
                }
                other => other,
            };
            #[cfg(all(feature = "hermes", not(any(target_os = "ios", target_os = "android"))))]
            if s.data[1] == crate::gl_compositor::ROLE {
                if let EffectPhase::Draw(pass) = phase { pages.draw(device,queue,pass,s); }
                return;
            }
            if s.mark == crate::swapfx::MARK {
                if swapping {
                    swap.hook(device, phase, s);
                }
                return;
            }
            if let Ok(idx) = shown.binary_search_by_key(&s.index, |o| o.instance) {
                let on = &shown[idx];
                match phase {
                    EffectPhase::Backdrop(enc) => {
                        if let Some(bd) = s.backdrop {
                            fx.stage_blur(device, queue, enc, bd, s.frame, on.layer);
                        }
                    }
                    EffectPhase::Draw(pass) => {
                        if s.held
                            && let Some(bd) = s.backdrop
                        {
                            fx.set_layer_backdrop(device, bd, on.layer);
                        }
                        fx.draw_layer_in(pass, s.format, s.origin, on.layer)
                    }
                    EffectPhase::BackdropsDone(_) => {}
                }
                return;
            }
            let Some(l) = lights.iter().find(|l| l.instance == s.index) else { return };
            match phase {
                EffectPhase::Backdrop(enc) => {
                    let Some(bd) = s.backdrop else { return };
                    let want = (s.size[0].max(1), s.size[1].max(1));
                    let lit = lits.entry(l.node).or_insert_with(|| Lit::new(device, queue, want));
                    if lit.size != want {
                        *lit = Lit::new(device, queue, want);
                    }
                    lit.seen = true;
                    let o = s.origin;
                    let prims: Vec<Prim> = l.prims.iter().map(|p| shifted(*p, o)).collect();
                    let lights: Vec<Light> = l.spec.lights.iter().take(rune_light::MAX_LIGHTS).map(|q| light(q, l.rect, l.scale, o)).collect();
                    let scene = Scene { prims: &prims, lights: &lights, settings: settings(&l.spec, t), emission: None };
                    lit.drew = lit.renderer.render(device, queue, enc, &scene, bd, clear_tex, &lit.view);
                    let rect = [l.rect[0] - o[0], l.rect[1] - o[1], l.rect[2], l.rect[3]];
                    let blit = blit.get_or_insert_with(|| Blit::new(device));
                    blit.write(queue, &lit.uniform, rect, l.radii, want);
                    if lit.bind.is_none() {
                        lit.bind = Some(blit.bind(device, &lit.uniform, &lit.view));
                    }
                }
                EffectPhase::Draw(pass) => {
                    let Some(lit) = lits.get(&l.node).filter(|x| x.drew) else { return };
                    if let (Some(bind), Some(blit)) = (&lit.bind, blit.as_ref()) {
                        blit.draw(device, pass, s.format, bind);
                    }
                }
                EffectPhase::BackdropsDone(_) => {}
            }
        });
        gpu.fx.end_frame();
        gpu.lights.retain(|_, l| l.seen);
        crate::metrics::Metrics::runtime_compiles(device);
        if !watched.is_empty() {
            let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let landed = done.clone();
            let asked = gpu.fx.read_backdrop_stats(device, f.encoder, move |stats| {
                crate::backdrop::report(stats.into_iter().filter_map(|(layer, s)| watched.iter().find(|w| w.0 == layer).map(|w| (w.1, s))));
                landed.store(true, std::sync::atomic::Ordering::Release);
            });
            if asked {
                crate::backdrop::await_readback(device, done);
            }
        }
    }
}

fn inside(tree: &crate::tree::Tree, mut n: u32, ancestor: u32) -> bool {
    for _ in 0..4096 {
        let Some(node) = tree.get(n) else { return false };
        if node.parent == ancestor {
            return true;
        }
        if node.parent == 0 {
            return false;
        }
        n = node.parent;
    }
    false
}

fn shifted(mut p: Prim, o: [f32; 2]) -> Prim {
    p.rect[0] -= o[0];
    p.rect[1] -= o[1];
    p
}

fn light(q: &LightP, rect: [f32; 4], k: f32, o: [f32; 2]) -> Light {
    let mut l = Light::point(rect[0] - o[0] + q.x * k, rect[1] - o[1] + q.y * k, q.z.unwrap_or(80.0) * k);
    if let Some(c) = q.color {
        l = l.color([c.0.r, c.0.g, c.0.b]);
    }
    if let Some(i) = q.intensity {
        l = l.intensity(i);
    }
    if let Some(r) = q.radius {
        l = l.radius(r * k);
    }
    l = l.range(q.range.unwrap_or(600.0) * k);
    if let Some(b) = q.bulb {
        l = l.bulb(b);
    }
    if let Some(s) = q.specular {
        l = l.specular(s);
    }
    if let Some(s) = q.softness {
        l = l.softness(s);
    }
    if let Some(s) = q.shafts {
        l = l.shafts(s);
    }
    if let Some(s) = &q.spot {
        l = l.spot(s.axis, s.angle);
    }
    l
}

fn settings(s: &LightSpec, t: f32) -> Settings {
    let d = Settings::default();
    Settings {
        ambient: match s.ambient {
            Some(AmbientP::Grey(g)) => [g, g, g],
            Some(AmbientP::Rgb(c)) => c,
            None => d.ambient,
        },
        exposure: s.exposure.unwrap_or(d.exposure),
        contact_ao: s.contact_ao.unwrap_or(d.contact_ao),
        rim: s.rim.unwrap_or(d.rim),
        background_gloss: s.background_gloss.unwrap_or(d.background_gloss),
        background_roughness: s.background_roughness.unwrap_or(d.background_roughness),
        albedo_floor: s.albedo_floor.unwrap_or(d.albedo_floor),
        shafts_over: s.shafts_over.unwrap_or(d.shafts_over),
        time: t,
        ..d
    }
}

impl Lit {
    fn new(device: &rune_gpu::Device, queue: &rune_gpu::Queue, size: (u32, u32)) -> Lit {
        let out = device.create_texture(&rune_gpu::TextureDescriptor {
            label: Some("light out"),
            size: rune_gpu::Extent3d { width: size.0, height: size.1, depth_or_array_layers: 1 },
            mip_level_count: 1,
            sample_count: 1,
            dimension: rune_gpu::TextureDimension::D2,
            format: rune_gpu::TextureFormat::Rgba16Float,
            usage: rune_gpu::TextureUsages::RENDER_ATTACHMENT | rune_gpu::TextureUsages::TEXTURE_BINDING,
            view_formats: &[],
        });
        let uniform = device.create_buffer(&rune_gpu::BufferDescriptor {
            label: Some("light blit"),
            size: 64,
            usage: rune_gpu::BufferUsages::UNIFORM | rune_gpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        Lit {
            renderer: LightRenderer::new(device, queue, size.0, size.1, rune_gpu::TextureFormat::Rgba16Float),
            size,
            view: out.create_view(&Default::default()),
            uniform,
            bind: None,
            drew: false,
            seen: true,
        }
    }
}

const BLIT_WGSL: &str = r#"
struct U { rect: vec4f, radii: vec4f, size: vec4f, pad: vec4f }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var lit: texture_2d<f32>;
struct V { @builtin(position) pos: vec4f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
    let c = array(vec2f(0., 0.), vec2f(1., 0.), vec2f(0., 1.), vec2f(1., 0.), vec2f(1., 1.), vec2f(0., 1.));
    let p = u.rect.xy + c[i] * u.rect.zw;
    var v: V;
    v.pos = vec4f(p.x / u.size.x * 2. - 1., 1. - p.y / u.size.y * 2., 0., 1.);
    return v;
}
fn sd(p: vec2f, half: vec2f, r: f32) -> f32 {
    let q = abs(p) - half + vec2f(r);
    return length(max(q, vec2f(0.))) + min(max(q.x, q.y), 0.) - r;
}
@fragment fn fs(v: V) -> @location(0) vec4f {
    let px = v.pos.xy;
    let c = u.rect.xy + u.rect.zw * 0.5;
    let d = px - c;
    var r = u.radii.x;
    if (d.x > 0. && d.y < 0.) { r = u.radii.y; }
    if (d.x > 0. && d.y > 0.) { r = u.radii.z; }
    if (d.x < 0. && d.y > 0.) { r = u.radii.w; }
    let a = clamp(0.5 - sd(d, u.rect.zw * 0.5, min(r, min(u.rect.z, u.rect.w) * 0.5)), 0., 1.);
    let col = textureLoad(lit, vec2i(px), 0).rgb;
    return vec4f(col * a, a);
}
"#;

struct Blit {
    module: rune_gpu::ShaderModule,
    layout: rune_gpu::BindGroupLayout,
    pipes: std::cell::RefCell<HashMap<rune_gpu::TextureFormat, rune_gpu::RenderPipeline>>,
}

impl Blit {
    fn new(device: &rune_gpu::Device) -> Blit {
        let module = device.create_shader_module(rune_gpu::ShaderModuleDescriptor { label: Some("light blit"), source: rune_gpu::ShaderSource::Wgsl(BLIT_WGSL.into()) });
        let layout = device.create_bind_group_layout(&rune_gpu::BindGroupLayoutDescriptor {
            label: Some("light blit"),
            entries: &[
                rune_gpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: rune_gpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: rune_gpu::BindingType::Buffer { ty: rune_gpu::BufferBindingType::Uniform, has_dynamic_offset: false, min_binding_size: None },
                    count: None,
                },
                rune_gpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: rune_gpu::ShaderStages::FRAGMENT,
                    ty: rune_gpu::BindingType::Texture { sample_type: rune_gpu::TextureSampleType::Float { filterable: false }, view_dimension: rune_gpu::TextureViewDimension::D2, multisampled: false },
                    count: None,
                },
            ],
        });
        Blit { module, layout, pipes: Default::default() }
    }

    fn bind(&self, device: &rune_gpu::Device, uniform: &rune_gpu::Buffer, view: &rune_gpu::TextureView) -> rune_gpu::BindGroup {
        device.create_bind_group(&rune_gpu::BindGroupDescriptor {
            label: Some("light blit"),
            layout: &self.layout,
            entries: &[rune_gpu::BindGroupEntry { binding: 0, resource: uniform.as_entire_binding() }, rune_gpu::BindGroupEntry { binding: 1, resource: rune_gpu::BindingResource::TextureView(view) }],
        })
    }

    fn write(&self, queue: &rune_gpu::Queue, uniform: &rune_gpu::Buffer, rect: [f32; 4], radii: [f32; 4], size: (u32, u32)) {
        let v: [f32; 16] = [
            rect[0], rect[1], rect[2], rect[3],
            radii[0].abs(), radii[1].abs(), radii[2].abs(), radii[3].abs(),
            size.0 as f32, size.1 as f32, 0.0, 0.0,
            0.0, 0.0, 0.0, 0.0,
        ];
        let mut bytes = [0u8; 64];
        for (i, x) in v.iter().enumerate() {
            bytes[i * 4..i * 4 + 4].copy_from_slice(&x.to_le_bytes());
        }
        queue.write_buffer(uniform, 0, &bytes);
    }

    fn draw(&self, device: &rune_gpu::Device, pass: &mut rune_gpu::RenderPass<'_>, format: rune_gpu::TextureFormat, bind: &rune_gpu::BindGroup) {
        let mut pipes = self.pipes.borrow_mut();
        let pipe = pipes.entry(format).or_insert_with(|| {
            let layout = device.create_pipeline_layout(&rune_gpu::PipelineLayoutDescriptor { label: Some("light blit"), bind_group_layouts: &[Some(&self.layout)], immediate_size: 0 });
            device.create_render_pipeline(&rune_gpu::RenderPipelineDescriptor {
                label: Some("light blit"),
                layout: Some(&layout),
                vertex: rune_gpu::VertexState { module: &self.module, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
                fragment: Some(rune_gpu::FragmentState {
                    module: &self.module,
                    entry_point: Some("fs"),
                    compilation_options: Default::default(),
                    targets: &[Some(rune_gpu::ColorTargetState { format, blend: Some(rune_gpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING), write_mask: rune_gpu::ColorWrites::ALL })],
                }),
                primitive: Default::default(),
                depth_stencil: None,
                multisample: Default::default(),
                multiview_mask: None,
                cache: None,
            })
        });
        pass.set_pipeline(pipe);
        pass.set_bind_group(0, bind, &[]);
        pass.draw(0..6, 0..1);
    }
}
