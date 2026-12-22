//! `<runegame>` and `<htmlpage>` share a frame clock, input, bridge and GPU surface. A game starts
//! its own confined script directly, never loading a document or treating JS as markup.
//! `<htmlpage>`: an HTML document drawn natively (stella-htmlpage: Blitz, vello_cpu, Hermes for its
//! scripts) as a pixel surface or ordered GPU layers in Rune’s own frame, not an OS WebView. It opens once the
//! element has a size; a page the engine can't draw (refused by the check, or failing while it loads)
//! is reported as `pageState` `{ state: "fallback", reason }` and the UI shows it in a `<webview>`.
//!
//! The UI and the page talk through `window.__stellaBridge`: `htmlpage.post` `{ target | n, data }` reaches the page's
//! `receive` (queued here until the page opens), and the page's `post(data)` arrives as `pageMessage` `{ data }`.
//! `pagePress` goes out on each primary-button press and non-modifier key down the element gets from real input, never
//! from page scripts, so the UI can tell a user acted.
//!
//! Frames: once a page has painted it draws only when its window runs a frame (the display's refresh, counted by the
//! window's `on_frame_encoded` and handed out in its `poll`), one page frame per window frame and none while one is
//! still being made, so an animating page runs at the display's rate and never faster. A page draws and runs its
//! timers only while it shows: on screen (any part of it, inside its scrollers and clips), drawn (not hidden or faded
//! out, as a minimised stage is) and in a window that is on screen. A `still` page (a chat card's picture) settles for
//! a moment after it opens, a message or a resize, then holds.
//!
//! `protocols` names schemes the UI serves the page (an HTML View's Drive pictures): a load of one is `pageRequest`
//! `{ rid, url, scheme }`, answered with `htmlpage.respond` `{ req, status, body | blob }`. The page's policy lets only
//! images reach them, so the page shows what they give and never reads it.
//!
//! An offline App bundle uses that same binary channel once, for its document only. Its opaque request URL is never
//! the page's base URL. The page itself gets neither schemes nor a bridge and cannot load files or use the network.

mod game_input;
mod scroll;
pub(crate) use scroll::updates;

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use rune::{El, KeyEvent, PointerButton, Tx, el};
use serde_json::{Value, json};
use stella_htmlpage::{Button, Embed, Input, Open, PageHost, PageState, WheelKind, WheelPhase};

use crate::engine::Engine;
use crate::props::{Kind, Props, Size};
use crate::tree::Tree;
use crate::windows::Win;

#[derive(Clone, Copy, PartialEq, Eq)]
enum GuessState {
    None,
    Armed,
    Committing,
}

struct Slot {
    key: u64,
    host: Option<PageHost>,
    pixels: rune::Pixels,
    scroll: scroll::Surface,
    #[cfg(feature = "hermes")]
    display: Arc<Mutex<Option<Arc<stella_htmlpage::GpuPage>>>>,
    #[cfg(feature = "hermes")]
    may_draw_gpu: bool,
    size: (u32, u32, f32),
    dark: bool,
    confirmed_rect_pt: Option<[f32; 2]>,
    confirmed_size: Option<(u32, u32, f32)>,
    width_ancestor: Option<(u32, f32)>,
    height_ancestor: Option<(u32, f32)>,
    guess: GuessState,
    /// The document and where it resolves its links, until it opens.
    doc: Option<(String, Option<String>, bool)>,
    /// An offline App's one-shot document request, scoped to this element and this opening of the page.
    offline: bool,
    game: bool,
    input: game_input::State,
    bundle_request: Option<u64>,
    /// Schemes the UI answers for the page (`protocols`).
    protocols: Vec<String>,
    refused: bool,
    /// Messages (JSON text) for the page, posted before it opened; delivered right after it does.
    outbox: Vec<String>,
    /// Whether what the open page reports still belongs to this slot: cleared when it's replaced or forgotten, so a
    /// closing page's late messages and states don't reach the UI.
    live: Arc<AtomicBool>,
    /// The page asked for a frame (set from its thread; see `poll`).
    want: Arc<AtomicBool>,
    /// The window (node) the page is in, once laid out.
    window: Option<u32>,
    /// Any part of the element is on screen.
    on_screen: bool,
    /// The element is drawn where it shows: not hidden (a minimised stage stays mounted, hidden), faded out or clipped
    /// away.
    drawn: bool,
    /// Its window is on screen (as of that window's last poll).
    window_shown: bool,
    still: bool,
    /// A still page draws until then.
    settle_until: Option<Instant>,
    /// What the page was last told about showing.
    told: Option<bool>,
    /// A still page has come on screen since it opened (it settles again the first time it does).
    seen: bool,
    /// The window frame (see `FRAMES`) the page last got a frame in.
    fed: u64,
}

/// How long a still page keeps drawing after it opens, gets a message or is resized, so what it does at load (fonts,
/// a first animation frame, data it was sent) is in its picture.
const STILL_SETTLE: Duration = Duration::from_millis(1200);

const BUNDLE_SCHEME: &str = "stella-view-bundle";
// Both as in HtmlBundleFrame. A document's text is parsed whole; a game's raw assets stay in these bytes.
const MAX_BUNDLE_BYTES: usize = 48 << 20;
const MAX_GAME_BYTES: usize = 256 << 20;

/// Messages a page may post to the UI, as JSON text; larger ones are dropped.
const MAX_MESSAGE: usize = 1 << 20;
/// Messages kept for a page that hasn't opened yet; the oldest go first.
const MAX_OUTBOX: usize = 256;

impl Slot {
    fn retire(&mut self, n: u32) {
        self.live.store(false, Ordering::Release);
        self.live = Arc::new(AtomicBool::new(true));
        self.want = Arc::new(AtomicBool::new(false));
        self.input = game_input::State::default();
        self.host = None;
        self.scroll = scroll::Surface::default();
        self.bundle_request = None;
        #[cfg(feature = "hermes")]
        { self.display = Arc::default(); }
        self.told = None;
        self.seen = false;
        self.guess = GuessState::None;
        fail_requests(n);
    }

    /// Whether the page shows now and so may draw and run its timers.
    fn shows(&self, now: Instant) -> bool {
        self.host.is_some() && self.on_screen && self.drawn && self.window_shown && (!self.still || self.settle_until.is_some_and(|t| now < t))
    }

    /// Tells the page whether it shows, when that changed.
    fn tell(&mut self, now: Instant) {
        let shows = self.shows(now);
        if self.told != Some(shows)
            && let Some(host) = &self.host
        {
            if !shows || self.still { self.input.blur(host); }
            host.set_visible(shows);
            self.told = Some(shows);
        }
    }

    fn settle(&mut self) {
        if self.still {
            self.settle_until = Some(Instant::now() + STILL_SETTLE);
            self.tell(Instant::now());
        }
    }
}

/// From a window's poll, which runs at the start of each of its frames: tells its pages whether they show, and gives a
/// page that shows and asked for a frame one, at most one per window frame (so never faster than the display, and with
/// the whole frame to draw in; what it draws lands in the window's next frame). Keeps the window running frames at the
/// display's rate while such a page wants them. A still page that is settling wakes the window when it should hold.
pub fn poll(window: u32, tx: &mut Tx) {
    game_input::poll(window, tx);
    let visible = tx.window_visible();
    let now = Instant::now();
    let seq = FRAMES.with(|f| f.borrow().get(&window).copied().unwrap_or(0));
    let (frames, until) = PAGES.with(|m| {
        let mut frames = false;
        let mut until: Option<Instant> = None;
        for slot in m.borrow_mut().values_mut() {
            if slot.window != Some(window) {
                continue;
            }
            slot.window_shown = visible;
            slot.tell(now);
            if !slot.shows(now) {
                continue;
            }
            if slot.want.load(Ordering::Acquire) {
                frames = true;
                if seq > slot.fed && slot.want.swap(false, Ordering::AcqRel)
                    && let Some(host) = &slot.host
                {
                    slot.fed = seq;
                    host.frame();
                }
            }
            if slot.still
                && let Some(t) = slot.settle_until
            {
                until = Some(until.map_or(t, |u| u.min(t)));
            }
        }
        (frames, until)
    });
    if frames {
        tx.wake_after(Duration::ZERO);
    }
    if let Some(t) = until {
        tx.wake_after(t.saturating_duration_since(now) + Duration::from_millis(1));
    }
}

/// Whether `window` holds a live page that would be drawing or running timers if the window weren't covered.
pub fn live(window: u32) -> bool {
    PAGES.with(|m| m.borrow().values().any(|slot| slot.window == Some(window) && slot.host.is_some() && slot.on_screen && slot.drawn && !slot.still))
}

pub fn note_commit(window: u32) {
    PAGES.with(|m| {
        for slot in m.borrow_mut().values_mut() {
            if slot.window == Some(window) && slot.guess == GuessState::Armed {
                slot.guess = GuessState::Committing;
            }
        }
    });
}

/// After each frame a window ran, drawn or not (a page whose new pixels are not in yet still gets the next frame):
/// counts it. A window that is covered or minimised runs none, and `poll` gives no page a frame while it is not shown.
pub fn on_frame(f: &rune::FrameEncoded) {
    let window = match f.window() {
        None | Some("main") => crate::engine::read(|e| e.main_node),
        Some(key) => key.strip_prefix('w').and_then(|n| n.parse().ok()),
    };
    if let Some(window) = window {
        FRAMES.with(|f| *f.borrow_mut().entry(window).or_insert(0) += 1);
        PAGES.with(|m| {
            let mut pages = m.borrow_mut();
            for (&n, slot) in pages.iter_mut() {
                if slot.window == Some(window) && slot.guess == GuessState::Committing {
                    let (w_anc, h_anc) = crate::engine::read(|e| find_size_ancestors(&e.tree, n));
                    slot.width_ancestor = w_anc;
                    slot.height_ancestor = h_anc;
                    slot.guess = GuessState::None;
                    if let Some((cw, ch, cscale)) = slot.confirmed_size
                        && slot.size != (cw, ch, cscale)
                    {
                        slot.size = (cw, ch, cscale);
                        if let Some(host) = &slot.host {
                            host.resize(cw, ch, cscale, slot.dark);
                            slot.settle();
                        }
                    }
                }
            }
        });
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.live.store(false, Ordering::Release);
    }
}

type Done = Box<dyn FnOnce(Result<Vec<u8>, String>) + Send>;

/// Loads on a `protocols` scheme the UI hasn't answered yet: request id → (element, what finishes the load).
static REQUESTS: Mutex<Option<HashMap<u64, (u32, Done)>>> = Mutex::new(None);
static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);

/// Ends the element's unanswered loads (its page closed or was replaced).
fn fail_requests(n: u32) {
    let ended: Vec<Done> = {
        let mut map = REQUESTS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(map) = map.as_mut() else { return };
        let ids: Vec<u64> = map.iter().filter(|(_, (owner, _))| *owner == n).map(|(id, _)| *id).collect();
        ids.into_iter().filter_map(|id| map.remove(&id)).map(|(_, done)| done).collect()
    };
    for done in ended {
        done(Err("the page closed".into()));
    }
}

/// Loads of the page's `protocols` schemes, handed to the UI as `pageRequest`.
fn custom_loads(n: u32, protocols: &[String], live: Arc<AtomicBool>) -> Option<stella_htmlpage::net::Custom> {
    if protocols.is_empty() {
        return None;
    }
    let schemes: Vec<String> = protocols.iter().map(|s| s.to_ascii_lowercase()).collect();
    Some(Arc::new(move |url: String, done: Done| {
        let scheme = url.split(':').next().unwrap_or("").to_ascii_lowercase();
        if !schemes.contains(&scheme) {
            return done(Err(format!("unsupported scheme {scheme}")));
        }
        if !live.load(Ordering::Acquire) {
            return done(Err("the page closed".into()));
        }
        let rid = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
        REQUESTS.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(rid, (n, done));
        emit(n, "pageRequest", json!({ "rid": rid, "url": url, "scheme": scheme }));
    }))
}

thread_local! {
    static PAGES: RefCell<HashMap<u32, Slot>> = RefCell::new(HashMap::new());
    /// Frames each window has run (drawn, or due with nothing new to draw), by window node: a page gets at most one frame
    /// per window frame.
    static FRAMES: RefCell<HashMap<u32, u64>> = RefCell::new(HashMap::new());
}

pub fn forget(n: u32) {
    let slot = PAGES.with(|m| m.borrow_mut().remove(&n));
    drop(slot);
    fail_requests(n);
}

fn event(n: u32, state: Value) {
    emit(n, "pageState", state);
}

/// An event from any thread (the page's own, for what the page reports).
fn emit(n: u32, name: &str, extra: Value) {
    let mut v = json!({ "t": "ev", "n": n, "e": name, "seq": 0, "at": crate::metrics::epoch_ms() });
    if let (Some(o), Value::Object(extra)) = (v.as_object_mut(), extra) {
        o.extend(extra);
    }
    crate::windows::send_any_thread(v);
}

fn key_of(html: &str, base: Option<&str>, dark: bool, protocols: &[String]) -> u64 {
    let mut h = xxhash_rust::xxh3::Xxh3::new();
    h.update(html.as_bytes());
    h.update(base.unwrap_or("").as_bytes());
    h.update(&[dark as u8]);
    for scheme in protocols {
        h.update(scheme.as_bytes());
        h.update(&[0]);
    }
    h.digest()
}

/// The fonts Stella serves its pages (`ui/theme/fonts`: the Mona Sans HTML Views name), the only files an HTML View reads.
fn serve_fonts() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| stella_htmlpage::policy::serve_fonts_from(&[std::path::Path::new(&crate::rune_root()).join("ui").join("theme").join("fonts")]));
}

fn open(n: u32, slot: &mut Slot) {
    let Some((html, base, dark)) = slot.doc.take() else { return };
    if slot.offline {
        // Only the UI knows the pinned file and verifies ownership, account epoch and SHA-256 before replying.
        // Don't register this scheme as a resource loader: page code must never be able to make this request.
        let rid = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
        slot.bundle_request = Some(rid);
        slot.outbox.clear();
        emit(n, "pageRequest", json!({ "rid": rid, "url": base, "scheme": BUNDLE_SCHEME }));
        return;
    }
    serve_fonts();
    let html = if !slot.game && html.is_empty() { base.as_deref().and_then(stella_htmlpage::net::read_file_url).unwrap_or_default() } else { html };
    open_document(n, slot, html, base, dark, None);
}

fn respond_bundle(n: u32, slot: &mut Slot, rid: u64, status: u64, body: Option<Arc<[u8]>>, save: Option<&str>) -> bool {
    if slot.bundle_request != Some(rid) {
        return false;
    }
    slot.bundle_request = None;
    if status != 200 {
        // Verification failed: the UI shows its error. Never retry the URL as a normal document.
        slot.refused = true;
        return true;
    }
    let most = if slot.game { MAX_GAME_BYTES } else { MAX_BUNDLE_BYTES };
    let bytes = body.filter(|b| !b.is_empty() && b.len() <= most);
    if slot.game && let Some(file) = bytes {
        match stella_htmlpage::assets::Assets::split(file) {
            Ok((assets, script)) => {
                let save = save.map(std::path::PathBuf::from).filter(|p| p.is_absolute());
                open_document(n, slot, script, None, false, Some(stella_htmlpage::Pinned { assets, save }));
            }
            Err(reason) => {
                slot.refused = true;
                event(n, json!({ "state": "fallback", "reason": reason }));
            }
        }
        return true;
    }
    match bytes.as_deref().and_then(|b| std::str::from_utf8(b).ok()) {
        Some(html) => open_document(n, slot, html.to_owned(), None, false, None),
        None => {
            slot.refused = true;
            event(n, json!({ "state": "fallback", "reason": "invalid offline document" }));
        }
    }
    true
}

fn open_document(n: u32, slot: &mut Slot, html: String, base: Option<String>, dark: bool, pinned: Option<stella_htmlpage::Pinned>) {
    let offline = slot.offline;
    let (width, height, scale) = slot.size;
    let pixels = slot.pixels.clone();
    let live = slot.live.clone();
    let want = slot.want.clone();
    #[cfg(feature = "hermes")]
    let display = slot.display.clone();
    #[cfg(feature = "hermes")]
    let raster = slot.display.clone();
    #[cfg(feature = "hermes")]
    let damage = slot.pixels.clone();
    let embed = Embed {
        frame: Arc::new(move |w, h, rgba| {
            #[cfg(feature = "hermes")]
            { raster.lock().unwrap_or_else(|e| e.into_inner()).take(); }
            pixels.set(w,h,rgba);
        }),
        state: Arc::new(move |s| {
            if !live.load(Ordering::Acquire) {
                return;
            }
            match s {
                #[cfg(feature = "hermes")]
                PageState::Gpu(page) => {
                    *display.lock().unwrap_or_else(|e| e.into_inner()) = Some(page);
                    // Pixels is the slot's normal wake/damage source. Only a
                    // transparent texel changes here, never the GL drawing buffer.
                    damage.set(1, 1, vec![0;4]);
                }
                PageState::Painted { first: true, ms } => event(n, json!({ "state": "painted", "ms": ms })),
                PageState::Painted { .. } | PageState::Cursor(_) => {}
                PageState::Waiting(on) => event(n, json!({ "state": if on { "waiting" } else { "resumed" } })),
                PageState::Fallback(reason) => event(n, json!({ "state": "fallback", "reason": reason })),
                PageState::Navigate(_) | PageState::Message(_) if offline => {}
                PageState::Navigate(url) => event(n, json!({ "state": "navigate", "url": url })),
                PageState::Message(text) if text.len() <= MAX_MESSAGE => {
                    if let Ok(data) = serde_json::from_str::<Value>(&text) {
                        emit(n, "pageMessage", json!({ "data": data }));
                    }
                }
                PageState::Message(_) => {}
            }
        }),
        custom: if offline { None } else { custom_loads(n, &slot.protocols, slot.live.clone()) },
        remote: !offline,
        clipboard: None,
        frames: Some(Arc::new(move || {
            want.store(true, Ordering::Release);
            crate::windows::wake_all();
        })),
    };
    let page = if slot.game {
        PageHost::open_game(stella_htmlpage::Game { source: html, width, height, scale, dark, pinned }, embed)
    } else {
        let document = Open { html, base_url: base, width, height, scale, dark };
        if offline {
            PageHost::open_offline(document, embed)
        } else if slot.still {
            PageHost::open(document, embed)
        } else {
            PageHost::open_scrolling(document, embed, slot.scroll.publisher())
        }
    };
    match page {
        Ok(host) => {
            for json in slot.outbox.drain(..) {
                host.post(json);
            }
            slot.host = Some(host);
            slot.told = None;
            if slot.still {
                slot.settle();
            } else {
                slot.tell(Instant::now());
            }
        }
        Err(reasons) => {
            slot.refused = true;
            slot.outbox.clear();
            event(n, json!({ "state": "fallback", "reason": reasons.join(", ") }));
        }
    }
}

/// `htmlpage.post` `{ target | n, data }`: `data` goes to the page's `__stellaBridge.receive` as it is (JSON).
/// `htmlpage.respond` `{ target | n, req, status, body | blob }`: the answer to this element's `pageRequest` `req`.
pub fn command(cmd: &str, n: u32, v: &Value, blob: Option<Arc<[u8]>>) -> Result<Value, String> {
    match cmd {
        "htmlpage.respond" => {
            let rid = v.get("req").and_then(Value::as_u64).ok_or("htmlpage.respond: needs req")?;
            let status = v.get("status").and_then(Value::as_u64).unwrap_or(200);
            if with_slot(n, |slot| respond_bundle(n, slot, rid, status, blob.clone(), v.get("save").and_then(Value::as_str))) == Some(true) {
                return Ok(Value::Null);
            }
            let done = {
                let mut map = REQUESTS.lock().unwrap_or_else(|e| e.into_inner());
                let map = map.as_mut().ok_or("no such request")?;
                match map.get(&rid) {
                    Some((owner, _)) if *owner == n => map.remove(&rid).map(|(_, done)| done),
                    _ => None,
                }
            }
            .ok_or("no such request")?;
            if !(200..300).contains(&status) {
                done(Err(format!("status {status}")));
                return Ok(Value::Null);
            }
            let body = match v.get("blob").and_then(Value::as_u64) {
                Some(_) => blob.map(|b| b.to_vec()).unwrap_or_default(),
                None => v.get("body").and_then(Value::as_str).unwrap_or("").as_bytes().to_vec(),
            };
            done(Ok(body));
            Ok(Value::Null)
        }
        "htmlpage.post" => {
            let json = v.get("data").cloned().unwrap_or(Value::Null).to_string();
            if !crate::engine::read(|e| e.tree.get(n).is_some_and(|node| matches!(node.kind, Kind::HtmlPage | Kind::RuneGame))) {
                return Err("no such htmlpage".into());
            }
            PAGES.with(|m| {
                let mut m = m.borrow_mut();
                let slot = m.entry(n).or_insert_with(Slot::new);
                if slot.offline {
                    return;
                }
                match &slot.host {
                    Some(host) => {
                        host.post(json);
                        slot.settle();
                    }
                    // A page the engine refused is shown in a <webview>, which the UI posts to instead.
                    None if slot.refused => {}
                    None => {
                        if slot.outbox.len() >= MAX_OUTBOX {
                            slot.outbox.remove(0);
                        }
                        slot.outbox.push(json);
                    }
                }
            });
            Ok(Value::Null)
        }
        other => Err(format!("unknown command {other}")),
    }
}

impl Slot {
    fn new() -> Slot {
        Slot {
            key: 0,
            host: None,
            pixels: rune::Pixels::new(),
            scroll: scroll::Surface::default(),
            #[cfg(feature = "hermes")]
            display: Arc::default(),
            #[cfg(feature = "hermes")]
            may_draw_gpu: false,
            size: (0, 0, 1.0),
            dark: false,
            confirmed_rect_pt: None,
            confirmed_size: None,
            width_ancestor: None,
            height_ancestor: None,
            guess: GuessState::None,
            doc: None,
            offline: false,
            game: false,
            input: game_input::State::default(),
            bundle_request: None,
            protocols: Vec::new(),
            refused: false,
            outbox: Vec::new(),
            live: Arc::new(AtomicBool::new(true)),
            want: Arc::new(AtomicBool::new(false)),
            window: None,
            on_screen: false,
            drawn: false,
            window_shown: true,
            still: false,
            settle_until: None,
            told: None,
            seen: false,
            fed: 0,
        }
    }
}

fn with_slot<R>(n: u32, f: impl FnOnce(&mut Slot) -> R) -> Option<R> {
    PAGES.with(|m| m.borrow_mut().get_mut(&n).map(f))
}

fn send(n: u32, input: Input) {
    with_slot(n, |s| {
        if let Some(h) = &s.host {
            h.input(input);
        }
    });
}

fn mods(tx: &Tx) -> u32 {
    let m = tx.mods();
    let mut bits = 0;
    // keyboard-types Modifiers: ALT 0x1, CONTROL 0x8, META 0x40, SHIFT 0x200
    if m.alt {
        bits |= 0x1;
    }
    if m.ctrl {
        bits |= 0x8;
    }
    if m.logo {
        bits |= 0x40;
    }
    if m.shift {
        bits |= 0x200;
    }
    bits
}

fn button(b: PointerButton) -> Button {
    match b {
        PointerButton::Secondary => Button::Right,
        PointerButton::Middle => Button::Middle,
        _ => Button::Left,
    }
}

fn bit(b: PointerButton) -> u8 {
    match b {
        PointerButton::Primary => 1,
        PointerButton::Secondary => 2,
        PointerButton::Middle => 4,
        _ => 0,
    }
}

fn key(n: u32, down: bool, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if down && !matches!(ev.key, rune::Key::Modifier { .. }) {
        press(n, tx);
    }
    let text = match &ev.key {
        rune::Key::Text(t) if !ev.is_command_chord() => Some(t.clone()),
        _ => None,
    };
    let Some(name) = crate::keys::name(&ev.key).or_else(|| text.clone()) else { return false };
    let key = match name.as_str() {
        "Space" => " ".to_owned(),
        _ => name,
    };
    send(n, Input::Key { down, key, text, mods: mods(tx), repeat: false });
    true
}

/// A user pressed something in the page: sent only from the element's real input handlers.
fn press(n: u32, tx: &mut Tx) {
    if with_slot(n, |slot| slot.offline) != Some(true) {
        crate::engine::element_event(n, "pagePress", json!({}), Some(tx));
    }
}

fn find_size_ancestors(tree: &Tree, mut id: u32) -> (Option<(u32, f32)>, Option<(u32, f32)>) {
    let mut w_anc = None;
    let mut h_anc = None;
    for _ in 0..4096 {
        let Some(node) = tree.get(id) else { break };
        if id == 0 || node.kind == Kind::Window {
            break;
        }
        if w_anc.is_none()
            && let Some(Size::Pt(w)) = node.props.w
        {
            w_anc = Some((id, w));
        }
        if h_anc.is_none()
            && let Some(Size::Pt(h)) = node.props.h
        {
            h_anc = Some((id, h));
        }
        if w_anc.is_some() && h_anc.is_some() {
            break;
        }
        id = node.parent;
    }
    (w_anc, h_anc)
}

/// Kicks off background rasterization as soon as a UI commit mutates an ancestor's explicit
/// size, before Rune builds and lays out the frame, so the new tiles can land in the same frame.
pub fn pre_resize() {
    PAGES.with(|m| {
        let mut pages = m.borrow_mut();
        if pages.is_empty() {
            return;
        }
        crate::engine::read(|eng| {
            for slot in pages.values_mut() {
                let Some(host) = &slot.host else { continue };
                if slot.game {
                    continue;
                }
                #[cfg(feature = "hermes")]
                if slot.may_draw_gpu {
                    continue;
                }
                if !slot.on_screen || !slot.drawn || !slot.window_shown {
                    continue;
                }
                let Some(base_pt) = slot.confirmed_rect_pt else { continue };
                let Some(window) = slot.window else { continue };
                let mut dw = 0.0f32;
                let mut dh = 0.0f32;
                let mut changed = false;
                if let Some((anc, confirmed_w)) = slot.width_ancestor
                    && let Some(Size::Pt(new_w)) = eng.tree.get(anc).and_then(|n| n.props.w.as_ref())
                    && (*new_w - confirmed_w).abs() > 0.01
                {
                    dw = *new_w - confirmed_w;
                    changed = true;
                }
                if let Some((anc, confirmed_h)) = slot.height_ancestor
                    && let Some(Size::Pt(new_h)) = eng.tree.get(anc).and_then(|n| n.props.h.as_ref())
                    && (*new_h - confirmed_h).abs() > 0.01
                {
                    dh = *new_h - confirmed_h;
                    changed = true;
                }
                if !changed {
                    continue;
                }
                let scale = eng
                    .windows
                    .get(&window)
                    .and_then(|w| w.handle.as_ref()?.scale())
                    .map(|k| k as f32)
                    .unwrap_or(slot.size.2);
                let pred_w = ((base_pt[0] + dw).max(1.0) * scale).round().max(1.0) as u32;
                let pred_h = ((base_pt[1] + dh).max(1.0) * scale).round().max(1.0) as u32;
                slot.guess = if slot.confirmed_size == Some((pred_w, pred_h, scale)) {
                    GuessState::None
                } else {
                    GuessState::Armed
                };
                if slot.size == (pred_w, pred_h, scale) {
                    continue;
                }
                slot.size = (pred_w, pred_h, scale);
                host.resize(pred_w, pred_h, scale, slot.dark);
                slot.settle();
            }
        });
    });
}

pub fn build(window: u32, _eng: &Engine, n: u32, p: &Props, game: bool) -> El {
    let focus_key = crate::view::rune_key(n, p);
    let source = if game { p.game_source.as_deref() } else { p.html.as_deref() }.unwrap_or_default();
    let offline = p.url.as_deref().is_some_and(|url| url.starts_with("stella-view-bundle://localhost/"));
    // Games never inherit a file base or a local-file grant, even from a malformed host node.
    let base = if game && !offline { None } else { p.url.clone() };
    let dark = p.dark.unwrap_or(false);
    let still = p.still;
    let protocols = p.protocols.clone();
    let k = key_of(source, base.as_deref(), dark, &protocols);
    let pixels = PAGES.with(|m| {
        let mut m = m.borrow_mut();
        let slot = m.entry(n).or_insert_with(Slot::new);
        if slot.still != still {
            slot.still = still;
            slot.settle_until = None;
            slot.settle();
            slot.tell(Instant::now());
        }
        slot.dark = dark;
        if slot.key != k || slot.offline != offline || slot.game != game {
            // A page re-opened for new html, url or dark starts with nothing queued; the first open keeps what was
            // posted before it.
            if slot.key != 0 {
                slot.outbox.clear();
            }
            #[cfg(feature = "hermes")]
            {
                // Only inspect source when the document changes, never during
                // repeated builds of the surrounding UI.
                slot.may_draw_gpu = game || offline || (source.is_empty() && base.is_some()) || stella_htmlpage::check::gpu_candidate(source);
            }
            slot.key = k;
            slot.retire(n);
            slot.refused = false;
            slot.offline = offline;
            slot.game = game;
            slot.doc = Some((source.to_owned(), base, dark));
            slot.protocols = protocols;
            if slot.size.0 > 0 {
                open(n, slot);
            }
        }
        #[cfg(feature = "hermes")]
        return (slot.pixels.clone(), slot.may_draw_gpu);
        #[cfg(not(feature = "hermes"))]
        slot.pixels.clone()
    });
    #[cfg(feature = "hermes")]
    let (pixels, gpu) = pixels;
    let page = with_slot(n, |s| s.scroll.build(n, |area, _| area)).flatten().unwrap_or_else(|| el().pixels(&pixels));
    #[cfg(feature = "hermes")]
    let page = if gpu {
        let layer = rune::effect(n).effect_data([0.0, crate::gl_compositor::ROLE, 0.0, 0.0])
            .pin(Some(0.),Some(0.),Some(0.),Some(0.)).transition(rune::Transition::none());
        page.child(layer)
    } else {page};
    let page = page.on_layout_any_exact(move |r: [f32; 4], tx: &mut Tx| {
            let (scale, width_ancestor, height_ancestor) = crate::engine::read(|e| {
                let scale = e.windows.get(&window).and_then(|w| w.handle.as_ref()?.scale()).unwrap_or(1.0) as f32;
                let (w_anc, h_anc) = find_size_ancestors(&e.tree, n);
                (scale, w_anc, h_anc)
            });
            let (w, h) = ((r[2] * scale).round().max(1.0) as u32, (r[3] * scale).round().max(1.0) as u32);
            with_slot(n, |slot| {
                slot.window = Some(window);
                slot.confirmed_rect_pt = Some([r[2], r[3]]);
                slot.confirmed_size = Some((w, h, scale));
                slot.width_ancestor = width_ancestor;
                slot.height_ancestor = height_ancestor;
                slot.guess = GuessState::None;
                if slot.size == (w, h, scale) {
                    return;
                }
                slot.size = (w, h, scale);
                match &slot.host {
                    Some(host) => {
                        host.resize(w, h, scale, slot.dark);
                        slot.settle();
                    }
                    None if !slot.refused => open(n, slot),
                    None => {}
                }
            });
            tx.live_only();
        })
        .on_intersection(rune::IntersectionSpec::new(), move |_s: &mut Win, e: rune::IntersectionEntry, tx: &mut Tx| {
            // Any part on screen counts: a page half scrolled away still animates where it shows.
            let now = Instant::now();
            let shows = with_slot(n, |slot| {
                slot.on_screen = e.is_intersecting;
                if e.is_intersecting && !slot.seen {
                    slot.seen = true;
                    slot.settle();
                }
                slot.tell(now);
                slot.shows(now) && slot.want.load(Ordering::Acquire)
            });
            if shows == Some(true) {
                tx.wake_after(Duration::ZERO);
            }
            tx.live_only();
        })
        .on_drawn_shows(move |_s: &mut Win, on: bool, tx: &mut Tx| {
            let now = Instant::now();
            let shows = with_slot(n, |slot| {
                slot.drawn = on;
                slot.tell(now);
                slot.shows(now) && slot.want.load(Ordering::Acquire)
            });
            if shows == Some(true) {
                tx.wake_after(Duration::ZERO);
            }
            tx.live_only();
        });
    if game { return game_input::install(page, n, focus_key); }
    page.pointer_buttons([PointerButton::Secondary, PointerButton::Middle])
        .on_pointer_move_local(move |_s: &mut Win, ev: rune::PointerEvent, tx: &mut Tx| {
            if !ev.pressing {
                send(n, Input::Move { x: ev.x, y: ev.y, buttons: 0, mods: mods(tx) });
            }
        })
        .on_drag(move |_s: &mut Win, d: &mut rune::Drag, tx: &mut Tx| {
            let b = tx.button();
            let m = mods(tx);
            match d.phase {
                rune::Phase::Down => {
                    if b == PointerButton::Primary {
                        press(n, tx);
                    }
                    tx.focus(focus_key.clone(), false);
                    send(n, Input::Down { x: d.x, y: d.y, button: button(b), buttons: bit(b), mods: m });
                }
                rune::Phase::Move => send(n, Input::Move { x: d.x, y: d.y, buttons: bit(b), mods: m }),
                rune::Phase::Up => send(n, Input::Up { x: d.x, y: d.y, button: button(b), buttons: 0, mods: m }),
            }
        })
        .on_hover_change(move |_s: &mut Win, inside: bool, _tx: &mut Tx| {
            if !inside {
                send(n, Input::Leave);
            }
        })
        .on_wheel(move |_s: &mut Win, w: rune::WheelEvent, tx: &mut Tx| {
            if !w.touch && w.dy.abs() >= w.dx.abs() && with_slot(n, |s| s.scroll.wheel(w.x, w.y)) == Some(true) {
                return false;
            }
            // Rune's deltas are the ones chat scrolls by (points the content moves, after the system's scroll direction
            // and lines-per-notch); the page takes them in the DOM's sign.
            let kind = if w.momentum {
                WheelKind::Momentum
            } else if w.precise || w.touch {
                WheelKind::Finger
            } else if w.notch {
                WheelKind::Notch
            } else {
                WheelKind::Unknown
            };
            let phase = match w.phase {
                rune::GesturePhase::Began => WheelPhase::Began,
                rune::GesturePhase::Moved => WheelPhase::Moved,
                rune::GesturePhase::Ended => WheelPhase::Ended,
            };
            send(n, Input::Wheel { x: w.x, y: w.y, dx: -w.dx as f64, dy: -w.dy as f64, mods: mods(tx), kind, phase });
            true
        })
        .focusable(true)
        .on_key(move |_s: &mut Win, ev: &KeyEvent, tx: &mut Tx| key(n, true, ev, tx))
        .on_key_up(move |_s: &mut Win, ev: &KeyEvent, tx: &mut Tx| key(n, false, ev, tx))
}
#[cfg(feature = "hermes")]
pub fn gpu_page(n: u32) -> Option<Arc<stella_htmlpage::GpuPage>> {
    PAGES.with_borrow(|m| m.get(&n)?.display.lock().unwrap_or_else(|e| e.into_inner()).clone())
}

#[cfg(feature = "hermes")]
pub fn gpu_failure(n: u32, reason: String) {
    if let Some(()) = with_slot(n, |s| {s.retire(n); s.refused=true;}) {
        event(n,json!({"state":"fallback","reason":reason}));
    }
}

#[cfg(feature = "hermes")]
pub fn needs_gpu(window:u32) -> bool {
    PAGES.with(|m| m.try_borrow().is_ok_and(|pages| pages.values().any(|s| s.may_draw_gpu && s.window == Some(window))))
}