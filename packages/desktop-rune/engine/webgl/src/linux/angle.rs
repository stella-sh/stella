//! Pinned ANGLE ES2/3 pbuffers over the same hardware Vulkan device as Rune.
use khronos_egl as egl;
use std::os::{
    fd::{AsRawFd, FromRawFd},
    unix::fs::PermissionsExt,
};
use std::{ffi::c_void, ptr};
use std::{
    fs::{File, Permissions},
    io::{self, Write},
};

// Keep the notices in the single-file distribution along with the libraries.
#[used]
static NOTICES: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/LICENSES.chromium.html.gz"));

// This ANGLE build opens its own Vulkan loader and GLES implementation relative
// to libEGL. Give the loader those names only during bootstrap. All three files
// are sealed RAM-backed objects, not user-writable library cache entries.
struct Libraries {
    dir: tempfile::TempDir,
    files: Vec<File>,
}
impl Libraries {
    fn open() -> io::Result<Self> {
        let dir = tempfile::Builder::new()
            .permissions(Permissions::from_mode(0o700))
            .tempdir_in("/tmp")?;
        let mut libs = Self {
            dir,
            files: Vec::new(),
        };
        for (name, bytes) in [
            (
                "libEGL.so",
                include_bytes!(concat!(env!("OUT_DIR"), "/libEGL.so")).as_slice(),
            ),
            (
                "libGLESv2.so",
                include_bytes!(concat!(env!("OUT_DIR"), "/libGLESv2.so")).as_slice(),
            ),
            (
                "libvulkan.so.1",
                include_bytes!(concat!(env!("OUT_DIR"), "/libvulkan.so.1")).as_slice(),
            ),
        ] {
            // SAFETY: valid name and flags. The file and its private link stay
            // alive until EGL has loaded its siblings and initialized Vulkan.
            let fd = unsafe {
                libc::memfd_create(
                    c"stella-angle".as_ptr(),
                    libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING,
                )
            };
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            let mut file = unsafe { File::from_raw_fd(fd) };
            file.write_all(bytes)?;
            let seals =
                libc::F_SEAL_WRITE | libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_SEAL;
            if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_ADD_SEALS, seals) } != 0 {
                return Err(io::Error::last_os_error());
            }
            std::os::unix::fs::symlink(format!("/proc/self/fd/{fd}"), libs.dir.path().join(name))?;
            libs.files.push(file);
        }
        Ok(libs)
    }
} // EGL/eglext_angle.h. The core EGL 1.5 constants come from khronos-egl.
const PLATFORM_ANGLE: egl::Enum = 0x3202;
const PLATFORM_TYPE: egl::Attrib = 0x3203;
const VULKAN: egl::Attrib = 0x3450;
const NATIVE_PLATFORM: egl::Attrib = 0x348f;
const SIMPLE: egl::Attrib = 0x34a4;
const DEVICE_UUID: egl::Attrib = 0x34f0;
const DRIVER_UUID: egl::Attrib = 0x34f1;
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

pub struct Surface {
    pub webgl1: bool,
    display: Display,
    config: egl::Config,
    context: egl::Context,
    buffer: Option<egl::Surface>,
}

impl Surface {
    #[allow(clippy::too_many_arguments)] // common desktop context contract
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
        let libraries = Libraries::open().map_err(crate::io_error)?;
        let file = libraries.dir.path().join("libEGL.so");
        let gpu = crate::mailbox::gpu_id();
        // SAFETY: fetch.mjs pins all three members. No X11 or Wayland
        // connection is used. The UUID values are live through eglInitialize.
        let api =
            unsafe { egl::DynamicInstance::<egl::EGL1_5>::load_required_from_filename(&file) }
                .map_err(|e| format!("loading {}: {e}", file.display()))?;
        let handle = unsafe {
            api.get_platform_display(
                PLATFORM_ANGLE,
                egl::DEFAULT_DISPLAY,
                &[
                    PLATFORM_TYPE,
                    VULKAN,
                    NATIVE_PLATFORM,
                    SIMPLE,
                    DEVICE_UUID,
                    gpu.as_ptr() as usize,
                    DRIVER_UUID,
                    gpu[16..].as_ptr() as usize,
                    egl::ATTRIB_NONE,
                ],
            )
        }
        .map_err(|e| format!("ANGLE Vulkan display: {e}"))?;
        api.initialize(handle)
            .map_err(|e| format!("initializing ANGLE Vulkan: {e}"))?;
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
            egl::RENDERABLE_TYPE, if webgl1 {egl::OPENGL_ES2_BIT} else {egl::OPENGL_ES3_BIT},
            egl::RED_SIZE, 8, egl::GREEN_SIZE, 8, egl::BLUE_SIZE, 8, egl::ALPHA_SIZE, 8,
            egl::DEPTH_SIZE, depth_bits, egl::STENCIL_SIZE, stencil_bits,
            egl::SAMPLES, samples, egl::NONE,
        ];
        let config = api
            .choose_first_config(handle, &config_attrs)
            .map_err(|e| format!("choosing WebGL buffer: {e}"))?
            .ok_or("no matching Vulkan pbuffer configuration")?;
        // eglChooseConfig treats sizes as lower bounds, including zero.
        for (key, bits) in [
            (egl::DEPTH_SIZE, depth_bits),
            (egl::STENCIL_SIZE, stencil_bits),
            (egl::SAMPLES, samples),
        ] {
            if api.get_config_attrib(handle, config, key) != Ok(bits) {
                return Err(
                    "Vulkan pbuffer does not match requested depth, stencil or MSAA".into(),
                );
            }
        }
        #[rustfmt::skip]
        let context_attrs = [
            egl::CONTEXT_MAJOR_VERSION, if webgl1 {2} else {3}, egl::CONTEXT_MINOR_VERSION, 0,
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
            webgl1,
            display,
            config,
            context,
            buffer: None,
        };
        result.resize(width, height)?;
        Ok(result)
    }

    // EGL_ANGLE_platform_angle_vulkan_device_uuid permits a fallback. Check
    // ANGLE's actual Vulkan device before accepting any opaque allocations.
    #[cfg(feature = "desktop")]
    pub(crate) fn verify_gpu(&self) -> Result<(), String> {
        use ash::vk::{self, Handle};
        type Query = unsafe extern "system" fn(*mut c_void, i32, *mut usize) -> u32;
        let display = self.proc("eglQueryDisplayAttribEXT");
        let device = self.proc("eglQueryDeviceAttribEXT");
        if display.is_null() || device.is_null() {
            return Err("ANGLE device query unavailable".into());
        }
        // SAFETY: EGL_EXT_device_query and EGL_ANGLE_device_vulkan supply
        // handles for the current display. Its own loader is used throughout.
        unsafe {
            let display: Query = std::mem::transmute(display);
            let device: Query = std::mem::transmute(device);
            let mut dev = 0;
            if display(self.display.handle.as_ptr(), 0x322c, &mut dev) == 0 || dev == 0 {
                return Err("ANGLE Vulkan display unavailable".into());
            }
            let query = |key| -> Result<usize, String> {
                let mut value = 0;
                if device(dev as *mut c_void, key, &mut value) == 0 || value == 0 {
                    return Err("ANGLE Vulkan attribute unavailable".into());
                }
                Ok(value)
            };
            let instance = vk::Instance::from_raw(query(0x34a9)? as u64);
            let physical = vk::PhysicalDevice::from_raw(query(0x34ab)? as u64);
            let get: vk::PFN_vkGetInstanceProcAddr = std::mem::transmute(query(0x34d1)?);
            let props = get(instance, c"vkGetPhysicalDeviceProperties2".as_ptr())
                .ok_or("Vulkan 1.1 required")?;
            let props: vk::PFN_vkGetPhysicalDeviceProperties2 = std::mem::transmute(props);
            let mut ids = vk::PhysicalDeviceIDProperties::default();
            let mut info = vk::PhysicalDeviceProperties2::default().push_next(&mut ids);
            props(physical, &mut info);
            let gpu = crate::mailbox::gpu_id();
            if ids.device_uuid != gpu[..16] || ids.driver_uuid != gpu[16..] {
                return Err("ANGLE and Rune must use the same Vulkan driver and device".into());
            }
        }
        Ok(())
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
        // ANGLE Vulkan's advertised MAX_PBUFFER_WIDTH/HEIGHT.
        if !(1..=4096).contains(&width) || !(1..=4096).contains(&height) {
            return Err(format!(
                "invalid Vulkan drawing buffer size {width}x{height}"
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
            .map_err(|e| format!("allocating {width}x{height} Vulkan pbuffer: {e}"))?;
        if let Err(e) = api.make_current(d, Some(buffer), Some(buffer), Some(self.context)) {
            let _ = api.destroy_surface(d, buffer);
            return Err(format!("binding ANGLE WebGL context: {e}"));
        }
        if let Some(old) = self.buffer.replace(buffer) {
            let _ = api.destroy_surface(d, old);
        }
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
