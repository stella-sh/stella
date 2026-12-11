//! End-to-end Phonon-2.5 inference (subsampling -> 24-layer FastConformer -> TDT greedy decode).

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use crate::kernels::{
    QuantActivations, gemm_five_val, gemm_int8, gemv_int8_dual_add_par, gemv_int8_par,
    gemv_int8_tdt_argmax, quantize_row_u8,
};
use crate::mel::{HOP_LENGTH, SAMPLE_RATE};
use crate::model::{
    BLANK_ID, ConformerLayerAux, ConformerLayerWeights, DEC_HIDDEN, DURATIONS, EncoderWeights,
    HIDDEN_SIZE, INTERMEDIATE_SIZE, MAX_SYMBOLS_PER_STEP, PhononModel, SUB_CHANNELS,
    StreamedLayerMeta, VOCAB_SIZE,
};
use crate::simd_ops::{
    add_scaled_layernorm_inplace_par, add_scaled_layernorm_quantize_par,
    conv_glu_dw_silu_quant_par, fast_sigmoid_scalar, layernorm_and_quantize_par, quantize_par,
    rel_attention_par, silu_and_quantize_par, sub_conv0_window_par, sub_dw_quant_window_par,
};
use crate::sm2::{Sm2Payload, gemm_sm2};

#[derive(Debug, Clone)]
pub struct TranscriptWord {
    pub word: String,
    pub start_s: f32,
    pub end_s: f32,
}

#[derive(Debug, Clone)]
pub struct Transcript {
    pub text: String,
    pub token_ids: Vec<usize>,
    pub words: Vec<TranscriptWord>,
}

#[derive(Default, Clone, Copy)]
pub struct EncProfile {
    pub sub_ms: f64,
    pub pos_ms: f64,
    pub ln_q_ms: f64,
    pub silu_q_ms: f64,
    pub gemm_ff_ms: f64,
    pub gemm_qkv_ms: f64,
    pub gemm_rel_ms: f64,
    pub attn_ms: f64,
    pub gemm_o_ms: f64,
    pub gemm_pw_ms: f64,
    pub conv_dw_ms: f64,
    pub norm_out_ms: f64,
    pub enc_proj_ms: f64,
    pub io_wait_ms: f64,
}

/// Reusable, memory-aliased scratch buffers.
/// Tiled subsampling caps `scratch_a` at <= 4.4 MB for subsampling regardless of audio length,
/// and non-overlapping FFN / QKV / Conv / Attention stages share `scratch_a` / `scratch_b` / `scratch_c`.
pub struct Workspace {
    pub x: Vec<f32>,
    pub buf_h: Vec<f32>,
    /// Shared across: subsampling tile A, FFN (`T*4096`), QKV (`T*3072`), Conv PW1 (`T*2048`).
    pub scratch_a: Vec<f32>,
    /// Shared across: subsampling tile B, Attention KV slab (`(4T-1)*1024`).
    pub scratch_b: Vec<f32>,
    /// Shared across: Attention `rel` (`(2T-1)*1024`), Conv `glu` (`T*1024`).
    pub scratch_c: Vec<f32>,
    pub buf_ctx: Vec<f32>,
    pub buf_encp: Vec<f32>,
    pub q_act: QuantActivations,
    pub q_pos: QuantActivations,
    pub q_ff: QuantActivations,
    pub prof: EncProfile,
}

impl Workspace {
    pub fn new() -> Self {
        Self {
            x: Vec::new(),
            buf_h: Vec::new(),
            scratch_a: Vec::new(),
            scratch_b: Vec::new(),
            scratch_c: Vec::new(),
            buf_ctx: Vec::new(),
            buf_encp: Vec::new(),
            q_act: QuantActivations::new(),
            q_pos: QuantActivations::new(),
            q_ff: QuantActivations::new(),
            prof: EncProfile::default(),
        }
    }

    /// Shrink unusually large temporary capacities after an extra-long take so steady-state RAM stays tiny.
    pub fn trim_excess(&mut self) {
        const CAP_LIMIT_F32: usize = 2 * 1024 * 1024; // 8 MB
        for v in [
            &mut self.x,
            &mut self.buf_h,
            &mut self.scratch_a,
            &mut self.scratch_b,
            &mut self.scratch_c,
            &mut self.buf_ctx,
            &mut self.buf_encp,
        ] {
            if v.capacity() > CAP_LIMIT_F32 {
                v.clear();
                v.shrink_to(CAP_LIMIT_F32);
            }
        }
    }
}

impl Default for Workspace {
    fn default() -> Self {
        Self::new()
    }
}

/// Bit-exact time-tiled Subsampling Conv2d stack (`[T_mel, 128] -> [T_sub, 1024]`).
/// Processes 16 output frames (~1.28 s) per tile with exact receptive-field halo so peak RAM
/// stays <= 5.5 MB even on 60-second audio (vs 201 MB untiled!).
pub fn run_subsampling(model: &PhononModel, mel: &[f32], t_mel: usize, ws: &mut Workspace) -> usize {
    if t_mel == 0 {
        return 0;
    }
    let sub = &model.subsampling;
    let tier = model.tier;

    let t1_tot = (t_mel + 1) / 2;
    let t2_tot = (t1_tot + 1) / 2;
    let t3_tot = (t2_tot + 1) / 2;
    if t3_tot == 0 {
        return 0;
    }

    ws.x.resize(t3_tot * HIDDEN_SIZE, 0.0);
    const TILE_T3: usize = 16;

    for o3_start in (0..t3_tot).step_by(TILE_T3) {
        let o3_end = (o3_start + TILE_T3).min(t3_tot);
        let tile_t3 = o3_end - o3_start;

        let o2_start = (2 * o3_start).saturating_sub(1);
        let o2_end = (2 * o3_end).min(t2_tot);
        let o1_start = (2 * o2_start).saturating_sub(1);
        let o1_end = (2 * o2_end).min(t1_tot);

        let (t1_tile, f1) = sub_conv0_window_par(
            tier,
            &model.pool,
            mel,
            t_mel,
            o1_start,
            o1_end,
            &sub.conv0_w_kc,
            &sub.conv0_b,
            &mut ws.scratch_a,
        );

        let (t2_tile, f2) = sub_dw_quant_window_par(
            tier,
            &model.pool,
            &ws.scratch_a,
            o1_start,
            t1_tile,
            t1_tot,
            f1,
            o2_start,
            o2_end,
            &sub.conv2_w_kc,
            &sub.conv2_b,
            &mut ws.q_act,
        );
        let n_pix2 = t2_tile * f2;
        ws.scratch_b.resize(n_pix2 * SUB_CHANNELS, 0.0);
        gemm_int8(tier, &model.pool, &ws.q_act, &sub.conv3, &mut ws.scratch_b);
        relu_inplace_par(&model.pool, &mut ws.scratch_b);

        let (t3_tile, f3) = sub_dw_quant_window_par(
            tier,
            &model.pool,
            &ws.scratch_b,
            o2_start,
            t2_tile,
            t2_tot,
            f2,
            o3_start,
            o3_end,
            &sub.conv5_w_kc,
            &sub.conv5_b,
            &mut ws.q_act,
        );
        debug_assert_eq!(t3_tile, tile_t3);
        debug_assert_eq!(f3, 16);
        let n_pix3 = t3_tile * f3;
        ws.scratch_a.resize(n_pix3 * SUB_CHANNELS, 0.0);
        gemm_int8(tier, &model.pool, &ws.q_act, &sub.conv6, &mut ws.scratch_a);
        relu_inplace_par(&model.pool, &mut ws.scratch_a);

        let flat_cols = SUB_CHANNELS * f3;
        ws.scratch_b.resize(tile_t3 * flat_cols, 0.0);
        let src_ref = ws.scratch_a.as_slice();
        let dst_ptr = ws.scratch_b.as_mut_ptr() as usize;
        model.pool.parallel_for_chunks(tile_t3, 4, |ts, te| {
            for t in ts..te {
                let src = &src_ref[t * flat_cols..(t + 1) * flat_cols];
                let dst = unsafe {
                    std::slice::from_raw_parts_mut((dst_ptr as *mut f32).add(t * flat_cols), flat_cols)
                };
                for c in 0..SUB_CHANNELS {
                    for f in 0..f3 {
                        dst[c * f3 + f] = src[f * SUB_CHANNELS + c];
                    }
                }
            }
        });

        quantize_par(tier, &model.pool, &ws.scratch_b, tile_t3, flat_cols, &mut ws.q_act);
        gemm_int8(
            tier,
            &model.pool,
            &ws.q_act,
            &sub.linear,
            &mut ws.x[o3_start * HIDDEN_SIZE..o3_end * HIDDEN_SIZE],
        );
    }

    t3_tot
}

#[inline]
fn relu_inplace_par(pool: &crate::pool::ThreadPool, buf: &mut [f32]) {
    let n = buf.len();
    let ptr = buf.as_mut_ptr() as usize;
    pool.parallel_for_chunks(n, 4096, |s, e| {
        let slice = unsafe { std::slice::from_raw_parts_mut((ptr as *mut f32).add(s), e - s) };
        for v in slice.iter_mut() {
            if *v < 0.0 {
                *v = 0.0;
            }
        }
    });
}

/// Relative sinusoidal positional embeddings `[2*T - 1, 1024]`.
pub fn compute_rel_pos(t_len: usize) -> Vec<f32> {
    let pos_len = 2 * t_len - 1;
    let half = HIDDEN_SIZE / 2;
    let mut inv_freq = [0.0f64; HIDDEN_SIZE / 2];
    for j in 0..half {
        inv_freq[j] = 1.0 / 10000.0_f64.powf((2 * j) as f64 / (HIDDEN_SIZE as f64));
    }
    let mut out = vec![0.0f32; pos_len * HIDDEN_SIZE];
    for p in 0..pos_len {
        let pos_id = (t_len as isize - 1 - p as isize) as f64;
        let row = &mut out[p * HIDDEN_SIZE..(p + 1) * HIDDEN_SIZE];
        for j in 0..half {
            let ang = pos_id * inv_freq[j];
            row[2 * j] = ang.sin() as f32;
            row[2 * j + 1] = ang.cos() as f32;
        }
    }
    out
}

/// Single resident Conformer layer forward pass (in-place on `ws.x[T, 1024]`).
pub fn run_conformer_layer(
    model: &PhononModel,
    layer: &ConformerLayerWeights,
    t_len: usize,
    ws: &mut Workspace,
) {
    let tier = model.tier;
    let pool = &model.pool;
    let pos_len = 2 * t_len - 1;
    ws.buf_h.resize(t_len * HIDDEN_SIZE, 0.0);

    // ---- 1. FFN1 (0.5 residual) ----
    let mut t0 = Instant::now();
    layernorm_and_quantize_par(tier, pool, &ws.x, &layer.norm_ff1, t_len, HIDDEN_SIZE, &mut ws.q_act);
    ws.prof.ln_q_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    ws.scratch_a.resize(t_len * INTERMEDIATE_SIZE, 0.0);
    gemm_five_val(tier, pool, &ws.q_act, &layer.ff1_lin1, &mut ws.scratch_a);
    ws.prof.gemm_ff_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    silu_and_quantize_par(tier, pool, &ws.scratch_a, t_len, INTERMEDIATE_SIZE, &mut ws.q_ff);
    ws.prof.silu_q_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    gemm_five_val(tier, pool, &ws.q_ff, &layer.ff1_lin2, &mut ws.buf_h);
    ws.prof.gemm_ff_ms += t0.elapsed().as_secs_f64() * 1000.0;

    // ---- 2. Fused 0.5 residual + Attention LayerNorm + quantize ----
    t0 = Instant::now();
    add_scaled_layernorm_quantize_par(
        tier, pool, &mut ws.x, &ws.buf_h, 0.5, &layer.norm_attn, t_len, HIDDEN_SIZE, &mut ws.q_act,
    );
    ws.prof.ln_q_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    ws.scratch_a.resize(t_len * 3 * HIDDEN_SIZE, 0.0);
    gemm_five_val(tier, pool, &ws.q_act, &layer.qkv_proj, &mut ws.scratch_a);
    ws.prof.gemm_qkv_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    ws.scratch_c.resize(pos_len * HIDDEN_SIZE, 0.0);
    gemm_five_val(tier, pool, &ws.q_pos, &layer.rel_k_proj, &mut ws.scratch_c);
    ws.prof.gemm_rel_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    ws.buf_ctx.resize(t_len * HIDDEN_SIZE, 0.0);
    rel_attention_par(
        tier,
        pool,
        &ws.scratch_a,
        &ws.scratch_c,
        &layer.bias_u,
        &layer.bias_v,
        t_len,
        &mut ws.scratch_b,
        &mut ws.buf_ctx,
    );
    ws.prof.attn_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    quantize_par(tier, pool, &ws.buf_ctx, t_len, HIDDEN_SIZE, &mut ws.q_act);
    gemm_five_val(tier, pool, &ws.q_act, &layer.o_proj, &mut ws.buf_h);
    ws.prof.gemm_o_ms += t0.elapsed().as_secs_f64() * 1000.0;

    // ---- 3. Fused residual + Conv LayerNorm + quantize ----
    t0 = Instant::now();
    add_scaled_layernorm_quantize_par(
        tier, pool, &mut ws.x, &ws.buf_h, 1.0, &layer.norm_conv, t_len, HIDDEN_SIZE, &mut ws.q_act,
    );
    ws.prof.ln_q_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    ws.scratch_a.resize(t_len * 2 * HIDDEN_SIZE, 0.0);
    gemm_five_val(tier, pool, &ws.q_act, &layer.pw_conv1, &mut ws.scratch_a);
    ws.prof.gemm_pw_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    conv_glu_dw_silu_quant_par(
        tier,
        pool,
        &ws.scratch_a,
        &layer.dw_conv_w_kc,
        &layer.dw_bn_bias,
        &mut ws.scratch_c,
        t_len,
        &mut ws.q_act,
    );
    ws.prof.conv_dw_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    gemm_five_val(tier, pool, &ws.q_act, &layer.pw_conv2, &mut ws.buf_h);
    ws.prof.gemm_pw_ms += t0.elapsed().as_secs_f64() * 1000.0;

    // ---- 4. Fused residual + FFN2 LayerNorm + quantize ----
    t0 = Instant::now();
    add_scaled_layernorm_quantize_par(
        tier, pool, &mut ws.x, &ws.buf_h, 1.0, &layer.norm_ff2, t_len, HIDDEN_SIZE, &mut ws.q_act,
    );
    ws.prof.ln_q_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    ws.scratch_a.resize(t_len * INTERMEDIATE_SIZE, 0.0);
    gemm_five_val(tier, pool, &ws.q_act, &layer.ff2_lin1, &mut ws.scratch_a);
    ws.prof.gemm_ff_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    silu_and_quantize_par(tier, pool, &ws.scratch_a, t_len, INTERMEDIATE_SIZE, &mut ws.q_ff);
    ws.prof.silu_q_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    gemm_five_val(tier, pool, &ws.q_ff, &layer.ff2_lin2, &mut ws.buf_h);
    ws.prof.gemm_ff_ms += t0.elapsed().as_secs_f64() * 1000.0;

    // ---- 5. Fused 0.5 residual + Output LayerNorm ----
    t0 = Instant::now();
    add_scaled_layernorm_inplace_par(
        tier, pool, &mut ws.x, &ws.buf_h, 0.5, &layer.norm_out, t_len, HIDDEN_SIZE,
    );
    ws.prof.norm_out_ms += t0.elapsed().as_secs_f64() * 1000.0;
}

/// Validate all 9 `Sm2` matrices inside a freshly read streamed layer blob in parallel!
pub fn validate_layer_payloads<'a>(
    pool: &crate::pool::ThreadPool,
    meta: &StreamedLayerMeta,
    blob: &'a [u8],
) -> Result<[Sm2Payload<'a>; 9], String> {
    let mut results: [Option<Result<Sm2Payload<'a>, String>>; 9] = [const { None }; 9];
    let res_ptr = results.as_mut_ptr() as usize;
    pool.parallel_for_chunks(9, 1, |ms, me| {
        let base = res_ptr as *mut Option<Result<Sm2Payload<'a>, String>>;
        for mi in ms..me {
            let off = meta.mat_offsets[mi];
            let len = meta.mat_lens[mi];
            let r = blob
                .get(off..off.saturating_add(len))
                .ok_or_else(|| format!("streamed layer mat {mi} slice out of bounds"))
                .and_then(|sl| Sm2Payload::validate(sl, meta.mats[mi].rows, meta.mats[mi].cols));
            unsafe { *base.add(mi) = Some(r) };
        }
    });
    let mut out_vec = Vec::with_capacity(9);
    for (mi, item) in results.into_iter().enumerate() {
        let p = item.ok_or_else(|| format!("missing validation for mat {mi}"))??;
        out_vec.push(p);
    }
    Ok([
        out_vec[0], out_vec[1], out_vec[2], out_vec[3], out_vec[4], out_vec[5], out_vec[6],
        out_vec[7], out_vec[8],
    ])
}

/// Run one streamed `SPHN` v2 Conformer layer zero-copy directly out of the aligned NVMe slot buffer!
pub fn run_conformer_layer_streamed(
    model: &PhononModel,
    aux: &ConformerLayerAux,
    meta: &StreamedLayerMeta,
    blob: &[u8],
    t_len: usize,
    ws: &mut Workspace,
) -> Result<(), String> {
    let payloads = validate_layer_payloads(&model.pool, meta, blob)?;
    let t0 = Instant::now();
    layernorm_and_quantize_par(
        model.tier,
        &model.pool,
        &ws.x,
        &aux.norm_ff1,
        t_len,
        HIDDEN_SIZE,
        &mut ws.q_act,
    );
    ws.prof.ln_q_ms += t0.elapsed().as_secs_f64() * 1000.0;
    run_conformer_layer_streamed_after_ln1(model, aux, meta, &payloads, t_len, ws);
    Ok(())
}

fn run_conformer_layer_streamed_after_ln1(
    model: &PhononModel,
    aux: &ConformerLayerAux,
    meta: &StreamedLayerMeta,
    payloads: &[Sm2Payload<'_>; 9],
    t_len: usize,
    ws: &mut Workspace,
) {
    let tier = model.tier;
    let pool = &model.pool;
    let pos_len = 2 * t_len - 1;
    ws.buf_h.resize(t_len * HIDDEN_SIZE, 0.0);

    let pay = |idx: usize| -> Sm2Payload<'_> { payloads[idx] };

    let mut t0 = Instant::now();
    ws.scratch_a.resize(t_len * INTERMEDIATE_SIZE, 0.0);
    gemm_sm2(tier, pool, &ws.q_act, &meta.mats[0], pay(0), &mut ws.scratch_a);
    ws.prof.gemm_ff_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    silu_and_quantize_par(tier, pool, &ws.scratch_a, t_len, INTERMEDIATE_SIZE, &mut ws.q_ff);
    ws.prof.silu_q_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    gemm_sm2(tier, pool, &ws.q_ff, &meta.mats[1], pay(1), &mut ws.buf_h);
    ws.prof.gemm_ff_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    add_scaled_layernorm_quantize_par(
        tier, pool, &mut ws.x, &ws.buf_h, 0.5, &aux.norm_attn, t_len, HIDDEN_SIZE, &mut ws.q_act,
    );
    ws.prof.ln_q_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    ws.scratch_a.resize(t_len * 3 * HIDDEN_SIZE, 0.0);
    gemm_sm2(tier, pool, &ws.q_act, &meta.mats[2], pay(2), &mut ws.scratch_a);
    ws.prof.gemm_qkv_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    ws.scratch_c.resize(pos_len * HIDDEN_SIZE, 0.0);
    gemm_sm2(tier, pool, &ws.q_pos, &meta.mats[3], pay(3), &mut ws.scratch_c);
    ws.prof.gemm_rel_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    ws.buf_ctx.resize(t_len * HIDDEN_SIZE, 0.0);
    rel_attention_par(
        tier,
        pool,
        &ws.scratch_a,
        &ws.scratch_c,
        &aux.bias_u,
        &aux.bias_v,
        t_len,
        &mut ws.scratch_b,
        &mut ws.buf_ctx,
    );
    ws.prof.attn_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    quantize_par(tier, pool, &ws.buf_ctx, t_len, HIDDEN_SIZE, &mut ws.q_act);
    gemm_sm2(tier, pool, &ws.q_act, &meta.mats[4], pay(4), &mut ws.buf_h);
    ws.prof.gemm_o_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    add_scaled_layernorm_quantize_par(
        tier, pool, &mut ws.x, &ws.buf_h, 1.0, &aux.norm_conv, t_len, HIDDEN_SIZE, &mut ws.q_act,
    );
    ws.prof.ln_q_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    ws.scratch_a.resize(t_len * 2 * HIDDEN_SIZE, 0.0);
    gemm_sm2(tier, pool, &ws.q_act, &meta.mats[5], pay(5), &mut ws.scratch_a);
    ws.prof.gemm_pw_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    conv_glu_dw_silu_quant_par(
        tier,
        pool,
        &ws.scratch_a,
        &aux.dw_conv_w_kc,
        &aux.dw_bn_bias,
        &mut ws.scratch_c,
        t_len,
        &mut ws.q_act,
    );
    ws.prof.conv_dw_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    gemm_sm2(tier, pool, &ws.q_act, &meta.mats[6], pay(6), &mut ws.buf_h);
    ws.prof.gemm_pw_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    add_scaled_layernorm_quantize_par(
        tier, pool, &mut ws.x, &ws.buf_h, 1.0, &aux.norm_ff2, t_len, HIDDEN_SIZE, &mut ws.q_act,
    );
    ws.prof.ln_q_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    ws.scratch_a.resize(t_len * INTERMEDIATE_SIZE, 0.0);
    gemm_sm2(tier, pool, &ws.q_act, &meta.mats[7], pay(7), &mut ws.scratch_a);
    ws.prof.gemm_ff_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    silu_and_quantize_par(tier, pool, &ws.scratch_a, t_len, INTERMEDIATE_SIZE, &mut ws.q_ff);
    ws.prof.silu_q_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    gemm_sm2(tier, pool, &ws.q_ff, &meta.mats[8], pay(8), &mut ws.buf_h);
    ws.prof.gemm_ff_ms += t0.elapsed().as_secs_f64() * 1000.0;

    t0 = Instant::now();
    add_scaled_layernorm_inplace_par(
        tier, pool, &mut ws.x, &ws.buf_h, 0.5, &aux.norm_out, t_len, HIDDEN_SIZE,
    );
    ws.prof.norm_out_ms += t0.elapsed().as_secs_f64() * 1000.0;
}

/// Run full encoder (`mel -> subsampling -> 24 Conformer layers -> encoder_projector`), returning `T`.
pub fn run_encoder(model: &PhononModel, mel: &[f32], t_mel: usize, ws: &mut Workspace) -> usize {
    match run_encoder_cancellable(model, mel, t_mel, ws, None) {
        Ok(Some(t_len)) => t_len,
        Ok(None) => 0,
        Err(e) => {
            eprintln!("[stella-phonon] encoder error: {e}");
            0
        }
    }
}

/// Cancellable variant of `run_encoder`: checks `cancel` between layers so stale speculative
/// streaming passes abort cleanly in < 5 ms.
/// Returns `Ok(Some(t_len))` on completion, `Ok(None)` when cancelled, or `Err(msg)` on I/O/format failure.
pub fn run_encoder_cancellable(
    model: &PhononModel,
    mel: &[f32],
    t_mel: usize,
    ws: &mut Workspace,
    cancel: Option<&AtomicBool>,
) -> Result<Option<usize>, String> {
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Ok(None);
    }

    let mut layer_pass = match &model.encoder {
        EncoderWeights::Streamed { streamer, .. } => {
            let mut pass = streamer.begin_pass();
            if streamer.num_layers() > 0 {
                pass.prefetch(0, 0);
            }
            Some(pass)
        }
        EncoderWeights::Resident(_) | EncoderWeights::ResidentSm2 { .. } => None,
    };

    let t0 = Instant::now();
    let t_len = run_subsampling(model, mel, t_mel, ws);
    ws.prof.sub_ms += t0.elapsed().as_secs_f64() * 1000.0;
    if t_len == 0 {
        return Ok(Some(0));
    }
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Ok(None);
    }

    let t1 = Instant::now();
    let pos_len = 2 * t_len - 1;
    if t_len <= model.pos_max_t {
        let start_p = model.pos_max_t - t_len;
        ws.q_pos.copy_prequantized(
            &model.pos_u8[start_p * HIDDEN_SIZE..(start_p + pos_len) * HIDDEN_SIZE],
            &model.pos_xmin[start_p..start_p + pos_len],
            &model.pos_xscale[start_p..start_p + pos_len],
            pos_len,
            HIDDEN_SIZE,
        );
    } else {
        let pos = compute_rel_pos(t_len);
        quantize_par(model.tier, &model.pool, &pos, pos_len, HIDDEN_SIZE, &mut ws.q_pos);
    }
    ws.prof.pos_ms += t1.elapsed().as_secs_f64() * 1000.0;

    match &model.encoder {
        EncoderWeights::Resident(layers) => {
            for layer in layers {
                if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                    return Ok(None);
                }
                run_conformer_layer(model, layer, t_len, ws);
            }
        }
        EncoderWeights::Streamed { aux, metas, .. } => {
            let pass = layer_pass.as_mut().unwrap();
            let n_layers = aux.len();
            for l in 0..n_layers {
                if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                    return Ok(None);
                }
                // Run LayerNorm + quantize using resident aux[l].norm_ff1 BEFORE waiting/prefetching
                // so layer l's NVMe read gets extra overlap and IoWorker wakeups don't preempt ln+q!
                let tln = Instant::now();
                layernorm_and_quantize_par(
                    model.tier,
                    &model.pool,
                    &ws.x,
                    &aux[l].norm_ff1,
                    t_len,
                    HIDDEN_SIZE,
                    &mut ws.q_act,
                );
                ws.prof.ln_q_ms += tln.elapsed().as_secs_f64() * 1000.0;

                let next_l = if l + 1 < n_layers { Some(l + 1) } else { None };
                let ti = Instant::now();
                let blob = pass
                    .wait_and_prefetch(l & 1, next_l)
                    .map_err(|e| format!("streamed layer {l} read failed: {e}"))?;
                let payloads = validate_layer_payloads(&model.pool, &metas[l], blob)
                    .map_err(|e| format!("streamed layer {l} validation failed: {e}"))?;
                ws.prof.io_wait_ms += ti.elapsed().as_secs_f64() * 1000.0;
                run_conformer_layer_streamed_after_ln1(model, &aux[l], &metas[l], &payloads, t_len, ws);
            }
        }
        EncoderWeights::ResidentSm2 { aux, metas, blobs } => {
            for l in 0..aux.len() {
                if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                    return Ok(None);
                }
                let payloads = validate_layer_payloads(&model.pool, &metas[l], &blobs[l])
                    .map_err(|e| format!("resident-sm2 layer {l} validation failed: {e}"))?;
                let tln = Instant::now();
                layernorm_and_quantize_par(
                    model.tier,
                    &model.pool,
                    &ws.x,
                    &aux[l].norm_ff1,
                    t_len,
                    HIDDEN_SIZE,
                    &mut ws.q_act,
                );
                ws.prof.ln_q_ms += tln.elapsed().as_secs_f64() * 1000.0;
                run_conformer_layer_streamed_after_ln1(model, &aux[l], &metas[l], &payloads, t_len, ws);
            }
        }
    }
    drop(layer_pass);

    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Ok(None);
    }

    let t2 = Instant::now();
    quantize_par(model.tier, &model.pool, &ws.x, t_len, HIDDEN_SIZE, &mut ws.q_act);
    ws.buf_encp.resize(t_len * DEC_HIDDEN, 0.0);
    gemm_int8(model.tier, &model.pool, &ws.q_act, &model.enc_proj, &mut ws.buf_encp);
    ws.prof.enc_proj_ms += t2.elapsed().as_secs_f64() * 1000.0;
    Ok(Some(t_len))
}

fn is_special(piece: &str) -> bool {
    (piece.starts_with("<|") && piece.ends_with("|>")) || piece == "<unk>" || piece == "<pad>"
}

/// Cached 2-layer LSTM + Joint TDT greedy decoding loop.
pub fn run_tdt_decode(model: &PhononModel, encp: &[f32], t_len: usize) -> Transcript {
    let dec = &model.decoder;
    let tier = model.tier;

    let mut h0 = [0.0f32; DEC_HIDDEN];
    let mut c0 = [0.0f32; DEC_HIDDEN];
    let mut h1 = [0.0f32; DEC_HIDDEN];
    let mut c1 = [0.0f32; DEC_HIDDEN];
    let mut h0_next = [0.0f32; DEC_HIDDEN];
    let mut c0_next = [0.0f32; DEC_HIDDEN];
    let mut h1_next = [0.0f32; DEC_HIDDEN];
    let mut c1_next = [0.0f32; DEC_HIDDEN];

    let mut gates = [0.0f32; 4 * DEC_HIDDEN];
    let mut dec_out = [0.0f32; DEC_HIDDEN];
    let mut joint_in = [0.0f32; DEC_HIDDEN];
    let mut x1_u8 = [0u8; DEC_HIDDEN];
    let mut x2_u8 = [0u8; DEC_HIDDEN];

    let mut emb_row = [0.0f32; DEC_HIDDEN];
    let mut lstm_step = |tok: usize,
                         h0_in: &[f32; DEC_HIDDEN],
                         c0_in: &[f32; DEC_HIDDEN],
                         h1_in: &[f32; DEC_HIDDEN],
                         c1_in: &[f32; DEC_HIDDEN],
                         h0_o: &mut [f32; DEC_HIDDEN],
                         c0_o: &mut [f32; DEC_HIDDEN],
                         h1_o: &mut [f32; DEC_HIDDEN],
                         c1_o: &mut [f32; DEC_HIDDEN],
                         proj_out: &mut [f32; DEC_HIDDEN],
                         x1_u8: &mut [u8; DEC_HIDDEN],
                         x2_u8: &mut [u8; DEC_HIDDEN]| {
        dec.embedding.decode_row(tok, &mut emb_row);
        let (mn1, sc1) = quantize_row_u8(&emb_row, x1_u8);
        let (mn2, sc2) = quantize_row_u8(h0_in, x2_u8);
        gemv_int8_dual_add_par(
            tier, &model.pool,
            x1_u8, mn1, sc1, &dec.lstm_ih_l0,
            x2_u8, mn2, sc2, &dec.lstm_hh_l0,
            &mut gates,
        );
        for j in 0..DEC_HIDDEN {
            let gi = fast_sigmoid_scalar(gates[j]);
            let gf = fast_sigmoid_scalar(gates[DEC_HIDDEN + j]);
            let gg = gates[2 * DEC_HIDDEN + j].tanh();
            let go = fast_sigmoid_scalar(gates[3 * DEC_HIDDEN + j]);
            let cn = gf * c0_in[j] + gi * gg;
            c0_o[j] = cn;
            h0_o[j] = go * cn.tanh();
        }
        let (mn1, sc1) = quantize_row_u8(h0_o, x1_u8);
        let (mn2, sc2) = quantize_row_u8(h1_in, x2_u8);
        gemv_int8_dual_add_par(
            tier, &model.pool,
            x1_u8, mn1, sc1, &dec.lstm_ih_l1,
            x2_u8, mn2, sc2, &dec.lstm_hh_l1,
            &mut gates,
        );
        for j in 0..DEC_HIDDEN {
            let gi = fast_sigmoid_scalar(gates[j]);
            let gf = fast_sigmoid_scalar(gates[DEC_HIDDEN + j]);
            let gg = gates[2 * DEC_HIDDEN + j].tanh();
            let go = fast_sigmoid_scalar(gates[3 * DEC_HIDDEN + j]);
            let cn = gf * c1_in[j] + gi * gg;
            c1_o[j] = cn;
            h1_o[j] = go * cn.tanh();
        }
        let (mn, sc) = quantize_row_u8(h1_o, x1_u8);
        gemv_int8_par(tier, &model.pool, x1_u8, mn, sc, &dec.dec_proj, proj_out);
    };

    let mut t = 0usize;
    let mut last_tok = BLANK_ID;
    let mut dec_dirty = true;
    let mut nsym = 0usize;
    let mut it = 0usize;
    let max_it = MAX_SYMBOLS_PER_STEP * t_len + 16;

    let mut ids: Vec<usize> = Vec::with_capacity(t_len);
    let mut frames: Vec<usize> = Vec::with_capacity(t_len);
    let mut durs: Vec<usize> = Vec::with_capacity(t_len);

    while t < t_len && it < max_it {
        if dec_dirty {
            lstm_step(
                last_tok,
                &h0,
                &c0,
                &h1,
                &c1,
                &mut h0_next,
                &mut c0_next,
                &mut h1_next,
                &mut c1_next,
                &mut dec_out,
                &mut x1_u8,
                &mut x2_u8,
            );
            dec_dirty = false;
        }
        let enc_t = &encp[t * DEC_HIDDEN..(t + 1) * DEC_HIDDEN];
        for j in 0..DEC_HIDDEN {
            joint_in[j] = (enc_t[j] + dec_out[j]).max(0.0);
        }
        let (mn, sc) = quantize_row_u8(&joint_in, &mut x1_u8);
        let (best_tok, best_dur_idx) = gemv_int8_tdt_argmax(
            tier,
            &model.pool,
            &x1_u8,
            mn,
            sc,
            &dec.joint_head,
            VOCAB_SIZE,
            DURATIONS.len(),
        );
        let mut dur = DURATIONS[best_dur_idx];
        it += 1;
        if best_tok == BLANK_ID && dur == 0 {
            dur = 1;
        }
        if best_tok != BLANK_ID {
            ids.push(best_tok);
            frames.push(t);
            durs.push(dur);
            last_tok = best_tok;
            h0 = h0_next;
            c0 = c0_next;
            h1 = h1_next;
            c1 = c1_next;
            dec_dirty = true;
        }
        if dur == 0 {
            nsym += 1;
            if nsym >= MAX_SYMBOLS_PER_STEP {
                dur = 1;
                nsym = 0;
            }
        } else {
            nsym = 0;
        }
        t += dur;
    }

    let frame_sec = (8.0 * HOP_LENGTH as f32) / (SAMPLE_RATE as f32);
    let mut raw = String::new();
    let mut words: Vec<TranscriptWord> = Vec::new();
    let mut pending_word_break = false;
    for ((&tok, &fr), &du) in ids.iter().zip(frames.iter()).zip(durs.iter()) {
        if tok >= model.vocab.len() {
            continue;
        }
        let piece = &model.vocab[tok];
        if is_special(piece) {
            continue;
        }
        let s = (fr as f32) * frame_sec;
        let e = ((fr + du.max(1)) as f32) * frame_sec;
        if let Some(stripped) = piece.strip_prefix('\u{2581}') {
            raw.push(' ');
            raw.push_str(stripped);
            if !stripped.is_empty() {
                words.push(TranscriptWord {
                    word: stripped.to_string(),
                    start_s: s,
                    end_s: e,
                });
                pending_word_break = false;
            } else {
                pending_word_break = true;
            }
        } else {
            raw.push_str(piece);
            if !piece.is_empty() {
                if pending_word_break || words.is_empty() {
                    words.push(TranscriptWord {
                        word: piece.to_string(),
                        start_s: s,
                        end_s: e,
                    });
                    pending_word_break = false;
                } else if let Some(last) = words.last_mut() {
                    last.word.push_str(piece);
                    last.end_s = e;
                }
            }
        }
    }

    Transcript {
        text: raw.trim().to_string(),
        token_ids: ids,
        words,
    }
}

/// Maximum audio chunk passed to a single encoder forward pass (~35 s = 560k samples).
/// Keeps peak scratch memory strictly bounded even on multi-minute one-shot audio.
const MAX_ONESHOT_CHUNK_SAMPLES: usize = 35 * SAMPLE_RATE;
const MIN_SPLIT_SEARCH_SAMPLES: usize = 25 * SAMPLE_RATE;

/// Find the quietest 20 ms window in `[MIN_SPLIT_SEARCH_SAMPLES..MAX_ONESHOT_CHUNK_SAMPLES]`
/// so long one-shot audio splits cleanly at natural pauses rather than mid-word.
fn find_quiet_split(wave: &[f32]) -> usize {
    let win = SAMPLE_RATE / 50; // 20 ms = 320 samples
    let lo = MIN_SPLIT_SEARCH_SAMPLES.min(wave.len());
    let hi = MAX_ONESHOT_CHUNK_SAMPLES.min(wave.len());
    if hi <= lo + win {
        return hi;
    }
    let mut best_pos = hi;
    let mut best_energy = f32::INFINITY;
    let mut pos = lo;
    while pos + win <= hi {
        let mut e = 0.0f32;
        for &s in &wave[pos..pos + win] {
            e += s * s;
        }
        if e < best_energy {
            best_energy = e;
            best_pos = pos + win / 2;
        }
        pos += win;
    }
    best_pos
}

impl PhononModel {
    fn transcribe_single_chunk(&self, wave_16k: &[f32], ws: &mut Workspace) -> Transcript {
        let (mel, t_mel) = self.mel.compute_par(&self.pool, wave_16k);
        let t_len = run_encoder(self, &mel, t_mel, ws);
        if t_len == 0 {
            return Transcript {
                text: String::new(),
                token_ids: Vec::new(),
                words: Vec::new(),
            };
        }
        run_tdt_decode(self, &ws.buf_encp, t_len)
    }

    pub fn transcribe_f32(&self, wave_16k: &[f32], ws: &mut Workspace) -> Transcript {
        if wave_16k.is_empty() {
            return Transcript {
                text: String::new(),
                token_ids: Vec::new(),
                words: Vec::new(),
            };
        }
        if wave_16k.len() <= MAX_ONESHOT_CHUNK_SAMPLES {
            return self.transcribe_single_chunk(wave_16k, ws);
        }
        let mut text = String::new();
        let mut token_ids = Vec::new();
        let mut words = Vec::new();
        let mut offset = 0usize;
        while offset < wave_16k.len() {
            let rem = &wave_16k[offset..];
            let take = if rem.len() <= MAX_ONESHOT_CHUNK_SAMPLES {
                rem.len()
            } else {
                find_quiet_split(rem)
            };
            let tr = self.transcribe_single_chunk(&rem[..take], ws);
            if !tr.text.is_empty() {
                if !text.is_empty() {
                    text.push(' ');
                }
                text.push_str(&tr.text);
            }
            token_ids.extend(tr.token_ids);
            let off_s = (offset as f32) / (SAMPLE_RATE as f32);
            for mut w in tr.words {
                w.start_s += off_s;
                w.end_s += off_s;
                words.push(w);
            }
            offset += take;
        }
        Transcript {
            text,
            token_ids,
            words,
        }
    }
}
