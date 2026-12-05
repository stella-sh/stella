use crate::SAMPLE_RATE;

const ZERO_CROSSINGS: f64 = 8.0;
const RESOLUTION: usize = 256;

pub struct Resampler {
    step: Option<f64>,
    half: usize,
    table: Vec<f32>,
    buf: Vec<f32>,
    pos: f64,
}

impl Resampler {
    pub fn new(input_rate: u32) -> Self {
        let input_rate = input_rate.max(1);
        if input_rate == SAMPLE_RATE {
            return Resampler { step: None, half: 0, table: Vec::new(), buf: Vec::new(), pos: 0.0 };
        }
        let ratio = SAMPLE_RATE as f64 / input_rate as f64;
        let cutoff = ratio.min(1.0) * 0.925;
        let half = (ZERO_CROSSINGS / cutoff).ceil() as usize;
        let len = 2 * half * RESOLUTION + 1;
        let table = (0..len)
            .map(|i| {
                let d = i as f64 / RESOLUTION as f64 - half as f64;
                let x = cutoff * d;
                let sinc = if x.abs() < 1e-9 { 1.0 } else { (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x) };
                let t = std::f64::consts::PI * d / half as f64;
                let window = 0.42 + 0.5 * t.cos() + 0.08 * (2.0 * t).cos();
                (cutoff * sinc * window) as f32
            })
            .collect();
        Resampler { step: Some(1.0 / ratio), half, table, buf: vec![0.0; half], pos: half as f64 }
    }

    pub fn push(&mut self, input: &[f32], out: &mut Vec<f32>) {
        let Some(step) = self.step else {
            out.extend_from_slice(input);
            return;
        };
        self.buf.extend_from_slice(input);
        let half = self.half as isize;
        while self.pos + (self.half as f64) < self.buf.len() as f64 {
            let center = self.pos.floor();
            let frac = self.pos - center;
            let center = center as isize;
            let mut sum = 0.0f32;
            for j in (1 - half)..=half {
                let at = ((j as f64 - frac) + half as f64) * RESOLUTION as f64;
                let i = at as usize;
                let f = (at - i as f64) as f32;
                let h = self.table[i] + (self.table[(i + 1).min(self.table.len() - 1)] - self.table[i]) * f;
                sum += self.buf[(center + j) as usize] * h;
            }
            out.push(sum);
            self.pos += step;
        }
        let keep_from = (self.pos.floor() as usize).saturating_sub(self.half);
        if keep_from > 0 {
            self.buf.drain(..keep_from);
            self.pos -= keep_from as f64;
        }
    }
}