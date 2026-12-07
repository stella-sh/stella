//! The engine's oxc module pipeline (`stella-transpile`) for the JS host: `__stellaNative.transpile` builds module
//! graphs off the JS thread, and the kernel graph is built here before any JavaScript runs.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use stella_jsvm::{BytecodeCache, JsError, Module, Unit, Value};
use stella_transpile::{Config, Mode, ModulesBuild, ModulesRequest, Pipeline};

type Shared = Arc<Mutex<Pipeline>>;

fn pipelines() -> &'static Mutex<HashMap<String, Shared>> {
    static P: OnceLock<Mutex<HashMap<String, Shared>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pipeline(name: &str) -> Shared {
    pipelines()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(name.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(Pipeline::new())))
        .clone()
}

/// Drops every pipeline's module graph (a hibernated host keeps none); the next generation's boot builds answer from graph snapshots.
pub fn drop_pipelines() {
    let dropped = std::mem::take(&mut *pipelines().lock().unwrap_or_else(|e| e.into_inner()));
    drop(dropped);
    stella_transpile::release_freed_memory();
}

/// The JS host's unit cache (`js_host.rs` `cache_dir`): Hermes bytecode, or the units' source for JSC.
/// `STELLA_JS_UNIT_ROOT`: an update stager warming a staged tree writes its units into the live checkout's cache, where
/// the relaunch finds them (unit keys don't depend on the tree's location).
pub fn unit_cache_dir(root: &Path) -> PathBuf {
    let root = std::env::var_os("STELLA_JS_UNIT_ROOT").map_or_else(|| root.to_path_buf(), PathBuf::from);
    root.join(if stella_jsvm::Engine::default().uses_bytecode() { ".cache/js-bytecode" } else { ".cache/js-source" })
}

static OPTIMIZED_UNITS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn units(root: &Path) -> &'static BytecodeCache {
    static C: OnceLock<BytecodeCache> = OnceLock::new();
    let optimize = OPTIMIZED_UNITS.load(std::sync::atomic::Ordering::Relaxed);
    C.get_or_init(|| BytecodeCache::for_engine(stella_jsvm::Engine::default(), unit_cache_dir(root), optimize))
}

fn build(root: &Path, name: &str, config: &Config, request: &ModulesRequest) -> Result<String, JsError> {
    build_as(root, name, config, request, false)
}

/// `strict`: the offline prewarm. It never answers from a snapshot, fails when a unit doesn't compile or a snapshot
/// can't be kept, and doesn't record the config it was given.
fn build_as(root: &Path, name: &str, config: &Config, request: &ModulesRequest, strict: bool) -> Result<String, JsError> {
    let started = crate::metrics::epoch_ms();
    let started_ns = crate::graph_snapshot::now_ns();
    let shared = pipeline(name);
    let mut p = shared.lock().unwrap_or_else(|e| e.into_inner());
    let cache = units(root);
    let graphs = crate::graph_snapshot::dir(root);
    sweep_graphs_later(&graphs);
    let boot = crate::graph_snapshot::answers(request) && p.is_fresh();
    if boot && !strict && let Some((reply, units)) = crate::graph_snapshot::load(&graphs, config, cache) {
        cache.pin(&units);
        promised().lock().unwrap_or_else(|e| e.into_inner()).insert(name.to_string(), (config.clone(), units));
        crate::graph_snapshot::remember_config(&graphs, name, config);
        if crate::boot_probe::enabled() {
            let end = crate::metrics::epoch_ms();
            crate::boot_probe::mark_at("build", end, serde_json::json!({ "name": name, "ms": end - started, "snapshot": true, "bytes": reply.len() }));
        }
        return Ok(reply);
    }
    let named: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let mut out = p
        .build_with(config, request, &|key| {
            if boot {
                named.lock().unwrap_or_else(|e| e.into_inner()).push(key.to_string());
            }
            cache.contains(Some(key), &[])
        })
        .map_err(|e| JsError::new(e.0))?;
    let built = crate::metrics::epoch_ms();
    let compiled = out.code.len();
    if request.omit_cached {
        let compiled = compile_misses(cache, &mut out);
        if strict {
            compiled?;
        }
    }
    let json = serde_json::to_string(&out).map_err(|e| JsError::new(e.to_string()));
    if boot && let Ok(reply) = &json && out.code.is_empty() && out.helpers.code.is_none() && out.deps.code.is_none() && out.deps.chunks.as_ref().is_none_or(|c| c.is_empty()) {
        let mut units = named.into_inner().unwrap_or_else(|e| e.into_inner());
        units.sort();
        units.dedup();
        if strict {
            cache.flush().map_err(|e| JsError::new(format!("units not kept: {e}")))?;
            if !warms_another_tree() {
                crate::graph_snapshot::store(&graphs, config, units, p.snapshot_inputs(), started_ns, reply).map_err(|why| JsError::new(format!("snapshot not kept: {why}")))?;
            }
        } else {
            let (graphs, config, inputs, reply) = (graphs.clone(), config.clone(), p.snapshot_inputs(), reply.clone());
            cache.when_durable(units.clone(), move |durable| {
                if durable {
                    let _ = crate::graph_snapshot::store(&graphs, &config, units, inputs, started_ns, &reply);
                }
            });
        }
    } else if strict && json.is_ok() {
        return Err(JsError::new("units left uncompiled"));
    }
    if boot && !strict && json.is_ok() {
        crate::graph_snapshot::remember_config(&graphs, name, config);
    }
    if crate::boot_probe::enabled() {
        let end = crate::metrics::epoch_ms();
        crate::boot_probe::mark_at("build", end, serde_json::json!({ "name": name, "ms": end - started, "pipelineMs": built - started, "compileMs": end - built, "uncached": compiled, "timings": out.timings }));
    }
    drop(out);
    drop(p);
    stella_transpile::release_freed_memory();
    json
}

/// Compiles every unit a build still carries code for into the bytecode cache (all cores), then drops that code, so
/// the VM loads each unit by key. A unit that doesn't compile keeps its code, so loading it reports the error.
fn compile_misses(cache: &BytecodeCache, out: &mut ModulesBuild) -> Result<(), JsError> {
    let packages = Path::new(&out.entry).parent().unwrap_or(Path::new("")).join("ui-packages.js");
    let root = out.root.clone();
    let url = |path: &str| path.strip_prefix(root.as_str()).unwrap_or(path).to_string();
    let mut units: Vec<Unit> = Vec::new();
    for (file, code) in &out.code {
        if let Some(node) = out.graph.get(file) {
            units.push((Some(node.hash.clone()), url(file), code.as_bytes().to_vec()));
        }
    }
    if let Some(code) = &out.helpers.code {
        units.push((Some(out.helpers.key()), url(&packages.with_file_name("helpers.js").to_string_lossy()), code.as_bytes().to_vec()));
    }
    if let Some(code) = &out.deps.code {
        units.push((Some(format!("deps~{}", out.deps.hash)), url(&packages.to_string_lossy()), code.as_bytes().to_vec()));
    }
    for (name, code) in out.deps.chunks.iter().flatten() {
        units.push((Some(format!("deps~{}:{name}", out.deps.hash)), url(&packages.join(name).to_string_lossy()), code.as_bytes().to_vec()));
    }
    if units.is_empty() {
        return Ok(());
    }
    let warmed = cache.warm(units);
    let all = warmed.is_ok();
    let done = |key: &str| all || cache.contains(Some(key), &[]);
    let graph = &out.graph;
    out.code.retain(|file, _| graph.get(file).is_none_or(|node| !done(&node.hash)));
    if done(&out.helpers.key()) {
        out.helpers.code = None;
    }
    let hash = out.deps.hash.clone();
    if done(&format!("deps~{hash}")) {
        out.deps.code = None;
    }
    if let Some(chunks) = out.deps.chunks.as_mut() {
        chunks.retain(|name, _| !done(&format!("deps~{hash}:{name}")));
    }
    warmed.map(drop)
}

pub fn transpile_module(root: PathBuf) -> Module {
    Module::new("transpile")
        .task("buildAsync", {
            let root = root.clone();
            move |_, a| {
                let name = a.string(0)?;
                let config: Config = serde_json::from_str(&a.string(1)?).map_err(|e| JsError::type_error(format!("bad pipeline config: {e}")))?;
                let request: ModulesRequest = serde_json::from_str(&a.string(2)?).map_err(|e| JsError::type_error(format!("bad modules request: {e}")))?;
                let root = root.clone();
                Ok(Box::new(move || build(&root, &name, &config, &request).map(Value::String)))
            }
        })
        .sync("build", {
            let root = root.clone();
            move |_, a| {
                let config: Config = serde_json::from_str(&a.string(1)?).map_err(|e| JsError::type_error(format!("bad pipeline config: {e}")))?;
                let request: ModulesRequest = serde_json::from_str(&a.string(2)?).map_err(|e| JsError::type_error(format!("bad modules request: {e}")))?;
                build(&root, &a.string(0)?, &config, &request).map(Value::String)
            }
        })
        .sync("quarantine", {
            let root = root.clone();
            move |_, a| Ok(Value::Bool(quarantine(&root, &a.string(0)?)))
        })
        .sync("dispose", |_, a| {
            pipelines().lock().unwrap_or_else(|e| e.into_inner()).remove(&a.string(0)?);
            Ok(Value::Undefined)
        })
        .sync("kernel", move |_, _| build(&root, "kernel", &kernel_config(&root), &ModulesRequest { omit_cached: true, ..Default::default() }).map(Value::String))
        .sync("target", |_, _| Ok(Value::String(target().unwrap_or("esnext").into())))
        .sync("resolve", |_, a| {
            stella_transpile::resolve_from(&a.string(0)?, Path::new(&a.string(1)?))
                .map(|p| Value::String(p.to_string_lossy().into_owned()))
                .map_err(|e| JsError::named("Error", e).with("code", "MODULE_NOT_FOUND"))
        })
}

/// `stella-engine --warm-units <rune root>`: builds every graph the last boot built (or the release's list)
/// into the unit cache of `STELLA_JS_HOST`'s VM (Hermes at -O) on all cores and keeps their snapshots, so the next launch loads every
/// unit by key without transforming anything. Run it after new app source is in place, before the app starts on it.
/// A staged tree's warm (`STELLA_JS_UNIT_ROOT`) leaves units for the live checkout; a graph snapshot of the staged tree's own
/// paths would never match a boot, so none is kept.
fn warms_another_tree() -> bool {
    std::env::var_os("STELLA_JS_UNIT_ROOT").is_some()
}

pub fn warm_units(rune_root: &Path) -> i32 {
    let started = std::time::Instant::now();
    OPTIMIZED_UNITS.store(true, std::sync::atomic::Ordering::Relaxed);
    let rune_root = rune_root.canonicalize().unwrap_or_else(|_| rune_root.to_path_buf());
    let repo = rune_root.join("../..").canonicalize().unwrap_or_else(|_| rune_root.join("../.."));
    let graphs = rune_root.join(".cache/js-graphs");
    if crate::graph_snapshot::dir(&rune_root) != graphs || units(&rune_root).root() != unit_cache_dir(&rune_root) {
        eprintln!("[warm-units] {} or its unit cache is not this user's alone; nothing warmed", graphs.display());
        return 1;
    }
    let wanted = target().unwrap_or("esnext");
    let (configs, unusable) = crate::graph_snapshot::remembered_configs(&graphs, &rune_root, &repo, wanted);
    for why in &unusable {
        eprintln!("[warm-units] recorded boot config not warmed: {why}");
    }
    if configs.is_empty() {
        eprintln!("[warm-units] no {wanted} graph configs under {} or in the release's engine/boot-graphs.json", graphs.display());
        return 2;
    }
    let mut failed = unusable.len();
    for (kind, config) in configs {
        if !config.entry.is_file() {
            eprintln!("[warm-units] {kind}: {} is no longer in this tree; not warmed", config.entry.display());
            continue;
        }
        let t = std::time::Instant::now();
        let warm = || build_as(&rune_root, &kind, &config, &ModulesRequest { omit_cached: true, ..Default::default() }, true).and_then(|reply| outside_tree(&reply, &repo).map(|units| (reply.len(), units)));
        let warmed = warm().or_else(|first| {
            eprintln!("[warm-units] {kind}: {}; retrying once the inputs have settled", first.message);
            pipelines().lock().unwrap_or_else(|e| e.into_inner()).remove(&kind);
            std::thread::sleep(std::time::Duration::from_nanos((stella_transpile::RACY_NS + 100_000_000) as u64));
            warm()
        });
        match warmed {
            Ok((bytes, units)) => eprintln!("[warm-units] {kind}: {units} units, {} KB graph in {:.0} ms", bytes / 1024, t.elapsed().as_secs_f64() * 1000.0),
            Err(e) => {
                failed += 1;
                eprintln!("[warm-units] {kind}: {}", e.message);
            }
        }
    }
    if failed == 0
        && let Err(e) = units(&rune_root).mark_warm()
    {
        eprintln!("[warm-units] could not mark the prewarm: {e}");
        failed += 1;
    }
    eprintln!("[warm-units] done in {:.0} ms", started.elapsed().as_secs_f64() * 1000.0);
    i32::from(failed > 0)
}

/// `stella-engine --graph-status <rune root>`: for each recorded boot graph of `STELLA_JS_HOST`'s VM, whether the next
/// launch would load it from its snapshot, or why not.
pub fn graph_status(rune_root: &Path) -> i32 {
    let rune_root = rune_root.canonicalize().unwrap_or_else(|_| rune_root.to_path_buf());
    let repo = rune_root.join("../..").canonicalize().unwrap_or_else(|_| rune_root.join("../.."));
    let graphs = crate::graph_snapshot::dir(&rune_root);
    let cache = units(&rune_root);
    let (configs, unusable) = crate::graph_snapshot::remembered_configs(&graphs, &rune_root, &repo, target().unwrap_or("esnext"));
    for why in &unusable {
        println!("unusable record: {why}");
    }
    let mut misses = unusable.len();
    for (kind, config) in configs {
        if !config.entry.is_file() {
            println!("{kind}: {} is no longer in this tree", config.entry.display());
            continue;
        }
        let t = std::time::Instant::now();
        match stella_jsvm::outside_generation(|| crate::graph_snapshot::check(&graphs, &config, cache)) {
            Ok(_) => println!("{kind}: hit ({:.1} ms)", t.elapsed().as_secs_f64() * 1000.0),
            Err(why) => {
                misses += 1;
                println!("{kind}: miss: {why}");
            }
        }
    }
    i32::from(misses > 0)
}

/// How many units a warmed graph has; an error when it has none, or read app source outside `repo` (the tree the
/// prewarm was pointed at) rather than an installed package.
fn outside_tree(reply: &str, repo: &Path) -> Result<usize, JsError> {
    let v: serde_json::Value = serde_json::from_str(reply).map_err(|e| JsError::new(e.to_string()))?;
    let units = v.get("graph").and_then(serde_json::Value::as_object).map_or(0, |g| g.len());
    if units == 0 {
        return Err(JsError::new("the graph has no units"));
    }
    let stray = v.get("inputs").and_then(serde_json::Value::as_array).into_iter().flatten().filter_map(serde_json::Value::as_str).find(|p| !Path::new(p).starts_with(repo) && !p.contains("node_modules"));
    match stray {
        Some(p) => Err(JsError::new(format!("read {p}, outside {}", repo.display()))),
        None => Ok(units),
    }
}
/// Units' code made again for one idle -O pass (`stella_jsvm::UnitSource`): by whichever pipeline built them, or for a
/// unit a snapshot promised, whose pipeline never built anything, by building that graph again from source once in the
/// pass. What the pass rebuilt goes when it ends.
#[derive(Default)]
pub struct UnitSources {
    rebuilt: HashMap<String, Option<Pipeline>>,
}

impl UnitSources {
    pub fn get(&mut self, key: &str) -> Option<String> {
        if let Some(code) = stella_transpile::helpers_source(key) {
            return Some(code);
        }
        let all: Vec<Shared> = pipelines().lock().unwrap_or_else(|e| e.into_inner()).values().cloned().collect();
        if let Some(code) = all.iter().find_map(|p| p.try_lock().ok().and_then(|p| p.unit_source(key))) {
            return Some(code);
        }
        let promiser = promised().lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(_, (_, units))| units.iter().any(|u| u == key)).map(|(name, (config, _))| (name.clone(), config.clone()));
        let (name, config) = promiser?;
        self.rebuilt.entry(name.clone()).or_insert_with(|| rebuild(&name, &config)).as_ref()?.unit_source(key)
    }
}

/// A graph this process answered from a snapshot: its config and the unit keys the reply promised.
type Promise = (Config, Vec<String>);

/// The graphs this process answered from a snapshot, by pipeline name.
fn promised() -> &'static Mutex<HashMap<String, Promise>> {
    static P: OnceLock<Mutex<HashMap<String, Promise>>> = OnceLock::new();
    P.get_or_init(Default::default)
}

/// A pipeline that built `name`'s graph from source, so it can make any of its units again.
fn rebuild(name: &str, config: &Config) -> Option<Pipeline> {
    let mut p = Pipeline::new();
    match p.build_with(config, &ModulesRequest { omit_cached: true, ..Default::default() }, &|_| true) {
        Ok(_) => Some(p),
        Err(e) => {
            eprintln!("[js-modules] could not rebuild {name} from source: {}", e.0);
            None
        }
    }
}

/// Forgets the snapshot pipeline `name` was last answered from (its reply failed to load), so the next build of
/// `name` builds from source. True when there was one.
fn quarantine(root: &Path, name: &str) -> bool {
    let Some((config, _)) = promised().lock().unwrap_or_else(|e| e.into_inner()).remove(name) else { return false };
    crate::graph_snapshot::quarantine(&crate::graph_snapshot::dir(root), &config);
    pipelines().lock().unwrap_or_else(|e| e.into_inner()).remove(name);
    true
}

/// Sweeps the graph snapshot directory once per process, a minute after the first boot build.
fn sweep_graphs_later(graphs: &Path) {
    static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if STARTED.swap(true, std::sync::atomic::Ordering::Relaxed) {
        return;
    }
    let graphs = graphs.to_path_buf();
    let _ = std::thread::Builder::new().name("js-graph-sweep".into()).spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(60));
        crate::graph_snapshot::sweep(&graphs);
    });
}

/// The `stella-transpile` target for the VM behind `STELLA_JS_HOST` (INTERFACES.md "T2c module format").
fn target() -> Option<&'static str> {
    match std::env::var("STELLA_JS_HOST").as_deref() {
        Ok("jsc") => Some("jsc"),
        _ => Some("hermes"),
    }
}

fn build_mode() -> Mode {
    match std::env::var("STELLA_RUNE_UI_MODE").as_deref() {
        Ok("production") => Mode::Production,
        Ok("development") => Mode::Development,
        _ if std::env::var("STELLA_LAUNCHER").is_ok_and(|v| v == "1") => Mode::Production,
        _ => Mode::Development,
    }
}

/// The host kernel (`host/hermes-main.ts` and everything it imports), as the T2c module format.
fn kernel_config(rune_root: &Path) -> Config {
    let repo = rune_root.join("../..");
    let repo = repo.canonicalize().unwrap_or(repo);
    let rune_root = rune_root.canonicalize().unwrap_or_else(|_| rune_root.to_path_buf());
    Config {
        root: repo,
        entry: rune_root.join("host/hermes-main.ts"),
        ui_src: rune_root.join("ui"),
        external: Vec::new(),
        host_files: Default::default(),
        mode: build_mode(),
        env_expr: "(globalThis.__stellaViteEnv ?? {})".into(),
        lazy_prose: Default::default(),
        target: target().map(Into::into),
        source_maps: false,
        factory_params: Vec::new(),
        read_roots: Vec::new(),
    }
}

/// The script that boots the kernel: the linker (`packages/hermes-host/boot/linker.js`), then the kernel graph.
pub fn kernel_boot(rune_root: &Path) -> String {
    let linker = rune_root.join("../hermes-host/boot/linker.js");
    let linker = std::fs::read_to_string(&linker).unwrap_or_else(|e| format!("throw new Error({:?});", format!("{}: {e}", linker.display())));
    format!("{linker}\n__stellaLinker.bootKernel(__stellaNative.transpile.kernel());\n")
}
