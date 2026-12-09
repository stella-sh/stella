use super::ElementCx;
use crate::color::{Color, ToColorColor as _};
use anyrender::{AntiAliasing, PaintScene};
use blitz_dom::CopyStyleGetters;
use blitz_dom::local_name;
use kurbo::{Affine, BezPath, Cap, Circle, Join, Point, RoundedRect, Stroke, Vec2};
use peniko::Fill;

impl ElementCx<'_, '_> {
    pub(super) fn draw_input(&self, scene: &mut impl PaintScene) {
        if self.element.name.local != local_name!("input") {
            return;
        }
        if self.node.attr(local_name!("type")).is_some_and(|t| t.eq_ignore_ascii_case("range")) {
            self.draw_range(scene);
            return;
        }
        let Some(checked) = self.element.checkbox_input_checked() else {
            return;
        };

        let type_attr = self.node.attr(local_name!("type"));
        let disabled = self.node.attr(local_name!("disabled")).is_some();

        // TODO this should be coming from css accent-color, but I couldn't find how to retrieve it
        let accent_color = if disabled {
            Color::from_rgba8(209, 209, 209, 255)
        } else {
            self.style.clone_color().as_srgb_color()
        };

        let width = self.frame.border_box.width();
        let height = self.frame.border_box.height();
        let min_dimension = width.min(height);
        let scale = (min_dimension - 4.0).max(0.0) / 16.0;

        let frame = self.frame.border_box.to_rounded_rect(scale * 2.0);

        match type_attr {
            Some("checkbox") => {
                draw_checkbox(scene, checked, frame, self.transform, accent_color, scale);
            }
            Some("radio") => {
                let center = frame.center();
                draw_radio_button(scene, checked, center, self.transform, accent_color, scale);
            }
            _ => {}
        }
    }
}

impl ElementCx<'_, '_> {
    /// A slider: a 4px track filled up to the value in the accent colour (the element's `color`,
    /// blue by default) and a round thumb at the value.
    fn draw_range(&self, scene: &mut impl PaintScene) {
        let disabled = self.node.attr(local_name!("disabled")).is_some();
        let frac = blitz_dom::range_fraction(self.element);
        let accent = if disabled { Color::from_rgba8(178, 178, 178, 255) } else { self.style.clone_color().as_srgb_color() };
        let content = self.frame.content_box();
        let s = self.scale;
        let thumb_r = (8.0 * s).min(content.height() / 2.0).max(2.0 * s);
        let cy = content.center().y;
        let x0 = content.x0 + thumb_r;
        let x1 = (content.x1 - thumb_r).max(x0);
        let tx = x0 + (x1 - x0) * frac;
        let track_h = 4.0 * s;
        let track = RoundedRect::new(content.x0, cy - track_h / 2.0, content.x1, cy + track_h / 2.0, track_h / 2.0);
        scene.fill(Fill::NonZero, self.transform, Color::from_rgba8(239, 239, 239, 255), None, &track, AntiAliasing::Enabled);
        scene.stroke(&Stroke::new(1.0 * s), self.transform, Color::from_rgba8(178, 178, 178, 255), None, &track, AntiAliasing::Enabled);
        let filled = RoundedRect::new(content.x0, cy - track_h / 2.0, tx.max(content.x0 + track_h), cy + track_h / 2.0, track_h / 2.0);
        scene.fill(Fill::NonZero, self.transform, accent, None, &filled, AntiAliasing::Enabled);
        scene.fill(Fill::NonZero, self.transform, accent, None, &Circle::new((tx, cy), thumb_r), AntiAliasing::Enabled);
    }
}

fn draw_checkbox(
    scene: &mut impl PaintScene,
    checked: bool,
    frame: RoundedRect,
    transform: Affine,
    accent_color: Color,
    scale: f64,
) {
    if checked {
        scene.fill(
            Fill::NonZero,
            transform,
            accent_color,
            None,
            &frame,
            AntiAliasing::Enabled,
        );
        //Tick code derived from masonry
        let mut path = BezPath::new();
        path.move_to((2.0, 9.0));
        path.line_to((6.0, 13.0));
        path.line_to((14.0, 2.0));

        path.apply_affine(Affine::translate(Vec2 { x: 2.0, y: 1.0 }).then_scale(scale));

        let style = Stroke {
            width: 2.0 * scale,
            join: Join::Round,
            miter_limit: 10.0,
            start_cap: Cap::Round,
            end_cap: Cap::Round,
            dash_pattern: Default::default(),
            dash_offset: 0.0,
        };

        scene.stroke(
            &style,
            transform,
            Color::WHITE,
            None,
            &path,
            AntiAliasing::Enabled,
        );
    } else {
        scene.fill(
            Fill::NonZero,
            transform,
            Color::WHITE,
            None,
            &frame,
            AntiAliasing::Enabled,
        );
        scene.stroke(
            &Stroke::default(),
            transform,
            accent_color,
            None,
            &frame,
            AntiAliasing::Enabled,
        );
    }
}

fn draw_radio_button(
    scene: &mut impl PaintScene,
    checked: bool,
    center: Point,
    transform: Affine,
    accent_color: Color,
    scale: f64,
) {
    let outer_ring = Circle::new(center, 8.0 * scale);
    let gap = Circle::new(center, 6.0 * scale);
    let inner_circle = Circle::new(center, 4.0 * scale);
    if checked {
        scene.fill(
            Fill::NonZero,
            transform,
            accent_color,
            None,
            &outer_ring,
            AntiAliasing::Enabled,
        );
        scene.fill(
            Fill::NonZero,
            transform,
            Color::WHITE,
            None,
            &gap,
            AntiAliasing::Enabled,
        );
        scene.fill(
            Fill::NonZero,
            transform,
            accent_color,
            None,
            &inner_circle,
            AntiAliasing::Enabled,
        );
    } else {
        const GRAY: Color = color::palette::css::GRAY;
        scene.fill(
            Fill::NonZero,
            transform,
            GRAY,
            None,
            &outer_ring,
            AntiAliasing::Enabled,
        );
        scene.fill(
            Fill::NonZero,
            transform,
            Color::WHITE,
            None,
            &gap,
            AntiAliasing::Enabled,
        );
    }
}
