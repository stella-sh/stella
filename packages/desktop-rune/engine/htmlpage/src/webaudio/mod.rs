//! Audio bridge for a WebGL page on its VM thread. Activation and visibility
//! come only from PageHost; neither is a callable JS native. The audio queue
//! reads PCM without entering JS or retaining pointers into the JS heap.
//!
//! One 48 kHz context, an acyclic stereo graph and up to two streaming inline
//! elements per page. The JS wrappers own disconnected nodes. Native limits
//! apply independently to all commands; unknown graphs/codecs must use the
//! existing WebView fallback, never a placeholder node or device. A file that can't
//! be read is not one of those: it is its element's error, and the page plays on.
mod decoder;
mod opus;
mod output;
mod synth;

use decoder::Decoder;
use output::Output;
use std::cell::RefCell;
use std::sync::MutexGuard;
use stella_jsvm::{JsError, Module, Value};
use synth::{Graph, Node};

const RATE: f64 = 48_000.0;
const MAX_SAMPLES: usize = 4 * 1024 * 1024;
/// Sources sounding or waiting to. One more takes the place of the sound nearest its end (see [`Graph::make_room`]).
const MAX_VOICES: usize = 128;
/// Samples those sources hold, counting a buffer once however many of them play it.
const MAX_LIVE_SAMPLES: usize = 16 * 1024 * 1024;
const MAX_NODES: usize = 2048;
/// Audio elements playing at once, each with its own decoder. One more is refused on its own; the game plays on.
const MAX_TRACKS: usize = 32;

struct Track {
    id: u32,
    decoder: Decoder,
    volume: f32,
    looping: bool,
    playing: bool,
    routed: bool,
    ended: bool,
    /// Its file can't be read any further. That ends this element, never the page.
    broken: bool,
    time: f64,
}
impl Track {
    fn stop_broken(&mut self) {
        self.broken = true;
        self.playing = false;
    }
    fn seek(&mut self, value: f64) -> Result<(), String> {
        if !value.is_finite() {
            return Err("invalid audio time".into());
        }
        self.time = value.clamp(0.0, self.decoder.duration);
        self.decoder.seek(self.time)?;
        self.ended = false;
        Ok(())
    }
    fn render(&mut self, output: &mut [f32]) {
        // A damaged packet may also make the codec panic: keep both to this track.
        let read = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.fill(output)));
        if !matches!(read, Ok(true)) {
            self.stop_broken();
        }
    }
    fn fill(&mut self, output: &mut [f32]) -> bool {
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
    graph: Graph,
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
            self.graph.render(self.frame, output, &mut self.tracks);
            self.frame += (output.len() / 2) as u64;
        }
        // Suspending a context silences its graph, not the media element's own
        // timeline. The visibility gate instead stops the entire output clock.
        let running = self.running();
        for track in &mut self.tracks {
            if !track.routed {
                track.render(output);
            } else if !running {
                track.render(&mut [0.; 2 * synth::FRAMES]);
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
    decodes: std::sync::Arc<()>,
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

/// Opens a media element's file. One this player can't read is that element's own error, as in a browser:
/// the game keeps running, so this never goes through [`fail`].
fn open(src: &str) -> Result<Decoder, JsError> {
    std::panic::catch_unwind(|| Decoder::open(media_bytes(src)?))
        .unwrap_or_else(|_| Err("damaged audio file".into()))
        .map_err(|reason| {
            if reason == opus::OTHER_CODEC {
                return fail(reason);
            }
            JsError::named("NotSupportedError", reason)
        })
}

fn media_bytes(src: &str) -> Result<Vec<u8>, String> {
    if src.starts_with(crate::assets::SCHEME) {
        let assets = crate::host::ctx().and_then(|c| c.policy.assets.clone());
        let (mime, bytes) = assets
            .as_ref()
            .and_then(|a| a.url(src))
            .ok_or("no such asset")?;
        return checked_media(&format!("data:{mime}"), bytes.to_vec());
    }
    let Some((header, _)) = src.split_once(',') else {
        return Err("inline media required".into());
    };
    if src.len() > 16 * 1024 * 1024 || header.len() > 64 {
        return Err("inline media length".into());
    }
    let typ = header.to_ascii_lowercase();
    // The parameters between the type and `base64` only repeat what the file says itself.
    let typ = typ
        .strip_suffix(";base64")
        .and_then(|t| t.split(';').next())
        .unwrap_or_default();
    if !is_media(typ) {
        return Err("inline audio format".into());
    }
    let b = crate::net::data_url(src).map_err(|_| "invalid audio data")?;
    checked_media(typ, b)
}
fn is_media(typ: &str) -> bool {
    matches!(
        typ,
        "data:audio/mp4"
            | "data:audio/x-m4a"
            | "data:audio/mpeg"
            | "data:audio/wav"
            | "data:audio/ogg"
            | "data:audio/opus"
            | "data:audio/webm"
    )
}
fn checked_media(typ: &str, b: Vec<u8>) -> Result<Vec<u8>, String> {
    if !is_media(typ) {
        return Err("inline audio format".into());
    }
    let valid = match typ {
        "data:audio/ogg" | "data:audio/opus" | "data:audio/webm" => opus::is_container(&b),
        "data:audio/wav" => b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WAVE"),
        "data:audio/mpeg" => {
            b.starts_with(b"ID3") || (b.len() >= 2 && b[0] == 255 && b[1] & 0xe0 == 0xe0)
        }
        _ => b.get(4..8) == Some(b"ftyp"),
    };
    if !valid {
        return Err("invalid audio container".into());
    }
    Ok(b)
}

fn settings(bytes: &[u8]) -> Result<Vec<f64>, String> {
    if bytes.len() % 8 != 0 || bytes.len() > 80 {
        return Err("audio settings limit".into());
    }
    Ok(bytes
        .as_chunks::<8>()
        .0
        .iter()
        .copied()
        .map(f64::from_le_bytes)
        .collect())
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
                        m.graph = Graph::default();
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
        .task("audioDecode", |_, a| {
            let bytes = a.bytes(0)?;
            if bytes.len() > decoder::MAX_BYTES {
                return Err(JsError::range_error("audio input limit"));
            }
            // Decoding an existing ArrayBuffer is allowed during loading. It
            // does not grant permission to play or open an output device.
            let guard = SESSION
                .with_borrow(|s| {
                    let s = s.as_ref()?;
                    (std::sync::Arc::strong_count(&s.decodes) <= 4).then(|| s.decodes.clone())
                })
                .ok_or_else(|| JsError::named("EncodingError", "too many audio decodes"))?;
            let bytes = bytes.to_vec();
            Ok(Box::new(move || {
                let _guard = guard;
                let pcm = Decoder::decode(bytes).map_err(|e| JsError::named("EncodingError", e))?;
                Ok(Value::Array(pcm.into_iter().map(Value::U8Array).collect()))
            }))
        })
        .sync("audioNode", |_, a| {
            let (id, kind) = (a.u32(0)?, a.string(1)?);
            let options = a.bytes(2)?;
            let raw = a.bytes(3)?;
            let events = a.bytes(4)?;
            call(|s| {
                let mut m = s.mix()?;
                if !m.context
                    || raw.len() % 4 != 0
                    || events.len() % 40 != 0
                    || events.len() > 40 * 1024
                {
                    return Err("audio node limit".into());
                }
                m.graph.check(id)?;
                let now = m.time();
                // A sound played many times over keeps one copy of its samples.
                let mut playing = m.graph.buffers();
                drop(m);
                playing.retain(|b| b.len() * 4 == raw.len());
                let shared = playing
                    .into_iter()
                    .find(|b| bytemuck::cast_slice::<f32, u8>(b) == raw);
                let mut node = Node::new(id, &kind, now, &settings(options)?, raw, shared)?;
                for e in events.as_chunks::<40>().0 {
                    let mut fields = [0.; 5];
                    for (field, b) in fields.iter_mut().zip(e.as_chunks::<8>().0) {
                        *field = f64::from_le_bytes(*b);
                    }
                    let [index, kind, value, at, tau] = fields;
                    node.param(index as usize)?
                        .schedule(kind as u32, value, at, tau)?;
                }
                s.mix()?.graph.push(node, now);
                Ok(Value::Undefined)
            })
        })
        .sync("audioRoute", |_, a| {
            let bytes = a.bytes(0)?;
            call(|s| {
                s.mix()?.graph.route(bytes)?;
                Ok(Value::Undefined)
            })
        })
        .sync("audioConfigure", |_, a| {
            let (id, opts) = (a.u32(0)?, a.bytes(1)?);
            call(|s| {
                s.mix()?.graph.node(id)?.configure(&settings(opts)?)?;
                Ok(Value::Undefined)
            })
        })
        .sync("audioWave", |_, a| {
            let (id, bytes) = (a.u32(0)?, a.bytes_mut(1)?);
            call(|s| {
                s.mix()?.graph.node(id)?.wave(bytes)?;
                Ok(Value::Undefined)
            })
        })
        .sync("audioTimeline", |_, a| {
            let (id, index) = (a.u32(0)?, a.u32(1)? as usize);
            call(|s| {
                let mut m = s.mix()?;
                let now = m.time();
                let fields = m.graph.param(id, index)?.timeline(index, now);
                Ok(Value::Array(
                    fields.into_iter().map(Value::Number).collect(),
                ))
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
                let p = m.graph.param(id, index)?;
                if kind == 5 {
                    return Ok(p.sample(now).into());
                }
                p.schedule(kind, value, at, tau)?;
                Ok(Value::Undefined)
            })
        })
        .sync("audioAlive", |_, a| {
            let id = a.u32(0)?;
            call(|s| Ok(s.mix()?.graph.node(id)?.alive().into()))
        })
        .sync("audioStop", |_, a| {
            let (id, when) = (a.u32(0)?, a.f64(1)?);
            call(|s| {
                if !(0.0..=1e10).contains(&when) {
                    return Err("invalid stop time".into());
                }
                s.mix()?.graph.node(id)?.stop(when);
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
            let routed = a.bool(4)?;
            let mut full = false;
            call(|s| {
                let m = s.mix()?;
                if m.tracks.iter().any(|t| t.id == id) || !(0.0..=1.0).contains(&volume) {
                    return Err("media element".into());
                }
                full = m.tracks.len() >= MAX_TRACKS;
                Ok(Value::Undefined)
            })?;
            if full {
                return Err(JsError::named(
                    "NotSupportedError",
                    "too many audio elements playing at once",
                ));
            }
            let decoder = open(&src)?;
            call(|s| {
                let duration = decoder.duration;
                s.mix()?.tracks.push(Track {
                    id,
                    decoder,
                    volume: volume as f32,
                    looping,
                    playing: false,
                    routed,
                    ended: false,
                    broken: false,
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
                            if track.ended && track.seek(0.0).is_err() {
                                track.stop_broken();
                            }
                            if track.broken {
                                return Ok(Value::Null);
                            }
                            track.playing = true;
                        }
                        "volume" if (0.0..=1.0).contains(&value) => track.volume = value as f32,
                        "route" => track.routed = true,
                        "loop" => track.looping = value != 0.0,
                        "time" => return Ok(track.time.into()),
                        "seek" => {
                            if track.seek(value).is_err() {
                                track.stop_broken();
                            }
                        }
                        // Null: the element stopped because its file can't be read, not because it ended.
                        "ended" if track.broken => return Ok(Value::Null),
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
