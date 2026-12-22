use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::engine::{self, Engine};
use crate::props::Kind;
use crate::protocol::Op;

const MAGIC: &[u8; 4] = b"STLF";
const FORMAT: u32 = 1;
pub const BASE: u32 = 0xE000_0000;
const END: u32 = 0xF000_0000;
const MAX_BYTES: usize = 48 << 20;
const MAX_IMAGE_BYTES: usize = 24 << 20;
const QUIET: Duration = Duration::from_millis(1_200);
const LIVE_WAIT: Duration = Duration::from_millis(2_500);

pub fn is_ours(id: u32) -> bool {
    (BASE..END).contains(&id)
}

#[derive(Clone, Default)]
struct Witness {
    hash: Vec<String>,
    exists: Vec<String>,
}

struct State {
    shown: Option<u32>,
    main_id: Option<String>,
    live: Option<u32>,
    ready: bool,
    live_shown: Option<Instant>,
    swapping: bool,
    close_pending: bool,
    queued: Vec<(u32, String, Value)>,
    replaying: Vec<(String, String, Value)>,
    witness: Option<Witness>,
}

static STATE: Mutex<State> = Mutex::new(State {
    shown: None,
    main_id: None,
    live: None,
    ready: false,
    live_shown: None,
    swapping: false,
    close_pending: false,
    queued: Vec::new(),
    replaying: Vec::new(),
    witness: None,
});
static CHANGED: AtomicBool = AtomicBool::new(false);
static CHANGED_AT: AtomicU64 = AtomicU64::new(0);
static ARMED: AtomicBool = AtomicBool::new(false);
static WRITER: Mutex<()> = Mutex::new(());
static WRITES: AtomicU64 = AtomicU64::new(0);
static TIMER: std::sync::OnceLock<std::sync::mpsc::Sender<()>> = std::sync::OnceLock::new();
static FONTS: Mutex<Option<Value>> = Mutex::new(None);

pub struct Kept {
    pub ops: Vec<Op>,
    pub fonts: Option<Value>,
}

pub fn note_fonts(v: &Value) {
    let mut kept = FONTS.lock().unwrap_or_else(|e| e.into_inner());
    let all = kept.get_or_insert_with(|| json!({ "cmd": "fonts", "files": [] }));
    if let (Some(files), Some(new)) = (all.get_mut("files").and_then(Value::as_array_mut), v.get("files").and_then(Value::as_array)) {
        for f in new {
            if !files.contains(f) {
                files.push(f.clone());
            }
        }
    }
    for k in ["sans", "mono"] {
        if let Some(name) = v.get(k).filter(|n| n.is_string()) {
            all[k] = name.clone();
        }
    }
}
fn state() -> std::sync::MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

fn disabled() -> bool {
    !enabled()
}

pub fn enabled() -> bool {
    static ON: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| cfg!(any(windows, target_os = "linux", target_os = "macos")) && std::env::var_os("STELLA_LAST_FRAME").is_none_or(|v| v != "0"));
    *ON
}

fn owned() -> bool {
    static OWN: std::sync::OnceLock<Option<std::fs::File>> = std::sync::OnceLock::new();
    OWN.get_or_init(|| {
        let path = file()?.with_extension("lock");
        std::fs::create_dir_all(path.parent()?).ok()?;
        let f = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(&path).ok()?;
        f.try_lock().ok()?;
        Some(f)
    })
    .is_some()
}

fn file() -> Option<PathBuf> {
    let root = crate::rune_root();
    let root = std::fs::canonicalize(&root).map(|p| p.to_string_lossy().into_owned()).unwrap_or(root);
    let mut key = format!("{FORMAT}\n{root}\n");
    let picks = |k: &str| {
        matches!(k, "HOME" | "USERPROFILE" | "APPDATA" | "LOCALAPPDATA" | "XDG_CONFIG_HOME" | "XDG_DATA_HOME" | "STELLA_LAUNCHER" | "STELLA_LAUNCHER_ROOT")
            || (k.starts_with("STELLA_")
                && ["DATA_DIR", "USER_DATA", "SERVER", "HARNESS", "DRAFT", "PROFILE", "ACCOUNT", "STATE"].iter().any(|p| k.contains(p))
                && !["TOKEN", "SECRET", "PASSWORD", "KEY"].iter().any(|p| k.contains(p)))
    };
    let mut vars: Vec<(String, String)> = std::env::vars().filter(|(k, _)| picks(k)).collect();
    vars.sort();
    for (k, v) in vars {
        key.push_str(&k);
        key.push('=');
        key.push_str(&v);
        key.push('\n');
    }
    Some(crate::launcher_root()?.join("last-frame").join(format!("{:016x}.bin", fnv(key.as_bytes()))))
}

fn fnv(b: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for x in b {
        h ^= *x as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

fn digest(w: &Witness) -> Option<Value> {
    let mut hash = serde_json::Map::new();
    for p in &w.hash {
        let b = std::fs::read(p).ok().filter(|b| b.len() <= 1 << 20)?;
        let text = String::from_utf8_lossy(&b);
        if text.contains("\"signedOut\":true") {
            return None;
        }
        hash.insert(p.clone(), Value::String(format!("{:016x}:{}", fnv(&b), b.len())));
    }
    let exists: serde_json::Map<String, Value> = w.exists.iter().map(|p| (p.clone(), Value::Bool(std::path::Path::new(p).exists()))).collect();
    (!hash.is_empty()).then(|| json!({ "hash": hash, "exists": exists }))
}

pub fn load() -> Option<Kept> {
    if disabled() {
        return None;
    }
    let t = Instant::now();
    let path = file()?;
    if !owned() {
        return None;
    }
    if std::fs::metadata(&path).ok()?.len() > (MAX_BYTES + (1 << 20)) as u64 {
        return None;
    }
    let bytes = std::fs::read(&path).ok()?;
    let fail = |why: &str| {
        eprintln!("stella-engine: last frame not shown: {why}");
        None
    };
    if bytes.len() < 12 || &bytes[..4] != MAGIC {
        return fail("unreadable");
    }
    let u32_at = |i: usize| bytes.get(i..i + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]));
    if u32_at(4)? != FORMAT {
        return fail("older format");
    }
    let wlen = u32_at(8)? as usize;
    if wlen > 1 << 20 {
        return fail("unreadable");
    }
    let head: Value = serde_json::from_slice(bytes.get(12..12 + wlen)?).ok()?;
    let witness = Witness {
        hash: head["digest"]["hash"].as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default(),
        exists: head["digest"]["exists"].as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default(),
    };
    if witness.hash.is_empty() && witness.exists.is_empty() {
        return fail("no account record");
    }
    if digest(&witness).as_ref() != Some(&head["digest"]) {
        return fail("the account changed since");
    }
    let frame = bytes.get(12 + wlen..)?;
    let Some(ops) = crate::protocol::decode_kept(frame) else { return fail("malformed") };
    let ours = |id: u32| is_ours(id);
    let sound = !ops.is_empty()
        && ops.iter().all(|op| match op {
            Op::Create { id, .. } | Op::Props { id, .. } | Op::Blob { id, .. } => ours(*id),
            Op::Append { parent, child } => (*parent == 0 || ours(*parent)) && ours(*child),
            _ => false,
        })
        && ops.len() <= 400_000
        && ops.iter().filter(|op| matches!(op, Op::Append { parent: 0, .. })).count() == 1;
    if !sound {
        return fail("malformed");
    }
    eprintln!("stella-engine: last frame read ({} ops, {} KB) in {:.1} ms", ops.len(), bytes.len() / 1024, t.elapsed().as_secs_f64() * 1000.0);
    let fonts = head.get("fonts").map(|f| {
        let files: Vec<Value> = f["files"].as_array().map(|a| a.iter().filter(|p| p.as_str().is_some_and(|p| [".ttf", ".otf", ".ttc", ".woff2"].iter().any(|x| p.to_ascii_lowercase().ends_with(x)))).cloned().collect()).unwrap_or_default();
        let mut v = json!({ "cmd": "fonts", "files": files });
        for k in ["sans", "mono"] {
            if let Some(s) = f.get(k).filter(|s| s.is_string()) {
                v[k] = s.clone();
            }
        }
        v
    });
    Some(Kept { ops, fonts })
}

pub fn showing(window: u32, id: Option<String>) {
    let mut st = state();
    st.shown = Some(window);
    st.main_id = id;
    eprintln!("stella-engine: last frame applied at {:.0}", crate::metrics::epoch_ms());
}

pub fn active() -> bool {
    state().shown.is_some()
}

pub fn hold_live(node: u32, id: Option<&str>, main_kind: bool) -> bool {
    let close = {
        let mut st = state();
        if st.shown.is_none() || is_ours(node) || !main_kind || st.main_id.as_deref() != id || st.live.is_some_and(|l| l != node) {
            return false;
        }
        st.live = Some(node);
        std::mem::take(&mut st.close_pending)
    };
    if close {
        engine::window_event(node, "close", json!({}));
    }
    true
}

pub fn removed(node: u32) {
    let mut st = state();
    if st.live == Some(node) {
        st.live = None;
        st.live_shown = None;
    }
}

pub fn window_for(window: u32) -> u32 {
    let st = state();
    match (st.shown, st.live) {
        (Some(shown), Some(live)) if live == window => shown,
        _ => window,
    }
}

pub fn host_node(node: u32, kind: &str) -> Option<u32> {
    if !is_ours(node) {
        return Some(node);
    }
    let mut st = state();
    if st.shown != Some(node) {
        return None;
    }
    if st.live.is_none() && kind == "close" {
        st.close_pending = true;
    }
    st.live
}

pub fn queue_event(node: u32, name: &str, extra: &Value) {
    if matches!(name, "submit" | "paste" | "key" | "dropFiles" | "dropText") {
        state().queued.push((node, name.to_owned(), extra.clone()));
    }
}

pub fn host_live() {
    state().ready = true;
    crate::windows::wake_all();
}

fn waker_of(e: &Engine, window: u32) -> Option<rune::Waker> {
    e.windows.get(&window).and_then(|s| s.waker.clone())
}

pub fn due(e: &mut Engine) -> Option<(u32, u32)> {
    let mut st = state();
    let (shown, live) = (st.shown?, st.live?);
    if !e.tree.get(live).is_some_and(|n| crate::windows::opens(&n.props)) {
        return None;
    }
    if st.live_shown.is_none() {
        st.live_shown = Some(Instant::now());
        if let Some(w) = waker_of(e, shown) {
            std::thread::spawn(move || {
                std::thread::sleep(LIVE_WAIT);
                w();
            });
        }
    }
    let since = st.live_shown.unwrap_or_else(Instant::now);
    if !st.ready && since.elapsed() < LIVE_WAIT {
        return None;
    }
    if !st.swapping {
        st.swapping = true;
        drop(st);
        crate::swapfx::begin_takeover(e);
        if let Some(w) = waker_of(e, shown) {
            let frames = crate::swapfx::TAKEOVER_WANT_MAX.as_millis() as u64 / 8 + 2;
            std::thread::spawn(move || {
                for _ in 0..frames {
                    std::thread::sleep(Duration::from_millis(8));
                    w();
                }
            });
        }
        return None;
    }
    if !crate::swapfx::takeover_ready() {
        return None;
    }
    st.swapping = false;
    st.shown = None;
    st.live = None;
    let queued = std::mem::take(&mut st.queued);
    st.replaying = queued
        .into_iter()
        .filter_map(|(n, name, extra)| Some((e.tree.get(n)?.props.id.clone()?, name, extra)))
        .collect();
    eprintln!("stella-engine: last frame handed over at {:.0} ({})", crate::metrics::epoch_ms(), if st.ready { "interface live" } else { "waited" });
    Some((shown, live))
}

pub fn replay(s: &crate::windows::Win, last: bool) {
    let window = s.node;
    let pending = std::mem::take(&mut state().replaying);
    let mut left = Vec::new();
    for (id, name, extra) in pending {
        let stable = crate::swap_view::stable_id(&id);
        let node = engine::read(|e| {
            e.tree.nodes.iter().find(|(n, node)| node.props.id.as_deref().is_some_and(|i| crate::swap_view::stable_id(i) == stable) && e.tree.window_of(**n) == Some(window)).map(|(n, _)| *n)
        });
        match node {
            Some(n) if name == "submit" => {
                let value = extra.get("value").cloned().unwrap_or_default();
                engine::element_event(n, "input", json!({ "value": value }), None);
                engine::element_event(n, "submit", extra, None);
                let after = s.inputs.get(&n).map(|st| st.edit.text.clone()).unwrap_or_default();
                if !after.is_empty() {
                    engine::element_event(n, "input", json!({ "value": after }), None);
                }
            }
            Some(n) => engine::element_event(n, &name, extra, None),
            None if !last => left.push((id, name, extra)),
            None => eprintln!("stella-engine: last frame's {name} had no field to go to"),
        }
    }
    if !left.is_empty() {
        state().replaying.extend(left);
    }
}

pub fn forget_images(e: &mut Engine) {
    let ours: Vec<u32> = e.blobs.keys().copied().filter(|id| is_ours(*id)).collect();
    for id in ours {
        e.blobs.remove(&id);
        crate::media::forget_blob(id);
    }
}

pub fn configure(v: &Value) {
    let list = |k: &str| v.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect::<Vec<_>>()).unwrap_or_default();
    let w = Witness { hash: list("hash"), exists: list("exists") };
    if w.hash.is_empty() {
        return;
    }
    state().witness = Some(w);
    touched();
}

pub fn forget() {
    state().witness = None;
    WRITES.fetch_add(1, Ordering::AcqRel);
    let _one = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(path) = file() {
        let _ = std::fs::remove_file(path);
    }
}

pub fn touched() {
    if disabled() {
        return;
    }
    CHANGED.store(true, Ordering::Release);
    CHANGED_AT.store(crate::metrics::epoch_ms() as u64, Ordering::Release);
    if ARMED.swap(true, Ordering::AcqRel) {
        return;
    }
    let tx = TIMER.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        std::thread::Builder::new()
            .name("stella-last-frame".into())
            .spawn(move || {
                while rx.recv().is_ok() {
                    loop {
                        let due = CHANGED_AT.load(Ordering::Acquire) + QUIET.as_millis() as u64;
                        let now = crate::metrics::epoch_ms() as u64;
                        if now >= due {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(due - now));
                    }
                    ARMED.store(false, Ordering::Release);
                    if let Some(app) = crate::services::APP.get() {
                        app.update_if(|_, _| {
                            write_now(false);
                            false
                        });
                    }
                }
            })
            .expect("last-frame thread");
        tx
    });
    let _ = tx.send(());
}

pub fn write_now(wait: bool) {
    if !CHANGED.load(Ordering::Acquire) || disabled() || !owned() {
        if wait {
            drop(WRITER.lock().unwrap_or_else(|e| e.into_inner()));
        }
        return;
    }
    let Some(witness) = state().witness.clone() else { return };
    if active() {
        return;
    }
    let t = Instant::now();
    let taken = engine::read(capture);
    let frame = match taken {
        Taken::Hidden => return,
        Taken::Unfaithful(why) => {
            CHANGED.store(false, Ordering::Release);
            if file().is_some_and(|p| p.exists()) {
                eprintln!("stella-engine: last frame dropped: {why}");
                forget_file();
            }
            return;
        }
        Taken::Frame(f) => f,
    };
    CHANGED.store(false, Ordering::Release);
    if t.elapsed() > Duration::from_millis(8) {
        eprintln!("stella-engine: last frame taken in {:.1} ms ({} KB)", t.elapsed().as_secs_f64() * 1000.0, frame.len() / 1024);
    }
    let Some(digest) = digest(&witness) else {
        forget_file();
        return;
    };
    let Some(path) = file() else { return };
    let fonts = FONTS.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let seq = WRITES.fetch_add(1, Ordering::AcqRel) + 1;
    let job = move || {
        let _one = WRITER.lock().unwrap_or_else(|e| e.into_inner());
        if WRITES.load(Ordering::Acquire) != seq {
            return;
        }
        let head = json!({ "digest": digest, "at": crate::metrics::epoch_ms(), "fonts": fonts });
        let head = serde_json::to_vec(&head).unwrap_or_default();
        let mut out = Vec::with_capacity(12 + head.len() + frame.len());
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&FORMAT.to_le_bytes());
        out.extend_from_slice(&(head.len() as u32).to_le_bytes());
        out.extend_from_slice(&head);
        out.extend_from_slice(&frame);
        let Some(dir) = path.parent() else { return };
        let _ = std::fs::create_dir_all(dir);
        let tmp = path.with_extension(format!("tmp{}", std::process::id()));
        let mut open = std::fs::OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
        let _ = std::fs::remove_file(&tmp);
        let written = open.open(&tmp).and_then(|mut f| std::io::Write::write_all(&mut f, &out));
        if written.is_err() || std::fs::rename(&tmp, &path).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    };
    if wait {
        job();
    } else {
        std::thread::spawn(job);
    }
}

fn forget_file() {
    WRITES.fetch_add(1, Ordering::AcqRel);
    let _one = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(path) = file() {
        let _ = std::fs::remove_file(path);
    }
}

enum Taken {
    Frame(Vec<u8>),
    Hidden,
    Unfaithful(&'static str),
}
fn kind_name(k: Kind) -> Option<&'static str> {
    Some(match k {
        Kind::Col => "col",
        Kind::Row => "row",
        Kind::Box => "box",
        Kind::Text => "text",
        Kind::Input => "input",
        Kind::Window => "window",
        Kind::Image => "image",
        Kind::Icon => "icon",
        Kind::List => "list",
        Kind::Markdown => "markdown",
        Kind::Vector => "vector",
        Kind::Webview | Kind::Video | Kind::Audio | Kind::Surface | Kind::HtmlPage | Kind::Pdf | Kind::PdfPage | Kind::RuneGame | Kind::RunePage => return None,
    })
}

struct Writer<'a> {
    e: &'a Engine,
    out: Vec<u8>,
    images: Vec<u8>,
    ids: HashMap<u32, u32>,
    blobs: HashMap<u32, u32>,
    blob_bytes: usize,
    next: u32,
    focus: Option<String>,
}

type Step = Result<(), &'static str>;

impl Writer<'_> {
    fn id(&mut self, n: u32) -> u32 {
        let next = &mut self.next;
        *self.ids.entry(n).or_insert_with(|| {
            *next += 1;
            *next
        })
    }

    fn node(&mut self, n: u32, window: bool, depth: usize) -> Step {
        if depth > 2_000 || self.out.len() + self.images.len() > MAX_BYTES || self.ids.len() > 200_000 {
            return Err("too large");
        }
        let node = self.e.tree.get(n).ok_or("detached")?;
        let kind = kind_name(node.kind).ok_or("a page, video or surface shows")?;
        if node.kind == Kind::Input && (node.props.secure || !crate::swap_view::recordable(&node.props) && !node.props.read_only && !node.props.disabled) {
            return Err("a secret field shows");
        }
        if node.props.content_protection {
            return Err("protected content shows");
        }
        if let Some(pos) = self.e.scrolled.get(&n) {
            let p = &node.props;
            let away = if p.stick_bottom { pos[3] - pos[1] > 2.0 } else { p.scroll_y && pos[1] > 2.0 };
            if away || (p.scroll_x && pos[0] > 2.0) {
                return Err("a viewport is scrolled");
            }
        }
        let id = self.id(n);
        self.out.push(1);
        self.out.extend_from_slice(&id.to_le_bytes());
        self.out.push(kind.len() as u8);
        self.out.extend_from_slice(kind.as_bytes());
        let focused = node.kind == Kind::Input && self.focus.as_deref() == Some(crate::view::rune_key(n, &node.props).as_str());
        let props = self.props(node, window, focused)?;
        self.out.push(2);
        self.out.extend_from_slice(&id.to_le_bytes());
        self.out.extend_from_slice(&(props.len() as u32).to_le_bytes());
        self.out.extend_from_slice(&props);
        for c in node.children.clone() {
            self.node(c, false, depth + 1)?;
            let cid = self.id(c);
            self.out.push(4);
            self.out.extend_from_slice(&id.to_le_bytes());
            self.out.extend_from_slice(&cid.to_le_bytes());
        }
        Ok(())
    }

    fn props(&mut self, node: &crate::tree::Node, window: bool, focused: bool) -> Result<Vec<u8>, &'static str> {
        let raw: &[u8] = node.props.raw.as_deref().unwrap_or(b"{}");
        let spliced = crate::protocol::splice_shared_json(raw);
        let j = spliced.as_deref().unwrap_or(raw);
        let refs = |needle: &[u8]| j.windows(needle.len()).any(|w| w == needle);
        if refs(b"{\"$json\":") {
            return Err("a shared style is gone");
        }
        if !window && !focused && !refs(b"{\"$text\":") && !refs(b"\"svgKey\":") && !refs(b"\"blob:") {
            return Ok(j.to_vec());
        }
        let mut v: Value = serde_json::from_slice(j).map_err(|_| "unreadable props")?;
        let o = v.as_object_mut().ok_or("unreadable props")?;
        for value in o.values_mut() {
            if value.get("$text").is_some() {
                let text = crate::protocol::shared_text_of(value).ok_or("a shared text is gone")?;
                *value = Value::String(text.to_string());
            }
        }
        if o.remove("svgKey").is_some() {
            o.remove("svgBase");
            o.remove("svgEdits");
            match &node.props.svg {
                Some(svg) => {
                    o.insert("svg".into(), Value::String(svg.clone()));
                }
                None => {
                    o.remove("svg");
                }
            }
        }
        if focused {
            o.insert("autoFocus".into(), Value::Bool(true));
        }
        if window {
            o.insert("visible".into(), Value::Bool(true));
            o.remove("activate");
        }
        self.images(&mut v)?;
        serde_json::to_vec(&v).map_err(|_| "unreadable props")
    }

    fn images(&mut self, v: &mut Value) -> Step {
        match v {
            Value::String(s) => {
                let Some(id) = s.strip_prefix("blob:").and_then(|d| d.parse::<u32>().ok()) else { return Ok(()) };
                if let Some(new) = self.blobs.get(&id) {
                    *s = format!("blob:{new}");
                    return Ok(());
                }
                let bytes = self.e.blobs.get(&id).ok_or("an image is gone")?;
                if self.blob_bytes + bytes.len() > MAX_IMAGE_BYTES {
                    return Err("images too large");
                }
                self.blob_bytes += bytes.len();
                self.next += 1;
                let new = self.next;
                self.blobs.insert(id, new);
                self.images.push(11);
                self.images.extend_from_slice(&new.to_le_bytes());
                self.images.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
                self.images.extend_from_slice(bytes);
                *s = format!("blob:{new}");
                Ok(())
            }
            Value::Array(a) => a.iter_mut().try_for_each(|x| self.images(x)),
            Value::Object(o) => o.values_mut().try_for_each(|x| self.images(x)),
            _ => Ok(()),
        }
    }
}

fn capture(e: &Engine) -> Taken {
    let Some(main) = e.main_node.filter(|m| !is_ours(*m)) else { return Taken::Hidden };
    let Some(slot) = e.windows.get(&main) else { return Taken::Hidden };
    if slot.handle.is_none() || slot.applied.visible == Some(false) || e.tree.get(main).is_some_and(|n| !crate::windows::opens(&n.props)) {
        return Taken::Hidden;
    }
    let mut w = Writer { e, out: Vec::new(), images: Vec::new(), ids: HashMap::new(), blobs: HashMap::new(), blob_bytes: 0, next: BASE, focus: slot.focus.as_ref().map(|(k, _, _)| k.clone()) };
    if let Err(why) = w.node(main, true, 0) {
        return Taken::Unfaithful(why);
    }
    let id = w.id(main);
    w.out.push(4);
    w.out.extend_from_slice(&0u32.to_le_bytes());
    w.out.extend_from_slice(&id.to_le_bytes());
    let mut frame = std::mem::take(&mut w.images);
    frame.append(&mut w.out);
    if frame.len() > MAX_BYTES {
        return Taken::Unfaithful("too large");
    }
    Taken::Frame(frame)
}