//! Desktop facts the host reads from the OS: system font, input idle time, macOS privacy state and audio output,
//! Windows DPAPI, registry, work area and CPU features, and process image paths.

use crate::error::{NodeError, Result};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Camera,
    Microphone,
    Screen,
    Accessibility,
}

impl MediaKind {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "camera" => Self::Camera,
            "microphone" => Self::Microphone,
            "screen" => Self::Screen,
            "accessibility" => Self::Accessibility,
            _ => return None,
        })
    }
}

/// Primary monitor work area and screen size in physical pixels, and the system DPI (per-monitor-v2 aware on Windows).
pub struct WorkArea {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub dpi: u32,
    pub screen_width: i32,
    pub screen_height: i32,
}

pub struct AudioOutput {
    pub name: String,
    pub uid: String,
}

/// The first of `candidates` that fontconfig binds strongly after config substitution (aliases such as Roboto → Liberation Sans count).
pub fn system_font_family(candidates: &[String]) -> Option<String> {
    imp::system_font_family(candidates)
}

pub fn system_idle_seconds() -> f64 {
    imp::system_idle_seconds()
}

pub fn media_access(kind: MediaKind) -> &'static str {
    imp::media_access(kind)
}

pub fn request_media_access(kind: MediaKind) -> bool {
    media_access(kind) == "granted"
}

pub fn default_audio_output() -> Option<AudioOutput> {
    imp::default_audio_output()
}

pub fn protect_data(data: &[u8], entropy: Option<&[u8]>) -> Result<Vec<u8>> {
    imp::dpapi(data, entropy, true)
}

pub fn unprotect_data(data: &[u8], entropy: Option<&[u8]>) -> Result<Vec<u8>> {
    imp::dpapi(data, entropy, false)
}

pub fn registry_string(hive: &str, key: &str, value: &str) -> Result<Option<String>> {
    imp::registry_string(hive, key, value)
}

pub fn work_area() -> WorkArea {
    imp::work_area()
}

pub fn is_processor_feature_present(feature: u32) -> bool {
    imp::is_processor_feature_present(feature)
}

pub fn process_image_path(pid: u32) -> Option<String> {
    imp::process_image_path(pid)
}

/// Windows: whether this process could create the first instance of the named pipe `name` (nobody else owns it); the probe pipe is closed again.
pub fn first_pipe_instance(name: &str) -> Result<bool> {
    imp::first_pipe_instance(name)
}

#[cfg(unix)]
fn not_windows(syscall: &str) -> NodeError {
    NodeError::sys("ENOTSUP", syscall, None, None)
}

#[cfg(target_os = "linux")]
mod imp {
    use super::*;
    use std::ffi::{CStr, CString, c_char, c_int, c_ulong, c_void};
    use std::sync::OnceLock;

    struct Lib(*mut c_void);
    unsafe impl Send for Lib {}
    unsafe impl Sync for Lib {}

    fn open(names: &[&CStr]) -> Option<Lib> {
        names.iter().find_map(|n| {
            // SAFETY: dlopen with a NUL-terminated name; a null result means the library is absent.
            let h = unsafe { libc::dlopen(n.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
            (!h.is_null()).then_some(Lib(h))
        })
    }

    fn sym<T: Copy>(lib: &Lib, name: &CStr) -> Option<T> {
        // SAFETY: the symbol is looked up in a library kept open for the process; callers name its C signature as T.
        let p = unsafe { libc::dlsym(lib.0, name.as_ptr()) };
        (!p.is_null()).then(|| unsafe { std::mem::transmute_copy::<*mut c_void, T>(&p) })
    }

    #[repr(C)]
    struct FcValue {
        ty: c_int,
        u: *const c_char,
    }

    struct Fc {
        name_parse: unsafe extern "C" fn(*const c_char) -> *mut c_void,
        config_substitute: unsafe extern "C" fn(*mut c_void, *mut c_void, c_int) -> c_int,
        default_substitute: unsafe extern "C" fn(*mut c_void),
        font_match: unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_int) -> *mut c_void,
        get_string: unsafe extern "C" fn(*const c_void, *const c_char, c_int, *mut *const c_char) -> c_int,
        get_with_binding: Option<unsafe extern "C" fn(*const c_void, *const c_char, c_int, *mut FcValue, *mut c_int) -> c_int>,
        destroy: unsafe extern "C" fn(*mut c_void),
    }

    fn fc() -> Option<&'static Fc> {
        static FC: OnceLock<Option<Fc>> = OnceLock::new();
        FC.get_or_init(|| {
            let lib = open(&[c"libfontconfig.so.1", c"libfontconfig.so"])?;
            let init: unsafe extern "C" fn() -> c_int = sym(&lib, c"FcInit")?;
            // SAFETY: FcInit takes no arguments and is idempotent.
            if unsafe { init() } == 0 {
                return None;
            }
            Some(Fc {
                name_parse: sym(&lib, c"FcNameParse")?,
                config_substitute: sym(&lib, c"FcConfigSubstitute")?,
                default_substitute: sym(&lib, c"FcDefaultSubstitute")?,
                font_match: sym(&lib, c"FcFontMatch")?,
                get_string: sym(&lib, c"FcPatternGetString")?,
                get_with_binding: sym(&lib, c"FcPatternGetWithBinding"),
                destroy: sym(&lib, c"FcPatternDestroy")?,
            })
        })
        .as_ref()
    }

    const FC_MATCH_PATTERN: c_int = 0;
    const FC_TYPE_STRING: c_int = 3;
    const FC_BINDING_STRONG: c_int = 1;

    fn resolve(fc: &Fc, family: &str) -> Option<String> {
        let name = CString::new(family.replace(['-', ':', ','], " ")).ok()?;
        // SAFETY: fontconfig owns the patterns it returns until FcPatternDestroy; strings read from a pattern are copied before it is destroyed.
        unsafe {
            let pat = (fc.name_parse)(name.as_ptr());
            if pat.is_null() {
                return None;
            }
            (fc.config_substitute)(std::ptr::null_mut(), pat, FC_MATCH_PATTERN);
            let mut strong = Vec::new();
            if let Some(get) = fc.get_with_binding {
                let mut id = 0;
                loop {
                    let mut v = FcValue { ty: 0, u: std::ptr::null() };
                    let mut binding = 0;
                    if get(pat, c"family".as_ptr(), id, &mut v, &mut binding) != 0 {
                        break;
                    }
                    if v.ty == FC_TYPE_STRING && binding == FC_BINDING_STRONG && !v.u.is_null() {
                        strong.push(CStr::from_ptr(v.u).to_string_lossy().into_owned());
                    }
                    id += 1;
                }
            } else {
                strong.push(family.to_owned());
            }
            (fc.default_substitute)(pat);
            let mut result = 0;
            let matched = (fc.font_match)(std::ptr::null_mut(), pat, &mut result);
            (fc.destroy)(pat);
            if matched.is_null() {
                return None;
            }
            let mut s: *const c_char = std::ptr::null();
            let family = if (fc.get_string)(matched, c"family".as_ptr(), 0, &mut s) == 0 && !s.is_null() { Some(CStr::from_ptr(s).to_string_lossy().into_owned()) } else { None };
            (fc.destroy)(matched);
            family.filter(|f| strong.iter().any(|s| s.eq_ignore_ascii_case(f)))
        }
    }

    pub fn system_font_family(candidates: &[String]) -> Option<String> {
        let fc = fc()?;
        candidates.iter().find_map(|c| resolve(fc, c))
    }

    #[repr(C)]
    struct XssInfo {
        window: c_ulong,
        state: c_int,
        kind: c_int,
        til_or_since: c_ulong,
        idle: c_ulong,
        event_mask: c_ulong,
    }

    struct Xss {
        display: usize,
        root: unsafe extern "C" fn(*mut c_void) -> c_ulong,
        query: unsafe extern "C" fn(*mut c_void, c_ulong, *mut XssInfo) -> c_int,
    }

    fn xss() -> Option<&'static std::sync::Mutex<Xss>> {
        static XSS: OnceLock<Option<std::sync::Mutex<Xss>>> = OnceLock::new();
        XSS.get_or_init(|| {
            std::env::var_os("DISPLAY")?;
            let x11 = open(&[c"libX11.so.6", c"libX11.so"])?;
            let xss = open(&[c"libXss.so.1", c"libXss.so"])?;
            let open_display: unsafe extern "C" fn(*const c_char) -> *mut c_void = sym(&x11, c"XOpenDisplay")?;
            let has_ext: unsafe extern "C" fn(*mut c_void, *mut c_int, *mut c_int) -> c_int = sym(&xss, c"XScreenSaverQueryExtension")?;
            // SAFETY: Xlib calls with a display this module opens and never closes; access is serialised by the mutex.
            let display = unsafe { open_display(std::ptr::null()) };
            if display.is_null() {
                return None;
            }
            let (mut ev, mut er) = (0, 0);
            if unsafe { has_ext(display, &mut ev, &mut er) } == 0 {
                return None;
            }
            Some(std::sync::Mutex::new(Xss { display: display as usize, root: sym(&x11, c"XDefaultRootWindow")?, query: sym(&xss, c"XScreenSaverQueryInfo")? }))
        })
        .as_ref()
    }

    pub fn system_idle_seconds() -> f64 {
        let Some(x) = xss() else { return 0.0 };
        let x = x.lock().unwrap_or_else(|e| e.into_inner());
        let mut info = XssInfo { window: 0, state: 0, kind: 0, til_or_since: 0, idle: 0, event_mask: 0 };
        let display = x.display as *mut c_void;
        // SAFETY: see xss(); the info struct matches XScreenSaverInfo.
        let ok = unsafe { (x.query)(display, (x.root)(display), &mut info) };
        if ok == 0 { 0.0 } else { info.idle as f64 / 1000.0 }
    }

    pub fn media_access(_: MediaKind) -> &'static str {
        "granted"
    }

    pub fn default_audio_output() -> Option<AudioOutput> {
        None
    }

    pub fn dpapi(_: &[u8], _: Option<&[u8]>, protect: bool) -> Result<Vec<u8>> {
        Err(not_windows(if protect { "CryptProtectData" } else { "CryptUnprotectData" }))
    }

    pub fn registry_string(_: &str, _: &str, _: &str) -> Result<Option<String>> {
        Ok(None)
    }

    pub fn work_area() -> WorkArea {
        WorkArea { x: 0, y: 0, width: 0, height: 0, dpi: 96, screen_width: 0, screen_height: 0 }
    }

    pub fn is_processor_feature_present(_: u32) -> bool {
        false
    }

    pub fn first_pipe_instance(_: &str) -> Result<bool> {
        Err(not_windows("CreateNamedPipeW"))
    }

    pub fn process_image_path(pid: u32) -> Option<String> {
        std::fs::read_link(format!("/proc/{pid}/exe")).ok().map(|p| p.to_string_lossy().trim_end_matches(" (deleted)").to_owned())
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use objc2::runtime::AnyClass;
    use objc2::msg_send;
    use objc2_foundation::NSString;
    use std::ffi::c_void;

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event: u32) -> f64;
        fn CGPreflightScreenCaptureAccess() -> bool;
    }
    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }
    #[link(name = "AVFoundation", kind = "framework")]
    unsafe extern "C" {}
    #[repr(C)]
    struct PropertyAddress {
        selector: u32,
        scope: u32,
        element: u32,
    }
    #[link(name = "CoreAudio", kind = "framework")]
    unsafe extern "C" {
        fn AudioObjectGetPropertyData(object: u32, address: *const PropertyAddress, qualifier_size: u32, qualifier: *const c_void, size: *mut u32, data: *mut c_void) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFRelease(cf: *const c_void);
    }

    const COMBINED_SESSION: i32 = 0;
    const ANY_INPUT: u32 = u32::MAX;

    pub fn system_font_family(_: &[String]) -> Option<String> {
        None
    }

    pub fn system_idle_seconds() -> f64 {
        // SAFETY: a pure query of the window server's input clock.
        unsafe { CGEventSourceSecondsSinceLastEventType(COMBINED_SESSION, ANY_INPUT) }
    }

    pub fn media_access(kind: MediaKind) -> &'static str {
        let media = match kind {
            // SAFETY: TCC preflight queries; neither prompts.
            MediaKind::Screen => return if unsafe { CGPreflightScreenCaptureAccess() } { "granted" } else { "denied" },
            MediaKind::Accessibility => return if unsafe { AXIsProcessTrusted() } { "granted" } else { "denied" },
            MediaKind::Camera => "vide",
            MediaKind::Microphone => "soun",
        };
        let Some(device) = AnyClass::get(c"AVCaptureDevice") else { return "unknown" };
        let name = NSString::from_str(media);
        // SAFETY: +[AVCaptureDevice authorizationStatusForMediaType:] takes an AVMediaType (NSString) and returns an NSInteger.
        let status: isize = unsafe { msg_send![device, authorizationStatusForMediaType: &*name] };
        match status {
            0 => "not-determined",
            1 => "restricted",
            2 => "denied",
            3 => "granted",
            _ => "unknown",
        }
    }

    fn fourcc(s: &[u8; 4]) -> u32 {
        u32::from_be_bytes(*s)
    }

    fn device_string(device: u32, selector: &[u8; 4]) -> Option<String> {
        let address = PropertyAddress { selector: fourcc(selector), scope: fourcc(b"glob"), element: 0 };
        let mut cf: *const c_void = std::ptr::null();
        let mut size = std::mem::size_of::<*const c_void>() as u32;
        // SAFETY: the property is a CFStringRef the caller owns (released below); CFString is toll-free bridged to NSString.
        unsafe {
            if AudioObjectGetPropertyData(device, &address, 0, std::ptr::null(), &mut size, (&mut cf as *mut *const c_void).cast()) != 0 || cf.is_null() {
                return None;
            }
            let s = (*(cf as *const NSString)).to_string();
            CFRelease(cf);
            Some(s)
        }
    }

    pub fn default_audio_output() -> Option<AudioOutput> {
        const SYSTEM_OBJECT: u32 = 1;
        let address = PropertyAddress { selector: fourcc(b"dOut"), scope: fourcc(b"glob"), element: 0 };
        let mut device: u32 = 0;
        let mut size = 4u32;
        // SAFETY: kAudioHardwarePropertyDefaultOutputDevice is an AudioObjectID (u32).
        if unsafe { AudioObjectGetPropertyData(SYSTEM_OBJECT, &address, 0, std::ptr::null(), &mut size, (&mut device as *mut u32).cast()) } != 0 || device == 0 {
            return None;
        }
        Some(AudioOutput { name: device_string(device, b"lnam").unwrap_or_default(), uid: device_string(device, b"uid ")? })
    }

    pub fn dpapi(_: &[u8], _: Option<&[u8]>, protect: bool) -> Result<Vec<u8>> {
        Err(not_windows(if protect { "CryptProtectData" } else { "CryptUnprotectData" }))
    }

    pub fn registry_string(_: &str, _: &str, _: &str) -> Result<Option<String>> {
        Ok(None)
    }

    pub fn work_area() -> WorkArea {
        WorkArea { x: 0, y: 0, width: 0, height: 0, dpi: 72, screen_width: 0, screen_height: 0 }
    }

    pub fn is_processor_feature_present(_: u32) -> bool {
        false
    }

    pub fn first_pipe_instance(_: &str) -> Result<bool> {
        Err(not_windows("CreateNamedPipeW"))
    }

    pub fn process_image_path(pid: u32) -> Option<String> {
        let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: proc_pidpath writes at most buf.len() bytes and returns the length written.
        let n = unsafe { libc::proc_pidpath(pid as i32, buf.as_mut_ptr().cast(), buf.len() as u32) };
        (n > 0).then(|| String::from_utf8_lossy(&buf[..n as usize]).into_owned())
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use crate::sys::{from_wide, wide};
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_SUCCESS, LocalFree, RECT};
    use windows_sys::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData};
    use windows_sys::Win32::System::Registry::{HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RegGetValueW};
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::System::Threading::{IsProcessorFeaturePresent, OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW};
    use windows_sys::Win32::UI::HiDpi::{GetDpiForSystem, SetThreadDpiAwarenessContext};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN, SPI_GETWORKAREA, SystemParametersInfoW};

    pub fn system_font_family(_: &[String]) -> Option<String> {
        None
    }

    pub fn system_idle_seconds() -> f64 {
        let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        // SAFETY: GetLastInputInfo fills a LASTINPUTINFO whose cbSize is set.
        if unsafe { GetLastInputInfo(&mut info) } == 0 {
            return 0.0;
        }
        let now = unsafe { GetTickCount() };
        now.wrapping_sub(info.dwTime) as f64 / 1000.0
    }

    pub fn media_access(_: MediaKind) -> &'static str {
        "granted"
    }

    pub fn default_audio_output() -> Option<AudioOutput> {
        None
    }

    fn blob(b: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB { cbData: b.len() as u32, pbData: b.as_ptr() as *mut u8 }
    }

    pub fn dpapi(data: &[u8], entropy: Option<&[u8]>, protect: bool) -> Result<Vec<u8>> {
        let input = blob(data);
        let extra = entropy.map(blob);
        let extra_ptr = extra.as_ref().map_or(std::ptr::null(), |e| e as *const CRYPT_INTEGER_BLOB);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let syscall = if protect { "CryptProtectData" } else { "CryptUnprotectData" };
        // SAFETY: the input blobs borrow live slices; the output buffer is LocalAlloc'd by DPAPI and freed after copying.
        let ok = unsafe {
            if protect {
                CryptProtectData(&input, std::ptr::null(), extra_ptr, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            } else {
                CryptUnprotectData(&input, std::ptr::null_mut(), extra_ptr, std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            }
        };
        if ok == 0 {
            return Err(NodeError::io(&std::io::Error::last_os_error(), syscall, None, None));
        }
        let bytes = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize) }.to_vec();
        unsafe { LocalFree(out.pbData.cast()) };
        Ok(bytes)
    }

    fn hive(name: &str) -> Option<HKEY> {
        match name {
            "HKCU" => Some(HKEY_CURRENT_USER),
            "HKLM" => Some(HKEY_LOCAL_MACHINE),
            _ => None,
        }
    }

    pub fn registry_string(hive_name: &str, key: &str, value: &str) -> Result<Option<String>> {
        let Some(root) = hive(hive_name) else { return Err(NodeError::type_error("ERR_INVALID_ARG_VALUE", format!("unknown registry hive {hive_name}"))) };
        let (k, v) = (wide(key), wide(value));
        let mut buf: Vec<u16> = vec![0; 256];
        loop {
            let mut size = (buf.len() * 2) as u32;
            // SAFETY: RegGetValueW writes at most `size` bytes into buf and reports the size it needs on ERROR_MORE_DATA.
            let rc = unsafe { RegGetValueW(root, k.as_ptr(), v.as_ptr(), RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size) };
            match rc {
                ERROR_SUCCESS => return Ok(Some(from_wide(&buf[..(size as usize / 2)]))),
                ERROR_MORE_DATA => buf.resize(size as usize / 2 + 1, 0),
                ERROR_FILE_NOT_FOUND => return Ok(None),
                code => return Err(NodeError::io(&std::io::Error::from_raw_os_error(code as i32), "RegGetValueW", None, None)),
            }
        }
    }

    pub fn registry_dword(hive_name: &str, key: &str, value: &str) -> Option<u32> {
        let root = hive(hive_name)?;
        let (k, v) = (wide(key), wide(value));
        let mut out: u32 = 0;
        let mut size = 4u32;
        // SAFETY: a REG_DWORD read into a u32.
        let rc = unsafe { RegGetValueW(root, k.as_ptr(), v.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut out as *mut u32).cast(), &mut size) };
        (rc == ERROR_SUCCESS).then_some(out)
    }

    pub fn work_area() -> WorkArea {
        const PER_MONITOR_AWARE_V2: isize = -4;
        let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        // SAFETY: the thread's DPI awareness is switched for these reads (physical pixels, as engine/src/windows.rs uses) and restored.
        unsafe {
            let previous = SetThreadDpiAwarenessContext(PER_MONITOR_AWARE_V2 as _);
            SystemParametersInfoW(SPI_GETWORKAREA, 0, (&mut r as *mut RECT).cast(), 0);
            let dpi = GetDpiForSystem();
            let (screen_width, screen_height) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
            if !previous.is_null() {
                SetThreadDpiAwarenessContext(previous);
            }
            WorkArea { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, dpi, screen_width, screen_height }
        }
    }

    pub fn first_pipe_instance(name: &str) -> Result<bool> {
        use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
        use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX};
        use windows_sys::Win32::System::Pipes::CreateNamedPipeW;
        let wide_name = wide(name);
        // SAFETY: a probe pipe instance, closed at once; failure means another process owns the name.
        unsafe {
            let h = CreateNamedPipeW(wide_name.as_ptr(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE, 0, 1, 0, 0, 0, std::ptr::null());
            if h == INVALID_HANDLE_VALUE || h.is_null() {
                return Ok(false);
            }
            CloseHandle(h);
        }
        Ok(true)
    }

    pub fn is_processor_feature_present(feature: u32) -> bool {
        // SAFETY: a pure query.
        unsafe { IsProcessorFeaturePresent(feature) != 0 }
    }

    pub fn process_image_path(pid: u32) -> Option<String> {
        // SAFETY: the handle is closed before returning; the buffer length is passed in and updated to the written length.
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return None;
            }
            let mut buf = vec![0u16; 32768];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len);
            CloseHandle(h);
            (ok != 0).then(|| from_wide(&buf[..len as usize]))
        }
    }
}

#[cfg(windows)]
pub(crate) use imp::registry_dword;