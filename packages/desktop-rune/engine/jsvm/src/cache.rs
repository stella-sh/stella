use std::path::PathBuf;
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex, OnceLock};

use sha2::{Digest, Sha256};

use crate::{Failure, JsError};

/// Bytecode keyed by a caller key (T2c's module hash) or the source hash, plus the VM revision and
/// flags, written whole by rename and mapped back from disk on later loads.
pub struct BytecodeCache {
    dir: PathBuf,
    tag: String,
    optimize: bool,
}

/// Every compile option the shim sets (shim.cpp `sth_compile_free`, `sth_run_source`); part of each cache key.
pub const COMPILE_OPTIONS: &str = "es6-block-scoping,generators,async-generators,bundle,v1";

/// One unit to compile ahead of use: (key, url, source).
pub type Unit = (Option<String>, String, Vec<u8>);

impl BytecodeCache {
    pub fn new(dir: PathBuf, engine_rev: &str, optimize: bool) -> Self {
        BytecodeCache { dir, tag: format!("{engine_rev}/{}/{COMPILE_OPTIONS}", if optimize { "O" } else { "O0" }), optimize }
    }

    pub fn key(&self, source: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(self.tag.as_bytes());
        h.update([0]);
        h.update(source);
        h.finalize().iter().take(16).map(|b| format!("{b:02x}")).collect()
    }

    pub fn path_for(&self, key: &str) -> PathBuf {
        self.dir.join(&key[..2]).join(format!("{key}.hbc"))
    }

    fn unit_path(&self, key: Option<&str>, source: &[u8]) -> PathBuf {
        self.path_for(&self.key(key.map_or(source, str::as_bytes)))
    }

    pub fn lookup(&self, key: Option<&str>, source: &[u8]) -> Option<Arc<memmap2::Mmap>> {
        let file = std::fs::File::open(self.unit_path(key, source)).ok()?;
        // SAFETY: cache files are only ever created whole by rename and never written after.
        unsafe { memmap2::Mmap::map(&file) }.ok().map(Arc::new)
    }

    pub fn contains(&self, key: Option<&str>, source: &[u8]) -> bool {
        self.unit_path(key, source).exists()
    }

    fn store(&self, key: Option<&str>, source: &[u8], bytes: &[u8]) -> std::io::Result<PathBuf> {
        let path = self.unit_path(key, source);
        std::fs::create_dir_all(path.parent().expect("a cache subdirectory"))?;
        let tmp = path.with_extension(format!("tmp{}-{:?}", std::process::id(), std::thread::current().id()).replace(['(', ')'], ""));
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(&tmp, &path)?;
        Ok(path)
    }

    pub(crate) fn get_or_compile(&self, key: Option<&str>, source: &[u8], compile: impl FnOnce(&[u8]) -> Result<Vec<u8>, Failure>) -> Result<Arc<memmap2::Mmap>, Failure> {
        if let Some(map) = self.lookup(key, source) {
            return Ok(map);
        }
        let bytes = compile(source)?;
        let io = |e: std::io::Error| Failure::Js(e.into());
        let path = self.store(key, source, &bytes).map_err(io)?;
        let file = std::fs::File::open(&path).map_err(io)?;
        // SAFETY: as above.
        let map = unsafe { memmap2::Mmap::map(&file) }.map_err(io)?;
        Ok(Arc::new(map))
    }

    /// Compiles one missing unit on the shared background compiler and stores it. Never blocks.
    pub fn fill_later(self: &Arc<Self>, unit: Unit) {
        let _ = background().lock().map(|tx| tx.send((self.clone(), unit)));
    }

    /// Compiles every missing unit in parallel on all cores and stores it; returns how many were compiled.
    pub fn warm(&self, units: Vec<Unit>) -> Result<usize, JsError> {
        let todo: Vec<Unit> = units.into_iter().filter(|(k, _, s)| !self.contains(k.as_deref(), s)).collect();
        let workers = std::thread::available_parallelism().map_or(4, |n| n.get()).min(todo.len().max(1));
        let next = std::sync::atomic::AtomicUsize::new(0);
        let failed: Mutex<Option<JsError>> = Mutex::new(None);
        std::thread::scope(|s| {
            for _ in 0..workers {
                s.spawn(|| {
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some((key, url, source)) = todo.get(i) else { break };
                        let r = crate::compile(source, url, self.optimize).and_then(|b| self.store(key.as_deref(), source, &b).map(drop).map_err(Into::into));
                        if let Err(e) = r {
                            failed.lock().unwrap().get_or_insert(e);
                        }
                    }
                });
            }
        });
        match failed.into_inner().unwrap() {
            Some(e) => Err(e),
            None => Ok(todo.len()),
        }
    }
}

type FillJob = (Arc<BytecodeCache>, Unit);

fn background() -> &'static Mutex<Sender<FillJob>> {
    static TX: OnceLock<Mutex<Sender<FillJob>>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = channel::<FillJob>();
        let rx = Arc::new(Mutex::new(rx));
        let workers = std::thread::available_parallelism().map_or(2, |n| n.get() / 2).max(1);
        for i in 0..workers {
            let rx = rx.clone();
            let _ = std::thread::Builder::new().name(format!("js-compile-{i}")).spawn(move || {
                loop {
                    let job = rx.lock().ok().and_then(|r| r.recv().ok());
                    let Some((cache, (key, url, source))) = job else { break };
                    if !cache.contains(key.as_deref(), &source)
                        && let Ok(bytes) = crate::compile(&source, &url, cache.optimize)
                    {
                        let _ = cache.store(key.as_deref(), &source, &bytes);
                    }
                }
            });
        }
        Mutex::new(tx)
    })
}
