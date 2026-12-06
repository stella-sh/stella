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

/// The JS host's bytecode cache (`js_host.rs` `cache_dir`), asked only which units it already holds.
fn units(root: &Path) -> &'static BytecodeCache {
    static C: OnceLock<BytecodeCache> = OnceLock::new();
    C.get_or_init(|| BytecodeCache::new(root.join(".cache/js-bytecode"), stella_jsvm::engine_rev(), false))
}

fn build(root: &Path, name: &str, config: &Config, request: &ModulesRequest) -> Result<String, JsError> {
    let started = crate::metrics::epoch_ms();
    let shared = pipeline(name);
    let mut p = shared.lock().unwrap_or_else(|e| e.into_inner());
    let cache = units(root);
    let mut out = p.build_with(config, request, &|key| cache.contains(Some(key), &[])).map_err(|e| JsError::new(e.0))?;
    let built = crate::metrics::epoch_ms();
    let compiled = out.code.len();
    if request.omit_cached {
        compile_misses(cache, &mut out);
    }
    let json = serde_json::to_string(&out).map_err(|e| JsError::new(e.to_string()));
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
        .sync("kernel", move |_, _| build(&root, "kernel", &kernel_config(&root), &ModulesRequest { omit_cached: stella_jsvm::Engine::default().uses_bytecode(), ..Default::default() }).map(Value::String))
        .sync("target", |_, _| Ok(Value::String(target().unwrap_or("esnext").into())))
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
    }
}

/// The script that boots the kernel: the linker (`packages/hermes-host/boot/linker.js`), then the kernel graph.
pub fn kernel_boot(rune_root: &Path) -> String {
    let linker = rune_root.join("../hermes-host/boot/linker.js");
    let linker = std::fs::read_to_string(&linker).unwrap_or_else(|e| format!("throw new Error({:?});", format!("{}: {e}", linker.display())));
    format!("{linker}\n__stellaLinker.bootKernel(__stellaNative.transpile.kernel());\n")
}
