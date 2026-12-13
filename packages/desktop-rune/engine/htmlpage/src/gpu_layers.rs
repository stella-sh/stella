//! Turn Blitz paint order, not DOM order, into source-over planes. A GL raster is
//! an identity + intrinsic size only: even the general path never samples its bytes.
use std::collections::HashMap;
use std::sync::Arc;

use anyrender::recording::{FillCommand, RenderCommand as Cmd};
use anyrender::{ImageRenderer, Paint, Scene};
use anyrender_vello_cpu::VelloCpuImageRenderer;
use blitz_dom::BaseDocument;
use kurbo::{Affine, BezPath, Rect, Shape};
use peniko::{BlendMode, Blob, Color, Extend, ImageAlphaType, ImageBrush, ImageFormat, ImageQuality};

/// Back to front. Pixels cover the viewport. An image maps [0,1]² to physical
/// viewport pixels. When present, its viewport-sized R8 mask supplies *all*
/// coverage (including the image edges); sample with clamp-to-edge.
#[derive(Clone, Debug)]
pub enum Layer {
    Image {
        id: u64,
        transform: [f32; 6],
        mask: Option<Vec<u8>>,
        nearest: bool,
    },
    Pixels {
        width: u32,
        height: u32,
        bytes: Blob<u8>,
        premultiplied: bool,
        nearest: bool,
    },
}

struct Raster<'a> {
    w: u32,
    h: u32,
    dark: bool,
    viewport: BezPath,
    // Reuse the page's renderer (and its worker pool) across planes and frames.
    renderer: &'a mut Option<VelloCpuImageRenderer>,
}

pub(crate) fn layers(
    doc: &mut BaseDocument,
    scale: f64,
    w: u32,
    h: u32,
    dark: bool,
    gl: &HashMap<u64, bool>,
    renderer: &mut Option<VelloCpuImageRenderer>,
) -> Result<Vec<Layer>, String> {
    if w == 0 || h == 0 || w > u16::MAX.into() || h > u16::MAX.into() {
        return Err("Unsupported WebGL page size".into());
    }
    let mut scene = Scene::new();
    blitz_paint::paint_scene(&mut scene, doc, scale, w, h, 0, 0);
    let viewport = Rect::new(0., 0., w.into(), h.into()).to_path(0.1);
    let mut raster = Raster {
        w,
        h,
        dark,
        viewport,
        renderer,
    };
    let mut images = Vec::new();
    let mut stack = Vec::new();
    let mut grouped = false;
    let mut draws = 0usize;
    for (index, cmd) in scene.commands.iter().enumerate() {
        match cmd {
            Cmd::PushLayer(_) | Cmd::PushMaskLayer(_) | Cmd::PushClipLayer(_) => {
                // An empty mask still clears the group below it.
                draws += usize::from(matches!(cmd, Cmd::PushMaskLayer(_)));
                stack.push((cmd, draws, images.len()));
            }
            Cmd::PopLayer => {
                let Some((push, start, before)) = stack.pop() else {
                    return Err("Unbalanced WebGL paint stack".into());
                };
                let contains_gl = before != images.len();
                match push {
                    // Non-normal blending within an independent CPU group remains
                    // Vello's job. Across a split it needs the actual GL colors.
                    Cmd::PushLayer(c) if c.blend != BlendMode::default() => {
                        let isolated = stack
                            .iter()
                            .rev()
                            .find(|(p, _, _)| matches!(p, Cmd::PushLayer(_) | Cmd::PushMaskLayer(_)));
                        if contains_gl || isolated.map_or(before != 0, |(_, _, n)| *n != before) {
                            return Err("WebGL page requires backdrop blending".into());
                        }
                    }
                    Cmd::PushMaskLayer(_) if contains_gl => return Err("WebGL canvas used as a CSS mask".into()),
                    // The opacity/coverage of an isolated group cannot be applied
                    // independently to overlapping draws within it.
                    _ if contains_gl && draws - start > 1 && hard_clip(push).is_none() => grouped = true,
                    _ => {}
                }
            }
            Cmd::Fill(f)
                if let Paint::Image(brush) = &f.brush
                    && let Some(&opaque) = gl.get(&brush.image.data.id()) =>
            {
                draws += 1;
                let plane = Image::new(f, brush, opaque)?;
                images.push((index, plane));
            }
            _ => draws += 1,
        }
    }
    if !stack.is_empty() {
        return Err("Unbalanced WebGL paint stack".into());
    }
    drop(stack);
    if grouped {
        let [(index, image)] = images.as_slice() else {
            return Err("WebGL canvases share a compositing group".into());
        };
        return Ok(raster.group(&mut scene, *index, image));
    }
    Ok(raster.split(scene, images))
}

// Replaying a rounded or subpixel clip separately on overlapping layers
// applies its antialiasing twice. Integer-aligned rectangles are safe to split.
fn hard_clip(cmd: &Cmd) -> Option<Rect> {
    rect_clip(cmd).filter(|r| *r == r.round())
}

fn rect_clip(cmd: &Cmd) -> Option<Rect> {
    let Cmd::PushClipLayer(c) = cmd else { return None };
    let [_, xy, yx, _, _, _] = c.transform.as_coeffs();
    if xy != 0. || yx != 0. || c.clip.elements().len() != 5 {
        return None;
    }
    let bounds = c.clip.bounding_box();
    if c.clip != bounds.to_path(0.1) {
        return None;
    }
    Some(c.transform.transform_rect_bbox(bounds))
}

struct Image {
    id: u64,
    transform: [f32; 6],
    opaque: bool,
    nearest: bool,
}

impl Image {
    fn new(f: &FillCommand<Paint>, b: &ImageBrush, opaque: bool) -> Result<Self, String> {
        let i = &b.image;
        let (w, h) = (i.width as f64, i.height as f64);
        // Blitz draws replaced content with draw_image; object-fit and
        // object-position (including overhang) are in the transform + clip.
        if f.brush_transform.is_some()
            || f.shape != Rect::new(0., 0., w, h).to_path(0.1)
            || b.sampler.alpha != 1.
            || b.sampler.x_extend != Extend::Pad
            || b.sampler.y_extend != Extend::Pad
            || b.sampler.quality == ImageQuality::High
        {
            return Err("Unsupported WebGL canvas brush".into());
        }
        let transform = f.transform.pre_scale_non_uniform(w, h).as_coeffs().map(|x| x as f32);
        if !transform.iter().all(|x| x.is_finite()) {
            return Err("Invalid WebGL canvas transform".into());
        }
        Ok(Self {
            id: i.data.id(),
            transform,
            opaque,
            nearest: b.sampler.quality == ImageQuality::Low,
        })
    }

    fn integer_rect(&self) -> Option<Rect> {
        let [w, b, c, h, x, y] = self.transform.map(f64::from);
        let r = Rect::new(x, y, x + w, y + h).abs();
        (b == 0. && c == 0. && r == r.round()).then_some(r)
    }

    fn layer(&self, mask: Option<Vec<u8>>) -> Layer {
        Layer::Image {
            id: self.id,
            transform: self.transform,
            mask,
            nearest: self.nearest,
        }
    }
}

impl Raster<'_> {
    fn full_transform(&self) -> [f32; 6] {
        [self.w as f32, 0., 0., self.h as f32, 0., 0.]
    }

    fn viewport_clip(&self, cmd: &Cmd) -> bool {
        matches!(cmd, Cmd::PushClipLayer(c) if c.transform == Affine::IDENTITY && c.clip == self.viewport)
    }

    fn split(&mut self, scene: Scene, images: Vec<(usize, Image)>) -> Vec<Layer> {
        let mut out = Vec::new();
        let mut clips = Vec::new();
        let mut cpu = Scene::new();
        let mut images = images.into_iter().peekable();
        for (index, cmd) in scene.commands.into_iter().enumerate() {
            if let Some((_, image)) = images.next_if(|(i, _)| *i == index) {
                let [a, b, c, d, _, _] = image.transform;
                if a * d == b * c {
                    continue;
                }
                let full =
                    image.transform == self.full_transform() && clips.iter().all(|clip| self.viewport_clip(clip));
                if full && image.opaque {
                    // A full-screen game and its HUD need no raster, mask or
                    // per-pixel opacity scan. Discard even non-solid backdrops.
                    out.clear();
                } else {
                    cpu.commands.extend(std::iter::repeat_n(Cmd::PopLayer, clips.len()));
                    self.flush(&cpu, &mut out);
                }
                let unclipped = full
                    || image.integer_rect().is_some_and(|r| {
                        clips
                            .iter()
                            .all(|clip| hard_clip(clip).is_some_and(|clip| clip.contains_rect(r)))
                    });
                let mask = (!unclipped).then(|| self.coverage(&clips, cmd));
                out.push(image.layer(mask));
                // Reopen every active clip, including transformed scrollports,
                // for the next CPU span. Each replay must be balanced on its own.
                cpu.commands.clone_from(&clips);
            } else {
                match &cmd {
                    Cmd::PushClipLayer(_) | Cmd::PushLayer(_) | Cmd::PushMaskLayer(_) => clips.push(cmd.clone()),
                    Cmd::PopLayer => {
                        clips.pop();
                    }
                    _ => {}
                }
                cpu.commands.push(cmd);
            }
        }
        self.flush(&cpu, &mut out);
        out
    }

    fn coverage(&mut self, clips: &[Cmd], mut fill: Cmd) -> Vec<u8> {
        let Cmd::Fill(f) = &mut fill else { unreachable!() };
        f.brush = Paint::Solid(Color::WHITE);
        let mut scene = Scene::new();
        // Recording erases Rect's type. Replaying a redundant rectangular
        // clip as a path would antialias the same fractional edge twice.
        let bounds = f.transform.transform_rect_bbox(f.shape.bounding_box());
        scene.commands.extend(
            clips
                .iter()
                .filter(|c| !rect_clip(c).is_some_and(|r| r.contains_rect(bounds)))
                .cloned(),
        );
        let depth = scene.commands.len();
        scene.commands.push(fill);
        scene.commands.extend(std::iter::repeat_n(Cmd::PopLayer, depth));
        self.render(&scene, false).chunks_exact(4).map(|p| p[3]).collect()
    }

    fn flush(&mut self, cpu: &Scene, out: &mut Vec<Layer>) {
        let bottom = out.is_empty();
        let mut paint = cpu.commands.iter().filter(|cmd| {
            !matches!(
                cmd,
                Cmd::PopLayer | Cmd::PushClipLayer(_) | Cmd::PushLayer(_) | Cmd::PushMaskLayer(_)
            )
        });
        let first = paint.next();
        if first.is_none() && !bottom {
            return;
        }
        if let Some(Cmd::Fill(f)) = first
            && paint.next().is_none()
            && cpu
                .commands
                .iter()
                .all(|c| matches!(c, Cmd::PopLayer | Cmd::Fill(_)) || self.viewport_clip(c))
            && let Some(layer) = self.direct(f, bottom)
        {
            out.push(layer);
            return;
        }
        let bytes = self.render(cpu, bottom);
        out.push(self.pixels(bytes));
    }

    // A full-viewport 2D HUD can retain its original blob and resolution.
    // A solid backdrop for a transparent canvas needs only one texel.
    fn direct(&self, f: &FillCommand<Paint>, bottom: bool) -> Option<Layer> {
        match &f.brush {
            Paint::Image(b) if !bottom => {
                let image = Image::new(f, b, false).ok()?;
                let i = &b.image;
                if image.transform != self.full_transform()
                    || i.format != ImageFormat::Rgba8
                    || i.format.size_in_bytes(i.width, i.height)? != i.data.data().len()
                {
                    return None;
                }
                Some(Layer::Pixels {
                    width: i.width,
                    height: i.height,
                    bytes: i.data.clone(),
                    premultiplied: i.alpha_type == ImageAlphaType::AlphaPremultiplied,
                    nearest: image.nearest,
                })
            }
            Paint::Solid(color) if f.transform == Affine::IDENTITY && f.shape == self.viewport => {
                let mut bytes = color.premultiply().to_rgba8().to_u8_array();
                if bottom {
                    super::flatten(&mut bytes, self.dark);
                }
                Some(Layer::Pixels {
                    width: 1,
                    height: 1,
                    bytes: Blob::new(Arc::new(bytes)),
                    premultiplied: true,
                    nearest: false,
                })
            }
            _ => None,
        }
    }

    fn pixels(&self, bytes: Vec<u8>) -> Layer {
        Layer::Pixels {
            width: self.w,
            height: self.h,
            bytes: Blob::new(Arc::new(bytes)),
            premultiplied: true,
            nearest: false,
        }
    }

    fn render(&mut self, scene: &Scene, bottom: bool) -> Vec<u8> {
        let renderer = self
            .renderer
            .get_or_insert_with(|| VelloCpuImageRenderer::new(self.w, self.h));
        renderer.reset();
        let mut bytes = Vec::new();
        renderer.render_to_vec(|p| scene.replay(p, Affine::IDENTITY), &mut bytes);
        if bottom {
            super::flatten(&mut bytes, self.dark);
        }
        bytes
    }

    // Opacity or a CSS mask around *multiple* paints must be applied just
    // once. Source-over through one unknown image is affine per pixel: for
    // premultiplied color C and alpha A, result = B + k*C + (1-A)*(T-B).
    // Measure B (black), k (white minus black), and T (transparent) using
    // only solid fills. Represent that as the image between a reconstructed
    // backdrop and a premultiplied foreground (B, 1-k).
    fn group(&mut self, scene: &mut Scene, index: usize, image: &Image) -> Vec<Layer> {
        let mut paint = |color| {
            let Cmd::Fill(f) = &mut scene.commands[index] else {
                unreachable!()
            };
            f.brush = Paint::Solid(color);
            self.render(scene, true)
        };
        let mut front = paint(Color::BLACK);
        let white = paint(Color::WHITE);
        let mut back = (!image.opaque).then(|| paint(Color::TRANSPARENT));
        let mut mask = image
            .integer_rect()
            .is_none()
            .then(|| Vec::with_capacity(front.len() / 4));
        for (i, (b, w)) in front
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(white.as_chunks::<4>().0)
            .enumerate()
        {
            let k = ((0..3).map(|c| u16::from(w[c].saturating_sub(b[c]))).sum::<u16>() + 1) / 3;
            b[3] = (255 - k) as u8;
            // The foreground supplies coverage. Keep edge samples just outside
            // the unit rect when the transform needs subpixel antialiasing.
            if let Some(mask) = &mut mask {
                mask.push(if k == 0 { 0 } else { 255 });
            }
            if let Some(back) = &mut back
                && k > 0
            {
                for c in 0..3 {
                    let v = &mut back[4 * i + c];
                    *v = ((u16::from(v.saturating_sub(b[c])) * 255 + k / 2) / k).min(255) as u8;
                }
            }
        }
        let mut out = Vec::new();
        if let Some(back) = back {
            out.push(self.pixels(back));
        }
        out.push(image.layer(mask));
        out.push(self.pixels(front));
        out
    }
}
