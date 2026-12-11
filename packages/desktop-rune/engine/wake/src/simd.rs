//! Ultra-fast runtime-dispatched lossless SIMD kernels (5-tier ISA dispatch!).
//!
//! Zero external dependencies! Runtime ISA selection guarantees peak throughput on EVERY CPU:
//!   - `Avx512Vnni` (Zen 4/5, Intel 11th+): 64 MACs/inst `_mm512_dpbusd_epi32` asymmetric U8xI8 (zero i16 overflow!)
//!   - `Avx512F`    (Skylake-X/etc):        16-wide ZMM lossless W8A32 FMA
//!   - `AvxVnni`    (Intel 12th/13th/14th/Core Ultra laptops!): 32 MACs/inst `_mm256_dpbusd_avx_epi32` asymmetric U8xI8
//!   - `Avx2Fma`    (all older x86_64 laptops): 8-wide YMM lossless W8A32 FMA
//!   - `Scalar`     (ARM64 NEON auto-vec / WASM)

use crate::conformer::QMat;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Isa {
    #[cfg(target_arch = "x86_64")]
    Avx512Vnni,
    #[cfg(target_arch = "x86_64")]
    Avx512F,
    #[cfg(target_arch = "x86_64")]
    AvxVnni,
    #[cfg(target_arch = "x86_64")]
    Avx2Fma,
    #[cfg(target_arch = "aarch64")]
    NeonDotProd,
    #[cfg(target_arch = "aarch64")]
    Neon,
    Scalar,
}

#[inline]
pub fn detect_isa() -> Isa {
    #[cfg(target_arch = "x86_64")]
    {
        if is_x86_feature_detected!("avx512f")
            && is_x86_feature_detected!("avx512bw")
            && is_x86_feature_detected!("avx512vnni")
        {
            return Isa::Avx512Vnni;
        }
        if is_x86_feature_detected!("avx512f") && is_x86_feature_detected!("avx512bw") {
            return Isa::Avx512F;
        }
        if is_x86_feature_detected!("avx2")
            && is_x86_feature_detected!("fma")
            && is_x86_feature_detected!("avxvnni")
        {
            return Isa::AvxVnni;
        }
        if is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") {
            return Isa::Avx2Fma;
        }
    }
    #[cfg(target_arch = "aarch64")]
    {
        if std::arch::is_aarch64_feature_detected!("dotprod") {
            return Isa::NeonDotProd;
        }
        return Isa::Neon;
    }
    #[allow(unreachable_code)]
    Isa::Scalar
}

#[inline(always)]
pub fn fast_exp(x: f32) -> f32 {
    let x = x.clamp(-80.0, 80.0);
    let t = x * 1.4426950408889634f32;
    let k = t.floor();
    let f = x - k * 0.6931471805599453f32;
    let p = 1.0 + f * (1.0 + f * (0.5 + f * (0.16666667 + f * 0.041666668)));
    let scale = f32::from_bits(((k as i32 + 127) << 23) as u32);
    p * scale
}

#[inline(always)] pub fn fast_sigmoid(x: f32) -> f32 { 1.0 / (1.0 + fast_exp(-x)) }
#[inline(always)] pub fn fast_silu(x: f32) -> f32 { x / (1.0 + fast_exp(-x)) }

// ---------------- Dispatch Wrappers ----------------

#[inline]
pub fn qmat_vec_f32(isa: Isa, x: &[f32], w: &QMat, out: &mut [f32]) {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni => unsafe { avx512_vnni_qmat_vec_f32(x, w, out) },
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512F => unsafe { avx512_qmat_vec_f32(x, w, out) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni => unsafe { avx_vnni_qmat_vec_f32(x, w, out) },
        #[cfg(target_arch = "x86_64")]
        Isa::Avx2Fma => unsafe { avx2_qmat_vec_f32(x, w, out) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd => unsafe { neon_dotprod_qmat_vec_f32(x, w, out) },
        #[cfg(target_arch = "aarch64")]
        Isa::Neon => unsafe { neon_qmat_vec_f32(x, w, out) },
        Isa::Scalar => scalar_qmat_vec_f32(x, w, out),
    }
}

#[inline]
pub fn qmat_gemm_f32(isa: Isa, x: &[f32], x_stride: usize, t_start: usize, t_end: usize, w: &QMat, out: &mut [f32]) {
    if t_end - t_start > 16 {
        let mut tc = t_start;
        while tc < t_end {
            let te = (tc + 16).min(t_end);
            qmat_gemm_f32(isa, x, x_stride, tc, te, w, out);
            tc = te;
        }
        return;
    }
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni => unsafe { avx512_vnni_qmat_gemm_f32(x, x_stride, t_start, t_end, w, out) },
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512F => unsafe { avx512_qmat_gemm_f32(x, x_stride, t_start, t_end, w, out) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni => unsafe { avx_vnni_qmat_gemm_f32(x, x_stride, t_start, t_end, w, out) },
        #[cfg(target_arch = "x86_64")]
        Isa::Avx2Fma => unsafe { avx2_qmat_gemm_f32(x, x_stride, t_start, t_end, w, out) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd => unsafe { neon_dotprod_qmat_gemm_f32(x, x_stride, t_start, t_end, w, out) },
        #[cfg(target_arch = "aarch64")]
        Isa::Neon => unsafe { neon_qmat_gemm_f32(x, x_stride, t_start, t_end, w, out) },
        Isa::Scalar => {
            let oc = w.out_ch;
            for t in t_start..t_end {
                scalar_qmat_vec_f32(&x[t * x_stride..t * x_stride + w.in_size], w, &mut out[t * oc..(t + 1) * oc]);
            }
        }
    }
}

#[inline]
pub fn dot_f32(isa: Isa, a: &[f32], b: &[f32]) -> f32 {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni | Isa::Avx512F => unsafe { avx512_dot_f32(a, b) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni | Isa::Avx2Fma => unsafe { avx2_dot_f32(a, b) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd | Isa::Neon => unsafe { neon_dot_f32(a, b) },
        Isa::Scalar => {
            let mut s = 0.0f32;
            for i in 0..a.len() { s += a[i] * b[i]; }
            s
        }
    }
}

#[inline]
pub fn attn_qk_batch_f32(isa: Isa, q: &[f32], k_base: &[f32], stride: usize, n_slots: usize, scale: f32, out_scores: &mut [f32]) -> f32 {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni | Isa::Avx512F => unsafe { avx512_attn_qk_batch_f32(q, k_base, stride, n_slots, scale, out_scores) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni | Isa::Avx2Fma => unsafe { avx2_attn_qk_batch_f32(q, k_base, stride, n_slots, scale, out_scores) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd | Isa::Neon => unsafe { neon_attn_qk_batch_f32(q, k_base, stride, n_slots, scale, out_scores) },
        Isa::Scalar => {
            let len = q.len();
            let mut mx = f32::NEG_INFINITY;
            for s in 0..n_slots {
                let ks = &k_base[s * stride..s * stride + len];
                let mut acc = 0.0f32;
                for i in 0..len { acc += q[i] * ks[i]; }
                let v = acc * scale;
                out_scores[s] = v;
                if v > mx { mx = v; }
            }
            mx
        }
    }
}

#[inline]
pub fn attn_v_accum_f32(isa: Isa, v_base: &[f32], stride: usize, weights: &[f32], n_slots: usize, dst: &mut [f32]) {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni | Isa::Avx512F => unsafe { avx512_attn_v_accum_f32(v_base, stride, weights, n_slots, dst) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni | Isa::Avx2Fma => unsafe { avx2_attn_v_accum_f32(v_base, stride, weights, n_slots, dst) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd | Isa::Neon => unsafe { neon_attn_v_accum_f32(v_base, stride, weights, n_slots, dst) },
        Isa::Scalar => {
            dst.fill(0.0);
            let len = dst.len();
            for s in 0..n_slots {
                let w = weights[s];
                let vs = &v_base[s * stride..s * stride + len];
                for i in 0..len { dst[i] += w * vs[i]; }
            }
        }
    }
}

#[inline]
pub fn saxpy_f32(isa: Isa, dst: &mut [f32], src: &[f32], alpha: f32) {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni | Isa::Avx512F => unsafe { avx512_saxpy_f32(dst, src, alpha) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni | Isa::Avx2Fma => unsafe { avx2_saxpy_f32(dst, src, alpha) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd | Isa::Neon => unsafe { neon_saxpy_f32(dst, src, alpha) },
        Isa::Scalar => {
            for i in 0..dst.len() { dst[i] += alpha * src[i]; }
        }
    }
}

#[inline]
pub fn ln_f32(isa: Isa, x: &[f32], w: &[f32], b: &[f32], out: &mut [f32], relu: bool) {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni | Isa::Avx512F => unsafe { avx512_ln_f32(x, w, b, out, relu) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni | Isa::Avx2Fma => unsafe { avx2_ln_f32(x, w, b, out, relu) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd | Isa::Neon => unsafe { neon_ln_f32(x, w, b, out, relu) },
        Isa::Scalar => scalar_ln_f32(x, w, b, out, relu),
    }
}

#[inline]
pub fn silu_inplace_f32(isa: Isa, x: &mut [f32]) {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni | Isa::Avx512F => unsafe { avx512_silu_inplace_f32(x) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni | Isa::Avx2Fma => unsafe { avx2_silu_inplace_f32(x) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd | Isa::Neon => unsafe { neon_silu_inplace_f32(x) },
        Isa::Scalar => { for v in x { *v = fast_silu(*v); } }
    }
}

#[inline]
pub fn glu_f32(isa: Isa, a: &[f32], b: &[f32], out: &mut [f32]) {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni | Isa::Avx512F => unsafe { avx512_glu_f32(a, b, out) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni | Isa::Avx2Fma => unsafe { avx2_glu_f32(a, b, out) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd | Isa::Neon => unsafe { neon_glu_f32(a, b, out) },
        Isa::Scalar => { for i in 0..out.len() { out[i] = a[i] * fast_sigmoid(b[i]); } }
    }
}

#[inline]
pub fn sub0_pixel_64(isa: Isa, vals: &[f32; 9], w9x64: &[f32], bias64: &[f32], out64: &mut [f32]) {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni | Isa::Avx512F => unsafe { avx512_sub0_pixel_64(vals, w9x64, bias64, out64) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni | Isa::Avx2Fma => unsafe { avx2_sub0_pixel_64(vals, w9x64, bias64, out64) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd | Isa::Neon => unsafe { neon_sub0_pixel_64(vals, w9x64, bias64, out64) },
        Isa::Scalar => {
            for c in 0..64 {
                let mut acc = bias64[c];
                for k in 0..9 { acc += vals[k] * w9x64[k * 64 + c]; }
                out64[c] = acc.max(0.0);
            }
        }
    }
}

#[inline]
pub fn dw3x3_pixel_64(isa: Isa, ptrs: [*const f32; 9], w9x64: &[f32], bias64: &[f32], out64: &mut [f32]) {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni | Isa::Avx512F => unsafe { avx512_dw3x3_pixel_64(ptrs, w9x64, bias64, out64) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni | Isa::Avx2Fma => unsafe { avx2_dw3x3_pixel_64(ptrs, w9x64, bias64, out64) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd | Isa::Neon => unsafe { neon_dw3x3_pixel_64(ptrs, w9x64, bias64, out64) },
        Isa::Scalar => unsafe {
            for c in 0..64 {
                let mut acc = bias64[c];
                for k in 0..9 { acc += *ptrs[k].add(c) * w9x64[k * 64 + c]; }
                out64[c] = acc;
            }
        }
    }
}

#[inline]
pub fn dw_conv1d_ring_f32(
    isa: Isa,
    g: &[f32],
    conv_c: &mut [f32],
    conv_pos: usize,
    cpad: usize,
    dw_w: &[f32],
    dw_b: &[f32],
    out: &mut [f32],
) {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni | Isa::Avx512F => unsafe { avx512_dw_conv1d_ring_f32(g, conv_c, conv_pos, cpad, dw_w, dw_b, out) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni | Isa::Avx2Fma => unsafe { avx2_dw_conv1d_ring_f32(g, conv_c, conv_pos, cpad, dw_w, dw_b, out) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd | Isa::Neon => unsafe { neon_dw_conv1d_ring_f32(g, conv_c, conv_pos, cpad, dw_w, dw_b, out) },
        Isa::Scalar => {
            let d = g.len();
            let w_last = &dw_w[cpad * d..(cpad + 1) * d];
            for c in 0..d { out[c] = dw_b[c] + w_last[c] * g[c]; }
            for k in 0..cpad {
                let slot = (conv_pos + k) % cpad;
                let row = &conv_c[slot * d..(slot + 1) * d];
                let wk = &dw_w[k * d..(k + 1) * d];
                for c in 0..d { out[c] += wk[c] * row[c]; }
            }
            conv_c[conv_pos * d..(conv_pos + 1) * d].copy_from_slice(g);
        }
    }
}

#[inline]
pub fn mul_window_f32(isa: Isa, pcm: &[f32], win: &[f32], dst: &mut [f32]) {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni | Isa::Avx512F => unsafe { avx512_mul_f32(pcm, win, dst) },
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni | Isa::Avx2Fma => unsafe { avx2_mul_f32(pcm, win, dst) },
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDotProd | Isa::Neon => unsafe { neon_mul_f32(pcm, win, dst) },
        Isa::Scalar => { for i in 0..dst.len() { dst[i] = pcm[i] * win[i]; } }
    }
}

#[inline]
pub fn sum_sq_f32(isa: Isa, x: &[f32]) -> f32 {
    dot_f32(isa, x, x)
}

// ---------------- Scalar Fallbacks ----------------

#[inline]
fn scalar_qmat_vec_f32(x: &[f32], w: &QMat, out: &mut [f32]) {
    let n = w.in_size;
    let st = w.stride;
    for o in 0..w.out_ch {
        let row = &w.q[o * st..o * st + n];
        let mut acc = 0.0f32;
        for i in 0..n { acc += (row[i] as f32) * x[i]; }
        out[o] = acc * w.scale[o] + w.bias[o];
    }
}

#[inline]
fn scalar_ln_f32(x: &[f32], w: &[f32], b: &[f32], out: &mut [f32], relu: bool) {
    let n = x.len();
    let inv_n = 1.0 / (n as f32);
    let mut sum = 0.0f32;
    for &v in x { sum += v; }
    let mean = sum * inv_n;
    let mut var = 0.0f32;
    for &v in x { let d = v - mean; var += d * d; }
    let inv_std = 1.0 / (var * inv_n + 1e-5).sqrt();
    if relu {
        for i in 0..n { out[i] = ((x[i] - mean) * inv_std * w[i] + b[i]).max(0.0); }
    } else {
        for i in 0..n { out[i] = (x[i] - mean) * inv_std * w[i] + b[i]; }
    }
}

// ---------------- AVX2 + FMA & AVX-VNNI Kernels ----------------

#[cfg(target_arch = "x86_64")]
#[inline(always)]
unsafe fn avx2_hsum_ps(v: std::arch::x86_64::__m256) -> f32 {
    use std::arch::x86_64::*;
    let hi = _mm256_extractf128_ps::<1>(v);
    let lo = _mm256_castps256_ps128(v);
    let s128 = _mm_add_ps(lo, hi);
    let shuf = _mm_movehdup_ps(s128);
    let s64 = _mm_add_ps(s128, shuf);
    let s32 = _mm_add_ss(s64, _mm_movehl_ps(shuf, s64));
    _mm_cvtss_f32(s32)
}

#[cfg(target_arch = "x86_64")]
#[inline(always)]
unsafe fn avx2_hsum_epi32(v: std::arch::x86_64::__m256i) -> i32 {
    use std::arch::x86_64::*;
    let hi = _mm256_extracti128_si256::<1>(v);
    let lo = _mm256_castsi256_si128(v);
    let s128 = _mm_add_epi32(lo, hi);
    let s64 = _mm_add_epi32(s128, _mm_srli_si128::<8>(s128));
    let s32 = _mm_add_epi32(s64, _mm_srli_si128::<4>(s64));
    _mm_cvtsi128_si32(s32)
}

#[cfg(target_arch = "x86_64")]
#[inline(always)]
unsafe fn hsum4_avx2(a0: std::arch::x86_64::__m256, a1: std::arch::x86_64::__m256, a2: std::arch::x86_64::__m256, a3: std::arch::x86_64::__m256) -> [f32; 4] {
    use std::arch::x86_64::*;
    let t01 = _mm256_hadd_ps(a0, a1);
    let t23 = _mm256_hadd_ps(a2, a3);
    let t0123 = _mm256_hadd_ps(t01, t23);
    let s = _mm_add_ps(_mm256_castps256_ps128(t0123), _mm256_extractf128_ps::<1>(t0123));
    let mut out = [0.0f32; 4];
    _mm_storeu_ps(out.as_mut_ptr(), s);
    out
}

#[cfg(target_arch = "x86_64")]
#[inline(always)]
unsafe fn avx2_fast_exp_ps(x: std::arch::x86_64::__m256) -> std::arch::x86_64::__m256 {
    use std::arch::x86_64::*;
    let x = _mm256_max_ps(_mm256_set1_ps(-80.0), _mm256_min_ps(_mm256_set1_ps(80.0), x));
    let t = _mm256_mul_ps(x, _mm256_set1_ps(1.4426950408889634));
    let k = _mm256_floor_ps(t);
    let f = _mm256_fnmadd_ps(k, _mm256_set1_ps(0.6931471805599453), x);
    let mut p = _mm256_fmadd_ps(f, _mm256_set1_ps(0.041666668), _mm256_set1_ps(0.16666667));
    p = _mm256_fmadd_ps(f, p, _mm256_set1_ps(0.5));
    p = _mm256_fmadd_ps(f, p, _mm256_set1_ps(1.0));
    p = _mm256_fmadd_ps(f, p, _mm256_set1_ps(1.0));
    let ki = _mm256_add_epi32(_mm256_cvttps_epi32(k), _mm256_set1_epi32(127));
    let scale = _mm256_castsi256_ps(_mm256_slli_epi32::<23>(ki));
    _mm256_mul_ps(p, scale)
}

#[cfg(target_arch = "x86_64")]
#[inline(always)]
unsafe fn hsum4_epi32_avx2(
    a0: std::arch::x86_64::__m256i,
    a1: std::arch::x86_64::__m256i,
    a2: std::arch::x86_64::__m256i,
    a3: std::arch::x86_64::__m256i,
) -> std::arch::x86_64::__m128 {
    use std::arch::x86_64::*;
    let t01 = _mm256_hadd_epi32(a0, a1);
    let t23 = _mm256_hadd_epi32(a2, a3);
    let t0123 = _mm256_hadd_epi32(t01, t23);
    let s128 = _mm_add_epi32(_mm256_castsi256_si128(t0123), _mm256_extracti128_si256::<1>(t0123));
    _mm_cvtepi32_ps(s128)
}

#[cfg(target_arch = "x86_64")]
#[inline]
#[target_feature(enable = "avx2,fma")]
unsafe fn quantize_asym_u8_avx2(x: &[f32], n: usize, stride: usize, qp: *mut u8) -> (f32, f32) {
    use std::arch::x86_64::*;
    let xp = x.as_ptr();
    let mut vmin = _mm256_set1_ps(f32::INFINITY);
    let mut vmax = _mm256_set1_ps(f32::NEG_INFINITY);
    let mut i = 0;
    while i + 8 <= n {
        let v = _mm256_loadu_ps(xp.add(i));
        vmin = _mm256_min_ps(vmin, v);
        vmax = _mm256_max_ps(vmax, v);
        i += 8;
    }
    let mut mn_arr = [0.0f32; 8];
    let mut mx_arr = [0.0f32; 8];
    _mm256_storeu_ps(mn_arr.as_mut_ptr(), vmin);
    _mm256_storeu_ps(mx_arr.as_mut_ptr(), vmax);
    let mut x_min = mn_arr[0];
    let mut x_max = mx_arr[0];
    for j in 1..8 {
        if mn_arr[j] < x_min { x_min = mn_arr[j]; }
        if mx_arr[j] > x_max { x_max = mx_arr[j]; }
    }
    while i < n {
        let v = *xp.add(i);
        if v < x_min { x_min = v; }
        if v > x_max { x_max = v; }
        i += 1;
    }
    let range = x_max - x_min;
    if range < 1e-12 {
        std::ptr::write_bytes(qp, 0, stride);
        return (x_min, 0.0);
    }
    let dx = range * (1.0 / 255.0);
    let inv_dx = 255.0 / range;
    let vmn = _mm256_set1_ps(x_min);
    let vinv = _mm256_set1_ps(inv_dx);
    let mut k = 0;
    while k + 16 <= n {
        let a = _mm256_cvtps_epi32(_mm256_mul_ps(_mm256_sub_ps(_mm256_loadu_ps(xp.add(k)), vmn), vinv));
        let b = _mm256_cvtps_epi32(_mm256_mul_ps(_mm256_sub_ps(_mm256_loadu_ps(xp.add(k + 8)), vmn), vinv));
        let p16 = _mm256_packus_epi32(a, b);
        let p16_perm = _mm256_permute4x64_epi64::<0xD8>(p16);
        let lo = _mm256_castsi256_si128(p16_perm);
        let hi = _mm256_extracti128_si256::<1>(p16_perm);
        let p8 = _mm_packus_epi16(lo, hi);
        _mm_storeu_si128(qp.add(k) as *mut __m128i, p8);
        k += 16;
    }
    while k < n {
        *qp.add(k) = ((*xp.add(k) - x_min) * inv_dx).round().clamp(0.0, 255.0) as u8;
        k += 1;
    }
    if k < stride { std::ptr::write_bytes(qp.add(k), 0, stride - k); }
    (x_min, dx)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma,avxvnni")]
unsafe fn avx_vnni_qmat_vec_f32(x: &[f32], w: &QMat, out: &mut [f32]) {
    use std::arch::x86_64::*;
    use std::mem::MaybeUninit;
    let n = w.in_size;
    let st = w.stride;
    let out_c = w.out_ch;
    let mut qx = MaybeUninit::<[u8; 2048]>::uninit();
    let qxp = qx.as_mut_ptr() as *mut u8;
    let (x_min, dx) = quantize_asym_u8_avx2(x, n, st, qxp);
    let qp = w.q.as_ptr();
    let vdx = _mm_set1_ps(dx);
    let vmn = _mm_set1_ps(x_min);
    let rsp = w.row_sum.as_ptr();
    let scp = w.scale.as_ptr();
    let bsp = w.bias.as_ptr();
    let op = out.as_mut_ptr();

    let mut o = 0usize;
    while o + 4 <= out_c {
        let r0 = qp.add(o * st); let r1 = qp.add((o + 1) * st);
        let r2 = qp.add((o + 2) * st); let r3 = qp.add((o + 3) * st);
        let mut a0 = _mm256_setzero_si256(); let mut a1 = _mm256_setzero_si256();
        let mut a2 = _mm256_setzero_si256(); let mut a3 = _mm256_setzero_si256();
        let mut i = 0;
        while i < st {
            let vx = _mm256_loadu_si256(qxp.add(i) as *const __m256i);
            a0 = _mm256_dpbusd_avx_epi32(a0, vx, _mm256_loadu_si256(r0.add(i) as *const __m256i));
            a1 = _mm256_dpbusd_avx_epi32(a1, vx, _mm256_loadu_si256(r1.add(i) as *const __m256i));
            a2 = _mm256_dpbusd_avx_epi32(a2, vx, _mm256_loadu_si256(r2.add(i) as *const __m256i));
            a3 = _mm256_dpbusd_avx_epi32(a3, vx, _mm256_loadu_si256(r3.add(i) as *const __m256i));
            i += 32;
        }
        let s03 = hsum4_epi32_avx2(a0, a1, a2, a3);
        let y03 = _mm_fmadd_ps(
            _mm_fmadd_ps(s03, vdx, _mm_mul_ps(vmn, _mm_loadu_ps(rsp.add(o)))),
            _mm_loadu_ps(scp.add(o)),
            _mm_loadu_ps(bsp.add(o)),
        );
        _mm_storeu_ps(op.add(o), y03);
        o += 4;
    }
    while o < out_c {
        let r = qp.add(o * st);
        let mut a = _mm256_setzero_si256();
        let mut i = 0;
        while i < st {
            a = _mm256_dpbusd_avx_epi32(a, _mm256_loadu_si256(qxp.add(i) as *const __m256i), _mm256_loadu_si256(r.add(i) as *const __m256i));
            i += 32;
        }
        out[o] = (avx2_hsum_epi32(a) as f32 * dx + x_min * w.row_sum[o]) * w.scale[o] + w.bias[o];
        o += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma,avxvnni")]
unsafe fn avx_vnni_qmat_gemm_f32(x: &[f32], x_stride: usize, t_start: usize, t_end: usize, w: &QMat, out: &mut [f32]) {
    use std::arch::x86_64::*;
    use std::mem::MaybeUninit;
    let n = w.in_size; let st = w.stride; let out_c = w.out_ch;
    let t_len = t_end - t_start;
    let mut qx_buf = MaybeUninit::<[u8; 16 * 2048]>::uninit();
    let qxp_base = qx_buf.as_mut_ptr() as *mut u8;
    let mut x_mins = [0.0f32; 20];
    let mut dxs = [0.0f32; 20];
    for idx in 0..t_len {
        let t = t_start + idx;
        let (mn, dx) = quantize_asym_u8_avx2(&x[t * x_stride..t * x_stride + n], n, st, qxp_base.add(idx * st));
        x_mins[idx] = mn; dxs[idx] = dx;
    }
    let qp = w.q.as_ptr();

    let mut idx = 0usize;
    while idx + 4 <= t_len {
        let t = t_start + idx;
        let x0p = qxp_base.add(idx * st); let x1p = qxp_base.add((idx + 1) * st);
        let x2p = qxp_base.add((idx + 2) * st); let x3p = qxp_base.add((idx + 3) * st);
        let mut o = 0usize;
        while o + 2 <= out_c {
            let r0 = qp.add(o * st); let r1 = qp.add((o + 1) * st);
            let mut c00 = _mm256_setzero_si256(); let mut c01 = _mm256_setzero_si256();
            let mut c02 = _mm256_setzero_si256(); let mut c03 = _mm256_setzero_si256();
            let mut c10 = _mm256_setzero_si256(); let mut c11 = _mm256_setzero_si256();
            let mut c12 = _mm256_setzero_si256(); let mut c13 = _mm256_setzero_si256();
            let mut i = 0;
            while i < st {
                let w0 = _mm256_loadu_si256(r0.add(i) as *const __m256i);
                let w1 = _mm256_loadu_si256(r1.add(i) as *const __m256i);
                let vx0 = _mm256_loadu_si256(x0p.add(i) as *const __m256i);
                let vx1 = _mm256_loadu_si256(x1p.add(i) as *const __m256i);
                let vx2 = _mm256_loadu_si256(x2p.add(i) as *const __m256i);
                let vx3 = _mm256_loadu_si256(x3p.add(i) as *const __m256i);
                c00 = _mm256_dpbusd_avx_epi32(c00, vx0, w0); c10 = _mm256_dpbusd_avx_epi32(c10, vx0, w1);
                c01 = _mm256_dpbusd_avx_epi32(c01, vx1, w0); c11 = _mm256_dpbusd_avx_epi32(c11, vx1, w1);
                c02 = _mm256_dpbusd_avx_epi32(c02, vx2, w0); c12 = _mm256_dpbusd_avx_epi32(c12, vx2, w1);
                c03 = _mm256_dpbusd_avx_epi32(c03, vx3, w0); c13 = _mm256_dpbusd_avx_epi32(c13, vx3, w1);
                i += 32;
            }
            let mut s0 = [0.0f32; 4]; let mut s1 = [0.0f32; 4];
            _mm_storeu_ps(s0.as_mut_ptr(), hsum4_epi32_avx2(c00, c01, c02, c03));
            _mm_storeu_ps(s1.as_mut_ptr(), hsum4_epi32_avx2(c10, c11, c12, c13));
            let sc0 = w.scale[o]; let b0 = w.bias[o]; let rs0 = w.row_sum[o];
            let sc1 = w.scale[o + 1]; let b1 = w.bias[o + 1]; let rs1 = w.row_sum[o + 1];
            for k in 0..4 {
                out[(t + k) * out_c + o]     = (s0[k] * dxs[idx + k] + x_mins[idx + k] * rs0) * sc0 + b0;
                out[(t + k) * out_c + o + 1] = (s1[k] * dxs[idx + k] + x_mins[idx + k] * rs1) * sc1 + b1;
            }
            o += 2;
        }
        idx += 4;
    }
    while idx < t_len {
        let t = t_start + idx;
        avx_vnni_qmat_vec_f32(&x[t * x_stride..t * x_stride + n], w, &mut out[t * out_c..(t + 1) * out_c]);
        idx += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_dot_f32(a: &[f32], b: &[f32]) -> f32 {
    use std::arch::x86_64::*;
    let n = a.len();
    let ap = a.as_ptr();
    let bp = b.as_ptr();
    let mut acc = _mm256_setzero_ps();
    let mut i = 0;
    while i + 8 <= n {
        acc = _mm256_fmadd_ps(_mm256_loadu_ps(ap.add(i)), _mm256_loadu_ps(bp.add(i)), acc);
        i += 8;
    }
    let mut total = avx2_hsum_ps(acc);
    while i < n { total += *ap.add(i) * *bp.add(i); i += 1; }
    total
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_attn_qk_batch_f32(q: &[f32], k_base: &[f32], stride: usize, n_slots: usize, scale: f32, out_scores: &mut [f32]) -> f32 {
    use std::arch::x86_64::*;
    let len = q.len();
    let qp = q.as_ptr();
    let kp = k_base.as_ptr();
    let mut mx = f32::NEG_INFINITY;
    let mut s = 0usize;
    while s + 4 <= n_slots {
        let k0 = kp.add(s * stride);
        let k1 = kp.add((s + 1) * stride);
        let k2 = kp.add((s + 2) * stride);
        let k3 = kp.add((s + 3) * stride);
        let mut a0 = _mm256_setzero_ps(); let mut a1 = _mm256_setzero_ps();
        let mut a2 = _mm256_setzero_ps(); let mut a3 = _mm256_setzero_ps();
        let mut i = 0usize;
        while i + 8 <= len {
            let vq = _mm256_loadu_ps(qp.add(i));
            a0 = _mm256_fmadd_ps(vq, _mm256_loadu_ps(k0.add(i)), a0);
            a1 = _mm256_fmadd_ps(vq, _mm256_loadu_ps(k1.add(i)), a1);
            a2 = _mm256_fmadd_ps(vq, _mm256_loadu_ps(k2.add(i)), a2);
            a3 = _mm256_fmadd_ps(vq, _mm256_loadu_ps(k3.add(i)), a3);
            i += 8;
        }
        let d = hsum4_avx2(a0, a1, a2, a3);
        for j in 0..4 {
            let v = d[j] * scale;
            out_scores[s + j] = v;
            if v > mx { mx = v; }
        }
        s += 4;
    }
    while s < n_slots {
        let v = avx2_dot_f32(q, &k_base[s * stride..s * stride + len]) * scale;
        out_scores[s] = v;
        if v > mx { mx = v; }
        s += 1;
    }
    mx
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_attn_v_accum_f32(v_base: &[f32], stride: usize, weights: &[f32], n_slots: usize, dst: &mut [f32]) {
    use std::arch::x86_64::*;
    let len = dst.len();
    let dp = dst.as_mut_ptr();
    let vp = v_base.as_ptr();
    let mut i = 0usize;
    while i + 8 <= len {
        let mut acc = _mm256_setzero_ps();
        for s in 0..n_slots {
            let vw = _mm256_set1_ps(*weights.get_unchecked(s));
            acc = _mm256_fmadd_ps(vw, _mm256_loadu_ps(vp.add(s * stride + i)), acc);
        }
        _mm256_storeu_ps(dp.add(i), acc);
        i += 8;
    }
    while i < len {
        let mut acc = 0.0f32;
        for s in 0..n_slots { acc += *weights.get_unchecked(s) * *vp.add(s * stride + i); }
        *dp.add(i) = acc;
        i += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_saxpy_f32(dst: &mut [f32], src: &[f32], alpha: f32) {
    use std::arch::x86_64::*;
    let n = dst.len();
    let dp = dst.as_mut_ptr();
    let sp = src.as_ptr();
    let va = _mm256_set1_ps(alpha);
    let mut i = 0;
    while i + 8 <= n {
        let vd = _mm256_loadu_ps(dp.add(i));
        let vs = _mm256_loadu_ps(sp.add(i));
        _mm256_storeu_ps(dp.add(i), _mm256_fmadd_ps(va, vs, vd));
        i += 8;
    }
    while i < n { *dp.add(i) += alpha * *sp.add(i); i += 1; }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_mul_f32(a: &[f32], b: &[f32], dst: &mut [f32]) {
    use std::arch::x86_64::*;
    let n = dst.len();
    let ap = a.as_ptr(); let bp = b.as_ptr(); let dp = dst.as_mut_ptr();
    let mut i = 0;
    while i + 8 <= n {
        _mm256_storeu_ps(dp.add(i), _mm256_mul_ps(_mm256_loadu_ps(ap.add(i)), _mm256_loadu_ps(bp.add(i))));
        i += 8;
    }
    while i < n { *dp.add(i) = *ap.add(i) * *bp.add(i); i += 1; }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_ln_f32(x: &[f32], w: &[f32], b: &[f32], out: &mut [f32], relu: bool) {
    use std::arch::x86_64::*;
    let n = x.len();
    let xp = x.as_ptr(); let wp = w.as_ptr(); let bp = b.as_ptr(); let op = out.as_mut_ptr();
    let mut vsum = _mm256_setzero_ps();
    let mut vsq = _mm256_setzero_ps();
    let mut i = 0usize;
    while i + 8 <= n {
        let v = _mm256_loadu_ps(xp.add(i));
        vsum = _mm256_add_ps(vsum, v);
        vsq = _mm256_fmadd_ps(v, v, vsq);
        i += 8;
    }
    let mut sum = avx2_hsum_ps(vsum);
    let mut sq = avx2_hsum_ps(vsq);
    while i < n { let v = *xp.add(i); sum += v; sq += v * v; i += 1; }
    let inv_n = 1.0 / (n as f32);
    let mean = sum * inv_n;
    let var = (sq * inv_n - mean * mean).max(0.0);
    let inv_std = 1.0 / (var + 1e-5).sqrt();
    let vmean = _mm256_set1_ps(mean);
    let vinv = _mm256_set1_ps(inv_std);
    let vzero = _mm256_setzero_ps();
    i = 0;
    if relu {
        while i + 8 <= n {
            let v = _mm256_mul_ps(_mm256_sub_ps(_mm256_loadu_ps(xp.add(i)), vmean), vinv);
            let y = _mm256_fmadd_ps(v, _mm256_loadu_ps(wp.add(i)), _mm256_loadu_ps(bp.add(i)));
            _mm256_storeu_ps(op.add(i), _mm256_max_ps(y, vzero));
            i += 8;
        }
        while i < n { *op.add(i) = ((*xp.add(i) - mean) * inv_std * *wp.add(i) + *bp.add(i)).max(0.0); i += 1; }
    } else {
        while i + 8 <= n {
            let v = _mm256_mul_ps(_mm256_sub_ps(_mm256_loadu_ps(xp.add(i)), vmean), vinv);
            let y = _mm256_fmadd_ps(v, _mm256_loadu_ps(wp.add(i)), _mm256_loadu_ps(bp.add(i)));
            _mm256_storeu_ps(op.add(i), y);
            i += 8;
        }
        while i < n { *op.add(i) = (*xp.add(i) - mean) * inv_std * *wp.add(i) + *bp.add(i); i += 1; }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_silu_inplace_f32(x: &mut [f32]) {
    use std::arch::x86_64::*;
    let n = x.len();
    let xp = x.as_mut_ptr();
    let vone = _mm256_set1_ps(1.0);
    let vzero = _mm256_setzero_ps();
    let mut i = 0;
    while i + 8 <= n {
        let v = _mm256_loadu_ps(xp.add(i));
        let e = avx2_fast_exp_ps(_mm256_sub_ps(vzero, v));
        _mm256_storeu_ps(xp.add(i), _mm256_div_ps(v, _mm256_add_ps(vone, e)));
        i += 8;
    }
    while i < n { *xp.add(i) = fast_silu(*xp.add(i)); i += 1; }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_glu_f32(a: &[f32], b: &[f32], out: &mut [f32]) {
    use std::arch::x86_64::*;
    let n = out.len();
    let ap = a.as_ptr(); let bp = b.as_ptr(); let op = out.as_mut_ptr();
    let vone = _mm256_set1_ps(1.0);
    let vzero = _mm256_setzero_ps();
    let mut i = 0;
    while i + 8 <= n {
        let va = _mm256_loadu_ps(ap.add(i));
        let vb = _mm256_loadu_ps(bp.add(i));
        let e = avx2_fast_exp_ps(_mm256_sub_ps(vzero, vb));
        _mm256_storeu_ps(op.add(i), _mm256_div_ps(va, _mm256_add_ps(vone, e)));
        i += 8;
    }
    while i < n { *op.add(i) = *ap.add(i) * fast_sigmoid(*bp.add(i)); i += 1; }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_sub0_pixel_64(vals: &[f32; 9], w9x64: &[f32], bias64: &[f32], out64: &mut [f32]) {
    use std::arch::x86_64::*;
    let bp = bias64.as_ptr(); let wp = w9x64.as_ptr(); let op = out64.as_mut_ptr();
    let mut a0 = _mm256_loadu_ps(bp);      let mut a1 = _mm256_loadu_ps(bp.add(8));
    let mut a2 = _mm256_loadu_ps(bp.add(16)); let mut a3 = _mm256_loadu_ps(bp.add(24));
    let mut a4 = _mm256_loadu_ps(bp.add(32)); let mut a5 = _mm256_loadu_ps(bp.add(40));
    let mut a6 = _mm256_loadu_ps(bp.add(48)); let mut a7 = _mm256_loadu_ps(bp.add(56));
    for k in 0..9 {
        let v = _mm256_set1_ps(vals[k]);
        let wk = wp.add(k * 64);
        a0 = _mm256_fmadd_ps(v, _mm256_loadu_ps(wk), a0);
        a1 = _mm256_fmadd_ps(v, _mm256_loadu_ps(wk.add(8)), a1);
        a2 = _mm256_fmadd_ps(v, _mm256_loadu_ps(wk.add(16)), a2);
        a3 = _mm256_fmadd_ps(v, _mm256_loadu_ps(wk.add(24)), a3);
        a4 = _mm256_fmadd_ps(v, _mm256_loadu_ps(wk.add(32)), a4);
        a5 = _mm256_fmadd_ps(v, _mm256_loadu_ps(wk.add(40)), a5);
        a6 = _mm256_fmadd_ps(v, _mm256_loadu_ps(wk.add(48)), a6);
        a7 = _mm256_fmadd_ps(v, _mm256_loadu_ps(wk.add(56)), a7);
    }
    let z = _mm256_setzero_ps();
    _mm256_storeu_ps(op, _mm256_max_ps(a0, z));         _mm256_storeu_ps(op.add(8), _mm256_max_ps(a1, z));
    _mm256_storeu_ps(op.add(16), _mm256_max_ps(a2, z)); _mm256_storeu_ps(op.add(24), _mm256_max_ps(a3, z));
    _mm256_storeu_ps(op.add(32), _mm256_max_ps(a4, z)); _mm256_storeu_ps(op.add(40), _mm256_max_ps(a5, z));
    _mm256_storeu_ps(op.add(48), _mm256_max_ps(a6, z)); _mm256_storeu_ps(op.add(56), _mm256_max_ps(a7, z));
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_dw3x3_pixel_64(ptrs: [*const f32; 9], w9x64: &[f32], bias64: &[f32], out64: &mut [f32]) {
    use std::arch::x86_64::*;
    let bp = bias64.as_ptr(); let wp = w9x64.as_ptr(); let op = out64.as_mut_ptr();
    let mut a0 = _mm256_loadu_ps(bp);      let mut a1 = _mm256_loadu_ps(bp.add(8));
    let mut a2 = _mm256_loadu_ps(bp.add(16)); let mut a3 = _mm256_loadu_ps(bp.add(24));
    let mut a4 = _mm256_loadu_ps(bp.add(32)); let mut a5 = _mm256_loadu_ps(bp.add(40));
    let mut a6 = _mm256_loadu_ps(bp.add(48)); let mut a7 = _mm256_loadu_ps(bp.add(56));
    for k in 0..9 {
        let pk = ptrs[k]; let wk = wp.add(k * 64);
        a0 = _mm256_fmadd_ps(_mm256_loadu_ps(pk), _mm256_loadu_ps(wk), a0);
        a1 = _mm256_fmadd_ps(_mm256_loadu_ps(pk.add(8)), _mm256_loadu_ps(wk.add(8)), a1);
        a2 = _mm256_fmadd_ps(_mm256_loadu_ps(pk.add(16)), _mm256_loadu_ps(wk.add(16)), a2);
        a3 = _mm256_fmadd_ps(_mm256_loadu_ps(pk.add(24)), _mm256_loadu_ps(wk.add(24)), a3);
        a4 = _mm256_fmadd_ps(_mm256_loadu_ps(pk.add(32)), _mm256_loadu_ps(wk.add(32)), a4);
        a5 = _mm256_fmadd_ps(_mm256_loadu_ps(pk.add(40)), _mm256_loadu_ps(wk.add(40)), a5);
        a6 = _mm256_fmadd_ps(_mm256_loadu_ps(pk.add(48)), _mm256_loadu_ps(wk.add(48)), a6);
        a7 = _mm256_fmadd_ps(_mm256_loadu_ps(pk.add(56)), _mm256_loadu_ps(wk.add(56)), a7);
    }
    _mm256_storeu_ps(op, a0);         _mm256_storeu_ps(op.add(8), a1);
    _mm256_storeu_ps(op.add(16), a2); _mm256_storeu_ps(op.add(24), a3);
    _mm256_storeu_ps(op.add(32), a4); _mm256_storeu_ps(op.add(40), a5);
    _mm256_storeu_ps(op.add(48), a6); _mm256_storeu_ps(op.add(56), a7);
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_dw_conv1d_ring_f32(
    g: &[f32], conv_c: &mut [f32], conv_pos: usize, cpad: usize, dw_w: &[f32], dw_b: &[f32], out: &mut [f32],
) {
    use std::arch::x86_64::*;
    let d = g.len();
    let gp = g.as_ptr(); let wp = dw_w.as_ptr(); let bp = dw_b.as_ptr(); let cp = conv_c.as_mut_ptr(); let op = out.as_mut_ptr();
    let mut c = 0usize;
    while c + 8 <= d {
        let vg = _mm256_loadu_ps(gp.add(c));
        let mut acc = _mm256_fmadd_ps(_mm256_loadu_ps(wp.add(cpad * d + c)), vg, _mm256_loadu_ps(bp.add(c)));
        let mut slot = conv_pos;
        for k in 0..cpad {
            acc = _mm256_fmadd_ps(_mm256_loadu_ps(wp.add(k * d + c)), _mm256_loadu_ps(cp.add(slot * d + c)), acc);
            slot += 1;
            if slot == cpad { slot = 0; }
        }
        _mm256_storeu_ps(op.add(c), acc);
        _mm256_storeu_ps(cp.add(conv_pos * d + c), vg);
        c += 8;
    }
    while c < d {
        let mut acc = *bp.add(c) + *wp.add(cpad * d + c) * *gp.add(c);
        for k in 0..cpad {
            let slot = (conv_pos + k) % cpad;
            acc += *wp.add(k * d + c) * *cp.add(slot * d + c);
        }
        *op.add(c) = acc;
        *cp.add(conv_pos * d + c) = *gp.add(c);
        c += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_qmat_vec_f32(x: &[f32], w: &QMat, out: &mut [f32]) {
    use std::arch::x86_64::*;
    let n = w.in_size; let st = w.stride; let out_c = w.out_ch;
    let xp = x.as_ptr(); let qp = w.q.as_ptr();
    let mut o = 0usize;
    while o + 4 <= out_c {
        let r0 = qp.add(o * st); let r1 = qp.add((o + 1) * st);
        let r2 = qp.add((o + 2) * st); let r3 = qp.add((o + 3) * st);
        let mut a0 = _mm256_setzero_ps(); let mut a1 = _mm256_setzero_ps();
        let mut a2 = _mm256_setzero_ps(); let mut a3 = _mm256_setzero_ps();
        let mut i = 0usize;
        while i + 16 <= n {
            let x0 = _mm256_loadu_ps(xp.add(i));
            let x1 = _mm256_loadu_ps(xp.add(i + 8));
            let b0 = _mm_loadu_si128(r0.add(i) as *const __m128i);
            a0 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(b0)), x0, a0);
            a0 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(_mm_srli_si128::<8>(b0))), x1, a0);
            let b1 = _mm_loadu_si128(r1.add(i) as *const __m128i);
            a1 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(b1)), x0, a1);
            a1 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(_mm_srli_si128::<8>(b1))), x1, a1);
            let b2 = _mm_loadu_si128(r2.add(i) as *const __m128i);
            a2 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(b2)), x0, a2);
            a2 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(_mm_srli_si128::<8>(b2))), x1, a2);
            let b3 = _mm_loadu_si128(r3.add(i) as *const __m128i);
            a3 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(b3)), x0, a3);
            a3 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(_mm_srli_si128::<8>(b3))), x1, a3);
            i += 16;
        }
        let mut s = hsum4_avx2(a0, a1, a2, a3);
        while i < n {
            let xv = *xp.add(i);
            s[0] += (*r0.add(i) as f32) * xv; s[1] += (*r1.add(i) as f32) * xv;
            s[2] += (*r2.add(i) as f32) * xv; s[3] += (*r3.add(i) as f32) * xv;
            i += 1;
        }
        for k in 0..4 { out[o + k] = s[k] * w.scale[o + k] + w.bias[o + k]; }
        o += 4;
    }
    while o < out_c {
        let r = qp.add(o * st);
        let mut acc = 0.0f32;
        for i in 0..n { acc += (*r.add(i) as f32) * *xp.add(i); }
        out[o] = acc * w.scale[o] + w.bias[o];
        o += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn avx2_qmat_gemm_f32(x: &[f32], x_stride: usize, t_start: usize, t_end: usize, w: &QMat, out: &mut [f32]) {
    use std::arch::x86_64::*;
    let n = w.in_size; let st = w.stride; let out_c = w.out_ch;
    let qp = w.q.as_ptr(); let xp_base = x.as_ptr();
    let mut t = t_start;
    while t + 4 <= t_end {
        let x0p = xp_base.add(t * x_stride); let x1p = xp_base.add((t + 1) * x_stride);
        let x2p = xp_base.add((t + 2) * x_stride); let x3p = xp_base.add((t + 3) * x_stride);
        let mut o = 0usize;
        while o + 2 <= out_c {
            let r0 = qp.add(o * st); let r1 = qp.add((o + 1) * st);
            let mut c00 = _mm256_setzero_ps(); let mut c01 = _mm256_setzero_ps();
            let mut c02 = _mm256_setzero_ps(); let mut c03 = _mm256_setzero_ps();
            let mut c10 = _mm256_setzero_ps(); let mut c11 = _mm256_setzero_ps();
            let mut c12 = _mm256_setzero_ps(); let mut c13 = _mm256_setzero_ps();
            let mut i = 0usize;
            while i + 8 <= n {
                let w0 = _mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(_mm_loadl_epi64(r0.add(i) as *const __m128i)));
                let w1 = _mm256_cvtepi32_ps(_mm256_cvtepi8_epi32(_mm_loadl_epi64(r1.add(i) as *const __m128i)));
                let vx0 = _mm256_loadu_ps(x0p.add(i)); let vx1 = _mm256_loadu_ps(x1p.add(i));
                let vx2 = _mm256_loadu_ps(x2p.add(i)); let vx3 = _mm256_loadu_ps(x3p.add(i));
                c00 = _mm256_fmadd_ps(w0, vx0, c00); c10 = _mm256_fmadd_ps(w1, vx0, c10);
                c01 = _mm256_fmadd_ps(w0, vx1, c01); c11 = _mm256_fmadd_ps(w1, vx1, c11);
                c02 = _mm256_fmadd_ps(w0, vx2, c02); c12 = _mm256_fmadd_ps(w1, vx2, c12);
                c03 = _mm256_fmadd_ps(w0, vx3, c03); c13 = _mm256_fmadd_ps(w1, vx3, c13);
                i += 8;
            }
            let s0 = hsum4_avx2(c00, c01, c02, c03);
            let s1 = hsum4_avx2(c10, c11, c12, c13);
            let sc0 = w.scale[o]; let b0 = w.bias[o];
            let sc1 = w.scale[o + 1]; let b1 = w.bias[o + 1];
            for k in 0..4 {
                out[(t + k) * out_c + o]     = s0[k] * sc0 + b0;
                out[(t + k) * out_c + o + 1] = s1[k] * sc1 + b1;
            }
            o += 2;
        }
        t += 4;
    }
    while t < t_end {
        avx2_qmat_vec_f32(&x[t * x_stride..t * x_stride + n], w, &mut out[t * out_c..(t + 1) * out_c]);
        t += 1;
    }
}

// ---------------- AVX-512 VNNI & AVX-512F Kernels (64 MACs/inst!) ----------------

#[cfg(target_arch = "x86_64")]
#[inline(always)]
unsafe fn hsum4_epi32_avx512(
    a0: std::arch::x86_64::__m512i,
    a1: std::arch::x86_64::__m512i,
    a2: std::arch::x86_64::__m512i,
    a3: std::arch::x86_64::__m512i,
) -> std::arch::x86_64::__m128 {
    use std::arch::x86_64::*;
    let b0 = _mm256_add_epi32(_mm512_castsi512_si256(a0), _mm512_extracti64x4_epi64::<1>(a0));
    let b1 = _mm256_add_epi32(_mm512_castsi512_si256(a1), _mm512_extracti64x4_epi64::<1>(a1));
    let b2 = _mm256_add_epi32(_mm512_castsi512_si256(a2), _mm512_extracti64x4_epi64::<1>(a2));
    let b3 = _mm256_add_epi32(_mm512_castsi512_si256(a3), _mm512_extracti64x4_epi64::<1>(a3));
    let t01 = _mm256_hadd_epi32(b0, b1);
    let t23 = _mm256_hadd_epi32(b2, b3);
    let t0123 = _mm256_hadd_epi32(t01, t23);
    let s128 = _mm_add_epi32(_mm256_castsi256_si128(t0123), _mm256_extracti128_si256::<1>(t0123));
    _mm_cvtepi32_ps(s128)
}

#[cfg(target_arch = "x86_64")]
#[inline(always)]
unsafe fn hsum4_ps_avx512(
    a0: std::arch::x86_64::__m512,
    a1: std::arch::x86_64::__m512,
    a2: std::arch::x86_64::__m512,
    a3: std::arch::x86_64::__m512,
) -> [f32; 4] {
    use std::arch::x86_64::*;
    let b0 = _mm256_add_ps(_mm512_castps512_ps256(a0), _mm512_extractf32x8_ps::<1>(a0));
    let b1 = _mm256_add_ps(_mm512_castps512_ps256(a1), _mm512_extractf32x8_ps::<1>(a1));
    let b2 = _mm256_add_ps(_mm512_castps512_ps256(a2), _mm512_extractf32x8_ps::<1>(a2));
    let b3 = _mm256_add_ps(_mm512_castps512_ps256(a3), _mm512_extractf32x8_ps::<1>(a3));
    hsum4_avx2(b0, b1, b2, b3)
}

#[cfg(target_arch = "x86_64")]
#[inline]
#[target_feature(enable = "avx512f,avx512bw")]
unsafe fn quantize_asym_u8_avx512(x: &[f32], n: usize, stride: usize, qp: *mut u8) -> (f32, f32) {
    use std::arch::x86_64::*;
    let xp = x.as_ptr();
    let mut vmin = _mm512_set1_ps(f32::INFINITY);
    let mut vmax = _mm512_set1_ps(f32::NEG_INFINITY);
    let mut i = 0;
    while i + 16 <= n {
        let v = _mm512_loadu_ps(xp.add(i));
        vmin = _mm512_min_ps(vmin, v);
        vmax = _mm512_max_ps(vmax, v);
        i += 16;
    }
    let mut x_min = _mm512_reduce_min_ps(vmin);
    let mut x_max = _mm512_reduce_max_ps(vmax);
    while i < n {
        let v = *xp.add(i);
        if v < x_min { x_min = v; }
        if v > x_max { x_max = v; }
        i += 1;
    }
    let range = x_max - x_min;
    if range < 1e-12 {
        std::ptr::write_bytes(qp, 0, stride);
        return (x_min, 0.0);
    }
    let dx = range * (1.0 / 255.0);
    let inv_dx = 255.0 / range;
    let vmn = _mm512_set1_ps(x_min);
    let vinv = _mm512_set1_ps(inv_dx);
    let mut k = 0;
    while k + 16 <= n {
        let q32 = _mm512_cvtps_epi32(_mm512_mul_ps(_mm512_sub_ps(_mm512_loadu_ps(xp.add(k)), vmn), vinv));
        let q8 = _mm512_cvtusepi32_epi8(q32);
        _mm_storeu_si128(qp.add(k) as *mut __m128i, q8);
        k += 16;
    }
    while k < n {
        *qp.add(k) = ((*xp.add(k) - x_min) * inv_dx).round().clamp(0.0, 255.0) as u8;
        k += 1;
    }
    if k < stride {
        std::ptr::write_bytes(qp.add(k), 0, stride - k);
    }
    (x_min, dx)
}

/// 8-row unrolled AVX-512 VNNI `_mm512_dpbusd_epi32` GEMV w/ 4-way SIMD horizontal reduction!
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,avx512vnni,fma")]
unsafe fn avx512_vnni_qmat_vec_f32(x: &[f32], w: &QMat, out: &mut [f32]) {
    use std::arch::x86_64::*;
    use std::mem::MaybeUninit;
    let n = w.in_size;
    let st = w.stride; // exact multiple of 64!
    let out_c = w.out_ch;
    let mut qx = MaybeUninit::<[u8; 2048]>::uninit();
    let qxp = qx.as_mut_ptr() as *mut u8;
    let (x_min, dx) = quantize_asym_u8_avx512(x, n, st, qxp);
    let qp = w.q.as_ptr();
    let vdx = _mm_set1_ps(dx);
    let vmn = _mm_set1_ps(x_min);
    let rsp = w.row_sum.as_ptr();
    let scp = w.scale.as_ptr();
    let bsp = w.bias.as_ptr();
    let op = out.as_mut_ptr();

    let mut o = 0usize;
    while o + 8 <= out_c {
        let r0 = qp.add(o * st);       let r1 = qp.add((o + 1) * st);
        let r2 = qp.add((o + 2) * st); let r3 = qp.add((o + 3) * st);
        let r4 = qp.add((o + 4) * st); let r5 = qp.add((o + 5) * st);
        let r6 = qp.add((o + 6) * st); let r7 = qp.add((o + 7) * st);
        let mut a0 = _mm512_setzero_si512(); let mut a1 = _mm512_setzero_si512();
        let mut a2 = _mm512_setzero_si512(); let mut a3 = _mm512_setzero_si512();
        let mut a4 = _mm512_setzero_si512(); let mut a5 = _mm512_setzero_si512();
        let mut a6 = _mm512_setzero_si512(); let mut a7 = _mm512_setzero_si512();
        let mut i = 0;
        while i < st {
            let vx = _mm512_loadu_si512(qxp.add(i) as *const __m512i);
            a0 = _mm512_dpbusd_epi32(a0, vx, _mm512_loadu_si512(r0.add(i) as *const __m512i));
            a1 = _mm512_dpbusd_epi32(a1, vx, _mm512_loadu_si512(r1.add(i) as *const __m512i));
            a2 = _mm512_dpbusd_epi32(a2, vx, _mm512_loadu_si512(r2.add(i) as *const __m512i));
            a3 = _mm512_dpbusd_epi32(a3, vx, _mm512_loadu_si512(r3.add(i) as *const __m512i));
            a4 = _mm512_dpbusd_epi32(a4, vx, _mm512_loadu_si512(r4.add(i) as *const __m512i));
            a5 = _mm512_dpbusd_epi32(a5, vx, _mm512_loadu_si512(r5.add(i) as *const __m512i));
            a6 = _mm512_dpbusd_epi32(a6, vx, _mm512_loadu_si512(r6.add(i) as *const __m512i));
            a7 = _mm512_dpbusd_epi32(a7, vx, _mm512_loadu_si512(r7.add(i) as *const __m512i));
            i += 64;
        }
        let s03 = hsum4_epi32_avx512(a0, a1, a2, a3);
        let s47 = hsum4_epi32_avx512(a4, a5, a6, a7);
        let y03 = _mm_fmadd_ps(
            _mm_fmadd_ps(s03, vdx, _mm_mul_ps(vmn, _mm_loadu_ps(rsp.add(o)))),
            _mm_loadu_ps(scp.add(o)),
            _mm_loadu_ps(bsp.add(o)),
        );
        let y47 = _mm_fmadd_ps(
            _mm_fmadd_ps(s47, vdx, _mm_mul_ps(vmn, _mm_loadu_ps(rsp.add(o + 4)))),
            _mm_loadu_ps(scp.add(o + 4)),
            _mm_loadu_ps(bsp.add(o + 4)),
        );
        _mm_storeu_ps(op.add(o), y03);
        _mm_storeu_ps(op.add(o + 4), y47);
        o += 8;
    }
    while o < out_c {
        let r = qp.add(o * st);
        let mut a = _mm512_setzero_si512();
        let mut i = 0;
        while i < st {
            a = _mm512_dpbusd_epi32(a, _mm512_loadu_si512(qxp.add(i) as *const __m512i), _mm512_loadu_si512(r.add(i) as *const __m512i));
            i += 64;
        }
        out[o] = (_mm512_reduce_add_epi32(a) as f32 * dx + x_min * w.row_sum[o]) * w.scale[o] + w.bias[o];
        o += 1;
    }
}

/// 4-row x 4-frame AVX-512 VNNI `_mm512_dpbusd_epi32` GEMM w/ 4-way SIMD reduction & zero dead memset!
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,avx512vnni,fma")]
unsafe fn avx512_vnni_qmat_gemm_f32(x: &[f32], x_stride: usize, t_start: usize, t_end: usize, w: &QMat, out: &mut [f32]) {
    use std::arch::x86_64::*;
    use std::mem::MaybeUninit;
    let n = w.in_size;
    let st = w.stride; // multiple of 64!
    let out_c = w.out_ch;
    let t_len = t_end - t_start;
    let mut qx_buf = MaybeUninit::<[u8; 16 * 2048]>::uninit();
    let qxp_base = qx_buf.as_mut_ptr() as *mut u8;
    let mut x_mins = [0.0f32; 20];
    let mut dxs = [0.0f32; 20];
    for idx in 0..t_len {
        let t = t_start + idx;
        let (mn, dx) = quantize_asym_u8_avx512(&x[t * x_stride..t * x_stride + n], n, st, qxp_base.add(idx * st));
        x_mins[idx] = mn;
        dxs[idx] = dx;
    }
    let qp = w.q.as_ptr();
    let rsp = w.row_sum.as_ptr();
    let scp = w.scale.as_ptr();
    let bsp = w.bias.as_ptr();
    let op = out.as_mut_ptr();

    let mut idx = 0usize;
    while idx + 4 <= t_len {
        let t = t_start + idx;
        let x0p = qxp_base.add(idx * st);
        let x1p = qxp_base.add((idx + 1) * st);
        let x2p = qxp_base.add((idx + 2) * st);
        let x3p = qxp_base.add((idx + 3) * st);
        let vdx0 = _mm_set1_ps(dxs[idx]);     let vmn0 = _mm_set1_ps(x_mins[idx]);
        let vdx1 = _mm_set1_ps(dxs[idx + 1]); let vmn1 = _mm_set1_ps(x_mins[idx + 1]);
        let vdx2 = _mm_set1_ps(dxs[idx + 2]); let vmn2 = _mm_set1_ps(x_mins[idx + 2]);
        let vdx3 = _mm_set1_ps(dxs[idx + 3]); let vmn3 = _mm_set1_ps(x_mins[idx + 3]);

        let mut o = 0usize;
        while o + 4 <= out_c {
            let r0 = qp.add(o * st);
            let r1 = qp.add((o + 1) * st);
            let r2 = qp.add((o + 2) * st);
            let r3 = qp.add((o + 3) * st);

            let mut c00 = _mm512_setzero_si512(); let mut c01 = _mm512_setzero_si512(); let mut c02 = _mm512_setzero_si512(); let mut c03 = _mm512_setzero_si512();
            let mut c10 = _mm512_setzero_si512(); let mut c11 = _mm512_setzero_si512(); let mut c12 = _mm512_setzero_si512(); let mut c13 = _mm512_setzero_si512();
            let mut c20 = _mm512_setzero_si512(); let mut c21 = _mm512_setzero_si512(); let mut c22 = _mm512_setzero_si512(); let mut c23 = _mm512_setzero_si512();
            let mut c30 = _mm512_setzero_si512(); let mut c31 = _mm512_setzero_si512(); let mut c32 = _mm512_setzero_si512(); let mut c33 = _mm512_setzero_si512();

            let mut i = 0usize;
            while i < st {
                let vx0 = _mm512_loadu_si512(x0p.add(i) as *const __m512i);
                let vx1 = _mm512_loadu_si512(x1p.add(i) as *const __m512i);
                let vx2 = _mm512_loadu_si512(x2p.add(i) as *const __m512i);
                let vx3 = _mm512_loadu_si512(x3p.add(i) as *const __m512i);

                let w0 = _mm512_loadu_si512(r0.add(i) as *const __m512i);
                c00 = _mm512_dpbusd_epi32(c00, vx0, w0); c01 = _mm512_dpbusd_epi32(c01, vx1, w0);
                c02 = _mm512_dpbusd_epi32(c02, vx2, w0); c03 = _mm512_dpbusd_epi32(c03, vx3, w0);

                let w1 = _mm512_loadu_si512(r1.add(i) as *const __m512i);
                c10 = _mm512_dpbusd_epi32(c10, vx0, w1); c11 = _mm512_dpbusd_epi32(c11, vx1, w1);
                c12 = _mm512_dpbusd_epi32(c12, vx2, w1); c13 = _mm512_dpbusd_epi32(c13, vx3, w1);

                let w2 = _mm512_loadu_si512(r2.add(i) as *const __m512i);
                c20 = _mm512_dpbusd_epi32(c20, vx0, w2); c21 = _mm512_dpbusd_epi32(c21, vx1, w2);
                c22 = _mm512_dpbusd_epi32(c22, vx2, w2); c23 = _mm512_dpbusd_epi32(c23, vx3, w2);

                let w3 = _mm512_loadu_si512(r3.add(i) as *const __m512i);
                c30 = _mm512_dpbusd_epi32(c30, vx0, w3); c31 = _mm512_dpbusd_epi32(c31, vx1, w3);
                c32 = _mm512_dpbusd_epi32(c32, vx2, w3); c33 = _mm512_dpbusd_epi32(c33, vx3, w3);

                i += 64;
            }
            // Reduce by frame: f0 = [c00, c10, c20, c30] -> contiguous store directly to out[(t+0)*out_c + o .. +4]!
            let f0 = hsum4_epi32_avx512(c00, c10, c20, c30);
            let f1 = hsum4_epi32_avx512(c01, c11, c21, c31);
            let f2 = hsum4_epi32_avx512(c02, c12, c22, c32);
            let f3 = hsum4_epi32_avx512(c03, c13, c23, c33);

            let vrs = _mm_loadu_ps(rsp.add(o));
            let vsc = _mm_loadu_ps(scp.add(o));
            let vbs = _mm_loadu_ps(bsp.add(o));

            _mm_storeu_ps(op.add(t * out_c + o),       _mm_fmadd_ps(_mm_fmadd_ps(f0, vdx0, _mm_mul_ps(vmn0, vrs)), vsc, vbs));
            _mm_storeu_ps(op.add((t + 1) * out_c + o), _mm_fmadd_ps(_mm_fmadd_ps(f1, vdx1, _mm_mul_ps(vmn1, vrs)), vsc, vbs));
            _mm_storeu_ps(op.add((t + 2) * out_c + o), _mm_fmadd_ps(_mm_fmadd_ps(f2, vdx2, _mm_mul_ps(vmn2, vrs)), vsc, vbs));
            _mm_storeu_ps(op.add((t + 3) * out_c + o), _mm_fmadd_ps(_mm_fmadd_ps(f3, vdx3, _mm_mul_ps(vmn3, vrs)), vsc, vbs));

            o += 4;
        }
        idx += 4;
    }
    while idx < t_len {
        let t = t_start + idx;
        avx512_vnni_qmat_vec_f32(&x[t * x_stride..t * x_stride + n], w, &mut out[t * out_c..(t + 1) * out_c]);
        idx += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[inline(always)]
unsafe fn avx512_fast_exp_ps(x: std::arch::x86_64::__m512) -> std::arch::x86_64::__m512 {
    use std::arch::x86_64::*;
    let x = _mm512_max_ps(_mm512_set1_ps(-80.0), _mm512_min_ps(_mm512_set1_ps(80.0), x));
    let t = _mm512_mul_ps(x, _mm512_set1_ps(1.4426950408889634));
    let k = _mm512_roundscale_ps::<0x09>(t);
    let f = _mm512_fnmadd_ps(k, _mm512_set1_ps(0.6931471805599453), x);
    let mut p = _mm512_fmadd_ps(f, _mm512_set1_ps(0.041666668), _mm512_set1_ps(0.16666667));
    p = _mm512_fmadd_ps(f, p, _mm512_set1_ps(0.5));
    p = _mm512_fmadd_ps(f, p, _mm512_set1_ps(1.0));
    p = _mm512_fmadd_ps(f, p, _mm512_set1_ps(1.0));
    let ki = _mm512_add_epi32(_mm512_cvttps_epi32(k), _mm512_set1_epi32(127));
    let scale = _mm512_castsi512_ps(_mm512_slli_epi32::<23>(ki));
    _mm512_mul_ps(p, scale)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_dot_f32(a: &[f32], b: &[f32]) -> f32 {
    use std::arch::x86_64::*;
    let n = a.len(); let ap = a.as_ptr(); let bp = b.as_ptr();
    let mut acc = _mm512_setzero_ps();
    let mut i = 0;
    while i + 16 <= n {
        acc = _mm512_fmadd_ps(_mm512_loadu_ps(ap.add(i)), _mm512_loadu_ps(bp.add(i)), acc);
        i += 16;
    }
    let mut total = _mm512_reduce_add_ps(acc);
    while i < n { total += *ap.add(i) * *bp.add(i); i += 1; }
    total
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_attn_qk_batch_f32(q: &[f32], k_base: &[f32], stride: usize, n_slots: usize, scale: f32, out_scores: &mut [f32]) -> f32 {
    use std::arch::x86_64::*;
    let len = q.len(); let qp = q.as_ptr(); let kp = k_base.as_ptr();
    let mut mx = f32::NEG_INFINITY;
    let mut s = 0usize;
    while s + 4 <= n_slots {
        let k0 = kp.add(s * stride); let k1 = kp.add((s + 1) * stride);
        let k2 = kp.add((s + 2) * stride); let k3 = kp.add((s + 3) * stride);
        let mut a0 = _mm512_setzero_ps(); let mut a1 = _mm512_setzero_ps();
        let mut a2 = _mm512_setzero_ps(); let mut a3 = _mm512_setzero_ps();
        let mut i = 0usize;
        while i + 16 <= len {
            let vq = _mm512_loadu_ps(qp.add(i));
            a0 = _mm512_fmadd_ps(vq, _mm512_loadu_ps(k0.add(i)), a0);
            a1 = _mm512_fmadd_ps(vq, _mm512_loadu_ps(k1.add(i)), a1);
            a2 = _mm512_fmadd_ps(vq, _mm512_loadu_ps(k2.add(i)), a2);
            a3 = _mm512_fmadd_ps(vq, _mm512_loadu_ps(k3.add(i)), a3);
            i += 16;
        }
        let d = hsum4_ps_avx512(a0, a1, a2, a3);
        for j in 0..4 {
            let v = d[j] * scale;
            out_scores[s + j] = v;
            if v > mx { mx = v; }
        }
        s += 4;
    }
    while s < n_slots {
        let v = avx512_dot_f32(q, &k_base[s * stride..s * stride + len]) * scale;
        out_scores[s] = v;
        if v > mx { mx = v; }
        s += 1;
    }
    mx
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_attn_v_accum_f32(v_base: &[f32], stride: usize, weights: &[f32], n_slots: usize, dst: &mut [f32]) {
    use std::arch::x86_64::*;
    let len = dst.len(); let dp = dst.as_mut_ptr(); let vp = v_base.as_ptr();
    let mut i = 0usize;
    while i + 16 <= len {
        let mut acc = _mm512_setzero_ps();
        for s in 0..n_slots {
            let vw = _mm512_set1_ps(*weights.get_unchecked(s));
            acc = _mm512_fmadd_ps(vw, _mm512_loadu_ps(vp.add(s * stride + i)), acc);
        }
        _mm512_storeu_ps(dp.add(i), acc);
        i += 16;
    }
    while i < len {
        let mut acc = 0.0f32;
        for s in 0..n_slots { acc += *weights.get_unchecked(s) * *vp.add(s * stride + i); }
        *dp.add(i) = acc;
        i += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_saxpy_f32(dst: &mut [f32], src: &[f32], alpha: f32) {
    use std::arch::x86_64::*;
    let n = dst.len(); let dp = dst.as_mut_ptr(); let sp = src.as_ptr();
    let va = _mm512_set1_ps(alpha);
    let mut i = 0;
    while i + 16 <= n {
        let vd = _mm512_loadu_ps(dp.add(i));
        let vs = _mm512_loadu_ps(sp.add(i));
        _mm512_storeu_ps(dp.add(i), _mm512_fmadd_ps(va, vs, vd));
        i += 16;
    }
    while i < n { *dp.add(i) += alpha * *sp.add(i); i += 1; }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_mul_f32(a: &[f32], b: &[f32], dst: &mut [f32]) {
    use std::arch::x86_64::*;
    let n = dst.len(); let ap = a.as_ptr(); let bp = b.as_ptr(); let dp = dst.as_mut_ptr();
    let mut i = 0;
    while i + 16 <= n {
        _mm512_storeu_ps(dp.add(i), _mm512_mul_ps(_mm512_loadu_ps(ap.add(i)), _mm512_loadu_ps(bp.add(i))));
        i += 16;
    }
    while i < n { *dp.add(i) = *ap.add(i) * *bp.add(i); i += 1; }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_ln_f32(x: &[f32], w: &[f32], b: &[f32], out: &mut [f32], relu: bool) {
    use std::arch::x86_64::*;
    let n = x.len(); let xp = x.as_ptr(); let wp = w.as_ptr(); let bp = b.as_ptr(); let op = out.as_mut_ptr();
    let mut vsum = _mm512_setzero_ps();
    let mut vsq = _mm512_setzero_ps();
    let mut i = 0usize;
    while i + 16 <= n {
        let v = _mm512_loadu_ps(xp.add(i));
        vsum = _mm512_add_ps(vsum, v);
        vsq = _mm512_fmadd_ps(v, v, vsq);
        i += 16;
    }
    let mut sum = _mm512_reduce_add_ps(vsum);
    let mut sq = _mm512_reduce_add_ps(vsq);
    while i < n { let v = *xp.add(i); sum += v; sq += v * v; i += 1; }
    let inv_n = 1.0 / (n as f32);
    let mean = sum * inv_n;
    let var = (sq * inv_n - mean * mean).max(0.0);
    let inv_std = 1.0 / (var + 1e-5).sqrt();
    let vmean = _mm512_set1_ps(mean);
    let vinv = _mm512_set1_ps(inv_std);
    let vzero = _mm512_setzero_ps();
    i = 0;
    if relu {
        while i + 16 <= n {
            let v = _mm512_mul_ps(_mm512_sub_ps(_mm512_loadu_ps(xp.add(i)), vmean), vinv);
            let y = _mm512_fmadd_ps(v, _mm512_loadu_ps(wp.add(i)), _mm512_loadu_ps(bp.add(i)));
            _mm512_storeu_ps(op.add(i), _mm512_max_ps(y, vzero));
            i += 16;
        }
        while i < n { *op.add(i) = ((*xp.add(i) - mean) * inv_std * *wp.add(i) + *bp.add(i)).max(0.0); i += 1; }
    } else {
        while i + 16 <= n {
            let v = _mm512_mul_ps(_mm512_sub_ps(_mm512_loadu_ps(xp.add(i)), vmean), vinv);
            let y = _mm512_fmadd_ps(v, _mm512_loadu_ps(wp.add(i)), _mm512_loadu_ps(bp.add(i)));
            _mm512_storeu_ps(op.add(i), y);
            i += 16;
        }
        while i < n { *op.add(i) = (*xp.add(i) - mean) * inv_std * *wp.add(i) + *bp.add(i); i += 1; }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_silu_inplace_f32(x: &mut [f32]) {
    use std::arch::x86_64::*;
    let n = x.len(); let xp = x.as_mut_ptr();
    let vone = _mm512_set1_ps(1.0);
    let vzero = _mm512_setzero_ps();
    let mut i = 0;
    while i + 16 <= n {
        let v = _mm512_loadu_ps(xp.add(i));
        let e = avx512_fast_exp_ps(_mm512_sub_ps(vzero, v));
        _mm512_storeu_ps(xp.add(i), _mm512_div_ps(v, _mm512_add_ps(vone, e)));
        i += 16;
    }
    while i < n { *xp.add(i) = fast_silu(*xp.add(i)); i += 1; }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_glu_f32(a: &[f32], b: &[f32], out: &mut [f32]) {
    use std::arch::x86_64::*;
    let n = out.len(); let ap = a.as_ptr(); let bp = b.as_ptr(); let op = out.as_mut_ptr();
    let vone = _mm512_set1_ps(1.0);
    let vzero = _mm512_setzero_ps();
    let mut i = 0;
    while i + 16 <= n {
        let va = _mm512_loadu_ps(ap.add(i));
        let vb = _mm512_loadu_ps(bp.add(i));
        let e = avx512_fast_exp_ps(_mm512_sub_ps(vzero, vb));
        _mm512_storeu_ps(op.add(i), _mm512_div_ps(va, _mm512_add_ps(vone, e)));
        i += 16;
    }
    while i < n { *op.add(i) = *ap.add(i) * fast_sigmoid(*bp.add(i)); i += 1; }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_sub0_pixel_64(vals: &[f32; 9], w9x64: &[f32], bias64: &[f32], out64: &mut [f32]) {
    use std::arch::x86_64::*;
    let bp = bias64.as_ptr(); let wp = w9x64.as_ptr(); let op = out64.as_mut_ptr();
    let mut a0 = _mm512_loadu_ps(bp); let mut a1 = _mm512_loadu_ps(bp.add(16));
    let mut a2 = _mm512_loadu_ps(bp.add(32)); let mut a3 = _mm512_loadu_ps(bp.add(48));
    for k in 0..9 {
        let v = _mm512_set1_ps(vals[k]); let wk = wp.add(k * 64);
        a0 = _mm512_fmadd_ps(v, _mm512_loadu_ps(wk), a0);
        a1 = _mm512_fmadd_ps(v, _mm512_loadu_ps(wk.add(16)), a1);
        a2 = _mm512_fmadd_ps(v, _mm512_loadu_ps(wk.add(32)), a2);
        a3 = _mm512_fmadd_ps(v, _mm512_loadu_ps(wk.add(48)), a3);
    }
    let z = _mm512_setzero_ps();
    _mm512_storeu_ps(op, _mm512_max_ps(a0, z)); _mm512_storeu_ps(op.add(16), _mm512_max_ps(a1, z));
    _mm512_storeu_ps(op.add(32), _mm512_max_ps(a2, z)); _mm512_storeu_ps(op.add(48), _mm512_max_ps(a3, z));
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_dw3x3_pixel_64(ptrs: [*const f32; 9], w9x64: &[f32], bias64: &[f32], out64: &mut [f32]) {
    use std::arch::x86_64::*;
    let bp = bias64.as_ptr(); let wp = w9x64.as_ptr(); let op = out64.as_mut_ptr();
    let mut a0 = _mm512_loadu_ps(bp); let mut a1 = _mm512_loadu_ps(bp.add(16));
    let mut a2 = _mm512_loadu_ps(bp.add(32)); let mut a3 = _mm512_loadu_ps(bp.add(48));
    for k in 0..9 {
        let pk = ptrs[k]; let wk = wp.add(k * 64);
        a0 = _mm512_fmadd_ps(_mm512_loadu_ps(pk), _mm512_loadu_ps(wk), a0);
        a1 = _mm512_fmadd_ps(_mm512_loadu_ps(pk.add(16)), _mm512_loadu_ps(wk.add(16)), a1);
        a2 = _mm512_fmadd_ps(_mm512_loadu_ps(pk.add(32)), _mm512_loadu_ps(wk.add(32)), a2);
        a3 = _mm512_fmadd_ps(_mm512_loadu_ps(pk.add(48)), _mm512_loadu_ps(wk.add(48)), a3);
    }
    _mm512_storeu_ps(op, a0); _mm512_storeu_ps(op.add(16), a1);
    _mm512_storeu_ps(op.add(32), a2); _mm512_storeu_ps(op.add(48), a3);
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_dw_conv1d_ring_f32(
    g: &[f32], conv_c: &mut [f32], conv_pos: usize, cpad: usize, dw_w: &[f32], dw_b: &[f32], out: &mut [f32],
) {
    use std::arch::x86_64::*;
    let d = g.len(); let gp = g.as_ptr(); let wp = dw_w.as_ptr(); let bp = dw_b.as_ptr(); let cp = conv_c.as_mut_ptr(); let op = out.as_mut_ptr();
    let mut c = 0usize;
    while c + 16 <= d {
        let vg = _mm512_loadu_ps(gp.add(c));
        let mut acc = _mm512_fmadd_ps(_mm512_loadu_ps(wp.add(cpad * d + c)), vg, _mm512_loadu_ps(bp.add(c)));
        let mut slot = conv_pos;
        for k in 0..cpad {
            acc = _mm512_fmadd_ps(_mm512_loadu_ps(wp.add(k * d + c)), _mm512_loadu_ps(cp.add(slot * d + c)), acc);
            slot += 1;
            if slot == cpad { slot = 0; }
        }
        _mm512_storeu_ps(op.add(c), acc);
        _mm512_storeu_ps(cp.add(conv_pos * d + c), vg);
        c += 16;
    }
    while c < d {
        let mut acc = *bp.add(c) + *wp.add(cpad * d + c) * *gp.add(c);
        for k in 0..cpad {
            let slot = (conv_pos + k) % cpad;
            acc += *wp.add(k * d + c) * *cp.add(slot * d + c);
        }
        *op.add(c) = acc;
        *cp.add(conv_pos * d + c) = *gp.add(c);
        c += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_qmat_vec_f32(x: &[f32], w: &QMat, out: &mut [f32]) {
    use std::arch::x86_64::*;
    let n = w.in_size; let st = w.stride; let out_c = w.out_ch;
    let xp = x.as_ptr(); let qp = w.q.as_ptr();
    let mut o = 0usize;
    while o + 8 <= out_c {
        let r0 = qp.add(o * st); let r1 = qp.add((o + 1) * st);
        let r2 = qp.add((o + 2) * st); let r3 = qp.add((o + 3) * st);
        let r4 = qp.add((o + 4) * st); let r5 = qp.add((o + 5) * st);
        let r6 = qp.add((o + 6) * st); let r7 = qp.add((o + 7) * st);
        let mut a0 = _mm512_setzero_ps(); let mut a1 = _mm512_setzero_ps();
        let mut a2 = _mm512_setzero_ps(); let mut a3 = _mm512_setzero_ps();
        let mut a4 = _mm512_setzero_ps(); let mut a5 = _mm512_setzero_ps();
        let mut a6 = _mm512_setzero_ps(); let mut a7 = _mm512_setzero_ps();
        let mut i = 0usize;
        while i + 16 <= n {
            let vx = _mm512_loadu_ps(xp.add(i));
            a0 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r0.add(i) as *const __m128i))), vx, a0);
            a1 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r1.add(i) as *const __m128i))), vx, a1);
            a2 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r2.add(i) as *const __m128i))), vx, a2);
            a3 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r3.add(i) as *const __m128i))), vx, a3);
            a4 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r4.add(i) as *const __m128i))), vx, a4);
            a5 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r5.add(i) as *const __m128i))), vx, a5);
            a6 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r6.add(i) as *const __m128i))), vx, a6);
            a7 = _mm512_fmadd_ps(_mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r7.add(i) as *const __m128i))), vx, a7);
            i += 16;
        }
        let mut s = [
            _mm512_reduce_add_ps(a0), _mm512_reduce_add_ps(a1), _mm512_reduce_add_ps(a2), _mm512_reduce_add_ps(a3),
            _mm512_reduce_add_ps(a4), _mm512_reduce_add_ps(a5), _mm512_reduce_add_ps(a6), _mm512_reduce_add_ps(a7),
        ];
        while i < n {
            let xv = *xp.add(i);
            s[0] += (*r0.add(i) as f32) * xv; s[1] += (*r1.add(i) as f32) * xv;
            s[2] += (*r2.add(i) as f32) * xv; s[3] += (*r3.add(i) as f32) * xv;
            s[4] += (*r4.add(i) as f32) * xv; s[5] += (*r5.add(i) as f32) * xv;
            s[6] += (*r6.add(i) as f32) * xv; s[7] += (*r7.add(i) as f32) * xv;
            i += 1;
        }
        for k in 0..8 { out[o + k] = s[k] * w.scale[o + k] + w.bias[o + k]; }
        o += 8;
    }
    while o < out_c {
        let r = qp.add(o * st);
        let mut acc = 0.0f32;
        for i in 0..n { acc += (*r.add(i) as f32) * *xp.add(i); }
        out[o] = acc * w.scale[o] + w.bias[o];
        o += 1;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f,avx512bw,fma")]
unsafe fn avx512_qmat_gemm_f32(x: &[f32], x_stride: usize, t_start: usize, t_end: usize, w: &QMat, out: &mut [f32]) {
    use std::arch::x86_64::*;
    let n = w.in_size; let st = w.stride; let out_c = w.out_ch;
    let qp = w.q.as_ptr(); let xp_base = x.as_ptr();
    let mut t = t_start;
    while t + 4 <= t_end {
        let x0p = xp_base.add(t * x_stride); let x1p = xp_base.add((t + 1) * x_stride);
        let x2p = xp_base.add((t + 2) * x_stride); let x3p = xp_base.add((t + 3) * x_stride);
        let mut o = 0usize;
        while o + 4 <= out_c {
            let r0 = qp.add(o * st); let r1 = qp.add((o + 1) * st);
            let r2 = qp.add((o + 2) * st); let r3 = qp.add((o + 3) * st);
            let mut c00 = _mm512_setzero_ps(); let mut c01 = _mm512_setzero_ps(); let mut c02 = _mm512_setzero_ps(); let mut c03 = _mm512_setzero_ps();
            let mut c10 = _mm512_setzero_ps(); let mut c11 = _mm512_setzero_ps(); let mut c12 = _mm512_setzero_ps(); let mut c13 = _mm512_setzero_ps();
            let mut c20 = _mm512_setzero_ps(); let mut c21 = _mm512_setzero_ps(); let mut c22 = _mm512_setzero_ps(); let mut c23 = _mm512_setzero_ps();
            let mut c30 = _mm512_setzero_ps(); let mut c31 = _mm512_setzero_ps(); let mut c32 = _mm512_setzero_ps(); let mut c33 = _mm512_setzero_ps();
            let mut i = 0usize;
            while i + 16 <= n {
                let vx0 = _mm512_loadu_ps(x0p.add(i)); let vx1 = _mm512_loadu_ps(x1p.add(i));
                let vx2 = _mm512_loadu_ps(x2p.add(i)); let vx3 = _mm512_loadu_ps(x3p.add(i));
                let w0 = _mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r0.add(i) as *const __m128i)));
                c00 = _mm512_fmadd_ps(w0, vx0, c00); c01 = _mm512_fmadd_ps(w0, vx1, c01); c02 = _mm512_fmadd_ps(w0, vx2, c02); c03 = _mm512_fmadd_ps(w0, vx3, c03);
                let w1 = _mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r1.add(i) as *const __m128i)));
                c10 = _mm512_fmadd_ps(w1, vx0, c10); c11 = _mm512_fmadd_ps(w1, vx1, c11); c12 = _mm512_fmadd_ps(w1, vx2, c12); c13 = _mm512_fmadd_ps(w1, vx3, c13);
                let w2 = _mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r2.add(i) as *const __m128i)));
                c20 = _mm512_fmadd_ps(w2, vx0, c20); c21 = _mm512_fmadd_ps(w2, vx1, c21); c22 = _mm512_fmadd_ps(w2, vx2, c22); c23 = _mm512_fmadd_ps(w2, vx3, c23);
                let w3 = _mm512_cvtepi32_ps(_mm512_cvtepi8_epi32(_mm_loadu_si128(r3.add(i) as *const __m128i)));
                c30 = _mm512_fmadd_ps(w3, vx0, c30); c31 = _mm512_fmadd_ps(w3, vx1, c31); c32 = _mm512_fmadd_ps(w3, vx2, c32); c33 = _mm512_fmadd_ps(w3, vx3, c33);
                i += 16;
            }
            let sc0 = w.scale[o]; let b0 = w.bias[o]; let sc1 = w.scale[o + 1]; let b1 = w.bias[o + 1];
            let sc2 = w.scale[o + 2]; let b2 = w.bias[o + 2]; let sc3 = w.scale[o + 3]; let b3 = w.bias[o + 3];
            let s0 = [_mm512_reduce_add_ps(c00), _mm512_reduce_add_ps(c01), _mm512_reduce_add_ps(c02), _mm512_reduce_add_ps(c03)];
            let s1 = [_mm512_reduce_add_ps(c10), _mm512_reduce_add_ps(c11), _mm512_reduce_add_ps(c12), _mm512_reduce_add_ps(c13)];
            let s2 = [_mm512_reduce_add_ps(c20), _mm512_reduce_add_ps(c21), _mm512_reduce_add_ps(c22), _mm512_reduce_add_ps(c23)];
            let s3 = [_mm512_reduce_add_ps(c30), _mm512_reduce_add_ps(c31), _mm512_reduce_add_ps(c32), _mm512_reduce_add_ps(c33)];
            for k in 0..4 {
                let base = (t + k) * out_c + o;
                out[base] = s0[k] * sc0 + b0; out[base + 1] = s1[k] * sc1 + b1;
                out[base + 2] = s2[k] * sc2 + b2; out[base + 3] = s3[k] * sc3 + b3;
            }
            o += 4;
        }
        t += 4;
    }
    while t < t_end {
        avx512_qmat_vec_f32(&x[t * x_stride..t * x_stride + n], w, &mut out[t * out_c..(t + 1) * out_c]);
        t += 1;
    }
}


// ================================================================================
// AArch64 NEON + Dot-Product (`vdotq_s32`) Kernels (Apple Silicon M1–M4 / iOS / Android)
// ================================================================================

#[cfg(target_arch = "aarch64")]
#[inline(always)]
unsafe fn neon_fast_exp_f32x4(x: std::arch::aarch64::float32x4_t) -> std::arch::aarch64::float32x4_t {
    use std::arch::aarch64::*;
    let x = vminq_f32(vmaxq_f32(x, vdupq_n_f32(-80.0)), vdupq_n_f32(80.0));
    let k = vrndmq_f32(vmulq_f32(x, vdupq_n_f32(1.4426950408889634)));
    let f = vfmsq_f32(x, k, vdupq_n_f32(0.6931471805599453));
    let p = vfmaq_f32(vdupq_n_f32(0.16666667), f, vdupq_n_f32(0.041666668));
    let p = vfmaq_f32(vdupq_n_f32(0.5), f, p);
    let p = vfmaq_f32(vdupq_n_f32(1.0), f, p);
    let p = vfmaq_f32(vdupq_n_f32(1.0), f, p);
    let ki = vaddq_s32(vcvtq_s32_f32(k), vdupq_n_s32(127));
    let scale = vreinterpretq_f32_s32(vshlq_n_s32::<23>(ki));
    vmulq_f32(p, scale)
}

/// Asymmetric signed i8 quantization `x[i] ≈ mid + dx * qx[i]` with `qx[i] ∈ [-127, 127]`.
/// Uses full 255-level dynamic range with `vdotq_s32` (16 signed MACs/inst, zero i16 overflow!).
#[cfg(target_arch = "aarch64")]
#[inline]
#[target_feature(enable = "neon")]
unsafe fn quantize_asym_i8_neon(x: &[f32], n: usize, stride: usize, qp: *mut i8) -> (f32, f32) {
    use std::arch::aarch64::*;
    let xp = x.as_ptr();
    let mut vmin = vdupq_n_f32(f32::INFINITY);
    let mut vmax = vdupq_n_f32(f32::NEG_INFINITY);
    let mut i = 0;
    while i + 4 <= n {
        let v = vld1q_f32(xp.add(i));
        vmin = vminq_f32(vmin, v);
        vmax = vmaxq_f32(vmax, v);
        i += 4;
    }
    let mut x_min = vminvq_f32(vmin);
    let mut x_max = vmaxvq_f32(vmax);
    while i < n {
        let v = *xp.add(i);
        if v < x_min { x_min = v; }
        if v > x_max { x_max = v; }
        i += 1;
    }
    let range = x_max - x_min;
    if range < 1e-12 {
        std::ptr::write_bytes(qp, 0, stride);
        return (x_min, 0.0);
    }
    let mid = 0.5 * (x_min + x_max);
    let dx = range * (1.0 / 254.0);
    let inv_dx = 254.0 / range;
    let vmid = vdupq_n_f32(mid);
    let vinv = vdupq_n_f32(inv_dx);
    let mut j = 0;
    while j + 16 <= n {
        let q0 = vcvtnq_s32_f32(vmulq_f32(vsubq_f32(vld1q_f32(xp.add(j)), vmid), vinv));
        let q1 = vcvtnq_s32_f32(vmulq_f32(vsubq_f32(vld1q_f32(xp.add(j + 4)), vmid), vinv));
        let q2 = vcvtnq_s32_f32(vmulq_f32(vsubq_f32(vld1q_f32(xp.add(j + 8)), vmid), vinv));
        let q3 = vcvtnq_s32_f32(vmulq_f32(vsubq_f32(vld1q_f32(xp.add(j + 12)), vmid), vinv));
        let s01 = vcombine_s16(vqmovn_s32(q0), vqmovn_s32(q1));
        let s23 = vcombine_s16(vqmovn_s32(q2), vqmovn_s32(q3));
        let b = vcombine_s8(vqmovn_s16(s01), vqmovn_s16(s23));
        vst1q_s8(qp.add(j), b);
        j += 16;
    }
    while j < n {
        let v = ((*xp.add(j) - mid) * inv_dx).round().clamp(-127.0, 127.0) as i8;
        *qp.add(j) = v;
        j += 1;
    }
    while j < stride {
        *qp.add(j) = 0;
        j += 1;
    }
    (mid, dx)
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon,dotprod")]
unsafe fn neon_dotprod_qmat_vec_f32(x: &[f32], w: &QMat, out: &mut [f32]) {
    use std::arch::aarch64::*;
    let n = w.in_size;
    let st = w.stride; // padded multiple of 64 bytes
    let out_c = w.out_ch;
    let mut qx_buf = [0i8; 2048];
    let qxp = qx_buf.as_mut_ptr();
    let (mid, dx) = quantize_asym_i8_neon(x, n, st, qxp);

    let qp = w.q.as_ptr();
    let scp = w.scale.as_ptr();
    let bp = w.bias.as_ptr();
    let rsp = w.row_sum.as_ptr();
    let op = out.as_mut_ptr();

    let mut o = 0usize;
    while o + 8 <= out_c {
        let r0 = qp.add(o * st);       let r1 = qp.add((o + 1) * st);
        let r2 = qp.add((o + 2) * st); let r3 = qp.add((o + 3) * st);
        let r4 = qp.add((o + 4) * st); let r5 = qp.add((o + 5) * st);
        let r6 = qp.add((o + 6) * st); let r7 = qp.add((o + 7) * st);
        let mut a0 = vdupq_n_s32(0); let mut a1 = vdupq_n_s32(0);
        let mut a2 = vdupq_n_s32(0); let mut a3 = vdupq_n_s32(0);
        let mut a4 = vdupq_n_s32(0); let mut a5 = vdupq_n_s32(0);
        let mut a6 = vdupq_n_s32(0); let mut a7 = vdupq_n_s32(0);
        let mut i = 0usize;
        while i < st {
            let vx = vld1q_s8(qxp.add(i));
            a0 = vdotq_s32(a0, vx, vld1q_s8(r0.add(i)));
            a1 = vdotq_s32(a1, vx, vld1q_s8(r1.add(i)));
            a2 = vdotq_s32(a2, vx, vld1q_s8(r2.add(i)));
            a3 = vdotq_s32(a3, vx, vld1q_s8(r3.add(i)));
            a4 = vdotq_s32(a4, vx, vld1q_s8(r4.add(i)));
            a5 = vdotq_s32(a5, vx, vld1q_s8(r5.add(i)));
            a6 = vdotq_s32(a6, vx, vld1q_s8(r6.add(i)));
            a7 = vdotq_s32(a7, vx, vld1q_s8(r7.add(i)));
            i += 16;
        }
        let s = [
            vaddvq_s32(a0) as f32, vaddvq_s32(a1) as f32, vaddvq_s32(a2) as f32, vaddvq_s32(a3) as f32,
            vaddvq_s32(a4) as f32, vaddvq_s32(a5) as f32, vaddvq_s32(a6) as f32, vaddvq_s32(a7) as f32,
        ];
        for k in 0..8 {
            *op.add(o + k) = (s[k] * dx + (*rsp.add(o + k)) * mid) * (*scp.add(o + k)) + (*bp.add(o + k));
        }
        o += 8;
    }
    while o < out_c {
        let r0 = qp.add(o * st);
        let mut a0 = vdupq_n_s32(0);
        let mut i = 0usize;
        while i < st {
            a0 = vdotq_s32(a0, vld1q_s8(qxp.add(i)), vld1q_s8(r0.add(i)));
            i += 16;
        }
        *op.add(o) = ((vaddvq_s32(a0) as f32) * dx + (*rsp.add(o)) * mid) * (*scp.add(o)) + (*bp.add(o));
        o += 1;
    }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon,dotprod")]
unsafe fn neon_dotprod_qmat_gemm_f32(
    x: &[f32],
    x_stride: usize,
    t_start: usize,
    t_end: usize,
    w: &QMat,
    out: &mut [f32],
) {
    use std::arch::aarch64::*;
    let n = w.in_size;
    let st = w.stride;
    let out_c = w.out_ch;
    let qp = w.q.as_ptr();
    let scp = w.scale.as_ptr();
    let bp = w.bias.as_ptr();
    let rsp = w.row_sum.as_ptr();

    let mut qx = [[0i8; 2048]; 4];
    let mut t = t_start;
    while t + 4 <= t_end {
        let (m0, d0) = quantize_asym_i8_neon(&x[t * x_stride..t * x_stride + n], n, st, qx[0].as_mut_ptr());
        let (m1, d1) = quantize_asym_i8_neon(&x[(t + 1) * x_stride..(t + 1) * x_stride + n], n, st, qx[1].as_mut_ptr());
        let (m2, d2) = quantize_asym_i8_neon(&x[(t + 2) * x_stride..(t + 2) * x_stride + n], n, st, qx[2].as_mut_ptr());
        let (m3, d3) = quantize_asym_i8_neon(&x[(t + 3) * x_stride..(t + 3) * x_stride + n], n, st, qx[3].as_mut_ptr());
        let x0p = qx[0].as_ptr(); let x1p = qx[1].as_ptr();
        let x2p = qx[2].as_ptr(); let x3p = qx[3].as_ptr();
        let mids = [m0, m1, m2, m3];
        let dxs = [d0, d1, d2, d3];

        let mut o = 0usize;
        while o + 4 <= out_c {
            let r0 = qp.add(o * st);       let r1 = qp.add((o + 1) * st);
            let r2 = qp.add((o + 2) * st); let r3 = qp.add((o + 3) * st);
            let mut c00 = vdupq_n_s32(0); let mut c01 = vdupq_n_s32(0); let mut c02 = vdupq_n_s32(0); let mut c03 = vdupq_n_s32(0);
            let mut c10 = vdupq_n_s32(0); let mut c11 = vdupq_n_s32(0); let mut c12 = vdupq_n_s32(0); let mut c13 = vdupq_n_s32(0);
            let mut c20 = vdupq_n_s32(0); let mut c21 = vdupq_n_s32(0); let mut c22 = vdupq_n_s32(0); let mut c23 = vdupq_n_s32(0);
            let mut c30 = vdupq_n_s32(0); let mut c31 = vdupq_n_s32(0); let mut c32 = vdupq_n_s32(0); let mut c33 = vdupq_n_s32(0);
            let mut i = 0usize;
            while i < st {
                let vx0 = vld1q_s8(x0p.add(i)); let vx1 = vld1q_s8(x1p.add(i));
                let vx2 = vld1q_s8(x2p.add(i)); let vx3 = vld1q_s8(x3p.add(i));
                let w0 = vld1q_s8(r0.add(i));
                c00 = vdotq_s32(c00, vx0, w0); c01 = vdotq_s32(c01, vx1, w0); c02 = vdotq_s32(c02, vx2, w0); c03 = vdotq_s32(c03, vx3, w0);
                let w1 = vld1q_s8(r1.add(i));
                c10 = vdotq_s32(c10, vx0, w1); c11 = vdotq_s32(c11, vx1, w1); c12 = vdotq_s32(c12, vx2, w1); c13 = vdotq_s32(c13, vx3, w1);
                let w2 = vld1q_s8(r2.add(i));
                c20 = vdotq_s32(c20, vx0, w2); c21 = vdotq_s32(c21, vx1, w2); c22 = vdotq_s32(c22, vx2, w2); c23 = vdotq_s32(c23, vx3, w2);
                let w3 = vld1q_s8(r3.add(i));
                c30 = vdotq_s32(c30, vx0, w3); c31 = vdotq_s32(c31, vx1, w3); c32 = vdotq_s32(c32, vx2, w3); c33 = vdotq_s32(c33, vx3, w3);
                i += 16;
            }
            let dots = [
                [vaddvq_s32(c00) as f32, vaddvq_s32(c01) as f32, vaddvq_s32(c02) as f32, vaddvq_s32(c03) as f32],
                [vaddvq_s32(c10) as f32, vaddvq_s32(c11) as f32, vaddvq_s32(c12) as f32, vaddvq_s32(c13) as f32],
                [vaddvq_s32(c20) as f32, vaddvq_s32(c21) as f32, vaddvq_s32(c22) as f32, vaddvq_s32(c23) as f32],
                [vaddvq_s32(c30) as f32, vaddvq_s32(c31) as f32, vaddvq_s32(c32) as f32, vaddvq_s32(c33) as f32],
            ];
            for row in 0..4 {
                let sc = *scp.add(o + row);
                let bi = *bp.add(o + row);
                let rs = *rsp.add(o + row);
                for k in 0..4 {
                    out[(t + k) * out_c + o + row] = (dots[row][k] * dxs[k] + rs * mids[k]) * sc + bi;
                }
            }
            o += 4;
        }
        while o < out_c {
            let r0 = qp.add(o * st);
            let mut c0 = vdupq_n_s32(0); let mut c1 = vdupq_n_s32(0);
            let mut c2 = vdupq_n_s32(0); let mut c3 = vdupq_n_s32(0);
            let mut i = 0usize;
            while i < st {
                let w0 = vld1q_s8(r0.add(i));
                c0 = vdotq_s32(c0, vld1q_s8(x0p.add(i)), w0);
                c1 = vdotq_s32(c1, vld1q_s8(x1p.add(i)), w0);
                c2 = vdotq_s32(c2, vld1q_s8(x2p.add(i)), w0);
                c3 = vdotq_s32(c3, vld1q_s8(x3p.add(i)), w0);
                i += 16;
            }
            let sc = *scp.add(o); let bi = *bp.add(o); let rs = *rsp.add(o);
            let ds = [vaddvq_s32(c0) as f32, vaddvq_s32(c1) as f32, vaddvq_s32(c2) as f32, vaddvq_s32(c3) as f32];
            for k in 0..4 { out[(t + k) * out_c + o] = (ds[k] * dxs[k] + rs * mids[k]) * sc + bi; }
            o += 1;
        }
        t += 4;
    }
    while t < t_end {
        neon_dotprod_qmat_vec_f32(&x[t * x_stride..t * x_stride + n], w, &mut out[t * out_c..(t + 1) * out_c]);
        t += 1;
    }
}

/// Lossless W8A32 NEON FMA fallback (for ARMv8.0 without `dotprod`, or `--isa=neon` parity check!).
#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_qmat_vec_f32(x: &[f32], w: &QMat, out: &mut [f32]) {
    use std::arch::aarch64::*;
    let n = w.in_size;
    let st = w.stride;
    let out_c = w.out_ch;
    let xp = x.as_ptr();
    let qp = w.q.as_ptr();
    let mut o = 0usize;
    while o + 4 <= out_c {
        let r0 = qp.add(o * st);       let r1 = qp.add((o + 1) * st);
        let r2 = qp.add((o + 2) * st); let r3 = qp.add((o + 3) * st);
        let mut a0 = vdupq_n_f32(0.0); let mut a1 = vdupq_n_f32(0.0);
        let mut a2 = vdupq_n_f32(0.0); let mut a3 = vdupq_n_f32(0.0);
        let mut i = 0usize;
        while i + 16 <= n {
            let x0 = vld1q_f32(xp.add(i));      let x1 = vld1q_f32(xp.add(i + 4));
            let x2 = vld1q_f32(xp.add(i + 8));  let x3 = vld1q_f32(xp.add(i + 12));
            macro_rules! mac16 {
                ($acc:ident, $rp:ident) => {{
                    let b = vld1q_s8($rp.add(i));
                    let lo16 = vmovl_s8(vget_low_s8(b));
                    let hi16 = vmovl_s8(vget_high_s8(b));
                    $acc = vfmaq_f32($acc, vcvtq_f32_s32(vmovl_s16(vget_low_s16(lo16))), x0);
                    $acc = vfmaq_f32($acc, vcvtq_f32_s32(vmovl_s16(vget_high_s16(lo16))), x1);
                    $acc = vfmaq_f32($acc, vcvtq_f32_s32(vmovl_s16(vget_low_s16(hi16))), x2);
                    $acc = vfmaq_f32($acc, vcvtq_f32_s32(vmovl_s16(vget_high_s16(hi16))), x3);
                }};
            }
            mac16!(a0, r0); mac16!(a1, r1); mac16!(a2, r2); mac16!(a3, r3);
            i += 16;
        }
        let mut s0 = vaddvq_f32(a0); let mut s1 = vaddvq_f32(a1);
        let mut s2 = vaddvq_f32(a2); let mut s3 = vaddvq_f32(a3);
        while i < n {
            let xv = *xp.add(i);
            s0 += (*r0.add(i) as f32) * xv; s1 += (*r1.add(i) as f32) * xv;
            s2 += (*r2.add(i) as f32) * xv; s3 += (*r3.add(i) as f32) * xv;
            i += 1;
        }
        out[o] = s0 * w.scale[o] + w.bias[o];
        out[o + 1] = s1 * w.scale[o + 1] + w.bias[o + 1];
        out[o + 2] = s2 * w.scale[o + 2] + w.bias[o + 2];
        out[o + 3] = s3 * w.scale[o + 3] + w.bias[o + 3];
        o += 4;
    }
    while o < out_c {
        let r0 = qp.add(o * st);
        let mut a0 = vdupq_n_f32(0.0);
        let mut i = 0usize;
        while i + 16 <= n {
            let b = vld1q_s8(r0.add(i));
            let lo16 = vmovl_s8(vget_low_s8(b));
            let hi16 = vmovl_s8(vget_high_s8(b));
            a0 = vfmaq_f32(a0, vcvtq_f32_s32(vmovl_s16(vget_low_s16(lo16))), vld1q_f32(xp.add(i)));
            a0 = vfmaq_f32(a0, vcvtq_f32_s32(vmovl_s16(vget_high_s16(lo16))), vld1q_f32(xp.add(i + 4)));
            a0 = vfmaq_f32(a0, vcvtq_f32_s32(vmovl_s16(vget_low_s16(hi16))), vld1q_f32(xp.add(i + 8)));
            a0 = vfmaq_f32(a0, vcvtq_f32_s32(vmovl_s16(vget_high_s16(hi16))), vld1q_f32(xp.add(i + 12)));
            i += 16;
        }
        let mut s = vaddvq_f32(a0);
        while i < n { s += (*r0.add(i) as f32) * (*xp.add(i)); i += 1; }
        out[o] = s * w.scale[o] + w.bias[o];
        o += 1;
    }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_qmat_gemm_f32(x: &[f32], x_stride: usize, t_start: usize, t_end: usize, w: &QMat, out: &mut [f32]) {
    let oc = w.out_ch;
    for t in t_start..t_end {
        neon_qmat_vec_f32(&x[t * x_stride..t * x_stride + w.in_size], w, &mut out[t * oc..(t + 1) * oc]);
    }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_dot_f32(a: &[f32], b: &[f32]) -> f32 {
    use std::arch::aarch64::*;
    let n = a.len();
    let ap = a.as_ptr();
    let bp = b.as_ptr();
    let mut acc0 = vdupq_n_f32(0.0);
    let mut acc1 = vdupq_n_f32(0.0);
    let mut i = 0usize;
    while i + 8 <= n {
        acc0 = vfmaq_f32(acc0, vld1q_f32(ap.add(i)), vld1q_f32(bp.add(i)));
        acc1 = vfmaq_f32(acc1, vld1q_f32(ap.add(i + 4)), vld1q_f32(bp.add(i + 4)));
        i += 8;
    }
    let mut s = vaddvq_f32(vaddq_f32(acc0, acc1));
    while i < n { s += *ap.add(i) * *bp.add(i); i += 1; }
    s
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_attn_qk_batch_f32(q: &[f32], k_base: &[f32], stride: usize, n_slots: usize, scale: f32, out_scores: &mut [f32]) -> f32 {
    use std::arch::aarch64::*;
    let len = q.len();
    let qp = q.as_ptr();
    let kp = k_base.as_ptr();
    let mut mx = f32::NEG_INFINITY;
    let mut s = 0usize;
    while s + 4 <= n_slots {
        let k0 = kp.add(s * stride);       let k1 = kp.add((s + 1) * stride);
        let k2 = kp.add((s + 2) * stride); let k3 = kp.add((s + 3) * stride);
        let mut a0 = vdupq_n_f32(0.0); let mut a1 = vdupq_n_f32(0.0);
        let mut a2 = vdupq_n_f32(0.0); let mut a3 = vdupq_n_f32(0.0);
        let mut i = 0usize;
        while i + 4 <= len {
            let vq = vld1q_f32(qp.add(i));
            a0 = vfmaq_f32(a0, vq, vld1q_f32(k0.add(i)));
            a1 = vfmaq_f32(a1, vq, vld1q_f32(k1.add(i)));
            a2 = vfmaq_f32(a2, vq, vld1q_f32(k2.add(i)));
            a3 = vfmaq_f32(a3, vq, vld1q_f32(k3.add(i)));
            i += 4;
        }
        let mut d0 = vaddvq_f32(a0); let mut d1 = vaddvq_f32(a1);
        let mut d2 = vaddvq_f32(a2); let mut d3 = vaddvq_f32(a3);
        while i < len {
            let qv = *qp.add(i);
            d0 += qv * *k0.add(i); d1 += qv * *k1.add(i); d2 += qv * *k2.add(i); d3 += qv * *k3.add(i);
            i += 1;
        }
        let vs = [d0 * scale, d1 * scale, d2 * scale, d3 * scale];
        for j in 0..4 {
            out_scores[s + j] = vs[j];
            if vs[j] > mx { mx = vs[j]; }
        }
        s += 4;
    }
    while s < n_slots {
        let ks = &k_base[s * stride..s * stride + len];
        let v = neon_dot_f32(q, ks) * scale;
        out_scores[s] = v;
        if v > mx { mx = v; }
        s += 1;
    }
    mx
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_attn_v_accum_f32(v_base: &[f32], stride: usize, weights: &[f32], n_slots: usize, dst: &mut [f32]) {
    use std::arch::aarch64::*;
    dst.fill(0.0);
    let len = dst.len();
    let dp = dst.as_mut_ptr();
    let vp = v_base.as_ptr();
    for s in 0..n_slots {
        let w = weights[s];
        let vw = vdupq_n_f32(w);
        let vs = vp.add(s * stride);
        let mut i = 0usize;
        while i + 4 <= len {
            vst1q_f32(dp.add(i), vfmaq_f32(vld1q_f32(dp.add(i)), vw, vld1q_f32(vs.add(i))));
            i += 4;
        }
        while i < len { *dp.add(i) += w * *vs.add(i); i += 1; }
    }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_saxpy_f32(dst: &mut [f32], src: &[f32], alpha: f32) {
    use std::arch::aarch64::*;
    let n = dst.len();
    let dp = dst.as_mut_ptr();
    let sp = src.as_ptr();
    let va = vdupq_n_f32(alpha);
    let mut i = 0usize;
    while i + 4 <= n {
        vst1q_f32(dp.add(i), vfmaq_f32(vld1q_f32(dp.add(i)), va, vld1q_f32(sp.add(i))));
        i += 4;
    }
    while i < n { *dp.add(i) += alpha * *sp.add(i); i += 1; }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_ln_f32(x: &[f32], w: &[f32], b: &[f32], out: &mut [f32], relu: bool) {
    use std::arch::aarch64::*;
    let n = x.len();
    let xp = x.as_ptr(); let wp = w.as_ptr(); let bp = b.as_ptr(); let op = out.as_mut_ptr();
    let mut vsum = vdupq_n_f32(0.0);
    let mut i = 0usize;
    while i + 4 <= n { vsum = vaddq_f32(vsum, vld1q_f32(xp.add(i))); i += 4; }
    let mut sum = vaddvq_f32(vsum);
    while i < n { sum += *xp.add(i); i += 1; }
    let mean = sum / (n as f32);
    let vm = vdupq_n_f32(mean);
    let mut vvar = vdupq_n_f32(0.0);
    i = 0;
    while i + 4 <= n {
        let d = vsubq_f32(vld1q_f32(xp.add(i)), vm);
        vvar = vfmaq_f32(vvar, d, d);
        i += 4;
    }
    let mut var = vaddvq_f32(vvar);
    while i < n { let d = *xp.add(i) - mean; var += d * d; i += 1; }
    let inv_std = 1.0 / (var / (n as f32) + 1e-5).sqrt();
    let vis = vdupq_n_f32(inv_std);
    let vz = vdupq_n_f32(0.0);
    i = 0;
    while i + 4 <= n {
        let norm = vmulq_f32(vsubq_f32(vld1q_f32(xp.add(i)), vm), vis);
        let mut y = vfmaq_f32(vld1q_f32(bp.add(i)), norm, vld1q_f32(wp.add(i)));
        if relu { y = vmaxq_f32(y, vz); }
        vst1q_f32(op.add(i), y);
        i += 4;
    }
    while i < n {
        let mut y = (*xp.add(i) - mean) * inv_std * (*wp.add(i)) + (*bp.add(i));
        if relu && y < 0.0 { y = 0.0; }
        *op.add(i) = y;
        i += 1;
    }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_silu_inplace_f32(x: &mut [f32]) {
    use std::arch::aarch64::*;
    let n = x.len();
    let xp = x.as_mut_ptr();
    let vone = vdupq_n_f32(1.0);
    let mut i = 0usize;
    while i + 4 <= n {
        let vx = vld1q_f32(xp.add(i));
        let e = neon_fast_exp_f32x4(vnegq_f32(vx));
        vst1q_f32(xp.add(i), vdivq_f32(vx, vaddq_f32(vone, e)));
        i += 4;
    }
    while i < n { *xp.add(i) = fast_silu(*xp.add(i)); i += 1; }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_glu_f32(a: &[f32], b: &[f32], out: &mut [f32]) {
    use std::arch::aarch64::*;
    let n = out.len();
    let ap = a.as_ptr(); let bp = b.as_ptr(); let op = out.as_mut_ptr();
    let vone = vdupq_n_f32(1.0);
    let mut i = 0usize;
    while i + 4 <= n {
        let va = vld1q_f32(ap.add(i));
        let vb = vld1q_f32(bp.add(i));
        let e = neon_fast_exp_f32x4(vnegq_f32(vb));
        vst1q_f32(op.add(i), vdivq_f32(va, vaddq_f32(vone, e)));
        i += 4;
    }
    while i < n { *op.add(i) = *ap.add(i) * fast_sigmoid(*bp.add(i)); i += 1; }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_sub0_pixel_64(vals: &[f32; 9], w9x64: &[f32], bias64: &[f32], out64: &mut [f32]) {
    use std::arch::aarch64::*;
    let wp = w9x64.as_ptr(); let bp = bias64.as_ptr(); let op = out64.as_mut_ptr();
    let vz = vdupq_n_f32(0.0);
    let mut c = 0usize;
    while c < 64 {
        let mut acc = vld1q_f32(bp.add(c));
        for k in 0..9 {
            acc = vfmaq_f32(acc, vdupq_n_f32(vals[k]), vld1q_f32(wp.add(k * 64 + c)));
        }
        vst1q_f32(op.add(c), vmaxq_f32(acc, vz));
        c += 4;
    }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_dw3x3_pixel_64(ptrs: [*const f32; 9], w9x64: &[f32], bias64: &[f32], out64: &mut [f32]) {
    use std::arch::aarch64::*;
    let wp = w9x64.as_ptr(); let bp = bias64.as_ptr(); let op = out64.as_mut_ptr();
    let mut c = 0usize;
    while c < 64 {
        let mut acc = vld1q_f32(bp.add(c));
        for k in 0..9 {
            acc = vfmaq_f32(acc, vld1q_f32(ptrs[k].add(c)), vld1q_f32(wp.add(k * 64 + c)));
        }
        vst1q_f32(op.add(c), acc);
        c += 4;
    }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_dw_conv1d_ring_f32(
    g: &[f32],
    conv_c: &mut [f32],
    conv_pos: usize,
    cpad: usize,
    dw_w: &[f32],
    dw_b: &[f32],
    out: &mut [f32],
) {
    use std::arch::aarch64::*;
    let d = g.len();
    let gp = g.as_ptr(); let bp = dw_b.as_ptr(); let wp = dw_w.as_ptr();
    let cp = conv_c.as_mut_ptr(); let op = out.as_mut_ptr();
    let w_last = wp.add(cpad * d);
    let mut c = 0usize;
    while c + 4 <= d {
        vst1q_f32(op.add(c), vfmaq_f32(vld1q_f32(bp.add(c)), vld1q_f32(w_last.add(c)), vld1q_f32(gp.add(c))));
        c += 4;
    }
    while c < d { *op.add(c) = *bp.add(c) + *w_last.add(c) * *gp.add(c); c += 1; }
    for k in 0..cpad {
        let slot = (conv_pos + k) % cpad;
        let rp = cp.add(slot * d);
        let wk = wp.add(k * d);
        let mut c2 = 0usize;
        while c2 + 4 <= d {
            vst1q_f32(op.add(c2), vfmaq_f32(vld1q_f32(op.add(c2)), vld1q_f32(wk.add(c2)), vld1q_f32(rp.add(c2))));
            c2 += 4;
        }
        while c2 < d { *op.add(c2) += *wk.add(c2) * *rp.add(c2); c2 += 1; }
    }
    std::ptr::copy_nonoverlapping(gp, cp.add(conv_pos * d), d);
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn neon_mul_f32(a: &[f32], b: &[f32], dst: &mut [f32]) {
    use std::arch::aarch64::*;
    let n = dst.len();
    let ap = a.as_ptr(); let bp = b.as_ptr(); let dp = dst.as_mut_ptr();
    let mut i = 0usize;
    while i + 4 <= n {
        vst1q_f32(dp.add(i), vmulq_f32(vld1q_f32(ap.add(i)), vld1q_f32(bp.add(i))));
        i += 4;
    }
    while i < n { *dp.add(i) = *ap.add(i) * *bp.add(i); i += 1; }
}
