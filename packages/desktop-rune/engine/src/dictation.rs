//! Local Phonon-2.5 speech-to-text dictation engine bridge (Windows and Linux only).
//!
//! Runs all model loading, incremental streaming mel/clause encoding, and TDT decoding on a
//! single FIFO-ordered worker thread so Stella's UI render loop is never blocked.
//!
//! Commands (feature `local-dictation` in `STELLA_RUNE_ENGINE_FEATURES`):
//! - `dictation.status {}` -> `{ supported, loaded, modelPath, tier, threads, activeSession, sessionGen }`
//! - `dictation.load { path, threads? }` -> `{ loaded: true, path, tier, threads, loadMs }`
//! - `dictation.unload {}` -> `{ loaded: false }`
//! - `dictation.start { gen?, commitOnSilence?, minClauseS?, silencePauseS?, maxClauseS?, silenceRms? }`
//!   -> `{ started: true, gen }` (rejects if a session is already active; call finish/cancel first)
//! - `dictation.push { gen?, pcm }` -> `{ partialText, clausesCommitted, gen }`
//!   (base64 16 kHz mono s16le PCM, identical wire format to `mic.rs` `{ kind: "audio", pcm }`)
//! - `dictation.finish { gen? }` -> `{ text, words: [{ word, startS, endS }], clausesCommitted, finishMs, gen }`
//! - `dictation.cancel { gen? }` -> `{ cancelled, gen }`
//! - `dictation.transcribe { pcm? | wavPath? }` -> `{ text, words, audioS, decodeMs }`

use serde_json::Value;

pub fn command(cmd: &str, rid: Option<u64>, v: &Value) {
    #[cfg(not(target_os = "macos"))]
    imp::command(cmd, rid, v);
    #[cfg(target_os = "macos")]
    {
        let _ = v;
        if cmd == "dictation.status" {
            crate::engine::reply(rid, Ok(serde_json::json!({ "supported": false, "loaded": false })));
        } else {
            crate::engine::reply(
                rid,
                Err(format!("{cmd}: local Phonon-2.5 dictation is for Windows and Linux only")),
            );
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use serde_json::{Value, json};
    use std::fs::File;
    use std::io::{BufReader, Read};
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Arc, OnceLock};
    use std::time::Instant;
    use stella_phonon::{PhononEngine, PhononSession, SessionConfig, TranscriptWord};

    /// Maximum total queued RPC payload bytes waiting on the dictation worker (32 MB).
    const MAX_QUEUED_BYTES: usize = 32 * 1024 * 1024;
    /// Maximum WAV file size accepted by `dictation.transcribe { wavPath }` (128 MB).
    const MAX_WAV_BYTES: u64 = 128 * 1024 * 1024;

    struct Job {
        cmd: String,
        rid: Option<u64>,
        v: Value,
        queued_bytes: usize,
    }

    static WORKER: OnceLock<Sender<Job>> = OnceLock::new();
    static QUEUED_BYTES: AtomicUsize = AtomicUsize::new(0);

    fn sender() -> &'static Sender<Job> {
        WORKER.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<Job>();
            std::thread::Builder::new()
                .name("stella-dictation".into())
                .spawn(move || worker_loop(rx))
                .expect("spawn stella-dictation worker");
            tx
        })
    }

    fn estimate_job_bytes(cmd: &str, v: &Value) -> usize {
        let pcm_bytes = v.get("pcm").and_then(Value::as_str).map_or(0, str::len);
        cmd.len() + pcm_bytes + 256
    }

    fn try_reserve_queue_bytes(n: usize) -> bool {
        let mut cur = QUEUED_BYTES.load(Ordering::Relaxed);
        loop {
            let next = match cur.checked_add(n) {
                Some(v) if v <= MAX_QUEUED_BYTES => v,
                _ => return false,
            };
            match QUEUED_BYTES.compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Relaxed) {
                Ok(_) => return true,
                Err(actual) => cur = actual,
            }
        }
    }

    pub fn command(cmd: &str, rid: Option<u64>, v: &Value) {
        let queued_bytes = estimate_job_bytes(cmd, v);
        if !try_reserve_queue_bytes(queued_bytes) {
            crate::engine::reply(
                rid,
                Err("dictation queue overloaded (buffered audio limit exceeded)".into()),
            );
            return;
        }
        let job = Job {
            cmd: cmd.to_string(),
            rid,
            v: v.clone(),
            queued_bytes,
        };
        if sender().send(job).is_err() {
            QUEUED_BYTES.fetch_sub(queued_bytes, Ordering::AcqRel);
            crate::engine::reply(rid, Err("dictation worker stopped".into()));
        }
    }

    struct ActiveSession {
        gen_id: u64,
        session: PhononSession,
    }

    struct State {
        engine: Option<Arc<PhononEngine>>,
        model_path: Option<String>,
        session: Option<ActiveSession>,
        next_gen: u64,
    }

    fn panic_message(payload: Box<dyn std::any::Any + Send>) -> String {
        if let Some(s) = payload.downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = payload.downcast_ref::<String>() {
            s.clone()
        } else {
            "unknown panic".to_string()
        }
    }

    fn worker_loop(rx: mpsc::Receiver<Job>) {
        let mut st = State {
            engine: None,
            model_path: None,
            session: None,
            next_gen: 0,
        };
        while let Ok(job) = rx.recv() {
            QUEUED_BYTES.fetch_sub(job.queued_bytes, Ordering::AcqRel);
            let res = match catch_unwind(AssertUnwindSafe(|| handle(&mut st, &job.cmd, &job.v))) {
                Ok(r) => r,
                Err(payload) => {
                    // Drop any partially mutated session so the worker stays healthy for future requests.
                    st.session = None;
                    Err(format!("dictation internal error: {}", panic_message(payload)))
                }
            };
            crate::engine::reply_any_thread(job.rid, res);
        }
    }

    fn words_json(words: &[TranscriptWord]) -> Vec<Value> {
        words
            .iter()
            .map(|w| {
                json!({
                    "word": w.word,
                    "startS": w.start_s,
                    "endS": w.end_s,
                })
            })
            .collect()
    }

    fn handle(st: &mut State, cmd: &str, v: &Value) -> Result<Value, String> {
        match cmd {
            "dictation.status" => {
                let (loaded, tier, threads) = match &st.engine {
                    Some(e) => (true, Some(e.tier().name()), Some(e.num_threads())),
                    None => (false, None, None),
                };
                Ok(json!({
                    "supported": true,
                    "loaded": loaded,
                    "modelPath": st.model_path,
                    "tier": tier,
                    "threads": threads,
                    "activeSession": st.session.is_some(),
                    "sessionGen": st.session.as_ref().map(|s| s.gen_id),
                }))
            }
            "dictation.load" => {
                let path_str = v["path"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "dictation.load: missing path".to_string())?;
                let threads = v["threads"].as_u64().map(|n| (n as usize).clamp(1, 32));

                if let (Some(eng), Some(cur)) = (&st.engine, &st.model_path) {
                    if cur == path_str && threads.is_none_or(|t| t == eng.num_threads()) {
                        let sinfo = eng.storage_info();
                        return Ok(json!({
                            "loaded": true,
                            "path": cur,
                            "tier": eng.tier().name(),
                            "threads": eng.num_threads(),
                            "loadMs": 0.0,
                            "storageMode": sinfo.mode,
                            "readMbps": sinfo.read_mb_s,
                            "rotational": sinfo.rotational,
                            "storageReason": sinfo.reason,
                        }));
                    }
                }

                // Drop old session & engine before loading new one so peak RAM doesn't double.
                st.session = None;
                st.engine = None;
                st.model_path = None;

                let t0 = Instant::now();
                let eng = Arc::new(PhononEngine::load(Path::new(path_str), threads)?);
                let load_ms = t0.elapsed().as_secs_f64() * 1000.0;
                let tier = eng.tier().name();
                let n_threads = eng.num_threads();
                let sinfo = eng.storage_info();
                st.engine = Some(eng);
                st.model_path = Some(path_str.to_string());
                Ok(json!({
                    "loaded": true,
                    "path": path_str,
                    "tier": tier,
                    "threads": n_threads,
                    "loadMs": load_ms,
                    "storageMode": sinfo.mode,
                    "readMbps": sinfo.read_mb_s,
                    "rotational": sinfo.rotational,
                    "storageReason": sinfo.reason,
                }))
            }
            "dictation.unload" => {
                st.session = None;
                st.engine = None;
                st.model_path = None;
                Ok(json!({ "loaded": false }))
            }
            "dictation.start" => {
                let eng = st
                    .engine
                    .as_ref()
                    .ok_or_else(|| "dictation.start: model not loaded".to_string())?;
                if let Some(active) = &st.session {
                    return Err(format!(
                        "dictation.start: session {} is already active (finish or cancel first)",
                        active.gen_id
                    ));
                }
                let mut cfg = SessionConfig::default();
                if let Some(b) = v["commitOnSilence"].as_bool() {
                    cfg.commit_on_silence = b;
                }
                if let Some(f) = v["minClauseS"].as_f64() {
                    if f.is_finite() {
                        cfg.min_clause_s = (f as f32).clamp(1.0, 30.0);
                    }
                }
                if let Some(f) = v["silencePauseS"].as_f64() {
                    if f.is_finite() {
                        cfg.silence_pause_s = (f as f32).clamp(0.15, 5.0);
                    }
                }
                if let Some(f) = v["maxClauseS"].as_f64() {
                    if f.is_finite() {
                        cfg.max_clause_s = (f as f32).clamp(5.0, 35.0);
                    }
                }
                if let Some(f) = v["silenceRms"].as_f64() {
                    if f.is_finite() {
                        cfg.silence_rms = (f as f32).clamp(0.0005, 0.2);
                    }
                }
                let gen_id = match v["gen"].as_u64() {
                    Some(g) => {
                        st.next_gen = st.next_gen.max(g);
                        g
                    }
                    None => {
                        st.next_gen = st.next_gen.wrapping_add(1);
                        st.next_gen
                    }
                };
                st.session = Some(ActiveSession {
                    gen_id,
                    session: eng.start_session_with(cfg),
                });
                Ok(json!({ "started": true, "gen": gen_id }))
            }
            "dictation.push" => {
                let active = st
                    .session
                    .as_mut()
                    .ok_or_else(|| "dictation.push: no active session".to_string())?;
                if let Some(req_gen) = v["gen"].as_u64() {
                    if req_gen != active.gen_id {
                        return Err(format!(
                            "dictation.push: session gen mismatch (got {req_gen}, active {})",
                            active.gen_id
                        ));
                    }
                }
                let b64 = v["pcm"]
                    .as_str()
                    .ok_or_else(|| "dictation.push: missing pcm base64".to_string())?;
                let bytes = decode_base64(b64)?;
                if bytes.len() % 2 != 0 {
                    return Err("dictation.push: pcm byte length must be even (s16le)".into());
                }
                let mut pcm = Vec::with_capacity(bytes.len() / 2);
                for chunk in bytes.chunks_exact(2) {
                    pcm.push(i16::from_le_bytes([chunk[0], chunk[1]]));
                }
                active.session.push_pcm_i16(&pcm);
                Ok(json!({
                    "gen": active.gen_id,
                    "partialText": active.session.partial_text(),
                    "clausesCommitted": active.session.clauses_committed(),
                }))
            }
            "dictation.finish" => {
                if let Some(req_gen) = v["gen"].as_u64() {
                    match &st.session {
                        Some(active) if active.gen_id != req_gen => {
                            return Err(format!(
                                "dictation.finish: session gen mismatch (got {req_gen}, active {})",
                                active.gen_id
                            ));
                        }
                        None => return Err("dictation.finish: no active session".into()),
                        _ => {}
                    }
                }
                let active = st
                    .session
                    .take()
                    .ok_or_else(|| "dictation.finish: no active session".to_string())?;
                let gen_id = active.gen_id;
                let clauses = active.session.clauses_committed();
                let t0 = Instant::now();
                let tr = active.session.finish();
                let finish_ms = t0.elapsed().as_secs_f64() * 1000.0;
                Ok(json!({
                    "gen": gen_id,
                    "text": tr.text,
                    "words": words_json(&tr.words),
                    "clausesCommitted": clauses,
                    "finishMs": finish_ms,
                }))
            }
            "dictation.cancel" => {
                if let Some(req_gen) = v["gen"].as_u64() {
                    if st.session.as_ref().is_some_and(|a| a.gen_id != req_gen) {
                        return Ok(json!({ "cancelled": false, "gen": req_gen }));
                    }
                }
                let removed = st.session.take();
                Ok(json!({
                    "cancelled": removed.is_some(),
                    "gen": removed.map(|a| a.gen_id),
                }))
            }
            "dictation.transcribe" => {
                let eng = st
                    .engine
                    .as_ref()
                    .ok_or_else(|| "dictation.transcribe: model not loaded".to_string())?;
                let samples = if let Some(b64) = v["pcm"].as_str() {
                    let bytes = decode_base64(b64)?;
                    if bytes.len() % 2 != 0 {
                        return Err("dictation.transcribe: pcm byte length must be even (s16le)".into());
                    }
                    let mut f32s = Vec::with_capacity(bytes.len() / 2);
                    for chunk in bytes.chunks_exact(2) {
                        let s = i16::from_le_bytes([chunk[0], chunk[1]]);
                        f32s.push((s as f32) * (1.0 / 32768.0));
                    }
                    f32s
                } else if let Some(wav) = v["wavPath"].as_str() {
                    read_wav_16k_f32(&PathBuf::from(wav))?
                } else {
                    return Err("dictation.transcribe: provide pcm (base64 s16le) or wavPath".into());
                };
                let audio_s = (samples.len() as f64) / 16000.0;
                let t0 = Instant::now();
                let tr = eng.transcribe_f32(&samples);
                let decode_ms = t0.elapsed().as_secs_f64() * 1000.0;
                Ok(json!({
                    "text": tr.text,
                    "words": words_json(&tr.words),
                    "audioS": audio_s,
                    "decodeMs": decode_ms,
                }))
            }
            other => Err(format!("unknown dictation command: {other}")),
        }
    }

    fn decode_base64(s: &str) -> Result<Vec<u8>, String> {
        let clean: Vec<u8> = s
            .bytes()
            .filter(|&b| !matches!(b, b' ' | b'\n' | b'\r' | b'\t'))
            .collect();
        if clean.is_empty() {
            return Ok(Vec::new());
        }
        if clean.len() % 4 != 0 {
            return Err("invalid base64 length (must be multiple of 4)".into());
        }
        let val_of = |b: u8| -> Result<u8, String> {
            match b {
                b'A'..=b'Z' => Ok(b - b'A'),
                b'a'..=b'z' => Ok(b - b'a' + 26),
                b'0'..=b'9' => Ok(b - b'0' + 52),
                b'+' => Ok(62),
                b'/' => Ok(63),
                _ => Err("invalid base64 character".into()),
            }
        };
        let n_groups = clean.len() / 4;
        let mut out = Vec::with_capacity(n_groups * 3);
        for (gi, q) in clean.chunks_exact(4).enumerate() {
            let is_last = gi + 1 == n_groups;
            let (a, b) = (val_of(q[0])?, val_of(q[1])?);
            if q[2] == b'=' {
                if !is_last || q[3] != b'=' {
                    return Err("invalid base64 padding".into());
                }
                if (b & 0x0F) != 0 {
                    return Err("invalid base64 trailing bits".into());
                }
                out.push((a << 2) | (b >> 4));
            } else if q[3] == b'=' {
                if !is_last {
                    return Err("invalid base64 padding".into());
                }
                let c = val_of(q[2])?;
                if (c & 0x03) != 0 {
                    return Err("invalid base64 trailing bits".into());
                }
                out.push((a << 2) | (b >> 4));
                out.push((b << 4) | (c >> 2));
            } else {
                let c = val_of(q[2])?;
                let d = val_of(q[3])?;
                out.push((a << 2) | (b >> 4));
                out.push((b << 4) | (c >> 2));
                out.push((c << 6) | d);
            }
        }
        Ok(out)
    }

    fn read_wav_16k_f32(path: &Path) -> Result<Vec<f32>, String> {
        let meta = std::fs::metadata(path).map_err(|e| format!("stat {}: {e}", path.display()))?;
        if meta.len() > MAX_WAV_BYTES {
            return Err(format!("wav file too large ({} bytes > {MAX_WAV_BYTES})", meta.len()));
        }
        let f = File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
        let mut r = BufReader::new(f);
        let mut buf = Vec::with_capacity(meta.len() as usize);
        r.read_to_end(&mut buf).map_err(|e| format!("read wav: {e}"))?;
        if buf.len() < 44 || &buf[0..4] != b"RIFF" || &buf[8..12] != b"WAVE" {
            return Err("not a RIFF WAVE file".into());
        }
        let mut pos = 12usize;
        let mut saw_fmt = false;
        let mut channels = 0u16;
        let mut bits_per_sample = 0u16;
        let mut audio_format = 0u16;
        let mut sample_rate = 0u32;
        let mut data_slice: Option<&[u8]> = None;

        while pos + 8 <= buf.len() {
            let id = &buf[pos..pos + 4];
            let sz = u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]) as usize;
            pos += 8;
            let chunk_end = pos
                .checked_add(sz)
                .filter(|&e| e <= buf.len())
                .ok_or("truncated WAV chunk")?;
            if id == b"fmt " {
                if sz < 16 {
                    return Err("truncated WAV fmt chunk".into());
                }
                audio_format = u16::from_le_bytes([buf[pos], buf[pos + 1]]);
                channels = u16::from_le_bytes([buf[pos + 2], buf[pos + 3]]);
                sample_rate = u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]);
                bits_per_sample = u16::from_le_bytes([buf[pos + 14], buf[pos + 15]]);
                saw_fmt = true;
            } else if id == b"data" {
                data_slice = Some(&buf[pos..chunk_end]);
                if saw_fmt {
                    break;
                }
            }
            pos = chunk_end.checked_add(sz & 1).ok_or("WAV chunk offset overflow")?;
        }
        if !saw_fmt {
            return Err("missing WAV fmt chunk".into());
        }
        if channels == 0 || channels > 8 {
            return Err(format!("invalid WAV channel count {channels}"));
        }
        if sample_rate != 16000 {
            return Err(format!("expected 16 kHz wav, got {sample_rate} Hz"));
        }
        let data = data_slice.ok_or("missing WAV data chunk")?;
        let ch = channels as usize;
        let mut mono = Vec::new();
        if audio_format == 1 && bits_per_sample == 16 {
            let frame_bytes = 2 * ch;
            if data.len() % frame_bytes != 0 {
                return Err("WAV PCM data contains truncated frame".into());
            }
            let frames = data.len() / frame_bytes;
            mono.reserve(frames);
            for f in 0..frames {
                let mut sum = 0.0f32;
                for c in 0..ch {
                    let off = (f * ch + c) * 2;
                    let s = i16::from_le_bytes([data[off], data[off + 1]]);
                    sum += (s as f32) * (1.0 / 32768.0);
                }
                mono.push(sum / (ch as f32));
            }
        } else if audio_format == 3 && bits_per_sample == 32 {
            let frame_bytes = 4 * ch;
            if data.len() % frame_bytes != 0 {
                return Err("WAV float32 data contains truncated frame".into());
            }
            let frames = data.len() / frame_bytes;
            mono.reserve(frames);
            for f in 0..frames {
                let mut sum = 0.0f32;
                for c in 0..ch {
                    let off = (f * ch + c) * 4;
                    let s = f32::from_le_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]]);
                    sum += s;
                }
                mono.push(sum / (ch as f32));
            }
        } else {
            return Err(format!("unsupported wav fmt={audio_format} bits={bits_per_sample}"));
        }
        Ok(mono)
    }
}
