//! Exact Parakeet/Phonon-2.5 128-bin Slaney log-mel frontend (16 kHz).
//!
//! Matches `ParakeetFeatureExtractor` / `engine_phonon2_cpu._log_mel`:
//! - pre-emphasis 0.97 (`x[0] = w[0]`, `x[t] = w[t] - 0.97 * w[t-1]`)
//! - centered zero-padded 512-pt STFT, hop 160, symmetric Hann window of length 400
//! - power spectrum `re^2 + im^2` (257 bins)
//! - 128-bin Slaney-normalized triangular mel filterbank (0..8000 Hz)
//! - `ln(mel + 2^-24)`
//! - per-feature unbiased mean/std normalization (`(x - mean) / (sqrt(var) + 1e-5)`)

use std::f64::consts::PI;

pub const SAMPLE_RATE: usize = 16_000;
pub const N_FFT: usize = 512;
pub const N_BINS: usize = N_FFT / 2 + 1; // 257
pub const HOP_LENGTH: usize = 160;
pub const WIN_LENGTH: usize = 400;
pub const N_MELS: usize = 128;
pub const PREEMPH: f32 = 0.97;
pub const LOG_GUARD: f32 = 1.0 / 16_777_216.0; // 2^-24

/// Precomputed Slaney mel filterbank and FFT twiddle tables.
pub struct MelFrontend {
    /// Symmetric Hann window padded to 512 (centered: 56 zeros, 400 Hann, 56 zeros).
    window: [f32; N_FFT],
    /// Sparse mel filterbank: for each mel bin, `(start_bin, weights)` over `0..257`.
    /// Exploiting sparsity cuts mel matmul work by ~30x!
    mel_ranges: [(usize, usize); N_MELS],
    mel_weights: Vec<f32>,
    /// Bit-reversal table for 512-pt radix-2 FFT.
    bitrev: [u16; N_FFT],
    /// Twiddle factors `(cos, -sin)` for each radix-2 stage.
    twiddle_re: [f32; N_FFT / 2],
    twiddle_im: [f32; N_FFT / 2],
}

fn hz_to_mel(f: f64) -> f64 {
    const F_SP: f64 = 200.0 / 3.0;
    const MIN_LOG_HZ: f64 = 1000.0;
    const MIN_LOG_MEL: f64 = MIN_LOG_HZ / F_SP;
    let logstep = 6.4_f64.ln() / 27.0;
    if f >= MIN_LOG_HZ {
        MIN_LOG_MEL + (f.max(1e-30) / MIN_LOG_HZ).ln() / logstep
    } else {
        f / F_SP
    }
}

fn mel_to_hz(m: f64) -> f64 {
    const F_SP: f64 = 200.0 / 3.0;
    const MIN_LOG_HZ: f64 = 1000.0;
    const MIN_LOG_MEL: f64 = MIN_LOG_HZ / F_SP;
    let logstep = 6.4_f64.ln() / 27.0;
    if m >= MIN_LOG_MEL {
        MIN_LOG_HZ * (logstep * (m - MIN_LOG_MEL)).exp()
    } else {
        F_SP * m
    }
}

impl MelFrontend {
    pub fn new() -> Self {
        // Symmetric Hann window of length 400 (torch.hann_window(400, periodic=False)), centered in 512.
        let mut window = [0.0f32; N_FFT];
        let pad = (N_FFT - WIN_LENGTH) / 2; // 56
        for i in 0..WIN_LENGTH {
            let v = 0.5 * (1.0 - (2.0 * PI * (i as f64) / ((WIN_LENGTH - 1) as f64)).cos());
            window[pad + i] = v as f32;
        }

        // Slaney mel filterbank matching librosa.filters.mel(16000, 512, 128, norm="slaney")
        let sr_half = (SAMPLE_RATE as f64) * 0.5;
        let mut fftfreqs = [0.0f64; N_BINS];
        for k in 0..N_BINS {
            fftfreqs[k] = sr_half * (k as f64) / ((N_BINS - 1) as f64);
        }
        let m_min = hz_to_mel(0.0);
        let m_max = hz_to_mel(sr_half);
        let mut mel_f = [0.0f64; N_MELS + 2];
        for i in 0..(N_MELS + 2) {
            let m = m_min + (m_max - m_min) * (i as f64) / ((N_MELS + 1) as f64);
            mel_f[i] = mel_to_hz(m);
        }

        let mut mel_ranges = [(0usize, 0usize); N_MELS];
        let mut mel_weights = Vec::with_capacity(1024);
        for i in 0..N_MELS {
            let f_lo = mel_f[i];
            let f_mid = mel_f[i + 1];
            let f_hi = mel_f[i + 2];
            let enorm = 2.0 / (f_hi - f_lo);
            let mut first = N_BINS;
            let mut last = 0usize;
            let mut row = [0.0f32; N_BINS];
            for k in 0..N_BINS {
                let lower = (fftfreqs[k] - f_lo) / (f_mid - f_lo);
                let upper = (f_hi - fftfreqs[k]) / (f_hi - f_mid);
                let w = lower.min(upper).max(0.0) * enorm;
                if w > 0.0 {
                    row[k] = w as f32;
                    if first == N_BINS {
                        first = k;
                    }
                    last = k + 1;
                }
            }
            if first < last {
                let start = mel_weights.len();
                mel_weights.extend_from_slice(&row[first..last]);
                mel_ranges[i] = (first, last - first);
                let _ = start;
            }
        }

        // Bit-reversal for 512 = 2^9
        let mut bitrev = [0u16; N_FFT];
        for i in 0..N_FFT {
            let mut x = i;
            let mut r = 0usize;
            for _ in 0..9 {
                r = (r << 1) | (x & 1);
                x >>= 1;
            }
            bitrev[i] = r as u16;
        }

        let mut twiddle_re = [0.0f32; N_FFT / 2];
        let mut twiddle_im = [0.0f32; N_FFT / 2];
        for k in 0..(N_FFT / 2) {
            let ang = -2.0 * PI * (k as f64) / (N_FFT as f64);
            twiddle_re[k] = ang.cos() as f32;
            twiddle_im[k] = ang.sin() as f32;
        }

        Self {
            window,
            mel_ranges,
            mel_weights,
            bitrev,
            twiddle_re,
            twiddle_im,
        }
    }

    #[inline]
    fn fft_512(&self, re: &mut [f32; N_FFT], im: &mut [f32; N_FFT]) {
        // Bit-reversal permutation
        for i in 0..N_FFT {
            let j = self.bitrev[i] as usize;
            if i < j {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        // Iterative Cooley-Tukey radix-2 DIT
        let mut half = 1usize;
        let mut step_shift = 8usize; // log2(512/2) = 8
        while half < N_FFT {
            let len = half << 1;
            let mut start = 0usize;
            while start < N_FFT {
                for k in 0..half {
                    let tw = k << step_shift;
                    let wr = self.twiddle_re[tw];
                    let wi = self.twiddle_im[tw];
                    let i0 = start + k;
                    let i1 = i0 + half;
                    let tr = wr * re[i1] - wi * im[i1];
                    let ti = wr * im[i1] + wi * re[i1];
                    re[i1] = re[i0] - tr;
                    im[i1] = im[i0] - ti;
                    re[i0] += tr;
                    im[i0] += ti;
                }
                start += len;
            }
            half = len;
            step_shift = step_shift.saturating_sub(1);
        }
    }

    /// Compute a single unnormalized 128-bin log-mel frame from a 512-sample pre-emphasized slice.
    #[inline]
    pub fn compute_frame(&self, slice_512: &[f32], out_128: &mut [f32]) {
        debug_assert_eq!(slice_512.len(), N_FFT);
        debug_assert_eq!(out_128.len(), N_MELS);
        let mut re = [0.0f32; N_FFT];
        let mut im = [0.0f32; N_FFT];
        let mut power = [0.0f32; N_BINS];
        for i in 0..N_FFT {
            re[i] = slice_512[i] * self.window[i];
        }
        self.fft_512(&mut re, &mut im);
        for k in 0..N_BINS {
            power[k] = re[k] * re[k] + im[k] * im[k];
        }
        let mut w_off = 0usize;
        for m in 0..N_MELS {
            let (k0, len) = self.mel_ranges[m];
            let ws = &self.mel_weights[w_off..w_off + len];
            let ps = &power[k0..k0 + len];
            let mut acc = 0.0f32;
            for j in 0..len {
                acc += ws[j] * ps[j];
            }
            w_off += len;
            out_128[m] = (acc + LOG_GUARD).ln();
        }
    }

    /// Per-feature unbiased normalization over `[n_frames, 128]` in place.
    pub fn normalize_mel_inplace(mel: &mut [f32], n_frames: usize) {
        if n_frames <= 1 {
            return;
        }
        let inv_n = 1.0f64 / (n_frames as f64);
        let inv_nm1 = 1.0f64 / ((n_frames - 1) as f64);
        let mut mean = [0.0f64; N_MELS];
        for f in 0..n_frames {
            let row = &mel[f * N_MELS..(f + 1) * N_MELS];
            for m in 0..N_MELS {
                mean[m] += row[m] as f64;
            }
        }
        for m in 0..N_MELS {
            mean[m] *= inv_n;
        }
        let mut var = [0.0f64; N_MELS];
        for f in 0..n_frames {
            let row = &mel[f * N_MELS..(f + 1) * N_MELS];
            for m in 0..N_MELS {
                let d = (row[m] as f64) - mean[m];
                var[m] += d * d;
            }
        }
        let mut inv_std = [0.0f32; N_MELS];
        let mut mean_f32 = [0.0f32; N_MELS];
        for m in 0..N_MELS {
            mean_f32[m] = mean[m] as f32;
            inv_std[m] = (1.0f64 / ((var[m] * inv_nm1).sqrt() + 1e-5)) as f32;
        }
        for f in 0..n_frames {
            let row = &mut mel[f * N_MELS..(f + 1) * N_MELS];
            for m in 0..N_MELS {
                row[m] = (row[m] - mean_f32[m]) * inv_std[m];
            }
        }
    }

    /// Compute normalized `[T_mel, 128]` log-mel features from 16 kHz mono f32 PCM (parallelized!).
    pub fn compute_par(&self, pool: &crate::pool::ThreadPool, wave: &[f32]) -> (Vec<f32>, usize) {
        if wave.is_empty() {
            return (Vec::new(), 0);
        }
        let n_samples = wave.len();
        let n_frames = 1 + n_samples / HOP_LENGTH;

        let pad = N_FFT / 2;
        let mut padded = vec![0.0f32; n_samples + 2 * pad];
        padded[pad] = wave[0];
        for i in 1..n_samples {
            padded[pad + i] = wave[i] - PREEMPH * wave[i - 1];
        }

        let mut mel = vec![0.0f32; n_frames * N_MELS];
        let mel_ptr = mel.as_mut_ptr() as usize;
        let padded_ref = padded.as_slice();

        pool.parallel_for_chunks(n_frames, 16, |fs, fe| {
            let mut re = [0.0f32; N_FFT];
            let mut im = [0.0f32; N_FFT];
            let mut power = [0.0f32; N_BINS];
            for f in fs..fe {
                let base = f * HOP_LENGTH;
                let slice = &padded_ref[base..base + N_FFT];
                for i in 0..N_FFT {
                    re[i] = slice[i] * self.window[i];
                    im[i] = 0.0;
                }
                self.fft_512(&mut re, &mut im);
                for k in 0..N_BINS {
                    power[k] = re[k] * re[k] + im[k] * im[k];
                }
                let out_row = unsafe {
                    std::slice::from_raw_parts_mut((mel_ptr as *mut f32).add(f * N_MELS), N_MELS)
                };
                let mut w_off = 0usize;
                for m in 0..N_MELS {
                    let (k0, len) = self.mel_ranges[m];
                    let ws = &self.mel_weights[w_off..w_off + len];
                    let ps = &power[k0..k0 + len];
                    let mut acc = 0.0f32;
                    for j in 0..len {
                        acc += ws[j] * ps[j];
                    }
                    w_off += len;
                    out_row[m] = (acc + LOG_GUARD).ln();
                }
            }
        });

        // Per-feature unbiased normalization over `n_frames`
        if n_frames > 1 {
            let inv_n = 1.0f64 / (n_frames as f64);
            let inv_nm1 = 1.0f64 / ((n_frames - 1) as f64);
            let mut mean = [0.0f64; N_MELS];
            for f in 0..n_frames {
                let row = &mel[f * N_MELS..(f + 1) * N_MELS];
                for m in 0..N_MELS {
                    mean[m] += row[m] as f64;
                }
            }
            for m in 0..N_MELS {
                mean[m] *= inv_n;
            }
            let mut var = [0.0f64; N_MELS];
            for f in 0..n_frames {
                let row = &mel[f * N_MELS..(f + 1) * N_MELS];
                for m in 0..N_MELS {
                    let d = (row[m] as f64) - mean[m];
                    var[m] += d * d;
                }
            }
            let mut inv_std = [0.0f32; N_MELS];
            let mut mean_f32 = [0.0f32; N_MELS];
            for m in 0..N_MELS {
                mean_f32[m] = mean[m] as f32;
                inv_std[m] = (1.0f64 / ((var[m] * inv_nm1).sqrt() + 1e-5)) as f32;
            }
            for f in 0..n_frames {
                let row = &mut mel[f * N_MELS..(f + 1) * N_MELS];
                for m in 0..N_MELS {
                    row[m] = (row[m] - mean_f32[m]) * inv_std[m];
                }
            }
        }

        (mel, n_frames)
    }

    /// Compute normalized `[T_mel, 128]` log-mel features from 16 kHz mono f32 PCM.
    pub fn compute(&self, wave: &[f32]) -> (Vec<f32>, usize) {
        if wave.is_empty() {
            return (Vec::new(), 0);
        }
        let n_samples = wave.len();
        let n_frames = 1 + n_samples / HOP_LENGTH;

        // Pre-emphasis with centered zero padding (256 zeros on each side)
        let pad = N_FFT / 2;
        let mut padded = vec![0.0f32; n_samples + 2 * pad];
        padded[pad] = wave[0];
        for i in 1..n_samples {
            padded[pad + i] = wave[i] - PREEMPH * wave[i - 1];
        }

        let mut mel = vec![0.0f32; n_frames * N_MELS];
        let mut re = [0.0f32; N_FFT];
        let mut im = [0.0f32; N_FFT];
        let mut power = [0.0f32; N_BINS];

        for f in 0..n_frames {
            let base = f * HOP_LENGTH;
            let slice = &padded[base..base + N_FFT];
            for i in 0..N_FFT {
                re[i] = slice[i] * self.window[i];
                im[i] = 0.0;
            }
            self.fft_512(&mut re, &mut im);
            for k in 0..N_BINS {
                power[k] = re[k] * re[k] + im[k] * im[k];
            }
            let out_row = &mut mel[f * N_MELS..(f + 1) * N_MELS];
            let mut w_off = 0usize;
            for m in 0..N_MELS {
                let (k0, len) = self.mel_ranges[m];
                let ws = &self.mel_weights[w_off..w_off + len];
                let ps = &power[k0..k0 + len];
                let mut acc = 0.0f32;
                for j in 0..len {
                    acc += ws[j] * ps[j];
                }
                w_off += len;
                out_row[m] = (acc + LOG_GUARD).ln();
            }
        }

        // Per-feature unbiased normalization over `n_frames`
        if n_frames > 1 {
            let inv_n = 1.0f64 / (n_frames as f64);
            let inv_nm1 = 1.0f64 / ((n_frames - 1) as f64);
            let mut mean = [0.0f64; N_MELS];
            for f in 0..n_frames {
                let row = &mel[f * N_MELS..(f + 1) * N_MELS];
                for m in 0..N_MELS {
                    mean[m] += row[m] as f64;
                }
            }
            for m in 0..N_MELS {
                mean[m] *= inv_n;
            }
            let mut var = [0.0f64; N_MELS];
            for f in 0..n_frames {
                let row = &mel[f * N_MELS..(f + 1) * N_MELS];
                for m in 0..N_MELS {
                    let d = (row[m] as f64) - mean[m];
                    var[m] += d * d;
                }
            }
            let mut inv_std = [0.0f32; N_MELS];
            let mut mean_f32 = [0.0f32; N_MELS];
            for m in 0..N_MELS {
                mean_f32[m] = mean[m] as f32;
                inv_std[m] = (1.0f64 / ((var[m] * inv_nm1).sqrt() + 1e-5)) as f32;
            }
            for f in 0..n_frames {
                let row = &mut mel[f * N_MELS..(f + 1) * N_MELS];
                for m in 0..N_MELS {
                    row[m] = (row[m] - mean_f32[m]) * inv_std[m];
                }
            }
        }

        (mel, n_frames)
    }
}

impl Default for MelFrontend {
    fn default() -> Self {
        Self::new()
    }
}
