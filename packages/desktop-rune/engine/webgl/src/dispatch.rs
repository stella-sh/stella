//! WebGL command decoder. The page and all bytes on the wire are untrusted.
//! Each decoder is confined to one current ANGLE WebGL-compatible context. No
//! GL object or pointer is shared with the host or another canvas.
use crate::Reply;
use glow::{self as gl, HasContext};
use serde_json::json;
use std::{
    borrow::Cow,
    cell::Cell,
    collections::{HashMap, HashSet},
    ffi::c_void,
    num::NonZeroU32,
    rc::Rc,
};

mod buffers;
mod framebuffer;
mod parameters;
mod pixels;
mod programs;
mod sync;

const MAX_BYTES: usize = 64 << 20;
const MAX_OBJECTS: usize = 16_384;
/// GPU memory for each kind of object (buffers, textures, renderbuffers) in one context.
const MAX_STORAGE: usize = 256 << 20;
/// The same for the owner's own pinned game.
const MAX_OWNER_STORAGE: usize = 512 << 20;
const MAX_SOURCE: usize = 2 << 20;

type Response = Result<Reply, String>;

// All narrowing conversions across the IPC boundary must be checked. In
// particular a negative PBO or vertex offset must never turn into an address.
#[derive(Clone, Copy)]
struct Args<'a>(&'a [f64]);
impl Args<'_> {
    fn number(self, n: usize) -> Result<f64, String> {
        self.0
            .get(n)
            .copied()
            .ok_or_else(|| "missing scalar argument".into())
    }
    fn u(self, n: usize) -> Result<u32, String> {
        let x = self.number(n)?;
        if x != (x as u32) as f64 {
            return Err("invalid unsigned argument".into());
        }
        Ok(x as u32)
    }
    fn i(self, n: usize) -> Result<i32, String> {
        let x = self.number(n)?;
        if x != (x as i32) as f64 {
            return Err("invalid signed argument".into());
        }
        Ok(x as i32)
    }
    fn f(self, n: usize) -> Result<f32, String> {
        Ok(self.number(n)? as f32)
    }
    fn b(self, n: usize) -> Result<bool, String> {
        Ok(self.u(n)? != 0)
    }
}

fn text(data: &[u8]) -> Result<&str, String> {
    if data.len() > MAX_SOURCE || data.contains(&0) {
        return Err("invalid GL string".into());
    }
    std::str::from_utf8(data).map_err(|_| "invalid UTF-8".into())
}

// Frames need not align the start of a payload to a machine word.
fn words<T: bytemuck::Pod>(data: &[u8], components: usize) -> Result<Cow<'_, [T]>, String> {
    if data.len() % (components * size_of::<T>()) != 0 {
        return Err("invalid vector payload".into());
    }
    Ok(match bytemuck::try_cast_slice(data) {
        Ok(slice) => Cow::Borrowed(slice),
        Err(_) => Cow::Owned(
            data.chunks_exact(size_of::<T>())
                .map(bytemuck::pod_read_unaligned)
                .collect(),
        ),
    })
}

// Never synthesize object names by binding numeric page input. A name must
// originate in glGen*/glCreate* on this very context and in the right namespace.
trait Object: Copy {
    const KIND: &'static str;
    fn id(self) -> u32;
    fn from_name(name: NonZeroU32) -> Self;
}
macro_rules! objects {
    ($($kind:ident),*) => {$(impl Object for gl::$kind {
        const KIND:&'static str=stringify!($kind);
        fn id(self)->u32 { self.0.get() }
        fn from_name(name:NonZeroU32)->Self {Self(name)}
    })*};
}
objects!(
    NativeBuffer,
    NativeTexture,
    NativeProgram,
    NativeShader,
    NativeFramebuffer,
    NativeRenderbuffer,
    NativeVertexArray,
    NativeSampler,
    NativeQuery,
    NativeTransformFeedback
);
#[derive(Default)]
struct Objects(HashSet<(&'static str, u32)>);
impl Objects {
    fn add<T: Object>(&mut self, object: T) -> Response {
        if self.0.len() >= MAX_OBJECTS {
            return Err("GL object limit".into());
        }
        if T::KIND == gl::NativeProgram::KIND
            && self
                .0
                .iter()
                .filter(|(kind, _)| *kind == T::KIND)
                .take(1024)
                .count()
                >= 1024
        {
            return Err("program limit".into());
        }
        self.0.insert((T::KIND, object.id()));
        Ok(json!(object.id()).into())
    }
    fn get<T: Object>(&self, name: u32) -> Result<T, String> {
        NonZeroU32::new(name)
            .filter(|_| self.0.contains(&(T::KIND, name)))
            .map(T::from_name)
            .ok_or_else(|| format!("invalid {} name", T::KIND))
    }
    fn opt<T: Object>(&self, name: u32) -> Result<Option<T>, String> {
        if name == 0 {
            Ok(None)
        } else {
            self.get(name).map(Some)
        }
    }
    fn remove<T: Object>(&mut self, name: u32) -> Result<Option<T>, String> {
        let result = self.opt::<T>(name)?;
        self.0.remove(&(T::KIND, name));
        Ok(result)
    }
}

// Deleting a buffer/texture/renderbuffer name does not reclaim storage still
// held in an inactive VAO, transform-feedback object or framebuffer. Count a
// backing store once, and keep charging it even if ANGLE immediately reuses
// the numeric name for a different allocation.
struct Storage {
    limit: usize,
    total: Rc<Cell<usize>>,
    names: HashMap<u32, Rc<Allocation>>,
    references: HashMap<(u64, u32), Rc<Allocation>>,
}
struct Allocation {
    total: Rc<Cell<usize>>,
    bytes: Cell<usize>,
}
impl Drop for Allocation {
    fn drop(&mut self) {
        self.total.set(self.total.get() - self.bytes.get());
    }
}
impl Default for Storage {
    fn default() -> Self {
        Self {
            limit: MAX_STORAGE,
            total: Default::default(),
            names: Default::default(),
            references: Default::default(),
        }
    }
}
impl Storage {
    fn reserve(&self, id: u32, bytes: usize) -> Result<(), String> {
        let before = self.names.get(&id).map_or(0, |item| item.bytes.get());
        if bytes > self.limit || self.total.get() - before + bytes > self.limit {
            return Err("GPU storage limit".into());
        }
        Ok(())
    }
    fn allocation(&mut self, id: u32) -> &Rc<Allocation> {
        self.names.entry(id).or_insert_with(|| {
            Rc::new(Allocation {
                total: self.total.clone(),
                bytes: Cell::new(0),
            })
        })
    }
    fn set(&mut self, id: u32, bytes: usize) {
        let old = self.allocation(id).bytes.replace(bytes);
        self.total.set(self.total.get() - old + bytes);
    }
    fn attach(&mut self, owner: u64, slot: u32, id: u32) {
        if id == 0 {
            self.references.remove(&(owner, slot));
        } else {
            let item = self.allocation(id).clone();
            self.references.insert((owner, slot), item);
        }
    }
    fn attached(&self, owner: u64, slot: u32, id: u32) -> bool {
        self.references
            .get(&(owner, slot))
            .zip(self.names.get(&id))
            .is_some_and(|(a, b)| Rc::ptr_eq(a, b))
    }
    fn delete(&mut self, id: u32, active: &[u64]) {
        if let Some(item) = self.names.remove(&id) {
            self.references
                .retain(|(owner, _), entry| !active.contains(owner) || !Rc::ptr_eq(&item, entry));
        }
    }
    fn release(&mut self, id: u64) {
        self.references.retain(|(owner, _), _| *owner != id)
    }
}

// ANGLE also exports the GLES 3 symbols on an ES2 context. They are not
// aliases: issuing one there raises INVALID_OPERATION even after requesting
// the matching extension. glow uses core spellings for these signatures.
pub(crate) fn entry_point(webgl1: bool, name: &str) -> &str {
    if !webgl1 {
        return name;
    }
    match name {
        "glGenVertexArrays" => "glGenVertexArraysOES",
        "glBindVertexArray" => "glBindVertexArrayOES",
        "glDeleteVertexArrays" => "glDeleteVertexArraysOES",
        "glIsVertexArray" => "glIsVertexArrayOES",
        "glDrawArraysInstanced" => "glDrawArraysInstancedANGLE",
        "glDrawElementsInstanced" => "glDrawElementsInstancedANGLE",
        "glVertexAttribDivisor" => "glVertexAttribDivisorANGLE",
        "glDrawBuffers" => "glDrawBuffersEXT",
        _ => name,
    }
}
pub struct Dispatch {
    webgl1: bool,
    gl: gl::Context,
    objects: Objects,
    buffers: Storage,
    renderbuffers: Storage,
    sources: Storage,
    pixels: pixels::Pixels,
    errors: Vec<u32>,
    staging: Option<(gl::NativeBuffer, usize)>,
    initial: bool,
    alpha: bool,
    mask: [bool; 4],
    extra: parameters::Extra,
    fences: sync::Fences,
    attrib_types: HashMap<u32, u32>,
}

impl Dispatch {
    pub fn new(
        gl: gl::Context,
        mut loader: impl FnMut(&str) -> *const c_void,
        alpha: bool,
        owner: bool,
    ) -> Self {
        let webgl1 = gl.version().major == 2;
        let extra = parameters::Extra::new(&gl, owner, |name| loader(entry_point(webgl1, name)));
        let mut d = Self {
            webgl1,
            gl,
            alpha,
            mask: [true; 4],
            extra,
            fences: Default::default(),
            attrib_types: Default::default(),
            objects: Objects::default(),
            buffers: Storage::default(),
            renderbuffers: Storage::default(),
            sources: Storage::default(),
            pixels: Default::default(),
            errors: Vec::new(),
            staging: None,
            initial: true,
        };
        if owner {
            for storage in [&mut d.buffers, &mut d.renderbuffers, &mut d.pixels.storage] {
                storage.limit = MAX_OWNER_STORAGE;
            }
        }
        d
    }
    fn error(&mut self, value: u32) -> Response {
        if !self.errors.contains(&value) {
            self.errors.push(value)
        }
        Ok(Default::default())
    }
    // Allocation accounting changes only when ANGLE accepted the request. Save
    // the real GL error flags for the page, even across internal operations.
    fn collect_errors(&mut self) -> Result<bool, String> {
        for i in 0..16 {
            let e = unsafe { self.gl.get_error() };
            if e == gl::NO_ERROR {
                return Ok(i != 0);
            }
            if e == gl::OUT_OF_MEMORY || e == gl::CONTEXT_LOST {
                return Err(format!("GPU failure {e:#x}"));
            }
            self.error(e)?;
        }
        Err("GL context error".into())
    }
    pub fn call(&mut self, op: &str, args: &[f64], data: &[u8]) -> Response {
        if args.len() > 32 || data.len() > MAX_BYTES {
            return Err("GL message limit".into());
        }
        let a = Args(args);
        let gl = &self.gl;
        // SAFETY: no page-specified pointer arguments. Only GLES3 scalar state
        // setters are called here. Pointer-bearing commands have separate gates.
        unsafe {
            match op {
                "getError" => {
                    return Ok(json!(self.errors.pop().unwrap_or_else(|| gl.get_error())).into());
                }
                "getParameter" => return self.parameter(a.u(0)?),
                "getSupportedExtensions" => return Ok(json!(self.extra.supported()).into()),
                "getExtension" => return Ok(json!(self.extra.enable(text(data)?, gl)?).into()),
                "enable" | "disable" | "isEnabled" => {
                    let cap = a.u(0)?;
                    if !matches!(
                        cap,
                        gl::BLEND
                            | gl::CULL_FACE
                            | gl::DEPTH_TEST
                            | gl::DITHER
                            | gl::POLYGON_OFFSET_FILL
                            | gl::SAMPLE_ALPHA_TO_COVERAGE
                            | gl::SAMPLE_COVERAGE
                            | gl::SCISSOR_TEST
                            | gl::STENCIL_TEST
                            | gl::RASTERIZER_DISCARD
                    ) {
                        return self.error(gl::INVALID_ENUM);
                    }
                    match op {
                        "enable" => gl.enable(cap),
                        "disable" => gl.disable(cap),
                        _ => return Ok(json!(gl.is_enabled(cap)).into()),
                    }
                }
                "clear" => gl.clear(a.u(0)?),
                "clearColor" => gl.clear_color(a.f(0)?, a.f(1)?, a.f(2)?, a.f(3)?),
                "clearDepth" => gl.clear_depth_f32(a.f(0)?),
                "clearStencil" => gl.clear_stencil(a.i(0)?),
                "depthFunc" => gl.depth_func(a.u(0)?),
                "depthMask" => gl.depth_mask(a.b(0)?),
                "depthRange" => gl.depth_range_f32(a.f(0)?, a.f(1)?),
                "colorMask" => {
                    self.mask = [a.b(0)?, a.b(1)?, a.b(2)?, a.b(3)?];
                    self.restore_mask()
                }
                "stencilMask" => gl.stencil_mask(a.u(0)?),
                "stencilMaskSeparate" => gl.stencil_mask_separate(a.u(0)?, a.u(1)?),
                "stencilFunc" => gl.stencil_func(a.u(0)?, a.i(1)?, a.u(2)?),
                "stencilFuncSeparate" => {
                    gl.stencil_func_separate(a.u(0)?, a.u(1)?, a.i(2)?, a.u(3)?)
                }
                "stencilOp" => gl.stencil_op(a.u(0)?, a.u(1)?, a.u(2)?),
                "stencilOpSeparate" => gl.stencil_op_separate(a.u(0)?, a.u(1)?, a.u(2)?, a.u(3)?),
                "blendColor" => gl.blend_color(a.f(0)?, a.f(1)?, a.f(2)?, a.f(3)?),
                "blendEquation" => gl.blend_equation(a.u(0)?),
                "blendEquationSeparate" => gl.blend_equation_separate(a.u(0)?, a.u(1)?),
                "blendFunc" => gl.blend_func(a.u(0)?, a.u(1)?),
                "blendFuncSeparate" => gl.blend_func_separate(a.u(0)?, a.u(1)?, a.u(2)?, a.u(3)?),
                "viewport" => gl.viewport(a.i(0)?, a.i(1)?, a.i(2)?, a.i(3)?),
                "scissor" => gl.scissor(a.i(0)?, a.i(1)?, a.i(2)?, a.i(3)?),
                "lineWidth" => gl.line_width(a.f(0)?),
                "frontFace" => gl.front_face(a.u(0)?),
                "cullFace" => gl.cull_face(a.u(0)?),
                "polygonOffset" => gl.polygon_offset(a.f(0)?, a.f(1)?),
                "sampleCoverage" => gl.sample_coverage(a.f(0)?, a.b(1)?),
                "hint" => gl.hint(a.u(0)?, a.u(1)?),
                "finish" => gl.finish(),
                "flush" => gl.flush(),
                "createTexture" => return self.objects.add(gl.create_texture()?),
                "bindTexture" => gl.bind_texture(a.u(0)?, self.objects.opt(a.u(1)?)?),
                "deleteTexture" => {
                    if let Some(t) = self.objects.remove::<gl::NativeTexture>(a.u(0)?)? {
                        gl.delete_texture(t);
                        self.pixels
                            .storage
                            .delete(t.id(), &self.active_framebuffers());
                        self.pixels.delete(t.id());
                    }
                }
                "isTexture" => {
                    return Ok(
                        json!(self.objects.get(a.u(0)?).is_ok_and(|t| gl.is_texture(t))).into(),
                    );
                }
                "activeTexture" => gl.active_texture(a.u(0)?),
                _ if op.ends_with("Sync") || op == "getSyncParameter" => {
                    return self.sync_call(op, a);
                }
                _ if op.contains("Query") => return self.query_call(op, a),
                "isSampler" => {
                    return Ok(json!(
                        self.extra.is_sampler.ok_or("glIsSampler unavailable")?(a.u(0)?) != 0
                    )
                    .into());
                }
                "getSamplerParameter" => {
                    let s = self.objects.get(a.u(0)?)?;
                    let p = a.u(1)?;
                    return Ok(match p {
                        gl::TEXTURE_WRAP_S
                        | gl::TEXTURE_WRAP_T
                        | gl::TEXTURE_WRAP_R
                        | gl::TEXTURE_MIN_FILTER
                        | gl::TEXTURE_MAG_FILTER
                        | gl::TEXTURE_COMPARE_MODE
                        | gl::TEXTURE_COMPARE_FUNC => json!(gl.get_sampler_parameter_i32(s, p)),
                        gl::TEXTURE_MIN_LOD | gl::TEXTURE_MAX_LOD | gl::TEXTURE_MAX_ANISOTROPY => {
                            json!(gl.get_sampler_parameter_f32(s, p))
                        }
                        _ => return self.error(gl::INVALID_ENUM),
                    }
                    .into());
                }
                "createSampler" => return self.objects.add(gl.create_sampler()?),
                "bindSampler" => gl.bind_sampler(a.u(0)?, self.objects.opt(a.u(1)?)?),
                "deleteSampler" => {
                    if let Some(s) = self.objects.remove(a.u(0)?)? {
                        gl.delete_sampler(s)
                    }
                }
                "samplerParameteri" => {
                    gl.sampler_parameter_i32(self.objects.get(a.u(0)?)?, a.u(1)?, a.i(2)?)
                }
                "samplerParameterf" => {
                    gl.sampler_parameter_f32(self.objects.get(a.u(0)?)?, a.u(1)?, a.f(2)?)
                }
                "readPixels" | "pixelStorei" | "generateMipmap" | "getTexParameter" => {
                    return self.pixel_call(op, args, data);
                }
                _ if op.starts_with("tex")
                    || op.starts_with("compressedTex")
                    || op.starts_with("copyTex") =>
                {
                    return self.pixel_call(op, args, data);
                }
                _ if op.contains("Framebuffer")
                    || op.contains("Renderbuffer")
                    || op.starts_with("framebuffer")
                    || op.starts_with("renderbuffer")
                    || op.starts_with("clearBuffer")
                    || matches!(
                        op,
                        "readBuffer" | "drawBuffers" | "getInternalformatParameter"
                    ) =>
                {
                    return self.framebuffer_call(op, a, data);
                }
                _ if op.contains("Buffer")
                    || op.starts_with("buffer")
                    || op.contains("Vertex")
                    || op.starts_with("vertex")
                    || op.starts_with("draw") =>
                {
                    return self.buffer_call(op, a, data);
                }
                _ => return self.program_call(op, a, data),
            }
        }
        Ok(Default::default())
    }
}
