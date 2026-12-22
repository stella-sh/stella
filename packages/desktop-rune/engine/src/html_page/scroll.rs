//! The HTML viewport is a normal Rune scroller. Its transparent content sets
//! the range; the ordered, clipped pixel planes follow its *drawn* offset in
//! the very same frame. No tree commit, JS work or raster is on that path.
use std::cell::Cell;
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use rune::{Color, El, Live, Pixels, ScrollPos, ScrollSource, ScrollSpec, Transition, Tx, el};
use stella_htmlpage::scroll::{Frame, Publish};
use stella_htmlpage::tiles::{ScrollMotion, Tile};

use super::{PAGES, with_slot};

#[derive(Default)]
pub(super) struct Surface {
    pending: Arc<Mutex<Option<Option<Frame>>>>,
    current: Option<Frame>,
    images: Vec<Pixels>,
    position: Rc<Cell<f32>>,
}

fn key(n: u32) -> String {
    format!("html-scroll-{n}")
}

fn same_box(a: &Tile, b: &Tile) -> bool {
    a.motion == b.motion && a.x == b.x && a.y == b.y && a.width == b.width && a.height == b.height
}

impl Surface {
    pub(super) fn publisher(&self) -> Publish {
        let mailbox = self.pending.clone();
        Arc::new(move |frame| {
            let old = mailbox.lock().unwrap_or_else(|e| e.into_inner()).replace(frame);
            if old.is_none() {
                crate::windows::wake_all();
            }
        })
    }

    /// On the window thread just before a commit. Only a change to the set of
    /// quads needs a rebuild. Updating a canvas or text within one old quad
    /// invalidates that image alone; unchanged bytes retain their GPU handles.
    fn take(&mut self, n: u32, tx: &mut Tx) -> bool {
        let Some(next) = self.pending.lock().unwrap_or_else(|e| e.into_inner()).take() else {
            return false;
        };
        let Some(frame) = next else {
            self.images.clear();
            return self.current.take().is_some();
        };
        let old = self.current.as_ref();
        let jump = old.is_none_or(|o| o.epoch != frame.epoch);
        let same_layout = old.is_some_and(|o| {
            o.height == frame.height
                && o.scale == frame.scale
                && o.max_y == frame.max_y
                && o.tiles.background == frame.tiles.background
                && o.touch_listener == frame.touch_listener
                && o.tiles.exceptions == frame.tiles.exceptions
                && o.tiles.y_min == frame.tiles.y_min
                && o.tiles.y_max == frame.tiles.y_max
                && o.tiles.tiles.len() == frame.tiles.tiles.len()
                && o.tiles.tiles.iter().zip(&frame.tiles.tiles).all(|(a, b)| same_box(a, b))
        });
        if jump {
            self.position.set(frame.y);
            tx.scroll_to_instant(key(n), 0.0, frame.y);
        }
        if same_layout {
            let old = old.unwrap();
            for ((before, tile), pixels) in old.tiles.tiles.iter().zip(&frame.tiles.tiles).zip(&self.images) {
                if !Arc::ptr_eq(&before.bytes, &tile.bytes) {
                    pixels.set_shared(tile.width, tile.height, tile.bytes.clone());
                }
            }
        } else {
            let mut old_images: Vec<Option<Pixels>> = std::mem::take(&mut self.images).into_iter().map(Some).collect();
            let mut next: Vec<Option<Pixels>> = vec![None; frame.tiles.tiles.len()];
            if let Some(o) = old {
                for (slot, tile) in next.iter_mut().zip(&frame.tiles.tiles) {
                    if let Some(index) = o
                        .tiles
                        .tiles
                        .iter()
                        .enumerate()
                        .position(|(j, t)| old_images.get(j).is_some_and(Option::is_some) && Arc::ptr_eq(&t.bytes, &tile.bytes))
                    {
                        *slot = old_images[index].take();
                    }
                }
            }
            let mut spare = old_images.into_iter().flatten();
            self.images = next
                .into_iter()
                .zip(&frame.tiles.tiles)
                .map(|(matched, tile)| {
                    if let Some(px) = matched {
                        px
                    } else if let Some(px) = spare.next() {
                        px.set_shared(tile.width, tile.height, tile.bytes.clone());
                        px
                    } else {
                        Pixels::from_shared(tile.width, tile.height, tile.bytes.clone())
                    }
                })
                .collect();
        }
        self.current = Some(frame);
        !same_layout
    }

    /// Let the normal DOM dispatch path have first refusal for wheel listeners
    /// and nested scrollers. All other deltas go to Rune, including notches.
    pub(super) fn wheel(&self, x: f32, y: f32) -> bool {
        let Some(frame) = &self.current else { return false };
        let s = f64::from(frame.scale);
        let at = f64::from(self.position.get()) * s;
        !frame.wheel_listener
            && !frame.tiles.exceptions.iter().any(|region| {
                region
                    .rect
                    .contains((f64::from(x) * s, f64::from(y) * s - region.motion.translation_y(at)))
            })
    }

    #[cfg(any(target_os = "ios", target_os = "android"))]
    pub(super) fn touch(&self) -> bool {
        self.current.as_ref().is_some_and(|f| !f.touch_listener)
    }

    pub(super) fn build(&self, n: u32, mut exception: impl FnMut(El, Live<[f32; 2]>) -> El) -> Option<El> {
        let frame = self.current.as_ref()?;
        let scale = frame.scale;
        let position = self.position.clone();
        let mut planes = Vec::new();
        let mut layer = |motion: ScrollMotion, x: f32, y: f32, w: f32, h: f32| {
            let at = Plane {
                origin: [x, y],
                motion,
                offset: Live::new([0., 0.]),
            };
            at.place(position.get(), scale);
            let offset = at.offset.clone();
            planes.push(at);
            let image = el()
                .pin(Some(0.), Some(0.), None, None)
                .size(w, h)
                .transition(Transition::none())
                .live_offset(&offset);
            (image, offset)
        };
        let [r, g, b] = frame.tiles.background;
        let mut page = el().clip_rounded(0.).fill(Color::srgb_u8(r, g, b));
        for (tile, pixels) in frame.tiles.tiles.iter().zip(&self.images) {
            let (image, _) = layer(tile.motion, tile.x, tile.y, tile.width as f32 / scale, tile.height as f32 / scale);
            page = page.child(image.pixels(pixels));
        }
        // Touch hit areas for scroll containers or elements with touch-action
        // constraints move with their own plane and continue to use DOM gestures.
        let mut overlays = Vec::new();
        if !frame.touch_listener && cfg!(any(target_os = "ios", target_os = "android")) {
            for region in &frame.tiles.exceptions {
                let r = region.rect;
                let (area, offset) = layer(
                    region.motion,
                    r.x0 as f32 / scale,
                    r.y0 as f32 / scale,
                    r.width() as f32 / scale,
                    r.height() as f32 / scale,
                );
                overlays.push(exception(area, offset));
            }
        }
        let max = frame.max_y;
        let top = frame.tiles.y_min as f32;
        let bottom = (frame.tiles.y_max as f32 - frame.height).max(top);
        let viewport = rune::col()
            .key(key(n))
            .pin(Some(0.), Some(0.), Some(0.), Some(0.))
            .transition(Transition::none())
            .scroll(ScrollSpec::default())
            .no_scroll_anchor()
            .child(el().w_full().h(frame.height + max))
            .on_scroll_offset(move |pos: ScrollPos| {
                let y = pos.offset[1];
                // A very fast fling may outrun a busy page. Hold at the last
                // covered pixel until refill, never expose unpainted content.
                // At the actual ends of the document let Rune bounce normally.
                let shown = if y < top && top > 0. {
                    top
                } else if y > bottom && bottom + 0.5 < max {
                    bottom
                } else {
                    y
                };
                let previous = position.replace(shown);
                for plane in &planes {
                    plane.place(shown, scale);
                }
                if matches!(pos.source, ScrollSource::Direct | ScrollSource::Momentum | ScrollSource::EdgeReturn)
                    && previous.clamp(0., max) != y.clamp(0., max)
                {
                    with_slot(n, |slot| {
                        if let (Some(host), Some(frame)) = (&slot.host, &slot.scroll.current) {
                            host.scrolled(frame.epoch, y.clamp(0., max));
                        }
                    });
                }
            });
        page = page.child(viewport);
        for area in overlays {
            page = page.child(area);
        }
        Some(page)
    }
}

struct Plane {
    motion: ScrollMotion,
    origin: [f32; 2],
    offset: Live<[f32; 2]>,
}

impl Plane {
    fn place(&self, y: f32, scale: f32) {
        let dy = self.motion.translation_y(f64::from(y) * f64::from(scale));
        // Snap the shared translation, not the individual edges. Adjacent
        // strips meet exactly, including at a fractional device scale.
        self.offset.set([self.origin[0], self.origin[1] + dy.round() as f32 / scale]);
    }
}

pub(crate) fn updates(window: u32, tx: &mut Tx) -> Vec<u32> {
    PAGES.with_borrow_mut(|pages| {
        for slot in pages.values_mut() {
            if slot.window == Some(window) {
                slot.pending_resize = None;
            }
        }
        pages
            .iter_mut()
            .filter_map(|(&n, slot)| (slot.window == Some(window) && slot.scroll.take(n, tx)).then_some(n))
            .collect()
    })
}
