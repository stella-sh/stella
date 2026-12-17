//! Record the painter's actual stacking order, splitting only where motion changes.
//! A split is legal only between balanced, independently compositable command lists.

use anyrender::{PaintScene, Scene, recording::RenderCommand};
use blitz_dom::{BaseDocument, Node, ViewportSticky};
use kurbo::{Affine, Rect};
use style::properties::ComputedValues;
use style::properties::generated::longhands::background_attachment::single_value::computed_value::T as Attachment;

use crate::{CustomWidgetSceneMap, render::BlitzDomPainter};

/// A vertical translation from the recorded coordinates to the viewport.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ScrollMotion {
    Document,
    Fixed,
    Sticky(StickyMotion),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StickyMotion {
    geometry: ViewportSticky,
    scale: f64,
}

impl ScrollMotion {
    /// Both the absolute scroll position and the returned translation are in physical pixels.
    pub fn translation_y(self, scroll_y: f64) -> f64 {
        match self {
            Self::Document => -scroll_y,
            Self::Fixed => 0.0,
            Self::Sticky(sticky) => {
                let offset = sticky.geometry.offset((scroll_y / sticky.scale) as f32);
                f64::from(offset) * sticky.scale - scroll_y
            }
        }
    }
}

#[derive(Debug)]
pub struct ScrollLayer {
    pub motion: ScrollMotion,
    pub scene: Scene,
}

/// Route gestures in this rectangle through the DOM, not directly to the viewport.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ScrollException {
    pub node: u64,
    pub motion: ScrollMotion,
    pub rect: Rect,
}

#[derive(Default, Debug)]
pub struct ScrollScene {
    /// Uniform canvas color below every layer. Paint it once, even during overscroll.
    pub background: Option<peniko::Color>,
    pub layers: Vec<ScrollLayer>,
    pub exceptions: Vec<ScrollException>,
}

/// Record a full-width vertical band of a resolved document, without changing its
/// scroll offset or resolving layout. All coordinates are in physical pixels.
/// Document and sticky layers are recorded at their natural document position;
/// fixed layers use viewport coordinates. Replay in order using `translation_y`.
/// `None` means this page needs the ordinary viewport painter.
pub fn paint_scroll_scene(
    doc: &BaseDocument,
    scale: f64,
    width: u32,
    height: u32,
    y_min: f64,
    y_max: f64,
) -> Option<ScrollScene> {
    if !scale.is_finite()
        || scale <= 0.0
        || !y_min.is_finite()
        || !y_max.is_finite()
        || y_min >= y_max
        || doc.viewport_scroll().x != 0.0
        || doc.has_pending_critical_resources()
        || doc.select_popup().is_some()
        || doc.devtools().highlight_hover
        || doc.devtools().highlight_node.is_some()
    {
        return None;
    }
    #[cfg(feature = "custom-widget")]
    if !doc.custom_widget_node_ids().is_empty() {
        return None;
    }
    let widgets = CustomWidgetSceneMap::new();
    // Isolation clips must be stable across overlapping bands,
    // including on HiDPI surfaces and pages overflowing a short root box.
    let document_height = height as f64 + doc.viewport_scroll_max_y() * scale;
    let painter = BlitzDomPainter::new(
        doc,
        scale,
        width,
        document_height.ceil() as u32,
        0.0,
        0.0,
        &widgets,
    );
    let mut recorder = Recording {
        output: ScrollScene::default(),
        motion: ScrollMotion::Document,
        band: Rect::new(0.0, y_min, width as f64, y_max),
        viewport_height: height as f64,
        take: std::mem::take,
        unsupported: false,
    };
    let mut scene = Scene::new();
    painter.paint_with_recording(&mut scene, Some(&mut recorder));
    recorder.flush(&mut scene);
    if recorder.unsupported {
        return None;
    }
    Some(recorder.output)
}

/// Keep the normal painter generic (and streaming directly into its renderer).
/// Only the recording entry point installs a `take` function, for `S = Scene`.
pub(crate) struct Recording<S> {
    pub(crate) output: ScrollScene,
    motion: ScrollMotion,
    pub(crate) band: Rect,
    viewport_height: f64,
    take: fn(&mut S) -> Scene,
    unsupported: bool,
}

impl<S: PaintScene> Recording<S> {
    fn flush(&mut self, scene: &mut S) {
        let scene = (self.take)(scene);
        if scene.commands.is_empty() {
            return;
        }
        // Includes direct pushes outside LayerManager (e.g. a CSS mask). Never
        // separate a clip or group from the content it encloses.
        let mut depth = 0;
        for command in &scene.commands {
            match command {
                RenderCommand::PushLayer(_)
                | RenderCommand::PushClipLayer(_)
                | RenderCommand::PushMaskLayer(_) => depth += 1,
                RenderCommand::PopLayer => depth -= 1,
                _ => {}
            }
        }
        if depth != 0 {
            self.unsupported = true;
        }
        self.output.layers.push(ScrollLayer {
            motion: self.motion,
            scene,
        });
    }

    pub(crate) fn inspect(
        &mut self,
        doc: &BaseDocument,
        node: &Node,
        style: &ComputedValues,
        bounds: Rect,
    ) {
        let effects = style.get_effects();
        if style
            .get_background()
            .background_attachment
            .0
            .contains(&Attachment::Fixed)
            || effects.mix_blend_mode != style::computed_values::mix_blend_mode::T::Normal
            || !effects.backdrop_filter.0.is_empty()
        {
            self.unsupported = true;
        }
        if doc.needs_scroll_dispatch(node) && !bounds.is_zero_area() {
            self.output.exceptions.push(ScrollException {
                node: node.id.as_u64(),
                motion: self.motion,
                rect: bounds,
            });
        }
    }

    /// Record a fixed/sticky subtree at its static coordinates, including any
    /// descendants that can enter the band while the box is held at an edge.
    pub(crate) fn render_child(
        &mut self,
        painter: &BlitzDomPainter<'_, '_>,
        scene: &mut S,
        node: &Node,
        parent: Affine,
        clip: Rect,
    ) {
        let scale = painter.scale;
        let (motion, offset_y) = match node.taffy_position() {
            taffy::Position::Fixed if node.containing_block() == painter.root_element_id => {
                // Both regular and hoisted fixed children already cancel the
                // viewport scroll in draw_children. Omit that cancellation here.
                (ScrollMotion::Fixed, 0.0)
            }
            taffy::Position::Sticky
                if let Some(geometry) = painter.dom.viewport_sticky(node.id) =>
            {
                (
                    ScrollMotion::Sticky(StickyMotion { geometry, scale }),
                    node.sticky_offset().y as f64 * scale,
                )
            }
            _ => return painter.render_element(scene, node.id, parent, clip, Some(self)),
        };
        if self.motion != ScrollMotion::Document || parent.as_coeffs()[..4] != [1.0, 0.0, 0.0, 1.0]
        {
            self.unsupported = true;
            return;
        }
        let clip = if motion == ScrollMotion::Fixed {
            Rect::new(0.0, 0.0, self.band.x1, self.viewport_height)
        } else {
            // Invert the first and last viewport translations, with a CSS
            // pixel of slack for floating-point conversion at either end.
            let first = self.band.y0;
            let last = first.max(self.band.y1 - self.viewport_height);
            Rect::new(
                0.0,
                -motion.translation_y(first) - scale,
                self.band.x1,
                self.viewport_height - motion.translation_y(last) + scale,
            )
        };
        self.flush(scene);
        self.motion = motion;
        painter.render_element(
            scene,
            node.id,
            parent.pre_translate((0.0, -offset_y).into()),
            clip,
            Some(self),
        );
        self.flush(scene);
        self.motion = ScrollMotion::Document;
    }
}
