use std::io::{Cursor, Write as _};
use std::path::{Path, PathBuf};

use image::{DynamicImage, ImageDecoder as _, ImageFormat, ImageReader, RgbaImage};

use crate::error::{NodeError, Result};

pub enum Source<'a> {
    Bytes(&'a [u8]),
    Path(&'a str),
}

pub struct Probe {
    pub width: u32,
    pub height: u32,
    pub format: &'static str,
    pub orientation: u8,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Fit {
    Fill,
    Contain,
    Cover,
    Inside,
}

impl Fit {
    pub fn parse(s: &str) -> Fit {
        match s {
            "fill" => Fit::Fill,
            "cover" => Fit::Cover,
            "inside" => Fit::Inside,
            _ => Fit::Contain,
        }
    }
}

#[derive(Default)]
pub struct Ops {
    pub resize: Option<(u32, u32, Option<Fit>)>,
    pub rotate: i32,
    pub flip_x: bool,
    pub flip_y: bool,
    pub crop: Option<(u32, u32, u32, u32)>,
    /// (pad, min height, tolerance): cut the rows below the last one that differs from pixel (0,0).
    pub trim_bottom: Option<(u32, u32, u32)>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum OutFormat {
    Png,
    Jpeg,
    Webp,
}

impl OutFormat {
    pub fn parse(s: &str) -> Result<OutFormat> {
        Ok(match s {
            "png" => OutFormat::Png,
            "jpeg" | "jpg" => OutFormat::Jpeg,
            "webp" => OutFormat::Webp,
            _ => {
                return Err(NodeError::type_error(
                    "ERR_INVALID_ARG_VALUE",
                    format!("Unsupported image output format: {s}"),
                ));
            }
        })
    }
}

fn img_err(e: impl std::fmt::Display) -> NodeError {
    NodeError::new("ERR_IMAGE_DECODE", e.to_string())
}

fn format_name(f: ImageFormat) -> &'static str {
    match f {
        ImageFormat::Png => "png",
        ImageFormat::Jpeg => "jpeg",
        ImageFormat::WebP => "webp",
        ImageFormat::Gif => "gif",
        ImageFormat::Bmp => "bmp",
        ImageFormat::Ico => "ico",
        ImageFormat::Tiff => "tiff",
        ImageFormat::Avif => "avif",
        _ => "unknown",
    }
}

fn read_source(src: &Source) -> Result<std::borrow::Cow<'static, [u8]>> {
    Ok(match src {
        Source::Bytes(b) => std::borrow::Cow::Owned(b.to_vec()),
        Source::Path(p) => std::borrow::Cow::Owned(
            std::fs::read(p).map_err(|e| NodeError::io(&e, "open", Some(p), None))?,
        ),
    })
}

fn reader(bytes: &[u8]) -> Result<ImageReader<Cursor<&[u8]>>> {
    ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(img_err)
}

/// Header-only: dimensions, format and EXIF orientation without decoding pixels.
pub fn probe(src: &Source) -> Option<Probe> {
    let bytes = match src {
        Source::Bytes(b) => std::borrow::Cow::Borrowed(*b),
        Source::Path(p) => std::borrow::Cow::Owned(std::fs::read(p).ok()?),
    };
    let r = reader(&bytes).ok()?;
    let format = format_name(r.format()?);
    let mut decoder = r.into_decoder().ok()?;
    let (width, height) = decoder.dimensions();
    let orientation = decoder.orientation().map_or(1, |o| o.to_exif());
    Some(Probe {
        width,
        height,
        format,
        orientation,
    })
}

fn decode_oriented(bytes: &[u8]) -> Result<DynamicImage> {
    let mut decoder = reader(bytes)?.into_decoder().map_err(img_err)?;
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut img = DynamicImage::from_decoder(decoder).map_err(img_err)?;
    img.apply_orientation(orientation);
    Ok(img)
}

pub struct Rgba {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

pub fn decode_rgba(src: &Source) -> Result<Rgba> {
    let bytes = read_source(src)?;
    let img = decode_oriented(&bytes)?.into_rgba8();
    Ok(Rgba {
        width: img.width(),
        height: img.height(),
        data: img.into_raw(),
    })
}

pub fn encode_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    format: OutFormat,
    quality: u8,
) -> Result<Vec<u8>> {
    let img = RgbaImage::from_raw(width, height, rgba.to_vec()).ok_or_else(|| {
        NodeError::range_error(
            "ERR_OUT_OF_RANGE",
            "RGBA buffer does not match width × height × 4",
        )
    })?;
    encode(&DynamicImage::ImageRgba8(img), format, quality)
}

fn encode(img: &DynamicImage, format: OutFormat, quality: u8) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    match format {
        OutFormat::Png => img.write_with_encoder(image::codecs::png::PngEncoder::new_with_quality(
            &mut out,
            image::codecs::png::CompressionType::Fast,
            image::codecs::png::FilterType::Adaptive,
        )),
        OutFormat::Jpeg => {
            img.to_rgb8()
                .write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(
                    &mut out,
                    quality.clamp(1, 100),
                ))
        }
        OutFormat::Webp if quality >= 100 => img
            .to_rgba8()
            .write_with_encoder(image::codecs::webp::WebPEncoder::new_lossless(&mut out)),
        OutFormat::Webp => return webp_lossy(&img.to_rgba8(), quality),
    }
    .map_err(|e| NodeError::new("ERR_IMAGE_ENCODE", e.to_string()))?;
    Ok(out)
}

fn webp_lossy(img: &image::RgbaImage, quality: u8) -> Result<Vec<u8>> {
    let (w, h) = img.dimensions();
    let fail = || NodeError::new("ERR_IMAGE_ENCODE", "WebP encoding failed");
    let (w, h) = (
        i32::try_from(w).map_err(|_| fail())?,
        i32::try_from(h).map_err(|_| fail())?,
    );
    let mut ptr: *mut u8 = std::ptr::null_mut();
    // SAFETY: `img` holds w*h RGBA pixels with stride 4*w; libwebp allocates `ptr` (released with WebPFree).
    let len = unsafe {
        libwebp_sys::WebPEncodeRGBA(
            img.as_ptr(),
            w,
            h,
            w * 4,
            f32::from(quality.max(1)),
            &mut ptr,
        )
    };
    if len == 0 || ptr.is_null() {
        return Err(fail());
    }
    // SAFETY: libwebp returned `len` initialised bytes at `ptr`.
    let out = unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec();
    // SAFETY: `ptr` came from WebPEncodeRGBA and is freed once.
    unsafe { libwebp_sys::WebPFree(ptr.cast()) };
    Ok(out)
}

fn fit_size(w: u32, h: u32, tw: u32, th: u32, fit: Fit) -> (u32, u32) {
    let (sx, sy) = (tw as f64 / w as f64, th as f64 / h as f64);
    let s = match fit {
        Fit::Cover => sx.max(sy),
        _ => sx.min(sy),
    };
    (
        ((w as f64 * s).round() as u32).max(1),
        ((h as f64 * s).round() as u32).max(1),
    )
}

/// The first row (counted from the top, plus one) below which every pixel matches pixel (0,0) within
/// `tolerance` (sum of the RGB channel differences; alpha ignored); 0 when the whole image does.
pub fn drawn_bottom(img: &DynamicImage, tolerance: u32) -> u32 {
    let rgba;
    let px = match img.as_rgba8() {
        Some(p) => p,
        None => {
            rgba = img.to_rgba8();
            &rgba
        }
    };
    let (w, h) = px.dimensions();
    if w == 0 || h == 0 {
        return 0;
    }
    let raw = px.as_raw();
    let bg = [raw[0] as i32, raw[1] as i32, raw[2] as i32];
    let stride = w as usize * 4;
    for y in (0..h as usize).rev() {
        let row = &raw[y * stride..(y + 1) * stride];
        let drawn = row.as_chunks::<4>().0.iter().any(|p| {
            ((p[0] as i32 - bg[0]).abs()
                + (p[1] as i32 - bg[1]).abs()
                + (p[2] as i32 - bg[2]).abs()) as u32
                > tolerance
        });
        if drawn {
            return y as u32 + 1;
        }
    }
    0
}

pub struct Transformed {
    pub bytes: Vec<u8>,
    pub drawn: Option<u32>,
}

pub fn transform(src: &Source, ops: &Ops, format: OutFormat, quality: u8) -> Result<Transformed> {
    let bytes = read_source(src)?;
    let mut img = decode_oriented(&bytes)?;
    let mut drawn = None;
    if let Some((pad, min_height, tolerance)) = ops.trim_bottom {
        let d = drawn_bottom(&img, tolerance);
        drawn = Some(d);
        let keep = min_height
            .max(d.saturating_add(pad))
            .min(img.height())
            .max(1);
        if keep < img.height() {
            img = img.crop_imm(0, 0, img.width(), keep);
        }
    }
    if let Some((x, y, w, h)) = ops.crop {
        img = img.crop_imm(x, y, w, h);
    }
    img = match ops.rotate.rem_euclid(360) {
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => img,
    };
    if ops.flip_x {
        img = img.fliph();
    }
    if ops.flip_y {
        img = img.flipv();
    }
    if let Some((tw, th, fit)) = ops.resize {
        let filter = image::imageops::FilterType::CatmullRom;
        let (w, h) = (img.width(), img.height());
        let tw = if tw == 0 {
            (w as f64 * th as f64 / h as f64).round() as u32
        } else {
            tw
        };
        let th = if th == 0 {
            (h as f64 * tw as f64 / w as f64).round() as u32
        } else {
            th
        };
        img = match fit.unwrap_or(Fit::Inside) {
            Fit::Fill => img.resize_exact(tw.max(1), th.max(1), filter),
            Fit::Cover => {
                let (rw, rh) = fit_size(w, h, tw, th, Fit::Cover);
                let r = img.resize_exact(rw, rh, filter);
                r.crop_imm(
                    (rw - tw.min(rw)) / 2,
                    (rh - th.min(rh)) / 2,
                    tw.min(rw),
                    th.min(rh),
                )
            }
            fit => {
                let (rw, rh) = fit_size(w, h, tw, th, fit);
                img.resize_exact(rw, rh, filter)
            }
        };
    }
    Ok(Transformed {
        bytes: encode(&img, format, quality)?,
        drawn,
    })
}

#[derive(Clone, Copy)]
pub struct Rgb {
    pub r: f64,
    pub g: f64,
    pub b: f64,
}

pub struct Blob {
    pub x: f64,
    pub y: f64,
    pub radius: f64,
    pub alpha: f64,
    pub color: Rgb,
}

pub struct GradientPlan {
    pub bg: Rgb,
    pub blobs: Vec<Blob>,
    pub overlay_alpha: f64,
}

const NOISE_SIZE: usize = 64;
const NOISE_MASK: usize = NOISE_SIZE - 1;

fn blue_noise() -> &'static [f64; NOISE_SIZE * NOISE_SIZE] {
    static NOISE: std::sync::OnceLock<Box<[f64; NOISE_SIZE * NOISE_SIZE]>> =
        std::sync::OnceLock::new();
    NOISE.get_or_init(|| {
        let mut data = Box::new([0f64; NOISE_SIZE * NOISE_SIZE]);
        for y in 0..NOISE_SIZE {
            for x in 0..NOISE_SIZE {
                let inner = (0.06711056 * x as f64 + 0.00583715 * y as f64) % 1.0;
                let noise = ((52.9829189 * inner) % 1.0) as f32 as f64;
                data[y * NOISE_SIZE + x] = (noise - 0.5) * (1.5 / 255.0) * 255.0;
            }
        }
        data
    })
}

fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

/// `renderGradientPixels` of @stella/theme, written as RGB.
pub fn render_gradient_rgb(plan: &GradientPlan, w: usize, h: usize) -> Vec<u8> {
    let mut out = vec![0u8; w * h * 3];
    if w == 0 || h == 0 {
        return out;
    }
    let aspect = w.max(h) as f64 / w as f64;
    let (inv_w, inv_h) = (1.0 / w as f64, 1.0 / h as f64);
    let bg = plan.bg;
    let blobs: Vec<(f64, f64, f64, f64, f64, Rgb)> = plan
        .blobs
        .iter()
        .map(|b| {
            let rad = b.radius * aspect;
            (
                b.x,
                b.y,
                rad * rad,
                if rad > 0.0 { 1.0 / rad } else { 0.0 },
                b.alpha,
                b.color,
            )
        })
        .collect();
    let noise = blue_noise();
    let mut active: Vec<(usize, f64)> = Vec::with_capacity(blobs.len());
    let clamp = |v: f64| js_round(v).clamp(0.0, 255.0) as u8;
    let mut idx = 0;
    for y in 0..h {
        let yn = y as f64 * inv_h;
        let noise_row = (y & NOISE_MASK) * NOISE_SIZE;
        active.clear();
        for (i, b) in blobs.iter().enumerate() {
            let dy = yn - b.1;
            let dy2 = dy * dy;
            if dy2 < b.2 {
                active.push((i, dy2));
            }
        }
        for x in 0..w {
            let xn = x as f64 * inv_w;
            let (mut r, mut g, mut b) = (bg.r, bg.g, bg.b);
            for &(i, dy2) in &active {
                let blob = &blobs[i];
                let dx = xn - blob.0;
                let d2 = dx * dx + dy2;
                if d2 >= blob.2 {
                    continue;
                }
                let t = d2.sqrt() * blob.3;
                let falloff = 1.0 - t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
                let strength = falloff * blob.4;
                r += (blob.5.r - r) * strength;
                g += (blob.5.g - g) * strength;
                b += (blob.5.b - b) * strength;
            }
            r += (bg.r - r) * plan.overlay_alpha;
            g += (bg.g - g) * plan.overlay_alpha;
            b += (bg.b - b) * plan.overlay_alpha;
            let d = noise[noise_row + (x & NOISE_MASK)];
            out[idx] = clamp(r + d);
            out[idx + 1] = clamp(g + d);
            out[idx + 2] = clamp(b + d);
            idx += 3;
        }
    }
    out
}

fn fast_png_rgb(rgb: &[u8], w: usize, h: usize) -> Vec<u8> {
    let mut raw = Vec::with_capacity((w * 3 + 1) * h);
    for row in rgb.chunks_exact(w * 3) {
        raw.push(0);
        raw.extend_from_slice(row);
    }
    let mut z = flate2::write::ZlibEncoder::new(
        Vec::with_capacity(raw.len() / 4),
        flate2::Compression::new(1),
    );
    let _ = z.write_all(&raw);
    let idat = z.finish().unwrap_or_default();
    let mut png = Vec::with_capacity(idat.len() + 64);
    png.extend_from_slice(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let mut header = Vec::with_capacity(13);
    header.extend_from_slice(&(w as u32).to_be_bytes());
    header.extend_from_slice(&(h as u32).to_be_bytes());
    header.extend_from_slice(&[8, 2, 0, 0, 0]);
    for (kind, data) in [
        (b"IHDR", &header[..]),
        (b"IDAT", &idat[..]),
        (b"IEND", &[][..]),
    ] {
        png.extend_from_slice(&(data.len() as u32).to_be_bytes());
        let start = png.len();
        png.extend_from_slice(kind);
        png.extend_from_slice(data);
        let crc = crc32fast::hash(&png[start..]);
        png.extend_from_slice(&crc.to_be_bytes());
    }
    png
}

pub struct Written {
    pub path: String,
    pub width: u32,
    pub height: u32,
}

/// Renders the plan to `dir/file_name` as a PNG: exclusive create of a private temp file, then rename.
pub fn render_gradient_file(
    plan: &GradientPlan,
    width: u32,
    height: u32,
    dir: &str,
    file_name: &str,
) -> Result<Written> {
    let (w, h) = (width.max(1) as usize, height.max(1) as usize);
    let png = fast_png_rgb(&render_gradient_rgb(plan, w, h), w, h);
    if file_name.contains(['/', '\\']) || file_name.starts_with('.') {
        return Err(NodeError::type_error(
            "ERR_INVALID_ARG_VALUE",
            "fileName must be a plain file name",
        ));
    }
    let target: PathBuf = Path::new(dir).join(file_name);
    let mut rnd = [0u8; 6];
    crate::crypto::fill_random(&mut rnd)?;
    let tmp = Path::new(dir).join(format!(
        ".{file_name}.{}.tmp",
        rnd.iter().map(|b| format!("{b:02x}")).collect::<String>()
    ));
    let tmp_s = tmp.to_string_lossy().into_owned();
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    let mut f = opts
        .open(&tmp)
        .map_err(|e| NodeError::io(&e, "open", Some(&tmp_s), None))?;
    if let Err(e) = f.write_all(&png) {
        let _ = std::fs::remove_file(&tmp);
        return Err(NodeError::io(&e, "write", Some(&tmp_s), None));
    }
    drop(f);
    let target_s = target.to_string_lossy().into_owned();
    std::fs::rename(&tmp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        NodeError::io(&e, "rename", Some(&tmp_s), Some(&target_s))
    })?;
    Ok(Written {
        path: target_s,
        width: w as u32,
        height: h as u32,
    })
}
