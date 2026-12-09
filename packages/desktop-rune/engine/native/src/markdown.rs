use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};

const LINE: char = '\u{E001}';
const PARA: char = '\u{E002}';

/// Escapes a leading block marker so the source renders as one inline run (block quotes, headings, list items,
/// fences, rules and ordered-list numbers stay literal text).
fn as_inline(raw: &str) -> String {
    let s = raw.trim_start();
    let b = s.as_bytes();
    let first = b.first().copied();
    let after = |i: usize| b.get(i).is_none_or(|c| c.is_ascii_whitespace());
    let hashes = b.iter().take_while(|&&c| c == b'#').count();
    let heading = (1..=6).contains(&hashes) && after(hashes);
    let bullet = matches!(first, Some(b'-' | b'+' | b'*')) && after(1);
    let ticks = b.iter().take_while(|&&c| c == b'`').count();
    let fence = ticks >= 3 && !s[ticks..].contains('`');
    let tildes = b.iter().take_while(|&&c| c == b'~').count() >= 3;
    let rule = matches!(first, Some(b'-' | b'*' | b'_')) && {
        let mut n = 0;
        let ok = s.trim_end_matches([' ', '\t']).chars().all(|c| {
            if Some(c as u8) == first {
                n += 1;
                true
            } else {
                c == ' ' || c == '\t'
            }
        });
        ok && n >= 3
    };
    if heading || first == Some(b'>') || bullet || fence || tildes || rule {
        return format!("\\{s}");
    }
    let digits = b.iter().take_while(|c| c.is_ascii_digit()).count();
    if (1..=9).contains(&digits) && matches!(b.get(digits), Some(b'.' | b')')) && after(digits + 1)
    {
        return format!("{}\\{}", &s[..digits], &s[digits..]);
    }
    s.to_string()
}

#[derive(Default)]
pub struct InlineOptions {
    pub strikethrough: bool,
}

#[derive(Default)]
pub struct PlainOptions {
    pub tables: bool,
    pub strikethrough: bool,
    pub tasklists: bool,
}

/// `markdownInlineText`: the reply text of one line as plain inline text.
pub fn inline_text(raw: &str, o: &InlineOptions) -> String {
    let mut opts = Options::empty();
    if o.strikethrough {
        opts.insert(Options::ENABLE_STRIKETHROUGH);
    }
    let source = as_inline(raw);
    let mut out = String::with_capacity(source.len());
    let mut skip = 0usize;
    for ev in Parser::new_ext(&source, opts) {
        match ev {
            Event::Start(Tag::Image { .. }) => skip += 1,
            Event::End(TagEnd::Image) => skip -= 1,
            _ if skip > 0 => {}
            Event::Text(t) | Event::Code(t) | Event::InlineHtml(t) => out.push_str(&t),
            Event::SoftBreak | Event::HardBreak => out.push('\n'),
            _ => {}
        }
    }
    out
}

/// `markdownPlainText`: paragraphs joined by a blank line, other blocks by one newline, tables as tab-separated rows.
pub fn plain_text(source: &str, o: &PlainOptions) -> String {
    let mut opts = Options::empty();
    if o.tables {
        opts.insert(Options::ENABLE_TABLES);
    }
    if o.strikethrough {
        opts.insert(Options::ENABLE_STRIKETHROUGH);
    }
    if o.tasklists {
        opts.insert(Options::ENABLE_TASKLISTS);
    }
    let mut marked = String::with_capacity(source.len() + 16);
    let mut stack: Vec<usize> = Vec::new();
    let mut skip = 0usize;
    for ev in Parser::new_ext(source, opts) {
        match ev {
            Event::Start(Tag::Image { .. }) => skip += 1,
            Event::End(TagEnd::Image) => skip -= 1,
            _ if skip > 0 => {}
            Event::Start(Tag::Paragraph) => marked.push(PARA),
            Event::End(TagEnd::Paragraph) => marked.push(PARA),
            Event::Start(Tag::Heading { .. } | Tag::List(_) | Tag::Item) => marked.push(LINE),
            Event::End(TagEnd::Heading(_) | TagEnd::List(_) | TagEnd::Item) => marked.push(LINE),
            Event::Start(Tag::CodeBlock(_) | Tag::Table(_)) => {
                marked.push(LINE);
                stack.push(marked.len());
            }
            Event::End(TagEnd::CodeBlock | TagEnd::Table) => {
                let from = stack.pop().unwrap_or(marked.len());
                if marked.len() > from && marked.ends_with('\n') {
                    marked.pop();
                }
                marked.push(LINE);
            }
            Event::Rule => {
                marked.push(LINE);
                marked.push(LINE);
            }
            Event::Start(Tag::TableHead | Tag::TableRow) => stack.push(marked.len()),
            Event::End(TagEnd::TableHead | TagEnd::TableRow) => {
                let from = stack.pop().unwrap_or(marked.len());
                if marked.len() > from && marked.ends_with('\t') {
                    marked.pop();
                }
                marked.push('\n');
            }
            Event::End(TagEnd::TableCell) => marked.push('\t'),
            Event::Text(t) | Event::Code(t) | Event::InlineHtml(t) => marked.push_str(&t),
            Event::SoftBreak | Event::HardBreak => marked.push('\n'),
            _ => {}
        }
    }
    let mut out = String::with_capacity(marked.len());
    let mut pending = 0usize;
    let mut text = String::new();
    let flush = |text: &mut String, out: &mut String, pending: &mut usize| {
        if !text.is_empty() {
            if !out.is_empty() && *pending > 0 {
                out.extend(std::iter::repeat_n('\n', *pending));
            }
            out.push_str(text);
            text.clear();
            *pending = 0;
        }
    };
    let mut in_run = false;
    for c in marked.chars() {
        if c == LINE || c == PARA {
            if !in_run {
                flush(&mut text, &mut out, &mut pending);
                in_run = true;
            }
            pending = pending.max(if c == PARA { 2 } else { 1 });
        } else {
            in_run = false;
            text.push(c);
        }
    }
    flush(&mut text, &mut out, &mut pending);
    out
}
