use flate2::read::GzDecoder;
use serde_json::{Value, json};
use std::fs::File;
use std::io::{BufReader, Read};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, OnceLock};
use std::time::Instant;
use tinyasr::{DEFAULT_BEAM, Event, Files, Models, Options, Session, Transcription, Word};

const TINYASR_LICENSE: &str = include_str!("../tinyasr/LICENSE");
const SILERO_VAD_LICENSE: &str = include_str!("../tinyasr/LICENSE-SILERO");
const TINYASR_NOTICE: &str = include_str!("../tinyasr/NOTICE");
const TINYASR_UPSTREAM_REPO: &str = "https://github.com/dkaraush/tinyasr";
const TINYASR_UPSTREAM_REV: &str = "c2e03f26442ab2e4b9e14c3919a85eede2f86d84";

const MAX_QUEUED_BYTES: usize = 32 * 1024 * 1024;
const MAX_WAV_BYTES: u64 = 128 * 1024 * 1024;
const MAX_TZF_COMPRESSED_BYTES: u64 = 256 * 1024 * 1024;
const MAX_TZF_DECOMPRESSED_BYTES: u64 = 512 * 1024 * 1024;
const MAX_VAD_COMPRESSED_BYTES: u64 = 16 * 1024 * 1024;
const MAX_VAD_DECOMPRESSED_BYTES: u64 = 32 * 1024 * 1024;
const TRANSCRIBE_CHUNK_SAMPLES: usize = 16_000 * 5;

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

struct OwnedSession {
    // Rust drops struct fields in declaration order: `session` MUST come before
    // `_models` so `Session<'static>` is always dropped while `Arc<Models>` is alive.
    session: Session<'static>,
    _models: Arc<Models>,
}

impl OwnedSession {
    fn new(models: Arc<Models>, lang: &str, opt: Options) -> Result<Self, String> {
        let ptr: *const Models = Arc::as_ptr(&models);
        // SAFETY: `Models` lives at a stable heap address inside `Arc`, is never
        // mutated after wrapping in `Arc`, and `session` is dropped before `_models`.
        let models_ref: &'static Models = unsafe { &*ptr };
        let session = Session::new(models_ref, lang, opt)?;
        Ok(Self {
            session,
            _models: models,
        })
    }

    fn push(&mut self, pcm: &[f32]) -> Vec<Event> {
        self.session.push(pcm)
    }

    fn finish(&mut self) -> Vec<Event> {
        self.session.finish()
    }
}

struct ActiveSession {
    gen_id: u64,
    language: String,
    session: OwnedSession,
    committed: Vec<Word>,
    partial_open: Vec<Word>,
    partial_tail: Vec<Word>,
    clauses_committed: usize,
    failure: Option<String>,
}

impl ActiveSession {
    fn apply_events(&mut self, events: Vec<Event>) {
        for ev in events {
            match ev {
                Event::Commit(words) => {
                    if !words.is_empty() {
                        self.committed.extend(words);
                        self.clauses_committed += 1;
                    }
                    self.partial_open.clear();
                    self.partial_tail.clear();
                }
                Event::Replace(words) => {
                    self.committed = words;
                    self.partial_open.clear();
                    self.partial_tail.clear();
                }
                Event::Partial { open, tail } => {
                    self.partial_open = open;
                    self.partial_tail = tail;
                }
                Event::Eou { .. } => {}
            }
        }
    }

    fn partial_text(&self) -> String {
        format_words(
            self.committed
                .iter()
                .chain(self.partial_open.iter())
                .chain(self.partial_tail.iter()),
        )
    }

    fn final_text(&self) -> String {
        format_words(self.committed.iter())
    }
}

struct State {
    models: Option<Arc<Models>>,
    model_path: Option<String>,
    vad_path: Option<String>,
    threads: usize,
    session: Option<ActiveSession>,
    next_gen: u64,
}

fn default_threads() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 4)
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
        models: None,
        model_path: None,
        vad_path: None,
        threads: 0,
        session: None,
        next_gen: 0,
    };
    while let Ok(job) = rx.recv() {
        QUEUED_BYTES.fetch_sub(job.queued_bytes, Ordering::AcqRel);
        let res = match catch_unwind(AssertUnwindSafe(|| handle(&mut st, &job.cmd, &job.v))) {
            Ok(r) => r,
            Err(payload) => {
                st.session = None;
                Err(format!(
                    "dictation internal error: {}",
                    panic_message(payload)
                ))
            }
        };
        crate::engine::reply_any_thread(job.rid, res);
    }
}

fn format_words<'a>(words: impl IntoIterator<Item = &'a Word>) -> String {
    let mut out = String::new();
    for w in words {
        if w.text.is_empty() {
            continue;
        }
        if !out.is_empty() && !w.join && !out.ends_with('\n') && !w.text.starts_with('\n') {
            out.push(' ');
        }
        out.push_str(&w.text);
    }
    out
}

fn words_json(words: &[Word]) -> Vec<Value> {
    words
        .iter()
        .map(|w| {
            json!({
                "word": w.text,
                "startS": w.start,
                "endS": w.end,
            })
        })
        .collect()
}

fn same_lang_code(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes().zip(b.bytes()).all(|(a, b)| {
            a.eq_ignore_ascii_case(&b) || (matches!(a, b'-' | b'_') && matches!(b, b'-' | b'_'))
        })
}

fn resolve_language(models: &Models, requested: Option<&str>) -> Result<String, String> {
    let langs = models.langs();
    let Some(req) = requested.map(str::trim).filter(|s| !s.is_empty()) else {
        return langs
            .first()
            .copied()
            .map(str::to_string)
            .ok_or_else(|| "tinyasr model has no languages".to_string());
    };
    if req.contains([',', ';', ' ', '|', '+']) {
        return Err(format!(
            "multiple languages given ({req}); specify one of: {}",
            langs.join(", ")
        ));
    }
    // 1. Exact match (case-insensitive, '-' == '_')
    if let Some(&code) = langs.iter().find(|&&c| same_lang_code(c, req)) {
        return Ok(code.to_string());
    }
    // 2. ISO base matching a model variant (e.g. "zh" -> "zh-Hans", "uz" -> "uz-Latn")
    if let Some(&code) = langs.iter().find(|&&c| {
        c.split(['-', '_'])
            .next()
            .is_some_and(|b| same_lang_code(b, req))
    }) {
        return Ok(code.to_string());
    }
    // 3. Locale/region tag fallback to ISO base (e.g. "en-US" -> "en", "pt-BR" -> "pt")
    if let Some(base) = req.split(['-', '_']).next().filter(|b| b.len() < req.len()) {
        if let Some(&code) = langs.iter().find(|&&c| same_lang_code(c, base)) {
            return Ok(code.to_string());
        }
        if let Some(&code) = langs.iter().find(|&&c| {
            c.split(['-', '_'])
                .next()
                .is_some_and(|b| same_lang_code(b, base))
        }) {
            return Ok(code.to_string());
        }
    }
    Err(format!(
        "language '{req}' is not supported by loaded model (available: {})",
        langs.join(", ")
    ))
}

fn read_verified_model_bytes(
    path: &Path,
    label: &str,
    max_raw: u64,
    max_decompressed: u64,
    require_gzip: bool,
) -> Result<Vec<u8>, String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("dictation.load: {label} stat {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!(
            "dictation.load: {label} path is not a regular file: {}",
            path.display()
        ));
    }
    if meta.len() == 0 {
        return Err(format!(
            "dictation.load: {label} file is empty: {}",
            path.display()
        ));
    }
    if meta.len() > max_raw {
        return Err(format!(
            "dictation.load: {label} file too large ({} bytes > {max_raw})",
            meta.len()
        ));
    }
    let raw = std::fs::read(path)
        .map_err(|e| format!("dictation.load: read {label} {}: {e}", path.display()))?;
    let has_gz_ext = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("gz"));
    let has_gz_magic = raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b;

    if require_gzip && !has_gz_magic {
        return Err(format!(
            "dictation.load: {label} must be a valid gzip (.gz) file: {}",
            path.display()
        ));
    }
    if has_gz_ext && !has_gz_magic {
        return Err(format!(
            "dictation.load: {label} has .gz extension but invalid gzip header: {}",
            path.display()
        ));
    }

    if has_gz_magic {
        let mut decoder = GzDecoder::new(&raw[..]).take(max_decompressed + 1);
        let mut out = Vec::new();
        decoder.read_to_end(&mut out).map_err(|e| {
            format!(
                "dictation.load: invalid/corrupt gzip in {label} {}: {e}",
                path.display()
            )
        })?;
        if (out.len() as u64) > max_decompressed {
            return Err(format!(
                "dictation.load: {label} decompressed size exceeds limit ({max_decompressed} bytes)"
            ));
        }
        if out.is_empty() {
            return Err(format!(
                "dictation.load: {label} decompressed to empty payload: {}",
                path.display()
            ));
        }
        Ok(out)
    } else {
        Ok(raw)
    }
}

fn handle(st: &mut State, cmd: &str, v: &Value) -> Result<Value, String> {
    match cmd {
        "dictation.status" => {
            let (loaded, tier, threads, languages) = match &st.models {
                Some(m) => (
                    true,
                    Some("cpu"),
                    Some(st.threads),
                    Some(
                        m.langs()
                            .into_iter()
                            .map(str::to_string)
                            .collect::<Vec<_>>(),
                    ),
                ),
                None => (false, None, None, None),
            };
            Ok(json!({
                "supported": true,
                "loaded": loaded,
                "modelPath": st.model_path,
                "vadPath": st.vad_path,
                "tier": tier,
                "threads": threads,
                "languages": languages,
                "activeSession": st.session.is_some(),
                "sessionGen": st.session.as_ref().map(|s| s.gen_id),
                "licenses": {
                    "tinyasr": {
                        "spdx": "Apache-2.0",
                        "repository": TINYASR_UPSTREAM_REPO,
                        "revision": TINYASR_UPSTREAM_REV,
                        "notice": TINYASR_NOTICE,
                        "text": TINYASR_LICENSE,
                    },
                    "sileroVad": {
                        "spdx": "MIT",
                        "repository": "https://github.com/snakers4/silero-vad",
                        "text": SILERO_VAD_LICENSE,
                    },
                },
            }))
        }
        "dictation.load" => {
            let path_str = v["path"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "dictation.load: missing path".to_string())?;
            let vad_path_str = v["vadPath"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "dictation.load: missing vadPath".to_string())?;
            let requested_threads = v["threads"].as_u64().map(|n| (n as usize).clamp(1, 32));
            let n_threads = requested_threads.unwrap_or_else(default_threads);

            if let (Some(models), Some(cur), Some(cur_vad)) =
                (&st.models, &st.model_path, &st.vad_path)
            {
                if cur == path_str && cur_vad == vad_path_str && st.threads == n_threads {
                    let languages: Vec<String> =
                        models.langs().into_iter().map(str::to_string).collect();
                    return Ok(json!({
                        "loaded": true,
                        "path": cur,
                        "vadPath": cur_vad,
                        "tier": "cpu",
                        "threads": st.threads,
                        "languages": languages,
                        "loadMs": 0.0,
                    }));
                }
            }

            st.session = None;
            st.models = None;
            st.model_path = None;
            st.vad_path = None;
            st.threads = 0;

            let t0 = Instant::now();
            let asr_path = Path::new(path_str);
            let vad_path = Path::new(vad_path_str);

            let asr_bytes = read_verified_model_bytes(
                asr_path,
                "asr",
                MAX_TZF_COMPRESSED_BYTES,
                MAX_TZF_DECOMPRESSED_BYTES,
                true,
            )?;
            let vad_bytes = read_verified_model_bytes(
                vad_path,
                "vad",
                MAX_VAD_COMPRESSED_BYTES,
                MAX_VAD_DECOMPRESSED_BYTES,
                false,
            )?;

            let mut models = Models::load(Files {
                asr: &asr_bytes,
                vad: &vad_bytes,
            })
            .map_err(|e| format!("dictation.load: {e}"))?;
            models.set_threads(n_threads);
            let languages: Vec<String> = models.langs().into_iter().map(str::to_string).collect();
            let load_ms = t0.elapsed().as_secs_f64() * 1000.0;

            st.models = Some(Arc::new(models));
            st.model_path = Some(path_str.to_string());
            st.vad_path = Some(vad_path_str.to_string());
            st.threads = n_threads;

            Ok(json!({
                "loaded": true,
                "path": path_str,
                "vadPath": vad_path_str,
                "tier": "cpu",
                "threads": n_threads,
                "languages": languages,
                "loadMs": load_ms,
            }))
        }
        "dictation.unload" => {
            st.session = None;
            st.models = None;
            st.model_path = None;
            st.vad_path = None;
            st.threads = 0;
            Ok(json!({ "loaded": false }))
        }
        "dictation.start" => {
            let models = st
                .models
                .as_ref()
                .ok_or_else(|| "dictation.start: model not loaded".to_string())?;
            if let Some(active) = &st.session {
                return Err(format!(
                    "dictation.start: session {} is already active (finish or cancel first)",
                    active.gen_id
                ));
            }
            let language = resolve_language(models, v["language"].as_str())
                .map_err(|e| format!("dictation.start: {e}"))?;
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
            let opt = Options {
                beam: DEFAULT_BEAM,
                ..Default::default()
            };
            let session = OwnedSession::new(models.clone(), &language, opt)
                .map_err(|e| format!("dictation.start: {e}"))?;
            st.session = Some(ActiveSession {
                gen_id,
                language: language.clone(),
                session,
                committed: Vec::new(),
                partial_open: Vec::new(),
                partial_tail: Vec::new(),
                clauses_committed: 0,
                failure: None,
            });
            Ok(json!({
                "started": true,
                "gen": gen_id,
                "language": language,
            }))
        }
        "dictation.preview" => {
            let active = st
                .session
                .as_ref()
                .filter(|s| Some(s.gen_id) == v["gen"].as_u64());
            Ok(json!({
                "text": active.map(ActiveSession::partial_text).unwrap_or_default()
            }))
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
                pcm.push(i16::from_le_bytes([chunk[0], chunk[1]]) as f32 / 32768.0);
            }
            if let Some(e) = &active.failure {
                return Err(e.clone());
            }
            let events = active.session.push(&pcm);
            active.apply_events(events);
            Ok(json!({
                "gen": active.gen_id,
                "partialText": active.partial_text(),
                "clausesCommitted": active.clauses_committed,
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
            let mut active = st
                .session
                .take()
                .ok_or_else(|| "dictation.finish: no active session".to_string())?;
            let gen_id = active.gen_id;
            if let Some(e) = active.failure {
                return Err(e);
            }
            let t0 = Instant::now();
            let events = active.session.finish();
            active.apply_events(events);
            let finish_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let text = active.final_text();
            let words = words_json(&active.committed);
            let clauses = active.clauses_committed;
            Ok(json!({
                "gen": gen_id,
                "language": active.language,
                "text": text,
                "words": words,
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
            let models = st
                .models
                .as_ref()
                .ok_or_else(|| "dictation.transcribe: model not loaded".to_string())?;
            let language = resolve_language(models, v["language"].as_str())
                .map_err(|e| format!("dictation.transcribe: {e}"))?;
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
            let mut tr = Transcription::new(models, &language, DEFAULT_BEAM)
                .map_err(|e| format!("dictation.transcribe: {e}"))?;
            let mut all_words: Vec<Word> = Vec::new();
            for chunk in samples.chunks(TRANSCRIBE_CHUNK_SAMPLES) {
                tr.push(chunk);
                while let Some(piece) = tr.next() {
                    all_words.extend(piece);
                }
            }
            tr.finish();
            for piece in tr {
                all_words.extend(piece);
            }
            let decode_ms = t0.elapsed().as_secs_f64() * 1000.0;
            let text = format_words(all_words.iter());
            let words = words_json(&all_words);
            Ok(json!({
                "language": language,
                "text": text,
                "words": words,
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
        return Err(format!(
            "wav file too large ({} bytes > {MAX_WAV_BYTES})",
            meta.len()
        ));
    }
    let f = File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    let mut r = BufReader::new(f);
    let mut buf = Vec::with_capacity(meta.len() as usize);
    r.read_to_end(&mut buf)
        .map_err(|e| format!("read wav: {e}"))?;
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
        let sz =
            u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]) as usize;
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
            sample_rate =
                u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]);
            bits_per_sample = u16::from_le_bytes([buf[pos + 14], buf[pos + 15]]);
            saw_fmt = true;
        } else if id == b"data" {
            data_slice = Some(&buf[pos..chunk_end]);
            if saw_fmt {
                break;
            }
        }
        pos = chunk_end
            .checked_add(sz & 1)
            .ok_or("WAV chunk offset overflow")?;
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
                let s =
                    f32::from_le_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]]);
                sum += s;
            }
            mono.push(sum / (ch as f32));
        }
    } else {
        return Err(format!(
            "unsupported wav fmt={audio_format} bits={bits_per_sample}"
        ));
    }
    Ok(mono)
}