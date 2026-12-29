pub mod decoder;
pub mod encoder;
pub mod gguf;
pub mod mel;
pub mod model;
pub mod ops;
pub mod pool;
pub mod quants;
pub mod stream;
pub mod tokenizer;

use std::path::Path;
use std::time::Instant;

use crate::decoder::{precompute_cross_kv, run_decoder};
use crate::encoder::run_encoder;
use crate::gguf::GgufFile;
use crate::model::CohereModel;
use crate::pool::{ThreadPool, default_thread_count};

pub struct TranscribeOptions<'a> {
    pub language: Option<&'a str>,
    pub style: Option<&'a str>,
}

impl Default for TranscribeOptions<'_> {
    fn default() -> Self {
        Self {
            language: Some("en"),
            style: Some("verbatim"),
        }
    }
}

pub struct TranscribeResult {
    pub text: String,
    pub tokens: Vec<i32>,
    pub audio_secs: f64,
    pub mel_ms: f64,
    pub encode_ms: f64,
    pub cross_kv_ms: f64,
    pub decode_ms: f64,
    pub total_ms: f64,
    pub rtf: f64,
}

pub struct CohereEngine {
    pub model: CohereModel,
    pub pool: ThreadPool,
    pub load_ms: f64,
}

impl CohereEngine {
    pub fn load<P: AsRef<Path>>(
        gguf_path: P,
        n_threads: Option<usize>,
        use_mmap: bool,
    ) -> Result<Self, String> {
        let t0 = Instant::now();
        let gguf = GgufFile::open(gguf_path, use_mmap)?;
        let model = CohereModel::load(gguf)?;
        let threads = n_threads.unwrap_or_else(default_thread_count);
        let pool = ThreadPool::new(threads);
        let load_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(Self {
            model,
            pool,
            load_ms,
        })
    }

    pub fn transcribe(
        &self,
        pcm_16k: &[f32],
        opts: &TranscribeOptions<'_>,
    ) -> Result<TranscribeResult, String> {
        let audio_secs = pcm_16k.len() as f64 / 16000.0;
        let prompt = self.model.hp.build_prompt(opts.language, opts.style)?;

        let t_all = Instant::now();

        let t0 = Instant::now();
        let (mel, t_mel) = self.model.mel.compute(&self.pool, pcm_16k);
        let t_mel_valid = pcm_16k.len() / self.model.mel.hop_length;
        let mel_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let t1 = Instant::now();
        let (enc_dec, t_valid) = run_encoder(&self.pool, &self.model, &mel, t_mel, t_mel_valid);
        let encode_ms = t1.elapsed().as_secs_f64() * 1000.0;

        let t2 = Instant::now();
        let cross_kv = precompute_cross_kv(&self.pool, &self.model, &enc_dec, t_valid);
        let cross_kv_ms = t2.elapsed().as_secs_f64() * 1000.0;

        let t3 = Instant::now();
        let tokens = run_decoder(&self.pool, &self.model, &cross_kv, &prompt);
        let decode_ms = t3.elapsed().as_secs_f64() * 1000.0;

        let text = self.model.tokenizer.decode(&tokens);
        let total_ms = t_all.elapsed().as_secs_f64() * 1000.0;
        let rtf = if audio_secs > 0.0 {
            (total_ms / 1000.0) / audio_secs
        } else {
            0.0
        };

        Ok(TranscribeResult {
            text,
            tokens,
            audio_secs,
            mel_ms,
            encode_ms,
            cross_kv_ms,
            decode_ms,
            total_ms,
            rtf,
        })
    }
}
