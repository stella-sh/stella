//! An embedded JavaScript VM on its own thread, independent of the engine behind it.
//!
//! Public contract (see INTERFACES.md "T2a hermes-core"): [`Host`] owns one JS thread with an event
//! loop; [`Module`] registers native functions written against plain Rust types ([`Args`],
//! [`Value`]); [`Callback`] calls back into JS from any thread.

#![cfg_attr(not(any(feature = "hermes", feature = "jsc")), allow(dead_code))]

mod cache;
pub mod fsafe;
mod host;
mod value;
#[cfg(feature = "hermes")]
mod hermes;
#[cfg(feature = "jsc")]
mod jsc;
#[cfg(all(target_os = "linux", target_env = "gnu", any(feature = "hermes", feature = "jsc")))]
pub mod vmheap;

pub use cache::{BytecodeCache, Unit, UnitSource};
pub use host::{Config, Control, Engine, Event, EventHook, Host, HostHandle};
pub use value::{Args, Callback, Cx, Job, JsError, Module, NativeFn, PromiseFn, Resolver, SyncFn, TaskFn, Value};

pub use host::{DeferredId, FnId};

/// The calling thread works for the VM in bursts (see `vmheap`); elsewhere nothing.
pub fn vm_worker() {
    #[cfg(all(target_os = "linux", target_env = "gnu", any(feature = "hermes", feature = "jsc")))]
    vmheap::worker();
}

/// A `vm_worker` thread is about to wait for its next job: it gives up its memory, including what other threads free
/// into it later (see `vmheap::idle`).
pub fn idle_vm_worker() {
    #[cfg(all(target_os = "linux", target_env = "gnu", any(feature = "hermes", feature = "jsc")))]
    vmheap::idle();
}

/// How long a `vm_worker` thread waits for more work before it goes idle (`idle_vm_worker`): a burst of jobs keeps its memory.
pub(crate) const WORKER_IDLE_AFTER: std::time::Duration = std::time::Duration::from_secs(1);

/// The next item of a queue a `vm_worker` pool shares; when none comes within `WORKER_IDLE_AFTER`, the thread goes idle
/// (`idle_vm_worker`) and waits on.
pub(crate) fn recv_idle<T>(rx: &std::sync::Mutex<std::sync::mpsc::Receiver<T>>) -> Option<T> {
    let soon = rx.lock().unwrap_or_else(|e| e.into_inner()).recv_timeout(WORKER_IDLE_AFTER);
    match soon {
        Ok(item) => Some(item),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => None,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            idle_vm_worker();
            rx.lock().unwrap_or_else(|e| e.into_inner()).recv().ok()
        }
    }
}

/// Runs `f` with the calling thread's allocations outside the VM generation's heap (see `vmheap`), for data that outlives
/// the generation; elsewhere it just runs `f`.
pub fn outside_generation<R>(f: impl FnOnce() -> R) -> R {
    #[cfg(all(target_os = "linux", target_env = "gnu", any(feature = "hermes", feature = "jsc")))]
    return vmheap::outside(f);
    #[cfg(not(all(target_os = "linux", target_env = "gnu", any(feature = "hermes", feature = "jsc"))))]
    f()
}

pub struct HeapStats {
    pub allocated: u64,
    pub heap_size: u64,
    pub va: u64,
    pub malloc_estimate: u64,
    pub collections: u32,
}

pub(crate) enum Code<'a> {
    Source(&'a [u8]),
    #[cfg_attr(not(feature = "hermes"), allow(dead_code))]
    Bytecode(cache::Slice),
}

pub(crate) enum Failure {
    Js(JsError),
    Oom(String),
    Dead(String),
}

impl Failure {
    pub(crate) fn reason(&self) -> &str {
        match self {
            Failure::Js(e) => &e.message,
            Failure::Oom(r) | Failure::Dead(r) => r,
        }
    }
}

impl From<JsError> for Failure {
    fn from(e: JsError) -> Self {
        Failure::Js(e)
    }
}

pub(crate) trait Vm {
    fn engine(&self) -> &'static str;
    fn install(&mut self, modules: &[std::sync::Arc<Module>], cx: value::CxShared) -> Result<(), Failure>;
    fn eval(&mut self, code: Code<'_>, url: &str) -> Result<Option<FnId>, Failure>;
    fn compile(&mut self, src: &[u8], url: &str, optimize: bool) -> Result<Vec<u8>, Failure>;
    fn call(&mut self, f: FnId, args: Vec<Value>) -> Result<(), Failure>;
    fn release(&mut self, f: FnId);
    fn settle(&mut self, d: DeferredId, r: Result<Value, JsError>) -> Result<(), Failure>;
    fn drain(&mut self) -> Result<(), Failure>;
    fn collect(&mut self) -> Result<(), Failure>;
    /// Returns the free memory inside the allocator pages this thread still uses, without a collection; true while the
    /// allocator held some back that a later call can return. For when the JS thread is about to wait a while.
    fn trim(&mut self) -> bool {
        false
    }
    fn heap(&mut self) -> HeapStats;
    /// Live GC cells by kind plus the largest cells, as JSON (after a full collection).
    fn census(&mut self) -> Result<String, Failure> {
        Ok(String::new())
    }
    fn dispose(self: Box<Self>, dead: bool);
    /// Time until the VM's own timers (GC, sweeper, deferred work) are due, if any are armed.
    fn timer_due(&mut self) -> Option<std::time::Duration> {
        None
    }
    fn run_timers(&mut self) -> Result<(), Failure> {
        Ok(())
    }
}

pub(crate) fn create_vm(config: &Config, generation: u32, cache: Option<std::sync::Arc<BytecodeCache>>) -> Result<Box<dyn Vm>, String> {
    let _ = (generation, &cache);
    match config.engine {
        #[cfg(feature = "hermes")]
        Engine::Hermes => hermes::Hermes::create(config, generation, cache).map(|v| Box::new(v) as Box<dyn Vm>),
        #[cfg(feature = "jsc")]
        Engine::Jsc => jsc::Jsc::create(config, generation, cache).map(|v| Box::new(v) as Box<dyn Vm>),
        #[allow(unreachable_patterns)]
        e => Err(format!("this build has no {} VM (enable its cargo feature)", e.name())),
    }
}

impl Config {
    /// Whether VMs made from this config run the JIT: requested, and allowed by the OS.
    pub fn jit_enabled(&self) -> bool {
        match self.engine {
            #[cfg(feature = "hermes")]
            Engine::Hermes => self.jit && hermes::jit_available(),
            #[cfg(feature = "jsc")]
            Engine::Jsc => self.jit,
            #[allow(unreachable_patterns)]
            _ => false,
        }
    }
}

/// A JS millisecond count as a `Duration`: NaN and negatives are zero, a count too long to represent saturates.
pub fn duration_from_ms(ms: f64) -> std::time::Duration {
    if ms.is_nan() || ms <= 0.0 {
        return std::time::Duration::ZERO;
    }
    std::time::Duration::try_from_secs_f64(ms / 1000.0).unwrap_or(std::time::Duration::MAX)
}

/// Compiles source to Hermes bytecode without a VM; safe on any thread.
pub fn compile(source: &[u8], url: &str, optimize: bool) -> Result<Vec<u8>, JsError> {
    #[cfg(feature = "hermes")]
    {
        hermes::compile_free(source, url, optimize)
    }
    #[cfg(not(feature = "hermes"))]
    {
        let _ = (source, url, optimize);
        Err(JsError::new("this build has no JavaScript VM (enable the `hermes` feature)"))
    }
}

/// After the thread's last VM generation is disposed: drops what the engine keeps per thread across generations.
pub(crate) fn release_thread(engine: Engine) {
    match engine {
        #[cfg(feature = "jsc")]
        Engine::Jsc => jsc::release_thread(),
        #[allow(unreachable_patterns)]
        _ => {}
    }
}

/// Returns freed malloc pages to the OS after a full GC.
pub(crate) fn trim_malloc() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> i32;
        }
        // SAFETY: glibc's malloc_trim only releases free memory.
        unsafe { malloc_trim(0) };
    }
    #[cfg(target_os = "android")]
    {
        unsafe extern "C" {
            fn mallopt(param: i32, value: i32) -> i32;
        }
        // SAFETY: bionic's purge only releases free memory. M_PURGE_ALL (-104, Android 14+) also empties the per-thread
        // caches; older releases refuse it (0), so M_PURGE (-101) follows.
        unsafe {
            if mallopt(-104, 0) == 0 {
                mallopt(-101, 0);
            }
        }
    }
    #[cfg(target_vendor = "apple")]
    {
        unsafe extern "C" {
            fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
        }
        // SAFETY: a null zone with goal 0 asks every malloc zone to return all the free pages it can.
        unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) };
    }
    #[cfg(windows)]
    {
        unsafe extern "system" {
            fn GetProcessHeap() -> *mut std::ffi::c_void;
            fn HeapCompact(heap: *mut std::ffi::c_void, flags: u32) -> usize;
        }
        // SAFETY: HeapCompact coalesces free blocks of the process heap (the CRT's malloc heap) and decommits large ones.
        unsafe { HeapCompact(GetProcessHeap(), 0) };
    }
}

pub fn engine_rev() -> &'static str {
    engine_rev_of(Engine::default())
}

pub fn engine_rev_of(engine: Engine) -> &'static str {
    match engine {
        #[cfg(feature = "hermes")]
        Engine::Hermes => env!("STELLA_HERMES_REV"),
        #[cfg(feature = "jsc")]
        Engine::Jsc => jsc::rev(),
        #[allow(unreachable_patterns)]
        _ => "none",
    }
}