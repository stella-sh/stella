//! Native HTML pages for Stella's engine: Blitz (Stylo cascade, Taffy layout, Parley text) for the
//! document, vello_cpu for the raster Rune shows as a pixel surface, and the embedded Hermes VM for page
//! scripts. A page that uses what this engine can't draw yet is refused by [`check`] before it opens,
//! or by the script bridge while it loads, and the caller shows it in the OS WebView instead.

#[cfg(feature = "js")]
mod canvas;
pub mod check;
#[cfg(target_os = "macos")]
mod fonts;
pub mod host;
#[cfg(target_os = "macos")]
pub fn run_webgl_worker() {
    #[cfg(feature = "js")]
    stella_webgl::run_worker();
}
#[cfg(all(feature = "js", target_os = "macos"))]
mod webaudio;
pub mod net;
pub mod page;
pub mod policy;
#[cfg(feature = "js")]
pub mod js;

pub use check::{Verdict, scan};
pub use host::{Button, Embed, Input, Open, PageHost, PageState, WheelKind, WheelPhase};
pub use page::{Page, PageConfig, Shell};

/// Whether page scripts asked for animation frames (requestAnimationFrame).
pub(crate) fn js_wants_frames() -> bool {
    #[cfg(feature = "js")]
    return js::wants_frames();
    #[cfg(not(feature = "js"))]
    false
}