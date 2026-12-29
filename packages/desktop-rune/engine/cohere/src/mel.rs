use crate::pool::ThreadPool;
use std::f64::consts::PI;

pub struct MelFrontend {
    pub num_mels: usize,
    pub n_fft: usize,
    pub win_length: usize,
    pub hop_length: usize,
    pub pre_emphasis: f64,
    pub filterbank: Vec<f32>, // [num_mels * (n_fft/2 + 1)]
    pub window: Vec<f64>,     // [n_fft] zero-padded symmetric Hann
    fft_plan: Radix2Plan,
    // Precomputed sparse nonzero bounds [start_k, end_k) per mel bin for 6x faster filterbank matmul!
    fb_bounds: Vec<(usize, usize)>,
}

impl MelFrontend {
    pub fn new(
        num_mels: usize,
        n_fft: usize,
        win_length: usize,
        hop_length: usize,
        pre_emphasis: f64,
        filterbank: Vec<f32>,
        window_f32: &[f32],
    ) -> Self {
        let mut window = vec![0.0f64; n_fft];
        let pad_each = (n_fft - win_length) / 2;
        for (k, &v) in window_f32.iter().take(win_length).enumerate() {
            window[pad_each + k] = v as f64;
        }
        let n_freq = n_fft / 2 + 1;
        let mut fb_bounds = Vec::with_capacity(num_mels);
        for m in 0..num_mels {
            let row = &filterbank[m * n_freq..(m + 1) * n_freq];
            let first = row.iter().position(|&v| v != 0.0).unwrap_or(0);
            let last = row.iter().rposition(|&v| v != 0.0).map_or(0, |i| i + 1);
            fb_bounds.push((first, last));
        }
        Self {
            num_mels,
            n_fft,
            win_length,
            hop_length,
            pre_emphasis,
            filterbank,
            window,
            fft_plan: Radix2Plan::new(n_fft),
            fb_bounds,
        }
    }

    /// Computes Cohere Transcribe 2.0 log-mel features in parallel.
    /// Returns `[n_frames, num_mels]` (time-major) and `n_frames`.
    pub fn compute(&self, pool: &ThreadPool, pcm: &[f32]) -> (Vec<f32>, usize) {
        let n_samples = pcm.len();
        let n_fft = self.n_fft;
        let hop = self.hop_length;
        let n_mels = self.num_mels;
        let n_freq = n_fft / 2 + 1;
        let pad = n_fft / 2;
        let n_frames = 1 + n_samples / hop;

        let mut padded = vec![0.0f64; n_samples + 2 * pad];
        if n_samples > 0 {
            if self.pre_emphasis != 0.0 {
                let alpha = self.pre_emphasis;
                padded[pad] = pcm[0] as f64;
                for i in 1..n_samples {
                    padded[pad + i] = (pcm[i] as f64) - alpha * (pcm[i - 1] as f64);
                }
            } else {
                for i in 0..n_samples {
                    padded[pad + i] = pcm[i] as f64;
                }
            }
        }

        let log_guard = (2.0f64).powi(-24);
        // Store time-major [n_frames, n_mels] during STFT for zero false-sharing across threads
        let mut log_mel_tm = vec![0.0f64; n_frames * n_mels];
        let lm_ptr = log_mel_tm.as_mut_ptr() as usize;

        pool.parallel_for_chunks(n_frames, 32, |ts, te| {
            let mut buf = vec![0.0f64; n_fft * 2];
            let mut power = vec![0.0f64; n_freq];
            for t in ts..te {
                let start = t * hop;
                for i in 0..n_fft {
                    buf[2 * i] = padded[start + i] * self.window[i];
                    buf[2 * i + 1] = 0.0;
                }
                self.fft_plan.fft_inplace(&mut buf);
                for k in 0..n_freq {
                    let re = buf[2 * k];
                    let im = buf[2 * k + 1];
                    power[k] = re * re + im * im;
                }
                let dst = unsafe {
                    std::slice::from_raw_parts_mut((lm_ptr as *mut f64).add(t * n_mels), n_mels)
                };
                for m in 0..n_mels {
                    let (k0, k1) = self.fb_bounds[m];
                    let fb_row = &self.filterbank[m * n_freq..];
                    let mut acc = 0.0f64;
                    for k in k0..k1 {
                        acc += (fb_row[k] as f64) * power[k];
                    }
                    dst[m] = (acc + log_guard).ln();
                }
            }
        });

        let n_norm = n_frames.saturating_sub(1);
        let mut out = vec![0.0f32; n_frames * n_mels];
        if n_norm >= 2 {
            let norm_eps = 1e-5f64;
            for m in 0..n_mels {
                let mut sum = 0.0f64;
                for t in 0..n_norm {
                    sum += log_mel_tm[t * n_mels + m];
                }
                let mean = sum / (n_norm as f64);
                let mut sumsq = 0.0f64;
                for t in 0..n_norm {
                    let d = log_mel_tm[t * n_mels + m] - mean;
                    sumsq += d * d;
                }
                let std = (sumsq / ((n_norm - 1) as f64)).sqrt();
                let inv = 1.0 / (std + norm_eps);
                for t in 0..n_norm {
                    out[t * n_mels + m] = ((log_mel_tm[t * n_mels + m] - mean) * inv) as f32;
                }
            }
        }

        (out, n_frames)
    }
}

struct Radix2Plan {
    n: usize,
    bitrev: Vec<usize>,
    twiddles: Vec<(f64, f64)>,
}

impl Radix2Plan {
    fn new(n: usize) -> Self {
        let log_n = n.trailing_zeros() as usize;
        let mut bitrev = vec![0usize; n];
        for i in 0..n {
            bitrev[i] = i.reverse_bits() >> (usize::BITS as usize - log_n);
        }
        let mut twiddles = Vec::with_capacity(n);
        let mut len = 2;
        while len <= n {
            let half = len / 2;
            let ang = -2.0 * PI / (len as f64);
            for k in 0..half {
                let a = ang * (k as f64);
                twiddles.push((a.cos(), a.sin()));
            }
            len <<= 1;
        }
        Self {
            n,
            bitrev,
            twiddles,
        }
    }

    fn fft_inplace(&self, buf: &mut [f64]) {
        let n = self.n;
        for i in 0..n {
            let j = self.bitrev[i];
            if i < j {
                buf.swap(2 * i, 2 * j);
                buf.swap(2 * i + 1, 2 * j + 1);
            }
        }
        let mut tw_off = 0;
        let mut len = 2;
        while len <= n {
            let half = len / 2;
            let mut i = 0;
            while i < n {
                for k in 0..half {
                    let (wr, wi) = self.twiddles[tw_off + k];
                    let u_idx = 2 * (i + k);
                    let v_idx = 2 * (i + k + half);
                    let ur = buf[u_idx];
                    let ui = buf[u_idx + 1];
                    let vr = buf[v_idx];
                    let vi = buf[v_idx + 1];
                    let tr = wr * vr - wi * vi;
                    let ti = wr * vi + wi * vr;
                    buf[u_idx] = ur + tr;
                    buf[u_idx + 1] = ui + ti;
                    buf[v_idx] = ur - tr;
                    buf[v_idx + 1] = ui - ti;
                }
                i += len;
            }
            tw_off += half;
            len <<= 1;
        }
    }
}
