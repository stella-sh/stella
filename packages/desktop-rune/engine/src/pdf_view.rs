//! `<pdf>`: a PDF drawn in the window by Darkline's viewer widget (reader-rune-view): pages, scrolling, zoom, text
//! selection, links and search, with no WebView. `url` is a file's path, or a name whose bytes `pdf.load` gives.
//! `<pdfpage url page>` is one page of an open `<pdf>` with the same `url`, drawn to the element's size (the page rail).
//!
//! Out: `pdfState` `{ state: "ready", pages, ms } | { state: "painted", ms } | { state: "error" | "password", message }`,
//! `pdfPage` `{ page, total }` (from 1), `pdfZoom` `{ zoom, fit }`, `pdfMatches` `{ total, current, done }`,
//! `pdfLink` `{ url }`, `pdfMenu` `{ x, y, text }`.

pub mod worker;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Instant;

use reader_rune_view::reader_core::{CancelToken, Document, Error, ErrorKind, LinkTarget, RenderRequest, TileKind};
use reader_rune_view::{Fit, PageShadow, PdfView, PdfViewEvent, PdfViewTheme};
use rune::{El, Tx, el};
use serde_json::{Value, json};
use worker::Source;

use crate::props::{Kind, Props};
use crate::windows::Win;

pub struct Slot {
    url: String,
    view: PdfView,
    asked: Instant,
    first: usize,
    painted: bool,
    matches: (usize, Option<usize>, bool),
    query: String,
    source: Option<Source>,
    password: Option<String>,
    /// The latest opening asked for: an earlier one that lands after it is dropped.
    turn: u64,
    /// The pages whose text and links have been asked for, and what a screen reader hears of each: its lines.
    read: HashMap<usize, Lines>,
}

type Lines = Option<Arc<Vec<([f32; 4], String)>>>;

type Opened = (u32, u64, bool, Result<Document, Error>);

static TURN: AtomicU64 = AtomicU64::new(1);
static OPENED: Mutex<Vec<Opened>> = Mutex::new(Vec::new());
static READ: Mutex<Vec<(u32, u64, usize, Lines)>> = Mutex::new(Vec::new());
const LINES_MAX: usize = 400;
/// Bytes given by `pdf.load`, until their element opens them.
static BYTES: Mutex<Option<HashMap<String, Arc<[u8]>>>> = Mutex::new(None);

struct PageSlot {
    want: (u64, usize, u32),
    pixels: rune::Pixels,
}

struct PageJob {
    doc: Document,
    page: usize,
    width: u32,
    pixels: rune::Pixels,
}

thread_local! {
    static DOCS: std::cell::RefCell<HashMap<String, (u32, Document)>> = std::cell::RefCell::default();
    static PAGES: std::cell::RefCell<HashMap<u32, PageSlot>> = std::cell::RefCell::default();
    static PAGE_LANE: mpsc::Sender<PageJob> = page_lane();
}

fn emit(n: u32, name: &str, extra: Value) {
    crate::engine::element_event(n, name, extra, None);
}

/// The engine's own binary, which runs again as a PDF's worker.
pub fn engine_path() -> std::io::Result<std::path::PathBuf> {
    if cfg!(target_os = "linux") { Ok("/proc/self/exe".into()) } else { std::env::current_exe() }
}

/// The file `url` names: bytes given for it, or a path on this computer.
fn source(url: &str) -> Option<Source> {
    let given = BYTES.lock().unwrap_or_else(|e| e.into_inner()).as_mut().and_then(|m| m.remove(url));
    given.map(Source::Bytes).or_else(|| std::path::Path::new(url).is_absolute().then(|| Source::Path(url.into())))
}

fn start(n: u32, slot: &mut Slot, source: Source) {
    let (turn, password) = (TURN.fetch_add(1, Ordering::Relaxed), slot.password.clone());
    slot.turn = turn;
    let _ = std::thread::Builder::new().name("pdf-open".into()).spawn(move || {
        let tried = password.is_some();
        let doc = worker::open(source, password);
        OPENED.lock().unwrap_or_else(|e| e.into_inner()).push((n, turn, tried, doc));
        crate::windows::wake_all();
    });
}

/// Reads what a pointer or a screen reader will need of the pages in view, off the window's thread.
fn read_ahead(n: u32, slot: &mut Slot) {
    let Some(doc) = slot.view.document().cloned() else { return };
    let (at, vp) = (slot.view.scroll(), slot.view.viewport());
    let pages: Vec<usize> = slot.view.layout().range(at[1], at[1] + vp[1]).filter(|p| !slot.read.contains_key(p)).take(4).collect();
    if pages.is_empty() {
        return;
    }
    pages.iter().for_each(|&p| drop(slot.read.insert(p, None)));
    let _ = std::thread::Builder::new().name("pdf-text".into()).spawn(move || {
        for page in pages {
            let _ = doc.links(page);
            let lines = doc.text_page(page).map(|t| {
                t.lines.iter().take(LINES_MAX).map(|l| ([l.bbox.x0, l.bbox.y0, l.bbox.x1, l.bbox.y1], t.chars[l.chars.clone()].iter().map(|c| c.c).collect::<String>())).collect()
            });
            READ.lock().unwrap_or_else(|e| e.into_inner()).push((n, doc.id(), page, Some(Arc::new(lines.unwrap_or_default()))));
        }
        crate::windows::wake_all();
    });
}

/// The lines of the pages in view as a screen reader finds them, over where they are drawn.
fn spoken(view: &PdfView, read: &HashMap<usize, Lines>) -> Vec<El> {
    let (at, vp, zoom) = (view.scroll(), view.viewport(), view.zoom());
    let mut out = Vec::new();
    for page in view.layout().range(at[1], at[1] + vp[1]) {
        let Some(lines) = read.get(&page).and_then(Option::as_ref) else { continue };
        let r = view.layout().page_rect(page);
        for (i, (b, text)) in lines.iter().enumerate() {
            let (x, y) = (r.x0 - at[0] + b[0] * zoom, r.y0 - at[1] + b[1] * zoom);
            if y > vp[1] || y + (b[3] - b[1]) * zoom < 0.0 || text.trim().is_empty() {
                continue;
            }
            out.push(el().key(format!("line-{page}-{i}")).absolute(x, y).size((b[2] - b[0]) * zoom, (b[3] - b[1]) * zoom).role("paragraph").label(text.clone()));
        }
    }
    out
}

/// Opens what the window's `<pdf>` elements show and drops what they no longer do. Before the window's build.
pub fn sync(s: &mut Win) {
    worker::on_window_thread();
    let node = s.node;
    let shown: Vec<(u32, String, usize)> = crate::engine::read(|e| {
        e.tree.live.iter().filter_map(|&n| {
            let x = e.tree.get(n).filter(|x| x.kind == Kind::Pdf)?;
            (e.tree.window_of(n) == Some(node)).then(|| (n, x.props.url.clone().unwrap_or_default(), x.props.page.unwrap_or(1).max(1) as usize - 1))
        }).collect()
    });
    let gone: Vec<u32> = s.pdfs.keys().filter(|n| !shown.iter().any(|(m, ..)| m == *n)).copied().collect();
    for n in gone {
        if let Some(mut slot) = s.pdfs.remove(&n) {
            DOCS.with_borrow_mut(|d| d.retain(|_, (owner, _)| *owner != n));
            slot.view.clear();
        }
    }
    for (n, url, first) in shown {
        if s.pdfs.get(&n).is_some_and(|x| x.url == url) {
            continue;
        }
        let mut view = PdfView::new();
        view.setup(Arc::new(crate::windows::wake_all));
        view.set_fit(Fit::Width);
        s.pdfs.insert(n, Slot { url: url.clone(), view, asked: Instant::now(), first, painted: false, matches: (0, None, false), query: String::new(), source: None, password: None, turn: 0, read: HashMap::new() });
        load(s, n);
    }
}

fn load(s: &mut Win, n: u32) {
    if let Some(slot) = s.pdfs.get_mut(&n)
        && let Some(from) = source(&slot.url)
    {
        slot.source = Some(from.clone());
        start(n, slot, from);
    }
}

/// Shows `doc` in place of what the viewer had: where it was, if this is the same file opened again.
fn show(slot: &mut Slot, doc: Document) {
    let view = &mut slot.view;
    let before = view.document().is_some().then(|| (view.fit(), view.zoom(), view.scroll()));
    slot.read.clear();
    view.set_document(doc);
    match before {
        Some((fit, zoom, scroll)) => {
            if !matches!(fit, Fit::Width | Fit::Page) {
                view.set_zoom(zoom);
            }
            view.scroll_to(scroll);
            if !slot.query.is_empty() {
                slot.matches = (0, None, false);
                view.search(slot.query.clone());
            }
        }
        None if slot.first > 0 => view.go_to_page(slot.first),
        None => {}
    }
}

/// From the window's poll: whether a viewer changed and the window should build.
pub fn poll(s: &mut Win, tx: &mut Tx) -> bool {
    let mut changed = false;
    for path in std::mem::take(&mut *worker::CHANGED.lock().unwrap_or_else(|e| e.into_inner())) {
        let again: Vec<u32> = s.pdfs.iter().filter(|(_, x)| std::path::Path::new(&x.url) == path).map(|(n, _)| *n).collect();
        again.into_iter().for_each(|n| load(s, n));
    }
    let opened: Vec<Opened> = {
        let mut all = OPENED.lock().unwrap_or_else(|e| e.into_inner());
        let (mine, rest) = std::mem::take(&mut *all).into_iter().partition(|(n, ..)| s.pdfs.contains_key(n));
        *all = rest;
        mine
    };
    for (n, turn, tried, doc) in opened {
        let Some(slot) = s.pdfs.get_mut(&n).filter(|x| x.turn == turn) else { continue };
        match doc {
            Ok(doc) => {
                DOCS.with_borrow_mut(|d| d.insert(slot.url.clone(), (n, doc.clone())));
                emit(n, "pdfState", json!({ "state": "ready", "pages": doc.page_count(), "ms": slot.asked.elapsed().as_secs_f64() * 1e3 }));
                slot.source = None;
                show(slot, doc);
                changed = true;
            }
            Err(e) => {
                let locked = e.kind == ErrorKind::Encrypted;
                if !locked {
                    slot.source = None;
                    // Half written, perhaps: what was open stays until the file opens again.
                    if slot.view.document().is_some() {
                        continue;
                    }
                }
                emit(n, "pdfState", json!({ "state": if locked { "password" } else { "error" }, "message": e.message, "wrong": tried }));
            }
        }
    }
    for (n, doc, page, lines) in std::mem::take(&mut *READ.lock().unwrap_or_else(|e| e.into_inner())) {
        if let Some(slot) = s.pdfs.get_mut(&n).filter(|x| x.view.document().is_some_and(|d| d.id() == doc)) {
            slot.read.insert(page, lines);
            changed |= s.spoken;
        }
    }
    let spoken = !s.pdfs.is_empty() && tx.assistive_technology();
    changed |= spoken != s.spoken;
    s.spoken = spoken;
    if worker::FULL.swap(false, Ordering::Relaxed) {
        s.pdfs.values().filter_map(|x| x.view.document()).for_each(Document::trim_text);
    }
    for (&n, slot) in s.pdfs.iter_mut() {
        read_ahead(n, slot);
        changed |= slot.view.poll(tx);
        if !slot.painted && slot.view.page_count() > 0 {
            let page = slot.view.current_page() as u32;
            if slot.view.tiles().keys().any(|k| k.page == page && matches!(k.kind, TileKind::Tile { .. })) {
                slot.painted = true;
                emit(n, "pdfState", json!({ "state": "painted", "ms": slot.asked.elapsed().as_secs_f64() * 1e3 }));
            }
        }
        if !slot.query.is_empty() {
            let now = (slot.view.search_matches(), slot.view.search_position(), slot.view.search_done());
            if now != slot.matches {
                slot.matches = now;
                emit(n, "pdfMatches", json!({ "total": now.0, "current": now.1, "done": now.2 }));
            }
        }
        for ev in slot.view.take_events() {
            report(n, &slot.view, ev);
        }
    }
    changed
}

fn report(n: u32, view: &PdfView, ev: PdfViewEvent) {
    match ev {
        PdfViewEvent::PageChanged { page, page_count } => emit(n, "pdfPage", json!({ "page": page + 1, "total": page_count })),
        PdfViewEvent::ZoomChanged { zoom, fit } => emit(n, "pdfZoom", json!({ "zoom": zoom, "fit": match fit { Fit::Width => "width", Fit::Page => "page", _ => "none" } })),
        PdfViewEvent::LinkClicked { target: LinkTarget::Uri(url), .. } => emit(n, "pdfLink", json!({ "url": url })),
        PdfViewEvent::ContextMenu { window, .. } => emit(n, "pdfMenu", json!({ "x": window[0], "y": window[1], "text": view.selected_text() })),
        _ => {}
    }
}

fn theme(p: &Props) -> PdfViewTheme {
    let dark = p.dark.unwrap_or(false);
    let mut t = PdfViewTheme::for_appearance(dark).with_accent(rune::Color::srgb(0x4878db));
    if let Some(c) = &p.fill {
        t = t.with_canvas_bg(c.0);
        t.empty_bg = c.0;
    }
    // The page is painted over its own border: only a shadow shows its edge.
    t.page_border = None;
    t.page_shadow = Some(PageShadow { x: 0.0, y: 0.0, blur: 2.0, spread: 0.0, color: if dark { rune::Color::WHITE.alpha(0.30) } else { rune::Color::BLACK.alpha(0.36) } });
    if let Some(label) = &p.placeholder {
        t = t.with_page_failed_label(label.clone());
    }
    t
}

pub fn build(s: &Win, n: u32, p: &Props) -> El {
    if !s.pdfs.contains_key(&n) {
        return el();
    }
    let view = reader_rune_view::view(s, move |s: &Win| &s.pdfs[&n].view, move |s: &mut Win| &mut s.pdfs.entry(n).or_insert_with(empty).view)
        .key(crate::view::rune_key(n, p))
        .theme(&theme(p))
        .reduced_motion(crate::windows::reduced_motion())
        .on_event(move |s: &mut Win, ev, _tx| {
            if let Some(slot) = s.pdfs.get(&n) {
                report(n, &slot.view, ev);
            }
        })
        .build();
    if !s.spoken {
        return view;
    }
    let slot = &s.pdfs[&n];
    view.child(el().key("spoken").absolute(0.0, 0.0).w_full().h_full().clip_soft(0.0).role("document").label(p.label.clone().unwrap_or_default()).children(spoken(&slot.view, &slot.read)))
}

/// A handler that outlived its element gets a viewer with nothing in it.
fn empty() -> Slot {
    Slot { url: String::new(), view: PdfView::new(), asked: Instant::now(), first: 0, painted: true, matches: (0, None, false), query: String::new(), source: None, password: None, turn: 0, read: HashMap::new() }
}

pub fn command(s: &mut Win, cmd: &str, n: u32, v: &Value, blob: Option<Arc<[u8]>>) -> Result<Value, String> {
    if cmd == "pdf.load" {
        let name = v.get("name").and_then(Value::as_str).ok_or("pdf.load: needs name")?.to_owned();
        BYTES.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(name.clone(), blob.ok_or("pdf.load: needs blob")?);
        if s.pdfs.get(&n).is_some_and(|x| x.url == name) {
            load(s, n);
        }
        return Ok(Value::Null);
    }
    if cmd == "pdf.reload" {
        load(s, n);
        return Ok(Value::Null);
    }
    let slot = s.pdfs.get_mut(&n).ok_or("no such pdf")?;
    if cmd == "pdf.unlock" {
        let from = slot.source.clone().ok_or("this PDF isn't locked")?;
        slot.password = Some(v.get("password").and_then(Value::as_str).ok_or("pdf.unlock: needs password")?.to_owned());
        start(n, slot, from);
        return Ok(Value::Null);
    }
    let view = &mut slot.view;
    match cmd {
        "pdf.goto" => view.go_to_page(v.get("page").and_then(Value::as_u64).unwrap_or(1).max(1) as usize - 1),
        "pdf.zoom" => match (v.get("to").and_then(Value::as_str), v.get("to").and_then(Value::as_f64)) {
            (Some("in"), _) => view.zoom_in(),
            (Some("out"), _) => view.zoom_out(),
            (Some("page"), _) => view.set_fit(Fit::Page),
            (_, Some(z)) => view.set_zoom(z as f32),
            _ => view.set_fit(Fit::Width),
        },
        "pdf.search" => {
            slot.query = v.get("query").and_then(Value::as_str).unwrap_or("").to_owned();
            slot.matches = (0, None, false);
            if slot.query.is_empty() { view.clear_search() } else { view.search(slot.query.clone()) }
        }
        "pdf.next" => view.next_match(),
        "pdf.previous" => view.prev_match(),
        "pdf.copy" => view.copy_selection(),
        "pdf.text" => return Ok(json!({ "text": view.selected_text() })),
        "pdf.scroll" => {
            let at = view.scroll();
            view.scroll_to([at[0], v.get("y").and_then(Value::as_f64).unwrap_or(0.0) as f32]);
        }
        "pdf.state" => return Ok(json!({ "match": view.search_position(), "page": view.current_page() + 1, "pages": view.page_count(), "zoom": view.zoom(), "scroll": view.scroll(), "tiles": view.tiles().len(), "bounds": view.bounds() })),
        other => return Err(format!("unknown command {other}")),
    }
    Ok(Value::Null)
}

fn page_lane() -> mpsc::Sender<PageJob> {
    let (send, jobs) = mpsc::channel::<PageJob>();
    let _ = std::thread::Builder::new().name("pdf-rail".into()).spawn(move || {
        while let Ok(job) = jobs.recv() {
            let Ok(size) = job.doc.page_size(job.page) else { continue };
            let req = RenderRequest::page(job.page, job.width as f32 / size.w.max(1.0));
            if let Ok(b) = job.doc.render(&req, &CancelToken::new()) {
                job.pixels.set(b.width, b.height, b.data);
                crate::windows::wake_all();
            }
        }
    });
    send
}

pub fn page(n: u32, p: &Props) -> El {
    let url = p.url.clone().unwrap_or_default();
    let page = p.page.unwrap_or(1).max(1) as usize - 1;
    let pixels = PAGES.with_borrow_mut(|m| m.entry(n).or_insert_with(|| PageSlot { want: (0, 0, 0), pixels: rune::Pixels::new() }).pixels.clone());
    el().pixels(&pixels).on_layout_tx(move |s: &mut Win, r: [f32; 4], tx: &mut Tx| {
        tx.live_only();
        let scale = crate::engine::read(|e| e.windows.get(&s.node).and_then(|w| w.handle.as_ref()?.scale())).unwrap_or(1.0) as f32;
        let Some(doc) = DOCS.with_borrow(|d| d.get(&url).map(|(_, doc)| doc.clone())) else { return };
        let want = (doc.id(), page, (r[2] * scale).round().max(1.0) as u32);
        PAGES.with_borrow_mut(|m| {
            let Some(slot) = m.get_mut(&n).filter(|x| x.want != want) else { return };
            let _ = PAGE_LANE.with(|l| l.send(PageJob { doc, page, width: want.2, pixels: slot.pixels.clone() }));
            slot.want = want;
        });
    })
}

pub fn forget(n: u32) {
    PAGES.with_borrow_mut(|m| m.remove(&n));
}