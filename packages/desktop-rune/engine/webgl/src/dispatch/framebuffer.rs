use super::*;

impl Dispatch {
    pub(super) fn active_framebuffers(&self) -> [u64; 2] {
        unsafe {
            if self.webgl1 {
                return [self.gl.get_parameter_i32(gl::FRAMEBUFFER_BINDING) as u32 as u64; 2];
            }
            [gl::READ_FRAMEBUFFER_BINDING, gl::DRAW_FRAMEBUFFER_BINDING]
                .map(|p| self.gl.get_parameter_i32(p) as u32 as u64)
        }
    }
    fn attach_image(&mut self, op: &str, a: Args) -> Response {
        let (target, slot) = (a.u(0)?, a.u(1)?);
        let id = a.u(if op == "framebufferTextureLayer" {
            2
        } else {
            3
        })?;
        let texture = op != "framebufferRenderbuffer";
        self.collect_errors()?;
        unsafe {
            match op {
                "framebufferTexture2D" => self.gl.framebuffer_texture_2d(
                    target,
                    slot,
                    a.u(2)?,
                    self.objects.opt(id)?,
                    a.i(4)?,
                ),
                "framebufferTextureLayer" => self.gl.framebuffer_texture_layer(
                    target,
                    slot,
                    self.objects.opt(id)?,
                    a.i(3)?,
                    a.i(4)?,
                ),
                _ => self
                    .gl
                    .framebuffer_renderbuffer(target, slot, a.u(2)?, self.objects.opt(id)?),
            }
        }
        if !self.collect_errors()? {
            let owner = self.active_framebuffers()[usize::from(target != gl::READ_FRAMEBUFFER)];
            let mut set = |s| {
                self.pixels
                    .storage
                    .attach(owner, s, if texture { id } else { 0 });
                self.renderbuffers
                    .attach(owner, s, if texture { 0 } else { id });
            };
            if slot == gl::DEPTH_STENCIL_ATTACHMENT {
                set(gl::DEPTH_ATTACHMENT);
                set(gl::STENCIL_ATTACHMENT)
            } else {
                set(slot)
            }
        }
        Ok(Default::default())
    }
    pub(super) fn restore_mask(&self) {
        let [r, g, b, a] = self.mask;
        unsafe {
            self.gl.color_mask(
                r,
                g,
                b,
                a && (self.alpha || self.gl.get_parameter_i32(gl::DRAW_FRAMEBUFFER_BINDING) != 0),
            )
        }
    }
    pub fn resize(&mut self, width: u32, height: u32) -> Result<(), String> {
        let (w, h) = (
            i32::try_from(width).map_err(|_| "canvas width")?,
            i32::try_from(height).map_err(|_| "canvas height")?,
        );
        self.collect_errors()?;
        if self.initial {
            unsafe {
                self.gl.viewport(0, 0, w, h);
                self.gl.scissor(0, 0, w, h)
            }
            self.initial = false;
        }
        self.discard();
        if self.collect_errors()? {
            return Err("cannot initialize drawing buffer".into());
        }
        Ok(())
    }

    // Discard framebuffer zero independent of page state, including scissor and masks.
    fn discard(&self) {
        let g = &self.gl;
        unsafe {
            let target = if self.webgl1 {
                gl::FRAMEBUFFER
            } else {
                gl::DRAW_FRAMEBUFFER
            };
            let draw = g.get_parameter_framebuffer(gl::DRAW_FRAMEBUFFER_BINDING);
            if draw.is_some() {
                g.bind_framebuffer(target, None)
            }
            let buf = if !self.webgl1 || self.extra.has("WEBGL_draw_buffers") {
                g.get_parameter_i32(gl::DRAW_BUFFER0) as u32
            } else {
                gl::BACK
            };
            if buf != gl::BACK {
                g.draw_buffers(&[gl::BACK])
            }
            let scissor = g.is_enabled(gl::SCISSOR_TEST);
            let discard = !self.webgl1 && g.is_enabled(gl::RASTERIZER_DISCARD);
            let depth = g.get_parameter_bool(gl::DEPTH_WRITEMASK);
            let front = g.get_parameter_i32(gl::STENCIL_WRITEMASK) as u32;
            let back = g.get_parameter_i32(gl::STENCIL_BACK_WRITEMASK) as u32;
            if scissor {
                g.disable(gl::SCISSOR_TEST)
            }
            if discard {
                g.disable(gl::RASTERIZER_DISCARD)
            }
            g.color_mask(true, true, true, true);
            g.depth_mask(true);
            g.stencil_mask(u32::MAX);
            let alpha = if self.alpha { 0. } else { 1. };
            if self.webgl1 {
                // ES2 has no glClearBuffer*. Restore the user's clear values.
                let mut color = [0.; 4];
                g.get_parameter_f32_slice(gl::COLOR_CLEAR_VALUE, &mut color);
                let depth_value = g.get_parameter_f32(gl::DEPTH_CLEAR_VALUE);
                let stencil = g.get_parameter_i32(gl::STENCIL_CLEAR_VALUE);
                g.clear_color(0., 0., 0., alpha);
                g.clear_depth_f32(1.);
                g.clear_stencil(0);
                g.clear(gl::COLOR_BUFFER_BIT | gl::DEPTH_BUFFER_BIT | gl::STENCIL_BUFFER_BIT);
                g.clear_color(color[0], color[1], color[2], color[3]);
                g.clear_depth_f32(depth_value);
                g.clear_stencil(stencil);
            } else {
                g.clear_buffer_f32_slice(gl::COLOR, 0, &[0., 0., 0., alpha]);
                g.clear_buffer_depth_stencil(gl::DEPTH_STENCIL, 0, 1., 0);
            }
            g.stencil_mask_separate(gl::FRONT, front);
            g.stencil_mask_separate(gl::BACK, back);
            g.depth_mask(depth);
            if scissor {
                g.enable(gl::SCISSOR_TEST)
            }
            if discard {
                g.enable(gl::RASTERIZER_DISCARD)
            }
            if buf != gl::BACK {
                g.draw_buffers(&[buf])
            }
            if draw.is_some() {
                g.bind_framebuffer(target, draw)
            }
            self.restore_mask();
        }
    }
    /// The export target is private to the platform blitter. Neither its GL
    /// names nor the blit itself may change a subsequent page draw or read.
    pub fn present_gpu(
        &mut self,
        width: u32,
        height: u32,
        preserve: bool,
        blit: impl FnOnce(&gl::Context) -> Result<(), String>,
    ) -> Result<(), String> {
        if crate::dims(width, height)? == 0 {
            return Err("empty GPU frame".into());
        }
        self.collect_errors()?;
        let g = &self.gl;
        if self.webgl1 && !self.extra.request_gl("ANGLE_framebuffer_blit", g)? {
            return Err("framebuffer blit unavailable".into());
        }
        unsafe {
            let read = g.get_parameter_framebuffer(gl::READ_FRAMEBUFFER_BINDING);
            let draw = g.get_parameter_framebuffer(gl::DRAW_FRAMEBUFFER_BINDING);
            let scissor = g.is_enabled(gl::SCISSOR_TEST);
            if scissor {
                g.disable(gl::SCISSOR_TEST);
            }
            g.bind_framebuffer(gl::READ_FRAMEBUFFER, None);
            let src = if self.webgl1 {
                gl::BACK
            } else {
                g.get_parameter_i32(gl::READ_BUFFER) as u32
            };
            if src != gl::BACK {
                g.read_buffer(gl::BACK);
            }
            let result = blit(g);
            if src != gl::BACK {
                g.bind_framebuffer(gl::READ_FRAMEBUFFER, None);
                g.read_buffer(src);
            }
            g.bind_framebuffer(gl::READ_FRAMEBUFFER, read);
            g.bind_framebuffer(gl::DRAW_FRAMEBUFFER, draw);
            if scissor {
                g.enable(gl::SCISSOR_TEST);
            }
            result?;
        }
        if !preserve {
            self.discard();
        }
        if self.collect_errors()? {
            return Err("GPU frame export failed".into());
        }
        Ok(())
    }
    pub fn present(
        &mut self,
        width: u32,
        height: u32,
        preserve: bool,
        frame: &mut [u8],
    ) -> Result<(), String> {
        let bytes = (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
            .filter(|n| *n <= MAX_BYTES)
            .ok_or("drawing buffer limit")?;
        if bytes != frame.len() || bytes == 0 {
            return Err("WebGL readback size".into());
        }
        self.collect_errors()?;
        let g = &self.gl;

        if self.webgl1 {
            // No pixel pack buffers or separate read binding on WebGL 1.
            // The output was checked against exactly width*height*4 above.
            unsafe {
                let old = g.get_parameter_framebuffer(gl::FRAMEBUFFER_BINDING);
                let alignment = g.get_parameter_i32(gl::PACK_ALIGNMENT);
                g.bind_framebuffer(gl::FRAMEBUFFER, None);
                g.pixel_store_i32(gl::PACK_ALIGNMENT, 4);
                g.read_pixels(
                    0,
                    0,
                    width as i32,
                    height as i32,
                    gl::RGBA,
                    gl::UNSIGNED_BYTE,
                    gl::PixelPackData::Slice(Some(frame)),
                );
                g.pixel_store_i32(gl::PACK_ALIGNMENT, alignment);
                g.bind_framebuffer(gl::FRAMEBUFFER, old);
            }
        } else {
            // SAFETY: override the page's packing state and bind a private, sized
            // pack buffer. ANGLE resolves MSAA and packs RGBA8 on the GPU. Map
            // exactly that range and copy to the private pixel mailbox.
            unsafe {
                let read = g.get_parameter_framebuffer(gl::READ_FRAMEBUFFER_BINDING);
                if read.is_some() {
                    g.bind_framebuffer(gl::READ_FRAMEBUFFER, None)
                }
                let src = g.get_parameter_i32(gl::READ_BUFFER) as u32;
                if src != gl::BACK {
                    g.read_buffer(gl::BACK)
                }
                let pbo = g.get_parameter_buffer(gl::PIXEL_PACK_BUFFER_BINDING);
                let (staging, capacity) = match self.staging {
                    Some(x) => x,
                    None => (g.create_buffer()?, 0),
                };
                g.bind_buffer(gl::PIXEL_PACK_BUFFER, Some(staging));
                if capacity != bytes {
                    g.buffer_data_size(gl::PIXEL_PACK_BUFFER, bytes as i32, gl::STREAM_READ);
                    self.staging = Some((staging, bytes));
                }
                let state = [
                    (gl::PACK_ALIGNMENT, 4),
                    (gl::PACK_ROW_LENGTH, 0),
                    (gl::PACK_SKIP_PIXELS, 0),
                    (gl::PACK_SKIP_ROWS, 0),
                ]
                .map(|(p, v)| {
                    let old = g.get_parameter_i32(p);
                    if old != v {
                        g.pixel_store_i32(p, v)
                    }
                    (p, old, v)
                });
                g.read_pixels(
                    0,
                    0,
                    width as i32,
                    height as i32,
                    gl::RGBA,
                    gl::UNSIGNED_BYTE,
                    gl::PixelPackData::BufferOffset(0),
                );
                let src_ptr =
                    g.map_buffer_range(gl::PIXEL_PACK_BUFFER, 0, bytes as i32, gl::MAP_READ_BIT);
                if src_ptr.is_null() {
                    return Err("WebGL picture mapping unavailable".into());
                }
                std::ptr::copy_nonoverlapping(src_ptr, frame.as_mut_ptr(), bytes);
                g.unmap_buffer(gl::PIXEL_PACK_BUFFER);
                for (p, old, v) in state {
                    if old != v {
                        g.pixel_store_i32(p, old)
                    }
                }
                g.bind_buffer(gl::PIXEL_PACK_BUFFER, pbo);
                if src != gl::BACK {
                    g.read_buffer(src)
                }
                if read.is_some() {
                    g.bind_framebuffer(gl::READ_FRAMEBUFFER, read)
                }
            }
        }
        if !preserve {
            self.discard()
        }
        if self.collect_errors()? {
            return Err("drawing buffer presentation failed".into());
        }
        Ok(())
    }

    pub(super) fn framebuffer_call(&mut self, op: &str, a: Args, data: &[u8]) -> Response {
        let g = &self.gl;
        // Internal ANGLE framebuffer blits must not grant separate ES3
        // framebuffer bindings to a WebGL1 page, even via raw numeric enums.
        if self.webgl1
            && matches!(
                op,
                "bindFramebuffer"
                    | "framebufferTexture2D"
                    | "framebufferRenderbuffer"
                    | "getFramebufferAttachmentParameter"
                    | "checkFramebufferStatus"
            )
            && a.u(0)? != gl::FRAMEBUFFER
        {
            return self.error(gl::INVALID_ENUM);
        }
        unsafe {
            match op {
                "getInternalformatParameter" => {
                    let (target, format, p) = (a.u(0)?, a.u(1)?, a.u(2)?);
                    if target != gl::RENDERBUFFER || p != gl::SAMPLES {
                        return self.error(gl::INVALID_ENUM);
                    }
                    let mut count = [0];
                    g.get_internal_format_i32_slice(
                        target,
                        format,
                        gl::NUM_SAMPLE_COUNTS,
                        &mut count,
                    );
                    if !(0..=32).contains(&count[0]) {
                        return Err("invalid sample count".into());
                    }
                    let mut samples = vec![0; count[0] as usize];
                    if !samples.is_empty() {
                        g.get_internal_format_i32_slice(target, format, p, &mut samples)
                    }
                    return Ok(json!(samples).into());
                }
                "createFramebuffer" => return self.objects.add(g.create_framebuffer()?),
                "isFramebuffer" => {
                    return Ok(
                        json!(self.objects.get(a.u(0)?).is_ok_and(|f| g.is_framebuffer(f))).into(),
                    );
                }
                "bindFramebuffer" => {
                    g.bind_framebuffer(a.u(0)?, self.objects.opt(a.u(1)?)?);
                    if !self.alpha {
                        self.restore_mask()
                    }
                }
                "deleteFramebuffer" => {
                    if let Some(f) = self.objects.remove(a.u(0)?)? {
                        g.delete_framebuffer(f);
                        self.pixels.storage.release(f.id() as u64);
                        self.renderbuffers.release(f.id() as u64);
                        if !self.alpha {
                            self.restore_mask()
                        }
                    }
                }
                "framebufferTexture2D" | "framebufferTextureLayer" | "framebufferRenderbuffer" => {
                    return self.attach_image(op, a);
                }
                "getFramebufferAttachmentParameter" => {
                    return Ok(json!(g.get_framebuffer_attachment_parameter_i32(
                        a.u(0)?,
                        a.u(1)?,
                        a.u(2)?
                    ))
                    .into());
                }
                "checkFramebufferStatus" => {
                    return Ok(json!(g.check_framebuffer_status(a.u(0)?)).into());
                }
                "createRenderbuffer" => return self.objects.add(g.create_renderbuffer()?),
                "bindRenderbuffer" => g.bind_renderbuffer(a.u(0)?, self.objects.opt(a.u(1)?)?),
                "deleteRenderbuffer" => {
                    if let Some(r) = self.objects.remove(a.u(0)?)? {
                        g.delete_renderbuffer(r);
                        self.renderbuffers
                            .delete(r.id(), &self.active_framebuffers())
                    }
                }
                "isRenderbuffer" => {
                    return Ok(json!(
                        self.objects
                            .get(a.u(0)?)
                            .is_ok_and(|r| g.is_renderbuffer(r))
                    )
                    .into());
                }
                "getRenderbufferParameter" => {
                    return Ok(json!(g.get_renderbuffer_parameter_i32(a.u(0)?, a.u(1)?)).into());
                }
                "renderbufferStorage" | "renderbufferStorageMultisample" => {
                    let multi = op == "renderbufferStorageMultisample";
                    let index = 1 + multi as usize;
                    let samples = if multi { a.i(1)? } else { 0 };
                    let (format, w, h) = (a.u(index)?, a.i(index + 1)?, a.i(index + 2)?);
                    // WebGL2 accepts the unsized WebGL1 token; ES3 requires the sized format.
                    let format = if !self.webgl1 && format == gl::DEPTH_STENCIL {
                        gl::DEPTH24_STENCIL8
                    } else {
                        format
                    };
                    if !(0..=16384).contains(&w)
                        || !(0..=16384).contains(&h)
                        || !(0..=16).contains(&samples)
                    {
                        return self.error(gl::INVALID_VALUE);
                    }
                    let id = g.get_parameter_i32(gl::RENDERBUFFER_BINDING) as u32;
                    if id == 0 {
                        return self.error(gl::INVALID_OPERATION);
                    }
                    // Conservative bound: 4x MSAA is chosen for smaller positive sample counts on Metal.
                    let bytes = w as usize
                        * h as usize
                        * 16
                        * if samples > 0 {
                            samples.max(4) as usize
                        } else {
                            1
                        };
                    self.renderbuffers.reserve(id, bytes)?;
                    self.collect_errors()?;
                    if multi {
                        self.gl
                            .renderbuffer_storage_multisample(a.u(0)?, samples, format, w, h)
                    } else {
                        self.gl.renderbuffer_storage(a.u(0)?, format, w, h)
                    }
                    if !self.collect_errors()? {
                        self.renderbuffers.set(id, bytes)
                    }
                }
                "blitFramebuffer" => {
                    g.blit_framebuffer(
                        a.i(0)?,
                        a.i(1)?,
                        a.i(2)?,
                        a.i(3)?,
                        a.i(4)?,
                        a.i(5)?,
                        a.i(6)?,
                        a.i(7)?,
                        a.u(8)?,
                        a.u(9)?,
                    );
                    // Blits ignore colorMask. A default RGB drawing buffer
                    // backed by Metal RGBA8 must continue to read alpha=1.
                    if !self.alpha
                        && a.u(8)? & gl::COLOR_BUFFER_BIT != 0
                        && g.get_parameter_i32(gl::DRAW_FRAMEBUFFER_BINDING) == 0
                    {
                        let discard = g.is_enabled(gl::RASTERIZER_DISCARD);
                        if discard {
                            g.disable(gl::RASTERIZER_DISCARD)
                        }
                        g.color_mask(false, false, false, true);
                        g.clear_buffer_f32_slice(gl::COLOR, 0, &[0., 0., 0., 1.]);
                        self.restore_mask();
                        if discard {
                            g.enable(gl::RASTERIZER_DISCARD)
                        }
                    }
                }
                "readBuffer" => g.read_buffer(a.u(0)?),
                "drawBuffers" | "invalidateFramebuffer" | "invalidateSubFramebuffer" => {
                    if data.len() > 128 {
                        return self.error(gl::INVALID_VALUE);
                    }
                    let list = words(data, 1)?;
                    match op {
                        "drawBuffers" => g.draw_buffers(&list),
                        "invalidateFramebuffer" => g.invalidate_framebuffer(a.u(0)?, &list),
                        _ => g.invalidate_sub_framebuffer(
                            a.u(0)?,
                            &list,
                            a.i(1)?,
                            a.i(2)?,
                            a.i(3)?,
                            a.i(4)?,
                        ),
                    }
                }
                "clearBufferfi" => g.clear_buffer_depth_stencil(a.u(0)?, a.u(1)?, a.f(2)?, a.i(3)?),
                "clearBufferfv" | "clearBufferiv" | "clearBufferuiv" => {
                    let (target, i) = (a.u(0)?, a.u(1)?);
                    let n = match target {
                        gl::COLOR => 4,
                        gl::DEPTH if op == "clearBufferfv" => 1,
                        gl::STENCIL if op == "clearBufferiv" => 1,
                        _ => return self.error(gl::INVALID_ENUM),
                    };
                    if data.len() < 4 * n {
                        return self.error(gl::INVALID_VALUE);
                    }
                    let mut out = [0; 16];
                    out[..4 * n].copy_from_slice(&data[..4 * n]);
                    match op {
                        "clearBufferfv" => g.clear_buffer_f32_slice(target, i, &words(&out, 4)?),
                        "clearBufferiv" => g.clear_buffer_i32_slice(target, i, &words(&out, 4)?),
                        _ => g.clear_buffer_u32_slice(target, i, &words(&out, 4)?),
                    }
                }
                _ => return Err(format!("unsupported framebuffer method {op}")),
            }
        }
        Ok(Default::default())
    }
}
