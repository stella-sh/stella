use std::collections::HashMap;

use oxc::ast::ast::*;
use oxc::ast_visit::{Visit, walk};
use oxc::semantic::{Scoping, SymbolId};
use serde::Serialize;

/// The hook calls of one module, whole and per top-level declaration, in call order: what `ui-registry.ts` compares
/// on a swap to decide which component families keep their state.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Hooks {
    pub all: String,
    pub decls: Vec<(String, String)>,
}

fn is_hook(name: &str) -> bool {
    name.len() > 3 && name.starts_with("use") && name.as_bytes()[3].is_ascii_uppercase()
}

/// Local bindings that are hooks under another name: named imports (`import { useState as s }`) and destructured
/// keys (`const { useFoo: foo } = …`), by symbol.
struct Aliases {
    names: HashMap<SymbolId, String>,
}

impl<'a> Visit<'a> for Aliases {
    fn visit_import_specifier(&mut self, it: &ImportSpecifier<'a>) {
        if let Some(symbol) = it.local.symbol_id.get() {
            self.names.insert(symbol, it.imported.name().to_string());
        }
    }

    fn visit_binding_property(&mut self, it: &BindingProperty<'a>) {
        if let Some(key) = it.key.static_name()
            && let Some(key) = key.as_str()
            && is_hook(key)
            && let BindingPattern::BindingIdentifier(local) = &it.value
            && let Some(symbol) = local.symbol_id.get()
        {
            self.names.insert(symbol, key.to_string());
        }
        walk::walk_binding_property(self, it);
    }
}

struct Calls<'s, 'n> {
    scoping: &'s Scoping,
    aliases: &'n HashMap<SymbolId, String>,
    calls: Vec<String>,
}

impl<'a> Visit<'a> for Calls<'_, '_> {
    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        let name = match it.callee.without_parentheses() {
            Expression::Identifier(id) => {
                let symbol = id.reference_id.get().and_then(|r| self.scoping.get_reference(r).symbol_id());
                Some(symbol.and_then(|s| self.aliases.get(&s).cloned()).unwrap_or_else(|| id.name.to_string()))
            }
            Expression::StaticMemberExpression(m) => Some(m.property.name.to_string()),
            _ => None,
        };
        if let Some(name) = name.filter(|n| is_hook(n)) {
            self.calls.push(name);
        }
        walk::walk_call_expression(self, it);
    }
}

enum Part<'p, 'a> {
    Declarator(&'p VariableDeclarator<'a>),
    Statement(&'p Statement<'a>),
}

fn declaration_parts<'p, 'a>(stmt: &'p Statement<'a>) -> Vec<(String, Part<'p, 'a>)> {
    let declaration = match stmt {
        Statement::ExportDeclaration(e) => Some(&e.declaration),
        _ => stmt.as_declaration(),
    };
    match declaration {
        Some(Declaration::VariableDeclaration(v)) => v
            .declarations
            .iter()
            .map(|d| {
                let name = d.id.get_identifier_name().map(|n| n.to_string()).unwrap_or_default();
                (name, Part::Declarator(d))
            })
            .collect(),
        Some(Declaration::FunctionDeclaration(f)) => vec![(f.id.as_ref().map(|i| i.name.to_string()).unwrap_or_default(), Part::Statement(stmt))],
        Some(Declaration::ClassDeclaration(k)) => vec![(k.id.as_ref().map(|i| i.name.to_string()).unwrap_or_default(), Part::Statement(stmt))],
        _ => {
            let name = match stmt {
                Statement::ExportDefaultDeclaration(d) => match &d.declaration {
                    ExportDefaultDeclarationKind::FunctionDeclaration(f) => f.id.as_ref().map_or("default".to_string(), |i| i.name.to_string()),
                    ExportDefaultDeclarationKind::ClassDeclaration(k) => k.id.as_ref().map_or("default".to_string(), |i| i.name.to_string()),
                    _ => "default".to_string(),
                },
                _ => String::new(),
            };
            vec![(name, Part::Statement(stmt))]
        }
    }
}

/// The module's hook calls, resolved through imports and destructuring, per top-level declaration.
pub fn collect(program: &Program, scoping: &Scoping) -> Option<Hooks> {
    let mut aliases = Aliases { names: HashMap::new() };
    aliases.visit_program(program);
    let mut decls: Vec<(String, String)> = Vec::new();
    let mut all: Vec<String> = Vec::new();
    for stmt in &program.body {
        for (name, visit) in declaration_parts(stmt) {
            let mut calls = Calls { scoping, aliases: &aliases.names, calls: Vec::new() };
            match visit {
                Part::Declarator(d) => calls.visit_variable_declarator(d),
                Part::Statement(s) => calls.visit_statement(s),
            }
            if calls.calls.is_empty() {
                continue;
            }
            let joined = calls.calls.join(",");
            all.extend(calls.calls);
            match decls.iter_mut().find(|(d, _)| *d == name) {
                Some((_, prev)) => {
                    prev.push(';');
                    prev.push_str(&joined);
                }
                None => decls.push((name, joined)),
            }
        }
    }
    (!all.is_empty()).then(|| Hooks { all: all.join(","), decls })
}