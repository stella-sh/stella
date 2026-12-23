(function (N, g, bitmapPixels) {
  "use strict";
  // A page owns a set of independent contexts. Keep all native names private:
  // even identical GL names on two canvases must not be interchangeable.
  var canvases = new WeakMap(), contexts = new WeakMap(), names = new WeakMap();
  var types = { A: "Sampler", B: "Buffer", F: "Framebuffer", P: "Program", Q: "Query", R: "Renderbuffer",
    S: "Shader", T: "Texture", V: "VertexArrayObject", X: "TransformFeedback", Y: "Sync" };
  function fail(reason) {
    N.fail("WebGL " + reason);
    throw new g.DOMException("WebGL " + reason, "NotSupportedError");
  }
  function api(name, parent) {
    function C() { throw new TypeError("Illegal constructor"); }
    Object.defineProperty(C, "name", { value: name });
    if (parent) Object.setPrototypeOf(C.prototype, parent.prototype);
    if (typeof Symbol === "function" && Symbol.toStringTag) Object.defineProperty(C.prototype, Symbol.toStringTag, { value: name });
    g[name] = C;
    return C;
  }
  var GL1 = api("WebGLRenderingContext"), GL = api("WebGL2RenderingContext"), proto = GL.prototype;
  var GLObject = api("WebGLObject"), classes = {};
  Object.keys(types).forEach(function (t) { classes[t] = api("WebGL" + types[t], GLObject); });
  var VaoOES = api("WebGLVertexArrayObjectOES", GLObject);
  classes.L = api("WebGLUniformLocation");
  var ActiveInfo = api("WebGLActiveInfo"), Precision = api("WebGLShaderPrecisionFormat");
  function record(C, values) {
    var result = Object.create(C.prototype);
    Object.keys(values).forEach(function (key) {
      Object.defineProperty(result, key, { value: values[key], enumerable: true });
    });
    return result;
  }
  function WebGLContextEvent(type, init) {
    g.Event.call(this, type, init);
    Object.defineProperty(this, "statusMessage", { value: init && init.statusMessage ? String(init.statusMessage) : "", enumerable: true });
  }
  Object.setPrototypeOf(WebGLContextEvent.prototype, g.Event.prototype);
  g.WebGLContextEvent = WebGLContextEvent;

  // Constants from the WebGLRenderingContextBase and WebGL2RenderingContextBase IDL.
  function constants(target, table) {
    Object.keys(table).forEach(function (key) {
      Object.defineProperty(target, key, { value: table[key], enumerable: true });
    });
  }
  var base = {
    DEPTH_BUFFER_BIT: 0x00000100, STENCIL_BUFFER_BIT: 0x00000400, COLOR_BUFFER_BIT: 0x00004000, POINTS: 0x0000,
    LINES: 0x0001, LINE_LOOP: 0x0002, LINE_STRIP: 0x0003, TRIANGLES: 0x0004, TRIANGLE_STRIP: 0x0005,
    TRIANGLE_FAN: 0x0006, ZERO: 0, ONE: 1, SRC_COLOR: 0x0300, ONE_MINUS_SRC_COLOR: 0x0301, SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303, DST_ALPHA: 0x0304, ONE_MINUS_DST_ALPHA: 0x0305, DST_COLOR: 0x0306,
    ONE_MINUS_DST_COLOR: 0x0307, SRC_ALPHA_SATURATE: 0x0308, FUNC_ADD: 0x8006, BLEND_EQUATION: 0x8009,
    BLEND_EQUATION_RGB: 0x8009, BLEND_EQUATION_ALPHA: 0x883D, FUNC_SUBTRACT: 0x800A, FUNC_REVERSE_SUBTRACT: 0x800B,
    BLEND_DST_RGB: 0x80C8, BLEND_SRC_RGB: 0x80C9, BLEND_DST_ALPHA: 0x80CA, BLEND_SRC_ALPHA: 0x80CB,
    CONSTANT_COLOR: 0x8001, ONE_MINUS_CONSTANT_COLOR: 0x8002, CONSTANT_ALPHA: 0x8003, ONE_MINUS_CONSTANT_ALPHA: 0x8004,
    BLEND_COLOR: 0x8005, ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893, ARRAY_BUFFER_BINDING: 0x8894,
    ELEMENT_ARRAY_BUFFER_BINDING: 0x8895, STREAM_DRAW: 0x88E0, STATIC_DRAW: 0x88E4, DYNAMIC_DRAW: 0x88E8,
    BUFFER_SIZE: 0x8764, BUFFER_USAGE: 0x8765, CURRENT_VERTEX_ATTRIB: 0x8626, FRONT: 0x0404, BACK: 0x0405,
    FRONT_AND_BACK: 0x0408, CULL_FACE: 0x0B44, BLEND: 0x0BE2, DITHER: 0x0BD0, STENCIL_TEST: 0x0B90, DEPTH_TEST: 0x0B71,
    SCISSOR_TEST: 0x0C11, POLYGON_OFFSET_FILL: 0x8037, SAMPLE_ALPHA_TO_COVERAGE: 0x809E, SAMPLE_COVERAGE: 0x80A0,
    NO_ERROR: 0, INVALID_ENUM: 0x0500, INVALID_VALUE: 0x0501, INVALID_OPERATION: 0x0502, OUT_OF_MEMORY: 0x0505,
    CW: 0x0900, CCW: 0x0901, LINE_WIDTH: 0x0B21, ALIASED_POINT_SIZE_RANGE: 0x846D, ALIASED_LINE_WIDTH_RANGE: 0x846E,
    CULL_FACE_MODE: 0x0B45, FRONT_FACE: 0x0B46, DEPTH_RANGE: 0x0B70, DEPTH_WRITEMASK: 0x0B72,
    DEPTH_CLEAR_VALUE: 0x0B73, DEPTH_FUNC: 0x0B74, STENCIL_CLEAR_VALUE: 0x0B91, STENCIL_FUNC: 0x0B92,
    STENCIL_FAIL: 0x0B94, STENCIL_PASS_DEPTH_FAIL: 0x0B95, STENCIL_PASS_DEPTH_PASS: 0x0B96, STENCIL_REF: 0x0B97,
    STENCIL_VALUE_MASK: 0x0B93, STENCIL_WRITEMASK: 0x0B98, STENCIL_BACK_FUNC: 0x8800, STENCIL_BACK_FAIL: 0x8801,
    STENCIL_BACK_PASS_DEPTH_FAIL: 0x8802, STENCIL_BACK_PASS_DEPTH_PASS: 0x8803, STENCIL_BACK_REF: 0x8CA3,
    STENCIL_BACK_VALUE_MASK: 0x8CA4, STENCIL_BACK_WRITEMASK: 0x8CA5, VIEWPORT: 0x0BA2, SCISSOR_BOX: 0x0C10,
    COLOR_CLEAR_VALUE: 0x0C22, COLOR_WRITEMASK: 0x0C23, UNPACK_ALIGNMENT: 0x0CF5, PACK_ALIGNMENT: 0x0D05,
    MAX_TEXTURE_SIZE: 0x0D33, MAX_VIEWPORT_DIMS: 0x0D3A, SUBPIXEL_BITS: 0x0D50, RED_BITS: 0x0D52, GREEN_BITS: 0x0D53,
    BLUE_BITS: 0x0D54, ALPHA_BITS: 0x0D55, DEPTH_BITS: 0x0D56, STENCIL_BITS: 0x0D57, POLYGON_OFFSET_UNITS: 0x2A00,
    POLYGON_OFFSET_FACTOR: 0x8038, TEXTURE_BINDING_2D: 0x8069, SAMPLE_BUFFERS: 0x80A8, SAMPLES: 0x80A9,
    SAMPLE_COVERAGE_VALUE: 0x80AA, SAMPLE_COVERAGE_INVERT: 0x80AB, COMPRESSED_TEXTURE_FORMATS: 0x86A3,
    DONT_CARE: 0x1100, FASTEST: 0x1101, NICEST: 0x1102, GENERATE_MIPMAP_HINT: 0x8192, BYTE: 0x1400,
    UNSIGNED_BYTE: 0x1401, SHORT: 0x1402, UNSIGNED_SHORT: 0x1403, INT: 0x1404, UNSIGNED_INT: 0x1405, FLOAT: 0x1406,
    DEPTH_COMPONENT: 0x1902, ALPHA: 0x1906, RGB: 0x1907, RGBA: 0x1908, LUMINANCE: 0x1909, LUMINANCE_ALPHA: 0x190A,
    UNSIGNED_SHORT_4_4_4_4: 0x8033, UNSIGNED_SHORT_5_5_5_1: 0x8034, UNSIGNED_SHORT_5_6_5: 0x8363,
    FRAGMENT_SHADER: 0x8B30, VERTEX_SHADER: 0x8B31, MAX_VERTEX_ATTRIBS: 0x8869, MAX_VERTEX_UNIFORM_VECTORS: 0x8DFB,
    MAX_VARYING_VECTORS: 0x8DFC, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8B4D, MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8B4C,
    MAX_TEXTURE_IMAGE_UNITS: 0x8872, MAX_FRAGMENT_UNIFORM_VECTORS: 0x8DFD, SHADER_TYPE: 0x8B4F, DELETE_STATUS: 0x8B80,
    LINK_STATUS: 0x8B82, VALIDATE_STATUS: 0x8B83, ATTACHED_SHADERS: 0x8B85, ACTIVE_UNIFORMS: 0x8B86,
    ACTIVE_ATTRIBUTES: 0x8B89, SHADING_LANGUAGE_VERSION: 0x8B8C, CURRENT_PROGRAM: 0x8B8D, NEVER: 0x0200, LESS: 0x0201,
    EQUAL: 0x0202, LEQUAL: 0x0203, GREATER: 0x0204, NOTEQUAL: 0x0205, GEQUAL: 0x0206, ALWAYS: 0x0207, KEEP: 0x1E00,
    REPLACE: 0x1E01, INCR: 0x1E02, DECR: 0x1E03, INVERT: 0x150A, INCR_WRAP: 0x8507, DECR_WRAP: 0x8508, VENDOR: 0x1F00,
    RENDERER: 0x1F01, VERSION: 0x1F02, NEAREST: 0x2600, LINEAR: 0x2601, NEAREST_MIPMAP_NEAREST: 0x2700,
    LINEAR_MIPMAP_NEAREST: 0x2701, NEAREST_MIPMAP_LINEAR: 0x2702, LINEAR_MIPMAP_LINEAR: 0x2703,
    TEXTURE_MAG_FILTER: 0x2800, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
    TEXTURE_2D: 0x0DE1, TEXTURE: 0x1702, TEXTURE_CUBE_MAP: 0x8513, TEXTURE_BINDING_CUBE_MAP: 0x8514,
    TEXTURE_CUBE_MAP_POSITIVE_X: 0x8515, TEXTURE_CUBE_MAP_NEGATIVE_X: 0x8516, TEXTURE_CUBE_MAP_POSITIVE_Y: 0x8517,
    TEXTURE_CUBE_MAP_NEGATIVE_Y: 0x8518, TEXTURE_CUBE_MAP_POSITIVE_Z: 0x8519, TEXTURE_CUBE_MAP_NEGATIVE_Z: 0x851A,
    MAX_CUBE_MAP_TEXTURE_SIZE: 0x851C, TEXTURE0: 0x84C0, TEXTURE1: 0x84C1, TEXTURE2: 0x84C2, TEXTURE3: 0x84C3,
    TEXTURE4: 0x84C4, TEXTURE5: 0x84C5, TEXTURE6: 0x84C6, TEXTURE7: 0x84C7, TEXTURE8: 0x84C8, TEXTURE9: 0x84C9,
    TEXTURE10: 0x84CA, TEXTURE11: 0x84CB, TEXTURE12: 0x84CC, TEXTURE13: 0x84CD, TEXTURE14: 0x84CE, TEXTURE15: 0x84CF,
    TEXTURE16: 0x84D0, TEXTURE17: 0x84D1, TEXTURE18: 0x84D2, TEXTURE19: 0x84D3, TEXTURE20: 0x84D4, TEXTURE21: 0x84D5,
    TEXTURE22: 0x84D6, TEXTURE23: 0x84D7, TEXTURE24: 0x84D8, TEXTURE25: 0x84D9, TEXTURE26: 0x84DA, TEXTURE27: 0x84DB,
    TEXTURE28: 0x84DC, TEXTURE29: 0x84DD, TEXTURE30: 0x84DE, TEXTURE31: 0x84DF, ACTIVE_TEXTURE: 0x84E0, REPEAT: 0x2901,
    CLAMP_TO_EDGE: 0x812F, MIRRORED_REPEAT: 0x8370, FLOAT_VEC2: 0x8B50, FLOAT_VEC3: 0x8B51, FLOAT_VEC4: 0x8B52,
    INT_VEC2: 0x8B53, INT_VEC3: 0x8B54, INT_VEC4: 0x8B55, BOOL: 0x8B56, BOOL_VEC2: 0x8B57, BOOL_VEC3: 0x8B58,
    BOOL_VEC4: 0x8B59, FLOAT_MAT2: 0x8B5A, FLOAT_MAT3: 0x8B5B, FLOAT_MAT4: 0x8B5C, SAMPLER_2D: 0x8B5E,
    SAMPLER_CUBE: 0x8B60, VERTEX_ATTRIB_ARRAY_ENABLED: 0x8622, VERTEX_ATTRIB_ARRAY_SIZE: 0x8623,
    VERTEX_ATTRIB_ARRAY_STRIDE: 0x8624, VERTEX_ATTRIB_ARRAY_TYPE: 0x8625, VERTEX_ATTRIB_ARRAY_NORMALIZED: 0x886A,
    VERTEX_ATTRIB_ARRAY_POINTER: 0x8645, VERTEX_ATTRIB_ARRAY_BUFFER_BINDING: 0x889F,
    IMPLEMENTATION_COLOR_READ_TYPE: 0x8B9A, IMPLEMENTATION_COLOR_READ_FORMAT: 0x8B9B, COMPILE_STATUS: 0x8B81,
    LOW_FLOAT: 0x8DF0, MEDIUM_FLOAT: 0x8DF1, HIGH_FLOAT: 0x8DF2, LOW_INT: 0x8DF3, MEDIUM_INT: 0x8DF4, HIGH_INT: 0x8DF5,
    FRAMEBUFFER: 0x8D40, RENDERBUFFER: 0x8D41, RGBA4: 0x8056, RGB5_A1: 0x8057, RGBA8: 0x8058, RGB565: 0x8D62,
    DEPTH_COMPONENT16: 0x81A5, STENCIL_INDEX8: 0x8D48, DEPTH_STENCIL: 0x84F9, RENDERBUFFER_WIDTH: 0x8D42,
    RENDERBUFFER_HEIGHT: 0x8D43, RENDERBUFFER_INTERNAL_FORMAT: 0x8D44, RENDERBUFFER_RED_SIZE: 0x8D50,
    RENDERBUFFER_GREEN_SIZE: 0x8D51, RENDERBUFFER_BLUE_SIZE: 0x8D52, RENDERBUFFER_ALPHA_SIZE: 0x8D53,
    RENDERBUFFER_DEPTH_SIZE: 0x8D54, RENDERBUFFER_STENCIL_SIZE: 0x8D55, FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE: 0x8CD0,
    FRAMEBUFFER_ATTACHMENT_OBJECT_NAME: 0x8CD1, FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL: 0x8CD2,
    FRAMEBUFFER_ATTACHMENT_TEXTURE_CUBE_MAP_FACE: 0x8CD3, COLOR_ATTACHMENT0: 0x8CE0, DEPTH_ATTACHMENT: 0x8D00,
    STENCIL_ATTACHMENT: 0x8D20, DEPTH_STENCIL_ATTACHMENT: 0x821A, NONE: 0, FRAMEBUFFER_COMPLETE: 0x8CD5,
    FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8CD6, FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT: 0x8CD7,
    FRAMEBUFFER_INCOMPLETE_DIMENSIONS: 0x8CD9, FRAMEBUFFER_UNSUPPORTED: 0x8CDD, FRAMEBUFFER_BINDING: 0x8CA6,
    RENDERBUFFER_BINDING: 0x8CA7, MAX_RENDERBUFFER_SIZE: 0x84E8, INVALID_FRAMEBUFFER_OPERATION: 0x0506,
    UNPACK_FLIP_Y_WEBGL: 0x9240, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241, CONTEXT_LOST_WEBGL: 0x9242,
    UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243, BROWSER_DEFAULT_WEBGL: 0x9244
  }, extra = {
    READ_BUFFER: 0x0C02, UNPACK_ROW_LENGTH: 0x0CF2, UNPACK_SKIP_ROWS: 0x0CF3, UNPACK_SKIP_PIXELS: 0x0CF4,
    PACK_ROW_LENGTH: 0x0D02, PACK_SKIP_ROWS: 0x0D03, PACK_SKIP_PIXELS: 0x0D04, COLOR: 0x1800, DEPTH: 0x1801,
    STENCIL: 0x1802, RED: 0x1903, RGB8: 0x8051, RGB10_A2: 0x8059, TEXTURE_BINDING_3D: 0x806A,
    UNPACK_SKIP_IMAGES: 0x806D, UNPACK_IMAGE_HEIGHT: 0x806E, TEXTURE_3D: 0x806F, TEXTURE_WRAP_R: 0x8072,
    MAX_3D_TEXTURE_SIZE: 0x8073, UNSIGNED_INT_2_10_10_10_REV: 0x8368, MAX_ELEMENTS_VERTICES: 0x80E8,
    MAX_ELEMENTS_INDICES: 0x80E9, TEXTURE_MIN_LOD: 0x813A, TEXTURE_MAX_LOD: 0x813B, TEXTURE_BASE_LEVEL: 0x813C,
    TEXTURE_MAX_LEVEL: 0x813D, MIN: 0x8007, MAX: 0x8008, DEPTH_COMPONENT24: 0x81A6, MAX_TEXTURE_LOD_BIAS: 0x84FD,
    TEXTURE_COMPARE_MODE: 0x884C, TEXTURE_COMPARE_FUNC: 0x884D, CURRENT_QUERY: 0x8865, QUERY_RESULT: 0x8866,
    QUERY_RESULT_AVAILABLE: 0x8867, STREAM_READ: 0x88E1, STREAM_COPY: 0x88E2, STATIC_READ: 0x88E5, STATIC_COPY: 0x88E6,
    DYNAMIC_READ: 0x88E9, DYNAMIC_COPY: 0x88EA, MAX_DRAW_BUFFERS: 0x8824, DRAW_BUFFER0: 0x8825, DRAW_BUFFER1: 0x8826,
    DRAW_BUFFER2: 0x8827, DRAW_BUFFER3: 0x8828, DRAW_BUFFER4: 0x8829, DRAW_BUFFER5: 0x882A, DRAW_BUFFER6: 0x882B,
    DRAW_BUFFER7: 0x882C, DRAW_BUFFER8: 0x882D, DRAW_BUFFER9: 0x882E, DRAW_BUFFER10: 0x882F, DRAW_BUFFER11: 0x8830,
    DRAW_BUFFER12: 0x8831, DRAW_BUFFER13: 0x8832, DRAW_BUFFER14: 0x8833, DRAW_BUFFER15: 0x8834,
    MAX_FRAGMENT_UNIFORM_COMPONENTS: 0x8B49, MAX_VERTEX_UNIFORM_COMPONENTS: 0x8B4A, SAMPLER_3D: 0x8B5F,
    SAMPLER_2D_SHADOW: 0x8B62, FRAGMENT_SHADER_DERIVATIVE_HINT: 0x8B8B, PIXEL_PACK_BUFFER: 0x88EB,
    PIXEL_UNPACK_BUFFER: 0x88EC, PIXEL_PACK_BUFFER_BINDING: 0x88ED, PIXEL_UNPACK_BUFFER_BINDING: 0x88EF,
    FLOAT_MAT2x3: 0x8B65, FLOAT_MAT2x4: 0x8B66, FLOAT_MAT3x2: 0x8B67, FLOAT_MAT3x4: 0x8B68, FLOAT_MAT4x2: 0x8B69,
    FLOAT_MAT4x3: 0x8B6A, SRGB: 0x8C40, SRGB8: 0x8C41, SRGB8_ALPHA8: 0x8C43, COMPARE_REF_TO_TEXTURE: 0x884E,
    RGBA32F: 0x8814, RGB32F: 0x8815, RGBA16F: 0x881A, RGB16F: 0x881B, VERTEX_ATTRIB_ARRAY_INTEGER: 0x88FD,
    MAX_ARRAY_TEXTURE_LAYERS: 0x88FF, MIN_PROGRAM_TEXEL_OFFSET: 0x8904, MAX_PROGRAM_TEXEL_OFFSET: 0x8905,
    MAX_VARYING_COMPONENTS: 0x8B4B, TEXTURE_2D_ARRAY: 0x8C1A, TEXTURE_BINDING_2D_ARRAY: 0x8C1D, R11F_G11F_B10F: 0x8C3A,
    UNSIGNED_INT_10F_11F_11F_REV: 0x8C3B, RGB9_E5: 0x8C3D, UNSIGNED_INT_5_9_9_9_REV: 0x8C3E,
    TRANSFORM_FEEDBACK_BUFFER_MODE: 0x8C7F, MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS: 0x8C80,
    TRANSFORM_FEEDBACK_VARYINGS: 0x8C83, TRANSFORM_FEEDBACK_BUFFER_START: 0x8C84,
    TRANSFORM_FEEDBACK_BUFFER_SIZE: 0x8C85, TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN: 0x8C88, RASTERIZER_DISCARD: 0x8C89,
    MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS: 0x8C8A, MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS: 0x8C8B,
    INTERLEAVED_ATTRIBS: 0x8C8C, SEPARATE_ATTRIBS: 0x8C8D, TRANSFORM_FEEDBACK_BUFFER: 0x8C8E,
    TRANSFORM_FEEDBACK_BUFFER_BINDING: 0x8C8F, RGBA32UI: 0x8D70, RGB32UI: 0x8D71, RGBA16UI: 0x8D76, RGB16UI: 0x8D77,
    RGBA8UI: 0x8D7C, RGB8UI: 0x8D7D, RGBA32I: 0x8D82, RGB32I: 0x8D83, RGBA16I: 0x8D88, RGB16I: 0x8D89, RGBA8I: 0x8D8E,
    RGB8I: 0x8D8F, RED_INTEGER: 0x8D94, RGB_INTEGER: 0x8D98, RGBA_INTEGER: 0x8D99, SAMPLER_2D_ARRAY: 0x8DC1,
    SAMPLER_2D_ARRAY_SHADOW: 0x8DC4, SAMPLER_CUBE_SHADOW: 0x8DC5, UNSIGNED_INT_VEC2: 0x8DC6, UNSIGNED_INT_VEC3: 0x8DC7,
    UNSIGNED_INT_VEC4: 0x8DC8, INT_SAMPLER_2D: 0x8DCA, INT_SAMPLER_3D: 0x8DCB, INT_SAMPLER_CUBE: 0x8DCC,
    INT_SAMPLER_2D_ARRAY: 0x8DCF, UNSIGNED_INT_SAMPLER_2D: 0x8DD2, UNSIGNED_INT_SAMPLER_3D: 0x8DD3,
    UNSIGNED_INT_SAMPLER_CUBE: 0x8DD4, UNSIGNED_INT_SAMPLER_2D_ARRAY: 0x8DD7, DEPTH_COMPONENT32F: 0x8CAC,
    DEPTH32F_STENCIL8: 0x8CAD, FLOAT_32_UNSIGNED_INT_24_8_REV: 0x8DAD, FRAMEBUFFER_ATTACHMENT_COLOR_ENCODING: 0x8210,
    FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE: 0x8211, FRAMEBUFFER_ATTACHMENT_RED_SIZE: 0x8212,
    FRAMEBUFFER_ATTACHMENT_GREEN_SIZE: 0x8213, FRAMEBUFFER_ATTACHMENT_BLUE_SIZE: 0x8214,
    FRAMEBUFFER_ATTACHMENT_ALPHA_SIZE: 0x8215, FRAMEBUFFER_ATTACHMENT_DEPTH_SIZE: 0x8216,
    FRAMEBUFFER_ATTACHMENT_STENCIL_SIZE: 0x8217, FRAMEBUFFER_DEFAULT: 0x8218, UNSIGNED_INT_24_8: 0x84FA,
    DEPTH24_STENCIL8: 0x88F0, UNSIGNED_NORMALIZED: 0x8C17, DRAW_FRAMEBUFFER_BINDING: 0x8CA6, READ_FRAMEBUFFER: 0x8CA8,
    DRAW_FRAMEBUFFER: 0x8CA9, READ_FRAMEBUFFER_BINDING: 0x8CAA, RENDERBUFFER_SAMPLES: 0x8CAB,
    FRAMEBUFFER_ATTACHMENT_TEXTURE_LAYER: 0x8CD4, MAX_COLOR_ATTACHMENTS: 0x8CDF, COLOR_ATTACHMENT1: 0x8CE1,
    COLOR_ATTACHMENT2: 0x8CE2, COLOR_ATTACHMENT3: 0x8CE3, COLOR_ATTACHMENT4: 0x8CE4, COLOR_ATTACHMENT5: 0x8CE5,
    COLOR_ATTACHMENT6: 0x8CE6, COLOR_ATTACHMENT7: 0x8CE7, COLOR_ATTACHMENT8: 0x8CE8, COLOR_ATTACHMENT9: 0x8CE9,
    COLOR_ATTACHMENT10: 0x8CEA, COLOR_ATTACHMENT11: 0x8CEB, COLOR_ATTACHMENT12: 0x8CEC, COLOR_ATTACHMENT13: 0x8CED,
    COLOR_ATTACHMENT14: 0x8CEE, COLOR_ATTACHMENT15: 0x8CEF, FRAMEBUFFER_INCOMPLETE_MULTISAMPLE: 0x8D56,
    MAX_SAMPLES: 0x8D57, HALF_FLOAT: 0x140B, RG: 0x8227, RG_INTEGER: 0x8228, R8: 0x8229, RG8: 0x822B, R16F: 0x822D,
    R32F: 0x822E, RG16F: 0x822F, RG32F: 0x8230, R8I: 0x8231, R8UI: 0x8232, R16I: 0x8233, R16UI: 0x8234, R32I: 0x8235,
    R32UI: 0x8236, RG8I: 0x8237, RG8UI: 0x8238, RG16I: 0x8239, RG16UI: 0x823A, RG32I: 0x823B, RG32UI: 0x823C,
    VERTEX_ARRAY_BINDING: 0x85B5, R8_SNORM: 0x8F94, RG8_SNORM: 0x8F95, RGB8_SNORM: 0x8F96, RGBA8_SNORM: 0x8F97,
    SIGNED_NORMALIZED: 0x8F9C, COPY_READ_BUFFER: 0x8F36, COPY_WRITE_BUFFER: 0x8F37, COPY_READ_BUFFER_BINDING: 0x8F36,
    COPY_WRITE_BUFFER_BINDING: 0x8F37, UNIFORM_BUFFER: 0x8A11, UNIFORM_BUFFER_BINDING: 0x8A28,
    UNIFORM_BUFFER_START: 0x8A29, UNIFORM_BUFFER_SIZE: 0x8A2A, MAX_VERTEX_UNIFORM_BLOCKS: 0x8A2B,
    MAX_FRAGMENT_UNIFORM_BLOCKS: 0x8A2D, MAX_COMBINED_UNIFORM_BLOCKS: 0x8A2E, MAX_UNIFORM_BUFFER_BINDINGS: 0x8A2F,
    MAX_UNIFORM_BLOCK_SIZE: 0x8A30, MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS: 0x8A31,
    MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS: 0x8A33, UNIFORM_BUFFER_OFFSET_ALIGNMENT: 0x8A34,
    ACTIVE_UNIFORM_BLOCKS: 0x8A36, UNIFORM_TYPE: 0x8A37, UNIFORM_SIZE: 0x8A38, UNIFORM_BLOCK_INDEX: 0x8A3A,
    UNIFORM_OFFSET: 0x8A3B, UNIFORM_ARRAY_STRIDE: 0x8A3C, UNIFORM_MATRIX_STRIDE: 0x8A3D, UNIFORM_IS_ROW_MAJOR: 0x8A3E,
    UNIFORM_BLOCK_BINDING: 0x8A3F, UNIFORM_BLOCK_DATA_SIZE: 0x8A40, UNIFORM_BLOCK_ACTIVE_UNIFORMS: 0x8A42,
    UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES: 0x8A43, UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER: 0x8A44,
    UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER: 0x8A46, INVALID_INDEX: 0xFFFFFFFF,
    MAX_VERTEX_OUTPUT_COMPONENTS: 0x9122, MAX_FRAGMENT_INPUT_COMPONENTS: 0x9125, MAX_SERVER_WAIT_TIMEOUT: 0x9111,
    OBJECT_TYPE: 0x9112, SYNC_CONDITION: 0x9113, SYNC_STATUS: 0x9114, SYNC_FLAGS: 0x9115, SYNC_FENCE: 0x9116,
    SYNC_GPU_COMMANDS_COMPLETE: 0x9117, UNSIGNALED: 0x9118, SIGNALED: 0x9119, ALREADY_SIGNALED: 0x911A,
    TIMEOUT_EXPIRED: 0x911B, CONDITION_SATISFIED: 0x911C, WAIT_FAILED: 0x911D, SYNC_FLUSH_COMMANDS_BIT: 0x00000001,
    VERTEX_ATTRIB_ARRAY_DIVISOR: 0x88FE, ANY_SAMPLES_PASSED: 0x8C2F, ANY_SAMPLES_PASSED_CONSERVATIVE: 0x8D6A,
    SAMPLER_BINDING: 0x8919, RGB10_A2UI: 0x906F, INT_2_10_10_10_REV: 0x8D9F, TRANSFORM_FEEDBACK: 0x8E22,
    TRANSFORM_FEEDBACK_PAUSED: 0x8E23, TRANSFORM_FEEDBACK_ACTIVE: 0x8E24, TRANSFORM_FEEDBACK_BINDING: 0x8E25,
    TEXTURE_IMMUTABLE_FORMAT: 0x912F, MAX_ELEMENT_INDEX: 0x8D6B, TEXTURE_IMMUTABLE_LEVELS: 0x82DF, TIMEOUT_IGNORED: -1,
    MAX_CLIENT_WAIT_TIMEOUT_WEBGL: 0x9247
  };
  constants(GL1, base); constants(GL1.prototype, base);
  constants(GL, base); constants(GL, extra); constants(proto, base); constants(proto, extra);

  function state(ctx) {
    var s = contexts.get(ctx);
    if (!s) throw new TypeError("Illegal invocation");
    return s;
  }
  function error(s, code) {
    if (s.errors.indexOf(code) < 0) s.errors.push(code);
    return null;
  }
  function parse(value, op) {
    if (typeof value !== "string") fail(op + " returned no result");
    return JSON.parse(value);
  }
  function lostResult(op) {
    if (op.indexOf("is") === 0) return false;
    if (op === "checkFramebufferStatus") return GL.FRAMEBUFFER_UNSUPPORTED;
    if (op === "clientWaitSync") return GL.WAIT_FAILED;
    if (op === "getAttribLocation" || op === "getFragDataLocation") return -1;
    if (op === "getUniformBlockIndex") return GL.INVALID_INDEX;
    if (op === "getVertexAttribOffset") return 0;
    if (/^(get|create|fenceSync)/.test(op)) return null;
  }
  // The two WebIDL interfaces include a common mixin; neither inherits the
  // other. In particular old renderers branch on prototype and feature tests.
  var only2 = new Set((
    "beginQuery beginTransformFeedback bindBufferBase bindBufferRange bindSampler bindTransformFeedback " +
    "bindVertexArray blitFramebuffer clearBufferfi clearBufferfv clearBufferiv clearBufferuiv " +
    "clientWaitSync compressedTexImage3D compressedTexSubImage3D copyBufferSubData copyTexSubImage3D " +
    "createQuery createSampler createTransformFeedback createVertexArray deleteQuery deleteSampler " +
    "deleteSync deleteTransformFeedback deleteVertexArray drawArraysInstanced drawBuffers drawElementsInstanced " +
    "drawRangeElements endQuery endTransformFeedback fenceSync framebufferTextureLayer getActiveUniformBlockName " +
    "getActiveUniformBlockParameter getActiveUniforms getBufferSubData getFragDataLocation getIndexedParameter " +
    "getInternalformatParameter getQuery getQueryParameter getSamplerParameter getSyncParameter " +
    "getTransformFeedbackVarying getUniformBlockIndex getUniformIndices invalidateFramebuffer " +
    "invalidateSubFramebuffer isQuery isSampler isSync isTransformFeedback isVertexArray pauseTransformFeedback " +
    "readBuffer renderbufferStorageMultisample resumeTransformFeedback samplerParameterf samplerParameteri " +
    "texImage3D texStorage2D texStorage3D texSubImage3D transformFeedbackVaryings uniform1ui uniform1uiv " +
    "uniform2ui uniform2uiv uniform3ui uniform3uiv uniform4ui uniform4uiv uniformBlockBinding " +
    "uniformMatrix2x3fv uniformMatrix2x4fv uniformMatrix3x2fv uniformMatrix3x4fv uniformMatrix4x2fv " +
    "uniformMatrix4x3fv vertexAttribDivisor vertexAttribI4i vertexAttribI4iv vertexAttribI4ui " +
    "vertexAttribI4uiv vertexAttribIPointer waitSync"
  ).split(" "));
  var operations = Object.create(null);
  function method(op, arity, fn) {
    function invoke(s, args) {
      if (args.length < arity) throw new TypeError(op + " requires at least " + arity + " arguments");
      if (s.lost && op !== "getError" && op !== "isContextLost") return lostResult(op);
      try { return fn(s, args); } catch (e) {
        if (!died(s, e)) throw e;
        return op === "getError" ? s.errors.shift() : lostResult(op);
      }
    }
    function install(C) {
      var wrapper = function () {
        var s = state(this);
        if (s.webgl1 !== (C === GL1)) throw new TypeError("Illegal invocation");
        return invoke(s, arguments);
      };
      Object.defineProperty(wrapper, "name", { value: op });
      Object.defineProperty(wrapper, "length", { value: arity });
      Object.defineProperty(C.prototype, op, { value: wrapper, configurable: true, writable: true, enumerable: true });
    }
    operations[op] = invoke;
    install(GL);
    if (!only2.has(op)) install(GL1);
  }
  function open(s) {
    var a = s.request, canvas = s.canvas;
    var raw = N.glOpen(s.id, canvas.width, canvas.height, a.alpha, a.depth, a.stencil, a.antialias, a.premultipliedAlpha, a.preserveDrawingBuffer, s.webgl1);
    var actual = parse(raw, "open");
    if (!actual) fail("context unavailable");
    s.attrs = Object.assign({}, a, actual);
    s.errors = [];
    s.objects = {};
    Object.keys(types).forEach(function (t) { s.objects[t] = new Map(); });
    s.epoch = {};
    s.program = null;
    s.readFramebuffer = null;
    s.extensions = Object.create(null);
    s.supported = null;
    s.store = {};
    s.store[GL.PACK_ALIGNMENT] = 4;
    s.lost = false;
  }
  function context(canvas, attrs, kind) {
    var webgl1 = kind === "webgl" || kind === "experimental-webgl";
    var ctx = canvases.get(canvas);
    if (ctx) return state(ctx).webgl1 === webgl1 ? ctx : null;
    var request = { alpha: true, depth: true, stencil: false, antialias: true, premultipliedAlpha: true,
      preserveDrawingBuffer: false, desynchronized: false, failIfMajorPerformanceCaveat: false, powerPreference: "default" };
    if (attrs) Object.keys(request).forEach(function (key) {
      var value = attrs[key];
      if (value === undefined) return;
      if (key !== "powerPreference") request[key] = !!value;
      else {
        value = String(value);
        if (["default", "low-power", "high-performance"].indexOf(value) < 0) throw new TypeError("Invalid powerPreference");
        request[key] = value;
      }
    });
    if (attrs && attrs.xrCompatible) fail("XR context");
    request.desynchronized = false;
    var s = { canvas: canvas, id: canvas._id, request: request, webgl1: webgl1 };
    open(s);
    ctx = Object.create(webgl1 ? GL1.prototype : proto);
    contexts.set(ctx, s); canvases.set(canvas, ctx);
    return ctx;
  }
  function resize(canvas) {
    var ctx = canvases.get(canvas);
    if (!ctx) return;
    var s = state(ctx);
    if (s.lost) return;
    try { N.glResize(s.id, canvas.width, canvas.height); } catch (e) { if (!died(s, e)) throw e; }
  }
  function isLost(canvas) {
    var ctx = canvases.get(canvas);
    return !!ctx && state(ctx).lost;
  }
  // For the callers outside this file that reach the context by its canvas.
  function lostBy(canvas, e) {
    var ctx = canvases.get(canvas);
    return !!ctx && died(state(ctx), e);
  }
  function died(s, e) {
    if (!e || e.name !== "WebGLContextLost") return false;
    crashed(s, e.message);
    return true;
  }
  // The graphics process ended by itself. The page hears of it first, and one that
  // handles the event gets a new context, as in a browser. One that doesn't could
  // only stand still, so it moves to the WebView as before. So does one that keeps
  // losing contexts: its own drawing may be what ends them.
  function crashed(s, reason) {
    if (s.lost) return;
    s.lost = true; s.canRestore = false;
    s.errors = [GL.CONTEXT_LOST_WEBGL];
    s.objects = s.program = null;
    var now = Date.now();
    s.crashes = (s.crashes || []).filter(function (at) { return now - at < 600000; }).concat(now);
    g.setTimeout(function () {
      if (s.destroyed) return;
      var event = new WebGLContextEvent("webglcontextlost", { cancelable: true, statusMessage: reason });
      s.canvas.dispatchEvent(event);
      if (!event.defaultPrevented || s.crashes.length > 3) { N.fail(reason); return; }
      g.setTimeout(function () {
        if (!s.lost || s.destroyed) return;
        open(s);
        s.canvas.dispatchEvent(new WebGLContextEvent("webglcontextrestored"));
      }, 100);
    }, 0);
  }
  function gone(canvas, reason) {
    var ctx = canvases.get(canvas);
    if (ctx) crashed(state(ctx), reason);
  }
  function lose(s) {
    if (!s.lost) {
      s.lost = true;
      s.errors = [GL.CONTEXT_LOST_WEBGL];
      s.objects = s.program = null;
      N.glClose(s.id);
    }
  }
  function destroy(canvas) {
    var ctx = canvases.get(canvas);
    if (!ctx) return;
    var s = state(ctx);
    s.destroyed = true;
    if (s.lost) N.glClose(s.id); // a crashed context keeps its last picture until now
    lose(s);
    canvases.delete(canvas);
  }
  function attribute(key, get, set) {
    var descriptor = { configurable: true, enumerable: true, get: get, set: set };
    Object.defineProperty(proto, key, descriptor);
    Object.defineProperty(GL1.prototype, key, descriptor);
  }
  attribute("canvas", function () { return state(this).canvas; });
  attribute("drawingBufferWidth", function () { var s = state(this); return s.lost ? 0 : Math.max(1, s.canvas.width); });
  attribute("drawingBufferHeight", function () { var s = state(this); return s.lost ? 0 : Math.max(1, s.canvas.height); });
  // No wide-gamut color pipeline: leave optional color-space attributes
  // off the interface so capability tests select the native sRGB path.
  method("getContextAttributes", 0, function (s) { return Object.assign({}, s.attrs); });
  method("isContextLost", 0, function (s) { return s.lost; });
  method("getError", 0, function (s) {
    if (s.errors.length) return s.errors.shift();
    return s.lost ? GL.NO_ERROR : parse(N.glGet(s.id, "getError"), "getError");
  });

  // Only expose extensions supported by both the device and the JS bindings.
  var extensions = {
    ANGLE_instanced_arrays: { VERTEX_ATTRIB_ARRAY_DIVISOR_ANGLE: 0x88FE },
    OES_vertex_array_object: { VERTEX_ARRAY_BINDING_OES: 0x85B5 },
    WEBGL_draw_buffers: { MAX_COLOR_ATTACHMENTS_WEBGL: 0x8CDF, MAX_DRAW_BUFFERS_WEBGL: 0x8824 },
    OES_standard_derivatives: { FRAGMENT_SHADER_DERIVATIVE_HINT_OES: 0x8B8B },
    OES_texture_half_float: { HALF_FLOAT_OES: 0x8D61 },
    OES_texture_half_float_linear: {}, OES_texture_float: {}, OES_element_index_uint: {},
    EXT_frag_depth: {}, EXT_shader_texture_lod: {},
    EXT_blend_minmax: { MIN_EXT: 0x8007, MAX_EXT: 0x8008 },
    EXT_sRGB: { SRGB_EXT: 0x8C40, SRGB_ALPHA_EXT: 0x8C42, SRGB8_ALPHA8_EXT: 0x8C43, FRAMEBUFFER_ATTACHMENT_COLOR_ENCODING_EXT: 0x8210 },
    WEBGL_color_buffer_float: { RGBA32F_EXT: 0x8814, FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE_EXT: 0x8211, UNSIGNED_NORMALIZED_EXT: 0x8C17 },
    WEBGL_depth_texture: { UNSIGNED_INT_24_8_WEBGL: 0x84FA },
    WEBGL_compressed_texture_astc: {},
    EXT_texture_filter_anisotropic: {
      TEXTURE_MAX_ANISOTROPY_EXT: 0x84FE, MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84FF
    },
    EXT_color_buffer_half_float: {
      RGBA16F_EXT: 0x881A, RGB16F_EXT: 0x881B, FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE_EXT: 0x8211,
      UNSIGNED_NORMALIZED_EXT: 0x8C17
    },
    EXT_color_buffer_float: {},
    EXT_float_blend: {},
    OES_texture_float_linear: {},
    KHR_parallel_shader_compile: {
      COMPLETION_STATUS_KHR: 0x91B1
    },
    EXT_texture_compression_bptc: {
      COMPRESSED_RGBA_BPTC_UNORM_EXT: 0x8E8C, COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT: 0x8E8D,
      COMPRESSED_RGB_BPTC_SIGNED_FLOAT_EXT: 0x8E8E, COMPRESSED_RGB_BPTC_UNSIGNED_FLOAT_EXT: 0x8E8F
    },
    EXT_texture_compression_rgtc: {
      COMPRESSED_RED_RGTC1_EXT: 0x8DBB, COMPRESSED_SIGNED_RED_RGTC1_EXT: 0x8DBC, COMPRESSED_RED_GREEN_RGTC2_EXT: 0x8DBD,
      COMPRESSED_SIGNED_RED_GREEN_RGTC2_EXT: 0x8DBE
    },
    WEBGL_compressed_texture_etc: {
      COMPRESSED_R11_EAC: 0x9270, COMPRESSED_SIGNED_R11_EAC: 0x9271, COMPRESSED_RG11_EAC: 0x9272,
      COMPRESSED_SIGNED_RG11_EAC: 0x9273, COMPRESSED_RGB8_ETC2: 0x9274, COMPRESSED_SRGB8_ETC2: 0x9275,
      COMPRESSED_RGB8_PUNCHTHROUGH_ALPHA1_ETC2: 0x9276, COMPRESSED_SRGB8_PUNCHTHROUGH_ALPHA1_ETC2: 0x9277,
      COMPRESSED_RGBA8_ETC2_EAC: 0x9278, COMPRESSED_SRGB8_ALPHA8_ETC2_EAC: 0x9279
    },
    WEBGL_compressed_texture_etc1: {
      COMPRESSED_RGB_ETC1_WEBGL: 0x8D64
    },
    WEBGL_compressed_texture_pvrtc: {
      COMPRESSED_RGB_PVRTC_4BPPV1_IMG: 0x8C00, COMPRESSED_RGB_PVRTC_2BPPV1_IMG: 0x8C01,
      COMPRESSED_RGBA_PVRTC_4BPPV1_IMG: 0x8C02, COMPRESSED_RGBA_PVRTC_2BPPV1_IMG: 0x8C03
    },
    WEBGL_compressed_texture_s3tc: {
      COMPRESSED_RGB_S3TC_DXT1_EXT: 0x83F0, COMPRESSED_RGBA_S3TC_DXT1_EXT: 0x83F1, COMPRESSED_RGBA_S3TC_DXT3_EXT: 0x83F2,
      COMPRESSED_RGBA_S3TC_DXT5_EXT: 0x83F3
    },
    WEBGL_compressed_texture_s3tc_srgb: {
      COMPRESSED_SRGB_S3TC_DXT1_EXT: 0x8C4C, COMPRESSED_SRGB_ALPHA_S3TC_DXT1_EXT: 0x8C4D,
      COMPRESSED_SRGB_ALPHA_S3TC_DXT3_EXT: 0x8C4E, COMPRESSED_SRGB_ALPHA_S3TC_DXT5_EXT: 0x8C4F
    },
    WEBGL_debug_renderer_info: {
      UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246
    },
    WEBGL_multi_draw: {}, WEBGL_draw_instanced_base_vertex_base_instance: {}, WEBGL_multi_draw_instanced_base_vertex_base_instance: {},
    EXT_disjoint_timer_query_webgl2: { QUERY_COUNTER_BITS_EXT: 0x8864, TIME_ELAPSED_EXT: 0x88BF, TIMESTAMP_EXT: 0x8E28, GPU_DISJOINT_EXT: 0x8FBB },
    WEBGL_render_shared_exponent: {}, OES_fbo_render_mipmap: {}, WEBGL_lose_context: {}
  };
  for (var i = 0; i < 16; i++) {
    extensions.WEBGL_draw_buffers["COLOR_ATTACHMENT" + i + "_WEBGL"] = GL.COLOR_ATTACHMENT0 + i;
    extensions.WEBGL_draw_buffers["DRAW_BUFFER" + i + "_WEBGL"] = GL.DRAW_BUFFER0 + i;
  }
  ["4x4", "5x4", "5x5", "6x5", "6x6", "8x5", "8x6", "8x8", "10x5", "10x6", "10x8", "10x10", "12x10", "12x12"].forEach(function (size, i) {
    extensions.WEBGL_compressed_texture_astc["COMPRESSED_RGBA_ASTC_" + size + "_KHR"] = 0x93B0 + i;
    extensions.WEBGL_compressed_texture_astc["COMPRESSED_SRGB8_ALPHA8_ASTC_" + size + "_KHR"] = 0x93D0 + i;
  });
  var extensionMethods = {
    ANGLE_instanced_arrays: ["ANGLE", "drawArraysInstanced", "drawElementsInstanced", "vertexAttribDivisor"],
    OES_vertex_array_object: ["OES", "createVertexArray", "deleteVertexArray", "bindVertexArray", "isVertexArray"],
    WEBGL_draw_buffers: ["WEBGL", "drawBuffers"]
  };
  // Every multi-draw is one command: mode, type (0 without indices), the number of lists and of draws, then the lists
  // themselves as words. Each list comes as an array and the element it starts at.
  function drawMulti(s, mode, type, lists, draws) {
    draws |= 0;
    if (draws < 0) { error(s, GL.INVALID_VALUE); return; }
    var words = new Int32Array(lists.length / 2 * draws);
    for (var i = 0; i < lists.length; i += 2) {
      var from = lists[i + 1] >>> 0, source = lists[i];
      if (source == null || typeof source !== "object") throw new TypeError("Expected a sequence");
      if (from + draws > source.length) { error(s, GL.INVALID_OPERATION); return; }
      words.set(ArrayBuffer.isView(source) ? source.subarray(from, from + draws) : Array.prototype.slice.call(source, from, from + draws), i / 2 * draws);
    }
    N.glData(s.id, "drawMulti", new Uint8Array(words.buffer), mode >>> 0, type >>> 0, lists.length / 2, draws);
  }
  var multiDraws = {
    WEBGL_multi_draw: {
      multiDrawArraysWEBGL: function (s, a) { drawMulti(s, a[0], 0, [a[1], a[2], a[3], a[4]], a[5]); },
      multiDrawArraysInstancedWEBGL: function (s, a) { drawMulti(s, a[0], 0, [a[1], a[2], a[3], a[4], a[5], a[6]], a[7]); },
      multiDrawElementsWEBGL: function (s, a) { drawMulti(s, a[0], a[3], [a[4], a[5], a[1], a[2]], a[6]); },
      multiDrawElementsInstancedWEBGL: function (s, a) { drawMulti(s, a[0], a[3], [a[4], a[5], a[1], a[2], a[6], a[7]], a[8]); }
    },
    WEBGL_multi_draw_instanced_base_vertex_base_instance: {
      multiDrawArraysInstancedBaseInstanceWEBGL: function (s, a) { drawMulti(s, a[0], 0, [a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8]], a[9]); },
      multiDrawElementsInstancedBaseVertexBaseInstanceWEBGL: function (s, a) {
        drawMulti(s, a[0], a[3], [a[4], a[5], a[1], a[2], a[6], a[7], a[8], a[9], a[10], a[11]], a[12]);
      }
    },
    WEBGL_draw_instanced_base_vertex_base_instance: {
      drawArraysInstancedBaseInstanceWEBGL: function (s, a) { drawMulti(s, a[0], 0, [[a[1]], 0, [a[2]], 0, [a[3]], 0, [a[4]], 0], 1); },
      drawElementsInstancedBaseVertexBaseInstanceWEBGL: function (s, a) {
        drawMulti(s, a[0], a[2], [[a[3]], 0, [a[1]], 0, [a[4]], 0, [a[5]], 0, [a[6]], 0], 1);
      }
    }
  };
  function installExtension(s, key, ext) {
    var aliases = extensionMethods[key], epoch = s.epoch;
    var multi = multiDraws[key];
    if (multi) Object.keys(multi).forEach(function (op) {
      ext[op] = function () {
        if (epoch !== s.epoch || s.lost) return;
        try { multi[op](s, arguments); } catch (e) { if (!died(s, e)) throw e; }
      };
    });
    if (key === "EXT_disjoint_timer_query_webgl2") {
      // No timestamps here: TIMESTAMP_EXT has zero counter bits.
      ext.queryCounterEXT = function () { error(s, GL.INVALID_ENUM); };
    }
    if (aliases) aliases.slice(1).forEach(function (op) {
      ext[op + aliases[0]] = function () {
        if (epoch !== s.epoch) return lostResult(op);
        return operations[op](s, arguments);
      };
    });
    if (key === "WEBGL_compressed_texture_astc") {
      ext.getSupportedProfiles = function () { return ["ldr"]; };
    }
    if (typeof Symbol === "function" && Symbol.toStringTag) Object.defineProperty(ext, Symbol.toStringTag, { value: key });
  }
  function supported(s) {
    if (!s.supported) {
      var native = parse(N.glGet(s.id, "getSupportedExtensions"), "getSupportedExtensions");
      s.supported = Object.keys(extensions).filter(function (key) { return key === "WEBGL_lose_context" || native.indexOf(key) >= 0; });
    }
    return s.supported;
  }
  method("getSupportedExtensions", 0, function (s) { return supported(s).slice(); });
  method("getExtension", 1, function (s, a) {
    var lower = String(a[0]).toLowerCase(), list = supported(s);
    for (var i = 0; i < list.length; i++) {
      var key = list[i];
      if (key.toLowerCase() !== lower) continue;
      if (s.extensions[key]) return s.extensions[key];
      var ext = {};
      if (key === "WEBGL_lose_context") {
        ext.loseContext = function () {
          if (s.lost) return;
          lose(s);
          s.canRestore = false;
          g.setTimeout(function () {
            var event = new WebGLContextEvent("webglcontextlost", { cancelable: true });
            s.canvas.dispatchEvent(event);
            s.canRestore = event.defaultPrevented;
          }, 0);
        };
        ext.restoreContext = function () {
          if (!s.lost || s.destroyed) { error(s, GL.INVALID_OPERATION); return; }
          g.setTimeout(function () {
            if (!s.lost || s.destroyed || !s.canRestore) return;
            open(s);
            s.canvas.dispatchEvent(new WebGLContextEvent("webglcontextrestored"));
          }, 0);
        };
      } else if (!parse(N.glGetData(s.id, "getExtension", key), "getExtension")) return null;
      installExtension(s, key, ext);
      constants(ext, extensions[key]);
      s.extensions[key] = ext;
      return ext;
    }
    return null;
  });

  function lookup(s, t, id) {
    return id ? s.objects[t].get(id) || null : null;
  }
  function create(s, t, id) {
    if (!id) return null;
    var obj = Object.create(t === "V" && s.webgl1 ? VaoOES.prototype : classes[t].prototype);
    names.set(obj, { epoch: s.epoch, type: t, id: id, version: 0 });
    s.objects[t].set(id, obj);
    return obj;
  }
  function handle(s, t, obj, nullable, allowDeleted) {
    if (obj == null && nullable) return 0;
    var name = names.get(obj);
    if (!name || name.type !== t) throw new TypeError("Expected a " + classes[t].name);
    if (name.epoch !== s.epoch || (name.deleted && (!allowDeleted || lookup(s, t, name.id) !== obj))) return error(s, GL.INVALID_OPERATION);
    return name.id;
  }
  Object.keys(types).forEach(function (t) {
    var type = t === "V" ? "VertexArray" : types[t];
    var make = t === "Y" ? "fenceSync" : "create" + type, del = "delete" + type, is = "is" + type;
    method(make, t === "Y" ? 2 : t === "S" ? 1 : 0, function (s, a) {
      var stage = t === "S" ? a[0] >>> 0 : 0;
      var raw = t === "Y" ? N.glGet(s.id, make, a[0] >>> 0, a[1] >>> 0) : t === "S" ? N.glGet(s.id, make, stage) : N.glGet(s.id, make);
      var obj = create(s, t, parse(raw, make));
      if (obj && t === "S") { names.get(obj).stage = stage; names.get(obj).refs = 0; }
      if (obj && t === "P") names.get(obj).shaders = new Map();
      return obj;
    });
    method(del, 1, function (s, a) {
      var obj = a[0];
      if (obj == null) return;
      var name = names.get(obj);
      if (name && name.epoch === s.epoch && name.type === t && name.deleted) return;
      if (!handle(s, t, obj, true)) return;
      name.deleted = true;
      if (s.readFramebuffer === obj) s.readFramebuffer = null;
      if (s.program !== obj) release(s, name);
    });
    method(is, 1, function (s, a) {
      var obj = a[0];
      if (obj == null) return false;
      var name = names.get(obj);
      if (!name || name.type !== t) throw new TypeError("Expected a " + classes[t].name);
      return name.epoch === s.epoch && !name.deleted && !!parse(N.glGet(s.id, is, name.id), is);
    });
  });
  // A program can keep shaders alive after deleteShader. Delay releasing the
  // corresponding native names until there are no references; their source and
  // delete status remain queryable through the original wrappers in the meantime.
  function release(s, name) {
    if (name.type === "S") {
      if (name.refs) return;
      name.source = null;
      N.gl(s.id, "deleteShader", name.id);
    } else if (name.type === "P") {
      N.gl(s.id, "deleteProgram", name.id);
      name.shaders.forEach(function (shader) { unrefShader(s, shader); });
      name.shaders.clear();
    } else {
      N.gl(s.id, "delete" + (name.type === "V" ? "VertexArray" : types[name.type]), name.id);
    }
    s.objects[name.type].delete(name.id);
  }
  function unrefShader(s, shader) {
    var sh = names.get(shader);
    sh.refs--;
    if (sh.deleted) release(s, sh);
  }
  method("shaderSource", 2, function (s, a) {
    var id = handle(s, "S", a[0]);
    if (id === null) return;
    var source = String(a[1]);
    N.glData(s.id, "shaderSource", source, id);
    names.get(a[0]).source = source;
  });
  method("getShaderSource", 1, function (s, a) {
    if (handle(s, "S", a[0], false, true) === null) return null;
    return names.get(a[0]).source || "";
  });
  ["attachShader", "detachShader"].forEach(function (op) {
    var attach = op === "attachShader";
    method(op, 2, function (s, a) {
      var p = handle(s, "P", a[0]), sh = handle(s, "S", a[1], false, !attach);
      if (p === null || sh === null) return;
      var shaders = names.get(a[0]).shaders, shader = names.get(a[1]);
      if (attach ? shaders.has(shader.stage) : shaders.get(shader.stage) !== a[1]) {
        error(s, GL.INVALID_OPERATION); return;
      }
      N.gl(s.id, op, p, sh);
      if (attach) { shaders.set(shader.stage, a[1]); shader.refs++; }
      else { shaders.delete(shader.stage); unrefShader(s, a[1]); }
    });
  });
  method("getAttachedShaders", 1, function (s, a) {
    if (handle(s, "P", a[0], false, true) === null) return null;
    return Array.from(names.get(a[0]).shaders.values());
  });
  method("linkProgram", 1, function (s, a) {
    var id = handle(s, "P", a[0]);
    if (id === null) return;
    names.get(a[0]).version++;
    names.get(a[0]).linked = undefined;
    N.gl(s.id, "linkProgram", id);
  });
  method("useProgram", 1, function (s, a) {
    var id = handle(s, "P", a[0], true);
    if (id === null) return;
    // A failed link must not displace the current program or its locations.
    if (id) {
      var name = names.get(a[0]);
      if (name.linked === undefined) name.linked = !!parse(N.glGet(s.id, "getProgramParameter", id, GL.LINK_STATUS), "LINK_STATUS");
      if (!name.linked) { error(s, GL.INVALID_OPERATION); return; }
    }
    N.gl(s.id, "useProgram", id);
    if (s.program && s.program !== a[0]) {
      var prev = names.get(s.program);
      if (prev.deleted) release(s, prev);
    }
    s.program = a[0] || null;
  });
  function location(s, obj, program) {
    var id = handle(s, "L", obj);
    if (id === null) return null;
    var l = names.get(obj);
    if (l.program !== program || l.version !== names.get(program).version) return error(s, GL.INVALID_OPERATION);
    return id;
  }

  // Native replies carry numeric GL names; reconstitute the exact JS object
  // and typed arrays specified by the pname instead of exposing wire values.
  function parameter(s, key, v) {
    switch (key) {
      case GL.ARRAY_BUFFER_BINDING: case GL.ELEMENT_ARRAY_BUFFER_BINDING: case GL.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING:
      case GL.COPY_READ_BUFFER_BINDING: case GL.COPY_WRITE_BUFFER_BINDING: case GL.PIXEL_PACK_BUFFER_BINDING:
      case GL.PIXEL_UNPACK_BUFFER_BINDING: case GL.TRANSFORM_FEEDBACK_BUFFER_BINDING: case GL.UNIFORM_BUFFER_BINDING:
        return lookup(s, "B", v);
      case GL.TEXTURE_BINDING_2D: case GL.TEXTURE_BINDING_3D: case GL.TEXTURE_BINDING_2D_ARRAY: case GL.TEXTURE_BINDING_CUBE_MAP:
        return lookup(s, "T", v);
      case GL.CURRENT_PROGRAM: return lookup(s, "P", v);
      case GL.RENDERBUFFER_BINDING: return lookup(s, "R", v);
      case GL.FRAMEBUFFER_BINDING: case GL.READ_FRAMEBUFFER_BINDING: return lookup(s, "F", v);
      case GL.SAMPLER_BINDING: return lookup(s, "A", v);
      case GL.TRANSFORM_FEEDBACK_BINDING: return lookup(s, "X", v);
      case GL.VERTEX_ARRAY_BINDING: return lookup(s, "V", v);
      case GL.VIEWPORT: case GL.SCISSOR_BOX: case GL.MAX_VIEWPORT_DIMS: return new Int32Array(v);
      case GL.COMPRESSED_TEXTURE_FORMATS: return new Uint32Array(v);
      case GL.ALIASED_LINE_WIDTH_RANGE: case GL.ALIASED_POINT_SIZE_RANGE: case GL.DEPTH_RANGE:
      case GL.COLOR_CLEAR_VALUE: case GL.BLEND_COLOR: return new Float32Array(v);
      case GL.COLOR_WRITEMASK: return v.map(Boolean);
      default: return v;
    }
  }
  method("getParameter", 1, function (s, a) {
    var key = a[0] >>> 0, v = parse(N.glGet(s.id, "getParameter", key), "getParameter");
    return v === null ? null : parameter(s, key, v);
  });
  function typed(v) {
    if (v.value === undefined) return Array.isArray(v) ? new Float32Array(v) : v;
    var data = v.value;
    if (!Array.isArray(data)) return data;
    switch (v.type) {
      case GL.INT: case GL.INT_VEC2: case GL.INT_VEC3: case GL.INT_VEC4: return new Int32Array(data);
      case GL.UNSIGNED_INT: case GL.UNSIGNED_INT_VEC2: case GL.UNSIGNED_INT_VEC3: case GL.UNSIGNED_INT_VEC4: return new Uint32Array(data);
      case GL.BOOL: case GL.BOOL_VEC2: case GL.BOOL_VEC3: case GL.BOOL_VEC4: return data.map(Boolean);
      default: return new Float32Array(data);
    }
  }
  function result(s, op, a, v) {
    if (v === null) return op === "isEnabled" ? false : null;
    switch (op) {
      case "getActiveAttrib": case "getActiveUniform": case "getTransformFeedbackVarying": return record(ActiveInfo, v);
      case "getShaderPrecisionFormat": return record(Precision, v);
      case "getProgramParameter":
        if ((a[1] >>> 0) === GL.LINK_STATUS) names.get(a[0]).linked = !!v;
        return v;
      case "getUniformLocation":
        if (v < 0) return null;
        names.get(a[0]).linked = true;
        var loc = Object.create(classes.L.prototype);
        names.set(loc, { epoch: s.epoch, type: "L", id: v, program: a[0], version: names.get(a[0]).version });
        return loc;
      case "getUniform": return typed(v);
      case "getQuery": return (a[1] >>> 0) === 0x8864 ? v : lookup(s, "Q", v);
      case "getQueryParameter":
        if ((a[1] >>> 0) === GL.QUERY_RESULT && names.get(a[0]).target !== GL.TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN && names.get(a[0]).target !== 0x88BF) return !!v;
        return v;
      case "getIndexedParameter": return parameter(s, a[0] >>> 0, v);
      case "getInternalformatParameter": return new Int32Array(v);
      case "getVertexAttrib": return (a[1] >>> 0) === GL.CURRENT_VERTEX_ATTRIB ? typed(v) : parameter(s, a[1] >>> 0, v);
      case "getActiveUniformBlockParameter": return (a[2] >>> 0) === GL.UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES ? new Uint32Array(v) : v;
      case "getFramebufferAttachmentParameter":
        if ((a[2] >>> 0) !== GL.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME) return v;
        var kind = parse(N.glGet(s.id, op, a[0] >>> 0, a[1] >>> 0, GL.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE), op);
        return lookup(s, kind === GL.TEXTURE ? "T" : "R", v);
      default: return v;
    }
  }

  // IDL scalars: unsigned/enum, signed, float, boolean, pointer-sized number,
  // string payload; uppercase letters refer to the handle types above.
  var signatures = {
    activeTexture: "u", beginQuery: "uQ", beginTransformFeedback: "u", bindAttribLocation: "Pus", bindBuffer: "uB",
    bindBufferBase: "uuB", bindBufferRange: "uuBnn", bindFramebuffer: "uF", bindRenderbuffer: "uR", bindSampler: "uA",
    bindTexture: "uT", bindTransformFeedback: "uX", bindVertexArray: "V", blendColor: "ffff", blendEquation: "u",
    blendEquationSeparate: "uu", blendFunc: "uu", blendFuncSeparate: "uuuu", blitFramebuffer: "iiiiiiiiuu",
    checkFramebufferStatus: "u", clear: "u", clearBufferfi: "uifi", clearColor: "ffff", clearDepth: "f",
    clearStencil: "i", clientWaitSync: "Yun", colorMask: "bbbb", compileShader: "S", copyBufferSubData: "uunnn",
    copyTexImage2D: "uiuiiiii", copyTexSubImage2D: "uiiiiiii", copyTexSubImage3D: "uiiiiiiii", cullFace: "u",
    depthFunc: "u", depthMask: "b", depthRange: "ff", disable: "u", disableVertexAttribArray: "u", drawArrays: "uii",
    drawArraysInstanced: "uiii", drawElements: "uiun", drawElementsInstanced: "uiuni", drawRangeElements: "uuuiun",
    enable: "u", enableVertexAttribArray: "u", endQuery: "u", endTransformFeedback: "", finish: "", flush: "",
    framebufferRenderbuffer: "uuuR", framebufferTexture2D: "uuuTi", framebufferTextureLayer: "uuTii", frontFace: "u",
    generateMipmap: "u", getActiveAttrib: "Pu", getActiveUniform: "Pu", getActiveUniformBlockName: "Pu",
    getActiveUniformBlockParameter: "Puu", getAttribLocation: "Ps", getBufferParameter: "uu",
    getFragDataLocation: "Ps", getFramebufferAttachmentParameter: "uuu", getIndexedParameter: "uu",
    getInternalformatParameter: "uuu", getProgramInfoLog: "P", getProgramParameter: "Pu", getQuery: "uu",
    getQueryParameter: "Qu", getRenderbufferParameter: "uu", getSamplerParameter: "Au", getShaderInfoLog: "S",
    getShaderParameter: "Su", getShaderPrecisionFormat: "uu", getSyncParameter: "Yu", getTexParameter: "uu",
    getTransformFeedbackVarying: "Pu", getUniform: "PL", getUniformBlockIndex: "Ps", getUniformLocation: "Ps",
    getVertexAttrib: "uu", getVertexAttribOffset: "uu", hint: "uu", isEnabled: "u", lineWidth: "f",
    pauseTransformFeedback: "", polygonOffset: "ff", readBuffer: "u", renderbufferStorage: "uuii",
    renderbufferStorageMultisample: "uiuii", resumeTransformFeedback: "", sampleCoverage: "fb",
    samplerParameterf: "Auf", samplerParameteri: "Aui", scissor: "iiii", stencilFunc: "uiu",
    stencilFuncSeparate: "uuiu", stencilMask: "u", stencilMaskSeparate: "uu", stencilOp: "uuu",
    stencilOpSeparate: "uuuu", texParameterf: "uuf", texParameteri: "uui", texStorage2D: "uiuii",
    texStorage3D: "uiuiii", uniformBlockBinding: "Puu", validateProgram: "P", vertexAttrib1f: "uf",
    vertexAttrib2f: "uff", vertexAttrib3f: "ufff", vertexAttrib4f: "uffff", vertexAttribDivisor: "uu",
    vertexAttribI4i: "uiiii", vertexAttribI4ui: "uuuuu", vertexAttribIPointer: "uiuin", vertexAttribPointer: "uiubin",
    viewport: "iiii", waitSync: "Yun"
  };
  Object.keys(signatures).forEach(function (op) {
    var sig = signatures[op], query = /^(get|check|clientWaitSync|is)/.test(op);
    var nullable = /^(bind(?!AttribLocation)|framebuffer)/.test(op);
    var deleted = /^(getShader|getProgram)/.test(op);
    method(op, sig.length, function (s, a) {
      var args = [s.id, op], data;
      for (var i = 0; i < sig.length; i++) {
        var t = sig[i], v = a[i];
        switch (t) {
          case "s": data = String(v); break;
          case "u": args.push(v >>> 0); break;
          case "i": args.push(v | 0); break;
          case "b": args.push(v ? 1 : 0); break;
          case "f": args.push(+v); break;
          case "n": args.push(Math.trunc(+v) || 0); break;
          default:
            var id = t === "L" ? location(s, v, a[0]) : handle(s, t, v, nullable, deleted);
            if (id === null) return lostResult(op);
            args.push(id);
        }
      }
      if ((op === "getShaderParameter" || op === "getProgramParameter") && args[3] === GL.DELETE_STATUS && names.get(a[0]).deleted) return true;
      // finish waits for the GPU. flush only sends the batch on its way (the
      // native side does that as it queues the command): script never waits for it.
      if (op === "finish") { N.glGet(s.id, op); return; }
      if (op === "beginQuery") names.get(a[1]).target = args[2];
      if (data !== undefined) args.splice(2, 0, data);
      if (query) {
        var raw = (data === undefined ? N.glGet : N.glGetData).apply(N, args);
        return result(s, op, a, parse(raw, op));
      }
      (data === undefined ? N.gl : N.glData).apply(N, args);
      if (op === "bindFramebuffer" && (args[2] === GL.FRAMEBUFFER || args[2] === GL.READ_FRAMEBUFFER)) s.readFramebuffer = a[1];
    });
  });

  // srcOffset/dstOffset and length count elements, not bytes. Never hand the
  // VM the unsliced backing store of a view into a larger buffer.
  function bytes(s, data, start, length) {
    if (!ArrayBuffer.isView(data)) throw new TypeError("Expected an ArrayBufferView");
    var bpe = data.BYTES_PER_ELEMENT || 1, offset = (start >>> 0) * bpe;
    var remaining = data.byteLength - offset, count = (length >>> 0) * bpe || remaining;
    if (remaining < 0 || count > remaining) return error(s, GL.INVALID_VALUE);
    if (count > 64 * 1024 * 1024) fail("data limit");
    return new Uint8Array(data.buffer, data.byteOffset + offset, count);
  }
  function buffer(s, data, offset, length) {
    if (data == null) return error(s, GL.INVALID_VALUE);
    if (data instanceof ArrayBuffer) data = new Uint8Array(data);
    return bytes(s, data, offset, length);
  }
  function list(s, C, data, offset, length) {
    if (data == null || typeof data !== "object") throw new TypeError("Expected a sequence");
    return bytes(s, data instanceof C ? data : new C(data), offset, length);
  }
  method("bufferData", 3, function (s, a) {
    if (typeof a[1] === "number") {
      if (a[1] < 0) { error(s, GL.INVALID_VALUE); return; }
      N.gl(s.id, "bufferData", a[0] >>> 0, Math.trunc(a[1]) || 0, a[2] >>> 0, 0);
    } else {
      var data = buffer(s, a[1], s.webgl1 ? 0 : a[3], s.webgl1 ? 0 : a[4]);
      if (data) N.glData(s.id, "bufferData", data, a[0] >>> 0, data.byteLength, a[2] >>> 0, 1);
    }
  });
  method("bufferSubData", 3, function (s, a) {
    var data = buffer(s, a[2], s.webgl1 ? 0 : a[3], s.webgl1 ? 0 : a[4]);
    if (data) N.glData(s.id, "bufferSubData", data, a[0] >>> 0, Math.trunc(+a[1]));
  });
  method("getBufferSubData", 3, function (s, a) {
    var dst = bytes(s, a[2], a[3], a[4]);
    if (!dst) return;
    var data = N.glBytes(s.id, "getBufferSubData", a[0] >>> 0, Math.trunc(+a[1]), dst.byteLength);
    if (data && data.byteLength) dst.set(data);
  });

  function uniform(op, count, C, matrix) {
    var vector = op[op.length - 1] === "v", at = matrix ? 2 : 1;
    method(op, vector ? at + 1 : count + 1, function (s, a) {
      if (a[0] == null) return;
      var loc = location(s, a[0], s.program);
      if (loc === null) return;
      if (vector) {
        var data = list(s, C, a[at], s.webgl1 ? 0 : a[at + 1], s.webgl1 ? 0 : a[at + 2]);
        if (!data) return;
        if (data.byteLength % (count * 4)) { error(s, GL.INVALID_VALUE); return; }
        if (matrix) N.glData(s.id, op, data, loc, a[1] ? 1 : 0);
        else N.glData(s.id, op, data, loc);
      } else {
        var values = [s.id, op, loc];
        for (var i = 1; i <= count; i++) values.push(C === Float32Array ? +a[i] : C === Int32Array ? a[i] | 0 : a[i] >>> 0);
        N.gl.apply(N, values);
      }
    });
  }
  [1, 2, 3, 4].forEach(function (size) {
    ["f", "i", "ui"].forEach(function (suffix) {
      var C = suffix === "f" ? Float32Array : suffix === "i" ? Int32Array : Uint32Array;
      var op = "uniform" + size + suffix;
      uniform(op, size, C, false); uniform(op + "v", size, C, false);
      if (suffix === "f" || size === 4) {
        var attr = "vertexAttrib" + (suffix === "f" ? "" : "I") + size + suffix + "v";
        method(attr, 2, function (s, a) {
          var data = list(s, C, a[1], 0, size);
          if (data) N.glData(s.id, attr, data, a[0] >>> 0);
        });
      }
    });
    if (size > 1) [2, 3, 4].forEach(function (rows) {
      uniform("uniformMatrix" + size + (size === rows ? "" : "x" + rows) + "fv", size * rows, Float32Array, true);
    });
  });
  ["fv", "iv", "uiv"].forEach(function (suffix) {
    var op = "clearBuffer" + suffix, C = suffix === "fv" ? Float32Array : suffix === "iv" ? Int32Array : Uint32Array;
    method(op, 3, function (s, a) {
      var data = list(s, C, a[2], a[3], (a[0] >>> 0) === GL.COLOR ? 4 : 1);
      if (data) N.glData(s.id, op, data, a[0] >>> 0, a[1] | 0);
    });
  });
  method("drawBuffers", 1, function (s, a) {
    var data = list(s, Uint32Array, a[0]);
    if (data) N.glData(s.id, "drawBuffers", data);
  });
  method("invalidateFramebuffer", 2, function (s, a) {
    var data = list(s, Uint32Array, a[1]);
    if (data) N.glData(s.id, "invalidateFramebuffer", data, a[0] >>> 0);
  });
  method("invalidateSubFramebuffer", 6, function (s, a) {
    var data = list(s, Uint32Array, a[1]);
    if (data) N.glData(s.id, "invalidateSubFramebuffer", data, a[0] >>> 0, a[2] | 0, a[3] | 0, a[4] | 0, a[5] | 0);
  });
  method("getActiveUniforms", 3, function (s, a) {
    var id = handle(s, "P", a[0]), data = list(s, Uint32Array, a[1]);
    if (id === null || !data) return null;
    return parse(N.glGetData(s.id, "getActiveUniforms", data, id, a[2] >>> 0), "getActiveUniforms");
  });
  method("getUniformIndices", 2, function (s, a) {
    var id = handle(s, "P", a[0]);
    if (id === null) return null;
    return parse(N.glGetData(s.id, "getUniformIndices", JSON.stringify(Array.from(a[1], String)), id), "getUniformIndices");
  });
  method("transformFeedbackVaryings", 3, function (s, a) {
    var id = handle(s, "P", a[0]);
    if (id !== null) N.glData(s.id, "transformFeedbackVaryings", JSON.stringify(Array.from(a[1], String)), id, a[2] >>> 0);
  });

  // Pixel conversion and bounds checks happen at the native boundary. Keep the
  // pack settings here too so readPixels leaves skipped bytes in the JS view alone.
  method("pixelStorei", 2, function (s, a) {
    var key = a[0] >>> 0, v = a[1] | 0;
    if (key === GL.PACK_ALIGNMENT && (v === 1 || v === 2 || v === 4 || v === 8)) s.store[key] = v;
    if (!s.webgl1 && (key === GL.PACK_ROW_LENGTH || key === GL.PACK_SKIP_ROWS || key === GL.PACK_SKIP_PIXELS) && v >= 0) s.store[key] = v;
    N.gl(s.id, "pixelStorei", key, v);
  });
  function pixelType(type) {
    switch (type) {
      case GL.BYTE: return Int8Array;
      case GL.UNSIGNED_BYTE: return Uint8Array;
      case GL.SHORT: return Int16Array;
      case GL.UNSIGNED_SHORT: case GL.HALF_FLOAT: case 0x8D61: case GL.UNSIGNED_SHORT_5_6_5:
      case GL.UNSIGNED_SHORT_4_4_4_4: case GL.UNSIGNED_SHORT_5_5_5_1: return Uint16Array;
      case GL.INT: return Int32Array;
      case GL.UNSIGNED_INT: case GL.UNSIGNED_INT_2_10_10_10_REV: case GL.UNSIGNED_INT_10F_11F_11F_REV:
      case GL.UNSIGNED_INT_5_9_9_9_REV: case GL.UNSIGNED_INT_24_8: return Uint32Array;
      case GL.FLOAT: return Float32Array;
      default: return null;
    }
  }
  function pixelView(s, type, view, offset) {
    var C = pixelType(type);
    if (!C) return error(s, GL.INVALID_ENUM);
    if (!(view instanceof C) && !(C === Uint8Array && view instanceof Uint8ClampedArray)) return error(s, GL.INVALID_OPERATION);
    return bytes(s, view, offset);
  }
  var scratch;
  function sourcePixels(source) {
    if (source instanceof g.ImageData) return source;
    var special = bitmapPixels && bitmapPixels(source);
    if (special) return special;
    var w, h, ctx;
    if (g.HTMLCanvasElement && source instanceof g.HTMLCanvasElement) {
      w = source.width; h = source.height;
      // Reading an untouched canvas must not bind it permanently to a 2D context.
      ctx = source._ctx2d;
      if (!ctx && !canvases.has(source)) {
        if (w * h > 16 * 1024 * 1024) fail("pixel data limit");
        return new g.ImageData(w, h);
      }
    } else if (g.HTMLImageElement && source instanceof g.HTMLImageElement) {
      w = source.naturalWidth; h = source.naturalHeight;
      if (!w || !h) return null;
    } else {
      if (g.HTMLVideoElement && source instanceof g.HTMLVideoElement) fail("video texture");
      throw new TypeError("Expected a TexImageSource");
    }
    if (w * h > 16 * 1024 * 1024) fail("pixel data limit");
    if (!ctx) {
      // drawImage snapshots WebGL canvases and only sees already decoded images.
      if (!scratch) scratch = g.document.createElement("canvas");
      scratch.width = w; scratch.height = h;
      ctx = scratch.getContext("2d");
      ctx.drawImage(source, 0, 0, w, h);
    }
    // Canvas2D flushes pending drawing and enforces page origin/taint checks.
    try { return ctx.getImageData(0, 0, w, h); }
    catch (e) {
      if (ctx.canvas === scratch) scratch = null;
      if (/SecurityError/.test(String(e))) throw new g.DOMException("Cross-origin texture source", "SecurityError");
      throw e;
    }
  }
  function texture(op, sub, dim) {
    var at = dim === 2 ? 8 : sub ? 10 : 9;
    var min = dim === 2 ? (sub ? 7 : 6) : at + 1;
    method(op, min, function (s, a) {
      var short = a.length === min && dim === 2;
      if (!short && a.length <= at) throw new TypeError("Invalid " + op + " overload");
      var source = a[short ? min - 1 : at], pixels, data, marker;
      if (typeof source === "number" && !short) {
        if (s.webgl1) throw new TypeError("Expected texture data");
        marker = Math.trunc(source);
        if (marker < 0) { error(s, GL.INVALID_VALUE); return; }
      } else if (source == null && !short) {
        if (sub) { error(s, GL.INVALID_VALUE); return; }
        marker = -1;
      } else if (ArrayBuffer.isView(source) && !short) {
        data = pixelView(s, a[at - 1] >>> 0, source, s.webgl1 ? 0 : a[at + 1]);
        if (!data) return;
        marker = -2;
      } else {
        pixels = sourcePixels(source);
        if (!pixels) { error(s, GL.INVALID_VALUE); return; }
        data = bytes(s, pixels.data);
        if (!data) return;
        marker = -3;
      }
      var args = [s.id, op];
      if (data) args.push(data);
      if (short) {
        args.push(a[0] >>> 0, a[1] | 0, a[2] | 0);
        if (sub) args.push(a[3] | 0);
        args.push(pixels.width | 0, pixels.height | 0);
        if (!sub) args.push(0);
        args.push(a[min - 3] >>> 0, a[min - 2] >>> 0);
      } else {
        for (var i = 0; i < at; i++) args.push(i === 0 || i >= at - 2 ? a[i] >>> 0 : a[i] | 0);
      }
      args.push(marker);
      if (pixels) args.push(pixels.width | 0, pixels.height | 0, pixels._bitmap ? (pixels._premultiplied ? 2 : 1) : 0);
      (data ? N.glData : N.gl).apply(N, args);
    });
  }
  function compressed(op, at) {
    method(op, at + 1, function (s, a) {
      var args = [s.id, op], data;
      if (typeof a[at] !== "number") {
        data = bytes(s, a[at], s.webgl1 ? 0 : a[at + 1], s.webgl1 ? 0 : a[at + 2]);
        if (!data) return;
        args.push(data);
      } else if (s.webgl1 || a.length < at + 2) throw new TypeError("Missing PBO offset");
      for (var i = 0; i < at; i++) args.push(a[i] | 0);
      if (data) args.push(data.byteLength, -2);
      else {
        var offset = Math.trunc(+a[at + 1]);
        if (offset < 0) { error(s, GL.INVALID_VALUE); return; }
        args.push(a[at] | 0, offset);
      }
      (data ? N.glData : N.gl).apply(N, args);
    });
  }
  [2, 3].forEach(function (dim) {
    texture("texImage" + dim + "D", false, dim);
    texture("texSubImage" + dim + "D", true, dim);
    compressed("compressedTexImage" + dim + "D", dim === 2 ? 6 : 7);
    compressed("compressedTexSubImage" + dim + "D", dim === 2 ? 7 : 9);
  });
  function pixelSize(type, format) {
    var n = pixelType(type).BYTES_PER_ELEMENT;
    switch (type) {
      case GL.UNSIGNED_BYTE: case GL.BYTE: case GL.UNSIGNED_SHORT: case GL.SHORT:
      case GL.UNSIGNED_INT: case GL.INT: case GL.FLOAT: case GL.HALF_FLOAT: case 0x8D61:
        switch (format) {
          case GL.RGBA: case GL.RGBA_INTEGER: case 0x8C42: return n * 4;
          case GL.RGB: case GL.RGB_INTEGER: case GL.SRGB: return n * 3;
          case GL.RG: case GL.RG_INTEGER: case GL.LUMINANCE_ALPHA: return n * 2;
        }
    }
    return n;
  }
  method("readPixels", 7, function (s, a) {
    var x = a[0] | 0, y = a[1] | 0, w = a[2] | 0, h = a[3] | 0, format = a[4] >>> 0, type = a[5] >>> 0;
    if (typeof a[6] === "number") {
      if (s.webgl1) throw new TypeError("Expected an ArrayBufferView");
      var offset = Math.trunc(a[6]);
      if (offset < 0) { error(s, GL.INVALID_VALUE); return; }
      N.gl(s.id, "readPixels", x, y, w, h, format, type, offset, 0);
      return;
    }
    if (a[6] == null) { error(s, GL.INVALID_VALUE); return; }
    var dst = pixelView(s, type, a[6], s.webgl1 ? 0 : a[7]);
    if (!dst) return;
    var bpp = pixelSize(type, format), align = s.store[GL.PACK_ALIGNMENT];
    var stride = Math.ceil((s.store[GL.PACK_ROW_LENGTH] || w) * bpp / align) * align;
    var start = (s.store[GL.PACK_SKIP_ROWS] || 0) * stride + (s.store[GL.PACK_SKIP_PIXELS] || 0) * bpp;
    var end = w > 0 && h > 0 ? start + (h - 1) * stride + w * bpp : 0;
    // A clipped read must preserve the old destination pixels. Attachment sizes
    // can change without a bind, so only the default buffer is known in bounds.
    var mayClip = s.readFramebuffer || x < 0 || y < 0 || x + w > s.canvas.width || y + h > s.canvas.height;
    var data;
    if (mayClip && end > 0 && end <= dst.byteLength) {
      data = N.glBytesData(s.id, "readPixels", dst.subarray(0, end), x, y, w, h, format, type, -2, dst.byteLength);
    } else {
      data = N.glBytes(s.id, "readPixels", x, y, w, h, format, type, -2, dst.byteLength);
    }
    if (!data || !data.length) return;
    if (stride === w * bpp) dst.set(data.subarray(start, start + h * stride), start);
    else for (var row = 0; row < h; row++, start += stride) dst.set(data.subarray(start, start + w * bpp), start);
  });
  return { context: context, resize: resize, destroy: destroy, isLost: isLost, lostBy: lostBy, gone: gone };
})
