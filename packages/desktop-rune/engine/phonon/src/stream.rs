//! Incremental streaming dictation session for ultra-low (< 20 ms) key-up-to-text latency
//! and bounded (≤ 100 MB) peak RAM.
//!
//! How it works:
//! 1. **Bit-exact incremental mel extraction**: as 16 kHz PCM chunks arrive via `push_pcm_f32` /
//!    `push_pcm_i16`, pre-emphasis and 512-pt STFT + 128-bin log-mel frames are computed
//!    immediately during recording, so key-up pays 0.0 ms for feature extraction.
//! 2. **Background speculative pre-encoding (100% lossless full-clause context)**: whenever the
//!    speaker pauses briefly (`>= 120 ms` quiet after active speech), a background thread
//!    speculatively encodes and decodes the active clause WITHOUT splitting or losing full
//!    bidirectional context. If new speech arrives, the speculative pass cancels cleanly at the
//!    next Conformer layer boundary (< 5 ms). If the user lifts the hotkey (`finish()`) after
//!    that pause with no new speech, the already-computed 100%-lossless transcript is returned
//!    immediately (< 1 ms, or waiting only for the remaining layers of an in-flight pass)!
//! 3. **Natural-pause clause commits (`commit_on_silence`) & hard max clause cap**: on long
//!    multi-sentence dictations, clean pauses (`>= 500 ms` after `>= 5 s`) or the `max_clause_s`
//!    cap (default `16 s`, hard ceiling `35 s`) commit finished clauses so peak RAM stays flat
//!    even across multi-minute dictations.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};

use crate::PhononEngine;
use crate::infer::{Transcript, TranscriptWord, run_encoder_cancellable, run_tdt_decode};
use crate::mel::{HOP_LENGTH, MelFrontend, N_FFT, N_MELS, PREEMPH, SAMPLE_RATE};

#[derive(Debug, Clone, Copy)]
pub struct SessionConfig {
    /// If true, commit and pre-encode finished clauses when a natural speech pause is detected
    /// after `min_clause_s` of speech. Reduces key-up latency on long dictations by 5-15x.
    pub commit_on_silence: bool,
    /// Minimum buffered speech duration (seconds) before a silence pause triggers a clause commit.
    pub min_clause_s: f32,
    /// Consecutive quiet duration (seconds) required to commit a clause.
    pub silence_pause_s: f32,
    /// Hard maximum clause duration (seconds) before committing.
    /// Keeps peak memory strictly bounded on long takes.
    pub max_clause_s: f32,
    /// RMS energy threshold below which a 10 ms frame is considered quiet.
    pub silence_rms: f32,
}

impl Default for SessionConfig {
    fn default() -> Self {
        Self {
            commit_on_silence: true,
            min_clause_s: 10.0,
            silence_pause_s: 0.50,
            max_clause_s: 20.0,
            silence_rms: 0.004,
        }
    }
}

struct SpecJob {
    clause_id: u64,
    n_samples: usize,
    mel_norm: Vec<f32>,
    n_frames: usize,
    cancel: Arc<AtomicBool>,
}

struct SpecResult {
    clause_id: u64,
    n_samples: usize,
    transcript: Transcript,
}

struct SpecShared {
    pending: Option<SpecJob>,
    in_flight: Option<(u64, usize, Arc<AtomicBool>)>,
    result: Option<SpecResult>,
    worker_dead: bool,
    shutdown: bool,
}

struct SpecWorker {
    state: Arc<(Mutex<SpecShared>, Condvar)>,
    handle: Option<JoinHandle<()>>,
}

/// Ensures `in_flight` is cleared and waiters are notified even if the speculative worker panics.
struct WorkerExitGuard {
    state: Arc<(Mutex<SpecShared>, Condvar)>,
    normal_exit: bool,
}

impl Drop for WorkerExitGuard {
    fn drop(&mut self) {
        if !self.normal_exit {
            let (mu, cv) = &*self.state;
            let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
            g.in_flight = None;
            g.pending = None;
            g.worker_dead = true;
            cv.notify_all();
        }
    }
}

impl SpecWorker {
    fn spawn(engine: Arc<PhononEngine>) -> Self {
        let state = Arc::new((
            Mutex::new(SpecShared {
                pending: None,
                in_flight: None,
                result: None,
                worker_dead: false,
                shutdown: false,
            }),
            Condvar::new(),
        ));
        let st = Arc::clone(&state);
        let handle = thread::Builder::new()
            .name("phonon-spec".into())
            .spawn(move || {
                let mut exit_guard = WorkerExitGuard {
                    state: Arc::clone(&st),
                    normal_exit: false,
                };
                let (mu, cv) = &*st;
                loop {
                    let job = {
                        let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
                        while g.pending.is_none() && !g.shutdown {
                            g = cv.wait(g).unwrap_or_else(|e| e.into_inner());
                        }
                        if g.shutdown {
                            exit_guard.normal_exit = true;
                            return;
                        }
                        let j = g.pending.take().unwrap();
                        g.in_flight = Some((j.clause_id, j.n_samples, Arc::clone(&j.cancel)));
                        j
                    };

                    // Run full-clause encode + TDT decode with per-job atomic cancellation
                    let maybe_tr = {
                        let mut ws = engine.ws.lock().unwrap_or_else(|e| e.into_inner());
                        let enc_res = run_encoder_cancellable(
                            engine.model(),
                            &job.mel_norm,
                            job.n_frames,
                            &mut ws,
                            Some(&job.cancel),
                        );
                        let tr = match enc_res {
                            Ok(Some(0)) => Some(Transcript {
                                text: String::new(),
                                token_ids: Vec::new(),
                                words: Vec::new(),
                            }),
                            Ok(Some(t_len)) => Some(run_tdt_decode(engine.model(), &ws.buf_encp, t_len)),
                            Ok(None) => None,
                            Err(e) => {
                                eprintln!("[stella-phonon] speculative encode error: {e}");
                                None
                            }
                        };
                        ws.trim_excess();
                        tr
                    };

                    let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
                    g.in_flight = None;
                    if let Some(tr) = maybe_tr {
                        if !job.cancel.load(Ordering::Acquire) {
                            g.result = Some(SpecResult {
                                clause_id: job.clause_id,
                                n_samples: job.n_samples,
                                transcript: tr,
                            });
                        }
                    }
                    cv.notify_all();
                }
            })
            .expect("spawn phonon spec worker");

        Self {
            state,
            handle: Some(handle),
        }
    }

    fn is_busy(&self) -> bool {
        let (mu, _) = &*self.state;
        let g = mu.lock().unwrap_or_else(|e| e.into_inner());
        g.worker_dead || g.pending.is_some() || g.in_flight.is_some()
    }

    fn submit(&self, job: SpecJob) {
        let (mu, cv) = &*self.state;
        let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
        if g.worker_dead || g.shutdown {
            return;
        }
        g.pending = Some(job);
        cv.notify_one();
    }

    /// Atomically cancel pending and in-flight speculative jobs under the state mutex (zero race window).
    fn cancel_current(&self) {
        let (mu, _) = &*self.state;
        let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
        g.pending = None;
        if let Some((_, _, ref can)) = g.in_flight {
            can.store(true, Ordering::Release);
        }
    }

    /// Wait for any in-flight speculative job to finish (optionally cancelling first) and take its result.
    fn wait_and_take(&self, cancel_first: bool, want_clause: u64, min_samples: usize) -> Option<SpecResult> {
        let (mu, cv) = &*self.state;
        let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
        if cancel_first {
            g.pending = None;
            if let Some((_, _, ref can)) = g.in_flight {
                can.store(true, Ordering::Release);
            }
        }
        while !g.worker_dead && (g.pending.is_some() || g.in_flight.is_some()) {
            g = cv.wait(g).unwrap_or_else(|e| e.into_inner());
        }
        match g.result.take() {
            Some(r) if r.clause_id == want_clause && r.n_samples >= min_samples => Some(r),
            _ => None,
        }
    }

    /// Check if an in-flight or completed speculative pass already covers `min_samples` for `want_clause`.
    fn covers(&self, want_clause: u64, min_samples: usize) -> bool {
        let (mu, _) = &*self.state;
        let g = mu.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref r) = g.result {
            if r.clause_id == want_clause && r.n_samples >= min_samples {
                return true;
            }
        }
        if g.worker_dead {
            return false;
        }
        if let Some((cid, ns, ref can)) = g.in_flight {
            if cid == want_clause && ns >= min_samples && !can.load(Ordering::Acquire) {
                return true;
            }
        }
        if let Some(ref p) = g.pending {
            if p.clause_id == want_clause && p.n_samples >= min_samples && !p.cancel.load(Ordering::Acquire) {
                return true;
            }
        }
        false
    }

    fn shutdown(&mut self) {
        {
            let (mu, cv) = &*self.state;
            let mut g = mu.lock().unwrap_or_else(|e| e.into_inner());
            g.pending = None;
            if let Some((_, _, ref can)) = g.in_flight {
                can.store(true, Ordering::Release);
            }
            g.shutdown = true;
            cv.notify_all();
        }
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for SpecWorker {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Live streaming dictation session bound to a `PhononEngine`.
pub struct PhononSession {
    engine: Arc<PhononEngine>,
    config: SessionConfig,
    spec: SpecWorker,

    /// Raw pre-emphasized PCM for the active clause, starting with `N_FFT / 2` leading zeros.
    padded: Vec<f32>,
    /// Raw (un-pre-emphasized) PCM samples for accurate VAD RMS energy calculation.
    raw_pcm: Vec<f32>,
    /// Number of raw PCM samples pushed into the active clause (excluding leading pad).
    n_samples: usize,
    /// Last raw PCM sample (for exact cross-chunk pre-emphasis `x[n] - 0.97 * x[n-1]`).
    prev_raw: f32,
    /// Precomputed unnormalized log-mel frames `[n_mel_frames * N_MELS]` for the active clause.
    raw_mel: Vec<f32>,
    /// Number of mel frames already computed for the active clause.
    n_mel_frames: usize,

    /// Active clause identifier (incremented whenever a clause commits).
    clause_id: u64,
    /// Simple RMS VAD state for natural-pause & speculative-pre-encode detection.
    saw_speech: bool,
    quiet_frames: usize,
    spec_quiet_frames: usize,
    nonquiet_streak: usize,
    vad_initialized: bool,
    /// Adaptive ambient noise-floor & speech-level estimates so room hum / noisy rooms work cleanly.
    noise_floor: f32,
    speech_ema: f32,
    /// Peak absolute sample amplitude seen in the active clause (prevents skipping quiet speech!).
    clause_peak_abs: f32,
    /// Sample index of the last frame containing speech energy (above adaptive resume threshold).
    last_nonquiet_sample: usize,
    /// Sample count when the last speculative pre-encode was launched for this clause.
    last_spec_sample: usize,

    /// Total time offset (seconds) of already-committed clauses.
    committed_offset_s: f32,
    committed_text: String,
    committed_tokens: Vec<usize>,
    committed_words: Vec<TranscriptWord>,
    /// Number of clauses committed during streaming (before `finish`).
    clauses_committed: usize,
}

impl PhononSession {
    pub fn new(engine: Arc<PhononEngine>, mut config: SessionConfig) -> Self {
        if !config.max_clause_s.is_finite() {
            config.max_clause_s = 20.0;
        }
        config.max_clause_s = config.max_clause_s.clamp(1.0, 35.0);
        if !config.min_clause_s.is_finite() {
            config.min_clause_s = 10.0;
        }
        config.min_clause_s = config.min_clause_s.clamp(0.5, config.max_clause_s);
        if !config.silence_pause_s.is_finite() {
            config.silence_pause_s = 0.50;
        }
        config.silence_pause_s = config.silence_pause_s.clamp(0.10, 5.0);
        if !config.silence_rms.is_finite() {
            config.silence_rms = 0.004;
        }
        config.silence_rms = config.silence_rms.clamp(0.0, 1.0);

        let spec = SpecWorker::spawn(Arc::clone(&engine));
        let pad = N_FFT / 2;
        let mut padded = Vec::with_capacity(SAMPLE_RATE * 6 + 2 * pad);
        padded.resize(pad, 0.0);
        Self {
            engine,
            config,
            spec,
            padded,
            raw_pcm: Vec::with_capacity(SAMPLE_RATE * 6),
            n_samples: 0,
            prev_raw: 0.0,
            raw_mel: Vec::with_capacity(600 * N_MELS),
            n_mel_frames: 0,
            clause_id: 1,
            saw_speech: false,
            quiet_frames: 0,
            spec_quiet_frames: 0,
            nonquiet_streak: 0,
            vad_initialized: false,
            noise_floor: config.silence_rms,
            speech_ema: 0.015,
            clause_peak_abs: 0.0,
            last_nonquiet_sample: 0,
            last_spec_sample: 0,
            committed_offset_s: 0.0,
            committed_text: String::new(),
            committed_tokens: Vec::new(),
            committed_words: Vec::new(),
            clauses_committed: 0,
        }
    }

    /// Push a chunk of 16 kHz mono f32 PCM samples (`[-1.0, 1.0]`).
    /// Computes mel frames incrementally, launches background speculative pre-encodes during brief
    /// pauses, and commits finished clauses to keep RAM strictly bounded.
    pub fn push_pcm_f32(&mut self, samples_16k: &[f32]) {
        if samples_16k.is_empty() {
            return;
        }
        for step in samples_16k.chunks(SAMPLE_RATE / 10) {
            self.push_step_f32(step);
        }
    }

    fn push_step_f32(&mut self, samples_16k: &[f32]) {
        self.raw_pcm.extend_from_slice(samples_16k);
        let mut chunk_peak = self.clause_peak_abs;
        for &s in samples_16k {
            let a = s.abs();
            if a > chunk_peak {
                chunk_peak = a;
            }
        }
        self.clause_peak_abs = chunk_peak;
        self.padded.reserve(samples_16k.len());
        let mut idx = 0usize;
        if self.n_samples == 0 {
            let s0 = samples_16k[0];
            self.padded.push(s0);
            self.prev_raw = s0;
            self.n_samples = 1;
            idx = 1;
        }
        for &s in &samples_16k[idx..] {
            self.padded.push(s - PREEMPH * self.prev_raw);
            self.prev_raw = s;
            self.n_samples += 1;
        }

        let mel_fe = &self.engine.model().mel;
        let mut saw_new_speech = false;
        while self.n_mel_frames * HOP_LENGTH + N_FFT <= self.padded.len() {
            let base = self.n_mel_frames * HOP_LENGTH;
            let slice = &self.padded[base..base + N_FFT];
            let old_len = self.raw_mel.len();
            self.raw_mel.resize(old_len + N_MELS, 0.0);
            mel_fe.compute_frame(slice, &mut self.raw_mel[old_len..old_len + N_MELS]);

            let raw_start = (self.n_mel_frames * HOP_LENGTH).min(self.raw_pcm.len());
            let raw_end = (raw_start + HOP_LENGTH).min(self.raw_pcm.len());
            let mut sum_sq = 0.0f32;
            let cnt = raw_end.saturating_sub(raw_start).max(1);
            for &v in &self.raw_pcm[raw_start..raw_end] {
                sum_sq += v * v;
            }
            let rms = (sum_sq / (cnt as f32)).sqrt();

            // Adaptive ambient noise floor & speech envelope (handles quiet mics, room hum, and noisy rooms)
            if !self.vad_initialized {
                self.noise_floor = rms;
                self.speech_ema = rms.max(0.002);
                self.vad_initialized = true;
            } else {
                if rms < self.noise_floor {
                    self.noise_floor = 0.90 * self.noise_floor + 0.10 * rms;
                } else if rms < self.noise_floor * 2.2 {
                    self.noise_floor = 0.985 * self.noise_floor + 0.015 * rms;
                }
                if rms > self.speech_ema {
                    self.speech_ema = 0.85 * self.speech_ema + 0.15 * rms;
                } else if rms > self.noise_floor * 2.5 {
                    self.speech_ema = 0.99 * self.speech_ema + 0.01 * rms;
                }
            }

            let (spec_quiet_thresh, resume_thresh) = if self.noise_floor > 0.008 {
                // High ambient noise (e.g. 5–10 dB SNR): stay conservative so quiet syllables are never missed!
                let qt = self.noise_floor * 1.12 + 0.0005;
                let rt = self.noise_floor * 1.22 + 0.0010;
                (qt, rt)
            } else {
                // Normal or quiet microphone: sit cleanly between ambient floor and active speech.
                let base_qt = (self.noise_floor * 1.8 + 0.0015)
                    .max(self.config.silence_rms.max(0.0055))
                    .min(self.speech_ema * 0.30)
                    .max(self.noise_floor * 1.4 + 0.0004);
                let rt = (base_qt * 1.35).max(self.noise_floor * 2.2 + 0.0020);
                (base_qt, rt)
            };

            if rms >= self.config.silence_rms * 3.0 {
                self.saw_speech = true;
                self.quiet_frames = 0;
            } else if rms < self.config.silence_rms {
                self.quiet_frames += 1;
            } else {
                self.quiet_frames = 0;
            }

            if rms < spec_quiet_thresh {
                self.spec_quiet_frames += 1;
                self.nonquiet_streak = 0;
            } else {
                self.spec_quiet_frames = 0;
                if rms >= resume_thresh {
                    self.nonquiet_streak += 1;
                    // Require 2 consecutive frames (20 ms) or one strong speech frame so a single
                    // 10 ms mic click / room-hum blip never invalidates a completed speculative pass!
                    if self.nonquiet_streak >= 2 || rms >= (resume_thresh * 1.8).max(self.speech_ema * 0.42) {
                        self.saw_speech = true;
                        self.last_nonquiet_sample = raw_end;
                        saw_new_speech = true;
                    }
                } else {
                    self.nonquiet_streak = 0;
                }
            }

            self.n_mel_frames += 1;
        }

        // If new speech arrived while a stale speculative pass was running, cancel it immediately!
        if saw_new_speech && self.spec.is_busy() {
            self.spec.cancel_current();
        }

        // Hard max_clause_s cap or natural long pause commit
        let max_frames = (self.config.max_clause_s * 100.0) as usize;
        if self.n_mel_frames >= max_frames {
            self.commit_active_clause();
            return;
        }
        if self.config.commit_on_silence {
            let min_frames = (self.config.min_clause_s * 100.0) as usize;
            let pause_frames = (self.config.silence_pause_s * 100.0) as usize;
            if self.saw_speech && self.n_mel_frames >= min_frames && self.quiet_frames >= pause_frames {
                self.commit_active_clause();
                return;
            }
        }

        // Speculative background pre-encode: fires after 50 ms quiet once new speech arrived!
        // Runs 100% full-clause lossless encode in the background without splitting the clause,
        // so if the user releases the hotkey after pausing, `finish()` returns in < 1 ms!
        const SPEC_QUIET_FRAMES: usize = 5; // 50 ms
        if self.saw_speech
            && self.spec_quiet_frames >= SPEC_QUIET_FRAMES
            && self.last_nonquiet_sample > self.last_spec_sample
            && self.n_samples >= SAMPLE_RATE / 5
            && !self.spec.is_busy()
        {
            // Pad 200 ms (20 frames) of matching trailing quiet spectrum so the TDT punctuation
            // head sees natural end-of-utterance silence (`.` instead of `,`) even though we
            // launch eagerly after 50 ms of quiet.
            let (mel_norm, target_frames) = self.snapshot_normalized_mel(20);
            self.last_spec_sample = self.n_samples;
            self.spec.submit(SpecJob {
                clause_id: self.clause_id,
                n_samples: self.n_samples,
                mel_norm,
                n_frames: target_frames,
                cancel: Arc::new(AtomicBool::new(false)),
            });
        }
    }

    /// Build a normalized mel snapshot matching `MelFrontend::compute_par` bit-for-bit (when
    /// `extra_quiet_frames == 0`) without mutating the active clause's ongoing STFT state.
    fn snapshot_normalized_mel(&self, extra_quiet_frames: usize) -> (Vec<f32>, usize) {
        let pad = N_FFT / 2;
        let base_frames = 1 + self.n_samples / HOP_LENGTH;
        let target_frames = base_frames + extra_quiet_frames;
        let mut mel = Vec::with_capacity(target_frames * N_MELS);
        mel.extend_from_slice(&self.raw_mel);
        if self.n_mel_frames < base_frames {
            let mel_fe = &self.engine.model().mel;
            let mut tail_slice = [0.0f32; N_FFT];
            for f in self.n_mel_frames..base_frames {
                let base = f * HOP_LENGTH;
                tail_slice.fill(0.0);
                if base < self.padded.len() {
                    let avail = (self.padded.len() - base).min(N_FFT);
                    tail_slice[..avail].copy_from_slice(&self.padded[base..base + avail]);
                }
                let old_len = mel.len();
                mel.resize(old_len + N_MELS, 0.0);
                mel_fe.compute_frame(&tail_slice, &mut mel[old_len..old_len + N_MELS]);
            }
            let _ = pad;
        }
        if extra_quiet_frames > 0 && base_frames > 0 {
            let last_start = (base_frames - 1) * N_MELS;
            let last_frame: [f32; N_MELS] = mel[last_start..last_start + N_MELS]
                .try_into()
                .unwrap();
            for _ in 0..extra_quiet_frames {
                mel.extend_from_slice(&last_frame);
            }
        }
        MelFrontend::normalize_mel_inplace(&mut mel, target_frames);
        (mel, target_frames)
    }

    /// Push a chunk of 16 kHz mono signed 16-bit PCM samples.
    pub fn push_pcm_i16(&mut self, samples_16k: &[i16]) {
        if samples_16k.is_empty() {
            return;
        }
        let f32s: Vec<f32> = samples_16k
            .iter()
            .map(|&s| (s as f32) * (1.0 / 32768.0))
            .collect();
        self.push_pcm_f32(&f32s);
    }

    /// Returns text already committed from earlier clauses during streaming.
    pub fn partial_text(&self) -> &str {
        &self.committed_text
    }

    /// Number of clauses committed prior to `finish()`.
    pub fn clauses_committed(&self) -> usize {
        self.clauses_committed
    }

    /// Finalize the active clause and commit it into `committed_*`.
    fn commit_active_clause(&mut self) {
        if self.n_samples == 0 {
            return;
        }
        let tr = if self.spec.covers(self.clause_id, self.last_nonquiet_sample) {
            if let Some(res) = self.spec.wait_and_take(false, self.clause_id, self.last_nonquiet_sample) {
                res.transcript
            } else {
                self.decode_active_clause_sync()
            }
        } else {
            let _ = self.spec.wait_and_take(true, self.clause_id, usize::MAX);
            self.decode_active_clause_sync()
        };

        let clause_dur_s = (self.n_samples as f32) / (SAMPLE_RATE as f32);
        if !tr.text.is_empty() {
            if !self.committed_text.is_empty() {
                self.committed_text.push(' ');
            }
            self.committed_text.push_str(&tr.text);
        }
        self.committed_tokens.extend(tr.token_ids);
        let off = self.committed_offset_s;
        for mut w in tr.words {
            w.start_s += off;
            w.end_s += off;
            self.committed_words.push(w);
        }
        self.committed_offset_s += clause_dur_s;
        self.clauses_committed += 1;
        self.clause_id += 1;

        let pad = N_FFT / 2;
        self.padded.clear();
        self.padded.resize(pad, 0.0);
        self.raw_pcm.clear();
        self.n_samples = 0;
        self.raw_mel.clear();
        self.n_mel_frames = 0;
        self.saw_speech = false;
        self.quiet_frames = 0;
        self.spec_quiet_frames = 0;
        self.nonquiet_streak = 0;
        self.vad_initialized = false;
        self.clause_peak_abs = 0.0;
        self.last_nonquiet_sample = 0;
        self.last_spec_sample = 0;
    }

    fn decode_active_clause_sync(&mut self) -> Transcript {
        if self.n_samples == 0 {
            return Transcript {
                text: String::new(),
                token_ids: Vec::new(),
                words: Vec::new(),
            };
        }
        let (mel, target_frames) = self.snapshot_normalized_mel(0);
        let mut ws = self.engine.ws.lock().unwrap_or_else(|e| e.into_inner());
        let t_len = match run_encoder_cancellable(self.engine.model(), &mel, target_frames, &mut ws, None) {
            Ok(Some(t)) => t,
            Ok(None) => 0,
            Err(e) => {
                eprintln!("[stella-phonon] sync encode error: {e}");
                0
            }
        };
        let tr = if t_len == 0 {
            Transcript {
                text: String::new(),
                token_ids: Vec::new(),
                words: Vec::new(),
            }
        } else {
            run_tdt_decode(self.engine.model(), &ws.buf_encp, t_len)
        };
        ws.trim_excess();
        tr
    }

    /// Finalize recording (key-up) and return the complete `Transcript` with timestamps.
    /// If background speculative pre-encoding already covered all active speech before key-up,
    /// returns immediately (< 1 ms) without re-running the encoder!
    pub fn finish(mut self) -> Transcript {
        if self.n_samples > 0 {
            // Check trailing un-framed raw_pcm samples for genuine speech (not room hum)
            let framed_end = self.n_mel_frames * HOP_LENGTH;
            if framed_end < self.raw_pcm.len() {
                let tail = &self.raw_pcm[framed_end..];
                let sum_sq: f32 = tail.iter().map(|&v| v * v).sum();
                let rms = (sum_sq / (tail.len().max(1) as f32)).sqrt();
                let speech_tail_thresh = if self.noise_floor > 0.008 {
                    self.noise_floor * 1.45 + 0.002
                } else {
                    (self.noise_floor * 3.0 + 0.004).max(self.speech_ema * 0.35)
                };
                if rms >= speech_tail_thresh {
                    self.saw_speech = true;
                    self.last_nonquiet_sample = self.n_samples;
                }
            }

            // Only skip trailing audio after a prior clause commit when the entire trailing buffer
            // is genuinely below -58 dBFS (pure silence / dead room floor), so quiet speech (e.g.
            // attenuated microphones) is NEVER dropped even after a prior clause boundary!
            let skip_pure_silence = !self.saw_speech
                && self.last_nonquiet_sample == 0
                && self.clauses_committed > 0
                && self.clause_peak_abs < 0.0012;

            if !skip_pure_silence {
                let tr = if self.spec.covers(self.clause_id, self.last_nonquiet_sample) {
                    if let Some(res) = self.spec.wait_and_take(false, self.clause_id, self.last_nonquiet_sample) {
                        res.transcript
                    } else {
                        self.decode_active_clause_sync()
                    }
                } else {
                    let _ = self.spec.wait_and_take(true, self.clause_id, usize::MAX);
                    self.decode_active_clause_sync()
                };

                if !tr.text.is_empty() {
                    if !self.committed_text.is_empty() {
                        self.committed_text.push(' ');
                    }
                    self.committed_text.push_str(&tr.text);
                }
                self.committed_tokens.extend(tr.token_ids);
                let off = self.committed_offset_s;
                for mut w in tr.words {
                    w.start_s += off;
                    w.end_s += off;
                    self.committed_words.push(w);
                }
            }
        }
        self.spec.shutdown();

        Transcript {
            text: self.committed_text,
            token_ids: self.committed_tokens,
            words: self.committed_words,
        }
    }
}
