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
pub use resolve::Target;
pub use serve::{serve, serve_stdio};
use resolve::Resolver;
pub use transform::{FACTORY_HEAD, ModuleOut};

pub const PIPELINE_VERSION: &str = "stella-transpile-5";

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
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub maps: BTreeMap<String, String>,
    pub hooks: BTreeMap<String, Hooks>,
    pub helpers: HelpersOut,
    pub deps: DepsOut,
    pub inputs: Vec<String>,
    pub timings: Timings,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
pub struct Stamp {
    mtime_ns: i128,
    size: u64,
}

pub fn stamp_of(path: &Path) -> Option<Stamp> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta.modified().ok()?;
    let mtime_ns = match mtime.duration_since(std::time::UNIX_EPOCH) {
        Ok(d) => d.as_nanos() as i128,
        Err(e) => -(e.duration().as_nanos() as i128),
    };
    Some(Stamp { mtime_ns, size: meta.len() })
}

pub fn hash36(bytes: &[u8]) -> String {
    let mut n = xxhash_rust::xxh3::xxh3_64(bytes);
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
}

impl Meta {
    fn of(out: &ModuleOut) -> Arc<Self> {
        Arc::new(Self { specs: out.specs.clone() })
    }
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

impl std::fmt::Display for BuildError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// The pipeline's own workers: a few threads keep the stacks and malloc arenas a build leaves resident small, at the
/// same cold-build time as one per core.
fn pool() -> &'static rayon::ThreadPool {
    static POOL: std::sync::OnceLock<rayon::ThreadPool> = std::sync::OnceLock::new();
    POOL.get_or_init(|| {
        let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).min(4);
        rayon::ThreadPoolBuilder::new().num_threads(threads).thread_name(|i| format!("oxc-{i}")).build().expect("the transpile thread pool")
    })
}

fn imports_key(imports: &[String]) -> u64 {
    xxhash_rust::xxh3::xxh3_64(imports.join("\n").as_bytes())
}

pub(crate) fn path_id(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

impl Pipeline {
    pub fn new() -> Self {
        Self {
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
        pool().install(|| self.build_on_pool(config, request, cached))
    }

    fn build_on_pool(&mut self, config: &Config, request: &ModulesRequest, cached: &(dyn Fn(&str) -> bool + Sync)) -> Result<ModulesBuild, BuildError> {
        let cached = |key: &str| request.omit_cached && cached(key);
        let started = Instant::now();
        self.reset(config);
        let config = self.config.clone().unwrap();
        let mut timings = Timings::default();
        let first = self.files.is_empty();

        let t = Instant::now();
        let dirs_changed = self.dir_stamps.par_iter().any(|(dir, s)| stamp_of(dir) != *s);
        if dirs_changed {
            self.resolver.as_ref().unwrap().clear_cache();
            for f in self.files.values_mut() {
                f.resolved = false;
            }
        }
        let stale: Vec<String> = self
            .files
            .par_iter()
            .filter(|(id, f)| match f.kind {
                FileKind::Asset => false,
                _ => stamp_of(Path::new(id.split('?').next().unwrap())) != f.stamp,
            })
            .map(|(id, _)| id.clone())
            .collect();
        timings.stat_ms = ms(t);

        let t = Instant::now();
        let reloaded = self.load(&config, &stale)?;
        let mut content_changed: HashSet<String> = reloaded.into_iter().collect();
        timings.transformed += content_changed.len();

        let entry = path_id(&std::fs::canonicalize(&config.entry).unwrap_or(config.entry.clone()));
        let mut order: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let mut wave = vec![entry.clone()];
        seen.insert(entry.clone());
        let mut resolve_ms = 0.0;
        while !wave.is_empty() {
            let missing: Vec<String> = wave.iter().filter(|id| !self.files.contains_key(*id)).cloned().collect();
            if !missing.is_empty() {
                let loaded = self.load(&config, &missing)?;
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
                    let importer = PathBuf::from(id.split('?').next().unwrap());
                    let targets = specs.iter().map(|s| resolver.resolve(&s.value, &importer, s.kind)).collect::<Result<Vec<_>, _>>();
                    (id, targets)
                })
                .collect();
            for (id, targets) in results {
                let targets = targets.map_err(BuildError)?;
                let f = self.files.get_mut(&id).unwrap();
                if f.targets != targets {
                    f.linked = None;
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

        if first || dirs_changed || added_or_removed {
            let mut dirs: HashMap<PathBuf, Option<Stamp>> = HashMap::new();
            for id in &self.reachable {
                if let Some(dir) = Path::new(id.split('?').next().unwrap()).parent() {
                    dirs.entry(dir.to_path_buf()).or_insert(None);
                }
            }
            let stamped: Vec<(PathBuf, Option<Stamp>)> = dirs.into_par_iter().map(|(d, _)| {
                let s = stamp_of(&d);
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
        let deps_hash = hash36(format!("{PIPELINE_VERSION}\n{}\n{:?}\n{:?}\n{:?}\n{}", config.mode.as_str(), lock, config.target, config.factory_params, entry_list.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("\n")).as_bytes());
        let deps_stale = self.deps.as_ref().is_none_or(|d| d.hash != deps_hash) || lock != self.lock_stamp;
        let wants_bundle = request.deps.as_ref() != Some(&deps_hash) && !cached(&format!("deps~{deps_hash}"));
        if deps_stale || (wants_bundle && self.deps.as_ref().is_some_and(|d| d.bundle.is_none())) {
            let built = deps::build_deps(&config, &entries, deps_hash.clone()).map_err(BuildError)?;
            self.deps = Some(built);
            self.lock_stamp = lock;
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
        let reloaded: Vec<(String, Result<Option<FileNode>, String>)> = need.par_iter().map(|id| (id.clone(), load_file(&config, id, self.files.get(id), true))).collect();
        for (id, r) in reloaded {
            let fresh = r.map_err(BuildError)?.expect("forced load");
            let f = self.files.get_mut(&id).unwrap();
            f.out = fresh.out;
            if f.content_hash != fresh.content_hash {
                f.content_hash = fresh.content_hash;
                f.meta = fresh.meta;
                f.node = None;
            }
        }
        let deps_hash_ref = &deps_state.hash;
        let to_link: Vec<&String> = stale.iter().chain(full_emit.iter()).collect();
        let linked: Vec<(String, Arc<str>, ModuleNode)> = to_link
            .par_iter()
            .map(|id| {
                let f = &self.files[*id];
                let out = f.out.as_ref().unwrap();
                let code: Arc<str> = with_params(link_app(out, &f.targets), &config.factory_params).into();
                let imports = imports_of(out, &f.targets);
                let hash = format!("{}{}", hash36(format!("{}\n{}\n{}", code, imports.join("\n"), deps_hash_ref).as_bytes()), suffix);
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
        let mut maps = BTreeMap::new();
        let mut hooks = BTreeMap::new();
        let mut emit = |id: &String, f: &FileNode, code: &mut BTreeMap<String, String>| {
            let linked = f.linked.as_deref().unwrap();
            if !cached(&f.node.as_ref().unwrap().hash) {
                code.insert(id.clone(), linked.to_string());
            }
            if let Some(h) = hooks::hooks_of(linked) {
                hooks.insert(id.clone(), h);
            }
            let out = f.out.as_ref().unwrap();
            if !out.names.is_empty() {
                names.insert(id.clone(), out.names.clone());
            }
            if !out.exports.is_empty() {
                exports.insert(id.clone(), out.exports.clone());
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
                entry: entry.clone(),
                graph,
                delta: Some(true),
                edges_changed: Some(edges_changed),
                removed: (!removed.is_empty()).then_some(removed),
                sync_token,
                code,
                names,
                exports,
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
                entry: entry.clone(),
                graph,
                delta: None,
                edges_changed: None,
                removed: None,
                sync_token,
                code,
                names,
                exports,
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
        Ok(result)
    }

    /// The code of one unit this pipeline last built, by its key (graph hash, `deps~<hash>` or
    /// `deps~<hash>:<chunk>`), made again from disk; `None` once the file no longer builds to that key.
    pub fn unit_source(&self, key: &str) -> Option<String> {
        pool().install(|| self.unit_source_on_pool(key))
    }

    fn unit_source_on_pool(&self, key: &str) -> Option<String> {
        let deps = self.deps.as_ref()?;
        let config = self.config.as_ref()?;
        if let Some(rest) = key.strip_prefix("deps~") {
            let (hash, chunk) = rest.split_once(':').map_or((rest, None), |(h, c)| (h, Some(c)));
            if hash != deps.hash {
                return None;
            }
            let bundle = deps::build_deps(config, &deps.inputs, deps.hash.clone()).ok()?.bundle?;
            return match chunk {
                Some(name) => bundle.chunks.get(name).map(|c| c.to_string()),
                None => Some(bundle.code.to_string()),
            };
        }
        let (id, f) = self.files.iter().find(|(_, f)| f.node.as_ref().is_some_and(|n| n.hash == key))?;
        let fresh = load_file(config, id, Some(f), true).ok()??;
        let out = fresh.out.as_ref()?;
        let code = with_params(link_app(out, &f.targets), &config.factory_params);
        let imports = imports_of(out, &f.targets);
        let hash = format!("{}~{}", hash36(format!("{}\n{}\n{}", code, imports.join("\n"), deps.hash).as_bytes()), short(&deps.hash));
        (hash == key).then_some(code)
    }

    /// Every path the last build depended on, with the stamp it had when the build read it: reachable files, their
    /// directories (resolution), the packages' files and `bun.lock`. A build is reproducible while all of them still match.
    pub fn input_stamps(&self) -> Vec<(String, Option<Stamp>)> {
        let mut out: Vec<(String, Option<Stamp>)> = Vec::with_capacity(self.files.len() + self.dir_stamps.len());
        for (id, f) in &self.files {
            out.push((id.split('?').next().unwrap_or(id).to_string(), f.stamp));
        }
        out.extend(self.dir_stamps.iter().map(|(d, s)| (path_id(d), *s)));
        if let (Some(config), Some(deps)) = (&self.config, &self.deps) {
            out.push((path_id(&config.root.join("bun.lock")), self.lock_stamp));
            out.extend(deps.files.iter().map(|f| (f.clone(), stamp_of(Path::new(f)))));
        }
        out.sort_by(|a, b| a.0.cmp(&b.0));
        out.dedup_by(|a, b| a.0 == b.0);
        out
    }

    fn inputs(&self) -> Vec<String> {
        let mut out: Vec<String> = self.reachable.iter().map(|id| id.split('?').next().unwrap().to_string()).collect();
        if let Some(d) = &self.deps {
            out.extend(d.files.iter().cloned());
        }
        out.sort();
        out.dedup();
        out
    }
    fn load(&mut self, config: &Config, ids: &[String]) -> Result<Vec<String>, BuildError> {
        let results: Vec<(String, Result<Option<FileNode>, String>)> = ids
            .par_iter()
            .map(|id| {
                let prev = self.files.get(id);
                (id.clone(), load_file(config, id, prev, false))
            })
            .collect();
        let mut changed = Vec::new();
        let mut errors = Vec::new();
        for (id, r) in results {
            match r {
                Ok(Some(node)) => {
                    self.files.insert(id.clone(), node);
                    changed.push(id);
                }
                Ok(None) => {
                    if let Some(f) = self.files.get_mut(&id) {
                        f.stamp = stamp_of(Path::new(id.split('?').next().unwrap()));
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
    let (path, query) = id.split_once('?').map(|(p, q)| (p, Some(q))).unwrap_or((id, None));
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

fn load_file(config: &Config, id: &str, prev: Option<&FileNode>, force: bool) -> Result<Option<FileNode>, String> {
    let path = Path::new(id.split('?').next().unwrap());
    let kind = kind_of(config, id);
    let stamp = stamp_of(path);
    if kind == FileKind::Asset {
        if prev.is_some() && !force {
            return Ok(None);
        }
        let out = vite::asset_module(config, path);
        return Ok(Some(FileNode { stamp, content_hash: 0, kind, meta: Meta::of(&out), out: Some(Arc::new(out)), targets: Vec::new(), resolved: false, linked: None, node: None }));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let content_hash = xxhash_rust::xxh3::xxh3_64(&bytes);
    if let Some(p) = prev
        && p.content_hash == content_hash
        && !force
    {
        return Ok(None);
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
    Ok(Some(FileNode { stamp, content_hash, kind, meta: Meta::of(&out), out: Some(Arc::new(out)), targets: Vec::new(), resolved: false, linked: None, node: None }))
}

pub(crate) fn script_module(config: &Config, path: &Path, source: &str, package: bool) -> Result<ModuleOut, String> {
    let globbed;
    let source = if !package && source.contains("import.meta.glob") {
        globbed = vite::rewrite_globs(config, path, source)?;
        globbed.as_str()
    } else {
        source
    };
    let path_expr = |p: &Path| vite::app_path_expr(config, p);
    let url_expr = |p: &Path| vite::app_url_expr(config, p);
    transform::transform_module(&transform::TransformInput {
        path,
        source,
        package,
        mode: config.mode,
        env_expr: &config.env_expr,
        app_path_expr: &path_expr,
        app_url_expr: &url_expr,
        target: config.target.as_deref(),
        source_map: config.source_maps && !package,
    })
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

fn link_app(out: &ModuleOut, targets: &[Target]) -> String {
    let ids: Vec<String> = out
        .specs
        .iter()
        .zip(targets)
        .map(|(spec, target)| match tag_of(spec.kind, target) {
            Some((tag, id)) => serde_json::to_string(&format!("\u{0}{tag}:{id}")).unwrap().replace("\\u0000", "\\x00"),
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

