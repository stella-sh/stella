//! TypeScript/TSX → the factory format consumed by `host/services/ui-registry.ts`, incrementally, with oxc.

mod deps;
mod hooks;
mod resolve;
mod serve;
mod transform;
mod vite;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

pub use hooks::Hooks;
pub use resolve::{Target, resolve_from};
pub use serve::{serve, serve_stdio};
use resolve::Resolver;
pub use transform::{FACTORY_HEAD, ModuleOut};

pub const PIPELINE_VERSION: &str = "stella-transpile-9";
/// A digest of this crate's sources and pinned dependencies (`build.rs`): what produced a cached build.
pub const FINGERPRINT: &str = env!("STELLA_TRANSPILE_FINGERPRINT");

/// Targets run by a VM embedded in the engine (no Bun): production mode, `__stellaImport` for computed imports.
pub fn embedded_vm(target: &str) -> bool {
    matches!(target, "hermes" | "hermes-host" | "jsc")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Development,
    Production,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Development => "development",
            Mode::Production => "production",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SpecKind {
    Static,
    Dynamic,
    Require,
}

#[derive(Debug, Clone)]
pub struct Spec {
    pub value: String,
    pub kind: SpecKind,
    /// The names a static import or re-export takes from it; None when it may read any (namespace, `export *`, dynamic, require).
    pub names: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Hash, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub root: PathBuf,
    pub entry: PathBuf,
    pub ui_src: PathBuf,
    #[serde(default)]
    pub external: Vec<String>,
    /// App files that another program already loaded, by absolute path: imports of them become `x:<specifier>`.
    #[serde(default)]
    pub host_files: BTreeMap<String, String>,
    #[serde(default)]
    pub mode: Mode,
    pub env_expr: String,
    #[serde(default)]
    pub lazy_prose: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub source_maps: bool,
    /// Extra parameters every app module factory takes after the five CommonJS ones (e.g. a host's own timers).
    #[serde(default)]
    pub factory_params: Vec<String>,
    /// The only folders a build may read, followed through links (a draft and its approved packages); empty means no limit.
    #[serde(default)]
    pub read_roots: Vec<PathBuf>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModulesRequest {
    #[serde(default)]
    pub have: HashMap<String, String>,
    #[serde(default)]
    pub deps: Option<String>,
    #[serde(default)]
    pub helpers: Option<HashMap<String, String>>,
    #[serde(default)]
    pub sync_token: Option<String>,
    /// Leaves out the code of every unit the caller's bytecode cache already holds (`build_with`'s `cached`).
    #[serde(default)]
    pub omit_cached: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ModuleNode {
    pub hash: String,
    pub imports: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DepEntry {
    pub name: String,
    pub cjs: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DepsOut {
    pub hash: String,
    pub entries: BTreeMap<String, DepEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chunks: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct HelpersOut {
    pub hashes: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Timings {
    pub stat_ms: f64,
    pub transform_ms: f64,
    pub resolve_ms: f64,
    pub deps_ms: f64,
    pub total_ms: f64,
    pub transformed: usize,
    pub modules: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModulesBuild {
    /// The tree's root in wire-id spelling with a trailing separator. Unit code names modules under it by the rest of
    /// their id (`\0m:packages/…`), and a reader joins `root + rest` to get the graph or package id.
    pub root: String,
    /// The real folder of the root's `node_modules` (a draft's links to the installed tree's), with a trailing separator.
    /// Unit code names a package file under it `node_modules<sep><rest>`, joined as `packages + rest`.
    pub packages: String,
    pub entry: String,
    pub graph: BTreeMap<String, ModuleNode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edges_changed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed: Option<Vec<String>>,
    pub sync_token: String,
    pub code: BTreeMap<String, String>,
    pub names: BTreeMap<String, Vec<String>>,
    pub exports: BTreeMap<String, Vec<String>>,
    /// Modules whose evaluation can wait until one of their exports is read (`ModuleOut::pure`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pure: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub maps: BTreeMap<String, String>,
    pub hooks: BTreeMap<String, Hooks>,
    pub helpers: HelpersOut,
    pub deps: DepsOut,
    pub inputs: Vec<String>,
    pub timings: Timings,
}

/// A file's identity as `stat` reports it. On Unix the change time and inode are part of it: unlike the modification
/// time, user code can't set the change time back, so a same-size edit that restores the old modification time still
/// changes the stamp. The device number isn't: btrfs subvolumes and bind mounts report different ones for the same
/// file across mounts and reboots. Windows has no change time.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
pub struct Stamp {
    mtime_ns: i128,
    size: u64,
    #[serde(default)]
    ctime_ns: i128,
    #[serde(default)]
    ino: u64,
}

/// One thing a build depended on, as it was when the build read it: a file (with the digest of the bytes the build
/// consumed, where it has them), a directory it listed or resolved through, or a path a resolution looked at (`link`:
/// stamped without following a link, so retargeting one shows).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Input {
    pub path: String,
    pub stamp: Option<Stamp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub link: bool,
    /// For a directory: `listing_of` it, taken after the build while its stamp still held.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listing: Option<u64>,
    /// For a file read without `digest`: the digest of its bytes taken after the build while its stamp still held.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled: Option<u64>,
}

impl Input {
    fn stat(path: String, stamp: Option<Stamp>) -> Self {
        Input { path, stamp, digest: None, link: false, listing: None, settled: None }
    }

    /// The input, with its listing when it is a directory, else `settle`d.
    fn with_fallback(mut self) -> Self {
        if self.digest.is_some() {
            return self;
        }
        self.listing = listing_of(Path::new(&self.path));
        if self.listing.is_some() { self } else { self.settle() }
    }

    /// Whether a directory still holds the names the build resolved through, for when its stamp no longer matches
    /// (a mount laid over it on each run gives it a new inode and times).
    pub fn same_listing(&self) -> bool {
        self.listing.is_some_and(|l| listing_of(Path::new(&self.path)) == Some(l))
    }

    /// The stamp the input has now.
    pub fn current(&self) -> Option<Stamp> {
        if self.link { link_stamp_of(Path::new(&self.path)) } else { stamp_of(Path::new(&self.path)) }
    }

    /// The input, with `settled` when it is a file without a digest whose stamp holds before and after reading it.
    fn settle(mut self) -> Self {
        let path = Path::new(&self.path);
        if self.digest.is_none() && self.stamp.is_some() && stamp_of(path) == self.stamp {
            let bytes = std::fs::read(path).ok();
            if stamp_of(path) == self.stamp {
                self.settled = bytes.map(|b| xxhash_rust::xxh3::xxh3_64(&b));
            }
        }
        self
    }

    /// Whether the input still has the content the build read: `None` without `digest` or `settled`.
    pub fn same_content(&self) -> Option<bool> {
        let digest = self.digest.or(self.settled)?;
        Some(std::fs::read(&self.path).is_ok_and(|bytes| xxhash_rust::xxh3::xxh3_64(&bytes) == digest))
    }
}

/// Changes within this long before a build started may share a timestamp tick with a later write (file times come
/// from a coarse kernel clock, and some file systems keep whole seconds), so their stamps can't vouch for content.
pub const RACY_NS: i128 = 2_000_000_000;

pub fn now_ns() -> i128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos() as i128)
}

/// A stamp taken after reading, kept only when it predates the read by a safe margin; otherwise the next build
/// looks again.
pub fn settled_stamp(stamp: Option<Stamp>, began_ns: i128) -> Option<Stamp> {
    stamp.filter(|s| s.changed_ns() + RACY_NS < began_ns)
}

impl Stamp {
    /// The latest time the file's content or metadata is known to have changed.
    pub fn changed_ns(&self) -> i128 {
        self.mtime_ns.max(self.ctime_ns)
    }

    /// Equal but for the change time: what another hard link to the same file, or a permission change, does.
    pub fn same_but_ctime(&self, other: &Stamp) -> bool {
        self.mtime_ns == other.mtime_ns && self.size == other.size && self.ino == other.ino
    }
}

/// A directory the build found missing is current while its nearest existing ancestor is unchanged (creating it
/// touches that ancestor). The ancestor is stamped before the directory is confirmed still missing; if it exists by
/// now the entry stays unstamped, so the snapshot isn't stored.
fn absent_dir_stamp(dir: &Path) -> (String, Option<Stamp>) {
    let Some((ancestor, stamp)) = dir.ancestors().skip(1).find_map(|a| stamp_of(a).map(|s| (a, s))) else {
        return (path_id(dir), None);
    };
    if stamp_of(dir).is_some() {
        return (path_id(dir), None);
    }
    (path_id(ancestor), Some(stamp))
}

/// `inputs` with what decides a stamp that moved without a change (`Input::with_fallback`). Reads directories and files,
/// so it belongs off the boot path, before the stamps are checked once more.
pub fn with_fallbacks(inputs: Vec<Input>) -> Vec<Input> {
    inputs.into_par_iter().map(Input::with_fallback).collect()
}

/// A directory's entries, each a name and whether it is a directory, a file, a link or something else, as one digest:
/// what resolving through it depends on. `None` for anything that isn't a directory (a link to one included).
pub fn listing_of(path: &Path) -> Option<u64> {
    if !std::fs::symlink_metadata(path).ok()?.is_dir() {
        return None;
    }
    let mut entries = std::fs::read_dir(path)
        .ok()?
        .map(|e| {
            let e = e.ok()?;
            let t = e.file_type().ok()?;
            let kind = if t.is_symlink() { b'l' } else if t.is_dir() { b'd' } else if t.is_file() { b'f' } else { b'o' };
            Some((e.file_name(), kind))
        })
        .collect::<Option<Vec<_>>>()?;
    entries.sort_unstable();
    let mut hash = xxhash_rust::xxh3::Xxh3::new();
    for (name, kind) in &entries {
        hash.update(name.as_encoded_bytes());
        hash.update(&[0, *kind]);
    }
    Some(hash.digest())
}

pub fn stamp_of(path: &Path) -> Option<Stamp> {
    stamp_from(&std::fs::metadata(path).ok()?)
}

/// The stamp of `path` itself, not of what a link at `path` points to.
pub fn link_stamp_of(path: &Path) -> Option<Stamp> {
    stamp_from(&std::fs::symlink_metadata(path).ok()?)
}

fn stamp_from(meta: &std::fs::Metadata) -> Option<Stamp> {
    let mtime = meta.modified().ok()?;
    let mtime_ns = match mtime.duration_since(std::time::UNIX_EPOCH) {
        Ok(d) => d.as_nanos() as i128,
        Err(e) => -(e.duration().as_nanos() as i128),
    };
    #[cfg(unix)]
    let (ctime_ns, ino) = {
        use std::os::unix::fs::MetadataExt;
        (i128::from(meta.ctime()) * 1_000_000_000 + i128::from(meta.ctime_nsec()), meta.ino())
    };
    #[cfg(not(unix))]
    let (ctime_ns, ino) = (0, 0);
    Some(Stamp { mtime_ns, size: meta.len(), ctime_ns, ino })
}

/// The helpers unit's code when `key` is its key: this build's helpers, whichever graph shipped them.
pub fn helpers_source(key: &str) -> Option<String> {
    (key == deps::helpers_out(None).key()).then(deps::helpers_code)
}

pub fn hash36(bytes: &[u8]) -> String {
    hash36_of(xxhash_rust::xxh3::xxh3_64(bytes))
}

pub(crate) fn hash36_of(mut n: u64) -> String {
    if n == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n > 0 {
        let d = (n % 36) as u8;
        out.push(if d < 10 { b'0' + d } else { b'a' + d - 10 });
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap()
}

struct Meta {
    specs: Vec<Spec>,
    esm: bool,
    exports: Vec<String>,
    stars: Vec<usize>,
    imported: Vec<(usize, Vec<String>)>,
    glob_dirs: Vec<PathBuf>,
}

impl Meta {
    fn of(out: &ModuleOut) -> Arc<Self> {
        Arc::new(Self { specs: out.specs.clone(), esm: out.esm, exports: out.exports.clone(), stars: out.stars.clone(), imported: out.imported_names.clone(), glob_dirs: out.glob_dirs.clone() })
    }
}

enum Loaded {
    Node(FileNode),
    Same(Option<Stamp>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    Script,
    Json,
    Css,
    Asset,
    Raw,
    LazyProse,
}

struct FileNode {
    stamp: Option<Stamp>,
    content_hash: u64,
    kind: FileKind,
    out: Option<Arc<ModuleOut>>,
    meta: Arc<Meta>,
    targets: Vec<Target>,
    resolved: bool,
    linked: Option<Arc<str>>,
    node: Option<ModuleNode>,
}

struct SyncState {
    token: String,
    graph_id: u64,
    deps_hash: String,
    /// Each module's hash and a hash of its import list, as the client last received them.
    hashes: HashMap<String, (String, u64)>,
}

pub struct Pipeline {
    roots: Roots,
    config: Option<Config>,
    config_key: u64,
    resolver: Option<Resolver>,
    files: HashMap<String, FileNode>,
    reachable: Vec<String>,
    dir_stamps: HashMap<PathBuf, Option<Stamp>>,
    lock_stamp: Option<Stamp>,
    deps: Option<deps::DepsState>,
    graph_id: u64,
    sync: Option<SyncState>,
    sync_n: u64,
}

impl Default for Pipeline {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Debug)]
pub struct BuildError(pub String);

/// A source file changed between resolving it and emitting it: the build starts over.
struct Restart;

impl std::fmt::Display for BuildError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// The pipeline's own workers: a few threads keep the stacks and malloc arenas a build leaves resident small, at the
/// same cold-build time as one per core.
fn pool() -> &'static rayon::ThreadPool {
    POOL.get_or_init(|| {
        let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).min(4);
        let start = WORKER_START.get().copied();
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|i| format!("oxc-{i}"))
            .start_handler(move |_| {
                if let Some(start) = start {
                    start();
                }
            })
            .build()
            .expect("the transpile thread pool")
    })
}

static POOL: std::sync::OnceLock<rayon::ThreadPool> = std::sync::OnceLock::new();
static WORKER_START: std::sync::OnceLock<fn()> = std::sync::OnceLock::new();

/// Runs `start` first on each of the pipeline's worker threads; takes effect if set before the pipeline's first use.
pub fn on_worker_start(start: fn()) {
    let _ = WORKER_START.set(start);
}

/// Runs `f` once on every worker thread of the pipeline, if it has started any.
pub fn on_each_worker(f: fn()) {
    if let Some(pool) = POOL.get() {
        pool.broadcast(|_| f());
    }
}

fn imports_key(imports: &[String]) -> u64 {
    xxhash_rust::xxh3::xxh3_64(imports.join("\n").as_bytes())
}

/// A module's wire id: its path in ordinary OS spelling (never Windows' `\\?\` verbatim form, which `canonicalize`
/// returns), optionally followed by `?query`.
pub(crate) fn path_id(path: &Path) -> String {
    let text = path.to_string_lossy();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(local) = text.strip_prefix(r"\\?\") {
        local.to_string()
    } else {
        text.into_owned()
    }
}

/// A wire id's file path and loader query: the query starts at the first `?` after the last path separator.
pub(crate) fn split_id(id: &str) -> (&str, Option<&str>) {
    let name_at = id.rfind(['/', '\\']).map_or(0, |i| i + 1);
    match id[name_at..].find('?') {
        Some(q) => (&id[..name_at + q], Some(&id[name_at + q + 1..])),
        None => (id, None),
    }
}

fn file_of(id: &str) -> &str {
    split_id(id).0
}

impl Pipeline {
    pub fn new() -> Self {
        Self {
            roots: Roots::default(),
            config: None,
            config_key: 0,
            resolver: None,
            files: HashMap::new(),
            reachable: Vec::new(),
            dir_stamps: HashMap::new(),
            lock_stamp: None,
            deps: None,
            graph_id: 0,
            sync: None,
            sync_n: 0,
        }
    }

    fn reset(&mut self, config: &Config) {
        let key = xxhash_rust::xxh3::xxh3_64(serde_json::to_string(config).unwrap().as_bytes());
        if self.config.is_some() && key == self.config_key {
            return;
        }
        *self = Self::new();
        self.config_key = key;
        let mut config = config.clone();
        if config.target.as_deref().is_some_and(embedded_vm) {
            config.mode = Mode::Production;
        }
        // In the ordinary spelling module ids use (`path_id`): on Windows `canonicalize` gives the `\\?\` verbatim form,
        // which no module path starts with, so every root-relative path (`import.meta.dir` among them) came out absolute.
        let canonical = |p: &Path| std::fs::canonicalize(p).map(|real| PathBuf::from(path_id(&real))).unwrap_or_else(|_| p.to_path_buf());
        config.root = canonical(&config.root);
        config.ui_src = canonical(&config.ui_src);
        config.read_roots = config.read_roots.iter().map(|root| canonical(root)).collect();
        self.roots = Roots::of(&config.root);
        self.resolver = Some(Resolver::new(&config));
        self.config = Some(config);
    }

    /// Whether this pipeline has built nothing yet (its first build reads and transforms every file).
    pub fn is_fresh(&self) -> bool {
        self.files.is_empty()
    }

    pub fn build(&mut self, config: &Config, request: &ModulesRequest) -> Result<ModulesBuild, BuildError> {
        self.build_with(config, request, &|_| false)
    }

    /// `build`, where `cached(key)` says the caller already holds a unit's bytecode: with `omit_cached`, its code is
    /// left out (graph, names, exports and hooks still come).
    pub fn build_with(&mut self, config: &Config, request: &ModulesRequest, cached: &(dyn Fn(&str) -> bool + Sync)) -> Result<ModulesBuild, BuildError> {
        pool().install(|| {
            let mut attempt = 0;
            loop {
                match self.build_on_pool(config, request, cached) {
                    Err(Restart) if attempt < 3 => attempt += 1,
                    Err(Restart) => {
                        self.forget_resolutions();
                        return Err(BuildError("source files kept changing during the build".into()));
                    }
                    Ok(result) => {
                        if result.is_err() {
                            self.forget_resolutions();
                        }
                        return result;
                    }
                }
            }
        })
    }

    /// After a failed build: lookups (including misses) are redone from disk next time, not served from the cache.
    fn forget_resolutions(&mut self) {
        if let Some(r) = &self.resolver {
            r.clear_cache();
        }
        for f in self.files.values_mut() {
            f.resolved = false;
        }
    }

    fn build_on_pool(&mut self, config: &Config, request: &ModulesRequest, cached: &(dyn Fn(&str) -> bool + Sync)) -> Result<Result<ModulesBuild, BuildError>, Restart> {
        Ok(self.build_once(config, request, cached)?.and_then(|b| self.check_bindings().map(|()| b)))
    }

    fn build_once(&mut self, config: &Config, request: &ModulesRequest, cached: &(dyn Fn(&str) -> bool + Sync)) -> Result<Result<ModulesBuild, BuildError>, Restart> {
        let cached = |key: &str| request.omit_cached && cached(key);
        let started = Instant::now();
        let began_ns = now_ns();
        self.reset(config);
        let config = self.config.clone().unwrap();
        let mut timings = Timings::default();
        let first = self.files.is_empty();

        let t = Instant::now();
        let changed_dirs: HashSet<PathBuf> = self.dir_stamps.par_iter().filter(|(dir, s)| stamp_of(dir) != **s).map(|(dir, _)| dir.clone()).collect();
        let dirs_changed = !changed_dirs.is_empty();
        if dirs_changed {
            self.resolver.as_ref().unwrap().clear_cache();
            for f in self.files.values_mut() {
                f.resolved = false;
            }
        }
        let mut stale: HashSet<String> = self
            .files
            .par_iter()
            .filter(|(id, f)| match f.kind {
                FileKind::Asset => false,
                _ => stamp_of(Path::new(file_of(id))) != f.stamp,
            })
            .map(|(id, _)| id.clone())
            .collect();
        let reglob: HashSet<String> = self.files.iter().filter(|(_, f)| f.meta.glob_dirs.iter().any(|d| changed_dirs.contains(d))).map(|(id, _)| id.clone()).collect();
        stale.extend(reglob.iter().cloned());
        timings.stat_ms = ms(t);

        let t = Instant::now();
        let mut content_changed: HashSet<String> = HashSet::new();

        let entry = path_id(&std::fs::canonicalize(&config.entry).unwrap_or(config.entry.clone()));
        let mut order: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut wave = vec![entry.clone()];
        seen.insert(entry.clone());
        let mut resolve_ms = 0.0;
        while !wave.is_empty() {
            let due: Vec<String> = wave.iter().filter(|id| !self.files.contains_key(*id) || stale.contains(*id)).cloned().collect();
            if !due.is_empty() {
                for id in &due {
                    stale.remove(id);
                }
                let loaded = match self.load(&config, &due, &reglob) {
                    Ok(loaded) => loaded,
                    Err(e) => return Ok(Err(e)),
                };
                timings.transformed += loaded.len();
                content_changed.extend(loaded);
            }
            let rt = Instant::now();
            let resolver = self.resolver.as_ref().unwrap();
            let unresolved: Vec<(String, Vec<Spec>)> = wave
                .iter()
                .filter_map(|id| self.files.get(id).filter(|f| !f.resolved).map(|f| (id.clone(), f.meta.specs.clone())))
                .collect();
            let results: Vec<(String, Result<Vec<Target>, String>)> = unresolved
                .into_par_iter()
                .map(|(id, specs)| {
                    let importer = PathBuf::from(file_of(&id));
                    let targets = specs.iter().map(|s| resolver.resolve(&s.value, &importer, s.kind, s.names.as_deref())).collect::<Result<Vec<_>, _>>();
                    (id, targets)
                })
                .collect();
            for (id, targets) in results {
                let targets = match targets {
                    Ok(t) => t,
                    Err(e) => return Ok(Err(BuildError(e))),
                };
                let f = self.files.get_mut(&id).unwrap();
                if f.targets != targets {
                    f.linked = None;
                    f.node = None;
                }
                f.targets = targets;
                f.resolved = true;
            }
            resolve_ms += ms(rt);
            let mut next = Vec::new();
            for id in &wave {
                order.push(id.clone());
                for target in &self.files[id].targets {
                    if let Target::App(t) = target
                        && seen.insert(t.clone())
                    {
                        next.push(t.clone());
                    }
                }
            }
            wave = next;
        }
        timings.resolve_ms = resolve_ms;
        timings.transform_ms = ms(t) - resolve_ms;

        let reachable_set: HashSet<&String> = order.iter().collect();
        let removed: Vec<String> = self.reachable.iter().filter(|id| !reachable_set.contains(id)).cloned().collect();
        self.files.retain(|id, _| reachable_set.contains(id));
        let edges_changed_by_set = !removed.is_empty() || order.len() != self.reachable.len() || order.iter().zip(self.reachable.iter()).any(|(a, b)| a != b);
        let added_or_removed = edges_changed_by_set;
        self.reachable = order;

        if first || dirs_changed || added_or_removed || !reglob.is_empty() {
            let mut dirs: HashMap<PathBuf, Option<Stamp>> = HashMap::new();
            for id in &self.reachable {
                if let Some(dir) = Path::new(file_of(id)).parent() {
                    dirs.entry(dir.to_path_buf()).or_insert(None);
                }
                for dir in &self.files[id].meta.glob_dirs {
                    dirs.entry(dir.clone()).or_insert(None);
                }
            }
            let stamped: Vec<(PathBuf, Option<Stamp>)> = dirs.into_par_iter().map(|(d, _)| {
                let s = settled_stamp(stamp_of(&d), began_ns);
                (d, s)
            }).collect();
            self.dir_stamps = stamped.into_iter().collect();
        }

        let t = Instant::now();
        let mut entries: BTreeMap<String, bool> = BTreeMap::new();
        for id in &self.reachable {
            let f = &self.files[id];
            for (spec, target) in f.meta.specs.iter().zip(&f.targets) {
                if let Target::Package(p) = target {
                    let required = spec.kind == SpecKind::Require;
                    entries.entry(p.clone()).and_modify(|r| *r |= required).or_insert(required);
                }
            }
        }
        let lock = stamp_of(&config.root.join("bun.lock"));
        let entry_list: Vec<&String> = entries.keys().collect();
        let input_key = hash36(
            format!("{PIPELINE_VERSION}\n{}\n{:?}\n{:?}\n{:?}\n{:?}\n{}", config.mode.as_str(), lock, config.target, config.factory_params, config.external, entry_list.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("\n")).as_bytes(),
        );
        let deps_stale = self.deps.as_ref().is_none_or(|d| d.input_key != input_key || d.inputs_changed()) || lock != self.lock_stamp;
        if deps_stale {
            match deps::build_deps(&config, &entries, input_key.clone()) {
                Ok(built) => self.deps = Some(built),
                Err(e) => return Ok(Err(BuildError(e))),
            }
            self.lock_stamp = lock;
        }
        let wants_bundle = {
            let d = self.deps.as_ref().unwrap();
            request.deps.as_ref() != Some(&d.hash) && (!cached(&format!("deps~{}", d.hash)) || d.chunk_names.iter().any(|c| !cached(&format!("deps~{}:{c}", d.hash))))
        };
        if wants_bundle && self.deps.as_ref().is_some_and(|d| d.bundle.is_none()) {
            match deps::build_deps(&config, &entries, input_key) {
                Ok(built) => self.deps = Some(built),
                Err(e) => return Ok(Err(BuildError(e))),
            }
        }
        timings.deps_ms = ms(t);
        let deps_state = self.deps.as_ref().unwrap();

        let suffix = format!("~{}", short(&deps_state.hash));
        let stale: HashSet<String> = self
            .reachable
            .iter()
            .filter(|id| {
                let f = &self.files[*id];
                content_changed.contains(*id) || f.node.as_ref().is_none_or(|n| !n.hash.ends_with(&suffix))
            })
            .cloned()
            .collect();
        let can_delta = !first
            && request.sync_token.is_some()
            && self.sync.as_ref().is_some_and(|s| Some(&s.token) == request.sync_token.as_ref() && s.graph_id == self.graph_id && request.deps.as_ref() == Some(&deps_state.hash) && s.deps_hash == deps_state.hash);
        let full_emit: HashSet<String> = self
            .reachable
            .iter()
            .filter(|id| !can_delta && !stale.contains(*id) && request.have.get(*id) != self.files[*id].node.as_ref().map(|n| &n.hash))
            .cloned()
            .collect();
        let need: Vec<String> = stale.iter().chain(full_emit.iter()).filter(|id| self.files[*id].out.is_none()).cloned().collect();
        let reloaded: Vec<(String, Result<Loaded, String>)> = need.par_iter().map(|id| (id.clone(), load_file(&config, id, self.files.get(id), true))).collect();
        let mut moved = false;
        for (id, r) in reloaded {
            let fresh = match r {
                Ok(Loaded::Node(fresh)) => fresh,
                Ok(Loaded::Same(_)) => unreachable!("a forced load returns the file"),
                Err(e) => return Ok(Err(BuildError(e))),
            };
            let f = self.files.get_mut(&id).unwrap();
            if f.content_hash == fresh.content_hash {
                f.out = fresh.out;
            } else {
                f.stamp = None;
                moved = true;
            }
        }
        if moved {
            return Err(Restart);
        }
        let deps_hash_ref = &deps_state.hash;
        let root = &self.roots;
        let to_link: Vec<&String> = stale.iter().chain(full_emit.iter()).collect();
        let linked: Vec<(String, Arc<str>, ModuleNode)> = to_link
            .par_iter()
            .map(|id| {
                let f = &self.files[*id];
                let out = f.out.as_ref().unwrap();
                let code: Arc<str> = with_params(link_app(out, &f.targets, root), &config.factory_params).into();
                let imports = imports_of(out, &f.targets);
                let hash = unit_key(root, id, &code, &imports, deps_hash_ref);
                ((*id).clone(), code, ModuleNode { hash, imports })
            })
            .collect();
        for (id, code, node) in linked {
            let f = self.files.get_mut(&id).unwrap();
            f.linked = Some(code);
            f.node = Some(node);
        }



        self.sync_n += 1;
        let sync_token = format!("{}:{}", std::process::id(), self.sync_n);
        let mut graph = BTreeMap::new();
        let mut code = BTreeMap::new();
        let mut names = BTreeMap::new();
        let mut exports = BTreeMap::new();
        let mut pure = Vec::new();
        let mut maps = BTreeMap::new();
        let mut hooks = BTreeMap::new();
        let mut emit = |id: &String, f: &FileNode, code: &mut BTreeMap<String, String>| {
            let linked = f.linked.as_deref().unwrap();
            if !cached(&f.node.as_ref().unwrap().hash) {
                code.insert(id.clone(), linked.to_string());
            }
            let out = f.out.as_ref().unwrap();
            if let Some(h) = &out.hooks {
                hooks.insert(id.clone(), h.clone());
            }
            if !out.names.is_empty() {
                names.insert(id.clone(), out.names.clone());
            }
            if !out.exports.is_empty() {
                exports.insert(id.clone(), out.exports.clone());
            }
            if out.pure {
                pure.push(id.clone());
            }
            if let Some(m) = out.map.as_ref() {
                maps.insert(id.clone(), m.clone());
            }
        };

        let mut helpers = deps::helpers_out(request.helpers.as_ref());
        if cached(&helpers.key()) {
            helpers.code = None;
        }
        let result = if can_delta {
            let sync = self.sync.as_mut().unwrap();
            let mut edges_changed = !removed.is_empty();
            for id in &self.reachable {
                let f = &self.files[id];
                let node = f.node.as_ref().unwrap();
                let sent = (node.hash.clone(), imports_key(&node.imports));
                match sync.hashes.get(id) {
                    Some(prev) if prev.0 == sent.0 => continue,
                    Some(prev) => {
                        if prev.1 != sent.1 {
                            edges_changed = true;
                        }
                    }
                    None => edges_changed = true,
                }
                graph.insert(id.clone(), node.clone());
                if f.linked.is_some() {
                    emit(id, f, &mut code);
                }
                sync.hashes.insert(id.clone(), sent);
            }
            for id in &removed {
                sync.hashes.remove(id);
            }
            sync.token = sync_token.clone();
            ModulesBuild {
                root: self.roots.root.clone(),
                packages: self.roots.packages.clone(),
                entry: entry.clone(),
                graph,
                delta: Some(true),
                edges_changed: Some(edges_changed),
                removed: (!removed.is_empty()).then_some(removed),
                sync_token,
                code,
                names,
                exports,
                pure,
                maps,
                hooks,
                helpers,
                deps: DepsOut { hash: deps_state.hash.clone(), entries: if edges_changed { deps_state.entries.clone() } else { BTreeMap::new() }, code: None, chunks: None },
                inputs: if edges_changed { self.inputs() } else { Vec::new() },
                timings: Timings::default(),
            }
        } else {
            let mut hashes = HashMap::new();
            for id in &self.reachable {
                let f = &self.files[id];
                let node = f.node.as_ref().unwrap();
                graph.insert(id.clone(), node.clone());
                hashes.insert(id.clone(), (node.hash.clone(), imports_key(&node.imports)));
                if f.linked.is_some() && request.have.get(id) != Some(&node.hash) {
                    emit(id, f, &mut code);
                }
            }
            self.sync = Some(SyncState { token: sync_token.clone(), graph_id: self.graph_id, deps_hash: deps_state.hash.clone(), hashes });
            ModulesBuild {
                root: self.roots.root.clone(),
                packages: self.roots.packages.clone(),
                entry: entry.clone(),
                graph,
                delta: None,
                edges_changed: None,
                removed: None,
                sync_token,
                code,
                names,
                exports,
                pure,
                maps,
                hooks,
                helpers,
                deps: DepsOut {
                    hash: deps_state.hash.clone(),
                    entries: deps_state.entries.clone(),
                    code: deps_state.bundle.as_ref().filter(|_| wants_bundle).map(|b| b.code.to_string()),
                    chunks: (request.deps.as_ref() != Some(&deps_state.hash)).then(|| {
                        deps_state.bundle.iter().flat_map(|b| &b.chunks).filter(|(k, _)| !cached(&format!("deps~{}:{k}", deps_state.hash))).map(|(k, v)| (k.clone(), v.to_string())).collect()
                    }),
                },
                inputs: self.inputs(),
                timings: Timings::default(),
            }
        };
        let mut result = result;
        if let Some(d) = self.deps.as_mut() {
            d.bundle = None;
        }
        for f in self.files.values_mut() {
            f.out = None;
            f.linked = None;
        }
        timings.modules = self.reachable.len();
        timings.total_ms = ms(started);
        result.timings = timings;
        Ok(Ok(result))
    }

    /// The code of one unit this pipeline last built, by its key (graph hash, `deps~<hash>`,
    /// `deps~<hash>:<chunk>` or the helpers' key), made again from disk; `None` once the file no longer builds to that key.
    pub fn unit_source(&self, key: &str) -> Option<String> {
        helpers_source(key).or_else(|| pool().install(|| self.unit_source_on_pool(key)))
    }

    fn unit_source_on_pool(&self, key: &str) -> Option<String> {
        let deps = self.deps.as_ref()?;
        let config = self.config.as_ref()?;
        if let Some(rest) = key.strip_prefix("deps~") {
            let (hash, chunk) = rest.split_once(':').map_or((rest, None), |(h, c)| (h, Some(c)));
            if hash != deps.hash {
                return None;
            }
            let rebuilt = deps::build_deps(config, &deps.inputs, deps.input_key.clone()).ok()?;
            if rebuilt.hash != deps.hash {
                return None;
            }
            let bundle = rebuilt.bundle?;
            return match chunk {
                Some(name) => bundle.chunks.get(name).map(|c| c.to_string()),
                None => Some(bundle.code.to_string()),
            };
        }
        let (id, f) = self.files.iter().find(|(_, f)| f.node.as_ref().is_some_and(|n| n.hash == key))?;
        let Loaded::Node(fresh) = load_file(config, id, Some(f), true).ok()? else { return None };
        if fresh.content_hash != f.content_hash {
            return None;
        }
        let out = fresh.out.as_ref()?;
        let code = with_params(link_app(out, &f.targets, &self.roots), &config.factory_params);
        let imports = imports_of(out, &f.targets);
        let hash = unit_key(&self.roots, id, &code, &imports, &deps.hash);
        (hash == key).then_some(code)
    }

    /// Every path the last build depended on, with the stamp it had when the build read it: reachable files, their
    /// directories (resolution), the packages' files and `bun.lock`. A build is reproducible while all of them still match.
    pub fn snapshot_inputs(&self) -> Vec<Input> {
        let mut out: Vec<Input> = Vec::with_capacity(self.files.len() + self.dir_stamps.len());
        for (id, f) in &self.files {
            let digest = (f.kind != FileKind::Asset).then_some(f.content_hash);
            out.push(Input { path: file_of(id).to_string(), stamp: f.stamp, digest, link: false, listing: None, settled: None });
        }
        for (dir, stamp) in &self.dir_stamps {
            let (path, stamp) = match stamp {
                Some(_) => (path_id(dir), *stamp),
                None => absent_dir_stamp(dir),
            };
            out.push(Input::stat(path, stamp));
        }
        if let (Some(config), Some(deps)) = (&self.config, &self.deps) {
            out.push(Input::stat(path_id(&config.root.join("bun.lock")), self.lock_stamp));
            out.extend(deps.files.iter().zip(&deps.stamps).map(|(f, s)| Input::stat(f.clone(), *s)));
            out.extend(deps.manifests.iter().map(|(f, s)| Input::stat(f.clone(), *s)));
        }
        if let Some(resolver) = &self.resolver {
            let read: HashSet<&str> = self.files.keys().map(|id| file_of(id)).collect();
            let root = self.config.as_ref().map(|c| c.root.clone());
            let ours = |path: &Path| root.as_ref().is_none_or(|r| path.starts_with(r)) || path.components().any(|c| c.as_os_str() == "node_modules");
            for path in resolver.probed() {
                if !ours(&path) || (read.contains(path_id(&path).as_str()) && !path.is_symlink()) {
                    continue;
                }
                out.push(match link_stamp_of(&path) {
                    Some(stamp) => Input { path: path_id(&path), stamp: Some(stamp), digest: None, link: true, listing: None, settled: None },
                    None => {
                        let (path, stamp) = absent_dir_stamp(&path);
                        Input::stat(path, stamp)
                    }
                });
            }
        }
        out.sort_by(|a, b| (&a.path, a.link).cmp(&(&b.path, b.link)));
        out.dedup_by(|a, b| a.path == b.path && a.link == b.link);
        out
    }

    fn inputs(&self) -> Vec<String> {
        let mut out: Vec<String> = self.reachable.iter().map(|id| file_of(id).to_string()).collect();
        if let Some(d) = &self.deps {
            out.extend(d.files.iter().cloned());
        }
        out.sort();
        out.dedup();
        out
    }
    /// Every named import of an app ES module must be exported by its target (directly or through `export *`), as ESM
    /// linking requires. Targets that are CommonJS, or re-export a package or CommonJS module, can't be checked.
    fn check_bindings(&self) -> Result<(), BuildError> {
        fn provided<'p>(files: &'p HashMap<String, FileNode>, id: &'p str, memo: &mut HashMap<&'p str, Option<HashSet<&'p str>>>, visiting: &mut HashSet<&'p str>) -> Option<HashSet<&'p str>> {
            if let Some(known) = memo.get(id) {
                return known.clone();
            }
            let f = files.get(id)?;
            if !f.meta.esm || !visiting.insert(id) {
                return None;
            }
            let mut names: Option<HashSet<&str>> = Some(f.meta.exports.iter().map(String::as_str).collect());
            for &star in &f.meta.stars {
                let from = match f.targets.get(star) {
                    Some(Target::App(t)) => provided(files, t, memo, visiting),
                    _ => None,
                };
                match (names.as_mut(), from) {
                    (Some(n), Some(more)) => n.extend(more.into_iter().filter(|k| *k != "default")),
                    _ => names = None,
                }
            }
            visiting.remove(id);
            memo.insert(id, names.clone());
            names
        }
        let mut memo = HashMap::new();
        let mut errors = Vec::new();
        for id in &self.reachable {
            let f = &self.files[id];
            for (spec, wanted) in &f.meta.imported {
                let Some(Target::App(target)) = f.targets.get(*spec) else { continue };
                let Some(names) = provided(&self.files, target, &mut memo, &mut HashSet::new()) else { continue };
                for name in wanted.iter().filter(|n| !names.contains(n.as_str())) {
                    errors.push(format!("{}: `{name}` isn't exported by {}", file_of(id), file_of(target)));
                }
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            errors.sort();
            Err(BuildError(errors.join("\n")))
        }
    }

    fn load(&mut self, config: &Config, ids: &[String], forced: &HashSet<String>) -> Result<Vec<String>, BuildError> {
        let results: Vec<(String, Result<Loaded, String>)> = ids
            .par_iter()
            .map(|id| {
                let prev = self.files.get(id);
                (id.clone(), load_file(config, id, prev, forced.contains(id)))
            })
            .collect();
        let mut changed = Vec::new();
        let mut errors = Vec::new();
        for (id, r) in results {
            match r {
                Ok(Loaded::Node(node)) => {
                    self.files.insert(id.clone(), node);
                    changed.push(id);
                }
                Ok(Loaded::Same(stamp)) => {
                    if let Some(f) = self.files.get_mut(&id) {
                        f.stamp = stamp;
                    }
                }
                Err(e) => errors.push(e),
            }
        }
        if !errors.is_empty() {
            errors.sort();
            return Err(BuildError(errors.join("\n")));
        }
        Ok(changed)
    }
}

fn short(hash: &str) -> &str {
    &hash[..hash.len().min(6)]
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

pub(crate) fn kind_of(config: &Config, id: &str) -> FileKind {
    let (path, query) = split_id(id);
    match query {
        Some("raw") => return FileKind::Raw,
        Some(_) => return FileKind::Asset,
        None => {}
    }
    let rel = Path::new(path).strip_prefix(&config.root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default();
    if config.lazy_prose.contains_key(&rel) {
        return FileKind::LazyProse;
    }
    let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" => FileKind::Script,
        "json" => FileKind::Json,
        "css" => FileKind::Css,
        _ => FileKind::Asset,
    }
}

/// The file at `id`, or `Same` when its bytes match `prev`. The stamp returned is the one the bytes were read under.
fn load_file(config: &Config, id: &str, prev: Option<&FileNode>, force: bool) -> Result<Loaded, String> {
    let path = Path::new(file_of(id));
    if !readable(&config.read_roots, path) {
        return Err(outside_read_roots(path));
    }
    let kind = kind_of(config, id);
    let stamp = stamp_of(path);
    if kind == FileKind::Asset {
        if prev.is_some() && !force {
            return Ok(Loaded::Same(stamp));
        }
        let out = vite::asset_module(config, path);
        return Ok(Loaded::Node(FileNode { stamp, content_hash: 0, kind, meta: Meta::of(&out), out: Some(Arc::new(out)), targets: Vec::new(), resolved: false, linked: None, node: None }));
    }
    let (stamp, bytes) = read_stamped(path, stamp)?;
    let content_hash = xxhash_rust::xxh3::xxh3_64(&bytes);
    if let Some(p) = prev
        && p.content_hash == content_hash
        && !force
    {
        return Ok(Loaded::Same(stamp));
    }
    let source = String::from_utf8(bytes).map_err(|_| format!("{}: not UTF-8", path.display()))?;
    let out = match kind {
        FileKind::Json => vite::json_module(&source),
        FileKind::Css => vite::css_module(),
        FileKind::Raw => vite::raw_module(&source),
        FileKind::LazyProse => {
            let rel = path.strip_prefix(&config.root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_default();
            match vite::lazy_prose_stub(config, path, &source, &config.lazy_prose[&rel]) {
                Some(out) => out,
                None => script_module(config, path, &source, false)?,
            }
        }
        FileKind::Script => script_module(config, path, &source, false)?,
        FileKind::Asset => unreachable!(),
    };
    Ok(Loaded::Node(FileNode { stamp, content_hash, kind, meta: Meta::of(&out), out: Some(Arc::new(out)), targets: Vec::new(), resolved: false, linked: None, node: None }))
}

/// The file's bytes with a stamp taken before and confirmed after the read, so a save during the read is never
/// recorded as read.
fn read_stamped(path: &Path, mut stamp: Option<Stamp>) -> Result<(Option<Stamp>, Vec<u8>), String> {
    for _ in 0..5 {
        let bytes = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let after = stamp_of(path);
        if after == stamp {
            return Ok((stamp, bytes));
        }
        stamp = after;
    }
    Ok((None, std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?))
}

/// Whether `path`, followed through links, lies inside one of `roots` (canonical); no roots means no limit.
pub(crate) fn readable(roots: &[PathBuf], path: &Path) -> bool {
    if roots.is_empty() {
        return true;
    }
    match std::fs::canonicalize(path) {
        Ok(real) => {
            let real = PathBuf::from(path_id(&real));
            roots.iter().any(|root| real.starts_with(root))
        }
        Err(_) => path.parent().is_some_and(|parent| parent != path && readable(roots, parent)),
    }
}

pub(crate) fn outside_read_roots(path: &Path) -> String {
    format!("{}: outside the folders this build may read", path.display())
}

pub(crate) fn script_module(config: &Config, path: &Path, source: &str, package: bool) -> Result<ModuleOut, String> {
    let globbed;
    let mut glob_dirs = Vec::new();
    let source = if !package && source.contains("import.meta.glob") {
        let (text, dirs) = vite::rewrite_globs(config, path, source)?;
        globbed = text;
        glob_dirs = dirs;
        globbed.as_str()
    } else {
        source
    };
    let app_rel = |p: &Path| vite::app_rel(config, p);
    transform::transform_module(&transform::TransformInput {
        path,
        source,
        package,
        mode: config.mode,
        env_expr: &config.env_expr,
        app_rel: &app_rel,
        target: config.target.as_deref(),
        source_map: config.source_maps && !package,
    })
    .map(|out| ModuleOut { glob_dirs, ..out })
}

fn tag_of(kind: SpecKind, target: &Target) -> Option<(char, &str)> {
    match target {
        Target::App(p) => Some((if kind == SpecKind::Dynamic { 'i' } else { 'm' }, p)),
        Target::Package(p) => Some((if kind == SpecKind::Require { 'r' } else { 'd' }, p)),
        Target::External(s) => Some(('x', s)),
        Target::Unresolved(_) => None,
    }
}

fn imports_of(out: &ModuleOut, targets: &[Target]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut list = Vec::new();
    for (spec, target) in out.specs.iter().zip(targets) {
        if let Some((tag, id)) = tag_of(spec.kind, target) {
            let s = format!("{tag}:{id}");
            if seen.insert(s.clone()) {
                list.push(s);
            }
        }
    }
    list
}

pub(crate) fn substitute(code: &str, ids: &[String], node_mode: &[bool]) -> String {
    let mut out = String::with_capacity(code.len() + ids.iter().map(|s| s.len()).sum::<usize>());
    let mut rest = code;
    loop {
        let a = rest.find("\"@@stella-spec:");
        let b = rest.find("@@node:");
        let next = match (a, b) {
            (Some(a), Some(b)) => a.min(b),
            (Some(a), None) => a,
            (None, Some(b)) => b,
            (None, None) => break,
        };
        out.push_str(&rest[..next]);
        let tail = &rest[next..];
        if let Some(after) = tail.strip_prefix("@@node:") {
            let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
            let n: usize = digits.parse().unwrap_or(usize::MAX);
            if node_mode.get(n).copied().unwrap_or(false) {
                out.push_str(", 1");
            }
            rest = &after[digits.len()..];
        } else {
            let end = tail[1..].find("@@\"").map(|i| i + 4).unwrap_or(tail.len());
            let n: usize = tail[15..end - 3].parse().unwrap_or(usize::MAX);
            out.push_str(ids.get(n).map(String::as_str).unwrap_or("undefined"));
            rest = &tail[end..];
        }
    }
    out.push_str(rest);
    out
}

fn with_params(code: String, params: &[String]) -> String {
    match code.strip_prefix(FACTORY_HEAD) {
        Some(body) if !params.is_empty() => format!("{}{body}", transform::factory_head(params)),
        _ => code,
    }
}

/// The wire-id prefixes unit code writes module ids relative to, each with a trailing separator.
#[derive(Default)]
struct Roots {
    root: String,
    packages: String,
}

impl Roots {
    fn of(root: &Path) -> Self {
        let real = |p: &Path| {
            let mut prefix = path_id(&std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()));
            if !prefix.ends_with(std::path::MAIN_SEPARATOR) {
                prefix.push(std::path::MAIN_SEPARATOR);
            }
            prefix
        };
        Self { root: real(root), packages: real(&root.join("node_modules")) }
    }

    /// A module id as unit code names it: under the packages folder as `node_modules<sep><rest>`, under the root as
    /// the rest, anywhere else unchanged.
    fn rel<'a>(&self, id: &'a str) -> std::borrow::Cow<'a, str> {
        if let Some(rest) = id.strip_prefix(self.packages.as_str()).filter(|r| !r.is_empty()) {
            return format!("node_modules{}{rest}", std::path::MAIN_SEPARATOR).into();
        }
        id.strip_prefix(self.root.as_str()).filter(|r| !r.is_empty()).unwrap_or(id).into()
    }
}

fn path_tag(tag: char) -> bool {
    matches!(tag, 'm' | 'i' | 'd' | 'r')
}

/// A unit's cache key: the pipeline version, its root-relative path, its code (which names modules relative to the
/// root), its imports likewise, and the packages it runs against. Nothing in it depends on where the tree is.
fn unit_key(roots: &Roots, id: &str, code: &str, imports: &[String], deps_hash: &str) -> String {
    let mut text = format!("{PIPELINE_VERSION}\n{}\n{code}\n", roots.rel(id));
    for import in imports {
        let (tag, target) = import.split_at(2);
        text.push_str(tag);
        if path_tag(tag.chars().next().unwrap_or(' ')) {
            text.push_str(&roots.rel(target));
        } else {
            text.push_str(target);
        }
        text.push('\n');
    }
    text.push_str(deps_hash);
    format!("{}~{}", hash36(text.as_bytes()), short(deps_hash))
}

fn link_app(out: &ModuleOut, targets: &[Target], roots: &Roots) -> String {
    let ids: Vec<String> = out
        .specs
        .iter()
        .zip(targets)
        .map(|(spec, target)| match tag_of(spec.kind, target) {
            Some((tag, id)) => {
                let id = if path_tag(tag) { roots.rel(id) } else { id.into() };
                serde_json::to_string(&format!("\u{0}{tag}:{id}")).unwrap().replace("\\u0000", "\\x00")
            }
            None => serde_json::to_string(&spec.value).unwrap(),
        })
        .collect();
    let node: Vec<bool> = targets.iter().map(|t| matches!(t, Target::External(_))).collect();
    substitute(&out.code, &ids, &node)
}


#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn release_freed_memory() {
    unsafe extern "C" {
        fn malloc_trim(pad: usize) -> i32;
    }
    unsafe {
        malloc_trim(0);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub fn release_freed_memory() {}

