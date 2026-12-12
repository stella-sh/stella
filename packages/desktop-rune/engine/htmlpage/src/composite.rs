//! Present simple canvas pages directly from Blitz's resolved paint operations. No
//! assumptions about DOM order, CSS sizes or opacity: a failed match leaves the
//! original paint path in charge, including its native shape and clip handling.

use anyrender::{Paint, Scene, recording::RenderCommand};
use blitz_dom::BaseDocument;
use kurbo::{Affine, Rect, Shape};
use peniko::{Extend, ImageAlphaType, ImageData, ImageFormat, ImageQuality};
use rayon::prelude::*;

pub(super) fn present(doc: &mut BaseDocument, scale: f64, w: u32, h: u32, frame: &mut [u8]) -> Option<()> {
    // Keep the speculative recording off ordinary documents. Only direct canvas
    // children with published pixel buffers can supply a layer below.
    let body = doc.find_body_node()?;
    if w > u16::MAX as u32 || h > u16::MAX as u32 || body.children.len() > 32 {
        return None;
    }
    let mut ids = Vec::new();
    for &child in &body.children {
        let Some(el) = doc.get_node(child)?.element_data() else {
            continue;
        };
        if &*el.name.local == "canvas"
            && let Some(raster) = el.raster_image_data()
        {
            ids.push(raster.data.id());
        }
    }
    if ids.is_empty() {
        return None;
    }
    let mut scene = Scene::new();
    blitz_paint::paint_scene(&mut scene, doc, scale, w, h, 0, 0);
    let viewport = Rect::new(0., 0., w.into(), h.into()).to_path(0.1);
    let mut layers = Vec::with_capacity(2);
    for cmd in &scene.commands {
        match cmd {
            RenderCommand::PushClipLayer(c) if c.transform == Affine::IDENTITY && c.clip == viewport => (),
            RenderCommand::PopLayer => (),
            RenderCommand::Fill(f) if f.brush_transform.is_none() => match &f.brush {
                // Completely hidden by the opaque bottom canvas.
                Paint::Solid(_) if layers.is_empty() => (),
                Paint::Image(brush) if layers.len() < 2 => {
                    let image = &brush.image;
                    let (iw, ih) = (image.width, image.height);
                    let s = &brush.sampler;
                    if !ids.contains(&image.data.id())
                        || iw == 0
                        || ih == 0
                        || iw > u16::MAX as u32
                        || ih > u16::MAX as u32
                        || image.format != ImageFormat::Rgba8
                        || image.alpha_type != ImageAlphaType::Alpha
                        || image.data.data().len() != iw as usize * ih as usize * 4
                        || s.alpha != 1.
                        || s.quality != ImageQuality::Medium
                        || s.x_extend != Extend::Pad
                        || s.y_extend != Extend::Pad
                        || f.shape != Rect::new(0., 0., iw.into(), ih.into()).to_path(0.1)
                        || f.transform != Affine::scale_non_uniform(w as f64 / iw as f64, h as f64 / ih as f64)
                    {
                        return None;
                    }
                    layers.push(image);
                }
                _ => return None,
            },
            _ => return None,
        }
    }
    let opaque = |image: &ImageData| image.data.data().as_chunks::<4>().0.iter().fold(255, |a, p| a & p[3]) == 255;
    // A second opaque image is itself the full background. Vello processes
    // scaled opaque spans differently from translucent spans.
    if layers.len() == 2 && (layers[1].width, layers[1].height) != (w, h) && opaque(layers[1]) {
        layers.remove(0);
    }
    let base = *layers.first()?;
    if !opaque(base) {
        return None;
    }
    let overlay = layers.get(1).copied();
    let width = w as usize;
    let height = h as usize;
    let draw = |start, dst: &mut [u8]| {
        draw_layer::<false>(base, width, height, start, dst);
        if let Some(overlay) = overlay {
            draw_layer::<true>(overlay, width, height, start, dst);
        }
    };
    if width * height >= 1_000_000 && layers.iter().any(|i| (i.width, i.height) != (w, h)) {
        let rows = height.div_ceil(4);
        frame
            .par_chunks_mut(rows * width * 4)
            .enumerate()
            .for_each(|(i, band)| draw(i * rows, band));
    } else {
        draw(0, frame);
    }
    Some(())
}

// Vello's low-precision raster uses this same rounding for premultiplication,
// each bilinear pass, and the destination contribution in source-over.
#[inline]
fn normalize(v: u16) -> u8 {
    ((v + 255) >> 8) as u8
}

fn blend<const STRAIGHT: bool, const EDGE: bool>(dst: &mut [u8], src: &[u8]) {
    for (d, s) in dst.as_chunks_mut::<4>().0.iter_mut().zip(src.as_chunks::<4>().0) {
        let a = s[3] as u16;
        for c in 0..3 {
            let fg = if STRAIGHT { normalize(s[c] as u16 * a) } else { s[c] };
            let bg = d[c] as u16 * (255 - a);
            d[c] = if EDGE {
                normalize(fg as u16 * 255 + bg)
            } else {
                fg + normalize(bg)
            };
        }
    }
}

// At the outer tiles Vello uses its coverage-mask blend (one rounding
// instead of two). The interior uses normal source-over.
fn over<const STRAIGHT: bool>(row: &mut [u8], src: &[u8], y: usize, h: usize) {
    if row.len() <= 16 || y >= (h & !3) {
        blend::<STRAIGHT, true>(row, src);
        return;
    }
    let end = row.len() & !15;
    blend::<STRAIGHT, true>(&mut row[..16], &src[..16]);
    blend::<STRAIGHT, false>(&mut row[16..end], &src[16..end]);
    blend::<STRAIGHT, true>(&mut row[end..], &src[end..]);
}

#[derive(Clone, Copy)]
struct Sample {
    lo: usize,
    hi: usize,
    weight: u16,
}

impl Sample {
    fn at(pos: f32, limit: usize) -> Self {
        let p = pos + 0.5;
        let hi = p as usize;
        Self {
            lo: hi.saturating_sub(1).min(limit - 1),
            hi: hi.min(limit - 1),
            weight: p.fract().mul_add(255., 0.5) as u16,
        }
    }

    #[inline]
    fn mix(self, a: u8, b: u8) -> u8 {
        normalize(a as u16 * (255 - self.weight) + b as u16 * self.weight)
    }
}

fn draw_layer<const OVER: bool>(image: &ImageData, w: usize, h: usize, start: usize, dst: &mut [u8]) {
    let (iw, ih) = (image.width as usize, image.height as usize);
    let data = image.data.data();
    if (iw, ih) == (w, h) {
        let offset = start * w * 4;
        let src = &data[offset..offset + dst.len()];
        if OVER {
            for (i, (row, src)) in dst.chunks_exact_mut(w * 4).zip(src.chunks_exact(w * 4)).enumerate() {
                over::<true>(row, src, start + i, h);
            }
        } else {
            dst.copy_from_slice(src)
        }
        return;
    }
    // Match Vello's pixel centers and sampling increments (four rows per strip).
    let inverse = Affine::scale_non_uniform(w as f64 / iw as f64, h as f64 / ih as f64).inverse();
    let [dx, _, _, dy, _, _] = inverse.as_coeffs();
    // The Vello u8 sampler restarts its f32 increment at each span: the
    // 4px edge tiles, and the 128px-aligned interior of an opaque draw.
    // A partial bottom strip is one continuous coverage-masked span.
    let samples = |bottom: bool| {
        let mut x = (0.5 * dx) as f32;
        (0..w)
            .map(|i| {
                let edge = i == 4 || i == (w & !3);
                let opaque_span = !OVER && (i == 128 || i == (w & !127));
                if !bottom && (edge || opaque_span) {
                    x = ((i as f64 + 0.5) * dx) as f32;
                }
                let sample = Sample::at(x, iw);
                x += dx as f32;
                sample
            })
            .collect::<Vec<_>>()
    };
    let mut columns = samples(start >= (h & !3));
    // Horizontally filtered scanlines are shared by adjacent output rows. Keep
    // only two, and never convert a full frame to a temporary premultiplied image.
    let mut cache = [(usize::MAX, vec![0u8; w * 4]), (usize::MAX, vec![0u8; w * 4])];
    let mut premul = if OVER { vec![[0u8; 4]; iw] } else { Vec::new() };
    let mut output = if OVER { vec![0u8; w * 4] } else { Vec::new() };
    for (y, row) in dst.chunks_exact_mut(w * 4).enumerate() {
        let y = start + y;
        if y == (h & !3) && y != start {
            columns = samples(true);
            for (index, _) in &mut cache {
                *index = usize::MAX;
            }
        }
        let strip = ((y & !3) as f64 + 0.5) * dy;
        let v = Sample::at(((y & 3) as f32).mul_add(dy as f32, strip as f32), ih);
        for index in [v.lo, v.hi] {
            let (cached, buf) = &mut cache[index % 2];
            if *cached == index {
                continue;
            }
            *cached = index;
            let source = &data.as_chunks::<4>().0[index * iw..(index + 1) * iw];
            let source = if OVER {
                for (p, s) in premul.iter_mut().zip(source) {
                    for c in 0..3 {
                        p[c] = normalize(s[c] as u16 * s[3] as u16);
                    }
                    p[3] = s[3];
                }
                &premul[..]
            } else {
                source
            };
            for (out, &u) in buf.as_chunks_mut::<4>().0.iter_mut().zip(&columns) {
                let (a, b) = (source[u.lo], source[u.hi]);
                *out = std::array::from_fn(|c| u.mix(a[c], b[c]));
            }
        }
        let (a, b) = (&cache[v.lo % 2].1, &cache[v.hi % 2].1);
        let target = if OVER { &mut output[..] } else { &mut row[..] };
        for ((d, &p), &q) in target.iter_mut().zip(a).zip(b) {
            *d = v.mix(p, q);
        }
        if OVER {
            over::<false>(row, &output, y, h);
        }
    }
}
