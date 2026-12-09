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

impl ElementCx<'_, '_> {
    /// A dropdown select: the selected option's label at the start of the content box (clipped
    /// short of the chevron) and, unless `appearance: none`, a chevron at its end.
    pub(super) fn draw_select(&self, scene: &mut impl PaintScene) {
        let blitz_dom::node::SpecialElementData::Select(data) = &self.element.special_data else {
            return;
        };
        let s = self.scale;
        let content = self.frame.content_box();
        let has_arrow = self.style.get_box().slow_clone_appearance() != style::values::specified::box_::Appearance::None;
        let arrow = if has_arrow { blitz_dom::SELECT_ARROW_SPACE as f64 * s } else { 0.0 };
        let mut color = self.style.clone_color().as_srgb_color();
        if self.node.attr(local_name!("disabled")).is_some() {
            color = color.multiply_alpha(0.5);
        }

        let label_h = data.label.height() as f64;
        let y = content.y0 + ((content.height() - label_h) / 2.0).max(0.0);
        let clip = kurbo::Rect::new(content.x0, self.frame.padding_box().y0, (content.x1 - arrow).max(content.x0), self.frame.padding_box().y1);
        scene.push_clip_layer(Fill::NonZero, self.transform, &clip);
        let transform = self.transform * Affine::translate((content.x0, y));
        let mut ctx = self.context.draw_text_context.borrow_mut();
        crate::text::stroke_text(
            scene,
            data.label.lines(),
            self.context.dom,
            transform,
            crate::text::TextPaintOptions { scale: s, brush_override: Some(color) },
            self.node.id,
            &mut ctx,
        );
        drop(ctx);
        scene.pop_layer();

        if has_arrow {
            let cx = content.x1 - 7.0 * s;
            let cy = content.center().y;
            let (hw, hh) = (4.0 * s, 2.25 * s);
            let mut path = BezPath::new();
            path.move_to((cx - hw, cy - hh));
            path.line_to((cx, cy + hh));
            path.line_to((cx + hw, cy - hh));
            let stroke = Stroke { width: 1.5 * s, join: Join::Round, start_cap: Cap::Round, end_cap: Cap::Round, ..Default::default() };
            scene.stroke(&stroke, self.transform, color, None, &path, AntiAliasing::Enabled);
        }
    }
}

impl super::BlitzDomPainter<'_, '_> {
    /// The open dropdown list of a `<select>`, above everything else on the page.
    pub(crate) fn draw_select_popup(&self, scene: &mut impl PaintScene) {
        let Some(popup) = self.dom.select_popup() else { return };
        let Some(node) = self.dom.get_node(popup.select) else { return };
        let Some(style) = node.primary_styles() else { return };
        let s = self.scale;
        let color = style.clone_color().as_srgb_color();
        let origin = Affine::translate((self.initial_x, self.initial_y));
        let rect = kurbo::Rect::new(
            popup.x as f64 * s,
            popup.y as f64 * s,
            (popup.x + popup.width) as f64 * s,
            (popup.y + popup.height) as f64 * s,
        );
        let radius = 6.0 * s;
        let corner = Vec2::new(radius, radius);
        let shape = anyrender::NonUniformRoundedRect::new(
            rect,
            anyrender::NonUniformRoundedRectRadii { top_left: corner, top_right: corner, bottom_right: corner, bottom_left: corner },
        );
        scene.draw_box_shadow(origin, &shape, Vec2::new(0.0, 4.0 * s), 0.0, 8.0 * s, Color::from_rgba8(15, 23, 40, 46), anyrender::BoxShadowKind::Outset);
        let rounded = RoundedRect::from_rect(rect, radius);
        scene.fill(Fill::NonZero, origin, Color::WHITE, None, &rounded, AntiAliasing::Enabled);

        scene.push_clip_layer(Fill::NonZero, origin, &rounded);
        let row_h = popup.row_height as f64 * s;
        let top = rect.y0 + blitz_dom::POPUP_PAD_Y as f64 * s - popup.scroll as f64 * s;
        let pad_x = blitz_dom::POPUP_ROW_PAD_X as f64 * s;
        let accent = Color::from_rgba8(0, 117, 255, 255);
        let mut ctx = self.draw_text_context.borrow_mut();
        for (i, row) in popup.rows.iter().enumerate() {
            let y0 = top + i as f64 * row_h;
            if y0 + row_h < rect.y0 || y0 > rect.y1 {
                continue;
            }
            if popup.hovered == Some(i) {
                let hl = RoundedRect::new(rect.x0 + 4.0 * s, y0, rect.x1 - 4.0 * s, y0 + row_h, 4.0 * s);
                scene.fill(Fill::NonZero, origin, accent.multiply_alpha(0.12), None, &hl, AntiAliasing::Enabled);
            }
            let text_color = if row.disabled && !row.group { color.multiply_alpha(0.4) } else if row.selected { accent } else { color };
            let indent = if !row.group && popup.rows.iter().any(|r| r.group) { 8.0 * s } else { 0.0 };
            let ty = y0 + (row_h - row.layout.height() as f64) / 2.0;
            let transform = origin * Affine::translate((rect.x0 + pad_x + indent, ty));
            crate::text::stroke_text(
                scene,
                row.layout.lines(),
                self.dom,
                transform,
                crate::text::TextPaintOptions { scale: s, brush_override: Some(text_color) },
                popup.select,
                &mut ctx,
            );
        }
        drop(ctx);
        scene.pop_layer();
        scene.stroke(&Stroke::new(1.0 * s), origin, Color::from_rgba8(15, 23, 40, 38), None, &rounded, AntiAliasing::Enabled);
    }
}