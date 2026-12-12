//! AAC-LC for recordings, from Media Foundation's encoder (Isocast's wrapper).

use anyhow::Result;
use isocast_engine::LiveAudioSpec;
use isocast_platform_windows::MfAacEncoder;

use crate::record::AacEncode;

struct Mf(MfAacEncoder);

impl AacEncode for Mf {
    fn priming(&self) -> u32 {
        self.0.delay()
    }

    fn encode(&mut self, interleaved: &[f32]) -> Result<()> {
        while !self.0.try_encode(interleaved)? {
            self.0.drain_ready()?;
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        Ok(())
    }

    fn receive(&mut self) -> Result<Option<(Vec<u8>, u64, u32)>> {
        Ok(self.0.receive()?.map(|p| (p.data, p.dts_samples, p.samples)))
    }

    fn finish(&mut self) -> Result<()> {
        self.0.finish().map(|_| ())
    }
}

pub fn open() -> Result<Box<dyn AacEncode>> {
    Ok(Box::new(Mf(MfAacEncoder::new(&LiveAudioSpec { channels: 2, bitrate_kbps: 160 })?)))
}