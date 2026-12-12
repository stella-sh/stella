//! Where Stella's window sits among other apps' windows (`window.stacking`), so a relaunch nobody asked for
//! comes back right where it was: below the window that was above it, never over the one the user is in.
use serde_json::{Value, json};

/// `{ above, onActiveDesktop, fullscreen }`: the nearest visible normal window of another app above this one
/// (an HWND on Windows, a window number on macOS, as a decimal string; null when this window is the front one,
/// hidden or minimized, or it's unknown), whether it's on the current virtual desktop or Space, and whether it's in full screen.
pub fn of(h: &rune::WindowHandle) -> Value {
    let fullscreen = h.placement().map(|p| p.full_screen);
    let (above, on_active_desktop) = native(h);
    json!({ "above": above.map(|n| n.to_string()), "onActiveDesktop": on_active_desktop, "fullscreen": fullscreen })
}

#[cfg(windows)]
fn native(h: &rune::WindowHandle) -> (Option<u64>, Option<bool>) {
    use rune::raw_window_handle::RawWindowHandle;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
    use windows::Win32::System::Threading::GetCurrentProcessId;
    use windows::Win32::UI::WindowsAndMessaging::{GW_HWNDPREV, GWL_EXSTYLE, GetWindow, GetWindowLongPtrW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, WS_EX_TOOLWINDOW, WS_EX_TOPMOST};
    let hwnd = h
        .with_raw_handle(|raw| match raw.as_raw() {
            RawWindowHandle::Win32(w) => Some(HWND(w.hwnd.get() as *mut _)),
            _ => None,
        })
        .ok()
        .flatten();
    let Some(hwnd) = hwnd else { return (None, None) };
    let mut above = None;
    // SAFETY: read-only queries on our own window. A hidden or minimized window sits under nothing.
    if unsafe { !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() } {
        return (None, on_current_desktop(hwnd));
    }
    // SAFETY: read-only window queries; a window that goes meanwhile answers as not visible and ends the walk.
    unsafe {
        let ours = GetCurrentProcessId();
        let mut at = hwnd;
        for _ in 0..4096 {
            let Ok(prev) = GetWindow(at, GW_HWNDPREV) else { break };
            if prev.is_invalid() {
                break;
            }
            at = prev;
            if !IsWindowVisible(prev).as_bool() || IsIconic(prev).as_bool() {
                continue;
            }
            // Tool windows and the topmost band (the taskbar, overlays) aren't where the window goes back under.
            let ex = GetWindowLongPtrW(prev, GWL_EXSTYLE) as u32;
            if ex & (WS_EX_TOOLWINDOW.0 | WS_EX_TOPMOST.0) != 0 {
                continue;
            }
            let mut cloaked = 0u32;
            if DwmGetWindowAttribute(prev, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4).is_ok() && cloaked != 0 {
                continue;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(prev, Some(&raw mut pid));
            if pid == 0 || pid == ours {
                continue;
            }
            above = Some(prev.0 as usize as u64);
            break;
        }
    }
    (above, on_current_desktop(hwnd))
}

#[cfg(windows)]
fn on_current_desktop(hwnd: windows::Win32::Foundation::HWND) -> Option<bool> {
    use windows::Win32::System::Com::{CLSCTX_ALL, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize};
    use windows::Win32::UI::Shell::{IVirtualDesktopManager, VirtualDesktopManager};
    // SAFETY: COM on this thread, balanced; the manager only reads where the window is.
    unsafe {
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let answer = CoCreateInstance::<_, IVirtualDesktopManager>(&VirtualDesktopManager, None, CLSCTX_ALL)
            .ok()
            .and_then(|m| m.IsWindowOnCurrentVirtualDesktop(hwnd).ok())
            .map(|on| on.as_bool());
        if init.is_ok() {
            CoUninitialize();
        }
        answer
    }
}

#[cfg(target_os = "macos")]
fn native(h: &rune::WindowHandle) -> (Option<u64>, Option<bool>) {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use rune::raw_window_handle::RawWindowHandle;
    let view = h
        .with_raw_handle(|raw| match raw.as_raw() {
            RawWindowHandle::AppKit(h) => Some(h.ns_view.as_ptr().cast::<AnyObject>()),
            _ => None,
        })
        .ok()
        .flatten();
    let Some(view) = view else { return (None, None) };
    // SAFETY: on the main thread, with the view alive while its handle is.
    unsafe {
        let window: *mut AnyObject = msg_send![view, window];
        if window.is_null() {
            return (None, None);
        }
        let on_space: bool = msg_send![window, isOnActiveSpace];
        let number: isize = msg_send![window, windowNumber];
        // A hidden or minimized window sits under nothing.
        let shown: bool = msg_send![window, isVisible];
        let minimized: bool = msg_send![window, isMiniaturized];
        (if shown && !minimized { mac_above(number) } else { None }, Some(on_space))
    }
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> *mut objc2::runtime::AnyObject;
}

#[cfg(target_os = "macos")]
#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFRelease(cf: *mut std::ffi::c_void);
}

/// The nearest on-screen window of another app above window `number` in the normal layer.
#[cfg(target_os = "macos")]
fn mac_above(number: isize) -> Option<u64> {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;
    use objc2_foundation::NSString;
    const ON_SCREEN_ABOVE_WINDOW: u32 = 1 << 1;
    const EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
    let number = u32::try_from(number).ok().filter(|n| *n != 0)?;
    // SAFETY: a CFArray of CFDictionary (toll-free bridged to NSArray/NSDictionary) that this releases.
    unsafe {
        let list = CGWindowListCopyWindowInfo(ON_SCREEN_ABOVE_WINDOW | EXCLUDE_DESKTOP_ELEMENTS, number);
        if list.is_null() {
            return None;
        }
        let (layer, pid, alpha, id) = (NSString::from_str("kCGWindowLayer"), NSString::from_str("kCGWindowOwnerPID"), NSString::from_str("kCGWindowAlpha"), NSString::from_str("kCGWindowNumber"));
        let read = |d: *mut AnyObject, key: &NSString| -> Option<f64> {
            let v: *mut AnyObject = msg_send![d, objectForKey: key];
            (!v.is_null()).then(|| msg_send![v, doubleValue])
        };
        let ours = f64::from(std::process::id());
        let count: usize = msg_send![list, count];
        // Front to back: the nearest above is the last one that counts.
        let found = (0..count).rev().find_map(|i| {
            let d: *mut AnyObject = msg_send![list, objectAtIndex: i];
            let normal = read(d, &layer) == Some(0.0) && read(d, &pid).is_some_and(|p| p != ours) && read(d, &alpha).is_some_and(|a| a > 0.0);
            normal.then(|| read(d, &id)).flatten().map(|n| n as u64).filter(|n| *n != 0)
        });
        CFRelease(list.cast());
        found
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn native(_: &rune::WindowHandle) -> (Option<u64>, Option<bool>) {
    (None, None)
}