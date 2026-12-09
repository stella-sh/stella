use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;

use sha2::{Digest, Sha256};

use crate::fsafe::{self, Dir, Kind};
use crate::{Failure, JsError};

/// Bytecode keyed by a caller key (T2c's module hash) or the source hash, plus the VM revision and
/// flags, written whole by rename and mapped back from disk on later loads.
///
/// Trust: the directory is used only when it belongs to this user and no other account can write it (`fsafe`);
/// otherwise this process caches in a fresh private directory. Every entry's checksum covers its key, so an entry
/// cannot stand in for another unit.
pub struct BytecodeCache {
    dir: PathBuf,
    rev: String,
    optimize: bool,
    shared: Arc<Shared>,
    damaged: AtomicBool,
    live: Mutex<Vec<Weak<memmap2::Mmap>>>,
    source: Option<UnitSource>,
    /// The source `recover` made units with since the last `upgrade` pass, which takes it over and drops it at its end.
    recovery: Mutex<Option<Box<dyn FnMut(&str) -> Option<Vec<u8>> + Send>>>,
    used: Mutex<Used>,
    source_only: bool,
    vm_bytecode: bool,
}

/// Source of keyed units, for recompiling them later without keeping them in the VM: called once per `upgrade` pass, and
/// what it returns, with anything it built to answer, is dropped when the pass ends.
pub type UnitSource = Arc<dyn Fn() -> Box<dyn FnMut(&str) -> Option<Vec<u8>> + Send> + Send + Sync>;

#[derive(Default)]
struct Used {
    #[cfg_attr(not(feature = "hermes"), allow(dead_code))]
    seen: std::collections::HashSet<String>,
    pending: Vec<(String, String)>,
    running: bool,
}

/// What every cache on one directory in this process shares.
struct Shared {
    /// The directory actually used (`fsafe::trusted_root`); empty when only memory is.
    root: PathBuf,
    store: Mutex<Store>,
    /// Persistence failed for good (read-only, full, no permission): later entries stay in memory only.
    disk_off: AtomicBool,
    publish_failures: AtomicU64,
    /// Bumped by `clear`: publishes queued before it are dropped.
    epoch: AtomicU64,
    publisher: Mutex<Option<Sender<Job>>>,
    /// One gate per unit being compiled: VMs that miss the same unit at once wait for the first compile.
    compiling: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

/// The mapped packs, the units found damaged (served again only once rewritten), the artifacts whose checksum this
/// process already verified, compiled units not yet on disk, and the units a live graph was promised.
#[derive(Default)]
struct Store {
    packs: Option<Packs>,
    evicted: HashSet<String>,
    checked: HashSet<(String, u64)>,
    scanned: bool,
    memory: HashMap<String, Slice>,
    memory_bytes: usize,
    rejected: HashSet<String>,
    pinned: HashSet<String>,
}

fn shared_for(dir: &Path) -> Arc<Shared> {
    static ALL: OnceLock<Mutex<HashMap<PathBuf, Arc<Shared>>>> = OnceLock::new();
    ALL.get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(dir.to_path_buf())
        .or_insert_with(|| {
            let root = fsafe::trusted_root(dir);
            Arc::new(Shared { disk_off: AtomicBool::new(root.as_os_str().is_empty()), root, store: Mutex::default(), publish_failures: AtomicU64::new(0), epoch: AtomicU64::new(0), publisher: Mutex::new(None), compiling: Mutex::default() })
        })
        .clone()
}

/// The units of every pack this process mapped, and which units each pack name holds now: mapping a new version of a
/// pack drops the units only its previous version held.
#[derive(Default)]
struct Packs {
    units: HashMap<String, Slice>,
    by_name: HashMap<String, (Arc<memmap2::Mmap>, String, Vec<String>)>,
}

/// Where one unit's bytecode lives: a whole per-unit file, a range of a pack, or memory not yet on disk.
#[derive(Clone)]
pub struct Slice {
    pub map: Arc<memmap2::Mmap>,
    pub offset: usize,
    pub len: usize,
    /// `sum_of(key, bytes())`, as written beside them.
    pub sum: [u8; SUM_LEN],
    /// The mapped file or memory these bytes come from: a checksum verified once holds for that artifact only.
    pub artifact: u64,
}

impl Slice {
    pub fn bytes(&self) -> &[u8] {
        &self.map[self.offset..self.offset + self.len]
    }
}

pub(crate) fn next_artifact() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

const PACK_MAGIC: &[u8; 8] = b"STLHPK04";
const PACK_ENTRY: usize = 32 + 8 + 8 + SUM_LEN;
const PACK_HEADER: usize = PACK_MAGIC.len() + 4;
/// More units than any graph has; a count above it is damage, rejected before anything is reserved for it.
const PACK_MAX_UNITS: usize = 1 << 20;
const POINTER_MAX: u64 = 16 << 20;
const UNIT_TRAILER: &[u8; 8] = b"STLHXX32";
pub const SUM_LEN: usize = 16;
/// Compiled units kept in memory until their publish is durable (or for the whole run when the disk is off).
const MEMORY_BUDGET: usize = 128 << 20;
#[cfg(feature = "jsc")]
const NO_VM_BYTECODE: &[u8] = b"no-vm-bytecode";
/// Touched by `mark_warm`: files modified since the last offline prewarm are never swept.
const WARM_MARK: &str = "warm.mark";

/// XXH3-128 over the unit's hashed key and its bytes: checks the bytes and binds them to the one key they were made for.
fn sum_of(hashed: &str, bytes: &[u8]) -> [u8; SUM_LEN] {
    let mut h = xxhash_rust::xxh3::Xxh3::new();
    h.update(hashed.as_bytes());
    h.update(&[0]);
    h.update(bytes);
    h.digest128().to_le_bytes()
}

/// A unit file is its bytes, their `sum_of`, then `UNIT_TRAILER`: the length of the bytes and their sum.
fn unit_trailer(file: &[u8]) -> Option<(usize, [u8; SUM_LEN])> {
    let len = file.len().checked_sub(SUM_LEN + UNIT_TRAILER.len())?;
    (&file[len + SUM_LEN..] == UNIT_TRAILER).then(|| (len, file[len..len + SUM_LEN].try_into().unwrap_or_default()))
}
const PACK_ALIGN: usize = 16;

fn is_hashed(name: &str) -> bool {
    name.len() == 32 && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_shard(name: &str) -> bool {
    name.len() == 2 && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// `<name>.<pid>.<n>.tmp`, as `publish` names its temps.
fn is_temp(name: &str) -> bool {
    name.ends_with(".tmp")
}

/// Every compile option the shim sets (shim.cpp `sth_compile_free`, `sth_run_source`); part of each cache key.
pub const COMPILE_OPTIONS: &str = "es6-block-scoping,tdz,generators,async-generators,bundle,v2";

/// One unit to compile ahead of use: (key, url, source).
pub type Unit = (Option<String>, String, Vec<u8>);

enum Job {
    /// A unit already written to `tmp` (not yet durable) and mapped from there, to be made durable and renamed into place.
    Unit { epoch: u64, hashed: String, tmp: PathBuf, slice: Slice },
    Barrier(Box<dyn FnOnce(bool) + Send>),
}

impl BytecodeCache {
    pub fn new(dir: PathBuf, engine_rev: &str, optimize: bool) -> Self {
        let shared = shared_for(&dir);
        BytecodeCache { dir: shared.root.clone(), shared, damaged: AtomicBool::new(false), rev: engine_rev.to_owned(), optimize, live: Mutex::new(Vec::new()), source: None, recovery: Mutex::new(None), used: Mutex::new(Used::default()), source_only: false, vm_bytecode: false }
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

    /// The directory this cache really uses: the requested one, or a private one when that failed the trust check
    /// (empty when only memory is used).
    pub fn root(&self) -> &Path {
        &self.dir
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
        crate::outside_generation(|| {
            let Some(key) = key.filter(|_| !self.optimize && !self.source_only && self.source.is_some()) else { return };
            let mut used = self.used.lock().unwrap_or_else(|e| e.into_inner());
            if used.seen.insert(key.to_owned()) {
                used.pending.push((key.to_owned(), url.to_owned()));
            }
        })
    }

    /// On one background thread, recompiles at -O every unit used since the last call that only has -O0
    /// bytecode; later loads (a swap, the next boot) pick the -O build. Never blocks.
    pub fn upgrade(self: &Arc<Self>) {
        let Some(sources) = self.source.clone() else { return };
        if self.disk_off() {
            return;
        }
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
            crate::vm_worker();
            let mut upgraded = std::collections::HashSet::new();
            let (mut had, mut unmade) = (0usize, 0usize);
            let started = std::time::Instant::now();
            let mut source = cache.recovery.lock().unwrap_or_else(|e| e.into_inner()).take().unwrap_or_else(|| sources());
            for (key, url) in todo {
                let hashed = cache.key_at(key.as_bytes(), true);
                if cache.slice_for(&hashed).is_some() {
                    had += 1;
                    continue;
                }
                match source(&key) {
                    Some(src) => {
                        if let Ok(bytes) = crate::compile(&src, &url, true)
                            && cache.write_file(&hashed, &bytes).is_ok()
                        {
                            upgraded.insert(key);
                        }
                    }
                    None => unmade += 1,
                }
            }
            drop(source);
            eprintln!("stella-jsvm: -O pass: {} upgraded, {had} already optimized, {unmade} with no source, in {} ms", upgraded.len(), started.elapsed().as_millis());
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

    fn disk_off(&self) -> bool {
        self.shared.disk_off.load(Ordering::Relaxed)
    }

    fn packs_dir(&self) -> PathBuf {
        self.dir.join("packs")
    }

    fn shared(&self) -> MutexGuard<'_, Store> {
        self.shared.store.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn with_packs<R>(&self, f: impl FnOnce(&mut Packs) -> R) -> R {
        let mut guard = self.shared();
        let store = &mut *guard;
        let packs = store.packs.get_or_insert_with(|| {
            let mut all = Packs::default();
            if self.disk_off() && self.dir.as_os_str().is_empty() {
                return all;
            }
            let dir = self.packs_dir();
            let Ok(listing) = Dir::open(&dir) else { return all };
            for name in listing.names() {
                let Some(text) = name.to_str() else { continue };
                if let Some(pack) = text.strip_suffix(".pack")
                    && listing.stat(&name).is_some_and(|s| s.kind == Kind::File)
                    && let Some((file, _)) = read_pointer(&dir.join(text))
                    && !store.rejected.contains(&file)
                    && !all.map(pack, &dir, &file)
                {
                    store.rejected.insert(file.clone());
                    listing.remove_file(&name);
                    listing.remove_file(OsStr::new(&file));
                }
            }
            all
        });
        f(packs)
    }

    /// Bytecode for a unit from a pack or its own file, mapped but not read.
    pub fn find(&self, key: Option<&str>, source: &[u8]) -> Option<Slice> {
        crate::outside_generation(|| {
            self.located(key.map_or(source, str::as_bytes)).map(|(_, s)| s)
        })
    }

    /// Optimized bytecode first (shipped with a release), then what this device compiled. A damaged copy is dropped
    /// and the next place that holds the unit is tried.
    fn located(&self, raw: &[u8]) -> Option<(String, Slice)> {
        self.levels().iter().find_map(|&optimize| {
            let hashed = self.key_at(raw, optimize);
            for _ in 0..3 {
                let s = self.slice_for(&hashed)?;
                if self.intact(&hashed, &s) {
                    return Some((hashed, s));
                }
            }
            None
        })
    }

    fn slice_for(&self, hashed: &str) -> Option<Slice> {
        {
            let store = self.shared();
            if store.evicted.contains(hashed) {
                return None;
            }
            if let Some(s) = store.memory.get(hashed) {
                return Some(s.clone());
            }
        }
        if let Some(s) = self.with_packs(|p| p.units.get(hashed).cloned()) {
            return Some(s);
        }
        if self.dir.as_os_str().is_empty() {
            return None;
        }
        let path = self.path_for(hashed);
        let mapped = fsafe::open_file(&path).and_then(|file| {
            if !fsafe::real_dir(path.parent().unwrap_or(&self.dir)) {
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "a linked cache shard"));
            }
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
        Some(Slice { map, offset: 0, len, sum, artifact: next_artifact() })
    }

    /// Whether a unit's bytes still match the checksum written with them (and its key); checked once per artifact per
    /// process, on its first load, so a boot reads only the units it runs. A damaged unit file is evicted; a damaged
    /// pack range rejects that whole pack version.
    fn intact(&self, hashed: &str, s: &Slice) -> bool {
        let id = (hashed.to_owned(), s.artifact);
        if self.shared().checked.contains(&id) {
            return true;
        }
        if sum_of(hashed, s.bytes()) == s.sum {
            self.shared().checked.insert(id);
            return true;
        }
        let pack = self.with_packs(|p| p.by_name.iter().find(|(_, (map, _, _))| Arc::ptr_eq(map, &s.map)).map(|(name, (_, file, _))| (name.clone(), file.clone())));
        match pack {
            Some((name, file)) => self.reject_pack(&name, &file),
            None => {
                let mut store = self.shared();
                if store.memory.get(hashed).is_some_and(|m| m.artifact == s.artifact) {
                    store.memory.remove(hashed);
                    store.memory_bytes = store.memory_bytes.saturating_sub(s.len);
                    return false;
                }
                drop(store);
                self.evict(hashed);
            }
        }
        false
    }

    /// Stops serving every unit of pack version `file` (its other units come from their own files until repacked),
    /// removes its pointer and the file itself, and never maps or republishes that version again in this process.
    fn reject_pack(&self, name: &str, file: &str) {
        {
            let mut store = self.shared();
            store.rejected.insert(file.to_owned());
            let mut artifact = None;
            if let Some(p) = store.packs.as_mut()
                && let Some((map, _, keys)) = p.by_name.remove(name)
            {
                for k in keys {
                    if let Some(s) = p.units.get(&k).filter(|s| Arc::ptr_eq(&s.map, &map)) {
                        artifact = Some(s.artifact);
                        p.units.remove(&k);
                    }
                }
            }
            if let Some(a) = artifact {
                store.checked.retain(|(_, b)| *b != a);
            }
        }
        let dir = self.packs_dir();
        if let Ok(_writer) = PackWriter::lock(&dir, name)
            && let Ok(listing) = Dir::open(&dir)
        {
            if read_pointer(&dir.join(format!("{name}.pack"))).is_some_and(|(current, _)| current == file) {
                listing.remove_file(OsStr::new(&format!("{name}.pack")));
            }
            listing.remove_file(OsStr::new(file));
        }
        self.scan_once();
    }

    /// Stops serving unit `hashed` and removes its own file from disk; later loads rebuild it from source.
    fn evict(&self, hashed: &str) {
        {
            let mut store = self.shared();
            store.evicted.insert(hashed.to_owned());
            store.checked.retain(|(k, _)| k != hashed);
            if let Some(m) = store.memory.remove(hashed) {
                store.memory_bytes = store.memory_bytes.saturating_sub(m.len);
            }
        }
        if is_hashed(hashed)
            && let Ok(root) = Dir::open(&self.dir)
            && let Some(shard) = root.sub(OsStr::new(&hashed[..2]))
        {
            shard.remove_file(OsStr::new(&format!("{hashed}.hbc")));
        }
        self.scan_once();
    }

    fn scan_once(&self) {
        let scan = !std::mem::replace(&mut self.shared().scanned, true);
        if scan {
            self.evict_damaged();
        }
    }

    /// Checks every unit file and pack unit once, after the first damaged one: what damaged one (a power loss, a full
    /// disk) usually damaged others, and evicting them all now lets one host reload ship every source it needs.
    fn evict_damaged(&self) {
        self.each_unit_file(|shard, name, hashed| {
            if !file_intact(shard, name, hashed) && !shard.remove_file(name) {
                self.shared().evicted.insert(hashed.to_owned());
            }
        });
        let units: Vec<(String, Slice)> = self.with_packs(|p| p.units.iter().map(|(k, s)| (k.clone(), s.clone())).collect());
        for (hashed, slice) in units {
            self.intact(&hashed, &slice);
        }
    }

    /// Calls `f(shard, file name, hashed key)` for every unit file (`<2 hex>/<32 hex>.hbc`, regular, inside the root).
    fn each_unit_file(&self, mut f: impl FnMut(&Dir, &OsStr, &str)) {
        let Ok(root) = Dir::open(&self.dir) else { return };
        for shard_name in root.names() {
            if !shard_name.to_str().is_some_and(is_shard) || root.stat(&shard_name).is_none_or(|s| s.kind != Kind::Dir) {
                continue;
            }
            let Some(shard) = root.sub(&shard_name) else { continue };
            for name in shard.names() {
                let Some(hashed) = name.to_str().and_then(|n| n.strip_suffix(".hbc")).filter(|h| is_hashed(h) && h.as_bytes()[..2] == *shard_name.as_encoded_bytes()) else { continue };
                if shard.stat(&name).is_some_and(|s| s.kind == Kind::File) {
                    f(&shard, &name, hashed);
                }
            }
        }
    }

    /// A keyed unit its caller expected cached that is missing or damaged: compiled again from the pipeline's source
    /// when it can still make it; otherwise the host reloads (`take_damaged`) and that boot ships the unit's source,
    /// since `contains` no longer reports it.
    pub fn recover(&self, key: Option<&str>, url: &str) -> Option<Slice> {
        crate::outside_generation(|| {
            let source = key.zip(self.source.as_ref()).and_then(|(k, sources)| self.recovery.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(|| sources())(k));
            let slice = source.and_then(|src| self.compile_store(key, url, &src).ok());
            if slice.is_none() {
                self.damaged.store(true, Ordering::Relaxed);
            }
            slice
        })
    }

    /// Whether a load since the last call found a unit missing or damaged with no source to rebuild it from.
    pub fn take_damaged(&self) -> bool {
        self.damaged.swap(false, Ordering::Relaxed)
    }

    /// Forgets every cached unit and pack, after repeated VM deaths: later loads compile from source. A file another
    /// process still maps (Windows refuses to delete it) stays on disk but is never served again by this process.
    pub fn clear(&self) {
        self.shared.epoch.fetch_add(1, Ordering::AcqRel);
        let mut keys = Vec::new();
        self.each_unit_file(|shard, name, hashed| {
            keys.push(hashed.to_owned());
            shard.remove_file(name);
        });
        if let Ok(packs) = Dir::open(&self.packs_dir()) {
            for name in packs.names() {
                if name.to_str().is_some_and(|n| n.ends_with(".pack") || n.ends_with(".hbp")) {
                    packs.remove_file(&name);
                }
            }
        }
        let mut store = self.shared();
        if let Some(p) = store.packs.as_mut() {
            keys.extend(p.units.keys().cloned());
        }
        keys.extend(store.memory.keys().cloned());
        store.memory.clear();
        store.memory_bytes = 0;
        store.packs = Some(Packs::default());
        store.checked.clear();
        store.evicted.extend(keys);
    }

    /// Keeps the logical keys a live graph was promised (a snapshot reply that ships no source) from the idle sweep for
    /// this process's lifetime; the sweep marks their files used now for other processes' sweeps.
    pub fn pin(&self, keys: &[String]) {
        crate::outside_generation(|| {
            let mut store = self.shared();
            store.pinned.extend(keys.iter().cloned());
        })
    }

    /// Records that an offline prewarm (`--warm-units`, maybe for a version not applied yet) just finished: the sweep
    /// keeps every file written since, until a later prewarm moves the mark.
    pub fn mark_warm(&self) -> std::io::Result<()> {
        let mark = self.dir.join(WARM_MARK);
        drop(fsafe::open_lock(&mark)?);
        let root = Dir::open(&self.dir)?;
        root.touch(OsStr::new(WARM_MARK));
        Ok(())
    }

    /// Packs the cached units `keys` (in this order, e.g. first-use order of a boot) into `packs/<name>-<id>.hbp`;
    /// later loads of those keys map that one file. Returns how many units it holds.
    pub fn write_pack(&self, name: &str, keys: &[String]) -> Result<usize, JsError> {
        crate::outside_generation(|| {
            if self.disk_off() {
                return Err(JsError::new("the unit cache is in memory only"));
            }
            let dir = self.packs_dir();
            fsafe::create_private(&dir)?;
            if !fsafe::real_dir(&dir) {
                return Err(JsError::new("the pack directory is a link"));
            }
            let _writer = PackWriter::lock(&dir, name)?;
            Ok(self.write_pack_locked(&dir, name, keys)?)
        })
    }

    /// Writes a new pack file beside the published one and points `<name>.pack` at it; a published pack is never
    /// opened for writing again. A version whose name exists is reused only when every one of its ranges verifies
    /// as exactly the units it is meant to hold. The caller holds the pack's `PackWriter`.
    fn write_pack_locked(&self, dir: &Path, name: &str, keys: &[String]) -> std::io::Result<usize> {
        let mut seen = std::collections::HashSet::new();
        let mut units: Vec<(String, Slice)> = Vec::new();
        for k in keys {
            let Some((hashed, slice)) = self.located(k.as_bytes()) else { continue };
            if seen.insert(hashed.clone()) {
                units.push((hashed, slice));
            }
        }
        let header = PACK_HEADER + units.len() * PACK_ENTRY;
        let mut id = Sha256::new();
        id.update(PACK_MAGIC);
        for (h, s) in &units {
            id.update(h.as_bytes());
            id.update(s.sum);
            id.update((s.len as u64).to_le_bytes());
        }
        let file = format!("{name}-{}.hbp", id.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect::<String>());
        let path = dir.join(&file);
        let rejected = self.shared().rejected.contains(&file);
        let reusable = !rejected && read_pack(&path).is_some_and(|(_, found)| found.len() == units.len() && found.iter().zip(&units).all(|((fk, fs), (k, s))| fk == k && fs.len == s.len && fs.sum == s.sum && sum_of(fk, fs.bytes()) == fs.sum));
        if !reusable {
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
            self.shared().rejected.remove(&file);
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
        self.with_packs(|p| p.map(name, dir, &file));
        remove_stale(dir, name, &file);
        Ok(seen.len())
    }

    /// Rewrites every pack that lists one of `keys`, so it holds their current (preferred) build.
    fn repack(&self, keys: &std::collections::HashSet<String>) {
        let dir = self.packs_dir();
        let Ok(listing) = Dir::open(&dir) else { return };
        for entry in listing.names() {
            let Some(name) = entry.to_str().and_then(|n| n.strip_suffix(".pack")) else { continue };
            let Ok(_writer) = PackWriter::lock(&dir, name) else { continue };
            let Some((_, listed)) = read_pointer(&dir.join(&entry)) else { continue };
            if listed.iter().any(|k| keys.contains(k)) {
                let _ = self.write_pack_locked(&dir, name, &listed);
            }
        }
    }

    /// Once per process, on a background thread: marks the units and packs this process used or was promised as used
    /// now, then deletes cache files (any engine revision) unused for `UNUSED_FOR`, and, while the cache holds more
    /// than `DISK_HIGH`, the least recently used ones unused for `IDLE_FOR` until it holds `DISK_LOW`. One sweeper at a
    /// time across processes. The walk stays inside the cache root: only regular files named as cache files, in real
    /// shard directories on the root's device, are deleted, by name relative to their directory.
    pub fn sweep_disk(self: &Arc<Self>) {
        static STARTED: AtomicBool = AtomicBool::new(false);
        if self.disk_off() || STARTED.swap(true, Ordering::Relaxed) {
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
        let Ok(root) = Dir::open(&self.dir) else { return };
        let Ok(lock) = fsafe::open_lock(&self.dir.join("sweep.lock")) else { return };
        if lock.try_lock().is_err() {
            return;
        }
        let packs_dir = self.packs_dir();
        let packs = Dir::open(&packs_dir).ok();
        let mut kept_units: HashSet<String> = HashSet::new();
        let mut kept_packs: HashSet<String> = HashSet::new();
        {
            let store = self.shared();
            kept_units.extend(store.checked.iter().map(|(k, _)| k.clone()));
            for key in &store.pinned {
                for &optimize in self.levels() {
                    kept_units.insert(self.key_at(key.as_bytes(), optimize));
                }
                if self.vm_bytecode {
                    kept_units.insert(self.vm_key(key.as_bytes()));
                }
            }
            kept_units.extend(store.memory.keys().cloned());
            for (name, (_, file, _)) in store.packs.iter().flat_map(|p| p.by_name.iter()) {
                kept_packs.insert(format!("{name}.pack"));
                kept_packs.insert(file.clone());
            }
        }
        let age = |m: &fsafe::Stat| m.modified.elapsed().unwrap_or_default();
        enum Victim {
            Unit(String, std::ffi::OsString),
            Pack(Vec<std::ffi::OsString>),
        }
        let mut items: Vec<(Duration, u64, Victim)> = Vec::new();
        for shard_name in root.names() {
            if !shard_name.to_str().is_some_and(is_shard) || root.stat(&shard_name).is_none_or(|s| s.kind != Kind::Dir) {
                continue;
            }
            let Some(shard) = root.sub(&shard_name) else { continue };
            for name in shard.names() {
                let Some(st) = shard.stat(&name).filter(|s| s.kind == Kind::File) else { continue };
                let Some(text) = name.to_str() else { continue };
                if is_temp(text) {
                    if age(&st) > ABANDONED {
                        shard.remove_file(&name);
                    }
                    continue;
                }
                let Some(hashed) = text.strip_suffix(".hbc").filter(|h| is_hashed(h) && h.as_bytes()[..2] == *shard_name.as_encoded_bytes()) else { continue };
                if kept_units.contains(hashed) {
                    shard.touch(&name);
                    continue;
                }
                items.push((age(&st), st.len, Victim::Unit(shard_name.to_string_lossy().into_owned(), name)));
            }
        }
        if let Some(packs) = &packs {
            let mut named = HashSet::new();
            for entry in packs.names() {
                let Some(text) = entry.to_str() else { continue };
                let Some(st) = packs.stat(&entry).filter(|s| s.kind == Kind::File) else { continue };
                if is_temp(text) {
                    if age(&st) > ABANDONED {
                        packs.remove_file(&entry);
                    }
                    continue;
                }
                let Some(pack) = text.strip_suffix(".pack") else { continue };
                let file = read_pointer(&packs_dir.join(text)).map(|(file, _)| file).filter(|f| valid_pack_file(pack, f));
                named.extend(file.clone());
                if kept_packs.contains(text) {
                    packs.touch(&entry);
                    if let Some(f) = &file {
                        packs.touch(OsStr::new(f));
                    }
                    continue;
                }
                let pack_st = file.as_ref().and_then(|f| packs.stat(OsStr::new(f))).filter(|s| s.kind == Kind::File);
                let (when, size) = pack_st.map_or((age(&st), st.len), |p| (age(&p).min(age(&st)), p.len + st.len));
                items.push((when, size, Victim::Pack([Some(entry.clone()), file.map(Into::into)].into_iter().flatten().collect())));
            }
            for entry in packs.names() {
                let Some(text) = entry.to_str() else { continue };
                if text.ends_with(".hbp")
                    && !named.contains(text)
                    && !kept_packs.contains(text)
                    && let Some(st) = packs.stat(&entry).filter(|s| s.kind == Kind::File)
                {
                    items.push((age(&st), st.len, Victim::Pack(vec![entry])));
                }
            }
        }
        if let Some(prewarmed) = root.stat(OsStr::new(WARM_MARK)).map(|s| age(&s)) {
            items.retain(|item| item.0 > prewarmed);
        }
        items.sort_by_key(|item| std::cmp::Reverse(item.0));
        let mut total: u64 = items.iter().map(|(_, size, _)| size).sum::<u64>();
        let over = total > DISK_HIGH;
        for (when, size, victim) in items {
            if when > UNUSED_FOR || (over && total > DISK_LOW && when > IDLE_FOR) {
                match victim {
                    Victim::Unit(shard, name) => {
                        if let Some(shard) = root.sub(OsStr::new(&shard)) {
                            shard.remove_file(&name);
                        }
                    }
                    Victim::Pack(names) => {
                        if let Some(packs) = &packs {
                            for name in names {
                                packs.remove_file(&name);
                            }
                        }
                    }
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

    /// Where the VM's own bytecode for a source unit is kept: a unit of its own under a key derived from the unit's, so it
    /// is published, checked, pinned and swept like any other.
    fn vm_key(&self, raw: &[u8]) -> String {
        let mut tagged = b"jscbc\0".to_vec();
        tagged.extend_from_slice(raw);
        self.key_at(&tagged, false)
    }

    fn lacks_vm_bytecode(&self, key: Option<&str>, source: &[u8]) -> bool {
        self.vm_bytecode && !self.has_hashed(&self.vm_key(key.map_or(source, str::as_bytes)))
    }

    /// The VM bytecode stored for keyed unit `key`, mapped; a damaged copy is dropped so the unit loads from source.
    #[cfg(feature = "jsc")]
    pub(crate) fn vm_bytecode(&self, key: &str) -> Option<Slice> {
        crate::outside_generation(|| {
            if !self.vm_bytecode {
                return None;
            }
            let hashed = self.vm_key(key.as_bytes());
            for _ in 0..3 {
                let s = self.slice_for(&hashed)?;
                if self.intact(&hashed, &s) {
                    return (s.bytes() != NO_VM_BYTECODE).then_some(s);
                }
            }
            None
        })
    }

    /// Encodes a unit's VM bytecode and keeps it like a compiled unit; a unit the VM can't encode keeps `NO_VM_BYTECODE`
    /// there instead, so later warms don't parse it again, and loads from source.
    fn store_vm_bytecode(&self, key: Option<&str>, url: &str, source: &[u8]) {
        if !self.vm_bytecode {
            return;
        }
        #[cfg(feature = "jsc")]
        {
            let bytes = crate::jsc::bytecode(source, url).unwrap_or_else(|_| NO_VM_BYTECODE.to_vec());
            let _ = self.put(self.vm_key(key.map_or(source, str::as_bytes)), &bytes);
        }
        #[cfg(not(feature = "jsc"))]
        let _ = (key, url, source);
    }

    /// The levels a lookup tries: optimized bytecode first (shipped with a release), then this device's -O0.
    fn levels(&self) -> &'static [bool] {
        if self.source_only { &[false] } else { &[true, false] }
    }

    pub fn path_for(&self, key: &str) -> PathBuf {
        self.dir.join(&key[..2]).join(format!("{key}.hbc"))
    }

    pub fn contains(&self, key: Option<&str>, source: &[u8]) -> bool {
        crate::outside_generation(|| {
            let raw = key.map_or(source, str::as_bytes);
            self.levels().iter().any(|&optimize| self.has_hashed(&self.key_at(raw, optimize)))
        })
    }

    /// Whether the unit exists at exactly this optimization level (a source-only cache has one level).
    pub fn contains_at(&self, key: Option<&str>, source: &[u8], optimize: bool) -> bool {
        crate::outside_generation(|| {
            self.has_hashed(&self.key_at(key.map_or(source, str::as_bytes), optimize && !self.source_only))
        })
    }

    fn has_hashed(&self, hashed: &str) -> bool {
        {
            let store = self.shared();
            if store.evicted.contains(hashed) {
                return false;
            }
            if store.memory.contains_key(hashed) {
                return true;
            }
        }
        self.with_packs(|p| p.units.contains_key(hashed)) || (!self.dir.as_os_str().is_empty() && std::fs::symlink_metadata(self.path_for(hashed)).is_ok_and(|m| m.is_file()))
    }

    /// Writes one unit durably now (for background work: the -O upgrade).
    fn write_file(&self, hashed: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
        if self.disk_off() {
            return Err(std::io::Error::other("the unit cache is in memory only"));
        }
        let path = self.path_for(hashed);
        let shard = path.parent().expect("a cache subdirectory");
        fsafe::create_private(shard)?;
        if !fsafe::real_dir(shard) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "a linked cache shard"));
        }
        let sum = sum_of(hashed, bytes);
        let written = publish(&path, |out| {
            out.write_all(bytes)?;
            out.write_all(&sum)?;
            out.write_all(UNIT_TRAILER)
        });
        if let Err(e) = &written {
            self.note_publish_error(e);
        }
        written?;
        self.shared().evicted.remove(hashed);
        Ok(path)
    }

    fn note_publish_error(&self, e: &std::io::Error) {
        self.shared.publish_failures.fetch_add(1, Ordering::Relaxed);
        let lasting = matches!(e.kind(), std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem | std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded);
        if lasting && !self.shared.disk_off.swap(true, Ordering::Relaxed) {
            eprintln!("[js-cache] cannot write {} ({e}); this run keeps compiled units in memory", self.dir.display());
        }
    }

    /// Makes compiled `bytes` for unit `hashed` usable at once (`find`/`contains` see them): written to an exclusive
    /// temp file beside their final name and mapped from it (clean file pages, which `release_pages` can drop), while
    /// the background publisher makes them durable and renames them into place. When the disk can't take them they
    /// live in memory for this run. Returns the bytes as a `Slice` either way.
    fn put(&self, hashed: String, bytes: &[u8]) -> std::io::Result<Slice> {
        let sum = sum_of(&hashed, bytes);
        let staged = if self.disk_off() {
            None
        } else {
            match self.stage(&hashed, bytes, &sum) {
                Ok(staged) => Some(staged),
                Err(e) => {
                    self.note_publish_error(&e);
                    None
                }
            }
        };
        let (slice, tmp) = match staged {
            Some((tmp, map)) => {
                self.live.lock().unwrap_or_else(|e| e.into_inner()).push(Arc::downgrade(&map));
                (Slice { map, offset: 0, len: bytes.len(), sum, artifact: next_artifact() }, Some(tmp))
            }
            None => {
                let mut anon = memmap2::MmapMut::map_anon(bytes.len().max(1))?;
                anon[..bytes.len()].copy_from_slice(bytes);
                (Slice { map: Arc::new(anon.make_read_only()?), offset: 0, len: bytes.len(), sum, artifact: next_artifact() }, None)
            }
        };
        {
            let mut store = self.shared();
            store.evicted.remove(&hashed);
            store.checked.insert((hashed.clone(), slice.artifact));
            if store.memory_bytes + slice.len <= MEMORY_BUDGET {
                store.memory_bytes += slice.len;
                if let Some(old) = store.memory.insert(hashed.clone(), slice.clone()) {
                    store.memory_bytes = store.memory_bytes.saturating_sub(old.len);
                }
            }
        }
        if let Some(tmp) = tmp {
            let epoch = self.shared.epoch.load(Ordering::Acquire);
            self.send(Job::Unit { epoch, hashed, tmp, slice: slice.clone() });
        }
        Ok(slice)
    }

    /// Writes a unit file's whole contents to an exclusive temp beside its final name (no sync) and maps it.
    fn stage(&self, hashed: &str, bytes: &[u8], sum: &[u8; SUM_LEN]) -> std::io::Result<(PathBuf, Arc<memmap2::Mmap>)> {
        let path = self.path_for(hashed);
        let shard = path.parent().expect("a cache subdirectory");
        fsafe::create_private(shard)?;
        if !fsafe::real_dir(shard) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "a linked cache shard"));
        }
        let tmp = write_temp(&path, |out| {
            out.write_all(bytes)?;
            out.write_all(sum)?;
            out.write_all(UNIT_TRAILER)
        }, false)?;
        let mapped = fsafe::open_file(&tmp).and_then(|file| {
            // SAFETY: the temp was created exclusively by this process and is never written again; it is only renamed.
            unsafe { memmap2::Mmap::map(&file) }
        });
        match mapped {
            Ok(map) if map.len() >= bytes.len() => Ok((tmp, Arc::new(map))),
            Ok(_) => {
                let _ = std::fs::remove_file(&tmp);
                Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "a short cache temp"))
            }
            Err(e) => {
                let _ = std::fs::remove_file(&tmp);
                Err(e)
            }
        }
    }

    fn send(&self, job: Job) {
        let mut tx = self.shared.publisher.lock().unwrap_or_else(|e| e.into_inner());
        if tx.is_none() {
            let (sender, rx) = channel::<Job>();
            let shared = self.shared.clone();
            let dir = self.dir.clone();
            if std::thread::Builder::new().name("js-publish".into()).spawn(move || publisher(shared, dir, rx)).is_err() {
                if let Job::Barrier(f) = job {
                    f(false);
                }
                return;
            }
            *tx = Some(sender);
        }
        if let Some(Err(e)) = tx.as_ref().map(|t| t.send(job))
            && let Job::Barrier(f) = e.0
        {
            f(false);
        }
    }

    /// Runs `f(true)` on the publisher once every one of `keys` (logical keys, at any level) is durable on
    /// disk, or `f(false)` once it is clear some are not (a publish failed, the disk is off, a key was never compiled).
    pub fn when_durable(&self, keys: Vec<String>, f: impl FnOnce(bool) + Send + 'static) {
        if self.disk_off() {
            f(false);
            return;
        }
        let levels: Vec<Vec<String>> = keys.iter().map(|k| self.levels().iter().map(|&o| self.key_at(k.as_bytes(), o)).collect()).collect();
        let dir = self.dir.clone();
        let shared = self.shared.clone();
        let packed: HashSet<String> = self.with_packs(|p| levels.iter().flatten().filter(|h| p.units.contains_key(*h)).cloned().collect());
        self.send(Job::Barrier(Box::new(move |ok| {
            let on_disk = |h: &String| {
                packed.contains(h) || (std::fs::symlink_metadata(dir.join(&h[..2]).join(format!("{h}.hbc"))).is_ok_and(|m| m.is_file()) && !shared.store.lock().unwrap_or_else(|e| e.into_inner()).evicted.contains(h))
            };
            let durable = ok && !shared.disk_off.load(Ordering::Relaxed) && levels.iter().all(|unit| unit.iter().any(on_disk));
            f(durable);
        })));
    }

    /// Waits until every unit queued so far is durable on disk; an error when any publish of this process failed.
    pub fn flush(&self) -> std::io::Result<()> {
        if self.disk_off() {
            return Err(std::io::Error::other(format!("the unit cache at {} cannot be written", self.dir.display())));
        }
        let (tx, rx) = channel();
        self.send(Job::Barrier(Box::new(move |ok| {
            let _ = tx.send(ok);
        })));
        let ok = rx.recv().unwrap_or(false);
        let failures = self.shared.publish_failures.load(Ordering::Relaxed);
        if ok && failures == 0 { Ok(()) } else { Err(std::io::Error::other(format!("{failures} unit publishes failed in {}", self.dir.display()))) }
    }

    pub(crate) fn get_or_compile(&self, key: Option<&str>, source: &[u8], compile: impl FnOnce(&[u8]) -> Result<Vec<u8>, Failure>) -> Result<Slice, Failure> {
        if let Some(s) = self.find(key, source) {
            return Ok(s);
        }
        // Single-flight: a chat opening many pages on a cold cache had every VM compile the same shared unit at once,
        // each holding its VM (and its stop) for seconds on a phone.
        let hashed = self.key(key.map_or(source, str::as_bytes));
        let gate = self.shared.compiling.lock().unwrap_or_else(|e| e.into_inner()).entry(hashed.clone()).or_default().clone();
        let held = gate.lock().unwrap_or_else(|e| e.into_inner());
        let r = match self.find(key, source) {
            Some(s) => Ok(s),
            None => compile(source).and_then(|bytes| self.put(hashed.clone(), &bytes).map_err(|e| Failure::Js(e.into()))),
        };
        drop(held);
        let mut compiling = self.shared.compiling.lock().unwrap_or_else(|e| e.into_inner());
        if compiling.get(&hashed).is_some_and(|g| Arc::ptr_eq(g, &gate) && Arc::strong_count(g) == 2) {
            compiling.remove(&hashed);
        }
        r
    }

    /// Compiles one unit now (on the calling thread) and returns it; it is published in the background.
    pub fn compile_store(&self, key: Option<&str>, url: &str, source: &[u8]) -> Result<Slice, JsError> {
        let bytes = self.make(source, url, self.optimize)?;
        Ok(self.put(self.key(key.map_or(source, str::as_bytes)), &bytes)?)
    }

    /// Compiles one missing unit on the shared background compiler and stores it. Never blocks.
    pub fn fill_later(self: &Arc<Self>, unit: Unit) {
        let _ = background().lock().map(|tx| tx.send((self.clone(), unit)));
    }

    /// Whether `warm` would compile this unit: missing, or (for an optimizing cache) missing at -O.
    fn wants(&self, key: Option<&str>, source: &[u8]) -> bool {
        if self.optimize { !self.contains_at(key, source, true) } else { !self.contains(key, source) }
    }

    /// Compiles every missing unit in parallel on all cores, with its VM bytecode where the VM makes its own; returns how
    /// many units it worked on. Each is usable at once (`find`/`contains`) and published on the background publisher:
    /// `when_durable`/`flush` wait for the disk.
    pub fn warm(&self, units: Vec<Unit>) -> Result<usize, JsError> {
        let todo: Vec<(bool, Unit)> = units
            .into_iter()
            .filter_map(|u| {
                let missing = self.wants(u.0.as_deref(), &u.2);
                (missing || self.lacks_vm_bytecode(u.0.as_deref(), &u.2)).then_some((missing, u))
            })
            .collect();
        let workers = std::thread::available_parallelism().map_or(4, |n| n.get()).min(todo.len().max(1));
        let next = std::sync::atomic::AtomicUsize::new(0);
        let failed: Mutex<Option<JsError>> = Mutex::new(None);
        std::thread::scope(|s| {
            for i in 0..workers {
                let _ = std::thread::Builder::new().name(format!("js-warm-{i}")).spawn_scoped(s, || {
                    crate::vm_worker();
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some((missing, (key, url, source))) = todo.get(i) else { break };
                        let r = if *missing { self.make(source, url, self.optimize).and_then(|b| self.put(self.key(key.as_deref().map_or(source.as_slice(), str::as_bytes)), &b).map(drop).map_err(Into::into)) } else { Ok(()) };
                        match r {
                            Ok(()) => self.store_vm_bytecode(key.as_deref(), url, source),
                            Err(e) => {
                                failed.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(e);
                            }
                        }
                    }
                });
            }
        });
        match failed.into_inner().unwrap_or_else(|e| e.into_inner()) {
            Some(e) => Err(e),
            None => Ok(todo.len()),
        }
    }
}

/// The background publisher of one cache directory: takes queued units in batches, writes each to an exclusive temp,
/// makes the batch durable, renames them into place and syncs their directories, then drops them from memory. A crash
/// before a rename leaves only temps (swept as abandoned); a published file is always whole.
fn publisher(shared: Arc<Shared>, dir: PathBuf, rx: Receiver<Job>) {
    crate::vm_worker();
    let mut batch: Vec<(String, PathBuf, Slice)> = Vec::new();
    let mut batch_bytes = 0usize;
    let flush = |batch: &mut Vec<(String, PathBuf, Slice)>, batch_bytes: &mut usize| -> bool {
        let ok = publish_batch(&shared, &dir, batch);
        batch.clear();
        *batch_bytes = 0;
        ok
    };
    let mut last_ok = true;
    while let Ok(job) = rx.recv_timeout(crate::WORKER_IDLE_AFTER).or_else(|e| match e {
        std::sync::mpsc::RecvTimeoutError::Timeout => {
            crate::idle_vm_worker();
            rx.recv().map_err(|_| ())
        }
        std::sync::mpsc::RecvTimeoutError::Disconnected => Err(()),
    }) {
        let mut next = Some(job);
        while let Some(job) = next.take() {
            match job {
                Job::Unit { epoch, hashed, tmp, slice } => {
                    if epoch == shared.epoch.load(Ordering::Acquire) {
                        batch_bytes += slice.len;
                        batch.push((hashed, tmp, slice));
                    } else {
                        let _ = std::fs::remove_file(&tmp);
                    }
                    if batch.len() >= 2048 || batch_bytes >= 64 << 20 {
                        last_ok &= flush(&mut batch, &mut batch_bytes);
                    }
                }
                Job::Barrier(f) => {
                    last_ok &= flush(&mut batch, &mut batch_bytes);
                    f(last_ok);
                    last_ok = true;
                }
            }
            next = rx.try_recv().ok();
        }
        last_ok &= flush(&mut batch, &mut batch_bytes);
    }
}

fn publish_batch(shared: &Shared, dir: &Path, batch: &[(String, PathBuf, Slice)]) -> bool {
    if batch.is_empty() {
        return true;
    }
    let fail = |e: &std::io::Error| {
        shared.publish_failures.fetch_add(1, Ordering::Relaxed);
        let lasting = matches!(e.kind(), std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem | std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded);
        if lasting && !shared.disk_off.swap(true, Ordering::Relaxed) {
            eprintln!("[js-cache] cannot write {} ({e}); this run keeps compiled units in memory", dir.display());
        }
    };
    if let Err(e) = sync_batch(dir, batch.iter().map(|(_, tmp, _)| tmp.as_path())) {
        fail(&e);
        for (_, tmp, _) in batch {
            let _ = std::fs::remove_file(tmp);
        }
        return false;
    }
    let mut ok = true;
    let mut shards: HashSet<PathBuf> = HashSet::new();
    for (hashed, tmp, slice) in batch {
        let path = dir.join(&hashed[..2]).join(format!("{hashed}.hbc"));
        match std::fs::rename(tmp, &path) {
            Ok(()) => {
                shards.insert(path.parent().map(Path::to_path_buf).unwrap_or_default());
                let mut store = shared.store.lock().unwrap_or_else(|e| e.into_inner());
                store.evicted.remove(hashed);
                if store.memory.get(hashed).is_some_and(|m| m.artifact == slice.artifact) {
                    store.memory.remove(hashed);
                    store.memory_bytes = store.memory_bytes.saturating_sub(slice.len);
                }
            }
            Err(e) => {
                let _ = std::fs::remove_file(tmp);
                fail(&e);
                ok = false;
            }
        }
    }
    for shard in shards {
        sync_dir_path(&shard);
    }
    ok
}

/// Makes every temp of a batch durable before any is renamed: one filesystem sync on Linux for a large batch, else
/// one per file.
fn sync_batch<'a>(dir: &Path, temps: impl ExactSizeIterator<Item = &'a Path>) -> std::io::Result<()> {
    #[cfg(target_os = "linux")]
    if temps.len() > 8 {
        use std::os::fd::AsRawFd;
        let root = std::fs::File::open(dir)?;
        return if unsafe { libc::syncfs(root.as_raw_fd()) } == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) };
    }
    let _ = dir;
    for tmp in temps {
        // Opened for writing: Windows flushes a file (FlushFileBuffers) only through a handle with write access, so a
        // read-only one failed every publish with "Access is denied" and turned the disk cache off.
        std::fs::OpenOptions::new().write(true).open(tmp)?.sync_all()?;
    }
    Ok(())
}

impl Packs {
    /// Maps pack version `file` in `dir` as the current version of pack `name`, replacing the units its previous
    /// version contributed.
    fn map(&mut self, name: &str, dir: &Path, file: &str) -> bool {
        let Some((map, units)) = read_pack(&dir.join(file)) else { return false };
        if let Some((old, _, keys)) = self.by_name.remove(name) {
            for k in keys {
                if self.units.get(&k).is_some_and(|s| Arc::ptr_eq(&s.map, &old)) {
                    self.units.remove(&k);
                }
            }
        }
        let keys = units.iter().map(|(k, _)| k.clone()).collect();
        self.units.extend(units);
        self.by_name.insert(name.to_owned(), (map, file.to_owned(), keys));
        true
    }
}

/// A mapped pack and its units.
type MappedPack = (Arc<memmap2::Mmap>, Vec<(String, Slice)>);

/// A pack's units, or `None` when anything about it is out of shape: the count must fit the file (checked before any
/// allocation), each key must be a 32-hex hashed key, each range aligned, after the index, inside the file, and no two
/// ranges or keys may overlap.
fn read_pack(path: &Path) -> Option<MappedPack> {
    let file = fsafe::open_file(path).ok()?;
    // SAFETY: packs are only ever published whole by rename (`publish`) and never opened for writing after.
    let map = Arc::new(unsafe { memmap2::Mmap::map(&file) }.ok()?);
    if map.len() < PACK_HEADER || &map[..8] != PACK_MAGIC {
        return None;
    }
    let count = u32::from_le_bytes(map[8..12].try_into().ok()?) as usize;
    if count > PACK_MAX_UNITS || count > (map.len() - PACK_HEADER) / PACK_ENTRY {
        return None;
    }
    let index_end = PACK_HEADER + count * PACK_ENTRY;
    let mut units: Vec<(String, Slice)> = Vec::new();
    units.try_reserve_exact(count).ok()?;
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    ranges.try_reserve_exact(count).ok()?;
    let mut keys: HashSet<&str> = HashSet::new();
    keys.try_reserve(count).ok()?;
    let artifact = next_artifact();
    for i in 0..count {
        let at = PACK_HEADER + i * PACK_ENTRY;
        let entry = map.get(at..at + PACK_ENTRY)?;
        let hash = std::str::from_utf8(&entry[..32]).ok().filter(|h| is_hashed(h))?;
        let offset = usize::try_from(u64::from_le_bytes(entry[32..40].try_into().ok()?)).ok()?;
        let len = usize::try_from(u64::from_le_bytes(entry[40..48].try_into().ok()?)).ok()?;
        let sum: [u8; SUM_LEN] = entry[48..].try_into().ok()?;
        let end = offset.checked_add(len)?;
        if offset % PACK_ALIGN != 0 || offset < index_end || end > map.len() || !keys.insert(hash) {
            return None;
        }
        ranges.push((offset, end));
        units.push((hash.to_owned(), Slice { map: map.clone(), offset, len, sum, artifact }));
    }
    ranges.sort_unstable();
    if ranges.windows(2).any(|w| w[0].1 > w[1].0) {
        return None;
    }
    Some((map, units))
}

fn file_intact(shard: &Dir, name: &OsStr, hashed: &str) -> bool {
    let Ok(file) = shard.open_file(name) else { return true };
    // SAFETY: cache files are only ever created whole by rename and never written after.
    let Ok(map) = (unsafe { memmap2::Mmap::map(&file) }) else { return false };
    unit_trailer(&map).is_some_and(|(len, sum)| sum_of(hashed, &map[..len]) == sum)
}

/// A pack's pointer file (`packs/<name>.pack`): the immutable pack file it names, then the unit keys it was written with.
fn read_pointer(path: &Path) -> Option<(String, Vec<String>)> {
    use std::io::Read;
    let file = fsafe::open_file(path).ok()?;
    let mut text = String::new();
    file.take(POINTER_MAX + 1).read_to_string(&mut text).ok()?;
    if text.len() as u64 > POINTER_MAX {
        return None;
    }
    let mut lines = text.lines();
    let file = lines.next().filter(|f| f.ends_with(".hbp") && !f.contains(['/', '\\']) && f != &"." && f != &"..")?.to_owned();
    Some((file, lines.map(str::to_owned).collect()))
}

/// `<pack>-<16 hex>.hbp`.
fn valid_pack_file(pack: &str, file: &str) -> bool {
    file.strip_prefix(pack).and_then(|r| r.strip_prefix('-')).and_then(|r| r.strip_suffix(".hbp")).is_some_and(|id| id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Deletes the files of pack `name` its pointer no longer names: older pack versions, the single-file layout before
/// pointers, and temp files left by a writer that died. Called under the pack's `PackWriter`; a file another process
/// still maps (Windows refuses to delete it) stays until a later write.
fn remove_stale(dir: &Path, name: &str, current: &str) {
    const ABANDONED: std::time::Duration = std::time::Duration::from_secs(600);
    let Ok(listing) = Dir::open(dir) else { return };
    for entry in listing.names() {
        let file = entry.to_string_lossy().into_owned();
        let stale = if file == current {
            false
        } else if valid_pack_file(name, &file) || file == format!("{name}.hbp") || file == format!("{name}.units") {
            true
        } else if (file.starts_with(&format!("{name}.")) || file.starts_with(&format!("{name}-"))) && is_temp(&file) {
            listing.stat(&entry).is_some_and(|s| s.modified.elapsed().is_ok_and(|age| age > ABANDONED))
        } else {
            false
        };
        if stale {
            listing.remove_file(&entry);
        }
    }
}

/// Creates an exclusive temp beside `path`, writes it and (when `sync`) makes it durable; returns the temp's path.
fn write_temp(path: &Path, write: impl FnOnce(&mut std::io::BufWriter<&std::fs::File>) -> std::io::Result<()>, sync: bool) -> std::io::Result<PathBuf> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let base = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let (tmp, file) = loop {
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let tmp = path.with_file_name(format!("{base}.{}.{n}.tmp", std::process::id()));
        let mut open = std::fs::OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            open.mode(0o600);
        }
        match open.open(&tmp) {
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
        if sync { file.sync_all() } else { Ok(()) }
    })();
    drop(file);
    match written {
        Ok(()) => Ok(tmp),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Writes a file under a name no other writer uses (created exclusively), syncs it and renames it to `path`, so
/// readers only ever see a whole file and nobody holds a writable descriptor to a published one.
fn publish(path: &Path, write: impl FnOnce(&mut std::io::BufWriter<&std::fs::File>) -> std::io::Result<()>) -> std::io::Result<()> {
    let tmp = write_temp(path, write, true)?;
    match std::fs::rename(&tmp, path) {
        Ok(()) => {
            sync_dir_path(path.parent().unwrap_or(Path::new(".")));
            Ok(())
        }
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Makes renames into `dir` durable, so a power loss cannot leave the directory naming a file whose contents were
/// never written.
fn sync_dir_path(dir: &Path) {
    #[cfg(unix)]
    if let Ok(dir) = std::fs::File::open(dir) {
        let _ = dir.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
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
        let file = fsafe::open_lock(&path)?;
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
                crate::vm_worker();
                loop {
                    let Some((cache, (key, url, source))) = crate::recv_idle(&rx) else { break };
                    if !cache.contains(key.as_deref(), &source)
                        && let Ok(bytes) = cache.make(&source, &url, cache.optimize)
                    {
                        let _ = cache.put(cache.key(key.as_deref().map_or(source.as_slice(), str::as_bytes)), &bytes);
                    }
                }
            });
        }
        Mutex::new(tx)
    })
}
