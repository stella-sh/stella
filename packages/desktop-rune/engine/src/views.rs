use std::collections::{HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};

use psychoscript_mobile::{GpuCanvasState, LiveExit, LiveHandler, LiveOptions, LiveRun, Program, PsychoScriptError};
use serde_json::{Value, json};

static RUNS: Mutex<Option<HashMap<String, Run>>> = Mutex::new(None);

#[derive(Clone)]
struct BoundCanvas {
    node_id: u32,
    w: f32,
    h: f32,
    palette: HashMap<String, rune::Color>,
    text_color: rune::Color,
    has_bg: bool,
}

struct Run {
    live: Arc<LiveRun>,
    generation: u64,
    native_raf: bool,
    visible: Arc<AtomicBool>,
    frame_wanted: Arc<AtomicBool>,
    last_frame_ms: Option<f64>,
    canvases: Arc<Mutex<HashMap<u32, BoundCanvas>>>,
}

static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
static PENDING_SHAPES: Mutex<Option<HashMap<u32, rune::Shape>>> = Mutex::new(None);
static NATIVE_FRAME_WANTED: AtomicBool = AtomicBool::new(false);

fn with_runs<R>(f: impl FnOnce(&mut HashMap<String, Run>) -> R) -> R {
    let mut guard = RUNS.lock().unwrap_or_else(|e| e.into_inner());
    f(guard.get_or_insert_with(HashMap::new))
}

type Gate = Arc<Mutex<Option<Vec<Vec<u8>>>>>;

struct Handler {
    id: String,
    generation: u64,
    gate: Gate,
    native_raf: bool,
    visible: Arc<AtomicBool>,
    frame_wanted: Arc<AtomicBool>,
    canvases: Arc<Mutex<HashMap<u32, BoundCanvas>>>,
}

impl Handler {
    fn emit(&self, mut event: Value) {
        event["t"] = "views".into();
        event["id"] = self.id.clone().into();
        event["gen"] = self.generation.into();
        self.emit_line(line_of(&event));
    }

    fn emit_line(&self, line: Vec<u8>) {
        let mut held = self.gate.lock().unwrap_or_else(|e| e.into_inner());
        match held.as_mut() {
            Some(waiting) => waiting.push(line),
            None => send_line(line),
        }
    }

    fn posts_line(&self, posts: &[String]) -> Vec<u8> {
        let size = posts.iter().map(|p| p.len() + 1).sum::<usize>();
        let mut line = Vec::with_capacity(size + self.id.len() + 80);
        line.extend_from_slice(b"{\"kind\":\"posts\",\"posts\":[");
        let mut first = true;
        for post in posts {
            if post.is_empty() {
                continue;
            }
            if post.bytes().any(|b| b == b'\n' || b == b'\r') {
                match serde_json::from_str::<Value>(post) {
                    Ok(value) => {
                        if !first {
                            line.push(b',');
                        }
                        first = false;
                        let _ = serde_json::to_writer(&mut line, &value);
                    }
                    Err(_) => continue,
                }
            } else {
                if !first {
                    line.push(b',');
                }
                first = false;
                line.extend_from_slice(post.as_bytes());
            }
        }
        line.extend_from_slice(b"],\"t\":\"views\",\"id\":");
        let _ = serde_json::to_writer(&mut line, &self.id);
        let _ = writeln!(line, ",\"gen\":{}}}", self.generation);
        line
    }
}

fn line_of(event: &Value) -> Vec<u8> {
    let mut line = event.to_string().into_bytes();
    line.push(b'\n');
    line
}

fn send_line(line: Vec<u8>) {
    crate::to_host::push(line, None);
}

fn send_now(event: &Value) {
    send_line(line_of(event));
}

fn reply_now(rid: Option<u64>, result: Result<Value, String>) {
    match (rid, result) {
        (Some(rid), Ok(value)) => send_now(&json!({ "t": "reply", "rid": rid, "ok": true, "value": value })),
        (Some(rid), Err(error)) => send_now(&json!({ "t": "reply", "rid": rid, "ok": false, "error": error })),
        (None, Err(e)) => eprintln!("stella-engine: command failed: {e}"),
        (None, Ok(_)) => {}
    }
}

fn open(gate: &Gate) {
    let mut held = gate.lock().unwrap_or_else(|e| e.into_inner());
    for line in held.take().unwrap_or_default() {
        send_line(line);
    }
}

pub fn take_fast(ops: &mut Vec<crate::protocol::Op>) {
    ops.retain(|op| {
        let crate::protocol::Op::Cmd(v) = op else { return true };
        let Some(cmd) = v.get("cmd").and_then(|c| c.as_str()) else { return true };
        let rid = v.get("rid").and_then(|r| r.as_u64());
        match cmd {
            "views.frame" => {
                want_frame();
                reply_now(rid, Ok(Value::Null));
                false
            }
            "views.start" => {
                match start_request(v) {
                    Ok(request) => starter(Start { rid, ..request }),
                    Err(error) => reply_now(rid, Err(error)),
                }
                false
            }
            "views.prelude" => {
                reply_now(rid, register(v));
                false
            }
            "views.deliver" | "views.stop" | "views.pause" | "views.resume" | "views.visible" | "views.bindCanvas" | "views.unbindCanvas" => {
                reply_now(rid, run_command(cmd, v));
                false
            }
            _ => true,
        }
    });
}

impl LiveHandler for Handler {
    fn on_posts(&self, messages_json: Vec<String>) {
        let mut maybe_frame = false;
        let mut maybe_canvas = false;
        for post in &messages_json {
            if self.native_raf && post.len() < 48 && post.contains("\"t\":\"frame\"") {
                maybe_frame = true;
            } else if post.contains("\"t\":\"canvas\"") {
                maybe_canvas = true;
            }
        }
        if !maybe_frame && !maybe_canvas {
            self.emit_line(self.posts_line(&messages_json));
            return;
        }
        let bound_snapshot = if maybe_canvas {
            let guard = self.canvases.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_empty() { None } else { Some(guard.clone()) }
        } else {
            None
        };
        if !maybe_frame && bound_snapshot.is_none() {
            self.emit_line(self.posts_line(&messages_json));
            return;
        }
        let mut forwarded: Vec<String> = Vec::new();
        let mut shapes_to_push: Vec<(u32, rune::Shape)> = Vec::new();
        let mut arm_frame = false;
        for post in messages_json {
            if self.native_raf && is_frame_post(&post) {
                arm_frame = true;
                continue;
            }
            if let Some(ref bound_map) = bound_snapshot
                && post.contains("\"t\":\"canvas\"")
                && let Some(updates) = try_direct_canvas_post(&post, bound_map)
            {
                shapes_to_push.extend(updates);
                continue;
            }
            forwarded.push(post);
        }
        let mut wake = false;
        if !shapes_to_push.is_empty() {
            let mut pending = PENDING_SHAPES.lock().unwrap_or_else(|e| e.into_inner());
            let map = pending.get_or_insert_with(HashMap::new);
            for (node_id, shape) in shapes_to_push {
                map.insert(node_id, shape);
            }
            wake = true;
        }
        if arm_frame {
            self.frame_wanted.store(true, Ordering::SeqCst);
            if self.visible.load(Ordering::SeqCst) {
                NATIVE_FRAME_WANTED.store(true, Ordering::SeqCst);
                wake = true;
            }
        }
        if wake {
            crate::windows::wake_all();
        }
        if !forwarded.is_empty() {
            self.emit_line(self.posts_line(&forwarded));
        }
    }
    fn on_posts_bytes(&self, _messages: Vec<Vec<u8>>) {}
    fn on_warning(&self, message: String) {
        self.emit(json!({ "kind": "warning", "message": message }));
    }
    fn on_exit(&self, exit: LiveExit) {
        let event = match exit {
            LiveExit::Finished { .. } => json!({ "kind": "exit", "exit": "finished" }),
            LiveExit::Failed { error } => json!({ "kind": "exit", "exit": "failed", "message": message(&error) }),
            LiveExit::Stopped => json!({ "kind": "exit", "exit": "stopped" }),
        };
        let generation = self.generation;
        with_runs(|runs| {
            if runs.get(&self.id).is_some_and(|r| r.generation == generation) {
                runs.remove(&self.id);
            }
        });
        crate::trim::schedule();
        self.emit(event);
    }
    fn on_gpu_canvas(&self, _key: Option<String>, _state: GpuCanvasState) {}
}

fn message(error: &PsychoScriptError) -> String {
    match error {
        PsychoScriptError::Syntax { reason, .. } | PsychoScriptError::Runtime { reason, .. } => reason.clone(),
        PsychoScriptError::Timeout { timeout_ms, .. } => format!("The view computed for more than {timeout_ms} ms without waiting"),
        PsychoScriptError::SliceBudget { budget_ms, .. } => format!("The view computed for more than {budget_ms} ms without waiting"),
        PsychoScriptError::MemoryLimitExceeded { max_heap_bytes, .. } => {
            format!("The view used more than {} MB of memory", max_heap_bytes / (1024 * 1024))
        }
        other => format!("{other:?}"),
    }
}

fn id_of(v: &Value) -> Result<String, String> {
    v.get("id").and_then(|x| x.as_str()).map(str::to_owned).ok_or_else(|| "views: missing id".to_owned())
}

pub fn command(cmd: &str, rid: Option<u64>, v: &Value) {
    if cmd == "views.prelude" {
        reply_now(rid, register(v));
        return;
    }
    if cmd == "views.start" {
        match start_request(v) {
            Ok(request) => starter(Start { rid, ..request }),
            Err(error) => reply_now(rid, Err(error)),
        }
        return;
    }
    reply_now(rid, run_command(cmd, v));
}

fn run_command(cmd: &str, v: &Value) -> Result<Value, String> {
    match cmd {
        "views.deliver" => deliver(v),
        "views.stop" => id_of(v).map(|id| {
            forget_start(&id);
            if let Some(run) = with_runs(|runs| runs.remove(&id)) {
                run.live.stop();
                crate::trim::schedule();
            }
            Value::Null
        }),
        "views.pause" | "views.resume" => id_of(v).and_then(|id| {
            let live = with_runs(|runs| runs.get(&id).map(|r| r.live.clone()));
            let Some(live) = live else { return Ok(Value::Bool(false)) };
            let r = if cmd == "views.pause" { live.pause() } else { live.resume() };
            r.map(|_| Value::Bool(true)).map_err(|e| message(&e))
        }),
        "views.visible" => set_visible(v),
        "views.bindCanvas" => bind_canvas(v),
        "views.unbindCanvas" => unbind_canvas(v),
        _ => Err(format!("{cmd}: unknown views command")),
    }
}

struct Start {
    rid: Option<u64>,
    id: String,
    prelude: Option<Arc<Prelude>>,
    program: String,
    size: Size,
    input: String,
    options: LiveOptions,
    generation: u64,
    native_raf: bool,
    visible: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
struct Size {
    prelude: u64,
    max: Option<u64>,
}

static STARTING: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

fn with_starting<R>(f: impl FnOnce(&mut HashMap<String, u64>) -> R) -> R {
    let mut guard = STARTING.lock().unwrap_or_else(|e| e.into_inner());
    f(guard.get_or_insert_with(HashMap::new))
}

fn forget_start(id: &str) {
    with_starting(|starting| starting.remove(id));
}

fn start_request(v: &Value) -> Result<Start, String> {
    let id = id_of(v)?;
    let program = v.get("program").and_then(|x| x.as_str()).ok_or("views.start: missing program")?.to_owned();
    let prelude = match v.get("prelude").and_then(|x| x.as_str()) {
        Some(key) => Some(prelude_of(key).ok_or_else(|| format!("views.start: unknown prelude {key}"))?),
        None => None,
    };
    let input = v.get("input").cloned().unwrap_or(Value::Null).to_string();
    let size = Size {
        prelude: v.get("preludeBytes").and_then(|x| x.as_u64()).unwrap_or(0),
        max: v.get("maxProgramBytes").and_then(|x| x.as_u64()).filter(|&n| n > 0),
    };
    let options = LiveOptions {
        slice_budget_ms: v.get("sliceMs").and_then(|x| x.as_u64()).unwrap_or(100),
        https_hosts: None,
        allow_local_network: false,
        max_heap_bytes: Some(v.get("heapBytes").and_then(|x| x.as_u64()).unwrap_or(64 * 1024 * 1024)),
        ..LiveOptions::default()
    };
    let native_raf = v.get("nativeRaf").and_then(|x| x.as_bool()).unwrap_or(false);
    let visible = v.get("visible").and_then(|x| x.as_bool()).unwrap_or(false);
    let generation = GENERATION.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    with_starting(|starting| starting.insert(id.clone(), generation));
    Ok(Start { rid: None, id, prelude, program, size, input, options, generation, native_raf, visible })
}

struct StartPoolState {
    queue: VecDeque<Start>,
    workers: usize,
    busy: usize,
}

struct StartPool {
    state: Mutex<StartPoolState>,
    cv: Condvar,
}

const MAX_START_WORKERS: usize = 4;

fn starter(start: Start) {
    static POOL: std::sync::OnceLock<Arc<StartPool>> = std::sync::OnceLock::new();
    let pool = POOL.get_or_init(|| {
        Arc::new(StartPool {
            state: Mutex::new(StartPoolState {
                queue: VecDeque::new(),
                workers: 0,
                busy: 0,
            }),
            cv: Condvar::new(),
        })
    });
    let max_workers = std::thread::available_parallelism()
        .map(|n| n.get().min(MAX_START_WORKERS))
        .unwrap_or(2)
        .max(1);
    let spawn_idx = {
        let mut s = pool.state.lock().unwrap_or_else(|e| e.into_inner());
        s.queue.push_back(start);
        if s.workers < max_workers && s.busy + s.queue.len() > s.workers {
            let idx = s.workers;
            s.workers += 1;
            Some(idx)
        } else {
            None
        }
    };
    if let Some(idx) = spawn_idx {
        let p = pool.clone();
        let spawned = std::thread::Builder::new()
            .name(format!("views-start-{idx}"))
            .spawn(move || loop {
                let job = {
                    let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
                    loop {
                        if let Some(job) = s.queue.pop_front() {
                            s.busy += 1;
                            break job;
                        }
                        s = p.cv.wait(s).unwrap_or_else(|e| e.into_inner());
                    }
                };
                finish_start(job);
                let mut s = p.state.lock().unwrap_or_else(|e| e.into_inner());
                s.busy = s.busy.saturating_sub(1);
            });
        if spawned.is_err() {
            let fallback = {
                let mut s = pool.state.lock().unwrap_or_else(|e| e.into_inner());
                s.workers = s.workers.saturating_sub(1);
                if s.workers == 0 {
                    s.queue.pop_front()
                } else {
                    None
                }
            };
            if let Some(job) = fallback {
                finish_start(job);
                return;
            }
        }
    }
    pool.cv.notify_one();
}

fn finish_start(start: Start) {
    let Start { rid, id, prelude, program, size, input, options, generation, native_raf, visible } = start;
    let still_current = with_starting(|starting| starting.get(&id) == Some(&generation));
    if !still_current {
        reply_now(rid, Ok(json!({ "gen": generation })));
        return;
    }
    let result = compiled(prelude, program, size).and_then(|compiled| {
        if !with_starting(|starting| starting.get(&id) == Some(&generation)) {
            return Ok((json!({ "gen": generation }), Arc::new(Mutex::new(None))));
        }
        let gate: Gate = Arc::new(Mutex::new(Some(Vec::new())));
        let visible_flag = Arc::new(AtomicBool::new(visible));
        let frame_wanted = Arc::new(AtomicBool::new(false));
        let canvases = Arc::new(Mutex::new(HashMap::new()));
        let handler = Handler {
            id: id.clone(),
            generation,
            gate: gate.clone(),
            native_raf,
            visible: visible_flag.clone(),
            frame_wanted: frame_wanted.clone(),
            canvases: canvases.clone(),
        };
        let live = compiled.start_live(input, Box::new(handler), options, None, None).map_err(|e| message(&e))?;
        let live_too = live.clone();
        let wake_frame = visible_flag.clone();
        let wake_wanted = frame_wanted.clone();
        let (current, previous) = with_runs(|runs| {
            let current = with_starting(|starting| {
                let newest = starting.get(&id) == Some(&generation);
                if newest {
                    starting.remove(&id);
                }
                newest
            });
            (
                current,
                if current {
                    runs.insert(
                        id.clone(),
                        Run {
                            live,
                            generation,
                            native_raf,
                            visible: visible_flag,
                            frame_wanted,
                            last_frame_ms: None,
                            canvases,
                        },
                    )
                } else {
                    None
                },
            )
        });
        if let Some(previous) = previous {
            previous.live.stop();
        }
        if !current {
            live_too.stop();
        } else if native_raf && wake_frame.load(Ordering::SeqCst) && wake_wanted.load(Ordering::SeqCst) {
            NATIVE_FRAME_WANTED.store(true, Ordering::SeqCst);
            crate::windows::wake_all();
        }
        Ok((json!({ "gen": generation }), gate))
    });
    match result {
        Ok((value, gate)) => {
            reply_now(rid, Ok(value));
            open(&gate);
        }
        Err(error) => {
            with_starting(|starting| {
                if starting.get(&id) == Some(&generation) {
                    starting.remove(&id);
                }
            });
            reply_now(rid, Err(error));
        }
    }
}

struct Prelude {
    key: String,
    text: Arc<str>,
    probe: String,
    warming: std::sync::atomic::AtomicBool,
    ready: (Mutex<bool>, Condvar),
}

static PRELUDES: Mutex<Vec<Arc<Prelude>>> = Mutex::new(Vec::new());
const PRELUDES_KEPT: usize = 4;
const PRELUDE_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

fn prelude_of(key: &str) -> Option<Arc<Prelude>> {
    PRELUDES.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|p| p.key == key).cloned()
}

fn register(v: &Value) -> Result<Value, String> {
    let key = v.get("key").and_then(|x| x.as_str()).filter(|k| !k.is_empty()).ok_or("views.prelude: missing key")?;
    let text = v.get("text").and_then(|x| x.as_str()).ok_or("views.prelude: missing text")?;
    let probe = v.get("probe").and_then(|x| x.as_str()).unwrap_or("").to_owned();
    if let Some(dir) = v.get("cacheDir").and_then(|x| x.as_str()).filter(|d| !d.is_empty()) {
        disk::configure(dir);
    }
    {
        let mut kept = PRELUDES.lock().unwrap_or_else(|e| e.into_inner());
        match kept.iter().position(|p| p.key == key) {
            Some(at) if &*kept[at].text == text => {}
            Some(_) => return Err(format!("views.prelude: {key} is registered with another text")),
            None => {
                let prelude = Arc::new(Prelude {
                    key: key.to_owned(),
                    text: Arc::from(text),
                    probe,
                    warming: std::sync::atomic::AtomicBool::new(false),
                    ready: (Mutex::new(false), Condvar::new()),
                });
                kept.push(prelude);
                if kept.len() > PRELUDES_KEPT {
                    kept.remove(0);
                }
            }
        }
    }
    Ok(Value::Null)
}

/// Compiles (or loads from disk) a prelude the first time a view needs it: psychoscript keeps a
/// compiled prelude for the rest of the process, so it is made only once views are in use.
fn ensure_warm(prelude: &Prelude) {
    if prelude.warming.swap(true, std::sync::atomic::Ordering::AcqRel) {
        wait_ready(prelude);
    } else {
        warm(prelude);
    }
}

fn warm(prelude: &Prelude) {
    let started = std::time::Instant::now();
    let program = format!("{}{}", prelude.text, prelude.probe);
    let name = disk::prelude_name(&prelude.text);
    let imported = disk::read(&name).is_some_and(|bytes| match disk::import_prelude(&bytes, &program) {
        Ok(_) => true,
        Err(error) => {
            eprintln!("stella-engine: views: compiled runtime on disk not used ({error})");
            disk::remove(&name);
            false
        }
    });
    if !imported
        && Program::with_prelude(program.clone(), prelude.text.len() as u64, None, "__input".to_owned()).is_ok()
        && let Some(bytes) = disk::export_prelude(&program)
    {
        disk::write(&name, &bytes);
    }
    crate::metrics::METRICS.lock().unwrap_or_else(|e| e.into_inner()).log(serde_json::json!({ "metric": "views_prelude_warm", "ms": started.elapsed().as_secs_f64() * 1e3, "fromDisk": imported, "at": crate::metrics::epoch_ms() }));
    set_ready(prelude);
}

fn set_ready(prelude: &Prelude) {
    *prelude.ready.0.lock().unwrap_or_else(|e| e.into_inner()) = true;
    prelude.ready.1.notify_all();
}

fn wait_ready(prelude: &Prelude) {
    let mut ready = prelude.ready.0.lock().unwrap_or_else(|e| e.into_inner());
    let until = std::time::Instant::now() + PRELUDE_WAIT;
    while !*ready {
        let left = until.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return;
        }
        ready = prelude.ready.1.wait_timeout(ready, left).unwrap_or_else(|e| e.into_inner()).0;
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct Key {
    hash: u64,
    prelude: Option<String>,
    text: String,
    size: Size,
}

impl Key {
    fn new(prelude: Option<&Prelude>, text: String, size: Size) -> Key {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        prelude.map(|p| p.key.as_str()).hash(&mut h);
        text.len().hash(&mut h);
        text.as_bytes().hash(&mut h);
        size.hash(&mut h);
        Key { hash: h.finish(), prelude: prelude.map(|p| p.key.clone()), text, size }
    }
}

static COMPILED: Mutex<Vec<(Key, Arc<Program>)>> = Mutex::new(Vec::new());
const COMPILED_KEPT: usize = 32;
const COMPILED_KEPT_BYTES: usize = 16 * 1024 * 1024;

struct InFlightCompile {
    result: Mutex<Option<Result<Arc<Program>, String>>>,
    cv: Condvar,
}

static IN_FLIGHT: Mutex<Option<HashMap<Key, Arc<InFlightCompile>>>> = Mutex::new(None);

fn lookup_compiled(kept: &mut Vec<(Key, Arc<Program>)>, key: &Key) -> Option<Arc<Program>> {
    let at = kept.iter().position(|(k, _)| k == key)?;
    let hit = kept.remove(at);
    let compiled = hit.1.clone();
    kept.push(hit);
    Some(compiled)
}

fn compiled(prelude: Option<Arc<Prelude>>, program: String, size: Size) -> Result<Arc<Program>, String> {
    let key = Key::new(prelude.as_deref(), program, size);
    {
        let mut kept = COMPILED.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = lookup_compiled(&mut kept, &key) {
            return Ok(hit);
        }
    }
    enum Role {
        Leader(Arc<InFlightCompile>),
        Waiter(Arc<InFlightCompile>),
    }
    let role = {
        let mut map_guard = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
        {
            let mut kept = COMPILED.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(hit) = lookup_compiled(&mut kept, &key) {
                return Ok(hit);
            }
        }
        let map = map_guard.get_or_insert_with(HashMap::new);
        if let Some(existing) = map.get(&key) {
            Role::Waiter(existing.clone())
        } else {
            let slot = Arc::new(InFlightCompile { result: Mutex::new(None), cv: Condvar::new() });
            map.insert(key.clone(), slot.clone());
            Role::Leader(slot)
        }
    };
    match role {
        Role::Waiter(slot) => {
            let mut res = slot.result.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if let Some(done) = res.as_ref() {
                    return done.clone();
                }
                res = slot.cv.wait(res).unwrap_or_else(|e| e.into_inner());
            }
        }
        Role::Leader(slot) => {
            struct Guard {
                key: Option<Key>,
                slot: Arc<InFlightCompile>,
            }
            impl Drop for Guard {
                fn drop(&mut self) {
                    if let Some(k) = self.key.take() {
                        let mut map_guard = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(map) = map_guard.as_mut() {
                            map.remove(&k);
                        }
                        let mut res = self.slot.result.lock().unwrap_or_else(|e| e.into_inner());
                        if res.is_none() {
                            *res = Some(Err("views.start: compilation aborted".to_owned()));
                        }
                        self.slot.cv.notify_all();
                    }
                }
            }
            let mut guard = Guard { key: Some(key.clone()), slot: slot.clone() };
            let outcome = compile(prelude.as_deref(), &key).map(Arc::new);
            let published = match outcome {
                Ok(compiled) => {
                    let mut kept = COMPILED.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(existing) = lookup_compiled(&mut kept, &key) {
                        Ok(existing)
                    } else {
                        kept.push((key.clone(), compiled.clone()));
                        let mut bytes: usize = kept.iter().map(|(k, _)| k.text.len()).sum();
                        while kept.len() > COMPILED_KEPT || (bytes > COMPILED_KEPT_BYTES && kept.len() > 1) {
                            bytes -= kept.remove(0).0.text.len();
                        }
                        Ok(compiled)
                    }
                }
                Err(err) => Err(err),
            };
            {
                let mut map_guard = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
                if let (Some(map), Some(k)) = (map_guard.as_mut(), guard.key.take()) {
                    map.remove(&k);
                }
            }
            {
                let mut res = slot.result.lock().unwrap_or_else(|e| e.into_inner());
                *res = Some(published.clone());
                slot.cv.notify_all();
            }
            published
        }
    }
}

const DEFAULT_MAX_PROGRAM_BYTES: u64 = 256 << 10;

fn compile(prelude: Option<&Prelude>, key: &Key) -> Result<Program, String> {
    let Some(prelude) = prelude else {
        let program = key.text.clone();
        return match key.size {
            Size { prelude: 0, max: None } => Program::new(program, "__input".to_owned()),
            Size { prelude, max } => Program::with_prelude(program, prelude, max, "__input".to_owned()),
        }
        .map_err(|e| message(&e));
    };
    ensure_warm(prelude);
    let mut program = String::with_capacity(prelude.text.len() + key.text.len());
    program.push_str(&prelude.text);
    program.push_str(&key.text);
    let name = disk::program_name(&prelude.key, &key.text, key.size);
    let fits = key.text.len() as u64 <= key.size.max.unwrap_or(DEFAULT_MAX_PROGRAM_BYTES);
    if fits && let Some(bytes) = disk::read(&name) {
        match disk::program_from(&program, &bytes) {
            Ok(compiled) => return Ok(compiled),
            Err(_) => disk::remove(&name),
        }
    }
    let compiled = Program::with_prelude(program, prelude.text.len() as u64, key.size.max, "__input".to_owned()).map_err(|e| message(&e))?;
    if fits
        && disk::on()
        && let Some(bytes) = disk::program_bytes(&compiled)
    {
        disk::write(&name, &bytes);
    }
    Ok(compiled)
}

#[cfg(feature = "views-bytecode-cache")]
mod disk {
    use std::hash::{Hash, Hasher};
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::{Program, Size};

    pub(super) fn import_prelude(bytes: &[u8], program: &str) -> Result<(), String> {
        psychoscript_mobile::prelude_import(bytes, program).map(|_| ())
    }

    pub(super) fn export_prelude(program: &str) -> Option<Vec<u8>> {
        psychoscript_mobile::prelude_export(program)
    }

    pub(super) fn program_from(program: &str, bytes: &[u8]) -> Result<Program, String> {
        Program::from_bytes(program.to_owned(), bytes, "__input".to_owned())
    }

    pub(super) fn program_bytes(program: &Program) -> Option<Vec<u8>> {
        program.to_bytes()
    }

    const LAYOUT: u32 = 1;
    const CAP: u64 = 32 << 20;
    const ENTRY_MAX: u64 = 4 << 20;
    const PREFIX: &str = "bytecode-";

    struct Cache {
        dir: PathBuf,
        total: Option<u64>,
    }

    static CACHE: Mutex<Option<Cache>> = Mutex::new(None);
    static WRITES: AtomicU64 = AtomicU64::new(0);

    fn lock() -> std::sync::MutexGuard<'static, Option<Cache>> {
        CACHE.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn configure(base: &str) {
        let mut cache = lock();
        if cache.is_some() {
            return;
        }
        let base = PathBuf::from(base);
        let exe = std::env::current_exe()
            .and_then(std::fs::metadata)
            .map(|m| {
                let at = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos());
                fnv(&[&m.len().to_le_bytes(), &at.to_le_bytes()])
            })
            .unwrap_or(0);
        let name = format!("{PREFIX}{:016x}-{:08x}-{LAYOUT}", psychoscript_mobile::bytecode_build_id(), exe as u32);
        let dir = base.join(&name);
        *cache = Some(Cache { dir, total: None });
        drop(cache);
        let _ = std::thread::Builder::new().name("views-cache-sweep".into()).spawn(move || {
            let Ok(entries) = std::fs::read_dir(&base) else { return };
            for entry in entries.flatten() {
                let file = entry.file_name();
                let file = file.to_string_lossy();
                if file.starts_with(PREFIX) && file != name.as_str() {
                    let _ = std::fs::remove_dir_all(entry.path());
                }
            }
        });
    }

    pub(super) fn on() -> bool {
        lock().is_some()
    }

    fn dir() -> Option<PathBuf> {
        lock().as_ref().map(|c| c.dir.clone())
    }

    fn fnv(parts: &[&[u8]]) -> u64 {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for part in parts {
            for &b in (part.len() as u64).to_le_bytes().iter().chain(part.iter()) {
                h = (h ^ b as u64).wrapping_mul(0x0100_0000_01b3);
            }
        }
        h
    }

    fn sip(parts: &[&[u8]]) -> u64 {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        for part in parts {
            part.hash(&mut h);
        }
        h.finish()
    }

    fn name(kind: &str, parts: &[&[u8]], ext: &str) -> String {
        format!("{kind}-{:016x}{:016x}.{ext}", fnv(parts), sip(parts))
    }

    pub(super) fn prelude_name(text: &str) -> String {
        name("p", &[text.as_bytes()], "pspx")
    }

    pub(super) fn program_name(prelude: &str, text: &str, size: Size) -> String {
        let limits = format!("{}:{:?}", size.prelude, size.max);
        name("v", &[prelude.as_bytes(), text.as_bytes(), limits.as_bytes()], "pstl")
    }

    pub(super) fn read(name: &str) -> Option<Vec<u8>> {
        use std::io::Read;
        let path = dir()?.join(name);
        let file = std::fs::File::open(&path).ok()?;
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.len() > ENTRY_MAX {
            return None;
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        file.take(ENTRY_MAX + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 > ENTRY_MAX {
            return None;
        }
        if let Ok(file) = std::fs::File::options().write(true).open(&path) {
            let _ = file.set_modified(std::time::SystemTime::now());
        }
        Some(bytes)
    }

    pub(super) fn remove(name: &str) {
        if let Some(dir) = dir() {
            let _ = std::fs::remove_file(dir.join(name));
        }
    }

    pub(super) fn write(name: &str, bytes: &[u8]) {
        let Some(dir) = dir() else { return };
        if bytes.len() as u64 > ENTRY_MAX || std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        let tmp = dir.join(format!(".{name}.{}.{}.tmp", std::process::id(), WRITES.fetch_add(1, Ordering::Relaxed)));
        if std::fs::write(&tmp, bytes).is_err() || std::fs::rename(&tmp, dir.join(name)).is_err() {
            let _ = std::fs::remove_file(&tmp);
            return;
        }
        let over = {
            let mut cache = lock();
            let Some(cache) = cache.as_mut() else { return };
            let total = match cache.total {
                Some(total) => total + bytes.len() as u64,
                None => files(&dir).iter().map(|f| f.1).sum(),
            };
            cache.total = Some(total);
            total > CAP
        };
        if over {
            evict(&dir);
        }
    }

    fn files(dir: &Path) -> Vec<(PathBuf, u64, std::time::SystemTime)> {
        let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
        entries
            .flatten()
            .filter_map(|e| {
                let meta = e.metadata().ok()?;
                meta.is_file().then(|| (e.path(), meta.len(), meta.modified().unwrap_or(std::time::UNIX_EPOCH)))
            })
            .collect()
    }

    fn evict(dir: &Path) {
        let mut all = files(dir);
        all.sort_by_key(|f| f.2);
        let mut total: u64 = all.iter().map(|f| f.1).sum();
        for (path, bytes, _) in all {
            if total <= CAP / 4 * 3 {
                break;
            }
            if std::fs::remove_file(&path).is_ok() {
                total -= bytes;
            }
        }
        if let Some(cache) = lock().as_mut() {
            cache.total = Some(total);
        }
    }
}
fn deliver(v: &Value) -> Result<Value, String> {
    let id = id_of(v)?;
    let live = with_runs(|runs| runs.get(&id).map(|r| r.live.clone())).ok_or_else(|| format!("views.deliver: no run {id}"))?;
    if let Some(messages) = v.get("messages").and_then(|m| m.as_array()) {
        for message in messages {
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            live.deliver_json(message).map_err(|e| message_of(&e))?;
            #[cfg(any(target_os = "ios", target_os = "android"))]
            live.deliver(message.to_string()).map_err(|e| message_of(&e))?;
        }
    }
    Ok(Value::Null)
}

#[cfg(not(feature = "views-bytecode-cache"))]
mod disk {
    use super::{Program, Size};

    pub(super) fn configure(_base: &str) {}
    pub(super) fn on() -> bool {
        false
    }
    pub(super) fn prelude_name(_text: &str) -> String {
        String::new()
    }
    pub(super) fn program_name(_prelude: &str, _text: &str, _size: Size) -> String {
        String::new()
    }
    pub(super) fn read(_name: &str) -> Option<Vec<u8>> {
        None
    }
    pub(super) fn remove(_name: &str) {}
    pub(super) fn write(_name: &str, _bytes: &[u8]) {}
    pub(super) fn import_prelude(_bytes: &[u8], _program: &str) -> Result<(), String> {
        Err("no bytecode cache".into())
    }
    pub(super) fn export_prelude(_program: &str) -> Option<Vec<u8>> {
        None
    }
    pub(super) fn program_from(_program: &str, _bytes: &[u8]) -> Result<Program, String> {
        Err("no bytecode cache".into())
    }
    pub(super) fn program_bytes(_program: &Program) -> Option<Vec<u8>> {
        None
    }
}

fn message_of(error: &PsychoScriptError) -> String {
    message(error)
}

#[allow(dead_code)]
pub fn stop_all() {
    with_starting(|starting| starting.clear());
    let runs: Vec<Run> = with_runs(|runs| runs.drain().map(|(_, r)| r).collect());
    for run in runs {
        run.live.stop();
    }
}

static FRAME_WANTED: AtomicBool = AtomicBool::new(false);

pub fn want_frame() {
    if !FRAME_WANTED.swap(true, Ordering::SeqCst) {
        crate::windows::wake_all();
    }
}

fn set_visible(v: &Value) -> Result<Value, String> {
    let id = id_of(v)?;
    let visible = v.get("visible").and_then(|x| x.as_bool()).unwrap_or(false);
    let wake = with_runs(|runs| {
        let Some(run) = runs.get_mut(&id) else { return false };
        run.visible.store(visible, Ordering::SeqCst);
        if !visible {
            run.last_frame_ms = None;
            return false;
        }
        run.native_raf && run.frame_wanted.load(Ordering::SeqCst)
    });
    if wake {
        NATIVE_FRAME_WANTED.store(true, Ordering::SeqCst);
        crate::windows::wake_all();
    }
    Ok(Value::Null)
}

fn bind_canvas(v: &Value) -> Result<Value, String> {
    let id = id_of(v)?;
    let cid = v.get("cid").and_then(|x| x.as_u64()).ok_or("views.bindCanvas: missing cid")? as u32;
    let node_id = v.get("nodeId").and_then(|x| x.as_u64()).ok_or("views.bindCanvas: missing nodeId")? as u32;
    let w = v.get("w").and_then(|x| x.as_f64()).unwrap_or(300.0) as f32;
    let h = v.get("h").and_then(|x| x.as_f64()).unwrap_or(150.0) as f32;
    let has_bg = v.get("hasBg").and_then(|x| x.as_bool()).unwrap_or(false);
    let mut palette = HashMap::new();
    if let Some(obj) = v.get("palette").and_then(|x| x.as_object()) {
        for (k, val) in obj {
            if let Some(s) = val.as_str()
                && let Some(c) = crate::props::parse_color(s)
            {
                palette.insert(k.clone(), c);
            }
        }
    }
    let text_color = v
        .get("textColor")
        .and_then(|x| x.as_str())
        .and_then(crate::props::parse_color)
        .or_else(|| palette.get("text").copied())
        .unwrap_or(rune::Color::WHITE);
    let canvases = with_runs(|runs| runs.get(&id).map(|r| r.canvases.clone()));
    if let Some(canvases) = canvases {
        canvases.lock().unwrap_or_else(|e| e.into_inner()).insert(
            cid,
            BoundCanvas { node_id, w, h, palette, text_color, has_bg },
        );
    }
    Ok(Value::Null)
}

fn unbind_canvas(v: &Value) -> Result<Value, String> {
    let id = id_of(v)?;
    let cid = v.get("cid").and_then(|x| x.as_u64()).ok_or("views.unbindCanvas: missing cid")? as u32;
    let canvases = with_runs(|runs| runs.get(&id).map(|r| r.canvases.clone()));
    if let Some(canvases) = canvases {
        canvases.lock().unwrap_or_else(|e| e.into_inner()).remove(&cid);
    }
    Ok(Value::Null)
}

fn is_frame_post(post: &str) -> bool {
    let trimmed = post.trim();
    if trimmed == "{\"t\":\"frame\"}" {
        return true;
    }
    if trimmed.len() >= 48 || !trimmed.contains("\"frame\"") {
        return false;
    }
    serde_json::from_str::<Value>(trimmed)
        .ok()
        .and_then(|v| v.get("t").and_then(|t| t.as_str()).map(|t| t == "frame"))
        .unwrap_or(false)
}

fn try_direct_canvas_post(post: &str, bound_map: &HashMap<u32, BoundCanvas>) -> Option<Vec<(u32, rune::Shape)>> {
    let val: Value = serde_json::from_str(post).ok()?;
    if val.get("t").and_then(|t| t.as_str()) != Some("canvas") {
        return None;
    }
    let patches = val.get("c")?.as_array()?;
    if patches.is_empty() {
        return Some(Vec::new());
    }
    let mut updates = Vec::with_capacity(patches.len());
    for patch in patches {
        let pair = patch.as_array()?;
        if pair.len() < 2 {
            return None;
        }
        let cid = pair[0].as_u64()? as u32;
        let bound = bound_map.get(&cid)?;
        let shape = build_compact_canvas_shape(&pair[1], bound)?;
        updates.push((bound.node_id, shape));
    }
    Some(updates)
}

#[derive(Clone, Copy)]
struct ResolvedStyle {
    fill: Option<rune::Color>,
    stroke: Option<rune::Color>,
    width: f32,
    opacity: f32,
    cap: rune::LineCap,
    radius: f32,
}

fn resolve_canvas_color(val: &Value, palette: &HashMap<String, rune::Color>) -> Option<Option<rune::Color>> {
    if val.is_null() {
        return Some(None);
    }
    let s = val.as_str()?;
    if s.is_empty() {
        return Some(None);
    }
    if let Some(&c) = palette.get(s) {
        return Some(Some(c));
    }
    crate::props::parse_color(s).map(Some)
}

fn resolve_canvas_style(
    val: &Value,
    palette: &HashMap<String, rune::Color>,
    default_stroke: Option<rune::Color>,
) -> Option<ResolvedStyle> {
    let obj = val.as_object()?;
    let fill = match obj.get("fill") {
        Some(v) => resolve_canvas_color(v, palette)?,
        None => None,
    };
    let stroke = match obj.get("stroke") {
        Some(v) => resolve_canvas_color(v, palette)?.or(default_stroke),
        None => default_stroke,
    };
    let width = obj.get("width").and_then(|v| v.as_f64()).unwrap_or(1.0) as f32;
    let opacity = obj.get("opacity").and_then(|v| v.as_f64()).unwrap_or(1.0) as f32;
    let cap = if obj.get("cap").and_then(|v| v.as_str()) == Some("round") {
        rune::LineCap::Round
    } else {
        rune::LineCap::Butt
    };
    let radius = obj.get("radius").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
    Some(ResolvedStyle { fill, stroke, width, opacity, cap, radius })
}

fn build_ellipse_points(
    m: [f32; 6],
    ident: bool,
    cx: f32,
    cy: f32,
    rx: f32,
    ry: f32,
    scale: f32,
) -> Vec<[f32; 2]> {
    let max_r = rx.abs().max(ry.abs()) * scale;
    let segs: usize = if max_r <= 3.0 {
        12
    } else if max_r <= 10.0 {
        20
    } else if max_r <= 28.0 {
        32
    } else {
        40
    };
    let mut pts = Vec::with_capacity(segs);
    let step = std::f32::consts::TAU / (segs as f32);
    for i in 0..segs {
        let t = (i as f32) * step;
        let px = cx + rx * t.cos();
        let py = cy + ry * t.sin();
        if ident {
            pts.push([px, py]);
        } else {
            pts.push([m[0] * px + m[2] * py + m[4], m[1] * px + m[3] * py + m[5]]);
        }
    }
    pts
}

fn build_rounded_rect_points(
    m: [f32; 6],
    ident: bool,
    x: f32,
    y: f32,
    rw: f32,
    rh: f32,
    rad: f32,
) -> Vec<[f32; 2]> {
    let r = rad.min(rw * 0.5).min(rh * 0.5).max(0.0);
    let xform = |px: f32, py: f32| -> [f32; 2] {
        if ident { [px, py] } else { [m[0] * px + m[2] * py + m[4], m[1] * px + m[3] * py + m[5]] }
    };
    if r <= 0.01 {
        return vec![xform(x, y), xform(x + rw, y), xform(x + rw, y + rh), xform(x, y + rh)];
    }
    const ARC_STEPS: usize = 5;
    let mut pts = Vec::with_capacity((ARC_STEPS + 1) * 4);
    let corners = [
        (x + rw - r, y + r, -std::f32::consts::FRAC_PI_2, 0.0),
        (x + rw - r, y + rh - r, 0.0, std::f32::consts::FRAC_PI_2),
        (x + r, y + rh - r, std::f32::consts::FRAC_PI_2, std::f32::consts::PI),
        (x + r, y + r, std::f32::consts::PI, std::f32::consts::PI + std::f32::consts::FRAC_PI_2),
    ];
    for (cx, cy, a0, a1) in corners {
        for s in 0..=ARC_STEPS {
            let t = a0 + (a1 - a0) * (s as f32 / ARC_STEPS as f32);
            pts.push(xform(cx + r * t.cos(), cy + r * t.sin()));
        }
    }
    pts
}

fn build_compact_canvas_shape(raw: &Value, bound: &BoundCanvas) -> Option<rune::Shape> {
    if raw.get("$").and_then(|v| v.as_i64()) != Some(2) {
        return None;
    }
    let a = raw.get("a")?.as_array()?;
    let pool = raw.get("p").and_then(|v| v.as_array());
    let pool_len = pool.map_or(0, |p| p.len());

    // Cache resolved pool colors & styles across the frame
    let mut color_cache: Vec<Option<Option<rune::Color>>> = vec![None; pool_len];
    let mut style_cache: Vec<Option<ResolvedStyle>> = vec![None; pool_len];
    let mut line_style_cache: Vec<Option<ResolvedStyle>> = vec![None; pool_len];

    let mut shape = rune::Shape::new();
    let mut m: [f32; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    let mut ident = true;
    let mut alpha: f32 = 1.0;
    let mut stack: Vec<([f32; 6], f32)> = Vec::new();

    let scale_of = |m: [f32; 6], ident: bool| -> f32 {
        if ident { 1.0 } else { (m[0] * m[3] - m[1] * m[2]).abs().sqrt() }
    };

    let mul = |m: &mut [f32; 6], ident: &mut bool, n0: f32, n1: f32, n2: f32, n3: f32, n4: f32, n5: f32| {
        let a0 = m[0] * n0 + m[2] * n1;
        let a1 = m[1] * n0 + m[3] * n1;
        let a2 = m[0] * n2 + m[2] * n3;
        let a3 = m[1] * n2 + m[3] * n3;
        let a4 = m[0] * n4 + m[2] * n5 + m[4];
        let a5 = m[1] * n4 + m[3] * n5 + m[5];
        *m = [a0, a1, a2, a3, a4, a5];
        *ident = a0 == 1.0 && a1 == 0.0 && a2 == 0.0 && a3 == 1.0 && a4 == 0.0 && a5 == 0.0;
    };

    let mut i = 0usize;
    let len = a.len();
    let next_f = |i: &mut usize| -> Option<f32> {
        let v = a.get(*i)?.as_f64()? as f32;
        *i += 1;
        Some(v)
    };
    let next_i = |i: &mut usize| -> Option<i64> {
        let v = a.get(*i)?.as_i64()?;
        *i += 1;
        Some(v)
    };

    while i < len {
        let op = next_i(&mut i)?;
        match op {
            // 1: circleFill(cx, cy, r, colorIdx)
            1 => {
                let cx = next_f(&mut i)? * 0.01;
                let cy = next_f(&mut i)? * 0.01;
                let r = next_f(&mut i)? * 0.01;
                let idx = next_i(&mut i)?;
                let col = resolve_pool_color(idx, pool, &mut color_cache, &bound.palette)?;
                if let Some(c) = col
                    && r > 0.0
                {
                    let pts = build_ellipse_points(m, ident, cx, cy, r, r, scale_of(m, ident));
                    shape = shape.fill(pts, c.alpha(c.a * alpha));
                }
            }
            // 2: circle(cx, cy, r, styleIdx)
            2 => {
                let cx = next_f(&mut i)? * 0.01;
                let cy = next_f(&mut i)? * 0.01;
                let r = next_f(&mut i)? * 0.01;
                let s_idx = next_i(&mut i)?;
                let rs = resolve_pool_style(s_idx, pool, &mut style_cache, &bound.palette, None)?;
                if r > 0.0 {
                    let s = scale_of(m, ident);
                    let pts = build_ellipse_points(m, ident, cx, cy, r, r, s);
                    let op_a = (rs.opacity * alpha).clamp(0.0, 1.0);
                    if rs.fill.is_none() && rs.stroke.is_none() {
                        shape = shape.fill(pts, bound.text_color.alpha(bound.text_color.a * op_a));
                    } else {
                        if let Some(c) = rs.fill {
                            shape = shape.fill(pts.clone(), c.alpha(c.a * op_a));
                        }
                        if let Some(c) = rs.stroke {
                            shape = shape.stroke_with(pts, true, rs.width * s, rs.cap, c.alpha(c.a * op_a));
                        }
                    }
                }
            }
            // 3: rectFill(x, y, rw, rh, colorIdx)
            3 => {
                let x = next_f(&mut i)? * 0.01;
                let y = next_f(&mut i)? * 0.01;
                let rw = next_f(&mut i)? * 0.01;
                let rh = next_f(&mut i)? * 0.01;
                let idx = next_i(&mut i)?;
                let col = resolve_pool_color(idx, pool, &mut color_cache, &bound.palette)?;
                if let Some(c) = col
                    && rw > 0.0
                    && rh > 0.0
                {
                    let c = c.alpha(c.a * alpha);
                    if ident {
                        shape = shape.rect([x, y, rw, rh], c);
                    } else if m[1] == 0.0 && m[2] == 0.0 && m[0] > 0.0 && m[3] > 0.0 {
                        shape = shape.rect([m[0] * x + m[4], m[3] * y + m[5], rw * m[0], rh * m[3]], c);
                    } else {
                        let pts = build_rounded_rect_points(m, false, x, y, rw, rh, 0.0);
                        shape = shape.fill(pts, c);
                    }
                }
            }
            // 4: rect(x, y, rw, rh, styleIdx)
            4 => {
                let x = next_f(&mut i)? * 0.01;
                let y = next_f(&mut i)? * 0.01;
                let rw = next_f(&mut i)? * 0.01;
                let rh = next_f(&mut i)? * 0.01;
                let s_idx = next_i(&mut i)?;
                let rs = resolve_pool_style(s_idx, pool, &mut style_cache, &bound.palette, None)?;
                if rw > 0.0 && rh > 0.0 {
                    let s = scale_of(m, ident);
                    let op_a = (rs.opacity * alpha).clamp(0.0, 1.0);
                    let fill_col = if rs.fill.is_none() && rs.stroke.is_none() {
                        Some(bound.text_color)
                    } else {
                        rs.fill
                    };
                    if let Some(c) = fill_col {
                        let c = c.alpha(c.a * op_a);
                        if ident {
                            if rs.radius > 0.0 {
                                shape = shape.rounded_rect([x, y, rw, rh], rs.radius, c);
                            } else {
                                shape = shape.rect([x, y, rw, rh], c);
                            }
                        } else if m[1] == 0.0 && m[2] == 0.0 && m[0] > 0.0 && m[3] > 0.0 {
                            let rect = [m[0] * x + m[4], m[3] * y + m[5], rw * m[0], rh * m[3]];
                            if rs.radius > 0.0 {
                                shape = shape.rounded_rect(rect, rs.radius * s, c);
                            } else {
                                shape = shape.rect(rect, c);
                            }
                        } else {
                            let pts = build_rounded_rect_points(m, false, x, y, rw, rh, rs.radius);
                            shape = shape.fill(pts, c);
                        }
                    }
                    if let Some(c) = rs.stroke {
                        let pts = build_rounded_rect_points(m, ident, x, y, rw, rh, rs.radius);
                        shape = shape.stroke_with(pts, true, rs.width * s, rs.cap, c.alpha(c.a * op_a));
                    }
                }
            }
            // 5: ellipseFill(cx, cy, rx, ry, colorIdx)
            5 => {
                let cx = next_f(&mut i)? * 0.01;
                let cy = next_f(&mut i)? * 0.01;
                let rx = next_f(&mut i)? * 0.01;
                let ry = next_f(&mut i)? * 0.01;
                let idx = next_i(&mut i)?;
                let col = resolve_pool_color(idx, pool, &mut color_cache, &bound.palette)?;
                if let Some(c) = col
                    && rx > 0.0
                    && ry > 0.0
                {
                    let pts = build_ellipse_points(m, ident, cx, cy, rx, ry, scale_of(m, ident));
                    shape = shape.fill(pts, c.alpha(c.a * alpha));
                }
            }
            // 6: ellipse(cx, cy, rx, ry, styleIdx)
            6 => {
                let cx = next_f(&mut i)? * 0.01;
                let cy = next_f(&mut i)? * 0.01;
                let rx = next_f(&mut i)? * 0.01;
                let ry = next_f(&mut i)? * 0.01;
                let s_idx = next_i(&mut i)?;
                let rs = resolve_pool_style(s_idx, pool, &mut style_cache, &bound.palette, None)?;
                if rx > 0.0 && ry > 0.0 {
                    let s = scale_of(m, ident);
                    let pts = build_ellipse_points(m, ident, cx, cy, rx, ry, s);
                    let op_a = (rs.opacity * alpha).clamp(0.0, 1.0);
                    if rs.fill.is_none() && rs.stroke.is_none() {
                        shape = shape.fill(pts, bound.text_color.alpha(bound.text_color.a * op_a));
                    } else {
                        if let Some(c) = rs.fill {
                            shape = shape.fill(pts.clone(), c.alpha(c.a * op_a));
                        }
                        if let Some(c) = rs.stroke {
                            shape = shape.stroke_with(pts, true, rs.width * s, rs.cap, c.alpha(c.a * op_a));
                        }
                    }
                }
            }
            // 7: line(x1, y1, x2, y2, styleIdx)
            7 => {
                let x1 = next_f(&mut i)? * 0.01;
                let y1 = next_f(&mut i)? * 0.01;
                let x2 = next_f(&mut i)? * 0.01;
                let y2 = next_f(&mut i)? * 0.01;
                let s_idx = next_i(&mut i)?;
                let rs = resolve_pool_style(s_idx, pool, &mut line_style_cache, &bound.palette, Some(bound.text_color))?;
                let p1 = if ident { [x1, y1] } else { [m[0] * x1 + m[2] * y1 + m[4], m[1] * x1 + m[3] * y1 + m[5]] };
                let p2 = if ident { [x2, y2] } else { [m[0] * x2 + m[2] * y2 + m[4], m[1] * x2 + m[3] * y2 + m[5]] };
                let op_a = (rs.opacity * alpha).clamp(0.0, 1.0);
                if let Some(c) = rs.stroke {
                    shape = shape.line(p1, p2, rs.width * scale_of(m, ident), rs.cap, c.alpha(c.a * op_a));
                }
            }
            // 8: path(dIdx, styleIdx)
            8 => {
                if !ident {
                    return None;
                }
                let d_idx = next_i(&mut i)?;
                let s_idx = next_i(&mut i)?;
                let d = pool?.get(d_idx as usize)?.as_str()?;
                let rs = resolve_pool_style(s_idx, pool, &mut style_cache, &bound.palette, None)?;
                let op_a = (rs.opacity * alpha).clamp(0.0, 1.0);
                if rs.fill.is_none() && rs.stroke.is_none() {
                    shape = shape.fill_svg_with(d, rune::FillRule::NonZero, bound.text_color.alpha(bound.text_color.a * op_a));
                } else {
                    if let Some(c) = rs.fill {
                        shape = shape.fill_svg_with(d, rune::FillRule::NonZero, c.alpha(c.a * op_a));
                    }
                    if let Some(c) = rs.stroke {
                        shape = shape.stroke_svg(d, rs.width, rs.cap, c.alpha(c.a * op_a));
                    }
                }
            }
            // 9: poly(styleIdx, count, x0, y0, ...)
            9 => {
                let s_idx = next_i(&mut i)?;
                let count = next_i(&mut i)? as usize;
                let rs = resolve_pool_style(s_idx, pool, &mut line_style_cache, &bound.palette, Some(bound.text_color))?;
                let pairs = count / 2;
                let mut pts = Vec::with_capacity(pairs);
                for _ in 0..pairs {
                    let px = next_f(&mut i)? * 0.01;
                    let py = next_f(&mut i)? * 0.01;
                    if ident {
                        pts.push([px, py]);
                    } else {
                        pts.push([m[0] * px + m[2] * py + m[4], m[1] * px + m[3] * py + m[5]]);
                    }
                }
                if count % 2 == 1 {
                    let _ = next_f(&mut i)?;
                }
                if !pts.is_empty() {
                    let op_a = (rs.opacity * alpha).clamp(0.0, 1.0);
                    if let Some(c) = rs.fill {
                        shape = shape.fill(pts.clone(), c.alpha(c.a * op_a));
                    }
                    if let Some(c) = rs.stroke {
                        shape = shape.stroke_with(pts, false, rs.width * scale_of(m, ident), rs.cap, c.alpha(c.a * op_a));
                    }
                }
            }
            // 10: text, 11: image -> bail to Bun JS overlays
            10 | 11 => return None,
            // 12: save
            12 => stack.push((m, alpha)),
            // 13: restore
            13 => {
                if let Some((pm, pa)) = stack.pop() {
                    m = pm;
                    alpha = pa;
                    ident = m[0] == 1.0 && m[1] == 0.0 && m[2] == 0.0 && m[3] == 1.0 && m[4] == 0.0 && m[5] == 0.0;
                }
            }
            // 14: translate(dx, dy)
            14 => {
                let dx = next_f(&mut i)? * 0.01;
                let dy = next_f(&mut i)? * 0.01;
                mul(&mut m, &mut ident, 1.0, 0.0, 0.0, 1.0, dx, dy);
            }
            // 15: rotate(rad * 1000)
            15 => {
                let rad = next_f(&mut i)? * 0.001;
                let (s, c) = rad.sin_cos();
                mul(&mut m, &mut ident, c, s, -s, c, 0.0, 0.0);
            }
            // 16: scale(sx * 1000, sy * 1000)
            16 => {
                let sx = next_f(&mut i)? * 0.001;
                let sy = next_f(&mut i)? * 0.001;
                mul(&mut m, &mut ident, sx, 0.0, 0.0, sy, 0.0, 0.0);
            }
            // 17: alpha(a * 1000)
            17 => {
                alpha = (next_f(&mut i)? * 0.001).clamp(0.0, 1.0);
            }
            // 18: clear(colorIdx)
            18 => {
                shape.ops.clear();
                let idx = next_i(&mut i)?;
                if idx >= 0 {
                    let col = resolve_pool_color(idx, pool, &mut color_cache, &bound.palette)?;
                    match col {
                        Some(c) if c.a >= 0.999 || !bound.has_bg => {
                            shape = shape.rect([0.0, 0.0, bound.w, bound.h], c);
                        }
                        Some(_) => return None,
                        None if bound.has_bg => return None,
                        None => {}
                    }
                } else if bound.has_bg {
                    return None;
                }
            }
            _ => return None,
        }
    }

    shape = shape.view_box(bound.w, bound.h);
    Some(shape)
}

fn resolve_pool_color(
    idx: i64,
    pool: Option<&Vec<Value>>,
    cache: &mut [Option<Option<rune::Color>>],
    palette: &HashMap<String, rune::Color>,
) -> Option<Option<rune::Color>> {
    if idx < 0 {
        return Some(None);
    }
    let u = idx as usize;
    let pool = pool?;
    if u >= pool.len() {
        return Some(None);
    }
    if let Some(hit) = cache[u] {
        return Some(hit);
    }
    let resolved = resolve_canvas_color(&pool[u], palette)?;
    cache[u] = Some(resolved);
    Some(resolved)
}

fn resolve_pool_style(
    idx: i64,
    pool: Option<&Vec<Value>>,
    cache: &mut [Option<ResolvedStyle>],
    palette: &HashMap<String, rune::Color>,
    default_stroke: Option<rune::Color>,
) -> Option<ResolvedStyle> {
    if idx < 0 {
        return Some(ResolvedStyle {
            fill: None,
            stroke: default_stroke,
            width: 1.0,
            opacity: 1.0,
            cap: rune::LineCap::Butt,
            radius: 0.0,
        });
    }
    let u = idx as usize;
    let pool = pool?;
    if u >= pool.len() {
        return Some(ResolvedStyle {
            fill: None,
            stroke: default_stroke,
            width: 1.0,
            opacity: 1.0,
            cap: rune::LineCap::Butt,
            radius: 0.0,
        });
    }
    if let Some(hit) = cache[u] {
        return Some(hit);
    }
    let resolved = resolve_canvas_style(&pool[u], palette, default_stroke)?;
    cache[u] = Some(resolved);
    Some(resolved)
}

struct FrameGrid {
    origin_epoch: Option<f64>,
    anchor: f64,
    period: f64,
    has_grid: bool,
    last: f64,
}

static FRAME_GRID: Mutex<FrameGrid> = Mutex::new(FrameGrid {
    origin_epoch: None,
    anchor: 0.0,
    period: 0.0,
    has_grid: false,
    last: f64::NEG_INFINITY,
});

fn next_frame_time_ms(epoch_ms: f64, hz: Option<f64>) -> f64 {
    let mut g = FRAME_GRID.lock().unwrap_or_else(|e| e.into_inner());
    let origin = *g.origin_epoch.get_or_insert(epoch_ms);
    let at = (epoch_ms - origin).max(0.0);
    let time = if let Some(hz) = hz
        && hz.is_finite()
        && hz >= 20.0
    {
        let period = 1000.0 / hz;
        if !g.has_grid || (g.period - period).abs() > 0.01 {
            g.anchor = at;
            g.period = period;
            g.has_grid = true;
        }
        let mut t = g.anchor + ((at - g.anchor) / g.period).round() * g.period;
        if (t - at).abs() > g.period * 0.5 {
            g.anchor = at;
            t = at;
        }
        if t <= g.last { g.last + g.period } else { t }
    } else if at <= g.last {
        g.last + 0.001
    } else {
        at
    };
    g.last = g.last.max(time);
    time
}

pub fn poll(tx: &mut rune::Tx) {
    let shapes = {
        let mut guard = PENDING_SHAPES.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_mut().and_then(|m| if m.is_empty() { None } else { Some(std::mem::take(m)) })
    };
    if let Some(shapes) = shapes {
        for (node_id, shape) in shapes {
            crate::media::set_live_shape(node_id, shape);
        }
    }
    if FRAME_WANTED.load(Ordering::SeqCst) || NATIVE_FRAME_WANTED.load(Ordering::SeqCst) {
        tx.wake_after(std::time::Duration::ZERO);
    }
}

pub fn on_frame(f: &rune::FrameEncoded) {
    if f.window().is_some_and(|w| w != "main") {
        return;
    }
    use crate::metrics::epoch_of;
    let legacy = FRAME_WANTED.swap(false, Ordering::SeqCst);
    let native = NATIVE_FRAME_WANTED.swap(false, Ordering::SeqCst);
    if !legacy && !native {
        return;
    }
    if legacy {
        let mut event = json!({ "t": "views", "id": "", "kind": "frame", "at": epoch_of(f.at()) });
        if let Some(started) = f.started() {
            event["started"] = epoch_of(started).into();
        }
        if let Some(presents) = f.presents_at() {
            event["presentsAt"] = epoch_of(presents).into();
        }
        if let Some(hz) = f.refresh_hz() {
            event["hz"] = hz.into();
        }
        crate::engine::send(event);
    }
    if native {
        let epoch = epoch_of(f.presents_at().or_else(|| f.started()).unwrap_or_else(|| f.at()));
        let time = next_frame_time_ms(epoch, f.refresh_hz());
        let targets: Vec<(Arc<LiveRun>, f64)> = with_runs(|runs| {
            let mut out = Vec::new();
            for run in runs.values_mut() {
                if !run.native_raf || !run.visible.load(Ordering::SeqCst) {
                    continue;
                }
                if !run.frame_wanted.swap(false, Ordering::SeqCst) {
                    continue;
                }
                let dt = run.last_frame_ms.map_or(0.0, |prev| (time - prev).max(0.0));
                run.last_frame_ms = Some(time);
                out.push((run.live.clone(), dt));
            }
            out
        });
        for (live, dt) in targets {
            let msg = json!({ "t": "frame", "time": time, "dt": dt });
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            let _ = live.deliver_json(&msg);
            #[cfg(any(target_os = "ios", target_os = "android"))]
            let _ = live.deliver(msg.to_string());
        }
    }
}
