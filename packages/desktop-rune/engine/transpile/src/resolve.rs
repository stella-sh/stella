use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use oxc_resolver::{FileMetadata, FileSystem, FileSystemOs, ResolveError, ResolveOptions, ResolverGeneric};

type OxcResolver = ResolverGeneric<ProbedFs>;

/// The resolver's file system, keeping every path a resolution looked at (manifests read, links followed, candidates
/// that were missing): what a resolution depended on, besides the file it chose.
pub struct ProbedFs {
    os: FileSystemOs,
    seen: Arc<Mutex<HashSet<PathBuf>>>,
}

impl ProbedFs {
    fn note(&self, path: &Path) {
        let mut seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        if !seen.contains(path) {
            seen.insert(path.to_path_buf());
        }
    }
}

impl FileSystem for ProbedFs {
    fn new(yarn_pnp: bool) -> Self {
        Self { os: <FileSystemOs as FileSystem>::new(yarn_pnp), seen: Arc::default() }
    }
    fn read(&self, path: &Path) -> std::io::Result<Vec<u8>> {
        self.note(path);
        self.os.read(path)
    }
    fn read_to_string(&self, path: &Path) -> std::io::Result<String> {
        self.note(path);
        self.os.read_to_string(path)
    }
    fn metadata(&self, path: &Path) -> std::io::Result<FileMetadata> {
        self.note(path);
        self.os.metadata(path)
    }
    fn symlink_metadata(&self, path: &Path) -> std::io::Result<FileMetadata> {
        self.note(path);
        self.os.symlink_metadata(path)
    }
    fn read_link(&self, path: &Path) -> Result<PathBuf, ResolveError> {
        self.note(path);
        self.os.read_link(path)
    }
    fn canonicalize(&self, path: &Path) -> std::io::Result<PathBuf> {
        self.note(path);
        self.os.canonicalize(path)
    }
}

use crate::{Config, SpecKind};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    App(String),
    Package(String),
    External(String),
    Unresolved(String),
}

pub struct Resolver {
    probed: Arc<Mutex<HashSet<PathBuf>>>,
    esm: OxcResolver,
    cjs: OxcResolver,
    ui_src: PathBuf,
    external: Vec<String>,
    host_files: std::collections::BTreeMap<String, String>,
    read_roots: Vec<PathBuf>,
    native_modules: bool,
}

/// `@noble/*` entry points an engine VM provides from its natives, with what it serves of them (packages/hermes-host/src/lib/noble.ts
/// `nobleModules`). Stella's own imports of them stay external there, so the JS implementations and their tables are never
/// evaluated; an import that may read anything else bundles the real module instead. An importer's uses
/// (`transform.rs` records them) are each an imported name, a member chain read from it (`ed25519.sign`, served when it is
/// listed or lies under a listed chain) or the import used as a value (`sha256.*`), whose members can't be seen.
const NATIVE_MODULES: &[(&str, &[&str])] = &[
    (
        "@noble/hashes/utils",
        &[
            "isBytes", "isBytes.*", "abytes", "abytes.*", "randomBytes", "randomBytes.*", "bytesToHex", "bytesToHex.*", "hexToBytes", "hexToBytes.*",
            "utf8ToBytes", "utf8ToBytes.*", "bytesToUtf8", "bytesToUtf8.*", "concatBytes", "concatBytes.*",
        ],
    ),
    (
        "@noble/hashes/sha2",
        &[
            "sha256", "sha256.*", "sha256.create", "sha256.outputLen", "sha256.blockLen", "sha384", "sha384.*", "sha384.create", "sha384.outputLen", "sha384.blockLen",
            "sha512", "sha512.*", "sha512.create", "sha512.outputLen", "sha512.blockLen",
        ],
    ),
    ("@noble/hashes/hkdf", &["hkdf", "hkdf.*", "extract", "extract.*", "expand", "expand.*"]),
    ("@noble/ciphers/aes", &["gcm", "gcm.*", "gcm.blockSize", "gcm.nonceLength", "gcm.tagLength", "gcm.varSizeNonce", "gcm.withAAD"]),
    (
        "@noble/curves/ed25519",
        &[
            "ed25519", "ed25519.lengths", "ed25519.getPublicKey", "ed25519.sign", "ed25519.verify", "ed25519.keygen", "ed25519.utils.randomSecretKey",
            "x25519", "x25519.lengths", "x25519.GuBytes", "x25519.getPublicKey", "x25519.getSharedSecret", "x25519.scalarMult", "x25519.scalarMultBase",
            "x25519.keygen", "x25519.utils.randomSecretKey",
        ],
    ),
    ("@noble/curves/nist", &["p256", "p256.lengths", "p256.getPublicKey", "p256.sign", "p256.verify", "p256.keygen", "p256.utils.randomSecretKey"]),
    (
        "@noble/post-quantum/ml-dsa",
        &[
            "ml_dsa44", "ml_dsa44.*", "ml_dsa44.info", "ml_dsa44.securityLevel", "ml_dsa44.lengths", "ml_dsa44.keygen", "ml_dsa44.sign", "ml_dsa44.verify",
            "ml_dsa65", "ml_dsa65.*", "ml_dsa65.info", "ml_dsa65.securityLevel", "ml_dsa65.lengths", "ml_dsa65.keygen", "ml_dsa65.sign", "ml_dsa65.verify",
        ],
    ),
    (
        "@noble/post-quantum/hybrid",
        &["ml_kem768_x25519", "ml_kem768_x25519.info", "ml_kem768_x25519.lengths", "ml_kem768_x25519.keygen", "ml_kem768_x25519.getPublicKey", "ml_kem768_x25519.encapsulate", "ml_kem768_x25519.decapsulate"],
    ),
];

fn serves(served: &[&str], used: &str) -> bool {
    served.iter().any(|s| *s == used || (s.contains('.') && !s.ends_with(".*") && used.strip_prefix(s).is_some_and(|rest| rest.starts_with('.'))))
}

fn is_native_module(spec: &str, importer: &Path, names: Option<&[String]>) -> bool {
    let spec = spec.strip_suffix(".js").unwrap_or(spec);
    let Some((_, served)) = NATIVE_MODULES.iter().find(|(s, _)| *s == spec) else { return false };
    names.is_some_and(|names| names.iter().all(|n| serves(served, n))) && !importer.components().any(|c| c.as_os_str() == "node_modules")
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
        let probed: Arc<Mutex<HashSet<PathBuf>>> = Arc::default();
        let fs = || ProbedFs { os: <FileSystemOs as FileSystem>::new(false), seen: probed.clone() };
        Self {
            esm: OxcResolver::new_with_file_system(fs(), options(&["bun", "node", "import", "default"])),
            cjs: OxcResolver::new_with_file_system(fs(), options(&["bun", "node", "require", "default"])),
            probed,
            ui_src: config.ui_src.clone(),
            external: config.external.clone(),
            host_files: config.host_files.clone(),
            read_roots: config.read_roots.clone(),
            native_modules: config.target.as_deref().is_some_and(crate::embedded_vm),
        }
    }

    /// Every path a resolution so far looked at.
    pub fn probed(&self) -> Vec<PathBuf> {
        self.probed.lock().unwrap_or_else(|e| e.into_inner()).iter().cloned().collect()
    }

    pub fn clear_cache(&self) {
        self.esm.clear_cache();
        self.cjs.clear_cache();
    }

    pub fn is_external(&self, spec: &str) -> bool {
        is_external_spec(&self.external, spec)
    }

    pub fn resolve(&self, spec: &str, importer: &Path, kind: SpecKind, names: Option<&[String]>) -> Result<Target, String> {
        if self.is_external(spec) || (self.native_modules && is_native_module(spec, importer, names)) {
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
    static ESM: std::sync::LazyLock<oxc_resolver::Resolver> = std::sync::LazyLock::new(|| oxc_resolver::Resolver::new(options(&["bun", "node", "import", "default"])));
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