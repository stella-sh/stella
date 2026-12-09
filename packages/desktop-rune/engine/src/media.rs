use std::hash::{Hash, Hasher};
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use rune::{El, Icon, ImageCache, LoopSpec, Player, SurfaceFit, el};

use crate::engine::Engine;
use crate::props::Props;

thread_local! {
    static CACHE: RefCell<Option<ImageCache>> = const { RefCell::new(None) };
    static IMAGES: RefCell<ImageStore> = RefCell::new(ImageStore::default());
    static ICONS: RefCell<HashMap<(String, u64), &'static Icon>> = RefCell::new(HashMap::new());
    static PLAYERS: RefCell<HashMap<u32, (String, Player)>> = RefCell::new(HashMap::new());
    static PARKED: RefCell<Vec<Parked>> = const { RefCell::new(Vec::new()) };
    static RASTERS: RefCell<HashMap<u32, (u64, rune::Pixels)>> = RefCell::new(HashMap::new());
    static SHAPES: RefCell<HashMap<u32, rune::LiveShape>> = RefCell::new(HashMap::new());
    static LAST_PATHS_HASH: RefCell<HashMap<u32, u64>> = RefCell::new(HashMap::new());
    static DIRECT_SHAPES: RefCell<HashMap<u32, u64>> = RefCell::new(HashMap::new());
    static SIZING: RefCell<HashMap<u32, Vec<rune::image::Image>>> = RefCell::new(HashMap::new());
    static SHOWN: RefCell<HashMap<u32, rune::image::Image>> = RefCell::new(HashMap::new());
    static DRAWN: RefCell<HashMap<u32, (f32, f32)>> = RefCell::new(HashMap::new());
    static THUMB_EDGES: RefCell<HashMap<u32, u32>> = RefCell::new(HashMap::new());
    static RESIZED: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

const MAX_IMAGES: usize = 64;
const EVICT_IMAGES: usize = 16;
const MAX_IMAGE_BYTES: u64 = 192 << 20;
const PARK_FOR: std::time::Duration = std::time::Duration::from_secs(3);

#[derive(Default)]
struct ImageStore {
    decoded: Arc<AtomicBool>,
    tick: u64,
    map: HashMap<String, (u64, rune::image::Image)>,
}

impl ImageStore {
    fn get(&mut self, key: &str) -> Option<rune::image::Image> {
        let entry = self.map.get_mut(key)?;
        self.tick = self.tick.wrapping_add(1);
        entry.0 = self.tick;
        Some(entry.1.clone())
    }

    fn insert(&mut self, key: String, img: rune::image::Image) {
        if !self.map.contains_key(&key) && self.map.len() >= MAX_IMAGES {
            let drop_n = (self.map.len() - (MAX_IMAGES - EVICT_IMAGES)).max(1);
            let mut order: Vec<(u64, String)> = self.map.iter().map(|(k, (t, _))| (*t, k.clone())).collect();
            order.sort_unstable_by_key(|(t, _)| *t);
            for (_, k) in order.into_iter().take(drop_n) {
                self.map.remove(&k);
            }
        }
        self.tick = self.tick.wrapping_add(1);
        self.map.insert(key.clone(), (self.tick, img));
        self.bound_bytes(Some(&key));
    }

    fn bound_bytes(&mut self, keep: Option<&str>) {
        let mut total: u64 = self.map.values().map(|(_, img)| decoded_bytes(img)).sum();
        if total <= MAX_IMAGE_BYTES {
            return;
        }
        let mut order: Vec<_> = self.map.iter().filter_map(|(key, (tick, img))| {
            let bytes = decoded_bytes(img);
            (bytes > 0 && Some(key.as_str()) != keep).then(|| (*tick, key.clone(), bytes))
        }).collect();
        order.sort_unstable_by_key(|(t, _, _)| *t);
        for (_, k, bytes) in order {
            if total <= MAX_IMAGE_BYTES {
                break;
            }
            self.map.remove(&k);
            total -= bytes;
        }
    }

    fn forget_blob(&mut self, id: u32) -> bool {
        let exact = format!("blob:{id}");
        let svg_prefix = format!("blob:{id}\0");
        let sized_prefix = format!("blob:{id}\u{1}");
        let before = self.map.len();
        self.map.retain(|k, _| k != &exact && !k.starts_with(&svg_prefix) && !k.starts_with(&sized_prefix));
        self.map.len() != before
    }
}

fn decoded_bytes(img: &rune::image::Image) -> u64 {
    img.size().map_or(0, |[w, h]| u64::from(w) * u64::from(h) * 16 / 3)
}

struct Parked {
    src: String,
    playing: bool,
    at: std::time::Instant,
    player: Player,
}

fn reclaim(src: &str, audio: bool) -> Option<Player> {
    PARKED.with(|p| {
        let mut p = p.borrow_mut();
        p.retain(|e| e.at.elapsed() < PARK_FOR);
        let i = p.iter().position(|e| e.src == src && e.player.is_audio() == audio)?;
        let e = p.remove(i);
        if e.playing {
            e.player.play();
        }
        Some(e.player)
    })
}

pub fn init(waker: rune::Waker) {
    let decoded = IMAGES.with(|images| images.borrow().decoded.clone());
    CACHE.with(|c| *c.borrow_mut() = Some(ImageCache::new(Arc::new(move || {
        decoded.store(true, Ordering::Release);
        waker();
    }))));
}

fn fit(p: &Props) -> SurfaceFit {
    match p.fit.as_deref() {
        Some("contain") => SurfaceFit::Fit,
        _ => SurfaceFit::Fill,
    }
}

const DECODE_SCALE: f32 = if cfg!(any(target_os = "ios", target_os = "android")) { 3.0 } else { 2.0 };

fn blob_image_id(blob_id: u32, bucket: f32) -> rune::image::ImageId {
    let mut id = [0u8; 32];
    id[..16].copy_from_slice(b"stella-blob-key\0");
    id[16..20].copy_from_slice(&blob_id.to_le_bytes());
    id[20..24].copy_from_slice(&bucket.to_bits().to_le_bytes());
    id
}

pub fn load(eng: &Engine, src: &str, size: f32) -> Option<rune::image::Image> {
    let size = size.max(16.0);
    let bucket = (size / 32.0).ceil() * 32.0;
    let key = format!("{src}\u{1}{bucket}");
    if let Some(img) = IMAGES.with(|m| m.borrow_mut().get(&key)) {
        return Some(img);
    }
    let img = CACHE.with(|c| {
        let c = c.borrow();
        let cache = c.as_ref()?;
        if let Some(id_str) = src.strip_prefix("blob:") {
            let blob_id: u32 = id_str.parse().ok()?;
            let bytes: Arc<[u8]> = eng.blobs.get(&blob_id)?.clone();
            if static_photo(&bytes) {
                let scale = DECODE_SCALE.min((2048.0 / bucket).max(1.0));
                return Some(cache.load_scaled(bytes, bucket, scale));
            }
            return Some(cache.load_keyed(blob_image_id(blob_id, bucket), bytes));
        }
        let path = src.strip_prefix("file://").unwrap_or(src);
        Some(cache.file(path, bucket, DECODE_SCALE.min((2048.0 / bucket).max(1.0))))
    })?;
    IMAGES.with(|m| m.borrow_mut().insert(key, img.clone()));
    Some(img)
}

/// PNG animation's acTL chunk, when present, is before the first IDAT. Do not send
/// animated images through the still-image thumbnail decoder.
fn static_photo(bytes: &[u8]) -> bool {
    if bytes.starts_with(b"\xff\xd8\xff") {
        return true;
    }
    let Some(mut chunks) = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n") else { return false };
    while let Some(header) = chunks.get(..8) {
        match &header[4..] {
            b"IDAT" => return true,
            b"acTL" => return false,
            _ => {}
        }
        let len = u32::from_be_bytes(header[..4].try_into().unwrap()) as usize;
        let Some(rest) = len.checked_add(12).and_then(|end| chunks.get(end..)) else { break };
        chunks = rest;
    }
    false
}

fn load_photo(eng: &Engine, src: &str, max_pt: f32) -> Option<rune::image::Image> {
    let id = src.strip_prefix("blob:")?.parse().ok()?;
    let bucket = (max_pt / 128.0).ceil() * 128.0;
    let key = format!("{src}\0photo:{bucket}");
    if let Some(img) = IMAGES.with(|m| m.borrow_mut().get(&key)) {
        return Some(img);
    }
    let bytes = eng.blobs.get(&id)?;
    if !static_photo(bytes) {
        return None;
    }
    let img = CACHE.with(|c| Some(c.borrow().as_ref()?.load_scaled(bytes.clone(), bucket, DECODE_SCALE)))?;
    IMAGES.with(|m| m.borrow_mut().insert(key, img.clone()));
    Some(img)
}

pub fn forget_blob(id: u32) -> bool {
    IMAGES.with(|m| m.borrow_mut().forget_blob(id))
}

fn is_svg(eng: &Engine, src: &str) -> bool {
    if let Some(id) = src.strip_prefix("blob:") {
        let Some(bytes) = id.parse().ok().and_then(|id| eng.blobs.get(&id)) else { return false };
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
        return bytes.starts_with(&[0x1f, 0x8b]) || bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'<');
    }
    let path = src.strip_prefix("file://").unwrap_or(src);
    std::path::Path::new(path).extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("svg") || e.eq_ignore_ascii_case("svgz"))
}

fn drawn_svg(eng: &Engine, n: u32, src: &str) -> Option<rune::image::Image> {
    let (side, scale) = DRAWN.with(|d| d.borrow().get(&n).copied())?;
    let key = format!("{src}\0{}", (side * scale).ceil());
    if let Some(img) = IMAGES.with(|m| m.borrow_mut().get(&key)) {
        return Some(img);
    }
    let img = CACHE.with(|c| {
        let c = c.borrow();
        let cache = c.as_ref()?;
        if let Some(id) = src.strip_prefix("blob:") {
            let bytes: Arc<[u8]> = eng.blobs.get(&id.parse().ok()?)?.clone();
            return Some(cache.load_scaled(bytes, side, scale));
        }
        Some(cache.file(src.strip_prefix("file://").unwrap_or(src), side, scale))
    })?;
    IMAGES.with(|m| m.borrow_mut().insert(key, img.clone()));
    Some(img)
}

fn note_drawn(n: u32, window: u32, rect: [f32; 4], natural: [f32; 2], cover: bool, scale: f32) {
    let [w, h] = natural;
    if !(w > 0.0 && h > 0.0 && rect[2] > 0.0 && rect[3] > 0.0) {
        return;
    }
    let (kw, kh) = (rect[2] / w, rect[3] / h);
    let k = if cover { kw.max(kh) } else { kw.min(kh) };
    let zoom = crate::engine::read(|e| e.tree.get(window).and_then(|node| node.props.zoom)).unwrap_or(1.0);
    let drawn = (k * w.max(h), scale * zoom);
    let changed = DRAWN.with(|d| {
        let mut d = d.borrow_mut();
        if d.len() >= MAX_IMAGES * 8 {
            d.clear();
        }
        let px = |(side, scale): (f32, f32)| (side * scale).ceil();
        let changed = d.get(&n).is_none_or(|was| px(*was) != px(drawn));
        d.insert(n, drawn);
        changed
    });
    if changed {
        RESIZED.with(|r| r.borrow_mut().push(n));
        crate::windows::wake_all();
    }
}

fn square_thumbnail(n: u32, path: &str, revision: &str) -> El {
    let mut e = el();
    if let Some(edge) = THUMB_EDGES.with_borrow(|edges| edges.get(&n).copied()) {
        let key = format!("{path}\0thumb:{edge}\0{revision}");
        let cached = IMAGES.with_borrow_mut(|images| images.get(&key));
        let img = cached.or_else(|| {
            let img = CACHE.with_borrow(|cache| Some(cache.as_ref()?.file_square_thumbnail(path, edge, revision)))?;
            IMAGES.with_borrow_mut(|images| images.insert(key, img.clone()));
            Some(img)
        });
        if let Some(img) = img {
            e = e.pixels_fit(img.pixels(), SurfaceFit::Fill);
        }
    }
    e.on_layout_tx(move |s: &mut crate::windows::Win, rect: [f32; 4], tx: &mut rune::Tx| {
        tx.live_only();
        let zoom = crate::engine::read(|e| e.tree.get(s.node).and_then(|node| node.props.zoom)).unwrap_or(1.0);
        let px = rect[2].max(rect[3]) * tx.scale() * zoom;
        if !px.is_finite() || px <= 0.0 { return; }
        let edge = (px.ceil() as u32).clamp(1, 4096).next_multiple_of(16);
        if THUMB_EDGES.with_borrow_mut(|edges| edges.insert(n, edge)) != Some(edge) {
            RESIZED.with_borrow_mut(|nodes| nodes.push(n));
            crate::windows::wake_all();
        }
    })
}

pub fn image(eng: &Engine, n: u32, p: &Props) -> El {
    let Some(src) = p.src.as_deref().filter(|s| !s.is_empty()) else {
        SHOWN.with(|m| m.borrow_mut().remove(&n));
        return el();
    };
    if let Some(revision) = &p.local_thumbnail_revision {
        let path = src.strip_prefix("file://").unwrap_or(src);
        if std::path::Path::new(path).is_absolute() {
            SHOWN.with_borrow_mut(|shown| shown.remove(&n));
            return square_thumbnail(n, path, revision);
        }
    }
    let side = |s: &Option<crate::props::Size>| match s {
        Some(crate::props::Size::Pt(v)) => Some(*v),
        _ => None,
    };
    let ancestor_pt = |mut cur: u32| -> Option<f32> {
        for _ in 0..4 {
            let parent = eng.tree.get(cur)?.parent;
            if parent == 0 {
                return None;
            }
            let pn = eng.tree.get(parent)?;
            match (side(&pn.props.w), side(&pn.props.h)) {
                (Some(w), Some(h)) => return Some(w.max(h)),
                (Some(w), None) => return Some(w),
                (None, Some(h)) => return Some(h),
                (None, None) => cur = parent,
            }
        }
        None
    };
    let size = match (side(&p.w), side(&p.h)) {
        (Some(w), Some(h)) if !matches!(p.fit.as_deref(), Some("contain") | Some("stretch")) => w.max(h) * 1.5,
        (Some(w), Some(h)) => w.max(h),
        (Some(w), None) => w,
        (None, Some(h)) => h,
        (None, None) => ancestor_pt(n).unwrap_or(320.0),
    };
    let img = p.max_raster_pt.filter(|pt| pt.is_finite() && *pt > 0.0)
        .and_then(|pt| load_photo(eng, src, pt))
        .or_else(|| load(eng, src, size));
    let Some(img) = img else {
        SHOWN.with(|m| m.borrow_mut().remove(&n));
        return el();
    };
    let svg = is_svg(eng, src);
    let img = if svg { img } else { retained(n, img) };
    let shown = match svg.then(|| drawn_svg(eng, n, src)).flatten() {
        Some(sized) if sized.is_ready() => sized,
        Some(sized) => {
            rebuild_when_decoded(n, &sized);
            img.clone()
        }
        None => img.clone(),
    };
    let mut e = match p.fit.as_deref() {
        Some("stretch") => el().pixels(shown.pixels()),
        _ => el().pixels_fit(shown.pixels(), fit(p)),
    };
    if svg && let Some(natural) = img.intrinsic_size() {
        let cover = !matches!(p.fit.as_deref(), Some("contain")) && (p.w.is_some() || p.h.is_some());
        e = e.on_layout_tx(move |s: &mut crate::windows::Win, rect: [f32; 4], tx: &mut rune::Tx| {
            tx.live_only();
            note_drawn(n, s.node, rect, natural, cover, tx.scale());
        });
    }
    if let Some(t) = p.tint {
        e = e.pixels_tint(t.0);
    }
    if p.w.is_none() && p.h.is_none() {
        match img.intrinsic_size() {
            Some([w, h]) => e = e.pixels_natural(w, h),
            None => rebuild_when_decoded(n, &img),
        }
    } else if p.w.is_none() || p.h.is_none() {
        rebuild_when_decoded(n, &img);
    }
    e
}

fn retained(n: u32, img: rune::image::Image) -> rune::image::Image {
    SHOWN.with(|m| {
        let mut m = m.borrow_mut();
        if img.is_ready() {
            if img.error().is_none() {
                m.insert(n, img.clone());
            } else {
                m.remove(&n);
            }
            return img;
        }
        match m.get(&n) {
            Some(was) if was.id() != img.id() => {
                rebuild_when_decoded(n, &img);
                was.clone()
            }
            _ => img,
        }
    })
}

pub fn rebuild_when_decoded(n: u32, img: &rune::image::Image) {
    if !img.is_ready() {
        SIZING.with(|m| {
            let mut m = m.borrow_mut();
            let waiting = m.entry(n).or_default();
            if !waiting.iter().any(|w| w.id() == img.id()) {
                waiting.push(img.clone());
            }
        });
    }
}

pub fn decoded_since_built() -> Vec<u32> {
    IMAGES.with_borrow_mut(|images| {
        if images.decoded.load(Ordering::Relaxed) && images.decoded.swap(false, Ordering::Acquire) {
            images.bound_bytes(None);
        }
    });
    let mut ready = SIZING.with(|m| {
        let mut m = m.borrow_mut();
        let ready: Vec<u32> = m.iter().filter(|(_, imgs)| imgs.iter().any(|i| i.is_ready())).map(|(n, _)| *n).collect();
        for n in &ready {
            m.remove(n);
        }
        ready
    });
    ready.extend(RESIZED.with(|r| std::mem::take(&mut *r.borrow_mut())));
    ready
}

pub(crate) fn icon_of(name: &str, body: &str, view: f32) -> &'static Icon {
    let h = {
        use std::hash::{Hash, Hasher};
        let mut s = std::collections::hash_map::DefaultHasher::new();
        body.hash(&mut s);
        view.to_bits().hash(&mut s);
        s.finish()
    };
    ICONS.with(|m| {
        *m.borrow_mut().entry((name.to_owned(), h)).or_insert_with(|| {
            Box::leak(Box::new(Icon {
                name: Box::leak(name.to_owned().into_boxed_str()),
                view,
                body: Box::leak(body.to_owned().into_boxed_str()),
            }))
        })
    })
}

pub fn icon(p: &Props) -> El {
    let Some(body) = p.svg.as_deref() else { return el() };
    let name = p.name.as_deref().unwrap_or("icon");
    let size = p.size.unwrap_or(16.0);
    let mut e = rune::icon(icon_of(name, body, p.view.unwrap_or(24.0)), size);
    if let Some(c) = p.color {
        e = e.color(c.0);
    }
    if let Some(period) = p.spin {
        e = e.looping(LoopSpec::rotation(period.max(0.05) as f64));
    }
    e
}

const KEPT_DRAWINGS: usize = 64;

struct Kept<T> {
    tick: u64,
    items: HashMap<u64, (u64, T)>,
}

impl<T: Clone> Kept<T> {
    fn new() -> Self {
        Self { tick: 0, items: HashMap::new() }
    }
    fn get(&mut self, k: u64) -> Option<T> {
        self.tick += 1;
        let t = self.tick;
        self.items.get_mut(&k).map(|e| {
            e.0 = t;
            e.1.clone()
        })
    }
    fn put(&mut self, k: u64, v: T) {
        self.tick += 1;
        self.items.insert(k, (self.tick, v));
        if self.items.len() > KEPT_DRAWINGS
            && let Some(old) = self.items.iter().min_by_key(|(_, e)| e.0).map(|(k, _)| *k)
        {
            self.items.remove(&old);
        }
    }
}

static DRAWINGS: std::sync::Mutex<Option<HashMap<u32, Kept<Arc<str>>>>> = std::sync::Mutex::new(None);

pub fn keep_drawing(id: u32, key: u64, svg: Option<String>, edits: Option<(u64, &Vec<serde_json::Value>)>) -> Option<String> {
    let mut d = DRAWINGS.lock().unwrap_or_else(|e| e.into_inner());
    let kept = d.get_or_insert_with(HashMap::new).entry(id).or_insert_with(Kept::new);
    let svg = svg.or_else(|| {
        let (base, edits) = edits?;
        let Some(base) = kept.get(base) else {
            eprintln!("stella-engine: vector {id}: drawing {base} isn't kept");
            return None;
        };
        let mut tags: Vec<&str> = base.split('<').collect();
        for pair in edits.chunks(2) {
            if let [i, text] = pair
                && let (Some(i), Some(text)) = (i.as_u64(), text.as_str())
                && let Some(tag) = tags.get_mut(i as usize)
            {
                *tag = text;
            }
        }
        Some(tags.join("<"))
    });
    match svg {
        Some(svg) => {
            kept.put(key, Arc::from(svg.as_str()));
            Some(svg)
        }
        None => {
            let svg = kept.get(key).map(|s| s.to_string());
            if svg.is_none() {
                eprintln!("stella-engine: vector {id}: drawing {key} isn't kept");
            }
            svg
        }
    }
}

type Raster = (u32, u32, Arc<Vec<u8>>);

struct Rasters {
    tick: u64,
    bytes: usize,
    items: HashMap<u64, (u64, Raster)>,
}

const RASTER_BYTES: usize = 24 << 20;

static RASTER_CACHE: std::sync::Mutex<Option<Rasters>> = std::sync::Mutex::new(None);

fn cached_raster(h: u64) -> Option<Raster> {
    let mut c = RASTER_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let c = c.as_mut()?;
    c.tick += 1;
    let tick = c.tick;
    c.items.get_mut(&h).map(|e| {
        e.0 = tick;
        e.1.clone()
    })
}

fn keep_raster(h: u64, r: Raster) {
    let mut c = RASTER_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let c = c.get_or_insert_with(|| Rasters { tick: 0, bytes: 0, items: HashMap::new() });
    c.tick += 1;
    c.bytes += r.2.len();
    if let Some((_, old)) = c.items.insert(h, (c.tick, r)) {
        c.bytes -= old.2.len();
    }
    while c.bytes > RASTER_BYTES && c.items.len() > 1 {
        let Some(old) = c.items.iter().filter(|(k, _)| **k != h).min_by_key(|(_, e)| e.0).map(|(k, _)| *k) else { break };
        if let Some((_, r)) = c.items.remove(&old) {
            c.bytes -= r.2.len();
        }
    }
}

fn raster_kept(n: u32, svg: &str, px: u32, h: u64, into: &rune::Pixels) {
    if let Some((w, ht, rgba)) = cached_raster(h) {
        into.set(w, ht, rgba.as_ref().clone());
        return landed(n, h);
    }
    match rune::image::svg_rgba(svg.as_bytes(), px) {
        Ok((w, ht, rgba)) => {
            keep_raster(h, (w, ht, Arc::new(rgba.clone())));
            into.set(w, ht, rgba);
        }
        Err(e) => eprintln!("stella-engine: vector {n}: {}", e.0),
    }
    landed(n, h);
}

/// Vector rasters that landed in their element's pixels (on any thread) since the last frame: `(node, raster key)`.
static LANDED: std::sync::Mutex<Vec<(u32, u64)>> = std::sync::Mutex::new(Vec::new());

fn landed(n: u32, h: u64) {
    LANDED.lock().unwrap_or_else(|e| e.into_inner()).push((n, h));
    crate::windows::wake_all();
}

/// Tells each `<vector svg>` listening for `drawn` that the raster of the drawing it shows now is in its pixels (or
/// couldn't be made), so it draws from the next frame on: a host that swaps one drawing for another keeps the old one
/// up until then instead of showing nothing while the new one rasterizes off the UI thread.
pub fn tell_drawn() {
    let landed = std::mem::take(&mut *LANDED.lock().unwrap_or_else(|e| e.into_inner()));
    for (n, h) in landed {
        if RASTERS.with(|m| m.borrow().get(&n).map(|e| e.0)) != Some(h) {
            continue;
        }
        if crate::engine::read(|e| e.tree.get(n).is_some_and(|node| node.props.listens("drawn"))) {
            crate::engine::element_event(n, "drawn", serde_json::json!({}), None);
        }
    }
}

fn vector_raster_key(svg: &str, p: &Props) -> (u32, u64) {
    let side = |s: &Option<crate::props::Size>| match s {
        Some(crate::props::Size::Pt(v)) => *v,
        _ => 0.0,
    };
    let px = (side(&p.w).max(side(&p.h)).max(16.0) * VECTOR_SCALE).round() as u32;
    let h = {
        use std::hash::{Hash, Hasher};
        let mut s = std::collections::hash_map::DefaultHasher::new();
        if p.svg_digest != 0 {
            (u8::MAX, p.svg_digest).hash(&mut s);
        } else {
            svg.hash(&mut s);
        }
        px.hash(&mut s);
        s.finish()
    };
    (px, h)
}

const INLINE_RASTER_PX: u32 = 128;

pub fn redraw_vector(n: u32, p: &Props) -> bool {
    if let Some(svg) = p.svg.as_deref() {
        let (px, h) = vector_raster_key(svg, p);
        return RASTERS.with(|m| {
            let mut m = m.borrow_mut();
            let Some(entry) = m.get_mut(&n) else { return false };
            if entry.0 != h {
                entry.0 = h;
                if px <= INLINE_RASTER_PX {
                    raster_kept(n, svg, px, h, &entry.1);
                } else {
                    raster_later(n, svg.to_owned(), px, h, entry.1.clone());
                }
            }
            true
        });
    }
    if p.cache {
        return false;
    }
    let Some(live) = SHAPES.with(|m| m.borrow().get(&n).cloned()) else { return false };
    live.set(paths_shape(p));
    true
}

const FIRST_INLINE_SVG_MAX_PX: u32 = 96;
const FIRST_INLINE_SVG_MAX_BYTES: usize = 4096;

fn vector_svg(n: u32, svg: &str, p: &Props) -> El {
    let (px, h) = vector_raster_key(svg, p);
    let pixels = RASTERS.with(|m| {
        let mut m = m.borrow_mut();
        let first = !m.contains_key(&n);
        let entry = m.entry(n).or_insert_with(|| (0, rune::Pixels::new()));
        if entry.0 != h {
            entry.0 = h;
            let small_icon = px <= FIRST_INLINE_SVG_MAX_PX && svg.len() <= FIRST_INLINE_SVG_MAX_BYTES;
            if (first && small_icon) || (p.svg_key.is_some() && px <= INLINE_RASTER_PX) {
                raster_kept(n, svg, px, h, &entry.1);
            } else {
                raster_later(n, svg.to_owned(), px, h, entry.1.clone());
            }
        }
        entry.1.clone()
    });
    el().pixels(&pixels)
}

struct RasterQueue {
    jobs: std::sync::Mutex<HashMap<u32, (String, u32, u64, rune::Pixels)>>,
    ready: std::sync::Condvar,
}

fn raster_later(n: u32, svg: String, px: u32, h: u64, into: rune::Pixels) {
    if let Some((w, ht, rgba)) = cached_raster(h) {
        into.set(w, ht, rgba.as_ref().clone());
        return landed(n, h);
    }
    static QUEUE: std::sync::OnceLock<Option<Arc<RasterQueue>>> = std::sync::OnceLock::new();
    let queue = QUEUE.get_or_init(|| {
        let q = Arc::new(RasterQueue { jobs: std::sync::Mutex::new(HashMap::new()), ready: std::sync::Condvar::new() });
        let worker = q.clone();
        let spawned = std::thread::Builder::new().name("stella-vector".into()).spawn(move || loop {
            let (n, (svg, px, h, into)) = {
                let mut jobs = worker.jobs.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if let Some(&n) = jobs.keys().next() {
                        break (n, jobs.remove(&n).unwrap());
                    }
                    jobs = worker.ready.wait(jobs).unwrap_or_else(|e| e.into_inner());
                }
            };
            raster_kept(n, &svg, px, h, &into);
        });
        match spawned {
            Ok(_) => Some(q),
            Err(e) => {
                eprintln!("stella-engine: vector thread: {e}");
                None
            }
        }
    });
    let Some(queue) = queue else { return raster_kept(n, &svg, px, h, &into) };
    queue.jobs.lock().unwrap_or_else(|e| e.into_inner()).insert(n, (svg, px, h, into));
    queue.ready.notify_one();
}

const VECTOR_SCALE: f32 = 2.0;

fn paths_hash(p: &Props) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    if let Some([w, ht]) = p.view_box {
        w.to_bits().hash(&mut h);
        ht.to_bits().hash(&mut h);
    }
    if let Some(paths) = p.paths.as_ref() {
        paths.len().hash(&mut h);
        for path in paths {
            path.d.hash(&mut h);
            path.even_odd.hash(&mut h);
            path.cap.hash(&mut h);
            path.stroke_width.map(f32::to_bits).hash(&mut h);
            path.opacity.map(f32::to_bits).hash(&mut h);
            path.fill.map(|c| (c.0.r.to_bits(), c.0.g.to_bits(), c.0.b.to_bits(), c.0.a.to_bits())).hash(&mut h);
            path.stroke.map(|c| (c.0.r.to_bits(), c.0.g.to_bits(), c.0.b.to_bits(), c.0.a.to_bits())).hash(&mut h);
        }
    }
    h.finish()
}

pub fn set_live_shape(n: u32, shape: rune::Shape) -> bool {
    SHAPES.with(|m| {
        let Some(live) = m.borrow().get(&n).cloned() else { return false };
        live.set(shape);
        if let Some(h) = LAST_PATHS_HASH.with(|l| l.borrow().get(&n).copied()) {
            DIRECT_SHAPES.with(|d| d.borrow_mut().insert(n, h));
        }
        true
    })
}

pub fn vector(n: u32, p: &Props) -> El {
    if let Some(svg) = p.svg.as_deref() {
        return vector_svg(n, svg, p);
    }
    if p.cache {
        SHAPES.with(|m| m.borrow_mut().remove(&n));
    LAST_PATHS_HASH.with(|m| m.borrow_mut().remove(&n));
    DIRECT_SHAPES.with(|m| m.borrow_mut().remove(&n));
        LAST_PATHS_HASH.with(|m| m.borrow_mut().remove(&n));
        DIRECT_SHAPES.with(|m| m.borrow_mut().remove(&n));
        return rune::canvas(paths_shape(p)).cache();
    }
    let h = paths_hash(p);
    LAST_PATHS_HASH.with(|m| m.borrow_mut().insert(n, h));
    let keep_direct = DIRECT_SHAPES.with(|d| d.borrow().get(&n).copied() == Some(h));
    let live = SHAPES.with(|m| {
        let mut m = m.borrow_mut();
        if keep_direct && let Some(existing) = m.get(&n) {
            return existing.clone();
        }
        DIRECT_SHAPES.with(|d| d.borrow_mut().remove(&n));
        let live = m.entry(n).or_default();
        live.set(paths_shape(p));
        live.clone()
    });
    rune::canvas(rune::Shape::new()).live_shape(&live)
}

fn paths_shape(p: &Props) -> rune::Shape {
    let mut shape = rune::Shape::new();
    for path in p.paths.iter().flatten() {
        let alpha = path.opacity.unwrap_or(1.0).clamp(0.0, 1.0);
        if let Some(c) = path.fill {
            let rule = if path.even_odd { rune::FillRule::EvenOdd } else { rune::FillRule::NonZero };
            shape = shape.fill_svg_with(&path.d, rule, c.0.alpha(c.0.a * alpha));
        }
        if let Some(c) = path.stroke {
            let cap = if path.cap.as_deref() == Some("butt") { rune::LineCap::Butt } else { rune::LineCap::Round };
            shape = shape.stroke_svg(&path.d, path.stroke_width.unwrap_or(1.0), cap, c.0.alpha(c.0.a * alpha));
        }
    }
    if let Some([w, h]) = p.view_box {
        shape = shape.view_box(w, h);
    }
    shape
}

pub fn video(n: u32, p: &Props) -> El {
    let Some(src) = p.src.clone() else { return el() };
    let player = PLAYERS.with(|m| {
        let mut m = m.borrow_mut();
        match m.get(&n) {
            Some((cur, pl)) if *cur == src => pl.clone(),
            _ => {
                let pl = reclaim(&src, false).unwrap_or_else(|| {
                    let pl = if src.starts_with("http://") || src.starts_with("https://") { Player::url(&src) } else { Player::file(src.strip_prefix("file://").unwrap_or(&src)) };
                    if p.autoplay {
                        pl.play();
                    }
                    pl
                });
                m.insert(n, (src.clone(), pl.clone()));
                share(n, &pl);
                pl
            }
        }
    });
    player.set_muted(p.muted);
    player.set_volume(p.volume.unwrap_or(1.0).clamp(0.0, 1.0));
    player.set_looping(p.loop_media);
    el().video(&player, fit(p))
}

pub fn audio(n: u32, p: &Props) -> El {
    let Some(src) = p.src.clone() else { return el() };
    let player = PLAYERS.with(|m| {
        let mut m = m.borrow_mut();
        match m.get(&n) {
            Some((cur, pl)) if *cur == src => pl.clone(),
            _ => {
                let source = if src.starts_with("http://") || src.starts_with("https://") {
                    rune::MediaSource::Url(src.clone())
                } else {
                    rune::MediaSource::File(src.strip_prefix("file://").unwrap_or(&src).into())
                };
                let pl = reclaim(&src, true).unwrap_or_else(|| {
                    let pl = Player::audio(source);
                    if p.autoplay {
                        pl.play();
                    }
                    pl
                });
                m.insert(n, (src.clone(), pl.clone()));
                share(n, &pl);
                pl
            }
        }
    });
    player.set_muted(p.muted);
    player.set_volume(p.volume.unwrap_or(1.0).clamp(0.0, 1.0));
    player.set_looping(p.loop_media);
    el()
}

static SHARED_PLAYERS: std::sync::Mutex<Vec<(u32, Player)>> = std::sync::Mutex::new(Vec::new());

fn share(n: u32, player: &Player) {
    let mut shared = SHARED_PLAYERS.lock().unwrap_or_else(|e| e.into_inner());
    shared.retain(|(k, _)| *k != n);
    shared.push((n, player.clone()));
}

/// Whether an audio or video element is playing, from any thread.
pub fn playing() -> bool {
    SHARED_PLAYERS.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|(_, p)| p.is_playing())
}

pub fn player(n: u32) -> Option<Player> {
    PLAYERS.with(|m| m.borrow().get(&n).map(|(_, p)| p.clone()))
}

pub fn forget(n: u32) {
    SHARED_PLAYERS.lock().unwrap_or_else(|e| e.into_inner()).retain(|(k, _)| *k != n);
    if let Some((src, player)) = PLAYERS.with(|m| m.borrow_mut().remove(&n)) {
        let playing = player.is_playing();
        player.pause();
        PARKED.with(|p| {
            let mut p = p.borrow_mut();
            p.retain(|e| e.at.elapsed() < PARK_FOR);
            p.push(Parked { src, playing, at: std::time::Instant::now(), player });
        });
    } else {
        PARKED.with(|p| {
            let mut p = p.borrow_mut();
            if !p.is_empty() {
                p.retain(|e| e.at.elapsed() < PARK_FOR);
            }
        });
    }
    RASTERS.with(|m| m.borrow_mut().remove(&n));
    if let Some(d) = DRAWINGS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        d.remove(&n);
    }
    SHAPES.with(|m| m.borrow_mut().remove(&n));
    SIZING.with(|m| m.borrow_mut().remove(&n));
    SHOWN.with(|m| m.borrow_mut().remove(&n));
    DRAWN.with(|d| d.borrow_mut().remove(&n));
    THUMB_EDGES.with_borrow_mut(|edges| edges.remove(&n));
}

pub fn markdown(n: u32, p: &Props) -> El {
    crate::markdown::build(n, p)
}

pub fn probe(rid: Option<u64>, v: &serde_json::Value) {
    let path = v.get("path").and_then(|p| p.as_str()).unwrap_or_default().to_owned();
    let poster = v.get("poster").and_then(|p| {
        let n = |k: &str| p.get(k).and_then(|x| x.as_u64()).map(|x| x.clamp(1, 4096) as u32);
        Some((n("width")?, n("height")?, std::path::PathBuf::from(p.get("out")?.as_str()?)))
    });
    std::thread::spawn(move || crate::engine::reply_any_thread(rid, probe_clip(&path, poster)));
}

fn probe_clip(path: &str, poster: Option<(u32, u32, std::path::PathBuf)>) -> Result<serde_json::Value, String> {
    let source = rune::MediaSource::File(path.into());
    let info = source.probe()?;
    let duration = info.duration.unwrap_or(0.0);
    let size = info.natural_size.map(|(w, h)| serde_json::json!({ "width": w, "height": h }));
    let mut out = serde_json::json!({ "duration": duration, "size": size, "poster": null });
    if let (Some((width, height, file)), Some((sw, sh))) = (poster, info.natural_size) {
        let cover = (width as f64 / sw as f64).max(height as f64 / sh as f64).min(1.0);
        let longest = (sw.max(sh) as f64 * cover).ceil() as u32;
        let strip = rune::Thumbnails::request(source).at((duration / 4.0).min(0.6)).max_size(longest.max(1)).start();
        strip.wait();
        let frame = strip.frame(0).ok_or("no frame")?;
        if let Some(e) = frame.error() {
            return Err(e.to_owned());
        }
        let (fw, fh, rgba) = frame.pixels().to_rgba().ok_or("no picture")?;
        let picture = image::RgbaImage::from_raw(fw, fh, rgba).ok_or("bad picture")?;
        let boxed = image::DynamicImage::ImageRgba8(picture).resize_to_fill(width, height, image::imageops::FilterType::Triangle).to_rgb8();
        let writer = std::io::BufWriter::new(std::fs::File::create(&file).map_err(|e| format!("{}: {e}", file.display()))?);
        image::codecs::jpeg::JpegEncoder::new_with_quality(writer, 78).encode_image(&boxed).map_err(|e| e.to_string())?;
        out["poster"] = serde_json::json!(file.to_string_lossy());
    }
    Ok(out)
}
