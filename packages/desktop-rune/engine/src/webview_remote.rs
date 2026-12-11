//! Linux: what the web host and its display (`crate::webhost`, `crate::nest`) tell the engine,
//! turned into the page events, menus, dialogs and keys every OS's views give TS; and the views'
//! keys, which the proxy hands the page while the engine holds them back from Rune.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::os::fd::OwnedFd;
use std::rc::Rc;

use serde_json::{Value, json};

use super::{VIEWS, element_event, engine, handle_of, live, page_event, redraw, ui_zoom};
use crate::nest::{Cmd, Inject, Up};
use crate::webhost::{self, view as remote};

pub type Wv = remote::RemoteView;
pub type Native = Rc<remote::Child>;

thread_local! {
    /// The view the engine window's keys go to, by window.
    pub static KEYS: RefCell<HashMap<u32, u32>> = RefCell::new(HashMap::new());
    /// The view (by birth node) the proxy hands the keyboard to.
    static KEYED: Cell<Option<u32>> = const { Cell::new(None) };
    /// What picking from each open page menu does, by its token (`open_menu`).
    static MENUS: RefCell<HashMap<u64, Box<dyn FnOnce(Option<&str>)>>> = RefCell::new(HashMap::new());
    /// Scheme requests TS answers, by the engine's id: the web host and its own id.
    static REQUESTS: RefCell<HashMap<u64, (u64, u64)>> = RefCell::new(HashMap::new());
    /// File choosers a page opened, waiting for their window's next poll (which has a `Tx`).
    static CHOOSERS: RefCell<Vec<(u32, u64, u64, bool)>> = const { RefCell::new(Vec::new()) };
    /// The pointer moves already given Rune for a view, so a stale one isn't given again.
    static HOVERED: Cell<Option<(u32, [f32; 2])>> = const { Cell::new(None) };
}

/// A new view's page and where it shows, in the web host (started if none runs).
pub fn create(n: u32, window: u32, p: &crate::props::Props, r: [f32; 4]) -> Result<(Wv, Native), String> {
    let (display, _) = super::wayland_of(window).ok().or_else(super::any_wayland).ok_or("the webview's window isn't open")?;
    let generation = webhost::ensure(display)?;
    thread_local! {
        static FOLLOWING: Cell<bool> = const { Cell::new(false) };
    }
    if !FOLLOWING.replace(true) {
        rune::set_before_present(Some(Box::new(super::follow_drawn)));
    }
    let z = ui_zoom(window);
    let [_, _, w, h] = super::native_box(r, z);
    let url = p.url.as_ref().map(|u| super::scheme_url::to_view(&p.protocols, u));
    let props = json!({
        "url": url,
        "protocols": p.protocols,
        "preload": p.preload,
        "userAgent": p.user_agent,
        "microphone": p.microphone,
        "transparent": p.transparent,
        "devtools": p.devtools || cfg!(debug_assertions),
    });
    let mut fds = Vec::new();
    if url.is_none()
        && let Some(html) = &p.html
    {
        fds.push(crate::webhost::wire::memfd("stella-html", html.as_bytes()).map_err(|e| e.to_string())?);
    }
    let msg = json!({
        "t": "create",
        "n": n,
        "props": props,
        "html": fds.is_empty().then_some(p.html.as_deref()).flatten(),
        "htmlFd": !fds.is_empty(),
        "w": w,
        "h": h,
        "background": super::backdrop(n),
        "dark": crate::webview_look::scheme(),
        "visible": false,
    });
    webhost::send(generation, msg, fds);
    Ok((remote::RemoteView { n, generation }, Rc::new(remote::Child::new(n, generation, std::ptr::null_mut()))))
}

/// GTK's accessibility bridge in the web host runs while a view sits in a shown window: Electron
/// exposes nothing of a hidden window, such as the media page's background one. Worked out from
/// the views in `VIEWS`, so it runs once a new one is in (`webview.rs`), as well as when one goes.
pub fn a11y() {
    let windows: Vec<u32> = VIEWS.with(|v| v.borrow().values().filter(|x| x.failed.is_none()).map(|view| view.window).collect());
    let shown = engine::read(|e| windows.iter().any(|w| e.tree.get(*w).is_some_and(|n| n.props.kind.as_deref() != Some("background"))));
    webhost::send_any(json!({ "t": "a11y", "on": shown }));
}

fn window_name(window: u32) -> Option<String> { engine::read(|e| e.tree.get(window).and_then(|n| n.props.id.clone())) }

/// A page's own menu (its context menu, a `<select>` list), which can't show beside a
/// subsurface, opens drawn in the engine window by the host (`webviewMenu`, at window points
/// `(x, y)`, at least `width` wide); `picked` runs with the chosen item's id, or `None`.
fn open_menu(window: u32, (x, y, width): (f32, f32, f32), items: Vec<Value>, picked: impl FnOnce(Option<&str>) + 'static) {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let token = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    MENUS.with(|m| m.borrow_mut().insert(token, Box::new(picked)));
    engine::send(json!({ "t": "webviewMenu", "token": token, "window": window_name(window), "x": x, "y": y, "minWidth": (width > 0.0).then_some(width), "items": items }));
}

/// The host's answer to `open_menu`.
pub fn menu_picked(v: &Value) -> Result<Value, String> {
    let token = v.get("token").and_then(Value::as_u64).ok_or("webview.menuPicked: needs token")?;
    if let Some(f) = MENUS.with(|m| m.borrow_mut().remove(&token)) {
        f(v.get("id").and_then(|i| i.as_str()));
    }
    Ok(Value::Null)
}

fn tell_keys(born: Option<u32>) {
    if KEYED.replace(born) != born
        && let Some(nest) = webhost::nest()
    {
        nest.send(Cmd::Keys(born));
    }
}

/// View `n` takes the engine window's keys (a click in it, or `webview.focus`): the proxy hands
/// the page the keyboard, and Rune holds its own key handling back until a press on its surface
/// or another element's focus ends it.
pub fn keys_start(n: u32) {
    let Some((window, born, view_ok)) = VIEWS.with(|v| v.borrow().get(&n).map(|x| (x.window, x.born, x.failed.is_none()))) else { return };
    if !view_ok {
        return;
    }
    let Some(h) = handle_of(window) else { return };
    KEYS.with(|k| k.borrow_mut().insert(window, n));
    tell_keys(Some(born));
    VIEWS.with(|v| {
        if let Some(x) = v.borrow().get(&n) {
            x.view.focus();
        }
    });
    h.redirect_keys(Some(Box::new(move |ev| {
        if let rune::Redirected::Ended = ev {
            let still = KEYS.with(|k| {
                let mut k = k.borrow_mut();
                if k.get(&window) == Some(&n) {
                    k.remove(&window);
                }
                k.values().any(|v| *v == n)
            });
            if !still && KEYED.get() == Some(born) {
                tell_keys(None);
            }
        }
    })));
}

/// View `n` gives the keys back (hidden, closed, failed, `webview.blur`).
pub fn keys_end(n: u32) {
    let Some(window) = KEYS.with(|k| k.borrow().iter().find(|(_, v)| **v == n).map(|(w, _)| *w)) else { return };
    KEYS.with(|k| k.borrow_mut().remove(&window));
    let born = VIEWS.with(|v| v.borrow().get(&n).map(|x| x.born)).unwrap_or(n);
    if KEYED.get() == Some(born) {
        tell_keys(None);
    }
    if let Some(h) = handle_of(window) {
        h.redirect_keys(None);
    }
}

/// Windows whose keys went to a view that is gone have them back.
pub fn keys_gone() {
    let stale: Vec<u32> = KEYS.with(|k| k.borrow().iter().filter(|(_, n)| VIEWS.with(|x| !x.borrow().get(*n).is_some_and(|v| v.failed.is_none()))).map(|(w, _)| *w).collect());
    for window in stale {
        KEYS.with(|k| k.borrow_mut().remove(&window));
        if let Some(h) = handle_of(window) {
            h.redirect_keys(None);
        }
    }
    if KEYS.with(|k| k.borrow().is_empty()) {
        tell_keys(None);
    }
}

/// Input for view `n` from `control.input`, through its display as from the seat.
pub fn inject(n: u32, at: std::time::Instant, ev: Inject) {
    let born = VIEWS.with(|v| v.borrow().get(&n).map(|x| x.born)).unwrap_or(n);
    if let Some(nest) = webhost::nest() {
        nest.send(Cmd::Inject(at, born, ev));
    }
}

/// The view (current node) and its window, rect and UI zoom for a page the web host names.
fn placed(born: u32) -> Option<(u32, u32, [f32; 4], f32)> {
    let n = live(born);
    VIEWS.with(|v| v.borrow().get(&n).map(|x| (n, x.window, x.rect, ui_zoom(x.window))))
}

fn num(v: &Value, k: &str) -> f32 { v.get(k).and_then(Value::as_f64).unwrap_or(0.0) as f32 }

/// What the web hosts and their display said since the last poll; `window`'s file choosers open
/// with its `tx`.
pub fn tick(s: &mut crate::windows::Win, tx: &mut rune::Tx) {
    let (msgs, ups) = webhost::take();
    for m in msgs {
        message(m.generation, m.v, m.fds);
    }
    for u in ups {
        up(u);
    }
    open_choosers(s, tx);
}

fn message(generation: u64, v: Value, mut fds: Vec<OwnedFd>) {
    let born = v.get("n").and_then(Value::as_u64).unwrap_or(0) as u32;
    let current = webhost::generation() == Some(generation);
    thread_local! {
        static TRACE: bool = std::env::var_os("STELLA_WEBHOST_TRACE").is_some();
    }
    if TRACE.with(|t| *t) {
        eprintln!("stella-engine: web host {generation} says {}", serde_json::to_string(&v).unwrap_or_default().chars().take(300).collect::<String>());
    }
    match v.get("t").and_then(Value::as_str).unwrap_or("") {
        "surface" if current => {
            if let (Some(nest), Some(id)) = (webhost::nest(), v.get("id").and_then(Value::as_u64)) {
                nest.send(Cmd::Bind { n: born, id: id as u32 });
            }
        }
        "scale" if current => {
            let k = v.get("k").and_then(Value::as_i64).unwrap_or(1) as i32;
            if let Some((n, window, r, _)) = placed(born) {
                VIEWS.with(|x| {
                    if let Some(view) = x.borrow_mut().get_mut(&n) {
                        view.native.set_scale(k);
                        view.applied = None;
                    }
                });
                super::place(n, window, r);
            }
        }
        "error" => {
            let e = v.get("error").and_then(Value::as_str).unwrap_or("the page didn't start").to_owned();
            eprintln!("stella-engine: webview failed: {e}");
            element_event(live(born), "error", json!({ "error": e }), None);
            super::fail(live(born), "error");
        }
        "title" => page_event(born, "title", json!({ "title": v.get("title") })),
        "load" => {
            let phase = v.get("phase").and_then(Value::as_str).unwrap_or("");
            page_event(born, "load", json!({ "phase": phase, "url": v.get("url") }));
            if phase == "finished" {
                super::reback(live(born));
                super::loaded(live(born));
            }
        }
        "url" => remote::set_url(born, v.get("url").and_then(Value::as_str).map(str::to_owned)),
        "message" => {
            let body: Value = v.get("body").and_then(Value::as_str).and_then(|b| serde_json::from_str(b).ok()).unwrap_or(Value::Null);
            if body.get("stellaScroll").is_some() {
                super::reback(live(born));
            } else {
                element_event(live(born), "message", json!({ "data": body.get("data"), "targetOrigin": body.get("targetOrigin") }), None);
            }
        }
        "navigate" => element_event(live(born), "navigate", json!({ "url": v.get("url"), "mainFrame": v.get("mainFrame") }), None),
        "request" => {
            let rid = super::NEXT_RID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let theirs = v.get("rid").and_then(Value::as_u64).unwrap_or(0);
            REQUESTS.with(|r| r.borrow_mut().insert(rid, (generation, theirs)));
            element_event(
                live(born),
                "request",
                json!({ "rid": rid, "scheme": v.get("scheme"), "url": v.get("url"), "method": v.get("method"), "headers": v.get("headers"), "body": v.get("body") }),
                None,
            );
        }
        "menu" if current => {
            let token = v.get("token").and_then(Value::as_u64).unwrap_or(0);
            let refocus = v.get("refocus").and_then(Value::as_bool).unwrap_or(false);
            let items = v.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
            let Some((_, window, at, z)) = placed(born) else {
                webhost::send(generation, json!({ "t": "menuPicked", "token": token }), Vec::new());
                return;
            };
            let place = (at[0] + num(&v, "x") / z, at[1] + num(&v, "y") / z, num(&v, "width") / z);
            open_menu(window, place, items, move |picked| {
                webhost::send(generation, json!({ "t": "menuPicked", "token": token, "id": picked }), Vec::new());
                if refocus {
                    keys_start(live(born));
                }
            });
        }
        "fileChooser" if current => {
            let token = v.get("token").and_then(Value::as_u64).unwrap_or(0);
            let multiple = v.get("multiple").and_then(Value::as_bool).unwrap_or(false);
            match placed(born) {
                Some((_, window, ..)) => {
                    CHOOSERS.with(|c| c.borrow_mut().push((window, generation, token, multiple)));
                    engine::wake(window);
                }
                None => webhost::send(generation, json!({ "t": "fileChosen", "token": token, "paths": [] }), Vec::new()),
            }
        }
        // `<input type=color>`: the web host shows GTK's colour dialog as a window of its own on
        // the real display, made the child of the page's window, whose export it asks for here.
        "colorChooser" if current => {
            let token = v.get("token").and_then(Value::as_u64).unwrap_or(0);
            match webhost::nest() {
                Some(nest) if placed(born).is_some() => nest.send(Cmd::Export { n: born, generation, token }),
                _ => webhost::send(generation, json!({ "t": "colorParent", "token": token, "handle": null }), Vec::new()),
            }
        }
        "colorDone" => {
            if let (Some(nest), Some(token)) = (webhost::nest(), v.get("token").and_then(Value::as_u64)) {
                nest.send(Cmd::Unexport(token));
            }
        }
        "crashed" => {
            let reason = v.get("reason").and_then(Value::as_str).unwrap_or("crashed").to_owned();
            eprintln!("stella-engine: webview {born}'s page ended: {reason}");
            super::fail(live(born), &reason);
        }
        "responsive" => element_event(live(born), "responsive", json!({ "responsive": v.get("on") }), None),
        "snapshot" => remote::snapshot_reply(&v, fds.pop()),
        "gone" => host_lost(generation, v.get("why").and_then(Value::as_str).unwrap_or("ended"), false),
        "hung" => host_lost(generation, "not responding", true),
        _ => {}
    }
}

/// The web host of `generation` ended or stopped answering: every page in it fails in place.
fn host_lost(generation: u64, why: &str, end_it: bool) {
    eprintln!("stella-engine: web host (generation {generation}) lost: {why}");
    webhost::lost(generation, end_it);
    REQUESTS.with(|r| r.borrow_mut().retain(|_, (g, _)| *g != generation));
    CHOOSERS.with(|c| c.borrow_mut().retain(|x| x.1 != generation));
    remote::snapshots_gone();
    let ns: Vec<u32> = VIEWS.with(|v| v.borrow().iter().filter(|(_, x)| x.view.generation == generation).map(|(n, _)| *n).collect());
    for n in ns {
        super::fail(n, "host");
    }
    super::fail_parked(generation);
}

fn up(u: Up) {
    match u {
        Up::Pressed(born) => {
            let n = live(born);
            keys_start(n);
            if let Some(window) = VIEWS.with(|v| v.borrow().get(&n).map(|x| x.window)) {
                engine::send(json!({ "t": "webviewPressed", "window": window_name(window) }));
            }
        }
        // The pointer over a page never reaches Rune, so what holds the view would never light its
        // hover, where Chromium's `:hover` holds for an iframe's ancestors.
        Up::Hover { n: born, x, y, entered } => {
            let Some((_, window, rect, z)) = placed(born) else { return };
            let at = [rect[0] + x as f32 / z, rect[1] + y as f32 / z];
            if !entered && HOVERED.get() == Some((window, at)) {
                return;
            }
            HOVERED.set(Some((window, at)));
            if let Some(h) = handle_of(window) {
                let _ = h.inject_script(json!([{ "type": "move", "x": at[0], "y": at[1] }]));
            }
        }
        Up::Redraw(born) => {
            if let Some((_, window, ..)) = placed(born) {
                redraw(window);
            }
        }
        // One web host's display connection ended: its pages fail (a host replaced while it died
        // was failed already, and `host_lost` ignores it).
        Up::HostGone(generation, why) => host_lost(generation, &why, true),
        // The proxy itself stopped (its thread ended): every page fails, and the next view starts
        // a new proxy and web host.
        Up::Stopped(why) => {
            if let Some(g) = webhost::generation() {
                host_lost(g, &why, true);
            }
            webhost::nest_lost();
            let ns: Vec<u32> = VIEWS.with(|v| v.borrow().keys().copied().collect());
            for n in ns {
                super::fail(n, "host");
            }
        }
        Up::Data(d) => webhost::data_up(d),
        Up::Exported { generation, token, handle } => webhost::send(generation, json!({ "t": "colorParent", "token": token, "handle": handle }), Vec::new()),
    }
}

/// `webview.respond` on Linux: TS's answer to a scheme request goes to the web host that asked.
pub fn respond(rid: u64, status: u16, headers: Option<&serde_json::Map<String, Value>>, body: Vec<u8>) -> Result<(), String> {
    let (generation, theirs) = REQUESTS.with(|r| r.borrow_mut().remove(&rid)).ok_or("no such request")?;
    let fd = crate::webhost::wire::memfd("stella-response", &body).map_err(|e| e.to_string())?;
    webhost::send(generation, json!({ "t": "respond", "rid": theirs, "status": status, "headers": headers }), vec![fd]);
    Ok(())
}

/// Opens the file choosers waiting for `s`'s window, the engine's own dialog in place of GTK's
/// (which the web host never shows); the answer goes back to the page.
fn open_choosers(s: &mut crate::windows::Win, tx: &mut rune::Tx) {
    let window = s.node;
    let mine: Vec<(u32, u64, u64, bool)> = CHOOSERS.with(|c| {
        let mut c = c.borrow_mut();
        let (mine, rest): (Vec<_>, Vec<_>) = c.drain(..).partition(|x| x.0 == window);
        *c = rest;
        mine
    });
    for (_, generation, token, multiple) in mine {
        let reply = move |paths: Vec<String>| webhost::send(generation, json!({ "t": "fileChosen", "token": token, "paths": paths }), Vec::new());
        let o = rune::FileDialogOptions::default();
        if multiple {
            tx.open_files(o, move |_s: &mut crate::windows::Win, r: rune::FileDialogFilesResult, _tx: &mut rune::Tx| {
                reply(r.ok().flatten().unwrap_or_default().iter().map(|p| p.to_string_lossy().into_owned()).collect());
            });
        } else {
            tx.open_file(o, move |_s: &mut crate::windows::Win, r: rune::FileDialogResult, _tx: &mut rune::Tx| {
                reply(r.ok().flatten().map(|p| vec![p.to_string_lossy().into_owned()]).unwrap_or_default());
            });
        }
    }
}
