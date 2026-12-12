//! The real-time portion of a source → optional filter → optional gain path.
//! All automation is evaluated against the context sample clock, not JS timers.
use super::RATE;
use std::collections::VecDeque;
use std::f64::consts::{PI, TAU};

struct Event {
    kind: u32,
    value: f64,
    at: f64,
    tau: f64,
}
struct Param {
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
    fn schedule(&mut self, kind: u32, value: f64, at: f64, tau: f64) -> Result<(), String> {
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
    fn held(&self, now: f64) -> f64 {
        if let Some((target, tau)) = self.target {
            target + (self.value - target) * (-(now - self.anchor).max(0.0) / tau).exp()
        } else {
            self.value
        }
    }
    fn sample(&mut self, now: f64) -> f64 {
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

pub(super) struct Voice {
    pub id: u32,
    pub samples: Vec<f32>,
    wave: u32,
    phase: f64,
    looping: bool,
    start: f64,
    pub stop: f64,
    filter: u32,
    z1: f64,
    z2: f64,
    params: [Param; 5],
}
impl Voice {
    pub fn new(
        id: u32,
        now: f64,
        wave: u32,
        samples: Vec<f32>,
        looping: bool,
        start: f64,
        filter: u32,
    ) -> Result<Self, String> {
        if wave > 4
            || filter > 3
            || (wave == 0) == samples.is_empty()
            || !(0.0..=1e10).contains(&start)
        {
            return Err("unsupported audio source".into());
        }
        Ok(Self {
            id,
            samples,
            wave,
            phase: 0.0,
            looping,
            start,
            stop: f64::INFINITY,
            filter,
            z1: 0.0,
            z2: 0.0,
            params: [1.0, 440.0, 350.0, 1.0, 1.0].map(|v| Param::new(v, now)),
        })
    }
    pub fn param(
        &mut self,
        index: usize,
        kind: u32,
        value: f64,
        time: f64,
        tau: f64,
    ) -> Result<(), String> {
        if index == 4 && !(0.0..=1024.0).contains(&value) {
            return Err("unsupported buffer playback rate".into());
        }
        self.params
            .get_mut(index)
            .ok_or("unknown AudioParam")?
            .schedule(kind, value, time, tau)
    }
    pub fn value(&mut self, index: usize, now: f64) -> Result<f64, String> {
        Ok(self
            .params
            .get_mut(index)
            .ok_or("unknown AudioParam")?
            .sample(now))
    }
    fn source(&mut self, now: f64) -> Option<f64> {
        if self.wave == 0 {
            let n = self.samples.len();
            if self.phase >= n as f64 {
                if !self.looping {
                    return None;
                }
                self.phase %= n as f64;
            }
            let k = self.phase as usize;
            let a = self.samples[k] as f64;
            let b = self.samples.get(k + 1).copied().unwrap_or(if self.looping {
                self.samples[0]
            } else {
                0.0
            });
            let sample = a + (b as f64 - a) * self.phase.fract();
            self.phase += self.params[4].sample(now).clamp(0.0, 1024.0);
            return Some(sample);
        }
        let t = self.phase;
        let step = (self.params[1].sample(now) / RATE).clamp(-0.5, 0.5);
        self.phase = (t + step).rem_euclid(1.0);
        Some(match self.wave {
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
        })
    }
    fn biquad(&mut self, x: f64, now: f64) -> f64 {
        // Web Audio's bandpass has constant 0 dB peak; low/high-pass Q is dB.
        let omega = (TAU * self.params[2].sample(now) / RATE).clamp(0.0, PI);
        let q = self.params[3].sample(now);
        let q = if self.filter == 1 {
            q.max(1e-6)
        } else {
            10.0_f64.powf(q.clamp(-120.0, 120.0) / 20.0)
        };
        let (s, c) = omega.sin_cos();
        let alpha = s / (2.0 * q);
        let (b0, b1, b2) = match self.filter {
            1 => (alpha, 0.0, -alpha),
            2 => ((1.0 - c) * 0.5, 1.0 - c, (1.0 - c) * 0.5),
            _ => ((1.0 + c) * 0.5, -1.0 - c, (1.0 + c) * 0.5),
        };
        let a = 1.0 / (1.0 + alpha);
        let y = b0 * a * x + self.z1;
        self.z1 = (b1 * x + 2.0 * c * y) * a + self.z2;
        self.z2 = (b2 * x - (1.0 - alpha) * y) * a;
        y
    }
    pub fn render(&mut self, start_frame: u64, out: &mut [f32]) -> bool {
        for (i, pair) in out.as_chunks_mut::<2>().0.iter_mut().enumerate() {
            let now = (start_frame + i as u64) as f64 / RATE;
            if now >= self.stop {
                return false;
            }
            if now < self.start {
                continue;
            }
            let Some(mut x) = self.source(now) else {
                return false;
            };
            if self.filter != 0 {
                x = self.biquad(x, now);
            }
            let sample = (x * self.params[0].sample(now)) as f32;
            pair[0] += sample;
            pair[1] += sample;
        }
        true
    }
}
