use std::path::Path;

use oxc::allocator::Allocator;
use oxc::ast::ast::*;
use oxc::ast_visit::{Visit, walk};
use oxc::codegen::{Codegen, CodegenOptions, CommentOptions};
use oxc::parser::Parser;
use oxc::semantic::{Scoping, SemanticBuilder, SymbolId};
use oxc::span::{GetSpan, SourceType, Span};
use oxc::transformer::{JsxRuntime, TransformOptions, Transformer};
use std::collections::{HashMap, HashSet};

use crate::{Mode, Spec, SpecKind};

pub const FACTORY_HEAD: &str = "(function(exports, require, module, __filename, __dirname) {";

/// `FACTORY_HEAD` with `Config.factory_params` after the five CommonJS parameters.
pub fn factory_head(params: &[String]) -> String {
    if params.is_empty() {
        FACTORY_HEAD.to_string()
    } else {
        format!("(function(exports, require, module, __filename, __dirname, {}) {{", params.join(", "))
    }
}
pub const HELPERS_LINE: &str = "var { __export, __toCommonJS, __toESM, __reExport } = require.helpers;\n";

pub struct TransformInput<'s> {
    pub path: &'s Path,
    pub source: &'s str,
    pub package: bool,
    pub mode: Mode,
    pub env_expr: &'s str,
    /// A file's path relative to the app root, for `__stellaAppPath`/`__stellaAppUrl` relocation.
    pub app_rel: &'s dyn Fn(&Path) -> String,
    pub target: Option<&'s str>,
    pub source_map: bool,
}

#[derive(Debug, Clone, Default)]
pub struct ModuleOut {
    pub code: String,
    pub map: Option<String>,
    pub specs: Vec<Spec>,
    pub exports: Vec<String>,
    pub names: Vec<String>,
    pub esm: bool,
    /// Its top level only defines bindings (`top_level_pure`), so evaluating it can wait for a read of an export.
    pub pure: bool,
    pub imported_names: Vec<(usize, Vec<String>)>,
    /// Specs of `export * from`.
    pub stars: Vec<usize>,
    pub hooks: Option<crate::hooks::Hooks>,
    /// Directories an `import.meta.glob` read, matched or not.
    pub glob_dirs: Vec<std::path::PathBuf>,
}

pub fn placeholder(index: usize) -> String {
    format!("\"@@stella-spec:{index}@@\"")
}

fn diagnostics_text(path: &Path, source: &str, errors: impl IntoIterator<Item = oxc::diagnostics::OxcDiagnostic>) -> String {
    let mut out = String::new();
    for error in errors {
        let at = error.labels.first().map(|l| l.offset());
        let position = at.map(|offset| line_col(source, offset as usize)).map(|(l, c)| format!(":{l}:{c}")).unwrap_or_default();
        out.push_str(&format!("{}{}: {}\n", path.display(), position, error.message));
    }
    out
}

fn line_col(source: &str, offset: usize) -> (usize, usize) {
    let before = &source[..offset.min(source.len())];
    let line = before.matches('\n').count() + 1;
    let col = before.len() - before.rfind('\n').map(|i| i + 1).unwrap_or(0) + 1;
    (line, col)
}

fn source_type_for(path: &Path) -> SourceType {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    match ext {
        "ts" | "mts" => SourceType::ts(),
        "cts" => SourceType::ts().with_commonjs(true),
        "tsx" => SourceType::tsx(),
        "jsx" => SourceType::jsx(),
        "mjs" => SourceType::mjs(),
        "cjs" => SourceType::cjs(),
        _ => SourceType::unambiguous().with_jsx(true),
    }
}

/// `hermes` / `jsc`: an engine-embedded VM that runs async/await natively. `hermes-host`: the Host graph, whose
/// AsyncLocalStorage readers need async functions as generators stepped by `babelHelpers` (native await
/// skips the host shim's hooks). Any other value is an oxc/esbuild target list.
fn transform_options(mode: Mode, target: Option<&str>) -> Result<TransformOptions, String> {
    let mut options = match target {
        Some("hermes" | "jsc") => TransformOptions::default(),
        Some("hermes-host") => {
            let mut o = TransformOptions::default();
            o.env.es2017.async_to_generator = true;
            o.env.es2018.async_generator_functions = true;
            o.helper_loader.mode = oxc::transformer::HelperLoaderMode::External;
            o
        }
        Some(t) if !t.is_empty() && t != "esnext" => TransformOptions::from_target(t)?,
        _ => TransformOptions::default(),
    };
    options.jsx.runtime = JsxRuntime::Automatic;
    options.jsx.development = mode == Mode::Development;
    options.jsx.import_source = Some("react".into());
    options.jsx.jsx_self_plugin = false;
    options.jsx.jsx_source_plugin = false;
    options.jsx.pure = true;
    options.typescript.only_remove_type_imports = false;
    options.typescript.allow_namespaces = true;
    options.typescript.allow_declare_fields = true;
    Ok(options)
}

fn codegen_options(map_path: Option<&Path>) -> CodegenOptions {
    CodegenOptions {
        comments: CommentOptions { normal: false, jsdoc: false, annotation: true, ..CommentOptions::default() },
        source_map_path: map_path.map(Path::to_path_buf),
        indent_width: 2,
        indent_char: oxc::codegen::IndentChar::Space,
        ascii_only: true,
        ..CodegenOptions::default()
    }
}

fn lower(input: &TransformInput) -> Result<(String, Option<String>), String> {
    let allocator = Allocator::default();
    let source_type = source_type_for(input.path);
    let parsed = Parser::new(&allocator, input.source, source_type).parse();
    if parsed.diagnostics.iter().any(|d| d.severity == oxc::diagnostics::Severity::Error) {
        return Err(diagnostics_text(input.path, input.source, parsed.diagnostics.into_iter().filter(|d| d.severity == oxc::diagnostics::Severity::Error)));
    }
    let mut program = parsed.program;
    let semantic = SemanticBuilder::new().build(&program);
    let scoping = semantic.semantic.into_scoping();
    let options = transform_options(input.mode, input.target)?;
    let done = Transformer::new(&allocator, input.path, &options).build_with_scoping(scoping, &mut program);
    let errors: Vec<_> = done.diagnostics.into_iter().filter(|d| d.severity == oxc::diagnostics::Severity::Error).collect();
    if !errors.is_empty() {
        return Err(diagnostics_text(input.path, input.source, errors));
    }
    let generated = Codegen::new().with_options(codegen_options(input.source_map.then_some(input.path))).build(&program);
    Ok((generated.code, generated.map.map(|m| m.to_json_string())))
}

pub fn lower_script(path: &Path, source: &str, mode: Mode, target: Option<&str>) -> Result<String, String> {
    let no_path = |_: &Path| String::new();
    let input = TransformInput { path, source, package: true, mode, env_expr: "", app_rel: &no_path, target, source_map: false };
    lower(&input).map(|(code, _)| code)
}

pub fn transform_module(input: &TransformInput) -> Result<ModuleOut, String> {
    let needs_lowering = !input.package || input.target.is_some_and(|t| !t.is_empty() && t != "esnext");
    let (js, map) = if needs_lowering && is_script_source(input.path) { lower(input)? } else { (input.source.to_string(), None) };
    link_module(input, &js, map)
}

fn is_script_source(path: &Path) -> bool {
    matches!(path.extension().and_then(|e| e.to_str()), Some("ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs"))
}

#[derive(Clone)]
struct ImportBinding {
    var: usize,
    property: Option<String>,
}

struct ImportVar {
    name: String,
    spec: usize,
    wrap: Wrap,
    namespace_local: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum Wrap {
    Plain,
    ToEsm,
}

struct Edit {
    start: u32,
    end: u32,
    text: String,
}

/// Rewrites one JavaScript module (ESM or CommonJS) into the registry's factory form.
fn link_module(input: &TransformInput, js: &str, map: Option<String>) -> Result<ModuleOut, String> {
    let allocator = Allocator::default();
    let source_type = if input.path.extension().and_then(|e| e.to_str()) == Some("cjs") {
        SourceType::cjs()
    } else if input.path.extension().and_then(|e| e.to_str()) == Some("mjs") || !input.package {
        SourceType::mjs()
    } else {
        SourceType::unambiguous()
    };
    let parsed = Parser::new(&allocator, js, source_type).parse();
    if parsed.diagnostics.iter().any(|d| d.severity == oxc::diagnostics::Severity::Error) {
        return Err(diagnostics_text(input.path, js, parsed.diagnostics.into_iter().filter(|d| d.severity == oxc::diagnostics::Severity::Error)));
    }
    let program = parsed.program;
    let semantic = SemanticBuilder::new().build(&program);
    let scoping = semantic.semantic.into_scoping();

    let param = |name: &str| if scoping.get_root_binding(name.into()).is_some() { format!("{name}$stella") } else { name.to_string() };
    let p_require = param("require");
    let p_module = param("module");
    let p_filename = param("__filename");
    let p_dirname = param("__dirname");
    let head = format!("(function({}, {p_require}, {p_module}, {p_filename}, {p_dirname}) {{", param("exports"));
    let meta = MetaExprs::new(input, &p_filename, &p_dirname);
    let hooks = crate::hooks::collect(&program, &scoping);
    let esm = program.body.iter().any(|s| s.is_module_declaration()) || has_import_meta(&program) || !input.package && !looks_commonjs(&program, &scoping);
    let pure = esm && top_level_pure(&program);
    let stem = module_stem(input.path);
    let mut taken: HashSet<String> = scoping.symbol_names().map(str::to_string).collect();
    for (name, _) in scoping.root_unresolved_references().iter() {
        taken.insert(name.to_string());
    }
    let mut fresh = |base: &str| -> String {
        let mut name = base.to_string();
        let mut n = 2;
        while taken.contains(&name) {
            name = format!("{base}{n}");
            n += 1;
        }
        taken.insert(name.clone());
        name
    };

    let mut specs: Vec<Spec> = Vec::new();
    let spec_index = |specs: &mut Vec<Spec>, value: &str, kind: SpecKind| -> usize {
        specs.push(Spec { value: value.to_string(), kind, names: None });
        specs.len() - 1
    };

    let mut edits: Vec<Edit> = Vec::new();
    let mut header = String::new();
    let mut requires = String::new();
    let mut exports: Vec<(String, String)> = Vec::new();
    let mut vars: Vec<ImportVar> = Vec::new();
    let mut bindings: HashMap<SymbolId, ImportBinding> = HashMap::new();
    let mut imported_names: Vec<(usize, Vec<String>)> = Vec::new();
    let mut stars: Vec<usize> = Vec::new();
    let mut names: Vec<String> = Vec::new();
    let mut default_name: Option<String> = None;

    for stmt in &program.body {
        collect_component_names(stmt, &mut names);
    }

    if esm {
        for stmt in &program.body {
            match stmt {
                Statement::ImportDeclaration(decl) => {
                    edits.push(Edit { start: decl.span.start, end: decl.span.end, text: String::new() });
                    if decl.import_kind.is_type() {
                        continue;
                    }
                    let spec = spec_index(&mut specs, &decl.source.value.display().to_string(), SpecKind::Static);
                    let Some(specifiers) = &decl.specifiers else {
                        specs[spec].names = Some(Vec::new());
                        requires.push_str(&format!("{p_require}({});\n", placeholder(spec)));
                        continue;
                    };
                    if specifiers.is_empty() {
                        specs[spec].names = Some(Vec::new());
                        requires.push_str(&format!("{p_require}({});\n", placeholder(spec)));
                        continue;
                    }
                    let mut wanted = Vec::new();
                    let mut has_default = false;
                    let mut namespace: Option<&BindingIdentifier> = None;
                    for s in specifiers {
                        match s {
                            ImportDeclarationSpecifier::ImportSpecifier(s) => {
                                if !s.import_kind.is_type() {
                                    let name = s.imported.name().to_string();
                                    if name == "default" { has_default = true; }
                                    wanted.push(name);
                                }
                            }
                            ImportDeclarationSpecifier::ImportDefaultSpecifier(_) => {
                                has_default = true;
                                wanted.push("default".into());
                            }
                            ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => namespace = Some(&s.local),
                        }
                    }
                    if namespace.is_none() {
                        specs[spec].names = Some(wanted.clone());
                    }
                    imported_names.push((spec, wanted));
                    if let Some(local) = namespace {
                        let name = local.name.to_string();
                        vars.push(ImportVar { name: name.clone(), spec, wrap: Wrap::ToEsm, namespace_local: true });
                        let var = vars.len() - 1;
                        for s in specifiers {
                            if let ImportDeclarationSpecifier::ImportDefaultSpecifier(d) = s
                                && let Some(id) = d.local.symbol_id.get()
                            {
                                bindings.insert(id, ImportBinding { var, property: Some("default".into()) });
                            }
                        }
                        continue;
                    }
                    let name = fresh(&format!("import_{stem}"));
                    vars.push(ImportVar { name, spec, wrap: if has_default { Wrap::ToEsm } else { Wrap::Plain }, namespace_local: false });
                    let var = vars.len() - 1;
                    for s in specifiers {
                        let (local, property) = match s {
                            ImportDeclarationSpecifier::ImportSpecifier(s) => (&s.local, s.imported.name().to_string()),
                            ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => (&s.local, "default".to_string()),
                            ImportDeclarationSpecifier::ImportNamespaceSpecifier(_) => continue,
                        };
                        if let Some(id) = local.symbol_id.get() {
                            bindings.insert(id, ImportBinding { var, property: Some(property) });
                        }
                    }
                }
                Statement::ExportNamedDeclaration(decl) => {
                    edits.push(Edit { start: decl.span.start, end: decl.span.end, text: String::new() });
                    if decl.export_kind.is_type() {
                        continue;
                    }
                    for s in &decl.specifiers {
                        if s.export_kind.is_type() {
                            continue;
                        }
                        let local = s.local.name().to_string();
                        exports.push((s.exported.name().to_string(), format!("@@local:{local}")));
                    }
                }
                Statement::ExportFromDeclaration(decl) => {
                    edits.push(Edit { start: decl.span.start, end: decl.span.end, text: String::new() });
                    if decl.export_kind.is_type() {
                        continue;
                    }
                    let live: Vec<_> = decl.specifiers.iter().filter(|s| !s.export_kind.is_type()).collect();
                    if live.is_empty() {
                        continue;
                    }
                    let spec = spec_index(&mut specs, &decl.source.value.display().to_string(), SpecKind::Static);
                    let has_default = live.iter().any(|s| s.local.name() == "default");
                    let name = fresh(&format!("import_{stem}"));
                    vars.push(ImportVar { name: name.clone(), spec, wrap: if has_default { Wrap::ToEsm } else { Wrap::Plain }, namespace_local: false });
                    let taken: Vec<String> = live.iter().map(|s| s.local.name().to_string()).collect();
                    specs[spec].names = Some(taken.iter().cloned().chain(taken.iter().map(|n| format!("{n}.*"))).collect());
                    imported_names.push((spec, taken));
                    for s in live {
                        exports.push((s.exported.name().to_string(), member(&name, s.local.name().as_str())));
                    }
                }
                Statement::ExportAllDeclaration(decl) => {
                    edits.push(Edit { start: decl.span.start, end: decl.span.end, text: String::new() });
                    if decl.export_kind.is_type() {
                        continue;
                    }
                    let spec = spec_index(&mut specs, &decl.source.value.display().to_string(), SpecKind::Static);
                    if let Some(exported) = &decl.exported {
                        let name = fresh(&format!("import_{stem}"));
                        vars.push(ImportVar { name: name.clone(), spec, wrap: Wrap::ToEsm, namespace_local: false });
                        exports.push((exported.name().to_string(), name));
                    } else {
                        stars.push(spec);
                        requires.push_str(&format!("@@reexport:{}\n", placeholder(spec)));
                    }
                }
                Statement::ExportDeclaration(decl) => {
                    let inner = decl.declaration.span();
                    edits.push(Edit { start: decl.span.start, end: inner.start, text: String::new() });
                    match &decl.declaration {
                        Declaration::VariableDeclaration(v) => {
                            for d in &v.declarations {
                                for id in d.id.get_binding_identifiers() {
                                    exports.push((id.name.to_string(), id.name.to_string()));
                                }
                            }
                        }
                        Declaration::FunctionDeclaration(f) => {
                            if let Some(id) = &f.id {
                                exports.push((id.name.to_string(), id.name.to_string()));
                            }
                        }
                        Declaration::ClassDeclaration(c) => {
                            if let Some(id) = &c.id {
                                exports.push((id.name.to_string(), id.name.to_string()));
                            }
                        }
                        _ => {}
                    }
                }
                Statement::ExportDefaultDeclaration(decl) => {
                    match &decl.declaration {
                        ExportDefaultDeclarationKind::FunctionDeclaration(f) if f.id.is_some() => {
                            edits.push(Edit { start: decl.span.start, end: f.span.start, text: String::new() });
                            exports.push(("default".into(), f.id.as_ref().unwrap().name.to_string()));
                        }
                        ExportDefaultDeclarationKind::ClassDeclaration(c) if c.id.is_some() => {
                            edits.push(Edit { start: decl.span.start, end: c.span.start, text: String::new() });
                            exports.push(("default".into(), c.id.as_ref().unwrap().name.to_string()));
                        }
                        ExportDefaultDeclarationKind::TSInterfaceDeclaration(_) => {
                            edits.push(Edit { start: decl.span.start, end: decl.span.end, text: String::new() });
                        }
                        other => {
                            let name = fresh(&format!("{stem}_default"));
                            let inner = other.span();
                            edits.push(Edit { start: decl.span.start, end: inner.start, text: format!("var {name} = ") });
                            let semi = matches!(other, ExportDefaultDeclarationKind::FunctionDeclaration(_) | ExportDefaultDeclarationKind::ClassDeclaration(_));
                            if semi {
                                edits.push(Edit { start: inner.end, end: inner.end, text: ";".into() });
                            }
                            exports.push(("default".into(), name.clone()));
                            default_name = Some(name);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    let _ = default_name;

    let mut visitor = BodyVisitor {
        require_name: &p_require,
        scoping: &scoping,
        bindings: &bindings,
        vars: &vars,
        names: &names,
        edits: Vec::new(),
        dynamic: Vec::new(),
        require_calls: Vec::new(),
        input,
        env_expr: input.env_expr,
        meta: &meta,
        meta_used: false,
        uses: Vec::new(),
        chained: HashSet::new(),
        _a: std::marker::PhantomData,
    };
    for stmt in &program.body {
        match stmt {
            Statement::ImportDeclaration(_) | Statement::ExportNamedDeclaration(_) | Statement::ExportFromDeclaration(_) | Statement::ExportAllDeclaration(_) => {}
            _ => visitor.visit_statement(stmt),
        }
    }
    let BodyVisitor { edits: body_edits, dynamic, require_calls, meta_used, mut uses, .. } = visitor;
    for (span, value, kind) in dynamic.into_iter().chain(require_calls) {
        let spec = spec_index(&mut specs, &value, kind);
        edits.push(Edit { start: span.start, end: span.end, text: placeholder(spec) });
    }
    edits.extend(body_edits);

    for (name, expr) in &mut exports {
        if let Some(local) = expr.strip_prefix("@@local:") {
            let local = local.to_string();
            let resolved = scoping
                .get_root_binding(local.as_str().into())
                .and_then(|id| bindings.get(&id).map(|b| (id, b.clone())));
            *expr = match resolved {
                Some((_, b)) => {
                    uses.push((b.clone(), ".*".into()));
                    let var = &vars[b.var];
                    match &b.property {
                        Some(p) if !var.namespace_local => member(&var.name, p),
                        Some(p) => member(&var.name, p),
                        None => var.name.clone(),
                    }
                }
                None => {
                    let ns = vars.iter().find(|v| v.namespace_local && v.name == local);
                    ns.map(|v| v.name.clone()).unwrap_or(local)
                }
            };
            let _ = name;
        }
    }

    for (b, chain) in uses {
        let Some(property) = &b.property else { continue };
        if let Some(names) = specs[vars[b.var].spec].names.as_mut() {
            let used = format!("{property}{chain}");
            if !names.contains(&used) {
                names.push(used);
            }
        }
    }

    edits.sort_by_key(|e| (e.start, e.end));
    let mut body = String::with_capacity(js.len() + 256);
    let mut at = 0u32;
    for e in &edits {
        if e.start < at {
            continue;
        }
        body.push_str(&js[at as usize..e.start as usize]);
        body.push_str(&e.text);
        at = e.end;
    }
    body.push_str(&js[at as usize..]);

    let exports_var = format!("exports_{stem}");
    if esm {
        header.push_str(&HELPERS_LINE.replace("require.helpers", &format!("{p_require}.helpers")));
        header.push_str(&format!("\nvar {exports_var} = {{}};\n"));
        if !exports.is_empty() {
            header.push_str(&format!("__export({exports_var}, {{\n"));
            let mut sorted: Vec<_> = exports.iter().collect();
            sorted.sort_by(|a, b| a.0.cmp(&b.0));
            sorted.dedup_by(|a, b| a.0 == b.0);
            let lines: Vec<String> = sorted.iter().map(|(name, expr)| format!("  {}: () => {}", property_key(name), expr)).collect();
            header.push_str(&lines.join(",\n"));
            header.push_str("\n});\n");
        }
        header.push_str(&format!("Object.defineProperty({exports_var}, \"__esModule\", {{ value: true }});\n{p_module}.exports = {exports_var};\n"));
    }
    if meta_used {
        let MetaExprs { path, dir, url } = &meta;
        header.push_str(&format!(
            "var __stellaImportMeta = {{ url: {url}, dir: {dir}, dirname: {dir}, path: {path}, filename: {path}, env: {}, main: false }};\n",
            input.env_expr
        ));
    }
    let mut ordered = String::new();
    let mut var_at = 0;
    for line in requires.lines() {
        if let Some(rest) = line.strip_prefix("@@reexport:") {
            ordered.push_str(&format!("__reExport({exports_var}, {p_require}({rest}), {p_module}.exports);\n"));
        } else {
            ordered.push_str(line);
            ordered.push('\n');
        }
    }
    let _ = &mut var_at;
    let mut import_lines = String::new();
    let mut spec_order: Vec<(usize, String)> = Vec::new();
    for v in &vars {
        let call = format!("{p_require}({})", placeholder(v.spec));
        let value = match v.wrap {
            Wrap::Plain => call,
            Wrap::ToEsm => format!("__toESM({call}@@node:{})", v.spec),
        };
        spec_order.push((v.spec, format!("var {} = {};\n", v.name, value)));
    }
    for line in ordered.lines() {
        let spec = line.find("@@stella-spec:").and_then(|i| line[i + 14..].split("@@").next()?.parse::<usize>().ok()).unwrap_or(usize::MAX);
        spec_order.push((spec, format!("{line}\n")));
    }
    spec_order.sort_by_key(|(spec, _)| *spec);
    for (_, line) in spec_order {
        import_lines.push_str(&line);
    }

    let code = format!("{head}{header}{import_lines}{body}\n}})");
    let mut export_names: Vec<String> = exports.into_iter().map(|(n, _)| n).collect();
    export_names.sort();
    export_names.dedup();
    names.sort();
    names.dedup();
    let header_lines = code[..code.len() - body.len() - 3].matches('\n').count() as u32;
    let map = map.map(|m| shift_map_lines(&m, header_lines));
    Ok(ModuleOut { code, map, specs, exports: export_names, names, esm, pure, imported_names, stars, hooks, glob_dirs: Vec::new() })
}

fn shift_map_lines(map: &str, lines: u32) -> String {
    if lines == 0 {
        return map.to_string();
    }
    let Some(at) = map.find("\"mappings\":\"") else { return map.to_string() };
    let insert = at + "\"mappings\":\"".len();
    format!("{}{}{}", &map[..insert], ";".repeat(lines as usize), &map[insert..])
}

fn property_key(name: &str) -> String {
    if is_identifier(name) { name.to_string() } else { serde_json::to_string(name).unwrap() }
}

fn member(object: &str, property: &str) -> String {
    if is_identifier(property) { format!("{object}.{property}") } else { format!("{object}[{}]", serde_json::to_string(property).unwrap()) }
}

pub fn is_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c == '_' || c == '$' || c.is_alphabetic()) && chars.all(|c| c == '_' || c == '$' || c.is_alphanumeric())
}

pub fn module_stem(path: &Path) -> String {
    let file = path.file_name().and_then(|f| f.to_str()).unwrap_or("module");
    let stem = file.split('.').next().unwrap_or(file);
    let stem = if stem == "index" {
        path.parent().and_then(|p| p.file_name()).and_then(|f| f.to_str()).unwrap_or(stem)
    } else {
        stem
    };
    let mut out: String = stem.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '$' { c } else { '_' }).collect();
    if out.is_empty() || out.chars().next().unwrap().is_ascii_digit() {
        out.insert(0, '_');
    }
    out
}

/// Whether evaluating a module's top level only defines bindings: no calls (bar known-pure builders and calls marked
/// `/*#__PURE__*/`), writes, awaits or dynamic imports outside function bodies. The UI registry defers evaluating such a
/// module until something reads one of its exports; a module that does more runs when the static graph reaches it.
fn top_level_pure(program: &Program) -> bool {
    let mut v = Purity { pure: true };
    for stmt in &program.body {
        if !v.pure {
            break;
        }
        match stmt {
            Statement::ImportDeclaration(_)
            | Statement::ExportNamedDeclaration(_)
            | Statement::ExportFromDeclaration(_)
            | Statement::ExportAllDeclaration(_)
            | Statement::EmptyStatement(_)
            | Statement::FunctionDeclaration(_) => {}
            Statement::ExportDeclaration(d) => v.declaration(&d.declaration),
            Statement::ExportDefaultDeclaration(d) => match &d.declaration {
                ExportDefaultDeclarationKind::FunctionDeclaration(_) | ExportDefaultDeclarationKind::TSInterfaceDeclaration(_) => {}
                ExportDefaultDeclarationKind::ClassDeclaration(c) => v.visit_class(c),
                other => match other.as_expression() {
                    Some(e) => v.visit_expression(e),
                    None => v.pure = false,
                },
            },
            Statement::ClassDeclaration(c) => v.visit_class(c),
            Statement::VariableDeclaration(d) => v.visit_variable_declaration(d),
            Statement::ExpressionStatement(e) if matches!(e.expression, Expression::StringLiteral(_)) => {}
            Statement::TSTypeAliasDeclaration(_) | Statement::TSInterfaceDeclaration(_) => {}
            _ => v.pure = false,
        }
    }
    v.pure
}

struct Purity {
    pure: bool,
}

const PURE_CALLS: &[&str] = &[
    "memo", "forwardRef", "createContext", "lazy", "lazyScreen", "Symbol", "Number", "String", "Boolean", "BigInt", "Array", "Object", "RegExp",
    "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent", "encodeURI", "jsx", "jsxs", "jsxDEV", "_jsx", "_jsxs", "_jsxDEV",
    "createElement",
];
const PURE_STATICS: &[(&str, &[&str])] = &[
    ("Object", &["freeze", "fromEntries", "entries", "keys", "values", "create", "getOwnPropertyNames", "getPrototypeOf"]),
    ("Array", &["from", "of", "isArray"]),
    ("JSON", &["parse", "stringify"]),
    ("String", &["raw", "fromCharCode", "fromCodePoint"]),
    ("Symbol", &["for"]),
    ("React", &["memo", "forwardRef", "createContext", "lazy", "createElement"]),
];
/// Array and string methods that only read their receiver; their callbacks run now, so their bodies are checked too.
const PURE_METHODS: &[&str] = &[
    "map", "filter", "reduce", "reduceRight", "flatMap", "flat", "join", "split", "concat", "slice", "includes", "indexOf", "lastIndexOf", "find",
    "findIndex", "findLast", "some", "every", "toLowerCase", "toUpperCase", "trim", "trimStart", "trimEnd", "replace", "replaceAll", "padStart",
    "padEnd", "repeat", "startsWith", "endsWith", "at", "charAt", "charCodeAt", "codePointAt", "toFixed", "toString", "normalize",
];
const PURE_CTORS: &[&str] = &["Map", "Set", "WeakMap", "WeakSet", "RegExp", "Error", "TypeError", "RangeError", "TextEncoder", "TextDecoder", "URL", "Date", "Array"];

impl Purity {
    fn declaration(&mut self, decl: &Declaration) {
        match decl {
            Declaration::VariableDeclaration(d) => self.visit_variable_declaration(d),
            Declaration::ClassDeclaration(c) => self.visit_class(c),
            Declaration::FunctionDeclaration(_) | Declaration::TSTypeAliasDeclaration(_) | Declaration::TSInterfaceDeclaration(_) => {}
            _ => self.pure = false,
        }
    }

    /// The method name when `callee` is a known-pure call, `Some("")` for one whose callbacks don't run now.
    fn pure_callee<'c>(callee: &'c Expression) -> Option<&'c str> {
        match callee.get_inner_expression() {
            Expression::Identifier(id) => PURE_CALLS.contains(&id.name.as_str()).then_some(""),
            Expression::StaticMemberExpression(m) => {
                let method = m.property.name.as_str();
                if let Expression::Identifier(obj) = m.object.get_inner_expression() {
                    let obj = obj.name.as_str();
                    if obj == "Math" || obj == "Number" || PURE_STATICS.iter().any(|(o, ms)| *o == obj && ms.contains(&method)) {
                        return Some("");
                    }
                    if obj.to_ascii_lowercase().contains("jsx") && matches!(method, "jsx" | "jsxs" | "jsxDEV") {
                        return Some("");
                    }
                }
                PURE_METHODS.contains(&method).then_some(method)
            }
            _ => None,
        }
    }

    fn pure_ctor(callee: &Expression) -> bool {
        match callee.get_inner_expression() {
            Expression::Identifier(id) => {
                let name = id.name.as_str();
                PURE_CTORS.contains(&name) || (name.ends_with("Array") && name.len() > 5)
            }
            Expression::StaticMemberExpression(m) => matches!(m.object.get_inner_expression(), Expression::Identifier(o) if o.name == "Intl"),
            _ => false,
        }
    }
}

impl<'a> Visit<'a> for Purity {
    fn visit_function(&mut self, _: &Function<'a>, _: oxc::syntax::scope::ScopeFlags) {}
    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        let method = if it.pure { Some("") } else { Self::pure_callee(&it.callee) };
        let Some(method) = method else {
            self.pure = false;
            return;
        };
        self.visit_expression(&it.callee);
        for arg in &it.arguments {
            match arg {
                Argument::ArrowFunctionExpression(f) if !method.is_empty() => self.visit_arrow_function_body(&f.body),
                Argument::FunctionExpression(f) if !method.is_empty() => {
                    if let Some(body) = &f.body {
                        self.visit_function_body(body);
                    }
                }
                other => self.visit_argument(other),
            }
        }
    }

    fn visit_new_expression(&mut self, it: &NewExpression<'a>) {
        if it.pure || Self::pure_ctor(&it.callee) {
            walk::walk_new_expression(self, it);
        } else {
            self.pure = false;
        }
    }

    fn visit_assignment_expression(&mut self, _: &AssignmentExpression<'a>) {
        self.pure = false;
    }
    fn visit_update_expression(&mut self, _: &UpdateExpression<'a>) {
        self.pure = false;
    }
    fn visit_tagged_template_expression(&mut self, _: &TaggedTemplateExpression<'a>) {
        self.pure = false;
    }
    fn visit_await_expression(&mut self, _: &AwaitExpression<'a>) {
        self.pure = false;
    }
    fn visit_yield_expression(&mut self, _: &YieldExpression<'a>) {
        self.pure = false;
    }
    fn visit_import_expression(&mut self, _: &ImportExpression<'a>) {
        self.pure = false;
    }
    fn visit_unary_expression(&mut self, it: &UnaryExpression<'a>) {
        if it.operator == UnaryOperator::Delete {
            self.pure = false;
        } else {
            walk::walk_unary_expression(self, it);
        }
    }

    fn visit_class(&mut self, it: &Class<'a>) {
        if !it.decorators.is_empty() {
            self.pure = false;
            return;
        }
        if let Some(h) = &it.heritage {
            self.visit_expression(&h.expression);
        }
        for el in &it.body.body {
            match el {
                ClassElement::StaticBlock(_) => self.pure = false,
                ClassElement::MethodDefinition(m) => {
                    if !m.decorators.is_empty() {
                        self.pure = false;
                    }
                    if m.computed {
                        self.visit_property_key(&m.key);
                    }
                }
                ClassElement::PropertyDefinition(p) => {
                    if !p.decorators.is_empty() {
                        self.pure = false;
                    }
                    if p.computed {
                        self.visit_property_key(&p.key);
                    }
                    if p.r#static
                        && let Some(v) = &p.value
                    {
                        self.visit_expression(v);
                    }
                }
                ClassElement::AccessorProperty(p) => {
                    if p.computed {
                        self.visit_property_key(&p.key);
                    }
                    if p.r#static
                        && let Some(v) = &p.value
                    {
                        self.visit_expression(v);
                    }
                }
                ClassElement::TSIndexSignature(_) => {}
            }
        }
    }
}
fn has_import_meta(program: &Program) -> bool {
    struct Finder(bool);
    impl<'a> Visit<'a> for Finder {
        fn visit_import_meta(&mut self, _: &ImportMeta) {
            self.0 = true;
        }
    }
    let mut f = Finder(false);
    f.visit_program(program);
    f.0
}

fn looks_commonjs(program: &Program, scoping: &Scoping) -> bool {
    let _ = program;
    scoping.root_unresolved_references().iter().any(|(name, _)| name == "module" || name == "exports")
}

fn collect_component_names(stmt: &Statement, names: &mut Vec<String>) {
    let mut push = |name: &str| {
        if name.starts_with(|c: char| c.is_ascii_uppercase()) {
            names.push(name.to_string());
        }
    };
    match stmt {
        Statement::FunctionDeclaration(f) if !f.r#async => {
            if let Some(id) = &f.id { push(&id.name) }
        }
        Statement::VariableDeclaration(v) => {
            for d in &v.declarations {
                if let BindingPattern::BindingIdentifier(id) = &d.id { push(&id.name) }
            }
        }
        Statement::ExportDeclaration(e) => match &e.declaration {
            Declaration::FunctionDeclaration(f) if !f.r#async => {
                if let Some(id) = &f.id { push(&id.name) }
            }
            Declaration::VariableDeclaration(v) => {
                for d in &v.declarations {
                    if let BindingPattern::BindingIdentifier(id) = &d.id { push(&id.name) }
                }
            }
            _ => {}
        },
        Statement::ExportDefaultDeclaration(e) => {
            if let ExportDefaultDeclarationKind::FunctionDeclaration(f) = &e.declaration
                && !f.r#async
                && let Some(id) = &f.id
            {
                push(&id.name)
            }
        }
        _ => {}
    }
}

/// `import.meta.path`, `dir` and `url` of a module: relocated by `__stellaAppPath`/`__stellaAppUrl` when a host sets
/// them (a draft), otherwise the module's own `__filename`/`__dirname` as its linker passes them, so no build path is in the code.
struct MetaExprs {
    path: String,
    dir: String,
    url: String,
}

impl MetaExprs {
    fn new(input: &TransformInput, p_filename: &str, p_dirname: &str) -> Self {
        let json = |s: String| serde_json::to_string(&s).unwrap();
        let file = json((input.app_rel)(input.path));
        let dir = json((input.app_rel)(input.path.parent().unwrap_or(input.path)));
        Self {
            path: format!("globalThis.__stellaAppPath ? globalThis.__stellaAppPath({file}) : {p_filename}"),
            dir: format!("globalThis.__stellaAppPath ? globalThis.__stellaAppPath({dir}) : {p_dirname}"),
            url: format!("globalThis.__stellaAppUrl ? globalThis.__stellaAppUrl({file}) : {}", file_url_at_runtime(p_filename)),
        }
    }
}

/// The `file://` URL of the path `path_var` holds at runtime: separators as `/`, bytes outside the URL path set as `%XX`.
pub(crate) fn file_url_at_runtime(path_var: &str) -> String {
    format!("\"file://\" + encodeURIComponent({path_var}.replace(/\\\\/g, \"/\")).replace(/%(?:24|26|2B|2C|3B|3D|3A|40|2F)/g, decodeURIComponent)")
}

struct BodyVisitor<'s, 'a> {
    require_name: &'s str,
    scoping: &'s Scoping,
    bindings: &'s HashMap<SymbolId, ImportBinding>,
    vars: &'s [ImportVar],
    names: &'s [String],
    edits: Vec<Edit>,
    dynamic: Vec<(Span, String, SpecKind)>,
    require_calls: Vec<(Span, String, SpecKind)>,
    input: &'s TransformInput<'s>,
    env_expr: &'s str,
    meta: &'s MetaExprs,
    meta_used: bool,
    uses: Vec<(ImportBinding, String)>,
    chained: HashSet<u32>,
    #[allow(dead_code)]
    _a: std::marker::PhantomData<&'a ()>,
}

impl<'s, 'a> BodyVisitor<'s, 'a> {
    fn binding_of(&self, ident: &IdentifierReference) -> Option<&ImportBinding> {
        let reference = ident.reference_id.get()?;
        let symbol = self.scoping.get_reference(reference).symbol_id()?;
        self.bindings.get(&symbol)
    }

    /// The import binding a static member chain (`a.b.c`) starts from, with the chain after it (`.b.c`).
    fn member_chain<'e>(&self, mut e: &'e Expression<'a>) -> Option<(&'e IdentifierReference<'a>, ImportBinding, String)> {
        let mut parts: Vec<String> = Vec::new();
        while let Expression::StaticMemberExpression(m) = e {
            parts.push(m.property.name.to_string());
            e = &m.object;
        }
        let Expression::Identifier(id) = e else { return None };
        if parts.is_empty() {
            return None;
        }
        let b = self.binding_of(id)?.clone();
        Some((id, b, parts.iter().rev().map(|p| format!(".{p}")).collect()))
    }

    fn replacement(&self, b: &ImportBinding) -> String {
        let var = &self.vars[b.var];
        match &b.property {
            Some(p) => member(&var.name, p),
            None => var.name.clone(),
        }
    }

    fn is_unresolved(&self, ident: &IdentifierReference, name: &str) -> bool {
        ident.name == name && ident.reference_id.get().is_none_or(|r| self.scoping.get_reference(r).symbol_id().is_none())
    }

    fn is_node_env(&self, expr: &Expression) -> bool {
        let Expression::StaticMemberExpression(m) = expr else { return false };
        if m.property.name != "NODE_ENV" {
            return false;
        }
        let Expression::StaticMemberExpression(env) = &m.object else { return false };
        if env.property.name != "env" {
            return false;
        }
        matches!(&env.object, Expression::Identifier(p) if self.is_unresolved(p, "process"))
    }

    fn static_string(&self, expr: &Expression) -> Option<String> {
        match expr {
            Expression::StringLiteral(s) => Some(s.value.display().to_string()),
            Expression::ParenthesizedExpression(p) => self.static_string(&p.expression),
            e if self.is_node_env(e) => Some(self.input.mode.as_str().to_string()),
            _ => None,
        }
    }

    fn static_truth(&self, expr: &Expression) -> Option<bool> {
        match expr {
            Expression::BinaryExpression(b) => {
                let l = self.static_string(&b.left)?;
                let r = self.static_string(&b.right)?;
                use oxc::syntax::operator::BinaryOperator::*;
                match b.operator {
                    StrictEquality | Equality => Some(l == r),
                    StrictInequality | Inequality => Some(l != r),
                    _ => None,
                }
            }
            Expression::LogicalExpression(l) => {
                use oxc::syntax::operator::LogicalOperator::*;
                let a = self.static_truth(&l.left);
                let b = self.static_truth(&l.right);
                match (l.operator, a, b) {
                    (And, Some(false), _) | (And, _, Some(false)) => Some(false),
                    (And, Some(true), Some(true)) => Some(true),
                    (Or, Some(true), _) | (Or, _, Some(true)) => Some(true),
                    (Or, Some(false), Some(false)) => Some(false),
                    _ => None,
                }
            }
            Expression::UnaryExpression(u) if u.operator == oxc::syntax::operator::UnaryOperator::LogicalNot => self.static_truth(&u.argument).map(|v| !v),
            Expression::ParenthesizedExpression(p) => self.static_truth(&p.expression),
            _ => None,
        }
    }

    /// A named import used as a callee is called unbound, as ESM does, not with its namespace object as `this`.
    fn visit_callee(&mut self, callee: &Expression<'a>) {
        if let Expression::Identifier(id) = callee
            && let Some(b) = self.binding_of(id)
            && b.property.is_some()
        {
            let text = format!("(0, {})", self.replacement(b));
            self.edits.push(Edit { start: id.span.start, end: id.span.end, text });
            return;
        }
        self.visit_expression(callee);
    }

    fn component_callee(&self, callee: &Expression) -> bool {
        match callee {
            Expression::Identifier(id) => self.binding_of(id).and_then(|b| b.property.as_deref()).is_some_and(|p| matches!(p, "jsx" | "jsxs" | "jsxDEV" | "createElement")),
            Expression::StaticMemberExpression(m) => matches!(m.property.name.as_str(), "createElement" | "jsx" | "jsxs" | "jsxDEV"),
            _ => false,
        }
    }
}

impl<'s, 'a> Visit<'a> for BodyVisitor<'s, 'a> {
    fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
        if let Some(b) = self.binding_of(it) {
            let text = self.replacement(b);
            if !self.chained.contains(&it.span.start) {
                self.uses.push((b.clone(), ".*".into()));
            }
            self.edits.push(Edit { start: it.span.start, end: it.span.end, text });
        }
    }

    fn visit_object_property(&mut self, it: &ObjectProperty<'a>) {
        if it.shorthand
            && let Expression::Identifier(id) = &it.value
            && let Some(b) = self.binding_of(id)
        {
            let text = format!("{}: {}", id.name, self.replacement(b));
            self.uses.push((b.clone(), ".*".into()));
            self.edits.push(Edit { start: it.span.start, end: it.span.end, text });
            return;
        }
        walk::walk_object_property(self, it);
    }

    fn visit_if_statement(&mut self, it: &IfStatement<'a>) {
        let truth = self.static_truth(&it.test);
        if truth.is_some() {
            self.visit_expression(&it.test);
        }
        match truth {
            Some(true) => self.visit_statement(&it.consequent),
            Some(false) => {
                if let Some(alt) = &it.alternate {
                    self.visit_statement(alt)
                }
            }
            None => walk::walk_if_statement(self, it),
        }
    }

    fn visit_conditional_expression(&mut self, it: &ConditionalExpression<'a>) {
        let truth = self.static_truth(&it.test);
        if truth.is_some() {
            self.visit_expression(&it.test);
        }
        match truth {
            Some(true) => self.visit_expression(&it.consequent),
            Some(false) => self.visit_expression(&it.alternate),
            None => walk::walk_conditional_expression(self, it),
        }
    }

    fn visit_expression(&mut self, it: &Expression<'a>) {
        if let Some((id, b, chain)) = self.member_chain(it)
            && self.chained.insert(id.span.start)
        {
            self.uses.push((b, chain));
        }
        if self.is_node_env(it) {
            self.edits.push(Edit { start: it.span().start, end: it.span().end, text: format!("\"{}\"", self.input.mode.as_str()) });
            return;
        }
        if let Expression::StaticMemberExpression(m) = it
            && matches!(m.object, Expression::ImportMeta(_))
        {
            let text = match m.property.name.as_str() {
                "env" => Some(format!("({})", self.env_expr)),
                "dir" | "dirname" => Some(format!("({})", self.meta.dir)),
                "path" | "filename" => Some(format!("({})", self.meta.path)),
                "url" => Some(format!("({})", self.meta.url)),
                _ => None,
            };
            if let Some(text) = text {
                self.edits.push(Edit { start: m.span.start, end: m.span.end, text });
                return;
            }
        }
        if let Expression::ImportMeta(meta) = it {
            self.meta_used = true;
            self.edits.push(Edit { start: meta.span.start, end: meta.span.end, text: "__stellaImportMeta".into() });
            return;
        }
        walk::walk_expression(self, it);
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        if let Expression::StringLiteral(s) = &it.source
            && it.options.is_none()
        {
            self.edits.push(Edit { start: it.span.start, end: it.source.span().start, text: format!("{}.dynamic(", self.require_name) });
            self.dynamic.push((s.span, s.value.display().to_string(), SpecKind::Dynamic));
            return;
        }
        if self.input.target.is_some_and(crate::embedded_vm) {
            self.edits.push(Edit { start: it.span.start, end: it.source.span().start, text: "__stellaImport(".into() });
        }
        walk::walk_import_expression(self, it);
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        if let Expression::Identifier(callee) = &it.callee
            && self.is_unresolved(callee, "require")
            && it.arguments.len() == 1
            && let Argument::StringLiteral(s) = &it.arguments[0]
        {
            self.require_calls.push((s.span, s.value.display().to_string(), SpecKind::Require));
            return;
        }
        if self.component_callee(&it.callee)
            && let Some(Argument::Identifier(arg)) = it.arguments.first()
            && self.names.iter().any(|n| n == arg.name.as_str())
            && arg.reference_id.get().and_then(|r| self.scoping.get_reference(r).symbol_id()).is_some_and(|s| self.scoping.symbol_scope_id(s) == self.scoping.root_scope_id())
        {
            self.visit_callee(&it.callee);
            self.edits.push(Edit { start: arg.span.start, end: arg.span.start, text: format!("{}.component(", self.require_name) });
            self.edits.push(Edit { start: arg.span.end, end: arg.span.end, text: format!(", \"{}\")", arg.name) });
            for a in it.arguments.iter().skip(1) {
                self.visit_argument(a);
            }
            return;
        }
        self.visit_callee(&it.callee);
        if let Some(t) = &it.type_arguments {
            self.visit_ts_type_parameter_instantiation(t);
        }
        for a in &it.arguments {
            self.visit_argument(a);
        }
    }

    fn visit_tagged_template_expression(&mut self, it: &TaggedTemplateExpression<'a>) {
        self.visit_callee(&it.tag);
        if let Some(t) = &it.type_arguments {
            self.visit_ts_type_parameter_instantiation(t);
        }
        self.visit_template_literal(&it.quasi);
    }
}