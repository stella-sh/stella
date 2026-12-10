//! Fit any captured size into the fixed, even encode size on the GPU (D3D11 video processor),
//! letterboxed in black, so a window that resizes mid-share keeps one encoder session.

use anyhow::{Context, Result, bail};
use isocast_platform_windows::{Frame, TexturePool};
use windows::Win32::Foundation::RECT;
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::Common::*;
use windows::core::Interface;

pub struct Scaler {
    device: ID3D11Device,
    context: ID3D11DeviceContext4,
    video: ID3D11VideoDevice,
    video_context: ID3D11VideoContext1,
    out: (u32, u32),
    target: ID3D11Texture2D,
    processor: Option<(u32, u32, ID3D11VideoProcessorEnumerator, ID3D11VideoProcessor, ID3D11VideoProcessorOutputView)>,
}

impl Scaler {
    pub fn new(sample: &Frame, out: (u32, u32)) -> Result<Self> {
        unsafe {
            let device = sample.texture().GetDevice()?;
            let context: ID3D11DeviceContext4 = device.GetImmediateContext()?.cast()?;
            let video: ID3D11VideoDevice = device.cast().context("D3D11 video device")?;
            let video_context: ID3D11VideoContext1 = context.cast().context("D3D11 video context")?;
            let desc = D3D11_TEXTURE2D_DESC {
                Width: out.0,
                Height: out.1,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: (D3D11_BIND_RENDER_TARGET.0 | D3D11_BIND_SHADER_RESOURCE.0) as u32,
                ..Default::default()
            };
            let mut target = None;
            device.CreateTexture2D(&desc, None, Some(&mut target))?;
            Ok(Self { device, context, video, video_context, out, target: target.context("no scale target")?, processor: None })
        }
    }


    /// The frame drawn into the encode size; `pool` hands it out as an Isocast frame.
    pub fn scale(&mut self, frame: &Frame, pool: &mut TexturePool) -> Result<Option<Frame>> {
        let (iw, ih) = (frame.width(), frame.height());
        if self.processor.as_ref().is_none_or(|p| (p.0, p.1) != (iw, ih)) {
            self.processor = None;
            self.processor = Some(self.open(iw, ih)?);
        }
        let (_, _, enumerator, processor, output) = self.processor.as_ref().expect("opened above");
        unsafe {
            let mut input = None;
            self.video.CreateVideoProcessorInputView(
                frame.texture(),
                enumerator,
                &D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC {
                    FourCC: 0,
                    ViewDimension: D3D11_VPIV_DIMENSION_TEXTURE2D,
                    Anonymous: D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC_0 { Texture2D: D3D11_TEX2D_VPIV { MipSlice: 0, ArraySlice: 0 } },
                },
                Some(&mut input),
            )?;
            let input = input.context("no input view")?;
            self.context.Wait(frame.fence(), frame.ready_value())?;
            let stream = D3D11_VIDEO_PROCESSOR_STREAM {
                Enable: true.into(),
                pInputSurface: std::mem::ManuallyDrop::new(Some(input)),
                ..Default::default()
            };
            let streams = [stream];
            let result = self.video_context.VideoProcessorBlt(processor, output, 0, &streams);
            let [mut stream] = streams;
            std::mem::ManuallyDrop::drop(&mut stream.pInputSurface);
            result.context("scale blit")?;
        }
        pool.copy(&self.target, self.out.0, self.out.1)
    }

    fn open(&self, iw: u32, ih: u32) -> Result<(u32, u32, ID3D11VideoProcessorEnumerator, ID3D11VideoProcessor, ID3D11VideoProcessorOutputView)> {
        let (ow, oh) = self.out;
        unsafe {
            let enumerator = self.video.CreateVideoProcessorEnumerator(&D3D11_VIDEO_PROCESSOR_CONTENT_DESC {
                InputFrameFormat: D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE,
                InputFrameRate: DXGI_RATIONAL { Numerator: 60, Denominator: 1 },
                InputWidth: iw,
                InputHeight: ih,
                OutputFrameRate: DXGI_RATIONAL { Numerator: 60, Denominator: 1 },
                OutputWidth: ow,
                OutputHeight: oh,
                Usage: D3D11_VIDEO_USAGE_OPTIMAL_QUALITY,
            })?;
            let support = enumerator.CheckVideoProcessorFormat(DXGI_FORMAT_B8G8R8A8_UNORM)?;
            if support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_INPUT.0 as u32 == 0 || support & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT.0 as u32 == 0 {
                bail!("the GPU's video processor can't scale BGRA");
            }
            let processor = self.video.CreateVideoProcessor(&enumerator, 0)?;
            let mut output = None;
            self.video.CreateVideoProcessorOutputView(
                &self.target,
                &enumerator,
                &D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC {
                    ViewDimension: D3D11_VPOV_DIMENSION_TEXTURE2D,
                    Anonymous: D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC_0 { Texture2D: D3D11_TEX2D_VPOV { MipSlice: 0 } },
                },
                Some(&mut output),
            )?;
            let scale = (ow as f64 / iw as f64).min(oh as f64 / ih as f64);
            let (dw, dh) = (((iw as f64 * scale).round() as i32).min(ow as i32), ((ih as f64 * scale).round() as i32).min(oh as i32));
            let (dx, dy) = ((ow as i32 - dw) / 2, (oh as i32 - dh) / 2);
            let ctx = &self.video_context;
            ctx.VideoProcessorSetStreamFrameFormat(&processor, 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
            ctx.VideoProcessorSetStreamAutoProcessingMode(&processor, 0, false);
            ctx.VideoProcessorSetStreamColorSpace1(&processor, 0, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
            ctx.VideoProcessorSetOutputColorSpace1(&processor, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709);
            ctx.VideoProcessorSetStreamSourceRect(&processor, 0, true, Some(&RECT { left: 0, top: 0, right: iw as i32, bottom: ih as i32 }));
            ctx.VideoProcessorSetStreamDestRect(&processor, 0, true, Some(&RECT { left: dx, top: dy, right: dx + dw, bottom: dy + dh }));
            ctx.VideoProcessorSetOutputTargetRect(&processor, true, Some(&RECT { left: 0, top: 0, right: ow as i32, bottom: oh as i32 }));
            let black = D3D11_VIDEO_COLOR { Anonymous: D3D11_VIDEO_COLOR_0 { RGBA: D3D11_VIDEO_COLOR_RGBA { R: 0.0, G: 0.0, B: 0.0, A: 1.0 } } };
            ctx.VideoProcessorSetOutputBackgroundColor(&processor, false, &black);
            let _ = &self.device;
            Ok((iw, ih, enumerator, processor, output.context("no output view")?))
        }
    }
}

/// The encode size for a captured size: at most `max_height` tall (and 16:9 of it wide), even.
pub fn fit(w: u32, h: u32, max_height: u32) -> (u32, u32) {
    let max_width = max_height * 16 / 9;
    let scale = 1f64.min(max_height as f64 / h as f64).min(max_width as f64 / w as f64);
    let even = |v: f64| ((v.floor() as u32) & !1).max(2);
    (even(w as f64 * scale), even(h as f64 * scale))
}