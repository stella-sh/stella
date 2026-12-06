use serde::Serialize;

/// The hook calls of one factory, whole and per top-level declaration: what `ui-registry.ts` compares on a swap
/// to keep component state, so it never needs the module's source text.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Hooks {
    pub all: String,
    pub decls: Vec<(String, String)>,
}

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_ident(b: u8) -> bool {
    is_word(b) || b == b'$'
}

/// `/\buse[A-Z][\w$]*\s*\(/g` over `text`, matches joined by ",".
fn hook_calls(text: &str) -> String {
    let s = text.as_bytes();
    let mut out: Vec<&str> = Vec::new();
    let mut i = 0;
    while i + 4 < s.len() {
        if &s[i..i + 3] == b"use" && (i == 0 || !is_word(s[i - 1])) && s[i + 3].is_ascii_uppercase() {
            let mut j = i + 4;
            while j < s.len() && is_ident(s[j]) {
                j += 1;
            }
            while j < s.len() && s[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < s.len() && s[j] == b'(' {
                out.push(&text[i..=j]);
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    out.join(",")
}

/// The name a top-level declaration line declares: `^<indent>(export )?(async )?(function\*? |var |let |const |class )([\w$]+)`.
fn declared_at(line: &str, indent: &str) -> Option<String> {
    let mut rest = line.strip_prefix(indent)?;
    rest = rest.strip_prefix("export ").unwrap_or(rest);
    rest = rest.strip_prefix("async ").unwrap_or(rest);
    rest = ["function ", "function* ", "var ", "let ", "const ", "class "].iter().find_map(|k| rest.strip_prefix(k))?;
    let n = rest.bytes().take_while(|&b| is_ident(b)).count();
    (n > 0).then(|| rest[..n].to_string())
}

pub fn hooks_of(source: &str) -> Option<Hooks> {
    let all = hook_calls(source);
    if all.is_empty() {
        return None;
    }
    let body = source.find('{').map_or(0, |i| i + 1);
    let tail = &source[body..];
    let indent = tail.find(|c: char| !c.is_whitespace()).map_or("", |first| {
        let start = tail[..first].rfind(|c: char| c != ' ' && c != '\t').map_or(0, |i| i + 1);
        &tail[start..first]
    });
    let mut starts: Vec<(String, usize)> = vec![(String::new(), 0)];
    let mut at = 0;
    for line in source.split_inclusive('\n') {
        if let Some(name) = declared_at(line, indent) {
            starts.push((name, at));
        }
        at += line.len();
    }
    let mut decls: Vec<(String, String)> = Vec::new();
    for (n, (name, start)) in starts.iter().enumerate() {
        let end = starts.get(n + 1).map_or(source.len(), |s| s.1);
        let calls = hook_calls(&source[*start..end]);
        match decls.iter_mut().find(|(d, _)| d == name) {
            Some((_, prev)) => {
                prev.push(';');
                prev.push_str(&calls);
            }
            None => decls.push((name.clone(), calls)),
        }
    }
    Some(Hooks { all, decls })
}
