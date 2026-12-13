//! `position: sticky` (CSS Positioned Layout 3, "Sticky positioning").
//!
//! Taffy lays a sticky box out like a relative one with no offset: its insets are thresholds against the
//! nearest scrollport, which layout knows nothing of. After every layout (the document resolves before
//! every frame, so after every scroll too) [`BaseDocument::apply_sticky_positions`] moves each sticky box's
//! `final_layout().location` by its sticky offset, so painting, hit testing and CSSOM geometry all see the
//! box where it sticks. The offset applied is kept in `LayoutData::sticky_offset`: the layout pass resets it
//! with the location it writes, and a pass without a relayout swaps the old offset for the new one.

use blitz_traits::node_id::NodeId;
use markup5ever::local_name;
use style::values::computed::{CSSPixelLength, LengthPercentage, Overflow};
use style::values::generics::position::GenericInset;
use taffy::Point;

use crate::BaseDocument;

/// A rectangle as its four edges.
#[derive(Clone, Copy, Debug)]
struct Edges {
    left: f32,
    top: f32,
    right: f32,
    bottom: f32,
}

impl Edges {
    fn shift(&mut self, dx: f32, dy: f32) {
        self.left += dx;
        self.right += dx;
        self.top += dy;
        self.bottom += dy;
    }
}

/// A computed inset in CSS pixels against `basis` (the scrollport's size on that axis); `None` for `auto`.
fn inset_px<P>(val: &GenericInset<P, LengthPercentage>, basis: f32) -> Option<f32> {
    match val {
        GenericInset::LengthPercentage(lp) => Some(lp.resolve(CSSPixelLength::new(basis)).px()),
        _ => None,
    }
}

/// The sticky offset on one axis: how far the box moves so that its start edge stays `start` inside the
/// scrollport (`view_start`) and its end edge `end` inside it (`view_end`), without its margin box leaving
/// its containing block (`cb_start..cb_end`). When both insets apply and conflict, the start inset wins.
#[allow(clippy::too_many_arguments)]
fn axis_offset(
    start: Option<f32>,
    end: Option<f32>,
    view_start: f32,
    view_end: f32,
    box_start: f32,
    box_end: f32,
    margin_start: f32,
    margin_end: f32,
    cb_start: f32,
    cb_end: f32,
) -> f32 {
    let room_forward = (cb_end - (box_end + margin_end)).max(0.0);
    let room_back = (cb_start - (box_start - margin_start)).min(0.0);
    let mut offset = 0.0f32;
    if let Some(end) = end {
        let want = view_end - end - box_end;
        if want < 0.0 {
            offset = want.max(room_back);
        }
    }
    if let Some(start) = start {
        let want = view_start + start - box_start;
        if want > offset {
            offset = want.min(room_forward).max(offset);
        }
    }
    offset
}

/// Frozen vertical constraints for a box that sticks to the viewport, in CSS pixels.
/// The compositor and layout must use identical subpixel offsets and containing-block limits.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ViewportSticky {
    start: Option<f32>,
    end: Option<f32>,
    height: f32,
    top: f32,
    bottom: f32,
    margin_top: f32,
    margin_bottom: f32,
    cb_top: f32,
    cb_bottom: f32,
}

impl ViewportSticky {
    pub fn offset(&self, scroll_y: f32) -> f32 {
        axis_offset(
            self.start,
            self.end,
            scroll_y,
            scroll_y + self.height,
            self.top,
            self.bottom,
            self.margin_top,
            self.margin_bottom,
            self.cb_top,
            self.cb_bottom,
        )
    }
}

impl BaseDocument {
    /// Motion relative to the natural border box. An inner scrollport or a fixed
    /// ancestor makes this sticky independent of a vertical viewport scroll.
    pub fn viewport_sticky(&self, node_id: NodeId) -> Option<ViewportSticky> {
        self.sticky_geometry(node_id)?.1
    }

    /// Moves every sticky box (recorded by the last layout pass, in tree order so an outer sticky box has
    /// moved before the ones inside it are measured) to where its insets hold it for the current scroll.
    pub(crate) fn apply_sticky_positions(&mut self) {
        if self.sticky_nodes.is_empty() {
            return;
        }
        let ids = std::mem::take(&mut self.sticky_nodes);
        for &id in &ids {
            let offset = self
                .sticky_geometry(id)
                .map_or(Point::ZERO, |(offset, _)| offset);
            let Some(node) = self.nodes.get_mut(id) else {
                continue;
            };
            let Some(data) = node.try_layout_data_mut() else {
                continue;
            };
            let old = data.sticky_offset;
            if old != offset {
                data.final_layout.location.x += offset.x - old.x;
                // Layout rounded the static position, not the scroll delta. Keep
                // the exact applied delta so successive subpixel updates don't drift.
                let natural_y = (data.final_layout.location.y - old.y).round();
                data.final_layout.location.y = natural_y + offset.y;
                data.sticky_offset = Point {
                    x: offset.x,
                    y: data.final_layout.location.y - natural_y,
                };
            }
        }
        self.sticky_nodes = ids;
    }

    /// Whether `node_id` is the `<body>` whose `overflow` CSS hands to the viewport (the root element's
    /// own is `visible`) and which isn't scrolling itself: the viewport scrolls in its place.
    fn body_scrolls_viewport(&self, node_id: NodeId, root_id: NodeId) -> bool {
        let node = &self.nodes[node_id];
        if node.parent != Some(root_id)
            || !node
                .element_data()
                .is_some_and(|e| e.name.local == local_name!("body"))
        {
            return false;
        }
        let root_visible = self.nodes[root_id].primary_styles().is_none_or(|s| {
            s.get_box().overflow_x == Overflow::Visible
                && s.get_box().overflow_y == Overflow::Visible
        });
        let (min, max) = node.scroll_range();
        root_visible && min.x == 0.0 && min.y == 0.0 && max.x == 0.0 && max.y == 0.0
    }

    /// The offset that keeps sticky box `node_id` inside its nearest scrollport, or `None` when it has
    /// no box or nothing to stick to.
    fn sticky_geometry(&self, node_id: NodeId) -> Option<(Point<f32>, Option<ViewportSticky>)> {
        let node = self.nodes.get(node_id)?;
        let style = node.primary_styles()?;
        if style.get_box().display.is_none() {
            return None;
        }
        let root_id = self.try_root_element()?.id;
        if node_id == root_id {
            return None;
        }
        let layout = node.final_layout();
        let applied = node.layout_data().sticky_offset;

        // The box (where layout put it) and its containing block (its parent's content box), carried up
        // into the coordinates of the nearest scroll container's content, or of the document.
        let parent_id = node.containing_block()?;
        let mut sticky = Edges {
            left: layout.location.x - applied.x,
            top: layout.location.y - applied.y,
            right: layout.location.x - applied.x + layout.size.width,
            bottom: layout.location.y - applied.y + layout.size.height,
        };
        let parent = self.nodes[parent_id].final_layout();
        let mut cb = Edges {
            left: parent.border.left + parent.padding.left,
            top: parent.border.top + parent.padding.top,
            right: parent.size.width
                - parent.border.right
                - parent.padding.right
                - parent.scrollbar_size.width,
            bottom: parent.size.height
                - parent.border.bottom
                - parent.padding.bottom
                - parent.scrollbar_size.height,
        };

        let mut current = parent_id;
        let mut viewport_height = None;
        let mut inside_fixed = false;
        let scrollport = loop {
            let ancestor = &self.nodes[current];
            if current == root_id || self.body_scrolls_viewport(current, root_id) {
                // The viewport: carry the boxes up to document coordinates.
                let mut id = Some(current);
                while let Some(cur) = id {
                    let n = &self.nodes[cur];
                    let l = n.final_layout().location;
                    let s = n.scroll_offset();
                    sticky.shift(l.x - s.x as f32, l.y - s.y as f32);
                    cb.shift(l.x - s.x as f32, l.y - s.y as f32);
                    id = n.containing_block();
                }
                let scroll = self.viewport_scroll();
                let size = self.stylist.device().au_viewport_size();
                if !inside_fixed {
                    viewport_height = Some(size.height.to_f32_px());
                }
                break Edges {
                    left: scroll.x as f32,
                    top: scroll.y as f32,
                    right: scroll.x as f32 + size.width.to_f32_px(),
                    bottom: scroll.y as f32 + size.height.to_f32_px(),
                };
            }
            let a = ancestor.final_layout();
            if ancestor.is_scroll_container() {
                // A scroll container: its border box is the content's coordinate space (its scroll offset
                // moves the scrollport over it). When it is the containing block too, the box may travel
                // its whole scrollable content, not just the part in view.
                let s = ancestor.scroll_offset();
                let (client_w, client_h) = (ancestor.client_width(), ancestor.client_height());
                if current == parent_id {
                    let (min, max) = ancestor.scroll_range();
                    cb.left += min.x as f32;
                    cb.top += min.y as f32;
                    cb.right += max.x as f32;
                    cb.bottom += max.y as f32;
                }
                break Edges {
                    left: a.border.left + s.x as f32,
                    top: a.border.top + s.y as f32,
                    right: a.border.left + s.x as f32 + client_w,
                    bottom: a.border.top + s.y as f32 + client_h,
                };
            }
            // A fixed box doesn't move with the viewport's scroll: what's inside it sticks against the
            // viewport as if it were never scrolled.
            let is_fixed = ancestor.taffy_position() == taffy::Position::Fixed;
            let l = a.location;
            let s = ancestor.scroll_offset();
            sticky.shift(l.x - s.x as f32, l.y - s.y as f32);
            cb.shift(l.x - s.x as f32, l.y - s.y as f32);
            let next = ancestor.containing_block()?;
            if is_fixed && next == root_id {
                inside_fixed = true;
                let scroll = self.viewport_scroll();
                sticky.shift(scroll.x as f32, scroll.y as f32);
                cb.shift(scroll.x as f32, scroll.y as f32);
            }
            current = next;
        };

        let position = style.get_position();
        let view_w = scrollport.right - scrollport.left;
        let view_h = viewport_height.unwrap_or(scrollport.bottom - scrollport.top);
        let x = axis_offset(
            inset_px(&position.left, view_w),
            inset_px(&position.right, view_w),
            scrollport.left,
            scrollport.right,
            sticky.left,
            sticky.right,
            layout.margin.left,
            layout.margin.right,
            cb.left,
            cb.right,
        );
        let vertical = ViewportSticky {
            start: inset_px(&position.top, view_h),
            end: inset_px(&position.bottom, view_h),
            height: view_h,
            top: sticky.top,
            bottom: sticky.bottom,
            margin_top: layout.margin.top,
            margin_bottom: layout.margin.bottom,
            cb_top: cb.top,
            cb_bottom: cb.bottom,
        };
        let offset = Point {
            x: x.round(),
            y: vertical.offset(scrollport.top),
        };
        let moves =
            viewport_height.is_some() && (vertical.start.is_some() || vertical.end.is_some());
        Some((offset, moves.then_some(vertical)))
    }
}
