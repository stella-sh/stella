use super::*;

pub(super) fn feedback_owner(id: u32) -> u64 {
    1 << 32 | u64::from(id)
}
fn binding(target: u32) -> Result<u32, String> {
    Ok(match target {
        gl::ARRAY_BUFFER => gl::ARRAY_BUFFER_BINDING,
        gl::ELEMENT_ARRAY_BUFFER => gl::ELEMENT_ARRAY_BUFFER_BINDING,
        gl::COPY_READ_BUFFER | gl::COPY_WRITE_BUFFER => target,
        gl::PIXEL_PACK_BUFFER => gl::PIXEL_PACK_BUFFER_BINDING,
        gl::PIXEL_UNPACK_BUFFER => gl::PIXEL_UNPACK_BUFFER_BINDING,
        gl::TRANSFORM_FEEDBACK_BUFFER => gl::TRANSFORM_FEEDBACK_BUFFER_BINDING,
        gl::UNIFORM_BUFFER => gl::UNIFORM_BUFFER_BINDING,
        _ => return Err("invalid buffer target".into()),
    })
}
impl Dispatch {
    fn vertex_parameter(&mut self, op: &str, index: u32, p: u32) -> Response {
        use gl::*;
        // The only pointer queried here is an ARRAY_BUFFER offset. No client
        // arrays are permitted and a real process address is never returned.
        unsafe {
            if index >= self.gl.get_parameter_i32(MAX_VERTEX_ATTRIBS) as u32 {
                return self.error(INVALID_VALUE);
            }
            if op == "getVertexAttribOffset" {
                if p != VERTEX_ATTRIB_ARRAY_POINTER {
                    return self.error(INVALID_ENUM);
                }
                let mut ptr = std::ptr::null_mut();
                self.extra
                    .attrib_ptr
                    .ok_or("missing glGetVertexAttribPointerv")?(index, p, &mut ptr);
                let offset = ptr as usize;
                if offset > MAX_BYTES {
                    return Err("invalid vertex offset".into());
                }
                return Ok(json!(offset).into());
            }
            if p == CURRENT_VERTEX_ATTRIB {
                let ty = self.attrib_types.get(&index).copied().unwrap_or(FLOAT);
                let value = match ty {
                    INT => {
                        let mut out = [0i32; 4];
                        self.extra.attrib_i.ok_or("missing glGetVertexAttribIiv")?(
                            index,
                            p,
                            out.as_mut_ptr(),
                        );
                        json!(out)
                    }
                    UNSIGNED_INT => {
                        let mut out = [0u32; 4];
                        self.extra.attrib_u.ok_or("missing glGetVertexAttribIuiv")?(
                            index,
                            p,
                            out.as_mut_ptr(),
                        );
                        json!(out)
                    }
                    _ => {
                        let mut out = [0f32; 4];
                        self.gl
                            .get_vertex_attrib_parameter_f32_slice(index, p, &mut out);
                        json!(out)
                    }
                };
                return Ok(json!({"type":ty,"value":value}).into());
            }
            let boolean = match p {
                VERTEX_ATTRIB_ARRAY_ENABLED
                | VERTEX_ATTRIB_ARRAY_INTEGER
                | VERTEX_ATTRIB_ARRAY_NORMALIZED => true,
                VERTEX_ATTRIB_ARRAY_SIZE
                | VERTEX_ATTRIB_ARRAY_STRIDE
                | VERTEX_ATTRIB_ARRAY_TYPE
                | VERTEX_ATTRIB_ARRAY_BUFFER_BINDING
                | VERTEX_ATTRIB_ARRAY_DIVISOR => false,
                _ => return self.error(INVALID_ENUM),
            };
            let mut v = 0;
            self.extra.attrib.ok_or("missing glGetVertexAttribiv")?(index, p, &mut v);
            Ok(if boolean {
                json!(v != 0)
            } else {
                json!(v as u32)
            }
            .into())
        }
    }
    fn vao_id(&self) -> u64 {
        if self.webgl1 && !self.extra.has("OES_vertex_array_object") {
            return 0;
        }
        unsafe { self.gl.get_parameter_i32(gl::VERTEX_ARRAY_BINDING) as u32 as u64 }
    }
    fn feedback_id(&self) -> u64 {
        if self.webgl1 {
            return feedback_owner(0);
        }
        feedback_owner(unsafe { self.gl.get_parameter_i32(gl::TRANSFORM_FEEDBACK_BINDING) as u32 })
    }
    fn in_bounds(&self, target: u32, offset: i32, size: usize) -> Result<bool, String> {
        let gl = &self.gl;
        Ok(offset >= 0
            && size <= MAX_BYTES
            && unsafe {
                gl.get_parameter_i32(binding(target)?) != 0
                    && gl.get_buffer_parameter_i32(target, gl::BUFFER_SIZE) as i64
                        >= offset as i64 + size as i64
            })
    }
    pub(super) fn buffer_call(&mut self, op: &str, a: Args, data: &[u8]) -> Response {
        let gl = &self.gl;
        if self.webgl1
            && matches!(
                op,
                "bindBuffer" | "bufferData" | "bufferSubData" | "getBufferParameter"
            )
            && !matches!(a.u(0)?, gl::ARRAY_BUFFER | gl::ELEMENT_ARRAY_BUFFER)
        {
            return self.error(gl::INVALID_ENUM);
        }
        if matches!(
            op,
            "bufferData" | "bufferSubData" | "getBufferSubData" | "copyBufferSubData"
        ) && (binding(a.u(0)?).is_err()
            || (op == "copyBufferSubData" && binding(a.u(1)?).is_err()))
        {
            return self.error(gl::INVALID_ENUM);
        }
        unsafe {
            match op {
                "createBuffer" => return self.objects.add(gl.create_buffer()?),
                "isBuffer" => {
                    return Ok(
                        json!(self.objects.get(a.u(0)?).is_ok_and(|b| gl.is_buffer(b))).into(),
                    );
                }
                "deleteBuffer" => {
                    if let Some(b) = self.objects.remove(a.u(0)?)? {
                        gl.delete_buffer(b);
                        self.buffers
                            .delete(b.id(), &[self.vao_id(), self.feedback_id()])
                    }
                }
                "bindBuffer" => {
                    let t = a.u(0)?;
                    if binding(t).is_err() {
                        return self.error(gl::INVALID_ENUM);
                    }
                    let id = a.u(1)?;
                    let buffer = self.objects.opt(id)?;
                    if t == gl::ELEMENT_ARRAY_BUFFER {
                        self.collect_errors()?;
                        self.gl.bind_buffer(t, buffer);
                        if !self.collect_errors()? {
                            self.buffers.attach(self.vao_id(), u32::MAX, id)
                        }
                    } else {
                        gl.bind_buffer(t, buffer)
                    }
                }
                "bindBufferBase" | "bindBufferRange" => {
                    let (target, index, id) = (a.u(0)?, a.u(1)?, a.u(2)?);
                    if !matches!(target, gl::TRANSFORM_FEEDBACK_BUFFER | gl::UNIFORM_BUFFER) {
                        return self.error(gl::INVALID_ENUM);
                    }
                    let buffer = self.objects.opt(id)?;
                    self.collect_errors()?;
                    if op == "bindBufferRange" {
                        let (offset, size) = (a.i(3)?, a.i(4)?);
                        if offset < 0 || size < 0 || offset as usize + size as usize > MAX_BYTES {
                            return self.error(gl::INVALID_VALUE);
                        }
                        self.gl
                            .bind_buffer_range(target, index, buffer, offset, size);
                    } else {
                        self.gl.bind_buffer_base(target, index, buffer)
                    }
                    if target == gl::TRANSFORM_FEEDBACK_BUFFER && !self.collect_errors()? {
                        self.buffers.attach(self.feedback_id(), index, id)
                    }
                }
                "getBufferParameter" => {
                    let p = a.u(1)?;
                    if !matches!(p, gl::BUFFER_SIZE | gl::BUFFER_USAGE) {
                        return self.error(gl::INVALID_ENUM);
                    }
                    return Ok(json!(gl.get_buffer_parameter_i32(a.u(0)?, p)).into());
                }
                "bufferData" => {
                    let (t, size, usage, has_data) = (a.u(0)?, a.u(1)? as usize, a.u(2)?, a.b(3)?);
                    let id = gl.get_parameter_i32(binding(t)?) as u32;
                    if id == 0
                        || (t == gl::ELEMENT_ARRAY_BUFFER
                            && !self.buffers.attached(self.vao_id(), u32::MAX, id))
                    {
                        return self.error(gl::INVALID_OPERATION);
                    }
                    if size > MAX_BYTES || has_data && size != data.len() {
                        return Err("invalid buffer size".into());
                    }
                    self.buffers.reserve(id, size)?;
                    self.collect_errors()?;
                    let storage;
                    let src = if has_data {
                        data
                    } else {
                        storage = vec![0; size];
                        &storage
                    };
                    self.gl.buffer_data_u8_slice(t, src, usage);
                    if !self.collect_errors()? {
                        self.buffers.set(id, size)
                    }
                }
                "bufferSubData" => {
                    let (t, offset) = (a.u(0)?, a.i(1)?);
                    if !self.in_bounds(t, offset, data.len())? {
                        return self.error(gl::INVALID_VALUE);
                    }
                    gl.buffer_sub_data_u8_slice(t, offset, data)
                }
                "getBufferSubData" => {
                    let (t, offset, size) = (a.u(0)?, a.i(1)?, a.u(2)? as usize);
                    if !self.in_bounds(t, offset, size)? {
                        return self.error(gl::INVALID_VALUE);
                    }
                    let mut bytes = vec![0; size];
                    if size > 0 {
                        // GLES3 has MapBufferRange, not desktop GetBufferSubData.
                        let ptr = gl.map_buffer_range(t, offset, size as i32, gl::MAP_READ_BIT);
                        if ptr.is_null() {
                            return Err("read mapping unavailable".into());
                        }
                        std::ptr::copy_nonoverlapping(ptr, bytes.as_mut_ptr(), size);
                        gl.unmap_buffer(t);
                    }
                    return Ok(Reply {
                        bytes,
                        ..Default::default()
                    });
                }
                "copyBufferSubData" => {
                    let (s, d, x, y, n) = (a.u(0)?, a.u(1)?, a.i(2)?, a.i(3)?, a.u(4)? as usize);
                    if !self.in_bounds(s, x, n)? || !self.in_bounds(d, y, n)? {
                        return self.error(gl::INVALID_VALUE);
                    }
                    gl.copy_buffer_sub_data(s, d, x, y, n as i32)
                }
                "getVertexAttrib" | "getVertexAttribOffset" => {
                    return self.vertex_parameter(op, a.u(0)?, a.u(1)?);
                }
                "createVertexArray" => return self.objects.add(gl.create_vertex_array()?),
                "bindVertexArray" => gl.bind_vertex_array(self.objects.opt(a.u(0)?)?),
                "deleteVertexArray" => {
                    if let Some(v) = self.objects.remove(a.u(0)?)? {
                        gl.delete_vertex_array(v);
                        self.buffers.release(v.id() as u64);
                    }
                }
                "isVertexArray" => {
                    return Ok(json!(
                        self.extra.is_vao.ok_or("glIsVertexArray unavailable")?(a.u(0)?) != 0
                    )
                    .into());
                }
                "enableVertexAttribArray" => gl.enable_vertex_attrib_array(a.u(0)?),
                "disableVertexAttribArray" => gl.disable_vertex_attrib_array(a.u(0)?),
                "vertexAttribDivisor" => gl.vertex_attrib_divisor(a.u(0)?, a.u(1)?),
                "vertexAttribPointer" | "vertexAttribIPointer" => {
                    let float = op == "vertexAttribPointer";
                    let (i, n, ty) = (a.u(0)?, a.i(1)?, a.u(2)?);
                    let (stride, offset) = (a.i(3 + float as usize)?, a.i(4 + float as usize)?);
                    let align = match ty {
                        gl::BYTE | gl::UNSIGNED_BYTE => 1,
                        gl::SHORT | gl::UNSIGNED_SHORT => 2,
                        gl::INT | gl::UNSIGNED_INT => 4,
                        gl::HALF_FLOAT if float => 2,
                        gl::FLOAT | gl::INT_2_10_10_10_REV | gl::UNSIGNED_INT_2_10_10_10_REV
                            if float =>
                        {
                            4
                        }
                        _ => return self.error(gl::INVALID_ENUM),
                    };
                    if !(1..=4).contains(&n) || !(0..=255).contains(&stride) || offset < 0 {
                        return self.error(gl::INVALID_VALUE);
                    }
                    // No client-side vertex arrays, even for offset zero. ANGLE's
                    // WebGL validation checks the linked attributes at draw time.
                    if offset as usize > MAX_BYTES
                        || offset % align != 0
                        || stride % align != 0
                        || gl.get_parameter_i32(gl::ARRAY_BUFFER_BINDING) == 0
                    {
                        return self.error(gl::INVALID_OPERATION);
                    }
                    let id = gl.get_parameter_i32(gl::ARRAY_BUFFER_BINDING) as u32;
                    self.collect_errors()?;
                    if float {
                        self.gl
                            .vertex_attrib_pointer_f32(i, n, ty, a.b(3)?, stride, offset)
                    } else {
                        self.gl.vertex_attrib_pointer_i32(i, n, ty, stride, offset)
                    }
                    if !self.collect_errors()? {
                        self.buffers.attach(self.vao_id(), i, id)
                    }
                }
                "vertexAttrib1f" => gl.vertex_attrib_1_f32(a.u(0)?, a.f(1)?),
                "vertexAttrib2f" => gl.vertex_attrib_2_f32(a.u(0)?, a.f(1)?, a.f(2)?),
                "vertexAttrib3f" => gl.vertex_attrib_3_f32(a.u(0)?, a.f(1)?, a.f(2)?, a.f(3)?),
                "vertexAttrib4f" => {
                    gl.vertex_attrib_4_f32(a.u(0)?, a.f(1)?, a.f(2)?, a.f(3)?, a.f(4)?)
                }
                "vertexAttribI4i" => {
                    gl.vertex_attrib_4_i32(a.u(0)?, a.i(1)?, a.i(2)?, a.i(3)?, a.i(4)?)
                }
                "vertexAttribI4ui" => {
                    gl.vertex_attrib_4_u32(a.u(0)?, a.u(1)?, a.u(2)?, a.u(3)?, a.u(4)?)
                }
                "vertexAttrib1fv" | "vertexAttrib2fv" | "vertexAttrib3fv" | "vertexAttrib4fv" => {
                    let n = (op.as_bytes()[12] - b'0') as usize;
                    let v = words(data, 1)?;
                    if v.len() < n {
                        return self.error(gl::INVALID_VALUE);
                    }
                    match n {
                        1 => gl.vertex_attrib_1_f32_slice(a.u(0)?, &v),
                        2 => gl.vertex_attrib_2_f32_slice(a.u(0)?, &v),
                        3 => gl.vertex_attrib_3_f32_slice(a.u(0)?, &v),
                        _ => gl.vertex_attrib_4_f32_slice(a.u(0)?, &v),
                    }
                }
                "vertexAttribI4iv" | "vertexAttribI4uiv" => {
                    let v = words::<u32>(data, 1)?;
                    if v.len() < 4 {
                        return self.error(gl::INVALID_VALUE);
                    }
                    if op == "vertexAttribI4iv" {
                        gl.vertex_attrib_4_i32(
                            a.u(0)?,
                            v[0] as i32,
                            v[1] as i32,
                            v[2] as i32,
                            v[3] as i32,
                        )
                    } else {
                        gl.vertex_attrib_4_u32(a.u(0)?, v[0], v[1], v[2], v[3])
                    }
                }
                "drawArrays"
                | "drawArraysInstanced"
                | "drawElements"
                | "drawElementsInstanced"
                | "drawRangeElements" => {
                    let range = op == "drawRangeElements";
                    let arrays = op.starts_with("drawArrays");
                    let instanced = op.ends_with("Instanced");
                    let mode = a.u(0)?;
                    let count = a.i(if arrays {
                        2
                    } else if range {
                        3
                    } else {
                        1
                    })?;
                    let instances = if instanced {
                        a.i(if arrays { 3 } else { 4 })?
                    } else {
                        1
                    };
                    if count < 0 || instances < 0 {
                        return self.error(gl::INVALID_VALUE);
                    }
                    if count.max(1) as i64 * instances.max(1) as i64 > 16_777_216 {
                        return Err("draw workload limit".into());
                    }
                    if arrays {
                        let first = a.i(1)?;
                        if first < 0 || first.checked_add(count).is_none() {
                            return self.error(gl::INVALID_VALUE);
                        }
                        if instanced {
                            gl.draw_arrays_instanced(mode, first, count, instances)
                        } else {
                            gl.draw_arrays(mode, first, count)
                        }
                    } else {
                        let (ty, offset) = if range {
                            (a.u(4)?, a.i(5)?)
                        } else {
                            (a.u(2)?, a.i(3)?)
                        };
                        let size = match ty {
                            gl::UNSIGNED_BYTE => 1,
                            gl::UNSIGNED_SHORT => 2,
                            gl::UNSIGNED_INT => 4,
                            _ => return self.error(gl::INVALID_ENUM),
                        };
                        // Query the current VAO, not a global cached index buffer.
                        // Without this binding glDrawElements takes a CPU pointer.
                        if offset % size != 0
                            || !self.in_bounds(
                                gl::ELEMENT_ARRAY_BUFFER,
                                offset,
                                count as usize * size as usize,
                            )?
                        {
                            return self.error(gl::INVALID_OPERATION);
                        }
                        if range {
                            let (start, end) = (a.u(1)?, a.u(2)?);
                            if end < start {
                                return self.error(gl::INVALID_VALUE);
                            }
                            self.extra.draw_range.ok_or("missing glDrawRangeElements")?(
                                mode,
                                start,
                                end,
                                count,
                                ty,
                                offset as *const c_void,
                            )
                        } else if instanced {
                            gl.draw_elements_instanced(mode, count, ty, offset, instances)
                        } else {
                            gl.draw_elements(mode, count, ty, offset)
                        }
                    }
                }
                _ => return Err(format!("unsupported buffer command {op}")),
            }
        }
        if op.starts_with("vertexAttrib")
            && !matches!(
                op,
                "vertexAttribDivisor" | "vertexAttribPointer" | "vertexAttribIPointer"
            )
        {
            let index = a.u(0)?;
            if index < unsafe { self.gl.get_parameter_i32(gl::MAX_VERTEX_ATTRIBS) } as u32 {
                let ty = if op.starts_with("vertexAttribI4u") {
                    gl::UNSIGNED_INT
                } else if op.starts_with("vertexAttribI") {
                    gl::INT
                } else {
                    gl::FLOAT
                };
                self.attrib_types.insert(index, ty);
            }
        }
        Ok(Default::default())
    }
}
