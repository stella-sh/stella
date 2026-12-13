use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::cache::BytecodeCache;
use crate::value::{CxShared, Job, JsError, Module, Value};
use crate::{Code, Failure, Vm, create_vm};

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct FnId {
    pub(crate) generation: u32,
    pub(crate) slot: u32,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct DeferredId {
    pub(crate) generation: u32,
    pub(crate) slot: u32,
}

pub enum Event<'a> {
    /// An uncaught exception or unhandled rejection; the VM keeps running.
    Error { error: &'a JsError, kind: &'static str },
    /// The VM ran out of memory or hit a fatal error; a fresh VM replaces it.
    Dead { reason: &'a str },
    /// A fresh VM is installed (after `reload` or a death): boot code must be evaluated again.
    Fresh { generation: u32 },
    /// Restarts happened too often; the host stopped.
    GaveUp { reason: &'a str },
    /// The VM was disposed on request (`HostHandle::hibernate`) and its natives were reset; no VM runs until
    /// `HostHandle::wake`, which brings a fresh generation (`Fresh`).
    Hibernated { generation: u32 },
}

pub type EventHook = Arc<dyn Fn(&HostHandle, Event<'_>) + Send + Sync>;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Engine {
    Hermes,
    Jsc,
}

impl Engine {
    pub fn name(self) -> &'static str {
        match self {
            Engine::Hermes => "hermes",
            Engine::Jsc => "jsc",
        }
    }
    /// Whether units load through Hermes bytecode (the cache and packs); JSC evaluates source.
    pub fn uses_bytecode(self) -> bool {
        self == Engine::Hermes
    }
    /// Whether this VM has a JIT on the target this was built for.
    pub fn has_jit(self) -> bool {
        match self {
            Engine::Hermes => cfg!(any(target_arch = "x86_64", all(target_arch = "aarch64", target_os = "macos"))),
            Engine::Jsc => true,
        }
    }
}

impl Default for Engine {
    /// `STELLA_JS_HOST=jsc|hermes` when that VM is compiled in, else the one that is.
    fn default() -> Self {
        let wanted = std::env::var("STELLA_JS_HOST").unwrap_or_default();
        if wanted == "jsc" && cfg!(feature = "jsc") {
            return Engine::Jsc;
        }
        if wanted == "hermes" && cfg!(feature = "hermes") {
            return Engine::Hermes;
        }
        if cfg!(feature = "hermes") { Engine::Hermes } else { Engine::Jsc }
    }
}

#[derive(Clone)]
pub struct Config {
    pub engine: Engine,
    pub name: String,
    pub jit: bool,
    pub jit_threshold: u32,
    pub init_heap_mb: u32,
    pub max_heap_mb: u32,
    pub occupancy: f64,
    /// Hermes: a fresh VM allocates straight into its old generation while it boots (a full young segment becomes an old
    /// one instead of being collected) until its first full collection: the host's settle GC 2 s after its UI loads, or
    /// the idle GC. STELLA_JS_BOOT_OLD_GEN=0 turns it off.
    pub boot_old_gen: bool,
    pub cache_dir: Option<PathBuf>,
    pub optimize: bool,
    /// Source of a keyed unit by its key; with `optimize: false`, units used at -O0 are recompiled at -O when idle.
    pub unit_source: Option<crate::cache::UnitSource>,
    pub idle_gc_after: Option<Duration>,
    pub modules: Vec<Arc<Module>>,
    pub on_event: EventHook,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            engine: Engine::default(),
            name: "js".into(),
            jit: Engine::default().has_jit() && std::env::var_os("STELLA_JS_JIT").is_none_or(|v| v != "0"),
            jit_threshold: 0,
            init_heap_mb: 4,
            max_heap_mb: 2048,
            occupancy: 0.5,
            boot_old_gen: std::env::var_os("STELLA_JS_BOOT_OLD_GEN").is_none_or(|v| v != "0"),
            cache_dir: None,
            optimize: true,
            unit_source: None,
            idle_gc_after: Some(Duration::from_secs(10)),
            modules: Vec::new(),
            on_event: Arc::new(|_, e| match e {
                Event::Error { error, kind } => eprintln!("[js] {kind}: {error}"),
                Event::Dead { reason } => eprintln!("[js] the VM died: {reason}; starting a fresh one"),
                Event::GaveUp { reason } => eprintln!("[js] the VM keeps dying ({reason}); giving up"),
                Event::Fresh { .. } | Event::Hibernated { .. } => {}
            }),
        }
    }
}

pub(crate) enum Msg {
    Eval { url: String, code: EvalCode },
    Call(FnId, Vec<Value>),
    Settle(DeferredId, Settlement),
    Release(FnId),
    Run(Box<dyn FnOnce(&mut Control) + Send>),
    Collect,
    Reload(Option<String>),
    Hibernate,
    Wake,
    Stop,
}

pub(crate) type SettleFn = Box<dyn FnOnce(&mut Control) -> Result<Value, JsError> + Send>;

pub(crate) enum Settlement {
    Done(Result<Value, JsError>),
    With(SettleFn),
}

pub(crate) enum EvalCode {
    Source(Vec<u8>),
    File(PathBuf),
}

pub struct Control<'a> {
    vm: &'a mut dyn Vm,
    pub(crate) cache: &'a Option<Arc<BytecodeCache>>,
    /// The first OOM or fatal a call through this control hit: the VM must not run again, and the loop replaces it.
    died: Option<Failure>,
    generation: u32,
}

impl<'a> Control<'a> {
    fn new(vm: &'a mut dyn Vm, cache: &'a Option<Arc<BytecodeCache>>, generation: u32) -> Self {
        Control { vm, cache, died: None, generation }
    }
    fn alive(&self) -> Result<(), JsError> {
        match self.died {
            Some(_) => Err(JsError::new("the VM died during this native event")),
            None => Ok(()),
        }
    }
    fn note(&mut self, f: Failure) -> JsError {
        match f {
            Failure::Js(e) => e,
            died => {
                let e = JsError::new(format!("the VM died: {}", died.reason()));
                self.died.get_or_insert(died);
                e
            }
        }
    }
}

impl Control<'_> {
    pub fn heap(&mut self) -> crate::HeapStats {
        self.vm.heap()
    }
    pub fn engine(&self) -> &'static str {
        self.vm.engine()
    }
    /// Enable loop and function-entry interrupt checks for subsequent uncached Hermes source
    /// in this generation. The returned function may request termination from another thread;
    /// the VM throws an uncatchable timeout at a check. No effect after disposal.
    pub fn enable_interrupts(&mut self) -> Option<Arc<dyn Fn() + Send + Sync>> {
        if self.cache.is_some() { return None; }
        self.vm.enable_interrupts()
    }
    /// Evaluates one unit (a T2c factory expression or any script) through the bytecode cache and
    /// returns its completion value when that is a function.
    pub fn load_unit(&mut self, key: Option<&str>, url: &str, code: &[u8]) -> Result<Option<FnId>, JsError> {
        self.alive()?;
        let optimize = true;
        let vm = &mut *self.vm;
        let r = match self.cache.as_deref().filter(|c| c.holds_bytecode()) {
            Some(cache) => cache.get_or_compile(key, code, |src| vm.compile(src, url, optimize)).and_then(|map| vm.eval(Code::Bytecode(map), url)),
            None => vm.eval(Code::Source(code), url),
        };
        r.map_err(|f| self.note(f))
    }
    /// Runs a statically linked Hermes unit without putting the VM's other scripts in a cache.
    ///
    /// # Safety
    /// `bytes` must be trusted, aligned Hermes bytecode produced by the matching compiler at build time.
    #[cfg(feature = "hermes")]
    pub unsafe fn load_builtin(&mut self, url: &str, bytes: &'static [u8]) -> Result<(), JsError> {
        self.alive()?;
        self.vm.eval(Code::Builtin(bytes), url).map(|_| ()).map_err(|f| self.note(f))
    }

    /// Calls `f`; a function from an earlier VM generation is dropped, as its VM is gone.
    pub fn call(&mut self, f: FnId, args: Vec<Value>) -> Result<(), JsError> {
        self.alive()?;
        if f.generation != self.generation {
            return Ok(());
        }
        self.vm.call(f, args).map_err(|f| self.note(f))
    }
}

struct Shared {
    tx: Mutex<Option<Sender<Msg>>>,
    generation: AtomicU32,
    dormant: std::sync::atomic::AtomicBool,
    /// JS timers (setTimeout/setInterval) wait while set: see [`HostHandle::hold_timers`].
    timers_held: std::sync::atomic::AtomicBool,
    pool: OnceLock<Sender<(DeferredId, Job)>>,
}

#[derive(Clone)]
pub struct HostHandle(Arc<Shared>);

impl HostHandle {
    pub(crate) fn send(&self, m: Msg) -> bool {
        match self.0.tx.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            Some(tx) => tx.send(m).is_ok(),
            None => false,
        }
    }
    pub fn eval_source(&self, url: impl Into<String>, code: impl Into<Vec<u8>>) -> bool {
        self.send(Msg::Eval { url: url.into(), code: EvalCode::Source(code.into()) })
    }
    pub fn eval_file(&self, path: impl Into<PathBuf>) -> bool {
        let path = path.into();
        self.send(Msg::Eval { url: path.to_string_lossy().into_owned(), code: EvalCode::File(path) })
    }
    pub fn run(&self, f: impl FnOnce(&mut Control) + Send + 'static) -> bool {
        self.send(Msg::Run(Box::new(f)))
    }
    pub fn collect(&self) -> bool {
        self.send(Msg::Collect)
    }
    /// Replaces the VM with a fresh generation: `None` disposes it cleanly; `Some(reason)` treats it as a fatal death (leaked, counted toward giving up).
    pub fn reload(&self) -> bool {
        self.send(Msg::Reload(None))
    }
    pub fn kill(&self, reason: impl Into<String>) -> bool {
        self.send(Msg::Reload(Some(reason.into())))
    }
    /// Disposes the VM and resets the natives without starting a fresh one; the next `wake` (or `reload`) does.
    pub fn hibernate(&self) -> bool {
        self.send(Msg::Hibernate)
    }
    pub fn wake(&self) -> bool {
        self.send(Msg::Wake)
    }
    pub fn generation(&self) -> u32 {
        self.0.generation.load(Ordering::Acquire)
    }
    /// Holds the VM's JS timers (setTimeout/setInterval) while `held`, as a browser does for a page nobody can see: they
    /// don't fire and the loop doesn't wake for them. Releasing fires the ones that came due once (an interval doesn't
    /// replay the runs it missed). Messages, calls and settlements still run.
    pub fn hold_timers(&self, held: bool) {
        if self.0.timers_held.swap(held, Ordering::AcqRel) && !held {
            // Wake the loop so timers that came due while held run now rather than at the next message.
            self.run(|_| {});
        }
    }
    pub fn hibernating(&self) -> bool {
        self.0.dormant.load(Ordering::Acquire)
    }
    pub(crate) fn spawn_blocking(&self, d: DeferredId, job: Job) {
        let pool = self.0.pool.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<(DeferredId, Job)>();
            let rx = Arc::new(Mutex::new(rx));
            let workers = std::thread::available_parallelism().map_or(2, |n| n.get().clamp(2, 4));
            for i in 0..workers {
                let rx = rx.clone();
                let host = self.clone();
                let _ = std::thread::Builder::new().name(format!("js-task-{i}")).spawn(move || {
                    crate::vm_worker();
                    loop {
                        let Some((d, job)) = crate::recv_idle(&rx) else { return };
                        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(job)).unwrap_or_else(|_| Err(JsError::new("native task panicked")));
                        host.send(Msg::Settle(d, Settlement::Done(r)));
                    }
                });
            }
            tx
        });
        let _ = pool.send((d, job));
    }
}

pub struct Host {
    handle: HostHandle,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Host {
    pub fn start(config: Config) -> Result<Host, String> {
        let (tx, rx) = mpsc::channel();
        let handle = HostHandle(Arc::new(Shared { tx: Mutex::new(Some(tx)), generation: AtomicU32::new(0), dormant: std::sync::atomic::AtomicBool::new(false), timers_held: std::sync::atomic::AtomicBool::new(false), pool: OnceLock::new() }));
        let (ready_tx, ready_rx) = mpsc::channel();
        let h = handle.clone();
        let thread = std::thread::Builder::new()
            .name(format!("{}-js", config.name))
            .stack_size(16 << 20)
            .spawn(move || {
                let (modules, on_event, h2) = (config.modules.clone(), config.on_event.clone(), h.clone());
                if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(config, h, rx, ready_tx))).is_err() && h2.generation() > 0 {
                    reset_natives(&modules);
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| on_event(&h2, Event::GaveUp { reason: "the JS thread panicked" })));
                }
            })
            .map_err(|e| e.to_string())?;
        ready_rx.recv().map_err(|_| "the JS thread exited during start".to_string())??;
        Ok(Host { handle, thread: Some(thread) })
    }
    pub fn handle(&self) -> HostHandle {
        self.handle.clone()
    }
    pub fn stop(mut self) {
        self.shutdown();
    }
    fn shutdown(&mut self) {
        self.handle.send(Msg::Stop);
        if let Some(t) = self.thread.take() {
            wait_for_thread(t);
        }
        *self.handle.0.tx.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

/// Waits for the VM's thread to end and lets it go, its result unread.
///
/// On Windows this waits on the thread's handle instead of joining it. Under `ExitProcess` Windows has already
/// ended every other thread by the time the main thread's thread-locals drop, and a Host dropped there (a worker
/// VM stopped by its parent's reset, its stopping thread unable to start) would find its JS thread's result
/// missing: `join` panics ("threads should not terminate unexpectedly") inside the thread-local destructor and
/// the exit aborts with a fast fail.
fn wait_for_thread(thread: std::thread::JoinHandle<()>) {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Threading::{INFINITE, WaitForSingleObject};
        // SAFETY: the handle is owned by `thread`, which stays alive across the wait.
        let _ = unsafe { WaitForSingleObject(HANDLE(thread.as_raw_handle()), INFINITE) };
        drop(thread);
    }
    #[cfg(not(windows))]
    {
        let _ = thread.join();
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[derive(Default)]
pub(crate) struct Wake {
    deadline: Option<Instant>,
    tick: bool,
    pub(crate) sink: Option<FnId>,
    pub(crate) tick_sink: Option<FnId>,
    drain: bool,
}

thread_local! {
    pub(crate) static WAKE: RefCell<Wake> = RefCell::new(Wake::default());
    pub(crate) static EPOCH: Instant = Instant::now();
}

const SINK_TIMER: f64 = 1.0;
const SINK_TICK: f64 = 2.0;
const SINK_DRAINED: f64 = 3.0;

/// The VM counts as idle over a window of `idle_gc_after` when JS ran for under 1/50 of it, so periodic timers
/// don't keep it from collecting; one collection per idle stretch, re-armed by a busy window.
struct IdleWindow {
    start: Instant,
    busy: Duration,
    swept: bool,
}

impl IdleWindow {
    fn new() -> Self {
        IdleWindow { start: Instant::now(), busy: Duration::ZERO, swept: false }
    }

    fn due(&mut self, now: Instant, after: Duration) -> bool {
        if now.duration_since(self.start) < after {
            return false;
        }
        let quiet = self.busy * 50 < after;
        let sweep = quiet && !self.swept;
        self.swept = quiet && (self.swept || sweep);
        self.start = now;
        self.busy = Duration::ZERO;
        sweep
    }

    fn next_check(&self, after: Duration) -> Option<Instant> {
        (!self.swept || !self.busy.is_zero()).then_some(self.start + after)
    }
}

/// Hands the free memory inside the allocator pages the JS thread still uses back to the OS when the thread is about to
/// wait a while after it worked, instead of leaving it resident until the idle collection 10-20 s later. A collection frees
/// GC blocks and malloc'd temporaries into pages that keep other live blocks; with JSC on mimalloc those free runs stay dirty
/// until the owning thread sweeps them (`mi_on_thread_idle`). At most once a second, and again shortly after while the
/// allocator reports free runs it held back (it lets go of runs in pages used since its last sweep only on a later one).
struct Trim {
    worked: bool,
    last: Option<Instant>,
    again: Option<Instant>,
    repeats: u8,
}

impl Trim {
    const MIN_WAIT: Duration = Duration::from_millis(250);
    const INTERVAL: Duration = Duration::from_secs(1);
    const AGAIN: Duration = Duration::from_millis(250);
    const MAX_REPEATS: u8 = 8;

    fn new() -> Self {
        Trim { worked: false, last: None, again: None, repeats: 0 }
    }

    /// Before the loop waits `wait` (None: until a message): trims if it is due, and returns when to wake for the next one.
    fn before_wait(&mut self, vm: &mut dyn Vm, wait: Option<Duration>) -> Option<Duration> {
        let now = Instant::now();
        let again = self.again.is_some_and(|at| at <= now);
        let settled = self.worked && wait.is_none_or(|w| w >= Self::MIN_WAIT) && self.last.is_none_or(|l| now.duration_since(l) >= Self::INTERVAL);
        if again || settled {
            let pending = vm.trim();
            self.worked = false;
            self.last = Some(now);
            self.repeats = if pending { self.repeats.saturating_add(1) } else { 0 };
            self.again = (pending && self.repeats <= Self::MAX_REPEATS).then(|| now + Self::AGAIN);
        }
        self.again.map(|at| at.saturating_duration_since(Instant::now()))
    }
}
/// Drains microtasks; then, while JS asked for it with `core.requestDrain()`, calls the loop sink with kind 3 and drains again.
fn drain_all(vm: &mut dyn Vm) -> Result<(), Failure> {
    vm.drain()?;
    loop {
        let sink = WAKE.with_borrow_mut(|w| (std::mem::take(&mut w.drain) && w.tick_sink.is_none()).then_some(w.sink).flatten());
        let Some(sink) = sink else { return Ok(()) };
        vm.call(sink, vec![Value::Number(SINK_DRAINED)])?;
        vm.drain()?;
    }
}

const PRELUDE: &str = include_str!("prelude.js");

fn core_module(engine: Engine, on_event: EventHook, handle: HostHandle, cache: Option<Arc<BytecodeCache>>) -> Module {
    let report = on_event.clone();
    let h2 = handle.clone();
    let gen_handle = handle.clone();
    let reload_handle = handle.clone();
    let mut core = Module::new("core")
        .constant("engine", engine.name())
        .sync("generation", move |_, _| Ok(Value::Number(gen_handle.generation().into())))
        .sync("hibernateVm", {
            let h = handle.clone();
            move |_, _| Ok(Value::Bool(h.hibernate()))
        })
        .sync("reloadVm", move |_, a| {
            let sent = match a.opt_string(0)?.filter(|r| !r.is_empty()) {
                Some(reason) => reload_handle.kill(reason),
                None => reload_handle.reload(),
            };
            Ok(Value::Bool(sent))
        });
    if let Some(cache) = cache {
        let pack_cache = cache.clone();
        let has_cache = cache.clone();
        core = core
            .sync("hasUnit", move |_, a| {
                let key = a.string(0)?;
                Ok(Value::Bool(has_cache.contains(Some(&key), &[])))
            })
            .task("writePack", move |_, a| {
                let cache = pack_cache.clone();
                let name = a.string(0)?;
                if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                    return Err(JsError::type_error("pack name must be [A-Za-z0-9_-]+"));
                }
                let keys = (1..a.len()).map(|i| a.string(i)).collect::<Result<Vec<_>, _>>()?;
                Ok(Box::new(move || cache.write_pack(&name, &keys).map(|n| Value::Number(n as f64))))
            })
            .task("warmUnits", move |_, a| {
                let cache = cache.clone();
                let n = a.len() / 3;
                let mut units = Vec::with_capacity(n);
                for i in 0..n {
                    let source = if a.kind(i * 3 + 2) == "string" { a.string(i * 3 + 2)?.into_bytes() } else { a.bytes(i * 3 + 2)?.to_vec() };
                    units.push((a.opt_string(i * 3)?, a.string(i * 3 + 1)?, source));
                }
                Ok(Box::new(move || cache.warm(units).map(|n| Value::Number(n as f64))))
            });
    }
    core
        .sync("now", |_, _| Ok(Value::Number(EPOCH.with(|e| e.elapsed().as_secs_f64() * 1000.0))))
        .constant("timeOrigin", {
            let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs_f64() * 1000.0;
            Value::Number(since - EPOCH.with(|e| e.elapsed().as_secs_f64() * 1000.0))
        })
        .sync("setTimer", |_, a| {
            let ms = a.f64(0)?;
            WAKE.with_borrow_mut(|w| w.deadline = timer_deadline(ms));
            Ok(Value::Undefined)
        })
        .sync("requestDrain", |_, _| {
            WAKE.with_borrow_mut(|w| w.drain = true);
            Ok(Value::Undefined)
        })
        .sync("requestTick", |_, _| {
            WAKE.with_borrow_mut(|w| w.tick = true);
            Ok(Value::Undefined)
        })
        .sync("setLoopSink", |_, a| {
            let on_timer = a.function(0)?;
            let on_tick = if a.kind(1) == "function" { Some(a.function(1)?) } else { None };
            WAKE.with_borrow_mut(|w| {
                w.sink = Some(on_timer);
                w.tick_sink = on_tick;
            });
            Ok(Value::Undefined)
        })
        .sync("print", |_, a| {
            let level = a.string(0)?;
            let text = a.string(1)?;
            if level == "log" || level == "info" || level == "debug" {
                println!("{text}");
            } else {
                eprintln!("{text}");
            }
            Ok(Value::Undefined)
        })
        .sync("reportError", move |_, a| {
            let error = JsError { name: a.string(0)?, message: a.string(1)?, stack: a.opt_string(2)?, props: Vec::new() };
            let kind = if a.string(3).unwrap_or_default() == "unhandledrejection" { "unhandled rejection" } else { "uncaught exception" };
            report(&h2, Event::Error { error: &error, kind });
            Ok(Value::Undefined)
        })
}

/// The native wake for a JS timer `ms` from now: negative or NaN disarms; a delay too far to represent never fires.
fn timer_deadline(ms: f64) -> Option<Instant> {
    if ms.is_nan() || ms < 0.0 {
        return None;
    }
    Duration::try_from_secs_f64(ms / 1000.0).ok().and_then(|d| Instant::now().checked_add(d))
}

struct Restarts(Vec<Instant>);

fn run(mut config: Config, handle: HostHandle, rx: Receiver<Msg>, ready: Sender<Result<(), String>>) {
    let cache = config.cache_dir.clone().map(|dir| Arc::new(BytecodeCache::for_engine(config.engine, dir, config.optimize).with_source(config.unit_source.clone())));
    let core = Arc::new(core_module(config.engine, config.on_event.clone(), handle.clone(), cache.clone()));
    config.modules.insert(0, core);
    let cx = CxShared { host: handle.clone() };
    let mut heap = GenerationHeap::default();
    let fresh = |generation: u32, heap: &mut GenerationHeap| -> Result<Box<dyn Vm>, String> {
        if generation > 1 {
            reset_natives(&config.modules);
        }
        heap.end(generation - 1);
        heap.begin(config.engine);
        handle.0.generation.store(generation, Ordering::Release);
        WAKE.with_borrow_mut(|w| *w = Wake::default());
        let mut vm = create_vm(&config, generation, cache.clone())?;
        if generation > 1 {
            // A JSC generation is a fresh global in the same heap: collect the dead one's objects before the new host allocates.
            vm.collect().map_err(describe)?;
        }
        vm.install(&config.modules, cx.clone()).map_err(describe)?;
        vm.eval(Code::Source(PRELUDE.as_bytes()), "stella:prelude").map_err(describe)?;
        Ok(vm)
    };
    let give_up = |reason: &str| {
        reset_natives(&config.modules);
        (config.on_event)(&handle, Event::GaveUp { reason });
    };
    let mut generation = 1;
    let mut vm = match fresh(generation, &mut heap) {
        Ok(vm) => {
            let _ = ready.send(Ok(()));
            vm
        }
        Err(e) => {
            let _ = ready.send(Err(e));
            return;
        }
    };
    (config.on_event)(&handle, Event::Fresh { generation });
    let mut restarts = Restarts(Vec::new());
    let mut damaged = Restarts(Vec::new());
    let mut idle = IdleWindow::new();
    let mut trim = Trim::new();
    let born = Instant::now();
    loop {
        let now = Instant::now();
        let mut outcome: Result<(), Failure> = Ok(());
        if let Some(after) = config.idle_gc_after
            && idle.due(now, after)
        {
            outcome = vm.collect().and_then(|()| {
                if let Some(c) = &cache {
                    c.release_pages();
                    c.upgrade();
                    c.sweep_disk();
                }
                if let Some(dir) = std::env::var_os("STELLA_JS_HEAP_CENSUS") {
                    let path = std::path::Path::new(&dir).join(format!("{}-census-{}.json", config.name, now.duration_since(born).as_secs()));
                    let _ = std::fs::write(path, vm.census()?);
                }
                Ok(())
            });
        }
        let held = handle.0.timers_held.load(Ordering::Acquire);
        let (fire, sinks) = WAKE.with_borrow_mut(|w| {
            let timer = !held && w.deadline.is_some_and(|d| d <= now);
            if timer {
                w.deadline = None;
            }
            let tick = std::mem::take(&mut w.tick);
            ((timer, tick), (w.sink, w.tick_sink.or(w.sink)))
        });
        for (due, kind, sink) in [(fire.1, SINK_TICK, sinks.1), (fire.0, SINK_TIMER, sinks.0)] {
            if let Some(sink) = sink
                && due
                && outcome.is_ok()
            {
                let started = Instant::now();
                outcome = vm.call(sink, vec![Value::Number(kind)]).and_then(|_| drain_all(&mut *vm));
                idle.busy += started.elapsed();
                trim.worked = true;
            }
        }
        if outcome.is_ok() && vm.timer_due().is_some_and(|d| d.is_zero()) {
            outcome = vm.run_timers();
            trim.worked = true;
        }
        if outcome.is_ok() {
            let js_wait = WAKE.with_borrow(|w| {
                if w.tick {
                    Some(Duration::ZERO)
                } else if handle.0.timers_held.load(Ordering::Acquire) {
                    None
                } else {
                    w.deadline.map(|at| at.saturating_duration_since(Instant::now()))
                }
            });
            let wait = match (js_wait, vm.timer_due()) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
            let idle_gc = config.idle_gc_after.and_then(|after| idle.next_check(after)).map(|at| at.saturating_duration_since(Instant::now()));
            let timeout = match (wait, idle_gc) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
            let timeout = match (timeout, trim.before_wait(&mut *vm, timeout)) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (a, b) => a.or(b),
            };
            let msg = match timeout {
                Some(t) => match rx.recv_timeout(t) {
                    Ok(m) => Some(m),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => Some(Msg::Stop),
                },
                None => Some(rx.recv().unwrap_or(Msg::Stop)),
            };
            let Some(msg) = msg else { continue };
            let started = Instant::now();
            outcome = match msg {
                Msg::Stop => break,
                Msg::Eval { url, code } => eval(&mut *vm, &cache, &url, code, config.optimize).and_then(|_| drain_all(&mut *vm)),
                Msg::Call(f, args) if f.generation == generation => vm.call(f, args).and_then(|_| drain_all(&mut *vm)),
                Msg::Call(..) => Ok(()),
                Msg::Settle(d, s) if d.generation == generation => {
                    let settled = match s {
                        Settlement::Done(r) => Ok(r),
                        Settlement::With(f) => {
                            let mut control = Control::new(&mut *vm, &cache, generation);
                            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(&mut control))).unwrap_or_else(|_| Err(JsError::new("a native settlement panicked")));
                            control.died.map_or(Ok(r), Err)
                        }
                    };
                    settled.and_then(|r| vm.settle(d, r)).and_then(|_| drain_all(&mut *vm))
                }
                Msg::Settle(..) => Ok(()),
                Msg::Release(f) => {
                    if f.generation == generation {
                        vm.release(f);
                    }
                    Ok(())
                }
                Msg::Run(f) => {
                    let mut control = Control::new(&mut *vm, &cache, generation);
                    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(&mut control))).is_err();
                    match control.died {
                        Some(died) => Err(died),
                        None => {
                            let drained = drain_all(&mut *vm);
                            if panicked { drained.and(Err(Failure::Js(JsError::new("a native event handler panicked")))) } else { drained }
                        }
                    }
                }
                Msg::Collect => vm.collect().map(|()| {
                    if let Some(c) = &cache {
                        c.release_pages();
                        c.upgrade();
                        c.sweep_disk();
                    }
                    idle.swept = true;
                }),
                Msg::Reload(reason) => Err(Failure::Dead(reason.unwrap_or_default())),
                Msg::Wake => Ok(()),
                Msg::Hibernate => {
                    vm.dispose(false);
                    reset_natives(&config.modules);
                    crate::release_thread(config.engine);
                    heap.end(generation);
                    if let Some(c) = &cache {
                        c.release_pages();
                    }
                    crate::trim_malloc();
                    handle.0.dormant.store(true, Ordering::Release);
                    (config.on_event)(&handle, Event::Hibernated { generation });
                    let mut sweeps = 0u8;
                    let mut pending = heap.sweep();
                    let mut counted = false;
                    loop {
                        let next = if pending && sweeps < Trim::MAX_REPEATS {
                            match rx.recv_timeout(Trim::AGAIN) {
                                Err(RecvTimeoutError::Timeout) => {
                                    sweeps += 1;
                                    pending = heap.sweep();
                                    continue;
                                }
                                other => other.map_err(|_| ()),
                            }
                        } else {
                            if !std::mem::replace(&mut counted, true) {
                                heap.dormant_census();
                            }
                            rx.recv().map_err(|_| ())
                        };
                        match next {
                            Ok(Msg::Wake | Msg::Reload(_)) => break,
                            Ok(Msg::Stop) | Err(()) => return,
                            Ok(_) => {}
                        }
                    }
                    generation += 1;
                    vm = match fresh(generation, &mut heap) {
                        Ok(vm) => vm,
                        Err(e) => {
                            handle.0.dormant.store(false, Ordering::Release);
                            give_up(&e);
                            return;
                        }
                    };
                    handle.0.dormant.store(false, Ordering::Release);
                    idle = IdleWindow::new();
                    trim = Trim::new();
                    (config.on_event)(&handle, Event::Fresh { generation });
                    continue;
                }
            };
            idle.busy += started.elapsed();
            trim.worked = true;
        }
        if matches!(outcome, Ok(()) | Err(Failure::Js(_)))
            && let Some(c) = &cache
            && c.take_damaged()
        {
            if let Err(Failure::Js(e)) = &outcome {
                (config.on_event)(&handle, Event::Error { error: e, kind: "uncaught exception" });
            }
            damaged.0.retain(|t| t.elapsed() < Duration::from_secs(60));
            damaged.0.push(Instant::now());
            if damaged.0.len() > 2 {
                c.clear();
            }
            outcome = Err(Failure::Dead(if damaged.0.len() > 4 { "cached units keep failing to load".into() } else { String::new() }));
        }
        match outcome {
            Ok(()) => {}
            Err(Failure::Js(e)) => (config.on_event)(&handle, Event::Error { error: &e, kind: "uncaught exception" }),
            Err(Failure::Dead(reason)) | Err(Failure::Oom(reason)) if reason.is_empty() => {
                vm.dispose(false);
                generation += 1;
                vm = match fresh(generation, &mut heap) {
                    Ok(vm) => vm,
                    Err(e) => {
                        give_up(&e);
                        return;
                    }
                };
                (config.on_event)(&handle, Event::Fresh { generation });
            }
            Err(failure) => {
                let (reason, leak) = match failure {
                    Failure::Oom(r) => (r, false),
                    Failure::Dead(r) => (r, true),
                    Failure::Js(_) => unreachable!(),
                };
                (config.on_event)(&handle, Event::Dead { reason: &reason });
                vm.dispose(leak);
                restarts.0.retain(|t| t.elapsed() < Duration::from_secs(60));
                restarts.0.push(Instant::now());
                if restarts.0.len() > 3 {
                    give_up(&reason);
                    return;
                }
                if restarts.0.len() > 1
                    && let Some(c) = &cache
                {
                    c.clear();
                }
                generation += 1;
                vm = match fresh(generation, &mut heap) {
                    Ok(vm) => vm,
                    Err(e) => {
                        give_up(&e);
                        return;
                    }
                };
                (config.on_event)(&handle, Event::Fresh { generation });
            }
        }
    }
    vm.dispose(false);
}

#[cfg(all(target_os = "linux", target_env = "gnu", any(feature = "hermes", feature = "jsc")))]
#[derive(Default)]
struct GenerationHeap(Option<crate::vmheap::Generation>);

#[cfg(all(target_os = "linux", target_env = "gnu", any(feature = "hermes", feature = "jsc")))]
impl GenerationHeap {
    fn begin(&mut self, engine: Engine) {
        if engine == Engine::Hermes && std::env::var_os("STELLA_VM_HEAP").is_none_or(|v| v != "0") {
            self.0 = Some(crate::vmheap::Generation::begin());
        }
    }
    fn sweep(&mut self) -> bool {
        crate::vmheap::sweep()
    }
    fn dormant_census(&self) {
        if std::env::var_os("STELLA_VM_HEAP_CENSUS").is_none() {
            return;
        }
        let (owned, abandoned, commit) = crate::vmheap::dormant_census();
        let kib = |b: usize| b as f64 / 1024.0;
        eprintln!(
            "[js] dormant: mimalloc commits {:.1} KiB; main heap {} blocks ({:.1} KiB) in {} pages ({:.1} KiB committed), abandoned {} blocks ({:.1} KiB) in {} pages ({:.1} KiB committed)",
            kib(commit), owned.blocks, kib(owned.bytes), owned.pages, kib(owned.committed), abandoned.blocks, kib(abandoned.bytes), abandoned.pages, kib(abandoned.committed)
        );
    }
    fn end(&mut self, generation: u32) {
        let Some(heap) = self.0.take() else { return };
        let census = std::env::var_os("STELLA_VM_HEAP_CENSUS").is_some();
        if let Some(o) = heap.end(census) {
            eprintln!("[js] generation {generation}'s heap deleted; {} blocks ({:.1} KiB) outlived it in {} pages ({:.1} KiB committed)", o.blocks, o.bytes as f64 / 1024.0, o.pages, o.committed as f64 / 1024.0);
        }
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu", any(feature = "hermes", feature = "jsc"))))]
#[derive(Default)]
struct GenerationHeap;

#[cfg(not(all(target_os = "linux", target_env = "gnu", any(feature = "hermes", feature = "jsc"))))]
impl GenerationHeap {
    fn begin(&mut self, _: Engine) {}
    fn end(&mut self, _: u32) {}
    fn sweep(&mut self) -> bool {
        false
    }
    fn dormant_census(&self) {}
}
/// Releases what the last VM generation's natives own (servers, sockets, watchers); none of its callbacks can run again.
fn reset_natives(modules: &[Arc<Module>]) {
    for m in modules {
        if let Some(reset) = &m.on_reset {
            reset();
        }
    }
}

fn describe(f: Failure) -> String {
    match f {
        Failure::Js(e) => e.to_string(),
        Failure::Dead(r) | Failure::Oom(r) => r,
    }
}

fn eval(vm: &mut dyn Vm, cache: &Option<Arc<BytecodeCache>>, url: &str, code: EvalCode, optimize: bool) -> Result<(), Failure> {
    let bytes = match code {
        EvalCode::Source(b) => b,
        EvalCode::File(p) => {
            if p.extension().is_some_and(|e| e == "hbc") {
                let file = std::fs::File::open(&p).map_err(|e| Failure::Js(e.into()))?;
                // SAFETY: bytecode files are written once (atomic rename) and never modified in place.
                let map = unsafe { memmap2::Mmap::map(&file) }.map_err(|e| Failure::Js(e.into()))?;
                let len = map.len();
                return vm.eval(Code::Bytecode(crate::cache::Slice { map: Arc::new(map), offset: 0, len, sum: [0; crate::cache::SUM_LEN], artifact: crate::cache::next_artifact() }), url).map(|_| ());
            }
            std::fs::read(&p).map_err(|e| Failure::Js(e.into()))?
        }
    };
    match cache.as_ref().filter(|c| c.holds_bytecode()) {
        Some(cache) => {
            let map = cache.get_or_compile(None, &bytes, |src| vm.compile(src, url, optimize))?;
            vm.eval(Code::Bytecode(map), url).map(|_| ())
        }
        None => vm.eval(Code::Source(&bytes), url).map(|_| ()),
    }
}