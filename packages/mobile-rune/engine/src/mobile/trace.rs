//! Frame trace for measurements: where each drawn frame's main-thread time went and how long
//! each React commit and input took to reach the screen. The recording is off unless the app
//! starts one (`sme_trace_start`). The last tick's numbers are always kept (`sme_last_tick`, a
//! handful of clock reads per frame) for the app's lag recorder, which runs in every build.

use std::cell::Cell;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use serde_json::json;

static ON: AtomicBool = AtomicBool::new(false);

#[inline]
pub fn on() -> bool {
    ON.load(Ordering::Relaxed)
}

thread_local! {
    static POLL_US: Cell<u32> = const { Cell::new(0) };
    static DRAIN_US: Cell<u32> = const { Cell::new(0) };
    static VIEW_US: Cell<u32> = const { Cell::new(0) };
    static OPS: Cell<u32> = const { Cell::new(0) };
}

fn us(t: Instant) -> u32 {
    t.elapsed().as_micros().min(u32::MAX as u128) as u32
}

/// Starts a span, for `poll_done` / `drain_done` / `view_done`.
#[inline]
pub fn begin() -> Option<Instant> {
    Some(Instant::now())
}

/// What the compositor drew on the last frame (`fx.rs`): how much there was to draw, the part of
/// a frame's cost the clock reads above cannot name.
#[derive(Clone, Copy, Default)]
pub struct Render {
    /// Effect sites on screen (glass, blur, shimmer, lit surfaces).
    pub effects: u32,
    /// Distinct effect layers behind them.
    pub effect_layers: u32,
    /// Instances in the frame's draw list.
    pub instances: u32,
    /// Offscreen layer targets alive and the extra render passes they took this frame.
    pub layer_targets: u32,
    pub layer_passes: u32,
    pub layer_mb: u32,
    /// The compositor asked for another frame (an effect is moving).
    pub fx_animating: bool,
    /// Screens of pixels the draw list covers, by what draws them (`areas`); zero unless a
    /// recording is on.
    pub areas: [f32; AREAS],
}

/// How many kinds `areas` tells apart, and their names (the recording's `area_*` columns).
pub const AREAS: usize = 8;
const AREA_NAMES: [&str; AREAS] = ["area_rect", "area_shadow", "area_glyph", "area_outline", "area_gradient", "area_image", "area_layer", "area_other"];

/// Screens of pixels each kind of instance covers (its rect inside its clip and the target):
/// what the fragment stage has to shade, whatever clock the GPU runs at.
pub fn areas(instances: &[rune::render::Instance], size: (u32, u32)) -> [f32; AREAS] {
    use rune::render::Kind;
    let (w, h) = (size.0 as f32, size.1 as f32);
    let mut out = [0f32; AREAS];
    for i in instances {
        let Some(kind) = i.kind() else { continue };
        let slot = match kind {
            Kind::Rect => 0,
            Kind::Shadow | Kind::Inset => 1,
            Kind::Glyph => if i.radii[3] > 0.0 { 3 } else { 2 },
            Kind::Gradient | Kind::Radial => 4,
            Kind::Image => 5,
            Kind::Layer => 6,
            Kind::LayerEnd | Kind::Effect | Kind::BackdropBlur => continue,
            _ => 7,
        };
        let x0 = i.rect[0].max(i.clip[0]).max(0.0);
        let y0 = i.rect[1].max(i.clip[1]).max(0.0);
        let x1 = (i.rect[0] + i.rect[2]).min(i.clip[2]).min(w);
        let y1 = (i.rect[1] + i.rect[3]).min(i.clip[3]).min(h);
        if x1 > x0 && y1 > y0 {
            out[slot] += (x1 - x0) * (y1 - y0);
        }
    }
    let screen = (w * h).max(1.0);
    out.map(|a| a / screen)
}

thread_local! {
    static RENDER: Cell<Render> = const { Cell::new(Render { effects: 0, effect_layers: 0, instances: 0, layer_targets: 0, layer_passes: 0, layer_mb: 0, fx_animating: false, areas: [0.0; AREAS] }) };
    static LAST: Cell<SmeTick> = const { Cell::new(SmeTick { total_us: 0, stage_us: 0, acquire_us: 0, update_us: 0, poll_us: 0, drain_us: 0, view_us: 0, prepare_us: 0, encode_us: 0, submit_us: 0, sync_us: 0, ops: 0, effects: 0, effect_layers: 0, instances: 0, layer_targets: 0, layer_passes: 0, layer_mb: 0, nodes: 0, flags: 0 }) };
}

pub fn render(r: Render) {
    RENDER.with(|c| c.set(r));
}

/// The last display-link tick, for the app (`sme_last_tick`). Times in microseconds.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct SmeTick {
    pub total_us: u32,
    pub stage_us: u32,
    pub acquire_us: u32,
    pub update_us: u32,
    pub poll_us: u32,
    pub drain_us: u32,
    pub view_us: u32,
    pub prepare_us: u32,
    pub encode_us: u32,
    pub submit_us: u32,
    pub sync_us: u32,
    /// Bridge ops applied in this tick (React commits reaching the engine).
    pub ops: u32,
    pub effects: u32,
    pub effect_layers: u32,
    pub instances: u32,
    pub layer_targets: u32,
    pub layer_passes: u32,
    pub layer_mb: u32,
    /// Elements in the engine's tree.
    pub nodes: u32,
    /// 1 drew, 2 animating (asked for the next tick), 4 an effect is moving.
    pub flags: u32,
}

pub fn last() -> SmeTick {
    LAST.with(|c| c.get())
}

pub fn poll_done(t: Option<Instant>) {
    if let Some(t) = t {
        POLL_US.with(|c| c.set(c.get().saturating_add(us(t))));
    }
}

pub fn drain_done(t: Option<Instant>, ops: usize) {
    if let Some(t) = t {
        DRAIN_US.with(|c| c.set(c.get().saturating_add(us(t))));
        OPS.with(|c| c.set(c.get().saturating_add(ops as u32)));
    }
}

pub fn view_done(t: Option<Instant>) {
    if let Some(t) = t {
        VIEW_US.with(|c| c.set(c.get().saturating_add(us(t))));
    }
}

/// `cont`: the tick before asked for this one (it was animating), so the gap between them is the
/// display's; a tick after a rest follows a wake, and its gap is idle time, not a missed frame.
const COLUMNS: [&str; 20] = ["at", "total", "stage", "acquire", "update", "poll", "drain", "view", "prepare", "encode", "submit", "sync", "ops", "drew", "cont", "effects", "instances", "layer_targets", "layer_passes", "nodes"];
/// What the frame asked of the GPU since the frame before (`work`), after `COLUMNS`: counts, then
/// megapixels read in, cleared, written out and copied, kilobytes uploaded, and GPU microseconds
/// of the command buffers that completed (the frame before's, mostly).
const WORK_COLUMNS: [&str; 11] = ["cmdbufs", "passes", "draws", "drawn", "pipelines", "load_mpx", "clear_mpx", "store_mpx", "copy_mpx", "upload_kb", "gpu_us"];

/// The GPU work totals now (`rune_gpu::work`), as the columns above.
fn work_now() -> [f64; 11] {
    #[cfg(target_vendor = "apple")]
    {
        let w = rune_gpu::work::totals();
        let mpx = |n: u64| n as f64 / 1e6;
        [w.command_buffers as f64, w.passes as f64, w.draws as f64, w.instances as f64, w.pipelines as f64, mpx(w.load_px), mpx(w.clear_px), mpx(w.store_px), mpx(w.copy_px), w.upload_bytes as f64 / 1024.0, rune_gpu::work::gpu_busy_us() as f64]
    }
    #[cfg(not(target_vendor = "apple"))]
    {
        [0.0; 11]
    }
}

thread_local! {
    static WORK: Cell<[f64; 11]> = const { Cell::new([0.0; 11]) };
}

const ROW: usize = 20 + 11 + AREAS;

#[derive(Default)]
struct Rec {
    frames: Vec<[f64; ROW]>,
    commits: Vec<serde_json::Value>,
}

static REC: Mutex<Option<Rec>> = Mutex::new(None);

pub fn start() {
    *REC.lock().unwrap_or_else(|e| e.into_inner()) = Some(Rec { frames: Vec::with_capacity(4096), commits: Vec::with_capacity(1024) });
    WORK.with(|c| c.set(work_now()));
    ASKED.store(false, Ordering::Relaxed);
    ON.store(true, Ordering::Relaxed);
}

/// Ends the recording and returns it as JSON.
pub fn stop() -> String {
    ON.store(false, Ordering::Relaxed);
    let rec = REC.lock().unwrap_or_else(|e| e.into_inner()).take().unwrap_or_default();
    let columns: Vec<&str> = COLUMNS.iter().chain(WORK_COLUMNS.iter()).chain(AREA_NAMES.iter()).copied().collect();
    let frames: Vec<&[f64]> = rec.frames.iter().map(|f| f.as_slice()).collect();
    json!({ "columns": columns, "frames": frames, "commits": rec.commits }).to_string()
}

/// Times in microseconds of one display-link tick (`sme_frame`).
pub struct Tick {
    pub total: u32,
    pub stage: u32,
    pub sync: u32,
    pub drew: bool,
    /// It asked for the next tick right away.
    pub animating: bool,
    pub phases: rune::embed::FramePhases,
}

static ASKED: AtomicBool = AtomicBool::new(false);

pub fn frame(t: Tick) {
    #[cfg(target_vendor = "apple")]
    if t.drew {
        rune_gpu::work::mark("--- frame");
    }
    let (poll, drain, view, ops) = (POLL_US.with(|c| c.replace(0)), DRAIN_US.with(|c| c.replace(0)), VIEW_US.with(|c| c.replace(0)), OPS.with(|c| c.replace(0)));
    let r = RENDER.with(|c| c.get());
    let nodes = crate::engine::read(|e| e.tree.nodes.len()) as u32;
    LAST.with(|c| {
        c.set(SmeTick {
            total_us: t.total,
            stage_us: t.stage,
            acquire_us: t.phases.acquire_us,
            update_us: t.phases.update_us,
            poll_us: poll,
            drain_us: drain,
            view_us: view,
            prepare_us: t.phases.prepare_us,
            encode_us: t.phases.encode_us,
            submit_us: t.phases.submit_us,
            sync_us: t.sync,
            ops,
            effects: r.effects,
            effect_layers: r.effect_layers,
            instances: r.instances,
            layer_targets: r.layer_targets,
            layer_passes: r.layer_passes,
            layer_mb: r.layer_mb,
            nodes,
            flags: u32::from(t.drew) | (u32::from(t.animating) << 1) | (u32::from(r.fx_animating) << 2),
        })
    });
    if !on() {
        return;
    }
    let at = crate::metrics::epoch_ms();
    let commits = if t.drew { crate::metrics::METRICS.lock().unwrap_or_else(|e| e.into_inner()).take_commits(at, 3000.0) } else { Vec::new() };
    let mut guard = REC.lock().unwrap_or_else(|e| e.into_inner());
    let cont = ASKED.swap(t.animating, Ordering::Relaxed);
    let Some(rec) = guard.as_mut() else { return };
    let p = t.phases;
    let now = work_now();
    let before = WORK.with(|c| c.replace(now));
    let mut row = [0f64; ROW];
    for k in 0..11 {
        row[20 + k] = now[k] - before[k];
    }
    for k in 0..AREAS {
        row[31 + k] = r.areas[k] as f64;
    }
    let head = [
        at,
        t.total as f64,
        t.stage as f64,
        p.acquire_us as f64,
        p.update_us as f64,
        poll as f64,
        drain as f64,
        view as f64,
        p.prepare_us as f64,
        p.encode_us as f64,
        p.submit_us as f64,
        t.sync as f64,
        ops as f64,
        if t.drew { 1.0 } else { 0.0 },
        if cont { 1.0 } else { 0.0 },
        r.effects as f64,
        r.instances as f64,
        r.layer_targets as f64,
        r.layer_passes as f64,
        nodes as f64,
    ];
    row[..20].copy_from_slice(&head);
    rec.frames.push(row);
    for (generation, ack, t0, kind, received, applied, ev) in commits {
        let mut v = json!({
            "gen": generation, "kind": kind, "frame_at": at,
            "t0_to_frame_ms": at - t0, "bridge_ms": received - t0,
            "apply_wait_ms": applied - received, "applied_to_frame_ms": at - applied,
        });
        if let Some((name, input, sent)) = ev {
            v["event"] = json!(name);
            v["ack"] = json!(ack);
            v["input_to_frame_ms"] = json!(at - input);
            v["ts_roundtrip_ms"] = json!(received - sent);
        }
        rec.commits.push(v);
    }
}
