//! Compressed payload lengths are block counts, not width * height * bpp.
//! Use the same enabled format list for discovery, storage and both kinds of
//! upload. In particular, ES3's core ETC support is not exposed by default.
use super::*;
use glow::CompressedPixelUnpackData;

const FORMATS: &[(u32, u32, &str)] = &[
    (0x83f0, 0x83f3, "WEBGL_compressed_texture_s3tc"),
    (0x8c4c, 0x8c4f, "WEBGL_compressed_texture_s3tc_srgb"),
    (0x8c00, 0x8c03, "WEBGL_compressed_texture_pvrtc"),
    (0x8d64, 0x8d64, "WEBGL_compressed_texture_etc1"),
    (0x9270, 0x9279, "WEBGL_compressed_texture_etc"),
    (0x8e8c, 0x8e8f, "EXT_texture_compression_bptc"),
    (0x8dbb, 0x8dbe, "EXT_texture_compression_rgtc"),
    (0x93b0, 0x93bd, "WEBGL_compressed_texture_astc"),
    (0x93d0, 0x93dd, "WEBGL_compressed_texture_astc"),
];
const ASTC: [(usize, usize); 14] = [
    (4, 4),
    (5, 4),
    (5, 5),
    (6, 5),
    (6, 6),
    (8, 5),
    (8, 6),
    (8, 8),
    (10, 5),
    (10, 6),
    (10, 8),
    (10, 10),
    (12, 10),
    (12, 12),
];

// What an image takes on the GPU. ANGLE offers these extensions where the device samples the
// blocks as they are; only ETC1 may be unpacked to RGBA8 behind the page's back (Direct3D).
pub(super) fn storage(format: u32, image: Image) -> usize {
    if format == 0x8d64 {
        return Image { bpp: 4, block: 0, ..image }.bytes();
    }
    size(format, image).unwrap_or(usize::MAX)
}

fn size(format: u32, image: Image) -> Option<usize> {
    let (w, h, d) = (image.w as usize, image.h as usize, image.d as usize);
    let (bw, bh, block, min) = match format {
        0x93b0..=0x93bd | 0x93d0..=0x93dd => {
            let (x, y) = ASTC[(format & 15) as usize];
            (x, y, 16, 1)
        }
        0x8c00..=0x8c03 => (if format & 1 == 0 { 4 } else { 8 }, 4, 8, 2),
        0x83f0
        | 0x83f1
        | 0x8c4c
        | 0x8c4d
        | 0x8d64
        | 0x9270
        | 0x9271
        | 0x9274..=0x9277
        | 0x8dbb
        | 0x8dbc => (4, 4, 8, 1),
        _ => (4, 4, 16, 1),
    };
    if w == 0 || h == 0 || d == 0 {
        return Some(0);
    }
    w.div_ceil(bw)
        .max(min)
        .checked_mul(h.div_ceil(bh).max(min))?
        .checked_mul(d)?
        .checked_mul(block)
}

impl Dispatch {
    pub(in crate::dispatch) fn compressed_formats(&self) -> impl Iterator<Item = u32> + '_ {
        FORMATS
            .iter()
            .filter(|(_, _, name)| self.extra.has(name))
            .flat_map(|&(lo, hi, _)| lo..=hi)
    }
    pub(super) fn compressed_upload(
        &mut self,
        a: Args,
        id: u32,
        volume: bool,
        sub: bool,
        data: &[u8],
    ) -> Response {
        let (target, level) = (a.u(0)?, a.i(1)?);
        let n = if sub { 4 + usize::from(volume) } else { 3 };
        let end = n + 3 + usize::from(volume);
        let format = a.u(if sub { end - 1 } else { 2 })?;
        if !self.compressed_formats().any(|f| f == format) {
            return self.error(gl::INVALID_ENUM);
        }
        let image = Image {
            w: a.i(n)?,
            h: a.i(n + 1)?,
            d: if volume { a.i(n + 2)? } else { 1 },
            bpp: 0,
            block: format,
        };
        if !image.dimensions_ok() || !(0..=14).contains(&level) || (!sub && a.i(end - 1)? != 0) {
            return self.error(gl::INVALID_VALUE);
        }
        let (bytes, offset) = (a.i(end)?, a.i(end + 1)?);
        if bytes < 0 || bytes as usize > MAX_BYTES || size(format, image) != Some(bytes as usize) {
            return self.error(gl::INVALID_VALUE);
        }
        let pbo = !self.webgl1
            && unsafe { self.gl.get_parameter_i32(gl::PIXEL_UNPACK_BUFFER_BINDING) != 0 };
        let (payload, ptr) = if pbo {
            if !self.pbo_range(false, offset, bytes as usize) || !data.is_empty() {
                return self.error(gl::INVALID_OPERATION);
            }
            (
                CompressedPixelUnpackData::BufferRange(offset as u32..offset as u32 + bytes as u32),
                offset as *const std::ffi::c_void,
            )
        } else {
            if offset != VIEW || data.len() != bytes as usize {
                return self.error(gl::INVALID_OPERATION);
            }
            (CompressedPixelUnpackData::Slice(data), data.as_ptr().cast())
        };
        let Image { w, h, d, .. } = image;
        // SAFETY: the complete byte count, offset, and live unpack binding were
        // checked above. No GL bindings change during allocation accounting.
        if sub {
            let (x, y) = (a.i(2)?, a.i(3)?);
            unsafe {
                if volume {
                    self.gl.compressed_tex_sub_image_3d(
                        target,
                        level,
                        x,
                        y,
                        a.i(4)?,
                        w,
                        h,
                        d,
                        format,
                        payload,
                    )
                } else {
                    self.gl
                        .compressed_tex_sub_image_2d(target, level, x, y, w, h, format, payload)
                }
            }
            return Ok(Default::default());
        }
        let mut levels = self.pixels.mutable.get(&id).cloned().unwrap_or_default();
        levels.insert((target, level), image);
        // glow's full-image APIs take slices only; an offset is never a slice.
        if volume {
            let issue = self
                .extra
                .compressed3
                .ok_or("missing glCompressedTexImage3D")?;
            self.redefine(id, levels, |_| unsafe {
                issue(target, level, format, w, h, d, 0, bytes, ptr)
            })
        } else {
            let issue = self
                .extra
                .compressed2
                .ok_or("missing glCompressedTexImage2D")?;
            self.redefine(id, levels, |_| unsafe {
                issue(target, level, format, w, h, 0, bytes, ptr)
            })
        }
    }
}
