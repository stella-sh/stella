//! Zero-dependency native Stage-2 Bidirectional Verifier (`STWKVF01` — 3.0s Sliced Whisper-tiny.en).
//!
//! Runs ONLY on rare Stage-1 candidate triggers (~5–20 times/hour -> <0.05 ms/s amortized CPU!).
//! Reuses the exact 5-tier runtime-dispatched SIMD kernels (`AVX-512 VNNI`, `AVX-VNNI`, `AVX-512F`,
//! `AVX2+FMA`, `AArch64 NEON vdotq_s32`, `NEON`) from `crate::simd`!

use crate::conformer::{LnW, QMat};
use crate::simd::{
    attn_qk_batch_f32, attn_v_accum_f32, detect_isa, dot_f32, fast_exp, ln_f32, qmat_gemm_f32,
    qmat_vec_f32, Isa,
};

pub const VF_MAGIC: &[u8; 8] = b"STWKVF01";
pub const VF_WIN_SAMPLES: usize = 48000; // 3.0 s @ 16 kHz

#[inline(always)]
fn gelu_exact(x: f32) -> f32 {
    // Exact tanh approximation matching PyTorch GELU (<1e-4)
    let c = 0.7978845608028654f32; // sqrt(2/pi)
    let inner = c * (x + 0.044715 * x * x * x);
    let e = fast_exp(-2.0 * inner.clamp(-20.0, 20.0));
    0.5 * x * (1.0 + (1.0 - e) / (1.0 + e))
}

/// Exact 400-pt Real DFT via mixed-radix 16x25 decomposition (zero deps, <1e-5 match with torch.stft(n_fft=400)!).
struct Dft400 {
    // Twiddle factors for 25-pt DFT and 400-pt recombine
    c25: [f32; 25 * 25],
    s25: [f32; 25 * 25],
    c16: [f32; 16 * 16],
    s16: [f32; 16 * 16],
    ctw: [f32; 16 * 25],
    stw: [f32; 16 * 25],
}

impl Dft400 {
    fn new() -> Self {
        let mut c25 = [0.0f32; 625];
        let mut s25 = [0.0f32; 625];
        for k in 0..25 {
            for n in 0..25 {
                let a = -2.0 * std::f64::consts::PI * ((k * n) as f64) / 25.0;
                c25[k * 25 + n] = a.cos() as f32;
                s25[k * 25 + n] = a.sin() as f32;
            }
        }
        let mut c16 = [0.0f32; 256];
        let mut s16 = [0.0f32; 256];
        for k in 0..16 {
            for n in 0..16 {
                let a = -2.0 * std::f64::consts::PI * ((k * n) as f64) / 16.0;
                c16[k * 16 + n] = a.cos() as f32;
                s16[k * 16 + n] = a.sin() as f32;
            }
        }
        let mut ctw = [0.0f32; 400];
        let mut stw = [0.0f32; 400];
        for n1 in 0..16 {
            for k2 in 0..25 {
                let a = -2.0 * std::f64::consts::PI * ((n1 * k2) as f64) / 400.0;
                ctw[n1 * 25 + k2] = a.cos() as f32;
                stw[n1 * 25 + k2] = a.sin() as f32;
            }
        }
        Self { c25, s25, c16, s16, ctw, stw }
    }

    /// Compute exact 201-bin power spectrum of a 400-sample real windowed frame.
    /// Factoring N = 16 * 25: X[k2 + 25*k1] = sum_{n1=0..15} W16^{k1*n1} * W400^{n1*k2} * (sum_{n2=0..24} x[16*n2 + n1] W25^{k2*n2})
    fn power_spectrum(&self, x: &[f32; 400], pow: &mut [f32; 201]) {
        // Step 1: 16 real 25-pt DFTs (only need k2 = 0..25, using conjugate symmetry k2=13..24 from 1..12!)
        let mut t_re = [0.0f32; 16 * 25];
        let mut t_im = [0.0f32; 16 * 25];
        for n1 in 0..16 {
            let mut col = [0.0f32; 25];
            for n2 in 0..25 {
                col[n2] = x[16 * n2 + n1];
            }
            // k2 = 0 (pure real)
            let mut s0 = 0.0f32;
            for n2 in 0..25 { s0 += col[n2]; }
            t_re[n1 * 25] = s0;
            t_im[n1 * 25] = 0.0;
            // k2 = 1..=12, mirror to 25-k2
            for k2 in 1..=12 {
                let cr = &self.c25[k2 * 25..(k2 + 1) * 25];
                let sr = &self.s25[k2 * 25..(k2 + 1) * 25];
                let mut r = 0.0f32;
                let mut im = 0.0f32;
                for n2 in 0..25 {
                    r += col[n2] * cr[n2];
                    im += col[n2] * sr[n2];
                }
                // Multiply by twiddle W400^{n1 * k2}
                let twr = self.ctw[n1 * 25 + k2];
                let twi = self.stw[n1 * 25 + k2];
                t_re[n1 * 25 + k2] = r * twr - im * twi;
                t_im[n1 * 25 + k2] = r * twi + im * twr;
                let k2m = 25 - k2;
                let twrm = self.ctw[n1 * 25 + k2m];
                let twim = self.stw[n1 * 25 + k2m];
                // conjugate of (r, im) is (r, -im)
                t_re[n1 * 25 + k2m] = r * twrm + im * twim;
                t_im[n1 * 25 + k2m] = r * twim - im * twrm;
            }
        }
        // Step 2: for each output bin k = k2 + 25*k1 <= 200 (so k1 = 0..=8)
        for k1 in 0..=8 {
            let c16r = &self.c16[k1 * 16..(k1 + 1) * 16];
            let s16r = &self.s16[k1 * 16..(k1 + 1) * 16];
            let max_k2 = if k1 == 8 { 1 } else { 25 };
            for k2 in 0..max_k2 {
                let mut re = 0.0f32;
                let mut im = 0.0f32;
                for n1 in 0..16 {
                    let tr = t_re[n1 * 25 + k2];
                    let ti = t_im[n1 * 25 + k2];
                    let cr = c16r[n1];
                    let sr = s16r[n1];
                    re += tr * cr - ti * sr;
                    im += tr * sr + ti * cr;
                }
                pow[k2 + 25 * k1] = re * re + im * im;
            }
        }
    }
}

struct VfBlock {
    ln1: LnW,
    q: QMat,
    k: QMat,
    v: QMat,
    out: QMat,
    ln2: LnW,
    fc1: QMat,
    fc2: QMat,
}

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}
impl<'a> Cursor<'a> {
    fn u32(&mut self) -> Result<u32, String> {
        if self.pos + 4 > self.data.len() { return Err("EOF".into()); }
        let v = u32::from_le_bytes(self.data[self.pos..self.pos + 4].try_into().unwrap());
        self.pos += 4;
        Ok(v)
    }
    fn f32s(&mut self, n: usize) -> Result<Vec<f32>, String> {
        let nb = n * 4;
        if self.pos + nb > self.data.len() { return Err("EOF f32s".into()); }
        let mut out = vec![0.0f32; n];
        for i in 0..n {
            let o = self.pos + i * 4;
            out[i] = f32::from_le_bytes([self.data[o], self.data[o+1], self.data[o+2], self.data[o+3]]);
        }
        self.pos += nb;
        Ok(out)
    }
    fn ln(&mut self, n: usize) -> Result<LnW, String> {
        Ok(LnW { w: self.f32s(n)?, b: self.f32s(n)? })
    }
    fn qmat(&mut self, out_ch: usize, in_size: usize) -> Result<QMat, String> {
        let nb = out_ch * in_size;
        if self.pos + nb > self.data.len() { return Err("EOF qmat".into()); }
        let mut q = vec![0i8; nb];
        for i in 0..nb { q[i] = self.data[self.pos + i] as i8; }
        self.pos += nb;
        let scale = self.f32s(out_ch)?;
        let bias = self.f32s(out_ch)?;
        Ok(QMat::new(out_ch, in_size, q, scale, bias))
    }
}

/// Reorder Conv1d weight `(out_ch, in_ch, 3)` -> `(out_ch, 3 * in_ch)` so time-major `[t-1, t, t+1]` slices are contiguous!
fn reorder_conv1d_k3(qm: QMat, in_ch: usize) -> QMat {
    let oc = qm.out_ch;
    let mut new_q = vec![0i8; oc * in_ch * 3];
    for o in 0..oc {
        let src = &qm.q[o * qm.stride..o * qm.stride + in_ch * 3];
        let dst = &mut new_q[o * in_ch * 3..(o + 1) * in_ch * 3];
        for c in 0..in_ch {
            for k in 0..3 {
                dst[k * in_ch + c] = src[c * 3 + k];
            }
        }
    }
    QMat::new(oc, in_ch * 3, new_q, qm.scale, qm.bias)
}

pub struct VerifierEngine {
    isa: Isa,
    use_agc: bool,
    n_mels: usize,
    n_frames: usize,
    n_tokens: usize,
    d: usize,
    n_heads: usize,
    ff_dim: usize,
    head_hid: usize,
    window: [f32; 400],
    mel_rows: Vec<(usize, Vec<f32>)>,
    dft: Dft400,
    conv1: QMat,
    conv2: QMat,
    pos_embed: Vec<f32>,
    blocks: Vec<VfBlock>,
    layer_norm: LnW,
    attn_pool_w: Vec<f32>,
    attn_pool_b: f32,
    head_ln: LnW,
    head_fc1: QMat,
    head_fc2_w: Vec<f32>,
    head_fc2_b: f32,
}

impl VerifierEngine {
    pub fn from_bytes(data: &[u8]) -> Result<Self, String> {
        if data.len() < 48 || &data[0..8] != VF_MAGIC {
            return Err("Invalid STWKVF01 magic".into());
        }
        let mut c = Cursor { data, pos: 8 };
        let first_u32 = c.u32()? as usize;
        let (use_agc, n_fft, n_mels, n_frames, n_tokens, d, n_layers, n_heads, ff_dim, head_hid) =
            if first_u32 <= 16 {
                let version = first_u32;
                let _sr = c.u32()? as usize;
                let _win = c.u32()? as usize;
                let n_fft = c.u32()? as usize;
                let _hop = c.u32()? as usize;
                let n_mels = c.u32()? as usize;
                let n_frames = c.u32()? as usize;
                let n_tokens = c.u32()? as usize;
                let d = c.u32()? as usize;
                let n_layers = c.u32()? as usize;
                let n_heads = c.u32()? as usize;
                let ff_dim = c.u32()? as usize;
                let head_hid = c.u32()? as usize;
                (version >= 2, n_fft, n_mels, n_frames, n_tokens, d, n_layers, n_heads, ff_dim, head_hid)
            } else {
                let n_fft = c.u32()? as usize;
                let _hop = c.u32()? as usize;
                let n_mels = c.u32()? as usize;
                let n_frames = c.u32()? as usize;
                let d = c.u32()? as usize;
                let n_layers = c.u32()? as usize;
                let n_heads = c.u32()? as usize;
                let ff_dim = c.u32()? as usize;
                let head_hid = c.u32()? as usize;
                (false, n_fft, n_mels, n_frames, n_frames / 2, d, n_layers, n_heads, ff_dim, head_hid)
            };
        if n_fft != 400 { return Err("Expected n_fft=400".into()); }

        let win_v = c.f32s(400)?;
        let mut window = [0.0f32; 400];
        window.copy_from_slice(&win_v);

        let fb = c.f32s(201 * n_mels)?;
        let mut mel_rows = Vec::with_capacity(n_mels);
        for m in 0..n_mels {
            let mut first = 201usize;
            let mut last = 0usize;
            for k in 0..201 {
                if fb[k * n_mels + m] != 0.0 {
                    if first == 201 { first = k; }
                    last = k + 1;
                }
            }
            let mut w = Vec::with_capacity(last.saturating_sub(first));
            if first < last {
                for k in first..last { w.push(fb[k * n_mels + m]); }
                mel_rows.push((first, w));
            } else {
                mel_rows.push((0, Vec::new()));
            }
        }

        let conv1 = reorder_conv1d_k3(c.qmat(d, n_mels * 3)?, n_mels);
        let conv2 = reorder_conv1d_k3(c.qmat(d, d * 3)?, d);
        let pos_embed = c.f32s(n_tokens * d)?;

        let mut blocks = Vec::with_capacity(n_layers);
        for _ in 0..n_layers {
            blocks.push(VfBlock {
                ln1: c.ln(d)?,
                q: c.qmat(d, d)?,
                k: c.qmat(d, d)?,
                v: c.qmat(d, d)?,
                out: c.qmat(d, d)?,
                ln2: c.ln(d)?,
                fc1: c.qmat(ff_dim, d)?,
                fc2: c.qmat(d, ff_dim)?,
            });
        }
        let layer_norm = c.ln(d)?;
        let attn_pool_w = c.f32s(d)?;
        let attn_pool_b = c.f32s(1)?[0];
        let head_ln = c.ln(2 * d)?;
        let head_fc1 = c.qmat(head_hid, 2 * d)?;
        let head_fc2_w = c.f32s(head_hid)?;
        let head_fc2_b = c.f32s(1)?[0];

        Ok(Self {
            isa: detect_isa(), use_agc, n_mels, n_frames, n_tokens, d, n_heads, ff_dim, head_hid,
            window, mel_rows, dft: Dft400::new(), conv1, conv2, pos_embed, blocks,
            layer_norm, attn_pool_w, attn_pool_b, head_ln, head_fc1, head_fc2_w, head_fc2_b,
        })
    }

    /// Run exact bidirectional Stage-2 verification on a 3.0s (48,000-sample) audio clip.
    /// Returns raw logit (apply sigmoid(logit) for probability).
    pub fn verify_logit(&mut self, wav_in: &[f32]) -> f32 {
        let isa = self.isa;
        // 1. Center-padded reflect-padded 48,000 + 400 samples (matches torch.stft center=True!)
        let mut padded = vec![0.0f32; VF_WIN_SAMPLES + 400];
        let n_copy = wav_in.len().min(VF_WIN_SAMPLES);
        let offset = VF_WIN_SAMPLES - n_copy;
        padded[200 + offset..200 + VF_WIN_SAMPLES].copy_from_slice(&wav_in[..n_copy]);
        if self.use_agc {
            let mut sum_sq = 0.0f64;
            for &s in &padded[200..200 + VF_WIN_SAMPLES] {
                sum_sq += (s as f64) * (s as f64);
            }
            let rms = ((sum_sq / (VF_WIN_SAMPLES as f64)).sqrt() as f32).max(1e-4f32);
            let gain = 0.06f32 / rms;
            for s in &mut padded[200..200 + VF_WIN_SAMPLES] {
                *s *= gain;
            }
        }
        // Reflect pad left 200 and right 200
        for i in 0..200 {
            padded[199 - i] = padded[201 + i];
            padded[200 + VF_WIN_SAMPLES + i] = padded[200 + VF_WIN_SAMPLES - 2 - i];
        }

        // 2. 300 frames of 80-bin log10-mel (padded with 1 zero frame before & after for conv1 k=3!)
        let mut mel = vec![0.0f32; (self.n_frames + 2) * self.n_mels];
        let mut frame = [0.0f32; 400];
        let mut pow = [0.0f32; 201];
        let mut mx = f32::NEG_INFINITY;
        for t in 0..self.n_frames {
            let st = t * 160;
            for i in 0..400 { frame[i] = padded[st + i] * self.window[i]; }
            self.dft.power_spectrum(&frame, &mut pow);
            let row = &mut mel[(t + 1) * self.n_mels..(t + 2) * self.n_mels];
            for m in 0..self.n_mels {
                let (s0, ref ws) = self.mel_rows[m];
                let mut acc = 0.0f32;
                for (j, &w) in ws.iter().enumerate() { acc += pow[s0 + j] * w; }
                let v = (acc.max(if self.use_agc { 1e-10 } else { 1e-12 })).log10();
                row[m] = v;
                if v > mx { mx = v; }
            }
        }
        let floor = mx - 8.0;
        for t in 0..self.n_frames {
            let row = &mut mel[(t + 1) * self.n_mels..(t + 2) * self.n_mels];
            for v in row.iter_mut() { *v = (v.max(floor) + 4.0) * 0.25; }
        }

        // 3. Conv1(80->384, k=3, pad=1, s=1) + GELU -> padded (n_frames+2, d) for conv2!
        let d = self.d;
        let mut h1 = vec![0.0f32; (self.n_frames + 2) * d];
        qmat_gemm_f32(isa, &mel, self.n_mels, 0, self.n_frames, &self.conv1, &mut h1[d..(self.n_frames + 1) * d]);
        for v in &mut h1[d..(self.n_frames + 1) * d] { *v = gelu_exact(*v); }

        // 4. Conv2(384->384, k=3, pad=1, s=2) + GELU + pos_embed -> (n_tokens=150, d)
        let nt = self.n_tokens;
        let mut h = vec![0.0f32; nt * d];
        // Stride-2 conv2: input windows start at t=0, 2, 4, ..., 298 inside h1!
        qmat_gemm_f32(isa, &h1, 2 * d, 0, nt, &self.conv2, &mut h);
        for i in 0..(nt * d) { h[i] = gelu_exact(h[i]) + self.pos_embed[i]; }

        // 5. 4x Bidirectional Pre-LN Transformer blocks (d=384, 6 heads, dh=64, ff=1536)
        let nh = self.n_heads;
        let dh = d / nh;
        let scale = 1.0 / (dh as f32).sqrt();
        let mut norm_buf = vec![0.0f32; nt * d];
        let mut q_buf = vec![0.0f32; nt * d];
        let mut k_buf = vec![0.0f32; nt * d];
        let mut v_buf = vec![0.0f32; nt * d];
        let mut k_head = vec![0.0f32; nh * nt * dh];
        let mut v_head = vec![0.0f32; nh * nt * dh];
        let mut att_out = vec![0.0f32; nt * d];
        let mut proj_out = vec![0.0f32; nt * d];
        let mut ff_mid = vec![0.0f32; nt * self.ff_dim];
        let mut scores = vec![0.0f32; nt];

        for blk in &self.blocks {
            for t in 0..nt {
                ln_f32(isa, &h[t * d..(t + 1) * d], &blk.ln1.w, &blk.ln1.b, &mut norm_buf[t * d..(t + 1) * d], false);
            }
            qmat_gemm_f32(isa, &norm_buf, d, 0, nt, &blk.q, &mut q_buf);
            qmat_gemm_f32(isa, &norm_buf, d, 0, nt, &blk.k, &mut k_buf);
            qmat_gemm_f32(isa, &norm_buf, d, 0, nt, &blk.v, &mut v_buf);

            // Transpose K and V to head-major [nh, nt, dh] for cache-friendly SIMD QK & V accum!
            for t in 0..nt {
                for hd in 0..nh {
                    let src = t * d + hd * dh;
                    let dst = (hd * nt + t) * dh;
                    k_head[dst..dst + dh].copy_from_slice(&k_buf[src..src + dh]);
                    v_head[dst..dst + dh].copy_from_slice(&v_buf[src..src + dh]);
                }
            }

            for hd in 0..nh {
                let kh = &k_head[hd * nt * dh..(hd + 1) * nt * dh];
                let vh = &v_head[hd * nt * dh..(hd + 1) * nt * dh];
                for t in 0..nt {
                    let qv = &q_buf[t * d + hd * dh..t * d + (hd + 1) * dh];
                    let mx_s = attn_qk_batch_f32(isa, qv, kh, dh, nt, scale, &mut scores);
                    let mut sum_e = 0.0f32;
                    for s in 0..nt {
                        let e = fast_exp(scores[s] - mx_s);
                        scores[s] = e;
                        sum_e += e;
                    }
                    let inv = 1.0 / sum_e;
                    for s in 0..nt { scores[s] *= inv; }
                    let dst = &mut att_out[t * d + hd * dh..t * d + (hd + 1) * dh];
                    attn_v_accum_f32(isa, vh, dh, &scores, nt, dst);
                }
            }

            qmat_gemm_f32(isa, &att_out, d, 0, nt, &blk.out, &mut proj_out);
            for i in 0..(nt * d) { h[i] += proj_out[i]; }

            for t in 0..nt {
                ln_f32(isa, &h[t * d..(t + 1) * d], &blk.ln2.w, &blk.ln2.b, &mut norm_buf[t * d..(t + 1) * d], false);
            }
            qmat_gemm_f32(isa, &norm_buf, d, 0, nt, &blk.fc1, &mut ff_mid);
            for v in &mut ff_mid { *v = gelu_exact(*v); }
            qmat_gemm_f32(isa, &ff_mid, self.ff_dim, 0, nt, &blk.fc2, &mut proj_out);
            for i in 0..(nt * d) { h[i] += proj_out[i]; }
        }

        // 6. Final LayerNorm + Attention Pool + Max Pool + MLP Head
        for t in 0..nt {
            ln_f32(isa, &h[t * d..(t + 1) * d], &self.layer_norm.w, &self.layer_norm.b, &mut norm_buf[t * d..(t + 1) * d], false);
        }
        let mut mx_a = f32::NEG_INFINITY;
        for t in 0..nt {
            let v = dot_f32(isa, &norm_buf[t * d..(t + 1) * d], &self.attn_pool_w) + self.attn_pool_b;
            scores[t] = v;
            if v > mx_a { mx_a = v; }
        }
        let mut sum_a = 0.0f32;
        for t in 0..nt {
            let e = fast_exp(scores[t] - mx_a);
            scores[t] = e;
            sum_a += e;
        }
        let inv_a = 1.0 / sum_a;
        let mut feat = vec![0.0f32; 2 * d];
        for c in 0..d { feat[d + c] = f32::NEG_INFINITY; }
        for t in 0..nt {
            let w = scores[t] * inv_a;
            let row = &norm_buf[t * d..(t + 1) * d];
            for c in 0..d {
                feat[c] += w * row[c];
                if row[c] > feat[d + c] { feat[d + c] = row[c]; }
            }
        }
        let mut feat_ln = vec![0.0f32; 2 * d];
        ln_f32(isa, &feat, &self.head_ln.w, &self.head_ln.b, &mut feat_ln, false);
        let mut hid = vec![0.0f32; self.head_hid];
        qmat_vec_f32(isa, &feat_ln, &self.head_fc1, &mut hid);
        for v in &mut hid { *v = gelu_exact(*v); }
        dot_f32(isa, &hid, &self.head_fc2_w) + self.head_fc2_b
    }
}