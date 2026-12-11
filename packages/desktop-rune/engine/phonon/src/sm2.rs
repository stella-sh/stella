#![allow(unsafe_op_in_unsafe_fn)]

//! `Sm2` (Sparse-Mask + 2-bit Nonzero) 100% lossless five-value weight representation & SIMD GEMM.
//!
//! Phonon-2.5 five-value weights are 51.1% zeros and 48.9% 4-level nonzeros `{-hi, -lo, +lo, +hi}`:
//! - 1 bit per weight nonzero mask + 2 bits per nonzero weight = **~1.98 bits/weight** (~151 MB
//!   for all 24 Conformer layers, half the size of 4-bit panels, 2× faster NVMe streaming!).
//! - Hardware BMI2 `_pdep_u64` expands 8 weights straight into 8 byte indices (`0..=4`) in 2
//!   instructions, feeding `vpshufb` straight into the 16 KB L1D `w_l1` panel buffer with zero
//!   intermediate RAM allocation!

use crate::fp16::decode_f16_slice;
use crate::kernels::{CpuTier, QuantActivations, tier_supported};
use crate::pool::ThreadPool;

/// 2 KB LUT mapping 8-bit nonzero mask -> 8-byte `pdep` mask (`0x03` in nonzero byte lanes).
#[cfg(target_arch = "x86_64")]
static EXP_BYTE: [u64; 256] = {
    let mut t = [0u64; 256];
    let mut m = 0usize;
    while m < 256 {
        let mut v = 0u64;
        let mut b = 0usize;
        while b < 8 {
            if (m & (1 << b)) != 0 {
                v |= 0x03u64 << (b * 8);
            }
            b += 1;
        }
        t[m] = v;
        m += 1;
    }
    t
};

/// 2 KB LUT mapping 8-bit nonzero mask -> `+1` byte addend (`0x01` in nonzero byte lanes).
#[cfg(target_arch = "x86_64")]
static EXP_ADD: [u64; 256] = {
    let mut t = [0u64; 256];
    let mut m = 0usize;
    while m < 256 {
        let mut v = 0u64;
        let mut b = 0usize;
        while b < 8 {
            if (m & (1 << b)) != 0 {
                v |= 0x01u64 << (b * 8);
            }
            b += 1;
        }
        t[m] = v;
        m += 1;
    }
    t
};

/// 256-byte LUT mapping 8-bit nonzero mask -> number of 2-bit nonzero payload bits (`popcnt(m) * 2`).
#[cfg(target_arch = "x86_64")]
static EXP_BITS: [u8; 256] = {
    let mut t = [0u8; 256];
    let mut m = 0usize;
    while m < 256 {
        t[m] = (m.count_ones() as u8) * 2;
        m += 1;
    }
    t
};

/// Tiny resident per-matrix metadata for a streamed `Sm2` matrix.
pub struct Sm2Meta {
    pub rows: usize,
    pub cols: usize,
    /// Compact `[q_lo, q_hi]` per row (`2 B/row` instead of `16 B/row`, saving 6.2 MB across 24 layers).
    pub q_lohi: Vec<[i8; 2]>,
    pub scale: Vec<f32>,
    pub row_sum_q: Vec<f32>,
}

impl Sm2Meta {
    #[cfg(target_arch = "x86_64")]
    #[inline(always)]
    fn row_lut_u64(&self, o: usize) -> u64 {
        let [q_lo, q_hi] = self.q_lohi[o];
        let b1 = (-q_hi) as u8 as u64;
        let b2 = (-q_lo) as u8 as u64;
        let b3 = (q_lo) as u8 as u64;
        let b4 = (q_hi) as u8 as u64;
        (b1 << 8) | (b2 << 16) | (b3 << 24) | (b4 << 32)
    }

    #[inline(always)]
    fn row_lut_arr(&self, o: usize) -> [i8; 5] {
        let [q_lo, q_hi] = self.q_lohi[o];
        [0, -q_hi, -q_lo, q_lo, q_hi]
    }

    pub fn from_scales_and_nets(
        rows: usize,
        cols: usize,
        lo_f16: &[u8],
        hi_f16: &[u8],
        net_lo: &[i16],
        net_hi: &[i16],
        qmax: i32,
    ) -> Result<Self, String> {
        if rows == 0 || cols == 0 || rows % 4 != 0 || cols % 128 != 0 || cols > 4096 {
            return Err(format!("invalid Sm2Meta shape [{rows}, {cols}]"));
        }
        if lo_f16.len() != 2 * rows || hi_f16.len() != 2 * rows || net_lo.len() != rows || net_hi.len() != rows {
            return Err(format!("Sm2Meta metadata length mismatch for [{rows}, {cols}]"));
        }
        let lo = decode_f16_slice(lo_f16);
        let hi = decode_f16_slice(hi_f16);
        let mut q_lohi = vec![[0i8; 2]; rows];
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
            q_lohi[o] = [q_lo, q_hi];
            scale[o] = sc;
            let sum_q = (net_lo[o] as i64) * (q_lo as i64) + (net_hi[o] as i64) * (q_hi as i64);
            row_sum_q[o] = sum_q as f32;
        }

        Ok(Self {
            rows,
            cols,
            q_lohi,
            scale,
            row_sum_q,
        })
    }
}

/// Pack row-major five-value `codes` (`0=-hi, 1=-lo, 2=0, 3=+lo, 4=+hi`) into an `Sm2` binary payload,
/// also returning `(net_lo[rows], net_hi[rows])` for exact `row_sum_q` reconstruction at any `qmax`.
pub fn pack_sm2_matrix(rows: usize, cols: usize, codes: &[u8]) -> (Vec<u8>, Vec<i16>, Vec<i16>) {
    assert_eq!(rows % 4, 0);
    assert_eq!(cols % 128, 0);
    assert_eq!(codes.len(), rows * cols);

    let mut net_lo = vec![0i16; rows];
    let mut net_hi = vec![0i16; rows];
    for o in 0..rows {
        let mut nl = 0i32;
        let mut nh = 0i32;
        for &c in &codes[o * cols..(o + 1) * cols] {
            match c {
                0 => nh -= 1,
                1 => nl -= 1,
                3 => nl += 1,
                4 => nh += 1,
                _ => {}
            }
        }
        net_lo[o] = nl as i16;
        net_hi[o] = nh as i16;
    }

    let n_panels = rows / 4;
    let mask_row_bytes = cols / 8;
    let mut panel_offsets = vec![0u32; n_panels];
    let mut panel_data = Vec::with_capacity(rows * cols / 4 + n_panels * 16);

    for p in 0..n_panels {
        panel_offsets[p] = panel_data.len() as u32;
        let mut row_nz: [Vec<u8>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
        let mut masks = vec![0u8; 4 * mask_row_bytes];

        for r in 0..4 {
            let o = p * 4 + r;
            let src = &codes[o * cols..(o + 1) * cols];
            let m_dst = &mut masks[r * mask_row_bytes..(r + 1) * mask_row_bytes];
            let nz = &mut row_nz[r];
            let mut cur_byte = 0u8;
            let mut cur_bits = 0u32;

            for blk in 0..mask_row_bytes {
                let mut m8 = 0u8;
                let base = blk * 8;
                for b in 0..8 {
                    let c = src[base + b];
                    if c != 2 {
                        m8 |= 1u8 << b;
                        // Map {0=-hi, 1=-lo, 3=+lo, 4=+hi} -> 2-bit {0, 1, 2, 3}
                        let nz2: u8 = match c {
                            0 => 0,
                            1 => 1,
                            3 => 2,
                            4 => 3,
                            _ => 0,
                        };
                        cur_byte |= nz2 << cur_bits;
                        cur_bits += 2;
                        if cur_bits == 8 {
                            nz.push(cur_byte);
                            cur_byte = 0;
                            cur_bits = 0;
                        }
                    }
                }
                m_dst[blk] = m8;
            }
            if cur_bits > 0 {
                nz.push(cur_byte);
            }
        }

        let mut row_nz_off = [0u16; 4];
        let mut off = 0usize;
        for r in 0..4 {
            assert!(off <= u16::MAX as usize);
            row_nz_off[r] = off as u16;
            off += row_nz[r].len();
        }
        for &ro in &row_nz_off {
            panel_data.extend_from_slice(&ro.to_le_bytes());
        }
        panel_data.extend_from_slice(&masks);
        for r in 0..4 {
            panel_data.extend_from_slice(&row_nz[r]);
        }
        // 8 bytes of trailing zero padding so unaligned u64 reads are always in-bounds!
        panel_data.extend_from_slice(&[0u8; 8]);
    }

    let mut out = Vec::with_capacity(n_panels * 4 + panel_data.len());
    for &po in &panel_offsets {
        out.extend_from_slice(&po.to_le_bytes());
    }
    out.extend_from_slice(&panel_data);
    (out, net_lo, net_hi)
}

/// Shape-validated zero-copy view of one `Sm2` matrix inside a streamed layer buffer.
/// Constructible only via `Sm2Payload::validate`, guaranteeing all panel/row/bitstream offsets
/// (including the 8-byte unaligned u64 read pad) are strictly in-bounds before any unsafe SIMD GEMM.
#[derive(Clone, Copy)]
pub struct Sm2Payload<'a> {
    bytes: &'a [u8],
    rows: usize,
    cols: usize,
}

impl<'a> Sm2Payload<'a> {
    pub fn validate(bytes: &'a [u8], rows: usize, cols: usize) -> Result<Self, String> {
        validate_sm2_payload(bytes, rows, cols)?;
        Ok(Self { bytes, rows, cols })
    }
}

/// Validate all panel offsets and lengths inside an `Sm2` payload using 8-byte word popcount.
pub fn validate_sm2_payload(bytes: &[u8], rows: usize, cols: usize) -> Result<(), String> {
    if rows == 0 || cols == 0 || rows % 4 != 0 || cols % 128 != 0 || cols > 4096 {
        return Err(format!("invalid sm2 shape [{rows}, {cols}]"));
    }
    let n_panels = rows / 4;
    let table_bytes = n_panels * 4;
    if bytes.len() < table_bytes {
        return Err("sm2 payload truncated before panel table".into());
    }
    let panel_data = &bytes[table_bytes..];
    let mask_row_bytes = cols / 8;
    let nz_base = 8 + 4 * mask_row_bytes;
    let min_panel_hdr = nz_base + 8;
    for p in 0..n_panels {
        let off = u32::from_le_bytes(bytes[p * 4..p * 4 + 4].try_into().unwrap()) as usize;
        if off.checked_add(min_panel_hdr).is_none_or(|e| e > panel_data.len()) {
            return Err(format!("sm2 panel {p} offset {off} out of bounds"));
        }
        let pd = &panel_data[off..];
        let mut r = 0usize;
        while r < 4 {
            let ro = u16::from_le_bytes([pd[r * 2], pd[r * 2 + 1]]) as usize;
            let mask_slice = &pd[8 + r * mask_row_bytes..8 + (r + 1) * mask_row_bytes];
            let mut nnz = 0usize;
            for ch in mask_slice.chunks_exact(8) {
                let w = u64::from_ne_bytes([ch[0], ch[1], ch[2], ch[3], ch[4], ch[5], ch[6], ch[7]]);
                nnz += w.count_ones() as usize;
            }
            let need_bytes = (nnz * 2 + 7) >> 3;
            if nz_base + ro + need_bytes + 8 > pd.len() {
                return Err(format!("sm2 panel {p} row {r} nz stream truncated"));
            }
            r += 1;
        }
    }
    Ok(())
}

/// Compute `out[M, N] = act[M, K] @ sm2[N, K]^T` in parallel using dynamic panel stealing!
pub fn gemm_sm2(
    tier: CpuTier,
    pool: &ThreadPool,
    act: &QuantActivations,
    meta: &Sm2Meta,
    payload: Sm2Payload<'_>,
    out: &mut [f32],
) {
    let m_total = act.rows;
    let n_total = meta.rows;
    let k = meta.cols;
    assert!(tier_supported(tier), "unsupported CPU tier {:?}", tier);
    assert_eq!(act.cols, k, "gemm_sm2: activation cols mismatch");
    assert_eq!(payload.rows, n_total, "gemm_sm2: payload rows mismatch");
    assert_eq!(payload.cols, k, "gemm_sm2: payload cols mismatch");
    assert!(k <= 4096 && k % 128 == 0, "gemm_sm2: unsupported k={k}");
    assert_eq!(n_total % 4, 0);
    assert!(act.row_stride >= k);
    assert!(act.data.len() >= m_total.saturating_mul(act.row_stride));
    assert!(act.x_min.len() >= m_total && act.x_scale.len() >= m_total);
    assert_eq!(out.len(), m_total * n_total);
    if m_total == 0 || n_total == 0 {
        return;
    }

    let n_panels = n_total / 4;
    let out_ptr = out.as_mut_ptr() as usize;
    let bytes = payload.bytes;
    let table_bytes = n_panels * 4;
    assert!(bytes.len() >= table_bytes);

    #[cfg(target_arch = "x86_64")]
    let has_bmi2 = std::arch::is_x86_feature_detected!("bmi2");

    pool.parallel_for_chunks(n_panels, 4, |p_start, p_end| {
        let out_base = out_ptr as *mut f32;
        match tier {
            #[cfg(target_arch = "x86_64")]
            CpuTier::Avx512Vnni if has_bmi2 => unsafe {
                gemm_sm2_avx512vnni_bmi2(act, meta, bytes, out_base, m_total, p_start, p_end);
            },
            #[cfg(target_arch = "x86_64")]
            CpuTier::AvxVnni if has_bmi2 => unsafe {
                gemm_sm2_avxvnni_bmi2(act, meta, bytes, out_base, m_total, p_start, p_end);
            },
            #[cfg(target_arch = "x86_64")]
            CpuTier::Avx2 if has_bmi2 => unsafe {
                gemm_sm2_avx2_bmi2(act, meta, bytes, out_base, m_total, p_start, p_end);
            },
            #[cfg(target_arch = "aarch64")]
            CpuTier::Neon => unsafe {
                gemm_sm2_neon(act, meta, bytes, out_base, m_total, p_start, p_end);
            },
            _ => unsafe {
                gemm_sm2_scalar(act, meta, bytes, out_base, m_total, p_start, p_end);
            },
        }
    });
}

#[inline(always)]
fn expand8_scalar(m8: u8, mut raw: u64) -> [u8; 8] {
    let mut out = [0u8; 8];
    let mut b = 0usize;
    while b < 8 {
        if (m8 & (1u8 << b)) != 0 {
            out[b] = ((raw & 3) as u8) + 1;
            raw >>= 2;
        }
        b += 1;
    }
    out
}

#[inline(always)]
unsafe fn panel_slice<'a>(bytes: &'a [u8], n_panels: usize, p_idx: usize) -> &'a [u8] {
    let off = u32::from_le_bytes([
        *bytes.get_unchecked(p_idx * 4),
        *bytes.get_unchecked(p_idx * 4 + 1),
        *bytes.get_unchecked(p_idx * 4 + 2),
        *bytes.get_unchecked(p_idx * 4 + 3),
    ]) as usize;
    bytes.get_unchecked(n_panels * 4 + off..)
}

// ============================================================================
// x86_64 AVX-512 VNNI + BMI2 (`_pdep_u64` straight into L1D `[K/64, 4, 64]`)
// ============================================================================

#[cfg(target_arch = "x86_64")]
#[inline]
#[target_feature(enable = "avx512f")]
unsafe fn hsum_i32_zmm(v: std::arch::x86_64::__m512i) -> i32 {
    std::arch::x86_64::_mm512_reduce_add_epi32(v)
}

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
#[target_feature(enable = "avx512f,avx512bw,avx512vl,avx512vnni,bmi2")]
unsafe fn gemm_sm2_avx512vnni_bmi2(
    act: &QuantActivations,
    meta: &Sm2Meta,
    bytes: &[u8],
    out_base: *mut f32,
    m_total: usize,
    p_start: usize,
    p_end: usize,
) {
    use std::arch::x86_64::*;

    let n_total = meta.rows;
    let n_panels = n_total / 4;
    let k = meta.cols;
    let a_stride = act.row_stride;
    let mask_row_bytes = k / 8;
    let n_k64 = k / 64;
    let nz_base_off = 8 + 4 * mask_row_bytes;
    let a_ptr = act.data.as_ptr();
    let exp_ptr = EXP_BYTE.as_ptr();
    let add_ptr = EXP_ADD.as_ptr();
    let bits_ptr = EXP_BITS.as_ptr();

    let mut w_l1 = [0i8; 4 * 4096];
    let wl = w_l1.as_mut_ptr();

    for p_idx in p_start..p_end {
        let o = p_idx * 4;
        let pd = panel_slice(bytes, n_panels, p_idx).as_ptr();

        // Step 1: Unpack all 4 rows of the Sm2 panel ONCE into interleaved [K/64, 4, 64] L1D layout!
        // Precompute all 8 bit_pos offsets up front so all 8 unaligned loads + _pdep_u64 run out-of-order!
        for r in 0..4usize {
            let lut = _mm512_broadcast_i32x4(_mm_cvtsi64_si128(meta.row_lut_u64(o + r) as i64));
            let ro = u16::from_le_bytes([*pd.add(r * 2), *pd.add(r * 2 + 1)]) as usize;
            let mp = pd.add(8 + r * mask_row_bytes);
            let nzp = pd.add(nz_base_off + ro);
            let mut bit_pos = 0usize;

            for kb in 0..n_k64 {
                let mb = mp.add(kb * 8);
                let m0 = *mb as usize;
                let m1 = *mb.add(1) as usize;
                let m2 = *mb.add(2) as usize;
                let m3 = *mb.add(3) as usize;
                let m4 = *mb.add(4) as usize;
                let m5 = *mb.add(5) as usize;
                let m6 = *mb.add(6) as usize;
                let m7 = *mb.add(7) as usize;

                let bp0 = bit_pos;
                let bp1 = bp0 + *bits_ptr.add(m0) as usize;
                let bp2 = bp1 + *bits_ptr.add(m1) as usize;
                let bp3 = bp2 + *bits_ptr.add(m2) as usize;
                let bp4 = bp3 + *bits_ptr.add(m3) as usize;
                let bp5 = bp4 + *bits_ptr.add(m4) as usize;
                let bp6 = bp5 + *bits_ptr.add(m5) as usize;
                let bp7 = bp6 + *bits_ptr.add(m6) as usize;
                bit_pos = bp7 + *bits_ptr.add(m7) as usize;

                macro_rules! dep8_at {
                    ($m:expr, $bp:expr) => {{
                        let raw = (nzp.add($bp >> 3) as *const u64).read_unaligned() >> ($bp & 7);
                        _pdep_u64(raw, *exp_ptr.add($m)).wrapping_add(*add_ptr.add($m)) as i64
                    }};
                }
                let u0 = dep8_at!(m0, bp0);
                let u1 = dep8_at!(m1, bp1);
                let u2 = dep8_at!(m2, bp2);
                let u3 = dep8_at!(m3, bp3);
                let u4 = dep8_at!(m4, bp4);
                let u5 = dep8_at!(m5, bp5);
                let u6 = dep8_at!(m6, bp6);
                let u7 = dep8_at!(m7, bp7);
                let codes = _mm512_set_epi64(u7, u6, u5, u4, u3, u2, u1, u0);
                let w_i8 = _mm512_shuffle_epi8(lut, codes);
                _mm512_storeu_si512(wl.add(kb * 256 + r * 64) as *mut _, w_i8);
            }
        }

        // Step 2: Identical MR=6 x NR=4 zero-spill AVX-512 VNNI GEMM over w_l1!
        let sc = [meta.scale[o], meta.scale[o + 1], meta.scale[o + 2], meta.scale[o + 3]];
        let rsum = [meta.row_sum_q[o], meta.row_sum_q[o + 1], meta.row_sum_q[o + 2], meta.row_sum_q[o + 3]];

        let mut m = 0usize;
        while m + 6 <= m_total {
            let ap0 = a_ptr.add(m * a_stride);
            let ap1 = a_ptr.add((m + 1) * a_stride);
            let ap2 = a_ptr.add((m + 2) * a_stride);
            let ap3 = a_ptr.add((m + 3) * a_stride);
            let ap4 = a_ptr.add((m + 4) * a_stride);
            let ap5 = a_ptr.add((m + 5) * a_stride);

            let (mut c00, mut c01, mut c02, mut c03) = (_mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512());
            let (mut c10, mut c11, mut c12, mut c13) = (_mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512());
            let (mut c20, mut c21, mut c22, mut c23) = (_mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512());
            let (mut c30, mut c31, mut c32, mut c33) = (_mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512());
            let (mut c40, mut c41, mut c42, mut c43) = (_mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512());
            let (mut c50, mut c51, mut c52, mut c53) = (_mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512());

            let mut wp = wl;
            let mut kk = 0usize;
            while kk < k {
                let w0 = _mm512_loadu_si512(wp as *const _);
                let w1 = _mm512_loadu_si512(wp.add(64) as *const _);
                let w2 = _mm512_loadu_si512(wp.add(128) as *const _);
                let w3 = _mm512_loadu_si512(wp.add(192) as *const _);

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

                wp = wp.add(256);
                kk += 64;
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
                    *dst.add(rn) = sc[rn] * (xs * (accs[rm][rn] as f32) + xm * rsum[rn]);
                }
            }
            m += 6;
        }

        while m < m_total {
            let ap = a_ptr.add(m * a_stride);
            let (mut c0, mut c1, mut c2, mut c3) = (_mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512(), _mm512_setzero_si512());
            let mut wp = wl;
            let mut kk = 0usize;
            while kk < k {
                let a = _mm512_loadu_si512(ap.add(kk) as *const _);
                c0 = _mm512_dpbusd_epi32(c0, a, _mm512_loadu_si512(wp as *const _));
                c1 = _mm512_dpbusd_epi32(c1, a, _mm512_loadu_si512(wp.add(64) as *const _));
                c2 = _mm512_dpbusd_epi32(c2, a, _mm512_loadu_si512(wp.add(128) as *const _));
                c3 = _mm512_dpbusd_epi32(c3, a, _mm512_loadu_si512(wp.add(192) as *const _));
                wp = wp.add(256);
                kk += 64;
            }
            let xm = act.x_min[m];
            let xs = act.x_scale[m];
            let dst = out_base.add(m * n_total + o);
            let accs = [hsum_i32_zmm(c0), hsum_i32_zmm(c1), hsum_i32_zmm(c2), hsum_i32_zmm(c3)];
            for rn in 0..4 {
                *dst.add(rn) = sc[rn] * (xs * (accs[rn] as f32) + xm * rsum[rn]);
            }
            m += 1;
        }
    }
}

// ============================================================================
// x86_64 AVX-VNNI + BMI2 (Intel Core Ultra / 12th-14th Gen, MR=3 x NR=4!)
// ============================================================================

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2,avxvnni,bmi2")]
unsafe fn gemm_sm2_avxvnni_bmi2(
    act: &QuantActivations,
    meta: &Sm2Meta,
    bytes: &[u8],
    out_base: *mut f32,
    m_total: usize,
    p_start: usize,
    p_end: usize,
) {
    use std::arch::x86_64::*;

    let n_total = meta.rows;
    let n_panels = n_total / 4;
    let k = meta.cols;
    let a_stride = act.row_stride;
    let mask_row_bytes = k / 8;
    let n_k32 = k / 32;
    let nz_base_off = 8 + 4 * mask_row_bytes;
    let a_ptr = act.data.as_ptr();
    let exp_ptr = EXP_BYTE.as_ptr();
    let add_ptr = EXP_ADD.as_ptr();
    let bits_ptr = EXP_BITS.as_ptr();

    // Interleaved [K/32, 4, 32] L1D unpacked panel (<= 16 KB, ZERO 4KB L1D cache-set aliasing!).
    let mut w_l1 = [0i8; 4 * 4096];
    let wl = w_l1.as_mut_ptr();

    for p_idx in p_start..p_end {
        let o = p_idx * 4;
        let pd = panel_slice(bytes, n_panels, p_idx).as_ptr();

        for r in 0..4usize {
            let lut = _mm256_broadcastsi128_si256(_mm_cvtsi64_si128(meta.row_lut_u64(o + r) as i64));
            let ro = u16::from_le_bytes([*pd.add(r * 2), *pd.add(r * 2 + 1)]) as usize;
            let mp = pd.add(8 + r * mask_row_bytes);
            let nzp = pd.add(nz_base_off + ro);
            let mut bit_pos = 0usize;

            for kb in 0..n_k32 {
                let mb = mp.add(kb * 4);
                let m0 = *mb as usize;
                let m1 = *mb.add(1) as usize;
                let m2 = *mb.add(2) as usize;
                let m3 = *mb.add(3) as usize;

                let bp0 = bit_pos;
                let bp1 = bp0 + *bits_ptr.add(m0) as usize;
                let bp2 = bp1 + *bits_ptr.add(m1) as usize;
                let bp3 = bp2 + *bits_ptr.add(m2) as usize;
                bit_pos = bp3 + *bits_ptr.add(m3) as usize;

                let raw0 = (nzp.add(bp0 >> 3) as *const u64).read_unaligned() >> (bp0 & 7);
                let b0 = _pdep_u64(raw0, *exp_ptr.add(m0)).wrapping_add(*add_ptr.add(m0));

                let raw1 = (nzp.add(bp1 >> 3) as *const u64).read_unaligned() >> (bp1 & 7);
                let b1 = _pdep_u64(raw1, *exp_ptr.add(m1)).wrapping_add(*add_ptr.add(m1));

                let raw2 = (nzp.add(bp2 >> 3) as *const u64).read_unaligned() >> (bp2 & 7);
                let b2 = _pdep_u64(raw2, *exp_ptr.add(m2)).wrapping_add(*add_ptr.add(m2));

                let raw3 = (nzp.add(bp3 >> 3) as *const u64).read_unaligned() >> (bp3 & 7);
                let b3 = _pdep_u64(raw3, *exp_ptr.add(m3)).wrapping_add(*add_ptr.add(m3));

                let codes = _mm256_set_epi64x(b3 as i64, b2 as i64, b1 as i64, b0 as i64);
                let w_i8 = _mm256_shuffle_epi8(lut, codes);
                _mm256_storeu_si256(wl.add(kb * 128 + r * 32) as *mut _, w_i8);
            }
        }

        let sc = [meta.scale[o], meta.scale[o + 1], meta.scale[o + 2], meta.scale[o + 3]];
        let rsum = [meta.row_sum_q[o], meta.row_sum_q[o + 1], meta.row_sum_q[o + 2], meta.row_sum_q[o + 3]];

        // MR=3 x NR=4 zero-spill (12 YMM accumulators + 3 A + 1 W = 16 YMM!)
        let mut m = 0usize;
        while m + 3 <= m_total {
            let ap0 = a_ptr.add(m * a_stride);
            let ap1 = a_ptr.add((m + 1) * a_stride);
            let ap2 = a_ptr.add((m + 2) * a_stride);
            let (mut c00, mut c01, mut c02, mut c03) = (_mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256());
            let (mut c10, mut c11, mut c12, mut c13) = (_mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256());
            let (mut c20, mut c21, mut c22, mut c23) = (_mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256());

            let mut wp = wl;
            let mut kk = 0usize;
            while kk < k {
                let a0 = _mm256_loadu_si256(ap0.add(kk) as *const _);
                let a1 = _mm256_loadu_si256(ap1.add(kk) as *const _);
                let a2 = _mm256_loadu_si256(ap2.add(kk) as *const _);

                let w = _mm256_loadu_si256(wp as *const _);
                c00 = _mm256_dpbusd_avx_epi32(c00, a0, w);
                c10 = _mm256_dpbusd_avx_epi32(c10, a1, w);
                c20 = _mm256_dpbusd_avx_epi32(c20, a2, w);

                let w = _mm256_loadu_si256(wp.add(32) as *const _);
                c01 = _mm256_dpbusd_avx_epi32(c01, a0, w);
                c11 = _mm256_dpbusd_avx_epi32(c11, a1, w);
                c21 = _mm256_dpbusd_avx_epi32(c21, a2, w);

                let w = _mm256_loadu_si256(wp.add(64) as *const _);
                c02 = _mm256_dpbusd_avx_epi32(c02, a0, w);
                c12 = _mm256_dpbusd_avx_epi32(c12, a1, w);
                c22 = _mm256_dpbusd_avx_epi32(c22, a2, w);

                let w = _mm256_loadu_si256(wp.add(96) as *const _);
                c03 = _mm256_dpbusd_avx_epi32(c03, a0, w);
                c13 = _mm256_dpbusd_avx_epi32(c13, a1, w);
                c23 = _mm256_dpbusd_avx_epi32(c23, a2, w);

                wp = wp.add(128);
                kk += 32;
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
                    *dst.add(rn) = sc[rn] * (xs * (accs[rm][rn] as f32) + xm * rsum[rn]);
                }
            }
            m += 3;
        }

        while m < m_total {
            let ap = a_ptr.add(m * a_stride);
            let (mut c0, mut c1, mut c2, mut c3) = (_mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256());
            let mut wp = wl;
            let mut kk = 0usize;
            while kk < k {
                let a = _mm256_loadu_si256(ap.add(kk) as *const _);
                c0 = _mm256_dpbusd_avx_epi32(c0, a, _mm256_loadu_si256(wp as *const _));
                c1 = _mm256_dpbusd_avx_epi32(c1, a, _mm256_loadu_si256(wp.add(32) as *const _));
                c2 = _mm256_dpbusd_avx_epi32(c2, a, _mm256_loadu_si256(wp.add(64) as *const _));
                c3 = _mm256_dpbusd_avx_epi32(c3, a, _mm256_loadu_si256(wp.add(96) as *const _));
                wp = wp.add(128);
                kk += 32;
            }
            let xm = act.x_min[m];
            let xs = act.x_scale[m];
            let dst = out_base.add(m * n_total + o);
            let accs = [hsum_i32_ymm(c0), hsum_i32_ymm(c1), hsum_i32_ymm(c2), hsum_i32_ymm(c3)];
            for rn in 0..4 {
                *dst.add(rn) = sc[rn] * (xs * (accs[rn] as f32) + xm * rsum[rn]);
            }
            m += 1;
        }
    }
}

// ============================================================================
// x86_64 Plain AVX2 + BMI2 (`vpmaddubsw` + `vpmaddwd`, Q_MAX=64)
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
#[target_feature(enable = "avx2,bmi2")]
unsafe fn gemm_sm2_avx2_bmi2(
    act: &QuantActivations,
    meta: &Sm2Meta,
    bytes: &[u8],
    out_base: *mut f32,
    m_total: usize,
    p_start: usize,
    p_end: usize,
) {
    use std::arch::x86_64::*;

    let n_total = meta.rows;
    let n_panels = n_total / 4;
    let k = meta.cols;
    let a_stride = act.row_stride;
    let mask_row_bytes = k / 8;
    let n_k32 = k / 32;
    let nz_base_off = 8 + 4 * mask_row_bytes;
    let a_ptr = act.data.as_ptr();
    let exp_ptr = EXP_BYTE.as_ptr();
    let add_ptr = EXP_ADD.as_ptr();
    let bits_ptr = EXP_BITS.as_ptr();
    let ones = _mm256_set1_epi16(1);

    let mut w_l1 = [0i8; 4 * 4096];
    let wl = w_l1.as_mut_ptr();

    for p_idx in p_start..p_end {
        let o = p_idx * 4;
        let pd = panel_slice(bytes, n_panels, p_idx).as_ptr();

        for r in 0..4usize {
            let lut = _mm256_broadcastsi128_si256(_mm_cvtsi64_si128(meta.row_lut_u64(o + r) as i64));
            let ro = u16::from_le_bytes([*pd.add(r * 2), *pd.add(r * 2 + 1)]) as usize;
            let mp = pd.add(8 + r * mask_row_bytes);
            let nzp = pd.add(nz_base_off + ro);
            let mut bit_pos = 0usize;

            for kb in 0..n_k32 {
                let mb = mp.add(kb * 4);
                let m0 = *mb as usize;
                let m1 = *mb.add(1) as usize;
                let m2 = *mb.add(2) as usize;
                let m3 = *mb.add(3) as usize;

                let bp0 = bit_pos;
                let bp1 = bp0 + *bits_ptr.add(m0) as usize;
                let bp2 = bp1 + *bits_ptr.add(m1) as usize;
                let bp3 = bp2 + *bits_ptr.add(m2) as usize;
                bit_pos = bp3 + *bits_ptr.add(m3) as usize;

                let u0 = _pdep_u64(
                    (nzp.add(bp0 >> 3) as *const u64).read_unaligned() >> (bp0 & 7),
                    *exp_ptr.add(m0),
                )
                .wrapping_add(*add_ptr.add(m0)) as i64;
                let u1 = _pdep_u64(
                    (nzp.add(bp1 >> 3) as *const u64).read_unaligned() >> (bp1 & 7),
                    *exp_ptr.add(m1),
                )
                .wrapping_add(*add_ptr.add(m1)) as i64;
                let u2 = _pdep_u64(
                    (nzp.add(bp2 >> 3) as *const u64).read_unaligned() >> (bp2 & 7),
                    *exp_ptr.add(m2),
                )
                .wrapping_add(*add_ptr.add(m2)) as i64;
                let u3 = _pdep_u64(
                    (nzp.add(bp3 >> 3) as *const u64).read_unaligned() >> (bp3 & 7),
                    *exp_ptr.add(m3),
                )
                .wrapping_add(*add_ptr.add(m3)) as i64;
                let codes = _mm256_set_epi64x(u3, u2, u1, u0);
                let w_i8 = _mm256_shuffle_epi8(lut, codes);
                _mm256_storeu_si256(wl.add(kb * 128 + r * 32) as *mut _, w_i8);
            }
        }

        let sc = [meta.scale[o], meta.scale[o + 1], meta.scale[o + 2], meta.scale[o + 3]];
        let rsum = [meta.row_sum_q[o], meta.row_sum_q[o + 1], meta.row_sum_q[o + 2], meta.row_sum_q[o + 3]];

        let mut m = 0usize;
        while m + 2 <= m_total {
            let ap0 = a_ptr.add(m * a_stride);
            let ap1 = a_ptr.add((m + 1) * a_stride);
            let (mut c00, mut c01, mut c02, mut c03) = (_mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256());
            let (mut c10, mut c11, mut c12, mut c13) = (_mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256());
            let mut wp = wl;
            let mut kk = 0usize;
            while kk < k {
                let a0 = _mm256_loadu_si256(ap0.add(kk) as *const _);
                let a1 = _mm256_loadu_si256(ap1.add(kk) as *const _);
                let w0 = _mm256_loadu_si256(wp as *const _);
                c00 = dpbusd_avx2_emul(c00, a0, w0, ones);
                c10 = dpbusd_avx2_emul(c10, a1, w0, ones);
                let w1 = _mm256_loadu_si256(wp.add(32) as *const _);
                c01 = dpbusd_avx2_emul(c01, a0, w1, ones);
                c11 = dpbusd_avx2_emul(c11, a1, w1, ones);
                let w2 = _mm256_loadu_si256(wp.add(64) as *const _);
                c02 = dpbusd_avx2_emul(c02, a0, w2, ones);
                c12 = dpbusd_avx2_emul(c12, a1, w2, ones);
                let w3 = _mm256_loadu_si256(wp.add(96) as *const _);
                c03 = dpbusd_avx2_emul(c03, a0, w3, ones);
                c13 = dpbusd_avx2_emul(c13, a1, w3, ones);
                wp = wp.add(128);
                kk += 32;
            }
            let accs = [
                [hsum_i32_ymm(c00), hsum_i32_ymm(c01), hsum_i32_ymm(c02), hsum_i32_ymm(c03)],
                [hsum_i32_ymm(c10), hsum_i32_ymm(c11), hsum_i32_ymm(c12), hsum_i32_ymm(c13)],
            ];
            for rm in 0..2 {
                let xm = act.x_min[m + rm];
                let xs = act.x_scale[m + rm];
                let dst = out_base.add((m + rm) * n_total + o);
                for rn in 0..4 {
                    *dst.add(rn) = sc[rn] * (xs * (accs[rm][rn] as f32) + xm * rsum[rn]);
                }
            }
            m += 2;
        }
        while m < m_total {
            let ap = a_ptr.add(m * a_stride);
            let (mut c0, mut c1, mut c2, mut c3) = (_mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256(), _mm256_setzero_si256());
            let mut wp = wl;
            let mut kk = 0usize;
            while kk < k {
                let a = _mm256_loadu_si256(ap.add(kk) as *const _);
                c0 = dpbusd_avx2_emul(c0, a, _mm256_loadu_si256(wp as *const _), ones);
                c1 = dpbusd_avx2_emul(c1, a, _mm256_loadu_si256(wp.add(32) as *const _), ones);
                c2 = dpbusd_avx2_emul(c2, a, _mm256_loadu_si256(wp.add(64) as *const _), ones);
                c3 = dpbusd_avx2_emul(c3, a, _mm256_loadu_si256(wp.add(96) as *const _), ones);
                wp = wp.add(128);
                kk += 32;
            }
            let xm = act.x_min[m];
            let xs = act.x_scale[m];
            let dst = out_base.add(m * n_total + o);
            let accs = [hsum_i32_ymm(c0), hsum_i32_ymm(c1), hsum_i32_ymm(c2), hsum_i32_ymm(c3)];
            for rn in 0..4 {
                *dst.add(rn) = sc[rn] * (xs * (accs[rn] as f32) + xm * rsum[rn]);
            }
            m += 1;
        }
    }
}

// ============================================================================
// AArch64 NEON + Portable Scalar Fallback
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
unsafe fn gemm_sm2_neon(
    act: &QuantActivations,
    meta: &Sm2Meta,
    bytes: &[u8],
    out_base: *mut f32,
    m_total: usize,
    p_start: usize,
    p_end: usize,
) {
    use std::arch::aarch64::*;

    let n_total = meta.rows;
    let n_panels = n_total / 4;
    let k = meta.cols;
    let a_stride = act.row_stride;
    let mask_row_bytes = k / 8;
    let nz_base_off = 8 + 4 * mask_row_bytes;
    let a_ptr = act.data.as_ptr();

    let mut w_l1 = [0i8; 4 * 4096];
    let wl = w_l1.as_mut_ptr();

    for p_idx in p_start..p_end {
        let o = p_idx * 4;
        let pd = panel_slice(bytes, n_panels, p_idx).as_ptr();
        for r in 0..4usize {
            let lut = meta.row_lut_arr(o + r);
            let ro = u16::from_le_bytes([*pd.add(r * 2), *pd.add(r * 2 + 1)]) as usize;
            let mp = pd.add(8 + r * mask_row_bytes);
            let nzp = pd.add(nz_base_off + ro);
            let dst_r = wl.add(r * k);
            let mut bit_pos = 0usize;
            for blk in 0..mask_row_bytes {
                let m8 = *mp.add(blk);
                let raw = (nzp.add(bit_pos >> 3) as *const u64).read_unaligned() >> (bit_pos & 7);
                let ex = expand8_scalar(m8, raw);
                for j in 0..8 {
                    *dst_r.add(blk * 8 + j) = lut[ex[j] as usize];
                }
                bit_pos += (m8.count_ones() as usize) * 2;
            }
        }
        let sc = [meta.scale[o], meta.scale[o + 1], meta.scale[o + 2], meta.scale[o + 3]];
        let rsum = [meta.row_sum_q[o], meta.row_sum_q[o + 1], meta.row_sum_q[o + 2], meta.row_sum_q[o + 3]];
        let wp0 = wl;
        let wp1 = wl.add(k);
        let wp2 = wl.add(2 * k);
        let wp3 = wl.add(3 * k);

        for m in 0..m_total {
            let ap = a_ptr.add(m * a_stride);
            let (mut c0, mut c1, mut c2, mut c3) = (vdupq_n_s32(0), vdupq_n_s32(0), vdupq_n_s32(0), vdupq_n_s32(0));
            let mut kk = 0usize;
            while kk < k {
                let a = vld1q_u8(ap.add(kk));
                c0 = dot16_u8_i8_neon(c0, a, vld1q_s8(wp0.add(kk)));
                c1 = dot16_u8_i8_neon(c1, a, vld1q_s8(wp1.add(kk)));
                c2 = dot16_u8_i8_neon(c2, a, vld1q_s8(wp2.add(kk)));
                c3 = dot16_u8_i8_neon(c3, a, vld1q_s8(wp3.add(kk)));
                kk += 16;
            }
            let xm = act.x_min[m];
            let xs = act.x_scale[m];
            let dst = out_base.add(m * n_total + o);
            let accs = [vaddvq_s32(c0), vaddvq_s32(c1), vaddvq_s32(c2), vaddvq_s32(c3)];
            for rn in 0..4 {
                *dst.add(rn) = sc[rn] * (xs * (accs[rn] as f32) + xm * rsum[rn]);
            }
        }
    }
}

unsafe fn gemm_sm2_scalar(
    act: &QuantActivations,
    meta: &Sm2Meta,
    bytes: &[u8],
    out_base: *mut f32,
    m_total: usize,
    p_start: usize,
    p_end: usize,
) {
    let n_total = meta.rows;
    let n_panels = n_total / 4;
    let k = meta.cols;
    let a_stride = act.row_stride;
    let mask_row_bytes = k / 8;
    let nz_base_off = 8 + 4 * mask_row_bytes;
    let mut w_row = [0i8; 4096];

    for p_idx in p_start..p_end {
        let o0 = p_idx * 4;
        let pd = panel_slice(bytes, n_panels, p_idx).as_ptr();
        for r in 0..4usize {
            let o = o0 + r;
            let lut = meta.row_lut_arr(o);
            let sc_w = meta.scale[o];
            let rsum = meta.row_sum_q[o];
            let ro = u16::from_le_bytes([*pd.add(r * 2), *pd.add(r * 2 + 1)]) as usize;
            let mp = pd.add(8 + r * mask_row_bytes);
            let nzp = pd.add(nz_base_off + ro);
            let mut bit_pos = 0usize;
            for blk in 0..mask_row_bytes {
                let m8 = *mp.add(blk);
                let raw = (nzp.add(bit_pos >> 3) as *const u64).read_unaligned() >> (bit_pos & 7);
                let ex = expand8_scalar(m8, raw);
                for j in 0..8 {
                    w_row[blk * 8 + j] = lut[ex[j] as usize];
                }
                bit_pos += (m8.count_ones() as usize) * 2;
            }
            for m in 0..m_total {
                let a_row = &act.data[m * a_stride..m * a_stride + k];
                let mut acc = 0i32;
                for j in 0..k {
                    acc += (a_row[j] as i32) * (w_row[j] as i32);
                }
                *out_base.add(m * n_total + o) =
                    sc_w * (act.x_scale[m] * (acc as f32) + act.x_min[m] * rsum);
            }
        }
    }
}
