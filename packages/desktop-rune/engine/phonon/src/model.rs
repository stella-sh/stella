//! Phonon-2.5 model weights & container loader (`model.fermion` + `config.json`, plus `.sphn` later).

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::Path;
use std::sync::Arc;

use serde::Deserialize;

use crate::fp16::{decode_f16_slice, f16_to_f32};
use crate::kernels::{CpuTier, FiveValMatrix, Int8Matrix};
use crate::layer_io::LayerStreamer;
use crate::mel::MelFrontend;
use crate::pool::{ThreadPool, default_thread_count};
use crate::sm2::Sm2Meta;

pub const NUM_LAYERS: usize = 24;
pub const HIDDEN_SIZE: usize = 1024;
pub const INTERMEDIATE_SIZE: usize = 4096;
pub const NUM_HEADS: usize = 8;
pub const HEAD_DIM: usize = 128;
pub const CONV_KERNEL: usize = 9;
pub const SUB_CHANNELS: usize = 256;
pub const DEC_HIDDEN: usize = 640;
pub const VOCAB_SIZE: usize = 8193; // 8192 pieces + blank(8192)
pub const BLANK_ID: usize = 8192;
pub const DURATIONS: [usize; 5] = [0, 1, 2, 3, 4];
pub const MAX_SYMBOLS_PER_STEP: usize = 10;

pub struct LayerNormWeights {
    pub weight: Vec<f32>,
    pub bias: Vec<f32>,
}

pub struct SubsamplingWeights {
    /// `[9, 256]` (transposed for contiguous SIMD!)
    pub conv0_w_kc: Vec<f32>,
    pub conv0_b: Vec<f32>,
    /// `[9, 256]` depthwise (transposed for contiguous SIMD!)
    pub conv2_w_kc: Vec<f32>,
    pub conv2_b: Vec<f32>,
    /// `[256, 256]` pointwise as Int8Matrix!
    pub conv3: Int8Matrix,
    /// `[9, 256]` depthwise (transposed for contiguous SIMD!)
    pub conv5_w_kc: Vec<f32>,
    pub conv5_b: Vec<f32>,
    /// `[256, 256]` pointwise as Int8Matrix!
    pub conv6: Int8Matrix,
    /// `[1024, 4096]`
    pub linear: Int8Matrix,
}

pub struct ConformerLayerWeights {
    pub norm_ff1: LayerNormWeights,
    pub ff1_lin1: FiveValMatrix,
    pub ff1_lin2: FiveValMatrix,

    pub norm_attn: LayerNormWeights,
    /// Vertically fused `[Q; K; V]` = `[3072, 1024]`
    pub qkv_proj: FiveValMatrix,
    pub rel_k_proj: FiveValMatrix,
    pub o_proj: FiveValMatrix,
    /// `[8 * 128]`
    pub bias_u: Vec<f32>,
    pub bias_v: Vec<f32>,

    pub norm_conv: LayerNormWeights,
    pub pw_conv1: FiveValMatrix,
    /// Depthwise conv weights `[9, 1024]` (transposed!) with BatchNorm scale pre-fused!
    pub dw_conv_w_kc: Vec<f32>,
    /// Pre-fused BatchNorm bias `[1024]` (`bn_bias - bn_mean * bn_scale`)!
    pub dw_bn_bias: Vec<f32>,
    pub pw_conv2: FiveValMatrix,

    pub norm_ff2: LayerNormWeights,
    pub ff2_lin1: FiveValMatrix,
    pub ff2_lin2: FiveValMatrix,

    pub norm_out: LayerNormWeights,
}

pub struct ConformerLayerAux {
    pub norm_ff1: LayerNormWeights,
    pub norm_attn: LayerNormWeights,
    pub bias_u: Vec<f32>,
    pub bias_v: Vec<f32>,
    pub norm_conv: LayerNormWeights,
    pub dw_conv_w_kc: Vec<f32>,
    pub dw_bn_bias: Vec<f32>,
    pub norm_ff2: LayerNormWeights,
    pub norm_out: LayerNormWeights,
}

/// Metadata & byte spans for the 9 five-value matrices inside a streamed `SPHN` v2 layer blob:
/// `[0] ff1_lin1, [1] ff1_lin2, [2] qkv_proj, [3] rel_k_proj, [4] o_proj,
///  [5] pw_conv1, [6] pw_conv2, [7] ff2_lin1, [8] ff2_lin2`
pub struct StreamedLayerMeta {
    pub mats: [Sm2Meta; 9],
    pub mat_offsets: [usize; 9],
    pub mat_lens: [usize; 9],
}

/// How the loaded model stores its 24 Conformer layers and what storage probe produced that choice.
#[derive(Debug, Clone, Copy)]
pub struct StorageInfo {
    /// "streamed" (v2 SSD), "resident-sm2" (v2 kept in RAM on HDD/slow disk), or "resident-v1".
    pub mode: &'static str,
    /// Measured uncached sequential read speed (MiB/s) of the ~21.5 MB resident blob (v2 only).
    pub read_mb_s: Option<f64>,
    /// OS rotational-disk hint (Some(true) = spinning HDD, Some(false) = SSD, None = unknown).
    pub rotational: Option<bool>,
    /// Short machine-readable reason for the chosen mode.
    pub reason: &'static str,
}

pub enum EncoderWeights {
    /// All 24 Conformer layers kept resident in RAM (4-bit nibble panels; .sphn v1 / model.fermion).
    Resident(Vec<ConformerLayerWeights>),
    /// 24 Conformer layers streamed double-buffered from SSD via direct unbuffered I/O (.sphn v2).
    Streamed {
        aux: Vec<ConformerLayerAux>,
        metas: Vec<StreamedLayerMeta>,
        streamer: Arc<LayerStreamer>,
    },
    /// 24 Sm2 layer blobs (~151 MB total) kept resident in RAM (.sphn v2 fallback on HDD / slow disk).
    ResidentSm2 {
        aux: Vec<ConformerLayerAux>,
        metas: Vec<StreamedLayerMeta>,
        blobs: Vec<Vec<u8>>,
    },
}

/// Compact packed 6-bit token embedding (`8193 × 640` = 3.93 MB instead of 21.0 MB f32).
/// Only one row (640 floats) is decoded per emitted token during TDT decoding (~300 ns).
pub struct PackedInt6Embedding {
    pub rows: usize,
    pub cols: usize,
    pub row_bytes: usize,
    pub packed: Vec<u8>,
    pub scale: Vec<f32>,
}

impl PackedInt6Embedding {
    pub fn from_i8(rows: usize, cols: usize, q: &[i8], scale: Vec<f32>) -> Result<Self, String> {
        if cols % 4 != 0 || q.len() != rows * cols || scale.len() != rows {
            return Err("PackedInt6Embedding::from_i8 shape mismatch".into());
        }
        let row_bytes = (cols / 4) * 3;
        let mut packed = Vec::with_capacity(rows * row_bytes);
        for chunk in q.chunks_exact(4) {
            let a = (chunk[0] as i32 + 32).clamp(0, 63) as u32;
            let b = (chunk[1] as i32 + 32).clamp(0, 63) as u32;
            let c = (chunk[2] as i32 + 32).clamp(0, 63) as u32;
            let d = (chunk[3] as i32 + 32).clamp(0, 63) as u32;
            let w = a | (b << 6) | (c << 12) | (d << 18);
            packed.push((w & 0xFF) as u8);
            packed.push(((w >> 8) & 0xFF) as u8);
            packed.push(((w >> 16) & 0xFF) as u8);
        }
        Ok(Self {
            rows,
            cols,
            row_bytes,
            packed,
            scale,
        })
    }

    pub fn from_raw_packed(rows: usize, cols: usize, packed: Vec<u8>, scale: Vec<f32>) -> Result<Self, String> {
        let row_bytes = (cols / 4) * 3;
        if cols % 4 != 0 || packed.len() != rows * row_bytes || scale.len() != rows {
            return Err("PackedInt6Embedding::from_raw_packed shape mismatch".into());
        }
        Ok(Self {
            rows,
            cols,
            row_bytes,
            packed,
            scale,
        })
    }

    #[inline]
    pub fn decode_row(&self, row: usize, dst: &mut [f32; DEC_HIDDEN]) {
        let sc = self.scale[row];
        let src = &self.packed[row * self.row_bytes..(row + 1) * self.row_bytes];
        let mut o = 0usize;
        for chunk in src.chunks_exact(3) {
            let w = (chunk[0] as u32) | ((chunk[1] as u32) << 8) | ((chunk[2] as u32) << 16);
            dst[o] = (((w & 0x3F) as i32 - 32) as f32) * sc;
            dst[o + 1] = ((((w >> 6) & 0x3F) as i32 - 32) as f32) * sc;
            dst[o + 2] = ((((w >> 12) & 0x3F) as i32 - 32) as f32) * sc;
            dst[o + 3] = ((((w >> 18) & 0x3F) as i32 - 32) as f32) * sc;
            o += 4;
        }
    }
}

pub struct DecoderWeights {
    /// Compact 6-bit packed embedding table (`8193 × 640`, 3.93 MB).
    pub embedding: PackedInt6Embedding,
    pub lstm_ih_l0: Int8Matrix,
    pub lstm_hh_l0: Int8Matrix,
    pub lstm_ih_l1: Int8Matrix,
    pub lstm_hh_l1: Int8Matrix,
    pub dec_proj: Int8Matrix,
    pub joint_head: Int8Matrix,
}

pub struct PhononModel {
    pub tier: CpuTier,
    pub pool: ThreadPool,
    pub mel: MelFrontend,
    pub vocab: Vec<String>,
    /// Precomputed & pre-quantized relative positional embeddings for pos_id in `[-MAX_POS..=+MAX_POS]`.
    /// Stored in descending order: index `0` is `pos_id = +MAX_POS`, index `2*MAX_POS` is `pos_id = -MAX_POS`.
    pub pos_max_t: usize,
    pub pos_u8: Vec<u8>,
    pub pos_xmin: Vec<f32>,
    pub pos_xscale: Vec<f32>,
    pub subsampling: SubsamplingWeights,
    pub encoder: EncoderWeights,
    pub storage: StorageInfo,
    pub enc_proj: Int8Matrix,
    pub decoder: DecoderWeights,
}

impl PhononModel {
    pub fn is_streamed(&self) -> bool {
        matches!(self.encoder, EncoderWeights::Streamed { .. })
    }
}

#[derive(Deserialize)]
struct FermionHeader {
    format: String,
    index: Vec<FermionRecord>,
}

#[derive(Deserialize)]
struct FermionRecord {
    n: String,
    k: String,
    shape: Vec<usize>,
    b: usize,
}

/// Decode five-value wire blob straight into `(codes[O*I], lo[O], hi[O])`.
/// Codes: `0=-hi, 1=-lo, 2=0, 3=+lo, 4=+hi`.
pub fn decode_five_value_wire(blob: &[u8], rows: usize, cols: usize) -> Result<(Vec<u8>, Vec<f32>, Vec<f32>), String> {
    if rows == 0 || cols == 0 || rows % 4 != 0 || cols % 128 != 0 || cols > 4096 {
        return Err(format!("invalid five_value shape [{rows}, {cols}]"));
    }
    let total = rows
        .checked_mul(cols)
        .filter(|&n| n <= 16_777_216)
        .ok_or_else(|| format!("five_value shape overflow [{rows}, {cols}]"))?;
    let rb = (cols + 4) / 5;
    let trit_bytes = rows.checked_mul(rb).ok_or("five_value trit_bytes overflow")?;
    let scale_bytes = rows.checked_mul(4).ok_or("five_value scale_bytes overflow")?;
    if blob.len() < trit_bytes.saturating_add(scale_bytes) {
        return Err("five_value blob too short".into());
    }
    let trits = &blob[..trit_bytes];
    let mut codes = vec![2u8; total];
    let mut nnz = 0usize;

    // Precomputed LUT for base-3 byte -> 5 trits (values 0, 1, 2)
    static TRIT_LUT: [[u8; 5]; 243] = {
        let mut t = [[0u8; 5]; 243];
        let mut x = 0usize;
        while x < 243 {
            let mut v = x;
            let mut k = 0;
            while k < 5 {
                t[x][k] = (v % 3) as u8;
                v /= 3;
                k += 1;
            }
            x += 1;
        }
        t
    };

    // First pass: decode trits (0 => -1, 1 => 0, 2 => +1), count nnz
    for o in 0..rows {
        let row_t = &trits[o * rb..(o + 1) * rb];
        let row_c = &mut codes[o * cols..(o + 1) * cols];
        let mut c = 0usize;
        for &byte in row_t {
            let d = &TRIT_LUT[(byte as usize).min(242)];
            let rem = (cols - c).min(5);
            for j in 0..rem {
                let v = d[j];
                // temporarily store trit (0, 1, 2)
                row_c[c + j] = v;
                if v != 1 {
                    nnz += 1;
                }
            }
            c += rem;
        }
    }

    let rbytes = (nnz + 7) / 8;
    let expected = trit_bytes + rbytes + 4 * rows;
    if blob.len() != expected {
        return Err(format!("five_value blob size mismatch: {} vs {}", blob.len(), expected));
    }
    let hi_bits = &blob[trit_bytes..trit_bytes + rbytes];
    let lo_bytes = &blob[trit_bytes + rbytes..trit_bytes + rbytes + 2 * rows];
    let hi_bytes = &blob[trit_bytes + rbytes + 2 * rows..expected];

    // Second pass: map (trit, is_hi) -> code in {0=-hi, 1=-lo, 2=0, 3=+lo, 4=+hi}
    let mut nz_idx = 0usize;
    for v in codes.iter_mut() {
        let trit = *v;
        if trit == 1 {
            *v = 2; // 0
        } else {
            let is_hi = ((hi_bits[nz_idx >> 3] >> (nz_idx & 7)) & 1) != 0;
            nz_idx += 1;
            *v = match (trit, is_hi) {
                (0, true) => 0,  // -hi
                (0, false) => 1, // -lo
                (2, false) => 3, // +lo
                (2, true) => 4,  // +hi
                _ => 2,
            };
        }
    }

    let lo = decode_f16_slice(lo_bytes);
    let hi = decode_f16_slice(hi_bytes);
    Ok((codes, lo, hi))
}

/// Decode `int6` record into `(q_i8[O*ncol], scale_f32[O])`.
pub fn decode_int6_blob(blob: &[u8], shape: &[usize]) -> Result<(Vec<i8>, Vec<f32>), String> {
    if shape.is_empty() || shape[0] == 0 {
        return Err("int6 empty shape".into());
    }
    let o = shape[0];
    let total = shape
        .iter()
        .try_fold(1usize, |acc, &d| acc.checked_mul(d))
        .filter(|&n| n > 0 && n <= 16_777_216)
        .ok_or("int6 shape overflow or empty")?;
    let sc_b = o.checked_mul(2).ok_or("int6 scale bytes overflow")?;
    let expected_body = ((total + 3) / 4) * 3;
    if blob.len() != expected_body.saturating_add(sc_b) {
        return Err(format!(
            "int6 blob size mismatch: {} vs {}",
            blob.len(),
            expected_body.saturating_add(sc_b)
        ));
    }
    let body = &blob[..expected_body];
    let scales = decode_f16_slice(&blob[expected_body..]);
    let mut q = Vec::with_capacity(total + 4);
    for chunk in body.chunks_exact(3) {
        let packed = (chunk[0] as u32) | ((chunk[1] as u32) << 8) | ((chunk[2] as u32) << 16);
        q.push(((packed & 0x3F) as i32 - 32) as i8);
        q.push((((packed >> 6) & 0x3F) as i32 - 32) as i8);
        q.push((((packed >> 12) & 0x3F) as i32 - 32) as i8);
        q.push((((packed >> 18) & 0x3F) as i32 - 32) as i8);
    }
    q.truncate(total);
    Ok((q, scales))
}

fn int6_to_f32(q: &[i8], scales: &[f32], rows: usize) -> Vec<f32> {
    let ncol = q.len() / rows;
    let mut out = vec![0.0f32; q.len()];
    for o in 0..rows {
        let sc = scales[o];
        let src = &q[o * ncol..(o + 1) * ncol];
        let dst = &mut out[o * ncol..(o + 1) * ncol];
        for j in 0..ncol {
            dst[j] = (src[j] as f32) * sc;
        }
    }
    out
}

impl PhononModel {
    /// Load from an unpacked Fermion directory containing `model.fermion` and `config.json`.
    pub fn load_fermion_dir(dir: &Path, num_threads: Option<usize>) -> Result<Self, String> {
        let tier = crate::kernels::detect_cpu_tier();
        let n_threads = num_threads.unwrap_or_else(default_thread_count);
        let pool = ThreadPool::new(n_threads);

        let cfg_text = fs::read_to_string(dir.join("config.json"))
            .map_err(|e| format!("read config.json: {e}"))?;
        let cfg_val: serde_json::Value =
            serde_json::from_str(&cfg_text).map_err(|e| format!("parse config.json: {e}"))?;
        let vocab_arr = cfg_val
            .get("vocabulary")
            .or_else(|| cfg_val.get("joint").and_then(|j| j.get("vocabulary")))
            .and_then(|v| v.as_array())
            .ok_or("config.json missing vocabulary")?;
        let vocab: Vec<String> = vocab_arr
            .iter()
            .map(|v| v.as_str().unwrap_or("").to_string())
            .collect();

        // Read `model.fermion` into raw record blobs
        let f = File::open(dir.join("model.fermion"))
            .map_err(|e| format!("open model.fermion: {e}"))?;
        let mut rdr = BufReader::with_capacity(4 * 1024 * 1024, f);
        let mut len_buf = [0u8; 8];
        rdr.read_exact(&mut len_buf)
            .map_err(|e| format!("read header len: {e}"))?;
        let hdr_len = u64::from_le_bytes(len_buf) as usize;
        if hdr_len == 0 || hdr_len > 16 * 1024 * 1024 {
            return Err(format!("invalid model.fermion header length {hdr_len}"));
        }
        let mut hdr_buf = vec![0u8; hdr_len];
        rdr.read_exact(&mut hdr_buf)
            .map_err(|e| format!("read header: {e}"))?;
        let header: FermionHeader =
            serde_json::from_slice(&hdr_buf).map_err(|e| format!("parse header: {e}"))?;
        if header.format != "fermion-five-value-parakeet-v1" {
            return Err(format!("unexpected container format: {}", header.format));
        }

        let mut fv_blobs: Vec<(String, usize, usize, Vec<u8>)> = Vec::with_capacity(264);
        let mut int6_raw: HashMap<String, (Vec<usize>, Vec<i8>, Vec<f32>)> = HashMap::new();
        let mut fp16_tensors: HashMap<String, Vec<f32>> = HashMap::new();

        for rec in header.index {
            if rec.b > 64 * 1024 * 1024 {
                return Err(format!("record {} too large ({} bytes)", rec.n, rec.b));
            }
            let mut blob = vec![0u8; rec.b];
            rdr.read_exact(&mut blob)
                .map_err(|e| format!("read record {}: {e}", rec.n))?;
            match rec.k.as_str() {
                "five_value" => {
                    if rec.shape.len() != 2 {
                        return Err(format!("five_value {} invalid rank {}", rec.n, rec.shape.len()));
                    }
                    fv_blobs.push((rec.n, rec.shape[0], rec.shape[1], blob));
                }
                "int6" => {
                    let (q, sc) = decode_int6_blob(&blob, &rec.shape)
                        .map_err(|e| format!("int6 {}: {e}", rec.n))?;
                    int6_raw.insert(rec.n, (rec.shape, q, sc));
                }
                "fp16" => {
                    if blob.len() % 2 != 0 {
                        return Err(format!("fp16 {} odd byte length {}", rec.n, blob.len()));
                    }
                    let vals = if blob.len() == 2 {
                        vec![f16_to_f32(u16::from_le_bytes([blob[0], blob[1]]))]
                    } else {
                        decode_f16_slice(&blob)
                    };
                    fp16_tensors.insert(rec.n, vals);
                }
                other => return Err(format!("unsupported record kind {other}")),
            }
        }

        // Parallel unpack + pack all 264 five-value matrices into SIMD nibble layout!
        let qmax = tier.five_val_qmax();
        let n_fv = fv_blobs.len();
        let mut fv_out: Vec<Option<Result<FiveValMatrix, String>>> = (0..n_fv).map(|_| None).collect();
        let fv_out_ptr = fv_out.as_mut_ptr() as usize;
        let fv_blobs_ref = &fv_blobs;

        pool.parallel_for_chunks(n_fv, 4, |start, end| {
            let base = fv_out_ptr as *mut Option<Result<FiveValMatrix, String>>;
            for idx in start..end {
                let (ref name, rows, cols, ref blob) = fv_blobs_ref[idx];
                let res = decode_five_value_wire(blob, rows, cols)
                    .map_err(|e| format!("five_value {name}: {e}"))
                    .map(|(codes, lo, hi)| FiveValMatrix::from_codes(rows, cols, &codes, &lo, &hi, qmax));
                unsafe { *base.add(idx) = Some(res) };
            }
        });

        let mut fv_map: HashMap<String, FiveValMatrix> = HashMap::with_capacity(n_fv);
        for ((name, _, _, _), mat_opt) in fv_blobs.into_iter().zip(fv_out.into_iter()) {
            let mat = mat_opt.ok_or_else(|| format!("missing decoded five_value {name}"))??;
            fv_map.insert(name, mat);
        }

        assemble_phonon_model(tier, pool, vocab, &mut fp16_tensors, &mut fv_map, &mut int6_raw)
    }
}

/// Validate every tensor's exact architecture dimensions and assemble a `PhononModel`.
/// Shared by both `model.fermion` and `.sphn` loaders so malformed weights are rejected before any SIMD runs.
pub(crate) fn assemble_phonon_model(
    tier: CpuTier,
    pool: ThreadPool,
    vocab: Vec<String>,
    fp16_tensors: &mut HashMap<String, Vec<f32>>,
    fv_map: &mut HashMap<String, FiveValMatrix>,
    int6_raw: &mut HashMap<String, (Vec<usize>, Vec<i8>, Vec<f32>)>,
) -> Result<PhononModel, String> {
    if vocab.is_empty() || vocab.len() > VOCAB_SIZE {
        return Err(format!(
            "invalid vocabulary size {} (expected 1..={VOCAB_SIZE})",
            vocab.len()
        ));
    }

    let take_fp16_len =
        |map: &mut HashMap<String, Vec<f32>>, k: &str, expected: usize| -> Result<Vec<f32>, String> {
            let v = map.remove(k).ok_or_else(|| format!("missing fp16 {k}"))?;
            if v.len() != expected {
                return Err(format!("fp16 {k}: expected len {expected}, got {}", v.len()));
            }
            Ok(v)
        };

    let take_int6_dense_shape = |map: &mut HashMap<String, (Vec<usize>, Vec<i8>, Vec<f32>)>,
                                 k: &str,
                                 exp_rows: usize,
                                 exp_cols: usize|
     -> Result<Vec<f32>, String> {
        let (sh, q, sc) = map.remove(k).ok_or_else(|| format!("missing int6 {k}"))?;
        let rows = *sh.first().ok_or_else(|| format!("int6 {k}: empty shape"))?;
        let cols: usize = sh[1..].iter().product();
        let expected = exp_rows * exp_cols;
        if rows != exp_rows || cols != exp_cols || q.len() != expected || sc.len() != exp_rows {
            return Err(format!(
                "int6 {k}: expected [{exp_rows}, {exp_cols}], got shape {:?} (q={}, sc={})",
                sh,
                q.len(),
                sc.len()
            ));
        }
        Ok(int6_to_f32(&q, &sc, rows))
    };

    let take_int6_mat_shape = |i6: &mut HashMap<String, (Vec<usize>, Vec<i8>, Vec<f32>)>,
                               f16: &mut HashMap<String, Vec<f32>>,
                               wk: &str,
                               bk: Option<&str>,
                               exp_rows: usize,
                               exp_cols: usize|
     -> Result<Int8Matrix, String> {
        let (sh, q, sc) = i6.remove(wk).ok_or_else(|| format!("missing int6 {wk}"))?;
        let rows = *sh.first().ok_or_else(|| format!("int6 {wk}: empty shape"))?;
        let cols: usize = sh[1..].iter().product();
        let expected = exp_rows * exp_cols;
        if rows != exp_rows || cols != exp_cols || q.len() != expected || sc.len() != exp_rows {
            return Err(format!(
                "int6 {wk}: expected [{exp_rows}, {exp_cols}], got shape {:?} (q={}, sc={})",
                sh,
                q.len(),
                sc.len()
            ));
        }
        let bias = match bk {
            Some(b) => take_fp16_len(f16, b, exp_rows)?,
            None => vec![0.0f32; exp_rows],
        };
        Ok(Int8Matrix::from_i8(exp_rows, exp_cols, &q, sc, bias))
    };

    let take_fv_shape = |map: &mut HashMap<String, FiveValMatrix>,
                         k: &str,
                         exp_rows: usize,
                         exp_cols: usize|
     -> Result<FiveValMatrix, String> {
        let m = map.remove(k).ok_or_else(|| format!("missing five_value {k}"))?;
        if m.rows != exp_rows || m.cols != exp_cols {
            return Err(format!(
                "five_value {k}: expected [{exp_rows}, {exp_cols}], got [{}, {}]",
                m.rows, m.cols
            ));
        }
        Ok(m)
    };

    let take_ln = |map: &mut HashMap<String, Vec<f32>>, prefix: &str| -> Result<LayerNormWeights, String> {
        Ok(LayerNormWeights {
            weight: take_fp16_len(map, &format!("{prefix}.weight"), HIDDEN_SIZE)?,
            bias: take_fp16_len(map, &format!("{prefix}.bias"), HIDDEN_SIZE)?,
        })
    };

    // Subsampling
    let transpose_ck = |src: &[f32], c: usize, k: usize| -> Vec<f32> {
        let mut dst = vec![0.0f32; k * c];
        for ci in 0..c {
            for ki in 0..k {
                dst[ki * c + ci] = src[ci * k + ki];
            }
        }
        dst
    };
    let conv0_raw = take_fp16_len(fp16_tensors, "encoder.subsampling.layers.0.weight", SUB_CHANNELS * 9)?;
    let conv2_raw = take_fp16_len(fp16_tensors, "encoder.subsampling.layers.2.weight", SUB_CHANNELS * 9)?;
    let conv5_raw = take_fp16_len(fp16_tensors, "encoder.subsampling.layers.5.weight", SUB_CHANNELS * 9)?;
    let subsampling = SubsamplingWeights {
        conv0_w_kc: transpose_ck(&conv0_raw, SUB_CHANNELS, 9),
        conv0_b: take_fp16_len(fp16_tensors, "encoder.subsampling.layers.0.bias", SUB_CHANNELS)?,
        conv2_w_kc: transpose_ck(&conv2_raw, SUB_CHANNELS, 9),
        conv2_b: take_fp16_len(fp16_tensors, "encoder.subsampling.layers.2.bias", SUB_CHANNELS)?,
        conv3: take_int6_mat_shape(
            int6_raw,
            fp16_tensors,
            "encoder.subsampling.layers.3.weight",
            Some("encoder.subsampling.layers.3.bias"),
            SUB_CHANNELS,
            SUB_CHANNELS,
        )?,
        conv5_w_kc: transpose_ck(&conv5_raw, SUB_CHANNELS, 9),
        conv5_b: take_fp16_len(fp16_tensors, "encoder.subsampling.layers.5.bias", SUB_CHANNELS)?,
        conv6: take_int6_mat_shape(
            int6_raw,
            fp16_tensors,
            "encoder.subsampling.layers.6.weight",
            Some("encoder.subsampling.layers.6.bias"),
            SUB_CHANNELS,
            SUB_CHANNELS,
        )?,
        linear: take_int6_mat_shape(
            int6_raw,
            fp16_tensors,
            "encoder.subsampling.linear.weight",
            Some("encoder.subsampling.linear.bias"),
            HIDDEN_SIZE,
            SUB_CHANNELS * 16,
        )?,
    };

    // 24 Conformer layers
    let mut layers = Vec::with_capacity(NUM_LAYERS);
    for l in 0..NUM_LAYERS {
        let p = format!("encoder.layers.{l}");
        let q = take_fv_shape(fv_map, &format!("{p}.self_attn.q_proj"), HIDDEN_SIZE, HIDDEN_SIZE)?;
        let k = take_fv_shape(fv_map, &format!("{p}.self_attn.k_proj"), HIDDEN_SIZE, HIDDEN_SIZE)?;
        let v = take_fv_shape(fv_map, &format!("{p}.self_attn.v_proj"), HIDDEN_SIZE, HIDDEN_SIZE)?;
        let qkv_proj = FiveValMatrix::concat_rows(&[&q, &k, &v]);

        // Fuse BatchNorm1d into depthwise_conv weights & bias at load time and transpose to [9, 1024]!
        let dw_w = take_int6_dense_shape(
            int6_raw,
            &format!("{p}.conv.depthwise_conv.weight"),
            HIDDEN_SIZE,
            CONV_KERNEL,
        )?;
        let bn_w = take_fp16_len(fp16_tensors, &format!("{p}.conv.norm.weight"), HIDDEN_SIZE)?;
        let bn_b = take_fp16_len(fp16_tensors, &format!("{p}.conv.norm.bias"), HIDDEN_SIZE)?;
        let bn_mean = take_fp16_len(fp16_tensors, &format!("{p}.conv.norm.running_mean"), HIDDEN_SIZE)?;
        let bn_var = take_fp16_len(fp16_tensors, &format!("{p}.conv.norm.running_var"), HIDDEN_SIZE)?;
        let mut dw_bn_bias = vec![0.0f32; HIDDEN_SIZE];
        let mut dw_conv_w_kc = vec![0.0f32; CONV_KERNEL * HIDDEN_SIZE];
        for c in 0..HIDDEN_SIZE {
            let s = bn_w[c] / (bn_var[c] + 1e-5).sqrt();
            dw_bn_bias[c] = bn_b[c] - bn_mean[c] * s;
            for j in 0..CONV_KERNEL {
                dw_conv_w_kc[j * HIDDEN_SIZE + c] = dw_w[c * CONV_KERNEL + j] * s;
            }
        }

        layers.push(ConformerLayerWeights {
            norm_ff1: take_ln(fp16_tensors, &format!("{p}.norm_feed_forward1"))?,
            ff1_lin1: take_fv_shape(
                fv_map,
                &format!("{p}.feed_forward1.linear1"),
                INTERMEDIATE_SIZE,
                HIDDEN_SIZE,
            )?,
            ff1_lin2: take_fv_shape(
                fv_map,
                &format!("{p}.feed_forward1.linear2"),
                HIDDEN_SIZE,
                INTERMEDIATE_SIZE,
            )?,
            norm_attn: take_ln(fp16_tensors, &format!("{p}.norm_self_att"))?,
            qkv_proj,
            rel_k_proj: take_fv_shape(
                fv_map,
                &format!("{p}.self_attn.relative_k_proj"),
                HIDDEN_SIZE,
                HIDDEN_SIZE,
            )?,
            o_proj: take_fv_shape(fv_map, &format!("{p}.self_attn.o_proj"), HIDDEN_SIZE, HIDDEN_SIZE)?,
            bias_u: take_fp16_len(fp16_tensors, &format!("{p}.self_attn.bias_u"), HIDDEN_SIZE)?,
            bias_v: take_fp16_len(fp16_tensors, &format!("{p}.self_attn.bias_v"), HIDDEN_SIZE)?,
            norm_conv: take_ln(fp16_tensors, &format!("{p}.norm_conv"))?,
            pw_conv1: take_fv_shape(
                fv_map,
                &format!("{p}.conv.pointwise_conv1"),
                2 * HIDDEN_SIZE,
                HIDDEN_SIZE,
            )?,
            dw_conv_w_kc,
            dw_bn_bias,
            pw_conv2: take_fv_shape(
                fv_map,
                &format!("{p}.conv.pointwise_conv2"),
                HIDDEN_SIZE,
                HIDDEN_SIZE,
            )?,
            norm_ff2: take_ln(fp16_tensors, &format!("{p}.norm_feed_forward2"))?,
            ff2_lin1: take_fv_shape(
                fv_map,
                &format!("{p}.feed_forward2.linear1"),
                INTERMEDIATE_SIZE,
                HIDDEN_SIZE,
            )?,
            ff2_lin2: take_fv_shape(
                fv_map,
                &format!("{p}.feed_forward2.linear2"),
                HIDDEN_SIZE,
                INTERMEDIATE_SIZE,
            )?,
            norm_out: take_ln(fp16_tensors, &format!("{p}.norm_out"))?,
        });
    }

    let enc_proj = take_int6_mat_shape(
        int6_raw,
        fp16_tensors,
        "encoder_projector.weight",
        Some("encoder_projector.bias"),
        DEC_HIDDEN,
        HIDDEN_SIZE,
    )?;

    // Decoder + Joint (compact 6-bit packed embedding = 3.93 MB; pre-add LSTM bias_ih + bias_hh)
    let (emb_sh, emb_q, emb_sc) = int6_raw
        .remove("decoder.embedding.weight")
        .ok_or("missing int6 decoder.embedding.weight")?;
    if emb_sh.len() < 2
        || emb_sh[0] != VOCAB_SIZE
        || emb_sh[1..].iter().product::<usize>() != DEC_HIDDEN
        || emb_q.len() != VOCAB_SIZE * DEC_HIDDEN
        || emb_sc.len() != VOCAB_SIZE
    {
        return Err(format!("invalid decoder.embedding.weight shape {:?}", emb_sh));
    }
    let embedding = PackedInt6Embedding::from_i8(VOCAB_SIZE, DEC_HIDDEN, &emb_q, emb_sc)?;
    let mut lstm_ih_l0 = take_int6_mat_shape(
        int6_raw,
        fp16_tensors,
        "decoder.lstm.weight_ih_l0",
        Some("decoder.lstm.bias_ih_l0"),
        4 * DEC_HIDDEN,
        DEC_HIDDEN,
    )?;
    let b_hh_l0 = take_fp16_len(fp16_tensors, "decoder.lstm.bias_hh_l0", 4 * DEC_HIDDEN)?;
    for (a, b) in lstm_ih_l0.bias.iter_mut().zip(b_hh_l0.iter()) {
        *a += *b;
    }
    let lstm_hh_l0 = take_int6_mat_shape(
        int6_raw,
        fp16_tensors,
        "decoder.lstm.weight_hh_l0",
        None,
        4 * DEC_HIDDEN,
        DEC_HIDDEN,
    )?;

    let mut lstm_ih_l1 = take_int6_mat_shape(
        int6_raw,
        fp16_tensors,
        "decoder.lstm.weight_ih_l1",
        Some("decoder.lstm.bias_ih_l1"),
        4 * DEC_HIDDEN,
        DEC_HIDDEN,
    )?;
    let b_hh_l1 = take_fp16_len(fp16_tensors, "decoder.lstm.bias_hh_l1", 4 * DEC_HIDDEN)?;
    for (a, b) in lstm_ih_l1.bias.iter_mut().zip(b_hh_l1.iter()) {
        *a += *b;
    }
    let lstm_hh_l1 = take_int6_mat_shape(
        int6_raw,
        fp16_tensors,
        "decoder.lstm.weight_hh_l1",
        None,
        4 * DEC_HIDDEN,
        DEC_HIDDEN,
    )?;

    let dec_proj = take_int6_mat_shape(
        int6_raw,
        fp16_tensors,
        "decoder.decoder_projector.weight",
        Some("decoder.decoder_projector.bias"),
        DEC_HIDDEN,
        DEC_HIDDEN,
    )?;
    let joint_head = take_int6_mat_shape(
        int6_raw,
        fp16_tensors,
        "joint.head.weight",
        Some("joint.head.bias"),
        VOCAB_SIZE + DURATIONS.len(),
        DEC_HIDDEN,
    )?;

    // Precompute quantized relative positional embeddings in parallel (<1 ms at cold start!)
    let pos_max_t = 512usize;
    let (pos_u8, pos_xmin, pos_xscale) = build_pos_cache(&pool, pos_max_t);

    Ok(PhononModel {
        tier,
        pool,
        mel: MelFrontend::new(),
        vocab,
        pos_max_t,
        pos_u8,
        pos_xmin,
        pos_xscale,
        subsampling,
        encoder: EncoderWeights::Resident(layers),
        storage: StorageInfo {
            mode: "resident-v1",
            read_mb_s: None,
            rotational: None,
            reason: "sphn-v1",
        },
        enc_proj,
        decoder: DecoderWeights {
            embedding,
            lstm_ih_l0,
            lstm_hh_l0,
            lstm_ih_l1,
            lstm_hh_l1,
            dec_proj,
            joint_head,
        },
    })
}

pub(crate) fn build_pos_cache(pool: &ThreadPool, pos_max_t: usize) -> (Vec<u8>, Vec<f32>, Vec<f32>) {
    let pos_len = 2 * pos_max_t - 1;
    let half = HIDDEN_SIZE / 2;
    let mut inv_freq = [0.0f64; HIDDEN_SIZE / 2];
    for j in 0..half {
        inv_freq[j] = 1.0 / 10000.0_f64.powf((2 * j) as f64 / (HIDDEN_SIZE as f64));
    }
    let mut pos_u8 = vec![0u8; pos_len * HIDDEN_SIZE];
    let mut pos_xmin = vec![0.0f32; pos_len];
    let mut pos_xscale = vec![0.0f32; pos_len];
    let u8_ptr = pos_u8.as_mut_ptr() as usize;
    let mn_ptr = pos_xmin.as_mut_ptr() as usize;
    let sc_ptr = pos_xscale.as_mut_ptr() as usize;

    pool.parallel_for_chunks(pos_len, 32, |ps, pe| {
        let mut row_f32 = [0.0f32; HIDDEN_SIZE];
        for p in ps..pe {
            let pos_id = (pos_max_t as isize - 1 - p as isize) as f64;
            for j in 0..half {
                let ang = pos_id * inv_freq[j];
                row_f32[2 * j] = ang.sin() as f32;
                row_f32[2 * j + 1] = ang.cos() as f32;
            }
            let dst = unsafe {
                std::slice::from_raw_parts_mut((u8_ptr as *mut u8).add(p * HIDDEN_SIZE), HIDDEN_SIZE)
            };
            let (mn, sc) = crate::kernels::quantize_row_u8(&row_f32, dst);
            unsafe {
                *(mn_ptr as *mut f32).add(p) = mn;
                *(sc_ptr as *mut f32).add(p) = sc;
            }
        }
    });
    (pos_u8, pos_xmin, pos_xscale)
}
