//! What a page sees of its host before its own styles: the preferred color scheme (on Linux, the
//! web host keeps it, with Chromium's default fonts).

use std::sync::atomic::{AtomicU8, Ordering};

#[cfg(not(target_os = "linux"))]
use wry::WebView;

/// 0 until the UI names the app's scheme, then 1 light or 2 dark.
static SCHEME: AtomicU8 = AtomicU8::new(0);

/// `webview.colorScheme {dark}`: pages prefer the app's color scheme, as Chromium gives an iframe
/// its owner's, live for every open page.
pub fn set_color_scheme(dark: bool) {
    if SCHEME.swap(if dark { 2 } else { 1 }, Ordering::Relaxed) == if dark { 2 } else { 1 } {
        return;
    }
    #[cfg(target_os = "linux")]
    crate::webhost::send_any(serde_json::json!({ "t": "scheme", "dark": dark }));
    #[cfg(not(target_os = "linux"))]
    crate::webview::each(apply_scheme);
}

/// Before a new view's first load.
#[cfg(not(target_os = "linux"))]
pub fn prepare(view: &WebView) {
    apply_scheme(view);
}

/// The app's color scheme once the UI names it: dark or not.
pub fn scheme() -> Option<bool> {
    match SCHEME.load(Ordering::Relaxed) {
        0 => None,
        s => Some(s == 2),
    }
}

#[cfg(not(target_os = "linux"))]
fn apply_scheme(view: &WebView) {
    let Some(dark) = scheme() else { return };
    #[cfg(target_os = "windows")]
    {
        use wry::WebViewExtWindows;
        let _ = view.set_theme(if dark { wry::Theme::Dark } else { wry::Theme::Light });
    }
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua, NSAppearanceNameDarkAqua};
        use wry::WebViewExtMacOS;
        // SAFETY: AppKit's appearance names are immutable static strings.
        let name = unsafe { if dark { NSAppearanceNameDarkAqua } else { NSAppearanceNameAqua } };
        view.webview().setAppearance(NSAppearance::appearanceNamed(name).as_deref());
    }
}
