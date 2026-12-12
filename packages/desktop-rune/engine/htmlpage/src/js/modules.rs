//! Link standard ES modules for the page's Hermes VM, not the desktop app's
//! CommonJS registry. In particular there is no package search, host `require`,
//! path from a source map, network fetch, or cache shared between documents.
use super::{Control, JsError, Module, Value, host};
use crate::policy::{Allowed, Dest};
use oxc::allocator::Allocator;
use oxc::ast::{AstKind, ast::*};
use oxc::parser::Parser;
use oxc::semantic::SemanticBuilder;
use oxc::span::{GetSpan, SourceType, Span};
use std::collections::{HashMap, HashSet};
use url::Url;

pub(super) fn install(ctl: &mut Control) -> Result<super::FnId, String> {
    let f = ctl
        .load_unit(None, "stella:modules.js", include_bytes!("modules.js"))
        .map_err(|e| format!("module loader: {e}"))?
        .ok_or("missing module loader")?;
    super::ST.with_borrow_mut(|s| s.modules = Some(f));
    Ok(f)
}

pub(super) fn natives(m: Module, dedicated: bool) -> Module {
    m.sync("compileModule", move |_, args| {
        let source = match args.opt_string(1)? {
            Some(inline) => inline,
            None => read_module(&args.string(0)?, dedicated)?,
        };
        let limit = if dedicated {
            super::worker::MAX_SCRIPT
        } else {
            crate::net::MAX_BYTES as usize
        };
        if source.len() > limit {
            return Err(JsError::range_error("module too large"));
        }
        compile(source.trim_start_matches('\u{feff}')).map(Value::String)
    })
    .sync("moduleDone", |_, args| {
        let id = args.f64(0)?;
        let ok = args.bool(1)?;
        if let Some(c) = host::ctx() {
            c.runner.post(Box::new(move || {
                super::call(vec!["scriptdone".into(), id.into(), ok.into()]);
            }));
        }
        Ok(Value::Undefined)
    })
}

/// An embedded JS module is source in the document, not a request. Do not
/// enable Dest::Script (or fetch, CSS, etc.) for a standalone page. A local
/// document can additionally import JS files in its already-granted folder.
fn read_module(raw: &str, dedicated: bool) -> Result<String, JsError> {
    if dedicated && raw.len() > super::worker::MAX_SCRIPT * 3 + 1024 {
        return Err(JsError::range_error("Worker module URL too large"));
    }
    let url = Url::parse(raw).map_err(|_| JsError::type_error("invalid module URL"))?;
    let denied = || {
        JsError::type_error(if dedicated {
            "Worker modules must be embedded JavaScript"
        } else {
            "module must be embedded JavaScript or an allowed local JS file"
        })
    };
    let bytes = match url.scheme() {
        "data" => {
            if raw.len() > 2 * crate::net::MAX_BYTES as usize {
                return Err(JsError::range_error("module URL too large"));
            }
            let data = data_url::DataUrl::process(raw).map_err(|_| denied())?;
            let mime = data.mime_type();
            if !matches!(mime.type_.as_str(), "text" | "application")
                || !matches!(mime.subtype.as_str(), "javascript" | "ecmascript" | "x-javascript")
            {
                return Err(denied());
            }
            data.decode_to_vec().map_err(|_| denied())?.0
        }
        "file" if !dedicated => {
            let c = host::ctx().ok_or_else(denied)?;
            let Ok(Allowed::File(path)) = c.policy.check(&url, Dest::Script) else {
                return Err(denied());
            };
            if !path.extension().is_some_and(|ext| ext == "js" || ext == "mjs") {
                return Err(denied());
            }
            super::load(url, Dest::Script)
                .recv_timeout(super::Duration::from_secs(20))
                .map_err(|_| denied())?
                .map_err(|_| denied())?
        }
        _ => return Err(denied()),
    };
    String::from_utf8(bytes).map_err(|_| JsError::type_error("module must be UTF-8"))
}

fn quote(name: &str) -> String {
    serde_json::to_string(name).unwrap()
}

/// Use the parser's byte ranges, never text matches in literals/comments.
fn splice(source: &str, mut edits: Vec<(Span, String)>, mut out: String) -> String {
    edits.sort_by_key(|(span, _)| (span.start, span.end));
    let mut pos = 0;
    for (span, text) in edits {
        out.push_str(&source[pos..span.start as usize]);
        out.push_str(&text);
        pos = span.end as usize;
    }
    out.push_str(&source[pos..]);
    out
}

/// Classic scripts still execute at global scope with their original URL.
/// Only ones that can contain dynamic import expressions need the parser.
pub(super) fn classic(code: &[u8], base: &str) -> Option<String> {
    let source = std::str::from_utf8(code).ok()?;
    if !source
        .match_indices("import")
        .any(|(i, _)| source[i + 6..].trim_start().starts_with(['(', '/']))
    {
        return None;
    }
    let arena = Allocator::default();
    let parsed = Parser::new(&arena, source, SourceType::script()).parse();
    let imports = &parsed.module_record.dynamic_imports;
    if imports.is_empty() || parsed.fatal_error {
        return None;
    }
    let replacement = format!("__htmlImportFrom({})", quote(base));
    if replacement.len().saturating_mul(imports.len()) > crate::net::MAX_BYTES as usize {
        return None;
    }
    let edits = imports
        .iter()
        .map(|i| (Span::new(i.span.start, i.span.start + 6), replacement.clone()))
        .collect();
    Some(splice(source, edits, String::new()))
}

fn syntax(msg: impl Into<String>) -> JsError {
    JsError::named("SyntaxError", msg)
}

/// Emit one strict async factory. The first await is the link/evaluation
/// boundary: getters and hoisted functions already exist throughout a cycle,
/// but no module body runs before its graph has been checked. Keep imported
/// reads live, including when a local shadows an import or re-exports it.
fn compile(source: &str) -> Result<String, JsError> {
    let arena = Allocator::default();
    let parsed = Parser::new(&arena, source, SourceType::mjs()).parse();
    if let Some(d) = parsed.diagnostics.first() {
        return Err(syntax(d.message.to_string()));
    }
    let program = parsed.program;
    let analysis = SemanticBuilder::new()
        .with_build_nodes(true)
        .with_check_syntax_error(true)
        .build(&program);
    if let Some(d) = analysis.diagnostics.first() {
        return Err(syntax(d.message.to_string()));
    }
    let semantic = analysis.semantic;
    let scope = semantic.scoping();
    let mut taken: HashSet<_> = scope.symbol_names().map(str::to_owned).collect();
    taken.extend(scope.root_unresolved_references().keys().map(|name| name.to_string()));
    let fresh = |prefix: &str| (0..).map(|i| format!("{prefix}{i}")).find(|name| !taken.contains(name)).unwrap();
    let ctx = fresh("$esm");
    let default = fresh("$default");
    let mut edits = Vec::new();
    if let Some(hashbang) = &program.hashbang {
        edits.push((hashbang.span, String::new()));
    }
    for i in &parsed.module_record.dynamic_imports {
        edits.push((Span::new(i.span.start, i.span.start + 6), format!("{ctx}.import")));
    }
    for span in &parsed.module_record.import_metas {
        edits.push((*span, format!("{ctx}.meta")));
    }
    let mut expansion = 0usize;
    let mut requests = Vec::new();
    let mut checks = Vec::new();
    let mut stars = Vec::new();
    let mut imports = HashMap::new();
    let mut exports = Vec::new();
    let attributes = || syntax("only JavaScript modules without attributes are supported");
    for stmt in &program.body {
        let i = requests.len();
        match stmt {
            Statement::ImportDeclaration(d) => {
                if d.with_clause.is_some() || d.phase.is_some() {
                    return Err(attributes());
                }
                requests.push(d.source.value.display().to_string());
                edits.push((d.span, String::new()));
                for s in d.specifiers.iter().flatten() {
                    let (local, name) = match s {
                        ImportDeclarationSpecifier::ImportSpecifier(s) => (&s.local, Some(s.imported.name().to_string())),
                        ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => (&s.local, Some("default".into())),
                        ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => (&s.local, None),
                    };
                    let mut expr = format!("{ctx}.deps[{i}]");
                    if let Some(name) = name {
                        expr.push_str(&format!("[{}]", quote(&name)));
                        checks.push((i, name));
                    }
                    imports.insert(local.name.to_string(), expr.clone());
                    let id = local.symbol_id.get().ok_or_else(|| syntax("missing import binding"))?;
                    for r in semantic.symbol_references(id) {
                        let parent = semantic.nodes().parent_kind(r.node_id());
                        if matches!(parent, AstKind::ExportSpecifier(_)) {
                            continue;
                        }
                        // Reads are not method calls. In strict code a write to
                        // the read-only namespace or dependency slot must throw.
                        let text = match parent {
                            AstKind::ObjectProperty(p) if p.shorthand => format!("{}:{expr}", local.name),
                            _ if r.is_write() => expr.clone(),
                            _ => format!("(0,{expr})"),
                        };
                        // A long imported name used via a one-letter alias many times
                        // must not expand into an unbounded amount of generated code.
                        expansion = expansion.saturating_add(text.len());
                        if expansion > crate::net::MAX_BYTES as usize {
                            return Err(JsError::range_error("module expansion too large"));
                        }
                        edits.push((semantic.reference_span(r), text));
                    }
                }
            }
            Statement::ExportNamedDeclaration(d) => {
                edits.push((d.span, String::new()));
                for s in &d.specifiers {
                    exports.push((s.exported.name().to_string(), s.local.name().to_string()));
                }
            }
            Statement::ExportFromDeclaration(d) => {
                if d.with_clause.is_some() {
                    return Err(attributes());
                }
                requests.push(d.source.value.display().to_string());
                edits.push((d.span, String::new()));
                for s in &d.specifiers {
                    let name = s.local.name().to_string();
                    exports.push((s.exported.name().to_string(), format!("{ctx}.deps[{i}][{}]", quote(&name))));
                    checks.push((i, name));
                }
            }
            Statement::ExportAllDeclaration(d) => {
                if d.with_clause.is_some() {
                    return Err(attributes());
                }
                requests.push(d.source.value.display().to_string());
                edits.push((d.span, String::new()));
                if let Some(name) = &d.exported {
                    exports.push((name.name().to_string(), format!("{ctx}.deps[{i}]")));
                } else {
                    stars.push(i);
                }
            }
            Statement::ExportDeclaration(d) => {
                edits.push((Span::new(d.span.start, d.declaration.span().start), String::new()));
                let mut add = |id: &BindingIdentifier| exports.push((id.name.to_string(), id.name.to_string()));
                match &d.declaration {
                    Declaration::VariableDeclaration(v) => {
                        for item in &v.declarations {
                            for id in item.id.get_binding_identifiers() {
                                add(id);
                            }
                        }
                    }
                    Declaration::FunctionDeclaration(f) => {
                        if let Some(id) = &f.id {
                            add(id);
                        }
                    }
                    Declaration::ClassDeclaration(c) => {
                        if let Some(id) = &c.id {
                            add(id);
                        }
                    }
                    _ => return Err(syntax("unsupported module declaration")),
                }
            }
            Statement::ExportDefaultDeclaration(d) => {
                let span = d.declaration.span();
                let name = match &d.declaration {
                    ExportDefaultDeclarationKind::FunctionDeclaration(f) => f.id.as_ref(),
                    ExportDefaultDeclarationKind::ClassDeclaration(c) => c.id.as_ref(),
                    _ => None,
                };
                let prefix = if let Some(id) = name {
                    exports.push(("default".into(), id.name.to_string()));
                    String::new()
                } else {
                    exports.push(("default".into(), default.clone()));
                    if matches!(
                        &d.declaration,
                        ExportDefaultDeclarationKind::FunctionDeclaration(_) | ExportDefaultDeclarationKind::ClassDeclaration(_)
                    ) {
                        edits.push((Span::new(span.end, span.end), ";".into()));
                    }
                    format!("const {default}=")
                };
                edits.push((Span::new(d.span.start, span.start), prefix));
            }
            _ => {}
        }
    }
    let nodes = semantic.nodes();
    let top_level_await = nodes.iter_enumerated().any(|(id, node)| {
        (matches!(node.kind(), AstKind::AwaitExpression(_)) || matches!(node.kind(), AstKind::ForOfStatement(s) if s.r#await))
            && !nodes.ancestor_kinds(id).any(|ancestor| ancestor.is_function_like())
    });
    let data = serde_json::to_string(&(requests, checks, stars, top_level_await)).unwrap();
    let mut head = format!("[{data},async function({ctx}){{\"use strict\";\n");
    for (name, local) in exports {
        let expr = imports.get(&local).unwrap_or(&local);
        head.push_str(&format!("{ctx}.export({},()=>{expr});\n", quote(&name)));
        if head.len() > crate::net::MAX_BYTES as usize {
            return Err(JsError::range_error("module too large"));
        }
    }
    head.push_str(&format!("await {ctx}.ready;\n"));
    let mut code = splice(source, edits, head);
    code.push_str("\n}]");
    Ok(code)
}
