//! Pixel transfers for the WebGL bridge. The native GL API has no slice lengths:
//! derive every byte range from the actual current context, not page state.
mod compressed;
use super::{Args, Dispatch, MAX_BYTES, Response, Storage};
use glow::{self as gl, HasContext, PixelPackData, PixelUnpackData};
use serde_json::json;
use std::collections::HashMap;

const FLIP_Y: u32 = 0x9240;
const PREMULTIPLY_ALPHA: u32 = 0x9241;
const COLORSPACE_CONVERSION: u32 = 0x9243;
const BROWSER_DEFAULT: u32 = 0x9244;
const NULL: i32 = -1;
const VIEW: i32 = -2;
const DOM: i32 = -3;
const MAX_DIM: i32 = 16384;
const HALF_FLOAT_OES: u32 = 0x8D61;
const SRGB_ALPHA_EXT: u32 = 0x8C42;

#[derive(Default)]
pub(super) struct Pixels {
    flip: bool,
    premultiply: bool,
    no_conversion: bool,
    pub(super) storage: Storage,
    // Mutable images can be redefined independently, even after generateMipmap.
    // Immutable storage is charged once, for all faces/layers/levels.
    mutable: HashMap<u32, Levels>,
}
type Levels = HashMap<(u32, i32), Image>;

impl Pixels {
    pub(super) fn delete(&mut self, id: u32) {
        self.mutable.remove(&id);
    }
    pub(super) fn parameter(&self, pname: u32) -> Response {
        Ok(match pname {
            FLIP_Y => json!(self.flip),
            PREMULTIPLY_ALPHA => json!(self.premultiply),
            COLORSPACE_CONVERSION => json!(if self.no_conversion {
                gl::NONE
            } else {
                BROWSER_DEFAULT
            }),
            _ => return Err("unknown WebGL unpack parameter".into()),
        }
        .into())
    }
}

#[derive(Clone, Copy)]
struct Image {
    w: i32,
    h: i32,
    d: i32,
    bpp: usize,
    // The block format of a compressed image, which `bpp` can't describe; 0 for others.
    block: u32,
}
impl Image {
    fn dimensions_ok(self) -> bool {
        [self.w, self.h, self.d]
            .into_iter()
            .all(|n| (0..=MAX_DIM).contains(&n))
    }
    fn bytes(self) -> usize {
        if self.block != 0 {
            return compressed::storage(self.block, self);
        }
        self.bpp
            .saturating_mul(self.w as usize)
            .saturating_mul(self.h as usize)
            .saturating_mul(self.d as usize)
    }
    fn next(self, target: u32) -> Self {
        Self {
            w: (self.w / 2).max(1),
            h: (self.h / 2).max(1),
            d: if target == gl::TEXTURE_3D {
                (self.d / 2).max(1)
            } else {
                self.d
            },
            ..self
        }
    }
}

// What an image takes on the GPU. RGB formats may be backed by RGBA, including the
// 16/32-bit variants. Every device keeps a sized one-channel format as such; the unsized
// ones may still be widened.
fn storage_bpp(internal: u32, ty: u32) -> Option<usize> {
    use gl::*;
    Some(match internal {
        RGBA32I | RGBA32UI | RGBA32F | RGB32I | RGB32UI | RGB32F => 16,
        RGBA16I | RGBA16UI | RGBA16F | RGB16I | RGB16UI | RGB16F | RG32I | RG32UI | RG32F
        | DEPTH32F_STENCIL8 => 8,
        R8 | R8_SNORM | R8UI | R8I => 1,
        R16F | R16UI | R16I => 2,
        R32F | R32UI | R32I | RG8
        | RG8_SNORM | RG8UI | RG8I | RG16F | RG16I | RG16UI | RGB8 | RGB8_SNORM | RGB8I
        | RGB8UI | SRGB8 | RGB565 | R11F_G11F_B10F | RGB9_E5 | RGBA8 | RGBA8_SNORM | RGBA8I
        | RGBA8UI | SRGB8_ALPHA8 | RGBA4 | RGB5_A1 | RGB10_A2 | RGB10_A2UI | DEPTH_COMPONENT16
        | DEPTH_COMPONENT24 | DEPTH_COMPONENT32F | DEPTH24_STENCIL8 | DEPTH_COMPONENT
        | DEPTH_STENCIL => 4,
        SRGB | SRGB_ALPHA_EXT => 4,
        ALPHA | LUMINANCE | LUMINANCE_ALPHA | RED | RG | RGB | RGBA => match ty {
            FLOAT => 16,
            HALF_FLOAT | HALF_FLOAT_OES => 8,
            _ => 4,
        },
        _ => return None,
    })
}

fn transfer_bpp(format: u32, ty: u32) -> Option<usize> {
    use gl::*;
    let channels = match format {
        RED | RED_INTEGER | ALPHA | LUMINANCE | DEPTH_COMPONENT => 1,
        RG | RG_INTEGER | LUMINANCE_ALPHA => 2,
        RGB | RGB_INTEGER | SRGB => 3,
        RGBA | RGBA_INTEGER | SRGB_ALPHA_EXT => 4,
        DEPTH_STENCIL => {
            return match ty {
                UNSIGNED_INT_24_8 => Some(4),
                FLOAT_32_UNSIGNED_INT_24_8_REV => Some(8),
                _ => None,
            };
        }
        _ => return None,
    };
    Some(match ty {
        BYTE | UNSIGNED_BYTE => channels,
        SHORT | UNSIGNED_SHORT | HALF_FLOAT | HALF_FLOAT_OES => channels * 2,
        INT | UNSIGNED_INT | FLOAT => channels * 4,
        UNSIGNED_SHORT_5_6_5 if format == RGB => 2,
        UNSIGNED_SHORT_4_4_4_4 | UNSIGNED_SHORT_5_5_5_1 if format == RGBA => 2,
        UNSIGNED_INT_2_10_10_10_REV if matches!(format, RGBA | RGBA_INTEGER) => 4,
        UNSIGNED_INT_10F_11F_11F_REV | UNSIGNED_INT_5_9_9_9_REV if format == RGB => 4,
        _ => return None,
    })
}

struct Layout {
    start: usize,
    stride: usize,
    end: usize,
}
impl Layout {
    fn new(gl: &gl::Context, image: Image, pack: bool, volume: bool) -> Option<Self> {
        use gl::*;
        let Image { w, h, d, bpp, .. } = image;
        let (w, h, d) = (w as usize, h as usize, d as usize);
        // GLES 2 only has the alignment pnames. It has no row/skip state.
        let get = |p| {
            if gl.version().major == 2 && !matches!(p, PACK_ALIGNMENT | UNPACK_ALIGNMENT) {
                0
            } else {
                unsafe { gl.get_parameter_i32(p) as usize }
            }
        };
        let align = get(if pack {
            PACK_ALIGNMENT
        } else {
            UNPACK_ALIGNMENT
        });
        let mut cols = get(if pack {
            PACK_ROW_LENGTH
        } else {
            UNPACK_ROW_LENGTH
        });
        let x = get(if pack {
            PACK_SKIP_PIXELS
        } else {
            UNPACK_SKIP_PIXELS
        });
        let y = get(if pack {
            PACK_SKIP_ROWS
        } else {
            UNPACK_SKIP_ROWS
        });
        let z = if volume { get(UNPACK_SKIP_IMAGES) } else { 0 };
        let mut rows = if volume { get(UNPACK_IMAGE_HEIGHT) } else { 0 };
        if cols == 0 {
            cols = w
        }
        if rows == 0 {
            rows = h
        }
        if !matches!(align, 1 | 2 | 4 | 8)
            || x.checked_add(w)? > cols
            || (volume && y.checked_add(h)? > rows)
        {
            return None;
        }
        let stride = cols.checked_mul(bpp)?.checked_next_multiple_of(align)?;
        let plane = stride.checked_mul(rows)?;
        let start = z
            .checked_mul(plane)?
            .checked_add(y.checked_mul(stride)?)?
            .checked_add(x.checked_mul(bpp)?)?;
        let end = if image.bytes() == 0 {
            0
        } else {
            start
                .checked_add((d - 1).checked_mul(plane)?)?
                .checked_add((h - 1).checked_mul(stride)?)?
                .checked_add(w.checked_mul(bpp)?)?
        };
        Some(Self { start, stride, end })
    }
}

fn binding(target: u32) -> Option<u32> {
    use gl::*;
    Some(match target {
        TEXTURE_2D => TEXTURE_BINDING_2D,
        TEXTURE_3D => TEXTURE_BINDING_3D,
        TEXTURE_2D_ARRAY => TEXTURE_BINDING_2D_ARRAY,
        TEXTURE_CUBE_MAP | TEXTURE_CUBE_MAP_POSITIVE_X..=TEXTURE_CUBE_MAP_NEGATIVE_Z => {
            TEXTURE_BINDING_CUBE_MAP
        }
        _ => return None,
    })
}

impl Dispatch {
    pub(super) fn pixel_call(&mut self, op: &str, args: &[f64], data: &[u8]) -> Response {
        use gl::*;
        let a = Args(args);
        if op == "readPixels" {
            return self.read_pixels(a, data);
        }
        let target = a.u(0)?;
        if op == "pixelStorei" {
            return self.pixel_store(target, a.i(1)?);
        }
        let Some(query) = binding(target) else {
            return self.error(INVALID_ENUM);
        };
        let face = (TEXTURE_CUBE_MAP_POSITIVE_X..=TEXTURE_CUBE_MAP_NEGATIVE_Z).contains(&target);
        let volume = matches!(target, TEXTURE_3D | TEXTURE_2D_ARRAY);
        let single_image = op.ends_with("2D") && op != "texStorage2D";
        if (volume && self.webgl1)
            || (face && !single_image)
            || (target == TEXTURE_CUBE_MAP && single_image)
            || (op.ends_with("3D") && !volume)
            || (op.ends_with("2D") && volume)
        {
            return self.error(INVALID_ENUM);
        }
        // SAFETY: query comes from the fixed scalar binding allowlist above.
        let id = unsafe { self.gl.get_parameter_i32(query) as u32 };
        if id == 0 {
            return self.error(INVALID_OPERATION);
        }
        match op {
            "texParameteri" | "texParameterf" | "getTexParameter" => self.texture_parameter(op, a),
            "generateMipmap" => self.mipmap(target, id),
            "texStorage2D" | "texStorage3D" => self.texture_storage(a, id, volume),
            "compressedTexImage2D"
            | "compressedTexImage3D"
            | "compressedTexSubImage2D"
            | "compressedTexSubImage3D" => {
                self.compressed_upload(a, id, volume, op.starts_with("compressedTexSub"), data)
            }
            "texImage2D" | "texImage3D" | "texSubImage2D" | "texSubImage3D" => {
                self.upload(a, id, volume, op.starts_with("texSub"), data)
            }
            "copyTexImage2D" | "copyTexSubImage2D" | "copyTexSubImage3D" => {
                self.copy_texture(a, id, volume, op != "copyTexImage2D")
            }
            _ => Err(format!("unsupported {op}")),
        }
    }

    fn pixel_store(&mut self, pname: u32, value: i32) -> Response {
        use gl::*;
        match pname {
            FLIP_Y => self.pixels.flip = value != 0,
            PREMULTIPLY_ALPHA => self.pixels.premultiply = value != 0,
            COLORSPACE_CONVERSION => match value as u32 {
                NONE => self.pixels.no_conversion = true,
                BROWSER_DEFAULT => self.pixels.no_conversion = false,
                _ => return self.error(INVALID_VALUE),
            },
            PACK_ALIGNMENT | UNPACK_ALIGNMENT | PACK_ROW_LENGTH | PACK_SKIP_ROWS
            | PACK_SKIP_PIXELS | UNPACK_ROW_LENGTH | UNPACK_IMAGE_HEIGHT | UNPACK_SKIP_PIXELS
            | UNPACK_SKIP_ROWS | UNPACK_SKIP_IMAGES => {
                if value < 0
                    || (matches!(pname, PACK_ALIGNMENT | UNPACK_ALIGNMENT)
                        && !matches!(value, 1 | 2 | 4 | 8))
                {
                    return self.error(INVALID_VALUE);
                }
                unsafe { self.gl.pixel_store_i32(pname, value) }
            }
            _ => return self.error(INVALID_ENUM),
        }
        Ok(Default::default())
    }

    fn texture_parameter(&mut self, op: &str, a: Args) -> Response {
        use gl::*;
        let (target, pname) = (a.u(0)?, a.u(1)?);
        // glGetTexParameter* also has vector-valued pnames, which would write
        // beyond glow's one-element result. Only expose WebGL scalar pnames.
        match pname {
            TEXTURE_WRAP_S
            | TEXTURE_WRAP_T
            | TEXTURE_WRAP_R
            | TEXTURE_MAG_FILTER
            | TEXTURE_MIN_FILTER
            | TEXTURE_MIN_LOD
            | TEXTURE_MAX_LOD
            | TEXTURE_BASE_LEVEL
            | TEXTURE_MAX_LEVEL
            | TEXTURE_COMPARE_FUNC
            | TEXTURE_COMPARE_MODE
            | TEXTURE_MAX_ANISOTROPY => (),
            TEXTURE_IMMUTABLE_FORMAT | TEXTURE_IMMUTABLE_LEVELS if op == "getTexParameter" => (),
            _ => return self.error(INVALID_ENUM),
        }
        unsafe {
            match op {
                "texParameteri" => self.gl.tex_parameter_i32(target, pname, a.i(2)?),
                "texParameterf" => self.gl.tex_parameter_f32(target, pname, a.f(2)?),
                _ => {
                    return Ok(match pname {
                        TEXTURE_MIN_LOD | TEXTURE_MAX_LOD | TEXTURE_MAX_ANISOTROPY => {
                            json!(self.gl.get_tex_parameter_f32(target, pname))
                        }
                        TEXTURE_IMMUTABLE_FORMAT => {
                            json!(self.gl.get_tex_parameter_i32(target, pname) != 0)
                        }
                        _ => json!(self.gl.get_tex_parameter_i32(target, pname)),
                    }
                    .into());
                }
            }
        }
        Ok(Default::default())
    }

    fn texture_storage(&mut self, a: Args, id: u32, volume: bool) -> Response {
        let (target, levels, internal) = (a.u(0)?, a.i(1)?, a.u(2)?);
        let (bpp, block) = match storage_bpp(internal, 0) {
            Some(bpp) => (bpp, 0),
            None if self.compressed_formats().any(|f| f == internal) => (0, internal),
            None => return self.error(gl::INVALID_ENUM),
        };
        let image = Image {
            w: a.i(3)?,
            h: a.i(4)?,
            d: if volume { a.i(5)? } else { 1 },
            bpp,
            block,
        };
        if !image.dimensions_ok() || image.bytes() == 0 || !(1..=15).contains(&levels) {
            return self.error(gl::INVALID_VALUE);
        }
        let mut level = image;
        let mut bytes = 0usize;
        for _ in 0..levels {
            bytes = bytes.saturating_add(level.bytes());
            level = level.next(target);
        }
        if target == gl::TEXTURE_CUBE_MAP {
            bytes = bytes.saturating_mul(6)
        }
        self.pixels.storage.reserve(id, bytes)?;
        self.collect_errors()?;
        unsafe {
            if volume {
                self.gl
                    .tex_storage_3d(target, levels, internal, image.w, image.h, image.d)
            } else {
                self.gl
                    .tex_storage_2d(target, levels, internal, image.w, image.h)
            }
        }
        if !self.collect_errors()? {
            self.pixels.storage.set(id, bytes);
            self.pixels.mutable.remove(&id);
        }
        Ok(Default::default())
    }

    fn redefine(&mut self, id: u32, levels: Levels, issue: impl FnOnce(&gl::Context)) -> Response {
        let bytes = levels
            .values()
            .fold(0usize, |sum, image| sum.saturating_add(image.bytes()));
        self.pixels.storage.reserve(id, bytes)?;
        self.collect_errors()?;
        issue(&self.gl);
        if !self.collect_errors()? {
            self.pixels.storage.set(id, bytes);
            self.pixels.mutable.insert(id, levels);
        }
        Ok(Default::default())
    }

    fn mipmap(&mut self, target: u32, id: u32) -> Response {
        let Some(mut levels) = self.pixels.mutable.get(&id).cloned() else {
            // No mutable images. ANGLE validates immutable level ranges and
            // rejects generation on uninitialized textures.
            unsafe { self.gl.generate_mipmap(target) }
            return Ok(Default::default());
        };
        let (base, max) = if self.webgl1 {
            (0, 14)
        } else {
            let base = unsafe {
                self.gl
                    .get_tex_parameter_i32(target, gl::TEXTURE_BASE_LEVEL)
            };
            let max =
                unsafe { self.gl.get_tex_parameter_i32(target, gl::TEXTURE_MAX_LEVEL) }.min(14);
            (base, max)
        };
        let faces = if target == gl::TEXTURE_CUBE_MAP {
            gl::TEXTURE_CUBE_MAP_POSITIVE_X..=gl::TEXTURE_CUBE_MAP_NEGATIVE_Z
        } else {
            target..=target
        };
        for face in faces {
            let Some(mut image) = levels.get(&(face, base)).copied() else {
                return self.error(gl::INVALID_OPERATION);
            };
            if image.bytes() == 0 {
                return self.error(gl::INVALID_OPERATION);
            }
            for level in base + 1..=max {
                if image.w == 1 && image.h == 1 && (target != gl::TEXTURE_3D || image.d == 1) {
                    break;
                }
                image = image.next(target);
                levels.insert((face, level), image);
            }
        }
        self.redefine(id, levels, |gl| unsafe { gl.generate_mipmap(target) })
    }

    fn copy_texture(&mut self, a: Args, id: u32, volume: bool, sub: bool) -> Response {
        let (target, level) = (a.u(0)?, a.i(1)?);
        let xy = if sub { 4 + usize::from(volume) } else { 3 };
        let (x, y, w, h) = (a.i(xy)?, a.i(xy + 1)?, a.i(xy + 2)?, a.i(xy + 3)?);
        if !(0..=14).contains(&level) || !(0..=MAX_DIM).contains(&w) || !(0..=MAX_DIM).contains(&h)
        {
            return self.error(gl::INVALID_VALUE);
        }
        if sub {
            let (dx, dy) = (a.i(2)?, a.i(3)?);
            unsafe {
                if volume {
                    self.gl
                        .copy_tex_sub_image_3d(target, level, dx, dy, a.i(4)?, x, y, w, h)
                } else {
                    self.gl
                        .copy_tex_sub_image_2d(target, level, dx, dy, x, y, w, h)
                }
            }
            return Ok(Default::default());
        }
        let (internal, border) = (a.u(2)?, a.i(7)?);
        if border != 0 {
            return self.error(gl::INVALID_VALUE);
        }
        // Unsized destination formats inherit the read surface precision.
        let mut levels = self.pixels.mutable.get(&id).cloned().unwrap_or_default();
        levels.insert(
            (target, level),
            Image {
                w,
                h,
                d: 1,
                bpp: match storage_bpp(internal, gl::FLOAT) {
                    Some(bpp) => bpp,
                    None => return self.error(gl::INVALID_ENUM),
                },
                block: 0,
            },
        );
        self.redefine(id, levels, |gl| unsafe {
            gl.copy_tex_image_2d(target, level, internal, x, y, w, h, border)
        })
    }

    fn pbo_range(&self, pack: bool, offset: i32, bytes: usize) -> bool {
        let target = if pack {
            gl::PIXEL_PACK_BUFFER
        } else {
            gl::PIXEL_UNPACK_BUFFER
        };
        let size = unsafe { self.gl.get_buffer_parameter_i32(target, gl::BUFFER_SIZE) };
        offset >= 0 && size >= offset && bytes <= (size - offset) as usize
    }

    fn read_pixels(&mut self, a: Args, data: &[u8]) -> Response {
        let (x, y, w, h) = (a.i(0)?, a.i(1)?, a.i(2)?, a.i(3)?);
        let (format, ty, offset) = (a.u(4)?, a.u(5)?, a.i(6)?);
        let Some(bpp) = transfer_bpp(format, ty) else {
            return self.error(gl::INVALID_ENUM);
        };
        let image = Image { w, h, d: 1, bpp, block: 0 };
        if !image.dimensions_ok() {
            return self.error(gl::INVALID_VALUE);
        }
        let Some(layout) = Layout::new(&self.gl, image, true, false) else {
            return self.error(gl::INVALID_OPERATION);
        };
        let pbo = !self.webgl1
            && unsafe { self.gl.get_parameter_i32(gl::PIXEL_PACK_BUFFER_BINDING) != 0 };
        let mut result = crate::Reply::default();
        let dst = if pbo {
            if !self.pbo_range(true, offset, layout.end) {
                return self.error(gl::INVALID_OPERATION);
            }
            PixelPackData::BufferOffset(offset as u32)
        } else {
            if offset != VIEW || layout.end > a.u(7)? as usize {
                return self.error(gl::INVALID_OPERATION);
            }
            if layout.end > MAX_BYTES {
                return Err("readPixels transfer limit".into());
            }
            // A clipped read must preserve existing destination pixels outside
            // the framebuffer, not replace them with transparent black.
            if data.is_empty() {
                result.bytes.resize(layout.end, 0);
            } else if let Some(initial) = data.get(..layout.end) {
                result.bytes.extend_from_slice(initial);
            } else {
                return self.error(gl::INVALID_OPERATION);
            }
            PixelPackData::Slice(Some(&mut result.bytes))
        };
        self.collect_errors()?;
        // SAFETY: PBO mode and full extent, including skips and padding, were
        // checked on this context above. No calls have changed its state.
        unsafe { self.gl.read_pixels(x, y, w, h, format, ty, dst) }
        if self.collect_errors()? {
            result.bytes.clear()
        }
        Ok(result)
    }

    fn upload(&mut self, a: Args, id: u32, volume: bool, sub: bool, data: &[u8]) -> Response {
        let (target, level) = (a.u(0)?, a.i(1)?);
        let dim = if sub { 4 + usize::from(volume) } else { 3 };
        let (w, h, d) = (
            a.i(dim)?,
            a.i(dim + 1)?,
            if volume { a.i(dim + 2)? } else { 1 },
        );
        let f = dim + 2 + usize::from(volume) + usize::from(!sub);
        let (format, ty, source) = (a.u(f)?, a.u(f + 1)?, a.i(f + 2)?);
        if self.webgl1 {
            if (!sub && a.u(2)? != format)
                || (source == DOM && matches!(format, gl::DEPTH_COMPONENT | gl::DEPTH_STENCIL))
            {
                return self.error(gl::INVALID_OPERATION);
            }
            if (ty == HALF_FLOAT_OES && !self.extra.has("OES_texture_half_float"))
                || (ty == gl::FLOAT && !self.extra.has("OES_texture_float"))
                || ty == gl::HALF_FLOAT
                || (matches!(format, gl::SRGB | SRGB_ALPHA_EXT) && !self.extra.has("EXT_sRGB"))
            {
                return self.error(gl::INVALID_ENUM);
            }
            if matches!(format, gl::DEPTH_COMPONENT | gl::DEPTH_STENCIL) {
                if !self.extra.has("WEBGL_depth_texture") {
                    return self.error(gl::INVALID_ENUM);
                }
                if source != NULL || sub || target != gl::TEXTURE_2D || level != 0 {
                    return self.error(gl::INVALID_OPERATION);
                }
            }
        }
        let Some(bpp) = transfer_bpp(format, ty) else {
            return self.error(gl::INVALID_ENUM);
        };
        let image = Image { w, h, d, bpp, block: 0 };
        if !image.dimensions_ok() || !(0..=14).contains(&level) || (!sub && a.i(f - 1)? != 0) {
            return self.error(gl::INVALID_VALUE);
        }
        let pbo = !self.webgl1
            && unsafe { self.gl.get_parameter_i32(gl::PIXEL_UNPACK_BUFFER_BINDING) != 0 };
        if pbo != (source >= 0) || (source == NULL && sub) {
            return self.error(gl::INVALID_OPERATION);
        }
        let convert = self.pixels.flip || self.pixels.premultiply;
        // Integer component arrays have no normalized alpha channel. Refuse
        // unsupported conversions as GL errors, never a host/page failure.
        if source == VIEW
            && self.pixels.premultiply
            && matches!(
                format,
                gl::RGBA | gl::LUMINANCE_ALPHA | gl::RGBA_INTEGER | SRGB_ALPHA_EXT
            )
            && !matches!(
                ty,
                gl::UNSIGNED_BYTE
                    | gl::FLOAT
                    | gl::HALF_FLOAT
                    | HALF_FLOAT_OES
                    | gl::UNSIGNED_SHORT_4_4_4_4
                    | gl::UNSIGNED_SHORT_5_5_5_1
                    | gl::UNSIGNED_INT_2_10_10_10_REV
            )
        {
            return self.error(gl::INVALID_OPERATION);
        }
        if convert && (pbo || (volume && source == VIEW)) {
            return self.error(gl::INVALID_OPERATION);
        }
        let staging;
        let mut aligned;
        let pixels = if source == NULL {
            PixelUnpackData::Slice(None)
        } else if source == DOM {
            // Only conversions defined for a DOM color source can reach the
            // packer; no implicit reinterpretation as raw integer/depth data.
            if !matches!(
                ty,
                gl::UNSIGNED_BYTE
                    | gl::FLOAT
                    | gl::HALF_FLOAT
                    | HALF_FLOAT_OES
                    | gl::UNSIGNED_SHORT_5_6_5
                    | gl::UNSIGNED_SHORT_4_4_4_4
                    | gl::UNSIGNED_SHORT_5_5_5_1
                    | gl::UNSIGNED_INT_2_10_10_10_REV
            ) || matches!(format, gl::DEPTH_COMPONENT | gl::DEPTH_STENCIL)
                || (matches!(
                    format,
                    gl::RED_INTEGER | gl::RG_INTEGER | gl::RGB_INTEGER | gl::RGBA_INTEGER
                ) && ty != gl::UNSIGNED_BYTE)
            {
                return self.error(gl::INVALID_OPERATION);
            }
            let size = (a.u(f + 3)? as usize, a.u(f + 4)? as usize);
            let Some(mut selection) = Selection::new(&self.gl, image, size, volume, data.len())
            else {
                return self.error(gl::INVALID_OPERATION);
            };
            selection.bitmap = a.u(f + 5)?;
            staging = self
                .pixels
                .convert_dom(data, selection, image, format, ty)?;
            PixelUnpackData::Slice(Some(&staging))
        } else {
            let Some(layout) = Layout::new(&self.gl, image, false, volume) else {
                return self.error(gl::INVALID_OPERATION);
            };
            match source {
                0.. if self.pbo_range(false, source, layout.end) => {
                    PixelUnpackData::BufferOffset(source as u32)
                }
                VIEW if layout.end <= data.len() => {
                    let data = &data[..layout.end];
                    if convert && layout.end != 0 {
                        staging = self
                            .pixels
                            .transform_view(data, &layout, image, format, ty)?;
                        PixelUnpackData::Slice(Some(&staging))
                    } else if !matches!(ty, gl::UNSIGNED_BYTE | gl::BYTE)
                        && !(data.as_ptr() as usize).is_multiple_of(8)
                    {
                        // An arbitrary command can precede the typed array on the wire.
                        aligned = vec![0u64; data.len().div_ceil(8)];
                        let bytes =
                            &mut bytemuck::cast_slice_mut::<u64, u8>(&mut aligned)[..data.len()];
                        bytes.copy_from_slice(data);
                        PixelUnpackData::Slice(Some(bytes))
                    } else {
                        PixelUnpackData::Slice(Some(data))
                    }
                }
                _ => return self.error(gl::INVALID_OPERATION),
            }
        };
        // SAFETY: Every pointer and PBO offset below was selected by actual
        // unpack binding and checked against the reached bytes for this type.
        let issue = |this: &mut Self| {
            if sub {
                let (x, y) = (a.i(2)?, a.i(3)?);
                unsafe {
                    if volume {
                        this.gl.tex_sub_image_3d(
                            target,
                            level,
                            x,
                            y,
                            a.i(4)?,
                            w,
                            h,
                            d,
                            format,
                            ty,
                            pixels,
                        )
                    } else {
                        this.gl
                            .tex_sub_image_2d(target, level, x, y, w, h, format, ty, pixels)
                    }
                }
                return Ok(Default::default());
            }
            let internal = a.u(2)?;
            let mut levels = this.pixels.mutable.get(&id).cloned().unwrap_or_default();
            levels.insert(
                (target, level),
                Image {
                    bpp: match storage_bpp(internal, ty) {
                        Some(bpp) => bpp,
                        None => return this.error(gl::INVALID_ENUM),
                    },
                    ..image
                },
            );
            this.redefine(id, levels, |gl| unsafe {
                if volume {
                    gl.tex_image_3d(
                        target,
                        level,
                        internal as i32,
                        w,
                        h,
                        d,
                        0,
                        format,
                        ty,
                        pixels,
                    )
                } else {
                    gl.tex_image_2d(target, level, internal as i32, w, h, 0, format, ty, pixels)
                }
            })
        };
        if source == DOM {
            self.tight_unpack(issue)
        } else {
            issue(self)
        }
    }

    // DOM uploads ignore UNPACK_ROW_LENGTH and UNPACK_ALIGNMENT. Other unpack
    // fields selected the source rectangle already. Restore the user's entire
    // state, including on an error before the command reaches GL.
    fn tight_unpack(&mut self, issue: impl FnOnce(&mut Self) -> Response) -> Response {
        use gl::*;
        let webgl1 = self.webgl1;
        let state = [
            (UNPACK_ALIGNMENT, 1),
            (UNPACK_ROW_LENGTH, 0),
            (UNPACK_SKIP_ROWS, 0),
            (UNPACK_SKIP_PIXELS, 0),
            (UNPACK_IMAGE_HEIGHT, 0),
            (UNPACK_SKIP_IMAGES, 0),
        ]
        .map(|(p, new)| unsafe {
            if webgl1 && p != UNPACK_ALIGNMENT {
                return (p, new, new);
            }
            let old = self.gl.get_parameter_i32(p);
            if old != new {
                self.gl.pixel_store_i32(p, new)
            }
            (p, old, new)
        });
        let valid = state
            .iter()
            .all(|&(p, old, new)| old == new || unsafe { self.gl.get_parameter_i32(p) == new });
        let result = if valid {
            issue(self)
        } else {
            Err("cannot set GL unpack state".into())
        };
        for (p, old, new) in state {
            if old != new {
                unsafe { self.gl.pixel_store_i32(p, old) }
            }
        }
        result
    }
}

struct Selection {
    bitmap: u32,
    width: usize,
    height: usize,
    x: usize,
    y: usize,
    rows: usize,
}
impl Selection {
    fn new(
        gl: &gl::Context,
        image: Image,
        (width, height): (usize, usize),
        volume: bool,
        len: usize,
    ) -> Option<Self> {
        let get = |p| {
            if gl.version().major == 2 {
                0
            } else {
                unsafe { gl.get_parameter_i32(p) as usize }
            }
        };
        let x = get(gl::UNPACK_SKIP_PIXELS);
        let y = get(gl::UNPACK_SKIP_ROWS);
        let z = if volume {
            get(gl::UNPACK_SKIP_IMAGES)
        } else {
            0
        };
        let mut rows = if volume {
            get(gl::UNPACK_IMAGE_HEIGHT)
        } else {
            0
        };
        if rows == 0 {
            rows = image.h as usize
        }
        let y = y.checked_add(z.checked_mul(rows)?)?;
        let last = (image.d as usize).saturating_sub(1).checked_mul(rows)?;
        if width.checked_mul(height)?.checked_mul(4)? != len
            || x.checked_add(image.w as usize)? > width
            || y.checked_add(last)?.checked_add(image.h as usize)? > height
        {
            return None;
        }
        Some(Self {
            bitmap: 0,
            width,
            height,
            x,
            y,
            rows,
        })
    }
}

impl Pixels {
    // Straight-alpha RGBA8 from the page's decoded image or canvas. The source
    // is conceptually flipped before selecting the requested subrectangle.
    fn convert_dom(
        &self,
        data: &[u8],
        src: Selection,
        image: Image,
        format: u32,
        ty: u32,
    ) -> Result<Vec<u8>, String> {
        use gl::*;
        if image.bytes() > MAX_BYTES {
            return Err("texture staging limit".into());
        }
        if image.bytes() == 0 {
            return Ok(Vec::new());
        }
        let flip = src.bitmap == 0 && self.flip;
        let multiply = if src.bitmap == 0 {
            self.premultiply
        } else {
            src.bitmap == 2
        };
        let channels = match format {
            RED | RED_INTEGER | ALPHA | LUMINANCE => 1,
            RG | RG_INTEGER | LUMINANCE_ALPHA => 2,
            RGB | RGB_INTEGER | SRGB => 3,
            RGBA | RGBA_INTEGER | SRGB_ALPHA_EXT => 4,
            _ => return Err("unsupported DOM texture format".into()),
        };
        let Image { w, h, d, bpp, .. } = image;
        let (w, h, d) = (w as usize, h as usize, d as usize);
        let mut out = vec![0; image.bytes()];
        for z in 0..d {
            for y in 0..h {
                let sy = src.y + z * src.rows + y;
                let sy = if flip { src.height - 1 - sy } else { sy };
                let start = (sy * src.width + src.x) * 4;
                let row = &data[start..start + w * 4];
                let dst = (z * h + y) * w * bpp;
                let out = &mut out[dst..dst + w * bpp];
                if ty == UNSIGNED_BYTE && channels == 4 && !multiply {
                    out.copy_from_slice(row);
                    continue;
                }
                for (rgba, pixel) in row.chunks_exact(4).zip(out.chunks_exact_mut(bpp)) {
                    let [r, g, b, a] = [rgba[0], rgba[1], rgba[2], rgba[3]];
                    let mut rgba = [r, g, b, a];
                    if multiply {
                        premultiply(&mut rgba[..3], a)
                    }
                    if format == ALPHA {
                        rgba[0] = a;
                    }
                    if format == LUMINANCE_ALPHA {
                        rgba[1] = a;
                    }
                    match ty {
                        UNSIGNED_BYTE => pixel.copy_from_slice(&rgba[..channels]),
                        FLOAT => {
                            for (dst, c) in pixel.chunks_exact_mut(4).zip(rgba) {
                                dst.copy_from_slice(&(f32::from(c) / 255.).to_ne_bytes());
                            }
                        }
                        HALF_FLOAT | HALF_FLOAT_OES => {
                            for (dst, c) in pixel.chunks_exact_mut(2).zip(rgba) {
                                dst.copy_from_slice(
                                    &half::f16::from_f32(f32::from(c) / 255.).to_ne_bytes(),
                                );
                            }
                        }
                        _ => pack(rgba, ty, pixel),
                    }
                }
            }
        }
        Ok(out)
    }

    // Typed-array conversion is permitted only on the two-dimensional entry
    // points. Keep all native row paddings and skips in the staged result.
    fn transform_view(
        &self,
        data: &[u8],
        layout: &Layout,
        image: Image,
        format: u32,
        ty: u32,
    ) -> Result<Vec<u8>, String> {
        let Image { w, h, bpp, .. } = image;
        let (w, h) = (w as usize, h as usize);
        let mut out = vec![0; layout.end];
        for y in 0..h {
            let src_y = if self.flip { h - 1 - y } else { y };
            let dst = layout.start + layout.stride * y;
            let src = layout.start + layout.stride * src_y;
            let row = &mut out[dst..dst + w * bpp];
            row.copy_from_slice(&data[src..src + w * bpp]);
            if self.premultiply
                && matches!(
                    format,
                    gl::RGBA | gl::LUMINANCE_ALPHA | gl::RGBA_INTEGER | SRGB_ALPHA_EXT
                )
            {
                for pixel in row.chunks_exact_mut(bpp) {
                    match ty {
                        gl::UNSIGNED_BYTE => {
                            let alpha = pixel[bpp - 1];
                            premultiply(&mut pixel[..bpp - 1], alpha)
                        }
                        gl::FLOAT => {
                            let alpha = bytemuck::pod_read_unaligned::<f32>(&pixel[bpp - 4..]);
                            for c in pixel[..bpp - 4].chunks_exact_mut(4) {
                                let value = bytemuck::pod_read_unaligned::<f32>(c);
                                c.copy_from_slice(&(value * alpha).to_ne_bytes());
                            }
                        }
                        gl::HALF_FLOAT | HALF_FLOAT_OES => {
                            let half = |bytes: &[u8]| {
                                half::f16::from_bits(bytemuck::pod_read_unaligned(bytes)).to_f32()
                            };
                            let alpha = half(&pixel[bpp - 2..]);
                            for c in pixel[..bpp - 2].chunks_exact_mut(2) {
                                let value = half(c);
                                c.copy_from_slice(
                                    &half::f16::from_f32(value * alpha).to_ne_bytes(),
                                );
                            }
                        }
                        gl::UNSIGNED_SHORT_4_4_4_4
                        | gl::UNSIGNED_SHORT_5_5_5_1
                        | gl::UNSIGNED_INT_2_10_10_10_REV => multiply_packed(pixel, ty),
                        _ => return Err("unsupported texture premultiplication".into()),
                    }
                }
            }
        }
        Ok(out)
    }
}
fn premultiply(rgb: &mut [u8], alpha: u8) {
    for c in rgb {
        *c = ((u16::from(*c) * u16::from(alpha) + 127) / 255) as u8;
    }
}

// DOM sources are straight RGBA8. Packed types use the same component layout
// as their GLES enums (REV stores red in the least significant bits).
fn pack(rgba: [u8; 4], ty: u32, dst: &mut [u8]) {
    let [r, g, b, a] = rgba.map(u32::from);
    let value = match ty {
        gl::UNSIGNED_SHORT_5_6_5 => (r >> 3) << 11 | (g >> 2) << 5 | b >> 3,
        gl::UNSIGNED_SHORT_4_4_4_4 => (r >> 4) << 12 | (g >> 4) << 8 | (b >> 4) << 4 | a >> 4,
        gl::UNSIGNED_SHORT_5_5_5_1 => (r >> 3) << 11 | (g >> 3) << 6 | (b >> 3) << 1 | a >> 7,
        gl::UNSIGNED_INT_2_10_10_10_REV => {
            let ten = |v: u32| (v * 1023 + 127) / 255;
            ten(r) | ten(g) << 10 | ten(b) << 20 | ((a * 3 + 127) / 255) << 30
        }
        _ => unreachable!(),
    };
    if dst.len() == 2 {
        dst.copy_from_slice(&(value as u16).to_ne_bytes());
    } else {
        dst.copy_from_slice(&value.to_ne_bytes());
    }
}

fn multiply_packed(pixel: &mut [u8], ty: u32) {
    let (value, bits, alpha_bits, shift) = match ty {
        gl::UNSIGNED_SHORT_4_4_4_4 => (bytemuck::pod_read_unaligned::<u16>(pixel) as u32, 4, 4, 4),
        gl::UNSIGNED_SHORT_5_5_5_1 => (bytemuck::pod_read_unaligned::<u16>(pixel) as u32, 5, 1, 1),
        gl::UNSIGNED_INT_2_10_10_10_REV => (bytemuck::pod_read_unaligned::<u32>(pixel), 10, 2, 0),
        _ => unreachable!(),
    };
    let alpha_shift = if shift == 0 { 30 } else { 0 };
    let max = (1u32 << alpha_bits) - 1;
    let alpha = (value >> alpha_shift) & max;
    let mut out = alpha << alpha_shift;
    for component in 0..3 {
        let at = shift + component * bits;
        let color = (value >> at) & ((1u32 << bits) - 1);
        out |= ((color * alpha + max / 2) / max) << at;
    }
    if pixel.len() == 2 {
        pixel.copy_from_slice(&(out as u16).to_ne_bytes());
    } else {
        pixel.copy_from_slice(&out.to_ne_bytes());
    }
}
