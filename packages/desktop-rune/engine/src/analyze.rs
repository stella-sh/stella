//! `media.analyze {path, hz}`: a song's energy over time, for visuals that move with it.
//!
//! Decodes the file with symphonia on its own thread (a 3-minute MP3 takes ~0.3 s) and replies
//! `{hz, duration, level, low, high}`: `hz` frames a second, each band one number (0–255) per
//! frame. `level` is the whole mix, `low` the bass (under ~150 Hz: kick, bass line) and
//! `high` the top (over ~3 kHz: hats, cymbals, air). Each is the frame's RMS relative to the
//! song's own loudest frames, so quiet and loud masters look alike. Playback time indexes it:
//! frame `floor(time * hz)`.

use serde_json::{Value, json};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{CODEC_TYPE_NULL, DecoderOptions};
use symphonia::core::errors::Error as DecodeError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

const MAX_SECONDS: f64 = 20.0 * 60.0;

pub fn command(rid: Option<u64>, v: &Value) {
    let path = v.get("path").and_then(|p| p.as_str()).unwrap_or_default().to_owned();
    let hz = v.get("hz").and_then(|h| h.as_f64()).unwrap_or(30.0).clamp(5.0, 120.0);
    std::thread::Builder::new()
        .name("media-analyze".into())
        .spawn(move || crate::engine::reply_any_thread(rid, analyze(&path, hz)))
        .map(|_| ())
        .unwrap_or_else(|e| crate::engine::reply(rid, Err(format!("media.analyze: {e}"))));
}

/// A one-pole filter: `lp` follows the input with time constant set by `a`.
struct OnePole {
    a: f32,
    y: f32,
}

impl OnePole {
    fn new(cutoff: f32, rate: f32) -> Self {
        Self { a: 1.0 - (-2.0 * std::f32::consts::PI * cutoff / rate).exp(), y: 0.0 }
    }
    fn step(&mut self, x: f32) -> f32 {
        self.y += self.a * (x - self.y);
        self.y
    }
}

fn analyze(path: &str, hz: f64) -> Result<Value, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("{path}: {e}"))?;
    let mut hint = Hint::new();
    if let Some(ext) = std::path::Path::new(path).extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let stream = MediaSourceStream::new(Box::new(file), Default::default());
    let probed = symphonia::default::get_probe()
        .format(&hint, stream, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("unsupported audio: {e}"))?;
    let mut format = probed.format;
    let track = format.tracks().iter().find(|t| t.codec_params.codec != CODEC_TYPE_NULL).ok_or("no audio track")?;
    let rate = track.codec_params.sample_rate.ok_or("unknown sample rate")? as f32;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("unsupported codec: {e}"))?;

    let hop = (rate as f64 / hz).max(1.0);
    // Two chained poles per band give a steeper edge than one.
    let (mut lo1, mut lo2) = (OnePole::new(150.0, rate), OnePole::new(150.0, rate));
    let (mut hi1, mut hi2) = (OnePole::new(3000.0, rate), OnePole::new(3000.0, rate));
    let mut sums = [0f64; 3];
    let mut count = 0usize;
    let mut next_edge = hop;
    let mut frames: [Vec<f32>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    let mut sample_index = 0f64;
    let limit = (MAX_SECONDS * rate as f64) as u64;
    let mut total = 0u64;

    'decode: loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(DecodeError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(DecodeError::ResetRequired) => break,
            Err(e) => return Err(e.to_string()),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            Err(DecodeError::DecodeError(_)) => continue,
            Err(e) => return Err(e.to_string()),
        };
        let spec = *decoded.spec();
        let channels = spec.channels.count().max(1);
        let mut buffer = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        buffer.copy_interleaved_ref(decoded);
        for frame in buffer.samples().chunks_exact(channels) {
            let x = frame.iter().sum::<f32>() / channels as f32;
            let low = lo2.step(lo1.step(x));
            let high = x - hi2.step(hi1.step(x));
            sums[0] += (x * x) as f64;
            sums[1] += (low * low) as f64;
            sums[2] += (high * high) as f64;
            count += 1;
            sample_index += 1.0;
            if sample_index >= next_edge {
                for (band, sum) in sums.iter_mut().enumerate() {
                    frames[band].push((*sum / count.max(1) as f64).sqrt() as f32);
                    *sum = 0.0;
                }
                count = 0;
                next_edge += hop;
            }
            total += 1;
            if total >= limit {
                break 'decode;
            }
        }
    }
    if frames[0].is_empty() {
        return Err("no audio decoded".into());
    }
    let encode = |values: &[f32]| -> Vec<u8> {
        // The song's own loud frames (98th percentile) are full scale.
        let mut sorted: Vec<f32> = values.to_vec();
        sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let top = sorted[((sorted.len() - 1) as f32 * 0.98) as usize].max(1e-6);
        values.iter().map(|v| ((v / top).clamp(0.0, 1.0) * 255.0).round() as u8).collect()
    };
    Ok(json!({
        "hz": hz,
        "duration": total as f64 / rate as f64,
        "level": encode(&frames[0]),
        "low": encode(&frames[1]),
        "high": encode(&frames[2]),
    }))
}
