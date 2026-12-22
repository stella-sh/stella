use super::*;
use std::ffi::{CStr, CString, c_char};

// A WebGL extension may have a different native name or require several GLES
// extensions. Native support alone does not expose any WebGL entry point.
const SHARED: &[&str] = &[
    "WEBGL_multi_draw",
    "EXT_color_buffer_half_float",
    "EXT_float_blend",
    "EXT_texture_filter_anisotropic",
    "OES_texture_float_linear",
    "KHR_parallel_shader_compile",
    "EXT_texture_compression_bptc",
    "EXT_texture_compression_rgtc",
    "WEBGL_compressed_texture_etc",
    "WEBGL_compressed_texture_etc1",
    "WEBGL_compressed_texture_s3tc",
    "WEBGL_compressed_texture_s3tc_srgb",
    "WEBGL_compressed_texture_astc",
    "WEBGL_compressed_texture_pvrtc",
];
const WEBGL1: &[&str] = &[
    "ANGLE_instanced_arrays",
    "OES_vertex_array_object",
    "WEBGL_draw_buffers",
    "OES_standard_derivatives",
    "EXT_frag_depth",
    "EXT_shader_texture_lod",
    "OES_element_index_uint",
    "OES_texture_float",
    "OES_texture_half_float",
    "OES_texture_half_float_linear",
    "OES_fbo_render_mipmap",
    "WEBGL_depth_texture",
    "WEBGL_color_buffer_float",
    "EXT_sRGB",
    "EXT_blend_minmax",
];
const WEBGL2: &[&str] = &[
    "EXT_color_buffer_float",
    "WEBGL_render_shared_exponent",
    "EXT_disjoint_timer_query_webgl2",
    "WEBGL_draw_instanced_base_vertex_base_instance",
    "WEBGL_multi_draw_instanced_base_vertex_base_instance",
];
/// Only for the owner's own pinned game: GPU timings can tell a page about other work on the GPU, and base vertices rely
/// on the driver's bounds checks alone.
const OWNER_ONLY: &[&str] = &[
    "EXT_disjoint_timer_query_webgl2",
    "WEBGL_draw_instanced_base_vertex_base_instance",
    "WEBGL_multi_draw_instanced_base_vertex_base_instance",
];
fn dependencies(name: &str) -> &[&str] {
    match name {
        "WEBGL_draw_buffers" => &["EXT_draw_buffers"],
        "WEBGL_multi_draw" => &["ANGLE_multi_draw"],
        "EXT_disjoint_timer_query_webgl2" => &["EXT_disjoint_timer_query"],
        "WEBGL_draw_instanced_base_vertex_base_instance" => &["ANGLE_base_vertex_base_instance"],
        "WEBGL_multi_draw_instanced_base_vertex_base_instance" => {
            &["ANGLE_multi_draw", "ANGLE_base_vertex_base_instance"]
        }
        "WEBGL_depth_texture" => &["ANGLE_depth_texture", "OES_packed_depth_stencil"],
        "WEBGL_color_buffer_float" => &["OES_texture_float", "CHROMIUM_color_buffer_float_rgba"],
        "WEBGL_render_shared_exponent" => &["QCOM_render_shared_exponent"],
        "WEBGL_compressed_texture_etc" => &["ANGLE_compressed_texture_etc"],
        "WEBGL_compressed_texture_etc1" => &["OES_compressed_ETC1_RGB8_texture"],
        "WEBGL_compressed_texture_s3tc" => &[
            "EXT_texture_compression_dxt1",
            "ANGLE_texture_compression_dxt3",
            "ANGLE_texture_compression_dxt5",
        ],
        "WEBGL_compressed_texture_s3tc_srgb" => &["EXT_texture_compression_s3tc_srgb"],
        "WEBGL_compressed_texture_astc" => &["KHR_texture_compression_astc_ldr"],
        "WEBGL_compressed_texture_pvrtc" => &["IMG_texture_compression_pvrtc"],
        _ => &[],
    }
}
fn native_names(name: &str) -> impl Iterator<Item = &str> {
    let deps = dependencies(name);
    deps.iter().copied().chain(deps.is_empty().then_some(name))
}
type Compressed2 = unsafe extern "system" fn(u32, i32, u32, i32, i32, i32, i32, *const c_void);
type Compressed3 = unsafe extern "system" fn(u32, i32, u32, i32, i32, i32, i32, i32, *const c_void);
type Request = unsafe extern "system" fn(*const c_char);
type GetString = unsafe extern "system" fn(u32) -> *const c_char;
type GetOffset = unsafe extern "system" fn(u32, u32, *mut *mut c_void);
type GetUnsigned = unsafe extern "system" fn(u32, u32, *mut u32);
type DrawRange = unsafe extern "system" fn(u32, u32, u32, i32, u32, *const c_void);
type GetInt = unsafe extern "system" fn(u32, u32, *mut i32);
type IsName = unsafe extern "system" fn(u32) -> u8;
type GetU64 = unsafe extern "system" fn(u32, u32, *mut u64);
type Ints = *const i32;
type Offsets = *const *const c_void;
/// ANGLE's multi-draws, each with the lists of its WebGL call in ANGLE's order.
#[derive(Default)]
pub(super) struct MultiDraw {
    pub(super) arrays: Option<unsafe extern "system" fn(u32, Ints, Ints, i32)>,
    pub(super) arrays_instanced: Option<unsafe extern "system" fn(u32, Ints, Ints, Ints, i32)>,
    pub(super) arrays_base:
        Option<unsafe extern "system" fn(u32, Ints, Ints, Ints, *const u32, i32)>,
    pub(super) elements: Option<unsafe extern "system" fn(u32, Ints, u32, Offsets, i32)>,
    pub(super) elements_instanced:
        Option<unsafe extern "system" fn(u32, Ints, u32, Offsets, Ints, i32)>,
    pub(super) elements_base:
        Option<unsafe extern "system" fn(u32, Ints, u32, Offsets, Ints, Ints, *const u32, i32)>,
}
pub(super) struct Extra {
    request: Option<Request>,
    pub(super) compressed2: Option<Compressed2>,
    pub(super) compressed3: Option<Compressed3>,
    supported: Vec<&'static str>,
    enabled: HashSet<String>,
    available: HashSet<String>,
    exposed: HashSet<&'static str>,
    pub(super) shader: Option<GetInt>,
    pub(super) is_vao: Option<IsName>,
    pub(super) is_sampler: Option<IsName>,
    pub(super) is_query: Option<IsName>,
    pub(super) query: Option<GetInt>,
    pub(super) query_object: Option<GetUnsigned>,
    pub(super) attrib: Option<GetInt>,
    pub(super) attrib_i: Option<GetInt>,
    pub(super) attrib_u: Option<GetUnsigned>,
    pub(super) attrib_ptr: Option<GetOffset>,
    pub(super) draw_range: Option<DrawRange>,
    pub(super) query_time: Option<GetU64>,
    pub(super) multi: MultiDraw,
}
impl Extra {
    pub(super) fn new(
        gl: &gl::Context,
        owner: bool,
        mut loader: impl FnMut(&str) -> *const c_void,
    ) -> Self {
        // SAFETY: each symbol has the indicated GLES3 / ANGLE signature.
        macro_rules! load {
            ($name:literal,$ty:ty) => {{
                let p = loader($name);
                (!p.is_null()).then(|| unsafe { std::mem::transmute::<*const c_void, $ty>(p) })
            }};
        }
        let request = load!("glRequestExtensionANGLE", Request);
        let enabled = gl.supported_extensions().clone();
        let mut available = enabled.clone();
        if request.is_some() && enabled.contains("GL_ANGLE_request_extension") {
            if let Some(get) = load!("glGetString", GetString) {
                let ptr = unsafe { get(0x93A8) }; // GL_REQUESTABLE_EXTENSIONS_ANGLE
                if !ptr.is_null() {
                    available.extend(
                        unsafe { CStr::from_ptr(ptr) }
                            .to_string_lossy()
                            .split_whitespace()
                            .map(str::to_owned),
                    )
                }
            }
        }
        let version = if gl.version().major == 2 {
            WEBGL1
        } else {
            WEBGL2
        };
        let supported = SHARED
            .iter()
            .chain(version)
            .copied()
            .filter(|name| owner || !OWNER_ONLY.contains(name))
            .filter(|name| native_names(name).all(|dep| available.contains(&format!("GL_{dep}"))))
            .collect();
        Self {
            request,
            compressed2: load!("glCompressedTexImage2D", Compressed2),
            compressed3: load!("glCompressedTexImage3D", Compressed3),
            supported,
            enabled,
            available,
            exposed: HashSet::new(),
            shader: load!("glGetShaderiv", GetInt),
            is_vao: load!("glIsVertexArray", IsName),
            is_sampler: load!("glIsSampler", IsName),
            is_query: load!("glIsQuery", IsName),
            query: load!("glGetQueryiv", GetInt),
            query_object: load!("glGetQueryObjectuiv", GetUnsigned),
            attrib: load!("glGetVertexAttribiv", GetInt),
            attrib_i: load!("glGetVertexAttribIiv", GetInt),
            attrib_u: load!("glGetVertexAttribIuiv", GetUnsigned),
            attrib_ptr: load!("glGetVertexAttribPointerv", GetOffset),
            draw_range: load!("glDrawRangeElements", DrawRange),
            query_time: load!("glGetQueryObjectui64vEXT", GetU64),
            multi: MultiDraw {
                arrays: load!("glMultiDrawArraysANGLE", _),
                arrays_instanced: load!("glMultiDrawArraysInstancedANGLE", _),
                arrays_base: load!("glMultiDrawArraysInstancedBaseInstanceANGLE", _),
                elements: load!("glMultiDrawElementsANGLE", _),
                elements_instanced: load!("glMultiDrawElementsInstancedANGLE", _),
                elements_base: load!("glMultiDrawElementsInstancedBaseVertexBaseInstanceANGLE", _),
            },
        }
    }
    pub(super) fn supported(&self) -> &[&'static str] {
        &self.supported
    }
    // glGetStringi and NUM_EXTENSIONS do not exist on GLES2. Re-read the
    // actual enabled string after every request, including implicit enables.
    pub(super) fn request_gl(&mut self, name: &str, gl: &gl::Context) -> Result<bool, String> {
        let ext = format!("GL_{name}");
        if self.enabled.contains(&ext) {
            return Ok(true);
        }
        if !self.available.contains(&ext) {
            return Ok(false);
        }
        let request = self.request.ok_or("extension unavailable")?;
        let c = CString::new(ext.as_str()).map_err(|_| "extension name")?;
        unsafe {
            request(c.as_ptr());
            self.enabled = gl
                .get_parameter_string(gl::EXTENSIONS)
                .split_whitespace()
                .map(str::to_owned)
                .collect();
        }
        Ok(self.enabled.contains(&ext))
    }
    pub(super) fn has(&self, name: &str) -> bool {
        self.exposed.contains(name)
    }
    pub(super) fn enable(&mut self, name: &str, gl: &gl::Context) -> Result<bool, String> {
        let Some(&name) = self.supported.iter().find(|s| s.eq_ignore_ascii_case(name)) else {
            return Ok(false);
        };
        if self.has(name) {
            return Ok(true);
        }
        for dep in native_names(name) {
            if !self.request_gl(dep, gl)? {
                return Ok(false);
            }
        }
        self.exposed.insert(name);
        // WebGL specifies these implicit extension enables where supported.
        match name {
            "OES_texture_float" => {
                self.enable("WEBGL_color_buffer_float", gl)?;
            }
            "OES_texture_half_float" => {
                self.enable("EXT_color_buffer_half_float", gl)?;
            }
            "EXT_color_buffer_float" | "WEBGL_color_buffer_float" => {
                self.enable("EXT_float_blend", gl)?;
            }
            _ => (),
        }
        Ok(true)
    }
}

impl Dispatch {
    pub(super) fn parameter(&mut self, p: u32) -> Response {
        use gl::*;
        if p == MAX_TEXTURE_MAX_ANISOTROPY_EXT && !self.extra.has("EXT_texture_filter_anisotropic")
        {
            return self.error(INVALID_ENUM);
        }
        // ES2 extensions use the ES3 token values but must actually be enabled.
        // Other ES3-only pnames still fail in GLES2. Return null, not a zero
        // that looks like a legitimate query result, on driver validation errors.
        if self.webgl1 {
            let allowed = match p {
                0x9247 | READ_FRAMEBUFFER_BINDING => false,
                VERTEX_ARRAY_BINDING => self.extra.has("OES_vertex_array_object"),
                FRAGMENT_SHADER_DERIVATIVE_HINT => self.extra.has("OES_standard_derivatives"),
                MAX_DRAW_BUFFERS | MAX_COLOR_ATTACHMENTS | DRAW_BUFFER0..=DRAW_BUFFER15 => {
                    self.extra.has("WEBGL_draw_buffers")
                }
                _ => true,
            };
            if !allowed {
                return self.error(INVALID_ENUM);
            }
            self.collect_errors()?;
        }
        let g = &self.gl;
        // glGet*v writes a variable number of words depending on pname. No
        // catch-all one-word query is safe for a page-supplied enum.
        let value = unsafe {
            match p {
                0x9247 => json!(sync::MAX_WAIT_NS),
                sync::GPU_DISJOINT => {
                    if !self.extra.has("EXT_disjoint_timer_query_webgl2") {
                        return self.error(INVALID_ENUM);
                    }
                    json!(g.get_parameter_i32(p) != 0)
                }
                0x9240 | 0x9241 | 0x9243 => return self.pixels.parameter(p),
                ALPHA_BITS if !self.alpha && g.get_parameter_i32(DRAW_FRAMEBUFFER_BINDING) == 0 => {
                    json!(0)
                }
                VENDOR => json!("Stella"),
                RENDERER => json!("Stella WebGL"),
                VERSION if self.webgl1 => json!("WebGL 1.0 (OpenGL ES 2.0)"),
                SHADING_LANGUAGE_VERSION if self.webgl1 => {
                    json!("WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.00)")
                }
                VERSION => json!("WebGL 2.0 (OpenGL ES 3.0)"),
                SHADING_LANGUAGE_VERSION => json!("WebGL GLSL ES 3.00 (OpenGL ES GLSL ES 3.0)"),
                COMPRESSED_TEXTURE_FORMATS => json!(self.compressed_formats().collect::<Vec<_>>()),
                VIEWPORT | SCISSOR_BOX => {
                    let mut v = [0; 4];
                    g.get_parameter_i32_slice(p, &mut v);
                    json!(v)
                }
                MAX_VIEWPORT_DIMS => {
                    let mut v = [0; 2];
                    g.get_parameter_i32_slice(p, &mut v);
                    json!(v)
                }
                COLOR_WRITEMASK => json!(self.mask),
                ALIASED_LINE_WIDTH_RANGE | ALIASED_POINT_SIZE_RANGE | DEPTH_RANGE => {
                    let mut v = [0.; 2];
                    g.get_parameter_f32_slice(p, &mut v);
                    json!(v)
                }
                BLEND_COLOR | COLOR_CLEAR_VALUE => {
                    let mut v = [0.; 4];
                    g.get_parameter_f32_slice(p, &mut v);
                    json!(v)
                }
                BLEND
                | CULL_FACE
                | DEPTH_TEST
                | DEPTH_WRITEMASK
                | DITHER
                | POLYGON_OFFSET_FILL
                | RASTERIZER_DISCARD
                | SAMPLE_ALPHA_TO_COVERAGE
                | SAMPLE_COVERAGE
                | SAMPLE_COVERAGE_INVERT
                | SCISSOR_TEST
                | STENCIL_TEST
                | TRANSFORM_FEEDBACK_ACTIVE
                | TRANSFORM_FEEDBACK_PAUSED => json!(g.get_parameter_bool(p)),
                DEPTH_CLEAR_VALUE
                | LINE_WIDTH
                | POLYGON_OFFSET_FACTOR
                | POLYGON_OFFSET_UNITS
                | SAMPLE_COVERAGE_VALUE
                | MAX_TEXTURE_LOD_BIAS
                | MAX_TEXTURE_MAX_ANISOTROPY_EXT => json!(g.get_parameter_f32(p)),
                MAX_SERVER_WAIT_TIMEOUT
                | MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS
                | MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS
                | MAX_ELEMENT_INDEX
                | MAX_UNIFORM_BLOCK_SIZE => json!(g.get_parameter_i64(p)),
                STENCIL_WRITEMASK
                | STENCIL_BACK_WRITEMASK
                | STENCIL_VALUE_MASK
                | STENCIL_BACK_VALUE_MASK => json!(g.get_parameter_i32(p) as u32),
                ACTIVE_TEXTURE
                | ALPHA_BITS
                | ARRAY_BUFFER_BINDING
                | BLEND_DST_ALPHA
                | BLEND_DST_RGB
                | BLEND_EQUATION_ALPHA
                | BLEND_EQUATION_RGB
                | BLEND_SRC_ALPHA
                | BLEND_SRC_RGB
                | BLUE_BITS
                | CULL_FACE_MODE
                | CURRENT_PROGRAM
                | DEPTH_BITS
                | DEPTH_FUNC
                | ELEMENT_ARRAY_BUFFER_BINDING
                | FRAMEBUFFER_BINDING
                | FRONT_FACE
                | GENERATE_MIPMAP_HINT
                | GREEN_BITS
                | IMPLEMENTATION_COLOR_READ_FORMAT
                | IMPLEMENTATION_COLOR_READ_TYPE
                | MAX_COMBINED_TEXTURE_IMAGE_UNITS
                | MAX_CUBE_MAP_TEXTURE_SIZE
                | MAX_FRAGMENT_UNIFORM_VECTORS
                | MAX_RENDERBUFFER_SIZE
                | MAX_TEXTURE_IMAGE_UNITS
                | MAX_TEXTURE_SIZE
                | MAX_VARYING_VECTORS
                | MAX_VERTEX_ATTRIBS
                | MAX_VERTEX_TEXTURE_IMAGE_UNITS
                | MAX_VERTEX_UNIFORM_VECTORS
                | PACK_ALIGNMENT
                | RED_BITS
                | RENDERBUFFER_BINDING
                | SAMPLE_BUFFERS
                | SAMPLES
                | STENCIL_BACK_FAIL
                | STENCIL_BACK_FUNC
                | STENCIL_BACK_PASS_DEPTH_FAIL
                | STENCIL_BACK_PASS_DEPTH_PASS
                | STENCIL_BACK_REF
                | STENCIL_BITS
                | STENCIL_CLEAR_VALUE
                | STENCIL_FAIL
                | STENCIL_FUNC
                | STENCIL_PASS_DEPTH_FAIL
                | STENCIL_PASS_DEPTH_PASS
                | STENCIL_REF
                | SUBPIXEL_BITS
                | TEXTURE_BINDING_2D
                | TEXTURE_BINDING_CUBE_MAP
                | UNPACK_ALIGNMENT
                | COPY_READ_BUFFER_BINDING
                | COPY_WRITE_BUFFER_BINDING
                | DRAW_BUFFER0..=DRAW_BUFFER15
                | FRAGMENT_SHADER_DERIVATIVE_HINT
                | MAX_3D_TEXTURE_SIZE
                | MAX_ARRAY_TEXTURE_LAYERS
                | MAX_COLOR_ATTACHMENTS
                | MAX_COMBINED_UNIFORM_BLOCKS
                | MAX_DRAW_BUFFERS
                | MAX_ELEMENTS_INDICES
                | MAX_ELEMENTS_VERTICES
                | MAX_FRAGMENT_INPUT_COMPONENTS
                | MAX_FRAGMENT_UNIFORM_BLOCKS
                | MAX_FRAGMENT_UNIFORM_COMPONENTS
                | MAX_PROGRAM_TEXEL_OFFSET
                | MAX_SAMPLES
                | MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS
                | MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS
                | MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS
                | MAX_UNIFORM_BUFFER_BINDINGS
                | MAX_VARYING_COMPONENTS
                | MAX_VERTEX_OUTPUT_COMPONENTS
                | MAX_VERTEX_UNIFORM_BLOCKS
                | MAX_VERTEX_UNIFORM_COMPONENTS
                | MIN_PROGRAM_TEXEL_OFFSET
                | PACK_ROW_LENGTH
                | PACK_SKIP_PIXELS
                | PACK_SKIP_ROWS
                | PIXEL_PACK_BUFFER_BINDING
                | PIXEL_UNPACK_BUFFER_BINDING
                | READ_BUFFER
                | READ_FRAMEBUFFER_BINDING
                | SAMPLER_BINDING
                | TEXTURE_BINDING_2D_ARRAY
                | TEXTURE_BINDING_3D
                | TRANSFORM_FEEDBACK_BINDING
                | TRANSFORM_FEEDBACK_BUFFER_BINDING
                | UNIFORM_BUFFER_BINDING
                | UNIFORM_BUFFER_OFFSET_ALIGNMENT
                | UNPACK_IMAGE_HEIGHT
                | UNPACK_ROW_LENGTH
                | UNPACK_SKIP_IMAGES
                | UNPACK_SKIP_PIXELS
                | UNPACK_SKIP_ROWS
                | VERTEX_ARRAY_BINDING => json!(g.get_parameter_i32(p)),
                _ => return self.error(INVALID_ENUM),
            }
        };
        if self.webgl1 && self.collect_errors()? {
            return Ok(Default::default());
        }
        Ok(value.into())
    }
}
