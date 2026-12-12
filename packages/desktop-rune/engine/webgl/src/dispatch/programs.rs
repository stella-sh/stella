use super::*;
impl Dispatch {
    pub(super) fn program_call(&mut self, op: &str, a: Args, data: &[u8]) -> Response {
        let gl = &self.gl;
        let program = || self.objects.get::<gl::NativeProgram>(a.u(0)?);
        let shader = || self.objects.get::<gl::NativeShader>(a.u(0)?);
        unsafe {
            match op {
                "createProgram" => return self.objects.add(gl.create_program()?),
                "deleteProgram" => {
                    if let Some(p) = self.objects.remove(a.u(0)?)? {
                        gl.delete_program(p);
                        self.sources.release(u64::from(p.id()))
                    }
                }
                "isProgram" => return Ok(json!(program().is_ok_and(|p| gl.is_program(p))).into()),
                "createShader" => {
                    let ty = a.u(0)?;
                    if !matches!(ty, gl::VERTEX_SHADER | gl::FRAGMENT_SHADER) {
                        return self.error(gl::INVALID_ENUM);
                    }
                    return self.objects.add(gl.create_shader(ty)?);
                }
                "deleteShader" => {
                    if let Some(s) = self.objects.remove(a.u(0)?)? {
                        gl.delete_shader(s);
                        self.sources.delete(s.id(), &[])
                    }
                }
                "isShader" => return Ok(json!(shader().is_ok_and(|s| gl.is_shader(s))).into()),
                "shaderSource" => {
                    let s = shader()?;
                    let source = text(data)?;
                    let prior = self
                        .sources
                        .names
                        .get(&s.id())
                        .map_or(0, |item| item.bytes.get());
                    if self.sources.total.get() - prior + source.len() > 32 << 20 {
                        return Err("shader storage limit".into());
                    }
                    self.collect_errors()?;
                    self.gl.shader_source(s, source);
                    if !self.collect_errors()? {
                        self.sources.set(s.id(), source.len())
                    }
                }
                "compileShader" => gl.compile_shader(shader()?),
                "attachShader" | "detachShader" => {
                    let p = program()?;
                    let s = self.objects.get::<gl::NativeShader>(a.u(1)?)?;
                    self.collect_errors()?;
                    let attach = op == "attachShader";
                    if attach {
                        self.gl.attach_shader(p, s)
                    } else {
                        self.gl.detach_shader(p, s)
                    }
                    if !self.collect_errors()? {
                        self.sources.attach(
                            u64::from(p.id()),
                            s.id(),
                            if attach { s.id() } else { 0 },
                        )
                    }
                }
                "linkProgram" => gl.link_program(program()?),
                "validateProgram" => gl.validate_program(program()?),
                "useProgram" => gl.use_program(self.objects.opt(a.u(0)?)?),
                "bindAttribLocation" => gl.bind_attrib_location(program()?, a.u(1)?, text(data)?),
                "getShaderPrecisionFormat" => {
                    let p = gl.get_shader_precision_format(a.u(0)?, a.u(1)?);
                    return Ok(json!(p.map(|p|json!({"rangeMin":p.range_min,"rangeMax":p.range_max,"precision":p.precision}))).into());
                }
                "getShaderInfoLog" => return Ok(json!(gl.get_shader_info_log(shader()?)).into()),
                "getProgramInfoLog" => return Ok(json!(gl.get_program_info_log(program()?)).into()),
                "getShaderParameter" => {
                    let p = a.u(1)?;
                    if !matches!(
                        p,
                        gl::SHADER_TYPE
                            | gl::COMPILE_STATUS
                            | gl::DELETE_STATUS
                            | gl::COMPLETION_STATUS
                    ) {
                        return self.error(gl::INVALID_ENUM);
                    }
                    let mut x = 0;
                    self.extra.shader.ok_or("glGetShaderiv unavailable")?(
                        shader()?.id(),
                        p,
                        &mut x,
                    );
                    return Ok(if p == gl::SHADER_TYPE {
                        json!(x)
                    } else {
                        json!(x != 0)
                    }
                    .into());
                }
                "getProgramParameter" => {
                    let p = a.u(1)?;
                    return Ok(match p {
                        gl::LINK_STATUS
                        | gl::VALIDATE_STATUS
                        | gl::DELETE_STATUS
                        | gl::COMPLETION_STATUS => {
                            json!(gl.get_program_parameter_i32(program()?, p) != 0)
                        }
                        gl::ATTACHED_SHADERS
                        | gl::ACTIVE_ATTRIBUTES
                        | gl::ACTIVE_UNIFORMS
                        | gl::TRANSFORM_FEEDBACK_BUFFER_MODE
                        | gl::TRANSFORM_FEEDBACK_VARYINGS
                        | gl::ACTIVE_UNIFORM_BLOCKS => {
                            json!(gl.get_program_parameter_i32(program()?, p))
                        }
                        _ => return self.error(gl::INVALID_ENUM),
                    }
                    .into());
                }
                "getActiveUniform" => {
                    let id = program()?;
                    let index = a.u(1)?;
                    if index >= gl.get_active_uniforms(id) {
                        return self.error(gl::INVALID_VALUE);
                    }
                    return Ok(json!(
                        gl.get_active_uniform(id, index)
                            .map(|u| json!({"name":u.name,"size":u.size,"type":u.utype}))
                    )
                    .into());
                }
                "getActiveAttrib" => {
                    let id = program()?;
                    let index = a.u(1)?;
                    if index >= gl.get_active_attributes(id) {
                        return self.error(gl::INVALID_VALUE);
                    }
                    return Ok(json!(
                        gl.get_active_attribute(id, index)
                            .map(|u| json!({"name":u.name,"size":u.size,"type":u.atype}))
                    )
                    .into());
                }
                "getAttribLocation" => {
                    return Ok(json!(
                        gl.get_attrib_location(program()?, text(data)?)
                            .map_or(-1, |v| v as i32)
                    )
                    .into());
                }
                "getUniformLocation" => {
                    return Ok(json!(
                        gl.get_uniform_location(program()?, text(data)?)
                            .map_or(-1, |v| v.0 as i32)
                    )
                    .into());
                }
                "getFragDataLocation" => {
                    return Ok(json!(gl.get_frag_data_location(program()?, text(data)?)).into());
                }
                "getUniformBlockIndex" => {
                    return Ok(json!(
                        gl.get_uniform_block_index(program()?, text(data)?)
                            .unwrap_or(gl::INVALID_INDEX)
                    )
                    .into());
                }
                "getUniform" => return self.uniform_value(program()?, a.u(1)?),
                "getActiveUniforms" => {
                    let p = a.u(1)?;
                    if !matches!(
                        p,
                        gl::UNIFORM_TYPE
                            | gl::UNIFORM_SIZE
                            | gl::UNIFORM_BLOCK_INDEX
                            | gl::UNIFORM_OFFSET
                            | gl::UNIFORM_ARRAY_STRIDE
                            | gl::UNIFORM_MATRIX_STRIDE
                            | gl::UNIFORM_IS_ROW_MAJOR
                    ) {
                        return self.error(gl::INVALID_ENUM);
                    }
                    if data.len() > 256 * 1024 {
                        return Err("uniform index limit".into());
                    }
                    let indices = words(data, 1)?;
                    let values = gl.get_active_uniforms_parameter(program()?, &indices, p);
                    return Ok(if p == gl::UNIFORM_IS_ROW_MAJOR {
                        json!(values.into_iter().map(|v| v != 0).collect::<Vec<_>>())
                    } else {
                        json!(values)
                    }
                    .into());
                }
                "getUniformIndices" | "transformFeedbackVaryings" => {
                    if data.len() > 256 * 1024 {
                        return Err("uniform name limit".into());
                    }
                    let names: Vec<String> =
                        serde_json::from_slice(data).map_err(|_| "invalid GL names")?;
                    if names.len() > 16384 || names.iter().any(|s| s.contains('\0')) {
                        return Err("invalid shader names".into());
                    }
                    let refs: Vec<_> = names.iter().map(String::as_str).collect();
                    if op == "getUniformIndices" {
                        let indices: Vec<_> = gl
                            .get_uniform_indices(program()?, &refs)
                            .into_iter()
                            .map(|i| i.unwrap_or(gl::INVALID_INDEX))
                            .collect();
                        return Ok(json!(indices).into());
                    }
                    gl.transform_feedback_varyings(program()?, &refs, a.u(1)?)
                }
                "getActiveUniformBlockName" | "getActiveUniformBlockParameter" => {
                    let (program, index) = (program()?, a.u(1)?);
                    if index
                        >= gl.get_program_parameter_i32(program, gl::ACTIVE_UNIFORM_BLOCKS) as u32
                    {
                        return self.error(gl::INVALID_VALUE);
                    }
                    if op == "getActiveUniformBlockName" {
                        self.collect_errors()?;
                        return Ok(
                            json!(self.gl.get_active_uniform_block_name(program, index)).into()
                        );
                    }
                    let p = a.u(2)?;
                    let result = match p {
                        gl::UNIFORM_BLOCK_BINDING
                        | gl::UNIFORM_BLOCK_DATA_SIZE
                        | gl::UNIFORM_BLOCK_ACTIVE_UNIFORMS => {
                            json!(gl.get_active_uniform_block_parameter_i32(program, index, p))
                        }
                        gl::UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER
                        | gl::UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER => {
                            json!(gl.get_active_uniform_block_parameter_i32(program, index, p) != 0)
                        }
                        gl::UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES => {
                            let count = gl.get_active_uniform_block_parameter_i32(
                                program,
                                index,
                                gl::UNIFORM_BLOCK_ACTIVE_UNIFORMS,
                            );
                            if !(0..=65536).contains(&count) {
                                return Err("uniform block limit".into());
                            }
                            let mut values = vec![0; count as usize];
                            if count > 0 {
                                gl.get_active_uniform_block_parameter_i32_slice(
                                    program,
                                    index,
                                    p,
                                    &mut values,
                                )
                            }
                            json!(values)
                        }
                        _ => return self.error(gl::INVALID_ENUM),
                    };
                    return Ok(result.into());
                }
                "getIndexedParameter" => {
                    let (p, i) = (a.u(0)?, a.u(1)?);
                    return Ok(match p {
                        gl::TRANSFORM_FEEDBACK_BUFFER_BINDING | gl::UNIFORM_BUFFER_BINDING => {
                            json!(gl.get_parameter_indexed_i32(p, i))
                        }
                        gl::TRANSFORM_FEEDBACK_BUFFER_START
                        | gl::TRANSFORM_FEEDBACK_BUFFER_SIZE
                        | gl::UNIFORM_BUFFER_START
                        | gl::UNIFORM_BUFFER_SIZE => json!(gl.get_parameter_indexed_i64(p, i)),
                        _ => return self.error(gl::INVALID_ENUM),
                    }
                    .into());
                }
                "createTransformFeedback" => {
                    return self.objects.add(gl.create_transform_feedback()?);
                }
                "isTransformFeedback" => {
                    return Ok(json!(
                        self.objects
                            .get(a.u(0)?)
                            .is_ok_and(|x| gl.is_transform_feedback(x))
                    )
                    .into());
                }
                "deleteTransformFeedback" => {
                    if let Some(t) = self.objects.opt::<gl::NativeTransformFeedback>(a.u(0)?)? {
                        self.collect_errors()?;
                        self.gl.delete_transform_feedback(t);
                        if !self.collect_errors()? {
                            self.objects.remove::<gl::NativeTransformFeedback>(t.id())?;
                            self.buffers.release(buffers::feedback_owner(t.id()))
                        }
                    }
                }
                "bindTransformFeedback" => {
                    gl.bind_transform_feedback(a.u(0)?, self.objects.opt(a.u(1)?)?)
                }
                "beginTransformFeedback" => gl.begin_transform_feedback(a.u(0)?),
                "endTransformFeedback" => gl.end_transform_feedback(),
                "pauseTransformFeedback" => gl.pause_transform_feedback(),
                "resumeTransformFeedback" => gl.resume_transform_feedback(),
                "getTransformFeedbackVarying" => {
                    let (program, index) = (program()?, a.u(1)?);
                    if index
                        >= gl.get_program_parameter_i32(program, gl::TRANSFORM_FEEDBACK_VARYINGS)
                            as u32
                    {
                        return self.error(gl::INVALID_VALUE);
                    }
                    if gl.get_program_parameter_i32(
                        program,
                        gl::TRANSFORM_FEEDBACK_VARYING_MAX_LENGTH,
                    ) > 256
                    {
                        return Err("transform feedback name limit".into());
                    }
                    return Ok(json!(
                        gl.get_transform_feedback_varying(program, index)
                            .map(|v| json!({"name":v.name,"type":v.tftype,"size":v.size}))
                    )
                    .into());
                }
                "uniformBlockBinding" => gl.uniform_block_binding(program()?, a.u(1)?, a.u(2)?),
                _ if op.starts_with("uniform") => return self.uniform(op, a, data),
                _ => return Err(format!("unsupported WebGL method {op}")),
            }
        }
        Ok(Default::default())
    }

    fn uniform_value(&mut self, program: gl::NativeProgram, location: u32) -> Response {
        use gl::{
            FLOAT_MAT2x3 as FLOAT_MAT2X3, FLOAT_MAT2x4 as FLOAT_MAT2X4,
            FLOAT_MAT3x2 as FLOAT_MAT3X2, FLOAT_MAT3x4 as FLOAT_MAT3X4,
            FLOAT_MAT4x2 as FLOAT_MAT4X2, FLOAT_MAT4x3 as FLOAT_MAT4X3, *,
        };
        let g = &self.gl;
        let location = NativeUniformLocation(location);
        // GLES 3.0 exposes the element type by active index, not by location.
        // Matching the actual locations avoids assuming array elements are
        // sequential or that names are numeric handles.
        unsafe {
            let mut budget = 65536usize;
            for index in 0..g.get_active_uniforms(program) {
                let Some(u) = g.get_active_uniform(program, index) else {
                    continue;
                };
                for element in 0..u.size {
                    budget = budget.checked_sub(1).ok_or("uniform lookup limit")?;
                    let name = if element == 0 {
                        Cow::Borrowed(u.name.as_str())
                    } else {
                        Cow::Owned(u.name.replacen("[0]", &format!("[{element}]"), 1))
                    };
                    if g.get_uniform_location(program, &name) != Some(location) {
                        continue;
                    }
                    let ty = u.utype;
                    let n = match ty {
                        FLOAT_VEC2 | UNSIGNED_INT_VEC2 | INT_VEC2 | BOOL_VEC2 => 2,
                        FLOAT_VEC3 | UNSIGNED_INT_VEC3 | INT_VEC3 | BOOL_VEC3 => 3,
                        FLOAT_VEC4 | UNSIGNED_INT_VEC4 | INT_VEC4 | BOOL_VEC4 | FLOAT_MAT2 => 4,
                        FLOAT_MAT2X3 | FLOAT_MAT3X2 => 6,
                        FLOAT_MAT2X4 | FLOAT_MAT4X2 => 8,
                        FLOAT_MAT3 => 9,
                        FLOAT_MAT3X4 | FLOAT_MAT4X3 => 12,
                        FLOAT_MAT4 => 16,
                        _ => 1,
                    };
                    // A single getUniform*v writes at most one mat4, even when
                    // the selected element belongs to an array of matrices.
                    let value = match ty {
                        FLOAT | FLOAT_VEC2 | FLOAT_VEC3 | FLOAT_VEC4 | FLOAT_MAT2 | FLOAT_MAT3
                        | FLOAT_MAT4 | FLOAT_MAT2X3 | FLOAT_MAT3X2 | FLOAT_MAT2X4
                        | FLOAT_MAT4X2 | FLOAT_MAT3X4 | FLOAT_MAT4X3 => {
                            let mut v = [0.; 16];
                            g.get_uniform_f32(program, &location, &mut v);
                            if n == 1 { json!(v[0]) } else { json!(&v[..n]) }
                        }
                        UNSIGNED_INT | UNSIGNED_INT_VEC2 | UNSIGNED_INT_VEC3
                        | UNSIGNED_INT_VEC4 => {
                            let mut v = [0; 16];
                            g.get_uniform_u32(program, &location, &mut v);
                            if n == 1 { json!(v[0]) } else { json!(&v[..n]) }
                        }
                        _ => {
                            let mut v = [0; 16];
                            g.get_uniform_i32(program, &location, &mut v);
                            if ty == BOOL {
                                json!(v[0] != 0)
                            } else if n == 1 {
                                json!(v[0])
                            } else {
                                json!(&v[..n])
                            }
                        }
                    };
                    return Ok(json!({"type":ty,"value":value}).into());
                }
            }
        }
        self.error(INVALID_OPERATION)
    }
    fn uniform(&mut self, op: &str, a: Args, data: &[u8]) -> Response {
        let gl = &self.gl;
        let loc = gl::NativeUniformLocation(a.i(0)? as u32);
        let l = Some(&loc);
        if data.len() > MAX_SOURCE {
            return Err("uniform data limit".into());
        }
        if op.starts_with("uniformMatrix") && a.b(1)? {
            return self.error(gl::INVALID_VALUE);
        }
        // The location is an integer slot in ANGLE's current program, not a
        // pointer. glow derives the GL count from the validated typed slice.
        unsafe {
            match op {
                "uniform1f" => gl.uniform_1_f32(l, a.f(1)?),
                "uniform1fv" => gl.uniform_1_f32_slice(l, &words(data, 1)?),
                "uniform2f" => gl.uniform_2_f32(l, a.f(1)?, a.f(2)?),
                "uniform2fv" => gl.uniform_2_f32_slice(l, &words(data, 2)?),
                "uniform3f" => gl.uniform_3_f32(l, a.f(1)?, a.f(2)?, a.f(3)?),
                "uniform3fv" => gl.uniform_3_f32_slice(l, &words(data, 3)?),
                "uniform4f" => gl.uniform_4_f32(l, a.f(1)?, a.f(2)?, a.f(3)?, a.f(4)?),
                "uniform4fv" => gl.uniform_4_f32_slice(l, &words(data, 4)?),
                "uniform1i" => gl.uniform_1_i32(l, a.i(1)?),
                "uniform1iv" => gl.uniform_1_i32_slice(l, &words(data, 1)?),
                "uniform2i" => gl.uniform_2_i32(l, a.i(1)?, a.i(2)?),
                "uniform2iv" => gl.uniform_2_i32_slice(l, &words(data, 2)?),
                "uniform3i" => gl.uniform_3_i32(l, a.i(1)?, a.i(2)?, a.i(3)?),
                "uniform3iv" => gl.uniform_3_i32_slice(l, &words(data, 3)?),
                "uniform4i" => gl.uniform_4_i32(l, a.i(1)?, a.i(2)?, a.i(3)?, a.i(4)?),
                "uniform4iv" => gl.uniform_4_i32_slice(l, &words(data, 4)?),
                "uniform1ui" => gl.uniform_1_u32(l, a.u(1)?),
                "uniform1uiv" => gl.uniform_1_u32_slice(l, &words(data, 1)?),
                "uniform2ui" => gl.uniform_2_u32(l, a.u(1)?, a.u(2)?),
                "uniform2uiv" => gl.uniform_2_u32_slice(l, &words(data, 2)?),
                "uniform3ui" => gl.uniform_3_u32(l, a.u(1)?, a.u(2)?, a.u(3)?),
                "uniform3uiv" => gl.uniform_3_u32_slice(l, &words(data, 3)?),
                "uniform4ui" => gl.uniform_4_u32(l, a.u(1)?, a.u(2)?, a.u(3)?, a.u(4)?),
                "uniform4uiv" => gl.uniform_4_u32_slice(l, &words(data, 4)?),
                "uniformMatrix2fv" => gl.uniform_matrix_2_f32_slice(l, false, &words(data, 4)?),
                "uniformMatrix2x3fv" => gl.uniform_matrix_2x3_f32_slice(l, false, &words(data, 6)?),
                "uniformMatrix2x4fv" => gl.uniform_matrix_2x4_f32_slice(l, false, &words(data, 8)?),
                "uniformMatrix3x2fv" => gl.uniform_matrix_3x2_f32_slice(l, false, &words(data, 6)?),
                "uniformMatrix3fv" => gl.uniform_matrix_3_f32_slice(l, false, &words(data, 9)?),
                "uniformMatrix3x4fv" => {
                    gl.uniform_matrix_3x4_f32_slice(l, false, &words(data, 12)?)
                }
                "uniformMatrix4x2fv" => gl.uniform_matrix_4x2_f32_slice(l, false, &words(data, 8)?),
                "uniformMatrix4x3fv" => {
                    gl.uniform_matrix_4x3_f32_slice(l, false, &words(data, 12)?)
                }
                "uniformMatrix4fv" => gl.uniform_matrix_4_f32_slice(l, false, &words(data, 16)?),
                _ => return Err(format!("unsupported WebGL uniform {op}")),
            }
        }
        Ok(Default::default())
    }
}
