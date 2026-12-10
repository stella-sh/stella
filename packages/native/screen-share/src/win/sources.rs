//! Screens and windows to share, with small JPEG thumbnails, for Stella's own picker.

use std::ffi::c_void;
use std::path::Path;

use base64::Engine;
use serde_json::{Value, json};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject,
    EnumDisplayMonitors, GetDC, GetMonitorInfoW, HALFTONE, HBITMAP, HDC, HGDIOBJ, HMONITOR, MONITORINFO, MONITORINFOEXW,
    ReleaseDC, SRCCOPY, SelectObject, SetStretchBltMode, StretchBlt,
};
use windows::Win32::Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow};
use windows::Win32::System::Threading::{OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GW_OWNER, GWL_EXSTYLE, GetWindow, GetWindowLongPtrW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, MONITORINFOF_PRIMARY, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};
use windows::core::{BOOL, PWSTR};

const THUMB_WIDTH: i32 = 320;
const PW_RENDERFULLCONTENT: u32 = 2;

struct Monitor {
    handle: usize,
    rect: RECT,
    name: String,
    primary: bool,
}

struct Window {
    hwnd: usize,
    title: String,
    app: String,
    exe: String,
    size: (i32, i32),
    minimized: bool,
}

pub fn list() -> Value {
    let monitors = monitors();
    let windows = windows();
    let (screens, windows) = std::thread::scope(|scope| {
        let screens = scope.spawn(|| {
            monitors
                .iter()
                .enumerate()
                .map(|(index, m)| {
                    let (w, h) = (m.rect.right - m.rect.left, m.rect.bottom - m.rect.top);
                    let label = if monitors.len() == 1 { "Entire screen".to_string() } else { format!("Screen {}{}", index + 1, if m.primary { " (main)" } else { "" }) };
                    json!({"id": format!("screen:{}", m.handle), "name": label, "device": m.name, "w": w, "h": h, "primary": m.primary, "thumb": screen_thumb(&m.rect)})
                })
                .collect::<Vec<_>>()
        });
        let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 8);
        let chunk = windows.len().div_ceil(workers).max(1);
        let handles: Vec<_> = windows
            .chunks(chunk)
            .map(|part| {
                scope.spawn(move || {
                    part.iter()
                        .map(|w| {
                            let thumb = if w.minimized { None } else { window_thumb(w.hwnd, w.size) };
                            json!({"id": format!("window:{}", w.hwnd), "title": w.title, "app": w.app, "exe": w.exe, "w": w.size.0, "h": w.size.1, "minimized": w.minimized, "thumb": thumb})
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        let windows: Vec<Value> = handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect();
        (screens.join().unwrap_or_default(), windows)
    });
    json!({"t": "sources", "screens": screens, "windows": windows})
}

fn monitors() -> Vec<Monitor> {
    unsafe extern "system" fn each(monitor: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
        let found = unsafe { &mut *(data.0 as *mut Vec<Monitor>) };
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        if unsafe { GetMonitorInfoW(monitor, &mut info as *mut MONITORINFOEXW as *mut MONITORINFO) }.as_bool() {
            let name = String::from_utf16_lossy(&info.szDevice[..info.szDevice.iter().position(|c| *c == 0).unwrap_or(info.szDevice.len())]);
            found.push(Monitor {
                handle: monitor.0 as usize,
                rect: info.monitorInfo.rcMonitor,
                name,
                primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
            });
        }
        BOOL(1)
    }
    let mut found: Vec<Monitor> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(each), LPARAM(&mut found as *mut Vec<Monitor> as isize));
    }
    found.sort_by_key(|m| (!m.primary, m.rect.left, m.rect.top));
    found
}

fn windows() -> Vec<Window> {
    unsafe extern "system" fn each(hwnd: HWND, data: LPARAM) -> BOOL {
        let found = unsafe { &mut *(data.0 as *mut Vec<HWND>) };
        found.push(hwnd);
        BOOL(1)
    }
    let mut handles: Vec<HWND> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(each), LPARAM(&mut handles as *mut Vec<HWND> as isize));
    }
    let own = std::process::id();
    handles
        .into_iter()
        .filter_map(|hwnd| unsafe {
            if !IsWindowVisible(hwnd).as_bool() || GetWindow(hwnd, GW_OWNER).is_ok_and(|o| !o.is_invalid()) {
                return None;
            }
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            if style & WS_EX_TOOLWINDOW.0 != 0 || style & WS_EX_NOACTIVATE.0 != 0 {
                return None;
            }
            let mut cloaked = 0u32;
            if DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut c_void, 4).is_ok() && cloaked != 0 {
                return None;
            }
            let length = GetWindowTextLengthW(hwnd);
            if length <= 0 {
                return None;
            }
            let mut title = vec![0u16; length as usize + 1];
            let copied = GetWindowTextW(hwnd, &mut title);
            let title = String::from_utf16_lossy(&title[..copied.max(0) as usize]);
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == own {
                return None;
            }
            let exe = process_image(pid).unwrap_or_default();
            if exe.to_ascii_lowercase().ends_with("\\textinputhost.exe") || exe.to_ascii_lowercase().ends_with("\\applicationframehost.exe") && title.is_empty() {
                return None;
            }
            let mut bounds = RECT::default();
            let _ = DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &mut bounds as *mut RECT as *mut c_void, size_of::<RECT>() as u32);
            let size = (bounds.right - bounds.left, bounds.bottom - bounds.top);
            let minimized = IsIconic(hwnd).as_bool();
            if !minimized && (size.0 < 32 || size.1 < 32) {
                return None;
            }
            let app = Path::new(&exe).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            Some(Window { hwnd: hwnd.0 as usize, title, app, exe, size, minimized })
        })
        .collect()
}

pub fn process_image(pid: u32) -> Option<String> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buffer = vec![0u16; 32768];
        let mut size = buffer.len() as u32;
        let result = QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut size);
        let _ = CloseHandle(process);
        result.ok()?;
        Some(String::from_utf16_lossy(&buffer[..size as usize]))
    }
}

pub fn window_process_image(hwnd: usize) -> Option<String> {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(HWND(hwnd as *mut c_void), Some(&mut pid)) };
    (pid != 0).then(|| process_image(pid)).flatten()
}

/// A top-down 32-bit DIB selected into its own memory DC.
struct Dib {
    dc: HDC,
    bitmap: HBITMAP,
    old: HGDIOBJ,
    bits: *mut u8,
    w: i32,
    h: i32,
}

impl Dib {
    fn new(reference: HDC, w: i32, h: i32) -> Option<Self> {
        unsafe {
            let dc = CreateCompatibleDC(Some(reference));
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits = std::ptr::null_mut();
            let Ok(bitmap) = CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) else {
                let _ = DeleteDC(dc);
                return None;
            };
            let old = SelectObject(dc, bitmap.into());
            Some(Self { dc, bitmap, old, bits: bits as *mut u8, w, h })
        }
    }

    fn jpeg(&self) -> Option<String> {
        let pixels = unsafe { std::slice::from_raw_parts(self.bits, (self.w * self.h * 4) as usize) };
        let mut rgb = Vec::with_capacity((self.w * self.h * 3) as usize);
        for px in pixels.chunks_exact(4) {
            rgb.extend_from_slice(&[px[2], px[1], px[0]]);
        }
        let mut out = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 72)
            .encode(&rgb, self.w as u32, self.h as u32, image::ExtendedColorType::Rgb8)
            .ok()?;
        Some(base64::engine::general_purpose::STANDARD.encode(out))
    }
}

impl Drop for Dib {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.old);
            let _ = DeleteObject(self.bitmap.into());
            let _ = DeleteDC(self.dc);
        }
    }
}

fn thumb_size(w: i32, h: i32) -> (i32, i32) {
    let tw = THUMB_WIDTH.min(w.max(1));
    (tw, ((h as i64 * tw as i64) / w.max(1) as i64).max(1) as i32)
}

fn screen_thumb(rect: &RECT) -> Option<String> {
    let (w, h) = (rect.right - rect.left, rect.bottom - rect.top);
    let (tw, th) = thumb_size(w, h);
    unsafe {
        let screen = GetDC(None);
        let dib = Dib::new(screen, tw, th);
        let result = dib.and_then(|dib| {
            SetStretchBltMode(dib.dc, HALFTONE);
            StretchBlt(dib.dc, 0, 0, tw, th, Some(screen), rect.left, rect.top, w, h, SRCCOPY).as_bool().then(|| dib.jpeg()).flatten()
        });
        ReleaseDC(None, screen);
        result
    }
}

fn window_thumb(hwnd: usize, _visible: (i32, i32)) -> Option<String> {
    let hwnd = HWND(hwnd as *mut c_void);
    unsafe {
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).ok()?;
        let (w, h) = (rect.right - rect.left, rect.bottom - rect.top);
        if w <= 0 || h <= 0 || w > 16384 || h > 16384 {
            return None;
        }
        let screen = GetDC(None);
        let full = Dib::new(screen, w, h);
        let result = full.and_then(|full| {
            if !PrintWindow(hwnd, full.dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool() {
                return None;
            }
            let mut frame = RECT::default();
            let _ = DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &mut frame as *mut RECT as *mut c_void, size_of::<RECT>() as u32);
            let (x, y) = ((frame.left - rect.left).clamp(0, w), (frame.top - rect.top).clamp(0, h));
            let (vw, vh) = ((frame.right - frame.left).clamp(1, w - x), (frame.bottom - frame.top).clamp(1, h - y));
            let (tw, th) = thumb_size(vw, vh);
            let thumb = Dib::new(screen, tw, th)?;
            SetStretchBltMode(thumb.dc, HALFTONE);
            StretchBlt(thumb.dc, 0, 0, tw, th, Some(full.dc), x, y, vw, vh, SRCCOPY).as_bool().then(|| thumb.jpeg()).flatten()
        });
        ReleaseDC(None, screen);
        result
    }
}