//! `<video>` on the phone: the app's own player (android/.../Videos.kt, an ExoPlayer per element;
//! ios/StellaRune/Playback.swift, an AVPlayer per element) driven from the JS like `<audio>`
//! (js/audio-host.ts) hands each picture here, into the element's [`NativeSurface`]: Android's as
//! decoded planes over JNI (`android.rs`), iOS's as the CVPixelBuffer itself, no copy (`ffi.rs`
//! `sme_video_pixel_buffer`). Rune draws it
//! like any other picture, so the video rides its box's springs, the viewer's paging and swipe-down,
//! corners and clipping, under the controls the UI paints over it, frame for frame.
//!
//! Rune's media crate has no Android player (its `unsupported` backend), so the engine never makes a
//! `rune::Player` for a phone `<video>` here: the element is only a surface, and the player, its
//! transport and its sound (audio focus, the media session's pause on a call) are the app's.
//!
//! Frames arrive on the player's frame thread as YUV 4:2:0 planes in whatever layout the decoder
//! wrote (NV12, NV21 or planar, any strides), are packed into NV12, turned upright when the track
//! is rotated (a phone's portrait recording), and replace the surface's picture (latest wins).
//! Before a clip plays, the app pushes a still of its first frame (`still`), so a paused or
//! never-played clip shows its picture without holding a decoder.

// iOS hands over whole CVPixelBuffers (`pixel_buffer`); the plane packing below is Android's.
#![cfg_attr(target_os = "ios", allow(dead_code))]

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use rune::native_surface::{ByteFrame, ColorGamut, ColorInfo, Format, Matrix, Transfer};
use rune::{Color, El, Live, NativeSurface, SurfaceFit, el};

/// A node's picture, and what tells Rune a new one is in.
///
/// Rune repaints a surface whose picture changed only on a frame that paints anyway (its own
/// players drive that); a phone `<video>`'s node is memoized and nothing else about it changes.
/// So each new picture also flips `tick`, a live border colour bound to the element that is
/// transparent either way: a paint-only change that wakes just this window to draw the frame,
/// with no rebuild, and the picture's own revision redraws its rect.
///
/// The slot lives exactly as long as the mounted node: the element holds its surface, so a node
/// whose clip changes (a new `src` is a new player) keeps the same surface and only its `owner`,
/// the player whose pictures it takes, changes. A picture or a clear from any other player (one
/// that was let go, whose last frames are still in flight) is dropped.
#[derive(Clone)]
struct Slot {
    surface: NativeSurface,
    tick: Live<Color>,
    odd: Arc<AtomicBool>,
    owner: Arc<AtomicU64>,
}

impl Slot {
    fn owned(&self, owner: u64) -> bool {
        self.owner.load(Ordering::Acquire) == owner
    }

    fn push(&self, frame: ByteFrame) -> Result<(), String> {
        self.surface.push_bytes(frame, FRAME_ID.fetch_add(1, Ordering::Relaxed))?;
        self.wake();
        Ok(())
    }

    fn wake(&self) {
        let odd = !self.odd.fetch_xor(true, Ordering::AcqRel);
        self.tick.snap(if odd { TICK_ODD } else { Color::TRANSPARENT });
    }
}

const TICK_ODD: Color = Color { r: 1.0, g: 1.0, b: 1.0, a: 0.0 };

fn slots() -> &'static Mutex<HashMap<u32, Slot>> {
    static S: OnceLock<Mutex<HashMap<u32, Slot>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

static FRAME_ID: AtomicU64 = AtomicU64::new(1);

/// Node `n`'s picture, made by whichever comes first: the element or its player's claim.
fn slot(n: u32) -> Slot {
    let mut m = slots().lock().unwrap_or_else(|e| e.into_inner());
    m.entry(n)
        .or_insert_with(|| Slot {
            surface: NativeSurface::new(),
            tick: Live::new(Color::TRANSPARENT),
            odd: Arc::new(AtomicBool::new(false)),
            owner: Arc::new(AtomicU64::new(0)),
        })
        .clone()
}

/// Node `n`'s slot if `owner` is the player it takes pictures from. Never makes one: a picture
/// for a node that left the tree (or that another player took over) goes nowhere.
fn owned(n: u32, owner: u64) -> Option<Slot> {
    slots().lock().unwrap_or_else(|e| e.into_inner()).get(&n).filter(|s| s.owned(owner)).cloned()
}

/// The `<video>` element: its newest picture, fitted in its box.
pub fn element(n: u32, fit: SurfaceFit) -> El {
    let s = slot(n);
    el().native_surface(&s.surface, fit).live_border(&s.tick)
}

/// Player `owner` (Videos.kt) now plays into node `n`: from here only its pictures are shown there.
/// The picture already up stays until its first one (a remount, a `src` that became its link).
pub fn claim(n: u32, owner: u64) {
    slot(n).owner.store(owner, Ordering::Release);
}

/// The node left the tree: the only place its slot goes.
pub fn forget(n: u32) {
    slots().lock().unwrap_or_else(|e| e.into_inner()).remove(&n);
}

/// Player `owner` was let go (or its clip moved to another node): its picture on `n` goes, unless
/// another player has taken the node since.
pub fn clear(n: u32, owner: u64) {
    if let Some(s) = owned(n, owner) {
        s.owner.store(0, Ordering::Release);
        s.surface.clear();
        s.wake();
    }
}

/// iOS: player `owner`'s next picture for node `n`, a CVPixelBufferRef (NV12 or BGRA, IOSurface
/// backed) shown as it is. The surface retains it; the caller keeps its own reference.
///
/// # Safety
/// `raw` is a live CVPixelBufferRef its producer (AVPlayerItemVideoOutput) won't write again.
#[cfg(target_os = "ios")]
#[allow(unsafe_code)]
pub unsafe fn pixel_buffer(n: u32, owner: u64, raw: *mut std::ffi::c_void) -> Result<(), String> {
    let Some(slot) = owned(n, owner) else { return Ok(()) };
    // SAFETY: the caller hands a live CVPixelBufferRef that nothing writes any more.
    let buffer = unsafe { rune::native_surface::macos::PixelBuffer::from_raw(raw)? };
    slot.surface.push(buffer, FRAME_ID.fetch_add(1, Ordering::Relaxed))?;
    slot.wake();
    Ok(())
}

/// One plane of a decoded picture as the decoder laid it out.
pub struct Plane {
    pub ptr: *const u8,
    pub len: usize,
    pub row: usize,
    pub pixel: usize,
}

impl Plane {
    #[inline]
    fn at(&self, x: usize, y: usize) -> Option<usize> {
        let i = y.checked_mul(self.row)?.checked_add(x.checked_mul(self.pixel)?)?;
        (i < self.len).then_some(i)
    }
}

/// How the clip's YUV maps to colour: the track's matrix (`bt601`) and range (`full`).
pub struct Yuv {
    pub bt601: bool,
    pub full: bool,
}

/// A decoded YUV 4:2:0 picture's visible `w`×`h` at (`left`, `top`), packed into NV12 and turned
/// upright by `rotation` (degrees clockwise), into node `n`'s surface.
#[allow(clippy::too_many_arguments)]
pub fn frame(n: u32, owner: u64, y: &Plane, u: &Plane, v: &Plane, left: usize, top: usize, w: usize, h: usize, rotation: i32, color: Yuv) -> Result<(), String> {
    let Some(slot) = owned(n, owner) else { return Ok(()) };
    // NV12 needs even sides: an odd last row or column is left out.
    let (left, top) = (left & !1, top & !1);
    let (w, h) = (w & !1, h & !1);
    if w == 0 || h == 0 || y.pixel != 1 {
        return Err("no picture".into());
    }
    // Every byte read below must lie in its plane.
    if y.at(left + w - 1, top + h - 1).is_none() || u.at(left / 2 + w / 2 - 1, top / 2 + h / 2 - 1).is_none() || v.at(left / 2 + w / 2 - 1, top / 2 + h / 2 - 1).is_none() {
        return Err("plane smaller than its picture".into());
    }
    let mut luma = vec![0u8; w * h];
    let mut chroma = vec![0u8; w * h / 2];
    // SAFETY: every index read is bounds-checked above against each plane's length.
    unsafe {
        for row in 0..h {
            let src = y.ptr.add((top + row) * y.row + left);
            std::ptr::copy_nonoverlapping(src, luma.as_mut_ptr().add(row * w), w);
        }
        let (cw, ch) = (w / 2, h / 2);
        let nv12 = u.pixel == 2 && v.pixel == 2 && u.row == v.row && v.ptr == u.ptr.wrapping_add(1);
        for row in 0..ch {
            let out = chroma.as_mut_ptr().add(row * w);
            let ub = u.ptr.add((top / 2 + row) * u.row + (left / 2) * u.pixel);
            let vb = v.ptr.add((top / 2 + row) * v.row + (left / 2) * v.pixel);
            if nv12 {
                // U and V interleaved as NV12 already: the row is U's bytes, its last V one past them.
                std::ptr::copy_nonoverlapping(ub, out, w - 1);
                *out.add(w - 1) = *vb.add((cw - 1) * 2);
            } else {
                for x in 0..cw {
                    *out.add(2 * x) = *ub.add(x * u.pixel);
                    *out.add(2 * x + 1) = *vb.add(x * v.pixel);
                }
            }
        }
    }
    let (luma, chroma, w, h) = upright(luma, chroma, w, h, rotation);
    let format = if color.full { Format::Nv12Full } else { Format::Nv12Video };
    let color = ColorInfo {
        matrix: if color.bt601 { Matrix::Bt601 } else { Matrix::Bt709 },
        transfer: Transfer::Bt709,
        gamut: ColorGamut::Srgb,
    };
    slot.push(ByteFrame { width: w as u32, height: h as u32, format, color, planes: [luma, chroma] })
}

/// NV12 planes turned `rotation` degrees clockwise.
fn upright(luma: Vec<u8>, chroma: Vec<u8>, w: usize, h: usize, rotation: i32) -> (Vec<u8>, Vec<u8>, usize, usize) {
    let quarter = rotation.rem_euclid(360) / 90;
    if quarter == 0 {
        return (luma, chroma, w, h);
    }
    let (ow, oh) = if quarter == 2 { (w, h) } else { (h, w) };
    let mut y = vec![0u8; w * h];
    rotate(&luma, &mut y, w, h, quarter, |p: &[u8], i| p[i], |o: &mut [u8], i, v| o[i] = v);
    let mut c = vec![0u8; w * h / 2];
    // Chroma as one plane of (U, V) pairs at half size.
    rotate(&chroma, &mut c, w / 2, h / 2, quarter, |p: &[u8], i| [p[2 * i], p[2 * i + 1]], |o: &mut [u8], i, v: [u8; 2]| {
        o[2 * i] = v[0];
        o[2 * i + 1] = v[1];
    });
    (y, c, ow, oh)
}

/// Copies a `w`×`h` plane into `out` turned `quarter` quarter turns clockwise, in tiles so both
/// sides stay in cache.
fn rotate<T: Copy>(src: &[u8], out: &mut [u8], w: usize, h: usize, quarter: i32, get: impl Fn(&[u8], usize) -> T, put: impl Fn(&mut [u8], usize, T)) {
    const TILE: usize = 32;
    let ow = if quarter == 2 { w } else { h };
    for ty in (0..h).step_by(TILE) {
        for tx in (0..w).step_by(TILE) {
            for y in ty..(ty + TILE).min(h) {
                for x in tx..(tx + TILE).min(w) {
                    let (ox, oy) = match quarter {
                        1 => (h - 1 - y, x),
                        2 => (w - 1 - x, h - 1 - y),
                        _ => (y, w - 1 - x),
                    };
                    put(out, oy * ow + ox, get(src, y * w + x));
                }
            }
        }
    }
}

/// A still of the clip (its first frame) as RGBA rows of `stride` bytes, into node `n`'s surface.
pub fn still(n: u32, owner: u64, rgba: &[u8], w: usize, h: usize, stride: usize) -> Result<(), String> {
    let Some(slot) = owned(n, owner) else { return Ok(()) };
    if w == 0 || h == 0 || stride < w * 4 || rgba.len() < stride * (h - 1) + w * 4 {
        return Err("no picture".into());
    }
    let mut bgra = vec![0u8; w * h * 4];
    for row in 0..h {
        let src = &rgba[row * stride..row * stride + w * 4];
        let out = &mut bgra[row * w * 4..(row + 1) * w * 4];
        for (o, s) in out.chunks_exact_mut(4).zip(src.chunks_exact(4)) {
            o.copy_from_slice(&[s[2], s[1], s[0], 255]);
        }
    }
    slot.push(ByteFrame { width: w as u32, height: h as u32, format: Format::Bgra, color: ColorInfo::default(), planes: [bgra, Vec::new()] })
}