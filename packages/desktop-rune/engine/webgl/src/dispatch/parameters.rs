use super::*;
use std::ffi::{CStr, CString, c_char};

// Only extensions whose WebGL-facing API and state are handled by the bridge.
const EXTENSIONS: &[&str] = &[
    "EXT_color_buffer_float",
    "EXT_color_buffer_half_float",
    "EXT_float_blend",
    "EXT_texture_filter_anisotropic",
    "OES_texture_float_linear",
    "KHR_parallel_shader_compile",
];

type Request = unsafe extern "system" fn(*const c_char);
type GetString = unsafe extern "system" fn(u32) -> *const c_char;
type GetOffset = unsafe extern "system" fn(u32, u32, *mut *mut c_void);
type GetUnsigned = unsafe extern "system" fn(u32, u32, *mut u32);
type DrawRange = unsafe extern "system" fn(u32, u32, u32, i32, u32, *const c_void);
type GetInt = unsafe extern "system" fn(u32, u32, *mut i32);
type IsName = unsafe extern "system" fn(u32) -> u8;
pub(super) struct Extra {
    request: Option<Request>,
    supported: Vec<&'static str>,
    enabled: HashSet<String>,
    pub(super) shader: Option<GetInt>,
    pub(super) is_vao: Option<IsName>,
    pub(super) is_sampler: Option<IsName>,
    pub(super) is_query: Option<IsName>,
    pub(super) query: Option<GetInt>,
    pub(super) attrib: Option<GetInt>,
    pub(super) attrib_i: Option<GetInt>,
    pub(super) attrib_u: Option<GetUnsigned>,
    pub(super) attrib_ptr: Option<GetOffset>,
    pub(super) draw_range: Option<DrawRange>,
}
impl Extra {
    pub(super) fn new(gl: &gl::Context, mut loader: impl FnMut(&str) -> *const c_void) -> Self {
        // SAFETY: each symbol has the indicated GLES3 / ANGLE signature.
        macro_rules! load {
            ($name:literal,$ty:ty) => {{
                let p = loader($name);
                (!p.is_null()).then(|| unsafe { std::mem::transmute::<*const c_void, $ty>(p) })
            }};
        }
        let request = load!("glRequestExtensionANGLE", Request);
        let mut enabled = gl.supported_extensions().clone();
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
        let supported = EXTENSIONS
            .iter()
            .copied()
            .filter(|name| available.contains(&format!("GL_{name}")))
            .collect();
        enabled.retain(|name| {
            EXTENSIONS
                .iter()
                .any(|s| name.strip_prefix("GL_") == Some(*s))
        });
        Self {
            request,
            supported,
            enabled,
            shader: load!("glGetShaderiv", GetInt),
            is_vao: load!("glIsVertexArray", IsName),
            is_sampler: load!("glIsSampler", IsName),
            is_query: load!("glIsQuery", IsName),
            query: load!("glGetQueryiv", GetInt),
            attrib: load!("glGetVertexAttribiv", GetInt),
            attrib_i: load!("glGetVertexAttribIiv", GetInt),
            attrib_u: load!("glGetVertexAttribIuiv", GetUnsigned),
            attrib_ptr: load!("glGetVertexAttribPointerv", GetOffset),
            draw_range: load!("glDrawRangeElements", DrawRange),
        }
    }
    pub(super) fn supported(&self) -> &[&'static str] {
        &self.supported
    }
    pub(super) fn enable(&mut self, name: &str, gl: &gl::Context) -> Result<bool, String> {
        let Some(name) = self.supported.iter().find(|s| s.eq_ignore_ascii_case(name)) else {
            return Ok(false);
        };
        let ext = format!("GL_{name}");
        if !self.enabled.contains(&ext) {
            let request = self.request.ok_or("extension unavailable")?;
            let c = CString::new(ext.as_str()).map_err(|_| "extension name")?;
            unsafe {
                request(c.as_ptr());
                let n = gl.get_parameter_i32(gl::NUM_EXTENSIONS);
                if !(0..n).any(|i| gl.get_parameter_indexed_string(gl::EXTENSIONS, i as u32) == ext)
                {
                    return Ok(false);
                }
            }
            self.enabled.insert(ext);
        }
        Ok(true)
    }
}

impl Dispatch {
    pub(super) fn parameter(&mut self, p: u32) -> Response {
        use gl::*;
        let g = &self.gl;
        // glGet*v writes a variable number of words depending on pname. No
        // catch-all one-word query is safe for a page-supplied enum.
        let value = unsafe {
            match p {
                0x9247 => json!(sync::MAX_WAIT_NS),
                0x9240 | 0x9241 | 0x9243 => return self.pixels.parameter(p),
                ALPHA_BITS if !self.alpha && g.get_parameter_i32(DRAW_FRAMEBUFFER_BINDING) == 0 => {
                    json!(0)
                }
                VENDOR => json!("Stella"),
                RENDERER => json!("Stella WebGL"),
                VERSION => json!("WebGL 2.0 (OpenGL ES 3.0)"),
                SHADING_LANGUAGE_VERSION => json!("WebGL GLSL ES 3.00 (OpenGL ES GLSL ES 3.0)"),
                COMPRESSED_TEXTURE_FORMATS => json!([]), // no compressed texture extensions exposed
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
        Ok(value.into())
    }
}
