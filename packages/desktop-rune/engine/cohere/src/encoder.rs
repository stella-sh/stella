use crate::model::CohereModel;
use crate::ops::{
    apply_rope_neox_inplace, axpy_f32, dot_f32, rms_norm_inplace, rms_norm_row, rope_tables,
    sigmoid, silu, softmax_inplace,
};
use crate::pool::ThreadPool;
use crate::quants::{
    matmul_mxfp4_q8_0, matmul_pair_quant, matmul_quant, quantize_activations_q8_0,
};

#[inline]
fn subsample_stage(l: usize) -> usize {
    if l == 0 { 0 } else { (l - 1) / 2 + 1 }
}

/// Runs the 3-stage Conv2D subsampling (8x time & freq reduction) + `pre_encode.out` projection.
/// Input `mel`: `[T_mel, 128]`. Output: `(x [T_full, 768], T_full, T_valid)`.
fn run_pre_encode(
    pool: &ThreadPool,
    model: &CohereModel,
    mel: &[f32],
    t_mel: usize,
    t_mel_valid: usize,
) -> (Vec<f32>, usize, usize) {
    let c_sub = model.hp.sub_channels; // 256
    let f0 = model.hp.num_mels; // 128
    let pe = &model.pre_encode;

    // Stage 0: conv0 (3x3, stride 2, pad 1, 1 -> 256) + mask + SiLU
    // Output layout: [T1, F1, C] (time, freq, channel) -> wait: let's use [C, T, F] or [T, C, F]!
    // [T, C, F] makes the final flatten [T, C * F] a zero-copy identity!
    let t1 = subsample_stage(t_mel);
    let t1_valid = subsample_stage(t_mel_valid);
    let f1 = subsample_stage(f0); // 64
    let mut x1 = vec![0.0f32; t1 * c_sub * f1];
    {
        let x1_ptr = x1.as_mut_ptr() as usize;
        pool.parallel_for_chunks(t1_valid, 4, |ts, te| {
            for ot in ts..te {
                let it_base = (ot * 2) as isize - 1;
                for oc in 0..c_sub {
                    let w_oc = &pe.conv0_w[oc * 9..(oc + 1) * 9];
                    let b = pe.conv0_b[oc];
                    let dst_base = (ot * c_sub + oc) * f1;
                    for of in 0..f1 {
                        let if_base = (of * 2) as isize - 1;
                        let mut acc = b;
                        for kh in 0..3isize {
                            let it = it_base + kh;
                            if it >= 0 && (it as usize) < t_mel {
                                let row = &mel[(it as usize) * f0..];
                                let w_row = (kh as usize) * 3;
                                for kw in 0..3isize {
                                    let if_ = if_base + kw;
                                    if if_ >= 0 && (if_ as usize) < f0 {
                                        acc += row[if_ as usize] * w_oc[w_row + (kw as usize)];
                                    }
                                }
                            }
                        }
                        unsafe {
                            *(x1_ptr as *mut f32).add(dst_base + of) = silu(acc);
                        }
                    }
                }
            }
        });
    }

    // Helper for depthwise 3x3 stride 2 + pointwise 1x1 + mask + SiLU
    let run_dw_pw = |inp: &[f32],
                     t_in: usize,
                     f_in: usize,
                     t_out: usize,
                     t_out_valid: usize,
                     f_out: usize,
                     dw_w: &[f32],
                     dw_b: &[f32],
                     pw_w: &[f32],
                     pw_b: &[f32]|
     -> Vec<f32> {
        // Depthwise 3x3 stride 2 -> [t_out, c_sub, f_out]
        let mut dw_out = vec![0.0f32; t_out * c_sub * f_out];
        let dw_ptr = dw_out.as_mut_ptr() as usize;
        pool.parallel_for_chunks(t_out_valid, 4, |ts, te| {
            for ot in ts..te {
                let it_base = (ot * 2) as isize - 1;
                for c in 0..c_sub {
                    let w_c = &dw_w[c * 9..(c + 1) * 9];
                    let b = dw_b[c];
                    let dst_base = (ot * c_sub + c) * f_out;
                    for of in 0..f_out {
                        let if_base = (of * 2) as isize - 1;
                        let mut acc = b;
                        for kh in 0..3isize {
                            let it = it_base + kh;
                            if it >= 0 && (it as usize) < t_in {
                                let row = &inp[((it as usize) * c_sub + c) * f_in..];
                                let w_row = (kh as usize) * 3;
                                for kw in 0..3isize {
                                    let if_ = if_base + kw;
                                    if if_ >= 0 && (if_ as usize) < f_in {
                                        acc += row[if_ as usize] * w_c[w_row + (kw as usize)];
                                    }
                                }
                            }
                        }
                        unsafe {
                            *(dw_ptr as *mut f32).add(dst_base + of) = acc;
                        }
                    }
                }
            }
        });

        // Pointwise 1x1 (256 -> 256) + SiLU -> [t_out, c_sub, f_out]
        let mut pw_out = vec![0.0f32; t_out * c_sub * f_out];
        let pw_ptr = pw_out.as_mut_ptr() as usize;
        pool.parallel_for_chunks(t_out_valid, 2, |ts, te| {
            for ot in ts..te {
                let in_t = &dw_out[ot * c_sub * f_out..(ot + 1) * c_sub * f_out];
                for oc in 0..c_sub {
                    let w_row = &pw_w[oc * c_sub..(oc + 1) * c_sub];
                    let b = pw_b[oc];
                    let dst_base = (ot * c_sub + oc) * f_out;
                    let mut acc = vec![b; f_out];
                    for ic in 0..c_sub {
                        let wv = w_row[ic];
                        let src_f = &in_t[ic * f_out..(ic + 1) * f_out];
                        axpy_f32(&mut acc, wv, src_f);
                    }
                    for of in 0..f_out {
                        unsafe {
                            *(pw_ptr as *mut f32).add(dst_base + of) = silu(acc[of]);
                        }
                    }
                }
            }
        });
        pw_out
    };

    // Stage 1: [t1, 256, 64] -> [t2, 256, 32]
    let t2 = subsample_stage(t1);
    let t2_valid = subsample_stage(t1_valid);
    let f2 = subsample_stage(f1); // 32
    let x2 = run_dw_pw(
        &x1, t1, f1, t2, t2_valid, f2, &pe.dw1_w, &pe.dw1_b, &pe.pw1_w, &pe.pw1_b,
    );
    drop(x1);

    // Stage 2: [t2, 256, 32] -> [t3, 256, 16]
    let t3 = subsample_stage(t2);
    let t3_valid = subsample_stage(t2_valid);
    let f3 = subsample_stage(f2); // 16
    let x3 = run_dw_pw(
        &x2, t2, f2, t3, t3_valid, f3, &pe.dw2_w, &pe.dw2_b, &pe.pw2_w, &pe.pw2_b,
    );
    drop(x2);

    // x3 is already [t3, 256 * 16 = 4096] in exact channel-major, freq-minor order!
    let d = model.hp.enc_d_model; // 768
    let mut out = vec![0.0f32; t3 * d];
    let w_out = model.qmat(&pe.out_w_name);
    matmul_quant(pool, w_out, &x3, Some(&pe.out_b), &mut out, t3);

    (out, t3, t3_valid)
}

/// Runs the full 24-layer FastConformer encoder + `enc.final_norm` + `enc_dec_proj`.
/// Returns `(enc_dec [T_valid, 1024], T_valid)`.
pub fn run_encoder(
    pool: &ThreadPool,
    model: &CohereModel,
    mel: &[f32],
    t_mel: usize,
    t_mel_valid: usize,
) -> (Vec<f32>, usize) {
    let hp = &model.hp;
    let d = hp.enc_d_model; // 768
    let d_ff = hp.enc_d_ff; // 2304
    let nh = hp.enc_n_heads; // 8
    let hd = hp.enc_head_dim; // 96
    let eps = hp.enc_rms_eps;
    let ffn_scale = hp.enc_ffn_scale;
    let kq_scale = (hd as f32).powf(-0.5);
    let conv_k = hp.enc_conv_kernel; // 9
    let conv_pad = (conv_k - 1) / 2; // 4

    let (mut x, t_full, t_valid) = run_pre_encode(pool, model, mel, t_mel, t_mel_valid);
    let (rope_cos, rope_sin) = rope_tables(hp.enc_rope_theta, hd, 0, t_full);

    // Reusable scratch buffers
    let mut norm_buf = vec![0.0f32; t_full * d];
    let mut gate_buf = vec![0.0f32; t_full * d_ff];
    let mut up_buf = vec![0.0f32; t_full * d_ff];
    let mut ff_out = vec![0.0f32; t_full * d];

    let mut q_buf = vec![0.0f32; t_full * d];
    let mut k_buf = vec![0.0f32; t_full * d];
    let mut v_buf = vec![0.0f32; t_full * d];
    let mut attn_ctx = vec![0.0f32; t_full * d];
    let mut attn_out = vec![0.0f32; t_full * d];

    let mut pw1_buf = vec![0.0f32; t_full * (2 * d)];
    let mut glu_buf = vec![0.0f32; t_full * d];
    let mut dw_buf = vec![0.0f32; t_full * d];
    let mut conv_out = vec![0.0f32; t_full * d];

    for b in &model.enc_blocks {
        let p = format!("enc.blocks.{}", b.idx);

        // ---- 1. x += 0.5 * FFN1(RMSNorm(x)) ----
        for t in 0..t_full {
            rms_norm_row(
                &x[t * d..(t + 1) * d],
                &b.norm_ff1,
                eps,
                &mut norm_buf[t * d..(t + 1) * d],
            );
        }
        matmul_pair_quant(
            pool,
            model.qmat(&format!("{p}.ff1.gate_proj.weight")),
            Some(&b.ff1_gate_b),
            &mut gate_buf,
            model.qmat(&format!("{p}.ff1.up_proj.weight")),
            Some(&b.ff1_up_b),
            &mut up_buf,
            &norm_buf,
            t_full,
        );
        for i in 0..t_full * d_ff {
            gate_buf[i] = silu(gate_buf[i]) * up_buf[i];
        }
        matmul_quant(
            pool,
            model.qmat(&format!("{p}.ff1.down_proj.weight")),
            &gate_buf,
            Some(&b.ff1_down_b),
            &mut ff_out,
            t_full,
        );
        axpy_f32(&mut x, ffn_scale, &ff_out);

        // ---- 2. x += SelfAttn(RMSNorm(x)) ----
        for t in 0..t_full {
            rms_norm_row(
                &x[t * d..(t + 1) * d],
                &b.norm_attn,
                eps,
                &mut norm_buf[t * d..(t + 1) * d],
            );
        }
        {
            let xq = quantize_activations_q8_0(pool, &norm_buf, t_full, d);
            let nb = d / 32;
            matmul_mxfp4_q8_0(
                pool,
                model.qmat(&format!("{p}.attn.linear_q.weight")),
                &xq,
                nb,
                None,
                &mut q_buf,
                t_full,
            );
            matmul_mxfp4_q8_0(
                pool,
                model.qmat(&format!("{p}.attn.linear_k.weight")),
                &xq,
                nb,
                None,
                &mut k_buf,
                t_full,
            );
            matmul_mxfp4_q8_0(
                pool,
                model.qmat(&format!("{p}.attn.linear_v.weight")),
                &xq,
                nb,
                None,
                &mut v_buf,
                t_full,
            );
        }
        // Per-head QK-norm + NeoX RoPE
        for t in 0..t_full {
            let cos_t = &rope_cos[t * hd..(t + 1) * hd];
            let sin_t = &rope_sin[t * hd..(t + 1) * hd];
            for h in 0..nh {
                let off = t * d + h * hd;
                rms_norm_inplace(&mut q_buf[off..off + hd], &b.attn_q_norm, eps);
                apply_rope_neox_inplace(&mut q_buf[off..off + hd], cos_t, sin_t);
                rms_norm_inplace(&mut k_buf[off..off + hd], &b.attn_k_norm, eps);
                apply_rope_neox_inplace(&mut k_buf[off..off + hd], cos_t, sin_t);
            }
        }
        // Bidirectional multi-head attention (parallel over heads)
        {
            let attn_ptr = attn_ctx.as_mut_ptr() as usize;
            let q_ref = &q_buf;
            let k_ref = &k_buf;
            let v_ref = &v_buf;
            pool.parallel_for_chunks(nh, 1, |hs, he| {
                let mut scores = vec![0.0f32; t_full];
                for h in hs..he {
                    let h_off = h * hd;
                    for tq in 0..t_full {
                        let qv = &q_ref[tq * d + h_off..tq * d + h_off + hd];
                        for tk in 0..t_valid {
                            let kv = &k_ref[tk * d + h_off..tk * d + h_off + hd];
                            scores[tk] = dot_f32(qv, kv) * kq_scale;
                        }
                        for tk in t_valid..t_full {
                            scores[tk] = f32::NEG_INFINITY;
                        }
                        softmax_inplace(&mut scores[..t_full]);
                        let dst = unsafe {
                            std::slice::from_raw_parts_mut(
                                (attn_ptr as *mut f32).add(tq * d + h_off),
                                hd,
                            )
                        };
                        dst.fill(0.0);
                        for tk in 0..t_valid {
                            let w = scores[tk];
                            let vv = &v_ref[tk * d + h_off..tk * d + h_off + hd];
                            axpy_f32(dst, w, vv);
                        }
                    }
                }
            });
        }
        matmul_quant(
            pool,
            model.qmat(&format!("{p}.attn.linear_out.weight")),
            &attn_ctx,
            Some(&b.attn_out_b),
            &mut attn_out,
            t_full,
        );
        axpy_f32(&mut x, 1.0, &attn_out);

        // ---- 3. x += ConvModule(RMSNorm(x)) ----
        for t in 0..t_full {
            rms_norm_row(
                &x[t * d..(t + 1) * d],
                &b.norm_conv,
                eps,
                &mut norm_buf[t * d..(t + 1) * d],
            );
        }
        matmul_quant(
            pool,
            model.qmat(&format!("{p}.conv.pointwise1.weight")),
            &norm_buf,
            Some(&b.conv_pw1_b),
            &mut pw1_buf,
            t_full,
        );
        // GLU + conv_mask on invalid trailing frames
        for t in 0..t_full {
            if t >= t_valid {
                glu_buf[t * d..(t + 1) * d].fill(0.0);
            } else {
                let src = &pw1_buf[t * (2 * d)..(t + 1) * (2 * d)];
                let dst = &mut glu_buf[t * d..(t + 1) * d];
                for c in 0..d {
                    dst[c] = src[c] * sigmoid(src[d + c]);
                }
            }
        }
        // Depthwise Conv1D (k=9, pad=4) + bias + folded BatchNorm + SiLU
        {
            let dw_ptr = dw_buf.as_mut_ptr() as usize;
            let glu_ref = &glu_buf;
            pool.parallel_for_chunks(t_full, 8, |ts, te| {
                for t in ts..te {
                    let dst = unsafe {
                        std::slice::from_raw_parts_mut((dw_ptr as *mut f32).add(t * d), d)
                    };
                    for c in 0..d {
                        let w_c = &b.conv_dw_w[c * conv_k..(c + 1) * conv_k];
                        let mut acc = b.conv_dw_b[c];
                        for j in 0..conv_k {
                            let ti = t as isize + j as isize - conv_pad as isize;
                            if ti >= 0 && (ti as usize) < t_full {
                                acc += glu_ref[(ti as usize) * d + c] * w_c[j];
                            }
                        }
                        let bn = acc * b.conv_bn_alpha[c] + b.conv_bn_beta[c];
                        dst[c] = silu(bn);
                    }
                }
            });
        }
        matmul_quant(
            pool,
            model.qmat(&format!("{p}.conv.pointwise2.weight")),
            &dw_buf,
            Some(&b.conv_pw2_b),
            &mut conv_out,
            t_full,
        );
        axpy_f32(&mut x, 1.0, &conv_out);

        // ---- 4. x += 0.5 * FFN2(RMSNorm(x)) ----
        for t in 0..t_full {
            rms_norm_row(
                &x[t * d..(t + 1) * d],
                &b.norm_ff2,
                eps,
                &mut norm_buf[t * d..(t + 1) * d],
            );
        }
        matmul_pair_quant(
            pool,
            model.qmat(&format!("{p}.ff2.gate_proj.weight")),
            Some(&b.ff2_gate_b),
            &mut gate_buf,
            model.qmat(&format!("{p}.ff2.up_proj.weight")),
            Some(&b.ff2_up_b),
            &mut up_buf,
            &norm_buf,
            t_full,
        );
        for i in 0..t_full * d_ff {
            gate_buf[i] = silu(gate_buf[i]) * up_buf[i];
        }
        matmul_quant(
            pool,
            model.qmat(&format!("{p}.ff2.down_proj.weight")),
            &gate_buf,
            Some(&b.ff2_down_b),
            &mut ff_out,
            t_full,
        );
        axpy_f32(&mut x, ffn_scale, &ff_out);
    }

    // Final RMSNorm + enc_dec_proj (only need first t_valid frames for decoder)
    let mut fin = vec![0.0f32; t_valid * d];
    for t in 0..t_valid {
        rms_norm_row(
            &x[t * d..(t + 1) * d],
            &model.enc_final_norm,
            eps,
            &mut fin[t * d..(t + 1) * d],
        );
    }
    let d_dec = hp.dec_d_model; // 1024
    let mut enc_dec = vec![0.0f32; t_valid * d_dec];
    matmul_quant(
        pool,
        model.qmat("enc_dec_proj.weight"),
        &fin,
        None,
        &mut enc_dec,
        t_valid,
    );

    (enc_dec, t_valid)
}
