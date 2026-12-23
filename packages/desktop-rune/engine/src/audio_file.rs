//! Audio files read with Rune's own decoders (`rune-audio`, pure Rust: MP3, AAC-LC/M4A, Ogg Vorbis and
//! Opus, WebM/Matroska, FLAC, WAV, AIFF), off the engine thread. One decode answers what the OS players
//! and the hidden media page can't for every format on every OS: the clip's length, its waveform
//! (chat's audio tiles), and a WAV copy for a player that can't read the clip itself (AVPlayer on Mac
//! and iPhone has no Ogg or WebM; Symphonia, the engine's own player elsewhere, no Opus; Media
//! Foundation and GStreamer only what the system installed).
//!
//! `media.audio { path | blob, peaks?: n, wav?: out }` → `{ duration, rate, channels, peaks?, wav? }`.

use serde_json::{Value, json};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

/// Bigger files are long recordings or music: the callers' streaming paths handle those.
const MAX_FILE_BYTES: u64 = 64 << 20;
/// The same for an M4A only wanted as a WAV, which is decoded a packet at a time (an audiobook).
const MAX_STREAMED_BYTES: u64 = 256 << 20;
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
            if size > if peaks.is_none() && wav.is_some() { MAX_STREAMED_BYTES } else { MAX_FILE_BYTES } {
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
    let decoded = match (rune_audio::decode_with_options(&bytes, &options), wav) {
        (Ok(decoded), _) => decoded.audio,
        (Err(rune_audio::AudioError::MemoryLimitExceeded { .. } | rune_audio::AudioError::FramesExceeded { .. }), Some(file)) if peaks.is_none() => {
            return stream_m4a(&bytes, file);
        }
        (Err(e), _) => return Err(format!("can't decode this audio: {e}")),
    };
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
        let mut made = Wav::create(file, rate, channels as u16)?;
        made.write(decoded.samples())?;
        made.finish()?;
        out["wav"] = file.to_string_lossy().into_owned().into();
    }
    Ok(out)
}

/// An AAC M4A too long to hold decoded, written to its WAV as it is read.
fn stream_m4a(bytes: &[u8], file: &Path) -> Result<Value, String> {
    let failed = |e: &dyn std::fmt::Display| format!("can't decode this audio: {e}");
    let mut reader = rune_audio::Mp4AudioReader::new(bytes).map_err(|e| failed(&e))?;
    let info = *reader.info();
    let rune_audio::Mp4Codec::Aac { asc } = info.codec else { return Err("too long to decode here".into()) };
    let mut decoder = rune_audio::AacDecoder::from_asc(asc).map_err(|e| failed(&e))?;
    let (rate, channels) = (decoder.sample_rate(), usize::from(decoder.channels()).max(1));
    let frames_of = |ticks: u64, scale: u32| (u128::from(ticks) * u128::from(rate) / u128::from(scale.max(1))) as u64;
    // The encoder's priming at the start, and its padding after the last real frame.
    let trim = info.trim;
    let mut skip = if trim.has_itunsmpb() {
        trim.encoder_delay
    } else {
        frames_of(trim.elst_media_time.unwrap_or(0).max(0) as u64, info.media_timescale)
    };
    let mut left = trim
        .total_samples
        .or_else(|| trim.elst_segment_duration.filter(|d| *d > 0).map(|d| frames_of(d, info.movie_timescale)))
        .unwrap_or(u64::MAX);
    let mut wav = Wav::create(file, rate, channels as u16)?;
    let mut samples = Vec::new();
    while left > 0 && let Some(packet) = reader.next_sample().map_err(|e| failed(&e))? {
        samples.clear();
        // A damaged packet is its length of silence, so what follows keeps its time.
        if decoder.decode_frame(packet.data, &mut samples).is_err() {
            samples.clear();
            samples.resize(rune_audio::aac::SAMPLES_PER_FRAME * channels, 0.0);
        }
        let frames = (samples.len() / channels) as u64;
        let from = skip.min(frames);
        skip -= from;
        let take = (frames - from).min(left);
        left -= take;
        wav.write(&samples[from as usize * channels..(from + take) as usize * channels])?;
    }
    let frames = wav.finish()? / channels as u64;
    if frames == 0 {
        let _ = std::fs::remove_file(file);
        return Err("no audio decoded".into());
    }
    Ok(json!({ "duration": frames as f64 / f64::from(rate), "rate": rate, "channels": channels, "wav": file.to_string_lossy() }))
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

/// A 16-bit PCM WAV, written beside `file` and moved into place, so a reader never sees half of one.
struct Wav {
    file: PathBuf,
    part: PathBuf,
    /// None once closed: Windows moves and deletes only a closed file reliably.
    out: Option<std::io::BufWriter<std::fs::File>>,
    samples: u64,
    moved: bool,
}

const WAV_HEADER: u64 = 44;

impl Wav {
    fn create(file: &Path, rate: u32, channels: u16) -> Result<Self, String> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        let part = file.with_extension(format!("{}.part", std::process::id()));
        let out = std::fs::File::create(&part).map_err(|e| format!("{}: {e}", part.display()))?;
        let mut wav = Self { file: file.to_owned(), part, out: Some(std::io::BufWriter::with_capacity(256 << 10, out)), samples: 0, moved: false };
        let block = channels * 2;
        let mut head = Vec::with_capacity(WAV_HEADER as usize);
        // The two sizes are filled in by `finish`.
        head.extend(b"RIFF\0\0\0\0WAVEfmt ");
        head.extend(16u32.to_le_bytes());
        head.extend(1u16.to_le_bytes());
        head.extend(channels.to_le_bytes());
        head.extend(rate.to_le_bytes());
        head.extend((rate * u32::from(block)).to_le_bytes());
        head.extend(block.to_le_bytes());
        head.extend(16u16.to_le_bytes());
        head.extend(b"data\0\0\0\0");
        wav.put(&head)?;
        Ok(wav)
    }

    fn said(&self, e: &std::io::Error) -> String {
        format!("{}: {e}", self.file.display())
    }

    fn put(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.out.as_mut().map_or(Ok(()), |out| out.write_all(bytes)).map_err(|e| self.said(&e))
    }

    fn write(&mut self, samples: &[f32]) -> Result<(), String> {
        self.samples += samples.len() as u64;
        if self.samples * 2 + WAV_HEADER > u64::from(u32::MAX) {
            return Err("too long for a WAV".into());
        }
        for chunk in samples.chunks(8192) {
            let mut buf = [0u8; 16384];
            for (i, s) in chunk.iter().enumerate() {
                let v = (s.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                buf[i * 2..i * 2 + 2].copy_from_slice(&v.to_le_bytes());
            }
            self.put(&buf[..chunk.len() * 2])?;
        }
        Ok(())
    }

    /// The samples written, across channels.
    fn finish(mut self) -> Result<u64, String> {
        // `write` keeps this within the header's 32 bits.
        let data = (self.samples * 2) as u32;
        let done = (|| -> std::io::Result<()> {
            if let Some(mut out) = self.out.take() {
                out.seek(SeekFrom::Start(4))?;
                out.write_all(&(data + WAV_HEADER as u32 - 8).to_le_bytes())?;
                out.seek(SeekFrom::Start(WAV_HEADER - 4))?;
                out.write_all(&data.to_le_bytes())?;
                out.flush()?;
                out.get_ref().sync_all()?;
            }
            std::fs::rename(&self.part, &self.file)
        })();
        done.map_err(|e| self.said(&e))?;
        self.moved = true;
        Ok(self.samples)
    }
}

impl Drop for Wav {
    fn drop(&mut self) {
        if !self.moved {
            drop(self.out.take());
            let _ = std::fs::remove_file(&self.part);
        }
    }
}
