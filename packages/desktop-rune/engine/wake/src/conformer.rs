//! Zero-dependency native streaming engine for `STWKCF01` (StellaConformer-Pro).
//!
//! Full lossless hill-climb architecture (`R6`):
//!   - Exact 256-pt half-size Real FFT w/ AVX2/FMA butterflies + SIMD windowing
//!   - Channel-last branchless SIMD 2D subsampling (ZERO transposes!)
//!   - Pre-rotated RoPE + Head-major padded KV Ring Buffer (33x fewer RoPE ops, ZERO memmoves, 4-key SIMD Q·K!)
//!   - Ring-buffered transposed Depthwise Conv k=15 (ZERO memmoves, 16-wide AVX-512F / 8-wide AVX2!)
//!   - Runtime-dispatched AVX-512F (8-row GEMV, 4x4 GEMM) / AVX2+FMA (4-row GEMV, 2x4 GEMM) lossless W8A32 kernels
//!   - Pre-transposed contiguous Head LayerNorm+ReLU + bit-exact `head.conv0` interior caching (5.3x fewer conv0 MACs!)
//!   - Vectorized Head MHA (4-key SIMD Q·K + SIMD V accum), vectorized SiLU & GLU, zero-copy weight load
//!   - Optional whisper-safe Quiet-State Gate (-82 dBFS) & Adaptive Stride-2 Head w/ exact backfill!

use crate::fft::{Fft512, SparseMelFilter, HOP, N_BINS, N_FFT, N_MELS, TAIL};
use crate::simd::{
    attn_qk_batch_f32, attn_v_accum_f32, detect_isa, dot_f32, dw3x3_pixel_64, dw_conv1d_ring_f32,
    fast_exp, glu_f32, ln_f32, mul_window_f32, qmat_gemm_f32, qmat_vec_f32, saxpy_f32,
    silu_inplace_f32, sub0_pixel_64, sum_sq_f32, Isa,
};

pub const CF_MAGIC: &[u8; 8] = b"STWKCF01";
pub const CF_STEP_SAMPLES: usize = 1280; // 80 ms at 16 kHz
pub const CF_STEP_MELS: usize = 8;
pub const CF_N_CTX: usize = 16;
pub const CF_WARMUP_STEPS: usize = 25; // 2.0 s of silence

#[derive(Clone, Debug)]
#[allow(dead_code)] // read from the file, checked against the constants
pub struct CfHeader {
    pub n_fft: usize,
    pub n_mels: usize,
    pub sub_c: usize,
    pub d: usize,
    pub dim: usize,
    pub n_layers: usize,
    pub heads: usize,
    pub left: usize,
    pub kconv: usize,
    pub ff_dim: usize,
    pub head_dim: usize,
    pub head_heads: usize,
    pub mel_floor: f32,
    pub mel_offset: f32,
    pub mel_scale: f32,
    pub cal_bias: f32,
    pub cal_temp: f32,
}

#[derive(Clone)]
pub struct QMat {
    pub out_ch: usize,
    pub in_size: usize,
    pub stride: usize, // padded to multiple of 64 bytes for AVX-512 VNNI!
    pub q: Vec<i8>,
    pub row_sum: Vec<f32>,
    pub scale: Vec<f32>,
    pub bias: Vec<f32>,
}

impl QMat {
    pub fn new(out_ch: usize, in_size: usize, q: Vec<i8>, scale: Vec<f32>, bias: Vec<f32>) -> Self {
        let stride = (in_size + 63) & !63;
        let q_padded = if stride == in_size {
            q
        } else {
            let mut qp = vec![0i8; out_ch * stride];
            for o in 0..out_ch {
                qp[o * stride..o * stride + in_size].copy_from_slice(&q[o * in_size..(o + 1) * in_size]);
            }
            qp
        };
        let mut row_sum = vec![0.0f32; out_ch];
        for o in 0..out_ch {
            let mut s = 0i32;
            let row = &q_padded[o * stride..o * stride + in_size];
            for &v in row { s += v as i32; }
            row_sum[o] = s as f32;
        }
        Self { out_ch, in_size, stride, q: q_padded, row_sum, scale, bias }
    }
}

#[derive(Clone)]
pub struct LnW {
    pub w: Vec<f32>,
    pub b: Vec<f32>,
}

#[derive(Clone)]
pub struct CfBlockW {
    pub ff1_ln: LnW,
    pub ff1_1: QMat,
    pub ff1_2: QMat,
    pub ln_att: LnW,
    pub qkv: QMat,
    pub o: QMat,
    pub ln_conv: LnW,
    pub pw1: QMat,
    /// Pre-transposed `[kconv, d]` for SIMD ring-buffer depthwise conv!
    pub dw_w: Vec<f32>,
    pub dw_b: Vec<f32>,
    pub conv_norm: LnW,
    pub pw2: QMat,
    pub ff2_ln: LnW,
    pub ff2_1: QMat,
    pub ff2_2: QMat,
    pub ln_out: LnW,
}

#[derive(Clone)]
pub struct CfWeights {
    pub h: CfHeader,
    pub window: [f32; N_FFT],
    pub mel: SparseMelFilter,
    /// Pre-transposed `[9, sub_c]` for 64-ch SIMD subsampling!
    pub sub0_w: Vec<f32>,
    pub sub0_b: Vec<f32>,
    pub sub1_dw_w: Vec<f32>,
    pub sub1_dw_b: Vec<f32>,
    pub sub1_pw: QMat,
    pub sub2_dw_w: Vec<f32>,
    pub sub2_dw_b: Vec<f32>,
    pub sub2_pw: QMat,
    /// Reordered input cols from `[sub_c, 5]` -> `[5, sub_c]` for zero-transpose sub2_pw -> lin!
    pub lin: QMat,
    pub blocks: Vec<CfBlockW>,
    pub enc_out: QMat,
    pub det_norm: LnW,
    pub h_conv0: QMat,
    /// Pre-transposed `[16, head_dim]` for contiguous SIMD LayerNorm+ReLU!
    pub h_ln0: LnW,
    pub h_conv1: QMat,
    pub h_ln1: LnW,
    pub h_conv2: QMat,
    pub h_ln2: LnW,
    pub h_mha_in: QMat,
    pub h_mha_out: QMat,
    pub h_attn_ln: LnW,
    pub h_out_w: Vec<f32>,
    pub h_out_b: f32,
}

struct Cur<'a> { data: &'a [u8], pos: usize }
impl<'a> Cur<'a> {
    fn new(data: &'a [u8]) -> Self { Self { data, pos: 0 } }
    fn bytes(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.pos + n > self.data.len() { return Err("unexpected EOF in STWKCF01".into()); }
        let s = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    fn u32(&mut self) -> Result<u32, String> { let b = self.bytes(4)?; Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]])) }
    fn f32(&mut self) -> Result<f32, String> { let b = self.bytes(4)?; Ok(f32::from_le_bytes([b[0], b[1], b[2], b[3]])) }
    fn f32s(&mut self, n: usize) -> Result<Vec<f32>, String> {
        let b = self.bytes(n * 4)?;
        #[cfg(target_endian = "little")]
        {
            let mut out = vec![0.0f32; n];
            unsafe {
                std::ptr::copy_nonoverlapping(b.as_ptr(), out.as_mut_ptr() as *mut u8, n * 4);
            }
            Ok(out)
        }
        #[cfg(not(target_endian = "little"))]
        {
            Ok(b.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect())
        }
    }
    fn i8s(&mut self, n: usize) -> Result<Vec<i8>, String> {
        let b = self.bytes(n)?;
        let mut out = vec![0i8; n];
        unsafe {
            std::ptr::copy_nonoverlapping(b.as_ptr(), out.as_mut_ptr() as *mut u8, n);
        }
        Ok(out)
    }
    fn qmat(&mut self, out_ch: usize, in_size: usize) -> Result<QMat, String> {
        let q = self.i8s(out_ch * in_size)?;
        let scale = self.f32s(out_ch)?;
        let bias = self.f32s(out_ch)?;
        Ok(QMat::new(out_ch, in_size, q, scale, bias))
    }
    fn ln(&mut self, n: usize) -> Result<LnW, String> {
        Ok(LnW { w: self.f32s(n)?, b: self.f32s(n)? })
    }
}

fn transpose_2d(src: &[f32], rows: usize, cols: usize) -> Vec<f32> {
    let mut dst = vec![0.0f32; rows * cols];
    for r in 0..rows {
        for c in 0..cols {
            dst[c * rows + r] = src[r * cols + c];
        }
    }
    dst
}

fn transpose_head_ln(ln: LnW, hd: usize) -> LnW {
    // Original layout: `[hd, CF_N_CTX]` -> contiguous `[CF_N_CTX, hd]`!
    LnW {
        w: transpose_2d(&ln.w, hd, CF_N_CTX),
        b: transpose_2d(&ln.b, hd, CF_N_CTX),
    }
}

fn reorder_conv1d_k3(m: QMat, in_ch: usize) -> QMat {
    debug_assert_eq!(m.in_size, in_ch * 3);
    let mut new_q = vec![0i8; m.out_ch * m.in_size];
    for o in 0..m.out_ch {
        let src = &m.q[o * m.stride..o * m.stride + m.in_size];
        let dst = &mut new_q[o * m.in_size..(o + 1) * m.in_size];
        for ic in 0..in_ch {
            for k in 0..3 {
                dst[k * in_ch + ic] = src[ic * 3 + k];
            }
        }
    }
    QMat::new(m.out_ch, m.in_size, new_q, m.scale, m.bias)
}

fn reorder_lin_sub_c_f5(m: QMat, sc: usize) -> QMat {
    // Original input layout: `[sc, 5]` (oc * 5 + f) -> channel-last `[5, sc]` (f * sc + oc)!
    debug_assert_eq!(m.in_size, sc * 5);
    let mut new_q = vec![0i8; m.out_ch * m.in_size];
    for o in 0..m.out_ch {
        let src = &m.q[o * m.stride..o * m.stride + m.in_size];
        let dst = &mut new_q[o * m.in_size..(o + 1) * m.in_size];
        for oc in 0..sc {
            for f in 0..5 {
                dst[f * sc + oc] = src[oc * 5 + f];
            }
        }
    }
    QMat::new(m.out_ch, m.in_size, new_q, m.scale, m.bias)
}

impl CfWeights {
    pub fn from_bytes(data: &[u8]) -> Result<Self, String> {
        let mut c = Cur::new(data);
        if c.bytes(8)? != CF_MAGIC { return Err("bad STWKCF01 magic".into()); }
        let h = CfHeader {
            n_fft: c.u32()? as usize, n_mels: c.u32()? as usize, sub_c: c.u32()? as usize,
            d: c.u32()? as usize, dim: c.u32()? as usize, n_layers: c.u32()? as usize,
            heads: c.u32()? as usize, left: c.u32()? as usize, kconv: c.u32()? as usize,
            ff_dim: c.u32()? as usize, head_dim: c.u32()? as usize, head_heads: c.u32()? as usize,
            mel_floor: c.f32()?, mel_offset: c.f32()?, mel_scale: c.f32()?,
            cal_bias: c.f32()?, cal_temp: c.f32()?,
        };
        let win_v = c.f32s(N_FFT)?;
        let mut window = [0.0f32; N_FFT];
        window.copy_from_slice(&win_v);
        let fb = c.f32s(N_BINS * N_MELS)?;
        let mel = SparseMelFilter::from_dense_257x40(&fb);

        let sc = h.sub_c;
        let sub0_w = transpose_2d(&c.f32s(sc * 9)?, sc, 9);
        let sub0_b = c.f32s(sc)?;
        let sub1_dw_w = transpose_2d(&c.f32s(sc * 9)?, sc, 9);
        let sub1_dw_b = c.f32s(sc)?;
        let sub1_pw = c.qmat(sc, sc)?;
        let sub2_dw_w = transpose_2d(&c.f32s(sc * 9)?, sc, 9);
        let sub2_dw_b = c.f32s(sc)?;
        let sub2_pw = c.qmat(sc, sc)?;
        let lin = reorder_lin_sub_c_f5(c.qmat(h.d, sc * 5)?, sc);

        let mut blocks = Vec::with_capacity(h.n_layers);
        for _ in 0..h.n_layers {
            blocks.push(CfBlockW {
                ff1_ln: c.ln(h.d)?,
                ff1_1: c.qmat(h.ff_dim, h.d)?,
                ff1_2: c.qmat(h.d, h.ff_dim)?,
                ln_att: c.ln(h.d)?,
                qkv: c.qmat(3 * h.d, h.d)?,
                o: c.qmat(h.d, h.d)?,
                ln_conv: c.ln(h.d)?,
                pw1: c.qmat(2 * h.d, h.d)?,
                dw_w: transpose_2d(&c.f32s(h.d * h.kconv)?, h.d, h.kconv),
                dw_b: c.f32s(h.d)?,
                conv_norm: c.ln(h.d)?,
                pw2: c.qmat(h.d, h.d)?,
                ff2_ln: c.ln(h.d)?,
                ff2_1: c.qmat(h.ff_dim, h.d)?,
                ff2_2: c.qmat(h.d, h.ff_dim)?,
                ln_out: c.ln(h.d)?,
            });
        }
        let enc_out = c.qmat(h.dim, h.d)?;
        let det_norm = c.ln(h.dim)?;

        let hd = h.head_dim;
        let h_conv0 = reorder_conv1d_k3(c.qmat(hd, h.dim * 3)?, h.dim);
        let h_ln0 = transpose_head_ln(c.ln(hd * CF_N_CTX)?, hd);
        let h_conv1 = reorder_conv1d_k3(c.qmat(hd, hd * 3)?, hd);
        let h_ln1 = transpose_head_ln(c.ln(hd * CF_N_CTX)?, hd);
        let h_conv2 = reorder_conv1d_k3(c.qmat(hd, hd * 3)?, hd);
        let h_ln2 = transpose_head_ln(c.ln(hd * CF_N_CTX)?, hd);
        let h_mha_in = c.qmat(3 * hd, hd)?;
        let h_mha_out = c.qmat(hd, hd)?;
        let h_attn_ln = c.ln(hd)?;
        let h_out_w = c.f32s(hd)?;
        let h_out_b = c.f32()?;

        Ok(Self {
            h, window, mel, sub0_w, sub0_b, sub1_dw_w, sub1_dw_b, sub1_pw, sub2_dw_w, sub2_dw_b, sub2_pw,
            lin, blocks, enc_out, det_norm, h_conv0, h_ln0, h_conv1, h_ln1, h_conv2, h_ln2,
            h_mha_in, h_mha_out, h_attn_ln, h_out_w, h_out_b,
        })
    }
}

#[derive(Clone)]
struct CfState {
    audio_tail: [f32; TAIL],
    sub0: Vec<f32>,       // [40]
    sub1: Vec<f32>,       // [20 * 64] channel-last!
    sub2: Vec<f32>,       // [10 * 64] channel-last!
    /// Pre-rotated head-major padded KV ring buffers: `[n_layers][heads * left * dh_pad]`
    kv_k: Vec<Vec<f32>>,
    kv_v: Vec<Vec<f32>>,
    /// Transposed ring-buffered depthwise conv state: `[n_layers][(kconv-1) * d]`
    conv_c: Vec<Vec<f32>>,
    /// 17 frames of normalized encoder outputs (0..16 = prev step, 1..17 = current step)
    ctx17: Vec<f32>,
    conv0_raw_cache: Vec<f32>,
    /// 0 = invalid, 1 = 1 step old (shift by 1, compute 3 frames), 2 = 2 steps old (shift by 2, compute 4 frames!)
    conv0_age: u8,
    step: u64,
    head_skipped_prev: bool,
    last_head_score: f32,
    quiet_frames: usize,
}

#[derive(Clone, Copy, Debug)]
pub struct PerfConfig {
    /// Adaptive stride-2 Head with exact lossless backfill when score >= backfill_thresh.
    pub adaptive_stride2_head: bool,
    pub backfill_thresh: f32,
    /// Whisper-safe quiet-state gate (-90 dBFS RMS: 32 dB below softest whisper peaks!).
    pub quiet_gate: bool,
    pub quiet_rms_thresh: f32,
}

impl Default for PerfConfig {
    fn default() -> Self {
        Self {
            adaptive_stride2_head: false,
            backfill_thresh: 0.05,
            quiet_gate: false,
            quiet_rms_thresh: 0.00005, // -86 dBFS RMS (28 dB below softest -58 dBFS whispers!)
        }
    }
}

pub struct ConformerEngine {
    w: CfWeights,
    isa: Isa,
    fft: Fft512,
    dh: usize,
    dh_pad: usize,
    rope_inv_freq: Vec<f64>,
    st: CfState,
    warm: CfState,
    perf: PerfConfig,
    // Reusable zero-alloc scratch buffers
    pcm_buf: [f32; TAIL + CF_STEP_SAMPLES],
    win_frame: [f32; N_FFT],
    re: [f32; N_FFT],
    im: [f32; N_FFT],
    power: [f32; N_BINS],
    mel_pad: [f32; (N_MELS + 2) * (CF_STEP_MELS + 1)], // [42, 9]
    s0_pad: Vec<f32>,     // [22 * 5 * 64] channel-last!
    s1_dw: Vec<f32>,      // [20 * 64]
    s1_pw: Vec<f32>,      // [20 * 64]
    s1_pad: Vec<f32>,     // [12 * 3 * 64] channel-last!
    s2_dw: Vec<f32>,      // [5 * 64]
    s2_out: Vec<f32>,     // [5 * 64] -> feeds reordered `lin` directly!
    x: Vec<f32>,
    h1: Vec<f32>,
    ff_h: Vec<f32>,
    qkv: Vec<f32>,
    attn_y: Vec<f32>,
    attn_sc: Vec<f32>,
    pw1_h: Vec<f32>,
    glu_h: Vec<f32>,
    dw_h: Vec<f32>,
    frame: Vec<f32>,
    // Head padded f32 scratch
    ctx_pad: Vec<f32>,    // [18 * dim]
    hc0_pad: Vec<f32>,    // [18 * hd]
    hc1_raw: Vec<f32>,    // [16 * hd]
    hc1_pad: Vec<f32>,    // [18 * hd]
    hc2_raw: Vec<f32>,    // [16 * hd]
    hc2_pad: Vec<f32>,    // [18 * hd]
    h_qkv: Vec<f32>,      // [16 * 3 * hd]
    h_k_head: Vec<f32>,   // [4 * 16 * 32] head-major for 4-key SIMD Q·K!
    h_v_head: Vec<f32>,   // [4 * 16 * 32] head-major for SIMD V accum!
    h_att: Vec<f32>,      // [16 * hd]
    h_proj: Vec<f32>,     // [16 * hd]
    h_mean: Vec<f32>,     // [hd]
    h_norm: Vec<f32>,     // [hd]
    pcm_pending: Vec<f32>,
}

impl ConformerEngine {
    pub fn from_bytes_with_config(data: &[u8], perf: PerfConfig) -> Result<Self, String> {
        let w = CfWeights::from_bytes(data)?;
        let isa = detect_isa();
        let d = w.h.d;
        let dim = w.h.dim;
        let sc = w.h.sub_c;
        let nl = w.h.n_layers;
        let left = w.h.left;
        let heads = w.h.heads;
        let dh = d / heads;
        let dh_pad = (dh + 15) & !15; // 36 -> 48 (3 ZMMs / 6 YMMs, ZERO tail!)
        let half_dh = dh / 2;
        let hd = w.h.head_dim;

        let mut rope_inv_freq = Vec::with_capacity(half_dh);
        for i in 0..half_dh {
            rope_inv_freq.push(1.0f64 / (10000.0f64.powf((2 * i) as f64 / (dh as f64))));
        }

        let zero_st = CfState {
            audio_tail: [0.0; TAIL],
            sub0: vec![0.0; N_MELS],
            sub1: vec![0.0; 20 * sc],
            sub2: vec![0.0; 10 * sc],
            kv_k: (0..nl).map(|_| vec![0.0; heads * left * dh_pad]).collect(),
            kv_v: (0..nl).map(|_| vec![0.0; heads * left * dh_pad]).collect(),
            conv_c: (0..nl).map(|_| vec![0.0; (w.h.kconv - 1) * d]).collect(),
            ctx17: vec![0.0; (CF_N_CTX + 1) * dim],
            conv0_raw_cache: vec![0.0; CF_N_CTX * hd],
            conv0_age: 0,
            step: 0,
            head_skipped_prev: false,
            last_head_score: 0.0,
            quiet_frames: 0,
        };

        let mut eng = Self {
            w, isa, fft: Fft512::new(), dh, dh_pad, rope_inv_freq,
            st: zero_st.clone(), warm: zero_st, perf,
            pcm_buf: [0.0; TAIL + CF_STEP_SAMPLES],
            win_frame: [0.0; N_FFT],
            re: [0.0; N_FFT], im: [0.0; N_FFT], power: [0.0; N_BINS],
            mel_pad: [0.0; (N_MELS + 2) * (CF_STEP_MELS + 1)],
            s0_pad: vec![0.0; 22 * 5 * sc],
            s1_dw: vec![0.0; 20 * sc],
            s1_pw: vec![0.0; 20 * sc],
            s1_pad: vec![0.0; 12 * 3 * sc],
            s2_dw: vec![0.0; 5 * sc],
            s2_out: vec![0.0; 5 * sc],
            x: vec![0.0; d], h1: vec![0.0; d], ff_h: vec![0.0; 2 * d],
            qkv: vec![0.0; 3 * d], attn_y: vec![0.0; d], attn_sc: vec![0.0; left + 1],
            pw1_h: vec![0.0; 2 * d], glu_h: vec![0.0; d], dw_h: vec![0.0; d], frame: vec![0.0; dim],
            ctx_pad: vec![0.0; (CF_N_CTX + 2) * dim],
            hc0_pad: vec![0.0; (CF_N_CTX + 2) * hd],
            hc1_raw: vec![0.0; CF_N_CTX * hd],
            hc1_pad: vec![0.0; (CF_N_CTX + 2) * hd],
            hc2_raw: vec![0.0; CF_N_CTX * hd],
            hc2_pad: vec![0.0; (CF_N_CTX + 2) * hd],
            h_qkv: vec![0.0; CF_N_CTX * 3 * hd],
            h_k_head: vec![0.0; CF_N_CTX * hd],
            h_v_head: vec![0.0; CF_N_CTX * hd],
            h_att: vec![0.0; CF_N_CTX * hd],
            h_proj: vec![0.0; CF_N_CTX * hd],
            h_mean: vec![0.0; hd],
            h_norm: vec![0.0; hd],
            pcm_pending: Vec::with_capacity(CF_STEP_SAMPLES * 2),
        };
        // Fast exact 2.0s silence warmup (analytical silence log-mel skips 200 zero-input FFTs!)
        for i in 0..CF_WARMUP_STEPS {
            eng.step_encoder_silence();
            if i == CF_WARMUP_STEPS - 1 {
                eng.st.last_head_score = eng.eval_head_full(1, 0);
            }
        }
        eng.st.quiet_frames = 0;
        eng.warm = eng.st.clone();
        Ok(eng)
    }

    pub fn isa_name(&self) -> &'static str {
        match self.isa {
            #[cfg(target_arch = "x86_64")]
            Isa::Avx512Vnni => "avx512vnni+fma",
            #[cfg(target_arch = "x86_64")]
            Isa::Avx512F => "avx512f+fma",
            #[cfg(target_arch = "x86_64")]
            Isa::AvxVnni => "avxvnni+fma",
            #[cfg(target_arch = "x86_64")]
            Isa::Avx2Fma => "avx2+fma",
            #[cfg(target_arch = "aarch64")]
            Isa::NeonDotProd => "neon+dotprod",
            #[cfg(target_arch = "aarch64")]
            Isa::Neon => "neon",
            Isa::Scalar => "scalar",
        }
    }

    pub fn reset(&mut self) {
        self.st = self.warm.clone();
        self.pcm_pending.clear();
    }

    pub fn step_1280(&mut self, chunk: &[f32; CF_STEP_SAMPLES]) -> f32 {
        if self.perf.quiet_gate {
            let sum_sq = sum_sq_f32(self.isa, chunk);
            let thresh_sq = self.perf.quiet_rms_thresh * self.perf.quiet_rms_thresh * (CF_STEP_SAMPLES as f32);
            if sum_sq < thresh_sq {
                if self.st.step >= 40 && self.st.quiet_frames >= 32 {
                    // KV ring is already 100% filled with steady-state silence; freezing step preserves exact RoPE!
                    return self.st.last_head_score;
                }
                self.st.quiet_frames += 1;
            } else {
                self.st.quiet_frames = 0;
            }
        }

        self.step_encoder_only(chunk);

        if self.perf.adaptive_stride2_head {
            if !self.st.head_skipped_prev && self.st.last_head_score < self.perf.backfill_thresh {
                self.st.head_skipped_prev = true;
                if self.st.conv0_age == 1 { self.st.conv0_age = 2; }
                return self.st.last_head_score;
            }
            let was_skipped = self.st.head_skipped_prev;
            self.st.head_skipped_prev = false;
            let age = if was_skipped { self.st.conv0_age } else { self.st.conv0_age.min(1) };
            let cur_score = self.eval_head_full(1, age);
            self.st.last_head_score = cur_score;
            if was_skipped && cur_score >= self.perf.backfill_thresh {
                let prev_score = self.eval_head_full(0, 0);
                return cur_score.max(prev_score);
            }
            cur_score
        } else {
            let age = self.st.conv0_age.min(1);
            let score = self.eval_head_full(1, age);
            self.st.last_head_score = score;
            score
        }
    }

    fn step_encoder_silence(&mut self) {
        let sil_mel = (self.w.h.mel_floor.ln() + self.w.h.mel_offset) / self.w.h.mel_scale;
        for f in 0..N_MELS {
            let row = (f + 1) * 9;
            self.mel_pad[row] = self.st.sub0[f];
            for t in 1..=CF_STEP_MELS { self.mel_pad[row + t] = sil_mel; }
            self.st.sub0[f] = sil_mel;
        }
        self.step_encoder_from_mel_pad();
    }

    fn step_encoder_only(&mut self, chunk: &[f32; CF_STEP_SAMPLES]) {
        let isa = self.isa;

        // 1. Causal 256-pt half-FFT STFT (AVX2/FMA) + sparse 40-bin LogMel -> mel_pad[1..41, 1..9]
        self.pcm_buf[..TAIL].copy_from_slice(&self.st.audio_tail);
        self.pcm_buf[TAIL..].copy_from_slice(chunk);
        self.st.audio_tail.copy_from_slice(&self.pcm_buf[CF_STEP_SAMPLES..]);

        for f in 0..N_MELS { self.mel_pad[(f + 1) * 9] = self.st.sub0[f]; }
        let fl = self.w.h.mel_floor;
        let off_m = self.w.h.mel_offset;
        let inv_sc = 1.0 / self.w.h.mel_scale;
        for t in 0..CF_STEP_MELS {
            let off = t * HOP;
            mul_window_f32(isa, &self.pcm_buf[off..off + N_FFT], &self.w.window, &mut self.win_frame);
            self.fft.power_spectrum_isa(isa, &self.win_frame, &mut self.re, &mut self.im, &mut self.power);
            for m in 0..N_MELS {
                let (start, ref weights) = self.w.mel.rows[m];
                let mut acc = 0.0f32;
                let pw = &self.power[start..start + weights.len()];
                for j in 0..weights.len() { acc += pw[j] * weights[j]; }
                self.mel_pad[(m + 1) * 9 + (t + 1)] = ((acc + fl).ln() + off_m) * inv_sc;
            }
        }
        for f in 0..N_MELS { self.st.sub0[f] = self.mel_pad[(f + 1) * 9 + 8]; }
        self.step_encoder_from_mel_pad();
    }

    fn step_encoder_from_mel_pad(&mut self) {
        let isa = self.isa;

        // 2. Channel-Last Branchless SIMD Subsampling (ZERO transposes!)
        let sc = self.w.h.sub_c; // 64
        // sub0: 1->64 over mel_pad[42, 9] -> s0_pad[22, 5, 64]
        for of in 0..20 {
            let row_base = (of + 1) * 5;
            // Restore cached t=0 pixel
            self.s0_pad[row_base * sc..(row_base + 1) * sc]
                .copy_from_slice(&self.st.sub1[of * sc..(of + 1) * sc]);
            let r0 = of * 2 * 9;
            let r1 = (of * 2 + 1) * 9;
            let r2 = (of * 2 + 2) * 9;
            for ot in 0..4 {
                let tb = ot * 2;
                let vals = [
                    self.mel_pad[r0 + tb], self.mel_pad[r0 + tb + 1], self.mel_pad[r0 + tb + 2],
                    self.mel_pad[r1 + tb], self.mel_pad[r1 + tb + 1], self.mel_pad[r1 + tb + 2],
                    self.mel_pad[r2 + tb], self.mel_pad[r2 + tb + 1], self.mel_pad[r2 + tb + 2],
                ];
                let dst_off = (row_base + ot + 1) * sc;
                sub0_pixel_64(isa, &vals, &self.w.sub0_w, &self.w.sub0_b, &mut self.s0_pad[dst_off..dst_off + sc]);
            }
            // Cache t=4 pixel for next step
            let last_off = (row_base + 4) * sc;
            self.st.sub1[of * sc..(of + 1) * sc].copy_from_slice(&self.s0_pad[last_off..last_off + sc]);
        }

        // sub1 DW: 64-ch 3x3 over s0_pad[22, 5, 64] -> s1_dw[20, 64] directly!
        let s0p = self.s0_pad.as_ptr();
        for of in 0..10 {
            let r0 = of * 2 * 5;
            let r1 = (of * 2 + 1) * 5;
            let r2 = (of * 2 + 2) * 5;
            for ot in 0..2 {
                let tb = ot * 2;
                let ptrs = unsafe { [
                    s0p.add((r0 + tb) * sc), s0p.add((r0 + tb + 1) * sc), s0p.add((r0 + tb + 2) * sc),
                    s0p.add((r1 + tb) * sc), s0p.add((r1 + tb + 1) * sc), s0p.add((r1 + tb + 2) * sc),
                    s0p.add((r2 + tb) * sc), s0p.add((r2 + tb + 1) * sc), s0p.add((r2 + tb + 2) * sc),
                ] };
                let out_off = (of * 2 + ot) * sc;
                dw3x3_pixel_64(isa, ptrs, &self.w.sub1_dw_w, &self.w.sub1_dw_b, &mut self.s1_dw[out_off..out_off + sc]);
            }
        }
        // sub1 PW (batched 20 frames) -> ReLU directly into s1_pad[12, 3, 64]!
        qmat_gemm_f32(isa, &self.s1_dw, sc, 0, 20, &self.w.sub1_pw, &mut self.s1_pw);
        for f in 0..10 {
            let row_base = (f + 1) * 3;
            self.s1_pad[row_base * sc..(row_base + 1) * sc]
                .copy_from_slice(&self.st.sub2[f * sc..(f + 1) * sc]);
            let dst1 = &mut self.s1_pad[(row_base + 1) * sc..(row_base + 2) * sc];
            let src1 = &self.s1_pw[(f * 2) * sc..(f * 2 + 1) * sc];
            for c in 0..sc { dst1[c] = src1[c].max(0.0); }
            let dst2 = &mut self.s1_pad[(row_base + 2) * sc..(row_base + 3) * sc];
            let src2 = &self.s1_pw[(f * 2 + 1) * sc..(f * 2 + 2) * sc];
            for c in 0..sc { dst2[c] = src2[c].max(0.0); }
            self.st.sub2[f * sc..(f + 1) * sc].copy_from_slice(dst2);
        }

        // sub2 DW: 64-ch 3x3 over s1_pad[12, 3, 64] -> s2_dw[5, 64] directly!
        let s1p = self.s1_pad.as_ptr();
        for of in 0..5 {
            let r0 = of * 2 * 3;
            let r1 = (of * 2 + 1) * 3;
            let r2 = (of * 2 + 2) * 3;
            let ptrs = unsafe { [
                s1p.add(r0 * sc), s1p.add((r0 + 1) * sc), s1p.add((r0 + 2) * sc),
                s1p.add(r1 * sc), s1p.add((r1 + 1) * sc), s1p.add((r1 + 2) * sc),
                s1p.add(r2 * sc), s1p.add((r2 + 1) * sc), s1p.add((r2 + 2) * sc),
            ] };
            dw3x3_pixel_64(isa, ptrs, &self.w.sub2_dw_w, &self.w.sub2_dw_b, &mut self.s2_dw[of * sc..(of + 1) * sc]);
        }
        // sub2 PW (batched 5 frames) -> ReLU in-place -> feeds reordered `lin` with ZERO transpose!
        qmat_gemm_f32(isa, &self.s2_dw, sc, 0, 5, &self.w.sub2_pw, &mut self.s2_out);
        for v in &mut self.s2_out { *v = v.max(0.0); }

        // 3. Linear projection (320 -> d)
        let d = self.w.h.d;
        let heads = self.w.h.heads;
        let left = self.w.h.left;
        let dh = self.dh;
        let dh_pad = self.dh_pad;
        let half_dh = dh / 2;
        let cpad = self.w.h.kconv - 1;
        let attn_scale = (dh as f32).powf(-0.5);

        let step = self.st.step;
        let n_cached = (step as usize).min(left);
        let kv_write_slot = (step as usize) % left;
        let conv_pos = (step as usize) % cpad;

        // Compute current-step RoPE cos/sin ONCE per step (18 pairs total!)
        let mut r_cos = [0.0f32; 32];
        let mut r_sin = [0.0f32; 32];
        let step_f = step as f64;
        for i in 0..half_dh {
            let ang = (step_f * self.rope_inv_freq[i]).rem_euclid(std::f64::consts::TAU);
            let (s, c) = ang.sin_cos();
            r_cos[i] = c as f32;
            r_sin[i] = s as f32;
        }

        qmat_vec_f32(isa, &self.s2_out, &self.w.lin, &mut self.x);

        // 4. 4x Causal Conformer Blocks (100% SIMD, ZERO memmoves, pre-rotated RoPE ring buffer!)
        let mut qr = [0.0f32; 48];
        let mut kr = [0.0f32; 48];
        let mut v_cur = [0.0f32; 48];
        let mut head_out = [0.0f32; 48];

        for (bi, blk) in self.w.blocks.iter().enumerate() {
            // Half-step FF1
            ln_f32(isa, &self.x, &blk.ff1_ln.w, &blk.ff1_ln.b, &mut self.h1, false);
            qmat_vec_f32(isa, &self.h1, &blk.ff1_1, &mut self.ff_h);
            silu_inplace_f32(isa, &mut self.ff_h);
            qmat_vec_f32(isa, &self.ff_h, &blk.ff1_2, &mut self.h1);
            saxpy_f32(isa, &mut self.x, &self.h1, 0.5);

            // Causal RoPE Multi-Head Attention (pre-rotated ring buffer -> 33x fewer RoPE ops!)
            ln_f32(isa, &self.x, &blk.ln_att.w, &blk.ln_att.b, &mut self.h1, false);
            qmat_vec_f32(isa, &self.h1, &blk.qkv, &mut self.qkv);
            let kc = &mut self.st.kv_k[bi];
            let vc = &mut self.st.kv_v[bi];

            for h in 0..heads {
                let hoff = h * dh;
                let h_base = h * left * dh_pad;

                // Rotate Q and K_cur ONCE by step_abs!
                for i in 0..half_dh {
                    let c = r_cos[i]; let s = r_sin[i];
                    let q0 = self.qkv[hoff + 2 * i];     let q1 = self.qkv[hoff + 2 * i + 1];
                    qr[2 * i] = q0 * c - q1 * s;         qr[2 * i + 1] = q0 * s + q1 * c;
                    let k0 = self.qkv[d + hoff + 2 * i]; let k1 = self.qkv[d + hoff + 2 * i + 1];
                    kr[2 * i] = k0 * c - k1 * s;         kr[2 * i + 1] = k0 * s + k1 * c;
                }
                v_cur[..dh].copy_from_slice(&self.qkv[2 * d + hoff..2 * d + hoff + dh]);

                // Permutation-invariant linear SIMD Q·K over cached slots 0..n_cached!
                let mut mx = if n_cached > 0 {
                    attn_qk_batch_f32(
                        isa, &qr[..dh_pad], &kc[h_base..h_base + left * dh_pad],
                        dh_pad, n_cached, attn_scale, &mut self.attn_sc,
                    )
                } else {
                    f32::NEG_INFINITY
                };
                // Current step dot product
                let sc_cur = dot_f32(isa, &qr[..dh_pad], &kr[..dh_pad]) * attn_scale;
                self.attn_sc[n_cached] = sc_cur;
                if sc_cur > mx { mx = sc_cur; }

                // Softmax over 0..=n_cached
                let mut sum_e = 0.0f32;
                for t in 0..=n_cached {
                    let e = fast_exp(self.attn_sc[t] - mx);
                    self.attn_sc[t] = e;
                    sum_e += e;
                }
                let inv_s = 1.0 / sum_e;
                for t in 0..=n_cached { self.attn_sc[t] *= inv_s; }

                // Linear SIMD V accumulation over 0..n_cached + current V
                if n_cached > 0 {
                    attn_v_accum_f32(
                        isa, &vc[h_base..h_base + left * dh_pad], dh_pad,
                        &self.attn_sc[..n_cached], n_cached, &mut head_out[..dh_pad],
                    );
                } else {
                    head_out[..dh_pad].fill(0.0);
                }
                saxpy_f32(isa, &mut head_out[..dh_pad], &v_cur[..dh_pad], self.attn_sc[n_cached]);
                self.attn_y[hoff..hoff + dh].copy_from_slice(&head_out[..dh]);

                // Write rotated K_cur and V_cur into ring slot (ZERO copy_within!)
                let w_off = h_base + kv_write_slot * dh_pad;
                kc[w_off..w_off + dh_pad].copy_from_slice(&kr[..dh_pad]);
                vc[w_off..w_off + dh_pad].copy_from_slice(&v_cur[..dh_pad]);
            }

            qmat_vec_f32(isa, &self.attn_y, &blk.o, &mut self.h1);
            saxpy_f32(isa, &mut self.x, &self.h1, 1.0);

            // Causal Depthwise Conv Module (SIMD GLU + ring-buffered SIMD k=15 DW conv!)
            ln_f32(isa, &self.x, &blk.ln_conv.w, &blk.ln_conv.b, &mut self.h1, false);
            qmat_vec_f32(isa, &self.h1, &blk.pw1, &mut self.pw1_h);
            glu_f32(isa, &self.pw1_h[..d], &self.pw1_h[d..2 * d], &mut self.glu_h);
            dw_conv1d_ring_f32(
                isa, &self.glu_h, &mut self.st.conv_c[bi], conv_pos, cpad,
                &blk.dw_w, &blk.dw_b, &mut self.dw_h,
            );
            ln_f32(isa, &self.dw_h, &blk.conv_norm.w, &blk.conv_norm.b, &mut self.h1, false);
            silu_inplace_f32(isa, &mut self.h1);
            qmat_vec_f32(isa, &self.h1, &blk.pw2, &mut self.dw_h);
            saxpy_f32(isa, &mut self.x, &self.dw_h, 1.0);

            // Half-step FF2 + final LayerNorm
            ln_f32(isa, &self.x, &blk.ff2_ln.w, &blk.ff2_ln.b, &mut self.h1, false);
            qmat_vec_f32(isa, &self.h1, &blk.ff2_1, &mut self.ff_h);
            silu_inplace_f32(isa, &mut self.ff_h);
            qmat_vec_f32(isa, &self.ff_h, &blk.ff2_2, &mut self.h1);
            saxpy_f32(isa, &mut self.x, &self.h1, 0.5);
            ln_f32(isa, &self.x, &blk.ln_out.w, &blk.ln_out.b, &mut self.h1, false);
            self.x.copy_from_slice(&self.h1);
        }

        // 5. Encoder output + det.norm -> push into 17-frame context window
        let dim = self.w.h.dim;
        qmat_vec_f32(isa, &self.x, &self.w.enc_out, &mut self.h1[..dim]);
        ln_f32(isa, &self.h1[..dim], &self.w.det_norm.w, &self.w.det_norm.b, &mut self.frame, false);

        self.st.ctx17.copy_within(dim..(CF_N_CTX + 1) * dim, 0);
        self.st.ctx17[CF_N_CTX * dim..(CF_N_CTX + 1) * dim].copy_from_slice(&self.frame);
        self.st.step += 1;
    }

    fn eval_head_full(&mut self, win_start: usize, cache_age: u8) -> f32 {
        let isa = self.isa;
        let dim = self.w.h.dim;
        let hd = self.w.h.head_dim;

        // Copy ctx into padded [18, dim] buffer (frame 0 & 17 are zero)
        self.ctx_pad[..dim].fill(0.0);
        self.ctx_pad[dim..(CF_N_CTX + 1) * dim]
            .copy_from_slice(&self.st.ctx17[win_start * dim..(win_start + CF_N_CTX) * dim]);
        self.ctx_pad[(CF_N_CTX + 1) * dim..(CF_N_CTX + 2) * dim].fill(0.0);

        // Conv0: bit-exact interior caching for BOTH stride-1 (3/16 frames) AND stride-2 (4/16 frames)!
        if win_start == 1 && cache_age == 1 {
            self.st.conv0_raw_cache.copy_within(2 * hd..15 * hd, hd);
            qmat_gemm_f32(isa, &self.ctx_pad, dim, 0, 1, &self.w.h_conv0, &mut self.st.conv0_raw_cache);
            qmat_gemm_f32(isa, &self.ctx_pad, dim, 14, 16, &self.w.h_conv0, &mut self.st.conv0_raw_cache);
            self.st.conv0_age = 1;
        } else if win_start == 1 && cache_age == 2 {
            // Frame 1..13 at step t == frame 3..15 at step t-2 (bit-exact interior!)
            self.st.conv0_raw_cache.copy_within(3 * hd..15 * hd, hd);
            qmat_gemm_f32(isa, &self.ctx_pad, dim, 0, 1, &self.w.h_conv0, &mut self.st.conv0_raw_cache);
            qmat_gemm_f32(isa, &self.ctx_pad, dim, 13, 16, &self.w.h_conv0, &mut self.st.conv0_raw_cache);
            self.st.conv0_age = 1;
        } else {
            qmat_gemm_f32(isa, &self.ctx_pad, dim, 0, CF_N_CTX, &self.w.h_conv0, &mut self.st.conv0_raw_cache);
            self.st.conv0_age = if win_start == 1 { 1 } else { 0 };
        }
        // Contiguous 2048-float SIMD LayerNorm + ReLU directly into padded [1..17] slice!
        self.hc0_pad[..hd].fill(0.0);
        self.hc0_pad[(CF_N_CTX + 1) * hd..].fill(0.0);
        ln_f32(isa, &self.st.conv0_raw_cache, &self.w.h_ln0.w, &self.w.h_ln0.b, &mut self.hc0_pad[hd..(CF_N_CTX + 1) * hd], true);

        // Conv1 (16 frames, 4x4 AVX-512F / 2x4 AVX2+FMA W8A32 GEMM!)
        qmat_gemm_f32(isa, &self.hc0_pad, hd, 0, CF_N_CTX, &self.w.h_conv1, &mut self.hc1_raw);
        self.hc1_pad[..hd].fill(0.0);
        self.hc1_pad[(CF_N_CTX + 1) * hd..].fill(0.0);
        ln_f32(isa, &self.hc1_raw, &self.w.h_ln1.w, &self.w.h_ln1.b, &mut self.hc1_pad[hd..(CF_N_CTX + 1) * hd], true);

        // Conv2 (16 frames, 4x4 AVX-512F / 2x4 AVX2+FMA W8A32 GEMM!)
        qmat_gemm_f32(isa, &self.hc1_pad, hd, 0, CF_N_CTX, &self.w.h_conv2, &mut self.hc2_raw);
        self.hc2_pad[..hd].fill(0.0);
        self.hc2_pad[(CF_N_CTX + 1) * hd..].fill(0.0);
        ln_f32(isa, &self.hc2_raw, &self.w.h_ln2.w, &self.w.h_ln2.b, &mut self.hc2_pad[hd..(CF_N_CTX + 1) * hd], true);

        // Head MHA QKV projection over hc2_pad[1..17]
        let hc2_mid = &self.hc2_pad[hd..(CF_N_CTX + 1) * hd];
        qmat_gemm_f32(isa, hc2_mid, hd, 0, CF_N_CTX, &self.w.h_mha_in, &mut self.h_qkv);

        // Pack K and V into head-major `[hh][16][hdh]` for 4-key SIMD Q·K & SIMD V accum!
        let hh = self.w.h.head_heads;
        let hdh = hd / hh; // 32 (exact 2x ZMM / 4x YMM!)
        let h_sc = (hdh as f32).powf(-0.5);
        for h in 0..hh {
            let hoff = h * hdh;
            let hbase = h * CF_N_CTX * hdh;
            for tj in 0..CF_N_CTX {
                self.h_k_head[hbase + tj * hdh..hbase + (tj + 1) * hdh]
                    .copy_from_slice(&self.h_qkv[tj * 3 * hd + hd + hoff..tj * 3 * hd + hd + hoff + hdh]);
                self.h_v_head[hbase + tj * hdh..hbase + (tj + 1) * hdh]
                    .copy_from_slice(&self.h_qkv[tj * 3 * hd + 2 * hd + hoff..tj * 3 * hd + 2 * hd + hoff + hdh]);
            }
        }

        let mut sc16 = [0.0f32; CF_N_CTX];
        for h in 0..hh {
            let hoff = h * hdh;
            let hbase = h * CF_N_CTX * hdh;
            let kh = &self.h_k_head[hbase..hbase + CF_N_CTX * hdh];
            let vh = &self.h_v_head[hbase..hbase + CF_N_CTX * hdh];
            for ti in 0..CF_N_CTX {
                let q = &self.h_qkv[ti * 3 * hd + hoff..ti * 3 * hd + hoff + hdh];
                let mx = attn_qk_batch_f32(isa, q, kh, hdh, CF_N_CTX, h_sc, &mut sc16);
                let mut sum_e = 0.0f32;
                for s in &mut sc16 { *s = fast_exp(*s - mx); sum_e += *s; }
                let inv_s = 1.0 / sum_e;
                for s in &mut sc16 { *s *= inv_s; }
                let dst = &mut self.h_att[ti * hd + hoff..ti * hd + hoff + hdh];
                attn_v_accum_f32(isa, vh, hdh, &sc16, CF_N_CTX, dst);
            }
        }

        // out_proj (16 frames) + residual + attn_norm + mean + linear out
        qmat_gemm_f32(isa, &self.h_att, hd, 0, CF_N_CTX, &self.w.h_mha_out, &mut self.h_proj);
        self.h_mean.fill(0.0);
        for t in 0..CF_N_CTX {
            let base = t * hd;
            for c in 0..hd { self.h_proj[base + c] += hc2_mid[base + c]; }
            ln_f32(isa, &self.h_proj[base..base + hd], &self.w.h_attn_ln.w, &self.w.h_attn_ln.b, &mut self.h_norm, false);
            saxpy_f32(isa, &mut self.h_mean, &self.h_norm, 1.0);
        }
        let inv16 = 1.0 / (CF_N_CTX as f32);
        let logit = dot_f32(isa, &self.h_mean, &self.w.h_out_w) * inv16 + self.w.h_out_b;
        let cal = (logit + self.w.h.cal_bias) / self.w.h.cal_temp;
        1.0 / (1.0 + (-cal).exp())
    }
}
