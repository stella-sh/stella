//! One access unit per buffer: qtdemux supplies raw AAC and aacparse frames ADTS.
//! Keep timestamps, discontinuities, clipping and drain in GstAudioDecoder.
use gst::{glib, prelude::*, subclass::prelude::*};
use gst_audio::{prelude::*, subclass::prelude::*};
use std::sync::{LazyLock, Mutex};
use symphonia_codec_aac::AacDecoder;
use symphonia_core::{
    audio::SampleBuffer,
    codecs::{CODEC_TYPE_AAC, CodecParameters, Decoder},
    formats::Packet,
};

fn decoder(config: &[u8]) -> Option<AacDecoder> {
    let mut params = CodecParameters::new();
    params
        .for_codec(CODEC_TYPE_AAC)
        .with_extra_data(config.into());
    AacDecoder::try_new(&params, &Default::default()).ok()
}

#[derive(Default)]
struct Stream {
    codec: Option<AacDecoder>,
    adts: bool,
    header: Option<[u8; 2]>,
    output: Option<(u32, u32)>,
}

impl Stream {
    fn unpack<'a>(&mut self, data: &'a [u8]) -> Option<&'a [u8]> {
        if !self.adts {
            return Some(data);
        }
        // ISO 13818-7: single raw_data_block, with an optional 16-bit CRC.
        let &[0xff, flags, profile, layout, mid, end, blocks, ..] = data else {
            return None;
        };
        let size =
            (usize::from(layout & 3) << 11) | (usize::from(mid) << 3) | usize::from(end >> 5);
        if flags & 0xf6 != 0xf0 || blocks & 3 != 0 || size != data.len() {
            return None;
        }
        // Repack profile + 1, sampling_frequency_index and channel_configuration as ASC.
        let object_type = (profile >> 6) + 1;
        let frequency = (profile >> 2) & 15;
        let channels = ((profile & 1) << 2) | (layout >> 6);
        let config = [
            (object_type << 3) | (frequency >> 1),
            (frequency << 7) | (channels << 3),
        ];
        if self.header != Some(config) {
            self.codec = Some(decoder(&config)?);
            self.header = Some(config);
        }
        data.get(if flags & 1 == 0 { 9.. } else { 7.. })
    }

    fn decode(&mut self, data: &[u8]) -> Option<(gst::Buffer, u32, u32)> {
        let packet = Packet::new_from_slice(0, 0, 1024, self.unpack(data)?);
        let audio = self.codec.as_mut()?.decode(&packet).ok()?;
        let spec = *audio.spec();
        let mut samples = SampleBuffer::<i16>::new(audio.frames() as u64, spec);
        samples.copy_interleaved_ref(audio);
        let bytes: Vec<_> = samples
            .samples()
            .iter()
            .flat_map(|s| s.to_le_bytes())
            .collect();
        Some((
            gst::Buffer::from_mut_slice(bytes),
            spec.rate,
            spec.channels.count() as u32,
        ))
    }
}

#[derive(Default)]
pub struct Aac(Mutex<Stream>);

#[glib::object_subclass]
impl ObjectSubclass for Aac {
    const NAME: &'static str = "StellaAacDecoder";
    type Type = StellaAac;
    type ParentType = gst_audio::AudioDecoder;
}
impl ObjectImpl for Aac {}
impl GstObjectImpl for Aac {}
impl ElementImpl for Aac {
    fn metadata() -> Option<&'static gst::subclass::ElementMetadata> {
        static META: LazyLock<gst::subclass::ElementMetadata> = LazyLock::new(|| {
            gst::subclass::ElementMetadata::new(
                "Stella AAC-LC decoder",
                "Codec/Decoder/Audio",
                "Decode mono/stereo AAC-LC using Symphonia",
                "FROMYOU, LLC",
            )
        });
        Some(&META)
    }
    fn pad_templates() -> &'static [gst::PadTemplate] {
        static PADS: LazyLock<Vec<gst::PadTemplate>> = LazyLock::new(|| {
            let sink = "audio/mpeg, mpegversion=4, framed=true, stream-format=raw, channels=(int)[1,2]; \
                        audio/mpeg, mpegversion=(int){2,4}, framed=true, stream-format=adts, channels=(int)[1,2]";
            let src = "audio/x-raw, format=S16LE, layout=interleaved, rate=(int)[1,MAX], channels=(int)[1,2]";
            [
                ("sink", gst::PadDirection::Sink, sink),
                ("src", gst::PadDirection::Src, src),
            ]
            .into_iter()
            .map(|(name, direction, caps)| {
                gst::PadTemplate::new(
                    name,
                    direction,
                    gst::PadPresence::Always,
                    &caps.parse().unwrap(),
                )
                .unwrap()
            })
            .collect()
        });
        &PADS
    }
}
impl AudioDecoderImpl for Aac {
    fn set_format(&self, caps: &gst::Caps) -> Result<(), gst::LoggableError> {
        let s = caps.structure(0).unwrap();
        let mut stream = Stream::default();
        if s.get::<&str>("stream-format") == Ok("adts") {
            stream.adts = true;
        } else {
            let codec = s
                .get::<gst::Buffer>("codec_data")
                .ok()
                .and_then(|b| decoder(&b.map_readable().ok()?));
            stream.codec = Some(codec.ok_or_else(|| {
                gst::loggable_error!(gst::CAT_RUST, "Missing or unsupported AAC configuration")
            })?);
        }
        *self.0.lock().unwrap() = stream;
        Ok(())
    }
    fn flush(&self, _hard: bool) {
        if let Some(codec) = self.0.lock().unwrap().codec.as_mut() {
            codec.reset();
        }
    }
    fn handle_frame(
        &self,
        buffer: Option<&gst::Buffer>,
    ) -> Result<gst::FlowSuccess, gst::FlowError> {
        let Some(buffer) = buffer else {
            return Ok(gst::FlowSuccess::Ok);
        };
        let map = buffer.map_readable().map_err(|_| gst::FlowError::Error)?;
        let mut stream = self.0.lock().unwrap();
        let Some((output, rate, channels)) = stream.decode(&map) else {
            drop(stream);
            gst::warning!(gst::CAT_RUST, "Skipping invalid AAC frame");
            return self.obj().finish_frame(None, 1);
        };
        let changed = stream.output != Some((rate, channels));
        drop(stream);
        if changed {
            let info = gst_audio::AudioInfo::builder(gst_audio::AudioFormat::S16le, rate, channels)
                .build()
                .map_err(|_| gst::FlowError::NotNegotiated)?;
            self.obj().set_output_format(&info)?;
            self.0.lock().unwrap().output = Some((rate, channels));
        }
        self.obj().finish_frame(Some(output), 1)
    }
}

glib::wrapper! {
    pub struct StellaAac(ObjectSubclass<Aac>) @extends gst_audio::AudioDecoder, gst::Element, gst::Object;
}
fn init(plugin: &gst::Plugin) -> Result<(), glib::BoolError> {
    gst::Element::register(
        Some(plugin),
        "stellaaacdec",
        gst::Rank::MARGINAL,
        StellaAac::static_type(),
    )
}
gst::plugin_define!(
    stellaaac,
    "Stella AAC decoder",
    init,
    env!("CARGO_PKG_VERSION"),
    "MIT/X11",
    "stella",
    "Stella",
    "https://stella.sh"
);
