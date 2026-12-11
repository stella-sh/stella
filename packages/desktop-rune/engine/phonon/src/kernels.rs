#![allow(unsafe_op_in_unsafe_fn)]

//! High-performance CPU SIMD microkernels for Phonon-2.5.
//!
//! Runtime-dispatched across:
//! - x86_64 AVX-512 VNNI (`vpdpbusd` 512-bit, zero-spill MR=4 x NR=4, pinned LUTs, single activation load/phase)
//! - x86_64 AVX-VNNI (`vpdpbusd` 256-bit, zero-spill MR=4 x NR=2, pinned LUTs — Intel Core Ultra / 12th-14th gen!)
//! - x86_64 AVX2 (`vpmaddubsw` + `vpmaddwd`, MR=4 x NR=2, Q_MAX=64 overflow-free)
//! - Portable scalar fallback
//!
//! Memory optimizations:
//! - Five-value matrices are panel-packed `[N/4, K/128, 4, 64]` (0.5 bytes/weight = 302 MB total RAM).
//! - Quantized activations use non-power-of-two `row_stride = cols + 64` to eliminate L1D set-conflict thrashing.
//! - `gemm_int8` switches to M-parallelism when `M >= 2*N` (subsampling conv3/conv6) so tiny weights stay in L1/L2.
//! - `gemv_int8_tdt_argmax` computes joint.head + argmax(tokens) + argmax(durations) in one fused parallel pass.

use crate::pool::ThreadPool;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CpuTier {
    Avx512Vnni,
    AvxVnni,
    Avx2,
    Neon,
    Scalar,
}

impl CpuTier {
    pub fn name(self) -> &'static str {
        match self {
            CpuTier::Avx512Vnni => "avx512-vnni",
            CpuTier::AvxVnni => "avx-vnni",
            CpuTier::Avx2 => "avx2",
            CpuTier::Neon => "neon",
            CpuTier::Scalar => "scalar",
        }
    }

    #[inline]
    pub fn five_val_qmax(self) -> i32 {
        match self {
            CpuTier::Avx2 => 64,
            _ => 127,
        }
    }
}

/// Return true iff the current CPU supports every instruction set used by `tier`.
pub fn tier_supported(tier: CpuTier) -> bool {
    match tier {
        CpuTier::Scalar => true,
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx512Vnni => {
            std::arch::is_x86_feature_detected!("avx512f")
                && std::arch::is_x86_feature_detected!("avx512bw")
                && std::arch::is_x86_feature_detected!("avx512vl")
                && std::arch::is_x86_feature_detected!("avx512vnni")
                && std::arch::is_x86_feature_detected!("avx2")
                && std::arch::is_x86_feature_detected!("fma")
        }
        #[cfg(target_arch = "x86_64")]
        CpuTier::AvxVnni => {
            std::arch::is_x86_feature_detected!("avx2")
                && std::arch::is_x86_feature_detected!("fma")
                && std::arch::is_x86_feature_detected!("avxvnni")
        }
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx2 => {
            std::arch::is_x86_feature_detected!("avx2")
                && std::arch::is_x86_feature_detected!("fma")
        }
        #[cfg(target_arch = "aarch64")]
        CpuTier::Neon => true,
        _ => false,
    }
}

pub fn detect_cpu_tier() -> CpuTier {
    if let Ok(v) = std::env::var("STELLA_PHONON_TIER") {
        let req = match v.to_ascii_lowercase().as_str() {
            "avx512-vnni" | "avx512vnni" => Some(CpuTier::Avx512Vnni),
            "avx-vnni" | "avxvnni" => Some(CpuTier::AvxVnni),
            "avx2" => Some(CpuTier::Avx2),
            "neon" => Some(CpuTier::Neon),
            "scalar" => Some(CpuTier::Scalar),
            _ => None,
        };
        if let Some(t) = req {
            if tier_supported(t) {
                return t;
            }
        }
    }
    #[cfg(target_arch = "x86_64")]
    {
        if tier_supported(CpuTier::Avx512Vnni) {
            return CpuTier::Avx512Vnni;
        }
        if tier_supported(CpuTier::AvxVnni) {
            return CpuTier::AvxVnni;
        }
        if tier_supported(CpuTier::Avx2) {
            return CpuTier::Avx2;
        }
    }
    #[cfg(target_arch = "aarch64")]
    {
        return CpuTier::Neon;
    }
    #[allow(unreachable_code)]
    CpuTier::Scalar
}

/// Choose a non-aliasing row stride (multiple of 64, never a multiple of 512) to avoid L1D set conflicts.
#[inline]
pub fn non_aliasing_stride(cols: usize) -> usize {
    let aligned = (cols + 63) & !63;
    if aligned >= 512 && (aligned & 511) == 0 {
        aligned + 64
    } else {
        aligned
    }
}

/// Asymmetric per-token `u8` quantized activations:
///   `x[m, k] ≈ x_min[m] + x_scale[m] * data[m * row_stride + k]`
pub struct QuantActivations {
    pub rows: usize,
    pub cols: usize,
    pub row_stride: usize,
    pub data: Vec<u8>,
    pub x_min: Vec<f32>,
    pub x_scale: Vec<f32>,
}

impl QuantActivations {
    pub fn new() -> Self {
        Self {
            rows: 0,
            cols: 0,
            row_stride: 0,
            data: Vec::new(),
            x_min: Vec::new(),
            x_scale: Vec::new(),
        }
    }

    pub fn prepare(&mut self, rows: usize, cols: usize) {
        let stride = non_aliasing_stride(cols);
        self.rows = rows;
        self.cols = cols;
        self.row_stride = stride;
        self.data.resize(rows * stride, 0);
        self.x_min.resize(rows, 0.0);
        self.x_scale.resize(rows, 0.0);
    }

    pub fn quantize_from(&mut self, src: &[f32], rows: usize, cols: usize) {
        self.prepare(rows, cols);
        let stride = self.row_stride;
        for m in 0..rows {
            let s = &src[m * cols..(m + 1) * cols];
            let d = &mut self.data[m * stride..m * stride + cols];
            let (mn, sc) = quantize_row_u8(s, d);
            self.x_min[m] = mn;
            self.x_scale[m] = sc;
            if stride > cols {
                self.data[m * stride + cols..(m + 1) * stride].fill(0);
            }
        }
    }

    /// Copy a slice of pre-quantized rows (each `cols` wide, packed contiguously in `src_u8`) into `self`.
    pub fn copy_prequantized(&mut self, src_u8: &[u8], src_min: &[f32], src_scale: &[f32], rows: usize, cols: usize) {
        self.prepare(rows, cols);
        let stride = self.row_stride;
        for m in 0..rows {
            self.data[m * stride..m * stride + cols]
                .copy_from_slice(&src_u8[m * cols..(m + 1) * cols]);
        }
        self.x_min[..rows].copy_from_slice(&src_min[..rows]);
        self.x_scale[..rows].copy_from_slice(&src_scale[..rows]);
    }
}

#[inline]
pub fn quantize_row_u8(src: &[f32], dst: &mut [u8]) -> (f32, f32) {
    let mut mn = f32::INFINITY;
    let mut mx = f32::NEG_INFINITY;
    for &v in src {
        if v < mn {
            mn = v;
        }
        if v > mx {
            mx = v;
        }
    }
    let range = mx - mn;
    if range <= 1e-12 {
        dst.fill(0);
        return (mn, 0.0);
    }
    let scale = range * (1.0 / 255.0);
    let inv_scale = 255.0 / range;
    for (d, &v) in dst.iter_mut().zip(src.iter()) {
        let q = ((v - mn) * inv_scale + 0.5) as i32;
        *d = q.clamp(0, 255) as u8;
    }
    (mn, scale)
}

/// Panel-packed 4-bit five-value matrix `W[rows, cols]` (`rows % 4 == 0`, `cols % 128 == 0`).
pub struct FiveValMatrix {
    pub rows: usize,
    pub cols: usize,
    pub packed: Vec<u8>,
    pub lut: Vec<[i8; 16]>,
    pub scale: Vec<f32>,
    pub row_sum_q: Vec<f32>,
}

impl FiveValMatrix {
    pub fn from_codes(
        rows: usize,
        cols: usize,
        codes: &[u8],
        lo: &[f32],
        hi: &[f32],
        qmax: i32,
    ) -> Self {
        assert_eq!(rows % 4, 0, "FiveValMatrix rows must be multiple of 4");
        assert_eq!(cols % 128, 0, "FiveValMatrix cols must be multiple of 128");
        assert_eq!(codes.len(), rows * cols);

        let n_panels = rows / 4;
        let n_blocks = cols / 128;
        let panel_bytes = n_blocks * 4 * 64;
        let mut packed = vec![0u8; n_panels * panel_bytes];
        let mut lut = vec![[0i8; 16]; rows];
        let mut scale = vec![0.0f32; rows];
        let mut row_sum_q = vec![0.0f32; rows];

        let qf = qmax as f32;
        for o in 0..rows {
            let lo_v = lo[o];
            let hi_v = hi[o];
            let mx = hi_v.abs().max(lo_v.abs());
            let (q_lo, q_hi, sc) = if mx <= 1e-12 {
                (0i8, 0i8, 0.0f32)
            } else {
                let sc = mx / qf;
                let ql = (lo_v / sc).round().clamp(-qf, qf) as i8;
                let qh = (hi_v / sc).round().clamp(-qf, qf) as i8;
                (ql, qh, sc)
            };
            let table = [-q_hi, -q_lo, 0, q_lo, q_hi, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            lut[o] = table;
            scale[o] = sc;

            let p_idx = o / 4;
            let r_in_p = o % 4;
            let src_row = &codes[o * cols..(o + 1) * cols];
            let mut sum_q: i64 = 0;
            for b in 0..n_blocks {
                let s0 = b * 128;
                let d0 = p_idx * panel_bytes + b * 256 + r_in_p * 64;
                let dst = &mut packed[d0..d0 + 64];
                for j in 0..64 {
                    let c0 = src_row[s0 + j];
                    let c1 = src_row[s0 + 64 + j];
                    dst[j] = (c0 & 0x0F) | ((c1 & 0x0F) << 4);
                    sum_q += table[c0 as usize] as i64 + table[c1 as usize] as i64;
                }
            }
            row_sum_q[o] = sum_q as f32;
        }

        Self {
            rows,
            cols,
            packed,
            lut,
            scale,
            row_sum_q,
        }
    }

    pub fn concat_rows(mats: &[&FiveValMatrix]) -> Self {
        let cols = mats[0].cols;
        let rows: usize = mats.iter().map(|m| m.rows).sum();
        let mut packed = Vec::with_capacity(rows * (cols / 2));
        let mut lut = Vec::with_capacity(rows);
        let mut scale = Vec::with_capacity(rows);
        let mut row_sum_q = Vec::with_capacity(rows);
        for m in mats {
            assert_eq!(m.cols, cols);
            packed.extend_from_slice(&m.packed);
            lut.extend_from_slice(&m.lut);
            scale.extend_from_slice(&m.scale);
            row_sum_q.extend_from_slice(&m.row_sum_q);
        }
        Self {
            rows,
            cols,
            packed,
            lut,
            scale,
            row_sum_q,
        }
    }
}

/// Dense signed `i8` matrix (used for `int6` records where `q in [-32, 31]`).
pub struct Int8Matrix {
    pub rows: usize,
    pub cols: usize,
    pub stride: usize,
    pub q: Vec<i8>,
    pub scale: Vec<f32>,
    pub bias: Vec<f32>,
    pub row_sum_q: Vec<f32>,
}

impl Int8Matrix {
    pub fn from_i8(rows: usize, cols: usize, q_raw: &[i8], scale: Vec<f32>, bias: Vec<f32>) -> Self {
        let stride = (cols + 63) & !63;
        let mut q = vec![0i8; rows * stride];
        let mut row_sum_q = vec![0.0f32; rows];
        for o in 0..rows {
            let src = &q_raw[o * cols..(o + 1) * cols];
            let dst = &mut q[o * stride..o * stride + cols];
            dst.copy_from_slice(src);
            let s: i64 = src.iter().map(|&v| v as i64).sum();
            row_sum_q[o] = s as f32;
        }
        Self {
            rows,
            cols,
            stride,
            q,
            scale,
            bias,
            row_sum_q,
        }
    }
}

/// Compute `out[M, N] = act[M, K] @ mat[N, K]^T` (no bias) in parallel using dynamic chunk stealing.
pub fn gemm_five_val(
    tier: CpuTier,
    pool: &ThreadPool,
    act: &QuantActivations,
    mat: &FiveValMatrix,
    out: &mut [f32],
) {
    let m_total = act.rows;
    let n_total = mat.rows;
    let k = mat.cols;
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert_eq!(act.cols, k, "gemm_five_val: activation cols mismatch");
    assert!(k <= 4096 && k % 128 == 0, "gemm_five_val: unsupported k={k}");
    assert_eq!(n_total % 4, 0, "gemm_five_val: n_total must be multiple of 4");
    assert!(act.row_stride >= k, "gemm_five_val: act row_stride < k");
    assert!(
        act.data.len() >= m_total.saturating_mul(act.row_stride),
        "gemm_five_val: act data too short"
    );
    assert!(act.x_min.len() >= m_total && act.x_scale.len() >= m_total);
    assert_eq!(out.len(), m_total * n_total, "gemm_five_val: out len mismatch");
    if m_total == 0 || n_total == 0 {
        return;
    }

    let n_panels = n_total / 4;
    let out_ptr = out.as_mut_ptr() as usize;
    let chunk_panels = 4usize;

    pool.parallel_for_chunks(n_panels, chunk_panels, |p_start, p_end| {
        let out_base = out_ptr as *mut f32;
        match tier {
            #[cfg(target_arch = "x86_64")]
            CpuTier::Avx512Vnni => unsafe {
                gemm_five_val_avx512vnni(act, mat, out_base, m_total, p_start, p_end);
            },
            #[cfg(target_arch = "x86_64")]
            CpuTier::AvxVnni => unsafe {
                gemm_five_val_avxvnni(act, mat, out_base, m_total, p_start, p_end);
            },
            #[cfg(target_arch = "x86_64")]
            CpuTier::Avx2 => unsafe {
                gemm_five_val_avx2(act, mat, out_base, m_total, p_start, p_end);
            },
            #[cfg(target_arch = "aarch64")]
            CpuTier::Neon => unsafe {
                gemm_five_val_neon(act, mat, out_base, m_total, p_start, p_end);
            },
            _ => unsafe {
                gemm_five_val_scalar(act, mat, out_base, m_total, p_start, p_end);
            },
        }
    });
}

/// Compute `out[M, N] = act[M, K] @ mat[N, K]^T + bias` for `Int8Matrix` (`int6`).
/// Automatically parallelizes over `M` when `M >= 2*N` (subsampling conv3/conv6) so tiny weights stay in L1/L2!
pub fn gemm_int8(
    tier: CpuTier,
    pool: &ThreadPool,
    act: &QuantActivations,
    mat: &Int8Matrix,
    out: &mut [f32],
) {
    let m_total = act.rows;
    let n_total = mat.rows;
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(act.row_stride >= mat.stride, "gemm_int8: act row_stride < mat stride");
    assert!(
        act.data.len() >= m_total.saturating_mul(act.row_stride),
        "gemm_int8: act data too short"
    );
    assert!(act.x_min.len() >= m_total && act.x_scale.len() >= m_total);
    assert_eq!(out.len(), m_total * n_total, "gemm_int8: out len mismatch");
    if m_total == 0 || n_total == 0 {
        return;
    }

    let a_stride = act.row_stride;
    let a_data = act.data.as_slice();
    let out_ptr = out.as_mut_ptr() as usize;

    if m_total >= 2 * n_total && m_total >= 64 {
        let chunk_m = 64usize;
        pool.parallel_for_chunks(m_total, chunk_m, |m_start, m_end| {
            let out_base = unsafe { (out_ptr as *mut f32).add(m_start * n_total) };
            let a_sub = &a_data[m_start * a_stride..m_end * a_stride];
            let mn_sub = &act.x_min[m_start..m_end];
            let sc_sub = &act.x_scale[m_start..m_end];
            let m_sub = m_end - m_start;
            dispatch_gemm_int8(tier, a_sub, mn_sub, sc_sub, a_stride, mat, out_base, m_sub, 0, n_total);
        });
    } else {
        let chunk_n = 32usize;
        pool.parallel_for_chunks(n_total, chunk_n, |n_start, n_end| {
            let out_base = out_ptr as *mut f32;
            dispatch_gemm_int8(tier, a_data, &act.x_min, &act.x_scale, a_stride, mat, out_base, m_total, n_start, n_end);
        });
    }
}

#[inline]
fn dispatch_gemm_int8(
    tier: CpuTier,
    a_data: &[u8],
    x_min: &[f32],
    x_scale: &[f32],
    a_stride: usize,
    mat: &Int8Matrix,
    out_base: *mut f32,
    m_total: usize,
    n_start: usize,
    n_end: usize,
) {
    match tier {
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx512Vnni => unsafe {
            gemm_int8_avx512vnni(a_data, x_min, x_scale, a_stride, mat, out_base, m_total, n_start, n_end);
        },
        #[cfg(target_arch = "x86_64")]
        CpuTier::AvxVnni => unsafe {
            gemm_int8_avxvnni(a_data, x_min, x_scale, a_stride, mat, out_base, m_total, n_start, n_end);
        },
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx2 => unsafe {
            gemm_int8_avx2(a_data, x_min, x_scale, a_stride, mat, out_base, m_total, n_start, n_end);
        },
        #[cfg(target_arch = "aarch64")]
        CpuTier::Neon => unsafe {
            gemm_int8_neon(a_data, x_min, x_scale, a_stride, mat, out_base, m_total, n_start, n_end);
        },
        _ => unsafe {
            gemm_int8_scalar(a_data, x_min, x_scale, a_stride, mat, out_base, m_total, n_start, n_end);
        },
    }
}

pub fn gemv_int8(
    tier: CpuTier,
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    out: &mut [f32],
) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(x_u8.len() >= mat.stride, "gemv_int8: x_u8 too short");
    assert_eq!(out.len(), mat.rows, "gemv_int8: out len mismatch");
    let xmin_s = [x_min];
    let xsc_s = [x_scale];
    dispatch_gemm_int8(tier, x_u8, &xmin_s, &xsc_s, mat.stride, mat, out.as_mut_ptr(), 1, 0, mat.rows);
}

/// Parallel `out = x @ mat^T + bias` using dynamic work-stealing (for decoder projections).
pub fn gemv_int8_par(
    tier: CpuTier,
    pool: &ThreadPool,
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    out: &mut [f32],
) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(x_u8.len() >= mat.stride, "gemv_int8_par: x_u8 too short");
    assert_eq!(out.len(), mat.rows, "gemv_int8_par: out len mismatch");
    let out_ptr = out.as_mut_ptr() as usize;
    let xmin_s = [x_min];
    let xsc_s = [x_scale];
    pool.parallel_for_chunks(mat.rows, 32, |n_start, n_end| {
        dispatch_gemm_int8(tier, x_u8, &xmin_s, &xsc_s, mat.stride, mat, out_ptr as *mut f32, 1, n_start, n_end);
    });
}

/// Parallel fused LSTM gate GEMV: `out[o] = (x1 @ mat1^T + b1)[o] + (x2 @ mat2^T + b2)[o]`
/// in a SINGLE thread-pool dispatch with dynamic work-stealing!
pub fn gemv_int8_dual_add_par(
    tier: CpuTier,
    pool: &ThreadPool,
    x1_u8: &[u8],
    x1_min: f32,
    x1_scale: f32,
    mat1: &Int8Matrix,
    x2_u8: &[u8],
    x2_min: f32,
    x2_scale: f32,
    mat2: &Int8Matrix,
    out: &mut [f32],
) {
    let rows = mat1.rows;
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert_eq!(rows, mat2.rows, "gemv_int8_dual_add_par: row count mismatch");
    assert_eq!(out.len(), rows, "gemv_int8_dual_add_par: out len mismatch");
    assert!(x1_u8.len() >= mat1.stride && x2_u8.len() >= mat2.stride);
    let out_ptr = out.as_mut_ptr() as usize;
    let xmin1 = [x1_min];
    let xsc1 = [x1_scale];
    let xmin2 = [x2_min];
    let xsc2 = [x2_scale];
    pool.parallel_for_chunks(rows, 64, |n_start, n_end| {
        let len = n_end - n_start;
        let mut tmp1 = [0.0f32; 512];
        let mut tmp2 = [0.0f32; 512];
        let mut cur = n_start;
        while cur < n_end {
            let blk = (n_end - cur).min(512);
            let b_end = cur + blk;
            // Write into stack scratch shifted so out_base.add(cur..b_end) maps to tmp[0..blk]:
            // Call row-range helper directly without pointer underflow.
            gemv_int8_range_into(tier, x1_u8, xmin1[0], xsc1[0], mat1, cur, b_end, &mut tmp1[..blk]);
            gemv_int8_range_into(tier, x2_u8, xmin2[0], xsc2[0], mat2, cur, b_end, &mut tmp2[..blk]);
            let dst = unsafe { (out_ptr as *mut f32).add(cur) };
            for i in 0..blk {
                unsafe { *dst.add(i) = tmp1[i] + tmp2[i] };
            }
            cur = b_end;
        }
        let _ = len;
    });
}

fn gemv_int8_range_into(
    tier: CpuTier,
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    n_start: usize,
    n_end: usize,
    dst: &mut [f32],
) {
    match tier {
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx512Vnni => unsafe { gemv_int8_range_avx512vnni(x_u8, x_min, x_scale, mat, n_start, n_end, dst) },
        #[cfg(target_arch = "x86_64")]
        CpuTier::AvxVnni => unsafe { gemv_int8_range_avxvnni(x_u8, x_min, x_scale, mat, n_start, n_end, dst) },
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx2 => unsafe { gemv_int8_range_avx2(x_u8, x_min, x_scale, mat, n_start, n_end, dst) },
        #[cfg(target_arch = "aarch64")]
        CpuTier::Neon => unsafe { gemv_int8_range_neon(x_u8, x_min, x_scale, mat, n_start, n_end, dst) },
        _ => {
            let stride = mat.stride;
            for (i, o) in (n_start..n_end).enumerate() {
                let wr = &mat.q[o * stride..(o + 1) * stride];
                let mut acc = 0i32;
                for k in 0..stride {
                    acc += (x_u8[k] as i32) * (wr[k] as i32);
                }
                dst[i] = mat.scale[o] * (x_scale * (acc as f32) + x_min * mat.row_sum_q[o]) + mat.bias[o];
            }
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,avx512vl,avx512vnni")]
unsafe fn gemv_int8_range_avx512vnni(
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    n_start: usize,
    n_end: usize,
    dst: &mut [f32],
) {
    use std::arch::x86_64::*;
    let stride = mat.stride;
    let ap = x_u8.as_ptr();
    let wp = mat.q.as_ptr();
    let mut o = n_start;
    while o + 4 <= n_end {
        let wp0 = wp.add(o * stride);
        let wp1 = wp.add((o + 1) * stride);
        let wp2 = wp.add((o + 2) * stride);
        let wp3 = wp.add((o + 3) * stride);
        let mut c0 = _mm512_setzero_si512();
        let mut c1 = _mm512_setzero_si512();
        let mut c2 = _mm512_setzero_si512();
        let mut c3 = _mm512_setzero_si512();
        let mut k = 0usize;
        while k < stride {
            let a = _mm512_loadu_si512(ap.add(k) as *const _);
            c0 = _mm512_dpbusd_epi32(c0, a, _mm512_loadu_si512(wp0.add(k) as *const _));
            c1 = _mm512_dpbusd_epi32(c1, a, _mm512_loadu_si512(wp1.add(k) as *const _));
            c2 = _mm512_dpbusd_epi32(c2, a, _mm512_loadu_si512(wp2.add(k) as *const _));
            c3 = _mm512_dpbusd_epi32(c3, a, _mm512_loadu_si512(wp3.add(k) as *const _));
            k += 64;
        }
        let accs = [hsum_i32_zmm(c0), hsum_i32_zmm(c1), hsum_i32_zmm(c2), hsum_i32_zmm(c3)];
        for rn in 0..4 {
            let idx = o + rn;
            dst[idx - n_start] = mat.scale[idx] * (x_scale * (accs[rn] as f32) + x_min * mat.row_sum_q[idx]) + mat.bias[idx];
        }
        o += 4;
    }
    while o < n_end {
        let acc = dot_u8_i8_avx512vnni(ap, wp.add(o * stride), stride);
        dst[o - n_start] = mat.scale[o] * (x_scale * (acc as f32) + x_min * mat.row_sum_q[o]) + mat.bias[o];
        o += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,avxvnni")]
unsafe fn gemv_int8_range_avxvnni(
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    n_start: usize,
    n_end: usize,
    dst: &mut [f32],
) {
    use std::arch::x86_64::*;
    let stride = mat.stride;
    let ap = x_u8.as_ptr();
    let wp = mat.q.as_ptr();
    let mut o = n_start;
    while o + 4 <= n_end {
        let wp0 = wp.add(o * stride);
        let wp1 = wp.add((o + 1) * stride);
        let wp2 = wp.add((o + 2) * stride);
        let wp3 = wp.add((o + 3) * stride);
        let mut c0 = _mm256_setzero_si256();
        let mut c1 = _mm256_setzero_si256();
        let mut c2 = _mm256_setzero_si256();
        let mut c3 = _mm256_setzero_si256();
        let mut k = 0usize;
        while k < stride {
            let a = _mm256_loadu_si256(ap.add(k) as *const _);
            c0 = _mm256_dpbusd_avx_epi32(c0, a, _mm256_loadu_si256(wp0.add(k) as *const _));
            c1 = _mm256_dpbusd_avx_epi32(c1, a, _mm256_loadu_si256(wp1.add(k) as *const _));
            c2 = _mm256_dpbusd_avx_epi32(c2, a, _mm256_loadu_si256(wp2.add(k) as *const _));
            c3 = _mm256_dpbusd_avx_epi32(c3, a, _mm256_loadu_si256(wp3.add(k) as *const _));
            k += 32;
        }
        let accs = [hsum_i32_ymm(c0), hsum_i32_ymm(c1), hsum_i32_ymm(c2), hsum_i32_ymm(c3)];
        for rn in 0..4 {
            let idx = o + rn;
            dst[idx - n_start] = mat.scale[idx] * (x_scale * (accs[rn] as f32) + x_min * mat.row_sum_q[idx]) + mat.bias[idx];
        }
        o += 4;
    }
    while o < n_end {
        let acc = dot_u8_i8_avxvnni(ap, wp.add(o * stride), stride);
        dst[o - n_start] = mat.scale[o] * (x_scale * (acc as f32) + x_min * mat.row_sum_q[o]) + mat.bias[o];
        o += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn gemv_int8_range_avx2(
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    n_start: usize,
    n_end: usize,
    dst: &mut [f32],
) {
    use std::arch::x86_64::*;
    let stride = mat.stride;
    let ap = x_u8.as_ptr();
    let wp = mat.q.as_ptr();
    let ones = _mm256_set1_epi16(1);
    let mut o = n_start;
    while o + 4 <= n_end {
        let wp0 = wp.add(o * stride);
        let wp1 = wp.add((o + 1) * stride);
        let wp2 = wp.add((o + 2) * stride);
        let wp3 = wp.add((o + 3) * stride);
        let mut c0 = _mm256_setzero_si256();
        let mut c1 = _mm256_setzero_si256();
        let mut c2 = _mm256_setzero_si256();
        let mut c3 = _mm256_setzero_si256();
        let mut k = 0usize;
        while k < stride {
            let a = _mm256_loadu_si256(ap.add(k) as *const _);
            c0 = dpbusd_avx2_emul(c0, a, _mm256_loadu_si256(wp0.add(k) as *const _), ones);
            c1 = dpbusd_avx2_emul(c1, a, _mm256_loadu_si256(wp1.add(k) as *const _), ones);
            c2 = dpbusd_avx2_emul(c2, a, _mm256_loadu_si256(wp2.add(k) as *const _), ones);
            c3 = dpbusd_avx2_emul(c3, a, _mm256_loadu_si256(wp3.add(k) as *const _), ones);
            k += 32;
        }
        let accs = [hsum_i32_ymm(c0), hsum_i32_ymm(c1), hsum_i32_ymm(c2), hsum_i32_ymm(c3)];
        for rn in 0..4 {
            let idx = o + rn;
            dst[idx - n_start] = mat.scale[idx] * (x_scale * (accs[rn] as f32) + x_min * mat.row_sum_q[idx]) + mat.bias[idx];
        }
        o += 4;
    }
    while o < n_end {
        let acc = dot_u8_i8_avx2(ap, wp.add(o * stride), stride);
        dst[o - n_start] = mat.scale[o] * (x_scale * (acc as f32) + x_min * mat.row_sum_q[o]) + mat.bias[o];
        o += 1;
    }
}

#[inline]
fn gemv_int8_single_row(tier: CpuTier, x_u8: &[u8], x_min: f32, x_scale: f32, mat: &Int8Matrix, row: usize) -> f32 {
    let stride = mat.stride;
    let w_row = &mat.q[row * stride..(row + 1) * stride];
    let acc: i32 = match tier {
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx512Vnni => unsafe { dot_u8_i8_avx512vnni(x_u8.as_ptr(), w_row.as_ptr(), stride) },
        #[cfg(target_arch = "x86_64")]
        CpuTier::AvxVnni => unsafe { dot_u8_i8_avxvnni(x_u8.as_ptr(), w_row.as_ptr(), stride) },
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx2 => unsafe { dot_u8_i8_avx2(x_u8.as_ptr(), w_row.as_ptr(), stride) },
        #[cfg(target_arch = "aarch64")]
        CpuTier::Neon => unsafe { dot_u8_i8_neon(x_u8.as_ptr(), w_row.as_ptr(), stride) },
        _ => {
            let mut s = 0i32;
            for k in 0..stride {
                s += (x_u8[k] as i32) * (w_row[k] as i32);
            }
            s
        }
    };
    mat.scale[row] * (x_scale * (acc as f32) + x_min * mat.row_sum_q[row]) + mat.bias[row]
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,avx512vl,avx512vnni")]
unsafe fn dot_u8_i8_avx512vnni(a: *const u8, b: *const i8, stride: usize) -> i32 {
    use std::arch::x86_64::*;
    let mut c = _mm512_setzero_si512();
    let mut k = 0usize;
    while k < stride {
        c = _mm512_dpbusd_epi32(c, _mm512_loadu_si512(a.add(k) as *const _), _mm512_loadu_si512(b.add(k) as *const _));
        k += 64;
    }
    hsum_i32_zmm(c)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,avxvnni")]
unsafe fn dot_u8_i8_avxvnni(a: *const u8, b: *const i8, stride: usize) -> i32 {
    use std::arch::x86_64::*;
    let mut c = _mm256_setzero_si256();
    let mut k = 0usize;
    while k < stride {
        c = _mm256_dpbusd_avx_epi32(c, _mm256_loadu_si256(a.add(k) as *const _), _mm256_loadu_si256(b.add(k) as *const _));
        k += 32;
    }
    hsum_i32_ymm(c)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn dot_u8_i8_avx2(a: *const u8, b: *const i8, stride: usize) -> i32 {
    use std::arch::x86_64::*;
    let ones = _mm256_set1_epi16(1);
    let mut c = _mm256_setzero_si256();
    let mut k = 0usize;
    while k < stride {
        c = dpbusd_avx2_emul(c, _mm256_loadu_si256(a.add(k) as *const _), _mm256_loadu_si256(b.add(k) as *const _), ones);
        k += 32;
    }
    hsum_i32_ymm(c)
}

/// Fused parallel `joint.head` GEMV + argmax over `0..vocab_size` (tokens) and `vocab_size..vocab_size+5` (durations).
/// Uses dynamic atomic work-stealing (critical for hybrid P+E CPUs!) and zero heap allocation.
pub fn gemv_int8_tdt_argmax(
    tier: CpuTier,
    pool: &ThreadPool,
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    vocab_size: usize,
    n_durs: usize,
) -> (usize, usize) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(x_u8.len() >= mat.stride, "gemv_int8_tdt_argmax: x_u8 too short");
    assert!(
        n_durs <= 8 && vocab_size.checked_add(n_durs).is_some_and(|n| n <= mat.rows),
        "gemv_int8_tdt_argmax: invalid vocab_size={vocab_size}, n_durs={n_durs} for rows={}",
        mat.rows
    );
    let n_threads = pool.num_threads();
    let mut partial_tok = vec![(0usize, f32::NEG_INFINITY); n_threads];
    let mut dur_logits = [f32::NEG_INFINITY; 8];
    let pt_ptr = partial_tok.as_mut_ptr() as usize;
    let dl_ptr = dur_logits.as_mut_ptr() as usize;

    let next = AtomicUsize::new(0);
    let chunk = 256usize;

    pool.broadcast(&|tid| {
        if tid == 0 {
            for d in 0..n_durs {
                let v = gemv_int8_single_row(tier, x_u8, x_min, x_scale, mat, vocab_size + d);
                unsafe { *(dl_ptr as *mut f32).add(d) = v };
            }
        }
        let mut best_i = 0usize;
        let mut best_v = f32::NEG_INFINITY;
        loop {
            let n_start = next.fetch_add(chunk, Ordering::Relaxed);
            if n_start >= vocab_size {
                break;
            }
            let n_end = (n_start + chunk).min(vocab_size);
            let (bi, bv) = gemv_int8_range_argmax(tier, x_u8, x_min, x_scale, mat, n_start, n_end);
            if bv > best_v {
                best_v = bv;
                best_i = bi;
            }
        }
        if tid < n_threads {
            unsafe { *(pt_ptr as *mut (usize, f32)).add(tid) = (best_i, best_v) };
        }
    });

    let mut best_tok = 0usize;
    let mut best_tok_v = f32::NEG_INFINITY;
    for &(i, v) in &partial_tok[..n_threads] {
        if v > best_tok_v {
            best_tok_v = v;
            best_tok = i;
        }
    }
    let mut best_dur = 0usize;
    let mut best_dur_v = f32::NEG_INFINITY;
    for d in 0..n_durs {
        if dur_logits[d] > best_dur_v {
            best_dur_v = dur_logits[d];
            best_dur = d;
        }
    }
    (best_tok, best_dur)
}

fn gemv_int8_range_argmax(
    tier: CpuTier,
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    n_start: usize,
    n_end: usize,
) -> (usize, f32) {
    match tier {
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx512Vnni => unsafe { gemv_int8_argmax_avx512vnni(x_u8, x_min, x_scale, mat, n_start, n_end) },
        #[cfg(target_arch = "x86_64")]
        CpuTier::AvxVnni => unsafe { gemv_int8_argmax_avxvnni(x_u8, x_min, x_scale, mat, n_start, n_end) },
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx2 => unsafe { gemv_int8_argmax_avx2(x_u8, x_min, x_scale, mat, n_start, n_end) },
        #[cfg(target_arch = "aarch64")]
        CpuTier::Neon => unsafe { gemv_int8_argmax_neon(x_u8, x_min, x_scale, mat, n_start, n_end) },
        _ => {
            let stride = mat.stride;
            let mut best_i = n_start;
            let mut best_v = f32::NEG_INFINITY;
            for o in n_start..n_end {
                let wr = &mat.q[o * stride..(o + 1) * stride];
                let mut acc = 0i32;
                for k in 0..stride {
                    acc += (x_u8[k] as i32) * (wr[k] as i32);
                }
                let v = mat.scale[o] * (x_scale * (acc as f32) + x_min * mat.row_sum_q[o]) + mat.bias[o];
                if v > best_v {
                    best_v = v;
                    best_i = o;
                }
            }
            (best_i, best_v)
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,avx512vl,avx512vnni")]
unsafe fn gemv_int8_argmax_avx512vnni(
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    n_start: usize,
    n_end: usize,
) -> (usize, f32) {
    use std::arch::x86_64::*;
    let stride = mat.stride;
    let ap = x_u8.as_ptr();
    let wp = mat.q.as_ptr();
    let mut best_i = n_start;
    let mut best_v = f32::NEG_INFINITY;

    let mut o = n_start;
    while o + 8 <= n_end {
        let wp0 = wp.add(o * stride);
        let wp1 = wp.add((o + 1) * stride);
        let wp2 = wp.add((o + 2) * stride);
        let wp3 = wp.add((o + 3) * stride);
        let wp4 = wp.add((o + 4) * stride);
        let wp5 = wp.add((o + 5) * stride);
        let wp6 = wp.add((o + 6) * stride);
        let wp7 = wp.add((o + 7) * stride);
        let mut c0 = _mm512_setzero_si512();
        let mut c1 = _mm512_setzero_si512();
        let mut c2 = _mm512_setzero_si512();
        let mut c3 = _mm512_setzero_si512();
        let mut c4 = _mm512_setzero_si512();
        let mut c5 = _mm512_setzero_si512();
        let mut c6 = _mm512_setzero_si512();
        let mut c7 = _mm512_setzero_si512();
        let mut k = 0usize;
        while k < stride {
            let a = _mm512_loadu_si512(ap.add(k) as *const _);
            c0 = _mm512_dpbusd_epi32(c0, a, _mm512_loadu_si512(wp0.add(k) as *const _));
            c1 = _mm512_dpbusd_epi32(c1, a, _mm512_loadu_si512(wp1.add(k) as *const _));
            c2 = _mm512_dpbusd_epi32(c2, a, _mm512_loadu_si512(wp2.add(k) as *const _));
            c3 = _mm512_dpbusd_epi32(c3, a, _mm512_loadu_si512(wp3.add(k) as *const _));
            c4 = _mm512_dpbusd_epi32(c4, a, _mm512_loadu_si512(wp4.add(k) as *const _));
            c5 = _mm512_dpbusd_epi32(c5, a, _mm512_loadu_si512(wp5.add(k) as *const _));
            c6 = _mm512_dpbusd_epi32(c6, a, _mm512_loadu_si512(wp6.add(k) as *const _));
            c7 = _mm512_dpbusd_epi32(c7, a, _mm512_loadu_si512(wp7.add(k) as *const _));
            k += 64;
        }
        let accs = [
            hsum_i32_zmm(c0), hsum_i32_zmm(c1), hsum_i32_zmm(c2), hsum_i32_zmm(c3),
            hsum_i32_zmm(c4), hsum_i32_zmm(c5), hsum_i32_zmm(c6), hsum_i32_zmm(c7),
        ];
        for rn in 0..8 {
            let idx = o + rn;
            let v = mat.scale[idx] * (x_scale * (accs[rn] as f32) + x_min * mat.row_sum_q[idx]) + mat.bias[idx];
            if v > best_v {
                best_v = v;
                best_i = idx;
            }
        }
        o += 8;
    }
    while o < n_end {
        let w = wp.add(o * stride);
        let mut c = _mm512_setzero_si512();
        let mut k = 0usize;
        while k < stride {
            c = _mm512_dpbusd_epi32(c, _mm512_loadu_si512(ap.add(k) as *const _), _mm512_loadu_si512(w.add(k) as *const _));
            k += 64;
        }
        let v = mat.scale[o] * (x_scale * (hsum_i32_zmm(c) as f32) + x_min * mat.row_sum_q[o]) + mat.bias[o];
        if v > best_v {
            best_v = v;
            best_i = o;
        }
        o += 1;
    }
    (best_i, best_v)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,avxvnni")]
unsafe fn gemv_int8_argmax_avxvnni(
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    n_start: usize,
    n_end: usize,
) -> (usize, f32) {
    use std::arch::x86_64::*;
    let stride = mat.stride;
    let ap = x_u8.as_ptr();
    let wp = mat.q.as_ptr();
    let mut best_i = n_start;
    let mut best_v = f32::NEG_INFINITY;

    let mut o = n_start;
    while o + 8 <= n_end {
        let wp0 = wp.add(o * stride);
        let wp1 = wp.add((o + 1) * stride);
        let wp2 = wp.add((o + 2) * stride);
        let wp3 = wp.add((o + 3) * stride);
        let wp4 = wp.add((o + 4) * stride);
        let wp5 = wp.add((o + 5) * stride);
        let wp6 = wp.add((o + 6) * stride);
        let wp7 = wp.add((o + 7) * stride);
        let mut c0 = _mm256_setzero_si256();
        let mut c1 = _mm256_setzero_si256();
        let mut c2 = _mm256_setzero_si256();
        let mut c3 = _mm256_setzero_si256();
        let mut c4 = _mm256_setzero_si256();
        let mut c5 = _mm256_setzero_si256();
        let mut c6 = _mm256_setzero_si256();
        let mut c7 = _mm256_setzero_si256();
        let mut k = 0usize;
        while k < stride {
            let a = _mm256_loadu_si256(ap.add(k) as *const _);
            c0 = _mm256_dpbusd_avx_epi32(c0, a, _mm256_loadu_si256(wp0.add(k) as *const _));
            c1 = _mm256_dpbusd_avx_epi32(c1, a, _mm256_loadu_si256(wp1.add(k) as *const _));
            c2 = _mm256_dpbusd_avx_epi32(c2, a, _mm256_loadu_si256(wp2.add(k) as *const _));
            c3 = _mm256_dpbusd_avx_epi32(c3, a, _mm256_loadu_si256(wp3.add(k) as *const _));
            c4 = _mm256_dpbusd_avx_epi32(c4, a, _mm256_loadu_si256(wp4.add(k) as *const _));
            c5 = _mm256_dpbusd_avx_epi32(c5, a, _mm256_loadu_si256(wp5.add(k) as *const _));
            c6 = _mm256_dpbusd_avx_epi32(c6, a, _mm256_loadu_si256(wp6.add(k) as *const _));
            c7 = _mm256_dpbusd_avx_epi32(c7, a, _mm256_loadu_si256(wp7.add(k) as *const _));
            k += 32;
        }
        let accs = [
            hsum_i32_ymm(c0), hsum_i32_ymm(c1), hsum_i32_ymm(c2), hsum_i32_ymm(c3),
            hsum_i32_ymm(c4), hsum_i32_ymm(c5), hsum_i32_ymm(c6), hsum_i32_ymm(c7),
        ];
        for rn in 0..8 {
            let idx = o + rn;
            let v = mat.scale[idx] * (x_scale * (accs[rn] as f32) + x_min * mat.row_sum_q[idx]) + mat.bias[idx];
            if v > best_v {
                best_v = v;
                best_i = idx;
            }
        }
        o += 8;
    }
    while o < n_end {
        let w = wp.add(o * stride);
        let mut c = _mm256_setzero_si256();
        let mut k = 0usize;
        while k < stride {
            c = _mm256_dpbusd_avx_epi32(c, _mm256_loadu_si256(ap.add(k) as *const _), _mm256_loadu_si256(w.add(k) as *const _));
            k += 32;
        }
        let v = mat.scale[o] * (x_scale * (hsum_i32_ymm(c) as f32) + x_min * mat.row_sum_q[o]) + mat.bias[o];
        if v > best_v {
            best_v = v;
            best_i = o;
        }
        o += 1;
    }
    (best_i, best_v)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn gemv_int8_argmax_avx2(
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    n_start: usize,
    n_end: usize,
) -> (usize, f32) {
    use std::arch::x86_64::*;
    let stride = mat.stride;
    let ap = x_u8.as_ptr();
    let wp = mat.q.as_ptr();
    let ones = _mm256_set1_epi16(1);
    let mut best_i = n_start;
    let mut best_v = f32::NEG_INFINITY;

    let mut o = n_start;
    while o + 4 <= n_end {
        let wp0 = wp.add(o * stride);
        let wp1 = wp.add((o + 1) * stride);
        let wp2 = wp.add((o + 2) * stride);
        let wp3 = wp.add((o + 3) * stride);
        let mut c0 = _mm256_setzero_si256();
        let mut c1 = _mm256_setzero_si256();
        let mut c2 = _mm256_setzero_si256();
        let mut c3 = _mm256_setzero_si256();
        let mut k = 0usize;
        while k < stride {
            let a = _mm256_loadu_si256(ap.add(k) as *const _);
            c0 = dpbusd_avx2_emul(c0, a, _mm256_loadu_si256(wp0.add(k) as *const _), ones);
            c1 = dpbusd_avx2_emul(c1, a, _mm256_loadu_si256(wp1.add(k) as *const _), ones);
            c2 = dpbusd_avx2_emul(c2, a, _mm256_loadu_si256(wp2.add(k) as *const _), ones);
            c3 = dpbusd_avx2_emul(c3, a, _mm256_loadu_si256(wp3.add(k) as *const _), ones);
            k += 32;
        }
        let accs = [hsum_i32_ymm(c0), hsum_i32_ymm(c1), hsum_i32_ymm(c2), hsum_i32_ymm(c3)];
        for rn in 0..4 {
            let idx = o + rn;
            let v = mat.scale[idx] * (x_scale * (accs[rn] as f32) + x_min * mat.row_sum_q[idx]) + mat.bias[idx];
            if v > best_v {
                best_v = v;
                best_i = idx;
            }
        }
        o += 4;
    }
    while o < n_end {
        let w = wp.add(o * stride);
        let mut c = _mm256_setzero_si256();
        let mut k = 0usize;
        while k < stride {
            c = dpbusd_avx2_emul(c, _mm256_loadu_si256(ap.add(k) as *const _), _mm256_loadu_si256(w.add(k) as *const _), ones);
            k += 32;
        }
        let v = mat.scale[o] * (x_scale * (hsum_i32_ymm(c) as f32) + x_min * mat.row_sum_q[o]) + mat.bias[o];
        if v > best_v {
            best_v = v;
            best_i = o;
        }
        o += 1;
    }
    (best_i, best_v)
}

// ============================================================================
// Portable Scalar Fallbacks
// ============================================================================

unsafe fn gemm_five_val_scalar(
    act: &QuantActivations,
    mat: &FiveValMatrix,
    out_base: *mut f32,
    m_total: usize,
    p_start: usize,
    p_end: usize,
) {
    let n_total = mat.rows;
    let k = mat.cols;
    let a_stride = act.row_stride;
    let n_blocks = k / 128;
    let panel_bytes = n_blocks * 256;

    for p_idx in p_start..p_end {
        let panel = &mat.packed[p_idx * panel_bytes..(p_idx + 1) * panel_bytes];
        for r in 0..4 {
            let o = p_idx * 4 + r;
            let lut = &mat.lut[o];
            let sc_w = mat.scale[o];
            let rsum = mat.row_sum_q[o];
            for m in 0..m_total {
                let a_row = &act.data[m * a_stride..m * a_stride + k];
                let mut acc: i32 = 0;
                for b in 0..n_blocks {
                    let p = &panel[b * 256 + r * 64..b * 256 + r * 64 + 64];
                    let a0 = &a_row[b * 128..b * 128 + 64];
                    let a1 = &a_row[b * 128 + 64..b * 128 + 128];
                    for j in 0..64 {
                        let byte = p[j];
                        acc += (a0[j] as i32) * (lut[(byte & 0x0F) as usize] as i32)
                            + (a1[j] as i32) * (lut[(byte >> 4) as usize] as i32);
                    }
                }
                *out_base.add(m * n_total + o) =
                    sc_w * (act.x_scale[m] * (acc as f32) + act.x_min[m] * rsum);
            }
        }
    }
}

unsafe fn gemm_int8_scalar(
    a_data: &[u8],
    x_min: &[f32],
    x_scale: &[f32],
    a_stride: usize,
    mat: &Int8Matrix,
    out_base: *mut f32,
    m_total: usize,
    n_start: usize,
    n_end: usize,
) {
    let n_total = mat.rows;
    let w_stride = mat.stride;
    for o in n_start..n_end {
        let w_row = &mat.q[o * w_stride..(o + 1) * w_stride];
        let sc_w = mat.scale[o];
        let rsum = mat.row_sum_q[o];
        let b_val = mat.bias[o];
        for m in 0..m_total {
            let a_row = &a_data[m * a_stride..m * a_stride + w_stride];
            let mut acc: i32 = 0;
            for k in 0..w_stride {
                acc += (a_row[k] as i32) * (w_row[k] as i32);
            }
            *out_base.add(m * n_total + o) =
                sc_w * (x_scale[m] * (acc as f32) + x_min[m] * rsum) + b_val;
        }
    }
}

// ============================================================================
// x86_64 AVX-512 VNNI Zero-Spill Panel-Packed Microkernels
// ============================================================================

#[cfg(target_arch = "x86_64")]
#[inline]
#[target_feature(enable = "avx512f")]
unsafe fn hsum_i32_zmm(v: std::arch::x86_64::__m512i) -> i32 {
    use std::arch::x86_64::*;
    let lo256 = _mm512_castsi512_si256(v);
    let hi256 = _mm512_extracti64x4_epi64::<1>(v);
    let s256 = _mm256_add_epi32(lo256, hi256);
    let lo128 = _mm256_castsi256_si128(s256);
    let hi128 = _mm256_extracti128_si256::<1>(s256);
    let s128 = _mm_add_epi32(lo128, hi128);
    let s64 = _mm_add_epi32(s128, _mm_srli_si128::<8>(s128));
    let s32 = _mm_add_epi32(s64, _mm_srli_si128::<4>(s64));
    _mm_cvtsi128_si32(s32)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,avx512vl,avx512vnni")]
unsafe fn gemm_five_val_avx512vnni(
    act: &QuantActivations,
    mat: &FiveValMatrix,
    out_base: *mut f32,
    m_total: usize,
    p_start: usize,
    p_end: usize,
) {
    use std::arch::x86_64::*;

    let n_total = mat.rows;
    let k = mat.cols;
    let a_stride = act.row_stride;
    let n_blocks = k / 128;
    let panel_bytes = n_blocks * 256;
    let mask_lo = _mm512_set1_epi8(0x0F);

    let a_ptr = act.data.as_ptr();
    let w_ptr = mat.packed.as_ptr();

    // Interleaved L1-resident unpacked panel buffer: [K/64, 4, 64] (<= 16 KB, ZERO 4KB power-of-2 L1D aliasing!)
    // At k-step `kb = kk/64`, the 4 weight vectors sit contiguously at `w_l1 + kb*256 + {0, 64, 128, 192}`.
    let mut w_l1 = [0i8; 4 * 4096];
    let wl = w_l1.as_mut_ptr();

    for p_idx in p_start..p_end {
        let o = p_idx * 4;
        let lut0 = _mm512_broadcast_i32x4(_mm_loadu_si128(mat.lut[o].as_ptr() as *const __m128i));
        let lut1 = _mm512_broadcast_i32x4(_mm_loadu_si128(mat.lut[o + 1].as_ptr() as *const __m128i));
        let lut2 = _mm512_broadcast_i32x4(_mm_loadu_si128(mat.lut[o + 2].as_ptr() as *const __m128i));
        let lut3 = _mm512_broadcast_i32x4(_mm_loadu_si128(mat.lut[o + 3].as_ptr() as *const __m128i));
        let panel_base = w_ptr.add(p_idx * panel_bytes);

        // Step 1: Unpack the 4-row panel ONCE into interleaved [K/64, 4, 64] L1D layout!
        for b in 0..n_blocks {
            let pb = panel_base.add(b * 256);
            let dst_lo = wl.add((b * 2) * 256);
            let dst_hi = wl.add((b * 2 + 1) * 256);

            let p0 = _mm512_loadu_si512(pb as *const _);
            _mm512_storeu_si512(dst_lo as *mut _, _mm512_shuffle_epi8(lut0, _mm512_and_si512(p0, mask_lo)));
            _mm512_storeu_si512(dst_hi as *mut _, _mm512_shuffle_epi8(lut0, _mm512_and_si512(_mm512_srli_epi16::<4>(p0), mask_lo)));

            let p1 = _mm512_loadu_si512(pb.add(64) as *const _);
            _mm512_storeu_si512(dst_lo.add(64) as *mut _, _mm512_shuffle_epi8(lut1, _mm512_and_si512(p1, mask_lo)));
            _mm512_storeu_si512(dst_hi.add(64) as *mut _, _mm512_shuffle_epi8(lut1, _mm512_and_si512(_mm512_srli_epi16::<4>(p1), mask_lo)));

            let p2 = _mm512_loadu_si512(pb.add(128) as *const _);
            _mm512_storeu_si512(dst_lo.add(128) as *mut _, _mm512_shuffle_epi8(lut2, _mm512_and_si512(p2, mask_lo)));
            _mm512_storeu_si512(dst_hi.add(128) as *mut _, _mm512_shuffle_epi8(lut2, _mm512_and_si512(_mm512_srli_epi16::<4>(p2), mask_lo)));

            let p3 = _mm512_loadu_si512(pb.add(192) as *const _);
            _mm512_storeu_si512(dst_lo.add(192) as *mut _, _mm512_shuffle_epi8(lut3, _mm512_and_si512(p3, mask_lo)));
            _mm512_storeu_si512(dst_hi.add(192) as *mut _, _mm512_shuffle_epi8(lut3, _mm512_and_si512(_mm512_srli_epi16::<4>(p3), mask_lo)));
        }

        // Step 2: Pure vpdpbusd MR=6 x NR=4 over contiguous interleaved L1D weight stream!
        let n_k64 = k / 64;
        let mut m = 0usize;
        while m + 6 <= m_total {
            let ap0 = a_ptr.add(m * a_stride);
            let ap1 = a_ptr.add((m + 1) * a_stride);
            let ap2 = a_ptr.add((m + 2) * a_stride);
            let ap3 = a_ptr.add((m + 3) * a_stride);
            let ap4 = a_ptr.add((m + 4) * a_stride);
            let ap5 = a_ptr.add((m + 5) * a_stride);

            let mut c00 = _mm512_setzero_si512();
            let mut c01 = _mm512_setzero_si512();
            let mut c02 = _mm512_setzero_si512();
            let mut c03 = _mm512_setzero_si512();
            let mut c10 = _mm512_setzero_si512();
            let mut c11 = _mm512_setzero_si512();
            let mut c12 = _mm512_setzero_si512();
            let mut c13 = _mm512_setzero_si512();
            let mut c20 = _mm512_setzero_si512();
            let mut c21 = _mm512_setzero_si512();
            let mut c22 = _mm512_setzero_si512();
            let mut c23 = _mm512_setzero_si512();
            let mut c30 = _mm512_setzero_si512();
            let mut c31 = _mm512_setzero_si512();
            let mut c32 = _mm512_setzero_si512();
            let mut c33 = _mm512_setzero_si512();
            let mut c40 = _mm512_setzero_si512();
            let mut c41 = _mm512_setzero_si512();
            let mut c42 = _mm512_setzero_si512();
            let mut c43 = _mm512_setzero_si512();
            let mut c50 = _mm512_setzero_si512();
            let mut c51 = _mm512_setzero_si512();
            let mut c52 = _mm512_setzero_si512();
            let mut c53 = _mm512_setzero_si512();

            for kb in 0..n_k64 {
                let kk = kb * 64;
                let wb = wl.add(kb * 256);
                let w0 = _mm512_loadu_si512(wb as *const _);
                let w1 = _mm512_loadu_si512(wb.add(64) as *const _);
                let w2 = _mm512_loadu_si512(wb.add(128) as *const _);
                let w3 = _mm512_loadu_si512(wb.add(192) as *const _);

                let a = _mm512_loadu_si512(ap0.add(kk) as *const _);
                c00 = _mm512_dpbusd_epi32(c00, a, w0);
                c01 = _mm512_dpbusd_epi32(c01, a, w1);
                c02 = _mm512_dpbusd_epi32(c02, a, w2);
                c03 = _mm512_dpbusd_epi32(c03, a, w3);

                let a = _mm512_loadu_si512(ap1.add(kk) as *const _);
                c10 = _mm512_dpbusd_epi32(c10, a, w0);
                c11 = _mm512_dpbusd_epi32(c11, a, w1);
                c12 = _mm512_dpbusd_epi32(c12, a, w2);
                c13 = _mm512_dpbusd_epi32(c13, a, w3);

                let a = _mm512_loadu_si512(ap2.add(kk) as *const _);
                c20 = _mm512_dpbusd_epi32(c20, a, w0);
                c21 = _mm512_dpbusd_epi32(c21, a, w1);
                c22 = _mm512_dpbusd_epi32(c22, a, w2);
                c23 = _mm512_dpbusd_epi32(c23, a, w3);

                let a = _mm512_loadu_si512(ap3.add(kk) as *const _);
                c30 = _mm512_dpbusd_epi32(c30, a, w0);
                c31 = _mm512_dpbusd_epi32(c31, a, w1);
                c32 = _mm512_dpbusd_epi32(c32, a, w2);
                c33 = _mm512_dpbusd_epi32(c33, a, w3);

                let a = _mm512_loadu_si512(ap4.add(kk) as *const _);
                c40 = _mm512_dpbusd_epi32(c40, a, w0);
                c41 = _mm512_dpbusd_epi32(c41, a, w1);
                c42 = _mm512_dpbusd_epi32(c42, a, w2);
                c43 = _mm512_dpbusd_epi32(c43, a, w3);

                let a = _mm512_loadu_si512(ap5.add(kk) as *const _);
                c50 = _mm512_dpbusd_epi32(c50, a, w0);
                c51 = _mm512_dpbusd_epi32(c51, a, w1);
                c52 = _mm512_dpbusd_epi32(c52, a, w2);
                c53 = _mm512_dpbusd_epi32(c53, a, w3);
            }

            let accs = [
                [hsum_i32_zmm(c00), hsum_i32_zmm(c01), hsum_i32_zmm(c02), hsum_i32_zmm(c03)],
                [hsum_i32_zmm(c10), hsum_i32_zmm(c11), hsum_i32_zmm(c12), hsum_i32_zmm(c13)],
                [hsum_i32_zmm(c20), hsum_i32_zmm(c21), hsum_i32_zmm(c22), hsum_i32_zmm(c23)],
                [hsum_i32_zmm(c30), hsum_i32_zmm(c31), hsum_i32_zmm(c32), hsum_i32_zmm(c33)],
                [hsum_i32_zmm(c40), hsum_i32_zmm(c41), hsum_i32_zmm(c42), hsum_i32_zmm(c43)],
                [hsum_i32_zmm(c50), hsum_i32_zmm(c51), hsum_i32_zmm(c52), hsum_i32_zmm(c53)],
            ];
            for rm in 0..6 {
                let xm = act.x_min[m + rm];
                let xs = act.x_scale[m + rm];
                let dst = out_base.add((m + rm) * n_total + o);
                for rn in 0..4 {
                    *dst.add(rn) = mat.scale[o + rn]
                        * (xs * (accs[rm][rn] as f32) + xm * mat.row_sum_q[o + rn]);
                }
            }
            m += 6;
        }

        while m < m_total {
            let ap = a_ptr.add(m * a_stride);
            let mut c0 = _mm512_setzero_si512();
            let mut c1 = _mm512_setzero_si512();
            let mut c2 = _mm512_setzero_si512();
            let mut c3 = _mm512_setzero_si512();
            for kb in 0..n_k64 {
                let wb = wl.add(kb * 256);
                let a = _mm512_loadu_si512(ap.add(kb * 64) as *const _);
                c0 = _mm512_dpbusd_epi32(c0, a, _mm512_loadu_si512(wb as *const _));
                c1 = _mm512_dpbusd_epi32(c1, a, _mm512_loadu_si512(wb.add(64) as *const _));
                c2 = _mm512_dpbusd_epi32(c2, a, _mm512_loadu_si512(wb.add(128) as *const _));
                c3 = _mm512_dpbusd_epi32(c3, a, _mm512_loadu_si512(wb.add(192) as *const _));
            }
            let xm = act.x_min[m];
            let xs = act.x_scale[m];
            let dst = out_base.add(m * n_total + o);
            let accs = [hsum_i32_zmm(c0), hsum_i32_zmm(c1), hsum_i32_zmm(c2), hsum_i32_zmm(c3)];
            for rn in 0..4 {
                *dst.add(rn) = mat.scale[o + rn] * (xs * (accs[rn] as f32) + xm * mat.row_sum_q[o + rn]);
            }
            m += 1;
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,avx512vl,avx512vnni")]
unsafe fn gemm_int8_avx512vnni(
    a_data: &[u8],
    x_min: &[f32],
    x_scale: &[f32],
    a_stride: usize,
    mat: &Int8Matrix,
    out_base: *mut f32,
    m_total: usize,
    n_start: usize,
    n_end: usize,
) {
    use std::arch::x86_64::*;

    let n_total = mat.rows;
    let w_stride = mat.stride;
    let a_ptr = a_data.as_ptr();
    let w_ptr = mat.q.as_ptr();

    let mut o = n_start;
    while o + 4 <= n_end {
        let wp0 = w_ptr.add(o * w_stride);
        let wp1 = w_ptr.add((o + 1) * w_stride);
        let wp2 = w_ptr.add((o + 2) * w_stride);
        let wp3 = w_ptr.add((o + 3) * w_stride);

        let mut m = 0usize;
        while m + 4 <= m_total {
            let ap0 = a_ptr.add(m * a_stride);
            let ap1 = a_ptr.add((m + 1) * a_stride);
            let ap2 = a_ptr.add((m + 2) * a_stride);
            let ap3 = a_ptr.add((m + 3) * a_stride);

            let mut c00 = _mm512_setzero_si512();
            let mut c01 = _mm512_setzero_si512();
            let mut c02 = _mm512_setzero_si512();
            let mut c03 = _mm512_setzero_si512();
            let mut c10 = _mm512_setzero_si512();
            let mut c11 = _mm512_setzero_si512();
            let mut c12 = _mm512_setzero_si512();
            let mut c13 = _mm512_setzero_si512();
            let mut c20 = _mm512_setzero_si512();
            let mut c21 = _mm512_setzero_si512();
            let mut c22 = _mm512_setzero_si512();
            let mut c23 = _mm512_setzero_si512();
            let mut c30 = _mm512_setzero_si512();
            let mut c31 = _mm512_setzero_si512();
            let mut c32 = _mm512_setzero_si512();
            let mut c33 = _mm512_setzero_si512();

            let mut k = 0usize;
            while k < w_stride {
                let a0 = _mm512_loadu_si512(ap0.add(k) as *const _);
                let a1 = _mm512_loadu_si512(ap1.add(k) as *const _);
                let a2 = _mm512_loadu_si512(ap2.add(k) as *const _);
                let a3 = _mm512_loadu_si512(ap3.add(k) as *const _);
                let w0 = _mm512_loadu_si512(wp0.add(k) as *const _);
                let w1 = _mm512_loadu_si512(wp1.add(k) as *const _);
                let w2 = _mm512_loadu_si512(wp2.add(k) as *const _);
                let w3 = _mm512_loadu_si512(wp3.add(k) as *const _);
                c00 = _mm512_dpbusd_epi32(c00, a0, w0);
                c01 = _mm512_dpbusd_epi32(c01, a0, w1);
                c02 = _mm512_dpbusd_epi32(c02, a0, w2);
                c03 = _mm512_dpbusd_epi32(c03, a0, w3);
                c10 = _mm512_dpbusd_epi32(c10, a1, w0);
                c11 = _mm512_dpbusd_epi32(c11, a1, w1);
                c12 = _mm512_dpbusd_epi32(c12, a1, w2);
                c13 = _mm512_dpbusd_epi32(c13, a1, w3);
                c20 = _mm512_dpbusd_epi32(c20, a2, w0);
                c21 = _mm512_dpbusd_epi32(c21, a2, w1);
                c22 = _mm512_dpbusd_epi32(c22, a2, w2);
                c23 = _mm512_dpbusd_epi32(c23, a2, w3);
                c30 = _mm512_dpbusd_epi32(c30, a3, w0);
                c31 = _mm512_dpbusd_epi32(c31, a3, w1);
                c32 = _mm512_dpbusd_epi32(c32, a3, w2);
                c33 = _mm512_dpbusd_epi32(c33, a3, w3);
                k += 64;
            }
            let accs = [
                [hsum_i32_zmm(c00), hsum_i32_zmm(c01), hsum_i32_zmm(c02), hsum_i32_zmm(c03)],
                [hsum_i32_zmm(c10), hsum_i32_zmm(c11), hsum_i32_zmm(c12), hsum_i32_zmm(c13)],
                [hsum_i32_zmm(c20), hsum_i32_zmm(c21), hsum_i32_zmm(c22), hsum_i32_zmm(c23)],
                [hsum_i32_zmm(c30), hsum_i32_zmm(c31), hsum_i32_zmm(c32), hsum_i32_zmm(c33)],
            ];
            for rm in 0..4 {
                let xm = x_min[m + rm];
                let xs = x_scale[m + rm];
                let dst = out_base.add((m + rm) * n_total + o);
                for rn in 0..4 {
                    *dst.add(rn) = mat.scale[o + rn]
                        * (xs * (accs[rm][rn] as f32) + xm * mat.row_sum_q[o + rn])
                        + mat.bias[o + rn];
                }
            }
            m += 4;
        }

        while m < m_total {
            let ap = a_ptr.add(m * a_stride);
            let mut c0 = _mm512_setzero_si512();
            let mut c1 = _mm512_setzero_si512();
            let mut c2 = _mm512_setzero_si512();
            let mut c3 = _mm512_setzero_si512();
            let mut k = 0usize;
            while k < w_stride {
                let a = _mm512_loadu_si512(ap.add(k) as *const _);
                c0 = _mm512_dpbusd_epi32(c0, a, _mm512_loadu_si512(wp0.add(k) as *const _));
                c1 = _mm512_dpbusd_epi32(c1, a, _mm512_loadu_si512(wp1.add(k) as *const _));
                c2 = _mm512_dpbusd_epi32(c2, a, _mm512_loadu_si512(wp2.add(k) as *const _));
                c3 = _mm512_dpbusd_epi32(c3, a, _mm512_loadu_si512(wp3.add(k) as *const _));
                k += 64;
            }
            let xm = x_min[m];
            let xs = x_scale[m];
            let dst = out_base.add(m * n_total + o);
            let accs = [hsum_i32_zmm(c0), hsum_i32_zmm(c1), hsum_i32_zmm(c2), hsum_i32_zmm(c3)];
            for rn in 0..4 {
                *dst.add(rn) = mat.scale[o + rn]
                    * (xs * (accs[rn] as f32) + xm * mat.row_sum_q[o + rn])
                    + mat.bias[o + rn];
            }
            m += 1;
        }
        o += 4;
    }

    while o < n_end {
        let wp = w_ptr.add(o * w_stride);
        for m in 0..m_total {
            let ap = a_ptr.add(m * a_stride);
            let mut c = _mm512_setzero_si512();
            let mut k = 0usize;
            while k < w_stride {
                c = _mm512_dpbusd_epi32(
                    c,
                    _mm512_loadu_si512(ap.add(k) as *const _),
                    _mm512_loadu_si512(wp.add(k) as *const _),
                );
                k += 64;
            }
            *out_base.add(m * n_total + o) =
                mat.scale[o] * (x_scale[m] * (hsum_i32_zmm(c) as f32) + x_min[m] * mat.row_sum_q[o]) + mat.bias[o];
        }
        o += 1;
    }
}

// ============================================================================
// x86_64 AVX-VNNI Zero-Spill Microkernels (Intel Core Ultra / 12th-14th Gen!)
// ============================================================================

#[cfg(target_arch = "x86_64")]
#[inline]
#[target_feature(enable = "avx2")]
unsafe fn hsum_i32_ymm(v: std::arch::x86_64::__m256i) -> i32 {
    use std::arch::x86_64::*;
    let lo128 = _mm256_castsi256_si128(v);
    let hi128 = _mm256_extracti128_si256::<1>(v);
    let s128 = _mm_add_epi32(lo128, hi128);
    let s64 = _mm_add_epi32(s128, _mm_srli_si128::<8>(s128));
    let s32 = _mm_add_epi32(s64, _mm_srli_si128::<4>(s64));
    _mm_cvtsi128_si32(s32)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,avxvnni")]
unsafe fn gemm_five_val_avxvnni(
    act: &QuantActivations,
    mat: &FiveValMatrix,
    out_base: *mut f32,
    m_total: usize,
    p_start: usize,
    p_end: usize,
) {
    use std::arch::x86_64::*;

    let n_total = mat.rows;
    let k = mat.cols;
    let a_stride = act.row_stride;
    let n_blocks = k / 128;
    let panel_bytes = n_blocks * 256;
    let mask_lo = _mm256_set1_epi8(0x0F);

    let a_ptr = act.data.as_ptr();
    let w_ptr = mat.packed.as_ptr();

    // Interleaved [K/32, 4, 32] L1D unpacked panel (<= 16 KB, ZERO 4KB L1D cache-set aliasing!).
    let mut w_l1 = [0i8; 4 * 4096];
    let wl = w_l1.as_mut_ptr();

    for p_idx in p_start..p_end {
        let o = p_idx * 4;
        let panel_base = w_ptr.add(p_idx * panel_bytes);

        // Step 1: Unpack all 4 rows of the panel ONCE into interleaved [K/32, 4, 32] L1D layout!
        for r in 0..4usize {
            let lut = _mm256_broadcastsi128_si256(_mm_loadu_si128(mat.lut[o + r].as_ptr() as *const __m128i));
            for b in 0..n_blocks {
                let pb = panel_base.add(b * 256 + r * 64);
                let p_a = _mm256_loadu_si256(pb as *const _);
                let p_b = _mm256_loadu_si256(pb.add(32) as *const _);
                let base_k32 = b * 4;
                _mm256_storeu_si256(wl.add(base_k32 * 128 + r * 32) as *mut _, _mm256_shuffle_epi8(lut, _mm256_and_si256(p_a, mask_lo)));
                _mm256_storeu_si256(wl.add((base_k32 + 1) * 128 + r * 32) as *mut _, _mm256_shuffle_epi8(lut, _mm256_and_si256(p_b, mask_lo)));
                _mm256_storeu_si256(wl.add((base_k32 + 2) * 128 + r * 32) as *mut _, _mm256_shuffle_epi8(lut, _mm256_and_si256(_mm256_srli_epi16::<4>(p_a), mask_lo)));
                _mm256_storeu_si256(wl.add((base_k32 + 3) * 128 + r * 32) as *mut _, _mm256_shuffle_epi8(lut, _mm256_and_si256(_mm256_srli_epi16::<4>(p_b), mask_lo)));
            }
        }

        // Step 2: Pure vpdpbusd MR=3 x NR=4 microkernel over contiguous interleaved L1D stream!
        let n_k32 = k / 32;
        let mut m = 0usize;
        while m + 3 <= m_total {
            let ap0 = a_ptr.add(m * a_stride);
            let ap1 = a_ptr.add((m + 1) * a_stride);
            let ap2 = a_ptr.add((m + 2) * a_stride);

            let mut c00 = _mm256_setzero_si256();
            let mut c01 = _mm256_setzero_si256();
            let mut c02 = _mm256_setzero_si256();
            let mut c03 = _mm256_setzero_si256();
            let mut c10 = _mm256_setzero_si256();
            let mut c11 = _mm256_setzero_si256();
            let mut c12 = _mm256_setzero_si256();
            let mut c13 = _mm256_setzero_si256();
            let mut c20 = _mm256_setzero_si256();
            let mut c21 = _mm256_setzero_si256();
            let mut c22 = _mm256_setzero_si256();
            let mut c23 = _mm256_setzero_si256();

            for kb in 0..n_k32 {
                let kk = kb * 32;
                let wb = wl.add(kb * 128);
                let a0 = _mm256_loadu_si256(ap0.add(kk) as *const _);
                let a1 = _mm256_loadu_si256(ap1.add(kk) as *const _);
                let a2 = _mm256_loadu_si256(ap2.add(kk) as *const _);

                let w = _mm256_loadu_si256(wb as *const _);
                c00 = _mm256_dpbusd_avx_epi32(c00, a0, w);
                c10 = _mm256_dpbusd_avx_epi32(c10, a1, w);
                c20 = _mm256_dpbusd_avx_epi32(c20, a2, w);

                let w = _mm256_loadu_si256(wb.add(32) as *const _);
                c01 = _mm256_dpbusd_avx_epi32(c01, a0, w);
                c11 = _mm256_dpbusd_avx_epi32(c11, a1, w);
                c21 = _mm256_dpbusd_avx_epi32(c21, a2, w);

                let w = _mm256_loadu_si256(wb.add(64) as *const _);
                c02 = _mm256_dpbusd_avx_epi32(c02, a0, w);
                c12 = _mm256_dpbusd_avx_epi32(c12, a1, w);
                c22 = _mm256_dpbusd_avx_epi32(c22, a2, w);

                let w = _mm256_loadu_si256(wb.add(96) as *const _);
                c03 = _mm256_dpbusd_avx_epi32(c03, a0, w);
                c13 = _mm256_dpbusd_avx_epi32(c13, a1, w);
                c23 = _mm256_dpbusd_avx_epi32(c23, a2, w);
            }

            let accs = [
                [hsum_i32_ymm(c00), hsum_i32_ymm(c01), hsum_i32_ymm(c02), hsum_i32_ymm(c03)],
                [hsum_i32_ymm(c10), hsum_i32_ymm(c11), hsum_i32_ymm(c12), hsum_i32_ymm(c13)],
                [hsum_i32_ymm(c20), hsum_i32_ymm(c21), hsum_i32_ymm(c22), hsum_i32_ymm(c23)],
            ];
            for rm in 0..3 {
                let xm = act.x_min[m + rm];
                let xs = act.x_scale[m + rm];
                let dst = out_base.add((m + rm) * n_total + o);
                for rn in 0..4 {
                    *dst.add(rn) = mat.scale[o + rn]
                        * (xs * (accs[rm][rn] as f32) + xm * mat.row_sum_q[o + rn]);
                }
            }
            m += 3;
        }

        while m < m_total {
            let ap = a_ptr.add(m * a_stride);
            let mut c0 = _mm256_setzero_si256();
            let mut c1 = _mm256_setzero_si256();
            let mut c2 = _mm256_setzero_si256();
            let mut c3 = _mm256_setzero_si256();
            for kb in 0..n_k32 {
                let wb = wl.add(kb * 128);
                let a = _mm256_loadu_si256(ap.add(kb * 32) as *const _);
                c0 = _mm256_dpbusd_avx_epi32(c0, a, _mm256_loadu_si256(wb as *const _));
                c1 = _mm256_dpbusd_avx_epi32(c1, a, _mm256_loadu_si256(wb.add(32) as *const _));
                c2 = _mm256_dpbusd_avx_epi32(c2, a, _mm256_loadu_si256(wb.add(64) as *const _));
                c3 = _mm256_dpbusd_avx_epi32(c3, a, _mm256_loadu_si256(wb.add(96) as *const _));
            }
            let xm = act.x_min[m];
            let xs = act.x_scale[m];
            let dst = out_base.add(m * n_total + o);
            let accs = [hsum_i32_ymm(c0), hsum_i32_ymm(c1), hsum_i32_ymm(c2), hsum_i32_ymm(c3)];
            for rn in 0..4 {
                *dst.add(rn) = mat.scale[o + rn] * (xs * (accs[rn] as f32) + xm * mat.row_sum_q[o + rn]);
            }
            m += 1;
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,avxvnni")]
unsafe fn gemm_int8_avxvnni(
    a_data: &[u8],
    x_min: &[f32],
    x_scale: &[f32],
    a_stride: usize,
    mat: &Int8Matrix,
    out_base: *mut f32,
    m_total: usize,
    n_start: usize,
    n_end: usize,
) {
    use std::arch::x86_64::*;

    let n_total = mat.rows;
    let w_stride = mat.stride;
    let a_ptr = a_data.as_ptr();
    let w_ptr = mat.q.as_ptr();

    let mut o = n_start;
    while o + 4 <= n_end {
        let wp0 = w_ptr.add(o * w_stride);
        let wp1 = w_ptr.add((o + 1) * w_stride);
        let wp2 = w_ptr.add((o + 2) * w_stride);
        let wp3 = w_ptr.add((o + 3) * w_stride);

        let mut m = 0usize;
        while m + 3 <= m_total {
            let ap0 = a_ptr.add(m * a_stride);
            let ap1 = a_ptr.add((m + 1) * a_stride);
            let ap2 = a_ptr.add((m + 2) * a_stride);
            let mut c00 = _mm256_setzero_si256();
            let mut c01 = _mm256_setzero_si256();
            let mut c02 = _mm256_setzero_si256();
            let mut c03 = _mm256_setzero_si256();
            let mut c10 = _mm256_setzero_si256();
            let mut c11 = _mm256_setzero_si256();
            let mut c12 = _mm256_setzero_si256();
            let mut c13 = _mm256_setzero_si256();
            let mut c20 = _mm256_setzero_si256();
            let mut c21 = _mm256_setzero_si256();
            let mut c22 = _mm256_setzero_si256();
            let mut c23 = _mm256_setzero_si256();
            let mut k = 0usize;
            while k < w_stride {
                let a0 = _mm256_loadu_si256(ap0.add(k) as *const _);
                let a1 = _mm256_loadu_si256(ap1.add(k) as *const _);
                let a2 = _mm256_loadu_si256(ap2.add(k) as *const _);

                let w = _mm256_loadu_si256(wp0.add(k) as *const _);
                c00 = _mm256_dpbusd_avx_epi32(c00, a0, w);
                c10 = _mm256_dpbusd_avx_epi32(c10, a1, w);
                c20 = _mm256_dpbusd_avx_epi32(c20, a2, w);

                let w = _mm256_loadu_si256(wp1.add(k) as *const _);
                c01 = _mm256_dpbusd_avx_epi32(c01, a0, w);
                c11 = _mm256_dpbusd_avx_epi32(c11, a1, w);
                c21 = _mm256_dpbusd_avx_epi32(c21, a2, w);

                let w = _mm256_loadu_si256(wp2.add(k) as *const _);
                c02 = _mm256_dpbusd_avx_epi32(c02, a0, w);
                c12 = _mm256_dpbusd_avx_epi32(c12, a1, w);
                c22 = _mm256_dpbusd_avx_epi32(c22, a2, w);

                let w = _mm256_loadu_si256(wp3.add(k) as *const _);
                c03 = _mm256_dpbusd_avx_epi32(c03, a0, w);
                c13 = _mm256_dpbusd_avx_epi32(c13, a1, w);
                c23 = _mm256_dpbusd_avx_epi32(c23, a2, w);
                k += 32;
            }
            let accs = [
                [hsum_i32_ymm(c00), hsum_i32_ymm(c01), hsum_i32_ymm(c02), hsum_i32_ymm(c03)],
                [hsum_i32_ymm(c10), hsum_i32_ymm(c11), hsum_i32_ymm(c12), hsum_i32_ymm(c13)],
                [hsum_i32_ymm(c20), hsum_i32_ymm(c21), hsum_i32_ymm(c22), hsum_i32_ymm(c23)],
            ];
            for rm in 0..3 {
                let xm = x_min[m + rm];
                let xs = x_scale[m + rm];
                let dst = out_base.add((m + rm) * n_total + o);
                for rn in 0..4 {
                    *dst.add(rn) = mat.scale[o + rn]
                        * (xs * (accs[rm][rn] as f32) + xm * mat.row_sum_q[o + rn])
                        + mat.bias[o + rn];
                }
            }
            m += 3;
        }

        while m < m_total {
            let ap = a_ptr.add(m * a_stride);
            let mut c0 = _mm256_setzero_si256();
            let mut c1 = _mm256_setzero_si256();
            let mut c2 = _mm256_setzero_si256();
            let mut c3 = _mm256_setzero_si256();
            let mut k = 0usize;
            while k < w_stride {
                let a = _mm256_loadu_si256(ap.add(k) as *const _);
                c0 = _mm256_dpbusd_avx_epi32(c0, a, _mm256_loadu_si256(wp0.add(k) as *const _));
                c1 = _mm256_dpbusd_avx_epi32(c1, a, _mm256_loadu_si256(wp1.add(k) as *const _));
                c2 = _mm256_dpbusd_avx_epi32(c2, a, _mm256_loadu_si256(wp2.add(k) as *const _));
                c3 = _mm256_dpbusd_avx_epi32(c3, a, _mm256_loadu_si256(wp3.add(k) as *const _));
                k += 32;
            }
            let xm = x_min[m];
            let xs = x_scale[m];
            let dst = out_base.add(m * n_total + o);
            let accs = [hsum_i32_ymm(c0), hsum_i32_ymm(c1), hsum_i32_ymm(c2), hsum_i32_ymm(c3)];
            for rn in 0..4 {
                *dst.add(rn) = mat.scale[o + rn]
                    * (xs * (accs[rn] as f32) + xm * mat.row_sum_q[o + rn])
                    + mat.bias[o + rn];
            }
            m += 1;
        }
        o += 4;
    }

    while o < n_end {
        let wp = w_ptr.add(o * w_stride);
        for m in 0..m_total {
            let ap = a_ptr.add(m * a_stride);
            let mut c = _mm256_setzero_si256();
            let mut k = 0usize;
            while k < w_stride {
                c = _mm256_dpbusd_avx_epi32(
                    c,
                    _mm256_loadu_si256(ap.add(k) as *const _),
                    _mm256_loadu_si256(wp.add(k) as *const _),
                );
                k += 32;
            }
            *out_base.add(m * n_total + o) =
                mat.scale[o] * (x_scale[m] * (hsum_i32_ymm(c) as f32) + x_min[m] * mat.row_sum_q[o]) + mat.bias[o];
        }
        o += 1;
    }
}

// ============================================================================
// AArch64 NEON Microkernels (Linux ARM64 & Windows ARM64)
// ============================================================================

#[cfg(target_arch = "aarch64")]
#[inline]
unsafe fn dot16_u8_i8_neon(
    acc: std::arch::aarch64::int32x4_t,
    a: std::arch::aarch64::uint8x16_t,
    w: std::arch::aarch64::int8x16_t,
) -> std::arch::aarch64::int32x4_t {
    use std::arch::aarch64::*;
    let a_lo = vreinterpretq_s16_u16(vmovl_u8(vget_low_u8(a)));
    let a_hi = vreinterpretq_s16_u16(vmovl_u8(vget_high_u8(a)));
    let w_lo = vmovl_s8(vget_low_s8(w));
    let w_hi = vmovl_s8(vget_high_s8(w));
    let acc = vmlal_s16(acc, vget_low_s16(a_lo), vget_low_s16(w_lo));
    let acc = vmlal_s16(acc, vget_high_s16(a_lo), vget_high_s16(w_lo));
    let acc = vmlal_s16(acc, vget_low_s16(a_hi), vget_low_s16(w_hi));
    vmlal_s16(acc, vget_high_s16(a_hi), vget_high_s16(w_hi))
}

#[cfg(target_arch = "aarch64")]
unsafe fn dot_u8_i8_neon(a: *const u8, b: *const i8, stride: usize) -> i32 {
    use std::arch::aarch64::*;
    let mut c = vdupq_n_s32(0);
    let mut k = 0usize;
    while k < stride {
        c = dot16_u8_i8_neon(c, vld1q_u8(a.add(k)), vld1q_s8(b.add(k)));
        k += 16;
    }
    vaddvq_s32(c)
}

#[cfg(target_arch = "aarch64")]
unsafe fn gemv_int8_range_neon(
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    n_start: usize,
    n_end: usize,
    dst: &mut [f32],
) {
    let stride = mat.stride;
    let ap = x_u8.as_ptr();
    let wp = mat.q.as_ptr();
    for o in n_start..n_end {
        let acc = dot_u8_i8_neon(ap, wp.add(o * stride), stride);
        dst[o - n_start] = mat.scale[o] * (x_scale * (acc as f32) + x_min * mat.row_sum_q[o]) + mat.bias[o];
    }
}

#[cfg(target_arch = "aarch64")]
unsafe fn gemv_int8_argmax_neon(
    x_u8: &[u8],
    x_min: f32,
    x_scale: f32,
    mat: &Int8Matrix,
    n_start: usize,
    n_end: usize,
) -> (usize, f32) {
    use std::arch::aarch64::*;
    let stride = mat.stride;
    let ap = x_u8.as_ptr();
    let wp = mat.q.as_ptr();
    let mut best_i = n_start;
    let mut best_v = f32::NEG_INFINITY;
    let mut o = n_start;
    while o + 4 <= n_end {
        let wp0 = wp.add(o * stride);
        let wp1 = wp.add((o + 1) * stride);
        let wp2 = wp.add((o + 2) * stride);
        let wp3 = wp.add((o + 3) * stride);
        let mut c0 = vdupq_n_s32(0);
        let mut c1 = vdupq_n_s32(0);
        let mut c2 = vdupq_n_s32(0);
        let mut c3 = vdupq_n_s32(0);
        let mut k = 0usize;
        while k < stride {
            let a = vld1q_u8(ap.add(k));
            c0 = dot16_u8_i8_neon(c0, a, vld1q_s8(wp0.add(k)));
            c1 = dot16_u8_i8_neon(c1, a, vld1q_s8(wp1.add(k)));
            c2 = dot16_u8_i8_neon(c2, a, vld1q_s8(wp2.add(k)));
            c3 = dot16_u8_i8_neon(c3, a, vld1q_s8(wp3.add(k)));
            k += 16;
        }
        let accs = [vaddvq_s32(c0), vaddvq_s32(c1), vaddvq_s32(c2), vaddvq_s32(c3)];
        for rn in 0..4 {
            let idx = o + rn;
            let v = mat.scale[idx] * (x_scale * (accs[rn] as f32) + x_min * mat.row_sum_q[idx]) + mat.bias[idx];
            if v > best_v {
                best_v = v;
                best_i = idx;
            }
        }
        o += 4;
    }
    while o < n_end {
        let acc = dot_u8_i8_neon(ap, wp.add(o * stride), stride);
        let v = mat.scale[o] * (x_scale * (acc as f32) + x_min * mat.row_sum_q[o]) + mat.bias[o];
        if v > best_v {
            best_v = v;
            best_i = o;
        }
        o += 1;
    }
    (best_i, best_v)
}

#[cfg(target_arch = "aarch64")]
unsafe fn gemm_five_val_neon(
    act: &QuantActivations,
    mat: &FiveValMatrix,
    out_base: *mut f32,
    m_total: usize,
    p_start: usize,
    p_end: usize,
) {
    use std::arch::aarch64::*;
    let n_total = mat.rows;
    let k = mat.cols;
    let a_stride = act.row_stride;
    let n_blocks = k / 128;
    let panel_bytes = n_blocks * 256;
    let mask_lo = vdupq_n_u8(0x0F);
    let a_ptr = act.data.as_ptr();
    let w_ptr = mat.packed.as_ptr();

    let mut w_l1 = [0i8; 4 * 4096];
    let wl = w_l1.as_mut_ptr();

    for p_idx in p_start..p_end {
        let o = p_idx * 4;
        let panel_base = w_ptr.add(p_idx * panel_bytes);
        // Unpack 4 rows into interleaved [K/16, 4, 16] L1 buffer using vqtbl1q_s8
        for r in 0..4usize {
            let lut = vld1q_s8(mat.lut[o + r].as_ptr());
            for b in 0..n_blocks {
                let pb = panel_base.add(b * 256 + r * 64);
                let base_k16 = b * 8;
                for q in 0..4usize {
                    let p = vld1q_u8(pb.add(q * 16));
                    let lo = vqtbl1q_s8(lut, vandq_u8(p, mask_lo));
                    let hi = vqtbl1q_s8(lut, vshrq_n_u8::<4>(p));
                    vst1q_s8(wl.add((base_k16 + q) * 64 + r * 16), lo);
                    vst1q_s8(wl.add((base_k16 + 4 + q) * 64 + r * 16), hi);
                }
            }
        }

        let n_k16 = k / 16;
        let mut m = 0usize;
        while m + 4 <= m_total {
            let ap0 = a_ptr.add(m * a_stride);
            let ap1 = a_ptr.add((m + 1) * a_stride);
            let ap2 = a_ptr.add((m + 2) * a_stride);
            let ap3 = a_ptr.add((m + 3) * a_stride);
            let mut c00 = vdupq_n_s32(0);
            let mut c01 = vdupq_n_s32(0);
            let mut c02 = vdupq_n_s32(0);
            let mut c03 = vdupq_n_s32(0);
            let mut c10 = vdupq_n_s32(0);
            let mut c11 = vdupq_n_s32(0);
            let mut c12 = vdupq_n_s32(0);
            let mut c13 = vdupq_n_s32(0);
            let mut c20 = vdupq_n_s32(0);
            let mut c21 = vdupq_n_s32(0);
            let mut c22 = vdupq_n_s32(0);
            let mut c23 = vdupq_n_s32(0);
            let mut c30 = vdupq_n_s32(0);
            let mut c31 = vdupq_n_s32(0);
            let mut c32 = vdupq_n_s32(0);
            let mut c33 = vdupq_n_s32(0);

            for kb in 0..n_k16 {
                let kk = kb * 16;
                let wb = wl.add(kb * 64);
                let w0 = vld1q_s8(wb);
                let w1 = vld1q_s8(wb.add(16));
                let w2 = vld1q_s8(wb.add(32));
                let w3 = vld1q_s8(wb.add(48));

                let a0 = vld1q_u8(ap0.add(kk));
                c00 = dot16_u8_i8_neon(c00, a0, w0);
                c01 = dot16_u8_i8_neon(c01, a0, w1);
                c02 = dot16_u8_i8_neon(c02, a0, w2);
                c03 = dot16_u8_i8_neon(c03, a0, w3);

                let a1 = vld1q_u8(ap1.add(kk));
                c10 = dot16_u8_i8_neon(c10, a1, w0);
                c11 = dot16_u8_i8_neon(c11, a1, w1);
                c12 = dot16_u8_i8_neon(c12, a1, w2);
                c13 = dot16_u8_i8_neon(c13, a1, w3);

                let a2 = vld1q_u8(ap2.add(kk));
                c20 = dot16_u8_i8_neon(c20, a2, w0);
                c21 = dot16_u8_i8_neon(c21, a2, w1);
                c22 = dot16_u8_i8_neon(c22, a2, w2);
                c23 = dot16_u8_i8_neon(c23, a2, w3);

                let a3 = vld1q_u8(ap3.add(kk));
                c30 = dot16_u8_i8_neon(c30, a3, w0);
                c31 = dot16_u8_i8_neon(c31, a3, w1);
                c32 = dot16_u8_i8_neon(c32, a3, w2);
                c33 = dot16_u8_i8_neon(c33, a3, w3);
            }

            let accs = [
                [vaddvq_s32(c00), vaddvq_s32(c01), vaddvq_s32(c02), vaddvq_s32(c03)],
                [vaddvq_s32(c10), vaddvq_s32(c11), vaddvq_s32(c12), vaddvq_s32(c13)],
                [vaddvq_s32(c20), vaddvq_s32(c21), vaddvq_s32(c22), vaddvq_s32(c23)],
                [vaddvq_s32(c30), vaddvq_s32(c31), vaddvq_s32(c32), vaddvq_s32(c33)],
            ];
            for rm in 0..4 {
                let xm = act.x_min[m + rm];
                let xs = act.x_scale[m + rm];
                let dst = out_base.add((m + rm) * n_total + o);
                for rn in 0..4 {
                    *dst.add(rn) = mat.scale[o + rn] * (xs * (accs[rm][rn] as f32) + xm * mat.row_sum_q[o + rn]);
                }
            }
            m += 4;
        }

        while m < m_total {
            let ap = a_ptr.add(m * a_stride);
            let mut c0 = vdupq_n_s32(0);
            let mut c1 = vdupq_n_s32(0);
            let mut c2 = vdupq_n_s32(0);
            let mut c3 = vdupq_n_s32(0);
            for kb in 0..n_k16 {
                let wb = wl.add(kb * 64);
                let a = vld1q_u8(ap.add(kb * 16));
                c0 = dot16_u8_i8_neon(c0, a, vld1q_s8(wb));
                c1 = dot16_u8_i8_neon(c1, a, vld1q_s8(wb.add(16)));
                c2 = dot16_u8_i8_neon(c2, a, vld1q_s8(wb.add(32)));
                c3 = dot16_u8_i8_neon(c3, a, vld1q_s8(wb.add(48)));
            }
            let xm = act.x_min[m];
            let xs = act.x_scale[m];
            let dst = out_base.add(m * n_total + o);
            let accs = [vaddvq_s32(c0), vaddvq_s32(c1), vaddvq_s32(c2), vaddvq_s32(c3)];
            for rn in 0..4 {
                *dst.add(rn) = mat.scale[o + rn] * (xs * (accs[rn] as f32) + xm * mat.row_sum_q[o + rn]);
            }
            m += 1;
        }
    }
}

#[cfg(target_arch = "aarch64")]
unsafe fn gemm_int8_neon(
    a_data: &[u8],
    x_min: &[f32],
    x_scale: &[f32],
    a_stride: usize,
    mat: &Int8Matrix,
    out_base: *mut f32,
    m_total: usize,
    n_start: usize,
    n_end: usize,
) {
    use std::arch::aarch64::*;
    let n_total = mat.rows;
    let w_stride = mat.stride;
    let a_ptr = a_data.as_ptr();
    let w_ptr = mat.q.as_ptr();

    let mut o = n_start;
    while o + 4 <= n_end {
        let wp0 = w_ptr.add(o * w_stride);
        let wp1 = w_ptr.add((o + 1) * w_stride);
        let wp2 = w_ptr.add((o + 2) * w_stride);
        let wp3 = w_ptr.add((o + 3) * w_stride);
        for m in 0..m_total {
            let ap = a_ptr.add(m * a_stride);
            let mut c0 = vdupq_n_s32(0);
            let mut c1 = vdupq_n_s32(0);
            let mut c2 = vdupq_n_s32(0);
            let mut c3 = vdupq_n_s32(0);
            let mut k = 0usize;
            while k < w_stride {
                let a = vld1q_u8(ap.add(k));
                c0 = dot16_u8_i8_neon(c0, a, vld1q_s8(wp0.add(k)));
                c1 = dot16_u8_i8_neon(c1, a, vld1q_s8(wp1.add(k)));
                c2 = dot16_u8_i8_neon(c2, a, vld1q_s8(wp2.add(k)));
                c3 = dot16_u8_i8_neon(c3, a, vld1q_s8(wp3.add(k)));
                k += 16;
            }
            let xm = x_min[m];
            let xs = x_scale[m];
            let dst = out_base.add(m * n_total + o);
            let accs = [vaddvq_s32(c0), vaddvq_s32(c1), vaddvq_s32(c2), vaddvq_s32(c3)];
            for rn in 0..4 {
                *dst.add(rn) = mat.scale[o + rn] * (xs * (accs[rn] as f32) + xm * mat.row_sum_q[o + rn]) + mat.bias[o + rn];
            }
        }
        o += 4;
    }
    while o < n_end {
        let wp = w_ptr.add(o * w_stride);
        for m in 0..m_total {
            let acc = dot_u8_i8_neon(a_ptr.add(m * a_stride), wp, w_stride);
            *out_base.add(m * n_total + o) = mat.scale[o] * (x_scale[m] * (acc as f32) + x_min[m] * mat.row_sum_q[o]) + mat.bias[o];
        }
        o += 1;
    }
}

// ============================================================================
// x86_64 Plain AVX2 Microkernels
// ============================================================================

#[cfg(target_arch = "x86_64")]
#[inline]
#[target_feature(enable = "avx2")]
unsafe fn dpbusd_avx2_emul(
    acc: std::arch::x86_64::__m256i,
    a: std::arch::x86_64::__m256i,
    b: std::arch::x86_64::__m256i,
    ones: std::arch::x86_64::__m256i,
) -> std::arch::x86_64::__m256i {
    use std::arch::x86_64::*;
    let p16 = _mm256_maddubs_epi16(a, b);
    let p32 = _mm256_madd_epi16(p16, ones);
    _mm256_add_epi32(acc, p32)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn gemm_five_val_avx2(
    act: &QuantActivations,
    mat: &FiveValMatrix,
    out_base: *mut f32,
    m_total: usize,
    p_start: usize,
    p_end: usize,
) {
    use std::arch::x86_64::*;

    let n_total = mat.rows;
    let k = mat.cols;
    let a_stride = act.row_stride;
    let n_blocks = k / 128;
    let panel_bytes = n_blocks * 256;
    let mask_lo = _mm256_set1_epi8(0x0F);
    let ones = _mm256_set1_epi16(1);

    let a_ptr = act.data.as_ptr();
    let w_ptr = mat.packed.as_ptr();

    for p_idx in p_start..p_end {
        let panel_base = w_ptr.add(p_idx * panel_bytes);
        for sub in 0..2usize {
            let o = p_idx * 4 + sub * 2;
            let col_off0 = sub * 128;
            let col_off1 = col_off0 + 64;
            let lut0 = _mm256_broadcastsi128_si256(_mm_loadu_si128(mat.lut[o].as_ptr() as *const __m128i));
            let lut1 = _mm256_broadcastsi128_si256(_mm_loadu_si128(mat.lut[o + 1].as_ptr() as *const __m128i));

            let mut m = 0usize;
            while m + 4 <= m_total {
                let ap0 = a_ptr.add(m * a_stride);
                let ap1 = a_ptr.add((m + 1) * a_stride);
                let ap2 = a_ptr.add((m + 2) * a_stride);
                let ap3 = a_ptr.add((m + 3) * a_stride);

                let mut c00 = _mm256_setzero_si256();
                let mut c01 = _mm256_setzero_si256();
                let mut c10 = _mm256_setzero_si256();
                let mut c11 = _mm256_setzero_si256();
                let mut c20 = _mm256_setzero_si256();
                let mut c21 = _mm256_setzero_si256();
                let mut c30 = _mm256_setzero_si256();
                let mut c31 = _mm256_setzero_si256();

                for b in 0..n_blocks {
                    let pb = panel_base.add(b * 256);
                    for h in 0..2usize {
                        let a_lo = b * 128 + h * 32;
                        let a_hi = b * 128 + 64 + h * 32;

                        let p0 = _mm256_loadu_si256(pb.add(col_off0 + h * 32) as *const _);
                        let p1 = _mm256_loadu_si256(pb.add(col_off1 + h * 32) as *const _);

                        let w0 = _mm256_shuffle_epi8(lut0, _mm256_and_si256(p0, mask_lo));
                        let w1 = _mm256_shuffle_epi8(lut1, _mm256_and_si256(p1, mask_lo));
                        let a = _mm256_loadu_si256(ap0.add(a_lo) as *const _);
                        c00 = dpbusd_avx2_emul(c00, a, w0, ones);
                        c01 = dpbusd_avx2_emul(c01, a, w1, ones);
                        let a = _mm256_loadu_si256(ap1.add(a_lo) as *const _);
                        c10 = dpbusd_avx2_emul(c10, a, w0, ones);
                        c11 = dpbusd_avx2_emul(c11, a, w1, ones);
                        let a = _mm256_loadu_si256(ap2.add(a_lo) as *const _);
                        c20 = dpbusd_avx2_emul(c20, a, w0, ones);
                        c21 = dpbusd_avx2_emul(c21, a, w1, ones);
                        let a = _mm256_loadu_si256(ap3.add(a_lo) as *const _);
                        c30 = dpbusd_avx2_emul(c30, a, w0, ones);
                        c31 = dpbusd_avx2_emul(c31, a, w1, ones);

                        let w0 = _mm256_shuffle_epi8(lut0, _mm256_and_si256(_mm256_srli_epi16::<4>(p0), mask_lo));
                        let w1 = _mm256_shuffle_epi8(lut1, _mm256_and_si256(_mm256_srli_epi16::<4>(p1), mask_lo));
                        let a = _mm256_loadu_si256(ap0.add(a_hi) as *const _);
                        c00 = dpbusd_avx2_emul(c00, a, w0, ones);
                        c01 = dpbusd_avx2_emul(c01, a, w1, ones);
                        let a = _mm256_loadu_si256(ap1.add(a_hi) as *const _);
                        c10 = dpbusd_avx2_emul(c10, a, w0, ones);
                        c11 = dpbusd_avx2_emul(c11, a, w1, ones);
                        let a = _mm256_loadu_si256(ap2.add(a_hi) as *const _);
                        c20 = dpbusd_avx2_emul(c20, a, w0, ones);
                        c21 = dpbusd_avx2_emul(c21, a, w1, ones);
                        let a = _mm256_loadu_si256(ap3.add(a_hi) as *const _);
                        c30 = dpbusd_avx2_emul(c30, a, w0, ones);
                        c31 = dpbusd_avx2_emul(c31, a, w1, ones);
                    }
                }

                let accs = [
                    [hsum_i32_ymm(c00), hsum_i32_ymm(c01)],
                    [hsum_i32_ymm(c10), hsum_i32_ymm(c11)],
                    [hsum_i32_ymm(c20), hsum_i32_ymm(c21)],
                    [hsum_i32_ymm(c30), hsum_i32_ymm(c31)],
                ];
                for rm in 0..4 {
                    let xm = act.x_min[m + rm];
                    let xs = act.x_scale[m + rm];
                    let dst = out_base.add((m + rm) * n_total + o);
                    *dst = mat.scale[o] * (xs * (accs[rm][0] as f32) + xm * mat.row_sum_q[o]);
                    *dst.add(1) = mat.scale[o + 1] * (xs * (accs[rm][1] as f32) + xm * mat.row_sum_q[o + 1]);
                }
                m += 4;
            }

            while m < m_total {
                let ap = a_ptr.add(m * a_stride);
                let mut c0 = _mm256_setzero_si256();
                let mut c1 = _mm256_setzero_si256();
                for b in 0..n_blocks {
                    let pb = panel_base.add(b * 256);
                    for h in 0..2usize {
                        let al = _mm256_loadu_si256(ap.add(b * 128 + h * 32) as *const _);
                        let ah = _mm256_loadu_si256(ap.add(b * 128 + 64 + h * 32) as *const _);
                        let p0 = _mm256_loadu_si256(pb.add(col_off0 + h * 32) as *const _);
                        let p1 = _mm256_loadu_si256(pb.add(col_off1 + h * 32) as *const _);
                        c0 = dpbusd_avx2_emul(c0, al, _mm256_shuffle_epi8(lut0, _mm256_and_si256(p0, mask_lo)), ones);
                        c0 = dpbusd_avx2_emul(c0, ah, _mm256_shuffle_epi8(lut0, _mm256_and_si256(_mm256_srli_epi16::<4>(p0), mask_lo)), ones);
                        c1 = dpbusd_avx2_emul(c1, al, _mm256_shuffle_epi8(lut1, _mm256_and_si256(p1, mask_lo)), ones);
                        c1 = dpbusd_avx2_emul(c1, ah, _mm256_shuffle_epi8(lut1, _mm256_and_si256(_mm256_srli_epi16::<4>(p1), mask_lo)), ones);
                    }
                }
                let xm = act.x_min[m];
                let xs = act.x_scale[m];
                let dst = out_base.add(m * n_total + o);
                *dst = mat.scale[o] * (xs * (hsum_i32_ymm(c0) as f32) + xm * mat.row_sum_q[o]);
                *dst.add(1) = mat.scale[o + 1] * (xs * (hsum_i32_ymm(c1) as f32) + xm * mat.row_sum_q[o + 1]);
                m += 1;
            }
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn gemm_int8_avx2(
    a_data: &[u8],
    x_min: &[f32],
    x_scale: &[f32],
    a_stride: usize,
    mat: &Int8Matrix,
    out_base: *mut f32,
    m_total: usize,
    n_start: usize,
    n_end: usize,
) {
    use std::arch::x86_64::*;

    let n_total = mat.rows;
    let w_stride = mat.stride;
    let a_ptr = a_data.as_ptr();
    let w_ptr = mat.q.as_ptr();
    let ones = _mm256_set1_epi16(1);

    let mut o = n_start;
    while o + 4 <= n_end {
        let wp0 = w_ptr.add(o * w_stride);
        let wp1 = w_ptr.add((o + 1) * w_stride);
        let wp2 = w_ptr.add((o + 2) * w_stride);
        let wp3 = w_ptr.add((o + 3) * w_stride);

        for m in 0..m_total {
            let ap = a_ptr.add(m * a_stride);
            let mut c0 = _mm256_setzero_si256();
            let mut c1 = _mm256_setzero_si256();
            let mut c2 = _mm256_setzero_si256();
            let mut c3 = _mm256_setzero_si256();
            let mut k = 0usize;
            while k < w_stride {
                let a = _mm256_loadu_si256(ap.add(k) as *const _);
                c0 = dpbusd_avx2_emul(c0, a, _mm256_loadu_si256(wp0.add(k) as *const _), ones);
                c1 = dpbusd_avx2_emul(c1, a, _mm256_loadu_si256(wp1.add(k) as *const _), ones);
                c2 = dpbusd_avx2_emul(c2, a, _mm256_loadu_si256(wp2.add(k) as *const _), ones);
                c3 = dpbusd_avx2_emul(c3, a, _mm256_loadu_si256(wp3.add(k) as *const _), ones);
                k += 32;
            }
            let xm = x_min[m];
            let xs = x_scale[m];
            let dst = out_base.add(m * n_total + o);
            let accs = [hsum_i32_ymm(c0), hsum_i32_ymm(c1), hsum_i32_ymm(c2), hsum_i32_ymm(c3)];
            for rn in 0..4 {
                *dst.add(rn) = mat.scale[o + rn]
                    * (xs * (accs[rn] as f32) + xm * mat.row_sum_q[o + rn])
                    + mat.bias[o + rn];
            }
        }
        o += 4;
    }

    while o < n_end {
        let wp = w_ptr.add(o * w_stride);
        for m in 0..m_total {
            let ap = a_ptr.add(m * a_stride);
            let mut c = _mm256_setzero_si256();
            let mut k = 0usize;
            while k < w_stride {
                c = dpbusd_avx2_emul(
                    c,
                    _mm256_loadu_si256(ap.add(k) as *const _),
                    _mm256_loadu_si256(wp.add(k) as *const _),
                    ones,
                );
                k += 32;
            }
            *out_base.add(m * n_total + o) =
                mat.scale[o] * (x_scale[m] * (hsum_i32_ymm(c) as f32) + x_min[m] * mat.row_sum_q[o]) + mat.bias[o];
        }
        o += 1;
    }
}
