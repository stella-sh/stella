//! Both HTMLAudioElement and decodeAudioData read bounded, in-memory bytes.
//! Long tracks keep just one decoded packet, not minutes of uncompressed PCM.
use super::opus::{self, Opus};
use super::{MAX_SAMPLES, RATE};
use std::io::{Cursor, ErrorKind};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{Decoder as Codec, DecoderOptions};
use symphonia::core::errors::Error;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::{Hint, Probe};
use symphonia::default::formats::{IsoMp4Reader, MpaReader, WavReader};
use symphonia::default::get_codecs;

pub(super) const MAX_BYTES: usize = 12 << 20;

fn container(b: &[u8]) -> Result<&'static str, String> {
    if b.len() > MAX_BYTES {
        return Err("audio input limit".into());
    }
    if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WAVE") {
        return Ok("wav");
    }
    if b.starts_with(b"ID3") || (b.len() >= 2 && b[0] == 255 && b[1] & 0xe0 == 0xe0) {
        return Ok("mp3");
    }
    if b.get(4..8) == Some(b"ftyp") {
        check_boxes(b, 0)?;
        return Ok("m4a");
    }
    Err("invalid audio container".into())
}

// Bound the table counts before Symphonia reserves their declared capacities.
// Accept ordinary self-contained, unfragmented audio files only.
fn check_boxes(mut bytes: &[u8], depth: usize) -> Result<(), String> {
    if depth > 6 {
        return Err("nested media container".into());
    }
    let word = |s: &[u8], i: usize| -> Result<usize, String> {
        Ok(u32::from_be_bytes(
            s.get(i..i + 4)
                .ok_or("short media header")?
                .try_into()
                .unwrap(),
        ) as usize)
    };
    while !bytes.is_empty() {
        let len = word(bytes, 0)?;
        let data = bytes.get(8..len).ok_or("invalid media box")?;
        match &bytes[4..8] {
            b"moov" | b"trak" | b"mdia" | b"minf" | b"stbl" => check_boxes(data, depth + 1)?,
            b"moof" | b"mvex" => return Err("fragmented media".into()),
            b"stts" | b"stsc" | b"stco" | b"co64" if word(data, 4)? > 200_000 => {
                return Err("oversized media table".into());
            }
            b"stsz" => {
                let count = word(data, 8)?;
                let size = word(data, 4)?;
                if count > 200_000 || size > 65536 {
                    return Err("oversized sample table".into());
                }
                if size == 0 {
                    for i in 0..count {
                        if word(data, 12 + 4 * i)? > 65536 {
                            return Err("oversized media packet".into());
                        }
                    }
                }
            }
            _ => (),
        }
        bytes = &bytes[len..];
    }
    Ok(())
}

/// One audio file as 48 kHz stereo frames, whatever reads it.
enum Source {
    File(File),
    Opus(Opus),
}
struct File {
    format: Box<dyn FormatReader>,
    codec: Box<dyn Codec>,
    rate: u32,
    channels: usize,
    id: u32,
    pcm: Option<SampleBuffer<f32>>,
    pos: usize,
}
pub(super) struct Decoder {
    source: Source,
    rate: u32,
    pub duration: f64,
    current: Option<[f32; 2]>,
    next: Option<[f32; 2]>,
    // Integer source ticks per 48 kHz frame: no extra sample at the end
    // of 32 kHz AAC streams (2/3 cannot be represented exactly in binary).
    phase: u32,
}
impl File {
    /// The file and its length in seconds.
    fn open(mut bytes: Vec<u8>) -> Result<(Self, f64), String> {
        let mut hint = Hint::default();
        // Cargo unifies features with the engine's file player. Do not let
        // its broader probe open other formats through this page API.
        let kind = container(&bytes)?;
        let mut probe = Probe::default();
        match kind {
            "mp3" => {
                // ID3 artwork and tags are not needed to play the stream. Skip
                // the bounded synchsafe length instead of probing inside them.
                if bytes.starts_with(b"ID3") {
                    let size = bytes.get(6..10).ok_or("short ID3 tag")?.iter().try_fold(
                        0usize,
                        |n, &b| {
                            if b > 127 {
                                Err("invalid ID3 length")
                            } else {
                                Ok((n << 7) | b as usize)
                            }
                        },
                    )?;
                    if size + 10 >= bytes.len() {
                        return Err("invalid ID3 size".into());
                    }
                    bytes.drain(..size + 10);
                }
                probe.register_all::<MpaReader>()
            }
            "m4a" => probe.register_all::<IsoMp4Reader>(),
            _ => probe.register_all::<WavReader>(),
        }
        hint.with_extension(kind);
        let stream = MediaSourceStream::new(Box::new(Cursor::new(bytes)), Default::default());
        let options = FormatOptions {
            enable_gapless: true,
            ..Default::default()
        };
        let meta = MetadataOptions::default();
        let format = probe
            .format(&hint, stream, &options, &meta)
            .map_err(|e| e.to_string())?
            .format;
        let [track] = format.tracks() else {
            return Err("expected one audio track".into());
        };
        let id = track.id;
        let p = &track.codec_params;
        let rate = p.sample_rate.ok_or("missing sample rate")?;
        // ISO MP4 may carry the channel config only in AAC AudioSpecificConfig.
        // In that case use the decoder’s first output instead of guessing stereo.
        let channels = p.channels.map_or(0, |c| c.count());
        let base = p.time_base.ok_or("missing audio time base")?;
        let duration = p.n_frames.ok_or("missing audio duration")? as f64 / rate as f64;
        if !(8000..=96000).contains(&rate)
            || channels > 2
            || base.numer != 1
            || base.denom != rate
            || !(0.0 < duration && duration <= 1800.0)
        {
            return Err("unsupported audio format or duration".into());
        }
        let codec = get_codecs()
            .make(p, &DecoderOptions::default())
            .map_err(|e| e.to_string())?;
        let file = Self {
            format,
            codec,
            rate,
            channels,
            id,
            pcm: None,
            pos: 0,
        };
        Ok((file, duration))
    }
    fn frame(&mut self) -> Result<Option<[f32; 2]>, String> {
        for _ in 0..16 {
            if let Some(buf) = &self.pcm
                && self.pos < buf.len()
            {
                let sample = [
                    buf.samples()[self.pos],
                    buf.samples()[self.pos + self.channels - 1],
                ];
                self.pos += self.channels;
                return Ok(Some(sample));
            }
            let packet = match self.format.next_packet() {
                Ok(p) => p,
                Err(Error::IoError(e)) if e.kind() == ErrorKind::UnexpectedEof => return Ok(None),
                Err(e) => return Err(e.to_string()),
            };
            if packet.track_id() != self.id || packet.buf().len() > 65536 {
                return Err("unexpected audio packet".into());
            }
            let block = self.codec.decode(&packet).map_err(|e| e.to_string())?;
            let spec = *block.spec();
            if self.channels == 0 {
                self.channels = spec.channels.count();
            }
            if spec.rate != self.rate
                || !(1..=2).contains(&self.channels)
                || spec.channels.count() != self.channels
                || block.capacity() > 65536
            {
                return Err("audio format changed".into());
            }
            if self
                .pcm
                .as_ref()
                .is_none_or(|b| b.capacity() < self.channels * block.capacity())
            {
                self.pcm = Some(SampleBuffer::new(block.capacity() as u64, spec));
            }
            self.pcm.as_mut().unwrap().copy_interleaved_ref(block);
            self.pos = 0;
        }
        Err("empty audio packets".into())
    }
    fn seek(&mut self, time: f64) -> Result<(), String> {
        self.pcm = None;
        let ts = (time * self.rate as f64) as u64;
        let pos = self
            .format
            .seek(
                SeekMode::Accurate,
                SeekTo::TimeStamp {
                    ts,
                    track_id: self.id,
                },
            )
            .map_err(|e| e.to_string())?;
        self.codec.reset();
        let skip = ts.saturating_sub(pos.actual_ts);
        if skip > self.rate as u64 {
            return Err("imprecise media seek".into());
        }
        for _ in 0..skip {
            if self.frame()?.is_none() {
                return Ok(());
            }
        }
        Ok(())
    }
}
impl Decoder {
    pub fn open(bytes: Vec<u8>) -> Result<Self, String> {
        let (source, rate, duration) = if opus::is_container(&bytes) {
            if bytes.len() > MAX_BYTES {
                return Err("audio input limit".into());
            }
            let opus = Opus::open(&bytes)?;
            let duration = opus.length as f64 / RATE;
            (Source::Opus(opus), RATE as u32, duration)
        } else {
            let (file, duration) = File::open(bytes)?;
            let rate = file.rate;
            (Source::File(file), rate, duration)
        };
        let mut d = Self {
            source,
            rate,
            duration,
            current: None,
            next: None,
            phase: 0,
        };
        // Verify actual decodability before play() resolves; retain this packet.
        d.current = d.frame()?;
        if d.current.is_none() {
            return Err("empty audio stream".into());
        }
        d.next = d.frame()?;
        Ok(d)
    }
    fn frame(&mut self) -> Result<Option<[f32; 2]>, String> {
        match &mut self.source {
            Source::File(file) => file.frame(),
            Source::Opus(opus) => opus.frame(),
        }
    }
    fn channels(&self) -> usize {
        match &self.source {
            Source::File(file) => file.channels,
            Source::Opus(opus) => opus.channels,
        }
    }
    pub fn seek(&mut self, time: f64) -> Result<(), String> {
        self.current = None;
        self.next = None;
        self.phase = 0;
        if time >= self.duration {
            return Ok(());
        }
        match &mut self.source {
            Source::File(file) => file.seek(time)?,
            Source::Opus(opus) => opus.seek((time * RATE) as u64),
        }
        self.current = self.frame()?;
        self.next = self.frame()?;
        Ok(())
    }
    pub fn mix(&mut self, output: &mut [f32], volume: f32) -> Option<usize> {
        let mut count = 0;
        for dst in output.chunks_exact_mut(2) {
            let Some(a) = self.current else { break };
            let b = self.next.unwrap_or(a);
            let fraction = self.phase as f32 / RATE as f32;
            for i in 0..2 {
                dst[i] += (a[i] + (b[i] - a[i]) * fraction) * volume;
            }
            count += 1;
            self.phase += self.rate;
            while self.phase >= RATE as u32 {
                self.current = self.next;
                self.next = if self.current.is_some() {
                    self.frame().ok()?
                } else {
                    None
                };
                self.phase -= RATE as u32;
            }
        }
        Some(count)
    }
    pub fn decode(bytes: Vec<u8>) -> Result<Vec<Vec<u8>>, String> {
        let mut d = Self::open(bytes)?;
        let mut channels = vec![Vec::new(); d.channels()];
        let mut pcm = [0.0; 1024];
        loop {
            pcm.fill(0.0);
            let n = d.mix(&mut pcm, 1.0).ok_or("decoding failed")?;
            if n == 0 {
                return Ok(channels);
            }
            if (channels[0].len() / 4 + n) * channels.len() > MAX_SAMPLES {
                return Err("decoded audio buffer limit".into());
            }
            for frame in pcm[..n * 2].chunks_exact(2) {
                for (ch, sample) in channels.iter_mut().zip(frame) {
                    ch.extend_from_slice(&sample.to_le_bytes());
                }
            }
        }
    }
}
