//! The share's sound through Isocast's process loopback: one window's app, or everything the
//! computer plays except Stella's own process tree (so the call isn't sent back to itself),
//! encoded as 48 kHz stereo Opus in 20 ms packets.

use std::sync::Mutex;

use anyhow::{Context, Result, bail};
use isocast_engine::{AudioSink, Platform};
use isocast_platform_windows::{Capture, WindowsPlatform};

use crate::rtc::{Media, MediaSender};

const FRAME: usize = 960;
const CHANNELS: usize = 2;

pub struct AudioShare {
    _capture: Capture,
    pub description: String,
}

struct Encoder {
    opus: opus2::Encoder,
    pending: Vec<f32>,
    rtp: u64,
    packet: Vec<u8>,
}

pub enum AudioFrom<'a> {
    App(&'a str),
    AllExcept(Option<&'a str>),
}

pub fn start(from: AudioFrom<'_>, sender: MediaSender, log: impl Fn(String) + Send + Sync + 'static) -> Result<AudioShare> {
    let mut opus = opus2::Encoder::new(48_000, opus2::Channels::Stereo, opus2::Application::Audio).context("Opus encoder")?;
    opus.set_bitrate(opus2::Bitrate::Bits(64_000)).context("Opus bitrate")?;
    let encoder = std::sync::Arc::new(Mutex::new(Encoder { opus, pending: Vec::with_capacity(FRAME * CHANNELS * 4), rtp: 0, packet: vec![0; 4000] }));
    let gap = encoder.clone();
    let sink = AudioSink {
        samples: Box::new(move |samples, _at| {
            let mut e = encoder.lock().unwrap_or_else(|e| e.into_inner());
            e.pending.extend_from_slice(samples);
            while e.pending.len() >= FRAME * CHANNELS {
                let Encoder { opus, pending, rtp, packet } = &mut *e;
                match opus.encode_float(&pending[..FRAME * CHANNELS], packet) {
                    Ok(n) => sender.send(Media::Audio { data: packet[..n].to_vec(), rtp_48k: *rtp }),
                    Err(error) => eprintln!("stella-screen-share: opus: {error}"),
                }
                pending.drain(..FRAME * CHANNELS);
                *rtp += FRAME as u64;
            }
        }),
        report_gap: Box::new(move |_at, duration| {
            let mut e = gap.lock().unwrap_or_else(|e| e.into_inner());
            e.rtp += (duration.as_secs_f64() * 48_000.0) as u64;
        }),
        stopped: Box::new(move |reason| log(format!("share audio stopped: {reason}"))),
    };
    let platform = WindowsPlatform::default();
    let (capture, channels, description) = match from {
        AudioFrom::App(exe) => {
            let (capture, channels) = platform.capture_application_audio(exe, sink)?;
            (capture, channels, format!("app {exe}"))
        }
        AudioFrom::AllExcept(exclude) => {
            let exclude: Vec<String> = exclude.map(str::to_owned).into_iter().collect();
            let (capture, channels) = platform.capture_system_audio(&exclude, sink, true)?;
            (capture, channels, format!("all apps except {exclude:?} and this helper"))
        }
    };
    if channels as usize != CHANNELS {
        bail!("share audio: {channels} channels, expected stereo");
    }
    Ok(AudioShare { _capture: capture, description })
}