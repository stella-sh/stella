//! Audio files read with Rune's own decoders (`rune-audio`, pure Rust: MP3, AAC-LC/M4A, Ogg Vorbis and
//! Opus, WebM/Matroska, FLAC, WAV, AIFF), off the engine thread. One decode answers what the OS players
//! and the hidden media page can't for every format on every OS: the clip's length, its waveform
//! (chat's audio tiles), and a WAV copy for a player that can't read the clip itself (AVPlayer on Mac
//! and iPhone has no Ogg or WebM; Symphonia, the engine's own player elsewhere, no Opus; Media
//! Foundation and GStreamer only what the system installed).
//!
//! `media.audio { path | blob, peaks?: n, wav?: out }` → `{ duration, rate, channels, peaks?, wav? }`.

use serde_json::{Value, json};
use std::io::Write;
use std::path::{Path, PathBuf};

/// Bigger files are long recordings or music: the callers' streaming paths handle those.
const MAX_FILE_BYTES: u64 = 64 << 20;
/// Decoded interleaved `f32` held at once (about 8 minutes of 48 kHz stereo, 16 of mono).
const MAX_DECODED_BYTES: usize = 160 << 20;

pub fn command(rid: Option<u64>, v: &Value) {
    let source = if let Some(blob) = v.get("blob").and_then(Value::as_u64) {
        match crate::engine::read(|e| e.blobs.get(&(blob as u32)).cloned()) {
            Some(bytes) => Source::Bytes(bytes.to_vec()),
            None => return crate::engine::reply(rid, Err("media.audio: no such blob".into())),
        }
    } else {
        Source::Path(v.get("path").and_then(Value::as_str).unwrap_or_default().to_owned())
    };
    let peaks = v.get("peaks").and_then(Value::as_u64).map(|n| n.clamp(1, 4096) as usize);
    let wav = v.get("wav").and_then(Value::as_str).filter(|s| !s.is_empty()).map(PathBuf::from);
    std::thread::Builder::new()
        .name("media-audio".into())
        .spawn(move || crate::engine::reply_any_thread(rid, read(source, peaks, wav.as_deref())))
        .map(|_| ())
        .unwrap_or_else(|e| crate::engine::reply(rid, Err(format!("media.audio: {e}"))));
}

enum Source {
    Path(String),
    Bytes(Vec<u8>),
}

fn read(source: Source, peaks: Option<usize>, wav: Option<&Path>) -> Result<Value, String> {
    let bytes = match source {
        Source::Bytes(bytes) => bytes,
        Source::Path(path) => {
            let path = path.strip_prefix("file://").unwrap_or(&path);
            let size = std::fs::metadata(path).map_err(|e| format!("{path}: {e}"))?.len();
            if size > MAX_FILE_BYTES {
                return Err(format!("{path}: too large to decode here"));
            }
            std::fs::read(path).map_err(|e| format!("{path}: {e}"))?
        }
    };
    let options = rune_audio::DecodeOptions {
        limits: rune_audio::DecodeLimits { max_bytes: MAX_DECODED_BYTES, ..Default::default() },
        apply_trim: true,
        skip_corrupt_packets: true,
    };
    let decoded = rune_audio::decode_with_options(&bytes, &options).map_err(|e| format!("can't decode this audio: {e}"))?.audio;
    drop(bytes);
    let rate = decoded.sample_rate();
    let channels = usize::from(decoded.channels()).max(1);
    let frames = decoded.frame_count();
    if frames == 0 || rate == 0 {
        return Err("no audio decoded".into());
    }
    let mut out = json!({ "duration": frames as f64 / f64::from(rate), "rate": rate, "channels": channels });
    if let Some(count) = peaks {
        out["peaks"] = peaks_of(decoded.samples(), channels, count).into();
    }
    if let Some(file) = wav {
        write_wav(file, rate, channels as u16, decoded.samples())?;
        out["wav"] = file.to_string_lossy().into_owned().into();
    }
    Ok(out)
}

/// Loudness (RMS of the channels' mix) in `count` equal slices, the loudest at 1.
fn peaks_of(samples: &[f32], channels: usize, count: usize) -> Vec<f64> {
    let frames = samples.len() / channels;
    let per = (frames / count).max(1);
    let mut buckets = Vec::with_capacity(count.min(frames));
    let mut start = 0;
    while start < frames && buckets.len() < count {
        let end = (start + per).min(frames);
        let mut total = 0f64;
        for frame in samples[start * channels..end * channels].chunks_exact(channels) {
            let x = f64::from(frame.iter().sum::<f32>()) / channels as f64;
            total += x * x;
        }
        buckets.push((total / (end - start) as f64).sqrt());
        start = end;
    }
    let loudest = buckets.iter().copied().fold(0f64, f64::max);
    if loudest > 0.0 {
        for b in &mut buckets {
            *b = ((*b / loudest).min(1.0) * 1000.0).round() / 1000.0;
        }
    }
    buckets
}

/// 16-bit PCM WAV, written beside `file` and moved into place, so a reader never sees half of one.
fn write_wav(file: &Path, rate: u32, channels: u16, samples: &[f32]) -> Result<(), String> {
    let data = u32::try_from(samples.len() * 2).ok().filter(|n| *n <= u32::MAX - 36).ok_or("too long for a WAV")?;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let part = file.with_extension(format!("{}.part", std::process::id()));
    let written = (|| -> std::io::Result<()> {
        let mut w = std::io::BufWriter::with_capacity(256 << 10, std::fs::File::create(&part)?);
        let block = channels * 2;
        w.write_all(b"RIFF")?;
        w.write_all(&(36 + data).to_le_bytes())?;
        w.write_all(b"WAVEfmt ")?;
        w.write_all(&16u32.to_le_bytes())?;
        w.write_all(&1u16.to_le_bytes())?;
        w.write_all(&channels.to_le_bytes())?;
        w.write_all(&rate.to_le_bytes())?;
        w.write_all(&(rate * u32::from(block)).to_le_bytes())?;
        w.write_all(&block.to_le_bytes())?;
        w.write_all(&16u16.to_le_bytes())?;
        w.write_all(b"data")?;
        w.write_all(&data.to_le_bytes())?;
        for chunk in samples.chunks(8192) {
            let mut buf = [0u8; 16384];
            for (i, s) in chunk.iter().enumerate() {
                let v = (s.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                buf[i * 2..i * 2 + 2].copy_from_slice(&v.to_le_bytes());
            }
            w.write_all(&buf[..chunk.len() * 2])?;
        }
        w.into_inner().map_err(|e| e.into_error())?.sync_all()
    })();
    let moved = written.and_then(|()| std::fs::rename(&part, file));
    if let Err(e) = moved {
        let _ = std::fs::remove_file(&part);
        return Err(format!("{}: {e}", file.display()));
    }
    Ok(())
}