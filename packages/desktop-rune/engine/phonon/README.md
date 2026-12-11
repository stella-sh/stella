# `stella-phonon` — Custom CPU Inference Engine for Phonon-2.5

From-scratch pure-Rust CPU inference engine for `FermionResearch/Phonon-2.5` (Parakeet-TDT 0.6B v3, five-value quantized FastConformer + 2-layer LSTM TDT decoder), built for **Windows and Linux** (`x86_64` and `aarch64`).

- **Zero C/C++ dependencies**, zero Python, zero PyTorch, zero ONNX Runtime, zero Fermion binary blobs.
- **Tiny footprint**: ~578 KB compiled code (~210 KB gzipped) inside `stella-engine` on Windows/Linux; **`+0 bytes` on macOS** (`#[cfg(not(target_os = "macos"))]`).
- **Single-file lossless model container (`.sphn`)**: `155,821,949 bytes` (`155.82 MB` / `148.60 MiB`) — smaller than Fermion's `.fsq` (`156.18 MB`), 100% bit-exact lossless (zero WER regression vs FP32 reference), embeds the 8,192-piece vocabulary, requires **zero disk unpacking**, and loads directly into SIMD panels in parallel (`0.24 s` on desktop, `0.97 s` on 15W laptop).

---

## Integration Guide (for Stella Host / Setup & Download)

### 1. Feature Detection

`stella-engine` advertises `local-dictation local-dictation-v2` in `STELLA_RUNE_ENGINE_FEATURES` on Windows and Linux (omitted on macOS).

### 2. Model File Layout & Exact Artifact

Store the single `.sphn` file anywhere under Stella's app data directory, e.g.:
- Windows: `%LOCALAPPDATA%\Stella\models\dictation\phonon-2.5.sphn`
- Linux: `${XDG_DATA_HOME:-~/.local/share}/stella/models/dictation/phonon-2.5.sphn`

| Artifact | Exact bytes | Size | SHA-256 |
|---|---:|---:|---|
| `phonon-2.5-v2.sphn` (`stella-phonon-v2`, streaming-layer lossless, ≤100 MB RAM, <0.05 s cold load) | `173,342,720` | `173.34 MB` (`165.31 MiB`) | `07f59019121857fee19e07398356e6c9ce4051f6b6b00bf69b64e13469ca7955` |
| `phonon-2.5.sphn` (`stella-phonon-v1`, 100% bit-exact lossless, legacy fallback) | `155,821,949` | `155.82 MB` (`148.60 MiB`) | `c7d89b708051ca9a6cf0c82b4d7a96843570b32871b0e7f8e1952660fb275c3c` |

To reproduce `phonon-2.5.sphn` deterministically from an unpacked Fermion Phonon-2.5 directory (`model.fermion` + `config.json`):

```bash
cargo run --release --manifest-path packages/desktop-rune/engine/phonon/Cargo.toml \
  --bin stella-phonon-cli -- pack /path/to/unpacked /path/to/phonon-2.5.sphn
```

(`PhononEngine::load` also accepts an unpacked Fermion directory directly if needed.)

### 3. `stella-engine` Bridge Commands (`src/dictation.rs`)

All heavy operations run on a single FIFO-ordered background worker thread (`stella-dictation`) so the Rune render loop never blocks. Audio uses the **exact same wire format** as `mic.rs` (`{ kind: "audio", pcm }`: base64-encoded 16 kHz mono signed 16-bit little-endian PCM).

| Command | Payload | Reply (`ok: true, value: ...`) |
|---|---|---|
| `dictation.status` | `{}` | `{ supported, loaded, modelPath, tier, threads, activeSession, sessionGen }` |
| `dictation.load` | `{ path, threads? }` | `{ loaded: true, path, tier, threads, loadMs }` (idempotent if already loaded) |
| `dictation.unload` | `{}` | `{ loaded: false }` (frees ~490–560 MB RAM) |
| `dictation.start` | `{ gen?, commitOnSilence?, minClauseS?, silencePauseS?, maxClauseS?, silenceRms? }` | `{ started: true, gen }` (rejects if a session is already active) |
| `dictation.push` | `{ gen?, pcm }` (base64 s16le 16 kHz mono) | `{ gen, partialText, clausesCommitted }` |
| `dictation.finish` | `{ gen? }` | `{ gen, text, words: [{ word, startS, endS }], clausesCommitted, finishMs }` |
| `dictation.cancel` | `{ gen? }` | `{ cancelled: boolean, gen }` |
| `dictation.transcribe` | `{ pcm? \| wavPath? }` | `{ text, words, audioS, decodeMs }` |

Typical dictation flow in the host:
1. Call `dictation.load { path }` once (at startup or when enabling local dictation).
2. On hotkey down: call `dictation.start { gen }` and `mic.start { gen }` with the same `gen`.
3. For each `{ t: "mic", gen, kind: "audio", pcm }` event: forward `dictation.push { gen, pcm }` (no need to await per chunk; worker preserves FIFO order and rejects stale `gen`).
4. On hotkey up: stop mic, wait for final `mic` `ended`, then await `dictation.finish { gen }` and insert `value.text`.
5. On abort: call `dictation.cancel { gen }`.

### 4. Rust Library API (`stella_phonon`)

```rust
use std::path::Path;
use std::sync::Arc;
use stella_phonon::{PhononEngine, SessionConfig};

let engine = Arc::new(PhononEngine::load(Path::new("phonon-2.5.sphn"), None)?);

// One-shot transcription (16 kHz mono f32 in [-1.0, 1.0] or i16)
let tr = engine.transcribe_i16(&pcm_i16);
println!("{}", tr.text);

// Streaming dictation (incremental mel + optional natural-pause clause pre-encoding)
let mut session = engine.start_session_with(SessionConfig::default());
session.push_pcm_i16(&chunk_100ms);
let final_tr = session.finish();
```

---

## Architecture & SIMD Tiers

Runtime-dispatched in `src/kernels.rs` (override via `STELLA_PHONON_TIER`):
- `avx512-vnni`: 512-bit `vpdpbusd`, L1-resident 4-row unpacked panels, `MR=6 × NR=4` microkernel.
- `avx-vnni`: 256-bit `vpdpbusd` (Intel Core Ultra / 12th–14th gen), interleaved `[K/32, 4, 32]` L1D panels, `MR=3 × NR=4` microkernel.
- `avx2`: 256-bit `vpmaddubsw` + `vpmaddwd` (`Q_MAX=64` overflow-free).
- `neon`: AArch64 NEON (`vqtbl1q_s8` + widening `vmlal_s16`, `MR=4 × NR=4`) for Linux/Windows ARM64.
- `scalar`: Portable fallback.

Thread count (`src/pool.rs`, override via `STELLA_PHONON_THREADS`):
- Auto-detects **L3-connected compute-tile physical cores** on both Windows (`GetLogicalProcessorInformationEx`) and Linux (`/sys/devices/system/cpu/*/cache/index3`), preventing hybrid Intel SoC LP-E cores from stalling synchronization barriers.

---

## Measured Benchmarks (40 real utterances, 326.06 s across 8 languages + noisy speech)

| Machine & Engine | Cold load | Decode (326s) | RTFx | Median | Peak RAM | WER (truth) |
|---|---:|---:|---:|---:|---:|---:|
| **Windows laptop `test` (Core Ultra 5 115U, 15W, 7.6 GB RAM)** | | | | | | |
| Fermion-C ref (Python + AVX2, 8t) | 2.46 s | 26.70 s | 12.2× | 585 ms | 923 MB WS / 1,259 MB Priv | 2.00% (EN) |
| **`stella-phonon` (`.sphn`, AVX-VNNI, auto 6t)** | **0.97 s** | **8.95–9.36 s** | **34.8–36.4×** | **210 ms** (short 96 ms) | **490 MB WS / 518 MB Priv** | **1.78% (EN)** |
| **`stella-phonon` streaming key-up (`.sphn`, 6t)** | **0.97 s** | — | — | **121 ms** (26s take: 90 ms) | 633 MB WS / 705 MB Priv | identical on single clips |
| **Linux desktop `omarchy` (Ryzen 9 9950X3D, CPU-only)** | | | | | | |
| PyTorch FP32 reference (16t) | 15.08 s | 12.94 s | 25.2× | 320 ms | 3,056 MB RSS | 3.02% (all) |
| Fermion-C ref (AVX-512 VNNI, 16t) | 1.27 s | 2.72 s | 119.7× | 58.5 ms | 1,010 MB RSS | 3.51% (all) |
| **`stella-phonon` (`.sphn`, AVX-512 VNNI, 16t)** | **0.24 s** | **1.43 s** | **227.7×** | **33.9 ms** | **562 MB RSS** | **3.03% (all, 39–40/40 exact vs FP32)** |
