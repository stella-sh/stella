use std::path::Path;

use globset::{Glob, GlobSetBuilder};
use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::parser::Parser;
use oxc::span::SourceType;

use crate::transform::{FACTORY_HEAD, HELPERS_LINE, ModuleOut, module_stem};
use crate::Config;

fn rel(config: &Config, path: &Path) -> String {
    path.strip_prefix(&config.root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_else(|_| path.to_string_lossy().into_owned())
}

pub fn app_rel(config: &Config, path: &Path) -> String {
    rel(config, path)
}

/// A module's own file at runtime: relocated when a host sets `__stellaAppPath` (a draft), else the `__filename` its
/// linker passes, without the loader query.
fn own_file_at_runtime(config: &Config, path: &Path) -> String {
    format!("(globalThis.__stellaAppPath ? globalThis.__stellaAppPath({}) : __filename.replace(/\\?[^\\/\\\\]*$/, \"\"))", json(&rel(config, path)))
}

/// Another app file at runtime, from inside `importer`: relocated by `__stellaAppPath`, else the root `import.meta.path`
/// lies under (its id less its root-relative part) joined with the file's root-relative path.
fn app_file_at_runtime(config: &Config, importer: &Path, path: &Path) -> String {
    let root = std::fs::canonicalize(&config.root).unwrap_or_else(|_| config.root.clone());
    let fallback = match importer.strip_prefix(&root) {
        Ok(own) => format!("((p) => p.slice(0, p.length - {}))(import.meta.path) + {}", own.to_string_lossy().encode_utf16().count(), json(&rel(config, path))),
        Err(_) => json(&path.to_string_lossy()),
    };
    format!("(globalThis.__stellaAppPath ? globalThis.__stellaAppPath({}) : {fallback})", json(&rel(config, path)))
}

fn json(s: &str) -> String {
    serde_json::to_string(s).unwrap()
}

fn default_module(stem: &str, expr: &str) -> ModuleOut {
    let code = format!(
        "{FACTORY_HEAD}{HELPERS_LINE}\nvar exports_{stem} = {{}};\n__export(exports_{stem}, {{\n  default: () => {stem}_default\n}});\nObject.defineProperty(exports_{stem}, \"__esModule\", {{ value: true }});\nmodule.exports = exports_{stem};\nvar {stem}_default = {expr};\n}})"
    );
    ModuleOut { code, exports: vec!["default".into()], esm: true, ..ModuleOut::default() }
}

pub fn asset_module(config: &Config, path: &Path) -> ModuleOut {
    let stem = module_stem(path);
    let r = rel(config, path);
    let expr = format!("globalThis.__stellaAppUrl ? globalThis.__stellaAppUrl({}) : {}", json(&r), crate::transform::file_url_at_runtime("__filename.replace(/\\?[^\\/\\\\]*$/, \"\")"));
    default_module(&stem, &expr)
}

pub fn raw_module(source: &str) -> ModuleOut {
    default_module("raw", &json(source))
}

pub fn css_module() -> ModuleOut {
    default_module("css", "{}")
}

pub fn json_module(source: &str) -> ModuleOut {
    ModuleOut { code: format!("{FACTORY_HEAD}module.exports = {};\n}})", source.trim()), esm: false, ..ModuleOut::default() }
}

fn export_names(path: &Path, source: &str) -> Option<(Vec<String>, bool)> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::from_path(path).ok()?).parse();
    if parsed.diagnostics.iter().any(|d| d.severity == oxc::diagnostics::Severity::Error) {
        return None;
    }
    let mut names = Vec::new();
    let mut star = false;
    for stmt in &parsed.program.body {
        match stmt {
            Statement::ExportDeclaration(d) => match &d.declaration {
                Declaration::VariableDeclaration(v) => {
                    for decl in &v.declarations {
                        for id in decl.id.get_binding_identifiers() {
                            names.push(id.name.to_string());
                        }
                    }
                }
                Declaration::FunctionDeclaration(f) => names.extend(f.id.as_ref().map(|i| i.name.to_string())),
                Declaration::ClassDeclaration(c) => names.extend(c.id.as_ref().map(|i| i.name.to_string())),
                _ => {}
            },
            Statement::ExportNamedDeclaration(d) if !d.export_kind.is_type() => names.extend(d.specifiers.iter().filter(|s| !s.export_kind.is_type()).map(|s| s.exported.name().to_string())),
            Statement::ExportFromDeclaration(d) if !d.export_kind.is_type() => names.extend(d.specifiers.iter().filter(|s| !s.export_kind.is_type()).map(|s| s.exported.name().to_string())),
            Statement::ExportDefaultDeclaration(_) => names.push("default".into()),
            Statement::ExportAllDeclaration(d) if !d.export_kind.is_type() => {
                if let Some(e) = &d.exported {
                    names.push(e.name().to_string())
                } else {
                    star = true
                }
            }
            _ => {}
        }
    }
    Some((names, star))
}

/// The registry's form of `host/vite-compat.ts` `lazyProseStub`.
pub fn lazy_prose_stub(config: &Config, path: &Path, source: &str, eager: &[String]) -> Option<ModuleOut> {
    let (exports, star) = export_names(path, source)?;
    if star || exports.iter().any(|e| e == "default") {
        return None;
    }
    let mut inline = Vec::new();
    for name in eager {
        let prefix = format!("export const {name}");
        let line = source.lines().find(|l| l.starts_with(&prefix))?;
        let value = line[prefix.len()..].trim_start().strip_prefix('=')?.trim().trim_end_matches(';').trim();
        if !value.starts_with('"') {
            return None;
        }
        let parsed: String = serde_json::from_str(value).ok()?;
        inline.push((name.clone(), parsed));
    }
    let lazy: Vec<&String> = exports.iter().filter(|e| !inline.iter().any(|(n, _)| n == *e)).collect();
    let mut body = vec![
        "let _m;".to_string(),
        "const _l = () => (_m ??= (() => {".to_string(),
        format!("  const file = {};", own_file_at_runtime(config, path)),
        "  const loaded = (globalThis.__stellaLazyAppModules ??= new Map());".to_string(),
        "  let stamp = \"\";".to_string(),
        "  try { const s = require(\"node:fs\").statSync(file); stamp = s.mtimeMs + \":\" + s.size; } catch {}".to_string(),
        "  const hit = loaded.get(file);".to_string(),
        "  if (hit && hit.stamp === stamp) return hit.exports;".to_string(),
        "  const load = require(\"node:module\").createRequire(file);".to_string(),
        "  delete load.cache[load.resolve(file)];".to_string(),
        "  const mod = load(file);".to_string(),
        "  loaded.set(file, { stamp, exports: mod });".to_string(),
        "  return mod;".to_string(),
        "})());".to_string(),
        "Object.defineProperty(exports, \"__esModule\", { value: true });".to_string(),
    ];
    for (name, value) in &inline {
        body.push(format!("exports[{}] = {};", json(name), json(value)));
    }
    body.push(format!("{}.forEach((_k) => Object.defineProperty(exports, _k, {{ enumerable: true, get: () => _l()[_k] }}));", serde_json::to_string(&lazy).unwrap()));
    let mut all = exports.clone();
    all.sort();
    Some(ModuleOut { code: format!("{FACTORY_HEAD}{}\n}})", body.join("\n")), exports: all, esm: true, ..ModuleOut::default() })
}

#[derive(Default)]
struct GlobOptions {
    eager: bool,
    import: Option<String>,
    query: Option<String>,
    r#as: Option<String>,
}

fn glob_args(text: &str) -> Result<(Vec<String>, GlobOptions), String> {
    let allocator = Allocator::default();
    let wrapped = format!("[{text}]");
    let expr = Parser::new(&allocator, &wrapped, SourceType::mjs()).parse_expression().map_err(|_| format!("import.meta.glob: can't read ({text})"))?;
    let Expression::ArrayExpression(arr) = expr else { return Err("import.meta.glob arguments".into()) };
    let mut patterns = Vec::new();
    let mut options = GlobOptions::default();
    for (n, el) in arr.elements.iter().enumerate() {
        match (n, el) {
            (0, ArrayExpressionElement::StringLiteral(s)) => patterns.push(s.value.display().to_string()),
            (0, ArrayExpressionElement::ArrayExpression(a)) => {
                for e in &a.elements {
                    if let ArrayExpressionElement::StringLiteral(s) = e {
                        patterns.push(s.value.display().to_string());
                    }
                }
            }
            (1, ArrayExpressionElement::ObjectExpression(o)) => {
                for p in &o.properties {
                    let ObjectPropertyKind::ObjectProperty(p) = p else { continue };
                    let key = p.key.static_name().map(|k| k.display().to_string()).unwrap_or_default();
                    let string = match &p.value {
                        Expression::StringLiteral(s) => Some(s.value.display().to_string()),
                        _ => None,
                    };
                    match key.as_str() {
                        "eager" => options.eager = matches!(&p.value, Expression::BooleanLiteral(b) if b.value),
                        "import" => options.import = string,
                        "query" => options.query = string,
                        "as" => options.r#as = string,
                        _ => {}
                    }
                }
            }
            _ => return Err(format!("import.meta.glob: unsupported arguments ({text})")),
        }
    }
    Ok((patterns, options))
}

fn close_paren(src: &str, open: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut depth = 0i32;
    let mut quote = 0u8;
    let mut i = open;
    while i < bytes.len() {
        let c = bytes[i];
        if quote != 0 {
            if c == b'\\' {
                i += 1;
            } else if c == quote {
                quote = 0;
            }
        } else if c == b'"' || c == b'\'' || c == b'`' {
            quote = c;
        } else if c == b'(' || c == b'[' || c == b'{' {
            depth += 1;
        } else if c == b')' || c == b']' || c == b'}' {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

/// The registry's form of `host/vite-compat.ts` `rewriteGlobs`.
/// The source with every `import.meta.glob` expanded, and the directories the expansion read.
pub fn rewrite_globs(config: &Config, file: &Path, src: &str) -> Result<(String, Vec<std::path::PathBuf>), String> {
    let mut read_dirs = Vec::new();
    let dir = file.parent().unwrap_or(Path::new("/"));
    let ui_parent = config.ui_src.parent().unwrap_or(&config.ui_src).to_path_buf();
    let mut hoisted = Vec::new();
    let mut out = String::new();
    let mut at = 0;
    let mut n = 0;
    while let Some(found) = src[at..].find("import.meta.glob") {
        let hit = at + found;
        let mut i = hit + "import.meta.glob".len();
        let b = src.as_bytes();
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < b.len() && b[i] == b'<' {
            let mut depth = 0;
            while i < b.len() {
                if b[i] == b'<' { depth += 1 } else if b[i] == b'>' { depth -= 1; if depth == 0 { i += 1; break } }
                i += 1;
            }
        }
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= b.len() || b[i] != b'(' {
            out.push_str(&src[at..i]);
            at = i;
            continue;
        }
        let end = close_paren(src, i).ok_or("import.meta.glob: unclosed call")?;
        let (patterns, options) = glob_args(&src[i + 1..end])?;
        let suffix = match (&options.r#as, &options.query) {
            (Some(a), _) if a == "raw" || a == "url" => format!("?{a}"),
            (_, Some(q)) => if q.starts_with('?') { q.clone() } else { format!("?{q}") },
            _ => String::new(),
        };
        let mut files = std::collections::BTreeMap::new();
        let mut excludes = GlobSetBuilder::new();
        for p in patterns.iter().filter_map(|p| p.strip_prefix('!')) {
            excludes.add(Glob::new(p).map_err(|e| e.to_string())?);
        }
        let excludes = excludes.build().map_err(|e| e.to_string())?;
        for pattern in patterns.iter().filter(|p| !p.starts_with('!')) {
            let absolute = if let Some(rest) = pattern.strip_prefix("@/") {
                config.ui_src.join(rest)
            } else if let Some(rest) = pattern.strip_prefix('/') {
                ui_parent.join(rest)
            } else {
                dir.join(pattern)
            };
            let absolute = absolute.to_string_lossy().replace('\\', "/");
            let absolute = normalize(&absolute);
            let wildcard = absolute.find(['*', '{', '[', '?']).unwrap_or(absolute.len());
            let root = &absolute[..absolute[..wildcard].rfind('/').map(|i| i + 1).unwrap_or(0)];
            read_dirs.push(std::path::PathBuf::from(root.trim_end_matches('/')));
            if !Path::new(root).exists() {
                continue;
            }
            if !crate::readable(&config.read_roots, Path::new(root)) {
                return Err(crate::outside_read_roots(Path::new(root)));
            }
            let matcher = Glob::new(&absolute[root.len()..]).map_err(|e| e.to_string())?.compile_matcher();
            for entry in walkdir::WalkDir::new(root).into_iter().filter_map(Result::ok) {
                if entry.file_type().is_dir() {
                    if entry.depth() > 0 {
                        read_dirs.push(entry.path().to_path_buf());
                    }
                    continue;
                }
                if !entry.file_type().is_file() {
                    continue;
                }
                let full = entry.path().to_string_lossy().replace('\\', "/");
                let matched = &full[root.len()..];
                if !matcher.is_match(matched) {
                    continue;
                }
                let key = if pattern.starts_with("./") || pattern.starts_with("../") {
                    let r = relative(dir, Path::new(&full));
                    if r.starts_with('.') { r } else { format!("./{r}") }
                } else if pattern.starts_with("@/") {
                    format!("@/{}", relative(&config.ui_src, Path::new(&full)))
                } else {
                    format!("/{}", relative(&ui_parent, Path::new(&full)))
                };
                if excludes.is_match(&key) || excludes.is_match(matched) {
                    continue;
                }
                files.insert(key, full);
            }
        }
        let mut entries = Vec::new();
        for (m, (key, path)) in files.iter().enumerate() {
            let spec = json(&format!("{path}{suffix}"));
            if options.eager {
                let name = format!("__vite_glob_{n}_{m}");
                hoisted.push(match &options.import {
                    Some(i) if i != "*" => format!("import {{ {i} as {name} }} from {spec};"),
                    _ => format!("import * as {name} from {spec};"),
                });
                entries.push(format!("{}: {name}", json(key)));
            } else {
                let pick = match &options.import {
                    Some(i) if i != "*" => format!(".then((m) => m[{}])", json(i)),
                    _ => String::new(),
                };
                let target = if path.ends_with(".json") && suffix.is_empty() { app_file_at_runtime(config, file, Path::new(path)) } else { spec };
                entries.push(format!("{}: () => import({target}){pick}", json(key)));
            }
        }
        out.push_str(&src[at..hit]);
        out.push_str(&format!("({{{}}})", entries.join(", ")));
        at = end + 1;
        n += 1;
    }
    let mut result = hoisted.join("\n");
    if !hoisted.is_empty() {
        result.push('\n');
    }
    result.push_str(&out);
    result.push_str(&src[at..]);
    Ok((result, read_dirs))
}

fn normalize(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "." => {}
            ".." => {
                parts.pop();
            }
            p => parts.push(p),
        }
    }
    parts.join("/")
}

fn relative(from: &Path, to: &Path) -> String {
    let from: Vec<_> = from.components().collect();
    let to_c: Vec<_> = to.components().collect();
    let common = from.iter().zip(&to_c).take_while(|(a, b)| a == b).count();
    let mut parts: Vec<String> = std::iter::repeat_n("..".to_string(), from.len() - common).collect();
    parts.extend(to_c[common..].iter().map(|c| c.as_os_str().to_string_lossy().into_owned()));
    parts.join("/")
}