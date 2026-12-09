use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use oxc::allocator::Allocator;
use oxc::parser::Parser;
use oxc::span::SourceType;
use rolldown::{Bundler, BundlerOptions, InputItem, IsExternal, OutputFormat, Platform, ResolveOptions};
use rolldown_common::Output;

use crate::resolve::is_external_spec;
use crate::{Config, DepEntry, HelpersOut, hash36, transform};

pub const HELPERS: &[(&str, &str)] = &[
    ("__export", "var __export = (target, all) => {\n  Object.keys(all).forEach((name) => {\n    Object.defineProperty(target, name, { get: all[name], enumerable: true, configurable: true, set: (v) => { all[name] = () => v; } });\n  });\n};"),
    ("__toCommonJS", "var __toCommonJS = (from) => {\n  var entry = (__toCommonJS.cache ??= new WeakMap()).get(from);\n  if (entry) return entry;\n  entry = Object.defineProperty({}, \"__esModule\", { value: true });\n  if (from && typeof from === \"object\" || typeof from === \"function\")\n    Object.getOwnPropertyNames(from).forEach((key) => {\n      if (Object.prototype.hasOwnProperty.call(entry, key)) return;\n      var desc = Object.getOwnPropertyDescriptor(from, key);\n      Object.defineProperty(entry, key, { get: () => from[key], enumerable: !desc || desc.enumerable });\n    });\n  __toCommonJS.cache.set(from, entry);\n  return entry;\n};"),
    ("__toESM", "var __toESM = (mod, isNodeMode, target) => {\n  var canCache = mod != null && typeof mod === \"object\";\n  if (canCache) {\n    var cache = isNodeMode ? (__toESM.node ??= new WeakMap()) : (__toESM.esm ??= new WeakMap());\n    var cached = cache.get(mod);\n    if (cached) return cached;\n  }\n  target = mod != null ? Object.create(Object.getPrototypeOf(mod)) : {};\n  var to = isNodeMode || !mod || !mod.__esModule || !Object.prototype.hasOwnProperty.call(mod, \"default\") ? Object.defineProperty(target, \"default\", { value: mod, enumerable: true }) : target;\n  if (mod && typeof mod === \"object\" || typeof mod === \"function\")\n    Object.getOwnPropertyNames(mod).forEach((key) => {\n      if (!Object.prototype.hasOwnProperty.call(to, key)) Object.defineProperty(to, key, { get: () => mod[key], enumerable: true });\n    });\n  if (canCache) cache.set(mod, to);\n  return to;\n};"),
    ("__reExport", "var __reExport = (target, mod, secondTarget) => {\n  var keys = mod && typeof mod === \"object\" || typeof mod === \"function\" ? Object.getOwnPropertyNames(mod) : [];\n  var copy = (into) => keys.forEach((key) => {\n    if (key !== \"default\" && !Object.prototype.hasOwnProperty.call(into, key)) Object.defineProperty(into, key, { get: () => mod[key], enumerable: true });\n  });\n  copy(target);\n  if (secondTarget) copy(secondTarget);\n  return secondTarget;\n};"),
];
pub fn helpers_code() -> String {
    let body: Vec<&str> = HELPERS.iter().map(|(_, s)| *s).collect();
    let names: Vec<&str> = HELPERS.iter().map(|(n, _)| *n).collect();
    format!("(function() {{\n{}\nreturn {{ {} }};\n}})", body.join("\n"), names.join(", "))
}

pub fn helper_hashes() -> BTreeMap<String, String> {
    HELPERS.iter().map(|(n, s)| (n.to_string(), hash36(s.as_bytes()))).collect()
}

impl HelpersOut {
    /// The bytecode unit key of the helpers code: `helpers~` and the helper hashes in name order, joined by `.`.
    pub fn key(&self) -> String {
        format!("helpers~{}", self.hashes.values().cloned().collect::<Vec<_>>().join("."))
    }
}

pub fn helpers_out(known: Option<&std::collections::HashMap<String, String>>) -> HelpersOut {
    let hashes = helper_hashes();
    let same = known.is_some_and(|k| k.len() == hashes.len() && hashes.iter().all(|(n, h)| k.get(n) == Some(h)));
    HelpersOut { hashes, code: (!same).then(helpers_code) }
}

pub struct DepsState {
    /// The unit key root: a hash of the runtime's and every chunk's bytes, so different bytes never share a key.
    pub hash: String,
    /// A hash of what selects the bundle (entries, options, lockfile): when it moves, the bundle is made again.
    pub input_key: String,
    pub chunk_names: Vec<String>,
    /// The stamp of each bundled source file in `files` when it was bundled.
    pub stamps: Vec<Option<crate::Stamp>>,
    pub entries: BTreeMap<String, DepEntry>,
    /// What `build_deps` was given, to make the bundle again after it was dropped.
    pub inputs: BTreeMap<String, bool>,
    /// The bundle, kept only until the build that made it has replied.
    pub bundle: Option<DepsBundle>,
    pub files: Vec<String>,
    /// The `package.json` of every package a bundled file belongs to, with its stamp after bundling: they select
    /// the entries and conditions the bundler resolved through.
    pub manifests: Vec<(String, Option<crate::Stamp>)>,
}

pub struct DepsBundle {
    pub code: Arc<str>,
    pub chunks: BTreeMap<String, Arc<str>>,
}

fn is_esm(path: &Path) -> bool {
    let Ok(source) = std::fs::read_to_string(path) else { return false };
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(path).unwrap_or_default().with_module(true);
    let parsed = Parser::new(&allocator, &source, source_type).parse();
    parsed.module_record.has_module_syntax
}

/// The folder the root's real `node_modules` sits in (a draft's links to the installed tree's). Rolldown names modules
/// relative to its cwd in the chunks, so this keeps a draft's package chunks byte-identical to the installed tree's.
fn packages_home(root: &Path) -> PathBuf {
    std::fs::canonicalize(root.join("node_modules")).ok().and_then(|real| real.parent().map(Path::to_path_buf)).unwrap_or_else(|| root.to_path_buf())
}

fn bundle(config: &Config, inputs: Vec<InputItem>) -> Result<Vec<Arc<rolldown_common::OutputChunk>>, String> {
    let external = config.external.clone();
    let options = BundlerOptions {
        input: Some(inputs),
        cwd: Some(packages_home(&config.root)),
        platform: Some(Platform::Node),
        format: Some(OutputFormat::Cjs),
        external: Some(IsExternal::Fn(Some(Arc::new(move |spec: &str, _importer: Option<&str>, _resolved: bool| {
            let outside = is_external_spec(&external, spec);
            Box::pin(async move { Ok(outside) })
        })))),
        resolve: Some(ResolveOptions {
            condition_names: Some(vec!["bun".into()]),
            main_fields: Some(vec!["module".into(), "main".into()]),
            symlinks: Some(true),
            ..ResolveOptions::default()
        }),
        define: Some([("process.env.NODE_ENV".to_string(), format!("{:?}", config.mode.as_str()))].into_iter().collect()),
        entry_filenames: Some("[name].js".to_string().into()),
        chunk_filenames: Some("c-[hash].js".to_string().into()),
        comments: Some(rolldown::CommentsOptions { legal: false, annotation: false, jsdoc: false }),
        ..BundlerOptions::default()
    };
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
    let output = runtime.block_on(async move {
        let mut bundler = Bundler::new(options).map_err(|e| format!("{e:?}"))?;
        let out = bundler.generate().await.map_err(|e| format!("{e:?}"));
        let _ = bundler.close().await;
        out
    })?;
    Ok(output.assets.into_iter().filter_map(|a| match a { Output::Chunk(c) => Some(c), Output::Asset(_) => None }).collect())
}

impl DepsState {
    /// Whether a bundled source file changed since it was bundled (a patched or reinstalled package).
    pub fn inputs_changed(&self) -> bool {
        use rayon::prelude::*;
        self.files.par_iter().zip(self.stamps.par_iter()).any(|(f, s)| crate::stamp_of(Path::new(f)) != *s)
            || self.manifests.par_iter().any(|(m, s)| crate::stamp_of(Path::new(m)) != *s)
    }
}

/// The nearest `package.json` above each file, once each.
fn package_manifests(files: &[String]) -> Vec<String> {
    let mut dirs: std::collections::HashSet<&Path> = std::collections::HashSet::new();
    let mut out = std::collections::BTreeSet::new();
    for f in files {
        for dir in Path::new(f).ancestors().skip(1) {
            if !dirs.insert(dir) {
                break;
            }
            let manifest = dir.join("package.json");
            if manifest.is_file() {
                out.insert(manifest.to_string_lossy().into_owned());
                break;
            }
        }
    }
    out.into_iter().collect()
}

pub fn build_deps(config: &Config, entries: &BTreeMap<String, bool>, input_key: String) -> Result<DepsState, String> {
    let names: Vec<(String, String)> = entries.keys().enumerate().map(|(n, id)| (id.clone(), format!("d{n}"))).collect();
    let inputs = names.iter().map(|(id, name)| InputItem { name: Some(name.clone()), import: id.clone() }).collect();
    let began_ns = crate::now_ns();
    let chunks = if names.is_empty() { Vec::new() } else { bundle(config, inputs)? };
    let lowered = config.target.as_deref().is_some_and(|t| !t.is_empty() && !matches!(t, "esnext" | "hermes" | "jsc"));

    let mut code = String::with_capacity(16 << 10);
    let head = transform::factory_head(&config.factory_params);
    code.push_str(&head);
    code.push_str("var __helpers = ");
    code.push_str(&helpers_code());
    code.push_str("();\nvar __outer = require;\n");
    let mut out_chunks: BTreeMap<String, Arc<str>> = BTreeMap::new();
    let mut files: Vec<String> = Vec::new();
    for chunk in &chunks {
        let body = if lowered {
            transform::lower_script(Path::new(chunk.filename.as_str()), &chunk.code, config.mode, config.target.as_deref())?
        } else {
            chunk.code.clone()
        };
        out_chunks.insert(chunk.filename.to_string(), Arc::from(format!("{head}\n{body}\n}})")));
        files.extend(chunk.module_ids.iter().map(|m| m.to_string()).filter(|m| Path::new(m).is_absolute()));
    }
    code.push_str(DEPS_RUNTIME);
    let mut out_entries = BTreeMap::new();
    for (id, name) in &names {
        let cjs = !is_esm(Path::new(id));
        code.push_str(&format!("Object.defineProperty(exports, \"{name}\", {{ enumerable: true, get: function () {{ return __entry(\"{name}.js\", {cjs}); }} }});\n"));
        out_entries.insert(id.clone(), DepEntry { name: name.clone(), cjs });
    }
    code.push_str("})");
    files.sort();
    files.dedup();
    let stamps = files.iter().map(|f| crate::settled_stamp(crate::stamp_of(Path::new(f)), began_ns)).collect();
    let manifests = package_manifests(&files).into_iter().map(|m| {
        let stamp = crate::settled_stamp(crate::stamp_of(Path::new(&m)), began_ns);
        (m, stamp)
    }).collect();
    let mut identity = xxhash_rust::xxh3::Xxh3::new();
    identity.update(code.as_bytes());
    for (name, chunk) in &out_chunks {
        identity.update(b"\0");
        identity.update(name.as_bytes());
        identity.update(b"\0");
        identity.update(chunk.as_bytes());
    }
    let hash = crate::hash36_of(identity.digest());
    let chunk_names = out_chunks.keys().cloned().collect();
    Ok(DepsState { hash, input_key, chunk_names, stamps, entries: out_entries, inputs: entries.clone(), bundle: Some(DepsBundle { code: code.into(), chunks: out_chunks }), files, manifests })
}

const DEPS_RUNTIME: &str = r#"var __cache = new Map();
function __load(file) {
  var hit = __cache.get(file);
  if (hit) return hit.exports;
  var mod = { exports: {} };
  __cache.set(file, mod);
  try {
    __outer.chunk(file).call(mod.exports, mod.exports, __require, mod, file, "");
  } catch (e) {
    __cache.delete(file);
    throw e;
  }
  return mod.exports;
}
function __require(id) {
  if (id.charCodeAt(0) === 46 && id.charCodeAt(1) === 47) return __load(id.slice(2));
  return __outer(id);
}
var __entries = new Map();
function __entry(file, cjs) {
  if (__entries.has(file)) return __entries.get(file);
  var value = cjs ? __helpers.__toESM(__load(file), 1) : __load(file);
  __entries.set(file, value);
  return value;
}
"#;