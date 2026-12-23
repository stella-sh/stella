//! The page can only open the default *output*. No device enumeration, sink
//! selection, capture or access to a caller-supplied URL. Drop the stream when
//! hidden: ALSA's pause is not reliable on all devices.
use super::{Mix, RATE};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample, StreamConfig};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::{Builder, JoinHandle};

/// Opening the device takes up to two seconds on Windows, so a thread of its own opens, holds and drops the stream
/// and the game keeps drawing. The graph's clock starts with the stream.
#[derive(Default)]
pub(super) struct Output {
    /// Dropping it ends the stream.
    open: Option<mpsc::Sender<()>>,
    /// The last stream's thread: the next one waits for it, so two never play the same graph.
    last: Option<JoinHandle<()>>,
    pub mix: Arc<Mutex<Mix>>,
}
impl Output {
    pub fn run(&mut self, on: bool) -> Result<(), String> {
        if !on {
            self.close();
            return Ok(());
        }
        if self.open.is_some() {
            return Ok(());
        }
        let (open, ended) = mpsc::channel::<()>();
        let last = self.last.take();
        let mix = self.mix.clone();
        let thread = Builder::new()
            .name("page-audio".into())
            .spawn(move || {
                if let Some(last) = last {
                    let _ = last.join();
                }
                // Hidden or closed again before its turn came.
                if ended.try_recv() == Err(mpsc::TryRecvError::Disconnected) {
                    return;
                }
                match start(&mix) {
                    Ok(_stream) => {
                        let _ = ended.recv();
                    }
                    // The page hears of it at its next audio call, as of a device that stops later.
                    Err(e) => {
                        eprintln!("[htmlpage] audio: {e}");
                        if let Ok(mut mix) = mix.lock() {
                            mix.failed = true;
                        }
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        self.open = Some(open);
        self.last = Some(thread);
        Ok(())
    }
    pub fn close(&mut self) {
        self.open = None;
    }
}

fn start(mix: &Arc<Mutex<Mix>>) -> Result<cpal::Stream, String> {
    let device = cpal::default_host()
        .default_output_device()
        .ok_or("no audio output")?;
    let supported = device.default_output_config().map_err(|e| e.to_string())?;
    let config = supported.config();
    if !(1..=32).contains(&config.channels) || !(8000..=384000).contains(&config.sample_rate.0) {
        return Err("unsupported audio output configuration".into());
    }
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build::<f32>(&device, &config, mix),
        SampleFormat::I16 => build::<i16>(&device, &config, mix),
        SampleFormat::U16 => build::<u16>(&device, &config, mix),
        SampleFormat::I32 => build::<i32>(&device, &config, mix),
        SampleFormat::U8 => build::<u8>(&device, &config, mix),
        _ => return Err("unsupported audio output sample format".into()),
    }?;
    stream.play().map_err(|e| e.to_string())?;
    Ok(stream)
}
fn build<T: SizedSample + FromSample<f32>>(
    device: &cpal::Device,
    config: &StreamConfig,
    mix: &Arc<Mutex<Mix>>,
) -> Result<cpal::Stream, String> {
    let data = mix.clone();
    let errors = data.clone();
    let channels = usize::from(config.channels);
    let device_rate = config.sample_rate.0;
    let mute =
        std::env::var_os("STELLA_RUNE_MUTE_AUDIO").as_deref() == Some(std::ffi::OsStr::new("1"));
    // Keep interpolation continuous across device callbacks without changing
    // the system's sample rate or the page's 48 kHz rendering clock.
    let mut pcm = [0.0f32; 2 * super::synth::FRAMES];
    let refill = move |pcm: &mut [f32]| {
        pcm.fill(0.0);
        let Ok(mut mix) = data.lock() else { return };
        // Neither a damaged media packet nor a failed render may unwind
        // across the host audio callback's foreign-function boundary.
        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| mix.render(pcm))).is_err() {
            pcm.fill(0.0);
            mix.failed = true;
        }
    };
    let mut i = pcm.len();
    let mut previous = [0.0f32; 2];
    let mut phase = device_rate;
    device
        .build_output_stream(
            config,
            move |out: &mut [T], _| {
                out.fill(T::EQUILIBRIUM);
                for frame in out.chunks_exact_mut(channels) {
                    while phase >= device_rate {
                        if i == pcm.len() {
                            refill(&mut pcm);
                            i = 0;
                        }
                        previous = [pcm[i], pcm[i + 1]];
                        i += 2;
                        phase -= device_rate;
                    }
                    if i == pcm.len() && phase > 0 {
                        refill(&mut pcm);
                        i = 0;
                    }
                    if !mute {
                        let at = |c: usize| {
                            if phase == 0 {
                                previous[c]
                            } else {
                                previous[c]
                                    + (pcm[i + c] - previous[c])
                                        * (phase as f32 / device_rate as f32)
                            }
                        };
                        if channels == 1 {
                            frame[0] = T::from_sample((at(0) + at(1)) * 0.5);
                        } else {
                            frame[0] = T::from_sample(at(0));
                            frame[1] = T::from_sample(at(1));
                        }
                    }
                    phase += RATE as u32;
                }
            },
            move |_| {
                if let Ok(mut m) = errors.lock() {
                    m.failed = true;
                }
            },
            None,
        )
        .map_err(|e| e.to_string())
}
