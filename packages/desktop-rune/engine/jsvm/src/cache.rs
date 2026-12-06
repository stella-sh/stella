use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Sender, channel};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::{Failure, JsError};

/// Bytecode keyed by a caller key (T2c's module hash) or the source hash, plus the VM revision and
/// flags, written whole by rename and mapped back from disk on later loads.
pub struct BytecodeCache {
    dir: PathBuf,
    rev: String,
    optimize: bool,
    store: Arc<Mutex<Store>>,
    damaged: AtomicBool,
    live: Mutex<Vec<Weak<memmap2::Mmap>>>,
    source: Option<UnitSource>,
    used: Mutex<Used>,
    source_only: bool,
    vm_bytecode: bool,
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

/// What every cache on one directory in this process shares: its mapped packs, the units found damaged (served again
/// only once rewritten) and the units whose checksum this process already verified.
#[derive(Default)]
struct Store {
    packs: Option<Packs>,
    evicted: HashSet<String>,
    checked: HashSet<String>,
    scanned: bool,
}

fn store_for(dir: &Path) -> Arc<Mutex<Store>> {
    static ALL: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<Store>>>>> = OnceLock::new();
    ALL.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner()).entry(dir.to_path_buf()).or_default().clone()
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
    /// XXH3-128 of `bytes()`, as written beside them.
    pub sum: [u8; SUM_LEN],
}

impl Slice {
    pub fn bytes(&self) -> &[u8] {
        &self.map[self.offset..self.offset + self.len]
    }
}

const PACK_MAGIC: &[u8; 8] = b"STLHPK03";
const PACK_ENTRY: usize = 32 + 8 + 8 + SUM_LEN;
const UNIT_TRAILER: &[u8; 8] = b"STLHXX31";
pub const SUM_LEN: usize = 16;

fn sum_of(bytes: &[u8]) -> [u8; SUM_LEN] {
    xxhash_rust::xxh3::xxh3_128(bytes).to_le_bytes()
}

/// A unit file is its bytes, their `sum_of`, then `UNIT_TRAILER`: the length of the bytes and their sum.
fn unit_trailer(file: &[u8]) -> Option<(usize, [u8; SUM_LEN])> {
    let len = file.len().checked_sub(SUM_LEN + UNIT_TRAILER.len())?;
    (&file[len + SUM_LEN..] == UNIT_TRAILER).then(|| (len, file[len..len + SUM_LEN].try_into().unwrap_or_default()))
}
const PACK_ALIGN: usize = 16;

/// Every compile option the shim sets (shim.cpp `sth_compile_free`, `sth_run_source`); part of each cache key.
pub const COMPILE_OPTIONS: &str = "es6-block-scoping,tdz,generators,async-generators,bundle,v2";

/// One unit to compile ahead of use: (key, url, source).
pub type Unit = (Option<String>, String, Vec<u8>);

impl BytecodeCache {
    pub fn new(dir: PathBuf, engine_rev: &str, optimize: bool) -> Self {
        BytecodeCache { store: store_for(&dir), damaged: AtomicBool::new(false), dir, rev: engine_rev.to_owned(), optimize, live: Mutex::new(Vec::new()), source: None, used: Mutex::new(Used::default()), source_only: false, vm_bytecode: false }
    }

    /// The unit cache for `engine`'s VM: Hermes bytecode, or for a VM that evaluates source (JSC) the units' source
    /// itself under the same keys, packs and page drop, so a boot loads units by key without transforming anything.
    pub fn for_engine(engine: crate::Engine, dir: PathBuf, optimize: bool) -> Self {
        let mut cache = Self::new(dir, crate::engine_rev_of(engine), optimize && engine.uses_bytecode());
        cache.source_only = !engine.uses_bytecode();
        cache.vm_bytecode = cfg!(feature = "jsc") && engine == crate::Engine::Jsc;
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

    fn shared(&self) -> MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn with_packs<R>(&self, f: impl FnOnce(&mut Packs) -> R) -> R {
        let mut guard = self.shared();
        let packs = guard.packs.get_or_insert_with(|| {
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
            self.slice_for(&hashed).filter(|s| self.intact(&hashed, s)).map(|s| (hashed, s))
        })
    }

    fn slice_for(&self, hashed: &str) -> Option<Slice> {
        if self.shared().evicted.contains(hashed) {
            return None;
        }
        if let Some(s) = self.with_packs(|p| p.units.get(hashed).cloned()) {
            return Some(s);
        }
        let path = self.path_for(hashed);
        let mapped = std::fs::File::open(&path).and_then(|file| {
            // SAFETY: cache files are only ever created whole by rename and never written after.
            unsafe { memmap2::Mmap::map(&file) }
        });
        let map = match mapped {
            Ok(map) => Arc::new(map),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(_) => {
                self.evict(hashed);
                return None;
            }
        };
        let Some((len, sum)) = unit_trailer(&map) else {
            self.evict(hashed);
            return None;
        };
        self.live.lock().unwrap_or_else(|e| e.into_inner()).push(Arc::downgrade(&map));
        Some(Slice { map, offset: 0, len, sum })
    }

    /// Whether a unit's bytes still match the checksum written with them; checked once per unit per process, on
    /// its first load, so a boot reads only the units it runs. A damaged unit is evicted.
    fn intact(&self, hashed: &str, s: &Slice) -> bool {
        if self.shared().checked.contains(hashed) {
            return true;
        }
        if sum_of(s.bytes()) == s.sum {
            self.shared().checked.insert(hashed.to_owned());
            return true;
        }
        self.evict(hashed);
        false
    }

    /// Stops serving unit `hashed` and removes it from disk: its own file, and the pointer of every pack holding it
    /// (so later processes map none of them and their other units come from their own files until repacked).
    fn evict(&self, hashed: &str) {
        let (packs, scan) = {
            let mut store = self.shared();
            let scan = !std::mem::replace(&mut store.scanned, true);
            store.evicted.insert(hashed.to_owned());
            store.checked.remove(hashed);
            match store.packs.as_mut() {
                Some(p) => {
                    p.units.remove(hashed);
                    (p.by_name.iter().filter(|(_, (_, keys))| keys.iter().any(|k| k == hashed)).map(|(name, _)| name.clone()).collect(), scan)
                }
                None => (Vec::new(), scan),
            }
        };
        let _ = std::fs::remove_file(self.path_for(hashed));
        for name in packs {
            let _ = std::fs::remove_file(self.packs_dir().join(format!("{name}.pack")));
        }
        if scan {
            self.evict_damaged();
        }
    }

    /// Checks every unit file and pack unit once, after the first damaged one: what damaged one (a power loss, a full
    /// disk) usually damaged others, and evicting them all now lets one host reload ship every source it needs.
    fn evict_damaged(&self) {
        for sub in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            if sub.file_name().len() != 2 {
                continue;
            }
            for entry in std::fs::read_dir(sub.path()).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.extension().is_some_and(|e| e == "hbc")
                    && let Some(hashed) = path.file_stem().and_then(|s| s.to_str())
                    && !file_intact(&path)
                    && std::fs::remove_file(&path).is_err()
                {
                    self.shared().evicted.insert(hashed.to_owned());
                }
            }
        }
        let units: Vec<(String, Slice)> = self.with_packs(|p| p.units.iter().map(|(k, s)| (k.clone(), s.clone())).collect());
        for (hashed, slice) in units {
            self.intact(&hashed, &slice);
        }
    }

    /// A keyed unit its caller expected cached that is missing or damaged: compiled again from the pipeline's source
    /// when it can still make it; otherwise the host reloads (`take_damaged`) and that boot ships the unit's source,
    /// since `contains` no longer reports it.
    pub fn recover(&self, key: Option<&str>, url: &str) -> Option<Slice> {
        let source = key.zip(self.source.as_ref()).and_then(|(k, source)| source(k));
        let slice = source.and_then(|src| self.compile_store(key, url, &src).ok());
        if slice.is_none() {
            self.damaged.store(true, Ordering::Relaxed);
        }
        slice
    }

    /// Whether a load since the last call found a unit missing or damaged with no source to rebuild it from.
    pub fn take_damaged(&self) -> bool {
        self.damaged.swap(false, Ordering::Relaxed)
    }

    /// Forgets every cached unit and pack, after repeated VM deaths: later loads compile from source. A file another
    /// process still maps (Windows refuses to delete it) stays on disk but is never served again by this process.
    pub fn clear(&self) {
        let mut keys = Vec::new();
        for sub in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            if sub.file_name().len() != 2 {
                continue;
            }
            for entry in std::fs::read_dir(sub.path()).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.extension().is_some_and(|e| e == "hbc")
                    && let Some(key) = path.file_stem().and_then(|s| s.to_str())
                {
                    keys.push(key.to_owned());
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
        for entry in std::fs::read_dir(self.packs_dir()).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "pack" || e == "hbp") {
                let _ = std::fs::remove_file(&path);
            }
        }
        let mut store = self.shared();
        if let Some(p) = store.packs.as_mut() {
            keys.extend(p.units.keys().cloned());
        }
        store.packs = Some(Packs::default());
        store.checked.clear();
        store.evicted.extend(keys);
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
        let header = PACK_MAGIC.len() + 4 + units.len() * PACK_ENTRY;
        let mut id = Sha256::new();
        id.update(PACK_MAGIC);
        for (h, _) in &units {
            id.update(h.as_bytes());
        }
        let file = format!("{name}-{}.hbp", id.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect::<String>());
        let path = dir.join(&file);
        if read_pack(&path).is_none() {
            publish(&path, |out| {
                out.write_all(PACK_MAGIC)?;
                out.write_all(&(units.len() as u32).to_le_bytes())?;
                let mut offset = header.next_multiple_of(PACK_ALIGN);
                for (h, s) in &units {
                    out.write_all(h.as_bytes())?;
                    out.write_all(&(offset as u64).to_le_bytes())?;
                    out.write_all(&(s.len as u64).to_le_bytes())?;
                    out.write_all(&s.sum)?;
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

    /// Once per process, on a background thread: marks the units and packs this process used as used now, then deletes
    /// cache files (any engine revision) unused for `UNUSED_FOR`, and, while the cache holds more than `DISK_HIGH`,
    /// the least recently used ones unused for `IDLE_FOR` until it holds `DISK_LOW`. One sweeper at a time across
    /// processes; files this process uses are kept. A file another process still maps stays valid in that process
    /// (Unix) or cannot be deleted (Windows), and a unit it loads later and finds gone is built again (`recover`).
    pub fn sweep_disk(self: &Arc<Self>) {
        static STARTED: AtomicBool = AtomicBool::new(false);
        if STARTED.swap(true, Ordering::Relaxed) {
            return;
        }
        let cache = self.clone();
        let _ = std::thread::Builder::new().name("js-cache-sweep".into()).spawn(move || cache.sweep_disk_now());
    }

    fn sweep_disk_now(&self) {
        const UNUSED_FOR: Duration = Duration::from_secs(14 * 24 * 3600);
        const IDLE_FOR: Duration = Duration::from_secs(24 * 3600);
        const ABANDONED: Duration = Duration::from_secs(600);
        const DISK_HIGH: u64 = 256 << 20;
        const DISK_LOW: u64 = 160 << 20;
        let Ok(lock) = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(self.dir.join("sweep.lock")) else { return };
        if lock.try_lock().is_err() {
            return;
        }
        let packs_dir = self.packs_dir();
        let mut kept: HashSet<PathBuf> = HashSet::new();
        {
            let store = self.shared();
            kept.extend(store.checked.iter().map(|k| self.path_for(k)));
            if self.vm_bytecode {
                kept.extend(store.checked.iter().map(|k| self.vm_bytecode_path(k)).filter(|p| p.exists()));
            }
            for name in store.packs.iter().flat_map(|p| p.by_name.keys()) {
                let pointer = packs_dir.join(format!("{name}.pack"));
                if let Some((file, _)) = read_pointer(&pointer) {
                    kept.insert(packs_dir.join(file));
                }
                kept.insert(pointer);
            }
        }
        for path in &kept {
            touch(path);
        }
        let age = |m: &std::fs::Metadata| m.modified().ok().and_then(|t| t.elapsed().ok()).unwrap_or_default();
        let mut items: Vec<(Duration, u64, Vec<PathBuf>)> = Vec::new();
        let remove_abandoned = |entry: &std::fs::DirEntry, m: &std::fs::Metadata| {
            let temp = entry.file_name().to_string_lossy().ends_with(".tmp");
            if temp && age(m) > ABANDONED {
                let _ = std::fs::remove_file(entry.path());
            }
            temp
        };
        for sub in std::fs::read_dir(&self.dir).into_iter().flatten().flatten() {
            if sub.file_name().len() != 2 {
                continue;
            }
            for entry in std::fs::read_dir(sub.path()).into_iter().flatten().flatten() {
                let Ok(m) = entry.metadata() else { continue };
                if !remove_abandoned(&entry, &m) {
                    items.push((age(&m), m.len(), vec![entry.path()]));
                }
            }
        }
        let mut named = HashSet::new();
        for entry in std::fs::read_dir(&packs_dir).into_iter().flatten().flatten() {
            let path = entry.path();
            let Ok(m) = entry.metadata() else { continue };
            if remove_abandoned(&entry, &m) || path.extension().is_none_or(|e| e != "pack") {
                continue;
            }
            let file = read_pointer(&path).map(|(file, _)| packs_dir.join(file));
            let pack = file.as_ref().and_then(|f| std::fs::metadata(f).ok());
            named.extend(file.clone());
            let (when, size) = pack.as_ref().map_or((age(&m), m.len()), |p| (age(p).min(age(&m)), p.len() + m.len()));
            items.push((when, size, [Some(path), file].into_iter().flatten().collect()));
        }
        for entry in std::fs::read_dir(&packs_dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|e| e == "hbp")
                && !named.contains(&path)
                && let Ok(m) = entry.metadata()
            {
                items.push((age(&m), m.len(), vec![path]));
            }
        }
        items.retain(|(_, _, paths)| !paths.iter().any(|p| kept.contains(p)));
        items.sort_by_key(|item| std::cmp::Reverse(item.0));
        let mut total: u64 = items.iter().map(|(_, size, _)| size).sum::<u64>();
        let over = total > DISK_HIGH;
        for (when, size, paths) in items {
            if when > UNUSED_FOR || (over && total > DISK_LOW && when > IDLE_FOR) {
                for path in paths {
                    let _ = std::fs::remove_file(path);
                }
                total -= size;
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
        #[cfg(windows)]
        for m in maps {
            unsafe extern "system" {
                fn VirtualUnlock(address: *const std::ffi::c_void, size: usize) -> i32;
            }
            // SAFETY: VirtualUnlock on pages that are not locked removes them from the working set (documented, and it
            // reports ERROR_NOT_LOCKED); these are clean read-only file pages that fault back from the file cache.
            unsafe { VirtualUnlock(m.as_ptr().cast(), m.len()) };
        }
        #[cfg(not(any(unix, windows)))]
        drop(maps);
    }

    /// Cache key of a unit compiled at `self.optimize`; lookups also accept the other level.
    pub fn key(&self, source: &[u8]) -> String {
        self.key_at(source, self.optimize)
    }

    fn key_at(&self, source: &[u8], optimize: bool) -> String {
        let mut h = Sha256::new();
        h.update(format!("{}/{}/{COMPILE_OPTIONS}/{}", self.rev, if optimize { "O" } else { "O0" }, String::from_utf8_lossy(UNIT_TRAILER)).as_bytes());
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

    /// Beside a source unit: the bytecode its VM encoded for it, which the VM decodes from instead of parsing.
    fn vm_bytecode_path(&self, hashed: &str) -> PathBuf {
        self.path_for(hashed).with_extension("jscbc")
    }

    fn lacks_vm_bytecode(&self, key: Option<&str>, source: &[u8]) -> bool {
        self.vm_bytecode && !self.vm_bytecode_path(&self.key(key.map_or(source, str::as_bytes))).exists()
    }

    /// The VM bytecode stored beside keyed unit `key`, mapped; a damaged file is removed so the unit loads from source.
    pub(crate) fn vm_bytecode(&self, key: &str) -> Option<Slice> {
        if !self.vm_bytecode {
            return None;
        }
        let path = self.vm_bytecode_path(&self.key(key.as_bytes()));
        let file = std::fs::File::open(&path).ok()?;
        // SAFETY: cache files are only ever created whole by rename and never written after.
        let map = Arc::new(unsafe { memmap2::Mmap::map(&file) }.ok()?);
        let Some((len, sum)) = unit_trailer(&map).filter(|&(len, sum)| sum_of(&map[..len]) == sum) else {
            let _ = std::fs::remove_file(&path);
            return None;
        };
        self.live.lock().unwrap_or_else(|e| e.into_inner()).push(Arc::downgrade(&map));
        Some(Slice { map, offset: 0, len, sum })
    }

    /// Encodes and stores a unit's VM bytecode; a unit the VM can't encode just loads from source.
    fn store_vm_bytecode(&self, key: Option<&str>, url: &str, source: &[u8]) {
        if !self.vm_bytecode {
            return;
        }
        #[cfg(feature = "jsc")]
        {
            let Ok(bytes) = crate::jsc::bytecode(source, url) else { return };
            let path = self.vm_bytecode_path(&self.key(key.map_or(source, str::as_bytes)));
            let _ = std::fs::create_dir_all(path.parent().expect("a cache subdirectory")).and_then(|()| {
                publish(&path, |out| {
                    out.write_all(&bytes)?;
                    out.write_all(&sum_of(&bytes))?;
                    out.write_all(UNIT_TRAILER)
                })
            });
        }
        #[cfg(not(feature = "jsc"))]
        let _ = (key, url, source);
    }

    pub fn contains(&self, key: Option<&str>, source: &[u8]) -> bool {
        let raw = key.map_or(source, str::as_bytes);
        self.levels().iter().any(|&optimize| {
            let hashed = self.key_at(raw, optimize);
            !self.shared().evicted.contains(&hashed) && (self.with_packs(|p| p.units.contains_key(&hashed)) || self.path_for(&hashed).exists())
        })
    }

    fn store(&self, key: Option<&str>, source: &[u8], bytes: &[u8]) -> std::io::Result<PathBuf> {
        self.write_file(&self.key(key.map_or(source, str::as_bytes)), bytes)
    }

    fn write_file(&self, hashed: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
        let path = self.path_for(hashed);
        std::fs::create_dir_all(path.parent().expect("a cache subdirectory"))?;
        publish(&path, |out| {
            out.write_all(bytes)?;
            out.write_all(&sum_of(bytes))?;
            out.write_all(UNIT_TRAILER)
        })?;
        self.shared().evicted.remove(hashed);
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

    /// Compiles every missing unit in parallel on all cores and stores it, with its VM bytecode where the VM makes
    /// its own; returns how many were compiled.
    pub fn warm(&self, units: Vec<Unit>) -> Result<usize, JsError> {
        let todo: Vec<(bool, Unit)> = units
            .into_iter()
            .filter_map(|u| {
                let missing = !self.contains(u.0.as_deref(), &u.2);
                (missing || self.lacks_vm_bytecode(u.0.as_deref(), &u.2)).then_some((missing, u))
            })
            .collect();
        let workers = std::thread::available_parallelism().map_or(4, |n| n.get()).min(todo.len().max(1));
        let next = std::sync::atomic::AtomicUsize::new(0);
        let failed: Mutex<Option<JsError>> = Mutex::new(None);
        std::thread::scope(|s| {
            for i in 0..workers {
                let _ = std::thread::Builder::new().name(format!("js-warm-{i}")).spawn_scoped(s, || {
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some((missing, (key, url, source))) = todo.get(i) else { break };
                        let r = if *missing { self.make(source, url, self.optimize).and_then(|b| self.store(key.as_deref(), source, &b).map(drop).map_err(Into::into)) } else { Ok(()) };
                        match r {
                            Ok(()) => self.store_vm_bytecode(key.as_deref(), url, source),
                            Err(e) => {
                                failed.lock().unwrap().get_or_insert(e);
                            }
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
        let at = 12 + i * PACK_ENTRY;
        let entry = map.get(at..at + PACK_ENTRY)?;
        let (Ok(hash), Ok(off), Ok(len), Ok(sum)) = (std::str::from_utf8(&entry[..32]), entry[32..40].try_into().map(u64::from_le_bytes), entry[40..48].try_into().map(u64::from_le_bytes), entry[48..].try_into()) else { return None };
        let (offset, len) = (off as usize, len as usize);
        if offset.checked_add(len).is_some_and(|end| end <= map.len()) {
            units.push((hash.to_owned(), Slice { map: map.clone(), offset, len, sum }));
        }
    }
    Some((map, units))
}

fn file_intact(path: &Path) -> bool {
    let Ok(file) = std::fs::File::open(path) else { return true };
    // SAFETY: cache files are only ever created whole by rename and never written after.
    let Ok(map) = (unsafe { memmap2::Mmap::map(&file) }) else { return false };
    unit_trailer(&map).is_some_and(|(len, sum)| sum_of(&map[..len]) == sum)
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
        Ok(()) => {
            sync_dir(path);
            Ok(())
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Marks a cache file as used now (its modification time), for `sweep_disk`.
fn touch(path: &Path) {
    let mut open = std::fs::OpenOptions::new();
    open.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_WRITE_ATTRIBUTES: setting a file's times needs it on Windows; the contents stay read-only.
        open.access_mode(0x100);
    }
    if let Ok(file) = open.open(path) {
        let _ = file.set_modified(std::time::SystemTime::now());
    }
}

/// Makes a rename into `path`'s directory durable, so a power loss cannot leave the directory naming a file whose
/// contents were never written.
fn sync_dir(path: &Path) {
    #[cfg(unix)]
    if let Some(dir) = path.parent()
        && let Ok(dir) = std::fs::File::open(dir)
    {
        let _ = dir.sync_all();
    }
    #[cfg(not(unix))]
    let _ = path;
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
