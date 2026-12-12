//! C owns driver objects and calls into run-time-loaded libraries. All handles
//! (including EGL current context) stay on one thread. Only compressed bytes
//! cross threads; no encoding job can queue behind another one.
use std::ffi::{CStr, c_char, c_void};
use std::os::fd::IntoRawFd;
use std::ptr::null_mut;
use std::time::{Duration, Instant};

use super::{portal::Remote, software::Software};
use anyhow::{Context, Result, bail, ensure};

type Handle = *mut c_void;
#[repr(C)]
#[derive(Default)]
pub(super) struct Frame {
    pixels: *const u8,
    modifier: u64,
    age_ns: u64,
    width: u32,
    height: u32,
    pub format: u32,
    planes: u32,
    fd: [i32; 4],
    offset: [u32; 4],
    stride: [u32; 4],
}
impl Frame {
    pub fn pixels(&self) -> Result<(&[u8], u32)> {
        ensure!(!self.pixels.is_null(), "The encoder needs a memory buffer");
        // capture_next validated offset, stride and height against the mapping.
        let stride = self.stride[0];
        Ok((
            unsafe { std::slice::from_raw_parts(self.pixels, stride as usize * self.height as usize) },
            stride,
        ))
    }
    pub fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }
}
unsafe extern "C" {
    fn capture_probe() -> i32;
    fn capture_open(fd: i32, node: u32, serial: u64, fps: u32, gl: Handle, va: bool) -> Handle;
    fn capture_next(c: Handle, timeout: i32, frame: *mut Frame) -> i32;
    fn capture_shm(c: Handle) -> i32;
    fn capture_close(c: Handle);
    fn gl_open() -> Handle;
    fn gl_close(g: Handle);
    fn gl_output(g: Handle, w: u32, h: u32) -> u32;
    fn gl_name(g: Handle) -> *const c_char;
    fn gl_blit(g: Handle, frame: *const Frame, x: u32, y: u32, w: u32, h: u32) -> bool;
    fn nv_open(texture: u32, w: u32, h: u32, fps: u32, bps: u32, status: *mut i32) -> Handle;
    fn nv_encode(n: Handle, key: bool, bytes: *mut u8, cap: u32) -> i32;
    fn nv_rate(n: Handle, bps: u32) -> i32;
    fn nv_close(n: Handle);
    fn va_open(w: u32, h: u32, fps: u32, bps: u32) -> Handle;
    fn va_name(v: Handle) -> *const c_char;
    fn va_blit(v: Handle, frame: *const Frame, x: u32, y: u32, w: u32, h: u32) -> bool;
    fn va_upload(v: Handle, y: *const u8, u: *const u8, v_plane: *const u8) -> bool;
    fn va_encode(v: Handle, key: bool, bytes: *mut u8, cap: u32) -> i32;
    fn va_rate(v: Handle, bps: u32);
    fn va_close(v: Handle);
}

#[derive(Clone, Copy)]
pub(super) struct Format {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}
impl Format {
    pub fn bps(self) -> u32 {
        let pixels = self.width * self.height * self.fps;
        (2_500_000.0 * (pixels as f64 / (1920.0 * 1080.0 * 30.0)).powf(0.75)).clamp(600_000.0, 6_000_000.0) as u32
    }
    fn new(w: u32, h: u32, max_h: u32, fps: u32) -> Self {
        let scale = 1f64
            .min(max_h as f64 / h as f64)
            .min((max_h * 16 / 9) as f64 / w as f64);
        let even = |v: u32| ((v as f64 * scale) as u32 & !1).max(16);
        Self {
            width: even(w),
            height: even(h),
            fps,
        }
    }
    fn fit(self, frame: &Frame) -> (u32, u32, u32, u32) {
        let scale = (self.width as f64 / frame.width as f64).min(self.height as f64 / frame.height as f64);
        let w = (frame.width as f64 * scale).round().clamp(1., self.width as f64) as u32;
        let h = (frame.height as f64 * scale).round().clamp(1., self.height as f64) as u32;
        ((self.width - w) / 2, (self.height - h) / 2, w, h)
    }
}

struct Graphics(Handle);
impl Drop for Graphics {
    fn drop(&mut self) {
        unsafe { gl_close(self.0) }
    }
}
struct Capture(Handle);
impl Drop for Capture {
    fn drop(&mut self) {
        unsafe { capture_close(self.0) }
    }
}

enum Backend {
    Nv(Handle),
    Va(Handle, Box<super::software::Scale>),
    Sw(Box<Software>),
}
impl Drop for Backend {
    fn drop(&mut self) {
        unsafe {
            match self {
                Self::Nv(n) => nv_close(*n),
                Self::Va(v, _) => va_close(*v),
                _ => {}
            }
        }
    }
}
struct Encoder {
    backend: Backend,
    name: String,
    format: Format,
    packet: Vec<u8>,
}

// Diagnostic override used to verify the floor independently of the drivers.
fn allowed(name: &str) -> bool {
    std::env::var("STELLA_SCREEN_SHARE_ENCODER").map_or(true, |s| s == name)
}
fn graphics() -> Graphics {
    Graphics(if allowed("nvenc") {
        unsafe { gl_open() }
    } else {
        null_mut()
    })
}
fn va_available() -> bool {
    allowed("vaapi")
        && std::fs::read_dir("/dev/dri").is_ok_and(|entries| {
            entries
                .flatten()
                .any(|e| e.file_name().as_encoded_bytes().starts_with(b"renderD"))
        })
}
impl Encoder {
    fn open(gl: &Graphics, format: Format, hardware: bool) -> Result<Self> {
        let Format {
            width: w,
            height: h,
            fps,
        } = format;
        let bps = format.bps();
        let init = |backend, name| -> Result<Self> {
            let mut enc = Self {
                backend,
                name,
                format,
                packet: Vec::with_capacity(4 * 1024 * 1024),
            };
            // Some drivers advertise H.264 but reject Baseline or the actual
            // surface size. Verify a black IDR, not just library presence.
            let packet = enc.encode(true)?;
            let sps = openh264::nal_units(&packet)
                .filter_map(nal)
                .find(|n| n[0] & 31 == 7)
                .context("missing H.264 SPS")?;
            ensure!(
                sps.len() >= 4 && sps[1] == 66 && sps[2] & 0x40 != 0,
                "not H.264 Constrained Baseline"
            );
            Ok(enc)
        };
        if hardware && !gl.0.is_null() {
            let mut status = -1;
            let n = unsafe { nv_open(gl_output(gl.0, w, h), w, h, fps, bps, &mut status) };
            if !n.is_null() {
                let name = unsafe { CStr::from_ptr(gl_name(gl.0)) }.to_string_lossy();
                match init(Backend::Nv(n), format!("NVENC ({name})")) {
                    Ok(nv) => return Ok(nv),
                    Err(e) => eprintln!("NVENC: {e:#}"),
                }
            } else {
                eprintln!("NVENC open failed ({status})");
            }
        }
        if hardware && va_available() {
            let v = unsafe { va_open(w, h, fps, bps) };
            if !v.is_null() {
                let name = unsafe { CStr::from_ptr(va_name(v)) }.to_string_lossy();
                let scale = Box::new(super::software::Scale::new(w, h));
                match init(Backend::Va(v, scale), format!("VA-API ({name})")) {
                    Ok(va) => return Ok(va),
                    Err(e) => eprintln!("VA-API: {e:#}"),
                }
            }
        }
        ensure!(allowed("software"), "The requested hardware encoder is unavailable");
        init(
            Backend::Sw(Box::new(Software::new(format)?)),
            "software (openh264)".into(),
        )
    }
    fn prepare(&mut self, gl: &Graphics, f: &Frame) -> Result<()> {
        let rect @ (x, y, w, h) = self.format.fit(f);
        match &mut self.backend {
            Backend::Nv(_) => ensure!(unsafe { gl_blit(gl.0, f, x, y, w, h) }, "GPU import failed"),
            Backend::Va(v, _) if f.pixels.is_null() => {
                ensure!(unsafe { va_blit(*v, f, x, y, w, h) }, "VA-API import failed")
            }
            Backend::Va(v, scale) => {
                scale.update(f, rect)?;
                let planes = scale.yuv.to_fixed();
                ensure!(
                    unsafe {
                        va_upload(
                            *v,
                            planes.y_plane.as_ptr(),
                            planes.u_plane.as_ptr(),
                            planes.v_plane.as_ptr(),
                        )
                    },
                    "VA-API upload failed"
                );
            }
            Backend::Sw(sw) => sw.scale.update(f, rect)?,
        }
        Ok(())
    }
    fn encode(&mut self, key: bool) -> Result<Vec<u8>> {
        let dst = self.packet.as_mut_ptr();
        let capacity = self.packet.capacity() as u32;
        let len = unsafe {
            match &mut self.backend {
                Backend::Nv(n) => nv_encode(*n, key, dst, capacity),
                Backend::Va(v, _) => va_encode(*v, key, dst, capacity),
                Backend::Sw(sw) => return sw.encode(key),
            }
        };
        ensure!(
            len > 0 && len as u32 <= capacity,
            "{} failed to encode ({len})",
            self.name
        );
        unsafe { self.packet.set_len(len as usize) };
        Ok(self.packet.clone())
    }
    fn rate(&mut self, bps: u32) -> Result<()> {
        match &mut self.backend {
            Backend::Nv(n) => ensure!(unsafe { nv_rate(*n, bps) } == 0, "NVENC bitrate change failed"),
            Backend::Va(v, _) => unsafe { va_rate(*v, bps) },
            Backend::Sw(sw) => sw.rate(bps)?,
        }
        Ok(())
    }
}
fn nal(unit: &[u8]) -> Option<&[u8]> {
    unit.strip_prefix(&[0, 0, 0, 1])
        .or_else(|| unit.strip_prefix(&[0, 0, 1]))
        .filter(|n| !n.is_empty())
}
pub(super) fn is_keyframe(packet: &[u8]) -> bool {
    openh264::nal_units(packet).filter_map(nal).any(|n| n[0] & 31 == 5)
}
pub(super) fn probe() -> Result<()> {
    match unsafe { capture_probe() } {
        -1 => bail!("The PipeWire library is missing"),
        0 => bail!("Cannot connect to PipeWire"),
        _ => {}
    }
    let gl = graphics();
    Encoder::open(
        &gl,
        Format {
            width: 640,
            height: 360,
            fps: 30,
        },
        true,
    )
    .context("No usable H.264 encoder")?;
    Ok(())
}

pub(super) struct Video {
    // Drop the session before its registered GL texture, and PipeWire before EGL.
    encoder: Option<Encoder>,
    capture: Capture,
    gl: Graphics,
    fps: u32,
    max_height: u32,
    pub description: String,
    pub count: u64,
    memory_only: bool,
}
impl Video {
    pub fn open(remote: Remote, fps: u32, max_height: u32) -> Result<Self> {
        let gl = graphics();
        let capture = Capture(unsafe {
            capture_open(
                remote.fd.into_raw_fd(),
                remote.node,
                remote.serial.unwrap_or(0),
                fps,
                gl.0,
                va_available(),
            )
        });
        ensure!(!capture.0.is_null(), "Cannot capture the selected screen with PipeWire");
        Ok(Self {
            encoder: None,
            capture,
            gl,
            fps,
            max_height,
            description: String::new(),
            count: 0,
            memory_only: false,
        })
    }
    pub fn info(&self) -> Option<(Format, &str)> {
        self.encoder.as_ref().map(|e| (e.format, e.name.as_str()))
    }
    pub fn next(&mut self, wait: i32) -> Result<Option<Instant>> {
        let mut f = Frame::default();
        match unsafe { capture_next(self.capture.0, wait, &mut f) } {
            0 => return Ok(None),
            1 => (),
            _ => bail!("The shared window or screen closed"),
        }
        let captured = Instant::now() - Duration::from_nanos(f.age_ns);
        let dma = f.pixels.is_null();
        // A producer may have several old DMA buffers queued while the
        // graph negotiates the SHM format. They are not usable anymore.
        if dma && self.memory_only {
            return Ok(None);
        }
        if self.encoder.is_none() {
            self.encoder = Some(Encoder::open(
                &self.gl,
                Format::new(f.width, f.height, self.max_height, self.fps),
                true,
            )?);
        }
        let enc = self.encoder.as_mut().unwrap();
        if let Err(error) = enc.prepare(&self.gl, &f) {
            if dma && !self.memory_only {
                // Multi-GPU and tiled layouts are not always importable. Keep
                // the grant and renegotiate SHM on the same PipeWire stream.
                ensure!(
                    unsafe { capture_shm(self.capture.0) } >= 0,
                    "Cannot switch to memory capture"
                );
                self.memory_only = true;
                return Ok(None);
            }
            if dma || matches!(enc.backend, Backend::Sw(_)) {
                return Err(error);
            }
            *enc = Encoder::open(&self.gl, enc.format, false)?;
            enc.prepare(&self.gl, &f)?;
        }
        self.count += 1;
        if self.count == 1 || (self.memory_only && !self.description.contains("SHM")) {
            self.description = format!("{}x{} {}", f.width, f.height, if dma { "DMA-BUF" } else { "SHM" });
        }
        Ok(Some(captured))
    }
    pub fn encode(&mut self, key: bool) -> Result<Vec<u8>> {
        self.encoder.as_mut().context("No capture yet")?.encode(key)
    }
    pub fn rate(&mut self, bps: u32) -> Result<()> {
        self.encoder.as_mut().context("No capture yet")?.rate(bps)
    }
}
