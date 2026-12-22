use std::io::Read;
use std::sync::{Arc, Mutex, mpsc};

use rune::Waker;

use crate::metrics::epoch_ms;
use crate::props::{Kind, Props};

pub enum Op {
    Create { id: u32, kind: Kind },
    Props { id: u32, props: Box<Props> },
    Append { parent: u32, child: u32 },
    Insert { parent: u32, child: u32, before: u32 },
    Remove { parent: u32, child: u32 },
    Commit { generation: u32, ack: u32, t0: f64, kind: u8 },
    Cmd(serde_json::Value),
    Blob { id: u32, bytes: std::sync::Arc<[u8]> },
    FreeBlob { id: u32 },
}

pub enum Msg {
    Batch(Vec<Op>, f64),
    /// A fresh VM generation's host starts here, numbering from this id: everything before it came from the dead one.
    Reset(u32),
}

struct Cur<'a> {
    b: &'a [u8],
    i: usize,
}

impl Cur<'_> {
    fn u8(&mut self) -> Option<u8> {
        let v = *self.b.get(self.i)?;
        self.i += 1;
        Some(v)
    }
    fn u32(&mut self) -> Option<u32> {
        let s = self.b.get(self.i..self.i + 4)?;
        self.i += 4;
        Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }
    fn f64(&mut self) -> Option<f64> {
        let s = self.b.get(self.i..self.i + 8)?;
        self.i += 8;
        let mut a = [0u8; 8];
        a.copy_from_slice(s);
        Some(f64::from_le_bytes(a))
    }
    fn bytes(&mut self, n: usize) -> Option<&[u8]> {
        let s = self.b.get(self.i..self.i + n)?;
        self.i += n;
        Some(s)
    }
}

static TEXTS: Mutex<Option<std::collections::HashMap<u32, Arc<str>>>> = Mutex::new(None);
static HIGHEST_ID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// Drops the shared texts a dead host generation sent (ids below `base`); the fresh host numbers its own from `base`.
pub fn forget_texts_below(base: u32) {
    if let Some(t) = TEXTS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        t.retain(|id, _| *id >= base || crate::last_frame::is_ours(*id));
        t.shrink_to_fit();
    }
}

/// The highest node, text, blob or request id a host has sent.
pub fn highest_host_id() -> u32 {
    HIGHEST_ID.load(std::sync::atomic::Ordering::Acquire)
}

fn saw_id(id: u32) {
    if !crate::last_frame::is_ours(id) {
        HIGHEST_ID.fetch_max(id, std::sync::atomic::Ordering::AcqRel);
    }
}

const TEXT_REF: &[u8] = b"{\"$text\":";
const JSON_REF: &[u8] = b"{\"$json\":";

fn splice_json(j: &[u8]) -> Option<Vec<u8>> {
    if !has(j, JSON_REF) {
        return None;
    }
    let texts = TEXTS.lock().unwrap_or_else(|e| e.into_inner());
    let mut out = Vec::with_capacity(j.len());
    let mut i = 0;
    while i < j.len() {
        if j[i..].starts_with(JSON_REF) {
            let digits = i + JSON_REF.len();
            let end = digits + j[digits..].iter().take_while(|b| b.is_ascii_digit()).count();
            let id = std::str::from_utf8(&j[digits..end]).ok().and_then(|d| d.parse::<u32>().ok());
            let text = id.and_then(|id| texts.as_ref().and_then(|t| t.get(&id)));
            if let (Some(text), Some(b'}')) = (text, j.get(end)) {
                out.extend_from_slice(text.as_bytes());
                i = end + 1;
                continue;
            }
            eprintln!("stella-engine: json text {id:?} isn't kept");
        }
        out.push(j[i]);
        i += 1;
    }
    Some(out)
}

pub(crate) fn splice_shared_json(j: &[u8]) -> Option<Vec<u8>> {
    splice_json(j)
}

pub(crate) fn shared_text_of(v: &serde_json::Value) -> Option<Arc<str>> {
    shared_text(v).map(|(_, t)| t)
}

pub(crate) fn decode_kept(frame: &[u8]) -> Option<Vec<Op>> {
    let ops = decode_with(frame, true)?;
    let read: usize = ops.len();
    (read > 0).then_some(ops)
}

fn has(j: &[u8], needle: &[u8]) -> bool {
    j.windows(needle.len()).any(|w| w == needle)
}

fn shared_text(v: &serde_json::Value) -> Option<(u32, Arc<str>)> {
    let o = v.as_object().filter(|o| o.len() == 1)?;
    let id = o.get("$text")?.as_u64()? as u32;
    let text = TEXTS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|t| t.get(&id).cloned());
    if text.is_none() {
        eprintln!("stella-engine: text {id} isn't kept");
    }
    Some((id, text?))
}

fn decode_props(id: u32, j: &[u8]) -> serde_json::Result<Props> {
    let spliced = splice_json(j);
    let j = spliced.as_deref().unwrap_or(j);
    let keyed = has(j, b"\"svgKey\":");
    let shared = has(j, TEXT_REF);
    if !keyed && !shared {
        return serde_json::from_slice(j);
    }
    let mut v: serde_json::Value = serde_json::from_slice(j)?;
    let Some(o) = v.as_object_mut() else { return serde_json::from_value(v) };
    let mut svg_digest = 0;
    let mut svg = o.remove("svg").and_then(|s| match shared_text(&s) {
        Some((_, text)) => {
            svg_digest = xxhash_rust::xxh3::xxh3_64(text.as_bytes()).max(1);
            Some(serde_json::Value::String(text.to_string()))
        }
        None if s.is_object() => None,
        None => Some(s),
    });
    let key = o.remove("svgKey");
    let base = o.remove("svgBase").and_then(|b| b.as_u64());
    let edits = o.remove("svgEdits");
    if let Some(k) = key.as_ref().and_then(|k| k.as_u64()) {
        let svg_text = svg.and_then(|s| s.as_str().map(str::to_owned));
        let edits = base.zip(edits.as_ref().and_then(|e| e.as_array()));
        svg = crate::media::keep_drawing(id, k, svg_text, edits).map(serde_json::Value::String);
    }
    let rest = (keyed || svg.is_some()).then(|| {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        v.to_string().hash(&mut h);
        h.finish().max(1)
    });
    let o = v.as_object_mut().expect("an object");
    if shared {
        for value in o.values_mut() {
            if let Some((_, text)) = shared_text(value) {
                *value = serde_json::Value::String(text.to_string());
            }
        }
    }
    if let Some(svg) = svg {
        o.insert("svg".into(), svg);
    }
    if let Some(key) = key {
        o.insert("svgKey".into(), key);
    }
    let mut props: Props = serde_json::from_value(v)?;
    if let Some(rest) = rest {
        props.drawing_rest = rest;
    }
    props.svg_digest = svg_digest;
    Ok(props)
}

fn drawing_rest_hash(j: &[u8]) -> u64 {
    use std::hash::Hasher;
    let find = |key: &[u8]| j.windows(key.len()).position(|w| w == key).map(|at| at + key.len());
    let (start, end) = if let Some(start) = find(b"\"svg\":\"") {
        (start, string_end(j, start))
    } else if let Some(start) = find(b"\"paths\":[") {
        (start, array_end(j, start))
    } else {
        return 0;
    };
    let Some(end) = end else { return 0 };
    let mut h = std::collections::hash_map::DefaultHasher::new();
    h.write(&j[..start]);
    h.write(&j[end..]);
    h.finish().max(1)
}

fn string_end(j: &[u8], mut i: usize) -> Option<usize> {
    while i < j.len() {
        match j[i] {
            b'\\' => i += 2,
            b'"' => return Some(i),
            _ => i += 1,
        }
    }
    None
}

fn array_end(j: &[u8], mut i: usize) -> Option<usize> {
    let mut depth = 1u32;
    while i < j.len() {
        match j[i] {
            b'"' => i = string_end(j, i + 1)?,
            b'[' | b'{' => depth += 1,
            b']' | b'}' => {
                depth -= 1;
                if depth == 0 { return Some(i); }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// A log line's account of a payload that failed to decode: the fault's kind, position, the schema's expectation and
/// the top-level fields that fail, never a value from the payload (props carry typed text, protected input included).
fn payload_fault(j: &[u8], e: &serde_json::Error, props: bool) -> String {
    use serde_json::error::Category;
    let (what, data) = match e.classify() {
        Category::Io => ("unreadable", false),
        Category::Syntax => ("malformed JSON", false),
        Category::Eof => ("truncated JSON", false),
        Category::Data => ("a value of the wrong shape", true),
    };
    let mut out = format!("{what} at column {} of {} bytes", e.column(), j.len());
    if data && props {
        let fields = failing_prop_fields(j);
        if !fields.is_empty() {
            out.push_str(&format!(" in {}", fields.join(", ")));
        }
    }
    let message = e.to_string();
    if let Some(expected) = schema_expectation(&message).filter(|_| data) {
        out.push_str(&format!(" ({expected})"));
    }
    out
}

/// The part of a serde message that comes from the schema: what was expected, a missing field or an untagged enum's name.
fn schema_expectation(message: &str) -> Option<&str> {
    let message = message.rfind(" at line ").map_or(message, |at| &message[..at]);
    if let Some(at) = message.rfind(", expected ") {
        return Some(&message[at + 2..]);
    }
    ["expected ", "missing field ", "data did not match any variant of untagged enum "].iter().any(|p| message.starts_with(p)).then_some(message)
}

fn failing_prop_fields(j: &[u8]) -> Vec<String> {
    let spliced = splice_json(j);
    let Ok(serde_json::Value::Object(o)) = serde_json::from_slice::<serde_json::Value>(spliced.as_deref().unwrap_or(j)) else { return Vec::new() };
    let named = |k: &str| !k.is_empty() && k.len() <= 48 && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'$');
    o.into_iter()
        .filter(|(k, _)| !k.starts_with("svg"))
        .filter(|(k, v)| serde_json::from_value::<Props>(serde_json::Value::Object([(k.clone(), v.clone())].into_iter().collect())).is_err())
        .take(4)
        .map(|(k, _)| if named(&k) { k } else { "a field with an unprintable name".into() })
        .collect()
}

fn decode(frame: &[u8]) -> Vec<Op> {
    decode_with(frame, false).unwrap_or_default()
}

fn decode_with(frame: &[u8], strict: bool) -> Option<Vec<Op>> {
    let mut c = Cur { b: frame, i: 0 };
    let mut ops = Vec::new();
    while let Some(code) = c.u8() {
        if strict && !matches!(code, 1 | 2 | 4 | 11) {
            return None;
        }
        let op = match code {
            1 => {
                let (Some(id), Some(n)) = (c.u32(), c.u8()) else { break };
                let Some(t) = c.bytes(n as usize) else { break };
                if !strict {
                    saw_id(id);
                }
                Op::Create { id, kind: Kind::parse(std::str::from_utf8(t).unwrap_or("col")) }
            }
            2 => {
                let (Some(id), Some(n)) = (c.u32(), c.u32()) else { break };
                let Some(j) = c.bytes(n as usize) else { break };
                let mut props = Box::new(decode_props(id, j).unwrap_or_else(|e| {
                    eprintln!("stella-engine: bad props for node {id}: {}", payload_fault(j, &e, true));
                    Props::default()
                }));
                if props.drawing_rest == 0 && (props.svg.is_some() || props.paths.is_some()) {
                    props.drawing_rest = drawing_rest_hash(j);
                }
                if crate::last_frame::enabled() {
                    props.raw = Some(j.into());
                }
                Op::Props { id, props }
            }
            4 => {
                let (Some(parent), Some(child)) = (c.u32(), c.u32()) else { break };
                Op::Append { parent, child }
            }
            5 => {
                let (Some(parent), Some(child), Some(before)) = (c.u32(), c.u32(), c.u32()) else { break };
                Op::Insert { parent, child, before }
            }
            6 => {
                let (Some(parent), Some(child)) = (c.u32(), c.u32()) else { break };
                Op::Remove { parent, child }
            }
            9 => {
                let (Some(generation), Some(ack), Some(t0), Some(kind)) = (c.u32(), c.u32(), c.f64(), c.u8()) else { break };
                Op::Commit { generation, ack, t0, kind }
            }
            10 => {
                let Some(n) = c.u32() else { break };
                let Some(j) = c.bytes(n as usize) else { break };
                match serde_json::from_slice::<serde_json::Value>(j) {
                    Ok(v) => {
                        if let Some(rid) = v.get("rid").and_then(serde_json::Value::as_u64) {
                            saw_id(rid.min(u32::MAX.into()) as u32);
                        }
                        Op::Cmd(v)
                    }
                    Err(e) => {
                        eprintln!("stella-engine: bad command: {}", payload_fault(j, &e, false));
                        continue;
                    }
                }
            }
            11 => {
                let (Some(id), Some(n)) = (c.u32(), c.u32()) else { break };
                let Some(b) = c.bytes(n as usize) else { break };
                if !strict {
                    saw_id(id);
                }
                Op::Blob { id, bytes: b.into() }
            }
            12 => {
                let Some(id) = c.u32() else { break };
                Op::FreeBlob { id }
            }
            13 => {
                let (Some(id), Some(n)) = (c.u32(), c.u32()) else { break };
                let Some(b) = c.bytes(n as usize) else { break };
                saw_id(id);
                let text: Arc<str> = Arc::from(String::from_utf8_lossy(b));
                TEXTS.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(Default::default).insert(id, text);
                continue;
            }
            14 => {
                let Some(id) = c.u32() else { break };
                if let Some(t) = TEXTS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                    t.remove(&id);
                }
                continue;
            }
            other => {
                eprintln!("stella-engine: unknown op {other}; dropping the rest of the frame");
                break;
            }
        };
        ops.push(op);
    }
    if strict && c.i != frame.len() {
        return None;
    }
    Some(ops)
}

/// A pinned game's file is one blob (html_page.rs), a third longer as the WebView's document.
const MAX_FRAME: usize = 384 << 20;

/// Hands one frame body (without its length prefix) to the engine loop; false once the loop is gone.
pub fn deliver(frame: &[u8], tx: &mpsc::Sender<Msg>, waker: &Mutex<Option<Waker>>, take: &impl Fn(&mut Vec<Op>)) -> bool {
    let mut ops = decode(frame);
    if !ops.is_empty() {
        take(&mut ops);
        if ops.is_empty() {
            return true;
        }
    }
    if tx.send(Msg::Batch(ops, epoch_ms())).is_err() {
        return false;
    }
    if let Some(w) = waker.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        w();
    }
    crate::pump::note_waiting();
    true
}

#[allow(dead_code)]
pub fn read_loop(out: impl Read, tx: mpsc::Sender<Msg>, waker: Arc<Mutex<Option<Waker>>>) {
    read_loop_with(out, tx, waker, |_| {});
}

pub fn read_loop_with(mut out: impl Read, tx: mpsc::Sender<Msg>, waker: Arc<Mutex<Option<Waker>>>, take: impl Fn(&mut Vec<Op>)) {
    let mut len = [0u8; 4];
    let mut buf = Vec::new();
    loop {
        if out.read_exact(&mut len).is_err() {
            break;
        }
        let n = u32::from_le_bytes(len) as usize;
        if n > MAX_FRAME {
            eprintln!("stella-engine: bridge frame of {n} bytes; something other than the host wrote to the bridge. Closing it.");
            break;
        }
        buf.resize(n, 0);
        if out.read_exact(&mut buf).is_err() {
            break;
        }
        if !deliver(&buf, &tx, &waker, &take) {
            break;
        }
        if buf.capacity() > 16 << 20 {
            buf = Vec::new();
        }
    }
    drop(tx);
    if let Some(w) = waker.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        w();
    }
}
