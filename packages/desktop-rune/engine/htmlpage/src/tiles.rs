//! Page-thread display list cache for vertical viewport scrolling. A row's address
//! is in the layer's own pixel grid, never relative to the current scroll offset.
//! An unchanged row keeps its allocation all the way to the compositor.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use anyrender::{BoxShadowGeometry, ImageRenderer, PaintScene, Scene, recording::RenderCommand as Cmd};
use anyrender_vello_cpu::VelloCpuImageRenderer;
use blitz_dom::BaseDocument;
pub use blitz_paint::{ScrollException, ScrollMotion};
use kurbo::{Affine, Rect, Shape};

#[derive(Clone, Debug)]
pub struct Tile {
    pub motion: ScrollMotion,
    /// Layer-local origin in CSS pixels, before applying motion.
    pub x: f32,
    pub y: f32,
    /// Native pixel dimensions and straight-alpha RGBA.
    pub width: u32,
    pub height: u32,
    pub bytes: Arc<[u8]>,
}

#[derive(Clone, Debug)]
pub struct TileFrame {
    pub changed: bool,
    /// The document canvas flattened over the browser default.
    pub background: [u8; 3],
    /// Back to front; the embedder supplies the canvas colour underneath.
    pub tiles: Vec<Tile>,
    /// Hit regions and motions use Blitz's physical pixels.
    pub exceptions: Vec<ScrollException>,
    /// Covered document interval in CSS pixels.
    pub y_min: f64,
    pub y_max: f64,
}

#[derive(Default)]
pub struct Tiles {
    window: Option<Window>,
    cache: Vec<Cached>,
    background: [u8; 3],
    exceptions: Vec<ScrollException>,
    renderer: Option<(u32, u32, VelloCpuImageRenderer)>,
}

struct Cached {
    rect: Rect,
    canvas: Option<[u8; 3]>,
    motion: ScrollMotion,
    // One copy of each recorded command, even for images/paths spanning many rows.
    scene: Arc<Scene>,
    indices: Vec<usize>,
    bytes: Arc<[u8]>,
}

#[derive(Clone, Copy, PartialEq)]
struct Window {
    width: f64,
    height: f64,
    scale: f64,
    step: f64,
    page: f64,
    lead: f64,
    top: f64,
    bottom: f64,
}

impl Window {
    fn new(doc: &BaseDocument, w: u32, h: u32, scale: f32, tight: bool) -> Option<Self> {
        let scroll = doc.viewport_scroll();
        if w == 0 || h == 0 || w > u16::MAX as u32 || h > u16::MAX as u32 || scroll.x != 0.0 {
            return None;
        }
        let (width, height, scale) = (f64::from(w), f64::from(h), f64::from(scale));
        // Use Blitz's user-scrollable range (including body overflow propagation),
        // not the root box size: a tall overflow:hidden page is not a scroller.
        let max_y = doc.viewport_scroll_max_y();
        let page = height + max_y * scale;
        if max_y <= 0.0 || !page.is_finite() || scale <= 0.0 {
            return None;
        }
        // Stay below Vello's worker-pool threshold. Whole multiples of its four-pixel
        // strips keep text, shadows and bilinear sampling in phase across boundaries.
        // During tight resize, keep a fixed strip height so atlas shelf bands and
        // tile counts stay constant as width varies while splitting across worker cores.
        let step = if tight {
            224.0
        } else {
            f64::from((512 * 1024 / w).clamp(64, 512) & !31)
        };
        let lead = if tight { 0.0 } else { (6_000_000.0 / width).clamp(height * 0.9, height * 1.25) };
        let y = scroll.y * scale;
        let top = ((y - lead) / step).floor().max(0.0) * step;
        let bottom = (((y + height + lead) / step).ceil() * step).min(page);
        Some(Self {
            width,
            height,
            scale,
            step,
            page,
            lead,
            top,
            bottom,
        })
    }

    // Invert the motion at both ends of the covered scroll range. This includes
    // e.g. a pinned header whose original box lies far above the document band.
    fn band(self, motion: ScrollMotion) -> Rect {
        let a = -motion.translation_y(self.top);
        let b = -motion.translation_y(self.bottom - self.height);
        let guard = match motion {
            ScrollMotion::Document | ScrollMotion::Fixed => 0.0,
            _ => self.scale, // sticky offsets snap to CSS pixels
        };
        let top = ((a.min(b) - guard) / self.step).floor() * self.step;
        let bottom = ((a.max(b) + self.height + guard) / self.step).ceil() * self.step;
        Rect::new(0.0, top, self.width, bottom)
    }
}

impl Tiles {
    /// True while a scroll-only update (in CSS pixels) needs no new paint list.
    pub fn covers(&self, scroll_y: f64) -> bool {
        let Some(w) = self.window else { return false };
        if w.lead <= 0.0 {
            return false;
        }
        let y = scroll_y * w.scale;
        let reserve = w.lead * 0.65;
        y >= w.top
            && y + w.height <= w.bottom + 1e-6
            && (w.top == 0.0 || y - w.top >= reserve)
            && (w.bottom == w.page || w.bottom - y - w.height >= reserve)
    }

    pub fn is_tight(&self) -> bool {
        self.window.is_some_and(|w| w.lead <= 0.0)
    }

    /// None selects the existing viewport renderer. Never retain stale coverage
    /// across that transition, even if the next pump is another pure scroll.
    pub fn update(&mut self, doc: &mut BaseDocument, w: u32, h: u32, scale: f32, dark: bool, tight: bool) -> Option<TileFrame> {
        let frame = self.paint(doc, w, h, scale, dark, tight);
        if frame.is_none() {
            *self = Self::default();
        }
        frame
    }

    fn paint(&mut self, doc: &BaseDocument, w: u32, h: u32, scale: f32, dark: bool, tight: bool) -> Option<TileFrame> {
        let window = Window::new(doc, w, h, scale, tight)?;
        let recording = blitz_paint::paint_scroll_scene(doc, window.scale, w, h, window.top, window.bottom)?;
        let [r, g, b, a] = recording
            .background
            .unwrap_or(peniko::Color::TRANSPARENT)
            .premultiply()
            .to_rgba8()
            .to_u8_array();
        let background = [r, g, b].map(|c| if dark { c } else { c.saturating_add(255 - a) });
        let mut changed =
            self.window != Some(window) || self.exceptions != recording.exceptions || self.background != background;
        let mut old: Vec<_> = std::mem::take(&mut self.cache).into_iter().enumerate().collect();
        struct Pending {
            rect: Rect,
            width: u32,
            height: u32,
            canvas: Option<[u8; 3]>,
            motion: ScrollMotion,
            scene: Arc<Scene>,
            indices: Vec<usize>,
            bytes: Option<Arc<[u8]>>,
        }
        let mut pending: Vec<Pending> = Vec::new();
        let mut miss_indices: Vec<usize> = Vec::new();
        // Also bound stacking/overlap: hundreds of full-window planes must not
        // multiply the working set. Fall back before allocating their pixels.
        let mut pixels = (u64::from(w) * u64::from(h) * 5).clamp(4_000_000, 32_000_000);
        for (index, layer) in recording.layers.into_iter().enumerate() {
            let scene = Arc::new(layer.scene);
            let motion = layer.motion;
            let canvas = (index == 0 && motion == ScrollMotion::Document).then_some(background);
            let band = window.band(motion);
            let rows = split(&scene, band, window.step)?;
            for row in rows {
                let Some(bounds) = row.bounds else { continue };
                // Preserve one renderer size for dense flow, but never allocate a
                // page-wide surface just to display a small floating button.
                let rect = if motion == ScrollMotion::Document && bounds.area() >= row.rect.area() * 0.6 {
                    row.rect
                } else {
                    bounds.expand()
                };
                let (width, height) = (rect.width() as u32, rect.height() as u32);
                pixels = pixels.checked_sub(u64::from(width) * u64::from(height))?;
                if pending.len() >= 192 {
                    return None;
                }
                let indices = row.indices;
                let hit = old.iter().position(|(_, t)| {
                    t.rect == rect
                        && t.canvas == canvas
                        && t.indices.len() == indices.len()
                        && t.indices
                            .iter()
                            .zip(&indices)
                            .all(|(&i, &j)| same_command(&t.scene.commands[i], &scene.commands[j]))
                });
                // Consume hits once. Two identical overlapping layers can change
                // independently later; they must not alias a mutable GPU image.
                let bytes = if let Some(i) = hit {
                    let (before, t) = old.swap_remove(i);
                    changed |= before != pending.len() || t.motion != motion;
                    Some(t.bytes)
                } else {
                    changed = true;
                    miss_indices.push(pending.len());
                    None
                };
                pending.push(Pending {
                    rect,
                    width,
                    height,
                    canvas,
                    motion,
                    scene: scene.clone(),
                    indices,
                    bytes,
                });
            }
        }
        if miss_indices.len() == 1 {
            let idx = miss_indices[0];
            let p = &pending[idx];
            let bytes = try_raster_with(&mut self.renderer, &p.scene, &p.indices, p.rect, p.canvas)?;
            pending[idx].bytes = Some(bytes);
        } else if miss_indices.len() > 1 {
            let jobs: Vec<RasterJob> = miss_indices
                .iter()
                .map(|&idx| {
                    let p = &pending[idx];
                    RasterJob {
                        scene: p.scene.clone(),
                        indices: p.indices.clone(),
                        rect: p.rect,
                        canvas: p.canvas,
                    }
                })
                .collect();
            let results = tile_pool().run_batch(jobs, &mut self.renderer)?;
            for (idx, bytes) in miss_indices.into_iter().zip(results) {
                pending[idx].bytes = Some(bytes);
            }
        }
        let mut cache = Vec::with_capacity(pending.len());
        let mut tiles = Vec::with_capacity(pending.len());
        for p in pending {
            let bytes = p.bytes?;
            tiles.push(Tile {
                motion: p.motion,
                x: (p.rect.x0 / window.scale) as f32,
                y: (p.rect.y0 / window.scale) as f32,
                width: p.width,
                height: p.height,
                bytes: bytes.clone(),
            });
            cache.push(Cached {
                rect: p.rect,
                canvas: p.canvas,
                motion: p.motion,
                scene: p.scene,
                indices: p.indices,
                bytes,
            });
        }
        changed |= !old.is_empty();
        self.background = background;
        self.cache = cache;
        self.window = Some(window);
        self.exceptions.clone_from(&recording.exceptions);
        Some(TileFrame {
            changed,
            background,
            tiles,
            exceptions: recording.exceptions,
            y_min: window.top / window.scale,
            y_max: window.bottom / window.scale,
        })
    }
}

fn try_raster_with(
    slot: &mut Option<(u32, u32, VelloCpuImageRenderer)>,
    scene: &Scene,
    indices: &[usize],
    rect: Rect,
    canvas: Option<[u8; 3]>,
) -> Option<Arc<[u8]>> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        raster_with(slot, scene, indices, rect, canvas)
    })) {
        Ok(Some(bytes)) => Some(bytes),
        Ok(None) | Err(_) => {
            *slot = None;
            None
        }
    }
}

fn raster_with(
    slot: &mut Option<(u32, u32, VelloCpuImageRenderer)>,
    scene: &Scene,
    indices: &[usize],
    rect: Rect,
    canvas: Option<[u8; 3]>,
) -> Option<Arc<[u8]>> {
    let (width, height) = (rect.width() as u32, rect.height() as u32);
    let (w, h, renderer) = slot.get_or_insert_with(|| (width, height, VelloCpuImageRenderer::new(width, height)));
    if (*w, *h) != (width, height) {
        renderer.resize(width, height);
        (*w, *h) = (width, height);
    }
    renderer.reset();
    let mut tile = Scene::new();
    tile.commands.extend(indices.iter().map(|&i| scene.commands[i].clone()));
    // SAFETY: zero is a valid u8. Render into the final allocation, not an
    // intermediate Vec that would need copying into an Arc for every row.
    let mut bytes: Arc<[u8]> = unsafe { Arc::new_zeroed_slice(width as usize * height as usize * 4).assume_init() };
    let dst = Arc::get_mut(&mut bytes)?;
    renderer.render(
        |p| {
            if let Some([r, g, b]) = canvas {
                p.fill(
                    peniko::Fill::NonZero,
                    Affine::IDENTITY,
                    peniko::Color::from_rgb8(r, g, b),
                    None,
                    &Rect::new(0., 0., rect.width(), rect.height()),
                    anyrender::AntiAliasing::Enabled,
                );
            }
            tile.replay(p, Affine::translate((-rect.x0, -rect.y0)));
        },
        dst,
    );
    if canvas.is_none() {
        for px in dst.as_chunks_mut::<4>().0 {
            let a = u16::from(px[3]);
            if a != 0 && a != 255 {
                for c in &mut px[..3] {
                    *c = ((u16::from(*c) * 255 + a / 2) / a).min(255) as u8;
                }
            }
        }
    }
    Some(bytes)
}

struct RasterJob {
    scene: Arc<Scene>,
    indices: Vec<usize>,
    rect: Rect,
    canvas: Option<[u8; 3]>,
}

struct Batch {
    outputs: Mutex<Vec<Option<Arc<[u8]>>>>,
    remaining: Mutex<usize>,
    failed: AtomicBool,
    done: Condvar,
}

struct JobGuard {
    batch: Arc<Batch>,
    completed: bool,
}

impl Drop for JobGuard {
    fn drop(&mut self) {
        if !self.completed {
            self.batch.failed.store(true, Ordering::Release);
        }
        let mut rem = self.batch.remaining.lock().unwrap_or_else(|e| e.into_inner());
        *rem = rem.saturating_sub(1);
        if *rem == 0 {
            self.batch.done.notify_all();
        }
    }
}

struct WorkerGuard {
    pool: Arc<TilePool>,
}

impl Drop for WorkerGuard {
    fn drop(&mut self) {
        self.pool.live_workers.fetch_sub(1, Ordering::AcqRel);
    }
}

struct TilePool {
    queue: Mutex<VecDeque<(JobGuard, usize, RasterJob)>>,
    wake: Condvar,
    live_workers: AtomicUsize,
}

impl TilePool {
    fn new(workers: usize) -> Arc<Self> {
        let pool = Arc::new(Self {
            queue: Mutex::new(VecDeque::new()),
            wake: Condvar::new(),
            live_workers: AtomicUsize::new(0),
        });
        for i in 0..workers {
            let p = pool.clone();
            pool.live_workers.fetch_add(1, Ordering::AcqRel);
            let spawn = std::thread::Builder::new()
                .name(format!("html-tile-{i}"))
                .spawn(move || {
                    let _worker_guard = WorkerGuard { pool: p.clone() };
                    let mut renderer: Option<(u32, u32, VelloCpuImageRenderer)> = None;
                    loop {
                        let task = {
                            let mut q = p.queue.lock().unwrap_or_else(|e| e.into_inner());
                            while q.is_empty() {
                                q = p.wake.wait(q).unwrap_or_else(|e| e.into_inner());
                            }
                            q.pop_front()
                        };
                        let Some((mut guard, slot_idx, job)) = task else { continue };
                        if let Some(bytes) = try_raster_with(&mut renderer, &job.scene, &job.indices, job.rect, job.canvas) {
                            guard.batch.outputs.lock().unwrap_or_else(|e| e.into_inner())[slot_idx] = Some(bytes);
                            guard.completed = true;
                        }
                    }
                });
            if spawn.is_err() {
                pool.live_workers.fetch_sub(1, Ordering::AcqRel);
            }
        }
        pool
    }

    fn run_batch(
        &self,
        jobs: Vec<RasterJob>,
        local_renderer: &mut Option<(u32, u32, VelloCpuImageRenderer)>,
    ) -> Option<Vec<Arc<[u8]>>> {
        let total = jobs.len();
        let mut iter = jobs.into_iter();
        let Some(first) = iter.next() else {
            return Some(Vec::new());
        };
        if self.live_workers.load(Ordering::Acquire) == 0 {
            let mut out = Vec::with_capacity(total);
            out.push(try_raster_with(local_renderer, &first.scene, &first.indices, first.rect, first.canvas)?);
            for job in iter {
                out.push(try_raster_with(local_renderer, &job.scene, &job.indices, job.rect, job.canvas)?);
            }
            return Some(out);
        }
        let worker_count = total - 1;
        let batch = Arc::new(Batch {
            outputs: Mutex::new(vec![None; total]),
            remaining: Mutex::new(worker_count),
            failed: AtomicBool::new(false),
            done: Condvar::new(),
        });
        {
            let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
            for (offset, job) in iter.enumerate() {
                q.push_back((JobGuard { batch: batch.clone(), completed: false }, offset + 1, job));
            }
            self.wake.notify_all();
        }
        if let Some(first_bytes) = try_raster_with(local_renderer, &first.scene, &first.indices, first.rect, first.canvas) {
            batch.outputs.lock().unwrap_or_else(|e| e.into_inner())[0] = Some(first_bytes);
        } else {
            batch.failed.store(true, Ordering::Release);
        }
        loop {
            let rem = batch.remaining.lock().unwrap_or_else(|e| e.into_inner());
            if *rem == 0 {
                break;
            }
            if self.live_workers.load(Ordering::Acquire) == 0 {
                drop(rem);
                let drained: Vec<_> = {
                    let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
                    q.drain(..).collect()
                };
                for (mut guard, slot_idx, job) in drained {
                    if let Some(bytes) = try_raster_with(local_renderer, &job.scene, &job.indices, job.rect, job.canvas) {
                        guard.batch.outputs.lock().unwrap_or_else(|e| e.into_inner())[slot_idx] = Some(bytes);
                        guard.completed = true;
                    }
                }
                let rem = batch.remaining.lock().unwrap_or_else(|e| e.into_inner());
                if *rem == 0 {
                    break;
                }
                return None;
            }
            let _ = batch.done.wait_timeout(rem, std::time::Duration::from_millis(10));
        }
        if batch.failed.load(Ordering::Acquire) {
            return None;
        }
        let mut outputs = batch.outputs.lock().unwrap_or_else(|e| e.into_inner());
        outputs.drain(..).collect::<Option<Vec<Arc<[u8]>>>>()
    }
}

fn tile_pool() -> &'static Arc<TilePool> {
    static POOL: OnceLock<Arc<TilePool>> = OnceLock::new();
    POOL.get_or_init(|| {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get().saturating_sub(1).clamp(2, 8))
            .unwrap_or(3);
        TilePool::new(workers)
    })
}

/// At fractional scale a degenerate border arc can contain a non-finite point.
/// Such fills compare unequal even to themselves. Compare the coordinates by
/// bits in that case only: never alter geometry, elide a draw, or approximate
/// the equality of two different paints.
fn same_command(a: &Cmd, b: &Cmd) -> bool {
    if a == b {
        return true;
    }
    let (Cmd::Fill(a), Cmd::Fill(b)) = (a, b) else { return false };
    let pts = |a: &kurbo::Point, b: &kurbo::Point| a.x.to_bits() == b.x.to_bits() && a.y.to_bits() == b.y.to_bits();
    use kurbo::PathEl::*;
    a.fill == b.fill
        && a.transform == b.transform
        && a.brush == b.brush
        && a.brush_transform == b.brush_transform
        && a.anti_aliasing == b.anti_aliasing
        && a.shape.elements().len() == b.shape.elements().len()
        && a.shape.is_nan()
        && a.shape.elements().iter().zip(b.shape.elements()).all(|(a, b)| match (a, b) {
            (MoveTo(p), MoveTo(q)) | (LineTo(p), LineTo(q)) => pts(p, q),
            (QuadTo(p, r), QuadTo(q, s)) => pts(p, q) && pts(r, s),
            (CurveTo(p, r, t), CurveTo(q, s, u)) => pts(p, q) && pts(r, s) && pts(t, u),
            (ClosePath, ClosePath) => true,
            _ => false,
        })
}

struct Row {
    rect: Rect,
    bounds: Option<Rect>,
    indices: Vec<usize>,
    depth: usize,
}

/// Bin draws once, rather than replaying (or invalidating) the entire band per
/// tile. A clip/group is opened lazily, on its first draw in that row. Thus a
/// new clip elsewhere in the page cannot invalidate unrelated rows.
fn split(scene: &Scene, band: Rect, step: f64) -> Option<Vec<Row>> {
    let count = (band.height() / step) as usize;
    if count == 0 || count > 192 || !band.is_finite() {
        return None;
    }
    let mut rows: Vec<_> = (0..count)
        .map(|i| {
            let y = band.y0 + i as f64 * step;
            Row {
                rect: Rect::new(0.0, y, band.x1, y + step),
                bounds: None,
                indices: Vec::new(),
                depth: 0,
            }
        })
        .collect();
    let mut stack: Vec<(usize, Rect)> = Vec::new();
    for (index, cmd) in scene.commands.iter().enumerate() {
        let clip = stack.last().map_or(band, |&(_, r)| r);
        let bounds = match cmd {
            Cmd::PushClipLayer(c) => {
                stack.push((
                    index,
                    clip.intersect(c.transform.transform_rect_bbox(c.clip.bounding_box())),
                ));
                continue;
            }
            Cmd::PushLayer(c) => {
                if c.blend.is_destructive() {
                    return None;
                }
                stack.push((
                    index,
                    clip.intersect(c.transform.transform_rect_bbox(c.clip.bounding_box())),
                ));
                continue;
            }
            Cmd::PushMaskLayer(c) => {
                // An empty mask still clears what was painted before it.
                for row in &mut rows {
                    if row.depth == stack.len() && row.bounds.is_some() {
                        row.indices.push(index);
                        row.depth += 1;
                    }
                }
                stack.push((
                    index,
                    clip.intersect(c.transform.transform_rect_bbox(c.clip.bounding_box())),
                ));
                continue;
            }
            Cmd::PopLayer => {
                stack.pop()?;
                for row in &mut rows {
                    if row.depth > stack.len() {
                        row.indices.push(index);
                        row.depth -= 1;
                    }
                }
                continue;
            }
            Cmd::Fill(c) => c.transform.transform_rect_bbox(c.shape.bounding_box()),
            Cmd::Stroke(c) => {
                let pad = stroke_pad(&c.style);
                c.transform
                    .transform_rect_bbox(c.shape.bounding_box().inflate(pad, pad))
            }
            Cmd::BoxShadow(c) => {
                // Vello evaluates this shadow analytically at each pixel (no
                // neighbour sampling). Its area already includes the blur tail.
                let geometry = BoxShadowGeometry::new(&c.box_shape, c.offset, c.spread, c.std_dev, c.kind);
                c.transform.transform_rect_bbox(geometry.area.bounding_box())
            }
            Cmd::GlyphRun(c) => {
                let Some(first) = c.glyphs.first() else { continue };
                let origin = kurbo::Point::new(first.x.into(), first.y.into());
                let mut run = Rect::from_points(origin, origin);
                for glyph in &c.glyphs[1..] {
                    run = run.union_pt((f64::from(glyph.x), f64::from(glyph.y)));
                }
                // Glyph positions are baselines, not ink boxes. Include overhang,
                // combining marks, synthesized styles and per-glyph transforms.
                let stroke = match &c.style {
                    peniko::Style::Stroke(style) => stroke_pad(style),
                    peniko::Style::Fill(_) => 0.0,
                };
                let pad = 2.5 * f64::from(c.font_size) + c.embolden.hypot() + stroke;
                let ink = c
                    .glyph_transform
                    .unwrap_or_default()
                    .transform_rect_bbox(Rect::new(-pad, -pad, pad, pad));
                c.transform.transform_rect_bbox(Rect::new(
                    run.x0 + ink.x0,
                    run.y0 + ink.y0,
                    run.x1 + ink.x1,
                    run.y1 + ink.y1,
                ))
            }
        };
        let bounds = bounds.inflate(1.0, 1.0).intersect(clip);
        if bounds.area() <= 0.0 {
            continue;
        }
        let first = ((bounds.y0 - band.y0) / step).floor() as usize;
        let end = ((bounds.y1 - band.y0) / step).ceil() as usize;
        for row in rows.get_mut(first..end)? {
            let paint = bounds.intersect(row.rect);
            row.bounds = Some(row.bounds.map_or(paint, |r| r.union(paint)));
            row.indices.extend(stack[row.depth..].iter().map(|&(i, _)| i));
            row.depth = stack.len();
            row.indices.push(index);
        }
    }
    stack.is_empty().then_some(rows)
}

fn stroke_pad(stroke: &kurbo::Stroke) -> f64 {
    0.5 * stroke.width * stroke.miter_limit.max(2.0)
}
