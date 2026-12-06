use std::path::{Path, PathBuf};

use oxc_resolver::{ResolveOptions, Resolver as OxcResolver};

use crate::{Config, SpecKind};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    App(String),
    Package(String),
    External(String),
    Unresolved(String),
}

pub struct Resolver {
    esm: OxcResolver,
    cjs: OxcResolver,
    ui_src: PathBuf,
    external: Vec<String>,
    host_files: std::collections::BTreeMap<String, String>,
    read_roots: Vec<PathBuf>,
    native_modules: bool,
}

/// `@noble/*` entry points an engine VM provides from its natives (packages/hermes-host/src/lib/noble.ts); Stella's
/// own imports of them stay external there, so the JS implementations and their tables are never evaluated.
const NATIVE_MODULES: &[&str] = &[
    "@noble/hashes/utils",
    "@noble/hashes/sha2",
    "@noble/hashes/hkdf",
    "@noble/ciphers/aes",
    "@noble/curves/ed25519",
    "@noble/curves/nist",
    "@noble/post-quantum/ml-dsa",
    "@noble/post-quantum/hybrid",
];

fn is_native_module(spec: &str, importer: &Path) -> bool {
    NATIVE_MODULES.contains(&spec.strip_suffix(".js").unwrap_or(spec)) && !importer.components().any(|c| c.as_os_str() == "node_modules")
}

const NODE_BUILTINS: &[&str] = &[
    "assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain", "events", "fs",
    "fs/promises", "http", "http2", "https", "inspector", "module", "net", "os", "path", "path/posix", "path/win32", "perf_hooks", "process", "punycode", "querystring",
    "readline", "repl", "stream", "stream/promises", "stream/web", "string_decoder", "sys", "timers", "timers/promises", "tls", "trace_events", "tty", "url", "util",
    "util/types", "v8", "vm", "wasi", "worker_threads", "zlib",
];

const QUERIES: &[&str] = &["url", "raw", "inline", "worker", "worker&url"];

fn options(conditions: &[&str]) -> ResolveOptions {
    ResolveOptions {
        extensions: [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".mts", ".cts", ".json"].iter().map(|s| s.to_string()).collect(),
        extension_alias: vec![
            (".js".into(), vec![".js".into(), ".ts".into(), ".tsx".into()]),
            (".mjs".into(), vec![".mjs".into(), ".mts".into()]),
        ],
        condition_names: conditions.iter().map(|s| s.to_string()).collect(),
        main_fields: vec!["module".into(), "main".into()],
        symlinks: true,
        builtin_modules: false,
        ..ResolveOptions::default()
    }
}

impl Resolver {
    pub fn new(config: &Config) -> Self {
        Self {
            esm: OxcResolver::new(options(&["bun", "node", "import", "default"])),
            cjs: OxcResolver::new(options(&["bun", "node", "require", "default"])),
            ui_src: config.ui_src.clone(),
            external: config.external.clone(),
            host_files: config.host_files.clone(),
            read_roots: config.read_roots.clone(),
            native_modules: config.target.as_deref().is_some_and(crate::embedded_vm),
        }
    }

    pub fn clear_cache(&self) {
        self.esm.clear_cache();
        self.cjs.clear_cache();
    }

    pub fn is_external(&self, spec: &str) -> bool {
        is_external_spec(&self.external, spec)
    }

    pub fn resolve(&self, spec: &str, importer: &Path, kind: SpecKind) -> Result<Target, String> {
        if self.is_external(spec) || (self.native_modules && is_native_module(spec, importer)) {
            return Ok(Target::External(spec.to_string()));
        }
        let (bare, query) = match spec.split_once('?') {
            Some((b, q)) if QUERIES.contains(&q) => (b, Some(q)),
            _ => (spec, None),
        };
        let dir = importer.parent().unwrap_or(Path::new("/"));
        let (from, request): (PathBuf, String) = if let Some(rest) = bare.strip_prefix("@/") {
            (self.ui_src.clone(), format!("./{rest}"))
        } else {
            (dir.to_path_buf(), bare.to_string())
        };
        let resolver = if kind == SpecKind::Require { &self.cjs } else { &self.esm };
        let resolved = match resolver.resolve(&from, &request) {
            Ok(r) => r.into_path_buf(),
            Err(e) => {
                if query.is_some() && Path::new(bare).is_absolute() {
                    PathBuf::from(bare)
                } else {
                    return Err(format!("{}: Could not resolve \"{spec}\" ({e})", importer.display()));
                }
            }
        };
        if !crate::readable(&self.read_roots, &resolved) {
            return Err(format!("{}: \"{spec}\" resolves to {}, outside the folders this build may read", importer.display(), resolved.display()));
        }
        let id = crate::path_id(&resolved);
        let id = match query {
            Some(q) if q != "url" || !is_plain_asset(&resolved) => format!("{id}?{q}"),
            _ => id,
        };
        if let Some(spec) = self.host_files.get(&id) {
            return Ok(Target::External(spec.clone()));
        }
        if id.contains("/node_modules/") || id.contains("\\node_modules\\") {
            Ok(Target::Package(id))
        } else {
            Ok(Target::App(id))
        }
    }
}

/// `Bun.resolveSync(spec, from)`: resolved from the directory `from` (or a file's own directory) with Bun's import
/// conditions.
pub fn resolve_from(spec: &str, from: &Path) -> Result<PathBuf, String> {
    static ESM: std::sync::LazyLock<OxcResolver> = std::sync::LazyLock::new(|| OxcResolver::new(options(&["bun", "node", "import", "default"])));
    let dir = if from.is_file() { from.parent().unwrap_or(from) } else { from };
    ESM.resolve(dir, spec).map(|r| r.into_path_buf()).map_err(|e| format!("Cannot find module '{spec}' from '{}' ({e})", from.display()))
}

fn is_plain_asset(path: &Path) -> bool {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    !matches!(ext.as_str(), "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "json" | "css")
}
pub fn is_external_spec(external: &[String], spec: &str) -> bool {
    if spec.starts_with("node:") || spec.starts_with("bun:") || spec == "bun" || NODE_BUILTINS.contains(&spec) {
        return true;
    }
    external.iter().any(|e| spec == e || spec.strip_prefix(e.as_str()).is_some_and(|rest| rest.starts_with('/')) || e.strip_suffix("/*").is_some_and(|p| spec.starts_with(&format!("{p}/"))))
}