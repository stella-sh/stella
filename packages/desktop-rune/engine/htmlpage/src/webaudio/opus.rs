//! Opus in Ogg or WebM, read packet by packet with Rune's own decoder (Symphonia has none). Like the other formats, a
//! long track keeps its file and one decoded packet.
use rune_audio::{
    DecodeLimits, EbmlCodec, EbmlReader, OggPacketReader, OpusDecoder, parse_opus_head,
    parse_opus_packet,
};
use std::ops::Range;

/// Opus always plays at 48 kHz.
const HZ: u64 = 48_000;
/// What a decoder needs to hear before a seek target to sound right (RFC 7845: at least 80 ms).
const PREROLL: u64 = HZ * 80 / 1000;
/// Another codec in the same containers, which the web player may know.
pub(super) const OTHER_CODEC: &str = "audio codec in Ogg or WebM";

struct Packet {
    bytes: Range<usize>,
    /// First sample it decodes to, counted from the start of the stream.
    at: u64,
}
pub(super) struct Opus {
    data: Vec<u8>,
    packets: Vec<Packet>,
    decoder: OpusDecoder,
    pub channels: usize,
    /// Samples to play once the encoder's lead-in is dropped.
    pub length: u64,
    lead_in: u64,
    next: usize,
    skip: usize,
    played: u64,
    pcm: Vec<f32>,
    pos: usize,
}

pub(super) fn is_container(b: &[u8]) -> bool {
    b.starts_with(b"OggS") || b.starts_with(&[0x1a, 0x45, 0xdf, 0xa3])
}

impl Opus {
    pub fn open(bytes: &[u8]) -> Result<Self, String> {
        let limits = DecodeLimits {
            max_bytes: super::decoder::MAX_BYTES,
            ..Default::default()
        };
        let mut data = Vec::with_capacity(bytes.len());
        let mut packets = Vec::new();
        let mut end = 0u64;
        let mut push = |packet: &[u8]| -> Result<u64, String> {
            let samples = parse_opus_packet(packet)
                .map_err(|e| format!("{e:?}"))?
                .total_samples_48k();
            let from = data.len();
            data.extend_from_slice(packet);
            packets.push(Packet {
                bytes: from..data.len(),
                at: end,
            });
            end += u64::from(samples);
            Ok(end)
        };
        // How far the container says to play, when it cuts the last packet short.
        let mut last = None;
        let mut cut = 0u64;
        let head = if bytes.starts_with(b"OggS") {
            let mut reader = OggPacketReader::with_limits(bytes, limits);
            let mut next = || reader.next_packet().map_err(|e| e.to_string());
            let first = next()?.ok_or("empty audio stream")?;
            if !first.data.starts_with(b"OpusHead") {
                return Err(OTHER_CODEC.into());
            }
            let head = parse_opus_head(&first.data).map_err(|e| e.to_string())?;
            let mut tags = true;
            while let Some(packet) = next()? {
                if packet.serial != first.serial {
                    return Err("expected one audio track".into());
                }
                if std::mem::take(&mut tags) {
                    continue;
                }
                push(&packet.data)?;
                last = packet.granule_position.or(last);
            }
            head
        } else {
            let mut reader = EbmlReader::with_limits(bytes, limits).map_err(|e| e.to_string())?;
            let track = match reader.tracks() {
                [track] => *track,
                _ => return Err("expected one audio track".into()),
            };
            if track.codec != EbmlCodec::Opus {
                return Err(OTHER_CODEC.into());
            }
            let head = parse_opus_head(track.codec_private).map_err(|e| e.to_string())?;
            while let Some(packet) = reader.next_packet().map_err(|e| e.to_string())? {
                if packet.track_number == track.track_number {
                    push(packet.data)?;
                    cut = packet
                        .discard_padding
                        .map_or(0, |ns| ns.max(0) as u64 * HZ / 1_000_000_000);
                }
            }
            head
        };
        let lead_in = u64::from(head.pre_skip);
        let length = last
            .map_or(end - cut.min(end), |granule| granule.min(end))
            .saturating_sub(lead_in);
        if !(1..=2).contains(&head.channels) || length == 0 || length > 1800 * HZ {
            return Err("unsupported audio format or duration".into());
        }
        Ok(Self {
            decoder: OpusDecoder::from_head(head).map_err(|e| e.to_string())?,
            channels: head.channels.into(),
            data,
            packets,
            length,
            lead_in,
            next: 0,
            skip: lead_in as usize,
            played: 0,
            pcm: Vec::new(),
            pos: 0,
        })
    }
    pub fn frame(&mut self) -> Result<Option<[f32; 2]>, String> {
        if self.played >= self.length {
            return Ok(None);
        }
        loop {
            let left = (self.pcm.len() - self.pos) / self.channels;
            let skip = self.skip.min(left);
            self.skip -= skip;
            self.pos += skip * self.channels;
            if left > skip {
                let pair = [self.pcm[self.pos], self.pcm[self.pos + self.channels - 1]];
                self.pos += self.channels;
                self.played += 1;
                return Ok(Some(pair));
            }
            let Some(packet) = self.packets.get(self.next) else {
                return Ok(None);
            };
            self.next += 1;
            self.pcm.clear();
            self.pos = 0;
            self.decoder
                .decode_packet(&self.data[packet.bytes.clone()], &mut self.pcm)
                .map_err(|e| e.to_string())?;
        }
    }
    pub fn seek(&mut self, sample: u64) {
        let target = sample.min(self.length) + self.lead_in;
        let from = target.saturating_sub(PREROLL);
        self.next = self
            .packets
            .partition_point(|p| p.at <= from)
            .saturating_sub(1);
        self.skip = (target - self.packets[self.next].at) as usize;
        self.played = sample;
        self.decoder.reset();
        self.pcm.clear();
        self.pos = 0;
    }
}
