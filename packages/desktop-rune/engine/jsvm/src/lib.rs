//! An embedded JavaScript VM on its own thread, independent of the engine behind it.
//!
//! Public contract (see INTERFACES.md "T2a hermes-core"): [`Host`] owns one JS thread with an event
//! loop; [`Module`] registers native functions written against plain Rust types ([`Args`],
//! [`Value`]); [`Callback`] calls back into JS from any thread.

#![cfg_attr(not(feature = "hermes"), allow(dead_code))]

mod cache;
mod host;
mod value;
#[cfg(feature = "hermes")]
mod hermes;

pub use cache::{BytecodeCache, Unit, UnitSource};
pub use host::{Config, Control, Event, EventHook, Host, HostHandle};
pub use value::{Args, Callback, Cx, Job, JsError, Module, NativeFn, PromiseFn, Resolver, SyncFn, TaskFn, Value};

pub use host::{DeferredId, FnId};

pub struct HeapStats {
    pub allocated: u64,
    pub heap_size: u64,
    pub va: u64,
    pub malloc_estimate: u64,
    pub collections: u32,
}

pub(crate) enum Code<'a> {
    Source(&'a [u8]),
    Bytecode(cache::Slice),
}

pub(crate) enum Failure {
    Js(JsError),
    Oom(String),
    Dead(String),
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
    fn collect(&mut self);
    fn heap(&mut self) -> HeapStats;
    fn dispose(self: Box<Self>, dead: bool);
}

pub(crate) fn create_vm(config: &Config, generation: u32, cache: Option<std::sync::Arc<BytecodeCache>>) -> Result<Box<dyn Vm>, String> {
    #[cfg(feature = "hermes")]
    {
        hermes::Hermes::create(config, generation, cache).map(|v| Box::new(v) as Box<dyn Vm>)
    }
    #[cfg(not(feature = "hermes"))]
    {
        let _ = (config, generation, cache);
        Err("this build has no JavaScript VM (enable the `hermes` feature)".into())
    }
}

impl Config {
    /// Whether VMs made from this config run the JIT: requested, and allowed by the OS.
    pub fn jit_enabled(&self) -> bool {
        #[cfg(feature = "hermes")]
        {
            self.jit && hermes::jit_available()
        }
        #[cfg(not(feature = "hermes"))]
        {
            false
        }
    }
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
}

pub fn engine_rev() -> &'static str {
    #[cfg(feature = "hermes")]
    {
        env!("STELLA_HERMES_REV")
    }
    #[cfg(not(feature = "hermes"))]
    {
        "none"
    }
}