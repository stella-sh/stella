//! A bounded, acyclic graph of sources and stereo processing nodes.
//! All automation is evaluated against the context sample clock, not JS timers.
use super::RATE;
use std::collections::VecDeque;
use std::f64::consts::{PI, TAU};
use std::sync::Arc;

struct Event {
    kind: u32,
    value: f64,
    at: f64,
    tau: f64,
}
pub(super) struct Param {
    value: f64,
    anchor: f64,
    target: Option<(f64, f64)>,
    events: VecDeque<Event>,
}
impl Param {
    fn new(value: f64, anchor: f64) -> Self {
        Self {
            value,
            anchor,
            target: None,
            events: VecDeque::new(),
        }
    }
    pub fn schedule(&mut self, kind: u32, value: f64, at: f64, tau: f64) -> Result<(), String> {
        if !value.is_finite()
            || value.abs() > 1e8
            || !(0.0..=1e10).contains(&at)
            || !(0.0..=1e10).contains(&tau)
            || kind > 4
            || (kind == 2 && value == 0.0)
        {
            return Err("unsupported automation".into());
        }
        if kind == 4 {
            self.events.retain(|e| e.at < at);
            return Ok(());
        }
        // Repeated updates at the same context time replace one another
        // (e.g. a JS loop while the context is suspended).
        if let Some(last) = self.events.back_mut()
            && last.at == at
            && last.kind == kind
        {
            *last = Event {
                kind,
                value,
                at,
                tau,
            };
            return Ok(());
        }
        if self.events.len() >= 256 {
            return Err("too many pending automation events".into());
        }
        let i = self.events.partition_point(|e| e.at <= at);
        self.events.insert(
            i,
            Event {
                kind,
                value,
                at,
                tau,
            },
        );
        Ok(())
    }
    // When the last sound on a bus ends, JS can keep the node for later. Hand
    // back the remaining automation rather than snapping to its current value
    // and losing the rest of a fade on the next connection.
    pub fn timeline(&mut self, index: usize, now: f64) -> Vec<f64> {
        let mut fields = vec![index as f64, 0.0, self.sample(now), now, 0.0];
        if let Some((value, tau)) = self.target {
            fields.extend_from_slice(&[index as f64, 3.0, value, now, tau]);
        }
        for e in &self.events {
            fields.extend_from_slice(&[index as f64, e.kind as f64, e.value, e.at, e.tau]);
        }
        fields
    }
    fn held(&self, now: f64) -> f64 {
        if let Some((target, tau)) = self.target {
            target + (self.value - target) * (-(now - self.anchor).max(0.0) / tau).exp()
        } else {
            self.value
        }
    }
    pub fn sample(&mut self, now: f64) -> f64 {
        while self.events.front().is_some_and(|e| e.at <= now) {
            let Some(e) = self.events.pop_front() else {
                break;
            };
            if e.kind == 3 && e.tau > 0.0 {
                self.value = self.held(e.at);
                self.target = Some((e.value, e.tau));
            } else {
                self.value = e.value;
                self.target = None;
            }
            self.anchor = e.at;
        }
        if let Some(e) = self.events.front()
            && (e.kind == 1 || e.kind == 2)
            && self.anchor < e.at
        {
            let t = ((now - self.anchor) / (e.at - self.anchor)).clamp(0.0, 1.0);
            if e.kind == 1 {
                return self.value + (e.value - self.value) * t;
            }
            if self.value * e.value > 0.0 {
                return self.value * (e.value / self.value).powf(t);
            }
        }
        self.held(now)
    }
}

// One node per Web Audio object, including shared buses. A render quantum
// visits each exactly once; gain/filter automation and histories are shared.
pub(super) const FRAMES: usize = 128;
type Frame = [f32; 2];

struct Source {
    samples: Arc<[f32]>, // planar
    channels: usize,
    rate: f64,
    phase: f64,
    looping: bool,
    loop_from: f64,
    loop_to: f64,
    remaining: f64,
    start: f64,
    stop: f64,
    ended: bool,
}
impl Source {
    /// Seconds until it ends by itself; infinite for a loop or an oscillator nobody has stopped.
    fn left(&self, now: f64) -> f64 {
        let length = (self.samples.len() / self.channels) as f64;
        let play = if self.looping || self.samples.is_empty() {
            self.remaining
        } else {
            self.remaining.min(length - self.phase)
        };
        ((self.start - now).max(0.0) + play / self.rate).min(self.stop - now)
    }
    fn silence(&mut self) {
        self.ended = true;
        self.samples = Arc::default();
    }
    fn read(&mut self, rate: f64) -> Option<Frame> {
        let length = self.samples.len() / self.channels;
        let end = if self.looping {
            self.loop_to
        } else {
            length as f64
        };
        if self.phase >= end && self.looping {
            self.phase = self.loop_from + (self.phase - self.loop_from) % (end - self.loop_from);
        }
        if self.phase >= length as f64 || self.remaining <= 0.0 {
            return None;
        }
        let i = self.phase as usize;
        let j = if self.looping && (i + 1) as f64 >= end {
            self.loop_from as usize
        } else {
            (i + 1).min(length - 1)
        };
        let sample = |offset: usize| {
            let a = self.samples[i + offset];
            a + (self.samples[j + offset] - a) * self.phase.fract() as f32
        };
        let pair = [sample(0), sample((self.channels - 1) * length)];
        let step = rate.clamp(0.0, 1024.0) * self.rate / RATE;
        self.phase += step;
        self.remaining -= step;
        Some(pair)
    }
    fn oscillator(&mut self, wave: u32, hz: f64) -> Frame {
        let t = self.phase;
        self.phase = (t + (hz / RATE).clamp(-0.5, 0.5)).rem_euclid(1.0);
        let x = match wave {
            1 => (TAU * t).sin(),
            2 => 1.0 - 4.0 * ((t + 0.25).fract() - 0.5).abs(),
            3 => {
                if t < 0.5 {
                    1.0
                } else {
                    -1.0
                }
            }
            _ => 2.0 * (t + 0.5).fract() - 1.0,
        };
        [x as f32; 2]
    }
}

#[derive(Default)]
struct Filter {
    z1: [f64; 2],
    z2: [f64; 2],
}
impl Filter {
    fn apply(&mut self, input: Frame, kind: u32, freq: f64, q: f64) -> Frame {
        // Web Audio's bandpass has constant 0 dB peak; low/high-pass Q is dB.
        let omega = (TAU * freq / RATE).clamp(0.0, PI);
        let q = if kind == 1 {
            q.max(1e-6)
        } else {
            10.0_f64.powf(q.clamp(-120.0, 120.0) / 20.0)
        };
        let (s, c) = omega.sin_cos();
        let alpha = s / (2.0 * q);
        let (b0, b1, b2) = match kind {
            1 => (alpha, 0.0, -alpha),
            2 => ((1.0 - c) * 0.5, 1.0 - c, (1.0 - c) * 0.5),
            _ => ((1.0 + c) * 0.5, -1.0 - c, (1.0 + c) * 0.5),
        };
        let a = 1.0 / (1.0 + alpha);
        std::array::from_fn(|i| {
            let x = input[i] as f64;
            let y = b0 * a * x + self.z1[i];
            self.z1[i] = (b1 * x + 2.0 * c * y) * a + self.z2[i];
            self.z2[i] = (b2 * x - (1.0 - alpha) * y) * a;
            y as f32
        })
    }
}

fn pan([l, r]: Frame, p: f64, stereo: bool) -> Frame {
    let p = p.clamp(-1.0, 1.0);
    if !stereo {
        let (s, c) = ((p + 1.0) * PI / 4.0).sin_cos();
        [l * c as f32, l * s as f32]
    } else if p <= 0.0 {
        let (s, c) = ((p + 1.0) * PI / 2.0).sin_cos();
        [l + r * c as f32, r * s as f32]
    } else {
        let (s, c) = (p * PI / 2.0).sin_cos();
        [l * c as f32, r + l * s as f32]
    }
}

type Vector = [f64; 3];
fn dot(a: Vector, b: Vector) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn cross(a: Vector, b: Vector) -> Vector {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn unit(a: Vector) -> Vector {
    let l = dot(a, a).sqrt().max(1e-20);
    a.map(|x| x / l)
}
// Analytic spherical-head HRTF. Woodworth's path-length difference gives the
// far ear's fractional delay. A first-order head-shadow filter per ear rolls
// off treble on the occluded side; the ears still receive equal bass energy.
// No impulse files, network loads or extra audio devices.
struct Head {
    ring: [f32; 64],
    cursor: usize,
    low: Frame,
}
impl Head {
    fn apply(&mut self, input: Frame, lateral: f64) -> Frame {
        let side = lateral.clamp(-1.0, 1.0);
        let delay = (0.0875 * RATE / 343.0) * (side.abs().asin() + side.abs());
        self.ring[self.cursor] = (input[0] + input[1]) * 0.5;
        let out = std::array::from_fn(|ear| {
            let projection = if ear == 0 { -side } else { side };
            let lag = if projection < 0.0 { delay } else { 0.0 };
            let j = (self.cursor + 64 - lag as usize) % 64;
            let x = self.ring[j] + (self.ring[(j + 63) % 64] - self.ring[j]) * lag.fract() as f32;
            let alpha = 1.0 - (-2.0 * 343.0 / (0.0875 * RATE)).exp() as f32;
            self.low[ear] += alpha * (x - self.low[ear]);
            let gain = 1.0 + projection as f32 * if projection < 0.0 { 0.9 } else { 0.35 };
            self.low[ear] + gain * (x - self.low[ear])
        });
        self.cursor = (self.cursor + 1) % 64;
        out
    }
}
struct Spatial {
    head: Option<Box<Head>>,
    model: u32,
    reference: f64,
    max: f64,
    rolloff: f64,
    inner: f64,
    outer: f64,
    outer_gain: f64,
}
impl Spatial {
    fn apply(
        &mut self,
        input: Frame,
        stereo: bool,
        params: &mut [Param],
        listener: &[f64; 9],
        t: f64,
    ) -> Frame {
        let origin: Vector = std::array::from_fn(|i| listener[i]);
        let forward = unit(std::array::from_fn(|i| listener[i + 3]));
        let up = std::array::from_fn(|i| listener[i + 6]);
        let right = unit(cross(forward, up));
        let delta: Vector = std::array::from_fn(|i| params[i].sample(t) - origin[i]);
        let direction = unit(delta);
        let distance = dot(delta, delta).sqrt().max(self.reference);
        let attenuation = match self.model {
            0 => self.reference / (self.reference + self.rolloff * (distance - self.reference)),
            1 => {
                1.0 - self.rolloff.min(1.0) * (distance.min(self.max) - self.reference)
                    / (self.max - self.reference).max(1e-20)
            }
            _ => (distance / self.reference).powf(-self.rolloff),
        };
        let orientation = unit(std::array::from_fn(|i| params[i + 3].sample(t)));
        let angle = (-dot(orientation, direction))
            .clamp(-1.0, 1.0)
            .acos()
            .to_degrees()
            * 2.0;
        let cone = if angle <= self.inner || dot(orientation, orientation) == 0.0 {
            1.0
        } else if angle >= self.outer {
            self.outer_gain
        } else {
            1.0 + (self.outer_gain - 1.0) * (angle - self.inner) / (self.outer - self.inner)
        };
        let projected = if let Some(head) = &mut self.head {
            head.apply(input, dot(direction, right))
        } else {
            let azimuth = dot(delta, right).atan2(dot(delta, forward).abs());
            pan(input, azimuth * 2.0 / PI, stereo)
        };
        projected.map(|x| x * (attenuation * cone) as f32)
    }
}

enum Effect {
    Source(Source),
    Gain,
    Filter(Filter),
    Pan,
    Spatial(Spatial),
    Analyser { history: Vec<f32>, cursor: usize },
    Media(u32),
}

pub(super) struct Node {
    pub id: u32,
    effect: Effect,
    mode: u32,
    params: Vec<Param>,
    outputs: Vec<usize>,
    stereo: bool,
    block: [Frame; FRAMES],
}
impl Node {
    pub fn new(
        id: u32,
        kind: &str,
        now: f64,
        options: &[f64],
        raw: &[u8],
        shared: Option<Arc<[f32]>>,
    ) -> Result<Self, String> {
        if id == 0 || options.iter().any(|n| !n.is_finite() || n.abs() > 1e10) {
            return Err("invalid audio node".into());
        }
        let (effect, mode, defaults): (Effect, u32, &[f64]) = match (kind, options) {
            (
                "source",
                &[
                    wave,
                    start,
                    rate,
                    channels,
                    offset,
                    duration,
                    looping,
                    from,
                    to,
                ],
            ) if (0.0..=4.0).contains(&wave)
                && start >= 0.0
                && (8000.0..=96000.0).contains(&rate)
                && (channels == 1.0 || channels == 2.0)
                && offset >= 0.0
                && raw.len() % (4 * channels as usize) == 0
                && (wave as u32 == 0) != raw.is_empty() =>
            {
                let length = (raw.len() / 4 / channels as usize) as f64;
                let loop_to = if to > 0.0 {
                    (to * rate).min(length)
                } else {
                    length
                };
                let loop_from = (from * rate).max(0.0);
                let (loop_from, loop_to) = if loop_from < loop_to {
                    (loop_from, loop_to)
                } else {
                    (0.0, length)
                };
                let samples = shared.unwrap_or_else(|| {
                    raw.as_chunks::<4>()
                        .0
                        .iter()
                        .copied()
                        .map(f32::from_le_bytes)
                        .map(|x| if x.is_finite() { x } else { 0.0 })
                        .collect()
                });
                let source = Source {
                    samples,
                    channels: channels as usize,
                    rate,
                    phase: (offset * rate).min(length),
                    looping: looping != 0.0,
                    loop_from,
                    loop_to,
                    remaining: if duration < 0.0 {
                        f64::INFINITY
                    } else {
                        duration * rate
                    },
                    start,
                    stop: f64::INFINITY,
                    ended: false,
                };
                (
                    Effect::Source(source),
                    wave as u32,
                    if wave as u32 == 0 {
                        &[1.0, 0.0]
                    } else {
                        &[440.0, 0.0]
                    },
                )
            }
            ("gain", []) => (Effect::Gain, 0, &[1.0]),
            ("filter", &[mode]) if (1.0..=3.0).contains(&mode) => (
                Effect::Filter(Filter::default()),
                mode as u32,
                &[350.0, 1.0, 0.0],
            ),
            ("stereo", []) => (Effect::Pan, 0, &[0.0]),
            ("panner", _) => (
                Effect::Spatial(Self::spatial(options)?),
                0,
                &[0.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            ),
            ("analyser", []) => (
                Effect::Analyser {
                    history: vec![0.; 32768],
                    cursor: 0,
                },
                0,
                &[],
            ),
            ("media", &[id]) => (Effect::Media(id as u32), 0, &[]),
            _ => return Err("unsupported audio node".into()),
        };
        Ok(Self {
            id,
            effect,
            mode,
            params: defaults.iter().map(|&v| Param::new(v, now)).collect(),
            outputs: Vec::new(),
            stereo: false,
            block: [[0.0; 2]; FRAMES],
        })
    }
    fn spatial(opts: &[f64]) -> Result<Spatial, String> {
        if let &[
            model,
            reference,
            max,
            rolloff,
            inner,
            outer,
            outer_gain,
            binaural,
        ] = opts
            && (0.0..=2.0).contains(&model)
            && reference > 0.0
            && max >= reference
            && rolloff >= 0.0
            && (0.0..=1.0).contains(&outer_gain)
        {
            Ok(Spatial {
                head: (binaural != 0.0).then(|| {
                    Box::new(Head {
                        ring: [0.; 64],
                        cursor: 0,
                        low: [0.; 2],
                    })
                }),
                model: model as u32,
                reference,
                max,
                rolloff,
                inner,
                outer,
                outer_gain,
            })
        } else {
            Err("unsupported panner settings".into())
        }
    }
    pub fn configure(&mut self, options: &[f64]) -> Result<(), String> {
        if options.iter().any(|n| !n.is_finite() || n.abs() > 1e10) {
            return Err("invalid audio settings".into());
        }
        match (&mut self.effect, options) {
            (Effect::Spatial(s), _) => {
                let mut next = Self::spatial(options)?;
                if next.head.is_some() && s.head.is_some() {
                    next.head = s.head.take();
                }
                *s = next;
            }
            (Effect::Source(s), &[v]) if self.mode == 0 => s.looping = v != 0.0,
            (Effect::Source(_), &[wave]) if self.mode != 0 && (1.0..=4.0).contains(&wave) => {
                self.mode = wave as u32
            }
            (Effect::Filter(_), &[mode]) if (1.0..=3.0).contains(&mode) => self.mode = mode as u32,
            _ => return Err("unsupported audio setting".into()),
        }
        Ok(())
    }
    pub fn alive(&self) -> bool {
        matches!(&self.effect,Effect::Source(s) if !s.ended)
    }
    pub fn stop(&mut self, when: f64) {
        if let Effect::Source(s) = &mut self.effect {
            s.stop = when;
        }
    }
    pub fn wave(&self, bytes: &mut [u8]) -> Result<(), String> {
        let Effect::Analyser { history, cursor } = &self.effect else {
            return Err("not an analyser".into());
        };
        let n = bytes.len() / 4;
        if n > history.len() || bytes.len() % 4 != 0 {
            return Err("analyser buffer limit".into());
        }
        for (i, b) in bytes.chunks_exact_mut(4).enumerate() {
            b.copy_from_slice(
                &history[(cursor + history.len() - n + i) % history.len()].to_le_bytes(),
            );
        }
        Ok(())
    }
    pub fn param(&mut self, index: usize) -> Result<&mut Param, String> {
        self.params
            .get_mut(index)
            .ok_or("unknown AudioParam".into())
    }
    fn process(
        &mut self,
        frame: u64,
        n: usize,
        listener: &[[f64; 9]],
        tracks: &mut [super::Track],
    ) {
        let p = &mut self.params;
        let mut stereo = self.stereo;
        if let Effect::Media(id) = self.effect {
            self.stereo = true;
            if let Some(track) = tracks.iter_mut().find(|t| t.id == id) {
                track.render(self.block[..n].as_flattened_mut());
            }
            return;
        }
        for (i, pair) in self.block[..n].iter_mut().enumerate() {
            let now = (frame + i as u64) as f64 / RATE;
            *pair = match &mut self.effect {
                Effect::Source(s) => {
                    stereo = s.channels == 2;
                    if s.ended || now >= s.stop {
                        s.ended = true;
                        break;
                    }
                    if now < s.start {
                        continue;
                    }
                    let val = p[0].sample(now)
                        * 2.0_f64.powf(p[1].sample(now).clamp(-153600.0, 153600.0) / 1200.0);
                    if self.mode == 0 {
                        let Some(pair) = s.read(val) else {
                            s.ended = true;
                            break;
                        };
                        pair
                    } else {
                        s.oscillator(self.mode, val)
                    }
                }
                Effect::Gain => {
                    let gain = p[0].sample(now) as f32;
                    pair.map(|x| x * gain)
                }
                Effect::Filter(f) => {
                    let freq = p[0].sample(now)
                        * 2.0_f64.powf(p[2].sample(now).clamp(-153600.0, 153600.0) / 1200.0);
                    f.apply(*pair, self.mode, freq, p[1].sample(now))
                }
                Effect::Pan => {
                    stereo = true;
                    pan(*pair, p[0].sample(now), self.stereo)
                }
                Effect::Spatial(s) => {
                    stereo = true;
                    s.apply(*pair, self.stereo, p, &listener[i], now)
                }
                Effect::Analyser { history, cursor } => {
                    history[*cursor] = (pair[0] + pair[1]) * 0.5;
                    *cursor = (*cursor + 1) % history.len();
                    *pair
                }
                Effect::Media(_) => unreachable!(),
            };
        }
        self.stereo = stereo;
    }
}
pub(super) struct Graph {
    nodes: Vec<Node>,
    active: usize,
    listener: [Param; 9],
}
impl Default for Graph {
    fn default() -> Self {
        Self {
            nodes: Vec::new(),
            active: 0,
            listener: [0., 0., 0., 0., 0., -1., 0., 1., 0.].map(|v| Param::new(v, 0.)),
        }
    }
}
impl Graph {
    pub fn node(&mut self, id: u32) -> Result<&mut Node, String> {
        self.nodes
            .iter_mut()
            .find(|n| n.id == id)
            .ok_or("unknown audio node".into())
    }
    pub fn param(&mut self, id: u32, index: usize) -> Result<&mut Param, String> {
        if id == 0 {
            self.listener
                .get_mut(index)
                .ok_or("unknown listener AudioParam".into())
        } else {
            self.node(id)?.param(index)
        }
    }
    pub fn check(&self, id: u32) -> Result<(), String> {
        if self.nodes.iter().any(|node| node.id == id) {
            return Err("duplicate audio node".into());
        }
        if self.nodes.len() >= super::MAX_NODES {
            return Err("audio node limit".into());
        }
        Ok(())
    }
    fn sounding(&mut self) -> impl Iterator<Item = &mut Source> {
        self.nodes
            .iter_mut()
            .filter_map(|node| match &mut node.effect {
                Effect::Source(s) if !s.ended => Some(s),
                _ => None,
            })
    }
    /// The sample buffers playing now, each once.
    pub fn buffers(&mut self) -> Vec<Arc<[f32]>> {
        let mut found = Vec::<Arc<[f32]>>::new();
        for s in self.sounding() {
            if !s.samples.is_empty() && !found.iter().any(|b| Arc::ptr_eq(b, &s.samples)) {
                found.push(s.samples.clone());
            }
        }
        found
    }
    pub fn push(&mut self, mut node: Node, now: f64) {
        if let Effect::Source(new) = &mut node.effect
            && !self.make_room(new, now)
        {
            new.silence();
        }
        self.nodes.push(node);
    }
    /// A browser sets no limit on sounds playing at once, so reaching this one is never an error: the sound nearest its
    /// end stops a little early, which spares music and loops. False if nothing playing would ever end, or the new sound
    /// alone is too big: then that one stays silent, and ends at once.
    fn make_room(&mut self, new: &Source, now: f64) -> bool {
        loop {
            let mut held: usize = self.buffers().iter().map(|b| b.len()).sum();
            if !new.samples.is_empty()
                && !self
                    .sounding()
                    .any(|s| Arc::ptr_eq(&s.samples, &new.samples))
            {
                held += new.samples.len();
            }
            if self.sounding().count() < super::MAX_VOICES && held <= super::MAX_LIVE_SAMPLES {
                return true;
            }
            let Some(nearest) = self
                .sounding()
                .filter(|s| s.left(now).is_finite())
                .min_by(|a, b| a.left(now).total_cmp(&b.left(now)))
            else {
                return false;
            };
            nearest.silence();
        }
    }
    // The VM supplies nodes in source-to-destination order. Reject backward or
    // dangling edges before publishing a routing table to the output thread.
    pub fn route(&mut self, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() % 4 != 0 || bytes.len() > 64 * super::MAX_NODES {
            return Err("audio routing limit".into());
        }
        let mut words = bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|w| u32::from_le_bytes(*w) as usize);
        self.active = 0;
        let mut num = 0;
        while let Some(id) = words.next() {
            let count = words.next().ok_or("missing edge count")?;
            let Some(j) = self.nodes[num..]
                .iter()
                .position(|node| node.id == id as u32)
            else {
                return Err("unknown audio node".into());
            };
            self.nodes.swap(num, num + j);
            let node = &mut self.nodes[num];
            node.outputs.clear();
            for _ in 0..count {
                let to = words.next().ok_or("missing edge")?;
                if to != 0 && to <= num + 1 {
                    return Err("audio graph cycle".into());
                }
                node.outputs.push(to);
            }
            num += 1;
        }
        self.nodes.truncate(num);
        if self
            .nodes
            .iter()
            .any(|node| node.outputs.iter().any(|&out| out > num))
        {
            return Err("unknown audio edge".into());
        }
        self.active = num;
        Ok(())
    }
    pub fn render(&mut self, frame: u64, output: &mut [f32], tracks: &mut [super::Track]) {
        let n = output.len() / 2;
        let nodes = &mut self.nodes[..self.active];
        let mut listener = [[0.; 9]; FRAMES];
        if nodes
            .iter()
            .any(|node| matches!(node.effect, Effect::Spatial(_)))
        {
            for (i, state) in listener[..n].iter_mut().enumerate() {
                let t = (frame + i as u64) as f64 / RATE;
                *state = std::array::from_fn(|k| self.listener[k].sample(t));
            }
        } else {
            for p in &mut self.listener {
                p.sample(frame as f64 / RATE);
            }
        }
        for node in &mut *nodes {
            node.block[..n].fill([0., 0.]);
            node.stereo = false;
        }
        for i in 0..nodes.len() {
            let (before, after) = nodes.split_at_mut(i + 1);
            let node = &mut before[i];
            node.process(frame, n, &listener, tracks);
            for &to in &node.outputs {
                let target = if to == 0 {
                    &mut *output
                } else {
                    let target = &mut after[to - i - 2];
                    target.stereo |= node.stereo;
                    target.block[..n].as_flattened_mut()
                };
                for (dst, src) in target.iter_mut().zip(node.block.as_flattened()) {
                    *dst += *src;
                }
            }
        }
    }
}
