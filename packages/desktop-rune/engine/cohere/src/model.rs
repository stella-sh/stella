use crate::gguf::{GgmlType, GgufFile};
use crate::mel::MelFrontend;
use crate::quants::QuantMatrix;
use crate::tokenizer::Tokenizer;

pub struct HParams {
    pub enc_n_layers: usize,
    pub enc_d_model: usize,
    pub enc_n_heads: usize,
    pub enc_head_dim: usize,
    pub enc_d_ff: usize,
    pub enc_ffn_scale: f32,
    pub enc_rms_eps: f32,
    pub enc_rope_theta: f32,
    pub enc_conv_kernel: usize,
    pub enc_conv_bn_eps: f64,
    pub sub_channels: usize,
    pub sub_kernel: usize,
    pub sub_stride: usize,
    pub num_mels: usize,

    pub dec_n_layers: usize,
    pub dec_d_model: usize,
    pub dec_n_heads: usize,
    pub dec_n_kv_heads: usize,
    pub dec_head_dim: usize,
    pub dec_d_ff: usize,
    pub dec_rms_eps: f32,
    pub dec_rope_theta: f32,
    pub vocab_size: usize,
    pub max_length: usize,

    pub prompt_prefix_ids: Vec<i32>,
    pub prompt_languages: Vec<String>,
    pub prompt_language_ids: Vec<i32>,
    pub prompt_auto_language_id: i32,
    pub prompt_styles: Vec<String>,
    pub prompt_style_ids: Vec<i32>,
    pub prompt_default_style: String,
}

impl HParams {
    pub fn from_gguf(gguf: &GgufFile) -> Result<Self, String> {
        let u = |k: &str, def: usize| -> usize {
            gguf.kv
                .get(k)
                .and_then(|v| v.as_u32())
                .map(|x| x as usize)
                .unwrap_or(def)
        };
        let f =
            |k: &str, def: f32| -> f32 { gguf.kv.get(k).and_then(|v| v.as_f32()).unwrap_or(def) };
        let f64v =
            |k: &str, def: f64| -> f64 { gguf.kv.get(k).and_then(|v| v.as_f64()).unwrap_or(def) };
        let i32_arr = |k: &str| -> Vec<i32> {
            gguf.kv
                .get(k)
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_u32().map(|n| n as i32))
                        .collect()
                })
                .unwrap_or_default()
        };
        let str_arr = |k: &str| -> Vec<String> {
            gguf.kv
                .get(k)
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default()
        };

        Ok(Self {
            enc_n_layers: u("stt.cohere_v2.encoder.n_layers", 24),
            enc_d_model: u("stt.cohere_v2.encoder.d_model", 768),
            enc_n_heads: u("stt.cohere_v2.encoder.n_heads", 8),
            enc_head_dim: u("stt.cohere_v2.encoder.head_dim", 96),
            enc_d_ff: u("stt.cohere_v2.encoder.d_ff", 2304),
            enc_ffn_scale: f("stt.cohere_v2.encoder.ffn_residual_scale", 0.5),
            enc_rms_eps: f("stt.cohere_v2.encoder.rms_norm_eps", 2.44140625e-10),
            enc_rope_theta: f("stt.cohere_v2.encoder.rope_theta", 10000.0),
            enc_conv_kernel: u("stt.cohere_v2.encoder.conv_kernel", 9),
            enc_conv_bn_eps: f64v("stt.cohere_v2.encoder.conv_bn_eps_f64", 1e-5),
            sub_channels: u("stt.cohere_v2.encoder.subsampling_channels", 256),
            sub_kernel: u("stt.cohere_v2.encoder.subsampling_kernel", 3),
            sub_stride: u("stt.cohere_v2.encoder.subsampling_stride", 2),
            num_mels: u("stt.cohere_v2.encoder.num_mel_bins", 128),

            dec_n_layers: u("stt.cohere_v2.decoder.n_layers", 4),
            dec_d_model: u("stt.cohere_v2.decoder.d_model", 1024),
            dec_n_heads: u("stt.cohere_v2.decoder.n_heads", 8),
            dec_n_kv_heads: u("stt.cohere_v2.decoder.n_kv_heads", 4),
            dec_head_dim: u("stt.cohere_v2.decoder.head_dim", 128),
            dec_d_ff: u("stt.cohere_v2.decoder.d_ff", 3072),
            dec_rms_eps: f("stt.cohere_v2.decoder.rms_norm_eps", 2.44140625e-10),
            dec_rope_theta: f("stt.cohere_v2.decoder.rope_theta", 10000.0),
            vocab_size: u("stt.cohere_v2.decoder.vocab_size", 16384),
            max_length: u("stt.cohere_v2.generation.max_length", 512),

            prompt_prefix_ids: i32_arr("stt.cohere_v2.prompt.prefix_token_ids"),
            prompt_languages: str_arr("stt.cohere_v2.prompt.languages"),
            prompt_language_ids: i32_arr("stt.cohere_v2.prompt.language_token_ids"),
            prompt_auto_language_id: u("stt.cohere_v2.prompt.auto_language_token_id", 21) as i32,
            prompt_styles: str_arr("stt.cohere_v2.prompt.transcript_styles"),
            prompt_style_ids: i32_arr("stt.cohere_v2.prompt.transcript_style_token_ids"),
            prompt_default_style: gguf
                .kv
                .get("stt.cohere_v2.prompt.default_transcript_style")
                .and_then(|v| v.as_str())
                .unwrap_or("verbatim")
                .to_string(),
        })
    }

    pub fn build_prompt(
        &self,
        language: Option<&str>,
        style: Option<&str>,
    ) -> Result<Vec<i32>, String> {
        let mut p = self.prompt_prefix_ids.clone();
        let st = style.unwrap_or(&self.prompt_default_style);
        let style_id = self
            .prompt_styles
            .iter()
            .position(|s| s == st)
            .map(|i| self.prompt_style_ids[i])
            .ok_or_else(|| format!("Unknown transcript style: {st}"))?;
        p.push(style_id);

        match language {
            None | Some("") | Some("auto") => p.push(self.prompt_auto_language_id),
            Some(lang) => {
                let lang_id = self
                    .prompt_languages
                    .iter()
                    .position(|l| l == lang)
                    .map(|i| self.prompt_language_ids[i])
                    .ok_or_else(|| format!("Unsupported language: {lang}"))?;
                p.push(lang_id);
            }
        }
        Ok(p)
    }
}

pub struct PreEncodeWeights {
    pub conv0_w: Vec<f32>, // [256, 1, 3, 3]
    pub conv0_b: Vec<f32>, // [256]
    pub dw1_w: Vec<f32>,   // [256, 3, 3]
    pub dw1_b: Vec<f32>,   // [256]
    pub pw1_w: Vec<f32>,   // [256, 256]
    pub pw1_b: Vec<f32>,   // [256]
    pub dw2_w: Vec<f32>,   // [256, 3, 3]
    pub dw2_b: Vec<f32>,   // [256]
    pub pw2_w: Vec<f32>,   // [256, 256]
    pub pw2_b: Vec<f32>,   // [256]
    pub out_b: Vec<f32>,   // [768]
    pub out_w_name: String,
    pub out_w_type: GgmlType,
}

pub struct EncBlockWeights {
    pub idx: usize,
    pub norm_ff1: Vec<f32>,
    pub ff1_gate_b: Vec<f32>,
    pub ff1_up_b: Vec<f32>,
    pub ff1_down_b: Vec<f32>,

    pub norm_attn: Vec<f32>,
    pub attn_out_b: Vec<f32>,
    pub attn_q_norm: Vec<f32>,
    pub attn_k_norm: Vec<f32>,

    pub norm_conv: Vec<f32>,
    pub conv_pw1_b: Vec<f32>,
    pub conv_dw_w: Vec<f32>, // [768, 9]
    pub conv_dw_b: Vec<f32>, // [768]
    pub conv_bn_alpha: Vec<f32>,
    pub conv_bn_beta: Vec<f32>,
    pub conv_pw2_b: Vec<f32>,

    pub norm_ff2: Vec<f32>,
    pub ff2_gate_b: Vec<f32>,
    pub ff2_up_b: Vec<f32>,
    pub ff2_down_b: Vec<f32>,
}

pub struct DecBlockWeights {
    pub idx: usize,
    pub norm_self: Vec<f32>,
    pub self_q_norm: Vec<f32>,
    pub self_k_norm: Vec<f32>,
    pub norm_cross: Vec<f32>,
    pub cross_q_norm: Vec<f32>,
    pub cross_k_norm: Vec<f32>,
    pub norm_ff: Vec<f32>,
}

pub struct CohereModel {
    pub gguf: GgufFile,
    pub hp: HParams,
    pub mel: MelFrontend,
    pub tokenizer: Tokenizer,
    pub pre_encode: PreEncodeWeights,
    pub enc_blocks: Vec<EncBlockWeights>,
    pub enc_final_norm: Vec<f32>,
    pub dec_blocks: Vec<DecBlockWeights>,
    pub dec_final_norm: Vec<f32>,
}

impl CohereModel {
    pub fn load(gguf: GgufFile) -> Result<Self, String> {
        let hp = HParams::from_gguf(&gguf)?;
        let tokenizer = Tokenizer::from_gguf(&gguf)?;

        let n_fft = gguf
            .kv
            .get("stt.frontend.n_fft")
            .and_then(|v| v.as_u32())
            .unwrap_or(512) as usize;
        let win_len = gguf
            .kv
            .get("stt.frontend.win_length")
            .and_then(|v| v.as_u32())
            .unwrap_or(400) as usize;
        let hop_len = gguf
            .kv
            .get("stt.frontend.hop_length")
            .and_then(|v| v.as_u32())
            .unwrap_or(160) as usize;
        let pre_emph = gguf
            .kv
            .get("stt.frontend.pre_emphasis")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.97);

        let filterbank = gguf.tensor_f32("frontend.mel_filterbank")?;
        let window_f32 = gguf.tensor_f32("frontend.window")?;
        let mel = MelFrontend::new(
            hp.num_mels,
            n_fft,
            win_len,
            hop_len,
            pre_emph,
            filterbank,
            &window_f32,
        );

        let out_info = gguf.tensor_info("enc.pre_encode.out.weight")?;
        let pre_encode = PreEncodeWeights {
            conv0_w: gguf.tensor_f32("enc.pre_encode.conv.0.weight")?,
            conv0_b: gguf.tensor_f32("enc.pre_encode.conv.0.bias")?,
            dw1_w: gguf.tensor_f32("enc.pre_encode.conv.2.weight")?,
            dw1_b: gguf.tensor_f32("enc.pre_encode.conv.2.bias")?,
            pw1_w: gguf.tensor_f32("enc.pre_encode.conv.3.weight")?,
            pw1_b: gguf.tensor_f32("enc.pre_encode.conv.3.bias")?,
            dw2_w: gguf.tensor_f32("enc.pre_encode.conv.5.weight")?,
            dw2_b: gguf.tensor_f32("enc.pre_encode.conv.5.bias")?,
            pw2_w: gguf.tensor_f32("enc.pre_encode.conv.6.weight")?,
            pw2_b: gguf.tensor_f32("enc.pre_encode.conv.6.bias")?,
            out_b: gguf.tensor_f32("enc.pre_encode.out.bias")?,
            out_w_name: "enc.pre_encode.out.weight".to_string(),
            out_w_type: out_info.ttype,
        };

        let mut enc_blocks = Vec::with_capacity(hp.enc_n_layers);
        for i in 0..hp.enc_n_layers {
            let p = format!("enc.blocks.{i}");
            let bn_w = gguf.tensor_f32(&format!("{p}.conv.bn.weight"))?;
            let bn_b = gguf.tensor_f32(&format!("{p}.conv.bn.bias"))?;
            let bn_mean = gguf.tensor_f32(&format!("{p}.conv.bn.running_mean"))?;
            let bn_var = gguf.tensor_f32(&format!("{p}.conv.bn.running_var"))?;
            let mut alpha = vec![0.0f32; bn_w.len()];
            let mut beta = vec![0.0f32; bn_w.len()];
            for c in 0..bn_w.len() {
                let a = (bn_w[c] as f64) / ((bn_var[c] as f64) + hp.enc_conv_bn_eps).sqrt();
                let b = (bn_b[c] as f64) - (bn_mean[c] as f64) * a;
                alpha[c] = a as f32;
                beta[c] = b as f32;
            }
            enc_blocks.push(EncBlockWeights {
                idx: i,
                norm_ff1: gguf.tensor_f32(&format!("{p}.norm_ff1.weight"))?,
                ff1_gate_b: gguf.tensor_f32(&format!("{p}.ff1.gate_proj.bias"))?,
                ff1_up_b: gguf.tensor_f32(&format!("{p}.ff1.up_proj.bias"))?,
                ff1_down_b: gguf.tensor_f32(&format!("{p}.ff1.down_proj.bias"))?,
                norm_attn: gguf.tensor_f32(&format!("{p}.norm_attn.weight"))?,
                attn_out_b: gguf.tensor_f32(&format!("{p}.attn.linear_out.bias"))?,
                attn_q_norm: gguf.tensor_f32(&format!("{p}.attn.q_norm.weight"))?,
                attn_k_norm: gguf.tensor_f32(&format!("{p}.attn.k_norm.weight"))?,
                norm_conv: gguf.tensor_f32(&format!("{p}.norm_conv.weight"))?,
                conv_pw1_b: gguf.tensor_f32(&format!("{p}.conv.pointwise1.bias"))?,
                conv_dw_w: gguf.tensor_f32(&format!("{p}.conv.depthwise.weight"))?,
                conv_dw_b: gguf.tensor_f32(&format!("{p}.conv.depthwise.bias"))?,
                conv_bn_alpha: alpha,
                conv_bn_beta: beta,
                conv_pw2_b: gguf.tensor_f32(&format!("{p}.conv.pointwise2.bias"))?,
                norm_ff2: gguf.tensor_f32(&format!("{p}.norm_ff2.weight"))?,
                ff2_gate_b: gguf.tensor_f32(&format!("{p}.ff2.gate_proj.bias"))?,
                ff2_up_b: gguf.tensor_f32(&format!("{p}.ff2.up_proj.bias"))?,
                ff2_down_b: gguf.tensor_f32(&format!("{p}.ff2.down_proj.bias"))?,
            });
        }

        let enc_final_norm = gguf.tensor_f32("enc.final_norm.weight")?;

        let mut dec_blocks = Vec::with_capacity(hp.dec_n_layers);
        for i in 0..hp.dec_n_layers {
            let p = format!("dec.blocks.{i}");
            dec_blocks.push(DecBlockWeights {
                idx: i,
                norm_self: gguf.tensor_f32(&format!("{p}.norm_self.weight"))?,
                self_q_norm: gguf.tensor_f32(&format!("{p}.self_attn.q_norm.weight"))?,
                self_k_norm: gguf.tensor_f32(&format!("{p}.self_attn.k_norm.weight"))?,
                norm_cross: gguf.tensor_f32(&format!("{p}.norm_cross.weight"))?,
                cross_q_norm: gguf.tensor_f32(&format!("{p}.cross_attn.q_norm.weight"))?,
                cross_k_norm: gguf.tensor_f32(&format!("{p}.cross_attn.k_norm.weight"))?,
                norm_ff: gguf.tensor_f32(&format!("{p}.norm_ff.weight"))?,
            });
        }

        let dec_final_norm = gguf.tensor_f32("dec.final_norm.weight")?;

        Ok(Self {
            gguf,
            hp,
            mel,
            tokenizer,
            pre_encode,
            enc_blocks,
            enc_final_norm,
            dec_blocks,
            dec_final_norm,
        })
    }

    #[inline]
    pub fn qmat(&self, name: &str) -> QuantMatrix<'_> {
        let info = self.gguf.tensor_info(name).expect(name);
        let bytes = self.gguf.tensor_bytes(name).expect(name);
        QuantMatrix::new(bytes, info.ttype, info.dims[0], info.dims[1])
    }
}
