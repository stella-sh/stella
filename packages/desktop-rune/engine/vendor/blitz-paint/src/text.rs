use anyrender::{AntiAliasing, PaintScene};
use blitz_dom::CopyStyleGetters;
use blitz_dom::{BaseDocument, NodeId, node::TextBrush};
use kurbo::{Affine, Rect};
use parley::{Affinity, Cursor, GlyphRun, Layout, Line, PositionedLayoutItem, Selection};
use peniko::Fill;
use std::sync::Arc;
use style::properties::generated::longhands::background_clip::single_value::computed_value::T as StyloBackgroundClip;
use style::values::computed::Image as ComputedImage;

use crate::color::{Color, ToColorColor as _};
use crate::text_decorations::{
    DecorationRunGeometry, DecorationStackEntry, LineDecoration, ResolvedDecoration,
    ResolvedTextShadow, WinAscentCache, draw_line_text_shadows, flush_line_decorations,
    resolve_decoration_entry,
};
use crate::{FONT_EMBOLDEN_ENABLED, SELECTION_COLOR};

/// Draw the backgrounds of inline elements (e.g. `<span style="background: ...">`).
///
/// Each inline element gets one fragment per line: the union of its glyph runs, its descendants'
/// runs and inline boxes, and the edge spacers layout gave it for its own inline-start / inline-end
/// margin, border and padding (the margin left out). Vertically the fragment spans the content area
/// of its fonts plus its padding and border. The fragment gets the element's background colour,
/// its gradient layers (clipped to its glyphs with `background-clip: text`), border-radius on the
/// sides it starts or ends on, and a solid border.
///
/// The inline root's own background is painted separately (as a normal block box), so it gets no
/// fragment here.
pub(crate) fn draw_inline_backgrounds<'a, S: PaintScene>(
    scene: &mut S,
    lines: impl Iterator<Item = Line<'a, TextBrush>>,
    doc: &BaseDocument,
    transform: Affine,
    inline_root_id: NodeId,
    scale: f64,
) {
    struct Frag {
        id: NodeId,
        x0: f64,
        x1: f64,
        y0: f64,
        y1: f64,
        start: Option<f64>,
        end: Option<f64>,
    }
    fn touch(frags: &mut Vec<Frag>, id: NodeId, x0: f64, x1: f64, y0: f64, y1: f64) -> usize {
        let i = match frags.iter().position(|f| f.id == id) {
            Some(i) => i,
            None => {
                frags.push(Frag { id, x0, x1, y0, y1, start: None, end: None });
                frags.len() - 1
            }
        };
        let f = &mut frags[i];
        f.x0 = f.x0.min(x0);
        f.x1 = f.x1.max(x1);
        f.y0 = f.y0.min(y0);
        f.y1 = f.y1.max(y1);
        i
    }
    // The inline elements `id` sits in, up to (not including) the inline root, outermost first. The walk
    // stops at the first box that isn't inline-level: an anonymous block's root isn't a DOM ancestor.
    fn chain(doc: &BaseDocument, id: NodeId, root: NodeId, out: &mut Vec<NodeId>) {
        out.clear();
        let mut walk = Some(id);
        while let Some(n) = walk {
            if n == root {
                break;
            }
            let Some(node) = doc.get_node(n) else { break };
            if node.is_element() {
                let inline = node.display_style().is_some_and(|d| {
                    d.outside() == style::values::specified::box_::DisplayOutside::Inline
                        && d.inside() == style::values::specified::box_::DisplayInside::Flow
                });
                if !inline {
                    break;
                }
                out.push(n);
            }
            walk = node.parent;
        }
        out.reverse();
    }
    fn has_bg(doc: &BaseDocument, id: NodeId) -> bool {
        let Some(styles) = doc.get_node(id).and_then(|n| n.primary_styles()) else { return false };
        let bg = styles.get_background();
        let border = styles.get_border();
        bg.background_color.resolve_to_absolute(&styles.clone_color()).as_srgb_color() != Color::TRANSPARENT
            || bg.background_image.0.iter().any(|i| matches!(i, ComputedImage::Gradient(_)))
            || [border.border_top_style, border.border_bottom_style, border.border_left_style, border.border_right_style].iter().any(|s| !s.none_or_hidden())
    }

    let mut path = Vec::new();
    let mut frags: Vec<Frag> = Vec::new();
    let mut wanted: Vec<(NodeId, bool)> = Vec::new();
    let mut wants = |id: NodeId| -> bool {
        if let Some(w) = wanted.iter().find(|w| w.0 == id) {
            return w.1;
        }
        let w = has_bg(doc, id);
        wanted.push((id, w));
        w
    };
    for line in lines {
        frags.clear();
        let lm = line.metrics();
        for item in line.items() {
            match item {
                PositionedLayoutItem::GlyphRun(glyph_run) => {
                    let metrics = glyph_run.run().font_metrics();
                    let x0 = glyph_run.offset() as f64;
                    let x1 = x0 + glyph_run.advance() as f64;
                    let baseline = glyph_run.baseline() as f64;
                    let (y0, y1) = (baseline - metrics.ascent as f64, baseline + metrics.descent as f64);
                    chain(doc, glyph_run.style().brush.id, inline_root_id, &mut path);
                    for &id in &path {
                        if wants(id) {
                            touch(&mut frags, id, x0, x1, y0, y1);
                        }
                    }
                }
                PositionedLayoutItem::InlineBox(ibox) => {
                    let (x0, x1) = (ibox.x as f64, (ibox.x + ibox.width) as f64);
                    let base = lm.baseline as f64;
                    match blitz_dom::spacer_owner(ibox.id) {
                        Some(owner) => {
                            let end = ibox.id & (1 << 62) != 0;
                            chain(doc, owner, inline_root_id, &mut path);
                            for &id in &path {
                                if !wants(id) {
                                    continue;
                                }
                                let (y0, y1) = (base - 1.0, base);
                                let i = touch(&mut frags, id, x0, x1, y0, y1);
                                if id == owner {
                                    // The border box starts after the margin (and ends before it).
                                    let margin = doc
                                        .get_node(owner)
                                        .and_then(|n| n.primary_styles())
                                        .map(|s| {
                                            let m = s.get_margin();
                                            let side = if end { &m.margin_right } else { &m.margin_left };
                                            match side {
                                                style::values::generics::length::GenericMargin::LengthPercentage(lp) => {
                                                    lp.resolve(style::values::computed::CSSPixelLength::new(0.0)).px() as f64 * scale
                                                }
                                                _ => 0.0,
                                            }
                                        })
                                        .unwrap_or(0.0);
                                    if end {
                                        frags[i].end = Some(x1 - margin);
                                    } else {
                                        frags[i].start = Some(x0 + margin);
                                    }
                                }
                            }
                        }
                        None => {
                            let Some(parent) = doc.get_node(NodeId::from_u64(ibox.id)).and_then(|n| n.parent) else { continue };
                            chain(doc, parent, inline_root_id, &mut path);
                            for &id in &path {
                                if wants(id) {
                                    touch(&mut frags, id, x0, x1, ibox.y as f64, (ibox.y + ibox.height) as f64);
                                }
                            }
                        }
                    }
                }
            }
        }

        for f in frags.iter() {
            let Some(styles) = doc.get_node(f.id).and_then(|node| node.primary_styles()) else { continue };
            let zero = style::values::computed::CSSPixelLength::new(0.0);
            let p = styles.get_padding();
            let b = styles.get_border();
            let side = |w: f64, s: style::values::computed::BorderStyle| if s.none_or_hidden() { 0.0 } else { w * scale };
            let (bt, bb, bl, br) = (
                side(b.border_top_width.0.to_f64_px(), b.border_top_style),
                side(b.border_bottom_width.0.to_f64_px(), b.border_bottom_style),
                side(b.border_left_width.0.to_f64_px(), b.border_left_style),
                side(b.border_right_width.0.to_f64_px(), b.border_right_style),
            );
            let pt = p.padding_top.0.resolve(zero).px() as f64 * scale;
            let pb = p.padding_bottom.0.resolve(zero).px() as f64 * scale;
            let x0 = f.start.unwrap_or(f.x0);
            let x1 = f.end.unwrap_or(f.x1);
            if !(x1 > x0) {
                continue;
            }
            let rect = Rect::new(x0, f.y0 - pt - bt, x1, f.y1 + pb + bb);
            let (w, h) = (rect.width(), rect.height());
            let radius = |r: &style::values::computed::BorderCornerRadius, on: bool| -> f64 {
                if on { (r.0.width.0.resolve(style::values::computed::CSSPixelLength::new((w / scale) as f32)).px() as f64 * scale).min(w / 2.0).min(h / 2.0) } else { 0.0 }
            };
            let (has_start, has_end) = (f.start.is_some(), f.end.is_some());
            let radii = kurbo::RoundedRectRadii::new(
                radius(&b.border_top_left_radius, has_start),
                radius(&b.border_top_right_radius, has_end),
                radius(&b.border_bottom_right_radius, has_end),
                radius(&b.border_bottom_left_radius, has_start),
            );
            let shape = kurbo::RoundedRect::from_rect(rect, radii);

            let bg = styles.get_background();
            let current_color = styles.clone_color();
            let clips = &bg.background_clip.0;
            let text_clip = |i: usize| clips.get(i % clips.len().max(1)).is_some_and(|c| *c == StyloBackgroundClip::Text);
            let layers = bg.background_image.0.len();
            let color_text_clip = text_clip(layers.saturating_sub(1));
            let bg_color = bg.background_color.resolve_to_absolute(&current_color).as_srgb_color();

            let paint_layers = |scene: &mut S, want_text: bool| {
                if color_text_clip == want_text && bg_color != Color::TRANSPARENT {
                    paint_fill(scene, transform, bg_color, &shape);
                }
                for i in (0..layers).rev() {
                    if text_clip(i) != want_text {
                        continue;
                    }
                    if let ComputedImage::Gradient(gradient) = &bg.background_image.0[i] {
                        let local = Rect::new(0.0, 0.0, w, h);
                        let (gradient, gt) = crate::gradient::to_peniko_gradient(gradient, local, local, scale, &current_color);
                        scene.fill(
                            Fill::NonZero,
                            transform * Affine::translate((rect.x0, rect.y0)),
                            anyrender::Paint::Gradient(&gradient),
                            gt,
                            &kurbo::RoundedRect::from_rect(local, radii),
                            AntiAliasing::Enabled,
                        );
                    }
                }
            };
            paint_layers(scene, false);
            if color_text_clip || (0..layers).any(text_clip) {
                scene.push_layer(Fill::NonZero, peniko::Mix::Normal, 1.0 - f32::EPSILON, transform, &rect, None, None);
                paint_layers(scene, true);
                scene.push_layer(
                    Fill::NonZero,
                    peniko::BlendMode::new(peniko::Mix::Normal, peniko::Compose::DestIn),
                    1.0,
                    transform,
                    &rect.inflate(2.0, 2.0),
                    None,
                    None,
                );
                for glyph_run in glyph_runs(&line) {
                    chain(doc, glyph_run.style().brush.id, inline_root_id, &mut path);
                    if path.contains(&f.id) {
                        draw_glyph_run(scene, &glyph_run, Color::BLACK, transform);
                    }
                }
                scene.pop_layer();
                scene.pop_layer();
            }

            // Border: the sides this line's fragment has.
            let col = |c: &style::values::computed::Color| c.resolve_to_absolute(&current_color).as_srgb_color();
            let (lw, rw) = (if has_start { bl } else { 0.0 }, if has_end { br } else { 0.0 });
            if bt > 0.0 || bb > 0.0 || lw > 0.0 || rw > 0.0 {
                let uniform = bt == bb && bt == lw && bt == rw && col(&b.border_top_color) == col(&b.border_left_color);
                if uniform && (radii.top_left > 0.0 || radii.top_right > 0.0) {
                    let inset = kurbo::RoundedRect::from_rect(rect.inset(-bt / 2.0), radii);
                    scene.stroke(&kurbo::Stroke::new(bt), transform, col(&b.border_top_color), None, &inset, AntiAliasing::Enabled);
                } else {
                    let r = rect;
                    if bt > 0.0 { paint_fill(scene, transform, col(&b.border_top_color), &Rect::new(r.x0, r.y0, r.x1, r.y0 + bt)); }
                    if bb > 0.0 { paint_fill(scene, transform, col(&b.border_bottom_color), &Rect::new(r.x0, r.y1 - bb, r.x1, r.y1)); }
                    if lw > 0.0 { paint_fill(scene, transform, col(&b.border_left_color), &Rect::new(r.x0, r.y0, r.x0 + lw, r.y1)); }
                    if rw > 0.0 { paint_fill(scene, transform, col(&b.border_right_color), &Rect::new(r.x1 - rw, r.y0, r.x1, r.y1)); }
                }
            }
        }
    }
}

fn paint_fill(scene: &mut impl PaintScene, transform: Affine, color: Color, shape: &impl kurbo::Shape) {
    scene.fill(Fill::NonZero, transform, color, None, shape, AntiAliasing::Enabled);
}
/// Per glyph run values recorded while walking a line, so the line can be painted in
/// passes (shadows beneath, then glyphs) without re-resolving styles.
pub(crate) struct RunRecord {
    pub(crate) fill_color: Color,
    pub(crate) shadows: Option<Arc<[ResolvedTextShadow]>>,
}

/// Reusable scratch storage for drawing text across all inline formatting contexts in a
/// document. The vectors are cleared between uses without releasing their allocations.
#[derive(Default)]
pub(crate) struct DrawTextContext {
    stack: Vec<DecorationStackEntry>,
    path_scratch: Vec<NodeId>,
    deco_boxes: Vec<LineDecoration>,
    run_records: Vec<RunRecord>,
    win_ascent_ratios: WinAscentCache,
}

#[derive(Clone, Copy)]
pub(crate) struct TextPaintOptions {
    pub scale: f64,
    pub brush_override: Option<Color>,
}

pub(crate) fn stroke_text<'a>(
    scene: &mut impl PaintScene,
    lines: impl Iterator<Item = Line<'a, TextBrush>>,
    doc: &BaseDocument,
    transform: Affine,
    options: TextPaintOptions,
    inline_root_id: NodeId,
    context: &mut DrawTextContext,
) {
    let TextPaintOptions {
        scale,
        brush_override,
    } = options;
    let DrawTextContext {
        stack,
        path_scratch,
        deco_boxes,
        run_records,
        win_ascent_ratios,
    } = context;
    stack.clear();
    path_scratch.clear();
    deco_boxes.clear();
    run_records.clear();

    // Persistent stack mirroring the ancestor path (inline root -> current run's
    // node) as we walk the runs. The `text-decoration-*` properties are *not*
    // inherited; instead a decoration set on an ancestor is propagated to the
    // descendant text it wraps. Rather than re-resolving styles for the whole
    // ancestor chain on every run, we cache each node's resolved values here and,
    // for each run, only resolve styles for the nodes newly descended into (popping
    // as we ascend). `path_scratch` is a reusable buffer for the run's node path.
    for line in lines {
        // Decorations accumulated for this line, keyed by decorating box, so each box is
        // painted once (spanning all its runs) using its own font — matching Firefox, which
        // draws one decoration per box rather than one stepped segment per differently-sized
        // run. Clearing preserves the allocation for the next line and inline context.
        deco_boxes.clear();
        run_records.clear();
        let mut line_has_shadows = false;
        // The underline of the text an input method is composing on this line, spanning its runs.
        let mut composing: Option<LineDecoration> = None;

        // Pass 1: resolve styles for every glyph run on the line (recording the values
        // needed to paint it) and accumulate decorations. Painting is deferred so text
        // shadows can be drawn beneath *all* of the line's text and decorations.
        for item in line.items() {
            let PositionedLayoutItem::GlyphRun(glyph_run) = item else {
                continue;
            };
            let run = glyph_run.run();
            let font = run.font();
            let font_size = run.font_size();
            let metrics = run.font_metrics();
            let style = glyph_run.style();

            let css_font_size = font_size as f64 / scale;

            // Reconcile the stack with this run's ancestor path. Build the path
            // (inline root -> run node), keep the shared prefix already on the stack,
            // pop the rest, and resolve styles only for the newly-descended nodes.
            path_scratch.clear();
            let mut walk_id = Some(style.brush.id);
            while let Some(node_id) = walk_id {
                path_scratch.push(node_id);
                if node_id == inline_root_id {
                    break;
                }
                walk_id = doc.get_node(node_id).and_then(|node| node.parent);
            }
            path_scratch.reverse();

            let shared = stack
                .iter()
                .zip(path_scratch.iter())
                .take_while(|(entry, node_id)| entry.node_id == **node_id)
                .count();
            stack.truncate(shared);
            for &node_id in &path_scratch[shared..] {
                let entry = resolve_decoration_entry(doc, node_id, stack.last(), scale);
                stack.push(entry);
            }

            // The glyph colour and `text-shadow` come from the run's own node (the stack
            // top): both inherit, so the innermost inline element already carries the
            // right values. Shadows are not part of a `background-clip: text` mask, so
            // they are dropped when the brush is overridden.
            let (fill_color, shadows) = stack
                .last()
                .map(|e| (e.fill_color, e.text_shadows.clone()))
                .unwrap_or((Color::BLACK, None));
            let fill_color = brush_override.unwrap_or(fill_color);
            let shadows = shadows.filter(|_| brush_override.is_none());
            line_has_shadows |= shadows.is_some();
            run_records.push(RunRecord {
                fill_color,
                shadows,
            });

            // Accumulate this run's contribution to each decorating box on its ancestor
            // path. The decoration is drawn once per box after the whole line has been
            // walked (see `flush_line_decorations`), so mixed font sizes within a box
            // produce a single straight line rather than one stepped segment per run.
            let geometry = DecorationRunGeometry {
                baseline: glyph_run.baseline(),
                ascent: metrics.ascent,
                descent: metrics.descent,
                underline_offset: metrics.underline_offset,
                underline_size: metrics.underline_size,
                strikethrough_size: metrics.strikethrough_size,
                font: font.clone(),
                font_size,
                css_font_size,
            };
            let run_node_id = style.brush.id;
            let run_x0 = glyph_run.offset() as f64;
            let run_x1 = run_x0 + glyph_run.advance() as f64;

            for entry in stack.iter() {
                if entry.decoration.is_none() {
                    continue;
                }
                let idx = match deco_boxes.iter().position(|d| d.node_id == entry.node_id) {
                    Some(idx) => idx,
                    None => {
                        deco_boxes.push(LineDecoration {
                            node_id: entry.node_id,
                            deco: entry.decoration.clone().unwrap(),
                            min_x: f64::INFINITY,
                            max_x: f64::NEG_INFINITY,
                            own: None,
                            first: None,
                        });
                        deco_boxes.len() - 1
                    }
                };
                let acc = &mut deco_boxes[idx];
                acc.min_x = acc.min_x.min(run_x0);
                acc.max_x = acc.max_x.max(run_x1);
                if acc.first.is_none() {
                    acc.first = Some(geometry.clone());
                }
                // A run whose innermost node is the box itself is the box's own text, so
                // its font is the one Firefox positions and sizes the decoration with.
                if entry.node_id == run_node_id {
                    acc.own = Some(geometry.clone());
                }
            }

            // A text input's editor underlines the text an input method is composing.
            if style.underline.is_some() {
                let acc = composing.get_or_insert_with(|| LineDecoration {
                    node_id: run_node_id,
                    deco: ResolvedDecoration::composition_underline(fill_color),
                    min_x: f64::INFINITY,
                    max_x: f64::NEG_INFINITY,
                    own: None,
                    first: None,
                });
                acc.min_x = acc.min_x.min(run_x0);
                acc.max_x = acc.max_x.max(run_x1);
                acc.first.get_or_insert(geometry);
            }
        }

        // Pass 2: text shadows, beneath all of the line's text and decorations.
        if line_has_shadows {
            draw_line_text_shadows(
                scene,
                &line,
                run_records,
                deco_boxes,
                win_ascent_ratios,
                transform,
                options,
                inline_root_id,
            );
        }

        // Pass 3: the glyphs themselves.
        for (glyph_run, record) in glyph_runs(&line).zip(run_records.iter()) {
            draw_glyph_run(scene, &glyph_run, record.fill_color, transform);
        }

        // Pass 4: decorations, on top of the glyphs.
        flush_line_decorations(
            scene,
            transform,
            options,
            deco_boxes,
            win_ascent_ratios,
            inline_root_id,
            line.metrics().baseline,
            None,
        );
        if let Some(composing) = composing {
            flush_line_decorations(
                scene,
                transform,
                options,
                std::slice::from_ref(&composing),
                win_ascent_ratios,
                inline_root_id,
                line.metrics().baseline,
                None,
            );
        }
    }
}

/// The glyph runs of a line, in order (matching the order of the recorded `RunRecord`s).
pub(crate) fn glyph_runs<'a, 'b>(
    line: &'b Line<'a, TextBrush>,
) -> impl Iterator<Item = GlyphRun<'a, TextBrush>> + 'b {
    line.items().filter_map(|item| match item {
        PositionedLayoutItem::GlyphRun(glyph_run) => Some(glyph_run),
        PositionedLayoutItem::InlineBox(_) => None,
    })
}

/// Draw a glyph run's glyphs in a single colour.
pub(crate) fn draw_glyph_run(
    scene: &mut impl PaintScene,
    glyph_run: &GlyphRun<'_, TextBrush>,
    color: Color,
    transform: Affine,
) {
    let run = glyph_run.run();
    let font_size = run.font_size();
    // Zero-size text is invisible, but hinting can give its glyphs ink. Fully
    // transparent text is skipped too: backends draw color (emoji) glyphs opaque.
    if font_size <= 0.0 || color.components[3] <= 0.0 {
        return;
    }
    let glyph_xform = run
        .synthesis()
        .skew()
        .map(|angle| Affine::skew(-angle.to_radians().tan() as f64, 0.0));

    let embolden = if FONT_EMBOLDEN_ENABLED {
        font_embolden(font_size as f64, color, transform)
    } else {
        kurbo::Vec2::default()
    };

    let normalized_coords: &[i16] = bytemuck::cast_slice(run.normalized_coords());
    scene.draw_glyphs(
        run.font(),
        font_size,
        !FONT_EMBOLDEN_ENABLED,
        normalized_coords,
        embolden,
        Fill::NonZero,
        &anyrender::Paint::from(color),
        1.0,
        transform,
        glyph_xform,
        glyph_run.positioned_glyphs().map(|glyph| anyrender::Glyph {
            id: glyph.id as _,
            x: glyph.x,
            y: glyph.y,
        }),
        AntiAliasing::Enabled,
    );
}

/// The layout-space box covered by a glyph run: its advance horizontally and the font's
/// ascent/descent vertically.
pub(crate) fn glyph_run_rect(glyph_run: &GlyphRun<'_, TextBrush>) -> Rect {
    let metrics = glyph_run.run().font_metrics();
    let x0 = glyph_run.offset() as f64;
    let x1 = x0 + glyph_run.advance() as f64;
    let baseline = glyph_run.baseline() as f64;
    let y0 = baseline - metrics.ascent as f64;
    let y1 = baseline + metrics.descent as f64;
    Rect::new(x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1))
}

/// Draw selection highlight rectangles for the given byte range in a layout.
/// Uses Parley's Selection type for accurate geometry calculation.
pub(crate) fn draw_text_selection(
    scene: &mut impl PaintScene,
    layout: &Layout<TextBrush>,
    transform: Affine,
    selection_start: usize,
    selection_end: usize,
) {
    let anchor = Cursor::from_byte_index(layout, selection_start, Affinity::Downstream);
    let focus = Cursor::from_byte_index(layout, selection_end, Affinity::Downstream);
    let selection = Selection::new(anchor, focus);

    selection.geometry_with(layout, |rect, _line_idx| {
        let rect = kurbo::Rect::new(rect.x0, rect.y0, rect.x1, rect.y1);
        scene.fill(
            Fill::NonZero,
            transform,
            SELECTION_COLOR,
            None,
            &rect,
            AntiAliasing::Enabled,
        );
    });
}

/// Approximates macOS font smoothing (stem dilation). CoreGraphics dilates each side by an amount
/// in device pixels that grows with the device ppem up to 0.3px (fitted to Safari's ink at 9-72px
/// and 1x-3x scale), and keeps dilating at large sizes, so there is no ppem cutoff. glifo applies
/// the embolden in user units, so the device amounts are divided by the transform's scale.
fn font_embolden(font_size: f64, color: Color, transform: Affine) -> kurbo::Vec2 {
    const MAX_DEVICE_EMBOLDEN: f64 = 0.3;
    let [a, b, c, d, _, _] = transform.as_coeffs();
    let (scale_x, scale_y) = (a.hypot(b), c.hypot(d));
    let device_ppem = font_size * (a * d - b * c).abs().sqrt();
    if scale_x == 0.0 || scale_y == 0.0 || !device_ppem.is_finite() {
        return kurbo::Vec2::default();
    }
    let fs = device_ppem * embolden_scale(color);
    kurbo::Vec2::new(
        (0.0121 * fs).min(MAX_DEVICE_EMBOLDEN) / scale_x,
        (0.015125 * fs).min(MAX_DEVICE_EMBOLDEN) / scale_y,
    )
}

/// Scales Pathfinder's stem-darkening factors by the text's relative luminance. CoreText
/// dilates light text more than dark text; the points are fitted to Safari's ink for text
/// colours from black to white on black and white backgrounds.
fn embolden_scale(color: Color) -> f64 {
    const POINTS: [(f64, f64); 4] = [(0.1, 0.5), (0.125, 0.72), (0.35, 0.72), (1.0, 1.3)];
    let lum = color.discard_alpha().relative_luminance() as f64;
    let mut prev = POINTS[0];
    if lum <= prev.0 {
        return prev.1;
    }
    for point in &POINTS[1..] {
        if lum <= point.0 {
            return prev.1 + (point.1 - prev.1) * (lum - prev.0) / (point.0 - prev.0);
        }
        prev = *point;
    }
    prev.1
}
