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
pub(crate) mod inert;
#[cfg(feature = "desktop")]
pub use stella_webgl::{gpu, backend::Frame as GlFrame};
pub fn run_webgl_worker() {
    #[cfg(feature = "js")]
    stella_webgl::run_worker();
}
#[cfg(feature = "js")]
mod webaudio;
pub mod assets;
pub mod net;
mod saves;
pub mod page;
pub mod scroll;
pub mod tiles;
pub mod policy;
#[cfg(feature = "js")]
pub mod js;

pub use check::{Verdict, scan};
pub use host::{Button, Embed, Game, Pinned, Input, Open, PageHost, PageState, WheelKind, WheelPhase};
pub use page::{Page, PageConfig, Shell};

/// Whether page scripts asked for animation frames (requestAnimationFrame).
pub(crate) fn js_wants_frames() -> bool {
    #[cfg(feature = "js")]
    return js::wants_frames();
    #[cfg(not(feature = "js"))]
    false
}
/// A completed set of layers. The retained GPU frames are also capability
/// leases: the renderer keeps them through GPU completion, not just encoding.
#[cfg(feature = "desktop")]
pub struct GpuPage {
    pub width: u32,
    pub height: u32,
    pub dark: bool,
    pub layers: Vec<page::Layer>,
    pub images: std::collections::HashMap<u64, GpuImage>,
}
#[cfg(feature = "desktop")]
#[derive(Clone)]
pub struct GpuImage {
    pub frame: GlFrame,
    pub alpha: bool,
    pub premultiplied: bool,
}
#[cfg(feature = "desktop")]
impl std::fmt::Debug for GpuPage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GpuPage").field("dimensions", &[self.width,self.height]).field("layers", &self.layers.len()).finish()
    }
}