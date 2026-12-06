use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use sha2::{Digest, Sha256};

use crate::{Failure, JsError};

/// Bytecode keyed by a caller key (T2c's module hash) or the source hash, plus the VM revision and
/// flags, written whole by rename and mapped back from disk on later loads.
pub struct BytecodeCache {
    dir: PathBuf,
    rev: String,
    optimize: bool,
    packs: Mutex<Option<Packs>>,
    live: Mutex<Vec<Weak<memmap2::Mmap>>>,
    source: Option<UnitSource>,
    used: Mutex<Used>,
    source_only: bool,
}

/// Source of a keyed unit, for recompiling it later without keeping it in the VM.
pub type UnitSource = Arc<dyn Fn(&str) -> Option<Vec<u8>> + Send + Sync>;

#[derive(Default)]
struct Used {
    #[cfg_attr(not(feature = "hermes"), allow(dead_code))]
    seen: std::collections::HashSet<String>,
    pending: Vec<(String, String)>,
    running: bool,
}

/// The units of every pack this process mapped, and which units each pack name holds now: mapping a new version of a
/// pack drops the units only its previous version held.
#[derive(Default)]
struct Packs {
    units: HashMap<String, Slice>,
    by_name: HashMap<String, (Arc<memmap2::Mmap>, Vec<String>)>,
}

/// Where one unit's bytecode lives: a whole per-unit file, or a range of a pack.
#[derive(Clone)]
pub struct Slice {
    pub map: Arc<memmap2::Mmap>,
    pub offset: usize,
    pub len: usize,
}

impl Slice {
    pub fn bytes(&self) -> &[u8] {
        &self.map[self.offset..self.offset + self.len]
    }
}

const PACK_MAGIC: &[u8; 8] = b"STLHPK01";
const PACK_ALIGN: usize = 16;

/// Every compile option the shim sets (shim.cpp `sth_compile_free`, `sth_run_source`); part of each cache key.
pub const COMPILE_OPTIONS: &str = "es6-block-scoping,tdz,generators,async-generators,bundle,v2";

/// One unit to compile ahead of use: (key, url, source).
pub type Unit = (Option<String>, String, Vec<u8>);

impl BytecodeCache {
    pub fn new(dir: PathBuf, engine_rev: &str, optimize: bool) -> Self {
        BytecodeCache { dir, rev: engine_rev.to_owned(), optimize, packs: Mutex::new(None), live: Mutex::new(Vec::new()), source: None, used: Mutex::new(Used::default()), source_only: false }
    }

    /// The unit cache for `engine`'s VM: Hermes bytecode, or for a VM that evaluates source (JSC) the units' source
    /// itself under the same keys, packs and page drop, so a boot loads units by key without transforming anything.
    pub fn for_engine(engine: crate::Engine, dir: PathBuf, optimize: bool) -> Self {
        let mut cache = Self::new(dir, crate::engine_rev_of(engine), optimize && engine.uses_bytecode());
        cache.source_only = !engine.uses_bytecode();
        cache
    }

    /// Whether units come back as Hermes bytecode (else as the source the VM evaluates).
    pub fn holds_bytecode(&self) -> bool {
        !self.source_only
    }

    /// What this cache stores for a unit's source: its bytecode, or the source itself.
    fn make(&self, source: &[u8], url: &str, optimize: bool) -> Result<Vec<u8>, JsError> {
        if self.source_only { Ok(source.to_vec()) } else { crate::compile(source, url, optimize) }
    }

    /// Lets `upgrade` recompile units this session used at -O0 at -O, fetching their source by key.
    pub fn with_source(mut self, source: Option<UnitSource>) -> Self {
        self.source = source;
        self
    }

    /// Records that this session ran keyed unit `key`, in first-use order.
    #[cfg_attr(not(feature = "hermes"), allow(dead_code))]
    pub(crate) fn note_use(&self, key: Option<&str>, url: &str) {
        let Some(key) = key.filter(|_| !self.optimize && !self.source_only && self.source.is_some()) else { return };
        let mut used = self.used.lock().unwrap_or_else(|e| e.into_inner());
        if used.seen.insert(key.to_owned()) {
            used.pending.push((key.to_owned(), url.to_owned()));
        }
    }

    /// On one background thread, recompiles at -O every unit used since the last call that only has -O0
    /// bytecode; later loads (a swap, the next boot) pick the -O build. Never blocks.
    pub fn upgrade(self: &Arc<Self>) {
        let Some(source) = self.source.clone() else { return };
        let todo = {
            let mut used = self.used.lock().unwrap_or_else(|e| e.into_inner());
            if used.running || used.pending.is_empty() {
                return;
            }
            used.running = true;
            std::mem::take(&mut used.pending)
        };
        let cache = self.clone();
        let spawned = std::thread::Builder::new().name("js-optimize".into()).spawn(move || {
            let mut upgraded = std::collections::HashSet::new();
            for (key, url) in todo {
                let hashed = cache.key_at(key.as_bytes(), true);
                if cache.slice_for(&hashed).is_some() {
                    continue;
                }
                if let Some(src) = source(&key)
                    && let Ok(bytes) = crate::compile(&src, &url, true)
                    && cache.write_file(&hashed, &bytes).is_ok()
                {
                    upgraded.insert(key);
                }
            }
            if !upgraded.is_empty() {
                cache.repack(&upgraded);
            }
            crate::trim_malloc();
            cache.used.lock().unwrap_or_else(|e| e.into_inner()).running = false;
        });
        if spawned.is_err() {
            self.used.lock().unwrap_or_else(|e| e.into_inner()).running = false;
        }
    }

    fn packs_dir(&self) -> PathBuf {
        self.dir.join("packs")
    }

    fn with_packs<R>(&self, f: impl FnOnce(&mut Packs) -> R) -> R {
        let mut guard = self.packs.lock().unwrap_or_else(|e| e.into_inner());
        let packs = guard.get_or_insert_with(|| {
            let mut all = Packs::default();
            let dir = self.packs_dir();
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.extension().is_some_and(|e| e == "pack")
                    && let Some(name) = path.file_stem().and_then(|s| s.to_str())
                    && let Some(file) = read_pointer(&path).map(|(file, _)| file)
                {
                    all.map(name, &dir.join(file));
                }
            }
            all
        });
        f(packs)
    }

    /// Bytecode for a unit from a pack or its own file, mapped but not read.
    pub fn find(&self, key: Option<&str>, source: &[u8]) -> Option<Slice> {
        self.located(key.map_or(source, str::as_bytes)).map(|(_, s)| s)
    }

    /// Optimized bytecode first (shipped with a release), then what this device compiled.
    fn located(&self, raw: &[u8]) -> Option<(String, Slice)> {
        self.levels().iter().find_map(|&optimize| {
            let hashed = self.key_at(raw, optimize);
            self.slice_for(&hashed).map(|s| (hashed, s))
        })
    }

    fn slice_for(&self, hashed: &str) -> Option<Slice> {
        if let Some(s) = self.with_packs(|p| p.units.get(hashed).cloned()) {
            return Some(s);
        }
        let file = std::fs::File::open(self.path_for(hashed)).ok()?;
        // SAFETY: cache files are only ever created whole by rename and never written after.
        let map = Arc::new(unsafe { memmap2::Mmap::map(&file) }.ok()?);
        self.live.lock().unwrap_or_else(|e| e.into_inner()).push(Arc::downgrade(&map));
        let len = map.len();
        Some(Slice { map, offset: 0, len })
    }

    /// Packs the cached units `keys` (in this order, e.g. first-use order of a boot) into `packs/<name>.hbp`;
    /// later loads of those keys map that one file. Returns how many units it holds.
    pub fn write_pack(&self, name: &str, keys: &[String]) -> Result<usize, JsError> {
        let dir = self.packs_dir();
        std::fs::create_dir_all(&dir)?;
        let _writer = PackWriter::lock(&dir, name)?;
        Ok(self.write_pack_locked(&dir, name, keys)?)
    }

    /// Writes a new pack file beside the published one and renames it over it, then its unit list; a published pack
    /// is never opened for writing again. The caller holds the pack's `PackWriter`.
    fn write_pack_locked(&self, dir: &Path, name: &str, keys: &[String]) -> std::io::Result<usize> {
        let mut seen = std::collections::HashSet::new();
        let mut units: Vec<(String, Slice)> = Vec::new();
        for k in keys {
            let Some((hashed, slice)) = self.located(k.as_bytes()) else { continue };
            if seen.insert(hashed.clone()) {
                units.push((hashed, slice));
            }
        }
        let header = PACK_MAGIC.len() + 4 + units.len() * (32 + 16);
        let mut id = Sha256::new();
        for (h, _) in &units {
            id.update(h.as_bytes());
        }
        let file = format!("{name}-{}.hbp", id.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect::<String>());
        let path = dir.join(&file);
        if !path.exists() {
            publish(&path, |out| {
                out.write_all(PACK_MAGIC)?;
                out.write_all(&(units.len() as u32).to_le_bytes())?;
                let mut offset = header.next_multiple_of(PACK_ALIGN);
                for (h, s) in &units {
                    out.write_all(h.as_bytes())?;
                    out.write_all(&(offset as u64).to_le_bytes())?;
                    out.write_all(&(s.len as u64).to_le_bytes())?;
                    offset = (offset + s.len).next_multiple_of(PACK_ALIGN);
                }
                let mut at = header;
                for (_, s) in &units {
                    let pad = at.next_multiple_of(PACK_ALIGN) - at;
                    out.write_all(&[0u8; PACK_ALIGN][..pad])?;
                    out.write_all(s.bytes())?;
                    at += pad + s.len;
                }
                Ok(())
            })?;
        }
        drop(units);
        publish(&dir.join(format!("{name}.pack")), |out| {
            out.write_all(file.as_bytes())?;
            for k in keys {
                out.write_all(b"\n")?;
                out.write_all(k.as_bytes())?;
            }
            Ok(())
        })?;
        self.with_packs(|p| p.map(name, &path));
        remove_stale(dir, name, &file);
        Ok(seen.len())
    }

    /// Rewrites every pack that lists one of `keys`, so it holds their current (preferred) build.
    fn repack(&self, keys: &std::collections::HashSet<String>) {
        let dir = self.packs_dir();
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_none_or(|e| e != "pack") {
                continue;
            }
            let Some(name) = path.file_stem().and_then(|s| s.to_str()) else { continue };
            let Ok(_writer) = PackWriter::lock(&dir, name) else { continue };
            let Some((_, listed)) = read_pointer(&path) else { continue };
            if listed.iter().any(|k| keys.contains(k)) {
                let _ = self.write_pack_locked(&dir, name, &listed);
            }
        }
    }

    /// Drops every mapped bytecode page from this process; pages fault back in from the page cache when run again.
    pub fn release_pages(&self) {
        let mut maps: Vec<Arc<memmap2::Mmap>> = Vec::new();
        {
            let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
            live.retain(|w| w.strong_count() > 0);
            maps.extend(live.iter().filter_map(Weak::upgrade));
        }
        self.with_packs(|p| {
            for s in p.units.values() {
                if !maps.iter().any(|m| Arc::ptr_eq(m, &s.map)) {
                    maps.push(s.map.clone());
                }
            }
        });
        #[cfg(unix)]
        for m in maps {
            // SAFETY: read-only file mappings; MADV_DONTNEED only drops clean pages that re-fault from the file.
            let _ = unsafe { m.unchecked_advise(memmap2::UncheckedAdvice::DontNeed) };
        }
    }

    /// Cache key of a unit compiled at `self.optimize`; lookups also accept the other level.
    pub fn key(&self, source: &[u8]) -> String {
        self.key_at(source, self.optimize)
    }

    fn key_at(&self, source: &[u8], optimize: bool) -> String {
        let mut h = Sha256::new();
        h.update(format!("{}/{}/{COMPILE_OPTIONS}", self.rev, if optimize { "O" } else { "O0" }).as_bytes());
        h.update([0]);
        h.update(source);
        h.finalize().iter().take(16).map(|b| format!("{b:02x}")).collect()
    }

    /// The levels a lookup tries: optimized bytecode first (shipped with a release), then this device's -O0.
    fn levels(&self) -> &'static [bool] {
        if self.source_only { &[false] } else { &[true, false] }
    }

    pub fn path_for(&self, key: &str) -> PathBuf {
        self.dir.join(&key[..2]).join(format!("{key}.hbc"))
    }

    pub fn contains(&self, key: Option<&str>, source: &[u8]) -> bool {
        let raw = key.map_or(source, str::as_bytes);
        self.levels().iter().any(|&optimize| {
            let hashed = self.key_at(raw, optimize);
            self.with_packs(|p| p.units.contains_key(&hashed)) || self.path_for(&hashed).exists()
        })
    }

    fn store(&self, key: Option<&str>, source: &[u8], bytes: &[u8]) -> std::io::Result<PathBuf> {
        self.write_file(&self.key(key.map_or(source, str::as_bytes)), bytes)
    }

    fn write_file(&self, hashed: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
        let path = self.path_for(hashed);
        std::fs::create_dir_all(path.parent().expect("a cache subdirectory"))?;
        publish(&path, |out| out.write_all(bytes))?;
        Ok(path)
    }

    pub(crate) fn get_or_compile(&self, key: Option<&str>, source: &[u8], compile: impl FnOnce(&[u8]) -> Result<Vec<u8>, Failure>) -> Result<Slice, Failure> {
        if let Some(s) = self.find(key, source) {
            return Ok(s);
        }
        let bytes = compile(source)?;
        let io = |e: std::io::Error| Failure::Js(e.into());
        self.store(key, source, &bytes).map_err(io)?;
        self.find(key, source).ok_or_else(|| Failure::Js(JsError::new("bytecode cache write vanished")))
    }

    /// Compiles one unit now (on the calling thread), stores it and maps it.
    pub fn compile_store(&self, key: Option<&str>, url: &str, source: &[u8]) -> Result<Slice, JsError> {
        let bytes = self.make(source, url, self.optimize)?;
        self.store(key, source, &bytes)?;
        self.find(key, source).ok_or_else(|| JsError::new("bytecode cache write vanished"))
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
            for i in 0..workers {
                let _ = std::thread::Builder::new().name(format!("js-warm-{i}")).spawn_scoped(s, || {
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some((key, url, source)) = todo.get(i) else { break };
                        let r = self.make(source, url, self.optimize).and_then(|b| self.store(key.as_deref(), source, &b).map(drop).map_err(Into::into));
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

impl Packs {
    /// Maps `path` as the current version of pack `name`, replacing the units its previous version contributed.
    fn map(&mut self, name: &str, path: &Path) {
        let Some((map, units)) = read_pack(path) else { return };
        if let Some((old, keys)) = self.by_name.remove(name) {
            for k in keys {
                if self.units.get(&k).is_some_and(|s| Arc::ptr_eq(&s.map, &old)) {
                    self.units.remove(&k);
                }
            }
        }
        let keys = units.iter().map(|(k, _)| k.clone()).collect();
        self.units.extend(units);
        self.by_name.insert(name.to_owned(), (map, keys));
    }
}

/// A mapped pack and its units.
type MappedPack = (Arc<memmap2::Mmap>, Vec<(String, Slice)>);

fn read_pack(path: &Path) -> Option<MappedPack> {
    let file = std::fs::File::open(path).ok()?;
    // SAFETY: packs are only ever published whole by rename (`publish`) and never opened for writing after.
    let map = Arc::new(unsafe { memmap2::Mmap::map(&file) }.ok()?);
    if map.len() < 12 || &map[..8] != PACK_MAGIC {
        return None;
    }
    let count = u32::from_le_bytes(map[8..12].try_into().unwrap_or_default()) as usize;
    let mut units = Vec::with_capacity(count);
    for i in 0..count {
        let at = 12 + i * 48;
        let entry = map.get(at..at + 48)?;
        let (Ok(hash), Ok(off), Ok(len)) = (std::str::from_utf8(&entry[..32]), entry[32..40].try_into().map(u64::from_le_bytes), entry[40..48].try_into().map(u64::from_le_bytes)) else { return None };
        let (offset, len) = (off as usize, len as usize);
        if offset.checked_add(len).is_some_and(|end| end <= map.len()) {
            units.push((hash.to_owned(), Slice { map: map.clone(), offset, len }));
        }
    }
    Some((map, units))
}

/// A pack's pointer file (`packs/<name>.pack`): the immutable pack file it names, then the unit keys it was written with.
fn read_pointer(path: &Path) -> Option<(String, Vec<String>)> {
    let text = std::fs::read_to_string(path).ok()?;
    let mut lines = text.lines();
    let file = lines.next().filter(|f| f.ends_with(".hbp") && !f.contains(['/', '\\']))?.to_owned();
    Some((file, lines.map(str::to_owned).collect()))
}

/// Deletes the files of pack `name` its pointer no longer names: older pack versions, the single-file layout before
/// pointers, and temp files left by a writer that died. Called under the pack's `PackWriter`; a file another process
/// still maps (Windows refuses to delete it) stays until a later write.
fn remove_stale(dir: &Path, name: &str, current: &str) {
    const ABANDONED: std::time::Duration = std::time::Duration::from_secs(600);
    let versioned = |file: &str| file.strip_prefix(name).and_then(|r| r.strip_prefix('-')).and_then(|r| r.strip_suffix(".hbp")).is_some_and(|id| id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()));
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let file = entry.file_name().to_string_lossy().into_owned();
        let stale = if file == current {
            false
        } else if versioned(&file) || file == format!("{name}.hbp") || file == format!("{name}.units") {
            true
        } else if (file.starts_with(&format!("{name}.")) || file.starts_with(&format!("{name}-"))) && file.contains(".tmp") {
            entry.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|age| age > ABANDONED))
        } else {
            false
        };
        if stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Writes a file under a name no other writer uses (created exclusively), syncs it and renames it to `path`, so
/// readers only ever see a whole file and nobody holds a writable descriptor to a published one.
fn publish(path: &Path, write: impl FnOnce(&mut std::io::BufWriter<&std::fs::File>) -> std::io::Result<()>) -> std::io::Result<()> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let base = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let (tmp, file) = loop {
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let tmp = path.with_file_name(format!("{base}.{}.{n}.tmp", std::process::id()));
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp) {
            Ok(file) => break (tmp, file),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    };
    let written = (|| {
        let mut out = std::io::BufWriter::with_capacity(1 << 16, &file);
        write(&mut out)?;
        out.flush()?;
        drop(out);
        file.sync_all()
    })();
    drop(file);
    match written.and_then(|()| std::fs::rename(&tmp, path)) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// One writer per pack at a time, across the threads of this process (the JS `writePack` task and the idle -O
/// repack) and across processes sharing the cache (an OS file lock on `packs/<name>.lock`).
struct PackWriter {
    _file: std::fs::File,
    _local: std::sync::MutexGuard<'static, ()>,
}

impl PackWriter {
    fn lock(dir: &Path, name: &str) -> std::io::Result<PackWriter> {
        static LOCAL: OnceLock<Mutex<HashMap<PathBuf, &'static Mutex<()>>>> = OnceLock::new();
        let path = dir.join(format!("{name}.lock"));
        let local: &'static Mutex<()> = LOCAL.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner()).entry(path.clone()).or_insert_with(|| Box::leak(Box::new(Mutex::new(()))));
        let guard = local.lock().unwrap_or_else(|e| e.into_inner());
        let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(&path)?;
        file.lock()?;
        Ok(PackWriter { _file: file, _local: guard })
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
                        && let Ok(bytes) = cache.make(&source, &url, cache.optimize)
                    {
                        let _ = cache.store(key.as_deref(), &source, &bytes);
                    }
                }
            });
        }
        Mutex::new(tx)
    })
}
