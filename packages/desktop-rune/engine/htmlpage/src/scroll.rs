//! Page-thread end of a compositor scroll. Rune owns the gesture, including its glide,
//! and can move the retained layers without waiting for a page frame. The document
//! still sees the real offset, so hit testing, geometry, scroll handlers, observers
//! and script-driven scrolling use the very same document as before.
use std::sync::{Arc, Mutex};

use crate::host::{Runner, ctx};
use crate::page::Page;
use crate::tiles::{TileFrame, Tiles};

/// A complete replacement, not a delta: the window can pick up just the newest one.
/// `None` switches an existing tiled page back to the ordinary viewport renderer.
pub type Publish = Arc<dyn Fn(Option<Frame>) + Send + Sync>;

pub struct Frame {
    pub tiles: TileFrame,
    pub scale: f32,
    pub height: f32,
    pub max_y: f32,
    pub wheel_listener: bool,
    pub touch_listener: bool,
    /// A new epoch means a page-initiated scroll (including a range clamp). The
    /// window must adopt `y` once; ordinary tile refills must never reset a fling.
    pub epoch: u64,
    pub y: f32,
}

#[derive(Clone, Copy, PartialEq)]
struct Geometry {
    size: (u32, u32),
    scale: f32,
    dark: bool,
    max_y: f32,
    wheel_listener: bool,
    touch_listener: bool,
}

pub(crate) struct Scroll {
    publish: Publish,
    tiles: Tiles,
    geometry: Option<Geometry>,
    epoch: u64,
    y: f64,
}

impl Scroll {
    pub fn new(publish: Publish) -> Self {
        Self {
            publish,
            tiles: Tiles::default(),
            geometry: None,
            epoch: 0,
            y: 0.0,
        }
    }

    pub fn clear(&mut self) {
        self.tiles = Tiles::default();
        if self.geometry.take().is_some() {
            (self.publish)(None);
        }
    }

    pub fn is_tight(&self) -> bool {
        self.tiles.is_tight()
    }

    pub fn present(&mut self, page: &mut Page, tight: bool) -> bool {
        let (w, h) = page.size();
        let scale = page.scale();
        let dark = page.dark;
        let Some(tiles) = self.tiles.update(&mut page.doc, w, h, scale, dark, tight) else {
            // Keep the last valid layer set until a replacement raster is ready.
            return false;
        };
        #[cfg(feature = "js")]
        let (wheel_listener, touch_listener, _) = crate::js::scroll_listeners();
        #[cfg(not(feature = "js"))]
        let (wheel_listener, touch_listener) = (false, false);
        let max_y = page.doc.viewport_scroll_max_y() as f32;
        let geometry = Geometry {
            size: (w, h),
            scale,
            dark,
            max_y,
            wheel_listener,
            touch_listener,
        };
        let y = page.doc.viewport_scroll().y;
        let jump = self.geometry.is_none() || self.y != y;
        if jump {
            self.epoch = self.epoch.wrapping_add(1);
        }
        if jump || self.geometry != Some(geometry) || tiles.changed {
            self.geometry = Some(geometry);
            self.y = y;
            (self.publish)(Some(Frame {
                tiles,
                scale,
                height: h as f32 / scale,
                max_y,
                wheel_listener,
                touch_listener,
                epoch: self.epoch,
                y: y as f32,
            }));
        }
        true
    }
}

/// No backlog of intermediate offsets while JS is busy. The first observation posts
/// a task; further observations only change the value it will read.
#[derive(Default)]
pub(crate) struct Offsets(Arc<Mutex<Option<(u64, f32)>>>);

impl Offsets {
    pub fn post(&self, runner: &Runner, epoch: u64, y: f32) {
        let previous = self.0.lock().unwrap_or_else(|e| e.into_inner()).replace((epoch, y));
        if previous.is_some() {
            return;
        }
        let pending = self.0.clone();
        runner.post(Box::new(move || {
            let value = pending.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some((epoch, y)) = value {
                scrolled(epoch, y);
            }
        }));
    }
}

fn scrolled(epoch: u64, y: f32) {
    let Some(c) = ctx() else { return };
    let Some(scroll) = &mut c.scroll else { return };
    // A script can change the offset between input and the next page frame.
    // Do not overwrite its pending jump with a queued sample of the old glide.
    if c.failed || scroll.epoch != epoch || scroll.geometry.is_none() || scroll.y != c.page.doc.viewport_scroll().y {
        return;
    }
    if !c.page.doc.scroll_viewport_from_compositor(y.into()) {
        return;
    }
    // The viewport also moves underneath a stationary mouse. Blitz normally
    // refreshes :hover during layout; a pan deliberately skips that pass.
    let before = c.page.cursor();
    c.page.doc.refresh_hover();
    let after = c.page.cursor();
    if before != after {
        (c.embed.state)(crate::PageState::Cursor(after));
    }
    scroll.y = c.page.doc.viewport_scroll().y;
    let refill = !scroll.tiles.covers(scroll.y);
    #[cfg(feature = "js")]
    {
        // Flush the real queued DOM event now. A listener which mutates the page
        // schedules its normal frame; the common read-only case needs no paint.
        crate::js::after_resolve();
        if crate::js::scroll_listeners().2 {
            crate::host::invalidate();
        }
    }
    #[cfg(not(feature = "js"))]
    c.page.flush_events(blitz_dom::NoopEventHandler);
    // Replenish beyond the leading edge without waiting another display interval.
    // If scripts have changed the DOM, let the normal frame resolve it first.
    if refill
        && let Some(c) = ctx()
        && !c.failed
        && !c.dirty
        && let Some(scroll) = &mut c.scroll
        && !scroll.present(&mut c.page, false)
    {
        crate::host::invalidate();
    }
}
