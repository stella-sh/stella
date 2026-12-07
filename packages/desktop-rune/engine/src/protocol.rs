//! The TS → engine command buffer. One frame = `[u32 LE length][ops…]`; one frame is one React
//! commit, so the engine never sees half a commit.
//!
//! | op | bytes |
//! | --- | --- |
//! | 1 CREATE | id u32, type-len u8, type utf8 |
//! | 2 PROPS | id u32, len u32, JSON |
//! | 4 APPEND | parent u32, child u32 |
//! | 5 INSERT | parent u32, child u32, before u32 |
//! | 6 REMOVE | parent u32, child u32 (frees the child's subtree) |
//! | 9 COMMIT | generation u32, ack u32, t0 f64 (epoch ms), kind u8 |
//! | 10 CMD | len u32, JSON |
//! | 11 BLOB | id u32, len u32, bytes (image bytes, referenced as `blob:<id>`) |
//! | 12 FREE_BLOB | id u32 |
//! | 13 TEXT | id u32, len u32, utf8 (a string props refer to as `{"$text": id}`, or JSON as `{"$json": id}`) |
//! | 14 FREE_TEXT | id u32 |

use std::io::Read;
use std::sync::atomic::{AtomicUsize, Ordering};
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
    /// Ends a commit. `ack` names the input event this commit answers (0: none); `t0` is when
    /// the TS side started the work (file change seen, event received); `kind` 1 = hot swap.
    Commit { generation: u32, ack: u32, t0: f64, kind: u8 },
    Cmd(serde_json::Value),
    Blob { id: u32, bytes: std::sync::Arc<[u8]> },
    FreeBlob { id: u32 },
}

pub enum Msg {
    /// Ops of one frame, and when the bridge thread finished decoding it (epoch ms).
    Batch(Vec<Op>, f64),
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

thread_local! {
    /// Strings the host sends once and refers to from any number of props as `{"$text": id}` (a
    /// `<vector>`'s drawing, a long markdown source) or, when the text is JSON, as `{"$json": id}`
    /// (a markdown's style), by id. A host run decodes its frames in send order on one thread (the
    /// desktop's bridge thread, a phone runtime's JS thread), and its texts are that thread's: a
    /// reference always finds its text, and a phone reload's new runtime starts with none of the old
    /// one's, which go when the old runtime's thread ends, after the last frame it sent.
    static TEXTS: std::cell::RefCell<Texts> = std::cell::RefCell::new(Texts::default());
}

/// Shared texts by id, counted into `KEPT_TEXTS` and `KEPT_TEXT_BYTES` while they are kept.
#[derive(Default)]
struct Texts(std::collections::HashMap<u32, Arc<str>>);

static KEPT_TEXTS: AtomicUsize = AtomicUsize::new(0);
static KEPT_TEXT_BYTES: AtomicUsize = AtomicUsize::new(0);

impl Texts {
    fn get(&self, id: &u32) -> Option<&Arc<str>> {
        self.0.get(id)
    }
    fn insert(&mut self, id: u32, text: Arc<str>) {
        KEPT_TEXTS.fetch_add(1, Ordering::Relaxed);
        KEPT_TEXT_BYTES.fetch_add(text.len(), Ordering::Relaxed);
        if let Some(old) = self.0.insert(id, text) {
            uncount(&old);
        }
    }
    fn remove(&mut self, id: &u32) {
        if let Some(old) = self.0.remove(id) {
            uncount(&old);
        }
    }
}

impl Drop for Texts {
    fn drop(&mut self) {
        for text in self.0.values() {
            uncount(text);
        }
    }
}

fn uncount(text: &str) {
    KEPT_TEXTS.fetch_sub(1, Ordering::Relaxed);
    KEPT_TEXT_BYTES.fetch_sub(text.len(), Ordering::Relaxed);
}

/// How many shared texts the engine keeps, and their UTF-8 bytes: the phone engine's memory account.
#[allow(dead_code)]
pub fn kept_texts() -> (usize, usize) {
    (KEPT_TEXTS.load(Ordering::Relaxed), KEPT_TEXT_BYTES.load(Ordering::Relaxed))
}

const TEXT_REF: &[u8] = b"{\"$text\":";
const JSON_REF: &[u8] = b"{\"$json\":";

/// `j` with each `{"$json": id}` replaced by the kept text it names, which is JSON. A JSON string
/// escapes its quotes, so the pattern only ever matches a value.
fn splice_json(j: &[u8]) -> Option<Vec<u8>> {
    if !has(j, JSON_REF) {
        return None;
    }
    TEXTS.with(|texts| Some(splice_with(j, &texts.borrow())))
}

fn splice_with(j: &[u8], texts: &Texts) -> Vec<u8> {
    let mut out = Vec::with_capacity(j.len());
    let mut i = 0;
    while i < j.len() {
        if j[i..].starts_with(JSON_REF) {
            let digits = i + JSON_REF.len();
            let end = digits + j[digits..].iter().take_while(|b| b.is_ascii_digit()).count();
            let id = std::str::from_utf8(&j[digits..end]).ok().and_then(|d| d.parse::<u32>().ok());
            let text = id.and_then(|id| texts.get(&id));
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
    out
}

fn has(j: &[u8], needle: &[u8]) -> bool {
    j.windows(needle.len()).any(|w| w == needle)
}

/// The id and text a `{"$text": id}` value refers to.
fn shared_text(v: &serde_json::Value) -> Option<(u32, Arc<str>)> {
    let o = v.as_object().filter(|o| o.len() == 1)?;
    let id = o.get("$text")?.as_u64()? as u32;
    let text = TEXTS.with(|t| t.borrow().get(&id).cloned());
    if text.is_none() {
        eprintln!("stella-engine: text {id} isn't kept");
    }
    Some((id, text?))
}

/// A props object, with its shared texts (`{"$text": id}`) read back and a keyed `<vector>`
/// drawing (`svgKey`, and `svgBase`/`svgEdits` for a pose sent as edits of a kept one) resolved
/// to its SVG through `media::keep_drawing`. A shared or keyed drawing's `drawing_rest` hashes
/// everything but the drawing, so a new pose with nothing else changed redraws in place; a
/// shared one is known by its text's id (`svg_text`), so nothing hashes the drawing itself.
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
    let mut svg_text = 0;
    let mut svg = o.remove("svg").and_then(|s| match shared_text(&s) {
        Some((id, text)) => {
            svg_text = id;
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
    props.svg_text = svg_text;
    Ok(props)
}

/// Hashes a props object's JSON with a `<vector>`'s drawing left out (its `"svg"` string, else its
/// `"paths"` array), so two sets that differ only in the drawing hash the same. 0 when it has
/// neither.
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

/// Hashes a props object's members but the ones a host moves frame by frame (`x`, `y`, `scale`,
/// `opacity`, `motion`), in any order (each member hashed alone, the hashes summed: a set made
/// by `HostElement.set` lists its keys in another order than React's), so two sets that differ
/// only in those hash the same; and, the same way, every member but `value` (a field's text), so
/// two sets of a field that differ only in its text hash the same. 0s when `j` isn't an object.
fn rest_hashes(j: &[u8]) -> (u64, u64) {
    use std::hash::Hasher;
    const MOVED: [&[u8]; 5] = [b"\"x\"", b"\"y\"", b"\"scale\"", b"\"opacity\"", b"\"motion\""];
    let skip = |mut i: usize, also: u8| {
        while j.get(i).is_some_and(|b| b.is_ascii_whitespace() || *b == also) {
            i += 1;
        }
        i
    };
    let mut i = skip(0, b' ');
    if j.get(i) != Some(&b'{') {
        return (0, 0);
    }
    i += 1;
    let (mut moved, mut text): (u64, u64) = (1, 1);
    loop {
        i = skip(i, b',');
        match j.get(i) {
            Some(b'"') => {}
            Some(b'}') => return (moved.max(1), text.max(1)),
            _ => return (0, 0),
        }
        let key = i;
        let Some(key_end) = string_end(j, i + 1) else { return (0, 0) };
        i = skip(key_end + 1, b':');
        let Some(end) = value_end(j, i) else { return (0, 0) };
        let name = &j[key..=key_end];
        let mut h = std::collections::hash_map::DefaultHasher::new();
        h.write(&j[key..end]);
        let member = h.finish();
        if !MOVED.contains(&name) {
            moved = moved.wrapping_add(member);
        }
        if name != b"\"value\"" {
            text = text.wrapping_add(member);
        }
        i = end;
    }
}

/// The index just past the JSON value starting at `i`.
fn value_end(j: &[u8], i: usize) -> Option<usize> {
    match *j.get(i)? {
        b'"' => string_end(j, i + 1).map(|e| e + 1),
        b'[' | b'{' => array_end(j, i + 1).map(|e| e + 1),
        _ => {
            let n = j[i..].iter().take_while(|b| !matches!(b, b',' | b'}' | b']') && !b.is_ascii_whitespace()).count();
            (n > 0).then_some(i + n)
        }
    }
}

/// The index of the quote closing the JSON string whose contents start at `i`.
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

/// The index of the bracket closing the JSON array whose contents start at `i`.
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

fn decode(frame: &[u8]) -> Vec<Op> {
    let mut c = Cur { b: frame, i: 0 };
    let mut ops = Vec::new();
    while let Some(code) = c.u8() {
        let op = match code {
            1 => {
                let (Some(id), Some(n)) = (c.u32(), c.u8()) else { break };
                let Some(t) = c.bytes(n as usize) else { break };
                Op::Create { id, kind: Kind::parse(std::str::from_utf8(t).unwrap_or("col")) }
            }
            2 => {
                let (Some(id), Some(n)) = (c.u32(), c.u32()) else { break };
                let Some(j) = c.bytes(n as usize) else { break };
                let mut props = Box::new(decode_props(id, j).unwrap_or_else(|e| {
                    eprintln!("stella-engine: bad props for node {id}: {e}");
                    Props::default()
                }));
                if props.drawing_rest == 0 && (props.svg.is_some() || props.paths.is_some()) {
                    props.drawing_rest = drawing_rest_hash(j);
                }
                (props.transform_rest, props.value_rest) = rest_hashes(splice_json(j).as_deref().unwrap_or(j));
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
                match serde_json::from_slice(j) {
                    Ok(v) => Op::Cmd(v),
                    Err(e) => {
                        eprintln!("stella-engine: bad command: {e}");
                        continue;
                    }
                }
            }
            11 => {
                let (Some(id), Some(n)) = (c.u32(), c.u32()) else { break };
                let Some(b) = c.bytes(n as usize) else { break };
                Op::Blob { id, bytes: b.into() }
            }
            12 => {
                let Some(id) = c.u32() else { break };
                Op::FreeBlob { id }
            }
            13 => {
                let (Some(id), Some(n)) = (c.u32(), c.u32()) else { break };
                let Some(b) = c.bytes(n as usize) else { break };
                let text: Arc<str> = Arc::from(String::from_utf8_lossy(b));
                TEXTS.with(|t| t.borrow_mut().insert(id, text));
                continue;
            }
            14 => {
                let Some(id) = c.u32() else { break };
                TEXTS.with(|t| t.borrow_mut().remove(&id));
                continue;
            }
            other => {
                eprintln!("stella-engine: unknown op {other}; dropping the rest of the frame");
                break;
            }
        };
        ops.push(op);
    }
    ops
}

/// Largest frame the host sends (blobs included); anything bigger is a corrupted stream.
const MAX_FRAME: usize = 256 << 20;

// The phone's engine (mobile-rune ffi.rs) reads with this; the desktop takes the views' commands on the way.
#[allow(dead_code)]
pub fn read_loop(out: impl Read, tx: mpsc::Sender<Msg>, waker: Arc<Mutex<Option<Waker>>>) {
    read_loop_with(out, tx, waker, |_| {});
}

/// `read_loop`, with `take` running on this thread over each batch first: what it removes never
/// waits for the UI thread (a batch it empties isn't sent on).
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
        let mut ops = decode(&buf);
        if !ops.is_empty() {
            take(&mut ops);
            if ops.is_empty() {
                continue;
            }
        }
        if tx.send(Msg::Batch(ops, epoch_ms())).is_err() {
            break;
        }
        if let Some(w) = waker.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            w();
        }
        crate::pump::note_waiting();
    }
    // Disconnect wakes the UI so it can notice.
    drop(tx);
    if let Some(w) = waker.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        w();
    }
}
