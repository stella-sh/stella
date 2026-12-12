//! The shared-memory path uses one reusable scaler and I420 buffer. OpenH264
//! is built in: neither FFmpeg, a plugin registry nor a GPU is a prerequisite.
use super::video::{Format, Frame};
use anyhow::{Result, ensure};
use fast_image_resize::{
    FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer,
    images::{Image, ImageRef},
};
use openh264::{
    OpenH264API, Timestamp,
    encoder::{
        BitRate, Encoder, EncoderConfig, FrameRate, IntraFramePeriod, Level, Profile, RateControlMode, UsageType,
        VuiConfig,
    },
    formats::YUVSlices,
};
use yuv::{YuvChromaSubsampling, YuvConversionMode, YuvPlanarImageMut, YuvRange, YuvStandardMatrix};

pub struct Scale {
    pub yuv: YuvPlanarImageMut<'static, u8>,
    resizer: Resizer,
    packed: Vec<u8>,
    scaled: Vec<u8>,
    letterbox: Vec<u8>,
}
impl Scale {
    pub fn new(w: u32, h: u32) -> Self {
        Self {
            yuv: YuvPlanarImageMut::alloc(w, h, YuvChromaSubsampling::Yuv420),
            resizer: Resizer::new(),
            packed: vec![],
            scaled: vec![],
            letterbox: vec![],
        }
    }
    pub fn update(&mut self, frame: &Frame, (x, y, w, h): (u32, u32, u32, u32)) -> Result<()> {
        let (iw, ih) = frame.size();
        let (ow, oh) = (self.yuv.width, self.yuv.height);
        let (pixels, stride) = frame.pixels()?;
        let [_, order, depth, _] = frame.format.to_le_bytes(); // DRM XR24, XB30, etc.
        let convert = if order == b'B' {
            yuv::rgba_to_yuv420
        } else {
            yuv::bgra_to_yuv420
        };
        let mut data = pixels;
        if depth == b'3' || stride != iw * 4 {
            self.packed.resize((iw * ih * 4) as usize, 0);
            for (src, dst) in pixels
                .chunks_exact(stride as usize)
                .zip(self.packed.chunks_exact_mut(iw as usize * 4))
            {
                if depth == b'3' {
                    for (p, d) in src.as_chunks::<4>().0.iter().zip(dst.as_chunks_mut::<4>().0) {
                        let px = u32::from_le_bytes(*p);
                        d.copy_from_slice(&[(px >> 2) as u8, (px >> 12) as u8, (px >> 22) as u8, 255]);
                    }
                } else {
                    dst.copy_from_slice(&src[..dst.len()]);
                }
            }
            data = &self.packed;
        }
        if (iw, ih) != (w, h) {
            let input = ImageRef::new(iw, ih, data, PixelType::U8x4)?;
            self.scaled.resize((w * h * 4) as usize, 0);
            let mut output = Image::from_slice_u8(w, h, &mut self.scaled, PixelType::U8x4)?;
            self.resizer.resize(
                &input,
                &mut output,
                &ResizeOptions {
                    algorithm: ResizeAlg::Convolution(FilterType::Hamming),
                    mul_div_alpha: false,
                    ..Default::default()
                },
            )?;
            data = &self.scaled;
        }
        if (w, h) != (ow, oh) {
            self.letterbox.resize((ow * oh * 4) as usize, 0);
            self.letterbox.fill(0);
            for (src, dst) in data
                .chunks_exact((w * 4) as usize)
                .zip(self.letterbox.chunks_exact_mut((ow * 4) as usize).skip(y as usize))
            {
                dst[(x * 4) as usize..((x + w) * 4) as usize].copy_from_slice(src);
            }
            data = &self.letterbox;
        }
        convert(
            &mut self.yuv,
            data,
            ow * 4,
            YuvRange::Limited,
            YuvStandardMatrix::Bt709,
            YuvConversionMode::Fast,
        )?;
        Ok(())
    }
}
pub struct Software {
    pub scale: Scale,
    encoder: Encoder,
    started: std::time::Instant,
    initialized: bool,
}
impl Software {
    pub fn new(format: Format) -> Result<Self> {
        let config = EncoderConfig::new()
            .bitrate(BitRate::from_bps(format.bps()))
            .max_frame_rate(FrameRate::from_hz(format.fps as f32))
            .usage_type(UsageType::ScreenContentRealTime)
            .profile(Profile::Baseline)
            .level(Level::Level_4_0)
            .rate_control_mode(RateControlMode::Bitrate)
            .adaptive_quantization(false)
            .background_detection(false)
            .skip_frames(true)
            .intra_frame_period(IntraFramePeriod::from_num_frames(format.fps * 4))
            .vui(VuiConfig::bt709());
        Ok(Self {
            scale: Scale::new(format.width, format.height),
            encoder: Encoder::with_api_config(OpenH264API::from_source(), config)?,
            started: std::time::Instant::now(),
            initialized: false,
        })
    }
    pub fn encode(&mut self, key: bool) -> Result<Vec<u8>> {
        if key && self.initialized {
            self.encoder.force_intra_frame();
        }
        let p = self.scale.yuv.to_fixed();
        let input = YUVSlices::new(
            (p.y_plane, p.u_plane, p.v_plane),
            (p.width as usize, p.height as usize),
            (p.y_stride as usize, p.u_stride as usize, p.v_stride as usize),
        );
        let data = self
            .encoder
            .encode_at(
                &input,
                Timestamp::from_millis(self.started.elapsed().as_millis() as u64),
            )?
            .to_vec();
        self.initialized = true;
        Ok(data)
    }
    pub fn rate(&mut self, bps: u32) -> Result<()> {
        use openh264_sys2::{ENCODER_OPTION_BITRATE, SBitrateInfo, SPATIAL_LAYER_ALL};
        let mut info = SBitrateInfo {
            iLayer: SPATIAL_LAYER_ALL,
            iBitrate: bps as i32,
        };
        // OpenH264 copies this option synchronously. Never change dimensions or
        // other properties the Rust wrapper caches, nor exceed the initial cap.
        let status = unsafe {
            self.encoder
                .raw_api()
                .set_option(ENCODER_OPTION_BITRATE, (&raw mut info).cast())
        };
        ensure!(status == 0, "OpenH264 bitrate change failed: {status}");
        Ok(())
    }
}
