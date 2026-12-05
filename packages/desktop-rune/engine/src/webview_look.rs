use std::sync::atomic::{AtomicU8, Ordering};

#[cfg(not(target_os = "linux"))]
use wry::WebView;

static SCHEME: AtomicU8 = AtomicU8::new(0);

pub fn set_color_scheme(dark: bool) {
    if SCHEME.swap(if dark { 2 } else { 1 }, Ordering::Relaxed) == if dark { 2 } else { 1 } {
        return;
    }
    #[cfg(target_os = "linux")]
    crate::webhost::send_any(serde_json::json!({ "t": "scheme", "dark": dark }));
    #[cfg(not(target_os = "linux"))]
    crate::webview::each(apply_scheme);
}

#[cfg(not(target_os = "linux"))]
pub fn prepare(view: &WebView) {
    apply_scheme(view);
}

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
