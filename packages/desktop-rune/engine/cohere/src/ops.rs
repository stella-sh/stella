#[inline(always)]
pub fn silu(x: f32) -> f32 {
    x / (1.0 + (-x).exp())
}

#[inline(always)]
pub fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

#[inline]
pub fn rms_norm_row(x: &[f32], w: &[f32], eps: f32, out: &mut [f32]) {
    let d = x.len();
    let sum_sq = dot_f32(x, x);
    let scale = 1.0 / (sum_sq / (d as f32) + eps).sqrt();
    for i in 0..d {
        out[i] = x[i] * scale * w[i];
    }
}

#[inline]
pub fn rms_norm_inplace(x: &mut [f32], w: &[f32], eps: f32) {
    let d = x.len();
    let sum_sq = dot_f32(x, x);
    let scale = 1.0 / (sum_sq / (d as f32) + eps).sqrt();
    for i in 0..d {
        x[i] = x[i] * scale * w[i];
    }
}

pub fn rope_tables(theta: f32, head_dim: usize, pos0: usize, n_pos: usize) -> (Vec<f32>, Vec<f32>) {
    let half = head_dim / 2;
    let mut inv_freq = vec![0.0f32; half];
    for i in 0..half {
        let e = (2 * i) as f32 / (head_dim as f32);
        let p = (theta as f64).powf(e as f64) as f32;
        inv_freq[i] = 1.0 / p;
    }
    let mut cos_out = vec![0.0f32; n_pos * head_dim];
    let mut sin_out = vec![0.0f32; n_pos * head_dim];
    for t in 0..n_pos {
        let pos = (pos0 + t) as f32;
        let base = t * head_dim;
        for i in 0..half {
            let angle = (pos * inv_freq[i]) as f64;
            let c = angle.cos() as f32;
            let s = angle.sin() as f32;
            cos_out[base + i] = c;
            cos_out[base + half + i] = c;
            sin_out[base + i] = s;
            sin_out[base + half + i] = s;
        }
    }
    (cos_out, sin_out)
}

#[inline]
pub fn apply_rope_neox_inplace(v: &mut [f32], cos: &[f32], sin: &[f32]) {
    let half = v.len() / 2;
    for i in 0..half {
        let x0 = v[i];
        let x1 = v[half + i];
        let c = cos[i];
        let s = sin[i];
        v[i] = x0 * c - x1 * s;
        v[half + i] = x1 * c + x0 * s;
    }
}

#[inline]
pub fn dot_f32(a: &[f32], b: &[f32]) -> f32 {
    #[cfg(target_arch = "aarch64")]
    {
        return unsafe { dot_f32_neon(a, b) };
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") && std::arch::is_x86_feature_detected!("fma")
        {
            return unsafe { dot_f32_avx2(a, b) };
        }
    }
    #[allow(unreachable_code)]
    {
        let mut s0 = 0.0f32;
        let mut s1 = 0.0f32;
        let mut s2 = 0.0f32;
        let mut s3 = 0.0f32;
        let n = a.len();
        let mut i = 0;
        while i + 4 <= n {
            s0 += a[i] * b[i];
            s1 += a[i + 1] * b[i + 1];
            s2 += a[i + 2] * b[i + 2];
            s3 += a[i + 3] * b[i + 3];
            i += 4;
        }
        let mut sum = (s0 + s1) + (s2 + s3);
        while i < n {
            sum += a[i] * b[i];
            i += 1;
        }
        sum
    }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn dot_f32_neon(a: &[f32], b: &[f32]) -> f32 {
    use std::arch::aarch64::*;
    unsafe {
        let n = a.len();
        let ap = a.as_ptr();
        let bp = b.as_ptr();
        let mut v0 = vdupq_n_f32(0.0);
        let mut v1 = vdupq_n_f32(0.0);
        let mut i = 0;
        while i + 8 <= n {
            v0 = vfmaq_f32(v0, vld1q_f32(ap.add(i)), vld1q_f32(bp.add(i)));
            v1 = vfmaq_f32(v1, vld1q_f32(ap.add(i + 4)), vld1q_f32(bp.add(i + 4)));
            i += 8;
        }
        let mut sum = vaddvq_f32(vaddq_f32(v0, v1));
        while i < n {
            sum += *ap.add(i) * *bp.add(i);
            i += 1;
        }
        sum
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn dot_f32_avx2(a: &[f32], b: &[f32]) -> f32 {
    use std::arch::x86_64::*;
    unsafe {
        let n = a.len();
        let ap = a.as_ptr();
        let bp = b.as_ptr();
        let mut v0 = _mm256_setzero_ps();
        let mut v1 = _mm256_setzero_ps();
        let mut i = 0;
        while i + 16 <= n {
            v0 = _mm256_fmadd_ps(_mm256_loadu_ps(ap.add(i)), _mm256_loadu_ps(bp.add(i)), v0);
            v1 = _mm256_fmadd_ps(
                _mm256_loadu_ps(ap.add(i + 8)),
                _mm256_loadu_ps(bp.add(i + 8)),
                v1,
            );
            i += 16;
        }
        let v = _mm256_add_ps(v0, v1);
        let hi = _mm256_extractf128_ps::<1>(v);
        let lo = _mm256_castps256_ps128(v);
        let s = _mm_add_ps(lo, hi);
        let s = _mm_add_ps(s, _mm_movehl_ps(s, s));
        let s = _mm_add_ss(s, _mm_shuffle_ps::<1>(s, s));
        let mut sum = _mm_cvtss_f32(s);
        while i < n {
            sum += *ap.add(i) * *bp.add(i);
            i += 1;
        }
        sum
    }
}

#[inline]
pub fn axpy_f32(dst: &mut [f32], a: f32, src: &[f32]) {
    #[cfg(target_arch = "aarch64")]
    {
        unsafe { axpy_f32_neon(dst, a, src) };
        return;
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") && std::arch::is_x86_feature_detected!("fma")
        {
            unsafe { axpy_f32_avx2(dst, a, src) };
            return;
        }
    }
    #[allow(unreachable_code)]
    for (d, &s) in dst.iter_mut().zip(src.iter()) {
        *d += a * s;
    }
}

#[cfg(target_arch = "aarch64")]
#[target_feature(enable = "neon")]
unsafe fn axpy_f32_neon(dst: &mut [f32], a: f32, src: &[f32]) {
    use std::arch::aarch64::*;
    unsafe {
        let n = dst.len();
        let dp = dst.as_mut_ptr();
        let sp = src.as_ptr();
        let va = vdupq_n_f32(a);
        let mut i = 0;
        while i + 8 <= n {
            let d0 = vfmaq_f32(vld1q_f32(dp.add(i)), va, vld1q_f32(sp.add(i)));
            let d1 = vfmaq_f32(vld1q_f32(dp.add(i + 4)), va, vld1q_f32(sp.add(i + 4)));
            vst1q_f32(dp.add(i), d0);
            vst1q_f32(dp.add(i + 4), d1);
            i += 8;
        }
        while i < n {
            *dp.add(i) += a * *sp.add(i);
            i += 1;
        }
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,fma")]
unsafe fn axpy_f32_avx2(dst: &mut [f32], a: f32, src: &[f32]) {
    use std::arch::x86_64::*;
    unsafe {
        let n = dst.len();
        let dp = dst.as_mut_ptr();
        let sp = src.as_ptr();
        let va = _mm256_set1_ps(a);
        let mut i = 0;
        while i + 8 <= n {
            let d0 = _mm256_fmadd_ps(va, _mm256_loadu_ps(sp.add(i)), _mm256_loadu_ps(dp.add(i)));
            _mm256_storeu_ps(dp.add(i), d0);
            i += 8;
        }
        while i < n {
            *dp.add(i) += a * *sp.add(i);
            i += 1;
        }
    }
}

#[inline]
pub fn softmax_inplace(x: &mut [f32]) {
    let mut max_v = f32::NEG_INFINITY;
    for &v in x.iter() {
        if v > max_v {
            max_v = v;
        }
    }
    let mut sum = 0.0f32;
    for v in x.iter_mut() {
        let e = (*v - max_v).exp();
        *v = e;
        sum += e;
    }
    let inv = 1.0 / sum;
    for v in x.iter_mut() {
        *v *= inv;
    }
}
