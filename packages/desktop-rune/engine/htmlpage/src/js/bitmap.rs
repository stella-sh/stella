//! ImageBitmap snapshots, byte-backed sources and bitmaprenderer. No reusable
//! native bitmap handles: JS owns the returned bytes for the bitmap lifetime.
use super::{Args, JsError, Module, Value, changed, doc, nid};
use crate::canvas;
use image::{DynamicImage, ImageDecoder, ImageReader, Limits, RgbaImage, imageops};
use std::io::Cursor;

fn invalid() -> JsError {
    JsError::named("InvalidStateError", "Image has no decodable pixels")
}

fn size(w: u32, h: u32) -> Result<(), JsError> {
    if canvas::valid_size(w, h) {
        Ok(())
    } else {
        Err(JsError::range_error(
            "Image dimensions exceed the canvas limit",
        ))
    }
}

fn raw(a: &dyn Args, w: u32, h: u32, index: usize) -> Result<Vec<u8>, JsError> {
    size(w, h)?;
    let bytes = a.bytes(index)?;
    if bytes.len() != (w * h * 4) as usize {
        return Err(invalid());
    }
    Ok(bytes.to_vec())
}

fn pixels(w: u32, h: u32, bytes: Vec<u8>) -> Value {
    Value::Object(vec![
        ("width".into(), w.into()),
        ("height".into(), h.into()),
        ("bytes".into(), Value::U8Array(bytes)),
    ])
}

fn decode(bytes: &[u8]) -> Result<RgbaImage, JsError> {
    let mut limits = Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(128 << 20);
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| invalid())?;
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|_| invalid())?;
    let (w, h) = decoder.dimensions();
    size(w, h)?;
    let orientation = decoder.orientation().map_err(|_| invalid())?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| invalid())?;
    image.apply_orientation(orientation);
    Ok(image.into_rgba8())
}

pub(super) fn module(m: Module) -> Module {
    m.sync("canvasRelease", |_, a| {
        canvas::release(doc()?, nid(a, 0)?);
        Ok(Value::Undefined)
    })
    .sync("canvasCapture", |_, a| {
        let dst = nid(a, 0)?;
        let index = if a.len() == 2 {
            canvas::capture(doc()?, dst, nid(a, 1)?)
        } else {
            let (w, h) = (a.u32(1)?, a.u32(2)?);
            canvas::capture_bitmap(dst, w, h, raw(a, w, h, 3)?)
        };
        Ok(Value::Number(index as f64))
    })
    .sync("canvasSnapshot", |_, a| {
        let id = nid(a, 0)?;
        let take = a.bool(1)?;
        if !canvas::readable(id) {
            return Err(JsError::named(
                "SecurityError",
                "Canvas is not origin-clean",
            ));
        }
        let (w, h, data) = canvas::snapshot(doc()?, id, take).ok_or_else(invalid)?;
        if take {
            changed();
        }
        Ok(pixels(w, h, data))
    })
    .sync("canvasReplace", |_, a| {
        let id = nid(a, 0)?;
        let (w, h) = (a.u32(1)?, a.u32(2)?);
        size(w, h)?;
        let bytes = if a.kind(3) == "null" {
            None
        } else {
            Some(raw(a, w, h, 3)?)
        };
        canvas::replace(doc()?, id, w, h, bytes, a.bool(4)?);
        changed();
        Ok(Value::Undefined)
    })
    .sync("bitmapDecode", |_, a| {
        let image = decode(a.bytes(0)?)?;
        Ok(pixels(image.width(), image.height(), image.into_raw()))
    })
    .sync("bitmapTransform", |_, a| {
        let (w, h) = (a.u32(0)?, a.u32(1)?);
        let (x, y) = (a.f64(3)? as i32, a.f64(4)? as i32);
        let (cw, ch) = (a.u32(5)?, a.u32(6)?);
        let (dw, dh) = (a.u32(7)?, a.u32(8)?);
        size(cw, ch)?;
        size(dw, dh)?;
        if [cw, ch, dw, dh].contains(&0) {
            return Err(invalid());
        }
        let mut image = RgbaImage::from_raw(w, h, raw(a, w, h, 2)?).ok_or_else(invalid)?;
        if (x, y, cw, ch) != (0, 0, w, h) {
            let mut crop = RgbaImage::new(cw, ch);
            imageops::replace(&mut crop, &image, -i64::from(x), -i64::from(y));
            image = crop;
        }
        if (dw, dh) != (cw, ch) {
            // imageops resizes vertically first, using a floating-point intermediate.
            size(cw, dh)?;
            let filter = match a.string(9)?.as_str() {
                "pixelated" => imageops::FilterType::Nearest,
                "medium" => imageops::FilterType::CatmullRom,
                "high" => imageops::FilterType::Lanczos3,
                _ => imageops::FilterType::Triangle,
            };
            image = imageops::resize(&image, dw, dh, filter);
        }
        if a.bool(10)? {
            imageops::flip_vertical_in_place(&mut image);
        }
        Ok(pixels(dw, dh, image.into_raw()))
    })
}
