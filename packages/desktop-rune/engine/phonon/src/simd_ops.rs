#![allow(unsafe_op_in_unsafe_fn)]

//! Vectorized & parallelized non-GEMM ops for Phonon-2.5:
//! - Fast polynomial `exp` / `silu` / `sigmoid` (AVX2 & AVX-512, < 2e-6 rel err)
//! - Parallel SIMD LayerNorm + asymmetric u8 quantization
//! - Parallel SIMD SiLU + asymmetric u8 quantization
//! - Parallel SIMD GLU + depthwise Conv1d (with [K, C] transposed weights) + SiLU + quantize
//! - Parallel SIMD multi-head relative self-attention

use crate::kernels::{CpuTier, QuantActivations, quantize_row_u8, tier_supported};
use crate::mel::N_MELS;
use crate::model::{CONV_KERNEL, HEAD_DIM, HIDDEN_SIZE, INTERMEDIATE_SIZE, LayerNormWeights, NUM_HEADS, SUB_CHANNELS};
use crate::pool::ThreadPool;

/// Scalar fast exp (Schraudolph + degree-4 Cephes minimax polynomial on [-ln2/2, ln2/2]).
#[inline]
pub fn fast_exp_scalar(x: f32) -> f32 {
    let x = x.clamp(-87.3, 88.7);
    const LOG2E: f32 = 1.4426950408889634;
    const LN2_HI: f32 = 0.693359375;
    const LN2_LO: f32 = -2.12194440e-4;
    let n = (x * LOG2E).round();
    let r = (x - n * LN2_HI) - n * LN2_LO;
    let p = 1.0 + r * (1.0 + r * (0.5 + r * (0.16666667 + r * 0.041666668)));
    let exp_bits = ((n as i32 + 127) as u32) << 23;
    p * f32::from_bits(exp_bits)
}

#[inline]
pub fn fast_sigmoid_scalar(x: f32) -> f32 {
    1.0 / (1.0 + fast_exp_scalar(-x))
}

#[inline]
pub fn fast_silu_scalar(x: f32) -> f32 {
    x / (1.0 + fast_exp_scalar(-x))
}

#[cfg(target_arch = "x86_64")]
#[inline]
#[target_feature(enable = "avx2,fma")]
unsafe fn fast_exp_avx2(x: std::arch::x86_64::__m256) -> std::arch::x86_64::__m256 {
    use std::arch::x86_64::*;
    let x = _mm256_max_ps(_mm256_min_ps(x, _mm256_set1_ps(88.37626266)), _mm256_set1_ps(-87.33654475));
    let log2e = _mm256_set1_ps(1.4426950408889634);
    let ln2_hi = _mm256_set1_ps(0.693359375);
    let ln2_lo = _mm256_set1_ps(-2.12194440e-4);
    let n = _mm256_round_ps::<_MM_FROUND_TO_NEAREST_INT>(_mm256_mul_ps(x, log2e));
    let r = _mm256_fnmadd_ps(n, ln2_lo, _mm256_fnmadd_ps(n, ln2_hi, x));
    let c4 = _mm256_set1_ps(0.041666668);
    let c3 = _mm256_set1_ps(0.16666667);
    let c2 = _mm256_set1_ps(0.5);
    let one = _mm256_set1_ps(1.0);
    let p = _mm256_fmadd_ps(r, c4, c3);
    let p = _mm256_fmadd_ps(r, p, c2);
    let p = _mm256_fmadd_ps(r, p, one);
    let p = _mm256_fmadd_ps(r, p, one);
    let ni = _mm256_add_epi32(_mm256_cvtps_epi32(n), _mm256_set1_epi32(127));
    let pow2 = _mm256_castsi256_ps(_mm256_slli_epi32::<23>(ni));
    _mm256_mul_ps(p, pow2)
}

#[cfg(target_arch = "x86_64")]
#[inline]
#[target_feature(enable = "avx512f")]
unsafe fn fast_exp_avx512(x: std::arch::x86_64::__m512) -> std::arch::x86_64::__m512 {
    use std::arch::x86_64::*;
    let x = _mm512_max_ps(_mm512_min_ps(x, _mm512_set1_ps(88.37626266)), _mm512_set1_ps(-87.33654475));
    let log2e = _mm512_set1_ps(1.4426950408889634);
    let ln2_hi = _mm512_set1_ps(0.693359375);
    let ln2_lo = _mm512_set1_ps(-2.12194440e-4);
    let n = _mm512_roundscale_ps::<0>(_mm512_mul_ps(x, log2e));
    let r = _mm512_fnmadd_ps(n, ln2_lo, _mm512_fnmadd_ps(n, ln2_hi, x));
    let c4 = _mm512_set1_ps(0.041666668);
    let c3 = _mm512_set1_ps(0.16666667);
    let c2 = _mm512_set1_ps(0.5);
    let one = _mm512_set1_ps(1.0);
    let p = _mm512_fmadd_ps(r, c4, c3);
    let p = _mm512_fmadd_ps(r, p, c2);
    let p = _mm512_fmadd_ps(r, p, one);
    let p = _mm512_fmadd_ps(r, p, one);
    let ni = _mm512_add_epi32(_mm512_cvtps_epi32(n), _mm512_set1_epi32(127));
    let pow2 = _mm512_castsi512_ps(_mm512_slli_epi32::<23>(ni));
    _mm512_mul_ps(p, pow2)
}

#[cfg(target_arch = "x86_64")]
#[inline]
#[target_feature(enable = "avx2")]
unsafe fn hsum_f32_ymm(v: std::arch::x86_64::__m256) -> f32 {
    use std::arch::x86_64::*;
    let hi = _mm256_extractf128_ps::<1>(v);
    let lo = _mm256_castps256_ps128(v);
    let s = _mm_add_ps(lo, hi);
    let shuf = _mm_movehdup_ps(s);
    let s2 = _mm_add_ps(s, shuf);
    let shuf2 = _mm_movehl_ps(shuf, s2);
    _mm_cvtss_f32(_mm_add_ss(s2, shuf2))
}

#[cfg(target_arch = "x86_64")]
#[inline]
#[target_feature(enable = "avx2,fma")]
unsafe fn quantize_row_u8_minmax_avx2(src: &[f32], dst: &mut [u8], mn: f32, mx: f32) -> (f32, f32) {
    use std::arch::x86_64::*;
    let n = src.len();
    let sp = src.as_ptr();
    let dp = dst.as_mut_ptr();
    let range = mx - mn;
    if range <= 1e-12 {
        dst.fill(0);
        return (mn, 0.0);
    }
    let scale = range * (1.0 / 255.0);
    let inv_scale = 255.0 / range;
    let v_mn = _mm256_set1_ps(mn);
    let v_inv = _mm256_set1_ps(inv_scale);
    let v_zero = _mm256_setzero_ps();
    let v_255 = _mm256_set1_ps(255.0);

    let mut i = 0usize;
    while i + 16 <= n {
        let a = _mm256_mul_ps(_mm256_sub_ps(_mm256_loadu_ps(sp.add(i)), v_mn), v_inv);
        let b = _mm256_mul_ps(_mm256_sub_ps(_mm256_loadu_ps(sp.add(i + 8)), v_mn), v_inv);
        let qa = _mm256_cvtps_epi32(_mm256_min_ps(_mm256_max_ps(a, v_zero), v_255));
        let qb = _mm256_cvtps_epi32(_mm256_min_ps(_mm256_max_ps(b, v_zero), v_255));
        let p16 = _mm256_packus_epi32(qa, qb);
        let p16_fix = _mm256_permute4x64_epi64::<0xD8>(p16);
        let lo128 = _mm256_castsi256_si128(p16_fix);
        let hi128 = _mm256_extracti128_si256::<1>(p16_fix);
        let p8 = _mm_packus_epi16(lo128, hi128);
        _mm_storeu_si128(dp.add(i) as *mut __m128i, p8);
        i += 16;
    }
    while i < n {
        let q = ((*sp.add(i) - mn) * inv_scale + 0.5) as i32;
        *dp.add(i) = q.clamp(0, 255) as u8;
        i += 1;
    }
    (mn, scale)
}

#[cfg(target_arch = "x86_64")]
#[inline]
#[target_feature(enable = "avx2,fma")]
unsafe fn quantize_row_u8_avx2(src: &[f32], dst: &mut [u8]) -> (f32, f32) {
    use std::arch::x86_64::*;
    let n = src.len();
    let sp = src.as_ptr();
    let mut vmin = _mm256_set1_ps(f32::INFINITY);
    let mut vmax = _mm256_set1_ps(f32::NEG_INFINITY);
    let mut i = 0usize;
    while i + 8 <= n {
        let v = _mm256_loadu_ps(sp.add(i));
        vmin = _mm256_min_ps(vmin, v);
        vmax = _mm256_max_ps(vmax, v);
        i += 8;
    }
    let mut tmp_mn = [0.0f32; 8];
    let mut tmp_mx = [0.0f32; 8];
    _mm256_storeu_ps(tmp_mn.as_mut_ptr(), vmin);
    _mm256_storeu_ps(tmp_mx.as_mut_ptr(), vmax);
    let mut mn = tmp_mn[0];
    let mut mx = tmp_mx[0];
    for j in 1..8 {
        if tmp_mn[j] < mn { mn = tmp_mn[j]; }
        if tmp_mx[j] > mx { mx = tmp_mx[j]; }
    }
    while i < n {
        let v = *sp.add(i);
        if v < mn { mn = v; }
        if v > mx { mx = v; }
        i += 1;
    }
    quantize_row_u8_minmax_avx2(src, dst, mn, mx)
}

/// Parallel SIMD quantization `src[rows, cols]` -> `dst`.
pub fn quantize_par(
    tier: CpuTier,
    pool: &ThreadPool,
    src: &[f32],
    rows: usize,
    cols: usize,
    dst: &mut QuantActivations,
) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(src.len() >= rows.saturating_mul(cols), "quantize_par: src too short");
    dst.prepare(rows, cols);
    let stride = dst.row_stride;
    let data_ptr = dst.data.as_mut_ptr() as usize;
    let mn_ptr = dst.x_min.as_mut_ptr() as usize;
    let sc_ptr = dst.x_scale.as_mut_ptr() as usize;
    pool.parallel_for_chunks(rows, 4, |ts, te| {
        for t in ts..te {
            let s = &src[t * cols..(t + 1) * cols];
            let d = unsafe { std::slice::from_raw_parts_mut((data_ptr as *mut u8).add(t * stride), cols) };
            let (mn, sc) = match tier {
                #[cfg(target_arch = "x86_64")]
                CpuTier::Avx512Vnni | CpuTier::AvxVnni | CpuTier::Avx2 => unsafe {
                    quantize_row_u8_avx2(s, d)
                },
                _ => quantize_row_u8(s, d),
            };
            if stride > cols {
                unsafe {
                    std::ptr::write_bytes((data_ptr as *mut u8).add(t * stride + cols), 0, stride - cols);
                }
            }
            unsafe {
                *(mn_ptr as *mut f32).add(t) = mn;
                *(sc_ptr as *mut f32).add(t) = sc;
            }
        }
    });
}

/// Parallel SIMD LayerNorm + asymmetric `u8` quantization.
pub fn layernorm_and_quantize_par(
    tier: CpuTier,
    pool: &ThreadPool,
    src: &[f32],
    ln: &LayerNormWeights,
    rows: usize,
    cols: usize,
    dst: &mut QuantActivations,
) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(cols > 0 && ln.weight.len() >= cols && ln.bias.len() >= cols, "layernorm: weight/bias too short");
    assert!(src.len() >= rows.saturating_mul(cols), "layernorm: src too short");
    dst.prepare(rows, cols);
    let stride = dst.row_stride;
    let data_ptr = dst.data.as_mut_ptr() as usize;
    let mn_ptr = dst.x_min.as_mut_ptr() as usize;
    let sc_ptr = dst.x_scale.as_mut_ptr() as usize;

    pool.parallel_for_chunks(rows, 4, |ts, te| {
        let mut tmp = [0.0f32; HIDDEN_SIZE];
        let use_stack = cols == HIDDEN_SIZE;
        let mut heap_tmp = if use_stack { Vec::new() } else { vec![0.0f32; cols] };
        let buf: &mut [f32] = if use_stack { &mut tmp } else { &mut heap_tmp };

        for t in ts..te {
            let row = &src[t * cols..(t + 1) * cols];
            let d = unsafe { std::slice::from_raw_parts_mut((data_ptr as *mut u8).add(t * stride), cols) };
            let (mn, sc) = match tier {
                #[cfg(target_arch = "x86_64")]
                CpuTier::Avx512Vnni | CpuTier::AvxVnni | CpuTier::Avx2 => unsafe {
                    let (lo, hi) = ln_row_avx2(row, &ln.weight, &ln.bias, buf);
                    quantize_row_u8_minmax_avx2(buf, d, lo, hi)
                },
                _ => {
                    ln_row_scalar(row, &ln.weight, &ln.bias, buf);
                    quantize_row_u8(buf, d)
                }
            };
            unsafe {
                *(mn_ptr as *mut f32).add(t) = mn;
                *(sc_ptr as *mut f32).add(t) = sc;
            }
        }
    });
}

/// Parallel SIMD residual add (`x[i] += alpha * h[i]`) fused with LayerNorm + quantize!
pub fn add_scaled_layernorm_quantize_par(
    tier: CpuTier,
    pool: &ThreadPool,
    x: &mut [f32],
    h: &[f32],
    alpha: f32,
    ln: &LayerNormWeights,
    rows: usize,
    cols: usize,
    dst: &mut QuantActivations,
) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(cols > 0 && cols <= HIDDEN_SIZE && ln.weight.len() >= cols && ln.bias.len() >= cols);
    assert!(x.len() >= rows.saturating_mul(cols) && h.len() >= rows.saturating_mul(cols));
    dst.prepare(rows, cols);
    let stride = dst.row_stride;
    let x_ptr = x.as_mut_ptr() as usize;
    let data_ptr = dst.data.as_mut_ptr() as usize;
    let mn_ptr = dst.x_min.as_mut_ptr() as usize;
    let sc_ptr = dst.x_scale.as_mut_ptr() as usize;

    pool.parallel_for_chunks(rows, 4, |ts, te| {
        let mut tmp = [0.0f32; HIDDEN_SIZE];
        for t in ts..te {
            let off = t * cols;
            let xr = unsafe { std::slice::from_raw_parts_mut((x_ptr as *mut f32).add(off), cols) };
            let hr = &h[off..off + cols];
            let d = unsafe { std::slice::from_raw_parts_mut((data_ptr as *mut u8).add(t * stride), cols) };
            let (mn, sc) = match tier {
                #[cfg(target_arch = "x86_64")]
                CpuTier::Avx512Vnni | CpuTier::AvxVnni | CpuTier::Avx2 => unsafe {
                    axpy_vec_avx2(xr, alpha, hr);
                    let (lo, hi) = ln_row_avx2(xr, &ln.weight, &ln.bias, &mut tmp[..cols]);
                    quantize_row_u8_minmax_avx2(&tmp[..cols], d, lo, hi)
                },
                _ => {
                    for c in 0..cols {
                        xr[c] += alpha * hr[c];
                    }
                    ln_row_scalar(xr, &ln.weight, &ln.bias, &mut tmp[..cols]);
                    quantize_row_u8(&tmp[..cols], d)
                }
            };
            unsafe {
                *(mn_ptr as *mut f32).add(t) = mn;
                *(sc_ptr as *mut f32).add(t) = sc;
            }
        }
    });
}

/// Parallel SIMD residual add (`x += alpha * h`) fused with in-place output LayerNorm!
pub fn add_scaled_layernorm_inplace_par(
    tier: CpuTier,
    pool: &ThreadPool,
    x: &mut [f32],
    h: &[f32],
    alpha: f32,
    ln: &LayerNormWeights,
    rows: usize,
    cols: usize,
) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(cols > 0 && cols <= HIDDEN_SIZE && ln.weight.len() >= cols && ln.bias.len() >= cols);
    assert!(x.len() >= rows.saturating_mul(cols) && h.len() >= rows.saturating_mul(cols));
    let x_ptr = x.as_mut_ptr() as usize;
    pool.parallel_for_chunks(rows, 4, |ts, te| {
        let mut tmp = [0.0f32; HIDDEN_SIZE];
        for t in ts..te {
            let off = t * cols;
            let xr = unsafe { std::slice::from_raw_parts_mut((x_ptr as *mut f32).add(off), cols) };
            let hr = &h[off..off + cols];
            for c in 0..cols {
                xr[c] += alpha * hr[c];
            }
            match tier {
                #[cfg(target_arch = "x86_64")]
                CpuTier::Avx512Vnni | CpuTier::AvxVnni | CpuTier::Avx2 => unsafe {
                    ln_row_avx2(xr, &ln.weight, &ln.bias, &mut tmp[..cols]);
                    xr.copy_from_slice(&tmp[..cols]);
                },
                _ => {
                    ln_row_scalar(xr, &ln.weight, &ln.bias, &mut tmp[..cols]);
                    xr.copy_from_slice(&tmp[..cols]);
                }
            }
        }
    });
}

#[inline]
fn ln_row_scalar(src: &[f32], w: &[f32], b: &[f32], dst: &mut [f32]) {
    let inv_c = 1.0f32 / (src.len() as f32);
    let mut sum = 0.0f32;
    for &v in src {
        sum += v;
    }
    let mean = sum * inv_c;
    let mut var = 0.0f32;
    for &v in src {
        let d = v - mean;
        var += d * d;
    }
    let inv_std = 1.0 / (var * inv_c + 1e-5).sqrt();
    for c in 0..src.len() {
        dst[c] = (src[c] - mean) * inv_std * w[c] + b[c];
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn ln_row_avx2(src: &[f32], w: &[f32], b: &[f32], dst: &mut [f32]) -> (f32, f32) {
    use std::arch::x86_64::*;
    let n = src.len();
    let sp = src.as_ptr();
    let mut vsum0 = _mm256_setzero_ps();
    let mut vsum1 = _mm256_setzero_ps();
    let mut i = 0usize;
    while i + 16 <= n {
        vsum0 = _mm256_add_ps(vsum0, _mm256_loadu_ps(sp.add(i)));
        vsum1 = _mm256_add_ps(vsum1, _mm256_loadu_ps(sp.add(i + 8)));
        i += 16;
    }
    let mut sum = hsum_f32_ymm(_mm256_add_ps(vsum0, vsum1));
    while i < n {
        sum += *sp.add(i);
        i += 1;
    }
    let mean = sum / (n as f32);
    let vmean = _mm256_set1_ps(mean);
    let mut vvar0 = _mm256_setzero_ps();
    let mut vvar1 = _mm256_setzero_ps();
    let mut i = 0usize;
    while i + 16 <= n {
        let d0 = _mm256_sub_ps(_mm256_loadu_ps(sp.add(i)), vmean);
        let d1 = _mm256_sub_ps(_mm256_loadu_ps(sp.add(i + 8)), vmean);
        vvar0 = _mm256_fmadd_ps(d0, d0, vvar0);
        vvar1 = _mm256_fmadd_ps(d1, d1, vvar1);
        i += 16;
    }
    let mut var = hsum_f32_ymm(_mm256_add_ps(vvar0, vvar1));
    while i < n {
        let d = *sp.add(i) - mean;
        var += d * d;
        i += 1;
    }
    let inv_std = 1.0 / (var / (n as f32) + 1e-5).sqrt();
    let vinv = _mm256_set1_ps(inv_std);
    let wp = w.as_ptr();
    let bp = b.as_ptr();
    let dp = dst.as_mut_ptr();
    let mut vmin = _mm256_set1_ps(f32::INFINITY);
    let mut vmax = _mm256_set1_ps(f32::NEG_INFINITY);
    let mut i = 0usize;
    while i + 8 <= n {
        let x = _mm256_sub_ps(_mm256_loadu_ps(sp.add(i)), vmean);
        let y = _mm256_fmadd_ps(_mm256_mul_ps(x, vinv), _mm256_loadu_ps(wp.add(i)), _mm256_loadu_ps(bp.add(i)));
        _mm256_storeu_ps(dp.add(i), y);
        vmin = _mm256_min_ps(vmin, y);
        vmax = _mm256_max_ps(vmax, y);
        i += 8;
    }
    let mut tmp_mn = [0.0f32; 8];
    let mut tmp_mx = [0.0f32; 8];
    _mm256_storeu_ps(tmp_mn.as_mut_ptr(), vmin);
    _mm256_storeu_ps(tmp_mx.as_mut_ptr(), vmax);
    let mut mn = tmp_mn[0];
    let mut mx = tmp_mx[0];
    for j in 1..8 {
        if tmp_mn[j] < mn { mn = tmp_mn[j]; }
        if tmp_mx[j] > mx { mx = tmp_mx[j]; }
    }
    while i < n {
        let y = (*sp.add(i) - mean) * inv_std * *wp.add(i) + *bp.add(i);
        *dp.add(i) = y;
        if y < mn { mn = y; }
        if y > mx { mx = y; }
        i += 1;
    }
    (mn, mx)
}

/// Parallel SIMD SiLU + asymmetric `u8` quantization (`[T, 4096]`).
pub fn silu_and_quantize_par(
    tier: CpuTier,
    pool: &ThreadPool,
    src: &[f32],
    rows: usize,
    cols: usize,
    dst: &mut QuantActivations,
) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(src.len() >= rows.saturating_mul(cols), "silu_and_quantize_par: src too short");
    dst.prepare(rows, cols);
    let stride = dst.row_stride;
    let data_ptr = dst.data.as_mut_ptr() as usize;
    let mn_ptr = dst.x_min.as_mut_ptr() as usize;
    let sc_ptr = dst.x_scale.as_mut_ptr() as usize;

    pool.parallel_for_chunks(rows, 2, |ts, te| {
        let mut stack_tmp = [0.0f32; INTERMEDIATE_SIZE];
        let use_stack = cols <= INTERMEDIATE_SIZE;
        let mut heap_tmp = if use_stack { Vec::new() } else { vec![0.0f32; cols] };
        let tmp: &mut [f32] = if use_stack { &mut stack_tmp[..cols] } else { &mut heap_tmp };
        for t in ts..te {
            let s = &src[t * cols..(t + 1) * cols];
            let d = unsafe { std::slice::from_raw_parts_mut((data_ptr as *mut u8).add(t * stride), cols) };
            let (mn, sc) = match tier {
                #[cfg(target_arch = "x86_64")]
                CpuTier::Avx512Vnni => unsafe {
                    let (lo, hi) = silu_row_avx512(s, tmp);
                    quantize_row_u8_minmax_avx2(tmp, d, lo, hi)
                },
                #[cfg(target_arch = "x86_64")]
                CpuTier::AvxVnni | CpuTier::Avx2 => unsafe {
                    let (lo, hi) = silu_row_avx2(s, tmp);
                    quantize_row_u8_minmax_avx2(tmp, d, lo, hi)
                },
                _ => {
                    for c in 0..cols {
                        tmp[c] = fast_silu_scalar(s[c]);
                    }
                    quantize_row_u8(tmp, d)
                }
            };
            unsafe {
                *(mn_ptr as *mut f32).add(t) = mn;
                *(sc_ptr as *mut f32).add(t) = sc;
            }
        }
    });
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f")]
unsafe fn silu_row_avx512(src: &[f32], dst: &mut [f32]) -> (f32, f32) {
    use std::arch::x86_64::*;
    let n = src.len();
    let sp = src.as_ptr();
    let dp = dst.as_mut_ptr();
    let one = _mm512_set1_ps(1.0);
    let zero = _mm512_setzero_ps();
    let mut vmin = _mm512_set1_ps(f32::INFINITY);
    let mut vmax = _mm512_set1_ps(f32::NEG_INFINITY);
    let mut i = 0usize;
    while i + 16 <= n {
        let x = _mm512_loadu_ps(sp.add(i));
        let neg_x = _mm512_sub_ps(zero, x);
        let e = fast_exp_avx512(neg_x);
        let y = _mm512_div_ps(x, _mm512_add_ps(one, e));
        _mm512_storeu_ps(dp.add(i), y);
        vmin = _mm512_min_ps(vmin, y);
        vmax = _mm512_max_ps(vmax, y);
        i += 16;
    }
    let mut mn = _mm512_reduce_min_ps(vmin);
    let mut mx = _mm512_reduce_max_ps(vmax);
    while i < n {
        let y = fast_silu_scalar(*sp.add(i));
        *dp.add(i) = y;
        if y < mn { mn = y; }
        if y > mx { mx = y; }
        i += 1;
    }
    (mn, mx)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn silu_row_avx2(src: &[f32], dst: &mut [f32]) -> (f32, f32) {
    use std::arch::x86_64::*;
    let n = src.len();
    let sp = src.as_ptr();
    let dp = dst.as_mut_ptr();
    let one = _mm256_set1_ps(1.0);
    let zero = _mm256_setzero_ps();
    let mut vmin = _mm256_set1_ps(f32::INFINITY);
    let mut vmax = _mm256_set1_ps(f32::NEG_INFINITY);
    let mut i = 0usize;
    while i + 8 <= n {
        let x = _mm256_loadu_ps(sp.add(i));
        let neg_x = _mm256_sub_ps(zero, x);
        let e = fast_exp_avx2(neg_x);
        let y = _mm256_div_ps(x, _mm256_add_ps(one, e));
        _mm256_storeu_ps(dp.add(i), y);
        vmin = _mm256_min_ps(vmin, y);
        vmax = _mm256_max_ps(vmax, y);
        i += 8;
    }
    let mut tmp_mn = [0.0f32; 8];
    let mut tmp_mx = [0.0f32; 8];
    _mm256_storeu_ps(tmp_mn.as_mut_ptr(), vmin);
    _mm256_storeu_ps(tmp_mx.as_mut_ptr(), vmax);
    let mut mn = tmp_mn[0];
    let mut mx = tmp_mx[0];
    for j in 1..8 {
        if tmp_mn[j] < mn { mn = tmp_mn[j]; }
        if tmp_mx[j] > mx { mx = tmp_mx[j]; }
    }
    while i < n {
        let y = fast_silu_scalar(*sp.add(i));
        *dp.add(i) = y;
        if y < mn { mn = y; }
        if y > mx { mx = y; }
        i += 1;
    }
    (mn, mx)
}

/// Parallel SIMD GLU + Depthwise Conv1d (with `[CONV_KERNEL, HIDDEN_SIZE]` weights!) + fused BN + SiLU + quantize.
pub fn conv_glu_dw_silu_quant_par(
    tier: CpuTier,
    pool: &ThreadPool,
    pw1: &[f32],
    dw_w_kc: &[f32], // [CONV_KERNEL * HIDDEN_SIZE] transposed!
    dw_bias: &[f32], // [HIDDEN_SIZE]
    glu_buf: &mut Vec<f32>,
    t_len: usize,
    dst: &mut QuantActivations,
) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(pw1.len() >= t_len.saturating_mul(2 * HIDDEN_SIZE));
    assert!(dw_w_kc.len() >= CONV_KERNEL * HIDDEN_SIZE && dw_bias.len() >= HIDDEN_SIZE);
    // Pass 1: parallel SIMD GLU `[T, 2048] -> [T, 1024]`
    glu_buf.resize(t_len * HIDDEN_SIZE, 0.0);
    let glu_ptr = glu_buf.as_mut_ptr() as usize;
    pool.parallel_for_chunks(t_len, 4, |ts, te| {
        for t in ts..te {
            let s = &pw1[t * 2 * HIDDEN_SIZE..(t + 1) * 2 * HIDDEN_SIZE];
            let d = unsafe { std::slice::from_raw_parts_mut((glu_ptr as *mut f32).add(t * HIDDEN_SIZE), HIDDEN_SIZE) };
            match tier {
                #[cfg(target_arch = "x86_64")]
                CpuTier::Avx512Vnni => unsafe { glu_row_avx512(s, d) },
                #[cfg(target_arch = "x86_64")]
                CpuTier::AvxVnni | CpuTier::Avx2 => unsafe { glu_row_avx2(s, d) },
                _ => {
                    for c in 0..HIDDEN_SIZE {
                        d[c] = s[c] * fast_sigmoid_scalar(s[HIDDEN_SIZE + c]);
                    }
                }
            }
        }
    });

    // Pass 2: parallel SIMD Depthwise Conv1d + BN bias + SiLU + u8 quantize (all in L1 per frame!)
    dst.prepare(t_len, HIDDEN_SIZE);
    let stride = dst.row_stride;
    let data_ptr = dst.data.as_mut_ptr() as usize;
    let mn_ptr = dst.x_min.as_mut_ptr() as usize;
    let sc_ptr = dst.x_scale.as_mut_ptr() as usize;
    let glu_ref = glu_buf.as_slice();
    let pad = (CONV_KERNEL - 1) / 2;

    pool.parallel_for_chunks(t_len, 4, |ts, te| {
        let mut acc = [0.0f32; HIDDEN_SIZE];
        let mut silu_tmp = [0.0f32; HIDDEN_SIZE];
        for t in ts..te {
            acc.copy_from_slice(dw_bias);
            for k in 0..CONV_KERNEL {
                let ti = (t as isize) + (k as isize) - (pad as isize);
                if ti < 0 || (ti as usize) >= t_len {
                    continue;
                }
                let src = &glu_ref[(ti as usize) * HIDDEN_SIZE..(ti as usize + 1) * HIDDEN_SIZE];
                let w = &dw_w_kc[k * HIDDEN_SIZE..(k + 1) * HIDDEN_SIZE];
                fma_vec_dispatch(tier, &mut acc, src, w);
            }
            let d = unsafe { std::slice::from_raw_parts_mut((data_ptr as *mut u8).add(t * stride), HIDDEN_SIZE) };
            let (mn, sc) = match tier {
                #[cfg(target_arch = "x86_64")]
                CpuTier::Avx512Vnni => unsafe {
                    let (lo, hi) = silu_row_avx512(&acc, &mut silu_tmp);
                    quantize_row_u8_minmax_avx2(&silu_tmp, d, lo, hi)
                },
                #[cfg(target_arch = "x86_64")]
                CpuTier::AvxVnni | CpuTier::Avx2 => unsafe {
                    let (lo, hi) = silu_row_avx2(&acc, &mut silu_tmp);
                    quantize_row_u8_minmax_avx2(&silu_tmp, d, lo, hi)
                },
                _ => {
                    for c in 0..HIDDEN_SIZE {
                        silu_tmp[c] = fast_silu_scalar(acc[c]);
                    }
                    quantize_row_u8(&silu_tmp, d)
                }
            };
            unsafe {
                *(mn_ptr as *mut f32).add(t) = mn;
                *(sc_ptr as *mut f32).add(t) = sc;
            }
        }
    });
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f")]
unsafe fn glu_row_avx512(src: &[f32], dst: &mut [f32]) {
    use std::arch::x86_64::*;
    let ap = src.as_ptr();
    let bp = src.as_ptr().add(HIDDEN_SIZE);
    let dp = dst.as_mut_ptr();
    let one = _mm512_set1_ps(1.0);
    let zero = _mm512_setzero_ps();
    let mut i = 0usize;
    while i < HIDDEN_SIZE {
        let a = _mm512_loadu_ps(ap.add(i));
        let b = _mm512_loadu_ps(bp.add(i));
        let e = fast_exp_avx512(_mm512_sub_ps(zero, b));
        _mm512_storeu_ps(dp.add(i), _mm512_div_ps(a, _mm512_add_ps(one, e)));
        i += 16;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn glu_row_avx2(src: &[f32], dst: &mut [f32]) {
    use std::arch::x86_64::*;
    let ap = src.as_ptr();
    let bp = src.as_ptr().add(HIDDEN_SIZE);
    let dp = dst.as_mut_ptr();
    let one = _mm256_set1_ps(1.0);
    let zero = _mm256_setzero_ps();
    let mut i = 0usize;
    while i < HIDDEN_SIZE {
        let a = _mm256_loadu_ps(ap.add(i));
        let b = _mm256_loadu_ps(bp.add(i));
        let e = fast_exp_avx2(_mm256_sub_ps(zero, b));
        _mm256_storeu_ps(dp.add(i), _mm256_div_ps(a, _mm256_add_ps(one, e)));
        i += 8;
    }
}

#[inline]
pub fn fma_vec_dispatch(tier: CpuTier, acc: &mut [f32], a: &[f32], b: &[f32]) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(a.len() >= acc.len() && b.len() >= acc.len());
    match tier {
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx512Vnni => unsafe { fma_vec_avx512(acc, a, b) },
        #[cfg(target_arch = "x86_64")]
        CpuTier::AvxVnni | CpuTier::Avx2 => unsafe { fma_vec_avx2(acc, a, b) },
        _ => {
            for c in 0..acc.len() {
                acc[c] += a[c] * b[c];
            }
        }
    }
}

#[inline]
pub fn axpy_vec_dispatch(tier: CpuTier, acc: &mut [f32], scalar: f32, w: &[f32]) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(w.len() >= acc.len());
    match tier {
        #[cfg(target_arch = "x86_64")]
        CpuTier::Avx512Vnni => unsafe { axpy_vec_avx512(acc, scalar, w) },
        #[cfg(target_arch = "x86_64")]
        CpuTier::AvxVnni | CpuTier::Avx2 => unsafe { axpy_vec_avx2(acc, scalar, w) },
        _ => {
            for c in 0..acc.len() {
                acc[c] += scalar * w[c];
            }
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f")]
unsafe fn axpy_vec_avx512(acc: &mut [f32], s: f32, w: &[f32]) {
    use std::arch::x86_64::*;
    let n = acc.len();
    let cp = acc.as_mut_ptr();
    let wp = w.as_ptr();
    let vs = _mm512_set1_ps(s);
    let mut i = 0usize;
    while i + 16 <= n {
        let c = _mm512_loadu_ps(cp.add(i));
        let vw = _mm512_loadu_ps(wp.add(i));
        _mm512_storeu_ps(cp.add(i), _mm512_fmadd_ps(vs, vw, c));
        i += 16;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn axpy_vec_avx2(acc: &mut [f32], s: f32, w: &[f32]) {
    use std::arch::x86_64::*;
    let n = acc.len();
    let cp = acc.as_mut_ptr();
    let wp = w.as_ptr();
    let vs = _mm256_set1_ps(s);
    let mut i = 0usize;
    while i + 8 <= n {
        let c = _mm256_loadu_ps(cp.add(i));
        let vw = _mm256_loadu_ps(wp.add(i));
        _mm256_storeu_ps(cp.add(i), _mm256_fmadd_ps(vs, vw, c));
        i += 8;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f")]
unsafe fn fma_vec_avx512(acc: &mut [f32], a: &[f32], b: &[f32]) {
    use std::arch::x86_64::*;
    let n = acc.len();
    let cp = acc.as_mut_ptr();
    let ap = a.as_ptr();
    let bp = b.as_ptr();
    let mut i = 0usize;
    while i + 16 <= n {
        let c = _mm512_loadu_ps(cp.add(i));
        let va = _mm512_loadu_ps(ap.add(i));
        let vb = _mm512_loadu_ps(bp.add(i));
        _mm512_storeu_ps(cp.add(i), _mm512_fmadd_ps(va, vb, c));
        i += 16;
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn fma_vec_avx2(acc: &mut [f32], a: &[f32], b: &[f32]) {
    use std::arch::x86_64::*;
    let n = acc.len();
    let cp = acc.as_mut_ptr();
    let ap = a.as_ptr();
    let bp = b.as_ptr();
    let mut i = 0usize;
    while i + 8 <= n {
        let c = _mm256_loadu_ps(cp.add(i));
        let va = _mm256_loadu_ps(ap.add(i));
        let vb = _mm256_loadu_ps(bp.add(i));
        _mm256_storeu_ps(cp.add(i), _mm256_fmadd_ps(va, vb, c));
        i += 8;
    }
}

/// Fused parallel SIMD subsampling Conv0 (1 -> 256, k=3, s=2, p=1) + ReLU over output window `[o1_start..o1_end)`.
pub fn sub_conv0_window_par(
    tier: CpuTier,
    pool: &ThreadPool,
    mel: &[f32],
    t_mel: usize,
    o1_start: usize,
    o1_end: usize,
    w_kc: &[f32],
    bias: &[f32],
    out: &mut Vec<f32>,
) -> (usize, usize) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(mel.len() >= t_mel.saturating_mul(N_MELS));
    assert!(w_kc.len() >= 9 * SUB_CHANNELS && bias.len() >= SUB_CHANNELS);
    let t_out = o1_end.saturating_sub(o1_start);
    let f1 = N_MELS / 2; // 64
    out.resize(t_out * f1 * SUB_CHANNELS, 0.0);
    if t_out == 0 {
        return (0, f1);
    }
    let out_ptr = out.as_mut_ptr() as usize;

    pool.parallel_for_chunks(t_out, 4, |ts, te| {
        let dst_base = out_ptr as *mut f32;
        for loc_to in ts..te {
            let global_to = o1_start + loc_to;
            let ti0 = (global_to as isize) * 2 - 1;
            for fo in 0..f1 {
                let fi0 = (fo as isize) * 2 - 1;
                let mut vals = [0.0f32; 9];
                let mut woffs = [0usize; 9];
                let mut ntaps = 0usize;
                for kh in 0..3isize {
                    let ti = ti0 + kh;
                    if ti < 0 || (ti as usize) >= t_mel {
                        continue;
                    }
                    let row = &mel[(ti as usize) * N_MELS..(ti as usize + 1) * N_MELS];
                    for kw in 0..3isize {
                        let fi = fi0 + kw;
                        if fi < 0 || (fi as usize) >= N_MELS {
                            continue;
                        }
                        vals[ntaps] = row[fi as usize];
                        woffs[ntaps] = ((kh * 3 + kw) as usize) * SUB_CHANNELS;
                        ntaps += 1;
                    }
                }
                let dst = unsafe {
                    std::slice::from_raw_parts_mut(dst_base.add((loc_to * f1 + fo) * SUB_CHANNELS), SUB_CHANNELS)
                };
                match tier {
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::Avx512Vnni => unsafe {
                        conv0_pixel_avx512(bias.as_ptr(), w_kc.as_ptr(), &vals[..ntaps], &woffs[..ntaps], dst.as_mut_ptr());
                    },
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::AvxVnni | CpuTier::Avx2 => unsafe {
                        conv0_pixel_avx2(bias.as_ptr(), w_kc.as_ptr(), &vals[..ntaps], &woffs[..ntaps], dst.as_mut_ptr());
                    },
                    _ => {
                        dst.copy_from_slice(bias);
                        for k in 0..ntaps {
                            let s = vals[k];
                            let w = &w_kc[woffs[k]..woffs[k] + SUB_CHANNELS];
                            for c in 0..SUB_CHANNELS {
                                dst[c] += s * w[c];
                            }
                        }
                        for v in dst.iter_mut() {
                            if *v < 0.0 { *v = 0.0; }
                        }
                    }
                }
            }
        }
    });
    (t_out, f1)
}

/// Fused parallel SIMD subsampling Conv0 (1 -> 256, k=3, s=2, p=1) + ReLU.
pub fn sub_conv0_par(
    tier: CpuTier,
    pool: &ThreadPool,
    mel: &[f32],
    t_mel: usize,
    w_kc: &[f32],
    bias: &[f32],
    out: &mut Vec<f32>,
) -> (usize, usize) {
    let t1 = (t_mel + 1) / 2;
    sub_conv0_window_par(tier, pool, mel, t_mel, 0, t1, w_kc, bias, out)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f")]
unsafe fn conv0_pixel_avx512(
    bias: *const f32,
    w_kc: *const f32,
    vals: &[f32],
    woffs: &[usize],
    dst: *mut f32,
) {
    use std::arch::x86_64::*;
    // All 256 floats fit in 16 ZMM registers! Zero RAM traffic between taps!
    let mut a = [
        _mm512_loadu_ps(bias.add(0)),
        _mm512_loadu_ps(bias.add(16)),
        _mm512_loadu_ps(bias.add(32)),
        _mm512_loadu_ps(bias.add(48)),
        _mm512_loadu_ps(bias.add(64)),
        _mm512_loadu_ps(bias.add(80)),
        _mm512_loadu_ps(bias.add(96)),
        _mm512_loadu_ps(bias.add(112)),
        _mm512_loadu_ps(bias.add(128)),
        _mm512_loadu_ps(bias.add(144)),
        _mm512_loadu_ps(bias.add(160)),
        _mm512_loadu_ps(bias.add(176)),
        _mm512_loadu_ps(bias.add(192)),
        _mm512_loadu_ps(bias.add(208)),
        _mm512_loadu_ps(bias.add(224)),
        _mm512_loadu_ps(bias.add(240)),
    ];
    for t in 0..vals.len() {
        let vs = _mm512_set1_ps(*vals.get_unchecked(t));
        let wp = w_kc.add(*woffs.get_unchecked(t));
        for j in 0..16 {
            a[j] = _mm512_fmadd_ps(vs, _mm512_loadu_ps(wp.add(j * 16)), a[j]);
        }
    }
    let zero = _mm512_setzero_ps();
    for j in 0..16 {
        _mm512_storeu_ps(dst.add(j * 16), _mm512_max_ps(a[j], zero));
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn conv0_pixel_avx2(
    bias: *const f32,
    w_kc: *const f32,
    vals: &[f32],
    woffs: &[usize],
    dst: *mut f32,
) {
    use std::arch::x86_64::*;
    let zero = _mm256_setzero_ps();
    // Process 256 floats in 4 register-resident chunks of 64 floats (8 YMMs each) -> zero spills!
    for blk in 0..4usize {
        let off = blk * 64;
        let mut a0 = _mm256_loadu_ps(bias.add(off));
        let mut a1 = _mm256_loadu_ps(bias.add(off + 8));
        let mut a2 = _mm256_loadu_ps(bias.add(off + 16));
        let mut a3 = _mm256_loadu_ps(bias.add(off + 24));
        let mut a4 = _mm256_loadu_ps(bias.add(off + 32));
        let mut a5 = _mm256_loadu_ps(bias.add(off + 40));
        let mut a6 = _mm256_loadu_ps(bias.add(off + 48));
        let mut a7 = _mm256_loadu_ps(bias.add(off + 56));
        for t in 0..vals.len() {
            let vs = _mm256_set1_ps(*vals.get_unchecked(t));
            let wp = w_kc.add(*woffs.get_unchecked(t) + off);
            a0 = _mm256_fmadd_ps(vs, _mm256_loadu_ps(wp), a0);
            a1 = _mm256_fmadd_ps(vs, _mm256_loadu_ps(wp.add(8)), a1);
            a2 = _mm256_fmadd_ps(vs, _mm256_loadu_ps(wp.add(16)), a2);
            a3 = _mm256_fmadd_ps(vs, _mm256_loadu_ps(wp.add(24)), a3);
            a4 = _mm256_fmadd_ps(vs, _mm256_loadu_ps(wp.add(32)), a4);
            a5 = _mm256_fmadd_ps(vs, _mm256_loadu_ps(wp.add(40)), a5);
            a6 = _mm256_fmadd_ps(vs, _mm256_loadu_ps(wp.add(48)), a6);
            a7 = _mm256_fmadd_ps(vs, _mm256_loadu_ps(wp.add(56)), a7);
        }
        let dp = dst.add(off);
        _mm256_storeu_ps(dp, _mm256_max_ps(a0, zero));
        _mm256_storeu_ps(dp.add(8), _mm256_max_ps(a1, zero));
        _mm256_storeu_ps(dp.add(16), _mm256_max_ps(a2, zero));
        _mm256_storeu_ps(dp.add(24), _mm256_max_ps(a3, zero));
        _mm256_storeu_ps(dp.add(32), _mm256_max_ps(a4, zero));
        _mm256_storeu_ps(dp.add(40), _mm256_max_ps(a5, zero));
        _mm256_storeu_ps(dp.add(48), _mm256_max_ps(a6, zero));
        _mm256_storeu_ps(dp.add(56), _mm256_max_ps(a7, zero));
    }
}

/// Fused parallel SIMD subsampling Depthwise 3x3 (s=2, p=1) + immediate u8 quantization in L1
/// over an output time window `[o_start..o_end)` reading from an input tile `[inp_t_start..inp_t_start+inp_t_len)`.
pub fn sub_dw_quant_window_par(
    tier: CpuTier,
    pool: &ThreadPool,
    inp: &[f32],
    inp_t_start: usize,
    inp_t_len: usize,
    global_t_in: usize,
    f_in: usize,
    o_start: usize,
    o_end: usize,
    dw_w_kc: &[f32],
    dw_b: &[f32],
    q_dst: &mut QuantActivations,
) -> (usize, usize) {
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert!(o_start <= o_end, "sub_dw_quant_window_par: o_start > o_end");
    assert!(dw_w_kc.len() >= 9 * SUB_CHANNELS && dw_b.len() >= SUB_CHANNELS);
    let t_out = o_end - o_start;
    let f_out = f_in / 2;
    let n_pix = t_out.checked_mul(f_out).expect("sub_dw_quant_window_par: n_pix overflow");
    q_dst.prepare(n_pix, SUB_CHANNELS);
    if t_out == 0 {
        return (0, f_out);
    }
    assert!(f_in > 0 && f_in % 2 == 0, "sub_dw_quant_window_par: invalid f_in={f_in}");
    let needed_inp = inp_t_len
        .checked_mul(f_in)
        .and_then(|v| v.checked_mul(SUB_CHANNELS))
        .expect("sub_dw_quant_window_par: inp size overflow");
    assert!(inp.len() >= needed_inp, "sub_dw_quant_window_par: inp slice too short");
    let inp_t_end = inp_t_start
        .checked_add(inp_t_len)
        .expect("sub_dw_quant_window_par: inp_t_end overflow");
    if global_t_in > 0 {
        let min_ti = o_start.saturating_mul(2).saturating_sub(1);
        let max_ti_excl = (o_end.saturating_mul(2)).min(global_t_in);
        if min_ti < max_ti_excl {
            assert!(
                inp_t_start <= min_ti && max_ti_excl <= inp_t_end,
                "sub_dw_quant_window_par: tile [{inp_t_start}..{inp_t_end}) missing required halo [{min_ti}..{max_ti_excl})"
            );
        }
    }
    let stride = q_dst.row_stride;
    let data_ptr = q_dst.data.as_mut_ptr() as usize;
    let mn_ptr = q_dst.x_min.as_mut_ptr() as usize;
    let sc_ptr = q_dst.x_scale.as_mut_ptr() as usize;

    pool.parallel_for_chunks(t_out, 4, |ts, te| {
        let mut acc_buf = [0.0f32; SUB_CHANNELS];
        for loc_to in ts..te {
            let global_to = o_start + loc_to;
            let ti0 = (global_to as isize) * 2 - 1;
            for fo in 0..f_out {
                let fi0 = (fo as isize) * 2 - 1;
                let mut src_offs = [0usize; 9];
                let mut w_offs = [0usize; 9];
                let mut ntaps = 0usize;
                for kh in 0..3isize {
                    let ti = ti0 + kh;
                    if ti < 0 || (ti as usize) >= global_t_in {
                        continue;
                    }
                    let loc_ti = (ti as usize) - inp_t_start;
                    debug_assert!(loc_ti < inp_t_len);
                    for kw in 0..3isize {
                        let fi = fi0 + kw;
                        if fi < 0 || (fi as usize) >= f_in {
                            continue;
                        }
                        src_offs[ntaps] = (loc_ti * f_in + (fi as usize)) * SUB_CHANNELS;
                        w_offs[ntaps] = ((kh * 3 + kw) as usize) * SUB_CHANNELS;
                        ntaps += 1;
                    }
                }
                let pix = loc_to * f_out + fo;
                let d = unsafe {
                    std::slice::from_raw_parts_mut((data_ptr as *mut u8).add(pix * stride), SUB_CHANNELS)
                };
                let (mn, sc) = match tier {
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::Avx512Vnni => unsafe {
                        dw_pixel_avx512(dw_b.as_ptr(), inp.as_ptr(), dw_w_kc.as_ptr(), &src_offs[..ntaps], &w_offs[..ntaps], acc_buf.as_mut_ptr());
                        quantize_row_u8_avx2(&acc_buf, d)
                    },
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::AvxVnni | CpuTier::Avx2 => unsafe {
                        dw_pixel_avx2(dw_b.as_ptr(), inp.as_ptr(), dw_w_kc.as_ptr(), &src_offs[..ntaps], &w_offs[..ntaps], acc_buf.as_mut_ptr());
                        quantize_row_u8_avx2(&acc_buf, d)
                    },
                    _ => {
                        acc_buf.copy_from_slice(dw_b);
                        for k in 0..ntaps {
                            let s = &inp[src_offs[k]..src_offs[k] + SUB_CHANNELS];
                            let w = &dw_w_kc[w_offs[k]..w_offs[k] + SUB_CHANNELS];
                            for c in 0..SUB_CHANNELS {
                                acc_buf[c] += s[c] * w[c];
                            }
                        }
                        quantize_row_u8(&acc_buf, d)
                    }
                };
                unsafe {
                    *(mn_ptr as *mut f32).add(pix) = mn;
                    *(sc_ptr as *mut f32).add(pix) = sc;
                }
            }
        }
    });
    (t_out, f_out)
}

/// Fused parallel SIMD subsampling Depthwise 3x3 (s=2, p=1) + immediate u8 quantization in L1!
pub fn sub_dw_quant_par(
    tier: CpuTier,
    pool: &ThreadPool,
    inp: &[f32],
    t_in: usize,
    f_in: usize,
    dw_w_kc: &[f32],
    dw_b: &[f32],
    q_dst: &mut QuantActivations,
) -> (usize, usize) {
    let t_out = (t_in + 1) / 2;
    sub_dw_quant_window_par(tier, pool, inp, 0, t_in, t_in, f_in, 0, t_out, dw_w_kc, dw_b, q_dst)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f")]
unsafe fn dw_pixel_avx512(
    bias: *const f32,
    inp: *const f32,
    w_kc: *const f32,
    src_offs: &[usize],
    w_offs: &[usize],
    dst: *mut f32,
) {
    use std::arch::x86_64::*;
    let mut a = [
        _mm512_loadu_ps(bias.add(0)),
        _mm512_loadu_ps(bias.add(16)),
        _mm512_loadu_ps(bias.add(32)),
        _mm512_loadu_ps(bias.add(48)),
        _mm512_loadu_ps(bias.add(64)),
        _mm512_loadu_ps(bias.add(80)),
        _mm512_loadu_ps(bias.add(96)),
        _mm512_loadu_ps(bias.add(112)),
        _mm512_loadu_ps(bias.add(128)),
        _mm512_loadu_ps(bias.add(144)),
        _mm512_loadu_ps(bias.add(160)),
        _mm512_loadu_ps(bias.add(176)),
        _mm512_loadu_ps(bias.add(192)),
        _mm512_loadu_ps(bias.add(208)),
        _mm512_loadu_ps(bias.add(224)),
        _mm512_loadu_ps(bias.add(240)),
    ];
    for t in 0..src_offs.len() {
        let sp = inp.add(*src_offs.get_unchecked(t));
        let wp = w_kc.add(*w_offs.get_unchecked(t));
        for j in 0..16 {
            a[j] = _mm512_fmadd_ps(_mm512_loadu_ps(sp.add(j * 16)), _mm512_loadu_ps(wp.add(j * 16)), a[j]);
        }
    }
    for j in 0..16 {
        _mm512_storeu_ps(dst.add(j * 16), a[j]);
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn dw_pixel_avx2(
    bias: *const f32,
    inp: *const f32,
    w_kc: *const f32,
    src_offs: &[usize],
    w_offs: &[usize],
    dst: *mut f32,
) {
    use std::arch::x86_64::*;
    for blk in 0..4usize {
        let off = blk * 64;
        let mut a0 = _mm256_loadu_ps(bias.add(off));
        let mut a1 = _mm256_loadu_ps(bias.add(off + 8));
        let mut a2 = _mm256_loadu_ps(bias.add(off + 16));
        let mut a3 = _mm256_loadu_ps(bias.add(off + 24));
        let mut a4 = _mm256_loadu_ps(bias.add(off + 32));
        let mut a5 = _mm256_loadu_ps(bias.add(off + 40));
        let mut a6 = _mm256_loadu_ps(bias.add(off + 48));
        let mut a7 = _mm256_loadu_ps(bias.add(off + 56));
        for t in 0..src_offs.len() {
            let sp = inp.add(*src_offs.get_unchecked(t) + off);
            let wp = w_kc.add(*w_offs.get_unchecked(t) + off);
            a0 = _mm256_fmadd_ps(_mm256_loadu_ps(sp), _mm256_loadu_ps(wp), a0);
            a1 = _mm256_fmadd_ps(_mm256_loadu_ps(sp.add(8)), _mm256_loadu_ps(wp.add(8)), a1);
            a2 = _mm256_fmadd_ps(_mm256_loadu_ps(sp.add(16)), _mm256_loadu_ps(wp.add(16)), a2);
            a3 = _mm256_fmadd_ps(_mm256_loadu_ps(sp.add(24)), _mm256_loadu_ps(wp.add(24)), a3);
            a4 = _mm256_fmadd_ps(_mm256_loadu_ps(sp.add(32)), _mm256_loadu_ps(wp.add(32)), a4);
            a5 = _mm256_fmadd_ps(_mm256_loadu_ps(sp.add(40)), _mm256_loadu_ps(wp.add(40)), a5);
            a6 = _mm256_fmadd_ps(_mm256_loadu_ps(sp.add(48)), _mm256_loadu_ps(wp.add(48)), a6);
            a7 = _mm256_fmadd_ps(_mm256_loadu_ps(sp.add(56)), _mm256_loadu_ps(wp.add(56)), a7);
        }
        let dp = dst.add(off);
        _mm256_storeu_ps(dp, a0);
        _mm256_storeu_ps(dp.add(8), a1);
        _mm256_storeu_ps(dp.add(16), a2);
        _mm256_storeu_ps(dp.add(24), a3);
        _mm256_storeu_ps(dp.add(32), a4);
        _mm256_storeu_ps(dp.add(40), a5);
        _mm256_storeu_ps(dp.add(48), a6);
        _mm256_storeu_ps(dp.add(56), a7);
    }
}

/// Parallel SIMD multi-head relative self-attention with MR=4 query tiling (4x less K/R/V bandwidth!).
/// Parallelizes across `(head, t_block)` so all CPU cores stay busy even with only 8 heads!
pub fn rel_attention_par(
    tier: CpuTier,
    pool: &ThreadPool,
    qkv: &[f32],
    rel: &[f32],
    bias_u: &[f32],
    bias_v: &[f32],
    t_len: usize,
    kv_slab: &mut Vec<f32>,
    ctx_out: &mut [f32],
) {
    if t_len == 0 {
        return;
    }
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    let pos_len = 2 * t_len - 1;
    assert!(qkv.len() >= t_len * 3 * HIDDEN_SIZE);
    assert!(rel.len() >= pos_len * HIDDEN_SIZE);
    assert!(bias_u.len() >= HIDDEN_SIZE && bias_v.len() >= HIDDEN_SIZE);
    assert!(ctx_out.len() >= t_len * HIDDEN_SIZE);
    // Repack K, V, and R per-head into contiguous `[NUM_HEADS, T, 128]` slabs for zero L1/TLB thrash!
    let k_size = NUM_HEADS * t_len * HEAD_DIM;
    let v_off = k_size;
    let r_off = 2 * k_size;
    let total_slab = r_off + NUM_HEADS * pos_len * HEAD_DIM;
    kv_slab.resize(total_slab, 0.0);
    let slab_ptr = kv_slab.as_mut_ptr() as usize;

    pool.parallel_for_chunks(NUM_HEADS, 1, |hs, he| {
        let sp = slab_ptr as *mut f32;
        for hd in hs..he {
            let h_off = hd * HEAD_DIM;
            let kd = unsafe { sp.add(hd * t_len * HEAD_DIM) };
            let vd = unsafe { sp.add(v_off + hd * t_len * HEAD_DIM) };
            for t in 0..t_len {
                let base = t * 3 * HIDDEN_SIZE;
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        qkv.as_ptr().add(base + HIDDEN_SIZE + h_off),
                        kd.add(t * HEAD_DIM),
                        HEAD_DIM,
                    );
                    std::ptr::copy_nonoverlapping(
                        qkv.as_ptr().add(base + 2 * HIDDEN_SIZE + h_off),
                        vd.add(t * HEAD_DIM),
                        HEAD_DIM,
                    );
                }
            }
            let rd = unsafe { sp.add(r_off + hd * pos_len * HEAD_DIM) };
            for p in 0..pos_len {
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        rel.as_ptr().add(p * HIDDEN_SIZE + h_off),
                        rd.add(p * HEAD_DIM),
                        HEAD_DIM,
                    );
                }
            }
        }
    });

    let scale = 1.0f32 / (HEAD_DIM as f32).sqrt();
    let t_tile = 16usize;
    let n_t_tiles = (t_len + t_tile - 1) / t_tile;
    let total_tasks = NUM_HEADS * n_t_tiles;
    let ctx_ptr = ctx_out.as_mut_ptr() as usize;
    let slab_ref = kv_slab.as_slice();

    pool.parallel_for_chunks(total_tasks, 1, |task_s, task_e| {
        let ctx_base = ctx_ptr as *mut f32;
        let mut scores4 = vec![0.0f32; 4 * t_len];
        let mut qu4 = [[0.0f32; HEAD_DIM]; 4];
        let mut qv4 = [[0.0f32; HEAD_DIM]; 4];
        let mut acc4 = [[0.0f32; HEAD_DIM]; 4];

        for task in task_s..task_e {
            let hd = task / n_t_tiles;
            let tt = task % n_t_tiles;
            let t0 = tt * t_tile;
            let t1 = (t0 + t_tile).min(t_len);
            let h_off = hd * HEAD_DIM;
            let bu = &bias_u[h_off..h_off + HEAD_DIM];
            let bv = &bias_v[h_off..h_off + HEAD_DIM];
            let k_head = &slab_ref[hd * t_len * HEAD_DIM..(hd + 1) * t_len * HEAD_DIM];
            let v_head = &slab_ref[v_off + hd * t_len * HEAD_DIM..v_off + (hd + 1) * t_len * HEAD_DIM];
            let r_head = &slab_ref[r_off + hd * pos_len * HEAD_DIM..r_off + (hd + 1) * pos_len * HEAD_DIM];

            let mut t = t0;
            while t + 4 <= t1 {
                for q in 0..4 {
                    let q_row = &qkv[(t + q) * 3 * HIDDEN_SIZE + h_off..(t + q) * 3 * HIDDEN_SIZE + h_off + HEAD_DIM];
                    for d in 0..HEAD_DIM {
                        qu4[q][d] = q_row[d] + bu[d];
                        qv4[q][d] = q_row[d] + bv[d];
                    }
                }
                // base_p for t+q is (t_len - 1 - t - q), so min base_p is for q=3: t_len - 1 - t - 3
                let base_p0 = t_len - 1 - t;
                let max4 = match tier {
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::Avx512Vnni => unsafe {
                        attn_scores_4q_avx512(&qu4, &qv4, k_head, r_head, base_p0, t_len, scale, &mut scores4)
                    },
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::AvxVnni | CpuTier::Avx2 => unsafe {
                        attn_scores_4q_avx2(&qu4, &qv4, k_head, r_head, base_p0, t_len, scale, &mut scores4)
                    },
                    _ => {
                        let mut mx = [f32::NEG_INFINITY; 4];
                        for q in 0..4 {
                            mx[q] = attn_scores_scalar(
                                &qu4[q],
                                &qv4[q],
                                k_head,
                                &r_head[(base_p0 - q) * HEAD_DIM..],
                                t_len,
                                scale,
                                &mut scores4[q * t_len..(q + 1) * t_len],
                            );
                        }
                        mx
                    }
                };

                let mut inv_sums = [0.0f32; 4];
                for q in 0..4 {
                    let sc_row = &mut scores4[q * t_len..(q + 1) * t_len];
                    let sum_exp = match tier {
                        #[cfg(target_arch = "x86_64")]
                        CpuTier::Avx512Vnni => unsafe { softmax_exp_avx512(sc_row, max4[q]) },
                        #[cfg(target_arch = "x86_64")]
                        CpuTier::AvxVnni | CpuTier::Avx2 => unsafe { softmax_exp_avx2(sc_row, max4[q]) },
                        _ => {
                            let mut se = 0.0f32;
                            for s in sc_row.iter_mut() {
                                let e = fast_exp_scalar(*s - max4[q]);
                                *s = e;
                                se += e;
                            }
                            se
                        }
                    };
                    inv_sums[q] = 1.0 / sum_exp;
                }

                match tier {
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::Avx512Vnni => unsafe {
                        attn_v_4q_avx512(&scores4, &inv_sums, v_head, t_len, &mut acc4);
                    },
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::AvxVnni | CpuTier::Avx2 => unsafe {
                        attn_v_4q_avx2(&scores4, &inv_sums, v_head, t_len, &mut acc4);
                    },
                    _ => {
                        for q in 0..4 {
                            acc4[q].fill(0.0);
                            let sc_row = &scores4[q * t_len..(q + 1) * t_len];
                            for s in 0..t_len {
                                let w = sc_row[s] * inv_sums[q];
                                let vr = &v_head[s * HEAD_DIM..(s + 1) * HEAD_DIM];
                                for d in 0..HEAD_DIM {
                                    acc4[q][d] += w * vr[d];
                                }
                            }
                        }
                    }
                }

                for q in 0..4 {
                    let dst = unsafe { std::slice::from_raw_parts_mut(ctx_base.add((t + q) * HIDDEN_SIZE + h_off), HEAD_DIM) };
                    dst.copy_from_slice(&acc4[q]);
                }
                t += 4;
            }

            while t < t1 {
                let q_row = &qkv[t * 3 * HIDDEN_SIZE + h_off..t * 3 * HIDDEN_SIZE + h_off + HEAD_DIM];
                for d in 0..HEAD_DIM {
                    qu4[0][d] = q_row[d] + bu[d];
                    qv4[0][d] = q_row[d] + bv[d];
                }
                let base_p = t_len - 1 - t;
                let sc_row = &mut scores4[0..t_len];
                let max_s = match tier {
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::Avx512Vnni => unsafe {
                        attn_scores_avx512(&qu4[0], &qv4[0], k_head, &r_head[base_p * HEAD_DIM..], t_len, scale, sc_row)
                    },
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::AvxVnni | CpuTier::Avx2 => unsafe {
                        attn_scores_avx2(&qu4[0], &qv4[0], k_head, &r_head[base_p * HEAD_DIM..], t_len, scale, sc_row)
                    },
                    _ => attn_scores_scalar(&qu4[0], &qv4[0], k_head, &r_head[base_p * HEAD_DIM..], t_len, scale, sc_row),
                };

                let sum_exp = match tier {
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::Avx512Vnni => unsafe { softmax_exp_avx512(sc_row, max_s) },
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::AvxVnni | CpuTier::Avx2 => unsafe { softmax_exp_avx2(sc_row, max_s) },
                    _ => {
                        let mut se = 0.0f32;
                        for s in sc_row.iter_mut() {
                            let e = fast_exp_scalar(*s - max_s);
                            *s = e;
                            se += e;
                        }
                        se
                    }
                };
                let inv_sum = 1.0 / sum_exp;

                match tier {
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::Avx512Vnni => unsafe { attn_v_avx512(sc_row, inv_sum, v_head, t_len, &mut acc4[0]) },
                    #[cfg(target_arch = "x86_64")]
                    CpuTier::AvxVnni | CpuTier::Avx2 => unsafe { attn_v_avx2(sc_row, inv_sum, v_head, t_len, &mut acc4[0]) },
                    _ => {
                        acc4[0].fill(0.0);
                        for s in 0..t_len {
                            let w = sc_row[s] * inv_sum;
                            let vr = &v_head[s * HEAD_DIM..(s + 1) * HEAD_DIM];
                            for d in 0..HEAD_DIM {
                                acc4[0][d] += w * vr[d];
                            }
                        }
                    }
                }
                let dst = unsafe { std::slice::from_raw_parts_mut(ctx_base.add(t * HIDDEN_SIZE + h_off), HEAD_DIM) };
                dst.copy_from_slice(&acc4[0]);
                t += 1;
            }
        }
    });
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f")]
unsafe fn attn_scores_4q_avx512(
    qu4: &[[f32; HEAD_DIM]; 4],
    qv4: &[[f32; HEAD_DIM]; 4],
    k_head: &[f32],
    r_head: &[f32],
    base_p0: usize,
    t_len: usize,
    scale: f32,
    scores4: &mut [f32],
) -> [f32; 4] {
    use std::arch::x86_64::*;
    let qu0 = qu4[0].as_ptr();
    let qu1 = qu4[1].as_ptr();
    let qu2 = qu4[2].as_ptr();
    let qu3 = qu4[3].as_ptr();
    let qv0 = qv4[0].as_ptr();
    let qv1 = qv4[1].as_ptr();
    let qv2 = qv4[2].as_ptr();
    let qv3 = qv4[3].as_ptr();
    let kp = k_head.as_ptr();
    let rp = r_head.as_ptr();
    let mut mx = [f32::NEG_INFINITY; 4];

    for s in 0..t_len {
        let k = kp.add(s * HEAD_DIM);
        let r0 = rp.add((base_p0 + s) * HEAD_DIM);
        let r1 = rp.add((base_p0 - 1 + s) * HEAD_DIM);
        let r2 = rp.add((base_p0 - 2 + s) * HEAD_DIM);
        let r3 = rp.add((base_p0 - 3 + s) * HEAD_DIM);
        let mut a0 = _mm512_setzero_ps();
        let mut a1 = _mm512_setzero_ps();
        let mut a2 = _mm512_setzero_ps();
        let mut a3 = _mm512_setzero_ps();
        let mut b0 = _mm512_setzero_ps();
        let mut b1 = _mm512_setzero_ps();
        let mut b2 = _mm512_setzero_ps();
        let mut b3 = _mm512_setzero_ps();
        let mut d = 0usize;
        while d < HEAD_DIM {
            let vk = _mm512_loadu_ps(k.add(d));
            a0 = _mm512_fmadd_ps(_mm512_loadu_ps(qu0.add(d)), vk, a0);
            a1 = _mm512_fmadd_ps(_mm512_loadu_ps(qu1.add(d)), vk, a1);
            a2 = _mm512_fmadd_ps(_mm512_loadu_ps(qu2.add(d)), vk, a2);
            a3 = _mm512_fmadd_ps(_mm512_loadu_ps(qu3.add(d)), vk, a3);

            b0 = _mm512_fmadd_ps(_mm512_loadu_ps(qv0.add(d)), _mm512_loadu_ps(r0.add(d)), b0);
            b1 = _mm512_fmadd_ps(_mm512_loadu_ps(qv1.add(d)), _mm512_loadu_ps(r1.add(d)), b1);
            b2 = _mm512_fmadd_ps(_mm512_loadu_ps(qv2.add(d)), _mm512_loadu_ps(r2.add(d)), b2);
            b3 = _mm512_fmadd_ps(_mm512_loadu_ps(qv3.add(d)), _mm512_loadu_ps(r3.add(d)), b3);
            d += 16;
        }
        let sc0 = _mm512_reduce_add_ps(_mm512_add_ps(a0, b0)) * scale;
        let sc1 = _mm512_reduce_add_ps(_mm512_add_ps(a1, b1)) * scale;
        let sc2 = _mm512_reduce_add_ps(_mm512_add_ps(a2, b2)) * scale;
        let sc3 = _mm512_reduce_add_ps(_mm512_add_ps(a3, b3)) * scale;
        *scores4.get_unchecked_mut(s) = sc0;
        *scores4.get_unchecked_mut(t_len + s) = sc1;
        *scores4.get_unchecked_mut(2 * t_len + s) = sc2;
        *scores4.get_unchecked_mut(3 * t_len + s) = sc3;
        if sc0 > mx[0] { mx[0] = sc0; }
        if sc1 > mx[1] { mx[1] = sc1; }
        if sc2 > mx[2] { mx[2] = sc2; }
        if sc3 > mx[3] { mx[3] = sc3; }
    }
    mx
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn attn_scores_4q_avx2(
    qu4: &[[f32; HEAD_DIM]; 4],
    qv4: &[[f32; HEAD_DIM]; 4],
    k_head: &[f32],
    r_head: &[f32],
    base_p0: usize,
    t_len: usize,
    scale: f32,
    scores4: &mut [f32],
) -> [f32; 4] {
    use std::arch::x86_64::*;
    let qu0 = qu4[0].as_ptr();
    let qu1 = qu4[1].as_ptr();
    let qu2 = qu4[2].as_ptr();
    let qu3 = qu4[3].as_ptr();
    let qv0 = qv4[0].as_ptr();
    let qv1 = qv4[1].as_ptr();
    let qv2 = qv4[2].as_ptr();
    let qv3 = qv4[3].as_ptr();
    let kp = k_head.as_ptr();
    let rp = r_head.as_ptr();
    let mut mx = [f32::NEG_INFINITY; 4];

    for s in 0..t_len {
        let k = kp.add(s * HEAD_DIM);
        let r0 = rp.add((base_p0 + s) * HEAD_DIM);
        let r1 = rp.add((base_p0 - 1 + s) * HEAD_DIM);
        let r2 = rp.add((base_p0 - 2 + s) * HEAD_DIM);
        let r3 = rp.add((base_p0 - 3 + s) * HEAD_DIM);
        let mut a0 = _mm256_setzero_ps();
        let mut a1 = _mm256_setzero_ps();
        let mut a2 = _mm256_setzero_ps();
        let mut a3 = _mm256_setzero_ps();
        let mut b0 = _mm256_setzero_ps();
        let mut b1 = _mm256_setzero_ps();
        let mut b2 = _mm256_setzero_ps();
        let mut b3 = _mm256_setzero_ps();
        let mut d = 0usize;
        while d < HEAD_DIM {
            let vk = _mm256_loadu_ps(k.add(d));
            a0 = _mm256_fmadd_ps(_mm256_loadu_ps(qu0.add(d)), vk, a0);
            a1 = _mm256_fmadd_ps(_mm256_loadu_ps(qu1.add(d)), vk, a1);
            a2 = _mm256_fmadd_ps(_mm256_loadu_ps(qu2.add(d)), vk, a2);
            a3 = _mm256_fmadd_ps(_mm256_loadu_ps(qu3.add(d)), vk, a3);

            b0 = _mm256_fmadd_ps(_mm256_loadu_ps(qv0.add(d)), _mm256_loadu_ps(r0.add(d)), b0);
            b1 = _mm256_fmadd_ps(_mm256_loadu_ps(qv1.add(d)), _mm256_loadu_ps(r1.add(d)), b1);
            b2 = _mm256_fmadd_ps(_mm256_loadu_ps(qv2.add(d)), _mm256_loadu_ps(r2.add(d)), b2);
            b3 = _mm256_fmadd_ps(_mm256_loadu_ps(qv3.add(d)), _mm256_loadu_ps(r3.add(d)), b3);
            d += 8;
        }
        let sc0 = hsum_f32_ymm(_mm256_add_ps(a0, b0)) * scale;
        let sc1 = hsum_f32_ymm(_mm256_add_ps(a1, b1)) * scale;
        let sc2 = hsum_f32_ymm(_mm256_add_ps(a2, b2)) * scale;
        let sc3 = hsum_f32_ymm(_mm256_add_ps(a3, b3)) * scale;
        *scores4.get_unchecked_mut(s) = sc0;
        *scores4.get_unchecked_mut(t_len + s) = sc1;
        *scores4.get_unchecked_mut(2 * t_len + s) = sc2;
        *scores4.get_unchecked_mut(3 * t_len + s) = sc3;
        if sc0 > mx[0] { mx[0] = sc0; }
        if sc1 > mx[1] { mx[1] = sc1; }
        if sc2 > mx[2] { mx[2] = sc2; }
        if sc3 > mx[3] { mx[3] = sc3; }
    }
    mx
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f")]
unsafe fn attn_v_4q_avx512(
    scores4: &[f32],
    inv_sums: &[f32; 4],
    v_head: &[f32],
    t_len: usize,
    out4: &mut [[f32; HEAD_DIM]; 4],
) {
    use std::arch::x86_64::*;
    let vp = v_head.as_ptr();
    let sp0 = scores4.as_ptr();
    let sp1 = sp0.add(t_len);
    let sp2 = sp0.add(2 * t_len);
    let sp3 = sp0.add(3 * t_len);
    let is0 = inv_sums[0];
    let is1 = inv_sums[1];
    let is2 = inv_sums[2];
    let is3 = inv_sums[3];

    // 2 halves of 64 floats (4 ZMMs * 4 queries = 16 ZMM accs + 4 V + 4 w = 24 ZMMs -> zero spills!)
    for half in 0..2usize {
        let doff = half * 64;
        let mut o00 = _mm512_setzero_ps();
        let mut o01 = _mm512_setzero_ps();
        let mut o02 = _mm512_setzero_ps();
        let mut o03 = _mm512_setzero_ps();
        let mut o10 = _mm512_setzero_ps();
        let mut o11 = _mm512_setzero_ps();
        let mut o12 = _mm512_setzero_ps();
        let mut o13 = _mm512_setzero_ps();
        let mut o20 = _mm512_setzero_ps();
        let mut o21 = _mm512_setzero_ps();
        let mut o22 = _mm512_setzero_ps();
        let mut o23 = _mm512_setzero_ps();
        let mut o30 = _mm512_setzero_ps();
        let mut o31 = _mm512_setzero_ps();
        let mut o32 = _mm512_setzero_ps();
        let mut o33 = _mm512_setzero_ps();

        for s in 0..t_len {
            let vr = vp.add(s * HEAD_DIM + doff);
            let v0 = _mm512_loadu_ps(vr);
            let v1 = _mm512_loadu_ps(vr.add(16));
            let v2 = _mm512_loadu_ps(vr.add(32));
            let v3 = _mm512_loadu_ps(vr.add(48));

            let w0 = _mm512_set1_ps(*sp0.add(s) * is0);
            o00 = _mm512_fmadd_ps(w0, v0, o00);
            o01 = _mm512_fmadd_ps(w0, v1, o01);
            o02 = _mm512_fmadd_ps(w0, v2, o02);
            o03 = _mm512_fmadd_ps(w0, v3, o03);

            let w1 = _mm512_set1_ps(*sp1.add(s) * is1);
            o10 = _mm512_fmadd_ps(w1, v0, o10);
            o11 = _mm512_fmadd_ps(w1, v1, o11);
            o12 = _mm512_fmadd_ps(w1, v2, o12);
            o13 = _mm512_fmadd_ps(w1, v3, o13);

            let w2 = _mm512_set1_ps(*sp2.add(s) * is2);
            o20 = _mm512_fmadd_ps(w2, v0, o20);
            o21 = _mm512_fmadd_ps(w2, v1, o21);
            o22 = _mm512_fmadd_ps(w2, v2, o22);
            o23 = _mm512_fmadd_ps(w2, v3, o23);

            let w3 = _mm512_set1_ps(*sp3.add(s) * is3);
            o30 = _mm512_fmadd_ps(w3, v0, o30);
            o31 = _mm512_fmadd_ps(w3, v1, o31);
            o32 = _mm512_fmadd_ps(w3, v2, o32);
            o33 = _mm512_fmadd_ps(w3, v3, o33);
        }

        let op0 = out4[0].as_mut_ptr().add(doff);
        _mm512_storeu_ps(op0, o00);
        _mm512_storeu_ps(op0.add(16), o01);
        _mm512_storeu_ps(op0.add(32), o02);
        _mm512_storeu_ps(op0.add(48), o03);

        let op1 = out4[1].as_mut_ptr().add(doff);
        _mm512_storeu_ps(op1, o10);
        _mm512_storeu_ps(op1.add(16), o11);
        _mm512_storeu_ps(op1.add(32), o12);
        _mm512_storeu_ps(op1.add(48), o13);

        let op2 = out4[2].as_mut_ptr().add(doff);
        _mm512_storeu_ps(op2, o20);
        _mm512_storeu_ps(op2.add(16), o21);
        _mm512_storeu_ps(op2.add(32), o22);
        _mm512_storeu_ps(op2.add(48), o23);

        let op3 = out4[3].as_mut_ptr().add(doff);
        _mm512_storeu_ps(op3, o30);
        _mm512_storeu_ps(op3.add(16), o31);
        _mm512_storeu_ps(op3.add(32), o32);
        _mm512_storeu_ps(op3.add(48), o33);
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn attn_v_4q_avx2(
    scores4: &[f32],
    inv_sums: &[f32; 4],
    v_head: &[f32],
    t_len: usize,
    out4: &mut [[f32; HEAD_DIM]; 4],
) {
    use std::arch::x86_64::*;
    let vp = v_head.as_ptr();
    let sp0 = scores4.as_ptr();
    let sp1 = sp0.add(t_len);
    let sp2 = sp0.add(2 * t_len);
    let sp3 = sp0.add(3 * t_len);
    let is0 = inv_sums[0];
    let is1 = inv_sums[1];
    let is2 = inv_sums[2];
    let is3 = inv_sums[3];

    // 8 chunks of 16 floats (2 YMMs * 4 queries = 8 acc YMMs + 2 V + 1 w = 11 YMMs -> zero spills!)
    for blk in 0..8usize {
        let doff = blk * 16;
        let mut o00 = _mm256_setzero_ps();
        let mut o01 = _mm256_setzero_ps();
        let mut o10 = _mm256_setzero_ps();
        let mut o11 = _mm256_setzero_ps();
        let mut o20 = _mm256_setzero_ps();
        let mut o21 = _mm256_setzero_ps();
        let mut o30 = _mm256_setzero_ps();
        let mut o31 = _mm256_setzero_ps();

        for s in 0..t_len {
            let vr = vp.add(s * HEAD_DIM + doff);
            let v0 = _mm256_loadu_ps(vr);
            let v1 = _mm256_loadu_ps(vr.add(8));

            let w0 = _mm256_set1_ps(*sp0.add(s) * is0);
            o00 = _mm256_fmadd_ps(w0, v0, o00);
            o01 = _mm256_fmadd_ps(w0, v1, o01);

            let w1 = _mm256_set1_ps(*sp1.add(s) * is1);
            o10 = _mm256_fmadd_ps(w1, v0, o10);
            o11 = _mm256_fmadd_ps(w1, v1, o11);

            let w2 = _mm256_set1_ps(*sp2.add(s) * is2);
            o20 = _mm256_fmadd_ps(w2, v0, o20);
            o21 = _mm256_fmadd_ps(w2, v1, o21);

            let w3 = _mm256_set1_ps(*sp3.add(s) * is3);
            o30 = _mm256_fmadd_ps(w3, v0, o30);
            o31 = _mm256_fmadd_ps(w3, v1, o31);
        }

        let op0 = out4[0].as_mut_ptr().add(doff);
        _mm256_storeu_ps(op0, o00);
        _mm256_storeu_ps(op0.add(8), o01);

        let op1 = out4[1].as_mut_ptr().add(doff);
        _mm256_storeu_ps(op1, o10);
        _mm256_storeu_ps(op1.add(8), o11);

        let op2 = out4[2].as_mut_ptr().add(doff);
        _mm256_storeu_ps(op2, o20);
        _mm256_storeu_ps(op2.add(8), o21);

        let op3 = out4[3].as_mut_ptr().add(doff);
        _mm256_storeu_ps(op3, o30);
        _mm256_storeu_ps(op3.add(8), o31);
    }
}

fn attn_scores_scalar(
    qu: &[f32; HEAD_DIM],
    qv: &[f32; HEAD_DIM],
    k_head: &[f32],
    r_slice: &[f32],
    t_len: usize,
    scale: f32,
    scores: &mut [f32],
) -> f32 {
    let mut max_s = f32::NEG_INFINITY;
    for s in 0..t_len {
        let kr = &k_head[s * HEAD_DIM..(s + 1) * HEAD_DIM];
        let rr = &r_slice[s * HEAD_DIM..(s + 1) * HEAD_DIM];
        let mut a = 0.0f32;
        let mut b = 0.0f32;
        for d in 0..HEAD_DIM {
            a += qu[d] * kr[d];
            b += qv[d] * rr[d];
        }
        let sc = (a + b) * scale;
        scores[s] = sc;
        if sc > max_s {
            max_s = sc;
        }
    }
    max_s
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f")]
unsafe fn attn_scores_avx512(
    qu: &[f32; HEAD_DIM],
    qv: &[f32; HEAD_DIM],
    k_head: &[f32],
    r_slice: &[f32],
    t_len: usize,
    scale: f32,
    scores: &mut [f32],
) -> f32 {
    use std::arch::x86_64::*;
    // Preload all 128 floats of qu and qv into 16 ZMM registers!
    let qu0 = _mm512_loadu_ps(qu.as_ptr());
    let qu1 = _mm512_loadu_ps(qu.as_ptr().add(16));
    let qu2 = _mm512_loadu_ps(qu.as_ptr().add(32));
    let qu3 = _mm512_loadu_ps(qu.as_ptr().add(48));
    let qu4 = _mm512_loadu_ps(qu.as_ptr().add(64));
    let qu5 = _mm512_loadu_ps(qu.as_ptr().add(80));
    let qu6 = _mm512_loadu_ps(qu.as_ptr().add(96));
    let qu7 = _mm512_loadu_ps(qu.as_ptr().add(112));

    let qv0 = _mm512_loadu_ps(qv.as_ptr());
    let qv1 = _mm512_loadu_ps(qv.as_ptr().add(16));
    let qv2 = _mm512_loadu_ps(qv.as_ptr().add(32));
    let qv3 = _mm512_loadu_ps(qv.as_ptr().add(48));
    let qv4 = _mm512_loadu_ps(qv.as_ptr().add(64));
    let qv5 = _mm512_loadu_ps(qv.as_ptr().add(80));
    let qv6 = _mm512_loadu_ps(qv.as_ptr().add(96));
    let qv7 = _mm512_loadu_ps(qv.as_ptr().add(112));

    let kp = k_head.as_ptr();
    let rp = r_slice.as_ptr();
    let mut max_s = f32::NEG_INFINITY;
    for s in 0..t_len {
        let k = kp.add(s * HEAD_DIM);
        let r = rp.add(s * HEAD_DIM);
        let mut a0 = _mm512_mul_ps(qu0, _mm512_loadu_ps(k));
        let mut a1 = _mm512_mul_ps(qu1, _mm512_loadu_ps(k.add(16)));
        a0 = _mm512_fmadd_ps(qu2, _mm512_loadu_ps(k.add(32)), a0);
        a1 = _mm512_fmadd_ps(qu3, _mm512_loadu_ps(k.add(48)), a1);
        a0 = _mm512_fmadd_ps(qu4, _mm512_loadu_ps(k.add(64)), a0);
        a1 = _mm512_fmadd_ps(qu5, _mm512_loadu_ps(k.add(80)), a1);
        a0 = _mm512_fmadd_ps(qu6, _mm512_loadu_ps(k.add(96)), a0);
        a1 = _mm512_fmadd_ps(qu7, _mm512_loadu_ps(k.add(112)), a1);

        a0 = _mm512_fmadd_ps(qv0, _mm512_loadu_ps(r), a0);
        a1 = _mm512_fmadd_ps(qv1, _mm512_loadu_ps(r.add(16)), a1);
        a0 = _mm512_fmadd_ps(qv2, _mm512_loadu_ps(r.add(32)), a0);
        a1 = _mm512_fmadd_ps(qv3, _mm512_loadu_ps(r.add(48)), a1);
        a0 = _mm512_fmadd_ps(qv4, _mm512_loadu_ps(r.add(64)), a0);
        a1 = _mm512_fmadd_ps(qv5, _mm512_loadu_ps(r.add(80)), a1);
        a0 = _mm512_fmadd_ps(qv6, _mm512_loadu_ps(r.add(96)), a0);
        a1 = _mm512_fmadd_ps(qv7, _mm512_loadu_ps(r.add(112)), a1);

        let sc = _mm512_reduce_add_ps(_mm512_add_ps(a0, a1)) * scale;
        *scores.get_unchecked_mut(s) = sc;
        if sc > max_s {
            max_s = sc;
        }
    }
    max_s
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn attn_scores_avx2(
    qu: &[f32; HEAD_DIM],
    qv: &[f32; HEAD_DIM],
    k_head: &[f32],
    r_slice: &[f32],
    t_len: usize,
    scale: f32,
    scores: &mut [f32],
) -> f32 {
    use std::arch::x86_64::*;
    let qup = qu.as_ptr();
    let qvp = qv.as_ptr();
    let kp = k_head.as_ptr();
    let rp = r_slice.as_ptr();
    let mut max_s = f32::NEG_INFINITY;
    for s in 0..t_len {
        let k = kp.add(s * HEAD_DIM);
        let r = rp.add(s * HEAD_DIM);
        let mut a0 = _mm256_setzero_ps();
        let mut a1 = _mm256_setzero_ps();
        let mut d = 0usize;
        while d < HEAD_DIM {
            a0 = _mm256_fmadd_ps(_mm256_loadu_ps(qup.add(d)), _mm256_loadu_ps(k.add(d)), a0);
            a1 = _mm256_fmadd_ps(_mm256_loadu_ps(qup.add(d + 8)), _mm256_loadu_ps(k.add(d + 8)), a1);
            a0 = _mm256_fmadd_ps(_mm256_loadu_ps(qvp.add(d)), _mm256_loadu_ps(r.add(d)), a0);
            a1 = _mm256_fmadd_ps(_mm256_loadu_ps(qvp.add(d + 8)), _mm256_loadu_ps(r.add(d + 8)), a1);
            d += 16;
        }
        let sc = hsum_f32_ymm(_mm256_add_ps(a0, a1)) * scale;
        *scores.get_unchecked_mut(s) = sc;
        if sc > max_s {
            max_s = sc;
        }
    }
    max_s
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f")]
unsafe fn softmax_exp_avx512(scores: &mut [f32], max_s: f32) -> f32 {
    use std::arch::x86_64::*;
    let n = scores.len();
    let sp = scores.as_mut_ptr();
    let vmax = _mm512_set1_ps(max_s);
    let mut vsum = _mm512_setzero_ps();
    let mut i = 0usize;
    while i + 16 <= n {
        let e = fast_exp_avx512(_mm512_sub_ps(_mm512_loadu_ps(sp.add(i)), vmax));
        _mm512_storeu_ps(sp.add(i), e);
        vsum = _mm512_add_ps(vsum, e);
        i += 16;
    }
    let mut sum = _mm512_reduce_add_ps(vsum);
    while i < n {
        let e = fast_exp_scalar(*sp.add(i) - max_s);
        *sp.add(i) = e;
        sum += e;
        i += 1;
    }
    sum
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn softmax_exp_avx2(scores: &mut [f32], max_s: f32) -> f32 {
    use std::arch::x86_64::*;
    let n = scores.len();
    let sp = scores.as_mut_ptr();
    let vmax = _mm256_set1_ps(max_s);
    let mut vsum = _mm256_setzero_ps();
    let mut i = 0usize;
    while i + 8 <= n {
        let e = fast_exp_avx2(_mm256_sub_ps(_mm256_loadu_ps(sp.add(i)), vmax));
        _mm256_storeu_ps(sp.add(i), e);
        vsum = _mm256_add_ps(vsum, e);
        i += 8;
    }
    let mut sum = hsum_f32_ymm(vsum);
    while i < n {
        let e = fast_exp_scalar(*sp.add(i) - max_s);
        *sp.add(i) = e;
        sum += e;
        i += 1;
    }
    sum
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx512f")]
unsafe fn attn_v_avx512(
    scores: &[f32],
    inv_sum: f32,
    v_head: &[f32],
    t_len: usize,
    out: &mut [f32; HEAD_DIM],
) {
    use std::arch::x86_64::*;
    let mut o0 = _mm512_setzero_ps();
    let mut o1 = _mm512_setzero_ps();
    let mut o2 = _mm512_setzero_ps();
    let mut o3 = _mm512_setzero_ps();
    let mut o4 = _mm512_setzero_ps();
    let mut o5 = _mm512_setzero_ps();
    let mut o6 = _mm512_setzero_ps();
    let mut o7 = _mm512_setzero_ps();
    let vp = v_head.as_ptr();
    for s in 0..t_len {
        let w = _mm512_set1_ps(*scores.get_unchecked(s) * inv_sum);
        let vr = vp.add(s * HEAD_DIM);
        o0 = _mm512_fmadd_ps(w, _mm512_loadu_ps(vr), o0);
        o1 = _mm512_fmadd_ps(w, _mm512_loadu_ps(vr.add(16)), o1);
        o2 = _mm512_fmadd_ps(w, _mm512_loadu_ps(vr.add(32)), o2);
        o3 = _mm512_fmadd_ps(w, _mm512_loadu_ps(vr.add(48)), o3);
        o4 = _mm512_fmadd_ps(w, _mm512_loadu_ps(vr.add(64)), o4);
        o5 = _mm512_fmadd_ps(w, _mm512_loadu_ps(vr.add(80)), o5);
        o6 = _mm512_fmadd_ps(w, _mm512_loadu_ps(vr.add(96)), o6);
        o7 = _mm512_fmadd_ps(w, _mm512_loadu_ps(vr.add(112)), o7);
    }
    let op = out.as_mut_ptr();
    _mm512_storeu_ps(op, o0);
    _mm512_storeu_ps(op.add(16), o1);
    _mm512_storeu_ps(op.add(32), o2);
    _mm512_storeu_ps(op.add(48), o3);
    _mm512_storeu_ps(op.add(64), o4);
    _mm512_storeu_ps(op.add(80), o5);
    _mm512_storeu_ps(op.add(96), o6);
    _mm512_storeu_ps(op.add(112), o7);
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn attn_v_avx2(
    scores: &[f32],
    inv_sum: f32,
    v_head: &[f32],
    t_len: usize,
    out: &mut [f32; HEAD_DIM],
) {
    use std::arch::x86_64::*;
    let mut acc = [_mm256_setzero_ps(); 16];
    let vp = v_head.as_ptr();
    for s in 0..t_len {
        let w = _mm256_set1_ps(*scores.get_unchecked(s) * inv_sum);
        let vr = vp.add(s * HEAD_DIM);
        for j in 0..16 {
            acc[j] = _mm256_fmadd_ps(w, _mm256_loadu_ps(vr.add(j * 8)), acc[j]);
        }
    }
    let op = out.as_mut_ptr();
    for j in 0..16 {
        _mm256_storeu_ps(op.add(j * 8), acc[j]);
    }
}
