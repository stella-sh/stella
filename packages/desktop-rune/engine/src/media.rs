//! `<image>`, `<icon>`, `<video>`/`<audio>` and `<markdown>`.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use rune::{El, Icon, ImageCache, LoopSpec, Player, SurfaceFit, el};

use crate::engine::Engine;
use crate::props::Props;

thread_local! {
    static CACHE: RefCell<Option<ImageCache>> = const { RefCell::new(None) };
    /// Live image handles by source with an access counter for LRU eviction, so a re-render keeps
    /// visible decoded pixels while old images and freed blobs release their memory.
    static IMAGES: RefCell<ImageStore> = RefCell::new(ImageStore::default());
    static ICONS: RefCell<HashMap<(String, u64), &'static Icon>> = RefCell::new(HashMap::new());
    static PLAYERS: RefCell<HashMap<u32, (String, Player)>> = RefCell::new(HashMap::new());
    /// Players of removed nodes, paused, for an element remounted by a hot swap to take back.
    static PARKED: RefCell<Vec<Parked>> = const { RefCell::new(Vec::new()) };
    /// `<vector svg>` rasters by node, with the hash of what they show.
    static RASTERS: RefCell<HashMap<u32, (u64, VectorPixels)>> = RefCell::new(HashMap::new());
    /// `<vector paths>` shapes by node.
    static SHAPES: RefCell<HashMap<u32, rune::LiveShape>> = RefCell::new(HashMap::new());
    /// Nodes laid out from an image still decoding (an unsized `<image>`, a markdown picture):
    /// they build again once one lands.
    static SIZING: RefCell<HashMap<u32, Vec<rune::image::Image>>> = RefCell::new(HashMap::new());
    /// The decoded image each raster `<image>` last drew, by node: given a new `src`, it keeps
    /// drawing that one until the new one decodes, as `<img>` keeps its picture while the next loads.
    static SHOWN: RefCell<HashMap<u32, rune::image::Image>> = RefCell::new(HashMap::new());
    /// The size each SVG `<image>` last drew at, by node: its drawing's longest side in points
    /// and the device pixels to a point.
    static DRAWN: RefCell<HashMap<u32, (f32, f32)>> = RefCell::new(HashMap::new());
    /// Actual physical-pixel edge of a local square file thumbnail, recorded by layout.
    static THUMB_EDGES: RefCell<HashMap<u32, u32>> = RefCell::new(HashMap::new());
    /// Raster image nodes whose target geometry changed since they were built.
    static RESIZED: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
    /// `<image>` nodes that decode at the size they draw at, by node: their image's natural size
    /// and whether it fills its box.
    static TRACKED: RefCell<HashMap<u32, ([f32; 2], bool)>> = RefCell::new(HashMap::new());
    /// Where each `<image>` that decodes at its drawn size was last laid out (its view's points,
    /// device pixels to a point, and the view's zoom) while it had nothing to track yet: a source
    /// still loading. Layout reports only changes, so an image whose bytes land after it has its
    /// final box would otherwise never learn the size to decode at and draw nothing.
    static LAID: RefCell<HashMap<u32, ([f32; 4], f32, f32)>> = RefCell::new(HashMap::new());
    /// `<image>` nodes that decode at their drawn size whose natural size isn't known yet.
    static WAITING: RefCell<std::collections::HashSet<u32>> = RefCell::new(std::collections::HashSet::new());
    /// The natural size of each image that decodes scaled, read from its header, so a downsampled
    /// decode still lays out at the image's own size.
    static NATURAL: RefCell<HashMap<String, Option<[f32; 2]>>> = RefCell::new(HashMap::new());
}

const MAX_IMAGES: usize = 64;
const EVICT_IMAGES: usize = 16;
/// Header-dimension cache cap (keyed by source string, ~100 B/entry).
const MAX_NATURAL: usize = 4096;
/// Decoded pixels `IMAGES` keeps at most (estimated from each decoded image's size): 64 chat
/// screenshots at 2880×1800 would otherwise hold well over a gigabyte.
const MAX_IMAGE_BYTES: u64 = 192 << 20;
/// How long a removed node's player waits for its remounted element.
const PARK_FOR: std::time::Duration = std::time::Duration::from_secs(3);
/// Decoded pixels a phone keeps for images nothing draws any more (scrolled out of the mounted
/// rows): the last few pictures passed, so a scroll straight back shows them without a decode.
/// The rest decode again when they come back, as a picture seen for the first time does. Under
/// `MAX_IMAGE_BYTES` alone a long chat of screenshots held 192 MB of pictures no row showed.
#[cfg(any(target_os = "ios", target_os = "android"))]
const MAX_IDLE_IMAGE_BYTES: u64 = 16 << 20;
/// Longest side, in device pixels, of an image that decodes scaled, before it has drawn or at a
/// fixed size: a 6000×4000 photo decoded whole holds about 128 MB.
const MAX_DECODE_PX: f32 = 2048.0;
/// Longest side an image that decodes scaled decodes at for the size it draws at, zoom included.
#[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
const MAX_DRAWN_DECODE_PX: f32 = if cfg!(any(target_os = "ios", target_os = "android")) { 4096.0 } else { 8192.0 };
/// Decoded frames an animation keeps in memory before it plays from its encoded bytes, two
/// decoded frames at a time: a 60-frame 960×720 GIF holds about 220 MB decoded.
const STREAM_ANIMATIONS_OVER: u64 = if cfg!(any(target_os = "ios", target_os = "android")) { 8 << 20 } else { 64 << 20 };

#[derive(Default)]
struct ImageStore {
    /// Set by the cache waker when an asynchronous decode changes the byte cost.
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
        #[cfg(any(target_os = "ios", target_os = "android"))]
        self.bound_idle(&key, MAX_IDLE_IMAGE_BYTES);
    }

    /// Drops the least recently used images nothing draws, other than `keep` (just decoded, its
    /// element not built yet), while their decoded pixels add up to more than `budget`.
    #[cfg(any(target_os = "ios", target_os = "android"))]
    fn bound_idle(&mut self, keep: &str, budget: u64) {
        let mut idle: Vec<(u64, String, u64)> = self.map.iter().filter(|(k, (_, img))| k.as_str() != keep && !img.held_elsewhere()).map(|(k, (t, img))| (*t, k.clone(), decoded_bytes(img))).collect();
        let mut total: u64 = idle.iter().map(|e| e.2).sum();
        if total <= budget {
            return;
        }
        idle.sort_unstable_by_key(|e| e.0);
        for (_, k, bytes) in idle {
            if total <= budget {
                break;
            }
            self.map.remove(&k);
            total -= bytes;
        }
    }

    /// Drops the least recently used decoded images, other than a just-inserted `keep`, while the
    /// cache owns more than `MAX_IMAGE_BYTES`. A live element still drawing one keeps its pixels.
    fn bound_bytes(&mut self, keep: Option<&str>) {
        let mut total: u64 = self.map.values().map(|(_, img)| decoded_bytes(img)).sum();
        if total <= MAX_IMAGE_BYTES {
            return;
        }
        let mut order: Vec<_> = self.map.iter().filter_map(|(key, (tick, img))| {
            let bytes = decoded_bytes(img);
            // A pending decode costs no decoded bytes. Evicting it would only restart work.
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
        let before = self.map.len();
        self.map.retain(|k, _| !is_variant_of(k, &exact));
        NATURAL.with(|m| m.borrow_mut().remove(&exact));
        self.map.len() != before
    }

    /// The largest decoded variant of `src` that has landed, to show while another decodes.
    #[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
    fn largest_ready(&mut self, src: &str) -> Option<rune::image::Image> {
        let key = self.map.iter().filter(|(k, (_, img))| is_variant_of(k, src) && img.is_ready()).max_by_key(|(_, (_, img))| decoded_bytes(img)).map(|(k, _)| k.clone())?;
        self.get(&key)
    }

    /// Drops superseded decoded variants of `src` that no element holds anymore (other than `keep_id`),
    /// so resizing or zooming an image releases its prior raster immediately instead of lingering idle.
    #[cfg(any(target_os = "ios", target_os = "android"))]
    fn drop_idle_variants(&mut self, src: &str, keep_id: [u8; 32]) {
        self.map.retain(|k, (_, img)| !is_variant_of(k, src) || img.id() == keep_id || img.held_elsewhere());
    }
}

/// Whether `key` is `src` or one of its sized variants (`\0` SVG rasters, `\u{1}` decode sizes).
fn is_variant_of(key: &str, src: &str) -> bool {
    key.strip_prefix(src).is_some_and(|rest| rest.is_empty() || rest.starts_with('\0') || rest.starts_with('\u{1}'))
}

/// Brings the decoded images nothing draws back under the phone's budget (rows that left the
/// screen made no call here), or drops all of them when memory is short or the app is out of sight.
#[cfg(any(target_os = "ios", target_os = "android"))]
pub fn trim_idle_images(all: bool) {
    IMAGES.with(|m| m.borrow_mut().bound_idle("", if all { 0 } else { MAX_IDLE_IMAGE_BYTES }));
}

/// What the image store and the per-node rasters hold, as JSON fields, for the phone's memory
/// account (dev builds): decoded images kept, and of them the ones nothing draws.
#[cfg(any(target_os = "ios", target_os = "android"))]
pub fn account() -> String {
    let (n, bytes, idle_n, idle_bytes) = IMAGES.with(|m| {
        let m = m.borrow();
        m.map.values().fold((0u32, 0u64, 0u32, 0u64), |a, (_, img)| {
            let b = img.decoded_bytes() as u64;
            let idle = !img.held_elsewhere();
            (a.0 + 1, a.1 + b, a.2 + u32::from(idle), a.3 + if idle { b } else { 0 })
        })
    });
    let (rasters, raster_bytes) = RASTERS.with(|m| {
        let m = m.borrow();
        (m.len(), m.values().map(|(_, px)| { let (w, h) = px.pixels.size(); u64::from(w) * u64::from(h) * 16 / 3 }).sum::<u64>())
    });
    let shapes = SHAPES.with(|m| m.borrow().len());
    format!("\"images\":{n},\"imageBytes\":{bytes},\"imagesIdle\":{idle_n},\"imageIdleBytes\":{idle_bytes},\"rasters\":{rasters},\"rasterBytes\":{raster_bytes},\"shapes\":{shapes}")
}

/// About how many bytes `img`'s decoded pixels take: RGBA8 and its mip chain (a third more).
fn decoded_bytes(img: &rune::image::Image) -> u64 {
    img.size().map_or(0, |[w, h]| u64::from(w) * u64::from(h) * 16 / 3)
}

struct Parked {
    src: String,
    playing: bool,
    at: std::time::Instant,
    player: Player,
}

/// The player a hot swap left for an element showing `src`, playing again if it was.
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

/// Images decode on Rune's workers; when one lands every window redraws.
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

/// Device pixels per point an `<image>` decodes for: phones draw at 3×, the desktop's screens at 2×.
const DECODE_SCALE: f32 = if cfg!(any(target_os = "ios", target_os = "android")) { 3.0 } else { 2.0 };

/// Whether a phone reads an image file's bytes itself to decode it for the size it draws at:
/// Rune decodes a raster file whole, and a 6000×4000 photo holds about 128 MB decoded.
const READ_FILES: bool = cfg!(any(target_os = "ios", target_os = "android"));

/// The decoded image for `src` with its longest side about `size` points; one decode per size
/// bucket, so a photo first drawn as a small peek isn't reused at that size on a larger tile.
pub fn load(eng: &Engine, src: &str, size: f32) -> Option<rune::image::Image> {
    let size = size.max(16.0);
    // Buckets of 32 pt keep a resized element from decoding again for every few points.
    let bucket = (size / 32.0).ceil() * 32.0;
    if decodes_scaled(eng, src) {
        return load_scaled(eng, src, (bucket * DECODE_SCALE).min(MAX_DECODE_PX));
    }
    load_file(src, bucket)
}

fn load_file(src: &str, bucket: f32) -> Option<rune::image::Image> {
    let key = format!("{src}\u{1}{bucket}");
    if let Some(img) = IMAGES.with(|m| m.borrow_mut().get(&key)) {
        return Some(img);
    }
    let img = CACHE.with(|c| {
        let c = c.borrow();
        let cache = c.as_ref()?;
        let path = src.strip_prefix("file://").unwrap_or(src);
        // At most 2048 px on its longest side, as before, however large it draws.
        Some(cache.file(path, bucket, DECODE_SCALE.min((2048.0 / bucket).max(1.0))))
    })?;
    IMAGES.with(|m| m.borrow_mut().insert(key, img.clone()));
    Some(img)
}

/// Whether `src` decodes at the size it draws at here rather than whole: a blob raster, or on a
/// phone any raster file.
fn decodes_scaled(eng: &Engine, src: &str) -> bool {
    (src.starts_with("blob:") || READ_FILES) && !is_svg(eng, src)
}

/// Raster `src` decoded with its longest side at most `px` device pixels (never above its own),
/// an animation playing from its encoded bytes once its frames outgrow `STREAM_ANIMATIONS_OVER`.
/// The source stays whole for sending and saving.
fn load_scaled(eng: &Engine, src: &str, px: f32) -> Option<rune::image::Image> {
    let fit = |natural: Option<[f32; 2]>| natural.map_or(px, |[w, h]| px.min(w.max(h))).max(1.0).ceil();
    let key = |px: f32| format!("{src}\u{1}px{px}");
    let known = NATURAL.with(|m| m.borrow().get(src).copied());
    if let Some(natural) = known
        && let Some(img) = IMAGES.with(|m| m.borrow_mut().get(&key(fit(natural))))
    {
        return Some(img);
    }
    let bytes: Arc<[u8]> = match src.strip_prefix("blob:") {
        Some(id) => eng.blobs.get(&id.parse().ok()?)?.clone(),
        None => match std::fs::read(src.strip_prefix("file://").unwrap_or(src)) {
            Ok(b) => Arc::from(b),
            // Rune reports a file it can't read as missing or failed.
            Err(_) => return load_file(src, px / DECODE_SCALE),
        },
    };
    let natural = known.unwrap_or_else(|| {
        let size = header_size(&bytes);
        NATURAL.with(|m| {
            let mut m = m.borrow_mut();
            if m.len() >= MAX_NATURAL {
                m.clear();
            }
            m.insert(src.to_owned(), size);
        });
        size
    });
    let key = key(fit(natural));
    if let Some(img) = IMAGES.with(|m| m.borrow_mut().get(&key)) {
        return Some(img);
    }
    let limits = rune::ImageLimits::new().with_stream_animations_over(STREAM_ANIMATIONS_OVER);
    let img = CACHE.with(|c| Some(c.borrow().as_ref()?.load_scaled_with_limits(bytes, fit(natural), 1.0, limits)))?;
    IMAGES.with(|m| m.borrow_mut().insert(key, img.clone()));
    Some(img)
}

/// Reads `src`'s upright dimensions from its image header without decoding pixels, caching the
/// result in `NATURAL`. Used so an unsized/aspect `<image>` can lay out at its exact ratio first
/// and decode once at its laid-out pixel size instead of decoding at `MAX_DECODE_PX` and again
/// after layout.
#[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
fn header_natural(eng: &Engine, src: &str) -> Option<[f32; 2]> {
    if let Some(known) = NATURAL.with(|m| m.borrow().get(src).copied()) {
        return known;
    }
    let size = match src.strip_prefix("blob:") {
        Some(id) => eng.blobs.get(&id.parse().ok()?).and_then(|bytes| header_size(bytes)),
        None => {
            let path = src.strip_prefix("file://").unwrap_or(src);
            std::fs::File::open(path).ok().and_then(|f| header_size_reader(std::io::BufReader::new(f)))
        }
    };
    NATURAL.with(|m| {
        let mut m = m.borrow_mut();
        if m.len() >= MAX_NATURAL {
            m.clear();
        }
        m.insert(src.to_owned(), size);
    });
    size
}

fn header_size_reader<R: std::io::BufRead + std::io::Seek>(mut reader: R) -> Option<[f32; 2]> {
    use image::ImageDecoder;
    use image::metadata::Orientation::{Rotate90, Rotate90FlipH, Rotate270, Rotate270FlipH};
    let mut magic = [0u8; 10];
    if reader.read_exact(&mut magic).is_ok() && (magic.starts_with(b"GIF87a") || magic.starts_with(b"GIF89a")) {
        return Some([f32::from(u16::from_le_bytes([magic[6], magic[7]])), f32::from(u16::from_le_bytes([magic[8], magic[9]]))]);
    }
    reader.seek(std::io::SeekFrom::Start(0)).ok()?;
    let mut decoder = image::ImageReader::new(reader).with_guessed_format().ok()?.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    let turned = matches!(decoder.orientation(), Ok(Rotate90 | Rotate270 | Rotate90FlipH | Rotate270FlipH));
    let (w, h) = if turned { (h, w) } else { (w, h) };
    Some([w as f32, h as f32])
}

fn header_size(bytes: &[u8]) -> Option<[f32; 2]> {
    header_size_reader(std::io::Cursor::new(bytes))
}

/// Raster `src` decoded for the size node `n` last drew it at, times its own `zoom`; `None`
/// until it has drawn once.
#[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
fn drawn_scaled(eng: &Engine, n: u32, src: &str, zoom: f32) -> Option<rune::image::Image> {
    let (side, scale) = DRAWN.with(|d| d.borrow().get(&n).copied())?;
    // 128 px buckets at 1× keep 2-column phone photos close to their drawn pixels (avoiding
    // 1.8× oversizing into 768 px slots); 256 px steps while zooming avoid re-decoding every pinch tick.
    let step = if zoom > 1.0 { 256.0 } else { 128.0 };
    let px = ((side * scale * zoom).min(MAX_DRAWN_DECODE_PX) / step).ceil() * step;
    load_scaled(eng, src, px)
}

/// Evicts any decoded image cached for `blob:<id>` (and sized SVG variants of it) when the host
/// frees the blob.
pub fn forget_blob(id: u32) -> bool {
    IMAGES.with(|m| m.borrow_mut().forget_blob(id))
}

/// Whether `src` is an SVG: a `.svg`/`.svgz` file, or blob bytes that are SVG markup or gzip.
fn is_svg(eng: &Engine, src: &str) -> bool {
    if let Some(id) = src.strip_prefix("blob:") {
        let Some(bytes) = id.parse().ok().and_then(|id| eng.blobs.get(&id)) else { return false };
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
        return bytes.starts_with(&[0x1f, 0x8b]) || bytes.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'<');
    }
    let path = src.strip_prefix("file://").unwrap_or(src);
    std::path::Path::new(path).extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("svg") || e.eq_ignore_ascii_case("svgz"))
}

/// An SVG rasterized at the size `n` last drew it, as a browser rasterizes an `<img>`'s SVG at
/// its drawn device pixels; `None` until it has drawn once.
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

/// Notes where SVG `<image>` `n` drew (`rect` in its view's points) and has it build again when
/// that takes a raster of another size. `natural` is the drawing's own size, `cover` whether it
/// fills its box (cropped or stretched) rather than fitting inside it.
fn note_drawn(n: u32, window: u32, rect: [f32; 4], natural: [f32; 2], cover: bool, scale: f32) {
    note_drawn_at(n, rect, natural, cover, scale, window_zoom(window));
}

/// A zoomed view lays out in its own points: each is `zoom` of the window's.
fn window_zoom(window: u32) -> f32 {
    crate::engine::read(|e| e.tree.get(window).and_then(|node| node.props.zoom)).unwrap_or(1.0)
}

/// `note_drawn` with the view's zoom already read.
fn note_drawn_at(n: u32, rect: [f32; 4], natural: [f32; 2], cover: bool, scale: f32, zoom: f32) {
    let [w, h] = natural;
    if !(w > 0.0 && h > 0.0 && rect[2] > 0.0 && rect[3] > 0.0) {
        return;
    }
    let (kw, kh) = (rect[2] / w, rect[3] / h);
    let k = if cover { kw.max(kh) } else { kw.min(kh) };
    let drawn = (k * w.max(h), scale * zoom);
    let changed = DRAWN.with(|d| {
        let mut d = d.borrow_mut();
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

/// Notes where `<image>` `n` drew when it decodes at its drawn size. `view.rs` calls this too
/// from an element's own `layout`/`size` handler, which takes the place of the one set here.
pub fn laid_out(n: u32, window: u32, rect: [f32; 4], tx: &mut rune::Tx) {
    if let Some((natural, cover)) = TRACKED.with(|t| t.borrow().get(&n).copied()) {
        note_drawn(n, window, rect, natural, cover, tx.scale());
    } else if WAITING.with(|w| w.borrow().contains(&n)) {
        LAID.with(|l| l.borrow_mut().insert(n, (rect, tx.scale(), window_zoom(window))));
    }
}

#[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
fn track(n: u32, natural: [f32; 2], cover: bool) {
    TRACKED.with(|t| {
        t.borrow_mut().insert(n, (natural, cover));
    });
    WAITING.with(|w| w.borrow_mut().remove(&n));
    // Laid out before it had anything to track (its source still loading): that box is the one it
    // draws in, and layout won't say so again unless it changes, so decode for it now.
    if let Some((rect, scale, zoom)) = LAID.with(|l| l.borrow_mut().remove(&n))
        && DRAWN.with(|d| !d.borrow().contains_key(&n))
    {
        note_drawn_at(n, rect, natural, cover, scale, zoom);
    }
}

/// Notes that `<image>` `n` decodes at its drawn size but has no natural size to track yet, so
/// `laid_out` keeps its box for `track`.
#[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
fn wait_for_natural(n: u32) {
    WAITING.with(|w| w.borrow_mut().insert(n));
}

// The phone decodes each raster for the pixels it draws at (header-sized layout, zoom),
// desktops keep their own image path (`max_raster_pt` photos, local thumbnails) below.
#[cfg(any(target_os = "ios", target_os = "android"))]
/// An `<image>` with neither `w` nor `h` takes its image's natural size, fitted to its room and
/// maximums with the ratio kept, as `<img>` does. An SVG draws from a raster of the size it draws
/// at once it has laid out, the first raster until that one lands.
pub fn image(eng: &Engine, n: u32, p: &Props) -> El {
    let Some(src) = p.src.as_deref().filter(|s| !s.is_empty()) else {
        // No source yet (the host is still fetching its bytes): keep where it lays out, which
        // layout won't report again when the source lands in the same box.
        wait_for_natural(n);
        return el().on_layout_tx(move |s: &mut crate::windows::Win, rect: [f32; 4], tx: &mut rune::Tx| {
            tx.live_only();
            laid_out(n, s.node, rect, tx);
        });
    };
    #[derive(Clone, Copy, PartialEq)]
    enum Dim {
        Auto,
        Pt(f32),
        Frac,
        Fit,
    }
    let dim = |s: &Option<crate::props::Size>| match s {
        Some(crate::props::Size::Pt(v)) => Dim::Pt(*v),
        Some(crate::props::Size::Str(s)) if s == "full" => Dim::Frac,
        Some(crate::props::Size::Str(s)) if s == "fit" => Dim::Fit,
        Some(crate::props::Size::Str(s)) if s.ends_with('%') && s.trim_end_matches('%').trim().parse::<f32>().is_ok() => Dim::Frac,
        _ => Dim::Auto,
    };
    let (dw, dh) = (dim(&p.w), dim(&p.h));
    // The longest side it draws at; a cover-fitted image crops its long side, so it decodes half
    // again as large to keep a wide photo's short side sharp.
    let side = |d: Dim| match d {
        Dim::Pt(v) => Some(v),
        _ => None,
    };
    let size = match (side(dw), side(dh)) {
        (Some(w), Some(h)) if !matches!(p.fit.as_deref(), Some("contain") | Some("stretch")) => w.max(h) * 1.5,
        (Some(w), Some(h)) => w.max(h),
        (Some(w), None) => w,
        (None, Some(h)) => h,
        (None, None) => 64.0,
    };
    let svg = is_svg(eng, src);
    // A photo that decodes scaled decodes for the pixels it draws at: a fixed size for that
    // size, any other once it has laid out (reading only its header for layout so we never decode
    // at 2048 px only to re-decode at drawn size a frame later), and again larger as it zooms in.
    let scaled = decodes_scaled(eng, src);
    let fixed = side(dw).is_some() || side(dh).is_some();
    let zoom = p.scale.unwrap_or(1.0).max(1.0);
    // One stable raster from neighbour preview through live zoom. Three square
    // 2304px photos, including mipmaps, take at most 81 MiB of the 96 MiB budget.
    // Decoding again at handoff stalls the spring and can evict the sliding pages.
    let drawn = if scaled && cfg!(target_os = "ios") && p.warm_image == Some(true) {
        load_scaled(eng, src, 2304.0)
    } else {
        (scaled && (!fixed || zoom > 1.0)).then(|| drawn_scaled(eng, n, src, zoom)).flatten()
    };
    let base = if scaled && !fixed { MAX_DECODE_PX / DECODE_SCALE } else { size };
    let valid_dim = |[w, h]: &[f32; 2]| w.is_finite() && h.is_finite() && *w > 0.0 && *h > 0.0;
    let header = if scaled && !fixed && dw != Dim::Fit && dh != Dim::Fit {
        header_natural(eng, src).filter(valid_dim)
    } else {
        None
    };
    let img: Option<rune::image::Image> = match drawn {
        Some(d) if d.is_ready() => {
            #[cfg(any(target_os = "ios", target_os = "android"))]
            IMAGES.with(|m| m.borrow_mut().drop_idle_variants(src, d.id()));
            Some(d)
        }
        Some(d) => match IMAGES.with(|m| m.borrow_mut().largest_ready(src)) {
            Some(shown) => {
                rebuild_when_decoded(n, &d);
                Some(shown)
            }
            // Bind `d`'s `Pixels` directly onto the element so the mounted node holds `Arc<State>`
            // even if `IMAGES` evicts it (e.g. a 513-image gallery) and Rune paints it as soon as
            // the worker finishes decoding.
            None => Some(d),
        },
        None if header.is_some() => IMAGES.with(|m| m.borrow_mut().largest_ready(src)),
        None => match load(eng, src, base) {
            Some(i) => Some(i),
            None => return el(),
        },
    };
    // A clipped neighbour can be laid out long before its first visible frame. Start
    // its upload here instead of waiting for the finger to expose the leading edge.
    #[cfg(target_os = "ios")]
    if p.warm_image == Some(true) && let Some(image) = &img {
        image.warm();
    }
    let shown = match svg.then(|| drawn_svg(eng, n, src)).flatten() {
        Some(sized) if sized.is_ready() => Some(sized),
        Some(sized) => {
            rebuild_when_decoded(n, &sized);
            img.clone()
        }
        None => img.clone(),
    };
    let mut e = match (&shown, p.fit.as_deref()) {
        (Some(shown), Some("stretch")) => el().pixels(shown.pixels()),
        (Some(shown), _) => el().pixels_fit(shown.pixels(), fit(p)),
        (None, _) => el(),
    };
    let natural = if scaled {
        header
            .or_else(|| header_natural(eng, src).filter(valid_dim))
            .or_else(|| img.as_ref().and_then(|i| i.intrinsic_size()).filter(valid_dim))
    } else {
        img.as_ref().and_then(|i| i.intrinsic_size()).filter(valid_dim)
    };
    if svg || (scaled && (!fixed || zoom > 1.0)) {
        match natural {
            Some(natural) => {
                let cover = !matches!(p.fit.as_deref(), Some("contain")) && (dw != Dim::Auto || dh != Dim::Auto);
                track(n, natural, cover);
            }
            // Its source is still loading (an empty `src` while the host fetches the bytes):
            // keep the box it is laid out in until there is a natural size to fit into it.
            None => wait_for_natural(n),
        }
        e = e.on_layout_tx(move |s: &mut crate::windows::Win, rect: [f32; 4], tx: &mut rune::Tx| {
            tx.live_only();
            laid_out(n, s.node, rect, tx);
        });
    }
    if let Some(t) = p.tint {
        e = e.pixels_tint(t.0);
    }
    let has_ready_pixels = shown.as_ref().is_some_and(|i| i.is_ready());
    if dw == Dim::Auto && dh == Dim::Auto {
        match natural {
            Some([w, h]) => e = e.pixels_natural(w, h),
            None => {
                if let Some(img) = &img {
                    rebuild_when_decoded(n, img);
                }
            }
        }
    } else if dw == Dim::Auto || dh == Dim::Auto {
        if p.aspect.is_none() {
            // While pixels are absent or still decoding, Rune's `pixel_aspect` sees 0×0 pixels and
            // cannot size the unset side; supply the header's aspect ratio so layout resolves a
            // non-zero box (firing `on_layout_tx` to schedule the drawn-size decode). Once pixels
            // land, drop our ratio if the set side has min/max clamps so Rune's `Picture::Measured`
            // computes the exact post-clamp aspect size.
            let is_full = |s: &Option<crate::props::Size>| matches!(s, Some(crate::props::Size::Str(v)) if v == "full");
            let set_side_clamped = if dh == Dim::Auto {
                p.min_w.is_some() || (p.max_w.is_some() && !(is_full(&p.w) && is_full(&p.max_w)))
            } else {
                p.min_h.is_some() || (p.max_h.is_some() && !(is_full(&p.h) && is_full(&p.max_h)))
            };
            if let Some([w, h]) = natural {
                if !has_ready_pixels || !set_side_clamped {
                    e = e.aspect_ratio(w / h);
                }
                if !has_ready_pixels && set_side_clamped && let Some(img) = &img {
                    rebuild_when_decoded(n, img);
                }
            } else if let Some(img) = &img {
                // One side set without header dimensions: rebuild once decoded so Rune sizes from pixels.
                rebuild_when_decoded(n, img);
            }
        } else if natural.is_none() && let Some(img) = &img {
            rebuild_when_decoded(n, img);
        }
    }
    e
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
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
    // The longest side it draws at; a cover-fitted image crops its long side, so it decodes half
    // again as large to keep a wide photo's short side sharp.
    let side = |s: &Option<crate::props::Size>| match s {
        Some(crate::props::Size::Pt(v)) => Some(*v),
        _ => None,
    };
    let size = match (side(&p.w), side(&p.h)) {
        (Some(w), Some(h)) if !matches!(p.fit.as_deref(), Some("contain") | Some("stretch")) => w.max(h) * 1.5,
        (Some(w), Some(h)) => w.max(h),
        (Some(w), None) => w,
        (None, Some(h)) => h,
        (None, None) => 64.0,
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
        // One side set (a chat photo's `h` with its width left to the ratio): that side comes from
        // the decoded image, so it lays out again once the image lands rather than staying empty.
        rebuild_when_decoded(n, &img);
    }
    e
}

/// PNG animation's acTL chunk, when present, is before the first IDAT. Do not send
/// animated images through the still-image thumbnail decoder.
#[cfg_attr(any(target_os = "ios", target_os = "android"), allow(dead_code))]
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

#[cfg_attr(any(target_os = "ios", target_os = "android"), allow(dead_code))]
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

#[cfg_attr(any(target_os = "ios", target_os = "android"), allow(dead_code))]
fn square_thumbnail(n: u32, path: &str, revision: &str) -> El {
    // Wait for layout's real device scale before asking a decoder. Moving between monitors must
    // not start a guessed 1× request and then repeat the same decode at the actual scale.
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
            // Do not keep the prior image while this key decodes: this cell may be recycled
            // to a different file or to an edited revision of the same path.
            e = e.pixels_fit(img.pixels(), SurfaceFit::Fill);
        }
    }
    e.on_layout_tx(move |s: &mut crate::windows::Win, rect: [f32; 4], tx: &mut rune::Tx| {
        tx.live_only();
        let zoom = crate::engine::read(|e| e.tree.get(s.node).and_then(|node| node.props.zoom)).unwrap_or(1.0);
        let px = rect[2].max(rect[3]) * tx.scale() * zoom;
        if !px.is_finite() || px <= 0.0 { return; }
        // A few extra pixels allow fractional scales and rounding without growing the cache
        // and starting another decode for a one-pixel layout change.
        let edge = (px.ceil() as u32).clamp(1, 4096).next_multiple_of(16);
        if THUMB_EDGES.with_borrow_mut(|edges| edges.insert(n, edge)) != Some(edge) {
            RESIZED.with_borrow_mut(|nodes| nodes.push(n));
            crate::windows::wake_all();
        }
    })
}

/// What raster `<image>` `n` draws for `img`: `img` once it has decoded (or failed), until then
/// the image `n` drew before, building again when `img` lands.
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

/// Builds node `n` again once `img` has decoded, when it hasn't yet.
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

/// Nodes with an image that has decoded since they were built, and SVG images that drew at
/// another size.
pub fn decoded_since_built() -> Vec<u32> {
    IMAGES.with_borrow_mut(|images| {
        // Several zero-cost entries can finish after the last insertion, even if their nodes
        // already closed. Recheck on the existing decoder wake, not a timer or another draw.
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
    if let Some(r) = p.rotate
        && p.origin.is_none()
    {
        e = e.icon_rotation(r);
    }
    e
}

/// The fewest drawings and rasters a keyed `<vector>` keeps: more than its sender reuses keys for
/// (StellaCharacter's `KEPT_DRAWINGS`), so a key it sends alone is always still here.
const KEPT_DRAWINGS: usize = 64;

/// Least recently used entries, dropped beyond a count.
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

/// Keyed `<vector>` drawings by node (props decode off the frame thread, in send order).
static DRAWINGS: std::sync::Mutex<Option<HashMap<u32, Kept<Arc<str>>>>> = std::sync::Mutex::new(None);

/// Node `id`'s drawing `key`: `svg` when it came with one, or kept drawing `base` with `edits`
/// (`[index, text, …]` replacing its `<`-separated tags), kept for the key's next use; else the
/// one it came with before. An animated drawing cycling through the same poses (Stella's mark
/// bouncing) then sends each pose once as the few tags it moves, and its key after.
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

/// A drawing rasterized at one size: width, height and RGBA.
type Raster = (u32, u32, Arc<Vec<u8>>);

/// Rasters of `<vector svg>` drawings by drawing and size (`vector_raster_key`), shared by every
/// node: a drawing shown before (a remounted mark, a pose it loops back to, the same picture in
/// two places) shows without rasterizing again. Least recently used ones go past a byte budget.
struct Rasters {
    tick: u64,
    bytes: usize,
    items: HashMap<u64, (u64, Raster)>,
}

/// About three dozen of the mark's pose sheets at 3x.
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

/// A `<vector svg>` node's pixels and the number of the latest drawing asked of them. Each
/// request takes the next number, and a raster lands only while its request is still the latest,
/// checked and shown under one lock: the raster thread finishing an older drawing never covers
/// one asked after it, whether that came from the cache, drew inline or is still on its way.
#[derive(Clone)]
struct VectorPixels {
    pixels: rune::Pixels,
    latest: Arc<std::sync::Mutex<u64>>,
}

impl VectorPixels {
    fn new() -> Self {
        Self { pixels: rune::Pixels::new(), latest: Arc::new(std::sync::Mutex::new(0)) }
    }

    fn request(&self) -> u64 {
        let mut latest = self.latest.lock().unwrap_or_else(|e| e.into_inner());
        *latest += 1;
        *latest
    }

    fn wanted(&self, request: u64) -> bool {
        *self.latest.lock().unwrap_or_else(|e| e.into_inner()) == request
    }

    fn show(&self, request: u64, w: u32, h: u32, rgba: Vec<u8>) {
        let latest = self.latest.lock().unwrap_or_else(|e| e.into_inner());
        if *latest == request {
            self.pixels.set(w, h, rgba);
        }
    }
}

/// Shows `svg` at `px` in `into` for `request`: the raster kept for drawing `h`, else a new one,
/// kept. A request already superseded draws nothing.
fn raster_kept(n: u32, svg: &str, px: u32, h: u64, into: &VectorPixels, request: u64) {
    if !into.wanted(request) {
        return;
    }
    if let Some((w, ht, rgba)) = cached_raster(h) {
        into.show(request, w, ht, rgba.as_ref().clone());
        return;
    }
    match rune::image::svg_rgba(svg.as_bytes(), px) {
        Ok((w, ht, rgba)) => {
            keep_raster(h, (w, ht, Arc::new(rgba.clone())));
            into.show(request, w, ht, rgba);
        }
        Err(e) => eprintln!("stella-engine: vector {n}: {}", e.0),
    }
}

/// `<vector svg>`: a whole SVG document rasterized into the node's own pixels on each change
/// (gradients, clip paths, transforms), replaced in place. Its key names the drawing at its
/// size: a shared text by its id, an inline one by a hash of it.
fn vector_raster_key(svg: &str, p: &Props) -> (u32, u64) {
    let side = |s: &Option<crate::props::Size>| match s {
        Some(crate::props::Size::Pt(v)) => *v,
        _ => 0.0,
    };
    let px = (side(&p.w).max(side(&p.h)).max(16.0) * VECTOR_SCALE).round() as u32;
    let h = {
        use std::hash::{Hash, Hasher};
        let mut s = std::collections::hash_map::DefaultHasher::new();
        if p.svg_text != 0 {
            (u8::MAX, p.svg_text).hash(&mut s);
        } else {
            svg.hash(&mut s);
        }
        px.hash(&mut s);
        s.finish()
    };
    (px, h)
}

/// Vectors up to this size (an icon or Stella's mark) rasterize their next pose inline: it takes
/// well under a millisecond, and the frame the change arrives on then shows it, rather than that
/// frame and another once the raster thread is done.
const INLINE_RASTER_PX: u32 = 128;

/// Redraws a built `<vector>` with `p`'s drawing, for props that changed only the drawing. A
/// `<vector svg>` repaints its raster in place (inline when small, else on the raster thread); a
/// `<vector paths>` sets its `LiveShape`. Either already sits in the element and wakes the
/// windows showing it, so nothing else rebuilds. False when the vector hasn't been built yet, or
/// it is a cached `<vector paths>`, whose texture is redrawn by building it again.
pub fn redraw_vector(n: u32, p: &Props) -> bool {
    if let Some(svg) = p.svg.as_deref() {
        let (px, h) = vector_raster_key(svg, p);
        return RASTERS.with(|m| {
            let mut m = m.borrow_mut();
            let Some(entry) = m.get_mut(&n) else { return false };
            if entry.0 != h {
                entry.0 = h;
                let request = entry.1.request();
                if px <= INLINE_RASTER_PX {
                    raster_kept(n, svg, px, h, &entry.1, request);
                } else {
                    raster_later(n, svg.to_owned(), px, h, entry.1.clone(), request);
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

/// `<vector svg>`: a whole SVG document rasterized into the node's own pixels (gradients, clip
/// paths, transforms), replaced in place on each change.
fn vector_svg(n: u32, svg: &str, p: &Props) -> El {
    let (px, h) = vector_raster_key(svg, p);
    let pixels = RASTERS.with(|m| {
        let mut m = m.borrow_mut();
        let first = !m.contains_key(&n);
        let entry = m.entry(n).or_insert_with(|| (0, VectorPixels::new()));
        if entry.0 != h {
            entry.0 = h;
            let request = entry.1.request();
            // The first picture draws with the node; a change (an animated drawing's next pose)
            // rasterizes off the frame thread and lands on a later frame.
            if first || (p.svg_key.is_some() && px <= INLINE_RASTER_PX) {
                raster_kept(n, svg, px, h, &entry.1, request);
            } else {
                raster_later(n, svg.to_owned(), px, h, entry.1.clone(), request);
            }
        }
        entry.1.pixels.clone()
    });
    el().pixels(&pixels)
}

/// SVG changes waiting for the raster thread, latest per node.
struct RasterQueue {
    jobs: std::sync::Mutex<HashMap<u32, (String, u32, u64, VectorPixels, u64)>>,
    ready: std::sync::Condvar,
}

fn raster_later(n: u32, svg: String, px: u32, h: u64, into: VectorPixels, request: u64) {
    if let Some((w, ht, rgba)) = cached_raster(h) {
        return into.show(request, w, ht, rgba.as_ref().clone());
    }
    static QUEUE: std::sync::OnceLock<Option<Arc<RasterQueue>>> = std::sync::OnceLock::new();
    let queue = QUEUE.get_or_init(|| {
        let q = Arc::new(RasterQueue { jobs: std::sync::Mutex::new(HashMap::new()), ready: std::sync::Condvar::new() });
        let worker = q.clone();
        let spawned = std::thread::Builder::new().name("stella-vector".into()).spawn(move || loop {
            let (n, (svg, px, h, into, request)) = {
                let mut jobs = worker.jobs.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if let Some(&n) = jobs.keys().next() {
                        break (n, jobs.remove(&n).unwrap());
                    }
                    jobs = worker.ready.wait(jobs).unwrap_or_else(|e| e.into_inner());
                }
            };
            raster_kept(n, &svg, px, h, &into, request);
        });
        match spawned {
            Ok(_) => Some(q),
            Err(e) => {
                eprintln!("stella-engine: vector thread: {e}");
                None
            }
        }
    });
    let Some(queue) = queue else { return raster_kept(n, &svg, px, h, &into, request) };
    queue.jobs.lock().unwrap_or_else(|e| e.into_inner()).insert(n, (svg, px, h, into, request));
    queue.ready.notify_one();
}

const VECTOR_SCALE: f32 = 2.0;

/// `<vector>`: an SVG document rasterized, or SVG paths drawn as a Rune shape that redraws in
/// place. With `cache` the paths are drawn into a texture once and that is shown until they
/// change: a fill is one instance per triangle, each shading its whole bounding box, so a drawing
/// of a few hundred shapes is otherwise thousands of overlapping instances on every frame.
pub fn vector(n: u32, p: &Props) -> El {
    if let Some(svg) = p.svg.as_deref() {
        return vector_svg(n, svg, p);
    }
    let shape = paths_shape(p);
    if p.cache {
        SHAPES.with(|m| m.borrow_mut().remove(&n));
        return rune::canvas(shape).cache();
    }
    let live = SHAPES.with(|m| {
        let mut m = m.borrow_mut();
        let live = m.entry(n).or_default();
        live.set(shape);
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

/// `<video>` on the phone: the app's own player (Android's ExoPlayer, which Rune lacks; iOS's
/// AVPlayer in Playback.swift, which can carry the clip on in Picture in Picture), driven from the
/// JS as `<audio>` is (mobile-rune/js/audio-host.ts), decodes into the node's surface
/// (mobile-rune/engine/src/mobile/video.rs) and the element only draws it.
#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn video(n: u32, p: &Props) -> El {
    if p.src.is_none() {
        return el();
    }
    crate::video::element(n, fit(p))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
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
                pl
            }
        }
    });
    player.set_muted(p.muted);
    player.set_volume(p.volume.unwrap_or(1.0).clamp(0.0, 1.0));
    player.set_looping(p.loop_media);
    el().video(&player, fit(p))
}

/// `<audio>`: a player with no picture, loaded at mount so its duration is known before it plays.
/// The phone plays it through the app's own player instead, driven by the JS straight from the
/// element (mobile-rune/js/audio-host.ts), so it keeps going while the engine draws nothing.
#[cfg(any(target_os = "ios", target_os = "android"))]
pub fn audio(_n: u32, _p: &Props) -> El {
    el()
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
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
                pl
            }
        }
    });
    player.set_muted(p.muted);
    player.set_volume(p.volume.unwrap_or(1.0).clamp(0.0, 1.0));
    player.set_looping(p.loop_media);
    el()
}

pub fn player(n: u32) -> Option<Player> {
    PLAYERS.with(|m| m.borrow().get(&n).map(|(_, p)| p.clone()))
}

pub fn forget(n: u32) {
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
    TRACKED.with(|t| t.borrow_mut().remove(&n));
    LAID.with(|l| l.borrow_mut().remove(&n));
    WAITING.with(|w| w.borrow_mut().remove(&n));
}

pub fn markdown(n: u32, p: &Props) -> El {
    crate::markdown::build(n, p)
}

/// `media.probe {path, poster?: {width, height, out}}`, off the UI thread: a clip's length (and
/// picture size), as a `<video>` reads its metadata, and with `poster` a frame from 0.6 s in (a
/// quarter into a shorter clip) cover-cropped to that box and saved as JPEG at `out`, as master's
/// offscreen probe draws it.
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
