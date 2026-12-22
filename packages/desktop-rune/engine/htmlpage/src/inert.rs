//! Fast-skip for large inert `<script type="…">` data blocks (such as base64 audio or binary blobs).
//!
//! HTML5 tokenizes non-JS `<script>` bodies character-by-character in script-data state even though
//! they are never executed or laid out (`script { display: none }`). When a document embeds megabytes
//! of inert data inside `<script type="audio/mpeg">` or `<script type="application/octet-stream">`,
//! extracting those bodies ahead of [`crate::check::scan`] and `html5ever` and placing the raw text
//! back onto the parsed `<script>` DOM text nodes (including inside `<template>` fragments and `<svg>`)
//! avoids multi-second regex and tokenizer scans while leaving `el.textContent` and attributes identical.

use std::borrow::Cow;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use blitz_dom::{BaseDocument, NodeData, NodeId};

const MIN_DOC_BYTES: usize = 16 * 1024;
const MIN_BLOCK_BYTES: usize = 8 * 1024;

static NEXT_NONCE: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub(crate) struct InertScripts {
    prefix: String,
    blobs: Vec<String>,
}

impl InertScripts {
    pub(crate) fn is_empty(&self) -> bool {
        self.blobs.is_empty()
    }
}

fn fresh_prefix(html: &str) -> String {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
    let mut seq = NEXT_NONCE.fetch_add(1, Ordering::Relaxed) ^ nanos.rotate_left(17);
    loop {
        let candidate = format!("__stella_inert_{seq:016x}_");
        if !html.contains(&candidate) {
            return candidate;
        }
        seq = seq.wrapping_add(0x9e37_79b9_7f4a_7c15);
    }
}

fn trim_ascii(mut s: &[u8]) -> &[u8] {
    while let Some(&first) = s.first() {
        if first.is_ascii_whitespace() {
            s = &s[1..];
        } else {
            break;
        }
    }
    while let Some(&last) = s.last() {
        if last.is_ascii_whitespace() {
            s = &s[..s.len() - 1];
        } else {
            break;
        }
    }
    s
}

/// Only pure data MIME types are fast-skipped. Template and markup types (`text/*`, `image/svg+xml`,
/// `*template*`, `*html*`, `*xml*`) stay in the HTML so [`crate::check::scan`] still judges `<video>`,
/// `<iframe>`, `<audio controls>`, and SVG `var()` paints inside template blocks.
fn is_inert_data_script_type(raw_type: &[u8]) -> bool {
    if raw_type.contains(&b'&') {
        return false;
    }
    let trimmed = trim_ascii(raw_type);
    let essence = trim_ascii(trimmed.split(|&b| b == b';').next().unwrap_or(b""));
    if essence.is_empty()
        || contains_ascii_icase(essence, b"template")
        || contains_ascii_icase(essence, b"html")
        || contains_ascii_icase(essence, b"xml")
        || contains_ascii_icase(essence, b"svg")
    {
        return false;
    }
    let Some(slash) = essence.iter().position(|&b| b == b'/') else {
        return false;
    };
    let (major, sub) = (&essence[..slash], &essence[slash + 1..]);
    if sub.is_empty() {
        return false;
    }
    if major.eq_ignore_ascii_case(b"audio")
        || major.eq_ignore_ascii_case(b"video")
        || major.eq_ignore_ascii_case(b"font")
        || major.eq_ignore_ascii_case(b"image")
    {
        return true;
    }
    if major.eq_ignore_ascii_case(b"application") {
        return sub.eq_ignore_ascii_case(b"octet-stream")
            || sub.eq_ignore_ascii_case(b"wasm")
            || sub.eq_ignore_ascii_case(b"ogg")
            || sub.eq_ignore_ascii_case(b"mp4")
            || sub.eq_ignore_ascii_case(b"pdf")
            || sub.eq_ignore_ascii_case(b"zip")
            || sub.eq_ignore_ascii_case(b"gzip")
            || sub.eq_ignore_ascii_case(b"zstd")
            || sub.eq_ignore_ascii_case(b"base64")
            || sub.eq_ignore_ascii_case(b"json")
            || sub.eq_ignore_ascii_case(b"ld+json");
    }
    false
}

#[inline]
fn is_tag_end_delim(b: u8) -> bool {
    matches!(b, b'\t' | b'\n' | b'\x0c' | b'\r' | b' ' | b'/' | b'>')
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn contains_ascii_icase(haystack: &[u8], needle_lower: &[u8]) -> bool {
    let first = needle_lower[0];
    let first_upper = first.to_ascii_uppercase();
    let len = needle_lower.len();
    if haystack.len() < len {
        return false;
    }
    let mut i = 0;
    let limit = haystack.len() - len;
    while i <= limit {
        let b = haystack[i];
        if (b == first || b == first_upper) && haystack[i..i + len].eq_ignore_ascii_case(needle_lower) {
            return true;
        }
        i += 1;
    }
    false
}

/// Finds `</tag` followed by a valid HTML5 end-tag delimiter, returning `(close_tag_start, after_close_gt)`.
fn find_rawtext_close(bytes: &[u8], from: usize, tag_lower: &[u8]) -> Option<(usize, usize)> {
    let need = 2 + tag_lower.len() + 1;
    if bytes.len() < from + need {
        return None;
    }
    let mut pos = from;
    let limit = bytes.len() - need;
    while pos <= limit {
        let rel = bytes[pos..=limit].iter().position(|&b| b == b'<')?;
        let at = pos + rel;
        if bytes[at + 1] == b'/'
            && bytes[at + 2..at + 2 + tag_lower.len()].eq_ignore_ascii_case(tag_lower)
            && is_tag_end_delim(bytes[at + 2 + tag_lower.len()])
        {
            let after_name = at + 2 + tag_lower.len();
            let gt_rel = bytes[after_name..].iter().position(|&b| b == b'>')?;
            return Some((at, after_name + gt_rel + 1));
        }
        pos = at + 1;
    }
    None
}

/// Scans an opening tag's attributes from `attr_start` up to unquoted `>`.
/// Returns `(after_gt, self_closing, has_src, first_type_value)`.
fn scan_open_tag<'a>(bytes: &'a [u8], mut i: usize) -> Option<(usize, bool, bool, Option<&'a [u8]>)> {
    let mut self_closing = false;
    let mut has_src = false;
    let mut first_type: Option<&'a [u8]> = None;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            self_closing = false;
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        if bytes[i] == b'/' {
            self_closing = true;
            i += 1;
            continue;
        }
        if bytes[i] == b'>' {
            return Some((i + 1, self_closing, has_src, first_type));
        }
        self_closing = false;
        let name_start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && !matches!(bytes[i], b'=' | b'/' | b'>') {
            i += 1;
        }
        let name = &bytes[name_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut val: Option<&'a [u8]> = None;
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= bytes.len() {
                return None;
            }
            if bytes[i] == b'"' || bytes[i] == b'\'' {
                let q = bytes[i];
                i += 1;
                let v_start = i;
                let end_rel = bytes[i..].iter().position(|&b| b == q)?;
                val = Some(&bytes[v_start..i + end_rel]);
                i += end_rel + 1;
            } else {
                let v_start = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
                val = Some(&bytes[v_start..i]);
            }
        }
        if name.eq_ignore_ascii_case(b"src") {
            has_src = true;
        } else if name.eq_ignore_ascii_case(b"type") && first_type.is_none() {
            first_type = Some(val.unwrap_or(b""));
        }
    }
    None
}

/// Finds the byte ranges `(body_start, body_end)` of large inert data `<script type="…">` blocks.
fn find_inert_ranges(html: &str) -> Vec<(usize, usize)> {
    let bytes = html.as_bytes();
    if bytes.len() < MIN_DOC_BYTES || !contains_ascii_icase(bytes, b"<script") {
        return Vec::new();
    }
    let mut ranges = Vec::new();
    let mut foreign_depth: usize = 0;
    let mut i = 0;
    while i < bytes.len() {
        let Some(rel) = bytes[i..].iter().position(|&b| b == b'<') else { break };
        let lt = i + rel;
        if lt + 2 >= bytes.len() {
            break;
        }
        if bytes[lt..].starts_with(b"<!--") {
            match find_subslice(&bytes[lt + 4..], b"-->") {
                Some(end) => i = lt + 4 + end + 3,
                None => break,
            }
            continue;
        }
        let next = bytes[lt + 1];
        if next == b'/' {
            let mut end_name = lt + 2;
            while end_name < bytes.len() && (bytes[end_name].is_ascii_alphanumeric() || bytes[end_name] == b'-') {
                end_name += 1;
            }
            let close_tag = &bytes[lt + 2..end_name];
            if (close_tag.eq_ignore_ascii_case(b"svg") || close_tag.eq_ignore_ascii_case(b"math"))
                && end_name < bytes.len()
                && is_tag_end_delim(bytes[end_name])
            {
                foreign_depth = foreign_depth.saturating_sub(1);
            }
            match bytes[lt + 2..].iter().position(|&b| b == b'>') {
                Some(end) => i = lt + 2 + end + 1,
                None => break,
            }
            continue;
        }
        if next == b'!' || next == b'?' {
            match bytes[lt + 2..].iter().position(|&b| b == b'>') {
                Some(end) => i = lt + 2 + end + 1,
                None => break,
            }
            continue;
        }
        if !next.is_ascii_alphabetic() {
            i = lt + 1;
            continue;
        }
        let mut name_end = lt + 2;
        while name_end < bytes.len() && (bytes[name_end].is_ascii_alphanumeric() || bytes[name_end] == b'-') {
            name_end += 1;
        }
        let tag = &bytes[lt + 1..name_end];
        if name_end < bytes.len() && !is_tag_end_delim(bytes[name_end]) {
            i = name_end;
            continue;
        }
        let Some((body_start, self_closing, has_src, first_type)) = scan_open_tag(bytes, name_end) else { break };
        if tag.eq_ignore_ascii_case(b"svg") || tag.eq_ignore_ascii_case(b"math") {
            if !self_closing {
                foreign_depth += 1;
            }
            i = body_start;
            continue;
        }
        if tag.eq_ignore_ascii_case(b"script") {
            if foreign_depth > 0 && self_closing {
                i = body_start;
                continue;
            }
            let Some((body_end, close_end)) = find_rawtext_close(bytes, body_start, b"script") else { break };
            let body = &bytes[body_start..body_end];
            // A nested `<script` inside `<!--` enters HTML5's double-escaped script state; bail out conservatively.
            if contains_ascii_icase(body, b"<script") {
                break;
            }
            // In `<svg>` / `<math>` foreign content, `<script>` is not tokenized in HTML script-data state,
            // so `<` (child tags / CDATA) and `&` (character references) parse differently; only extract pure
            // entity/tag-free text there, while restoring across all namespaces below.
            let foreign_clean = foreign_depth == 0 || !body.iter().any(|&b| b == b'<' || b == b'&');
            if body.len() >= MIN_BLOCK_BYTES
                && !has_src
                && foreign_clean
                && first_type.is_some_and(is_inert_data_script_type)
                && !body.iter().any(|&b| b == b'\r' || b == 0)
            {
                let close_tail = trim_ascii(&bytes[body_end + "</script".len()..close_end - 1]);
                if close_tail.is_empty() {
                    ranges.push((body_start, body_end));
                }
            }
            i = close_end;
        } else if tag.eq_ignore_ascii_case(b"style")
            || tag.eq_ignore_ascii_case(b"textarea")
            || tag.eq_ignore_ascii_case(b"title")
            || tag.eq_ignore_ascii_case(b"xmp")
        {
            if foreign_depth > 0 && self_closing {
                i = body_start;
                continue;
            }
            let lower: Vec<u8> = tag.iter().map(u8::to_ascii_lowercase).collect();
            match find_rawtext_close(bytes, body_start, &lower) {
                Some((_, close_end)) => i = close_end,
                None => break,
            }
        } else {
            i = body_start;
        }
    }
    ranges
}

/// Extracts large inert `<script>` bodies before scanning and parsing, returning the compact HTML
/// and the extracted bodies for [`restore`].
pub(crate) fn extract(html: String) -> (String, InertScripts) {
    let ranges = find_inert_ranges(&html);
    if ranges.is_empty() {
        return (html, InertScripts::default());
    }
    let prefix = fresh_prefix(&html);
    let removed: usize = ranges.iter().map(|(s, e)| e - s).sum();
    let mut out = String::with_capacity(html.len().saturating_sub(removed) + ranges.len() * (prefix.len() + 12));
    let mut blobs = Vec::with_capacity(ranges.len());
    let mut last = 0;
    for (idx, (start, end)) in ranges.into_iter().enumerate() {
        out.push_str(&html[last..start]);
        out.push_str(&prefix);
        out.push_str(&idx.to_string());
        out.push_str("__");
        blobs.push(html[start..end].to_owned());
        last = end;
    }
    out.push_str(&html[last..]);
    drop(html);
    (out, InertScripts { prefix, blobs })
}

/// Strips large inert `<script>` bodies for [`crate::check::scan`] without keeping them.
pub(crate) fn strip_for_scan(html: &str) -> Cow<'_, str> {
    let ranges = find_inert_ranges(html);
    if ranges.is_empty() {
        return Cow::Borrowed(html);
    }
    let removed: usize = ranges.iter().map(|(s, e)| e - s).sum();
    let mut out = String::with_capacity(html.len().saturating_sub(removed));
    let mut last = 0;
    for (start, end) in ranges {
        out.push_str(&html[last..start]);
        last = end;
    }
    out.push_str(&html[last..]);
    Cow::Owned(out)
}

fn parse_placeholder(text: &str, prefix: &str, count: usize) -> Option<usize> {
    let rest = text.strip_prefix(prefix)?;
    let num = rest.strip_suffix("__")?;
    let idx = num.parse::<usize>().ok()?;
    (idx < count).then_some(idx)
}

/// Restores extracted inert `<script>` bodies onto their parsed DOM text nodes without copying,
/// traversing `<template>` `DocumentFragment` subtrees (`template_contents`) and all namespaces (`html`, `svg`).
pub(crate) fn restore(doc: &mut BaseDocument, mut inert: InertScripts) {
    if inert.is_empty() {
        return;
    }
    let count = inert.blobs.len();
    let mut targets: Vec<(NodeId, usize)> = Vec::with_capacity(count);
    let mut stack = vec![doc.root_node().id];
    while let Some(id) = stack.pop() {
        let Some(node) = doc.get_node(id) else { continue };
        stack.extend(node.children.iter().copied());
        if let Some(el) = node.element_data()
            && let Some(tpl_id) = el.template_contents
        {
            stack.push(tpl_id);
        }
        if let NodeData::Text(text) = &node.data
            && let Some(idx) = parse_placeholder(&text.content, &inert.prefix, count)
        {
            targets.push((id, idx));
        }
    }
    for (text_id, idx) in targets {
        let blob = std::mem::take(&mut inert.blobs[idx]);
        if let Some(node) = doc.get_node_mut(text_id)
            && let NodeData::Text(text) = &mut node.data
        {
            text.content = blob;
        }
    }
}