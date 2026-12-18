//! AVIF for everything here that decodes through the `image` crate: pictures and bitmaps in engine-drawn HTML pages, and
//! the host's image natives. The crate's own AVIF decoder links the C dav1d; this hands it Rune's.

use image::error::{DecodingError, ImageFormatHint};
use image::hooks::{register_decoding_hook, register_format_detection_hook};
use image::{ColorType, ImageDecoder, ImageError, ImageFormat, ImageResult};
use rune::image::{ImageLimits, probe_raster, raster_rgba_contain};

struct Avif {
    bytes: Vec<u8>,
    size: [u32; 2],
    pixels: Option<Vec<u8>>,
}

fn failed(e: rune::image::ImageError) -> ImageError {
    ImageError::Decoding(DecodingError::new(ImageFormatHint::Exact(ImageFormat::Avif), e.to_string()))
}

fn decode(bytes: &[u8]) -> ImageResult<([u32; 2], Vec<u8>)> {
    let (w, h, pixels) = raster_rgba_contain(bytes, u32::MAX, u32::MAX, ImageLimits::new()).map_err(failed)?;
    Ok(([w, h], pixels))
}

impl Avif {
    /// Header only; pixels too when the header can't tell which way up the picture is.
    fn open(bytes: Vec<u8>) -> ImageResult<Self> {
        if let Some(size) = probe_raster(&bytes, ImageLimits::new()).map_err(failed)?.upright_size {
            return Ok(Self { bytes, size, pixels: None });
        }
        let (size, pixels) = decode(&bytes)?;
        Ok(Self { bytes, size, pixels: Some(pixels) })
    }
}

impl ImageDecoder for Avif {
    fn dimensions(&self) -> (u32, u32) {
        (self.size[0], self.size[1])
    }

    fn color_type(&self) -> ColorType {
        ColorType::Rgba8
    }

    fn read_image(self, out: &mut [u8]) -> ImageResult<()> {
        let pixels = match self.pixels {
            Some(pixels) => pixels,
            None => decode(&self.bytes)?.1,
        };
        if pixels.len() != out.len() {
            return Err(ImageError::Decoding(DecodingError::new(ImageFormatHint::Exact(ImageFormat::Avif), "its size isn't the header's")));
        }
        out.copy_from_slice(&pixels);
        Ok(())
    }

    fn read_image_boxed(self: Box<Self>, out: &mut [u8]) -> ImageResult<()> {
        (*self).read_image(out)
    }
}

pub fn register() {
    register_format_detection_hook("avif".into(), b"\0\0\0\0ftypavif", Some(b"\0\0\0\0\xff\xff\xff\xff\xff\xff\xff\xff"));
    register_decoding_hook(
        "avif".into(),
        Box::new(|mut reader| {
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut reader, &mut bytes).map_err(ImageError::IoError)?;
            Ok(Box::new(Avif::open(bytes)?))
        }),
    );
}
