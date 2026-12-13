//! One thread-affine, offscreen GLES 2/3 context per WebGL worker. No GL driver
//! discovery, library search via cwd, or fallback to a less restricted context.
use khronos_egl as egl;
use std::{ffi::c_void, ptr};

// EGL/eglext_angle.h. The core EGL 1.5 constants come from khronos-egl.
const PLATFORM_ANGLE: egl::Enum = 0x3202;
const PLATFORM_TYPE: egl::Attrib = 0x3203;
const METAL: egl::Attrib = 0x3489;
const WEBGL_COMPATIBILITY: i32 = 0x33ac;
const HARDENED: i32 = 0x34f8;
const ROBUST_RESOURCE_INITIALIZATION: i32 = 0x3453;
const CLIENT_ARRAYS_ENABLED: i32 = 0x3452;
const BIND_GENERATES_RESOURCE: i32 = 0x33ad;
const EXTENSIONS_ENABLED: i32 = 0x345f;
const BACKWARDS_COMPATIBLE: i32 = 0x3483;

/// A relative link to the app's signed Frameworks directory in a bundle,
/// a local directory populated by angle/fetch.mjs during development.
pub(crate) fn library_dir() -> Option<std::path::PathBuf> {
    Some(std::env::current_exe().ok()?.parent()?.join("angle"))
}

pub(crate) struct Display {
    pub(crate) egl: egl::DynamicInstance,
    pub(crate) handle: egl::Display,
}

impl Drop for Display {
    fn drop(&mut self) {
        let _ = self.egl.terminate(self.handle);
        let _ = self.egl.release_thread();
    }
}

pub struct Surface {
    pub(crate) display: Display,
    #[cfg(feature = "desktop")]
    pub(crate) webgl1: bool,
    config: egl::Config,
    context: egl::Context,
    buffer: Option<egl::Surface>,
}

impl Surface {
    // Metal pbuffers are always RGBA8. The dispatch layer handles opaque alpha
    // on framebuffer zero; the display compositor handles premultiplication.
    pub fn new(
        width: u32,
        height: u32,
        _alpha: bool,
        depth: bool,
        stencil: bool,
        antialias: bool,
        _premultiplied: bool,
        webgl1: bool,
    ) -> Result<Self, String> {
        let file = library_dir()
            .ok_or("WebGL worker has no directory")?
            .join("libEGL.dylib");
        // SAFETY: fetch.mjs pins the ABI and both members of the ANGLE pair;
        // packaged builds sign these together with the worker. Metal accepts
        // EGL_DEFAULT_DISPLAY, and only this worker owns the display.
        let api =
            unsafe { egl::DynamicInstance::<egl::EGL1_5>::load_required_from_filename(&file) }
                .map_err(|e| format!("loading {}: {e}", file.display()))?;
        let handle = unsafe {
            api.get_platform_display(
                PLATFORM_ANGLE,
                egl::DEFAULT_DISPLAY,
                &[PLATFORM_TYPE, METAL, egl::ATTRIB_NONE],
            )
        }
        .map_err(|e| format!("ANGLE Metal display: {e}"))?;
        api.initialize(handle)
            .map_err(|e| format!("initializing ANGLE Metal: {e}"))?;
        let display = Display { egl: api, handle };
        let api = &display.egl;
        api.bind_api(egl::OPENGL_ES_API)
            .map_err(|e| format!("binding GLES: {e}"))?;

        let samples = if antialias { 4 } else { 0 };
        let depth_bits = if depth { 24 } else { 0 };
        let stencil_bits = if stencil { 8 } else { 0 };
        #[rustfmt::skip]
        let config_attrs = [
            egl::SURFACE_TYPE, egl::PBUFFER_BIT,
            egl::RENDERABLE_TYPE, egl::OPENGL_ES2_BIT | egl::OPENGL_ES3_BIT,
            egl::RED_SIZE, 8, egl::GREEN_SIZE, 8, egl::BLUE_SIZE, 8, egl::ALPHA_SIZE, 8,
            egl::DEPTH_SIZE, depth_bits, egl::STENCIL_SIZE, stencil_bits,
            egl::SAMPLES, samples, egl::NONE,
        ];
        let config = api
            .choose_first_config(handle, &config_attrs)
            .map_err(|e| format!("choosing WebGL buffer: {e}"))?
            .ok_or("no matching Metal pbuffer configuration")?;
        // eglChooseConfig treats sizes as lower bounds, including zero.
        for (key, bits) in [
            (egl::DEPTH_SIZE, depth_bits),
            (egl::STENCIL_SIZE, stencil_bits),
            (egl::SAMPLES, samples),
        ] {
            if api.get_config_attrib(handle, config, key) != Ok(bits) {
                return Err("Metal pbuffer does not match requested depth, stencil or MSAA".into());
            }
        }
        #[rustfmt::skip]
        let context_attrs = [
            egl::CONTEXT_MAJOR_VERSION, if webgl1 { 2 } else { 3 }, egl::CONTEXT_MINOR_VERSION, 0,
            BACKWARDS_COMPATIBLE, 0,
            WEBGL_COMPATIBILITY, 1, HARDENED, 1,
            egl::CONTEXT_OPENGL_ROBUST_ACCESS, 1,
            egl::CONTEXT_OPENGL_RESET_NOTIFICATION_STRATEGY, egl::LOSE_CONTEXT_ON_RESET,
            ROBUST_RESOURCE_INITIALIZATION, 1,
            CLIENT_ARRAYS_ENABLED, 0, BIND_GENERATES_RESOURCE, 0, EXTENSIONS_ENABLED, 0,
            egl::NONE,
        ];
        let context = api
            .create_context(handle, config, None, &context_attrs)
            .map_err(|e| format!("creating ANGLE WebGL context: {e}"))?;
        let mut result = Self {
            display,
            config,
            context,
            buffer: None,
            #[cfg(feature = "desktop")]
            webgl1,
        };
        result.resize(width, height)?;
        Ok(result)
    }

    pub fn proc(&self, name: &str) -> *const c_void {
        self.display
            .egl
            .get_proc_address(name)
            .map_or(ptr::null(), |f| f as *const c_void)
    }

    /// Replace framebuffer zero, not the context. Keep the old buffer usable
    /// if allocation fails, and preserve WebGL state (including the viewport).
    pub fn resize(&mut self, width: u32, height: u32) -> Result<(), String> {
        // ANGLE Metal's advertised MAX_PBUFFER_WIDTH/HEIGHT.
        if !(1..=4096).contains(&width) || !(1..=4096).contains(&height) {
            return Err(format!(
                "invalid Metal drawing buffer size {width}x{height}"
            ));
        }
        let api = &self.display.egl;
        let d = self.display.handle;
        #[rustfmt::skip]
        let attrs = [
            egl::WIDTH, width as i32, egl::HEIGHT, height as i32,
            ROBUST_RESOURCE_INITIALIZATION, 1, egl::NONE,
        ];
        let buffer = api
            .create_pbuffer_surface(d, self.config, &attrs)
            .map_err(|e| format!("allocating {width}x{height} Metal pbuffer: {e}"))?;
        if let Err(e) = api.make_current(d, Some(buffer), Some(buffer), Some(self.context)) {
            let _ = api.destroy_surface(d, buffer);
            return Err(format!("binding ANGLE WebGL context: {e}"));
        }
        if let Some(old) = self.buffer.replace(buffer) {
            let _ = api.destroy_surface(d, old);
        }
        // ANGLE Metal allocates pbuffer attachments lazily. A first-touch
        // glClear crashes in the pinned build before those attachments exist.
        // Swap the still-empty offscreen buffer once to materialize them. No
        // pixel transfer or changes to the caller's GLES bindings/pack state.
        api.swap_buffers(d, buffer)
            .map_err(|e| format!("initializing Metal pbuffer: {e}"))
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        let api = &self.display.egl;
        let d = self.display.handle;
        let _ = api.make_current(d, None, None, None);
        if let Some(buffer) = self.buffer.take() {
            let _ = api.destroy_surface(d, buffer);
        }
        let _ = api.destroy_context(d, self.context);
    }
}
