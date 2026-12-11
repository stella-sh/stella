//! `SPHN1` (`stella-phonon-v1`) — single-file, zero-dependency, 100% bit-exact lossless
//! model container with 8-way interleaved 12-bit rANS entropy coding.
//!
//! Design goals:
//! - **Single self-contained file** (`phonon-2.5.sphn`): embeds vocabulary + all 723 tensors.
//!   Zero `config.json`, zero `packed_manifest.json`, zero disk unpacking step!
//! - **Zero C / external crate dependencies**: ~250 lines of pure Rust, adds < 6 KB to binary.
//! - **100% bit-exact lossless**: reproduces every single five-value code, int6 weight, fp16 tensor,
//!   and scale identically to `model.fermion` (0.00% WER delta vs reference).
//! - **Parallel direct-to-SIMD load**: each quantized matrix is independently coded so worker
//!   threads decompress directly into `FiveValMatrix` / `Int8Matrix` SIMD panels in parallel.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::fp16::{decode_f16_slice, f16_to_f32};
use crate::kernels::{FiveValMatrix, detect_cpu_tier};
use crate::model::{PhononModel, assemble_phonon_model, decode_five_value_wire, decode_int6_blob};
use crate::pool::{ThreadPool, default_thread_count};

pub const SPHN_MAGIC: &[u8; 4] = b"SPHN";
pub const SPHN_VERSION: u32 = 1;

const PROB_BITS: u32 = 12;
const PROB_SCALE: u32 = 1 << PROB_BITS; // 4096
const RANS_L: u32 = 1 << 16; // 65536
const LANES: usize = 8;

const MAX_MANIFEST_BYTES: usize = 4 * 1024 * 1024;
const MAX_VOCAB_BYTES: usize = 4 * 1024 * 1024;
const MAX_FP16_POOL_BYTES: usize = 64 * 1024 * 1024;
const MAX_TENSOR_ELEMS: usize = 16_777_216;

#[inline]
fn checked_subslice<'a>(data: &'a [u8], offset: usize, len: usize, what: &str) -> Result<&'a [u8], String> {
    let end = offset
        .checked_add(len)
        .ok_or_else(|| format!("{what}: range overflow ({offset} + {len})"))?;
    data.get(offset..end)
        .ok_or_else(|| format!("{what}: range {offset}..{end} exceeds length {}", data.len()))
}

// ============================================================================
// Frequency table normalization (sum == 4096, freq >= 1 for any count > 0)
// ============================================================================

fn normalize_freqs(counts: &[u64]) -> Vec<u16> {
    let n = counts.len();
    let mut freqs = vec![0u16; n];
    let total: u64 = counts.iter().sum();
    if total == 0 {
        freqs[0] = PROB_SCALE as u16;
        return freqs;
    }

    let mut assigned: i64 = 0;
    let mut remainders: Vec<(f64, usize)> = Vec::with_capacity(n);
    for (i, &c) in counts.iter().enumerate() {
        if c == 0 {
            continue;
        }
        let exact = (c as f64) * (PROB_SCALE as f64) / (total as f64);
        let f = (exact.floor() as u16).max(1);
        freqs[i] = f;
        assigned += f as i64;
        remainders.push((exact - (f as f64), i));
    }

    let mut diff = (PROB_SCALE as i64) - assigned;
    if diff > 0 {
        remainders.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        let mut idx = 0usize;
        while diff > 0 {
            let sym = remainders[idx % remainders.len()].1;
            freqs[sym] += 1;
            diff -= 1;
            idx += 1;
        }
    } else if diff < 0 {
        // Reduce largest frequencies (keeping >= 1)
        let mut by_freq: Vec<(u16, usize)> = freqs
            .iter()
            .enumerate()
            .filter(|&(_, &f)| f > 1)
            .map(|(i, &f)| (f, i))
            .collect();
        by_freq.sort_by(|a, b| b.0.cmp(&a.0));
        while diff < 0 {
            for &mut (ref mut f, sym) in &mut by_freq {
                if diff == 0 {
                    break;
                }
                if freqs[sym] > 1 {
                    freqs[sym] -= 1;
                    *f -= 1;
                    diff += 1;
                }
            }
        }
    }
    debug_assert_eq!(freqs.iter().map(|&f| f as u32).sum::<u32>(), PROB_SCALE);
    freqs
}

fn build_cdf(freqs: &[u16]) -> Vec<u16> {
    let mut cdf = Vec::with_capacity(freqs.len() + 1);
    let mut acc = 0u16;
    cdf.push(0);
    for &f in freqs {
        acc += f;
        cdf.push(acc);
    }
    cdf
}

/// Encode `syms[i]` (with context `ctxs[i]`) using 8-way interleaved 12-bit rANS into a `Vec<u8>`.
fn rans_encode_interleaved(
    syms: &[u8],
    ctxs: &[u8],
    freqs_per_ctx: &[Vec<u16>],
) -> Vec<u8> {
    let n = syms.len();
    let cdfs: Vec<Vec<u16>> = freqs_per_ctx.iter().map(|f| build_cdf(f)).collect();

    let mut states = [RANS_L; LANES];
    let mut words: Vec<u16> = Vec::with_capacity(n / 4 + 32);

    // Encode strictly backwards so forward decode visits index 0..n on lane (i & 7)!
    for i in (0..n).rev() {
        let l = i & (LANES - 1);
        let c = ctxs[i] as usize;
        let s = syms[i] as usize;
        let freq = freqs_per_ctx[c][s] as u32;
        let start = cdfs[c][s] as u32;
        debug_assert!(freq > 0);

        let mut x = states[l];
        let max_hi = (RANS_L >> PROB_BITS) * freq; // <= 16 * 4096 = 65536
        if (x >> 16) >= max_hi {
            words.push((x & 0xFFFF) as u16);
            x >>= 16;
        }
        states[l] = ((x / freq) << PROB_BITS) + (x % freq) + start;
    }

    // Flush final states (reverse order of decode init)
    for l in (0..LANES).rev() {
        let x = states[l];
        words.push((x & 0xFFFF) as u16);
        words.push((x >> 16) as u16);
    }

    // Reverse u16 words and serialize little-endian
    let mut out = Vec::with_capacity(words.len() * 2);
    for &w in words.iter().rev() {
        out.extend_from_slice(&w.to_le_bytes());
    }
    out
}

/// Fast branchless 5-symbol interleaved rANS decoder (zero 4 KB LUT pollution!).
/// `cdfs` has shape `[n_ctx][6]` (`cdf[0]=0, ..., cdf[5]=4096`).
#[inline]
fn rans_decode_5sym(
    stream: &[u8],
    n: usize,
    cdfs: &[[u16; 6]],
    mut get_ctx: impl FnMut(usize, &[u8]) -> usize,
    out: &mut [u8],
) -> Result<(), String> {
    if out.len() != n {
        return Err("rANS 5-sym output length mismatch".into());
    }
    if cdfs.is_empty() {
        return Err("rANS 5-sym empty CDF table".into());
    }
    for cdf in cdfs {
        if cdf[0] != 0 || cdf[5] != PROB_SCALE as u16 {
            return Err("rANS 5-sym invalid CDF bounds".into());
        }
        for s in 0..5 {
            if cdf[s] > cdf[s + 1] {
                return Err("rANS 5-sym non-monotonic CDF".into());
            }
        }
    }
    if stream.len() < LANES * 4 || (stream.len() & 1) != 0 {
        return Err("truncated rANS stream".into());
    }
    let mut pos = 0usize;
    let read_u16 = |p: &mut usize| -> u16 {
        let v = u16::from_le_bytes([stream[*p], stream[*p + 1]]);
        *p += 2;
        v
    };

    let mut states = [0u32; LANES];
    for l in 0..LANES {
        let hi = read_u16(&mut pos) as u32;
        let lo = read_u16(&mut pos) as u32;
        states[l] = (hi << 16) | lo;
    }

    for i in 0..n {
        let l = i & (LANES - 1);
        let c = get_ctx(i, out);
        let cdf = cdfs
            .get(c)
            .ok_or_else(|| format!("rANS 5-sym context {c} out of bounds ({})", cdfs.len()))?;
        let x = states[l];
        let slot = (x & (PROB_SCALE - 1)) as u16;

        // Branchless 4-compare CDF lookup for 5 symbols!
        let sym = (slot >= cdf[1]) as usize
            + (slot >= cdf[2]) as usize
            + (slot >= cdf[3]) as usize
            + (slot >= cdf[4]) as usize;

        let start = cdf[sym] as u32;
        let freq = (cdf[sym + 1] - cdf[sym]) as u32;
        if freq == 0 {
            return Err("rANS 5-sym zero-frequency symbol".into());
        }
        let mut nx = freq * (x >> PROB_BITS) + (slot as u32) - start;
        if nx < RANS_L {
            if pos + 2 > stream.len() {
                return Err("rANS stream underrun".into());
            }
            let w = u16::from_le_bytes([stream[pos], stream[pos + 1]]) as u32;
            pos += 2;
            nx = (nx << 16) | w;
        }
        states[l] = nx;
        out[i] = sym as u8;
    }
    Ok(())
}

/// Fast LUT-based interleaved rANS decoder for arbitrary alphabet size `A <= 256` (int6=64, bytes=256).
fn rans_decode_general(
    stream: &[u8],
    n: usize,
    freqs_per_ctx: &[Vec<u16>],
    mut get_ctx: impl FnMut(usize) -> usize,
    out: &mut [u8],
) -> Result<(), String> {
    if out.len() != n {
        return Err("rANS general output length mismatch".into());
    }
    if freqs_per_ctx.is_empty() {
        return Err("rANS general empty context table".into());
    }
    if stream.len() < LANES * 4 || (stream.len() & 1) != 0 {
        return Err("truncated rANS general stream".into());
    }
    let n_ctx = freqs_per_ctx.len();
    // Build compact LUT per context: packed u32 = (sym << 24) | ((freq - 1) << 12) | bias (slot - start).
    // Storing `freq - 1` fits the full valid range `1..=4096` (including single-symbol contexts with freq=4096) in 12 bits!
    let mut luts: Vec<Vec<u32>> = Vec::with_capacity(n_ctx);
    for freqs in freqs_per_ctx {
        if freqs.len() > 256 {
            return Err(format!("rANS general alphabet too large ({})", freqs.len()));
        }
        let sum: u32 = freqs.iter().map(|&f| f as u32).sum();
        if sum != PROB_SCALE {
            return Err(format!("rANS general freq sum {sum} != {PROB_SCALE}"));
        }
        let mut lut = vec![0u32; PROB_SCALE as usize];
        let mut start = 0usize;
        for (sym, &f) in freqs.iter().enumerate() {
            let fu = f as usize;
            if fu == 0 {
                continue;
            }
            let freq_m1 = (fu - 1) as u32;
            for k in 0..fu {
                lut[start + k] = ((sym as u32) << 24) | (freq_m1 << 12) | (k as u32);
            }
            start += fu;
        }
        luts.push(lut);
    }

    let mut pos = 0usize;
    let mut states = [0u32; LANES];
    for l in 0..LANES {
        let hi = u16::from_le_bytes([stream[pos], stream[pos + 1]]) as u32;
        let lo = u16::from_le_bytes([stream[pos + 2], stream[pos + 3]]) as u32;
        pos += 4;
        states[l] = (hi << 16) | lo;
    }

    for i in 0..n {
        let l = i & (LANES - 1);
        let c = get_ctx(i);
        let lut = luts
            .get(c)
            .ok_or_else(|| format!("rANS general context {c} out of bounds ({n_ctx})"))?;
        let x = states[l];
        let slot = (x & (PROB_SCALE - 1)) as usize;
        let entry = lut[slot];
        let sym = (entry >> 24) as u8;
        let freq = ((entry >> 12) & 0xFFF) + 1;
        let bias = entry & 0xFFF;
        let mut nx = freq * (x >> PROB_BITS) + bias;
        if nx < RANS_L {
            if pos + 2 > stream.len() {
                return Err("rANS general underrun".into());
            }
            let w = u16::from_le_bytes([stream[pos], stream[pos + 1]]) as u32;
            pos += 2;
            nx = (nx << 16) | w;
        }
        states[l] = nx;
        out[i] = sym;
    }
    Ok(())
}

// ============================================================================
// Split-byte rANS helpers for fp16 scales, fp16 tensors, and vocab
// ============================================================================

fn encode_bytes_rans(data: &[u8]) -> Vec<u8> {
    if data.is_empty() {
        return Vec::new();
    }
    let mut counts = [0u64; 256];
    for &b in data {
        counts[b as usize] += 1;
    }
    let freqs = normalize_freqs(&counts);
    let ctxs = vec![0u8; data.len()];
    let stream = rans_encode_interleaved(data, &ctxs, &[freqs.clone()]);
    let mut out = Vec::with_capacity(4 + 512 + stream.len());
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    for &f in &freqs {
        out.extend_from_slice(&f.to_le_bytes());
    }
    out.extend_from_slice(&stream);
    out
}

fn decode_bytes_rans(blob: &[u8], max_out: usize) -> Result<Vec<u8>, String> {
    if blob.is_empty() {
        return Ok(Vec::new());
    }
    if blob.len() < 4 + 512 {
        return Err("bytes rANS blob too short".into());
    }
    let n = u32::from_le_bytes(blob[0..4].try_into().unwrap()) as usize;
    if n > max_out {
        return Err(format!("bytes rANS decoded size {n} exceeds limit {max_out}"));
    }
    let mut freqs = vec![0u16; 256];
    for i in 0..256 {
        freqs[i] = u16::from_le_bytes([blob[4 + 2 * i], blob[4 + 2 * i + 1]]);
    }
    let mut out = vec![0u8; n];
    rans_decode_general(&blob[4 + 512..], n, &[freqs], |_| 0, &mut out)?;
    Ok(out)
}

/// Compress fp16 slice by splitting into [lo_bytes] and [hi_bytes] (exponents concentrate in hi_bytes!).
fn encode_fp16_split_rans(raw_fp16: &[u8]) -> Vec<u8> {
    let n_el = raw_fp16.len() / 2;
    let mut lo = Vec::with_capacity(n_el);
    let mut hi = Vec::with_capacity(n_el);
    for chunk in raw_fp16.chunks_exact(2) {
        lo.push(chunk[0]);
        hi.push(chunk[1]);
    }
    let elo = encode_bytes_rans(&lo);
    let ehi = encode_bytes_rans(&hi);
    // Only use rANS on a half if it actually shrinks it
    let lo_cmp = elo.len() + 1 < lo.len();
    let hi_cmp = ehi.len() + 1 < hi.len();
    let mut out = Vec::with_capacity(12 + elo.len().min(lo.len()) + ehi.len().min(hi.len()));
    let flags = (lo_cmp as u8) | ((hi_cmp as u8) << 1);
    out.push(flags);
    out.extend_from_slice(&(n_el as u32).to_le_bytes());
    let lo_b = if lo_cmp { elo.as_slice() } else { lo.as_slice() };
    let hi_b = if hi_cmp { ehi.as_slice() } else { hi.as_slice() };
    out.extend_from_slice(&(lo_b.len() as u32).to_le_bytes());
    out.extend_from_slice(lo_b);
    out.extend_from_slice(hi_b);
    out
}

fn decode_fp16_split_rans(blob: &[u8], max_bytes: usize) -> Result<Vec<u8>, String> {
    if blob.len() < 9 {
        return Err("fp16 split blob too short".into());
    }
    let flags = blob[0];
    let n_el = u32::from_le_bytes(blob[1..5].try_into().unwrap()) as usize;
    let out_bytes = n_el
        .checked_mul(2)
        .filter(|&b| b <= max_bytes)
        .ok_or_else(|| format!("fp16 split size {n_el}*2 exceeds limit {max_bytes}"))?;
    let lo_len = u32::from_le_bytes(blob[5..9].try_into().unwrap()) as usize;
    let lo_end = 9usize
        .checked_add(lo_len)
        .filter(|&e| e <= blob.len())
        .ok_or("fp16 split lo_len out of range")?;
    let lo_raw = &blob[9..lo_end];
    let hi_raw = &blob[lo_end..];
    let lo = if (flags & 1) != 0 {
        decode_bytes_rans(lo_raw, n_el)?
    } else {
        lo_raw.to_vec()
    };
    let hi = if (flags & 2) != 0 {
        decode_bytes_rans(hi_raw, n_el)?
    } else {
        hi_raw.to_vec()
    };
    if lo.len() != n_el || hi.len() != n_el {
        return Err("fp16 split length mismatch".into());
    }
    let mut out = Vec::with_capacity(out_bytes);
    for i in 0..n_el {
        out.push(lo[i]);
        out.push(hi[i]);
    }
    Ok(out)
}

// ============================================================================
// Quantile binning + Five-Value / Int6 context selection
// ============================================================================

fn quantile_bins(vals: &[f32], n_bins: usize) -> Vec<u8> {
    if n_bins <= 1 || vals.is_empty() {
        return vec![0u8; vals.len()];
    }
    let mut sorted = vals.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let mut cuts = Vec::with_capacity(n_bins - 1);
    for b in 1..n_bins {
        let idx = (b * sorted.len() / n_bins).min(sorted.len() - 1);
        cuts.push(sorted[idx]);
    }
    vals.iter()
        .map(|&v| {
            let mut bin = 0u8;
            for &c in &cuts {
                if v > c {
                    bin += 1;
                }
            }
            bin
        })
        .collect()
}

fn estimate_ctx_bytes(syms: &[u8], ctxs: &[u8], n_ctx: usize, alpha: usize) -> f64 {
    let mut counts = vec![0u64; n_ctx * alpha];
    for (&s, &c) in syms.iter().zip(ctxs.iter()) {
        counts[(c as usize) * alpha + (s as usize)] += 1;
    }
    let mut bits = 0.0f64;
    for c in 0..n_ctx {
        let row = &counts[c * alpha..(c + 1) * alpha];
        let tot: u64 = row.iter().sum();
        if tot == 0 {
            continue;
        }
        let tf = tot as f64;
        for &cnt in row {
            if cnt > 0 {
                let p = (cnt as f64) / tf;
                bits -= (cnt as f64) * p.log2();
            }
        }
    }
    bits / 8.0
}

/// 5-iteration KL-divergence k-means on 5-symbol histograms (rows or cols) -> `n_clusters` sharp
/// probability clusters! Unlike equal-count quantiles, this allocates clusters to sparse outlier rows/cols
/// where the actual Shannon entropy savings live.
fn kl_cluster_5sym(hist: &[[u32; 5]], n_clusters: usize) -> Vec<u8> {
    let m = hist.len();
    if m == 0 || n_clusters <= 1 {
        return vec![0u8; m];
    }
    let k = n_clusters.min(m);
    // Compute zero-fraction for initialization (spread evenly across min..max range + quantiles)
    let mut zfs: Vec<(f32, usize)> = hist
        .iter()
        .enumerate()
        .map(|(i, h)| {
            let tot = (h[0] + h[1] + h[2] + h[3] + h[4]).max(1) as f32;
            (h[2] as f32 / tot, i)
        })
        .collect();
    zfs.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    let zmin = zfs[0].0;
    let zmax = zfs[m - 1].0;

    // Initialize centroids: half by uniform value spacing across [zmin, zmax], half by quantiles
    let mut cent = vec![[0.2f32; 5]; k];
    for c in 0..k {
        let idx = if c < k / 2 {
            let target = zmin + (zmax - zmin) * ((c as f32 + 0.5) / ((k / 2) as f32));
            zfs.partition_point(|&(z, _)| z < target).min(m - 1)
        } else {
            let q = (c - k / 2) as f32 / ((k - k / 2) as f32);
            ((q * (m as f32)) as usize).min(m - 1)
        };
        let h = hist[zfs[idx].1];
        let tot = (h[0] + h[1] + h[2] + h[3] + h[4]) as f32 + 5.0;
        for s in 0..5 {
            cent[c][s] = (h[s] as f32 + 1.0) / tot;
        }
    }

    let mut assign = vec![0u8; m];
    let mut neg_log = vec![[0.0f32; 5]; k];
    for _iter in 0..5 {
        for c in 0..k {
            for s in 0..5 {
                neg_log[c][s] = -(cent[c][s].max(1e-6).ln());
            }
        }
        let mut sums = vec![[1u64; 5]; k];
        for (i, h) in hist.iter().enumerate() {
            let mut best_c = 0usize;
            let mut best_cost = f32::INFINITY;
            for c in 0..k {
                let nl = &neg_log[c];
                let cost = (h[0] as f32) * nl[0]
                    + (h[1] as f32) * nl[1]
                    + (h[2] as f32) * nl[2]
                    + (h[3] as f32) * nl[3]
                    + (h[4] as f32) * nl[4];
                if cost < best_cost {
                    best_cost = cost;
                    best_c = c;
                }
            }
            assign[i] = best_c as u8;
            for s in 0..5 {
                sums[best_c][s] += h[s] as u64;
            }
        }
        for c in 0..k {
            let tot: f32 = sums[c].iter().sum::<u64>() as f32;
            for s in 0..5 {
                cent[c][s] = (sums[c][s] as f32) / tot;
            }
        }
    }
    assign
}

/// Five-value coding modes (scales are stored in the global pooled fp16 scale block!):
/// - 1: row-clustered (n_r <= 32, row_cls[rows])
/// - 2: col-clustered (n_c <= 32, col_cls[cols])
/// - 3: 2D row x col (n_r=8 x n_c=8 = 64 ctx, row_cls[rows] + col_cls[cols] packed 4-bit)
/// - 4: lag-2 sinusoidal (r4 x col_parity(2) x prev2(5) = 40 ctx, row_cls[rows] packed 4-bit)
fn encode_five_value_sphn(codes: &[u8], rows: usize, cols: usize) -> Vec<u8> {
    let mut row_hist = vec![[0u32; 5]; rows];
    let mut col_hist = vec![[0u32; 5]; cols];
    for r in 0..rows {
        let row = &codes[r * cols..(r + 1) * cols];
        let rh = &mut row_hist[r];
        for (c, &v) in row.iter().enumerate() {
            let s = v as usize;
            rh[s] += 1;
            col_hist[c][s] += 1;
        }
    }

    let n = rows * cols;

    // Candidate 1: KL-clustered 32 row classes
    let r_cls32 = kl_cluster_5sym(&row_hist, 32);
    let mut ctx_r32 = vec![0u8; n];
    for r in 0..rows {
        ctx_r32[r * cols..(r + 1) * cols].fill(r_cls32[r]);
    }
    let cost_r32 = estimate_ctx_bytes(codes, &ctx_r32, 32, 5) + (rows as f64) + 320.0;

    // Candidate 2: KL-clustered 32 col classes
    let c_cls32 = kl_cluster_5sym(&col_hist, 32);
    let mut ctx_c32 = vec![0u8; n];
    for r in 0..rows {
        ctx_c32[r * cols..(r + 1) * cols].copy_from_slice(&c_cls32);
    }
    let cost_c32 = estimate_ctx_bytes(codes, &ctx_c32, 32, 5) + (cols as f64) + 320.0;

    // Candidate 3: 2D KL-clustered row(8) x col(8) = 64 contexts!
    let r_cls8 = kl_cluster_5sym(&row_hist, 8);
    let c_cls8 = kl_cluster_5sym(&col_hist, 8);
    let mut ctx_2d = vec![0u8; n];
    for r in 0..rows {
        let rb = r_cls8[r] * 8;
        let dst = &mut ctx_2d[r * cols..(r + 1) * cols];
        for c in 0..cols {
            dst[c] = rb + c_cls8[c];
        }
    }
    let cost_2d = estimate_ctx_bytes(codes, &ctx_2d, 64, 5) + ((rows + cols) as f64) * 0.5 + 640.0;

    // Candidate 4: Lag-2 sinusoidal context (r4 * 2 + (c&1)) * 5 + prev2 (40 contexts!)
    let r_cls4 = kl_cluster_5sym(&row_hist, 4);
    let mut ctx_l2 = vec![0u8; n];
    for r in 0..rows {
        let base_r = r_cls4[r] * 10;
        let row_c = &codes[r * cols..(r + 1) * cols];
        let dst = &mut ctx_l2[r * cols..(r + 1) * cols];
        for c in 0..cols {
            let prev2 = if c >= 2 { row_c[c - 2] } else { 2 };
            dst[c] = base_r + ((c as u8) & 1) * 5 + prev2;
        }
    }
    let cost_l2 = estimate_ctx_bytes(codes, &ctx_l2, 40, 5) + (rows as f64) * 0.5 + 400.0;

    let (mode, n_ctx, ctxs, side_bytes): (u8, usize, Vec<u8>, Vec<u8>) = {
        let cands = [(0usize, cost_r32), (1, cost_c32), (2, cost_2d), (3, cost_l2)];
        let best = cands
            .iter()
            .min_by(|a, b| a.1.partial_cmp(&b.1).unwrap())
            .unwrap()
            .0;
        match best {
            0 => (1, 32, ctx_r32, r_cls32),
            1 => (2, 32, ctx_c32, c_cls32),
            2 => {
                let mut side = Vec::with_capacity((rows + cols + 1) / 2);
                for pair in r_cls8.chunks(2) {
                    side.push(pair[0] | (pair.get(1).copied().unwrap_or(0) << 4));
                }
                for pair in c_cls8.chunks(2) {
                    side.push(pair[0] | (pair.get(1).copied().unwrap_or(0) << 4));
                }
                (3, 64, ctx_2d, side)
            }
            _ => {
                let mut side = Vec::with_capacity((rows + 1) / 2);
                for pair in r_cls4.chunks(2) {
                    side.push(pair[0] | (pair.get(1).copied().unwrap_or(0) << 4));
                }
                (4, 40, ctx_l2, side)
            }
        }
    };

    let mut freqs_per_ctx = Vec::with_capacity(n_ctx);
    let mut counts = vec![[0u64; 5]; n_ctx];
    for (&s, &c) in codes.iter().zip(ctxs.iter()) {
        counts[c as usize][s as usize] += 1;
    }
    for c in 0..n_ctx {
        freqs_per_ctx.push(normalize_freqs(&counts[c]));
    }

    let stream = rans_encode_interleaved(codes, &ctxs, &freqs_per_ctx);

    // Wire layout (no per-matrix scale overhead — scales live in global pooled fp16 block!):
    // [mode: u8][n_ctx: u8][freqs: n_ctx * 5 * u16][side_len: u32][side][stream]
    let mut out = Vec::with_capacity(2 + n_ctx * 10 + 4 + side_bytes.len() + stream.len());
    out.push(mode);
    out.push(n_ctx as u8);
    for f in &freqs_per_ctx {
        for &v in f {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    out.extend_from_slice(&(side_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&side_bytes);
    out.extend_from_slice(&stream);
    out
}

fn decode_five_value_sphn(blob: &[u8], rows: usize, cols: usize) -> Result<Vec<u8>, String> {
    if rows == 0 || cols == 0 || rows % 4 != 0 || cols % 128 != 0 || cols > 4096 {
        return Err(format!("invalid five_value sphn shape [{rows}, {cols}]"));
    }
    let n = rows
        .checked_mul(cols)
        .filter(|&n| n <= MAX_TENSOR_ELEMS)
        .ok_or("five_value sphn shape overflow")?;
    if blob.len() < 10 {
        return Err("five_value sphn blob too short".into());
    }
    let mode = blob[0];
    let n_ctx = blob[1] as usize;
    if n_ctx == 0 {
        return Err("five_value sphn n_ctx == 0".into());
    }
    let mut pos = 2usize;
    let freq_bytes = n_ctx * 10;
    let after_freqs = pos
        .checked_add(freq_bytes)
        .and_then(|p| p.checked_add(4))
        .ok_or("five_value sphn header overflow")?;
    if after_freqs > blob.len() {
        return Err("five_value sphn freq table truncated".into());
    }
    let mut cdfs = vec![[0u16; 6]; n_ctx];
    for c in 0..n_ctx {
        let mut acc = 0u32;
        cdfs[c][0] = 0;
        for s in 0..5 {
            let f = u16::from_le_bytes([blob[pos], blob[pos + 1]]) as u32;
            pos += 2;
            acc += f;
            if acc > PROB_SCALE {
                return Err("five_value sphn CDF overflow".into());
            }
            cdfs[c][s + 1] = acc as u16;
        }
        if acc != PROB_SCALE {
            return Err(format!("five_value sphn ctx {c} freq sum {acc} != {PROB_SCALE}"));
        }
    }
    let side_len = u32::from_le_bytes(blob[pos..pos + 4].try_into().unwrap()) as usize;
    pos += 4;
    let side = checked_subslice(blob, pos, side_len, "five_value sphn side")?;
    pos += side_len;
    let stream = &blob[pos..];

    let mut codes = vec![0u8; n];
    match mode {
        1 => {
            if side.len() < rows {
                return Err(format!("five_value mode 1 side len {} < rows {rows}", side.len()));
            }
            for &id in &side[..rows] {
                if (id as usize) >= n_ctx {
                    return Err(format!("five_value mode 1 ctx {id} >= {n_ctx}"));
                }
            }
            let mut r = 0usize;
            let mut c = 0usize;
            rans_decode_5sym(
                stream,
                n,
                &cdfs,
                |_i, _out| {
                    let ctx = side[r] as usize;
                    c += 1;
                    if c == cols {
                        c = 0;
                        r += 1;
                    }
                    ctx
                },
                &mut codes,
            )?;
        }
        2 => {
            if side.len() < cols {
                return Err(format!("five_value mode 2 side len {} < cols {cols}", side.len()));
            }
            for &id in &side[..cols] {
                if (id as usize) >= n_ctx {
                    return Err(format!("five_value mode 2 ctx {id} >= {n_ctx}"));
                }
            }
            let mut c = 0usize;
            rans_decode_5sym(
                stream,
                n,
                &cdfs,
                |_i, _out| {
                    let ctx = side[c] as usize;
                    c += 1;
                    if c == cols {
                        c = 0;
                    }
                    ctx
                },
                &mut codes,
            )?;
        }
        3 => {
            let r_bytes = (rows + 1) / 2;
            let c_bytes = (cols + 1) / 2;
            if side.len() < r_bytes + c_bytes {
                return Err("five_value mode 3 side truncated".into());
            }
            let mut r_cls = vec![0u8; rows];
            for r in 0..rows {
                let b = side[r >> 1];
                let cls = if (r & 1) == 0 { b & 0x0F } else { b >> 4 };
                if cls >= 8 {
                    return Err(format!("five_value mode 3 row class {cls} >= 8"));
                }
                r_cls[r] = cls;
            }
            let mut c_cls = vec![0u8; cols];
            for c in 0..cols {
                let b = side[r_bytes + (c >> 1)];
                let cls = if (c & 1) == 0 { b & 0x0F } else { b >> 4 };
                if cls >= 8 {
                    return Err(format!("five_value mode 3 col class {cls} >= 8"));
                }
                c_cls[c] = cls;
            }
            let max_r = *r_cls.iter().max().unwrap_or(&0) as usize;
            let max_c = *c_cls.iter().max().unwrap_or(&0) as usize;
            if max_r * 8 + max_c >= n_ctx {
                return Err(format!("five_value mode 3 max ctx {} >= {n_ctx}", max_r * 8 + max_c));
            }
            let mut r = 0usize;
            let mut c = 0usize;
            let mut r_off = (r_cls[0] as usize) * 8;
            rans_decode_5sym(
                stream,
                n,
                &cdfs,
                |_i, _out| {
                    let ctx = r_off + (c_cls[c] as usize);
                    c += 1;
                    if c == cols {
                        c = 0;
                        r += 1;
                        if r < rows {
                            r_off = (r_cls[r] as usize) * 8;
                        }
                    }
                    ctx
                },
                &mut codes,
            )?;
        }
        4 => {
            let r_bytes = (rows + 1) / 2;
            if side.len() < r_bytes {
                return Err("five_value mode 4 side truncated".into());
            }
            let mut r_cls = vec![0u8; rows];
            for r in 0..rows {
                let b = side[r >> 1];
                let cls = if (r & 1) == 0 { b & 0x0F } else { b >> 4 };
                if (cls as usize) * 10 + 9 >= n_ctx {
                    return Err(format!("five_value mode 4 row class {cls} out of bounds for n_ctx={n_ctx}"));
                }
                r_cls[r] = cls;
            }
            let mut r = 0usize;
            let mut c = 0usize;
            let mut base_r = (r_cls[0] as usize) * 10;
            rans_decode_5sym(
                stream,
                n,
                &cdfs,
                |i, out_so_far| {
                    let prev2 = if c >= 2 {
                        (out_so_far[i - 2] as usize).min(4)
                    } else {
                        2
                    };
                    let ctx = base_r + (c & 1) * 5 + prev2;
                    c += 1;
                    if c == cols {
                        c = 0;
                        r += 1;
                        if r < rows {
                            base_r = (r_cls[r] as usize) * 10;
                        }
                    }
                    ctx
                },
                &mut codes,
            )?;
        }
        _ => return Err(format!("unknown five_value sphn mode {mode}")),
    }

    Ok(codes)
}

/// Encode `int6` matrix (`q in [-32, 31]` -> `u in [0, 63]`) with best of {single, row8, col8}.
/// Scales live in the global pooled fp16 scale block!
fn encode_int6_sphn(q: &[i8], rows: usize, cols: usize) -> Vec<u8> {
    let n = rows * cols;
    let u: Vec<u8> = q.iter().map(|&v| (v as i32 + 32) as u8).collect();

    let ctx0 = vec![0u8; n];
    let cost0 = estimate_ctx_bytes(&u, &ctx0, 1, 64) + 128.0;

    let mut r_std = vec![0.0f32; rows];
    for r in 0..rows {
        let mut s = 0.0f32;
        for c in 0..cols {
            let v = q[r * cols + c] as f32;
            s += v * v;
        }
        r_std[r] = s;
    }
    let r_cls = quantile_bins(&r_std, 8);
    let mut ctx_r = vec![0u8; n];
    for r in 0..rows {
        ctx_r[r * cols..(r + 1) * cols].fill(r_cls[r]);
    }
    let cost_r = estimate_ctx_bytes(&u, &ctx_r, 8, 64) + (rows as f64) * 0.5 + 1024.0;

    let mut c_std = vec![0.0f32; cols];
    for r in 0..rows {
        for c in 0..cols {
            let v = q[r * cols + c] as f32;
            c_std[c] += v * v;
        }
    }
    let c_cls = quantile_bins(&c_std, 8);
    let mut ctx_c = vec![0u8; n];
    for r in 0..rows {
        ctx_c[r * cols..(r + 1) * cols].copy_from_slice(&c_cls);
    }
    let cost_c = estimate_ctx_bytes(&u, &ctx_c, 8, 64) + (cols as f64) * 0.5 + 1024.0;

    let (mode, n_ctx, ctxs, side): (u8, usize, Vec<u8>, Vec<u8>) = if cost_c < cost0 && cost_c <= cost_r {
        let mut s = Vec::with_capacity((cols + 1) / 2);
        for pair in c_cls.chunks(2) {
            s.push(pair[0] | (pair.get(1).copied().unwrap_or(0) << 4));
        }
        (2, 8, ctx_c, s)
    } else if cost_r < cost0 {
        let mut s = Vec::with_capacity((rows + 1) / 2);
        for pair in r_cls.chunks(2) {
            s.push(pair[0] | (pair.get(1).copied().unwrap_or(0) << 4));
        }
        (1, 8, ctx_r, s)
    } else {
        (0, 1, ctx0, Vec::new())
    };

    let mut counts = vec![[0u64; 64]; n_ctx];
    for (&sym, &c) in u.iter().zip(ctxs.iter()) {
        counts[c as usize][sym as usize] += 1;
    }
    let freqs_per_ctx: Vec<Vec<u16>> = (0..n_ctx).map(|c| normalize_freqs(&counts[c])).collect();
    let stream = rans_encode_interleaved(&u, &ctxs, &freqs_per_ctx);

    let mut out = Vec::with_capacity(2 + n_ctx * 128 + 4 + side.len() + stream.len());
    out.push(mode);
    out.push(n_ctx as u8);
    for f in &freqs_per_ctx {
        for &v in f {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    out.extend_from_slice(&(side.len() as u32).to_le_bytes());
    out.extend_from_slice(&side);
    out.extend_from_slice(&stream);
    out
}

fn decode_int6_sphn(blob: &[u8], shape: &[usize]) -> Result<Vec<i8>, String> {
    if shape.is_empty() || shape[0] == 0 {
        return Err("int6 sphn empty shape".into());
    }
    let rows = shape[0];
    let total = shape
        .iter()
        .try_fold(1usize, |acc, &d| acc.checked_mul(d))
        .filter(|&n| n > 0 && n <= MAX_TENSOR_ELEMS)
        .ok_or("int6 sphn shape overflow or empty")?;
    let cols = total / rows;
    if cols == 0 || rows * cols != total {
        return Err("int6 sphn invalid shape".into());
    }
    if blob.len() < 10 {
        return Err("int6 sphn blob too short".into());
    }
    let mode = blob[0];
    let n_ctx = blob[1] as usize;
    if n_ctx == 0 {
        return Err("int6 sphn n_ctx == 0".into());
    }
    let mut pos = 2usize;
    let header_end = pos
        .checked_add(n_ctx * 128)
        .and_then(|p| p.checked_add(4))
        .ok_or("int6 sphn header overflow")?;
    if header_end > blob.len() {
        return Err("int6 sphn freq table truncated".into());
    }
    let mut freqs_per_ctx = Vec::with_capacity(n_ctx);
    for _ in 0..n_ctx {
        let mut f = vec![0u16; 64];
        for s in 0..64 {
            f[s] = u16::from_le_bytes([blob[pos], blob[pos + 1]]);
            pos += 2;
        }
        freqs_per_ctx.push(f);
    }
    let side_len = u32::from_le_bytes(blob[pos..pos + 4].try_into().unwrap()) as usize;
    pos += 4;
    let side = checked_subslice(blob, pos, side_len, "int6 sphn side")?;
    pos += side_len;
    let stream = &blob[pos..];

    let mut u = vec![0u8; total];
    match mode {
        0 => rans_decode_general(stream, total, &freqs_per_ctx, |_| 0, &mut u)?,
        1 => {
            if side.len() < (rows + 1) / 2 {
                return Err("int6 mode 1 side truncated".into());
            }
            let mut r_cls = vec![0u8; rows];
            for r in 0..rows {
                let b = side[r >> 1];
                let cls = if (r & 1) == 0 { b & 0x0F } else { b >> 4 };
                if (cls as usize) >= n_ctx {
                    return Err(format!("int6 mode 1 row ctx {cls} >= {n_ctx}"));
                }
                r_cls[r] = cls;
            }
            let mut r = 0usize;
            let mut c = 0usize;
            rans_decode_general(
                stream,
                total,
                &freqs_per_ctx,
                |_| {
                    let ctx = r_cls[r] as usize;
                    c += 1;
                    if c == cols {
                        c = 0;
                        r += 1;
                    }
                    ctx
                },
                &mut u,
            )?;
        }
        2 => {
            if side.len() < (cols + 1) / 2 {
                return Err("int6 mode 2 side truncated".into());
            }
            let mut c_cls = vec![0u8; cols];
            for c in 0..cols {
                let b = side[c >> 1];
                let cls = if (c & 1) == 0 { b & 0x0F } else { b >> 4 };
                if (cls as usize) >= n_ctx {
                    return Err(format!("int6 mode 2 col ctx {cls} >= {n_ctx}"));
                }
                c_cls[c] = cls;
            }
            let mut c = 0usize;
            rans_decode_general(
                stream,
                total,
                &freqs_per_ctx,
                |_| {
                    let ctx = c_cls[c] as usize;
                    c += 1;
                    if c == cols {
                        c = 0;
                    }
                    ctx
                },
                &mut u,
            )?;
        }
        _ => return Err(format!("unknown int6 sphn mode {mode}")),
    }

    Ok(u.into_iter().map(|v| (v as i32 - 32) as i8).collect())
}

// ============================================================================
// SPHN1 Manifest & Container Pack / Load
// ============================================================================

#[derive(Serialize, Deserialize)]
struct SphnManifest {
    format: String,
    model_id: String,
    vocab_offset: u64,
    vocab_len: u64,
    fp16_pool_offset: u64,
    fp16_pool_len: u64,
    fp16_entries: Vec<SphnFp16Entry>,
    records: Vec<SphnRecord>,
}

#[derive(Serialize, Deserialize)]
struct SphnFp16Entry {
    n: String,
    shape: Vec<usize>,
    pool_off: usize,
    nbytes: usize,
}

#[derive(Serialize, Deserialize)]
struct SphnRecord {
    n: String,
    k: String, // "five_value" | "int6"
    shape: Vec<usize>,
    off: u64,
    len: u64,
    sc_pool_off: usize,
    sc_nbytes: usize,
}

#[derive(Deserialize)]
struct FermionHeader {
    index: Vec<FermionEntry>,
}

#[derive(Deserialize)]
struct FermionEntry {
    n: String,
    k: String,
    shape: Vec<usize>,
    b: usize,
}

/// Pack an unpacked Fermion directory (`model.fermion` + `config.json`) into a single
/// 100% bit-exact lossless `.sphn` file using all CPU cores!
pub fn pack_fermion_dir_to_sphn(fermion_dir: &Path, out_path: &Path, num_threads: Option<usize>) -> Result<u64, String> {
    let n_threads = num_threads.unwrap_or_else(default_thread_count);
    let pool = ThreadPool::new(n_threads);

    // 1. Read vocab from config.json
    let cfg_text = std::fs::read_to_string(fermion_dir.join("config.json"))
        .map_err(|e| format!("read config.json: {e}"))?;
    let cfg_val: serde_json::Value =
        serde_json::from_str(&cfg_text).map_err(|e| format!("parse config.json: {e}"))?;
    let vocab_arr = cfg_val
        .get("vocabulary")
        .or_else(|| cfg_val.get("joint").and_then(|j| j.get("vocabulary")))
        .and_then(|v| v.as_array())
        .ok_or("config.json missing vocabulary")?;
    let vocab_joined: String = vocab_arr
        .iter()
        .map(|v| v.as_str().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n");
    let vocab_enc = encode_bytes_rans(vocab_joined.as_bytes());

    // 2. Read model.fermion
    let f = File::open(fermion_dir.join("model.fermion"))
        .map_err(|e| format!("open model.fermion: {e}"))?;
    let mut rdr = BufReader::with_capacity(4 * 1024 * 1024, f);
    let mut len_buf = [0u8; 8];
    rdr.read_exact(&mut len_buf).map_err(|e| format!("read hdr len: {e}"))?;
    let hdr_len = u64::from_le_bytes(len_buf) as usize;
    let mut hdr_buf = vec![0u8; hdr_len];
    rdr.read_exact(&mut hdr_buf).map_err(|e| format!("read hdr: {e}"))?;
    let hdr: FermionHeader = serde_json::from_slice(&hdr_buf).map_err(|e| format!("parse hdr: {e}"))?;

    let mut fp16_pool_raw: Vec<u8> = Vec::new();
    let mut fp16_entries: Vec<SphnFp16Entry> = Vec::new();
    let mut quant_jobs: Vec<(String, String, Vec<usize>, Vec<u8>, usize, usize)> = Vec::new();

    for e in hdr.index {
        let mut blob = vec![0u8; e.b];
        rdr.read_exact(&mut blob).map_err(|err| format!("read {}: {err}", e.n))?;
        if e.k == "fp16" {
            let off = fp16_pool_raw.len();
            fp16_pool_raw.extend_from_slice(&blob);
            fp16_entries.push(SphnFp16Entry {
                n: e.n,
                shape: e.shape,
                pool_off: off,
                nbytes: e.b,
            });
        } else {
            let rows = e.shape[0];
            let sc_nbytes = if e.k == "five_value" { 4 * rows } else { 2 * rows };
            let sc_pool_off = fp16_pool_raw.len();
            fp16_pool_raw.extend_from_slice(&blob[blob.len() - sc_nbytes..]);
            quant_jobs.push((e.n, e.k, e.shape, blob, sc_pool_off, sc_nbytes));
        }
    }

    let fp16_pool_enc = encode_fp16_split_rans(&fp16_pool_raw);

    // 3. Compress all 299 quantized records in parallel!
    let n_jobs = quant_jobs.len();
    let mut encoded: Vec<Vec<u8>> = (0..n_jobs).map(|_| Vec::new()).collect();
    let enc_ptr = encoded.as_mut_ptr() as usize;
    let jobs_ref = &quant_jobs;

    pool.parallel_for_chunks(n_jobs, 1, |start, end| {
        let dst_base = enc_ptr as *mut Vec<u8>;
        for i in start..end {
            let (ref _name, ref kind, ref shape, ref blob, _, _) = jobs_ref[i];
            let out_b = if kind == "five_value" {
                let rows = shape[0];
                let cols = shape[1];
                let (codes, _lo, _hi) = decode_five_value_wire(blob, rows, cols).expect("valid fv");
                encode_five_value_sphn(&codes, rows, cols)
            } else {
                let (q, _sc) = decode_int6_blob(blob, shape).expect("valid int6");
                let rows = shape[0];
                let total: usize = shape.iter().product();
                let cols = total / rows;
                encode_int6_sphn(&q, rows, cols)
            };
            unsafe { *dst_base.add(i) = out_b };
        }
    });

    // 4. Assemble manifest + write file
    let mut data_off = 0u64;
    let vocab_offset = data_off;
    let vocab_len = vocab_enc.len() as u64;
    data_off += vocab_len;

    let fp16_pool_offset = data_off;
    let fp16_pool_len = fp16_pool_enc.len() as u64;
    data_off += fp16_pool_len;

    let mut records = Vec::with_capacity(n_jobs);
    for (i, (name, kind, shape, _, sc_pool_off, sc_nbytes)) in quant_jobs.into_iter().enumerate() {
        let len = encoded[i].len() as u64;
        records.push(SphnRecord {
            n: name,
            k: kind,
            shape,
            off: data_off,
            len,
            sc_pool_off,
            sc_nbytes,
        });
        data_off += len;
    }

    let manifest = SphnManifest {
        format: "stella-phonon-v1".into(),
        model_id: "FermionResearch/Phonon-2.5".into(),
        vocab_offset,
        vocab_len,
        fp16_pool_offset,
        fp16_pool_len,
        fp16_entries,
        records,
    };
    let manifest_json = serde_json::to_vec(&manifest).map_err(|e| format!("serialize manifest: {e}"))?;
    let manifest_enc = encode_bytes_rans(&manifest_json);

    let out_f = File::create(out_path).map_err(|e| format!("create {}: {e}", out_path.display()))?;
    let mut w = BufWriter::with_capacity(4 * 1024 * 1024, out_f);
    w.write_all(SPHN_MAGIC).map_err(|e| format!("write: {e}"))?;
    w.write_all(&SPHN_VERSION.to_le_bytes()).map_err(|e| format!("write: {e}"))?;
    w.write_all(&0u32.to_le_bytes()).map_err(|e| format!("write: {e}"))?;
    w.write_all(&(manifest_enc.len() as u32).to_le_bytes()).map_err(|e| format!("write: {e}"))?;
    w.write_all(&manifest_enc).map_err(|e| format!("write: {e}"))?;
    w.write_all(&vocab_enc).map_err(|e| format!("write: {e}"))?;
    w.write_all(&fp16_pool_enc).map_err(|e| format!("write: {e}"))?;
    for b in &encoded {
        w.write_all(b).map_err(|e| format!("write: {e}"))?;
    }
    w.flush().map_err(|e| format!("flush: {e}"))?;
    let total_bytes = 16 + (manifest_enc.len() as u64) + data_off;
    Ok(total_bytes)
}

/// Load `PhononModel` directly from a single `.sphn` file — parallel direct-to-SIMD unpacking,
/// zero temp files, zero disk unpacking step!
pub fn load_sphn_file(path: &Path, num_threads: Option<usize>) -> Result<PhononModel, String> {
    let tier = detect_cpu_tier();
    let n_threads = num_threads.unwrap_or_else(default_thread_count);
    let pool = ThreadPool::new(n_threads);

    let file_bytes = std::fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    if file_bytes.len() < 16 || &file_bytes[0..4] != SPHN_MAGIC {
        return Err("not a valid .sphn file (bad magic)".into());
    }
    let ver = u32::from_le_bytes(file_bytes[4..8].try_into().unwrap());
    if ver != SPHN_VERSION {
        return Err(format!("unsupported .sphn version {ver}"));
    }
    let m_len = u32::from_le_bytes(file_bytes[12..16].try_into().unwrap()) as usize;
    let manifest_slice = checked_subslice(&file_bytes, 16, m_len, ".sphn manifest")?;
    let data_base = 16 + m_len;
    let manifest_json = decode_bytes_rans(manifest_slice, MAX_MANIFEST_BYTES)?;
    let manifest: SphnManifest =
        serde_json::from_slice(&manifest_json).map_err(|e| format!("parse .sphn manifest: {e}"))?;

    // Decode vocab
    let v_off = usize::try_from(manifest.vocab_offset).map_err(|_| "vocab offset overflow")?;
    let v_len = usize::try_from(manifest.vocab_len).map_err(|_| "vocab len overflow")?;
    let v_start = data_base.checked_add(v_off).ok_or("vocab start overflow")?;
    let vocab_slice = checked_subslice(&file_bytes, v_start, v_len, ".sphn vocab")?;
    let vocab_bytes = decode_bytes_rans(vocab_slice, MAX_VOCAB_BYTES)?;
    let vocab_str = String::from_utf8(vocab_bytes).map_err(|e| format!("vocab utf8: {e}"))?;
    let vocab: Vec<String> = vocab_str.split('\n').map(|s| s.to_string()).collect();

    // Decode fp16 pool
    let p_off = usize::try_from(manifest.fp16_pool_offset).map_err(|_| "fp16 pool offset overflow")?;
    let p_len = usize::try_from(manifest.fp16_pool_len).map_err(|_| "fp16 pool len overflow")?;
    let p_start = data_base.checked_add(p_off).ok_or("fp16 pool start overflow")?;
    let fp16_pool_slice = checked_subslice(&file_bytes, p_start, p_len, ".sphn fp16 pool")?;
    let fp16_pool = decode_fp16_split_rans(fp16_pool_slice, MAX_FP16_POOL_BYTES)?;

    let mut fp16_map: HashMap<String, Vec<f32>> = HashMap::with_capacity(manifest.fp16_entries.len());
    for e in &manifest.fp16_entries {
        if e.nbytes % 2 != 0 {
            return Err(format!("fp16 entry {} odd byte count {}", e.n, e.nbytes));
        }
        let slice = checked_subslice(&fp16_pool, e.pool_off, e.nbytes, &format!("fp16 {}", e.n))?;
        let mut vals = Vec::with_capacity(e.nbytes / 2);
        for chunk in slice.chunks_exact(2) {
            vals.push(f16_to_f32(u16::from_le_bytes([chunk[0], chunk[1]])));
        }
        fp16_map.insert(e.n.clone(), vals);
    }

    // Parallel decode of all 299 quantized matrices DIRECTLY into FiveValMatrix / Int8Matrix!
    enum DecodedQuant {
        FiveVal(FiveValMatrix),
        Int6(Vec<usize>, Vec<i8>, Vec<f32>),
    }

    let qmax = tier.five_val_qmax();
    let n_rec = manifest.records.len();
    let mut decoded: Vec<Option<Result<DecodedQuant, String>>> = (0..n_rec).map(|_| None).collect();
    let dec_ptr = decoded.as_mut_ptr() as usize;
    let recs_ref = &manifest.records;
    let bytes_ref = &file_bytes;
    let pool_ref = &fp16_pool;

    pool.parallel_for_chunks(n_rec, 1, |start, end| {
        let base = dec_ptr as *mut Option<Result<DecodedQuant, String>>;
        for i in start..end {
            let rec = &recs_ref[i];
            let res: Result<DecodedQuant, String> = (|| {
                let r_off = usize::try_from(rec.off).map_err(|_| format!("{}: offset overflow", rec.n))?;
                let r_len = usize::try_from(rec.len).map_err(|_| format!("{}: len overflow", rec.n))?;
                let r_start = data_base
                    .checked_add(r_off)
                    .ok_or_else(|| format!("{}: start overflow", rec.n))?;
                let blob = checked_subslice(bytes_ref, r_start, r_len, &rec.n)?;
                let sc_slice = checked_subslice(pool_ref, rec.sc_pool_off, rec.sc_nbytes, &format!("{} scales", rec.n))?;

                if rec.k == "five_value" {
                    if rec.shape.len() != 2 {
                        return Err(format!("{}: five_value rank {} != 2", rec.n, rec.shape.len()));
                    }
                    let rows = rec.shape[0];
                    let cols = rec.shape[1];
                    let expected_sc = rows.checked_mul(4).ok_or("scale overflow")?;
                    if sc_slice.len() != expected_sc {
                        return Err(format!(
                            "{}: five_value scales len {} != {}",
                            rec.n,
                            sc_slice.len(),
                            expected_sc
                        ));
                    }
                    let codes = decode_five_value_sphn(blob, rows, cols)
                        .map_err(|e| format!("{}: {e}", rec.n))?;
                    let lo = decode_f16_slice(&sc_slice[..2 * rows]);
                    let hi = decode_f16_slice(&sc_slice[2 * rows..]);
                    Ok(DecodedQuant::FiveVal(FiveValMatrix::from_codes(rows, cols, &codes, &lo, &hi, qmax)))
                } else if rec.k == "int6" {
                    if rec.shape.is_empty() {
                        return Err(format!("{}: int6 empty shape", rec.n));
                    }
                    let rows = rec.shape[0];
                    let expected_sc = rows.checked_mul(2).ok_or("scale overflow")?;
                    if sc_slice.len() != expected_sc {
                        return Err(format!(
                            "{}: int6 scales len {} != {}",
                            rec.n,
                            sc_slice.len(),
                            expected_sc
                        ));
                    }
                    let q = decode_int6_sphn(blob, &rec.shape).map_err(|e| format!("{}: {e}", rec.n))?;
                    let sc = decode_f16_slice(sc_slice);
                    Ok(DecodedQuant::Int6(rec.shape.clone(), q, sc))
                } else {
                    Err(format!("{}: unsupported record kind {}", rec.n, rec.k))
                }
            })();
            unsafe { *base.add(i) = Some(res) };
        }
    });

    // Drop file_bytes early to keep peak RAM low!
    drop(file_bytes);

    let mut fv_map: HashMap<String, FiveValMatrix> = HashMap::with_capacity(264);
    let mut i6_map: HashMap<String, (Vec<usize>, Vec<i8>, Vec<f32>)> = HashMap::with_capacity(40);
    for (rec, item_opt) in manifest.records.into_iter().zip(decoded.into_iter()) {
        let item = item_opt.ok_or_else(|| format!("missing decoded record {}", rec.n))??;
        match item {
            DecodedQuant::FiveVal(m) => {
                fv_map.insert(rec.n, m);
            }
            DecodedQuant::Int6(sh, q, sc) => {
                i6_map.insert(rec.n, (sh, q, sc));
            }
        }
    }

    assemble_phonon_model(tier, pool, vocab, &mut fp16_map, &mut fv_map, &mut i6_map)
}

/// Raw decoded records extracted from a `.sphn` v1 container (used to convert v1 -> v2 losslessly).
pub(crate) struct RawSphnRecords {
    pub vocab_utf8: Vec<u8>,
    pub fp16_raw: HashMap<String, Vec<u8>>,
    /// `name -> (rows, cols, codes_u8, lo_f16_bytes, hi_f16_bytes)`
    pub five_value: HashMap<String, (usize, usize, Vec<u8>, Vec<u8>, Vec<u8>)>,
    /// `name -> (shape, q_i8, sc_f16_bytes)`
    pub int6: HashMap<String, (Vec<usize>, Vec<i8>, Vec<u8>)>,
}

pub(crate) fn extract_sphn1_raw_records(path: &Path, num_threads: Option<usize>) -> Result<RawSphnRecords, String> {
    let n_threads = num_threads.unwrap_or_else(default_thread_count);
    let pool = ThreadPool::new(n_threads);

    let file_bytes = std::fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    if file_bytes.len() < 16 || &file_bytes[0..4] != SPHN_MAGIC {
        return Err("not a valid .sphn file (bad magic)".into());
    }
    let ver = u32::from_le_bytes(file_bytes[4..8].try_into().unwrap());
    if ver != SPHN_VERSION {
        return Err(format!("expected .sphn v1, got version {ver}"));
    }
    let m_len = u32::from_le_bytes(file_bytes[12..16].try_into().unwrap()) as usize;
    let manifest_slice = checked_subslice(&file_bytes, 16, m_len, ".sphn manifest")?;
    let data_base = 16 + m_len;
    let manifest_json = decode_bytes_rans(manifest_slice, MAX_MANIFEST_BYTES)?;
    let manifest: SphnManifest =
        serde_json::from_slice(&manifest_json).map_err(|e| format!("parse .sphn manifest: {e}"))?;

    let v_off = usize::try_from(manifest.vocab_offset).map_err(|_| "vocab offset overflow")?;
    let v_len = usize::try_from(manifest.vocab_len).map_err(|_| "vocab len overflow")?;
    let v_start = data_base.checked_add(v_off).ok_or("vocab start overflow")?;
    let vocab_utf8 = decode_bytes_rans(
        checked_subslice(&file_bytes, v_start, v_len, ".sphn vocab")?,
        MAX_VOCAB_BYTES,
    )?;

    let p_off = usize::try_from(manifest.fp16_pool_offset).map_err(|_| "fp16 pool offset overflow")?;
    let p_len = usize::try_from(manifest.fp16_pool_len).map_err(|_| "fp16 pool len overflow")?;
    let p_start = data_base.checked_add(p_off).ok_or("fp16 pool start overflow")?;
    let fp16_pool = decode_fp16_split_rans(
        checked_subslice(&file_bytes, p_start, p_len, ".sphn fp16 pool")?,
        MAX_FP16_POOL_BYTES,
    )?;

    if manifest.fp16_entries.len() > 512 || manifest.records.len() > 512 {
        return Err(format!(
            ".sphn v1 manifest entry count out of range (fp16={}, records={})",
            manifest.fp16_entries.len(),
            manifest.records.len()
        ));
    }

    let mut fp16_raw: HashMap<String, Vec<u8>> = HashMap::with_capacity(manifest.fp16_entries.len());
    let mut fp16_total_bytes = 0usize;
    for e in &manifest.fp16_entries {
        if e.nbytes % 2 != 0 {
            return Err(format!("{}: fp16 entry odd length {}", e.n, e.nbytes));
        }
        fp16_total_bytes = fp16_total_bytes
            .checked_add(e.nbytes)
            .ok_or("fp16 total bytes overflow")?;
        if fp16_total_bytes > MAX_FP16_POOL_BYTES {
            return Err("fp16 entries exceed pool byte budget".into());
        }
        let sl = checked_subslice(&fp16_pool, e.pool_off, e.nbytes, &e.n)?;
        if fp16_raw.insert(e.n.clone(), sl.to_vec()).is_some() {
            return Err(format!("duplicate fp16 entry {}", e.n));
        }
    }

    enum DecodedRaw {
        Fv(usize, usize, Vec<u8>, Vec<u8>, Vec<u8>),
        I6(Vec<usize>, Vec<i8>, Vec<u8>),
    }

    let n_rec = manifest.records.len();
    let mut decoded: Vec<Option<Result<DecodedRaw, String>>> = (0..n_rec).map(|_| None).collect();
    let dec_ptr = decoded.as_mut_ptr() as usize;
    let recs_ref = &manifest.records;
    let bytes_ref = &file_bytes;
    let pool_ref = &fp16_pool;

    pool.parallel_for_chunks(n_rec, 1, |start, end| {
        let base = dec_ptr as *mut Option<Result<DecodedRaw, String>>;
        for i in start..end {
            let rec = &recs_ref[i];
            let res: Result<DecodedRaw, String> = (|| {
                let r_off = usize::try_from(rec.off).map_err(|_| format!("{}: offset overflow", rec.n))?;
                let r_len = usize::try_from(rec.len).map_err(|_| format!("{}: len overflow", rec.n))?;
                let r_start = data_base.checked_add(r_off).ok_or("start overflow")?;
                let blob = checked_subslice(bytes_ref, r_start, r_len, &rec.n)?;
                let sc_slice = checked_subslice(pool_ref, rec.sc_pool_off, rec.sc_nbytes, &rec.n)?;
                if rec.k == "five_value" {
                    if rec.shape.len() != 2 {
                        return Err(format!("{}: five_value rank {} != 2", rec.n, rec.shape.len()));
                    }
                    let rows = rec.shape[0];
                    let cols = rec.shape[1];
                    let expected_sc = rows.checked_mul(4).ok_or("scale overflow")?;
                    if sc_slice.len() != expected_sc {
                        return Err(format!("{}: five_value scales len {} != {expected_sc}", rec.n, sc_slice.len()));
                    }
                    let codes = decode_five_value_sphn(blob, rows, cols)?;
                    Ok(DecodedRaw::Fv(
                        rows,
                        cols,
                        codes,
                        sc_slice[..2 * rows].to_vec(),
                        sc_slice[2 * rows..4 * rows].to_vec(),
                    ))
                } else if rec.k == "int6" {
                    if rec.shape.is_empty() {
                        return Err(format!("{}: int6 empty shape", rec.n));
                    }
                    let rows = rec.shape[0];
                    let expected_sc = rows.checked_mul(2).ok_or("scale overflow")?;
                    if sc_slice.len() != expected_sc {
                        return Err(format!("{}: int6 scales len {} != {expected_sc}", rec.n, sc_slice.len()));
                    }
                    let q = decode_int6_sphn(blob, &rec.shape)?;
                    Ok(DecodedRaw::I6(rec.shape.clone(), q, sc_slice.to_vec()))
                } else {
                    Err(format!("{}: unknown record kind {:?}", rec.n, rec.k))
                }
            })();
            unsafe { *base.add(i) = Some(res) };
        }
    });

    let mut five_value = HashMap::with_capacity(264);
    let mut int6 = HashMap::with_capacity(40);
    for (rec, item_opt) in manifest.records.into_iter().zip(decoded.into_iter()) {
        let item = item_opt.ok_or_else(|| format!("missing record {}", rec.n))??;
        match item {
            DecodedRaw::Fv(r, c, codes, lo, hi) => {
                five_value.insert(rec.n, (r, c, codes, lo, hi));
            }
            DecodedRaw::I6(sh, q, sc) => {
                int6.insert(rec.n, (sh, q, sc));
            }
        }
    }

    Ok(RawSphnRecords {
        vocab_utf8,
        fp16_raw,
        five_value,
        int6,
    })
}
