use super::{FORMAT, NEW, SLOTS, ipc};
use crate::{Socket, angle::Surface, dispatch::Dispatch};
use glow::{self as gl, HasContext};
use khronos_egl as egl;
use objc2_io_surface::IOSurfaceRef;
use std::ptr;

// EGL_ANGLE_iosurface_client_buffer (eglext_angle.h).
const IOSURFACE: u32 = 0x3454;
const PLANE: i32 = 0x345a;
const TEXTURE_TYPE: i32 = 0x345c;
const INTERNAL_FORMAT: i32 = 0x345d;

type Blit = unsafe extern "system" fn(i32, i32, i32, i32, i32, i32, i32, i32, u32, u32);

/// The worker owns these names, never exposing any of them to the WebGL
/// decoder. ANGLE holds the IOSurface until its EGL pbuffer is destroyed.
struct Target {
    pbuffer: egl::Surface,
    texture: gl::Texture,
    fbo: gl::Framebuffer,
    size: (u32, u32),
}
impl Target {
    fn new(
        surface: &Surface,
        config: egl::Config,
        gl: &gl::Context,
        image: &IOSurfaceRef,
        width: u32,
        height: u32,
    ) -> Result<Self, String> {
        let api = &surface.display.egl;
        let display = surface.display.handle;
        #[rustfmt::skip]
        let attrs = [
            egl::WIDTH, width as i32, egl::HEIGHT, height as i32,
            egl::TEXTURE_TARGET, egl::TEXTURE_2D, egl::TEXTURE_FORMAT, egl::TEXTURE_RGBA,
            PLANE, 0, INTERNAL_FORMAT, gl::RGBA as i32, TEXTURE_TYPE, gl::UNSIGNED_BYTE as i32,
            egl::NONE,
        ];
        // SAFETY: this retained, host-created RGBA8 IOSurface matches the
        // attributes. ANGLE retains the client buffer on successful creation.
        let client = unsafe { egl::ClientBuffer::from_ptr(ptr::from_ref(image).cast_mut().cast()) };
        let pbuffer = api
            .create_pbuffer_from_client_buffer(display, IOSURFACE, client, config, &attrs)
            .map_err(|e| format!("WebGL IOSurface pbuffer: {e}"))?;
        // SAFETY: current context, private texture on the current active unit.
        // Dispatch saves and restores the draw/read FBOs around this call.
        unsafe {
            let old = gl.get_parameter_texture(gl::TEXTURE_BINDING_2D);
            let texture = gl.create_texture()?;
            gl.bind_texture(gl::TEXTURE_2D, Some(texture));
            let result = api.bind_tex_image(display, pbuffer, egl::BACK_BUFFER);
            gl.bind_texture(gl::TEXTURE_2D, old);
            result.map_err(|e| format!("WebGL IOSurface texture: {e}"))?;
            let fbo = gl.create_framebuffer()?;
            gl.bind_framebuffer(gl::DRAW_FRAMEBUFFER, Some(fbo));
            gl.framebuffer_texture_2d(
                gl::DRAW_FRAMEBUFFER,
                gl::COLOR_ATTACHMENT0,
                gl::TEXTURE_2D,
                Some(texture),
                0,
            );
            let status = gl.check_framebuffer_status(gl::DRAW_FRAMEBUFFER);
            if status != gl::FRAMEBUFFER_COMPLETE {
                return Err(format!("WebGL IOSurface framebuffer {status:#x}"));
            }
            Ok(Self {
                pbuffer,
                texture,
                fbo,
                size: (width, height),
            })
        }
    }
    fn destroy(self, surface: &Surface, gl: &gl::Context) -> Result<(), String> {
        // SAFETY: this worker alone owns these names on the current context.
        unsafe { gl.delete_framebuffer(self.fbo) };
        let display = &surface.display;
        display
            .egl
            .release_tex_image(display.handle, self.pbuffer, egl::BACK_BUFFER)
            .map_err(|e| format!("WebGL release IOSurface: {e}"))?;
        unsafe { gl.delete_texture(self.texture) };
        display
            .egl
            .destroy_surface(display.handle, self.pbuffer)
            .map_err(|e| format!("WebGL destroy IOSurface: {e}"))
    }
}

/// Reuse one EGL texture/FBO per slot. Replacements release the old instance;
/// teardown of the worker context and display releases the remaining objects.
pub(crate) struct Exporter {
    inbox: ipc::Inbox,
    targets: [Option<Target>; SLOTS],
    config: egl::Config,
    blit: Blit,
}
impl Exporter {
    pub(crate) fn new(surface: &Surface) -> Result<Self, String> {
        let inbox = ipc::Inbox::connect()?;
        let display = &surface.display;
        // A single-sampled destination is required even on an MSAA context.
        #[rustfmt::skip]
        let attrs = [
            egl::SURFACE_TYPE, egl::PBUFFER_BIT, egl::SAMPLES, 0,
            egl::RED_SIZE, 8, egl::GREEN_SIZE, 8, egl::BLUE_SIZE, 8, egl::ALPHA_SIZE, 8, egl::NONE,
        ];
        let config = display
            .egl
            .choose_first_config(display.handle, &attrs)
            .map_err(|e| format!("WebGL IOSurface config: {e}"))?
            .filter(|&c| {
                display
                    .egl
                    .get_config_attrib(display.handle, c, egl::SAMPLES)
                    == Ok(0)
            })
            .ok_or("missing single-sampled IOSurface config")?;
        let proc = surface.proc(if surface.webgl1 {
            "glBlitFramebufferANGLE"
        } else {
            "glBlitFramebuffer"
        });
        if proc.is_null() {
            return Err("WebGL framebuffer blit unavailable".into());
        }
        // SAFETY: both ANGLE entry points use this exact GLES signature.
        let blit = unsafe { std::mem::transmute::<*const std::ffi::c_void, Blit>(proc) };
        Ok(Self {
            inbox,
            targets: Default::default(),
            config,
            blit,
        })
    }
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn present(
        &mut self,
        _socket: &mut Socket,
        surface: &Surface,
        d: &mut Dispatch,
        w: u32,
        h: u32,
        preserve: bool,
        token: u8,
    ) -> Result<(), String> {
        let slot = self
            .targets
            .get_mut((token & !NEW) as usize)
            .ok_or("bad WebGL slot")?;
        d.present_gpu(w, h, preserve, |gl| {
            if token & NEW != 0 {
                let port = self.inbox.receive()?;
                let image = IOSurfaceRef::lookup_from_mach_port(port.0)
                    .ok_or("WebGL IOSurface lookup failed")?;
                if image.width() != w as usize
                    || image.height() != h as usize
                    || image.bytes_per_element() != 4
                    || image.pixel_format() != FORMAT
                {
                    return Err("WebGL IOSurface layout mismatch".into());
                }
                if let Some(old) = slot.take() {
                    old.destroy(surface, gl)?;
                }
                *slot = Some(Target::new(surface, self.config, gl, &image, w, h)?);
            }
            let target = slot
                .as_ref()
                .filter(|t| t.size == (w, h))
                .ok_or("stale WebGL slot")?;
            // SAFETY: full-size resolve from the default read buffer into our
            // private, complete single-sampled target. No GL pack/unpack state
            // participates. Identical rectangles are required for MSAA; the
            // consumer flips Y and applies the canvas alpha contract on GPU.
            unsafe {
                gl.bind_framebuffer(gl::DRAW_FRAMEBUFFER, Some(target.fbo));
                (self.blit)(
                    0,
                    0,
                    w as i32,
                    h as i32,
                    0,
                    0,
                    w as i32,
                    h as i32,
                    gl::COLOR_BUFFER_BIT,
                    gl::NEAREST,
                );
                // ANGLE and Rune submit on different queues. Do not publish an
                // IOSurface until its writes have retired on the producer GPU.
                gl.finish();
            }
            Ok(())
        })
    }
}
