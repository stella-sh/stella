pub mod aac;
pub mod audio;
pub mod process;
pub mod scale;
pub mod share;
pub mod sources;

use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext};

/// Window and monitor rectangles in physical pixels, as WGC captures them.
pub fn init_process() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

/// A source id from `sources`: `screen:<HMONITOR>` or `window:<HWND>`.
#[derive(Clone, Copy, Debug)]
pub enum Source {
    Screen(usize),
    Window(usize),
}

impl Source {
    pub fn parse(id: &str) -> anyhow::Result<Self> {
        let (kind, handle) = id.split_once(':').ok_or_else(|| anyhow::anyhow!("source {id:?}: expected screen:<id> or window:<id>"))?;
        let handle: usize = handle.parse().map_err(|_| anyhow::anyhow!("source {id:?}: bad handle"))?;
        match kind {
            "screen" => Ok(Self::Screen(handle)),
            "window" => Ok(Self::Window(handle)),
            _ => anyhow::bail!("source {id:?}: expected screen:<id> or window:<id>"),
        }
    }
}