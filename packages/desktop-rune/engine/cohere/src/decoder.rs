use crate::model::CohereModel;
use crate::ops::{
    apply_rope_neox_inplace, axpy_f32, dot_f32, rms_norm_inplace, rms_norm_row, rope_tables, silu,
    softmax_inplace,
};
use crate::pool::ThreadPool;
use crate::quants::{
    dequantize_row_q6_k, matmul_pair_quant, matmul_q6_k_q8_k, matmul_quant,
    quantize_activations_q8_k,
};

pub struct CrossKvCache {
    pub t_enc: usize,
    pub k: Vec<Vec<f32>>, // [n_layers][t_enc * d_dec]
    pub v: Vec<Vec<f32>>, // [n_layers][t_enc * d_dec]
}

pub fn precompute_cross_kv(
    pool: &ThreadPool,
    model: &CohereModel,
    enc_dec: &[f32],
    t_enc: usize,
) -> CrossKvCache {
    let hp = &model.hp;
    let d = hp.dec_d_model; // 1024
    let nh = hp.dec_n_heads; // 8
    let hd = hp.dec_head_dim; // 128
    let eps = hp.dec_rms_eps;

    let xq = quantize_activations_q8_k(pool, enc_dec, t_enc, d);
    let nb = d / 256;

    let mut ks = Vec::with_capacity(hp.dec_n_layers);
    let mut vs = Vec::with_capacity(hp.dec_n_layers);

    for b in &model.dec_blocks {
        let p = format!("dec.blocks.{}", b.idx);
        let mut k = vec![0.0f32; t_enc * d];
        let mut v = vec![0.0f32; t_enc * d];
        matmul_q6_k_q8_k(
            pool,
            model.qmat(&format!("{p}.cross_attn.k.weight")),
            &xq,
            nb,
            None,
            &mut k,
            t_enc,
        );
        matmul_q6_k_q8_k(
            pool,
            model.qmat(&format!("{p}.cross_attn.v.weight")),
            &xq,
            nb,
            None,
            &mut v,
            t_enc,
        );
        // Apply per-head cross_k_norm (no RoPE)
        for t in 0..t_enc {
            for h in 0..nh {
                let off = t * d + h * hd;
                rms_norm_inplace(&mut k[off..off + hd], &b.cross_k_norm, eps);
            }
        }
        ks.push(k);
        vs.push(v);
    }

    CrossKvCache {
        t_enc,
        k: ks,
        v: vs,
    }
}

/// Runs prompt prefill + greedy autoregressive decoding.
/// Returns generated token IDs (excluding prompt tokens and EOS).
pub fn run_decoder(
    pool: &ThreadPool,
    model: &CohereModel,
    cross_kv: &CrossKvCache,
    prompt: &[i32],
) -> Vec<i32> {
    let hp = &model.hp;
    let n_layers = hp.dec_n_layers;
    let d = hp.dec_d_model; // 1024
    let nh = hp.dec_n_heads; // 8
    let n_kv = hp.dec_n_kv_heads; // 4
    let gqa_ratio = nh / n_kv; // 2
    let hd = hp.dec_head_dim; // 128
    let kv_dim = n_kv * hd; // 512
    let d_ff = hp.dec_d_ff; // 3072
    let eps = hp.dec_rms_eps;
    let kq_scale = (hd as f32).powf(-0.5);
    let max_len = hp.max_length;
    let vocab = hp.vocab_size;
    let eos = model.tokenizer.eos_token_id;

    let embed_mat = model.qmat("dec.embed.token.weight");
    let (rope_cos, rope_sin) = rope_tables(hp.dec_rope_theta, hd, 0, max_len);

    // Self-attention KV cache: [n_layers][max_len * kv_dim]
    let mut self_k: Vec<Vec<f32>> = (0..n_layers)
        .map(|_| vec![0.0f32; max_len * kv_dim])
        .collect();
    let mut self_v: Vec<Vec<f32>> = (0..n_layers)
        .map(|_| vec![0.0f32; max_len * kv_dim])
        .collect();

    let mut generated = Vec::new();
    let mut n_past = 0usize;
    let mut cur_tokens: Vec<i32> = prompt.to_vec();

    // Scratch buffers
    let mut logits = vec![0.0f32; vocab];
    let mut scores_self = vec![0.0f32; max_len];
    let mut scores_cross = vec![0.0f32; cross_kv.t_enc];

    loop {
        let n_tok = cur_tokens.len();
        if n_past + n_tok > max_len {
            break;
        }

        // 1. Token embeddings [n_tok, d]
        let mut x = vec![0.0f32; n_tok * d];
        for (i, &tok) in cur_tokens.iter().enumerate() {
            let row = embed_mat.row(tok as usize);
            dequantize_row_q6_k(row, &mut x[i * d..(i + 1) * d]);
        }

        let mut h = vec![0.0f32; n_tok * d];
        let mut q_buf = vec![0.0f32; n_tok * d];
        let mut k_buf = vec![0.0f32; n_tok * kv_dim];
        let mut v_buf = vec![0.0f32; n_tok * kv_dim];
        let mut attn_ctx = vec![0.0f32; n_tok * d];
        let mut proj_out = vec![0.0f32; n_tok * d];
        let mut gate_buf = vec![0.0f32; n_tok * d_ff];
        let mut up_buf = vec![0.0f32; n_tok * d_ff];

        for (l, b) in model.dec_blocks.iter().enumerate() {
            let p = format!("dec.blocks.{l}");

            // ---- Self-Attention (GQA) ----
            for i in 0..n_tok {
                rms_norm_row(
                    &x[i * d..(i + 1) * d],
                    &b.norm_self,
                    eps,
                    &mut h[i * d..(i + 1) * d],
                );
            }
            {
                let xq = quantize_activations_q8_k(pool, &h, n_tok, d);
                let nb = d / 256;
                matmul_q6_k_q8_k(
                    pool,
                    model.qmat(&format!("{p}.self_attn.q.weight")),
                    &xq,
                    nb,
                    None,
                    &mut q_buf,
                    n_tok,
                );
                matmul_q6_k_q8_k(
                    pool,
                    model.qmat(&format!("{p}.self_attn.k.weight")),
                    &xq,
                    nb,
                    None,
                    &mut k_buf,
                    n_tok,
                );
                matmul_q6_k_q8_k(
                    pool,
                    model.qmat(&format!("{p}.self_attn.v.weight")),
                    &xq,
                    nb,
                    None,
                    &mut v_buf,
                    n_tok,
                );
            }
            for i in 0..n_tok {
                let pos = n_past + i;
                let cos_t = &rope_cos[pos * hd..(pos + 1) * hd];
                let sin_t = &rope_sin[pos * hd..(pos + 1) * hd];
                for head in 0..nh {
                    let off = i * d + head * hd;
                    rms_norm_inplace(&mut q_buf[off..off + hd], &b.self_q_norm, eps);
                    apply_rope_neox_inplace(&mut q_buf[off..off + hd], cos_t, sin_t);
                }
                for head in 0..n_kv {
                    let off = i * kv_dim + head * hd;
                    rms_norm_inplace(&mut k_buf[off..off + hd], &b.self_k_norm, eps);
                    apply_rope_neox_inplace(&mut k_buf[off..off + hd], cos_t, sin_t);
                }
                // Append to KV cache
                self_k[l][pos * kv_dim..(pos + 1) * kv_dim]
                    .copy_from_slice(&k_buf[i * kv_dim..(i + 1) * kv_dim]);
                self_v[l][pos * kv_dim..(pos + 1) * kv_dim]
                    .copy_from_slice(&v_buf[i * kv_dim..(i + 1) * kv_dim]);
            }
            // Causal GQA attention
            attn_ctx.fill(0.0);
            for i in 0..n_tok {
                let kv_len = n_past + i + 1;
                for head in 0..nh {
                    let kvh = head / gqa_ratio;
                    let qv = &q_buf[i * d + head * hd..i * d + (head + 1) * hd];
                    for tk in 0..kv_len {
                        let kv = &self_k[l][tk * kv_dim + kvh * hd..tk * kv_dim + (kvh + 1) * hd];
                        scores_self[tk] = dot_f32(qv, kv) * kq_scale;
                    }
                    softmax_inplace(&mut scores_self[..kv_len]);
                    let dst = &mut attn_ctx[i * d + head * hd..i * d + (head + 1) * hd];
                    for tk in 0..kv_len {
                        let w = scores_self[tk];
                        let vv = &self_v[l][tk * kv_dim + kvh * hd..tk * kv_dim + (kvh + 1) * hd];
                        axpy_f32(dst, w, vv);
                    }
                }
            }
            matmul_quant(
                pool,
                model.qmat(&format!("{p}.self_attn.out.weight")),
                &attn_ctx,
                None,
                &mut proj_out,
                n_tok,
            );
            axpy_f32(&mut x, 1.0, &proj_out);

            // ---- Cross-Attention ----
            for i in 0..n_tok {
                rms_norm_row(
                    &x[i * d..(i + 1) * d],
                    &b.norm_cross,
                    eps,
                    &mut h[i * d..(i + 1) * d],
                );
            }
            matmul_quant(
                pool,
                model.qmat(&format!("{p}.cross_attn.q.weight")),
                &h,
                None,
                &mut q_buf,
                n_tok,
            );
            for i in 0..n_tok {
                for head in 0..nh {
                    let off = i * d + head * hd;
                    rms_norm_inplace(&mut q_buf[off..off + hd], &b.cross_q_norm, eps);
                }
            }
            attn_ctx.fill(0.0);
            let t_enc = cross_kv.t_enc;
            let ck = &cross_kv.k[l];
            let cv = &cross_kv.v[l];
            for i in 0..n_tok {
                for head in 0..nh {
                    let h_off = head * hd;
                    let qv = &q_buf[i * d + h_off..i * d + h_off + hd];
                    for tk in 0..t_enc {
                        let kv = &ck[tk * d + h_off..tk * d + h_off + hd];
                        scores_cross[tk] = dot_f32(qv, kv) * kq_scale;
                    }
                    softmax_inplace(&mut scores_cross[..t_enc]);
                    let dst = &mut attn_ctx[i * d + h_off..i * d + h_off + hd];
                    for tk in 0..t_enc {
                        let w = scores_cross[tk];
                        let vv = &cv[tk * d + h_off..tk * d + h_off + hd];
                        axpy_f32(dst, w, vv);
                    }
                }
            }
            matmul_quant(
                pool,
                model.qmat(&format!("{p}.cross_attn.out.weight")),
                &attn_ctx,
                None,
                &mut proj_out,
                n_tok,
            );
            axpy_f32(&mut x, 1.0, &proj_out);

            // ---- SwiGLU FFN ----
            for i in 0..n_tok {
                rms_norm_row(
                    &x[i * d..(i + 1) * d],
                    &b.norm_ff,
                    eps,
                    &mut h[i * d..(i + 1) * d],
                );
            }
            matmul_pair_quant(
                pool,
                model.qmat(&format!("{p}.ffn.gate_proj.weight")),
                None,
                &mut gate_buf,
                model.qmat(&format!("{p}.ffn.up_proj.weight")),
                None,
                &mut up_buf,
                &h,
                n_tok,
            );
            for i in 0..n_tok * d_ff {
                gate_buf[i] = silu(gate_buf[i]) * up_buf[i];
            }
            matmul_quant(
                pool,
                model.qmat(&format!("{p}.ffn.down_proj.weight")),
                &gate_buf,
                None,
                &mut proj_out,
                n_tok,
            );
            axpy_f32(&mut x, 1.0, &proj_out);
        }

        n_past += n_tok;

        // Only compute logits for the last token in the step
        let last_x = &x[(n_tok - 1) * d..n_tok * d];
        let mut last_norm = vec![0.0f32; d];
        rms_norm_row(last_x, &model.dec_final_norm, eps, &mut last_norm);
        matmul_quant(pool, embed_mat, &last_norm, None, &mut logits, 1);

        // Greedy argmax
        let mut best_id = 0i32;
        let mut best_val = f32::NEG_INFINITY;
        for (idx, &val) in logits.iter().enumerate() {
            if val > best_val {
                best_val = val;
                best_id = idx as i32;
            }
        }

        if best_id == eos || n_past >= max_len {
            break;
        }
        generated.push(best_id);
        cur_tokens.clear();
        cur_tokens.push(best_id);
    }

    generated
}
