//! Audio bridge for a WebGL page on its VM thread. Activation and visibility
//! come only from PageHost; neither is a callable JS native. The audio queue
//! reads PCM without entering JS or retaining pointers into the JS heap.
mod coreaudio;
mod synth;

use coreaudio::{Decoder, Output};
use std::cell::RefCell;
use std::sync::MutexGuard;
use stella_jsvm::{JsError, Module, Value};
use synth::Voice;

const RATE: f64 = 48_000.0;
const MAX_SAMPLES: usize = 4 * 1024 * 1024;
const MAX_VOICES: usize = 32;
const MAX_TRACKS: usize = 2;

struct Track {
    id: u32,
    decoder: Decoder,
    volume: f32,
    looping: bool,
    playing: bool,
    ended: bool,
    time: f64,
}
impl Track {
    fn seek(&mut self, value: f64) -> Result<(), String> {
        if !value.is_finite() {
            return Err("invalid audio time".into());
        }
        self.time = value.clamp(0.0, self.decoder.duration);
        self.decoder.seek(self.time)?;
        self.ended = false;
        Ok(())
    }
    fn render(&mut self, output: &mut [f32]) -> bool {
        if !self.playing {
            return true;
        }
        let mut rest = output;
        // Carry over a partial final buffer without adding a silent block at a
        // loop boundary. Cap reads even if a malformed stream makes no progress.
        for _ in 0..4 {
            let Some(n) = self.decoder.mix(rest, self.volume) else {
                return false;
            };
            if n == 0 {
                if self.looping {
                    if self.seek(0.0).is_err() {
                        return false;
                    }
                    continue;
                }
                self.ended = true;
                self.playing = false;
                self.time = self.decoder.duration;
                return true;
            }
            self.time = (self.time + n as f64 / RATE).min(self.decoder.duration);
            rest = &mut rest[n * 2..];
            if rest.is_empty() {
                return true;
            }
        }
        false
    }
}

#[derive(Default)]
struct Mix {
    failed: bool,
    context: bool,
    suspended: bool,
    frame: u64,
    voices: Vec<Voice>,
    tracks: Vec<Track>,
}
impl Mix {
    fn time(&self) -> f64 {
        self.frame as f64 / RATE
    }
    fn running(&self) -> bool {
        self.context && !self.suspended
    }
    fn render(&mut self, output: &mut [f32]) {
        if self.failed {
            return;
        }
        if self.running() {
            self.voices
                .retain_mut(|voice| voice.render(self.frame, output));
            self.frame += (output.len() / 2) as u64;
        }
        for track in &mut self.tracks {
            if !track.render(output) {
                self.failed = true;
            }
        }
        for sample in output {
            *sample = if sample.is_finite() {
                sample.clamp(-1.0, 1.0)
            } else {
                0.0
            };
        }
    }
}

#[derive(Default)]
struct Session {
    output: Output,
    activated: bool,
    visible: bool,
}
impl Session {
    fn mix(&self) -> Result<MutexGuard<'_, Mix>, String> {
        let mix = self.output.mix.lock().map_err(|_| "audio unavailable")?;
        if mix.failed {
            return Err("audio playback failed".into());
        }
        Ok(mix)
    }
    fn allowed(&self) -> bool {
        self.activated && self.visible
    }
    fn update(&mut self) -> Result<(), String> {
        let mix = self.mix()?;
        let run = self.allowed() && (mix.running() || mix.tracks.iter().any(|t| t.playing));
        let empty = !mix.context && mix.tracks.is_empty();
        drop(mix);
        if empty {
            self.output.close();
            return Ok(());
        }
        self.output.run(run)
    }
}
thread_local! { static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) }; }

pub(crate) fn enable() {
    SESSION.set(Some(Session {
        visible: true,
        ..Session::default()
    }));
}
pub(crate) fn destroy() {
    SESSION.set(None);
}
fn transition(f: impl FnOnce(&mut Session)) {
    let result = SESSION.with_borrow_mut(|s| {
        let Some(s) = s else { return Ok(()) };
        f(s);
        s.update()
    });
    if let Err(reason) = result {
        fail(reason);
    }
}
pub(crate) fn activate() {
    transition(|s| s.activated |= s.visible);
}
pub(crate) fn visibility(shown: bool) {
    transition(|s| s.visible = shown);
}
fn fail(reason: String) -> JsError {
    destroy();
    crate::host::fail(format!("unsupported: audio {reason}"));
    JsError::named("NotSupportedError", reason)
}
fn call(f: impl FnOnce(&mut Session) -> Result<Value, String>) -> Result<Value, JsError> {
    SESSION
        .with_borrow_mut(|s| {
            s.as_mut()
                .ok_or_else(|| "unavailable".to_owned())
                .and_then(f)
        })
        .map_err(fail)
}

fn media_bytes(src: &str) -> Result<Vec<u8>, String> {
    let Some((header, _)) = src.split_once(',') else {
        return Err("inline media required".into());
    };
    if src.len() > 16 * 1024 * 1024 || header.len() > 64 {
        return Err("inline media length".into());
    }
    let typ = header.to_ascii_lowercase();
    if !matches!(
        typ.as_str(),
        "data:audio/mp4;base64"
            | "data:audio/x-m4a;base64"
            | "data:audio/mpeg;base64"
            | "data:audio/wav;base64"
    ) {
        return Err("inline audio format".into());
    }
    let b = crate::net::data_url(src).map_err(|_| "invalid audio data")?;
    let valid = match typ.as_str() {
        "data:audio/wav;base64" => b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WAVE"),
        "data:audio/mpeg;base64" => {
            b.starts_with(b"ID3") || (b.len() >= 2 && b[0] == 255 && b[1] & 0xe0 == 0xe0)
        }
        _ => b.get(4..8) == Some(b"ftyp"),
    };
    if !valid {
        return Err("invalid audio container".into());
    }
    Ok(b)
}

pub(crate) fn natives(m: Module) -> Module {
    m.sync("audioAllowed", |_, _| call(|s| Ok(s.allowed().into())))
        .sync("audioContext", |_, a| {
            let op = a.string(0)?;
            call(|s| {
                let mut m = s.mix()?;
                match op.as_str() {
                    "create" if !m.context => {
                        m.context = true;
                        m.frame = 0;
                        m.suspended = false;
                    }
                    "resume" if m.context => m.suspended = false,
                    "suspend" if m.context => m.suspended = true,
                    "close" => {
                        m.context = false;
                        m.voices.clear();
                    }
                    "running" => return Ok((m.running() && s.allowed()).into()),
                    "time" => return Ok(m.time().into()),
                    _ => return Err("unsupported AudioContext operation".into()),
                }
                drop(m);
                s.update()?;
                Ok(Value::Undefined)
            })
        })
        .sync("audioVoice", |_, a| {
            let (id, wave, looping, start, filter) =
                (a.u32(0)?, a.u32(1)?, a.bool(2)?, a.f64(3)?, a.u32(4)?);
            let raw = a.bytes(5)?;
            let events = a.bytes(6)?;
            call(|s| {
                let m = s.mix()?;
                if !m.context
                    || m.voices.len() >= MAX_VOICES
                    || m.voices.iter().any(|v| v.id == id)
                    || raw.len() % 4 != 0
                    || raw.len() / 4 + m.voices.iter().map(|v| v.samples.len()).sum::<usize>()
                        > MAX_SAMPLES
                    || events.len() % 40 != 0
                    || events.len() > 40 * 1024
                {
                    return Err("voice or buffer limit".into());
                }
                let now = m.time();
                // Only this page thread can add sources. Copy and validate the
                // caller’s PCM outside the render lock.
                drop(m);
                let samples = raw
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .copied()
                    .map(f32::from_le_bytes)
                    .collect();
                let mut v = Voice::new(id, now, wave, samples, looping, start, filter)?;
                for event in events.as_chunks::<40>().0 {
                    let mut fields = [0.0_f64; 5];
                    for (field, bytes) in fields.iter_mut().zip(event.as_chunks::<8>().0) {
                        *field = f64::from_le_bytes(*bytes);
                    }
                    let [index, kind, value, at, tau] = fields;
                    v.param(index as usize, kind as u32, value, at, tau)?;
                }
                s.mix()?.voices.push(v);
                Ok(Value::Undefined)
            })
        })
        .sync("audioParam", |_, a| {
            let (id, index, kind, value, at, tau) = (
                a.u32(0)?,
                a.u32(1)? as usize,
                a.u32(2)?,
                a.f64(3)?,
                a.f64(4)?,
                a.f64(5)?,
            );
            call(|s| {
                let mut m = s.mix()?;
                let now = m.time();
                let Some(v) = m.voices.iter_mut().find(|v| v.id == id) else {
                    return Ok(Value::Undefined);
                };
                if kind == 5 {
                    return Ok(v.value(index, now)?.into());
                }
                v.param(index, kind, value, at, tau)?;
                Ok(Value::Undefined)
            })
        })
        .sync("audioAlive", |_, a| {
            let id = a.u32(0)?;
            call(|s| Ok(s.mix()?.voices.iter().any(|v| v.id == id).into()))
        })
        .sync("audioStop", |_, a| {
            let (id, when) = (a.u32(0)?, a.f64(1)?);
            call(|s| {
                if !(0.0..=1e10).contains(&when) {
                    return Err("invalid stop time".into());
                }
                if let Some(v) = s.mix()?.voices.iter_mut().find(|v| v.id == id) {
                    v.stop = when;
                }
                Ok(Value::Undefined)
            })
        })
        .sync("audioLoad", |_, a| {
            let (id, volume, looping) = (a.u32(0)?, a.f64(1)?, a.bool(2)?);
            if !SESSION.with_borrow(|s| s.as_ref().is_some_and(Session::allowed)) {
                return Err(JsError::named(
                    "NotAllowedError",
                    "Playback requires a user gesture",
                ));
            }
            let src = a.string(3)?;
            call(|s| {
                let m = s.mix()?;
                if m.tracks.len() >= MAX_TRACKS
                    || m.tracks.iter().any(|t| t.id == id)
                    || !(0.0..=1.0).contains(&volume)
                {
                    return Err("media limit".into());
                }
                drop(m);
                let decoder = Decoder::open(media_bytes(&src)?)?;
                let duration = decoder.duration;
                s.mix()?.tracks.push(Track {
                    id,
                    decoder,
                    volume: volume as f32,
                    looping,
                    playing: false,
                    ended: false,
                    time: 0.0,
                });
                Ok(duration.into())
            })
        })
        .sync("audioMedia", |_, a| {
            let (id, op, value) = (a.u32(0)?, a.string(1)?, a.f64(2)?);
            call(|s| {
                let mut m = s.mix()?;
                if op == "unload" {
                    m.tracks.retain(|t| t.id != id);
                } else {
                    let track = m
                        .tracks
                        .iter_mut()
                        .find(|t| t.id == id)
                        .ok_or("unknown media")?;
                    match op.as_str() {
                        "pause" => track.playing = false,
                        "play" if s.allowed() => {
                            if track.ended {
                                track.seek(0.0)?;
                            }
                            track.playing = true;
                        }
                        "volume" if (0.0..=1.0).contains(&value) => track.volume = value as f32,
                        "loop" => track.looping = value != 0.0,
                        "time" => return Ok(track.time.into()),
                        "seek" => track.seek(value)?,
                        "ended" if !track.ended => return Ok(false.into()),
                        "ended" => (),
                        _ => return Err("unknown media operation".into()),
                    }
                }
                drop(m);
                s.update()?;
                Ok(true.into())
            })
        })
}
