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

/// The JS host's unit cache (`js_host.rs` `cache_dir`): Hermes bytecode, or the units' source for JSC.
pub fn unit_cache_dir(root: &Path) -> PathBuf {
    root.join(if stella_jsvm::Engine::default().uses_bytecode() { ".cache/js-bytecode" } else { ".cache/js-source" })
}

static OPTIMIZED_UNITS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn units(root: &Path) -> &'static BytecodeCache {
    static C: OnceLock<BytecodeCache> = OnceLock::new();
    let optimize = OPTIMIZED_UNITS.load(std::sync::atomic::Ordering::Relaxed);
    C.get_or_init(|| BytecodeCache::for_engine(stella_jsvm::Engine::default(), unit_cache_dir(root), optimize))
}

fn build(root: &Path, name: &str, config: &Config, request: &ModulesRequest) -> Result<String, JsError> {
    let started = crate::metrics::epoch_ms();
    let shared = pipeline(name);
    let mut p = shared.lock().unwrap_or_else(|e| e.into_inner());
    let cache = units(root);
    let graphs = root.join(".cache/js-graphs");
    let boot = crate::graph_snapshot::answers(request) && p.is_fresh();
    if boot && let Some(reply) = crate::graph_snapshot::load(&graphs, config, cache) {
        if crate::boot_probe::enabled() {
            let end = crate::metrics::epoch_ms();
            crate::boot_probe::mark_at("build", end, serde_json::json!({ "name": name, "ms": end - started, "snapshot": true, "bytes": reply.len() }));
        }
        return Ok(reply);
    }
    if boot {
        crate::graph_snapshot::remember_config(&graphs, name, config);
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
        compile_misses(cache, &mut out);
    }
    let json = serde_json::to_string(&out).map_err(|e| JsError::new(e.to_string()));
    if boot && let Ok(reply) = &json && out.code.is_empty() && out.helpers.code.is_none() && out.deps.code.is_none() && out.deps.chunks.as_ref().is_none_or(|c| c.is_empty()) {
        let mut units = named.into_inner().unwrap_or_else(|e| e.into_inner());
        units.sort();
        units.dedup();
        crate::graph_snapshot::store(&graphs, config, units, p.input_stamps(), reply);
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
fn compile_misses(cache: &BytecodeCache, out: &mut ModulesBuild) {
    let packages = Path::new(&out.entry).parent().unwrap_or(Path::new("")).join("ui-packages.js");
    let mut units: Vec<Unit> = Vec::new();
    for (file, code) in &out.code {
        if let Some(node) = out.graph.get(file) {
            units.push((Some(node.hash.clone()), file.clone(), code.as_bytes().to_vec()));
        }
    }
    if let Some(code) = &out.helpers.code {
        units.push((Some(out.helpers.key()), packages.with_file_name("helpers.js").to_string_lossy().into_owned(), code.as_bytes().to_vec()));
    }
    if let Some(code) = &out.deps.code {
        units.push((Some(format!("deps~{}", out.deps.hash)), packages.to_string_lossy().into_owned(), code.as_bytes().to_vec()));
    }
    for (name, code) in out.deps.chunks.iter().flatten() {
        units.push((Some(format!("deps~{}:{name}", out.deps.hash)), packages.join(name).to_string_lossy().into_owned(), code.as_bytes().to_vec()));
    }
    if units.is_empty() {
        return;
    }
    let all = cache.warm(units).is_ok();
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
pub fn warm_units(root: &Path) -> i32 {
    let started = std::time::Instant::now();
    OPTIMIZED_UNITS.store(true, std::sync::atomic::Ordering::Relaxed);
    let graphs = root.join(".cache/js-graphs");
    let configs = crate::graph_snapshot::remembered_configs(&graphs, root);
    if configs.is_empty() {
        eprintln!("[warm-units] no graph configs under {}", graphs.display());
        return 2;
    }
    let wanted = target();
    let configs: Vec<_> = configs.into_iter().filter(|(_, c)| c.target.as_deref() == wanted).collect();
    if configs.is_empty() {
        eprintln!("[warm-units] no {} graph configs under {}", wanted.unwrap_or("esnext"), graphs.display());
        return 2;
    }
    let mut failed = 0;
    for (key, config) in configs {
        let name = key.split('@').next().unwrap_or_default();
        let t = std::time::Instant::now();
        match build(root, name, &config, &ModulesRequest { omit_cached: true, ..Default::default() }) {
            Ok(reply) => eprintln!("[warm-units] {name}: {} KB graph in {:.0} ms", reply.len() / 1024, t.elapsed().as_secs_f64() * 1000.0),
            Err(e) => {
                failed += 1;
                eprintln!("[warm-units] {name}: {}", e.message);
            }
        }
    }
    eprintln!("[warm-units] done in {:.0} ms", started.elapsed().as_secs_f64() * 1000.0);
    i32::from(failed > 0)
}

/// A unit's code made again by whichever pipeline built it (for the idle -O recompile, `stella_jsvm::Config::unit_source`).
pub fn unit_source(key: &str) -> Option<String> {
    let all: Vec<Shared> = pipelines().lock().unwrap_or_else(|e| e.into_inner()).values().cloned().collect();
    all.iter().find_map(|p| p.lock().unwrap_or_else(|e| e.into_inner()).unit_source(key))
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
