mod conformer;
mod fft;
mod resample;
mod simd;
mod verifier;

pub use resample::Resampler;

use conformer::{ConformerEngine, PerfConfig, CF_STEP_SAMPLES};
use verifier::{VerifierEngine, VF_WIN_SAMPLES};

pub const SAMPLE_RATE: u32 = 16_000;
pub const STEP_SAMPLES: usize = CF_STEP_SAMPLES;

#[derive(Clone, Copy, Debug)]
pub struct DetectorConfig {
    pub gate: f32,
    pub threshold: f32,
    pub rest_in_room_noise: bool,
}

impl Default for DetectorConfig {
    fn default() -> Self {
        DetectorConfig { gate: 0.2843, threshold: 0.885_632, rest_in_room_noise: true }
    }
}

const CANDIDATE_SPACING: u64 = 5;
const VERIFY_DELAY: u64 = 4;
const FLOOR_WINDOW: usize = 64;
const FLOOR_MIN_STEPS: usize = 16;
const FLOOR_MARGIN_DB: f32 = 1.5;
const FLOOR_SPREAD_GAIN: f32 = 2.0;
const FLOOR_MARGIN_MAX_DB: f32 = 6.0;
const FLOOR_CEILING_DB: f32 = -35.0;
const REST_AFTER: u32 = 38;
const BACKFILL: u64 = 64;
const HISTORY_STEPS: usize = BACKFILL as usize + 1;
const HISTORY_SAMPLES: usize = HISTORY_STEPS * STEP_SAMPLES;

struct Floor {
    levels: [f32; FLOOR_WINDOW],
    at: usize,
    seen: usize,
    quiet_run: u32,
    skipped: u64,
}

impl Floor {
    fn new() -> Self {
        Floor { levels: [0.0; FLOOR_WINDOW], at: 0, seen: 0, quiet_run: 0, skipped: 0 }
    }

    fn rests(&mut self, chunk: &[f32]) -> bool {
        let power = chunk.iter().map(|s| s * s).sum::<f32>() / chunk.len() as f32;
        let level = 10.0 * (power + 1e-12).log10();
        let room = self.seen >= FLOOR_MIN_STEPS && {
            let n = self.seen.min(FLOOR_WINDOW);
            let mut sorted = self.levels;
            let sorted = &mut sorted[..n];
            sorted.sort_unstable_by(f32::total_cmp);
            let floor = sorted[0];
            let margin = (FLOOR_MARGIN_DB + FLOOR_SPREAD_GAIN * (sorted[n / 2] - floor)).min(FLOOR_MARGIN_MAX_DB);
            level < (floor + margin).min(FLOOR_CEILING_DB)
        };
        self.levels[self.at] = level;
        self.at = (self.at + 1) % FLOOR_WINDOW;
        self.seen += 1;
        self.quiet_run = if room { self.quiet_run + 1 } else { 0 };
        self.quiet_run > REST_AFTER
    }
}

const REFRACTORY: u64 = 38;

#[derive(Clone, Copy, Debug)]
pub struct Wake {
    pub score: f32,
    pub gate_score: f32,
    pub step: u64,
}

pub struct Detector {
    stage1: ConformerEngine,
    stage2: VerifierEngine,
    config: DetectorConfig,
    history: Vec<f32>,
    history_at: usize,
    pending: Vec<f32>,
    step: u64,
    last_candidate: Option<u64>,
    verify_at: Vec<(u64, f32)>,
    quiet_until: u64,
    floor: Floor,
    pub verifications: u64,
    pub steps_run: u64,
    pub steps_rested: u64,
}

impl Detector {
    pub fn new(stage1: &[u8], stage2: &[u8], config: DetectorConfig) -> Result<Self, String> {
        let perf = PerfConfig { adaptive_stride2_head: true, quiet_gate: true, ..PerfConfig::default() };
        let stage1 = ConformerEngine::from_bytes_with_config(stage1, perf).map_err(|e| format!("stage 1: {e}"))?;
        let stage2 = VerifierEngine::from_bytes(stage2).map_err(|e| format!("stage 2: {e}"))?;
        Ok(Detector {
            stage1,
            stage2,
            config,
            history: vec![0.0; HISTORY_SAMPLES],
            history_at: 0,
            pending: Vec::with_capacity(STEP_SAMPLES * 2),
            step: 0,
            last_candidate: None,
            verify_at: Vec::new(),
            quiet_until: 0,
            floor: Floor::new(),
            verifications: 0,
            steps_run: 0,
            steps_rested: 0,
        })
    }

    pub fn isa(&self) -> &'static str {
        self.stage1.isa_name()
    }

    pub fn reset(&mut self) {
        self.stage1.reset();
        self.history.fill(0.0);
        self.history_at = 0;
        self.pending.clear();
        self.step = 0;
        self.last_candidate = None;
        self.verify_at.clear();
        self.quiet_until = 0;
        self.floor = Floor::new();
    }

    pub fn push(&mut self, samples: &[f32]) -> Option<Wake> {
        self.pending.extend_from_slice(samples);
        let mut wake = None;
        let mut used = 0;
        while self.pending.len() - used >= STEP_SAMPLES {
            let mut chunk = [0.0f32; STEP_SAMPLES];
            chunk.copy_from_slice(&self.pending[used..used + STEP_SAMPLES]);
            used += STEP_SAMPLES;
            if let Some(found) = self.step(&chunk) {
                wake.get_or_insert(found);
            }
        }
        self.pending.drain(..used);
        wake
    }

    fn step(&mut self, chunk: &[f32; STEP_SAMPLES]) -> Option<Wake> {
        let step = self.step;
        self.step += 1;
        for &s in chunk {
            self.history[self.history_at] = s;
            self.history_at = (self.history_at + 1) % HISTORY_SAMPLES;
        }
        let score = if self.config.rest_in_room_noise && self.floor.rests(chunk) {
            self.floor.skipped += 1;
            self.steps_rested += 1;
            0.0
        } else {
            let mut best = 0.0f32;
            let back = std::mem::take(&mut self.floor.skipped).min(BACKFILL);
            for k in (1..=back).rev() {
                let start = (self.history_at + HISTORY_SAMPLES - (k as usize + 1) * STEP_SAMPLES) % HISTORY_SAMPLES;
                let mut earlier = [0.0f32; STEP_SAMPLES];
                for (i, s) in earlier.iter_mut().enumerate() {
                    *s = self.history[(start + i) % HISTORY_SAMPLES];
                }
                best = best.max(self.stage1.step_1280(&earlier));
                self.steps_run += 1;
            }
            self.steps_run += 1;
            best.max(self.stage1.step_1280(chunk))
        };
        if score >= self.config.gate && self.last_candidate.is_none_or(|last| step - last >= CANDIDATE_SPACING) {
            self.last_candidate = Some(step);
            self.verify_at.push((step + VERIFY_DELAY, score));
        }
        let Some(index) = self.verify_at.iter().position(|(at, _)| *at == step) else { return None };
        let (_, gate_score) = self.verify_at.remove(index);
        if step < self.quiet_until {
            return None;
        }
        let start = (self.history_at + HISTORY_SAMPLES - VF_WIN_SAMPLES) % HISTORY_SAMPLES;
        let window: Vec<f32> = (0..VF_WIN_SAMPLES).map(|i| self.history[(start + i) % HISTORY_SAMPLES]).collect();
        self.verifications += 1;
        let score = 1.0 / (1.0 + (-(self.stage2.verify_logit(&window) / 2.0)).exp());
        if score < self.config.threshold {
            return None;
        }
        self.quiet_until = step + REFRACTORY;
        self.verify_at.clear();
        Some(Wake { score, gate_score, step })
    }
}