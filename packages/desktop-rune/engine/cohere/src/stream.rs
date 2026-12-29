use std::time::Instant;

use crate::{CohereEngine, TranscribeOptions};

/// Incremental dictation session that encodes & decodes completed clauses on natural
/// speech pauses while the user is still holding the dictation key, so key-up latency
/// only pays for the final clause (typically 2-5 seconds of audio).
pub struct StreamingSession<'a> {
    engine: std::sync::Arc<CohereEngine>,
    opts: TranscribeOptions<'a>,
    buf: Vec<f32>,
    clauses: Vec<String>,
    peak_rms: f32,
    silence_ms: usize,
    pub clauses_committed: usize,
    pub background_ms: f64,
}

impl<'a> StreamingSession<'a> {
    pub fn new(engine: std::sync::Arc<CohereEngine>, opts: TranscribeOptions<'a>) -> Self {
        Self {
            engine,
            opts,
            buf: Vec::with_capacity(16000 * 16),
            clauses: Vec::new(),
            peak_rms: 0.02,
            silence_ms: 0,
            clauses_committed: 0,
            background_ms: 0.0,
        }
    }

    /// Feed incoming 16 kHz mono PCM samples (e.g. 100ms-500ms chunks from mic).
    /// Returns any newly committed clause text (for live preview).
    pub fn push_audio(&mut self, samples: &[f32]) -> Result<Option<String>, String> {
        let frame_len = 800; // 50 ms at 16 kHz
        let mut committed = None;

        for chunk in samples.chunks(frame_len) {
            self.buf.extend_from_slice(chunk);
            let rms = rms_f32(chunk);
            if rms > self.peak_rms {
                self.peak_rms = self.peak_rms * 0.8 + rms * 0.2;
            }
            let thresh = (self.peak_rms * 0.14).clamp(0.004, 0.025);
            if rms < thresh {
                self.silence_ms += (chunk.len() * 1000) / 16000;
            } else {
                self.silence_ms = 0;
            }

            let buf_secs = self.buf.len() as f32 / 16000.0;
            // Commit a completed clause when we have >= 5s of speech and a >= 500ms pause,
            // or force-split at lowest-energy point if >= 28s without a pause.
            if (buf_secs >= 5.0 && self.silence_ms >= 500) || buf_secs >= 28.0 {
                let split_idx = if buf_secs >= 28.0 {
                    find_min_energy_split(&self.buf, 16000 * 20, self.buf.len())
                } else {
                    // Leave 100ms of silence on the tail for clean start of next clause
                    self.buf.len().saturating_sub(1600)
                };
                if split_idx >= 16000 {
                    let clause_pcm: Vec<f32> = self.buf.drain(..split_idx).collect();
                    self.silence_ms = 0;
                    if rms_f32(&clause_pcm) <= 0.002 {
                        continue;
                    }
                    let t0 = Instant::now();
                    let res = self.engine.transcribe(&clause_pcm, &self.opts)?;
                    self.background_ms += t0.elapsed().as_secs_f64() * 1000.0;
                    let trimmed = res.text.trim().to_string();
                    if !trimmed.is_empty() {
                        self.clauses.push(trimmed.clone());
                        self.clauses_committed += 1;
                        committed = Some(trimmed);
                    }
                }
            }
        }
        Ok(committed)
    }

    pub fn partial_text(&self) -> String {
        self.clauses.join(" ")
    }

    /// Called on hotkey release (key-up). Encodes & decodes only the remaining tail audio.
    /// Returns `(full_text, key_up_latency_ms, tail_audio_secs)`.
    pub fn finish(mut self) -> Result<(String, f64, f64), String> {
        let t0 = Instant::now();
        let tail_secs = self.buf.len() as f64 / 16000.0;
        if self.buf.len() >= 320 {
            // Only transcribe tail if it contains non-trivial energy
            if rms_f32(&self.buf) > 0.002 {
                let res = self.engine.transcribe(&self.buf, &self.opts)?;
                let trimmed = res.text.trim().to_string();
                if !trimmed.is_empty() {
                    self.clauses.push(trimmed);
                }
            }
        }
        let key_up_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok((self.clauses.join(" "), key_up_ms, tail_secs))
    }
}

#[inline]
fn rms_f32(s: &[f32]) -> f32 {
    if s.is_empty() {
        return 0.0;
    }
    let mut sum = 0.0f32;
    for &v in s {
        sum += v * v;
    }
    (sum / s.len() as f32).sqrt()
}

fn find_min_energy_split(buf: &[f32], start: usize, end: usize) -> usize {
    let win = 1600; // 100ms
    let mut best_pos = end;
    let mut best_e = f32::INFINITY;
    let mut pos = start;
    while pos + win <= end {
        let e = rms_f32(&buf[pos..pos + win]);
        if e < best_e {
            best_e = e;
            best_pos = pos + win / 2;
        }
        pos += 800;
    }
    best_pos
}
