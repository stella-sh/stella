//! The PDF worker: reads and draws one untrusted file in a process of its own (this binary with `--pdf-worker`), and
//! the document the window's viewer holds in its place. A file that crashes the parser, hangs it or eats memory ends
//! its worker, never the window: the worker starts again, what was asked is asked once more on its own, and the page
//! that ends it a second time stays blank.
//!
//! Frames both ways: `u32` head length, `u32` body length (little endian), a JSON head, a raw body.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, RwLock};
use std::time::{Duration, Instant};

use reader_rune_view::reader_core::{
    Backend, Bitmap, CancelToken, DocInfo, Document, Error, ErrorKind, LinkTarget, NamedAction, PageContent, PageLink, PageTheme, PixelRect, Point, Quad, Rasterizer, RawGlyph, RenderRequest,
    Result, Size, Transform,
};
use serde_json::{Value, json};

pub const ARG: &str = "--pdf-worker";
/// Drawn pages a worker keeps for the next tile, and how long it sits unasked before it lets go of all it can remake.
const LISTS: usize = 96 << 20;
const REST: Duration = Duration::from_secs(5);
/// What a worker may hold before the system refuses it more.
const MEMORY: u64 = 3 << 30;
const HEAD_MAX: usize = 8 << 20;
/// A file given as bytes, and what comes back for one question.
const FILE_MAX: usize = 1 << 30;
const ANSWER_MAX: usize = 256 << 20;
/// What the window lays out, whatever the file or its worker says: this many pages, each between a point and this.
const PAGES_MAX: usize = 100_000;
const SIDE_MAX: f32 = 1e6;
/// Letters of one page the window takes (about 600 bytes each there), and of its dense pages, which no book or form
/// has, before it lets go of the text it keeps.
const PAGE_LETTERS: usize = 100_000;
const DENSE_LETTERS: usize = 10_000;
const KEPT_LETTERS: usize = 250_000;
const LETTER: Size = Size::new(612.0, 792.0);
const PATIENCE: Duration = Duration::from_secs(30);
/// The window's thread draws frames: it waits this long for what a pointer needs, then goes without.
const GLANCE: Duration = Duration::from_millis(250);
/// Workers one document may lose before it is given up.
const LOSSES: u32 = 12;
const STACK: usize = 16 << 20;

type Frame = (Value, Vec<u8>);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn send(w: &mut impl Write, head: &Value, body: &[u8]) -> io::Result<()> {
    let head = head.to_string();
    let mut front = Vec::with_capacity(8 + head.len());
    front.extend((head.len() as u32).to_le_bytes());
    front.extend((body.len() as u32).to_le_bytes());
    front.extend(head.as_bytes());
    w.write_all(&front)?;
    w.write_all(body)?;
    w.flush()
}

fn receive(r: &mut impl Read, body_max: usize) -> io::Result<Frame> {
    let mut sizes = [0; 8];
    r.read_exact(&mut sizes)?;
    let size = |at: usize| u32::from_le_bytes([sizes[at], sizes[at + 1], sizes[at + 2], sizes[at + 3]]) as usize;
    let (head, body) = (size(0), size(4));
    if head > HEAD_MAX || body > body_max {
        return Err(io::Error::other("PDF frame too large"));
    }
    let mut text = vec![0; head];
    r.read_exact(&mut text)?;
    let mut bytes = Vec::new();
    r.take(body as u64).read_to_end(&mut bytes)?;
    if bytes.len() != body {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok((serde_json::from_slice(&text)?, bytes))
}

/// Every number that crosses is one the window can measure with.
fn finite(v: f32) -> f32 {
    if v.is_finite() { v.clamp(-1e7, 1e7) } else { 0.0 }
}
fn num(v: &Value, key: &str) -> f32 {
    finite(v.get(key).and_then(Value::as_f64).unwrap_or(0.0) as f32)
}
fn index(v: &Value, key: &str) -> usize {
    v.get(key).and_then(Value::as_u64).unwrap_or(0) as usize
}
fn flag(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or(false)
}
fn floats<const N: usize>(v: &Value, key: &str) -> [f32; N] {
    std::array::from_fn(|i| finite(v.get(key).and_then(|a| a.get(i)).and_then(Value::as_f64).unwrap_or(0.0) as f32))
}
fn floats_from(body: &[u8]) -> impl Iterator<Item = f32> + '_ {
    body.as_chunks::<4>().0.iter().map(|b| finite(f32::from_le_bytes(*b)))
}
fn flat(sizes: &[Size]) -> Vec<u8> {
    sizes.iter().flat_map(|s| [s.w, s.h]).flat_map(f32::to_le_bytes).collect()
}
fn sizes_from(body: &[u8]) -> Vec<Size> {
    floats_from(body).collect::<Vec<_>>().as_chunks::<2>().0.iter().map(|s| if s.iter().all(|v| (1.0..=SIDE_MAX).contains(v)) { Size::new(s[0], s[1]) } else { LETTER }).collect()
}
fn top(v: &Value) -> Option<f32> {
    v.get("top").and_then(Value::as_f64).map(|t| finite(t as f32))
}

fn error_head(e: &Error) -> Value {
    json!({ "error": e.code(), "message": e.message })
}
fn error_from(head: &Value) -> Option<Error> {
    let code = head.get("error")?.as_str()?;
    let kind = [ErrorKind::Io, ErrorKind::InvalidPdf, ErrorKind::Encrypted, ErrorKind::PageOutOfRange, ErrorKind::InvalidArgument, ErrorKind::Cancelled, ErrorKind::Unsupported, ErrorKind::Limit]
        .into_iter()
        .find(|k| k.code() == code)
        .unwrap_or(ErrorKind::Render);
    Some(Error::new(kind, head.get("message").and_then(Value::as_str).unwrap_or_default()))
}

fn link_head(link: &PageLink) -> Option<Value> {
    let target = match &link.target {
        LinkTarget::Page { page, top } => json!({ "page": page, "top": top }),
        LinkTarget::Uri(uri) => json!({ "uri": uri }),
        LinkTarget::Named(a) => json!({ "named": match a {
            NamedAction::NextPage => "next",
            NamedAction::PrevPage => "previous",
            NamedAction::FirstPage => "first",
            NamedAction::LastPage => "last",
            NamedAction::GoBack => "back",
            NamedAction::GoForward => "forward",
            _ => return None,
        } }),
        _ => return None,
    };
    Some(json!({ "rect": link.rect, "to": target }))
}
fn link_from(v: &Value) -> Option<PageLink> {
    let to = v.get("to")?;
    let target = if let Some(uri) = to.get("uri") {
        LinkTarget::Uri(uri.as_str()?.to_owned())
    } else if let Some(named) = to.get("named") {
        LinkTarget::Named(match named.as_str()? {
            "next" => NamedAction::NextPage,
            "previous" => NamedAction::PrevPage,
            "first" => NamedAction::FirstPage,
            "last" => NamedAction::LastPage,
            "back" => NamedAction::GoBack,
            _ => NamedAction::GoForward,
        })
    } else {
        LinkTarget::Page { page: index(to, "page"), top: top(to) }
    };
    Some(PageLink { rect: floats(v, "rect"), target, next: Vec::new() })
}

const INVISIBLE: u8 = 1;
const COVERED: u8 = 2;

fn content_body(c: &PageContent) -> Vec<u8> {
    let mut out = Vec::with_capacity(c.glyphs.len() * 48);
    let quad = |out: &mut Vec<u8>, q: &Quad| q.points.iter().for_each(|p| out.extend([p.x, p.y].into_iter().flat_map(f32::to_le_bytes)));
    for g in &c.glyphs {
        let text = &g.text.as_bytes()[..g.text.floor_char_boundary(u16::MAX as usize)];
        out.extend((text.len() as u16).to_le_bytes());
        out.extend(text);
        quad(&mut out, &g.quad);
        out.extend(g.size.to_le_bytes());
        out.push(u8::from(g.invisible) * INVISIBLE + u8::from(g.covered) * COVERED);
        out.extend(g.mcid.unwrap_or(-1).to_le_bytes());
    }
    c.images.iter().for_each(|q| quad(&mut out, q));
    out
}
fn content_from(head: &Value, mut body: &[u8]) -> Option<PageContent> {
    fn take<const N: usize>(b: &mut &[u8]) -> Option<[u8; N]> {
        let (front, rest) = b.split_first_chunk::<N>()?;
        *b = rest;
        Some(*front)
    }
    fn quad(b: &mut &[u8]) -> Option<Quad> {
        let v: Vec<f32> = floats_from(&take::<32>(b)?).collect();
        Some(Quad { points: std::array::from_fn(|i| Point::new(v[i * 2], v[i * 2 + 1])) })
    }
    let b = &mut body;
    let mut c = PageContent { paths: index(head, "paths"), ..Default::default() };
    for _ in 0..index(head, "glyphs").min(PAGE_LETTERS) {
        let len = u16::from_le_bytes(take(b)?) as usize;
        let (text, rest) = b.split_at_checked(len)?;
        *b = rest;
        let text = String::from_utf8_lossy(text).into_owned();
        let (quad, size, [flags], mcid) = (quad(b)?, finite(f32::from_le_bytes(take(b)?)), take::<1>(b)?, i32::from_le_bytes(take(b)?));
        c.glyphs.push(RawGlyph { text, quad, size, invisible: flags & INVISIBLE != 0, covered: flags & COVERED != 0, mcid: (mcid >= 0).then_some(mcid), ..Default::default() });
    }
    // Past the limit the images' place in the body isn't known.
    if c.glyphs.len() == index(head, "glyphs") {
        for _ in 0..index(head, "images").min(PAGE_LETTERS) {
            c.images.push(quad(b)?);
        }
    }
    Some(c)
}

fn request_head(r: &RenderRequest) -> Value {
    json!({ "op": "render", "page": r.page, "night": r.theme == PageTheme::Night, "scale": r.scale, "region": r.region.map(|p| [p.x, p.y, p.w, p.h]), "annotations": r.annotations, "noZoom": r.no_zoom,
        "threads": r.threads, "list": r.display_list, "provisional": r.provisional_ok, "background": r.background })
}
fn request_from(v: &Value) -> RenderRequest {
    let whole = |key: &str, i: usize| v.get(key).and_then(|a| a.get(i)).and_then(Value::as_u64);
    let mut r = RenderRequest::page(index(v, "page"), num(v, "scale"));
    r.theme = PageTheme::from_dark(flag(v, "night"));
    r.region = whole("region", 0).map(|_| {
        let [x, y, w, h] = std::array::from_fn(|i| whole("region", i).unwrap_or(0) as u32);
        PixelRect::new(x, y, w, h)
    });
    (r.annotations, r.no_zoom, r.display_list, r.provisional_ok) = (flag(v, "annotations"), flag(v, "noZoom"), flag(v, "list"), flag(v, "provisional"));
    r.threads = index(v, "threads") as u16;
    r.background = std::array::from_fn(|i| whole("background", i).unwrap_or(255) as u8);
    r
}

// ---- The worker ----

pub fn run() -> i32 {
    confine::before_reading();
    let mut input = io::stdin().lock();
    let out = Arc::new(Mutex::new(io::stdout()));
    let Ok((ask, bytes)) = receive(&mut input, FILE_MAX) else { return 1 };
    let password = ask.get("password").and_then(Value::as_str);
    let opened = match ask.get("path").and_then(Value::as_str) {
        // Opened by its path, a big file is mapped, and Windows lets nobody save over a file while it is.
        #[cfg(windows)]
        Some(path) => std::fs::read(path).map_err(|e| Error::new(ErrorKind::Io, format!("{path}: {e}"))).and_then(|bytes| Document::from_bytes(bytes, password)),
        #[cfg(not(windows))]
        Some(path) => Document::open_with_password(path, password),
        None => Document::from_bytes(bytes, password),
    };
    let doc = match opened {
        Ok(doc) => doc,
        Err(e) => {
            let _ = send(&mut *lock(&out), &error_head(&e), &[]);
            return 0;
        }
    };
    let info = doc.info();
    let known = doc.page_sizes_known();
    let first = if known { flat(&doc.page_sizes()) } else { flat(&[doc.page_size(0).unwrap_or_default()]) };
    let head = json!({ "pages": doc.page_count(), "known": known, "title": info.title, "encrypted": info.encrypted, "layout": info.page_layout, "direction": info.direction });
    if send(&mut *lock(&out), &head, &first).is_err() {
        return 1;
    }
    reader_rune_view::reader_core::set_display_list_budget(LISTS);
    let running: Arc<Mutex<HashMap<u64, CancelToken>>> = Arc::default();
    let asked = Arc::new(AtomicU64::new(0));
    rest(running.clone(), asked.clone(), doc.clone());
    let lane = |threads: usize| {
        let (jobs, queue) = mpsc::channel::<(u64, Value, CancelToken)>();
        let queue = Arc::new(Mutex::new(queue));
        for _ in 0..threads {
            let (queue, out, running, doc) = (queue.clone(), out.clone(), running.clone(), doc.clone());
            let _ = std::thread::Builder::new().name("pdf-page".into()).stack_size(STACK).spawn(move || {
                loop {
                    let Ok((id, ask, cancel)) = lock(&queue).recv() else { return };
                    let (mut head, body) = answer(&doc, &ask, &cancel).unwrap_or_else(|e| (error_head(&e), Vec::new()));
                    head["id"] = json!(id);
                    lock(&running).remove(&id);
                    if send(&mut *lock(&out), &head, &body).is_err() {
                        std::process::exit(1);
                    }
                }
            });
        }
        jobs
    };
    let drawing = lane(std::thread::available_parallelism().map_or(4, |n| n.get().clamp(2, 8)));
    // Apart from the drawing, so a page's text and links don't wait for tiles.
    let reading = lane(2);
    while let Ok((ask, _)) = receive(&mut input, 0) {
        asked.fetch_add(1, Ordering::Relaxed);
        let id = ask.get("id").and_then(Value::as_u64).unwrap_or(0);
        let op = ask.get("op").and_then(Value::as_str);
        if op == Some("cancel") {
            if let Some(token) = lock(&running).get(&id) {
                token.cancel();
            }
            continue;
        }
        let token = CancelToken::new();
        lock(&running).insert(id, token.clone());
        if if op == Some("render") { &drawing } else { &reading }.send((id, ask, token)).is_err() {
            break;
        }
    }
    0
}

/// Lets go of fonts, pictures and drawn pages once nothing has been asked for [`REST`].
fn rest(running: Arc<Mutex<HashMap<u64, CancelToken>>>, asked: Arc<AtomicU64>, doc: Document) {
    let _ = std::thread::Builder::new().name("pdf-rest".into()).spawn(move || {
        let (mut before, mut rested) = (0, u64::MAX);
        loop {
            std::thread::sleep(REST);
            let now = asked.load(Ordering::Relaxed);
            if now == before && now != rested && lock(&running).is_empty() {
                doc.trim_text();
                reader_rune_view::reader_core::trim_caches(true);
                rested = now;
            }
            before = now;
        }
    });
}

fn answer(doc: &Document, ask: &Value, cancel: &CancelToken) -> Result<Frame> {
    let page = index(ask, "page");
    Ok(match ask.get("op").and_then(Value::as_str).unwrap_or_default() {
        "render" => {
            let b = doc.render(&request_from(ask), cancel)?;
            let t = b.page_to_pixel;
            (json!({ "w": b.width, "h": b.height, "map": [t.a, t.b, t.c, t.d, t.e, t.f], "truncated": b.truncated, "provisional": b.provisional }), b.data)
        }
        "content" => {
            let (_, c) = doc.styled_page(page)?;
            (json!({ "glyphs": c.glyphs.len(), "images": c.images.len(), "paths": c.paths }), content_body(&c))
        }
        "links" => (json!({ "links": doc.links(page).iter().filter_map(link_head).collect::<Vec<_>>() }), Vec::new()),
        "size" => (json!({}), flat(&[doc.page_size(page)?])),
        "sizes" => (json!({}), flat(&doc.page_sizes())),
        "dest" => {
            let to = doc.resolve_named_dest(ask.get("name").and_then(Value::as_str).unwrap_or_default());
            (json!({ "page": to.map(|t| t.0), "top": to.and_then(|t| t.1) }), Vec::new())
        }
        _ => return Err(Error::new(ErrorKind::InvalidArgument, "unknown request")),
    })
}

// ---- The window's side ----

#[derive(Clone)]
pub enum Source {
    Path(PathBuf),
    Bytes(Arc<[u8]>),
}

static WINDOW: OnceLock<std::thread::ThreadId> = OnceLock::new();

/// Called on the window's thread, which then never waits on a worker longer than [`GLANCE`].
pub fn on_window_thread() {
    let _ = WINDOW.set(std::thread::current().id());
}
fn glancing() -> bool {
    WINDOW.get() == Some(&std::thread::current().id())
}

/// What a worker still owes an answer to, and when it last gave one (or was asked with nothing owed).
struct Pulse {
    owed: u64,
    since: Instant,
}

struct Worker {
    child: Arc<Mutex<Child>>,
    /// To the thread that writes to it: a pipe a stuck worker has let fill up holds up no one else.
    input: Sender<Value>,
    waiting: Arc<Mutex<Option<HashMap<u64, Sender<Frame>>>>>,
    pulse: Arc<Mutex<Pulse>>,
    next: AtomicU64,
    _held: confine::Held,
}

impl Worker {
    /// Its answers thread then sees the pipe close and reaps it, and holds the child only while doing that.
    fn stop(&self) {
        if let Ok(mut child) = self.child.try_lock() {
            let _ = child.kill();
        }
    }
    /// How long it has said nothing while it owes an answer. Counts what was cancelled, which it answers too.
    fn silence(&self) -> Duration {
        let pulse = lock(&self.pulse);
        if pulse.owed == 0 { Duration::ZERO } else { pulse.since.elapsed() }
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.stop();
    }
}

struct Remote {
    source: Source,
    password: Option<String>,
    worker: Mutex<(Option<Arc<Worker>>, u32)>,
    /// Held to write by what is asked again after a loss, so a second loss is its own.
    turns: RwLock<()>,
    bad: Mutex<Vec<usize>>,
    links: Mutex<HashMap<usize, Vec<PageLink>>>,
    letters: AtomicUsize,
    opening: Frame,
    pages: usize,
    first: Size,
    sizes: OnceLock<Vec<Size>>,
}

/// Some document's pages have given more text than the window keeps.
pub static FULL: AtomicBool = AtomicBool::new(false);
/// Files a new worker found changed since they were opened, for the window to open again.
pub static CHANGED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

fn lost(what: &str) -> Error {
    Error::new(ErrorKind::Render, what)
}

fn start(source: &Source, password: Option<&str>) -> Result<(Worker, Frame)> {
    let failed = |e: io::Error| Error::new(ErrorKind::Io, format!("the PDF reader didn't start: {e}"));
    let mut cmd = Command::new(crate::pdf_view::engine_path().map_err(failed)?);
    cmd.arg(ARG).env_clear().stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    cmd.envs(confine::ENVIRONMENT.iter().filter_map(|k| Some((k, std::env::var_os(k)?))));
    confine::prepare(&mut cmd);
    let mut child = cmd.spawn().map_err(failed)?;
    let held = confine::hold(&child).map_err(|e| {
        let _ = child.kill();
        let _ = child.wait();
        failed(e)
    })?;
    let (Some(mut pipe), Some(mut output)) = (child.stdin.take(), child.stdout.take()) else { return Err(lost("no pipe")) };
    let (input, asks) = mpsc::channel::<Value>();
    let worker = Worker {
        child: Arc::new(Mutex::new(child)),
        input,
        waiting: Arc::new(Mutex::new(Some(HashMap::new()))),
        pulse: Arc::new(Mutex::new(Pulse { owed: 0, since: Instant::now() })),
        next: AtomicU64::new(1),
        _held: held,
    };
    let ask = json!({ "path": match source { Source::Path(p) => Some(p.to_string_lossy()), Source::Bytes(_) => None }, "password": password });
    let bytes: Arc<[u8]> = match source {
        Source::Bytes(b) => b.clone(),
        Source::Path(_) => Arc::default(),
    };
    let (opened, wait) = mpsc::channel();
    let (waiting, pulse, child) = (worker.waiting.clone(), worker.pulse.clone(), worker.child.clone());
    std::thread::Builder::new()
        .name("pdf-answers".into())
        .spawn(move || {
            if let Ok(frame) = receive(&mut output, ANSWER_MAX) {
                let _ = opened.send(frame);
                while let Ok(frame) = receive(&mut output, ANSWER_MAX) {
                    {
                        let mut pulse = lock(&pulse);
                        *pulse = Pulse { owed: pulse.owed.saturating_sub(1), since: Instant::now() };
                    }
                    let id = frame.0.get("id").and_then(Value::as_u64).unwrap_or(0);
                    let to = lock(&waiting).as_mut().and_then(|w| w.remove(&id));
                    if let Some(to) = to {
                        let _ = to.send(frame);
                    }
                }
            }
            lock(&waiting).take();
            drop((opened, output));
            let mut child = lock(&child);
            let _ = child.kill();
            let _ = child.wait();
        })
        .map_err(failed)?;
    std::thread::Builder::new()
        .name("pdf-asks".into())
        .spawn(move || {
            let mut sent = send(&mut pipe, &ask, &bytes);
            drop(bytes);
            while sent.is_ok() {
                let Ok(ask) = asks.recv() else { return };
                sent = send(&mut pipe, &ask, &[]);
            }
        })
        .map_err(failed)?;
    let unreadable = || Error::new(ErrorKind::InvalidPdf, "this file can't be read");
    let frame = wait.recv_timeout(PATIENCE).map_err(|_| unreadable())?;
    match error_from(&frame.0) {
        Some(e) => Err(e),
        None if index(&frame.0, "pages") == 0 => Err(unreadable()),
        None => Ok((worker, frame)),
    }
}

pub fn open(source: Source, password: Option<String>) -> Result<Document> {
    let (worker, opening) = start(&source, password.as_deref())?;
    let mut read = sizes_from(&opening.1);
    let first = read.first().copied().unwrap_or(LETTER);
    let pages = index(&opening.0, "pages").min(PAGES_MAX);
    let sizes = OnceLock::new();
    if flag(&opening.0, "known") {
        read.resize(pages, first);
        let _ = sizes.set(read);
    }
    Ok(Document::from_backend(Box::new(Remote { source, password, worker: Mutex::new((Some(Arc::new(worker)), 0)), turns: RwLock::default(), bad: Mutex::default(), links: Mutex::default(), letters: AtomicUsize::new(0), opening, pages, first, sizes })))
}

enum Outcome {
    Answer(Frame),
    Cancelled,
    Lost,
}

impl Remote {
    fn worker(&self) -> Result<Arc<Worker>> {
        let mut slot = lock(&self.worker);
        if let Some(w) = &slot.0 {
            return Ok(w.clone());
        }
        if slot.1 >= LOSSES {
            return Err(lost("this PDF keeps ending its reader"));
        }
        let (worker, opening) = start(&self.source, self.password.as_deref()).inspect_err(|_| slot.1 += 1)?;
        if opening != self.opening {
            slot.1 = LOSSES;
            if let Source::Path(path) = &self.source {
                lock(&CHANGED).push(path.clone());
                crate::windows::wake_all();
            }
            return Err(lost("this PDF has changed"));
        }
        let worker = Arc::new(worker);
        slot.0 = Some(worker.clone());
        Ok(worker)
    }

    fn drop_worker(&self, gone: &Arc<Worker>) {
        let mut slot = lock(&self.worker);
        if slot.0.as_ref().is_some_and(|w| Arc::ptr_eq(w, gone)) {
            slot.0 = None;
            slot.1 += 1;
        }
    }

    fn once(&self, ask: &Value, cancel: Option<&CancelToken>) -> Result<Outcome> {
        let glance = glancing();
        let worker = if glance { self.worker.try_lock().ok().and_then(|w| w.0.clone()).ok_or_else(|| lost("busy"))? } else { self.worker()? };
        if glance && worker.silence() >= GLANCE {
            return Err(lost("busy"));
        }
        let id = worker.next.fetch_add(1, Ordering::Relaxed);
        let (to, wait) = mpsc::channel();
        match lock(&worker.waiting).as_mut() {
            Some(waiting) => waiting.insert(id, to),
            None => {
                self.drop_worker(&worker);
                return Ok(Outcome::Lost);
            }
        };
        let mut ask = ask.clone();
        ask["id"] = json!(id);
        {
            let mut pulse = lock(&worker.pulse);
            *pulse = Pulse { owed: pulse.owed + 1, since: if pulse.owed == 0 { Instant::now() } else { pulse.since } };
        }
        if worker.input.send(ask).is_err() {
            self.drop_worker(&worker);
            return Ok(Outcome::Lost);
        }
        let asked = Instant::now();
        loop {
            match wait.recv_timeout(if glance { GLANCE } else if cancel.is_some() { Duration::from_millis(8) } else { PATIENCE }) {
                Ok(frame) => return Ok(Outcome::Answer(frame)),
                Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) if glance => return Err(lost("busy")),
                Err(RecvTimeoutError::Timeout) => {}
            }
            if asked.elapsed() >= PATIENCE || worker.silence() >= PATIENCE {
                worker.stop();
                break;
            }
            if cancel.is_some_and(CancelToken::is_cancelled) {
                if let Some(waiting) = lock(&worker.waiting).as_mut() {
                    waiting.remove(&id);
                }
                let _ = worker.input.send(json!({ "op": "cancel", "id": id }));
                return Ok(Outcome::Cancelled);
            }
        }
        self.drop_worker(&worker);
        Ok(Outcome::Lost)
    }

    fn ask(&self, ask: Value, page: Option<usize>, cancel: Option<&CancelToken>) -> Result<Frame> {
        let bad = || page.is_some_and(|p| lock(&self.bad).contains(&p));
        if glancing() {
            let _shared = self.turns.try_read().map_err(|_| lost("busy"))?;
            return match self.once(&ask, cancel)? {
                Outcome::Answer(frame) => error_from(&frame.0).map_or(Ok(frame), Err),
                Outcome::Cancelled | Outcome::Lost => Err(lost("busy")),
            };
        }
        for alone in [false, true] {
            if bad() {
                break;
            }
            let _shared = (!alone).then(|| self.turns.read());
            let _alone = alone.then(|| self.turns.write());
            match self.once(&ask, cancel)? {
                Outcome::Answer(frame) => return error_from(&frame.0).map_or(Ok(frame), Err),
                Outcome::Cancelled => return Err(Error::cancelled()),
                Outcome::Lost => {}
            }
        }
        if let Some(p) = page
            && !bad()
        {
            lock(&self.bad).push(p);
        }
        Err(lost("this page can't be read"))
    }
}

impl Backend for Remote {
    fn name(&self) -> &'static str {
        "hayro"
    }
    fn page_count(&self) -> usize {
        self.pages
    }
    fn page_size(&self, page: usize) -> Result<Size> {
        if let Some(sizes) = self.sizes.get() {
            return sizes.get(page).copied().ok_or_else(|| Error::page(page, sizes.len()));
        }
        if page == 0 {
            return Ok(self.first);
        }
        let (_, body) = self.ask(json!({ "op": "size", "page": page }), Some(page), None)?;
        sizes_from(&body).first().copied().ok_or_else(|| Error::page(page, self.page_count()))
    }
    fn page_sizes(&self) -> Vec<Size> {
        // Another thread may be asking, which the window's never waits for.
        if glancing() {
            return self.sizes.get().cloned().unwrap_or_else(|| vec![self.first; self.pages]);
        }
        self.sizes
            .get_or_init(|| {
                let mut read = self.ask(json!({ "op": "sizes" }), None, None).map(|(_, body)| sizes_from(&body)).unwrap_or_default();
                read.resize(self.page_count(), self.first);
                read
            })
            .clone()
    }
    fn page_sizes_known(&self) -> bool {
        self.sizes.get().is_some()
    }
    fn info(&self) -> DocInfo {
        let text = |key: &str| self.opening.0.get(key).and_then(Value::as_str).map(str::to_owned);
        DocInfo { title: text("title"), encrypted: flag(&self.opening.0, "encrypted"), page_layout: text("layout"), direction: text("direction"), ..Default::default() }
    }
    fn outline(&self) -> Vec<reader_rune_view::reader_core::OutlineItem> {
        Vec::new()
    }
    fn resolve_named_dest(&self, name: &str) -> Option<(usize, Option<f32>)> {
        let (head, _) = self.ask(json!({ "op": "dest", "name": name }), None, None).ok()?;
        Some((head.get("page")?.as_u64()? as usize, top(&head))).filter(|to| to.0 < self.pages)
    }
    fn links(&self, page: usize) -> Vec<PageLink> {
        if let Some(links) = lock(&self.links).get(&page) {
            return links.clone();
        }
        let Ok((head, _)) = self.ask(json!({ "op": "links", "page": page }), Some(page), None) else { return Vec::new() };
        let links: Vec<PageLink> = head.get("links").and_then(Value::as_array).map(|l| l.iter().filter_map(link_from).collect()).unwrap_or_default();
        lock(&self.links).insert(page, links.clone());
        links
    }
    fn content(&self, page: usize) -> Result<PageContent> {
        let (head, body) = self.ask(json!({ "op": "content", "page": page }), Some(page), None)?;
        let content = content_from(&head, &body).ok_or_else(|| lost("this page's text can't be read"))?;
        let letters = content.glyphs.len();
        if letters > DENSE_LETTERS && self.letters.fetch_add(letters, Ordering::Relaxed) + letters > KEPT_LETTERS {
            self.letters.store(0, Ordering::Relaxed);
            FULL.store(true, Ordering::Relaxed);
        }
        Ok(content)
    }
    fn rasterizer(&self) -> &dyn Rasterizer {
        self
    }
}

impl Rasterizer for Remote {
    fn render(&self, req: &RenderRequest, cancel: &CancelToken) -> Result<Bitmap> {
        let (head, data) = self.ask(request_head(req), Some(req.page), Some(cancel))?;
        let (width, height) = (index(&head, "w"), index(&head, "h"));
        if width == 0 || height == 0 || width > u16::MAX as usize || height > u16::MAX as usize || data.len() != width * height * 4 {
            return Err(lost("the page came back the wrong size"));
        }
        let [a, b, c, d, e, f] = floats(&head, "map");
        Ok(Bitmap { width: width as u32, height: height as u32, data, page_to_pixel: Transform { a, b, c, d, e, f }, truncated: flag(&head, "truncated"), provisional: flag(&head, "provisional") })
    }
}

/// What a worker is held to besides being its own process: it reads files and draws, so it gets no network (Windows aside), starts no
/// program, changes no file, and is refused memory past [`MEMORY`].
mod confine {
    use super::*;

    #[cfg(unix)]
    pub const ENVIRONMENT: &[&str] = &["HOME", "LANG", "LC_ALL", "LD_LIBRARY_PATH", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_CONFIG_DIRS", "XDG_DATA_HOME", "XDG_DATA_DIRS", "FONTCONFIG_FILE", "FONTCONFIG_PATH"];
    #[cfg(windows)]
    pub const ENVIRONMENT: &[&str] = &["SystemRoot", "windir", "SystemDrive", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "PATH"];

    #[cfg(unix)]
    pub type Held = ();
    #[cfg(unix)]
    pub fn prepare(_: &mut Command) {}
    #[cfg(unix)]
    pub fn hold(_: &Child) -> io::Result<Held> {
        Ok(())
    }

    #[cfg(target_os = "linux")]
    pub fn before_reading() {
        use libc::*;
        #[cfg(target_arch = "x86_64")]
        const ARCH: u32 = 0xc000_003e;
        #[cfg(target_arch = "aarch64")]
        const ARCH: u32 = 0xc000_00b7;
        // Every right in Landlock's first version that changes a file or directory.
        const WRITES: u64 = 0b1_1111_1111_0010;
        let ins = |code: u32, k: u32, jt: u8, jf: u8| sock_filter { code: code as u16, k, jt, jf };
        let ret = |v: u32| ins(BPF_RET | BPF_K, v, 0, 0);
        let mut filter = vec![ins(BPF_LD | BPF_W | BPF_ABS, 4, 0, 0), ins(BPF_JMP | BPF_JEQ | BPF_K, ARCH, 1, 0), ret(SECCOMP_RET_KILL_PROCESS), ins(BPF_LD | BPF_W | BPF_ABS, 0, 0, 0)];
        // x86's second numbering of the same calls.
        #[cfg(target_arch = "x86_64")]
        filter.extend([ins(BPF_JMP | BPF_JGE | BPF_K, 0x4000_0000, 0, 1), ret(SECCOMP_RET_ERRNO | EPERM as u32)]);
        #[cfg(target_arch = "x86_64")]
        const BY_PATH: &[i64] = &[SYS_chmod, SYS_chown, SYS_lchown, SYS_utime, SYS_utimes, SYS_futimesat, SYS_creat, SYS_mkdir, SYS_rmdir, SYS_unlink, SYS_rename, SYS_link, SYS_symlink, SYS_mknod];
        #[cfg(target_arch = "aarch64")]
        const BY_PATH: &[i64] = &[];
        // Kernels without Landlock, and what its first version lets through.
        let changes = [SYS_mkdirat, SYS_unlinkat, SYS_renameat, SYS_renameat2, SYS_linkat, SYS_symlinkat, SYS_mknodat, SYS_truncate, SYS_fchmod, SYS_fchmodat, SYS_fchown, SYS_fchownat, SYS_utimensat, SYS_setxattr, SYS_lsetxattr, SYS_removexattr, SYS_lremovexattr];
        let reach = [SYS_socket, SYS_connect, SYS_execve, SYS_execveat, SYS_ptrace, SYS_process_vm_readv, SYS_process_vm_writev, SYS_kill, SYS_tkill, SYS_pidfd_open, SYS_bpf, SYS_io_uring_setup, SYS_mount, SYS_unshare, SYS_setns, SYS_keyctl];
        for &nr in reach.iter().chain(&changes).chain(BY_PATH) {
            filter.extend([ins(BPF_JMP | BPF_JEQ | BPF_K, nr as u32, 0, 1), ret(SECCOMP_RET_ERRNO | EPERM as u32)]);
        }
        // openat2 keeps its flags where a filter can't read them, and calls newer than these would go unjudged.
        filter.extend([ins(BPF_JMP | BPF_JEQ | BPF_K, SYS_openat2 as u32, 1, 0), ins(BPF_JMP | BPF_JGE | BPF_K, 450, 0, 1), ret(SECCOMP_RET_ERRNO | ENOSYS as u32)]);
        #[cfg(target_arch = "x86_64")]
        const OPENS: &[(i64, u32)] = &[(SYS_openat, 2), (SYS_open, 1)];
        #[cfg(target_arch = "aarch64")]
        const OPENS: &[(i64, u32)] = &[(SYS_openat, 2)];
        for &(nr, flags) in OPENS {
            filter.extend([
                ins(BPF_JMP | BPF_JEQ | BPF_K, nr as u32, 0, 4),
                ins(BPF_LD | BPF_W | BPF_ABS, 16 + 8 * flags, 0, 0),
                ins(BPF_JMP | BPF_JSET | BPF_K, (O_ACCMODE | O_CREAT | O_TRUNC) as u32, 0, 1),
                ret(SECCOMP_RET_ERRNO | EACCES as u32),
                ret(SECCOMP_RET_ALLOW),
            ]);
        }
        filter.push(ret(SECCOMP_RET_ALLOW));
        let program = sock_fprog { len: filter.len() as u16, filter: filter.as_mut_ptr() };
        let data = rlimit { rlim_cur: MEMORY, rlim_max: MEMORY };
        let core = rlimit { rlim_cur: 0, rlim_max: 0 };
        // SAFETY: before any other thread starts; each call takes live, correctly sized structures.
        unsafe {
            close_range(3, c_uint::MAX, 0);
            setrlimit(RLIMIT_DATA, &data);
            setrlimit(RLIMIT_CORE, &core);
            prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
            let rules = syscall(SYS_landlock_create_ruleset, &WRITES, 8usize, 0u32);
            if rules >= 0 {
                syscall(SYS_landlock_restrict_self, rules, 0u32);
                close(rules as i32);
            }
            if syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0u32, &program) != 0 {
                exit(1);
            }
        }
    }

    #[cfg(target_os = "macos")]
    pub fn before_reading() {
        unsafe extern "C" {
            fn sandbox_init(profile: *const libc::c_char, flags: u64, error: *mut *mut libc::c_char) -> i32;
            fn sandbox_check(pid: libc::pid_t, operation: *const libc::c_char, filter: i32, ...) -> i32;
        }
        // The sandbox refuses only what is opened after it: what the window's process had open came along, and is closed.
        let mut open = [libc::proc_fdinfo { proc_fd: -1, proc_fdtype: 0 }; 256];
        loop {
            // SAFETY: fills at most the size given with whole records about this process.
            let bytes = unsafe { libc::proc_pidinfo(libc::getpid(), libc::PROC_PIDLISTFDS, 0, open.as_mut_ptr().cast(), size_of_val(&open) as i32) };
            let count = usize::try_from(bytes).unwrap_or(0) / size_of::<libc::proc_fdinfo>();
            let inherited: Vec<i32> = open[..count].iter().map(|x| x.proc_fd).filter(|&fd| fd > 2).collect();
            for &fd in &inherited {
                // SAFETY: before this process opened anything of its own.
                unsafe { libc::close(fd) };
            }
            if count < open.len() || inherited.is_empty() {
                break;
            }
        }
        let mut error = std::ptr::null_mut();
        // System services would still do these for it: Launch Services starts programs, cfprefsd writes preferences.
        let profile = c"(version 1)(allow default)(deny network*)(deny file-write*)(deny process-exec*)(deny process-fork)(deny signal)(allow signal (target self))(deny mach-lookup)";
        // SAFETY: an inline, NUL-terminated profile, before any other thread starts.
        let confined = unsafe { sandbox_init(profile.as_ptr(), 0, &mut error) } == 0;
        // macOS refuses a second sandbox to a process that inherited one, which then holds it instead.
        // SAFETY: no operation asks only whether this process is in a sandbox.
        if !confined && unsafe { sandbox_check(libc::getpid(), std::ptr::null(), 0) } == 0 {
            std::process::exit(1);
        }
        // macOS has no limit on a process's memory to set, so it watches its own.
        let _ = std::thread::Builder::new().name("pdf-memory".into()).spawn(|| {
            loop {
                std::thread::sleep(Duration::from_millis(50));
                let mut used = std::mem::MaybeUninit::<libc::rusage_info_v2>::zeroed();
                // SAFETY: the flavour matches the zeroed structure it fills.
                let ok = unsafe { libc::proc_pid_rusage(libc::getpid(), libc::RUSAGE_INFO_V2, used.as_mut_ptr().cast()) } == 0;
                // SAFETY: zeroed, then filled on success; every bit pattern is valid.
                if ok && unsafe { used.assume_init() }.ri_phys_footprint > MEMORY {
                    std::process::exit(1);
                }
            }
        });
    }

    #[cfg(windows)]
    pub type Held = std::os::windows::io::OwnedHandle;
    #[cfg(windows)]
    pub fn prepare(cmd: &mut Command) {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(windows::Win32::System::Threading::CREATE_NO_WINDOW.0);
    }
    /// The job is joined before the worker is sent its file, and ends it when the window's process ends.
    #[cfg(windows)]
    pub fn hold(child: &Child) -> io::Result<Held> {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::JobObjects::*;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
        limits.BasicLimitInformation.ActiveProcessLimit = 1;
        limits.ProcessMemoryLimit = MEMORY as usize;
        // SAFETY: an unnamed job owned from here on, the exact structure for its class, and a live child's handle.
        unsafe {
            let job = OwnedHandle::from_raw_handle(CreateJobObjectW(None, None)?.0);
            let raw = HANDLE(job.as_raw_handle());
            SetInformationJobObject(raw, JobObjectExtendedLimitInformation, (&raw const limits).cast(), size_of_val(&limits) as u32)?;
            AssignProcessToJobObject(raw, HANDLE(child.as_raw_handle()))?;
            Ok(job)
        }
    }
    /// Low integrity: Windows then refuses it writes to the user's files and registry. It keeps the network: only an
    /// AppContainer takes that away.
    #[cfg(windows)]
    pub fn before_reading() {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::Security::*;
        use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
        let mut sid = SID { Revision: 1, SubAuthorityCount: 1, IdentifierAuthority: SECURITY_MANDATORY_LABEL_AUTHORITY, SubAuthority: [0x1000] };
        let label = TOKEN_MANDATORY_LABEL { Label: SID_AND_ATTRIBUTES { Sid: PSID((&raw mut sid).cast()), Attributes: 0x20 } };
        let mut token = HANDLE::default();
        // SAFETY: this process's own token, a one-authority SID and label that live through the call.
        unsafe {
            let lowered = OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_DEFAULT | TOKEN_QUERY, &mut token)
                .and_then(|()| SetTokenInformation(token, TokenIntegrityLevel, (&raw const label).cast(), size_of_val(&label) as u32));
            if lowered.is_err() {
                std::process::exit(1);
            }
            let _ = CloseHandle(token);
        }
    }
}