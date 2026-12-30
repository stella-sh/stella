use crate::gguf::GgmlType;
use crate::pool::ThreadPool;

pub const KVALUES_MXFP4: [i8; 16] = [0, 1, 2, 3, 4, 6, 8, 12, 0, -1, -2, -3, -4, -6, -8, -12];

/// Unsigned-shifted MXFP4 lookup table (`KVALUES_MXFP4 + 12`, all in `0..=24`)
/// so AVX2 `_mm256_maddubs_epi16(u8, i8)` runs directly without `_mm256_sign_epi8`.
#[cfg(target_arch = "x86_64")]
pub const KVALUES_MXFP4_U8: [u8; 16] = [12, 13, 14, 15, 16, 18, 20, 24, 12, 11, 10, 9, 8, 6, 4, 0];

#[inline(always)]
pub fn f16_to_f32(h: u16) -> f32 {
    let sign = ((h >> 15) as u32) << 31;
    let exp = ((h >> 10) & 0x1F) as u32;
    let mant = (h & 0x3FF) as u32;
    let bits = if exp == 0 {
        if mant == 0 {
            sign
        } else {
            let mut m = mant;
            let mut e = 127 - 14;
            while (m & 0x400) == 0 {
                m <<= 1;
                e -= 1;
            }
            m &= 0x3FF;
            sign | (e << 23) | (m << 13)
        }
    } else if exp == 31 {
        sign | (0xFF << 23) | (mant << 13)
    } else {
        sign | ((exp + (127 - 15)) << 23) | (mant << 13)
    };
    f32::from_bits(bits)
}

#[inline(always)]
pub fn e8m0_to_fp32_half(x: u8) -> f32 {
    let bits = if x < 2 {
        0x0020_0000u32 << x
    } else {
        ((x as u32) - 1) << 23
    };
    f32::from_bits(bits)
}

#[repr(C, align(32))]
#[derive(Clone, Copy)]
pub struct ActQ8_0 {
    pub qs: [i8; 32],
    pub d: f32,
    pub bsum: i32,
    pub _pad: [u32; 6],
}

#[repr(C, align(32))]
#[derive(Clone, Copy)]
pub struct ActQ8K {
    pub qs: [i8; 256],
    pub bsums: [i32; 16],
    pub d: f32,
    pub _pad: [u32; 7],
}

#[inline]
pub fn quantize_row_q8_0(src: &[f32], dst: &mut [ActQ8_0]) {
    let nb = src.len() / 32;
    debug_assert_eq!(dst.len(), nb);
    for b in 0..nb {
        let s = &src[b * 32..(b + 1) * 32];
        let mut amax = 0.0f32;
        for &v in s {
            let a = v.abs();
            if a > amax {
                amax = a;
            }
        }
        let d = amax / 127.0;
        let id = if d != 0.0 { 1.0 / d } else { 0.0 };
        dst[b].d = d;
        let mut bsum = 0i32;
        for j in 0..32 {
            let q = (s[j] * id).round() as i8;
            dst[b].qs[j] = q;
            bsum += q as i32;
        }
        dst[b].bsum = bsum;
    }
}

#[inline]
pub fn quantize_row_q8_k(src: &[f32], dst: &mut [ActQ8K]) {
    let nb = src.len() / 256;
    debug_assert_eq!(dst.len(), nb);
    for b in 0..nb {
        let s = &src[b * 256..(b + 1) * 256];
        let mut max_val = 0.0f32;
        let mut amax = 0.0f32;
        for &v in s {
            let a = v.abs();
            if a > amax {
                amax = a;
                max_val = v;
            }
        }
        if amax == 0.0 {
            dst[b].d = 0.0;
            dst[b].qs = [0; 256];
            dst[b].bsums = [0; 16];
            continue;
        }
        let iscale = -127.0 / max_val;
        dst[b].d = 1.0 / iscale;
        for sub in 0..16 {
            let off = sub * 16;
            let mut sum = 0i32;
            for j in 0..16 {
                let q = (iscale * s[off + j]).round() as i32;
                let qc = q.clamp(-128, 127) as i8;
                dst[b].qs[off + j] = qc;
                sum += qc as i32;
            }
            dst[b].bsums[sub] = sum;
        }
    }
}

pub fn dequantize_row_q6_k(w_row: &[u8], out: &mut [f32]) {
    let nb = out.len() / 256;
    debug_assert_eq!(w_row.len(), nb * 210);
    for i in 0..nb {
        let blk = &w_row[i * 210..(i + 1) * 210];
        let ql = &blk[0..128];
        let qh = &blk[128..192];
        let sc = &blk[192..208];
        let d = f16_to_f32(u16::from_le_bytes([blk[208], blk[209]]));
        let y = &mut out[i * 256..(i + 1) * 256];

        for h in 0..2 {
            let ql_h = &ql[h * 64..(h + 1) * 64];
            let qh_h = &qh[h * 32..(h + 1) * 32];
            let sc_h = &sc[h * 8..(h + 1) * 8];
            let y_h = &mut y[h * 128..(h + 1) * 128];
            for l in 0..32 {
                let is = l / 16;
                let q1 = ((ql_h[l] & 0xF) | (((qh_h[l] >> 0) & 3) << 4)) as i8 - 32;
                let q2 = ((ql_h[l + 32] & 0xF) | (((qh_h[l] >> 2) & 3) << 4)) as i8 - 32;
                let q3 = ((ql_h[l] >> 4) | (((qh_h[l] >> 4) & 3) << 4)) as i8 - 32;
                let q4 = ((ql_h[l + 32] >> 4) | (((qh_h[l] >> 6) & 3) << 4)) as i8 - 32;
                y_h[l] = d * (sc_h[is] as i8 as f32) * (q1 as f32);
                y_h[l + 32] = d * (sc_h[is + 2] as i8 as f32) * (q2 as f32);
                y_h[l + 64] = d * (sc_h[is + 4] as i8 as f32) * (q3 as f32);
                y_h[l + 96] = d * (sc_h[is + 6] as i8 as f32) * (q4 as f32);
            }
        }
    }
}

#[derive(Clone, Copy)]
pub struct QuantMatrix<'a> {
    pub data: &'a [u8],
    pub ttype: GgmlType,
    pub n_in: usize,
    pub n_out: usize,
    pub row_bytes: usize,
}

impl<'a> QuantMatrix<'a> {
    pub fn new(data: &'a [u8], ttype: GgmlType, n_in: usize, n_out: usize) -> Self {
        let row_bytes = (n_in / ttype.block_size()) * ttype.type_size();
        debug_assert_eq!(data.len(), row_bytes * n_out);
        Self {
            data,
            ttype,
            n_in,
            n_out,
            row_bytes,
        }
    }

    #[inline(always)]
    pub fn row(&self, r: usize) -> &'a [u8] {
        let off = r * self.row_bytes;
        &self.data[off..off + self.row_bytes]
    }
}

pub fn matmul_quant(
    pool: &ThreadPool,
    w: QuantMatrix<'_>,
    x: &[f32],
    bias: Option<&[f32]>,
    out: &mut [f32],
    m: usize,
) {
    let k = w.n_in;
    match w.ttype {
        GgmlType::MxFp4 => {
            let xq = quantize_activations_q8_0(pool, x, m, k);
            matmul_mxfp4_q8_0(pool, w, &xq, k / 32, bias, out, m);
        }
        GgmlType::Q8_0 => {
            let xq = quantize_activations_q8_0(pool, x, m, k);
            matmul_q8_0_q8_0(pool, w, &xq, k / 32, bias, out, m);
        }
        GgmlType::Q6K => {
            let xq = quantize_activations_q8_k(pool, x, m, k);
            matmul_q6_k_q8_k(pool, w, &xq, k / 256, bias, out, m);
        }
        _ => panic!("Unsupported quant type: {:?}", w.ttype),
    }
}

pub fn matmul_pair_quant(
    pool: &ThreadPool,
    w1: QuantMatrix<'_>,
    b1: Option<&[f32]>,
    out1: &mut [f32],
    w2: QuantMatrix<'_>,
    b2: Option<&[f32]>,
    out2: &mut [f32],
    x: &[f32],
    m: usize,
) {
    let k = w1.n_in;
    if w1.ttype == w2.ttype {
        match w1.ttype {
            GgmlType::Q6K => {
                let xq = quantize_activations_q8_k(pool, x, m, k);
                let nb = k / 256;
                matmul_q6_k_q8_k(pool, w1, &xq, nb, b1, out1, m);
                matmul_q6_k_q8_k(pool, w2, &xq, nb, b2, out2, m);
                return;
            }
            GgmlType::MxFp4 => {
                let xq = quantize_activations_q8_0(pool, x, m, k);
                let nb = k / 32;
                matmul_mxfp4_q8_0(pool, w1, &xq, nb, b1, out1, m);
                matmul_mxfp4_q8_0(pool, w2, &xq, nb, b2, out2, m);
                return;
            }
            _ => {}
        }
    }
    matmul_quant(pool, w1, x, b1, out1, m);
    matmul_quant(pool, w2, x, b2, out2, m);
}

pub fn quantize_activations_q8_k(pool: &ThreadPool, x: &[f32], m: usize, k: usize) -> Vec<ActQ8K> {
    let nb = k / 256;
    let mut xq = vec![
        ActQ8K {
            qs: [0; 256],
            bsums: [0; 16],
            d: 0.0,
            _pad: [0; 7],
        };
        m * nb
    ];
    if m >= 8 {
        let xq_ptr = xq.as_mut_ptr() as usize;
        pool.parallel_for_chunks(m, 4, |s, e| {
            for i in s..e {
                let dst = unsafe {
                    std::slice::from_raw_parts_mut((xq_ptr as *mut ActQ8K).add(i * nb), nb)
                };
                quantize_row_q8_k(&x[i * k..(i + 1) * k], dst);
            }
        });
    } else {
        for i in 0..m {
            quantize_row_q8_k(&x[i * k..(i + 1) * k], &mut xq[i * nb..(i + 1) * nb]);
        }
    }
    xq
}

pub fn quantize_activations_q8_0(pool: &ThreadPool, x: &[f32], m: usize, k: usize) -> Vec<ActQ8_0> {
    let nb = k / 32;
    let mut xq = vec![
        ActQ8_0 {
            qs: [0; 32],
            d: 0.0,
            bsum: 0,
            _pad: [0; 6],
        };
        m * nb
    ];
    if m >= 8 {
        let xq_ptr = xq.as_mut_ptr() as usize;
        pool.parallel_for_chunks(m, 4, |s, e| {
            for i in s..e {
                let dst = unsafe {
                    std::slice::from_raw_parts_mut((xq_ptr as *mut ActQ8_0).add(i * nb), nb)
                };
                quantize_row_q8_0(&x[i * k..(i + 1) * k], dst);
            }
        });
    } else {
        for i in 0..m {
            quantize_row_q8_0(&x[i * k..(i + 1) * k], &mut xq[i * nb..(i + 1) * nb]);
        }
    }
    xq
}

// ============================================================================
// High-throughput MR=4 x NR=4 Tiled GEMM + GEMV Dispatchers
// ============================================================================

pub fn matmul_mxfp4_q8_0(
    pool: &ThreadPool,
    w: QuantMatrix<'_>,
    xq: &[ActQ8_0],
    nb: usize,
    bias: Option<&[f32]>,
    out: &mut [f32],
    m: usize,
) {
    let n = w.n_out;
    let k = w.n_in;
    let out_ptr = out.as_mut_ptr() as usize;

    if m == 1 {
        pool.parallel_for_chunks(n, 64, |r_start, r_end| {
            for r in r_start..r_end {
                let b_val = bias.map_or(0.0, |b| b[r]);
                let sum = dot_mxfp4_q8_0_x1(w.row(r), xq, nb);
                unsafe {
                    *(out_ptr as *mut f32).add(r) = sum + b_val;
                }
            }
        });
        return;
    }

    // MR=4 x NR=4 tiled GEMM: unpack 4 weight rows ONCE into L1 cache, sweep all m tokens!
    let n_groups = n / 4;
    let min_chunk = 4;
    pool.parallel_for_chunks(n_groups, min_chunk, |g_start, g_end| {
        let mut w_qs = vec![0u8; 4 * k];
        let mut w_ds = vec![0.0f32; 4 * nb];
        for g in g_start..g_end {
            let r0 = g * 4;
            for j in 0..4 {
                unpack_mxfp4_row_u8(
                    w.row(r0 + j),
                    &mut w_qs[j * k..(j + 1) * k],
                    &mut w_ds[j * nb..(j + 1) * nb],
                    nb,
                );
            }
            let b0 = bias.map_or(0.0, |b| b[r0]);
            let b1 = bias.map_or(0.0, |b| b[r0 + 1]);
            let b2 = bias.map_or(0.0, |b| b[r0 + 2]);
            let b3 = bias.map_or(0.0, |b| b[r0 + 3]);

            let mut t = 0;
            while t + 4 <= m {
                let tile = dot_mxfp4_unpacked_4x4(
                    &w_qs,
                    &w_ds,
                    k,
                    nb,
                    &xq[t * nb..(t + 1) * nb],
                    &xq[(t + 1) * nb..(t + 2) * nb],
                    &xq[(t + 2) * nb..(t + 3) * nb],
                    &xq[(t + 3) * nb..(t + 4) * nb],
                );
                unsafe {
                    let p = out_ptr as *mut f32;
                    for ti in 0..4 {
                        let base = (t + ti) * n + r0;
                        *p.add(base) = tile[0][ti] + b0;
                        *p.add(base + 1) = tile[1][ti] + b1;
                        *p.add(base + 2) = tile[2][ti] + b2;
                        *p.add(base + 3) = tile[3][ti] + b3;
                    }
                }
                t += 4;
            }
            while t < m {
                let xt = &xq[t * nb..(t + 1) * nb];
                let sums = dot_mxfp4_unpacked_4x1(&w_qs, &w_ds, k, nb, xt);
                unsafe {
                    let p = (out_ptr as *mut f32).add(t * n + r0);
                    *p = sums[0] + b0;
                    *p.add(1) = sums[1] + b1;
                    *p.add(2) = sums[2] + b2;
                    *p.add(3) = sums[3] + b3;
                }
                t += 1;
            }
        }
    });
}

pub fn matmul_q8_0_q8_0(
    pool: &ThreadPool,
    w: QuantMatrix<'_>,
    xq: &[ActQ8_0],
    nb: usize,
    bias: Option<&[f32]>,
    out: &mut [f32],
    m: usize,
) {
    let n = w.n_out;
    let k = w.n_in;
    let out_ptr = out.as_mut_ptr() as usize;
    pool.parallel_for_chunks(n, 16, |r_start, r_end| {
        let mut w_qs = vec![0i8; k];
        let mut w_ds = vec![0.0f32; nb];
        for r in r_start..r_end {
            let w_row = w.row(r);
            for b in 0..nb {
                let blk = &w_row[b * 34..(b + 1) * 34];
                w_ds[b] = f16_to_f32(u16::from_le_bytes([blk[0], blk[1]]));
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        blk.as_ptr().add(2) as *const i8,
                        w_qs.as_mut_ptr().add(b * 32),
                        32,
                    );
                }
            }
            let b_val = bias.map_or(0.0, |b| b[r]);
            let mut t = 0;
            while t + 4 <= m {
                let sums = dot_q8_0_unpacked_x4(
                    &w_qs,
                    &w_ds,
                    &xq[t * nb..(t + 1) * nb],
                    &xq[(t + 1) * nb..(t + 2) * nb],
                    &xq[(t + 2) * nb..(t + 3) * nb],
                    &xq[(t + 3) * nb..(t + 4) * nb],
                    nb,
                );
                unsafe {
                    let p = out_ptr as *mut f32;
                    *p.add(t * n + r) = sums[0] + b_val;
                    *p.add((t + 1) * n + r) = sums[1] + b_val;
                    *p.add((t + 2) * n + r) = sums[2] + b_val;
                    *p.add((t + 3) * n + r) = sums[3] + b_val;
                }
                t += 4;
            }
            while t < m {
                let sum = dot_q8_0_unpacked_x1(&w_qs, &w_ds, &xq[t * nb..(t + 1) * nb], nb);
                unsafe {
                    *(out_ptr as *mut f32).add(t * n + r) = sum + b_val;
                }
                t += 1;
            }
        }
    });
}

pub fn matmul_q6_k_q8_k(
    pool: &ThreadPool,
    w: QuantMatrix<'_>,
    xq: &[ActQ8K],
    nb: usize,
    bias: Option<&[f32]>,
    out: &mut [f32],
    m: usize,
) {
    let n = w.n_out;
    let k = w.n_in;
    let out_ptr = out.as_mut_ptr() as usize;

    if m == 1 {
        pool.parallel_for_chunks(n, 64, |r_start, r_end| {
            for r in r_start..r_end {
                let b_val = bias.map_or(0.0, |b| b[r]);
                let sum = dot_q6_k_q8_k_x1(w.row(r), xq, nb);
                unsafe {
                    *(out_ptr as *mut f32).add(r) = sum + b_val;
                }
            }
        });
        return;
    }

    // MR=4 x NR=4 tiled GEMM for Q6_K!
    let n_groups = n / 4;
    let min_chunk = 4;
    pool.parallel_for_chunks(n_groups, min_chunk, |g_start, g_end| {
        let mut w_qs = vec![0u8; 4 * k];
        let mut w_sc = vec![0i8; 4 * nb * 16];
        let mut w_ds = vec![0.0f32; 4 * nb];
        for g in g_start..g_end {
            let r0 = g * 4;
            for j in 0..4 {
                unpack_q6_k_row_u8(
                    w.row(r0 + j),
                    &mut w_qs[j * k..(j + 1) * k],
                    &mut w_sc[j * nb * 16..(j + 1) * nb * 16],
                    &mut w_ds[j * nb..(j + 1) * nb],
                    nb,
                );
            }
            let b0 = bias.map_or(0.0, |b| b[r0]);
            let b1 = bias.map_or(0.0, |b| b[r0 + 1]);
            let b2 = bias.map_or(0.0, |b| b[r0 + 2]);
            let b3 = bias.map_or(0.0, |b| b[r0 + 3]);

            let mut t = 0;
            while t + 4 <= m {
                let tile = dot_q6_k_unpacked_4x4(
                    &w_qs,
                    &w_sc,
                    &w_ds,
                    k,
                    nb,
                    &xq[t * nb..(t + 1) * nb],
                    &xq[(t + 1) * nb..(t + 2) * nb],
                    &xq[(t + 2) * nb..(t + 3) * nb],
                    &xq[(t + 3) * nb..(t + 4) * nb],
                );
                unsafe {
                    let p = out_ptr as *mut f32;
                    for ti in 0..4 {
                        let base = (t + ti) * n + r0;
                        *p.add(base) = tile[0][ti] + b0;
                        *p.add(base + 1) = tile[1][ti] + b1;
                        *p.add(base + 2) = tile[2][ti] + b2;
                        *p.add(base + 3) = tile[3][ti] + b3;
                    }
                }
                t += 4;
            }
            while t < m {
                let xt = &xq[t * nb..(t + 1) * nb];
                let sums = dot_q6_k_unpacked_4x1(&w_qs, &w_sc, &w_ds, k, nb, xt);
                unsafe {
                    let p = (out_ptr as *mut f32).add(t * n + r0);
                    *p = sums[0] + b0;
                    *p.add(1) = sums[1] + b1;
                    *p.add(2) = sums[2] + b2;
                    *p.add(3) = sums[3] + b3;
                }
                t += 1;
            }
        }
    });
}

// ============================================================================
// Row Unpackers:
// - On aarch64: unpack signed i8 (direct vdotq_s32) stored in the u8 buffer
// - On x86_64:  unpack unsigned u8 (q6+32 in 0..63, mxfp4+12 in 0..24) for sign-free maddubs!
// ============================================================================

#[inline]
fn unpack_mxfp4_row_u8(w_row: &[u8], w_qs: &mut [u8], w_ds: &mut [f32], nb: usize) {
    #[cfg(target_arch = "aarch64")]
    {
        unsafe { neon::unpack_mxfp4_row(w_row, w_qs, w_ds, nb) };
        return;
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            unsafe { avx2::unpack_mxfp4_row_u8(w_row, w_qs, w_ds, nb) };
            return;
        }
    }
    #[allow(unreachable_code)]
    for b in 0..nb {
        let blk = &w_row[b * 17..(b + 1) * 17];
        w_ds[b] = e8m0_to_fp32_half(blk[0]);
        let dst = &mut w_qs[b * 32..(b + 1) * 32];
        for j in 0..16 {
            dst[j] = KVALUES_MXFP4[(blk[1 + j] & 0x0F) as usize] as u8;
            dst[j + 16] = KVALUES_MXFP4[(blk[1 + j] >> 4) as usize] as u8;
        }
    }
}

#[inline]
fn unpack_q6_k_row_u8(w_row: &[u8], w_qs: &mut [u8], w_sc: &mut [i8], w_ds: &mut [f32], nb: usize) {
    #[cfg(target_arch = "aarch64")]
    {
        unsafe { neon::unpack_q6_k_row(w_row, w_qs, w_sc, w_ds, nb) };
        return;
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            unsafe { avx2::unpack_q6_k_row_u8(w_row, w_qs, w_sc, w_ds, nb) };
            return;
        }
    }
    #[allow(unreachable_code)]
    for b in 0..nb {
        let blk = &w_row[b * 210..(b + 1) * 210];
        let ql = &blk[0..128];
        let qh = &blk[128..192];
        for s in 0..16 {
            w_sc[b * 16 + s] = blk[192 + s] as i8;
        }
        w_ds[b] = f16_to_f32(u16::from_le_bytes([blk[208], blk[209]]));
        let dst = &mut w_qs[b * 256..(b + 1) * 256];
        for h in 0..2 {
            let ql_h = &ql[h * 64..(h + 1) * 64];
            let qh_h = &qh[h * 32..(h + 1) * 32];
            let y_h = &mut dst[h * 128..(h + 1) * 128];
            for l in 0..32 {
                y_h[l] = (((ql_h[l] & 0xF) | (((qh_h[l] >> 0) & 3) << 4)) as i8 - 32) as u8;
                y_h[l + 32] =
                    (((ql_h[l + 32] & 0xF) | (((qh_h[l] >> 2) & 3) << 4)) as i8 - 32) as u8;
                y_h[l + 64] = (((ql_h[l] >> 4) | (((qh_h[l] >> 4) & 3) << 4)) as i8 - 32) as u8;
                y_h[l + 96] =
                    (((ql_h[l + 32] >> 4) | (((qh_h[l] >> 6) & 3) << 4)) as i8 - 32) as u8;
            }
        }
    }
}

// ============================================================================
// Architecture-dispatched kernels
// ============================================================================

#[inline]
fn dot_mxfp4_q8_0_x1(w_row: &[u8], x: &[ActQ8_0], nb: usize) -> f32 {
    #[cfg(target_arch = "aarch64")]
    {
        if std::arch::is_aarch64_feature_detected!("dotprod") {
            return unsafe { neon::dot_mxfp4_q8_0_x1(w_row, x, nb) };
        }
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            return unsafe { avx2::dot_mxfp4_q8_0_x1(w_row, x, nb) };
        }
    }
    scalar::dot_mxfp4_q8_0_x1(w_row, x, nb)
}

#[inline]
fn dot_q6_k_q8_k_x1(w_row: &[u8], x: &[ActQ8K], nb: usize) -> f32 {
    #[cfg(target_arch = "aarch64")]
    {
        if std::arch::is_aarch64_feature_detected!("dotprod") {
            return unsafe { neon::dot_q6_k_q8_k_x1(w_row, x, nb) };
        }
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            return unsafe { avx2::dot_q6_k_q8_k_x1(w_row, x, nb) };
        }
    }
    scalar::dot_q6_k_q8_k_x1(w_row, x, nb)
}

#[inline]
fn dot_mxfp4_unpacked_4x4(
    w_qs: &[u8],
    w_ds: &[f32],
    k: usize,
    nb: usize,
    x0: &[ActQ8_0],
    x1: &[ActQ8_0],
    x2: &[ActQ8_0],
    x3: &[ActQ8_0],
) -> [[f32; 4]; 4] {
    #[cfg(target_arch = "aarch64")]
    {
        if std::arch::is_aarch64_feature_detected!("dotprod") {
            return unsafe { neon::dot_i8_32_4x4(w_qs, w_ds, k, nb, x0, x1, x2, x3) };
        }
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            return unsafe { avx2::dot_mxfp4_u8_4x4(w_qs, w_ds, k, nb, x0, x1, x2, x3) };
        }
    }
    let mut out = [[0.0f32; 4]; 4];
    for r in 0..4 {
        let wq = &w_qs[r * k..(r + 1) * k];
        let wd = &w_ds[r * nb..(r + 1) * nb];
        out[r][0] = scalar::dot_unpacked_i8_32_x1(wq, wd, x0, nb);
        out[r][1] = scalar::dot_unpacked_i8_32_x1(wq, wd, x1, nb);
        out[r][2] = scalar::dot_unpacked_i8_32_x1(wq, wd, x2, nb);
        out[r][3] = scalar::dot_unpacked_i8_32_x1(wq, wd, x3, nb);
    }
    out
}

#[inline]
fn dot_mxfp4_unpacked_4x1(
    w_qs: &[u8],
    w_ds: &[f32],
    k: usize,
    nb: usize,
    x: &[ActQ8_0],
) -> [f32; 4] {
    #[cfg(target_arch = "aarch64")]
    {
        if std::arch::is_aarch64_feature_detected!("dotprod") {
            return unsafe { neon::dot_i8_32_4x1(w_qs, w_ds, k, nb, x) };
        }
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            return unsafe { avx2::dot_mxfp4_u8_4x1(w_qs, w_ds, k, nb, x) };
        }
    }
    [
        scalar::dot_unpacked_i8_32_x1(&w_qs[0..k], &w_ds[0..nb], x, nb),
        scalar::dot_unpacked_i8_32_x1(&w_qs[k..2 * k], &w_ds[nb..2 * nb], x, nb),
        scalar::dot_unpacked_i8_32_x1(&w_qs[2 * k..3 * k], &w_ds[2 * nb..3 * nb], x, nb),
        scalar::dot_unpacked_i8_32_x1(&w_qs[3 * k..4 * k], &w_ds[3 * nb..4 * nb], x, nb),
    ]
}

#[inline]
fn dot_q6_k_unpacked_4x4(
    w_qs: &[u8],
    w_sc: &[i8],
    w_ds: &[f32],
    k: usize,
    nb: usize,
    x0: &[ActQ8K],
    x1: &[ActQ8K],
    x2: &[ActQ8K],
    x3: &[ActQ8K],
) -> [[f32; 4]; 4] {
    #[cfg(target_arch = "aarch64")]
    {
        if std::arch::is_aarch64_feature_detected!("dotprod") {
            return unsafe { neon::dot_q6_k_4x4(w_qs, w_sc, w_ds, k, nb, x0, x1, x2, x3) };
        }
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            return unsafe { avx2::dot_q6_k_u8_4x4(w_qs, w_sc, w_ds, k, nb, x0, x1, x2, x3) };
        }
    }
    let mut out = [[0.0f32; 4]; 4];
    for r in 0..4 {
        let wq = &w_qs[r * k..(r + 1) * k];
        let ws = &w_sc[r * nb * 16..(r + 1) * nb * 16];
        let wd = &w_ds[r * nb..(r + 1) * nb];
        out[r][0] = scalar::dot_unpacked_q6_k_x1(wq, ws, wd, x0, nb);
        out[r][1] = scalar::dot_unpacked_q6_k_x1(wq, ws, wd, x1, nb);
        out[r][2] = scalar::dot_unpacked_q6_k_x1(wq, ws, wd, x2, nb);
        out[r][3] = scalar::dot_unpacked_q6_k_x1(wq, ws, wd, x3, nb);
    }
    out
}

#[inline]
fn dot_q6_k_unpacked_4x1(
    w_qs: &[u8],
    w_sc: &[i8],
    w_ds: &[f32],
    k: usize,
    nb: usize,
    x: &[ActQ8K],
) -> [f32; 4] {
    #[cfg(target_arch = "aarch64")]
    {
        if std::arch::is_aarch64_feature_detected!("dotprod") {
            return unsafe { neon::dot_q6_k_4x1(w_qs, w_sc, w_ds, k, nb, x) };
        }
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            return unsafe { avx2::dot_q6_k_u8_4x1(w_qs, w_sc, w_ds, k, nb, x) };
        }
    }
    let mut out = [0.0f32; 4];
    for r in 0..4 {
        out[r] = scalar::dot_unpacked_q6_k_x1(
            &w_qs[r * k..(r + 1) * k],
            &w_sc[r * nb * 16..(r + 1) * nb * 16],
            &w_ds[r * nb..(r + 1) * nb],
            x,
            nb,
        );
    }
    out
}

#[inline]
fn dot_q8_0_unpacked_x1(w_qs: &[i8], w_ds: &[f32], x: &[ActQ8_0], nb: usize) -> f32 {
    #[cfg(target_arch = "aarch64")]
    {
        if std::arch::is_aarch64_feature_detected!("dotprod") {
            return unsafe { neon::dot_i8_32_x1(w_qs.as_ptr(), w_ds, x, nb) };
        }
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            return unsafe { avx2::dot_q8_0_unpacked_x1(w_qs, w_ds, x, nb) };
        }
    }
    scalar::dot_unpacked_i8_32_x1(
        unsafe { std::slice::from_raw_parts(w_qs.as_ptr() as *const u8, w_qs.len()) },
        w_ds,
        x,
        nb,
    )
}

#[inline]
fn dot_q8_0_unpacked_x4(
    w_qs: &[i8],
    w_ds: &[f32],
    x0: &[ActQ8_0],
    x1: &[ActQ8_0],
    x2: &[ActQ8_0],
    x3: &[ActQ8_0],
    nb: usize,
) -> [f32; 4] {
    #[cfg(target_arch = "aarch64")]
    {
        if std::arch::is_aarch64_feature_detected!("dotprod") {
            return unsafe { neon::dot_i8_32_x4(w_qs.as_ptr(), w_ds, x0, x1, x2, x3, nb) };
        }
    }
    #[cfg(target_arch = "x86_64")]
    {
        if std::arch::is_x86_feature_detected!("avx2") {
            return unsafe { avx2::dot_q8_0_unpacked_x4(w_qs, w_ds, x0, x1, x2, x3, nb) };
        }
    }
    let w_u8 = unsafe { std::slice::from_raw_parts(w_qs.as_ptr() as *const u8, w_qs.len()) };
    [
        scalar::dot_unpacked_i8_32_x1(w_u8, w_ds, x0, nb),
        scalar::dot_unpacked_i8_32_x1(w_u8, w_ds, x1, nb),
        scalar::dot_unpacked_i8_32_x1(w_u8, w_ds, x2, nb),
        scalar::dot_unpacked_i8_32_x1(w_u8, w_ds, x3, nb),
    ]
}

// ============================================================================
// Portable Scalar Fallback
// ============================================================================
mod scalar {
    use super::*;

    pub fn dot_mxfp4_q8_0_x1(w_row: &[u8], x: &[ActQ8_0], nb: usize) -> f32 {
        let mut sumf = 0.0f32;
        for b in 0..nb {
            let blk = &w_row[b * 17..(b + 1) * 17];
            let d = e8m0_to_fp32_half(blk[0]) * x[b].d;
            let qs = &blk[1..17];
            let xq = &x[b].qs;
            let mut sumi = 0i32;
            for j in 0..16 {
                let v0 = KVALUES_MXFP4[(qs[j] & 0x0F) as usize] as i32;
                let v1 = KVALUES_MXFP4[(qs[j] >> 4) as usize] as i32;
                sumi += v0 * (xq[j] as i32) + v1 * (xq[j + 16] as i32);
            }
            sumf += d * (sumi as f32);
        }
        sumf
    }

    pub fn dot_q6_k_q8_k_x1(w_row: &[u8], x: &[ActQ8K], nb: usize) -> f32 {
        let mut sumf = 0.0f32;
        for b in 0..nb {
            let blk = &w_row[b * 210..(b + 1) * 210];
            let ql = &blk[0..128];
            let qh = &blk[128..192];
            let sc = &blk[192..208];
            let d = f16_to_f32(u16::from_le_bytes([blk[208], blk[209]])) * x[b].d;
            let xq = &x[b].qs;
            let mut isum = 0i32;
            for h in 0..2 {
                let ql_h = &ql[h * 64..(h + 1) * 64];
                let qh_h = &qh[h * 32..(h + 1) * 32];
                let sc_h = &sc[h * 8..(h + 1) * 8];
                let x_h = &xq[h * 128..(h + 1) * 128];
                for half in 0..2 {
                    let base = half * 16;
                    let (mut s0, mut s1, mut s2, mut s3) = (0i32, 0i32, 0i32, 0i32);
                    for l in base..base + 16 {
                        let q1 =
                            (((ql_h[l] & 0xF) | (((qh_h[l] >> 0) & 3) << 4)) as i8 - 32) as i32;
                        let q2 = (((ql_h[l + 32] & 0xF) | (((qh_h[l] >> 2) & 3) << 4)) as i8 - 32)
                            as i32;
                        let q3 = (((ql_h[l] >> 4) | (((qh_h[l] >> 4) & 3) << 4)) as i8 - 32) as i32;
                        let q4 =
                            (((ql_h[l + 32] >> 4) | (((qh_h[l] >> 6) & 3) << 4)) as i8 - 32) as i32;
                        s0 += q1 * (x_h[l] as i32);
                        s1 += q2 * (x_h[l + 32] as i32);
                        s2 += q3 * (x_h[l + 64] as i32);
                        s3 += q4 * (x_h[l + 96] as i32);
                    }
                    isum += (sc_h[half] as i8 as i32) * s0
                        + (sc_h[half + 2] as i8 as i32) * s1
                        + (sc_h[half + 4] as i8 as i32) * s2
                        + (sc_h[half + 6] as i8 as i32) * s3;
                }
            }
            sumf += d * (isum as f32);
        }
        sumf
    }

    pub fn dot_unpacked_i8_32_x1(w_qs: &[u8], w_ds: &[f32], x: &[ActQ8_0], nb: usize) -> f32 {
        let mut sumf = 0.0f32;
        for b in 0..nb {
            let w = &w_qs[b * 32..(b + 1) * 32];
            let xq = &x[b].qs;
            let mut sumi = 0i32;
            for j in 0..32 {
                sumi += (w[j] as i8 as i32) * (xq[j] as i32);
            }
            sumf += (w_ds[b] * x[b].d) * (sumi as f32);
        }
        sumf
    }

    pub fn dot_unpacked_q6_k_x1(
        w_qs: &[u8],
        w_sc: &[i8],
        w_ds: &[f32],
        x: &[ActQ8K],
        nb: usize,
    ) -> f32 {
        let mut sumf = 0.0f32;
        for b in 0..nb {
            let xq = &x[b].qs;
            let mut isum = 0i32;
            for s in 0..16 {
                let mut sub = 0i32;
                let off = s * 16;
                for j in 0..16 {
                    sub += (w_qs[b * 256 + off + j] as i8 as i32) * (xq[off + j] as i32);
                }
                isum += (w_sc[b * 16 + s] as i32) * sub;
            }
            sumf += (w_ds[b] * x[b].d) * (isum as f32);
        }
        sumf
    }
}

// ============================================================================
// ARM64 NEON + dotprod (SDOT) MR=4 x NR=4 Kernels
// ============================================================================
#[cfg(target_arch = "aarch64")]
mod neon {
    use super::*;
    use std::arch::aarch64::*;

    #[target_feature(enable = "neon")]
    pub unsafe fn unpack_mxfp4_row(w_row: &[u8], w_qs: &mut [u8], w_ds: &mut [f32], nb: usize) {
        unsafe {
            let lut = vld1q_s8(KVALUES_MXFP4.as_ptr());
            let mask = vdupq_n_u8(0x0F);
            let mut wp = w_row.as_ptr();
            let mut dp = w_qs.as_mut_ptr() as *mut i8;
            for b in 0..nb {
                *w_ds.get_unchecked_mut(b) = e8m0_to_fp32_half(*wp);
                let raw = vld1q_u8(wp.add(1));
                wp = wp.add(17);
                vst1q_s8(dp, vqtbl1q_s8(lut, vandq_u8(raw, mask)));
                vst1q_s8(dp.add(16), vqtbl1q_s8(lut, vshrq_n_u8::<4>(raw)));
                dp = dp.add(32);
            }
        }
    }

    #[target_feature(enable = "neon")]
    pub unsafe fn unpack_q6_k_row(
        w_row: &[u8],
        w_qs: &mut [u8],
        w_sc: &mut [i8],
        w_ds: &mut [f32],
        nb: usize,
    ) {
        unsafe {
            let m4 = vdupq_n_u8(0x0F);
            let m2 = vdupq_n_u8(0x03);
            let c32 = vdupq_n_s8(32);
            let mut wp = w_row.as_ptr();
            let mut dp = w_qs.as_mut_ptr() as *mut i8;
            let mut sp = w_sc.as_mut_ptr();
            for b in 0..nb {
                let ql = wp;
                let qh = wp.add(128);
                std::ptr::copy_nonoverlapping(wp.add(192) as *const i8, sp, 16);
                *w_ds.get_unchecked_mut(b) =
                    f16_to_f32(u16::from_le_bytes([*wp.add(208), *wp.add(209)]));
                wp = wp.add(210);
                sp = sp.add(16);
                for h in 0..2 {
                    let ql_h = ql.add(h * 64);
                    let qh_h = qh.add(h * 32);
                    let d_h = dp.add(h * 128);
                    for half in 0..2 {
                        let off = half * 16;
                        let l0 = vld1q_u8(ql_h.add(off));
                        let l1 = vld1q_u8(ql_h.add(32 + off));
                        let h0 = vld1q_u8(qh_h.add(off));
                        let q1 = vsubq_s8(
                            vreinterpretq_s8_u8(vorrq_u8(
                                vandq_u8(l0, m4),
                                vshlq_n_u8::<4>(vandq_u8(h0, m2)),
                            )),
                            c32,
                        );
                        let q2 = vsubq_s8(
                            vreinterpretq_s8_u8(vorrq_u8(
                                vandq_u8(l1, m4),
                                vshlq_n_u8::<4>(vandq_u8(vshrq_n_u8::<2>(h0), m2)),
                            )),
                            c32,
                        );
                        let q3 = vsubq_s8(
                            vreinterpretq_s8_u8(vorrq_u8(
                                vshrq_n_u8::<4>(l0),
                                vshlq_n_u8::<4>(vandq_u8(vshrq_n_u8::<4>(h0), m2)),
                            )),
                            c32,
                        );
                        let q4 = vsubq_s8(
                            vreinterpretq_s8_u8(vorrq_u8(
                                vshrq_n_u8::<4>(l1),
                                vshlq_n_u8::<4>(vshrq_n_u8::<6>(h0)),
                            )),
                            c32,
                        );
                        vst1q_s8(d_h.add(off), q1);
                        vst1q_s8(d_h.add(32 + off), q2);
                        vst1q_s8(d_h.add(64 + off), q3);
                        vst1q_s8(d_h.add(96 + off), q4);
                    }
                }
                dp = dp.add(256);
            }
        }
    }

    #[target_feature(enable = "neon,dotprod")]
    pub unsafe fn dot_i8_32_x1(wp_in: *const i8, w_ds: &[f32], x: &[ActQ8_0], nb: usize) -> f32 {
        unsafe {
            let zero = vdupq_n_s32(0);
            let mut sumf = 0.0f32;
            let mut wp = wp_in;
            for b in 0..nb {
                let w0 = vld1q_s8(wp);
                let w1 = vld1q_s8(wp.add(16));
                wp = wp.add(32);
                let xp = x.get_unchecked(b).qs.as_ptr();
                let acc = vdotq_s32(vdotq_s32(zero, w0, vld1q_s8(xp)), w1, vld1q_s8(xp.add(16)));
                sumf += (vaddvq_s32(acc) as f32) * (*w_ds.get_unchecked(b) * x.get_unchecked(b).d);
            }
            sumf
        }
    }

    #[target_feature(enable = "neon,dotprod")]
    pub unsafe fn dot_i8_32_x4(
        wp_in: *const i8,
        w_ds: &[f32],
        x0: &[ActQ8_0],
        x1: &[ActQ8_0],
        x2: &[ActQ8_0],
        x3: &[ActQ8_0],
        nb: usize,
    ) -> [f32; 4] {
        unsafe {
            let zero = vdupq_n_s32(0);
            let mut acc_f = vdupq_n_f32(0.0);
            let mut wp = wp_in;
            for b in 0..nb {
                let w0 = vld1q_s8(wp);
                let w1 = vld1q_s8(wp.add(16));
                wp = wp.add(32);
                let p0 = x0.get_unchecked(b).qs.as_ptr();
                let p1 = x1.get_unchecked(b).qs.as_ptr();
                let p2 = x2.get_unchecked(b).qs.as_ptr();
                let p3 = x3.get_unchecked(b).qs.as_ptr();
                let a0 = vdotq_s32(vdotq_s32(zero, w0, vld1q_s8(p0)), w1, vld1q_s8(p0.add(16)));
                let a1 = vdotq_s32(vdotq_s32(zero, w0, vld1q_s8(p1)), w1, vld1q_s8(p1.add(16)));
                let a2 = vdotq_s32(vdotq_s32(zero, w0, vld1q_s8(p2)), w1, vld1q_s8(p2.add(16)));
                let a3 = vdotq_s32(vdotq_s32(zero, w0, vld1q_s8(p3)), w1, vld1q_s8(p3.add(16)));
                let dots = vcvtq_f32_s32(vpaddq_s32(vpaddq_s32(a0, a1), vpaddq_s32(a2, a3)));
                let dx_arr = [
                    x0.get_unchecked(b).d,
                    x1.get_unchecked(b).d,
                    x2.get_unchecked(b).d,
                    x3.get_unchecked(b).d,
                ];
                let scale = vmulq_n_f32(vld1q_f32(dx_arr.as_ptr()), *w_ds.get_unchecked(b));
                acc_f = vfmaq_f32(acc_f, dots, scale);
            }
            let mut out = [0.0f32; 4];
            vst1q_f32(out.as_mut_ptr(), acc_f);
            out
        }
    }

    /// MR=4 x NR=4 tiled NEON SDOT kernel for unpacked MXFP4 (32-elem blocks).
    #[target_feature(enable = "neon,dotprod")]
    pub unsafe fn dot_i8_32_4x4(
        w_qs: &[u8],
        w_ds: &[f32],
        k: usize,
        nb: usize,
        x0: &[ActQ8_0],
        x1: &[ActQ8_0],
        x2: &[ActQ8_0],
        x3: &[ActQ8_0],
    ) -> [[f32; 4]; 4] {
        unsafe {
            let zero = vdupq_n_s32(0);
            let mut acc0 = vdupq_n_f32(0.0);
            let mut acc1 = vdupq_n_f32(0.0);
            let mut acc2 = vdupq_n_f32(0.0);
            let mut acc3 = vdupq_n_f32(0.0);

            let wp0 = w_qs.as_ptr() as *const i8;
            let wp1 = wp0.add(k);
            let wp2 = wp0.add(2 * k);
            let wp3 = wp0.add(3 * k);

            for b in 0..nb {
                let boff = b * 32;
                let p0 = x0.get_unchecked(b).qs.as_ptr();
                let p1 = x1.get_unchecked(b).qs.as_ptr();
                let p2 = x2.get_unchecked(b).qs.as_ptr();
                let p3 = x3.get_unchecked(b).qs.as_ptr();

                let x0a = vld1q_s8(p0);
                let x0b = vld1q_s8(p0.add(16));
                let x1a = vld1q_s8(p1);
                let x1b = vld1q_s8(p1.add(16));
                let x2a = vld1q_s8(p2);
                let x2b = vld1q_s8(p2.add(16));
                let x3a = vld1q_s8(p3);
                let x3b = vld1q_s8(p3.add(16));

                let dx_arr = [
                    x0.get_unchecked(b).d,
                    x1.get_unchecked(b).d,
                    x2.get_unchecked(b).d,
                    x3.get_unchecked(b).d,
                ];
                let vdx = vld1q_f32(dx_arr.as_ptr());

                macro_rules! row_step {
                    ($wp:expr, $acc:expr, $wd_idx:expr) => {
                        let wa = vld1q_s8($wp.add(boff));
                        let wb = vld1q_s8($wp.add(boff + 16));
                        let d0 = vdotq_s32(vdotq_s32(zero, wa, x0a), wb, x0b);
                        let d1 = vdotq_s32(vdotq_s32(zero, wa, x1a), wb, x1b);
                        let d2 = vdotq_s32(vdotq_s32(zero, wa, x2a), wb, x2b);
                        let d3 = vdotq_s32(vdotq_s32(zero, wa, x3a), wb, x3b);
                        let dots =
                            vcvtq_f32_s32(vpaddq_s32(vpaddq_s32(d0, d1), vpaddq_s32(d2, d3)));
                        $acc =
                            vfmaq_f32($acc, dots, vmulq_n_f32(vdx, *w_ds.get_unchecked($wd_idx)));
                    };
                }

                row_step!(wp0, acc0, b);
                row_step!(wp1, acc1, nb + b);
                row_step!(wp2, acc2, 2 * nb + b);
                row_step!(wp3, acc3, 3 * nb + b);
            }

            let mut out = [[0.0f32; 4]; 4];
            vst1q_f32(out[0].as_mut_ptr(), acc0);
            vst1q_f32(out[1].as_mut_ptr(), acc1);
            vst1q_f32(out[2].as_mut_ptr(), acc2);
            vst1q_f32(out[3].as_mut_ptr(), acc3);
            out
        }
    }

    #[target_feature(enable = "neon,dotprod")]
    pub unsafe fn dot_i8_32_4x1(
        w_qs: &[u8],
        w_ds: &[f32],
        k: usize,
        nb: usize,
        x: &[ActQ8_0],
    ) -> [f32; 4] {
        unsafe {
            let wp = w_qs.as_ptr() as *const i8;
            [
                dot_i8_32_x1(wp, &w_ds[0..nb], x, nb),
                dot_i8_32_x1(wp.add(k), &w_ds[nb..2 * nb], x, nb),
                dot_i8_32_x1(wp.add(2 * k), &w_ds[2 * nb..3 * nb], x, nb),
                dot_i8_32_x1(wp.add(3 * k), &w_ds[3 * nb..4 * nb], x, nb),
            ]
        }
    }

    /// MR=4 x NR=4 tiled NEON SDOT kernel for unpacked Q6_K (256-elem superblocks).
    #[target_feature(enable = "neon,dotprod")]
    pub unsafe fn dot_q6_k_4x4(
        w_qs: &[u8],
        w_sc: &[i8],
        w_ds: &[f32],
        k: usize,
        nb: usize,
        x0: &[ActQ8K],
        x1: &[ActQ8K],
        x2: &[ActQ8K],
        x3: &[ActQ8K],
    ) -> [[f32; 4]; 4] {
        unsafe {
            let zero = vdupq_n_s32(0);
            let mut acc0 = vdupq_n_f32(0.0);
            let mut acc1 = vdupq_n_f32(0.0);
            let mut acc2 = vdupq_n_f32(0.0);
            let mut acc3 = vdupq_n_f32(0.0);

            let wp0 = w_qs.as_ptr() as *const i8;
            let wp1 = wp0.add(k);
            let wp2 = wp0.add(2 * k);
            let wp3 = wp0.add(3 * k);

            let sp0 = w_sc.as_ptr();
            let sp1 = sp0.add(nb * 16);
            let sp2 = sp0.add(2 * nb * 16);
            let sp3 = sp0.add(3 * nb * 16);

            for b in 0..nb {
                let p0 = x0.get_unchecked(b).qs.as_ptr();
                let p1 = x1.get_unchecked(b).qs.as_ptr();
                let p2 = x2.get_unchecked(b).qs.as_ptr();
                let p3 = x3.get_unchecked(b).qs.as_ptr();

                let mut r0 = [zero; 4];
                let mut r1 = [zero; 4];
                let mut r2 = [zero; 4];
                let mut r3 = [zero; 4];

                let boff = b * 256;
                let soff = b * 16;

                for s in 0..16 {
                    let off = s * 16;
                    let xv0 = vld1q_s8(p0.add(off));
                    let xv1 = vld1q_s8(p1.add(off));
                    let xv2 = vld1q_s8(p2.add(off));
                    let xv3 = vld1q_s8(p3.add(off));

                    macro_rules! sub_step {
                        ($wp:expr, $sp:expr, $rv:expr) => {
                            let qw = vld1q_s8($wp.add(boff + off));
                            let vsc = vdupq_n_s32(*$sp.add(soff + s) as i32);
                            $rv[0] = vmlaq_s32($rv[0], vsc, vdotq_s32(zero, qw, xv0));
                            $rv[1] = vmlaq_s32($rv[1], vsc, vdotq_s32(zero, qw, xv1));
                            $rv[2] = vmlaq_s32($rv[2], vsc, vdotq_s32(zero, qw, xv2));
                            $rv[3] = vmlaq_s32($rv[3], vsc, vdotq_s32(zero, qw, xv3));
                        };
                    }

                    sub_step!(wp0, sp0, r0);
                    sub_step!(wp1, sp1, r1);
                    sub_step!(wp2, sp2, r2);
                    sub_step!(wp3, sp3, r3);
                }

                let dx_arr = [
                    x0.get_unchecked(b).d,
                    x1.get_unchecked(b).d,
                    x2.get_unchecked(b).d,
                    x3.get_unchecked(b).d,
                ];
                let vdx = vld1q_f32(dx_arr.as_ptr());

                macro_rules! finish_row {
                    ($rv:expr, $acc:expr, $wd_idx:expr) => {
                        let dots = vcvtq_f32_s32(vpaddq_s32(
                            vpaddq_s32($rv[0], $rv[1]),
                            vpaddq_s32($rv[2], $rv[3]),
                        ));
                        $acc =
                            vfmaq_f32($acc, dots, vmulq_n_f32(vdx, *w_ds.get_unchecked($wd_idx)));
                    };
                }

                finish_row!(r0, acc0, b);
                finish_row!(r1, acc1, nb + b);
                finish_row!(r2, acc2, 2 * nb + b);
                finish_row!(r3, acc3, 3 * nb + b);
            }

            let mut out = [[0.0f32; 4]; 4];
            vst1q_f32(out[0].as_mut_ptr(), acc0);
            vst1q_f32(out[1].as_mut_ptr(), acc1);
            vst1q_f32(out[2].as_mut_ptr(), acc2);
            vst1q_f32(out[3].as_mut_ptr(), acc3);
            out
        }
    }

    #[target_feature(enable = "neon,dotprod")]
    pub unsafe fn dot_q6_k_4x1(
        w_qs: &[u8],
        w_sc: &[i8],
        w_ds: &[f32],
        k: usize,
        nb: usize,
        x: &[ActQ8K],
    ) -> [f32; 4] {
        unsafe {
            let zero = vdupq_n_s32(0);
            let mut out = [0.0f32; 4];
            for r in 0..4 {
                let wp = (w_qs.as_ptr() as *const i8).add(r * k);
                let sp = w_sc.as_ptr().add(r * nb * 16);
                let mut sumf = 0.0f32;
                for b in 0..nb {
                    let xp = x.get_unchecked(b).qs.as_ptr();
                    let mut acc = zero;
                    for s in 0..16 {
                        let off = s * 16;
                        let vsc = vdupq_n_s32(*sp.add(b * 16 + s) as i32);
                        acc = vmlaq_s32(
                            acc,
                            vsc,
                            vdotq_s32(zero, vld1q_s8(wp.add(b * 256 + off)), vld1q_s8(xp.add(off))),
                        );
                    }
                    sumf += (*w_ds.get_unchecked(r * nb + b) * x.get_unchecked(b).d)
                        * (vaddvq_s32(acc) as f32);
                }
                out[r] = sumf;
            }
            out
        }
    }

    #[target_feature(enable = "neon,dotprod")]
    pub unsafe fn dot_mxfp4_q8_0_x1(w_row: &[u8], x: &[ActQ8_0], nb: usize) -> f32 {
        unsafe {
            let lut = vld1q_s8(KVALUES_MXFP4.as_ptr());
            let mask = vdupq_n_u8(0x0F);
            let zero = vdupq_n_s32(0);
            let mut sumf = 0.0f32;
            let mut wp = w_row.as_ptr();
            for b in 0..nb {
                let d_w = e8m0_to_fp32_half(*wp);
                let raw = vld1q_u8(wp.add(1));
                wp = wp.add(17);
                let lo = vqtbl1q_s8(lut, vandq_u8(raw, mask));
                let hi = vqtbl1q_s8(lut, vshrq_n_u8::<4>(raw));
                let xp = x.get_unchecked(b).qs.as_ptr();
                let acc = vdotq_s32(vdotq_s32(zero, lo, vld1q_s8(xp)), hi, vld1q_s8(xp.add(16)));
                sumf += (vaddvq_s32(acc) as f32) * (d_w * x.get_unchecked(b).d);
            }
            sumf
        }
    }

    #[target_feature(enable = "neon,dotprod")]
    pub unsafe fn dot_q6_k_q8_k_x1(w_row: &[u8], x: &[ActQ8K], nb: usize) -> f32 {
        unsafe {
            let zero = vdupq_n_s32(0);
            let m4 = vdupq_n_u8(0x0F);
            let m2 = vdupq_n_u8(0x03);
            let c32 = vdupq_n_s8(32);
            let mut sumf = 0.0f32;
            let mut wp = w_row.as_ptr();
            for b in 0..nb {
                let ql = wp;
                let qh = wp.add(128);
                let sc = wp.add(192) as *const i8;
                let d = f16_to_f32(u16::from_le_bytes([*wp.add(208), *wp.add(209)]))
                    * x.get_unchecked(b).d;
                wp = wp.add(210);
                let xp = x.get_unchecked(b).qs.as_ptr();
                let mut acc = zero;
                for h in 0..2 {
                    let ql_h = ql.add(h * 64);
                    let qh_h = qh.add(h * 32);
                    let xh = xp.add(h * 128);
                    let sch = sc.add(h * 8);
                    for half in 0..2 {
                        let off = half * 16;
                        let l0 = vld1q_u8(ql_h.add(off));
                        let l1 = vld1q_u8(ql_h.add(32 + off));
                        let h0 = vld1q_u8(qh_h.add(off));
                        let q1 = vsubq_s8(
                            vreinterpretq_s8_u8(vorrq_u8(
                                vandq_u8(l0, m4),
                                vshlq_n_u8::<4>(vandq_u8(h0, m2)),
                            )),
                            c32,
                        );
                        let q2 = vsubq_s8(
                            vreinterpretq_s8_u8(vorrq_u8(
                                vandq_u8(l1, m4),
                                vshlq_n_u8::<4>(vandq_u8(vshrq_n_u8::<2>(h0), m2)),
                            )),
                            c32,
                        );
                        let q3 = vsubq_s8(
                            vreinterpretq_s8_u8(vorrq_u8(
                                vshrq_n_u8::<4>(l0),
                                vshlq_n_u8::<4>(vandq_u8(vshrq_n_u8::<4>(h0), m2)),
                            )),
                            c32,
                        );
                        let q4 = vsubq_s8(
                            vreinterpretq_s8_u8(vorrq_u8(
                                vshrq_n_u8::<4>(l1),
                                vshlq_n_u8::<4>(vshrq_n_u8::<6>(h0)),
                            )),
                            c32,
                        );
                        acc = vmlaq_s32(
                            acc,
                            vdupq_n_s32(*sch.add(half) as i32),
                            vdotq_s32(zero, q1, vld1q_s8(xh.add(off))),
                        );
                        acc = vmlaq_s32(
                            acc,
                            vdupq_n_s32(*sch.add(half + 2) as i32),
                            vdotq_s32(zero, q2, vld1q_s8(xh.add(32 + off))),
                        );
                        acc = vmlaq_s32(
                            acc,
                            vdupq_n_s32(*sch.add(half + 4) as i32),
                            vdotq_s32(zero, q3, vld1q_s8(xh.add(64 + off))),
                        );
                        acc = vmlaq_s32(
                            acc,
                            vdupq_n_s32(*sch.add(half + 6) as i32),
                            vdotq_s32(zero, q4, vld1q_s8(xh.add(96 + off))),
                        );
                    }
                }
                sumf += d * (vaddvq_s32(acc) as f32);
            }
            sumf
        }
    }
}

// ============================================================================
// x86_64 AVX2 Unsigned-Bias 256-bit MR=4 x NR=4 Kernels
// ============================================================================
#[cfg(target_arch = "x86_64")]
mod avx2 {
    use super::*;
    use std::arch::x86_64::*;

    #[inline(always)]
    unsafe fn hsum_i32_256(v: __m256i) -> i32 {
        unsafe {
            let hi = _mm256_extracti128_si256::<1>(v);
            let lo = _mm256_castsi256_si128(v);
            let s128 = _mm_add_epi32(lo, hi);
            let s64 = _mm_add_epi32(s128, _mm_unpackhi_epi64(s128, s128));
            let s32 = _mm_add_epi32(s64, _mm_shuffle_epi32::<0x01>(s64));
            _mm_cvtsi128_si32(s32)
        }
    }

    #[inline(always)]
    unsafe fn dot32_u8_i8(u: __m256i, x: __m256i, ones: __m256i) -> i32 {
        unsafe {
            let p16 = _mm256_maddubs_epi16(u, x);
            let p32 = _mm256_madd_epi16(p16, ones);
            hsum_i32_256(p32)
        }
    }

    #[inline(always)]
    unsafe fn dot32_i8(aw: __m256i, w: __m256i, x: __m256i, ones: __m256i) -> i32 {
        unsafe {
            let sx = _mm256_sign_epi8(x, w);
            let p16 = _mm256_maddubs_epi16(aw, sx);
            let p32 = _mm256_madd_epi16(p16, ones);
            hsum_i32_256(p32)
        }
    }

    /// Unpacks MXFP4 row directly into unsigned `[0..=24]` (`w + 12`) for sign-free `_mm256_maddubs_epi16`.
    #[target_feature(enable = "avx2")]
    pub unsafe fn unpack_mxfp4_row_u8(w_row: &[u8], w_qs: &mut [u8], w_ds: &mut [f32], nb: usize) {
        unsafe {
            let lut = _mm_loadu_si128(KVALUES_MXFP4_U8.as_ptr() as *const __m128i);
            let mask = _mm_set1_epi8(0x0F);
            let mut wp = w_row.as_ptr();
            let mut dp = w_qs.as_mut_ptr();
            for b in 0..nb {
                *w_ds.get_unchecked_mut(b) = e8m0_to_fp32_half(*wp);
                let raw = _mm_loadu_si128(wp.add(1) as *const __m128i);
                wp = wp.add(17);
                let lo = _mm_shuffle_epi8(lut, _mm_and_si128(raw, mask));
                let hi = _mm_shuffle_epi8(lut, _mm_and_si128(_mm_srli_epi16::<4>(raw), mask));
                _mm_storeu_si128(dp as *mut __m128i, lo);
                _mm_storeu_si128(dp.add(16) as *mut __m128i, hi);
                dp = dp.add(32);
            }
        }
    }

    /// Unpacks Q6_K row directly into unsigned `[0..=63]` (`q6 + 32`) for sign-free 256-bit `_mm256_maddubs_epi16`!
    #[target_feature(enable = "avx2")]
    pub unsafe fn unpack_q6_k_row_u8(
        w_row: &[u8],
        w_qs: &mut [u8],
        w_sc: &mut [i8],
        w_ds: &mut [f32],
        nb: usize,
    ) {
        unsafe {
            let m4 = _mm_set1_epi8(0x0F);
            let m2 = _mm_set1_epi8(0x03);
            let mut wp = w_row.as_ptr();
            let mut dp = w_qs.as_mut_ptr();
            let mut sp = w_sc.as_mut_ptr();
            for b in 0..nb {
                let ql = wp;
                let qh = wp.add(128);
                std::ptr::copy_nonoverlapping(wp.add(192) as *const i8, sp, 16);
                *w_ds.get_unchecked_mut(b) =
                    f16_to_f32(u16::from_le_bytes([*wp.add(208), *wp.add(209)]));
                wp = wp.add(210);
                sp = sp.add(16);
                for h in 0..2 {
                    let ql_h = ql.add(h * 64);
                    let qh_h = qh.add(h * 32);
                    let d_h = dp.add(h * 128);
                    for half in 0..2 {
                        let off = half * 16;
                        let l0 = _mm_loadu_si128(ql_h.add(off) as *const __m128i);
                        let l1 = _mm_loadu_si128(ql_h.add(32 + off) as *const __m128i);
                        let h0 = _mm_loadu_si128(qh_h.add(off) as *const __m128i);
                        let u1 = _mm_or_si128(
                            _mm_and_si128(l0, m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(h0, m2)),
                        );
                        let u2 = _mm_or_si128(
                            _mm_and_si128(l1, m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(_mm_srli_epi16::<2>(h0), m2)),
                        );
                        let u3 = _mm_or_si128(
                            _mm_and_si128(_mm_srli_epi16::<4>(l0), m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(_mm_srli_epi16::<4>(h0), m2)),
                        );
                        let u4 = _mm_or_si128(
                            _mm_and_si128(_mm_srli_epi16::<4>(l1), m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(_mm_srli_epi16::<6>(h0), m2)),
                        );
                        _mm_storeu_si128(d_h.add(off) as *mut __m128i, u1);
                        _mm_storeu_si128(d_h.add(32 + off) as *mut __m128i, u2);
                        _mm_storeu_si128(d_h.add(64 + off) as *mut __m128i, u3);
                        _mm_storeu_si128(d_h.add(96 + off) as *mut __m128i, u4);
                    }
                }
                dp = dp.add(256);
            }
        }
    }

    /// MR=4 x NR=4 sign-free 256-bit AVX2 kernel for unpacked MXFP4!
    #[target_feature(enable = "avx2")]
    pub unsafe fn dot_mxfp4_u8_4x4(
        w_qs: &[u8],
        w_ds: &[f32],
        k: usize,
        nb: usize,
        x0: &[ActQ8_0],
        x1: &[ActQ8_0],
        x2: &[ActQ8_0],
        x3: &[ActQ8_0],
    ) -> [[f32; 4]; 4] {
        unsafe {
            let ones = _mm256_set1_epi16(1);
            let mut out = [[0.0f32; 4]; 4];
            let wp0 = w_qs.as_ptr();
            let wp1 = wp0.add(k);
            let wp2 = wp0.add(2 * k);
            let wp3 = wp0.add(3 * k);

            for b in 0..nb {
                let boff = b * 32;
                let v0 = _mm256_loadu_si256(x0.get_unchecked(b).qs.as_ptr() as *const __m256i);
                let v1 = _mm256_loadu_si256(x1.get_unchecked(b).qs.as_ptr() as *const __m256i);
                let v2 = _mm256_loadu_si256(x2.get_unchecked(b).qs.as_ptr() as *const __m256i);
                let v3 = _mm256_loadu_si256(x3.get_unchecked(b).qs.as_ptr() as *const __m256i);

                let c0 = 12 * x0.get_unchecked(b).bsum;
                let c1 = 12 * x1.get_unchecked(b).bsum;
                let c2 = 12 * x2.get_unchecked(b).bsum;
                let c3 = 12 * x3.get_unchecked(b).bsum;

                let d0 = x0.get_unchecked(b).d;
                let d1 = x1.get_unchecked(b).d;
                let d2 = x2.get_unchecked(b).d;
                let d3 = x3.get_unchecked(b).d;

                macro_rules! row_step {
                    ($wp:expr, $row_idx:expr, $wd_idx:expr) => {
                        let u = _mm256_loadu_si256($wp.add(boff) as *const __m256i);
                        let dw = *w_ds.get_unchecked($wd_idx);
                        out[$row_idx][0] += ((dot32_u8_i8(u, v0, ones) - c0) as f32) * (dw * d0);
                        out[$row_idx][1] += ((dot32_u8_i8(u, v1, ones) - c1) as f32) * (dw * d1);
                        out[$row_idx][2] += ((dot32_u8_i8(u, v2, ones) - c2) as f32) * (dw * d2);
                        out[$row_idx][3] += ((dot32_u8_i8(u, v3, ones) - c3) as f32) * (dw * d3);
                    };
                }

                row_step!(wp0, 0, b);
                row_step!(wp1, 1, nb + b);
                row_step!(wp2, 2, 2 * nb + b);
                row_step!(wp3, 3, 3 * nb + b);
            }
            out
        }
    }

    #[target_feature(enable = "avx2")]
    pub unsafe fn dot_mxfp4_u8_4x1(
        w_qs: &[u8],
        w_ds: &[f32],
        k: usize,
        nb: usize,
        x: &[ActQ8_0],
    ) -> [f32; 4] {
        unsafe {
            let ones = _mm256_set1_epi16(1);
            let mut out = [0.0f32; 4];
            for b in 0..nb {
                let boff = b * 32;
                let vx = _mm256_loadu_si256(x.get_unchecked(b).qs.as_ptr() as *const __m256i);
                let corr = 12 * x.get_unchecked(b).bsum;
                let dx = x.get_unchecked(b).d;
                for r in 0..4 {
                    let u = _mm256_loadu_si256(w_qs.as_ptr().add(r * k + boff) as *const __m256i);
                    let dw = *w_ds.get_unchecked(r * nb + b);
                    out[r] += ((dot32_u8_i8(u, vx, ones) - corr) as f32) * (dw * dx);
                }
            }
            out
        }
    }

    /// MR=4 x NR=4 sign-free 256-bit AVX2 kernel for unpacked Q6_K!
    /// Processes 2 sub-blocks (32 elems) per iteration with `_mm256_maddubs_epi16` + `_mm256_madd_epi16(p16, sc)`,
    /// reducing to ONLY 1 horizontal sum per 256-element superblock!
    #[target_feature(enable = "avx2")]
    pub unsafe fn dot_q6_k_u8_4x4(
        w_qs: &[u8],
        w_sc: &[i8],
        w_ds: &[f32],
        k: usize,
        nb: usize,
        x0: &[ActQ8K],
        x1: &[ActQ8K],
        x2: &[ActQ8K],
        x3: &[ActQ8K],
    ) -> [[f32; 4]; 4] {
        unsafe {
            let mut out = [[0.0f32; 4]; 4];
            let wp0 = w_qs.as_ptr();
            let wp1 = wp0.add(k);
            let wp2 = wp0.add(2 * k);
            let wp3 = wp0.add(3 * k);

            let sp0 = w_sc.as_ptr();
            let sp1 = sp0.add(nb * 16);
            let sp2 = sp0.add(2 * nb * 16);
            let sp3 = sp0.add(3 * nb * 16);

            for b in 0..nb {
                let p0 = x0.get_unchecked(b).qs.as_ptr();
                let p1 = x1.get_unchecked(b).qs.as_ptr();
                let p2 = x2.get_unchecked(b).qs.as_ptr();
                let p3 = x3.get_unchecked(b).qs.as_ptr();

                let bs0 = &x0.get_unchecked(b).bsums;
                let bs1 = &x1.get_unchecked(b).bsums;
                let bs2 = &x2.get_unchecked(b).bsums;
                let bs3 = &x3.get_unchecked(b).bsums;

                let mut a0 = [_mm256_setzero_si256(); 4];
                let mut a1 = [_mm256_setzero_si256(); 4];
                let mut a2 = [_mm256_setzero_si256(); 4];
                let mut a3 = [_mm256_setzero_si256(); 4];

                let mut c0 = [0i32; 4];
                let mut c1 = [0i32; 4];
                let mut c2 = [0i32; 4];
                let mut c3 = [0i32; 4];

                let boff = b * 256;
                let soff = b * 16;

                // 8 pairs of 16-elem sub-blocks = 256 elements
                for pair in 0..8 {
                    let off = pair * 32;
                    let s_lo = pair * 2;
                    let s_hi = s_lo + 1;

                    let xv0 = _mm256_loadu_si256(p0.add(off) as *const __m256i);
                    let xv1 = _mm256_loadu_si256(p1.add(off) as *const __m256i);
                    let xv2 = _mm256_loadu_si256(p2.add(off) as *const __m256i);
                    let xv3 = _mm256_loadu_si256(p3.add(off) as *const __m256i);

                    macro_rules! pair_step {
                        ($wp:expr, $sp:expr, $acc:expr, $corr:expr) => {
                            let u = _mm256_loadu_si256($wp.add(boff + off) as *const __m256i);
                            let sc0 = *$sp.add(soff + s_lo) as i16;
                            let sc1 = *$sp.add(soff + s_hi) as i16;
                            let vsc = _mm256_set_m128i(_mm_set1_epi16(sc1), _mm_set1_epi16(sc0));
                            $acc[0] = _mm256_add_epi32(
                                $acc[0],
                                _mm256_madd_epi16(_mm256_maddubs_epi16(u, xv0), vsc),
                            );
                            $acc[1] = _mm256_add_epi32(
                                $acc[1],
                                _mm256_madd_epi16(_mm256_maddubs_epi16(u, xv1), vsc),
                            );
                            $acc[2] = _mm256_add_epi32(
                                $acc[2],
                                _mm256_madd_epi16(_mm256_maddubs_epi16(u, xv2), vsc),
                            );
                            $acc[3] = _mm256_add_epi32(
                                $acc[3],
                                _mm256_madd_epi16(_mm256_maddubs_epi16(u, xv3), vsc),
                            );
                            let sc0_i = sc0 as i32;
                            let sc1_i = sc1 as i32;
                            $corr[0] += sc0_i * bs0[s_lo] + sc1_i * bs0[s_hi];
                            $corr[1] += sc0_i * bs1[s_lo] + sc1_i * bs1[s_hi];
                            $corr[2] += sc0_i * bs2[s_lo] + sc1_i * bs2[s_hi];
                            $corr[3] += sc0_i * bs3[s_lo] + sc1_i * bs3[s_hi];
                        };
                    }

                    pair_step!(wp0, sp0, a0, c0);
                    pair_step!(wp1, sp1, a1, c1);
                    pair_step!(wp2, sp2, a2, c2);
                    pair_step!(wp3, sp3, a3, c3);
                }

                let d0 = x0.get_unchecked(b).d;
                let d1 = x1.get_unchecked(b).d;
                let d2 = x2.get_unchecked(b).d;
                let d3 = x3.get_unchecked(b).d;

                macro_rules! finish_row {
                    ($acc:expr, $corr:expr, $row_idx:expr, $wd_idx:expr) => {
                        let dw = *w_ds.get_unchecked($wd_idx);
                        out[$row_idx][0] +=
                            ((hsum_i32_256($acc[0]) - 32 * $corr[0]) as f32) * (dw * d0);
                        out[$row_idx][1] +=
                            ((hsum_i32_256($acc[1]) - 32 * $corr[1]) as f32) * (dw * d1);
                        out[$row_idx][2] +=
                            ((hsum_i32_256($acc[2]) - 32 * $corr[2]) as f32) * (dw * d2);
                        out[$row_idx][3] +=
                            ((hsum_i32_256($acc[3]) - 32 * $corr[3]) as f32) * (dw * d3);
                    };
                }

                finish_row!(a0, c0, 0, b);
                finish_row!(a1, c1, 1, nb + b);
                finish_row!(a2, c2, 2, 2 * nb + b);
                finish_row!(a3, c3, 3, 3 * nb + b);
            }
            out
        }
    }

    #[target_feature(enable = "avx2")]
    pub unsafe fn dot_q6_k_u8_4x1(
        w_qs: &[u8],
        w_sc: &[i8],
        w_ds: &[f32],
        k: usize,
        nb: usize,
        x: &[ActQ8K],
    ) -> [f32; 4] {
        unsafe {
            let mut out = [0.0f32; 4];
            for b in 0..nb {
                let xp = x.get_unchecked(b).qs.as_ptr();
                let bs = &x.get_unchecked(b).bsums;
                let dx = x.get_unchecked(b).d;
                let mut acc = [_mm256_setzero_si256(); 4];
                let mut corr = [0i32; 4];
                for pair in 0..8 {
                    let off = pair * 32;
                    let s_lo = pair * 2;
                    let s_hi = s_lo + 1;
                    let xv = _mm256_loadu_si256(xp.add(off) as *const __m256i);
                    for r in 0..4 {
                        let u = _mm256_loadu_si256(
                            w_qs.as_ptr().add(r * k + b * 256 + off) as *const __m256i
                        );
                        let sc0 = *w_sc.get_unchecked(r * nb * 16 + b * 16 + s_lo) as i16;
                        let sc1 = *w_sc.get_unchecked(r * nb * 16 + b * 16 + s_hi) as i16;
                        let vsc = _mm256_set_m128i(_mm_set1_epi16(sc1), _mm_set1_epi16(sc0));
                        acc[r] = _mm256_add_epi32(
                            acc[r],
                            _mm256_madd_epi16(_mm256_maddubs_epi16(u, xv), vsc),
                        );
                        corr[r] += (sc0 as i32) * bs[s_lo] + (sc1 as i32) * bs[s_hi];
                    }
                }
                for r in 0..4 {
                    let dw = *w_ds.get_unchecked(r * nb + b);
                    out[r] += ((hsum_i32_256(acc[r]) - 32 * corr[r]) as f32) * (dw * dx);
                }
            }
            out
        }
    }

    #[target_feature(enable = "avx2")]
    pub unsafe fn dot_q8_0_unpacked_x1(w_qs: &[i8], w_ds: &[f32], x: &[ActQ8_0], nb: usize) -> f32 {
        unsafe {
            let ones = _mm256_set1_epi16(1);
            let mut sumf = 0.0f32;
            let mut wp = w_qs.as_ptr();
            for b in 0..nb {
                let w256 = _mm256_loadu_si256(wp as *const __m256i);
                wp = wp.add(32);
                let aw = _mm256_sign_epi8(w256, w256);
                let x256 = _mm256_loadu_si256(x.get_unchecked(b).qs.as_ptr() as *const __m256i);
                sumf += (dot32_i8(aw, w256, x256, ones) as f32)
                    * (*w_ds.get_unchecked(b) * x.get_unchecked(b).d);
            }
            sumf
        }
    }

    #[target_feature(enable = "avx2")]
    pub unsafe fn dot_q8_0_unpacked_x4(
        w_qs: &[i8],
        w_ds: &[f32],
        x0: &[ActQ8_0],
        x1: &[ActQ8_0],
        x2: &[ActQ8_0],
        x3: &[ActQ8_0],
        nb: usize,
    ) -> [f32; 4] {
        unsafe {
            let ones = _mm256_set1_epi16(1);
            let (mut s0, mut s1, mut s2, mut s3) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
            let mut wp = w_qs.as_ptr();
            for b in 0..nb {
                let w256 = _mm256_loadu_si256(wp as *const __m256i);
                wp = wp.add(32);
                let aw = _mm256_sign_epi8(w256, w256);
                let dw = *w_ds.get_unchecked(b);
                let v0 = _mm256_loadu_si256(x0.get_unchecked(b).qs.as_ptr() as *const __m256i);
                let v1 = _mm256_loadu_si256(x1.get_unchecked(b).qs.as_ptr() as *const __m256i);
                let v2 = _mm256_loadu_si256(x2.get_unchecked(b).qs.as_ptr() as *const __m256i);
                let v3 = _mm256_loadu_si256(x3.get_unchecked(b).qs.as_ptr() as *const __m256i);
                s0 += (dot32_i8(aw, w256, v0, ones) as f32) * (dw * x0.get_unchecked(b).d);
                s1 += (dot32_i8(aw, w256, v1, ones) as f32) * (dw * x1.get_unchecked(b).d);
                s2 += (dot32_i8(aw, w256, v2, ones) as f32) * (dw * x2.get_unchecked(b).d);
                s3 += (dot32_i8(aw, w256, v3, ones) as f32) * (dw * x3.get_unchecked(b).d);
            }
            [s0, s1, s2, s3]
        }
    }

    /// Sign-free 256-bit AVX2 GEMV kernel for MXFP4 (decoder M=1).
    #[target_feature(enable = "avx2")]
    pub unsafe fn dot_mxfp4_q8_0_x1(w_row: &[u8], x: &[ActQ8_0], nb: usize) -> f32 {
        unsafe {
            let lut = _mm_loadu_si128(KVALUES_MXFP4_U8.as_ptr() as *const __m128i);
            let mask = _mm_set1_epi8(0x0F);
            let ones = _mm256_set1_epi16(1);
            let mut sumf = 0.0f32;
            let mut wp = w_row.as_ptr();
            for b in 0..nb {
                let d_w = e8m0_to_fp32_half(*wp);
                let raw = _mm_loadu_si128(wp.add(1) as *const __m128i);
                wp = wp.add(17);
                let lo = _mm_shuffle_epi8(lut, _mm_and_si128(raw, mask));
                let hi = _mm_shuffle_epi8(lut, _mm_and_si128(_mm_srli_epi16::<4>(raw), mask));
                let u256 = _mm256_set_m128i(hi, lo);
                let x256 = _mm256_loadu_si256(x.get_unchecked(b).qs.as_ptr() as *const __m256i);
                let dot = dot32_u8_i8(u256, x256, ones) - 12 * x.get_unchecked(b).bsum;
                sumf += (dot as f32) * (d_w * x.get_unchecked(b).d);
            }
            sumf
        }
    }

    /// Sign-free 256-bit AVX2 GEMV kernel for Q6_K (decoder M=1).
    #[target_feature(enable = "avx2")]
    pub unsafe fn dot_q6_k_q8_k_x1(w_row: &[u8], x: &[ActQ8K], nb: usize) -> f32 {
        unsafe {
            let m4 = _mm_set1_epi8(0x0F);
            let m2 = _mm_set1_epi8(0x03);
            let mut sumf = 0.0f32;
            let mut wp = w_row.as_ptr();
            for b in 0..nb {
                let ql = wp;
                let qh = wp.add(128);
                let sc = wp.add(192) as *const i8;
                let d = f16_to_f32(u16::from_le_bytes([*wp.add(208), *wp.add(209)]))
                    * x.get_unchecked(b).d;
                wp = wp.add(210);
                let xp = x.get_unchecked(b).qs.as_ptr();
                let bs = &x.get_unchecked(b).bsums;
                let mut acc = _mm256_setzero_si256();
                let mut corr = 0i32;

                for h in 0..2 {
                    let ql_h = ql.add(h * 64);
                    let qh_h = qh.add(h * 32);
                    let xh = xp.add(h * 128);
                    let sch = sc.add(h * 8);
                    let bsh = &bs[h * 8..(h + 1) * 8];

                    // Unpack both 16-byte halves -> 4x 256-bit unsigned u6 vectors (32 elems each)
                    let l0a = _mm_loadu_si128(ql_h as *const __m128i);
                    let l0b = _mm_loadu_si128(ql_h.add(16) as *const __m128i);
                    let l1a = _mm_loadu_si128(ql_h.add(32) as *const __m128i);
                    let l1b = _mm_loadu_si128(ql_h.add(48) as *const __m128i);
                    let h0a = _mm_loadu_si128(qh_h as *const __m128i);
                    let h0b = _mm_loadu_si128(qh_h.add(16) as *const __m128i);

                    let u1 = _mm256_set_m128i(
                        _mm_or_si128(
                            _mm_and_si128(l0b, m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(h0b, m2)),
                        ),
                        _mm_or_si128(
                            _mm_and_si128(l0a, m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(h0a, m2)),
                        ),
                    );
                    let u2 = _mm256_set_m128i(
                        _mm_or_si128(
                            _mm_and_si128(l1b, m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(_mm_srli_epi16::<2>(h0b), m2)),
                        ),
                        _mm_or_si128(
                            _mm_and_si128(l1a, m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(_mm_srli_epi16::<2>(h0a), m2)),
                        ),
                    );
                    let u3 = _mm256_set_m128i(
                        _mm_or_si128(
                            _mm_and_si128(_mm_srli_epi16::<4>(l0b), m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(_mm_srli_epi16::<4>(h0b), m2)),
                        ),
                        _mm_or_si128(
                            _mm_and_si128(_mm_srli_epi16::<4>(l0a), m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(_mm_srli_epi16::<4>(h0a), m2)),
                        ),
                    );
                    let u4 = _mm256_set_m128i(
                        _mm_or_si128(
                            _mm_and_si128(_mm_srli_epi16::<4>(l1b), m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(_mm_srli_epi16::<6>(h0b), m2)),
                        ),
                        _mm_or_si128(
                            _mm_and_si128(_mm_srli_epi16::<4>(l1a), m4),
                            _mm_slli_epi16::<4>(_mm_and_si128(_mm_srli_epi16::<6>(h0a), m2)),
                        ),
                    );

                    macro_rules! pair_acc {
                        ($u:expr, $xoff:expr, $s0:expr, $s1:expr) => {
                            let s0 = *sch.add($s0) as i16;
                            let s1 = *sch.add($s1) as i16;
                            let vsc = _mm256_set_m128i(_mm_set1_epi16(s1), _mm_set1_epi16(s0));
                            let xv = _mm256_loadu_si256(xh.add($xoff) as *const __m256i);
                            acc = _mm256_add_epi32(
                                acc,
                                _mm256_madd_epi16(_mm256_maddubs_epi16($u, xv), vsc),
                            );
                            corr += (s0 as i32) * bsh[$s0] + (s1 as i32) * bsh[$s1];
                        };
                    }

                    pair_acc!(u1, 0, 0, 1);
                    pair_acc!(u2, 32, 2, 3);
                    pair_acc!(u3, 64, 4, 5);
                    pair_acc!(u4, 96, 6, 7);
                }
                sumf += d * ((hsum_i32_256(acc) - 32 * corr) as f32);
            }
            sumf
        }
    }
}
