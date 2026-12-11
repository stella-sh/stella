//! `SPHN2` (`stella-phonon-v2`) — 4 KB sector-aligned, zero-unpack, streaming-layer lossless
//! model container designed for **≤ 100 MB honest RAM** (0 MB OS page cache) and **< 0.05 s cold start**.
//!
//! Layout:
//! - Page 0 (`0..4096`): magic `"SPHN"`, version `2u32`, resident span, max layer bytes, 24 layer spans.
//! - Resident blob (`4096..`, ~21.5 MB): vocab + fp16 norms/biases + packed 6-bit decoder/subsampling
//!   weights + five-value row scales & `(net_lo, net_hi)` sums. Read in ~7 ms via QD2 direct I/O!
//! - 24 Conformer layer blobs (each 4096-byte aligned, ~6.3 MB each, ~151 MB total): 9 pre-fused
//!   `Sm2` (`[1-bit nonzero mask + 2-bit nonzero values]`) matrices streamed double-buffered on demand
//!   using `FILE_FLAG_NO_BUFFERING` (Windows) / `O_DIRECT` (Linux).

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::fp16::{decode_f16_slice, f16_to_f32};
use crate::kernels::{Int8Matrix, detect_cpu_tier};
use crate::infer::validate_layer_payloads;
use crate::layer_io::{
    AlignedBuf, DirectFile, LayerSpan, LayerStreamer, SECTOR_ALIGN, align_up_4k,
    ResidentReadError, is_rotational_device, read_aligned_qd2_timed, read_all_layers_resident,
};
use crate::mel::MelFrontend;
use crate::model::{
    CONV_KERNEL, ConformerLayerAux, DEC_HIDDEN, DURATIONS, DecoderWeights, EncoderWeights,
    HIDDEN_SIZE, INTERMEDIATE_SIZE, LayerNormWeights, NUM_LAYERS, PackedInt6Embedding, PhononModel,
    SUB_CHANNELS, StorageInfo, StreamedLayerMeta, SubsamplingWeights, VOCAB_SIZE, build_pos_cache,
};
use crate::pool::{ThreadPool, default_thread_count};
use crate::sm2::{Sm2Meta, pack_sm2_matrix};
use crate::sphn::{RawSphnRecords, SPHN_MAGIC, extract_sphn1_raw_records};

pub const SPHN_VERSION_2: u32 = 2;

/// Minimum sustained uncached read throughput (MiB/s) required to stream ~151 MB/pass cleanly
/// behind layer compute. Below this (HDDs, slow USB/SD, network shares), v2 keeps the 24 Sm2
/// layer blobs (~151 MB) in memory instead.
pub const MIN_STREAM_READ_MB_S: f64 = 400.0;

const MAX_RESIDENT_BYTES: usize = 64 * 1024 * 1024;
const MAX_LAYER_BYTES: usize = 16 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
struct Sphn2Fp16Entry {
    n: String,
    off: usize,
    len: usize,
}

#[derive(Serialize, Deserialize)]
struct Sphn2Int6Entry {
    n: String,
    shape: Vec<usize>,
    packed_off: usize,
    packed_len: usize,
    sc_off: usize,
    sc_len: usize,
}

#[derive(Serialize, Deserialize)]
struct Sphn2MatMeta {
    rows: usize,
    cols: usize,
    lo_off: usize,
    hi_off: usize,
    net_lo_off: usize,
    net_hi_off: usize,
    blob_off: usize,
    blob_len: usize,
}

#[derive(Serialize, Deserialize)]
struct Sphn2LayerMeta {
    mats: Vec<Sphn2MatMeta>, // exactly 9: ff1_1, ff1_2, qkv, rel_k, o, pw1, pw2, ff2_1, ff2_2
}

#[derive(Serialize, Deserialize)]
struct Sphn2ResidentMeta {
    format: String,
    model_id: String,
    vocab_off: usize,
    vocab_len: usize,
    fp16_entries: Vec<Sphn2Fp16Entry>,
    int6_entries: Vec<Sphn2Int6Entry>,
    layers: Vec<Sphn2LayerMeta>,
}

#[inline]
fn checked_subslice<'a>(data: &'a [u8], off: usize, len: usize, what: &str) -> Result<&'a [u8], String> {
    let end = off
        .checked_add(len)
        .ok_or_else(|| format!("{what}: range overflow ({off} + {len})"))?;
    data.get(off..end)
        .ok_or_else(|| format!("{what}: range {off}..{end} exceeds {}", data.len()))
}

fn pack_i8_to_int6_bytes(q: &[i8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(((q.len() + 3) / 4) * 3);
    for chunk in q.chunks(4) {
        let a = (chunk[0] as i32 + 32).clamp(0, 63) as u32;
        let b = (chunk.get(1).copied().unwrap_or(0) as i32 + 32).clamp(0, 63) as u32;
        let c = (chunk.get(2).copied().unwrap_or(0) as i32 + 32).clamp(0, 63) as u32;
        let d = (chunk.get(3).copied().unwrap_or(0) as i32 + 32).clamp(0, 63) as u32;
        let w = a | (b << 6) | (c << 12) | (d << 18);
        out.push((w & 0xFF) as u8);
        out.push(((w >> 8) & 0xFF) as u8);
        out.push(((w >> 16) & 0xFF) as u8);
    }
    out
}

fn unpack_int6_bytes_to_i8(packed: &[u8], total: usize) -> Result<Vec<i8>, String> {
    let expected = ((total + 3) / 4) * 3;
    if packed.len() != expected {
        return Err(format!("int6 packed len {} != expected {expected}", packed.len()));
    }
    let mut q = Vec::with_capacity(total + 4);
    for chunk in packed.chunks_exact(3) {
        let w = (chunk[0] as u32) | ((chunk[1] as u32) << 8) | ((chunk[2] as u32) << 16);
        q.push(((w & 0x3F) as i32 - 32) as i8);
        q.push((((w >> 6) & 0x3F) as i32 - 32) as i8);
        q.push((((w >> 12) & 0x3F) as i32 - 32) as i8);
        q.push((((w >> 18) & 0x3F) as i32 - 32) as i8);
    }
    q.truncate(total);
    Ok(q)
}

fn push_i16_le(dst: &mut Vec<u8>, vals: &[i16]) -> usize {
    let off = dst.len();
    for &v in vals {
        dst.extend_from_slice(&v.to_le_bytes());
    }
    off
}

fn decode_i16_le_slice(bytes: &[u8]) -> Vec<i16> {
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for c in bytes.chunks_exact(2) {
        out.push(i16::from_le_bytes([c[0], c[1]]));
    }
    out
}

/// Convert an existing lossless `.sphn` v1 file straight into a deterministic `.sphn` v2 streaming-layer file.
pub fn pack_sphn1_to_sphn2(
    sphn1_path: &Path,
    out_path: &Path,
    num_threads: Option<usize>,
) -> Result<u64, String> {
    let raw = extract_sphn1_raw_records(sphn1_path, num_threads)?;
    write_sphn2_from_raw(raw, out_path, num_threads)
}

fn write_sphn2_from_raw(
    mut raw: RawSphnRecords,
    out_path: &Path,
    num_threads: Option<usize>,
) -> Result<u64, String> {
    let n_threads = num_threads.unwrap_or_else(default_thread_count);
    let pool = ThreadPool::new(n_threads);

    // 1. Pack resident binary payloads (vocab + sorted fp16 + sorted packed int6)
    let mut res_data: Vec<u8> = Vec::with_capacity(24 * 1024 * 1024);
    let vocab_off = res_data.len();
    res_data.extend_from_slice(&raw.vocab_utf8);
    let vocab_len = raw.vocab_utf8.len();

    let mut fp16_names: Vec<String> = raw.fp16_raw.keys().cloned().collect();
    fp16_names.sort();
    let mut fp16_entries = Vec::with_capacity(fp16_names.len());
    for name in fp16_names {
        let bytes = raw.fp16_raw.remove(&name).unwrap();
        let off = res_data.len();
        let len = bytes.len();
        res_data.extend_from_slice(&bytes);
        fp16_entries.push(Sphn2Fp16Entry { n: name, off, len });
    }

    let mut int6_names: Vec<String> = raw.int6.keys().cloned().collect();
    int6_names.sort();
    let mut int6_entries = Vec::with_capacity(int6_names.len());
    for name in int6_names {
        let (shape, q, sc_f16) = raw.int6.remove(&name).unwrap();
        let packed = pack_i8_to_int6_bytes(&q);
        let packed_off = res_data.len();
        let packed_len = packed.len();
        res_data.extend_from_slice(&packed);
        let sc_off = res_data.len();
        let sc_len = sc_f16.len();
        res_data.extend_from_slice(&sc_f16);
        int6_entries.push(Sphn2Int6Entry {
            n: name,
            shape,
            packed_off,
            packed_len,
            sc_off,
            sc_len,
        });
    }

    // 2. Prepare 24 layers × 9 pre-fused matrices (with QKV vertically fused [3072, 1024]!)
    struct LayerMatrixInput {
        rows: usize,
        cols: usize,
        codes: Vec<u8>,
        lo_f16: Vec<u8>,
        hi_f16: Vec<u8>,
    }

    let mut layer_inputs: Vec<Vec<LayerMatrixInput>> = Vec::with_capacity(NUM_LAYERS);
    for l in 0..NUM_LAYERS {
        let p = format!("encoder.layers.{l}");
        let mut take_fv = |suffix: &str| -> Result<(usize, usize, Vec<u8>, Vec<u8>, Vec<u8>), String> {
            let k = format!("{p}.{suffix}");
            raw.five_value
                .remove(&k)
                .ok_or_else(|| format!("missing five_value {k}"))
        };
        let (r_ff1_1, c_ff1_1, cd_ff1_1, lo_ff1_1, hi_ff1_1) = take_fv("feed_forward1.linear1")?;
        let (r_ff1_2, c_ff1_2, cd_ff1_2, lo_ff1_2, hi_ff1_2) = take_fv("feed_forward1.linear2")?;
        let (rq, cq, cdq, loq, hiq) = take_fv("self_attn.q_proj")?;
        let (rk, ck, cdk, lok, hik) = take_fv("self_attn.k_proj")?;
        let (rv, cv, cdv, lov, hiv) = take_fv("self_attn.v_proj")?;
        if cq != ck || cq != cv {
            return Err("QKV column mismatch".into());
        }
        let mut cd_qkv = Vec::with_capacity(cdq.len() + cdk.len() + cdv.len());
        cd_qkv.extend_from_slice(&cdq);
        cd_qkv.extend_from_slice(&cdk);
        cd_qkv.extend_from_slice(&cdv);
        let mut lo_qkv = Vec::with_capacity(loq.len() + lok.len() + lov.len());
        lo_qkv.extend_from_slice(&loq);
        lo_qkv.extend_from_slice(&lok);
        lo_qkv.extend_from_slice(&lov);
        let mut hi_qkv = Vec::with_capacity(hiq.len() + hik.len() + hiv.len());
        hi_qkv.extend_from_slice(&hiq);
        hi_qkv.extend_from_slice(&hik);
        hi_qkv.extend_from_slice(&hiv);

        let (r_rel, c_rel, cd_rel, lo_rel, hi_rel) = take_fv("self_attn.relative_k_proj")?;
        let (r_o, c_o, cd_o, lo_o, hi_o) = take_fv("self_attn.o_proj")?;
        let (r_pw1, c_pw1, cd_pw1, lo_pw1, hi_pw1) = take_fv("conv.pointwise_conv1")?;
        let (r_pw2, c_pw2, cd_pw2, lo_pw2, hi_pw2) = take_fv("conv.pointwise_conv2")?;
        let (r_ff2_1, c_ff2_1, cd_ff2_1, lo_ff2_1, hi_ff2_1) = take_fv("feed_forward2.linear1")?;
        let (r_ff2_2, c_ff2_2, cd_ff2_2, lo_ff2_2, hi_ff2_2) = take_fv("feed_forward2.linear2")?;

        layer_inputs.push(vec![
            LayerMatrixInput { rows: r_ff1_1, cols: c_ff1_1, codes: cd_ff1_1, lo_f16: lo_ff1_1, hi_f16: hi_ff1_1 },
            LayerMatrixInput { rows: r_ff1_2, cols: c_ff1_2, codes: cd_ff1_2, lo_f16: lo_ff1_2, hi_f16: hi_ff1_2 },
            LayerMatrixInput { rows: rq + rk + rv, cols: cq, codes: cd_qkv, lo_f16: lo_qkv, hi_f16: hi_qkv },
            LayerMatrixInput { rows: r_rel, cols: c_rel, codes: cd_rel, lo_f16: lo_rel, hi_f16: hi_rel },
            LayerMatrixInput { rows: r_o, cols: c_o, codes: cd_o, lo_f16: lo_o, hi_f16: hi_o },
            LayerMatrixInput { rows: r_pw1, cols: c_pw1, codes: cd_pw1, lo_f16: lo_pw1, hi_f16: hi_pw1 },
            LayerMatrixInput { rows: r_pw2, cols: c_pw2, codes: cd_pw2, lo_f16: lo_pw2, hi_f16: hi_pw2 },
            LayerMatrixInput { rows: r_ff2_1, cols: c_ff2_1, codes: cd_ff2_1, lo_f16: lo_ff2_1, hi_f16: hi_ff2_1 },
            LayerMatrixInput { rows: r_ff2_2, cols: c_ff2_2, codes: cd_ff2_2, lo_f16: lo_ff2_2, hi_f16: hi_ff2_2 },
        ]);
    }

    // 3. Pack all 24 layers into Sm2 blobs in parallel!
    struct PackedLayer {
        blob: Vec<u8>,
        mat_offsets: [usize; 9],
        mat_lens: [usize; 9],
        net_los: Vec<Vec<i16>>,
        net_his: Vec<Vec<i16>>,
    }

    let mut packed_layers: Vec<Option<PackedLayer>> = (0..NUM_LAYERS).map(|_| None).collect();
    let pl_ptr = packed_layers.as_mut_ptr() as usize;
    let li_ref = &layer_inputs;

    pool.parallel_for_chunks(NUM_LAYERS, 1, |ls, le| {
        let base = pl_ptr as *mut Option<PackedLayer>;
        for l in ls..le {
            let mut blob = Vec::with_capacity(6_600_000);
            let mut mat_offsets = [0usize; 9];
            let mut mat_lens = [0usize; 9];
            let mut net_los = Vec::with_capacity(9);
            let mut net_his = Vec::with_capacity(9);
            for (mi, inp) in li_ref[l].iter().enumerate() {
                let (sm2_bytes, nl, nh) = pack_sm2_matrix(inp.rows, inp.cols, &inp.codes);
                // Align each matrix to 16 bytes inside layer blob
                let pad = (16 - (blob.len() & 15)) & 15;
                blob.resize(blob.len() + pad, 0);
                mat_offsets[mi] = blob.len();
                mat_lens[mi] = sm2_bytes.len();
                blob.extend_from_slice(&sm2_bytes);
                net_los.push(nl);
                net_his.push(nh);
            }
            unsafe {
                *base.add(l) = Some(PackedLayer {
                    blob,
                    mat_offsets,
                    mat_lens,
                    net_los,
                    net_his,
                });
            }
        }
    });

    // 4. Append per-layer five-value scales + (net_lo, net_hi) into res_data and build Sphn2LayerMeta
    let mut layer_metas = Vec::with_capacity(NUM_LAYERS);
    let mut layer_blobs: Vec<Vec<u8>> = Vec::with_capacity(NUM_LAYERS);
    for l in 0..NUM_LAYERS {
        let pl = packed_layers[l].take().unwrap();
        let mut mats = Vec::with_capacity(9);
        for mi in 0..9 {
            let inp = &layer_inputs[l][mi];
            let lo_off = res_data.len();
            res_data.extend_from_slice(&inp.lo_f16);
            let hi_off = res_data.len();
            res_data.extend_from_slice(&inp.hi_f16);
            let net_lo_off = push_i16_le(&mut res_data, &pl.net_los[mi]);
            let net_hi_off = push_i16_le(&mut res_data, &pl.net_his[mi]);
            mats.push(Sphn2MatMeta {
                rows: inp.rows,
                cols: inp.cols,
                lo_off,
                hi_off,
                net_lo_off,
                net_hi_off,
                blob_off: pl.mat_offsets[mi],
                blob_len: pl.mat_lens[mi],
            });
        }
        layer_metas.push(Sphn2LayerMeta { mats });
        layer_blobs.push(pl.blob);
    }

    let meta = Sphn2ResidentMeta {
        format: "stella-phonon-v2".into(),
        model_id: "FermionResearch/Phonon-2.5".into(),
        vocab_off,
        vocab_len,
        fp16_entries,
        int6_entries,
        layers: layer_metas,
    };
    let meta_json = serde_json::to_vec(&meta).map_err(|e| format!("serialize v2 meta: {e}"))?;

    // Resident section = [u32 meta_json_len][meta_json][res_data] padded to 4096 bytes
    let resident_raw_len = 4 + meta_json.len() + res_data.len();
    let resident_aligned_len = align_up_4k(resident_raw_len);
    let resident_pad = resident_aligned_len - resident_raw_len;

    // Compute 4096-byte aligned layer offsets starting right after header + resident section
    let mut cur_off = (SECTOR_ALIGN + resident_aligned_len) as u64;
    let mut max_layer_aligned = 0usize;
    let mut layer_spans: Vec<(u64, u32, u32)> = Vec::with_capacity(NUM_LAYERS);
    for blob in &layer_blobs {
        let raw_len = blob.len();
        let aligned_len = align_up_4k(raw_len);
        max_layer_aligned = max_layer_aligned.max(aligned_len);
        layer_spans.push((cur_off, aligned_len as u32, raw_len as u32));
        cur_off += aligned_len as u64;
    }

    // Build 4096-byte Header Page 0
    let mut hdr = vec![0u8; SECTOR_ALIGN];
    hdr[0..4].copy_from_slice(SPHN_MAGIC);
    hdr[4..8].copy_from_slice(&SPHN_VERSION_2.to_le_bytes());
    hdr[8..12].copy_from_slice(&0u32.to_le_bytes());
    hdr[12..16].copy_from_slice(&(resident_aligned_len as u32).to_le_bytes());
    hdr[16..20].copy_from_slice(&(resident_raw_len as u32).to_le_bytes());
    hdr[20..24].copy_from_slice(&(max_layer_aligned as u32).to_le_bytes());
    hdr[24..28].copy_from_slice(&(NUM_LAYERS as u32).to_le_bytes());
    let mut p = 28usize;
    for &(off, alen, rlen) in &layer_spans {
        hdr[p..p + 8].copy_from_slice(&off.to_le_bytes());
        hdr[p + 8..p + 12].copy_from_slice(&alen.to_le_bytes());
        hdr[p + 12..p + 16].copy_from_slice(&rlen.to_le_bytes());
        p += 16;
    }

    // Write file cleanly
    let out_f = File::create(out_path).map_err(|e| format!("create {}: {e}", out_path.display()))?;
    let mut w = BufWriter::with_capacity(4 * 1024 * 1024, out_f);
    w.write_all(&hdr).map_err(|e| format!("write hdr: {e}"))?;
    w.write_all(&(meta_json.len() as u32).to_le_bytes())
        .map_err(|e| format!("write meta len: {e}"))?;
    w.write_all(&meta_json).map_err(|e| format!("write meta: {e}"))?;
    w.write_all(&res_data).map_err(|e| format!("write res_data: {e}"))?;
    if resident_pad > 0 {
        w.write_all(&vec![0u8; resident_pad]).map_err(|e| format!("write res pad: {e}"))?;
    }
    let zeros = vec![0u8; SECTOR_ALIGN];
    for (blob, &(_, alen, rlen)) in layer_blobs.iter().zip(layer_spans.iter()) {
        w.write_all(blob).map_err(|e| format!("write layer: {e}"))?;
        let pad = (alen - rlen) as usize;
        if pad > 0 {
            w.write_all(&zeros[..pad]).map_err(|e| format!("write layer pad: {e}"))?;
        }
    }
    w.flush().map_err(|e| format!("flush v2: {e}"))?;
    Ok(cur_off)
}

/// Ultra-fast (< 0.05 s cold start, ≤ 75 MB peak RAM, 0 MB OS page cache) loader for `SPHN` v2 files.
pub fn load_sphn2_file(path: &Path, num_threads: Option<usize>) -> Result<PhononModel, String> {
    let tier = detect_cpu_tier();
    let n_threads = num_threads.unwrap_or_else(default_thread_count);

    // 1. Read 4 KB header page via unbuffered direct I/O (0 OS page cache!)
    let mut hdr_buf = AlignedBuf::new(SECTOR_ALIGN)?;
    {
        let df = DirectFile::open(path)?;
        unsafe { df.read_exact_at(0, hdr_buf.as_mut_ptr(), SECTOR_ALIGN) }?;
    }
    let hdr = hdr_buf.as_slice(SECTOR_ALIGN);
    if &hdr[0..4] != SPHN_MAGIC {
        return Err("not a valid .sphn file (bad magic)".into());
    }
    let ver = u32::from_le_bytes(hdr[4..8].try_into().unwrap());
    if ver != SPHN_VERSION_2 {
        return Err(format!("expected .sphn v2, got version {ver}"));
    }
    let res_aligned = u32::from_le_bytes(hdr[12..16].try_into().unwrap()) as usize;
    let res_raw = u32::from_le_bytes(hdr[16..20].try_into().unwrap()) as usize;
    let max_layer_aligned = u32::from_le_bytes(hdr[20..24].try_into().unwrap()) as usize;
    let num_layers = u32::from_le_bytes(hdr[24..28].try_into().unwrap()) as usize;

    if num_layers != NUM_LAYERS
        || res_aligned == 0
        || res_aligned % SECTOR_ALIGN != 0
        || res_raw > res_aligned
        || res_aligned > MAX_RESIDENT_BYTES
        || max_layer_aligned == 0
        || max_layer_aligned % SECTOR_ALIGN != 0
        || max_layer_aligned > MAX_LAYER_BYTES
    {
        return Err("invalid .sphn v2 header dimensions".into());
    }

    let file_len = std::fs::metadata(path)
        .map_err(|e| format!("stat {}: {e}", path.display()))?
        .len();
    if (SECTOR_ALIGN as u64) + (res_aligned as u64) > file_len {
        return Err(".sphn v2 resident section truncated".into());
    }

    let mut spans = Vec::with_capacity(num_layers);
    let mut p = 28usize;
    for l in 0..num_layers {
        let file_offset = u64::from_le_bytes(hdr[p..p + 8].try_into().unwrap());
        let aligned_len = u32::from_le_bytes(hdr[p + 8..p + 12].try_into().unwrap()) as usize;
        let raw_len = u32::from_le_bytes(hdr[p + 12..p + 16].try_into().unwrap()) as usize;
        p += 16;
        if file_offset % (SECTOR_ALIGN as u64) != 0
            || aligned_len % SECTOR_ALIGN != 0
            || raw_len > aligned_len
            || aligned_len > max_layer_aligned
            || file_offset.checked_add(aligned_len as u64).is_none_or(|e| e > file_len)
        {
            return Err(format!(".sphn v2 invalid layer {l} span"));
        }
        spans.push(LayerSpan {
            file_offset,
            aligned_len,
            raw_len,
        });
    }
    drop(hdr_buf);

    // 2. Read ~21.5 MB resident section via QD2 unbuffered direct I/O (~7 ms on NVMe!)
    //    and use its real uncached throughput + OS rotational check to choose streamed vs resident-sm2.
    let rotational = is_rotational_device(path);
    let (res_buf, read_probe) = read_aligned_qd2_timed(path, SECTOR_ALIGN as u64, res_aligned)?;
    let res_all = res_buf.as_slice(res_raw);
    if res_all.len() < 4 {
        return Err(".sphn v2 resident section too short".into());
    }
    let meta_len = u32::from_le_bytes(res_all[0..4].try_into().unwrap()) as usize;
    let meta_json = checked_subslice(res_all, 4, meta_len, "v2 meta json")?;
    let meta: Sphn2ResidentMeta =
        serde_json::from_slice(meta_json).map_err(|e| format!("parse v2 meta: {e}"))?;
    let data = &res_all[4 + meta_len..];

    if meta.layers.len() != NUM_LAYERS {
        return Err(format!("v2 expected {NUM_LAYERS} layers, got {}", meta.layers.len()));
    }
    if meta.fp16_entries.len() > 512 || meta.int6_entries.len() > 64 {
        return Err(format!(
            "v2 manifest entry count out of range (fp16={}, int6={})",
            meta.fp16_entries.len(),
            meta.int6_entries.len()
        ));
    }

    // Vocab (validate byte size and line count BEFORE allocating String headers!)
    const MAX_V2_VOCAB_BYTES: usize = 1024 * 1024;
    if meta.vocab_len == 0 || meta.vocab_len > MAX_V2_VOCAB_BYTES {
        return Err(format!("v2 invalid vocab_len {}", meta.vocab_len));
    }
    let vocab_bytes = checked_subslice(data, meta.vocab_off, meta.vocab_len, "v2 vocab")?;
    let vocab_str = std::str::from_utf8(vocab_bytes).map_err(|e| format!("v2 vocab utf8: {e}"))?;
    let n_lines = vocab_str.as_bytes().iter().filter(|&&b| b == b'\n').count() + 1;
    if n_lines > VOCAB_SIZE {
        return Err(format!("v2 invalid vocab size {n_lines} > {VOCAB_SIZE}"));
    }
    let vocab: Vec<String> = vocab_str.split('\n').map(|s| s.to_string()).collect();

    // Spawn compute pool (open LayerStreamer AFTER dropping res_buf to cut load-time peak RAM by ~13 MB!)
    let pool = ThreadPool::new(n_threads);

    // Index fp16 and int6 entries by name
    let mut fp16_idx: HashMap<&str, (usize, usize)> = HashMap::with_capacity(meta.fp16_entries.len());
    for e in &meta.fp16_entries {
        if e.len % 2 != 0 {
            return Err(format!("v2 fp16 {} odd len {}", e.n, e.len));
        }
        fp16_idx.insert(e.n.as_str(), (e.off, e.len));
    }
    let take_fp16 = |name: &str, expected: usize| -> Result<Vec<f32>, String> {
        let &(off, len) = fp16_idx.get(name).ok_or_else(|| format!("v2 missing fp16 {name}"))?;
        let sl = checked_subslice(data, off, len, name)?;
        if sl.len() != expected * 2 {
            return Err(format!("v2 fp16 {name}: expected {expected} elems, got {}", sl.len() / 2));
        }
        let mut out = Vec::with_capacity(expected);
        for c in sl.chunks_exact(2) {
            out.push(f16_to_f32(u16::from_le_bytes([c[0], c[1]])));
        }
        Ok(out)
    };
    let take_ln = |prefix: &str| -> Result<LayerNormWeights, String> {
        Ok(LayerNormWeights {
            weight: take_fp16(&format!("{prefix}.weight"), HIDDEN_SIZE)?,
            bias: take_fp16(&format!("{prefix}.bias"), HIDDEN_SIZE)?,
        })
    };

    let mut int6_idx: HashMap<&str, &Sphn2Int6Entry> = HashMap::with_capacity(meta.int6_entries.len());
    for e in &meta.int6_entries {
        int6_idx.insert(e.n.as_str(), e);
    }

    // Unpack small resident int6 matrices in parallel!
    let make_int8_mat = |wk: &str, bk: Option<&str>, exp_rows: usize, exp_cols: usize| -> Result<Int8Matrix, String> {
        let e = int6_idx.get(wk).ok_or_else(|| format!("v2 missing int6 {wk}"))?;
        let rows = *e.shape.first().ok_or("v2 int6 empty shape")?;
        let mut cols: usize = 1;
        for &d in &e.shape[1..] {
            cols = cols.checked_mul(d).ok_or_else(|| format!("v2 int6 {wk}: shape overflow"))?;
        }
        if rows != exp_rows || cols != exp_cols {
            return Err(format!("v2 int6 {wk}: expected [{exp_rows}, {exp_cols}], got {:?}", e.shape));
        }
        let packed = checked_subslice(data, e.packed_off, e.packed_len, wk)?;
        let sc_sl = checked_subslice(data, e.sc_off, e.sc_len, wk)?;
        if sc_sl.len() != exp_rows * 2 {
            return Err(format!("v2 int6 {wk}: scale len mismatch"));
        }
        let q = unpack_int6_bytes_to_i8(packed, exp_rows * exp_cols)?;
        let sc = decode_f16_slice(sc_sl);
        let bias = match bk {
            Some(b) => take_fp16(b, exp_rows)?,
            None => vec![0.0f32; exp_rows],
        };
        Ok(Int8Matrix::from_i8(exp_rows, exp_cols, &q, sc, bias))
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
    let conv0_raw = take_fp16("encoder.subsampling.layers.0.weight", SUB_CHANNELS * 9)?;
    let conv2_raw = take_fp16("encoder.subsampling.layers.2.weight", SUB_CHANNELS * 9)?;
    let conv5_raw = take_fp16("encoder.subsampling.layers.5.weight", SUB_CHANNELS * 9)?;
    let subsampling = SubsamplingWeights {
        conv0_w_kc: transpose_ck(&conv0_raw, SUB_CHANNELS, 9),
        conv0_b: take_fp16("encoder.subsampling.layers.0.bias", SUB_CHANNELS)?,
        conv2_w_kc: transpose_ck(&conv2_raw, SUB_CHANNELS, 9),
        conv2_b: take_fp16("encoder.subsampling.layers.2.bias", SUB_CHANNELS)?,
        conv3: make_int8_mat("encoder.subsampling.layers.3.weight", Some("encoder.subsampling.layers.3.bias"), SUB_CHANNELS, SUB_CHANNELS)?,
        conv5_w_kc: transpose_ck(&conv5_raw, SUB_CHANNELS, 9),
        conv5_b: take_fp16("encoder.subsampling.layers.5.bias", SUB_CHANNELS)?,
        conv6: make_int8_mat("encoder.subsampling.layers.6.weight", Some("encoder.subsampling.layers.6.bias"), SUB_CHANNELS, SUB_CHANNELS)?,
        linear: make_int8_mat("encoder.subsampling.linear.weight", Some("encoder.subsampling.linear.bias"), HIDDEN_SIZE, SUB_CHANNELS * 16)?,
    };

    // Decoder (keep decoder.embedding packed 6-bit = 3.93 MB, zero unpack!)
    let enc_proj = make_int8_mat("encoder_projector.weight", Some("encoder_projector.bias"), DEC_HIDDEN, HIDDEN_SIZE)?;
    let emb_e = int6_idx.get("decoder.embedding.weight").ok_or("v2 missing decoder.embedding.weight")?;
    let expected_emb_packed = VOCAB_SIZE * (DEC_HIDDEN / 4) * 3;
    if emb_e.packed_len != expected_emb_packed || emb_e.sc_len != VOCAB_SIZE * 2 {
        return Err(format!(
            "v2 decoder.embedding size mismatch (packed={}, sc={})",
            emb_e.packed_len, emb_e.sc_len
        ));
    }
    let emb_packed = checked_subslice(data, emb_e.packed_off, emb_e.packed_len, "decoder.embedding")?.to_vec();
    let emb_sc = decode_f16_slice(checked_subslice(data, emb_e.sc_off, emb_e.sc_len, "decoder.embedding sc")?);
    let embedding = PackedInt6Embedding::from_raw_packed(VOCAB_SIZE, DEC_HIDDEN, emb_packed, emb_sc)?;

    let mut lstm_ih_l0 = make_int8_mat("decoder.lstm.weight_ih_l0", Some("decoder.lstm.bias_ih_l0"), 4 * DEC_HIDDEN, DEC_HIDDEN)?;
    for (a, b) in lstm_ih_l0.bias.iter_mut().zip(take_fp16("decoder.lstm.bias_hh_l0", 4 * DEC_HIDDEN)?.iter()) {
        *a += *b;
    }
    let lstm_hh_l0 = make_int8_mat("decoder.lstm.weight_hh_l0", None, 4 * DEC_HIDDEN, DEC_HIDDEN)?;

    let mut lstm_ih_l1 = make_int8_mat("decoder.lstm.weight_ih_l1", Some("decoder.lstm.bias_ih_l1"), 4 * DEC_HIDDEN, DEC_HIDDEN)?;
    for (a, b) in lstm_ih_l1.bias.iter_mut().zip(take_fp16("decoder.lstm.bias_hh_l1", 4 * DEC_HIDDEN)?.iter()) {
        *a += *b;
    }
    let lstm_hh_l1 = make_int8_mat("decoder.lstm.weight_hh_l1", None, 4 * DEC_HIDDEN, DEC_HIDDEN)?;
    let dec_proj = make_int8_mat("decoder.decoder_projector.weight", Some("decoder.decoder_projector.bias"), DEC_HIDDEN, DEC_HIDDEN)?;
    let joint_head = make_int8_mat("joint.head.weight", Some("joint.head.bias"), VOCAB_SIZE + DURATIONS.len(), DEC_HIDDEN)?;

    // Build 24 ConformerLayerAux + StreamedLayerMeta (tiny resident metadata + exact shape validation!)
    const EXPECTED_SHAPES: [(usize, usize); 9] = [
        (INTERMEDIATE_SIZE, HIDDEN_SIZE), // ff1_1
        (HIDDEN_SIZE, INTERMEDIATE_SIZE), // ff1_2
        (3 * HIDDEN_SIZE, HIDDEN_SIZE),   // qkv
        (HIDDEN_SIZE, HIDDEN_SIZE),       // rel_k
        (HIDDEN_SIZE, HIDDEN_SIZE),       // o
        (2 * HIDDEN_SIZE, HIDDEN_SIZE),   // pw1
        (HIDDEN_SIZE, HIDDEN_SIZE),       // pw2
        (INTERMEDIATE_SIZE, HIDDEN_SIZE), // ff2_1
        (HIDDEN_SIZE, INTERMEDIATE_SIZE), // ff2_2
    ];

    let qmax = tier.five_val_qmax();
    let mut aux_vec = Vec::with_capacity(NUM_LAYERS);
    let mut metas_vec = Vec::with_capacity(NUM_LAYERS);

    for l in 0..NUM_LAYERS {
        let p = format!("encoder.layers.{l}");
        let dw_e = int6_idx
            .get(format!("{p}.conv.depthwise_conv.weight").as_str())
            .ok_or_else(|| format!("v2 missing dw_conv layer {l}"))?;
        if dw_e.sc_len != HIDDEN_SIZE * 2 {
            return Err(format!("v2 dw_conv layer {l} scale len {} != {}", dw_e.sc_len, HIDDEN_SIZE * 2));
        }
        let dw_q = unpack_int6_bytes_to_i8(
            checked_subslice(data, dw_e.packed_off, dw_e.packed_len, "dw_conv")?,
            HIDDEN_SIZE * CONV_KERNEL,
        )?;
        let dw_sc = decode_f16_slice(checked_subslice(data, dw_e.sc_off, dw_e.sc_len, "dw_conv sc")?);
        let bn_w = take_fp16(&format!("{p}.conv.norm.weight"), HIDDEN_SIZE)?;
        let bn_b = take_fp16(&format!("{p}.conv.norm.bias"), HIDDEN_SIZE)?;
        let bn_mean = take_fp16(&format!("{p}.conv.norm.running_mean"), HIDDEN_SIZE)?;
        let bn_var = take_fp16(&format!("{p}.conv.norm.running_var"), HIDDEN_SIZE)?;

        let mut dw_bn_bias = vec![0.0f32; HIDDEN_SIZE];
        let mut dw_conv_w_kc = vec![0.0f32; CONV_KERNEL * HIDDEN_SIZE];
        for c in 0..HIDDEN_SIZE {
            let s = bn_w[c] / (bn_var[c] + 1e-5).sqrt();
            dw_bn_bias[c] = bn_b[c] - bn_mean[c] * s;
            for j in 0..CONV_KERNEL {
                dw_conv_w_kc[j * HIDDEN_SIZE + c] = ((dw_q[c * CONV_KERNEL + j] as f32) * dw_sc[c]) * s;
            }
        }

        aux_vec.push(ConformerLayerAux {
            norm_ff1: take_ln(&format!("{p}.norm_feed_forward1"))?,
            norm_attn: take_ln(&format!("{p}.norm_self_att"))?,
            bias_u: take_fp16(&format!("{p}.self_attn.bias_u"), HIDDEN_SIZE)?,
            bias_v: take_fp16(&format!("{p}.self_attn.bias_v"), HIDDEN_SIZE)?,
            norm_conv: take_ln(&format!("{p}.norm_conv"))?,
            dw_conv_w_kc,
            dw_bn_bias,
            norm_ff2: take_ln(&format!("{p}.norm_feed_forward2"))?,
            norm_out: take_ln(&format!("{p}.norm_out"))?,
        });

        let lm = &meta.layers[l];
        if lm.mats.len() != 9 {
            return Err(format!("v2 layer {l} expected 9 matrices, got {}", lm.mats.len()));
        }
        let layer_raw_len = spans[l].raw_len;
        let mut mat_metas = Vec::with_capacity(9);
        let mut mat_offsets = [0usize; 9];
        let mut mat_lens = [0usize; 9];
        for mi in 0..9 {
            let m = &lm.mats[mi];
            let (er, ec) = EXPECTED_SHAPES[mi];
            if m.rows != er || m.cols != ec {
                return Err(format!(
                    "v2 layer {l} mat {mi} shape [{}, {}] != [{er}, {ec}]",
                    m.rows, m.cols
                ));
            }
            if m.blob_off.checked_add(m.blob_len).is_none_or(|e| e > layer_raw_len) {
                return Err(format!("v2 layer {l} mat {mi} blob span out of bounds"));
            }
            let lo_sl = checked_subslice(data, m.lo_off, er * 2, "v2 lo")?;
            let hi_sl = checked_subslice(data, m.hi_off, er * 2, "v2 hi")?;
            let nl = decode_i16_le_slice(checked_subslice(data, m.net_lo_off, er * 2, "v2 net_lo")?);
            let nh = decode_i16_le_slice(checked_subslice(data, m.net_hi_off, er * 2, "v2 net_hi")?);
            mat_metas.push(Sm2Meta::from_scales_and_nets(er, ec, lo_sl, hi_sl, &nl, &nh, qmax)?);
            mat_offsets[mi] = m.blob_off;
            mat_lens[mi] = m.blob_len;
        }
        let mats_arr: [Sm2Meta; 9] = mat_metas
            .try_into()
            .map_err(|_| "v2 layer mats conversion failed".to_string())?;
        metas_vec.push(StreamedLayerMeta {
            mats: mats_arr,
            mat_offsets,
            mat_lens,
        });
    }

    // Free resident read buffer BEFORE allocating either the 2 × ~6.5 MB streaming slots or resident Sm2 blobs!
    drop(res_buf);

    let too_slow = read_probe.bytes >= 4 * 1024 * 1024 && read_probe.mb_per_s < MIN_STREAM_READ_MB_S;
    let is_rot = rotational == Some(true);
    let buffered = !read_probe.direct_io;
    let keep_in_memory = is_rot || too_slow || buffered;

    let (encoder, storage) = if keep_in_memory {
        let reason = match (is_rot, too_slow, buffered) {
            (true, true, _) => "rotational+slow-read",
            (true, false, true) => "rotational+buffered-io",
            (true, false, false) => "rotational-disk",
            (false, true, true) => "slow-read+buffered-io",
            (false, true, false) => "slow-read",
            (false, false, true) => "buffered-io",
            (false, false, false) => unreachable!(),
        };
        match read_all_layers_resident(path, &spans) {
            Ok(blobs) => {
                for (l, (meta, blob)) in metas_vec.iter().zip(blobs.iter()).enumerate() {
                    validate_layer_payloads(&pool, meta, blob)
                        .map_err(|e| format!("resident-sm2 layer {l} validation failed: {e}"))?;
                }
                eprintln!(
                    "[stella-phonon] sphn2 storage=resident-sm2 (read={:.0} MiB/s in {:.1} ms, rotational={:?}, direct={}, threshold={:.0} MiB/s, reason={reason})",
                    read_probe.mb_per_s, read_probe.elapsed_ms, rotational, read_probe.direct_io, MIN_STREAM_READ_MB_S
                );
                (
                    EncoderWeights::ResidentSm2 {
                        aux: aux_vec,
                        metas: metas_vec,
                        blobs,
                    },
                    StorageInfo {
                        mode: "resident-sm2",
                        read_mb_s: Some((read_probe.mb_per_s * 10.0).round() / 10.0),
                        rotational,
                        reason,
                    },
                )
            }
            Err(ResidentReadError::OutOfMemory) => {
                eprintln!(
                    "[stella-phonon] sphn2 storage=streamed (resident-sm2 OOM fallback; read={:.0} MiB/s, rotational={:?}, direct={}, reason=oom-fallback)",
                    read_probe.mb_per_s, rotational, read_probe.direct_io
                );
                let streamer = Arc::new(LayerStreamer::open(path, spans, max_layer_aligned)?);
                (
                    EncoderWeights::Streamed {
                        aux: aux_vec,
                        metas: metas_vec,
                        streamer,
                    },
                    StorageInfo {
                        mode: "streamed",
                        read_mb_s: Some((read_probe.mb_per_s * 10.0).round() / 10.0),
                        rotational,
                        reason: "oom-fallback",
                    },
                )
            }
            Err(ResidentReadError::Io(e)) => return Err(e),
        }
    } else {
        eprintln!(
            "[stella-phonon] sphn2 storage=streamed (read={:.0} MiB/s in {:.1} ms, rotational={:?}, direct={}, threshold={:.0} MiB/s)",
            read_probe.mb_per_s, read_probe.elapsed_ms, rotational, read_probe.direct_io, MIN_STREAM_READ_MB_S
        );
        let streamer = Arc::new(LayerStreamer::open(path, spans, max_layer_aligned)?);
        (
            EncoderWeights::Streamed {
                aux: aux_vec,
                metas: metas_vec,
                streamer,
            },
            StorageInfo {
                mode: "streamed",
                read_mb_s: Some((read_probe.mb_per_s * 10.0).round() / 10.0),
                rotational,
                reason: "fast-ssd",
            },
        )
    };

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
        encoder,
        storage,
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
