//! `stella-phonon` — Custom from-scratch CPU inference engine for Phonon-2.5 (Parakeet TDT 0.6B v3 five-value).
//!
//! Zero C/C++ dependencies, zero Python, zero ONNX Runtime, zero PyTorch.
//! Compiles cleanly on Linux (x86_64, aarch64) and Windows (x86_64, aarch64).

pub mod fp16;
pub mod infer;
pub mod kernels;
pub mod layer_io;
pub mod mel;
pub mod model;
pub mod pool;
pub mod simd_ops;
pub mod sm2;
pub mod sphn;
pub mod sphn2;
pub mod stream;

pub use infer::{Transcript, TranscriptWord, Workspace};
pub use kernels::CpuTier;
pub use model::{PhononModel, StorageInfo};
pub use stream::{PhononSession, SessionConfig};

use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex};

/// High-level thread-safe engine wrapper with a pooled reusable `Workspace`.
pub struct PhononEngine {
    model: PhononModel,
    pub(crate) ws: Mutex<Workspace>,
}

fn load_sphn_auto(path: &Path, threads: Option<usize>) -> Result<PhononModel, String> {
    let mut f = std::fs::File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    let mut hdr = [0u8; 8];
    f.read_exact(&mut hdr).map_err(|e| format!("read header: {e}"))?;
    drop(f);
    if &hdr[0..4] != sphn::SPHN_MAGIC {
        return Err("not a valid .sphn file (bad magic)".into());
    }
    let ver = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
    match ver {
        sphn::SPHN_VERSION => sphn::load_sphn_file(path, threads),
        sphn2::SPHN_VERSION_2 => sphn2::load_sphn2_file(path, threads),
        other => Err(format!("unsupported .sphn version {other}")),
    }
}

impl PhononEngine {
    /// Load a Phonon-2.5 model from either:
    /// - a single `.sphn` v2 streaming-layer file (≤100 MB RAM, <0.05 s cold start),
    /// - a single `.sphn` v1 rANS file (resident in RAM), or
    /// - an unpacked Fermion directory containing `model.fermion` + `config.json`.
    pub fn load(path: &Path, threads: Option<usize>) -> Result<Self, String> {
        let model = if path.is_file() {
            load_sphn_auto(path, threads)?
        } else {
            PhononModel::load_fermion_dir(path, threads)?
        };
        Ok(Self {
            model,
            ws: Mutex::new(Workspace::new()),
        })
    }

    /// Load from a single `.sphn` file (v1 or v2, auto-detected).
    pub fn load_sphn(path: &Path, threads: Option<usize>) -> Result<Self, String> {
        let model = load_sphn_auto(path, threads)?;
        Ok(Self {
            model,
            ws: Mutex::new(Workspace::new()),
        })
    }

    /// Load a Phonon-2.5 model from an unpacked Fermion directory (`model.fermion` + `config.json`).
    pub fn load_fermion_dir(dir: &Path, threads: Option<usize>) -> Result<Self, String> {
        let model = PhononModel::load_fermion_dir(dir, threads)?;
        Ok(Self {
            model,
            ws: Mutex::new(Workspace::new()),
        })
    }

    pub fn tier(&self) -> CpuTier {
        self.model.tier
    }

    pub fn num_threads(&self) -> usize {
        self.model.pool.num_threads()
    }

    pub fn storage_info(&self) -> StorageInfo {
        self.model.storage
    }

    /// Transcribe 16 kHz mono f32 PCM samples (`[-1.0, 1.0]`).
    pub fn transcribe_f32(&self, samples_16k: &[f32]) -> Transcript {
        let mut ws = self.ws.lock().unwrap();
        self.model.transcribe_f32(samples_16k, &mut ws)
    }

    /// Transcribe 16 kHz mono signed 16-bit PCM samples.
    pub fn transcribe_i16(&self, samples_16k: &[i16]) -> Transcript {
        let f32s: Vec<f32> = samples_16k.iter().map(|&s| (s as f32) * (1.0 / 32768.0)).collect();
        self.transcribe_f32(&f32s)
    }

    /// Start a streaming dictation session with default config (incremental mel + natural-pause pre-encoding).
    pub fn start_session(self: &Arc<Self>) -> PhononSession {
        PhononSession::new(Arc::clone(self), SessionConfig::default())
    }

    /// Start a streaming dictation session with custom `SessionConfig`.
    pub fn start_session_with(self: &Arc<Self>, config: SessionConfig) -> PhononSession {
        PhononSession::new(Arc::clone(self), config)
    }

    /// Access underlying model (for diagnostics/oracle inspection).
    pub fn model(&self) -> &PhononModel {
        &self.model
    }
}
