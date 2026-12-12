//! One thread-affine, offscreen GLES context per WebGL worker. No GL driver
//! discovery, library search via cwd, or fallback to a less restricted context.
use khronos_egl as egl;
use std::{ffi::c_void, ptr};
use windows::Win32::Graphics::{
    Direct3D11::*,
    Dxgi::{Common::*, DXGI_ADAPTER_FLAG_SOFTWARE, IDXGIAdapter1, IDXGIDevice},
};
use windows::core::Interface;

// EGL/eglext_angle.h. The core EGL 1.5 constants come from khronos-egl.
const PLATFORM_ANGLE: egl::Enum = 0x3202;
const PLATFORM_TYPE: egl::Attrib = 0x3203;
const D3D11: egl::Attrib = 0x3208;
const WEBGL_COMPATIBILITY: i32 = 0x33ac;
const HARDENED: i32 = 0x34f8;
const ROBUST_RESOURCE_INITIALIZATION: i32 = 0x3453;
const CLIENT_ARRAYS_ENABLED: i32 = 0x3452;
const BIND_GENERATES_RESOURCE: i32 = 0x33ad;
const EXTENSIONS_ENABLED: i32 = 0x345f;
const BACKWARDS_COMPATIBLE: i32 = 0x3483;

struct Display {
    egl: egl::DynamicInstance,
    handle: egl::Display,
}

impl Drop for Display {
    fn drop(&mut self) {
        let _ = self.egl.terminate(self.handle);
        let _ = self.egl.release_thread();
    }
}

// EGL_EXT_device_query and EGL_ANGLE_device_d3d. The queried pointer is
// borrowed, not a COM reference transferred across the worker boundary.
fn graphics_device(display: &Display) -> Result<ID3D11Device, String> {
    const EGL_DEVICE_EXT: i32 = 0x322C;
    const EGL_D3D11_DEVICE_ANGLE: i32 = 0x33A1;
    type Query = unsafe extern "system" fn(*mut c_void, i32, *mut isize) -> u32;
    let query = |name: &str, object, attribute| -> Result<*mut c_void, String> {
        let entry = display
            .egl
            .get_proc_address(name)
            .ok_or_else(|| format!("missing {name}"))?;
        let mut value = 0;
        // SAFETY: ANGLE exports both functions with this EGLAttrib* ABI;
        // object is the live display or its own EGLDevice, respectively.
        unsafe {
            let call: Query = std::mem::transmute(entry);
            if call(object, attribute, &mut value) == 0 || value == 0 {
                return Err(format!("{name} failed"));
            }
        }
        Ok(value as *mut c_void)
    };
    let device = query(
        "eglQueryDisplayAttribEXT",
        display.handle.as_ptr(),
        EGL_DEVICE_EXT,
    )?;
    let ptr = query("eglQueryDeviceAttribEXT", device, EGL_D3D11_DEVICE_ANGLE)?;
    // SAFETY: the extension specifies a borrowed ID3D11Device. Hold our own
    // reference, verify hardware and the exact adapter of the host window.
    unsafe {
        let device = ID3D11Device::from_raw_borrowed(&ptr)
            .ok_or("missing D3D device")?
            .clone();
        let info = (|| -> windows::core::Result<_> {
            device
                .cast::<IDXGIDevice>()?
                .GetAdapter()?
                .cast::<IDXGIAdapter1>()?
                .GetDesc1()
        })()
        .map_err(|e| format!("ANGLE adapter: {e}"))?;
        let luid = (info.AdapterLuid.HighPart as u64) << 32 | info.AdapterLuid.LowPart as u64;
        if info.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0
            || crate::windows::ADAPTER
                .get()
                .is_some_and(|&l| l != 0 && l != luid)
        {
            return Err("ANGLE requires the window's hardware adapter".into());
        }
        Ok(device)
    }
}

pub struct Surface {
    pub(crate) device: ID3D11Device,
    pub(crate) samples: u32,
    pub(crate) color: Option<ID3D11Texture2D>,
    display: Display,
    config: egl::Config,
    context: egl::Context,
    buffer: Option<egl::Surface>,
}

impl Surface {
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
        let file = std::env::current_exe()
            .map_err(crate::io_error)?
            .with_file_name("angle")
            .join("libEGL.dll");
        // SAFETY: fixed ABI and staged absolute path; the AppContainer has
        // only its private ANGLE directory and System32 in the DLL search.
        let api =
            unsafe { egl::DynamicInstance::<egl::EGL1_5>::load_required_from_filename(&file) }
                .map_err(|e| format!("loading {}: {e}", file.display()))?;
        let mut platform = vec![
            PLATFORM_TYPE,
            D3D11,
            0x3209, /* DEVICE_TYPE */
            0x320A, /* HARDWARE */
        ];
        let luid = *crate::windows::ADAPTER.get().ok_or("no ANGLE adapter")?;
        if luid != 0 {
            platform.extend([
                0x34A0,
                (luid >> 32) as i32 as usize,
                0x34A1,
                luid as i32 as usize,
            ]);
        }
        platform.push(egl::ATTRIB_NONE);
        let handle =
            unsafe { api.get_platform_display(PLATFORM_ANGLE, egl::DEFAULT_DISPLAY, &platform) }
                .map_err(|e| format!("ANGLE D3D11 display: {e}"))?;
        api.initialize(handle)
            .map_err(|e| format!("initializing ANGLE D3D11: {e}"))?;
        let display = Display { egl: api, handle };
        let device = graphics_device(&display)?;
        let api = &display.egl;
        api.bind_api(egl::OPENGL_ES_API)
            .map_err(|e| format!("binding GLES: {e}"))?;

        let samples = if antialias { 4 } else { 0 };
        let depth_bits = if depth { 24 } else { 0 };
        let stencil_bits = if stencil { 8 } else { 0 };
        #[rustfmt::skip]
        let config_attrs = [
            egl::SURFACE_TYPE, egl::PBUFFER_BIT,
            egl::RENDERABLE_TYPE, if webgl1 { egl::OPENGL_ES2_BIT } else { egl::OPENGL_ES3_BIT },
            egl::RED_SIZE, 8, egl::GREEN_SIZE, 8, egl::BLUE_SIZE, 8, egl::ALPHA_SIZE, 8,
            egl::DEPTH_SIZE, depth_bits, egl::STENCIL_SIZE, stencil_bits,
            egl::SAMPLES, samples, egl::NONE,
        ];
        let config = api
            .choose_first_config(handle, &config_attrs)
            .map_err(|e| format!("choosing WebGL buffer: {e}"))?
            .ok_or("no matching D3D11 pbuffer configuration")?;
        // eglChooseConfig treats sizes as lower bounds, including zero.
        for (key, bits) in [
            (egl::DEPTH_SIZE, depth_bits),
            (egl::STENCIL_SIZE, stencil_bits),
            (egl::SAMPLES, samples),
        ] {
            if api.get_config_attrib(handle, config, key) != Ok(bits) {
                return Err("D3D11 pbuffer does not match requested depth, stencil or MSAA".into());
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
            device,
            samples: samples.max(1) as u32,
            color: None,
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
        if !(1..=4096).contains(&width) || !(1..=4096).contains(&height) {
            return Err(format!(
                "invalid D3D11 drawing buffer size {width}x{height}"
            ));
        }
        let api = &self.display.egl;
        let d = self.display.handle;
        // Bind a worker-private texture as framebuffer zero. No page draws
        // into the exported slot; only the explicit resolve/copy touches it.
        let desc = D3D11_TEXTURE2D_DESC {
            Width: width,
            Height: height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_R8G8B8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: self.samples,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: (D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE).0 as u32,
            ..Default::default()
        };
        let mut texture = None;
        // SAFETY: validated, fixed format and dimensions; the live texture
        // stays owned by the surface and ANGLE holds its own COM reference.
        unsafe { self.device.CreateTexture2D(&desc, None, Some(&mut texture)) }
            .map_err(|e| format!("creating D3D11 drawing buffer: {e}"))?;
        let texture = texture.ok_or("missing D3D11 drawing buffer")?;
        let client = unsafe { egl::ClientBuffer::from_ptr(texture.as_raw()) };
        let buffer = api
            .create_pbuffer_from_client_buffer(
                d,
                0x33A3, /* EGL_D3D_TEXTURE_ANGLE */
                client,
                self.config,
                &[egl::NONE],
            )
            .map_err(|e| format!("binding D3D11 drawing buffer: {e}"))?;
        if let Err(e) = api.make_current(d, Some(buffer), Some(buffer), Some(self.context)) {
            let _ = api.destroy_surface(d, buffer);
            return Err(format!("binding ANGLE WebGL context: {e}"));
        }
        if let Some(old) = self.buffer.replace(buffer) {
            let _ = api.destroy_surface(d, old);
        }
        self.color = Some(texture);
        Ok(())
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
