//! Native HTML pages for Stella's engine: Blitz (Stylo cascade, Taffy layout, Parley text) for the
//! document, vello_cpu for the raster Rune shows as a pixel surface, and the embedded Hermes VM for page
//! scripts. A page that uses what this engine can't draw yet is refused by [`check`] before it opens,
//! or by the script bridge while it loads, and the caller shows it in the OS WebView instead.

#[cfg(feature = "js")]
mod canvas;
pub mod check;
pub mod host;
pub mod net;
pub mod page;
pub mod scroll;
pub mod tiles;
#[cfg(feature = "js")]
pub mod js;

pub use check::{Verdict, scan};
pub use host::{Button, Embed, Input, Open, PageHost, PageState, Sleep, TouchPhase};
pub use page::{Page, PageConfig, Shell};

static CACHE_DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// Sets the folder page VMs keep compiled bytecode in, for an app with no `HOME` (Android: its cache dir). Call
/// before the first page opens; the first call wins. `STELLA_HTMLPAGE_CACHE` still overrides it.
pub fn set_cache_dir(dir: impl Into<std::path::PathBuf>) {
    let _ = CACHE_DIR.set(dir.into());
}

/// The folder [`set_cache_dir`] gave, if any.
#[cfg_attr(not(feature = "js"), allow(dead_code))]
pub(crate) fn cache_dir() -> Option<&'static std::path::Path> {
    CACHE_DIR.get().map(|d| d.as_path())
}

/// Whether page scripts asked for animation frames (requestAnimationFrame).
pub(crate) fn js_wants_frames() -> bool {
    #[cfg(feature = "js")]
    return js::wants_frames();
    #[cfg(not(feature = "js"))]
    false
}