//! The engine's oxc module pipeline (`stella-transpile`) for the JS host: `__stellaNative.transpile` builds module
//! graphs off the JS thread, and the kernel graph is built here before any JavaScript runs.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use stella_jsvm::{JsError, Module, Value};
use stella_transpile::{Config, Mode, ModulesRequest, Pipeline};

type Shared = Arc<Mutex<Pipeline>>;

fn pipelines() -> &'static Mutex<HashMap<String, Shared>> {
    static P: OnceLock<Mutex<HashMap<String, Shared>>> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pipeline(name: &str) -> Shared {
    pipelines().lock().unwrap_or_else(|e| e.into_inner()).entry(name.to_string()).or_insert_with(|| Arc::new(Mutex::new(Pipeline::new()))).clone()
}

fn build(name: &str, config: &Config, request: &ModulesRequest) -> Result<String, JsError> {
    let shared = pipeline(name);
    let mut p = shared.lock().unwrap_or_else(|e| e.into_inner());
    let out = p.build(config, request).map_err(|e| JsError::new(e.0))?;
    serde_json::to_string(&out).map_err(|e| JsError::new(e.to_string()))
}

pub fn transpile_module(root: PathBuf) -> Module {
    Module::new("transpile")
        .task("buildAsync", |_, a| {
            let name = a.string(0)?;
            let config: Config = serde_json::from_str(&a.string(1)?).map_err(|e| JsError::type_error(format!("bad pipeline config: {e}")))?;
            let request: ModulesRequest = serde_json::from_str(&a.string(2)?).map_err(|e| JsError::type_error(format!("bad modules request: {e}")))?;
            Ok(Box::new(move || build(&name, &config, &request).map(Value::String)))
        })
        .sync("dispose", |_, a| {
            pipelines().lock().unwrap_or_else(|e| e.into_inner()).remove(&a.string(0)?);
            Ok(Value::Undefined)
        })
        .sync("kernel", move |_, _| build("kernel", &kernel_config(&root), &ModulesRequest::default()).map(Value::String))
        .sync("target", |_, _| Ok(Value::String(target().unwrap_or("esnext").into())))
}

/// The language level units are lowered to for the VM behind `STELLA_JS_HOST`: Hermes needs async lowered (T2c), JSC runs esnext.
fn target() -> Option<&'static str> {
    match std::env::var("STELLA_JS_HOST").as_deref() {
        Ok("jsc") => None,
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
    }
}

/// The script that boots the kernel: the linker (`packages/hermes-host/boot/linker.js`), then the kernel graph.
pub fn kernel_boot(rune_root: &Path) -> String {
    let linker = rune_root.join("../hermes-host/boot/linker.js");
    let linker = std::fs::read_to_string(&linker).unwrap_or_else(|e| format!("throw new Error({:?});", format!("{}: {e}", linker.display())));
    format!("{linker}\n__stellaLinker.bootKernel(__stellaNative.transpile.kernel());\n")
}