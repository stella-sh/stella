//! Page scripts on the embedded Hermes VM. The document lives in Rust (Blitz); `page.js` builds a compact DOM over the
//! natives below (module `dom`), which name nodes by their Blitz ids. Natives reach the document through
//! [`host::ctx`], or, while Blitz's event driver holds it, through the pointer [`Handler`] stashes. Calls into JS go
//! through the one dispatch function `page.js` binds, with the [`Control`] of the task that is running.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::sync::mpsc::{Receiver, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use blitz_dom::{Attribute, BaseDocument, Document, EventHandler, LocalName, Node, NodeData, QualName, ScrollBehavior, ScrollLogicalPosition, ns};
use blitz_traits::events::{BlitzWheelDelta, DomEvent, DomEventData, EventState, MouseEventButton, UiEvent};
use blitz_traits::node_id::NodeId;
use keyboard_types::Modifiers;
use stella_jsvm::{Args, Config, Control, Event, FnId, Host, HostHandle, JsError, Module, Value};

use crate::host::{self, PageState, Task};

pub(crate) mod game_input;
mod modules;

#[repr(align(8))]
struct Aligned<const N: usize>([u8; N]);
static PAGE_HBC: &[u8] = &Aligned(*include_bytes!(concat!(env!("OUT_DIR"), "/page.hbc"))).0;
pub(crate) mod webgl;
pub(crate) mod worker;

pub(crate) fn has_webgl() -> bool { webgl::active() }

/// The VM serving one page. Stopping it ends its thread once the tasks queued before have run.
pub(crate) struct Vm {
    pub handle: HostHandle,
    host: Mutex<Option<Host>>,
}

impl Vm {
    pub(crate) fn stop(&self) {
        if let Some(h) = self.host.lock().unwrap_or_else(|e| e.into_inner()).take() {
            // Joined off the caller's thread: a page busy in a long script must not stall the embedder.
            let _ = std::thread::Builder::new().name("html-page-stop".into()).spawn(move || h.stop());
        }
    }
}

#[derive(Default)]
struct State {
    dispatch: Option<FnId>,
    modules: Option<FnId>,
    /// Event types page scripts listen for, with how many listeners; others never reach JS.
    listened: HashMap<String, u32>,
    frames: bool,
    observing: bool,
    // A compositor scroll changes intersections but not box sizes.
    intersections: bool,
    booting: bool,
    loaded: bool,
    /// Bits a dispatched event came back with: 1 default prevented, 2 propagation stopped.
    result: u32,
    storage: [HashMap<String, String>; 2],
}

thread_local! {
    static CTL: Cell<*mut Control<'static>> = const { Cell::new(std::ptr::null_mut()) };
    static EVDOC: Cell<*mut BaseDocument> = const { Cell::new(std::ptr::null_mut()) };
    static LAYOUT_DIRTY: Cell<bool> = const { Cell::new(true) };
    static ST: RefCell<State> = RefCell::new(State::default());
    /// A canvas has drawing calls waiting: the next frame replays them first.
    static CANVAS_DIRTY: Cell<bool> = const { Cell::new(false) };
    /// A task that tells scripts how their images ended is on its way.
    static IMAGES_POSTED: Cell<bool> = const { Cell::new(false) };
}

fn err(m: impl Into<String>) -> JsError {
    JsError::new(m)
}

/// The document the natives work on: the event driver's while it dispatches, else the page's.
fn doc() -> Result<&'static mut BaseDocument, JsError> {
    let p = EVDOC.get();
    if !p.is_null() {
        // SAFETY: either a document lent by the event driver only during its JS call,
        // or the thread-private worker backing document, held until VM teardown.
        return Ok(unsafe { &mut *p });
    }
    host::ctx().map(|c| &mut c.page.doc).ok_or_else(|| err("the page is closed"))
}

fn changed() {
    LAYOUT_DIRTY.set(true);
    host::invalidate();
}

/// Brings style and layout up to date before a script reads geometry or computed style.
fn ensure_layout(d: &mut BaseDocument) {
    if LAYOUT_DIRTY.replace(false) {
        let t = host::ctx().map(|c| c.page.anim_time()).unwrap_or(0.0);
        d.resolve(t);
    }
}

fn nid(a: &dyn Args, i: usize) -> Result<NodeId, JsError> {
    let v = a.f64(i)?;
    if v < 0.0 || v.is_nan() { Err(err("no such node")) } else { Ok(NodeId::from_u64(v as u64)) }
}

fn node(d: &BaseDocument, id: NodeId) -> Result<&Node, JsError> {
    d.get_node(id).ok_or_else(|| err("no such node"))
}

/// A node id as JS sees it: the raw slot+version, exact in a double.
fn num(id: NodeId) -> f64 {
    id.as_u64() as f64
}

fn opt_id(id: Option<NodeId>) -> Value {
    Value::Number(id.map_or(-1.0, num))
}

fn ids(v: impl IntoIterator<Item = NodeId>) -> Value {
    Value::F64Array(v.into_iter().map(num).collect())
}

fn is_fragment(n: &Node) -> bool {
    n.element_data().is_some_and(|e| &*e.name.local == "#document-fragment")
}

fn qual(name: &str) -> QualName {
    match name.split_once(':') {
        Some(("xlink", l)) => QualName::new(Some("xlink".into()), ns!(xlink), LocalName::from(l)),
        Some(("xml", l)) => QualName::new(Some("xml".into()), ns!(xml), LocalName::from(l)),
        _ => QualName::new(None, ns!(), LocalName::from(name)),
    }
}

fn attr_matches(a: &Attribute, name: &str) -> bool {
    match &a.name.prefix {
        Some(p) => name.len() == p.len() + 1 + a.name.local.len() && name.starts_with(&**p) && name.ends_with(&*a.name.local),
        None => &*a.name.local == name,
    }
}

fn get_attr<'a>(n: &'a Node, name: &str) -> Option<&'a str> {
    n.attrs()?.iter().find(|a| attr_matches(a, name)).map(|a| a.value.as_str())
}

/// Every node under `id` (not `id` itself), for wrappers JS must forget when they're dropped.
fn subtree(d: &BaseDocument, id: NodeId, out: &mut Vec<f64>) {
    if let Some(n) = d.get_node(id) {
        for &c in n.children.iter() {
            out.push(num(c));
            subtree(d, c, out);
        }
    }
}

fn drop_children(d: &mut BaseDocument, id: NodeId) -> Vec<f64> {
    let mut gone = Vec::new();
    subtree(d, id, &mut gone);
    d.mutate().remove_and_drop_all_children(id);
    crate::canvas::forget(&gone);
    gone
}

/// The children to insert for `child`: a fragment gives up its own.
fn insertable(d: &BaseDocument, child: NodeId) -> Result<Vec<NodeId>, JsError> {
    let n = node(d, child)?;
    Ok(if is_fragment(n) { n.children.to_vec() } else { vec![child] })
}

fn is_ancestor_or_self(d: &BaseDocument, anc: NodeId, mut of: NodeId) -> bool {
    loop {
        if of == anc {
            return true;
        }
        match d.get_node(of).and_then(|n| n.parent) {
            Some(p) => of = p,
            None => return false,
        }
    }
}

fn serialize_inner(d: &BaseDocument, id: NodeId) -> Result<String, JsError> {
    let n = node(d, id)?;
    let mut s = String::new();
    let kids = n.element_data().and_then(|e| e.template_contents).map(|t| d.nodes_children(t)).unwrap_or_else(|| n.children.to_vec());
    for c in kids {
        d.get_node(c).map(|c| c.write_outer_html(&mut s));
    }
    Ok(s)
}

trait Kids {
    fn nodes_children(&self, id: NodeId) -> Vec<NodeId>;
}
impl Kids for BaseDocument {
    fn nodes_children(&self, id: NodeId) -> Vec<NodeId> {
        self.get_node(id).map(|n| n.children.to_vec()).unwrap_or_default()
    }
}

fn root_element(d: &BaseDocument) -> Option<NodeId> {
    d.try_root_element().map(|n| n.id)
}

fn viewport_css(d: &BaseDocument) -> (f64, f64, f64) {
    let v = d.viewport();
    let scale = v.scale() as f64;
    (v.window_size.0 as f64 / scale, v.window_size.1 as f64 / scale, scale)
}

fn rect_of(d: &BaseDocument, id: NodeId) -> [f64; 4] {
    match d.get_node(id) {
        Some(n) if n.flags.is_in_document() => d.get_client_bounding_rect(id).map_or([0.0; 4], |r| [r.x, r.y, r.width, r.height]),
        _ => [0.0; 4],
    }
}

fn behavior(smooth: bool) -> ScrollBehavior {
    if smooth { ScrollBehavior::Smooth } else { ScrollBehavior::Instant }
}

fn position(s: &str) -> ScrollLogicalPosition {
    match s {
        "center" => ScrollLogicalPosition::Center,
        "end" => ScrollLogicalPosition::End,
        "nearest" => ScrollLogicalPosition::Nearest,
        _ => ScrollLogicalPosition::Start,
    }
}

fn resolve_url(d: &BaseDocument, url: &str) -> Result<url::Url, JsError> {
    d.base_url().join(url).map_err(|e| JsError::type_error(format!("invalid URL {url}: {e}")))
}

/// Loads a URL a script asked for (`dest`: a `<script src>`, or `fetch`/XHR), under the page's policy, on the net
/// pool; the result arrives on the returned channel.
fn load(url: url::Url, dest: crate::policy::Dest) -> Receiver<Result<Vec<u8>, String>> {
    let (tx, rx) = channel();
    let done = Box::new(move |r| {
        let _ = tx.send(r);
    });
    match host::ctx() {
        Some(c) => crate::net::load(&c.policy, c.embed.remote, c.embed.custom.as_ref(), url, dest, done),
        None => done(Err("the page is closed".into())),
    }
    rx
}

/// href, protocol, username, password, host, hostname, port, pathname, search, hash, origin (WHATWG getters).
fn url_parts(u: &url::Url) -> Value {
    use url::quirks as q;
    Value::Array(
        [q::href(u), q::protocol(u), q::username(u), q::password(u), q::host(u), q::hostname(u), q::port(u), q::pathname(u), q::search(u), q::hash(u)]
            .into_iter()
            .map(|s| Value::String(s.to_owned()))
            .chain(std::iter::once(Value::String(q::origin(u))))
            .collect(),
    )
}

fn mods(m: Modifiers) -> f64 {
    let mut b = 0;
    if m.contains(Modifiers::SHIFT) {
        b |= 1;
    }
    if m.contains(Modifiers::CONTROL) {
        b |= 2;
    }
    if m.contains(Modifiers::ALT) {
        b |= 4;
    }
    if m.contains(Modifiers::META) {
        b |= 8;
    }
    b as f64
}

fn button(b: MouseEventButton) -> f64 {
    match b {
        MouseEventButton::Main => 0.0,
        MouseEventButton::Auxiliary => 1.0,
        MouseEventButton::Secondary => 2.0,
        MouseEventButton::Fourth => 3.0,
        MouseEventButton::Fifth => 4.0,
    }
}

fn module(webgl_page: bool, dedicated: bool) -> Module {
    let m = Module::new("dom");
    let m = m
        .sync("bind", |_, a| {
            let f = a.function(0)?;
            ST.with_borrow_mut(|s| s.dispatch = Some(f));
            Ok(Value::Undefined)
        })
        .sync("listen", |_, a| {
            let ty = a.string(0)?;
            let on = a.bool(1)?;
            let routes_input = matches!(ty.as_str(), "wheel" | "touchstart" | "touchmove");
            ST.with_borrow_mut(|s| {
                let n = s.listened.entry(ty).or_insert(0);
                *n = if on { *n + 1 } else { n.saturating_sub(1) };
            });
            if routes_input {
                host::invalidate();
            }
            Ok(Value::Undefined)
        })
        .sync("frames", |_, a| {
            let on = a.bool(0)?;
            let was = ST.with_borrow_mut(|s| std::mem::replace(&mut s.frames, on));
            if on && !was {
                host::want_frames();
                host::invalidate();
            }
            Ok(Value::Undefined)
        })
        .sync("observing", |_, a| {
            let on = a.bool(0)?;
            let intersections = a.bool(1)?;
            ST.with_borrow_mut(|s| {
                s.observing = on;
                s.intersections = intersections;
            });
            if on {
                host::invalidate();
            }
            Ok(Value::Undefined)
        })
        .sync("result", |_, a| {
            let bits = a.u32(0)?;
            ST.with_borrow_mut(|s| s.result = bits);
            Ok(Value::Undefined)
        })
        .sync("error", |_, a| {
            uncaught(a.string(0)?);
            Ok(Value::Undefined)
        })
        .sync("hasBridge", |_, _| Ok(Value::Bool(host::ctx().is_some_and(|c| !c.policy.is_offline()))))
        .sync("bridgePost", |_, a| {
            let json = a.string(0)?;
            if let Some(state) = host::ctx().filter(|c| !c.failed).map(|c| c.embed.state.clone()) {
                state(PageState::Message(json));
            }
            Ok(Value::Undefined)
        })
        .sync("fail", |_, a| {
            host::fail(format!("unsupported: {}", a.string(0)?));
            Ok(Value::Undefined)
        })
        .sync("log", |_, a| {
            if std::env::var_os("STELLA_PAGE_LOG").is_some() {
                eprintln!("[page {}] {}", a.string(0)?, a.string(1)?);
            }
            Ok(Value::Undefined)
        })
        .sync("url", |_, a| {
            let s = a.string(0)?;
            let u = match a.opt_string(1)? {
                Some(base) => url::Url::parse(&base).and_then(|b| b.join(&s)),
                None => url::Url::parse(&s),
            }
            .map_err(|e| JsError::type_error(format!("Invalid URL '{s}': {e}")))?;
            Ok(url_parts(&u))
        })
        .sync("urlSet", |_, a| {
            let mut u = url::Url::parse(&a.string(0)?).map_err(|e| JsError::type_error(e.to_string()))?;
            let v = a.string(2)?;
            use url::quirks as q;
            let _ = match a.string(1)?.as_str() {
                "protocol" => q::set_protocol(&mut u, &v),
                "username" => q::set_username(&mut u, &v),
                "password" => q::set_password(&mut u, &v),
                "host" => q::set_host(&mut u, &v),
                "hostname" => q::set_hostname(&mut u, &v),
                "port" => q::set_port(&mut u, &v),
                "pathname" => {
                    q::set_pathname(&mut u, &v);
                    Ok(())
                }
                "search" => {
                    q::set_search(&mut u, &v);
                    Ok(())
                }
                "hash" => {
                    q::set_hash(&mut u, &v);
                    Ok(())
                }
                _ => Ok(()),
            };
            Ok(url_parts(&u))
        })
        .sync("clipboard", |_, a| {
            let text = a.string(0)?;
            if let Some(f) = host::ctx().and_then(|c| c.embed.clipboard.clone()) {
                f(text);
            }
            Ok(Value::Undefined)
        })
        .sync("runScript", |_, a| {
            run_inserted(nid(a, 0)?);
            Ok(Value::Undefined)
        })
        .sync("invalidate", |_, _| {
            changed();
            Ok(Value::Undefined)
        })
        .sync("state", |_, _| {
            let (booting, loaded) = ST.with_borrow(|s| (s.booting, s.loaded));
            Ok(Value::Number(if loaded { 2.0 } else if booting { 0.0 } else { 1.0 }))
        })
        .sync("href", |_, _| Ok(Value::String(doc()?.url().to_string())))
        .sync("resolveUrl", |_, a| Ok(Value::String(resolve_url(doc()?, &a.string(0)?)?.to_string())))
        .sync("navigate", |_, a| {
            let d = doc()?;
            let url = resolve_url(d, &a.string(0)?)?;
            let same_doc = { let mut u = url.clone(); u.set_fragment(None); let mut b = d.url().clone(); b.set_fragment(None); u == b };
            if same_doc {
                if let Some(f) = url.fragment() {
                    d.scroll_to_fragment(f);
                    changed();
                }
                return Ok(Value::Undefined);
            }
            if let Some(c) = host::ctx() {
                (c.embed.state)(PageState::Navigate(url.to_string()));
            }
            Ok(Value::Undefined)
        })
        .sync("storage", |_, a| {
            let which = (a.u32(0)? as usize).min(1);
            let op = a.string(1)?;
            ST.with_borrow_mut(|s| {
                let st = &mut s.storage[which];
                Ok(match op.as_str() {
                    "get" => st.get(&a.string(2)?).map_or(Value::Null, |v| Value::String(v.clone())),
                    "set" => {
                        st.insert(a.string(2)?, a.string(3)?);
                        Value::Undefined
                    }
                    "remove" => {
                        st.remove(&a.string(2)?);
                        Value::Undefined
                    }
                    "clear" => {
                        st.clear();
                        Value::Undefined
                    }
                    _ => {
                        let mut keys: Vec<&String> = st.keys().collect();
                        keys.sort();
                        Value::Array(keys.into_iter().map(|k| Value::String(k.clone())).collect())
                    }
                })
            })
        })
        .sync("viewport", |_, _| {
            let d = doc()?;
            let (w, h, scale) = viewport_css(d);
            let s = d.viewport_scroll();
            let dark = matches!(d.viewport().color_scheme, blitz_traits::shell::ColorScheme::Dark);
            Ok(Value::F64Array(vec![w, h, s.x, s.y, scale, if dark { 1.0 } else { 0.0 }]))
        });
    let m = modules::natives(m, dedicated);
    let m = tree_natives(m);
    let m = attr_natives(m);
    let m = layout_natives(m);
    let m = form_natives(m);
    let m = canvas_natives(m);
    let m = if webgl_page { webgl::module(m) } else { m };
    let m = if webgl_page && !dedicated { crate::webaudio::natives(m) } else { m };
    let m = worker::natives(m, dedicated, webgl_page);
    if dedicated { return m; }
    let m = game_input::natives(m);
    let m = pinned_natives(m);
    m.promise("fetch", |_, a, r| {
        let d = doc()?;
        let url = resolve_url(d, &a.string(0)?)?;
        let method = a.opt_string(1)?.unwrap_or_else(|| "GET".into()).to_ascii_uppercase();
        if method != "GET" && method != "HEAD" {
            return Err(JsError::type_error(format!("fetch: {method} is not supported by native pages")));
        }
        // A data URL is decoded in place. Bound its encoded length before
        // decoding, and apply the ordinary resource limit to the result too.
        if url.scheme() == "data" && url.as_str().len() as u64 > crate::net::MAX_BYTES * 2 {
            return Err(JsError::type_error("fetch: data URL too large"));
        }
        let rx = load(url.clone(), crate::policy::Dest::Connect);
        let u = url.to_string();
        crate::net::spawn(Box::new(move || {
            let res = rx.recv_timeout(Duration::from_secs(20)).unwrap_or_else(|_| Err("timed out".into()));
            match res {
                Ok(bytes) if bytes.len() as u64 > crate::net::MAX_BYTES => {
                    r.reject(JsError::type_error("fetch: resource too large"));
                }
                Ok(bytes) => {
                    r.resolve(Value::Object(vec![
                        ("status".into(), Value::Number(200.0)),
                        ("url".into(), Value::String(u)),
                        ("body".into(), Value::U8Array(bytes)),
                    ]));
                }
                Err(e) => {
                    r.reject(JsError::type_error(format!("Failed to fetch: {e}")));
                }
            }
        }));
        Ok(())
    })
}

thread_local! {
    /// The open pinned game's saved values, if it has any storage. Dropped with the page's thread, after the last write.
    static SAVES: RefCell<Option<crate::saves::Saves>> = const { RefCell::new(None) };
}

/// What only a pinned game has: its raw assets and its saves (game.js).
fn pinned_natives(m: Module) -> Module {
    m.task("assetRead", |_, a| {
        let (n, offset, length) = (a.u32(0)? as usize, a.u32(1)? as usize, a.u32(2)? as usize);
        let assets = host::ctx().and_then(|c| c.policy.assets.clone()).ok_or_else(|| JsError::type_error("no assets"))?;
        Ok(Box::new(move || {
            assets.read(n, offset, length).map(Value::U8Array).ok_or_else(|| JsError::range_error("outside the asset"))
        }))
    })
    .sync("gameSave", |_, a| {
        let json = a.string(0)?;
        if json.len() > crate::saves::MAX_SAVE {
            return Err(JsError::named("QuotaExceededError", "a game can keep 1 MB"));
        }
        SAVES.with_borrow(|s| if let Some(s) = s { s.save(json.to_string()) });
        Ok(Value::Undefined)
    })
}

fn tree_natives(m: Module) -> Module {
    m.sync("root", |_, _| Ok(Value::Number(num(doc()?.root_node().id))))
        .sync("kind", |_, a| {
            let d = doc()?;
            let Some(n) = d.get_node(nid(a, 0)?) else { return Ok(Value::Number(0.0)) };
            Ok(Value::Number(match &n.data {
                NodeData::Element(e) if &*e.name.local == "#document-fragment" => 11.0,
                NodeData::Element(_) => 1.0,
                NodeData::Text(_) => 3.0,
                NodeData::Comment { .. } => 8.0,
                NodeData::Document(_) => 9.0,
                NodeData::AnonymousBlock(_) => 0.0,
            }))
        })
        .sync("tag", |_, a| {
            let d = doc()?;
            let n = node(d, nid(a, 0)?)?;
            Ok(match n.element_data() {
                Some(e) if e.name.ns == ns!(svg) => Value::String(format!("svg:{}", e.name.local)),
                Some(e) if e.name.ns == ns!(mathml) => Value::String(format!("math:{}", e.name.local)),
                Some(e) => Value::String(e.name.local.to_string()),
                None => Value::Null,
            })
        })
        .sync("parent", |_, a| {
            let d = doc()?;
            Ok(opt_id(d.get_node(nid(a, 0)?).and_then(|n| n.parent)))
        })
        .sync("children", |_, a| {
            let d = doc()?;
            let n = node(d, nid(a, 0)?)?;
            Ok(ids(n.children.iter().copied()))
        })
        .sync("sibling", |_, a| {
            let d = doc()?;
            let id = nid(a, 0)?;
            let step = a.f64(1)?;
            let Some(p) = d.get_node(id).and_then(|n| n.parent) else { return Ok(Value::Number(-1.0)) };
            let kids = &d.get_node(p).map(|n| n.children.clone()).unwrap_or_default();
            let i = kids.iter().position(|&c| c == id);
            Ok(opt_id(i.and_then(|i| if step < 0.0 { i.checked_sub(1) } else { Some(i + 1) }).and_then(|j| kids.get(j).copied())))
        })
        .sync("connected", |_, a| {
            let d = doc()?;
            Ok(Value::Bool(d.get_node(nid(a, 0)?).is_some_and(|n| n.flags.is_in_document())))
        })
        .sync("text", |_, a| {
            let d = doc()?;
            let n = node(d, nid(a, 0)?)?;
            Ok(match &n.data {
                NodeData::Text(t) => Value::String(t.content.clone()),
                NodeData::Comment { contents } => Value::String(contents.clone()),
                _ => Value::String(n.text_content()),
            })
        })
        .sync("setText", |_, a| {
            let d = doc()?;
            let id = nid(a, 0)?;
            let s = a.string(1)?;
            let n = node(d, id)?;
            if matches!(n.data, NodeData::Text(_) | NodeData::Comment { .. }) {
                d.mutate().set_node_text(id, &s);
                changed();
                return Ok(Value::F64Array(Vec::new()));
            }
            let gone = drop_children(d, id);
            if !s.is_empty() {
                let mut m = d.mutate();
                let t = m.create_text_node(&s);
                m.append_children(id, &[t]);
            }
            changed();
            Ok(Value::F64Array(gone))
        })
        .sync("create", |_, a| {
            let d = doc()?;
            let kind = a.u32(0)?;
            let s = a.string(1)?;
            let mut m = d.mutate();
            let id = match kind {
                3 => m.create_text_node(&s),
                8 => m.create_comment_node(&s),
                11 => m.create_element(QualName::new(None, ns!(html), LocalName::from("#document-fragment")), Vec::new()),
                _ => {
                    let (ns, local) = match s.split_once(':') {
                        Some(("svg", l)) => (ns!(svg), l.to_owned()),
                        Some(("math", l)) => (ns!(mathml), l.to_owned()),
                        _ => (ns!(html), s.clone()),
                    };
                    m.create_element(QualName::new(None, ns, LocalName::from(local)), Vec::new())
                }
            };
            Ok(Value::Number(num(id)))
        })
        .sync("insert", |_, a| {
            let d = doc()?;
            let parent = nid(a, 0)?;
            let child = nid(a, 1)?;
            let before = a.f64(2)?;
            node(d, parent)?;
            if is_ancestor_or_self(d, child, parent) {
                return Err(JsError::named("HierarchyRequestError", "The new child element contains the parent."));
            }
            let kids = insertable(d, child)?;
            if kids.is_empty() {
                return Ok(Value::Undefined);
            }
            let mut m = d.mutate();
            let before = NodeId::from_u64(before.max(0.0) as u64);
            if a.f64(2)? >= 0.0 && m.parent_id(before) == Some(parent) && !kids.contains(&before) {
                m.insert_nodes_before(before, &kids);
            } else {
                m.append_children(parent, &kids);
            }
            drop(m);
            crate::canvas::attached(d);

            changed();
            Ok(Value::Undefined)
        })
        .sync("remove", |_, a| {
            let d = doc()?;
            let id = nid(a, 0)?;
            if d.get_node(id).is_some_and(|n| n.parent.is_some()) {
                d.mutate().remove_node(id);
                changed();
            }
            Ok(Value::Undefined)
        })
        .sync("clone", |_, a| {
            let d = doc()?;
            let id = nid(a, 0)?;
            let deep = a.bool(1)?;
            let n = node(d, id)?;
            let shallow = match &n.data {
                NodeData::Element(e) if !deep => Some((e.name.clone(), e.attrs().to_vec())),
                _ => None,
            };
            let mut m = d.mutate();
            let c = match shallow {
                Some((name, attrs)) => m.create_element(name, attrs),
                None => m.deep_clone_node(id),
            };
            Ok(Value::Number(num(c)))
        })
        .sync("html", |_, a| {
            let d = doc()?;
            let id = nid(a, 0)?;
            if a.bool(1)? {
                let n = node(d, id)?;
                let mut s = String::new();
                n.write_outer_html(&mut s);
                Ok(Value::String(s))
            } else {
                Ok(Value::String(serialize_inner(d, id)?))
            }
        })
        .sync("setHtml", |_, a| {
            let d = doc()?;
            let id = nid(a, 0)?;
            let html = a.string(1)?;
            node(d, id)?;
            let gone = drop_children(d, id);
            d.mutate().set_inner_html(id, &html);
            changed();
            Ok(Value::F64Array(gone))
        })
        .sync("adjacent", |_, a| {
            // insertAdjacentHTML: parsed in the context of the element that receives the nodes.
            let d = doc()?;
            let id = nid(a, 0)?;
            let pos = a.string(1)?.to_ascii_lowercase();
            let html = a.string(2)?;
            let n = node(d, id)?;
            let inside = pos == "afterbegin" || pos == "beforeend";
            let ctx_id = if inside { Some(id) } else { n.parent };
            let Some(ctx_id) = ctx_id else { return Err(JsError::named("NoModificationAllowedError", "The element has no parent.")) };
            let name = node(d, ctx_id)?.element_data().map(|e| e.name.clone()).unwrap_or_else(|| QualName::new(None, ns!(html), LocalName::from("body")));
            let mut m = d.mutate();
            let tmp = m.create_element(name, Vec::new());
            m.set_inner_html(tmp, &html);
            let kids = m.child_ids(tmp).to_vec();
            if !kids.is_empty() {
                match pos.as_str() {
                    "beforebegin" => m.insert_nodes_before(id, &kids),
                    "afterbegin" => match m.child_ids(id).first().copied() {
                        Some(first) => m.insert_nodes_before(first, &kids),
                        None => m.append_children(id, &kids),
                    },
                    "beforeend" => m.append_children(id, &kids),
                    _ => m.insert_nodes_after(id, &kids),
                }
            }
            drop(m);
            changed();
            Ok(ids(kids))
        })
        .sync("qs", |_, a| {
            let d = doc()?;
            let scope = nid(a, 0)?;
            let sel = a.string(1)?;
            let r = d.query_selector_in(scope, &sel).map_err(|_| JsError::named("SyntaxError", format!("'{sel}' is not a valid selector")))?;
            Ok(opt_id(r))
        })
        .sync("qsa", |_, a| {
            let d = doc()?;
            let scope = nid(a, 0)?;
            let sel = a.string(1)?;
            let r = d.query_selector_all_in(scope, &sel).map_err(|_| JsError::named("SyntaxError", format!("'{sel}' is not a valid selector")))?;
            Ok(ids(r))
        })
        .sync("matches", |_, a| {
            let d = doc()?;
            let sel = a.string(1)?;
            d.matches_selector(nid(a, 0)?, &sel).map(Value::Bool).map_err(|_| JsError::named("SyntaxError", format!("'{sel}' is not a valid selector")))
        })
        .sync("closest", |_, a| {
            let d = doc()?;
            let sel = a.string(1)?;
            d.closest(nid(a, 0)?, &sel).map(opt_id).map_err(|_| JsError::named("SyntaxError", format!("'{sel}' is not a valid selector")))
        })
        .sync("byId", |_, a| {
            let d = doc()?;
            Ok(opt_id(d.get_element_by_id(&a.string(0)?)))
        })
        .sync("template", |_, a| {
            let d = doc()?;
            let id = nid(a, 0)?;
            Ok(Value::Number(num(d.mutate().template_contents(id))))
        })
}

fn set_style_attr(d: &mut BaseDocument, id: NodeId, css: &str) {
    if css.is_empty() {
        d.mutate().clear_attribute(id, qual("style"));
    } else {
        d.mutate().set_attribute(id, qual("style"), css);
    }
}

fn attr_natives(m: Module) -> Module {
    m.sync("attr", |_, a| {
        let d = doc()?;
        let n = node(d, nid(a, 0)?)?;
        Ok(get_attr(n, &a.string(1)?).map_or(Value::Null, |v| Value::String(v.to_owned())))
    })
    .sync("attrs", |_, a| {
        let d = doc()?;
        let n = node(d, nid(a, 0)?)?;
        let mut out = Vec::new();
        for at in n.attrs().unwrap_or_default() {
            let name = match &at.name.prefix {
                Some(p) => format!("{p}:{}", at.name.local),
                None => at.name.local.to_string(),
            };
            out.push(Value::String(name));
            out.push(Value::String(at.value.clone()));
        }
        Ok(Value::Array(out))
    })
    .sync("setAttr", |_, a| {
        let d = doc()?;
        let id = nid(a, 0)?;
        let name = a.string(1)?;
        let value = a.string(2)?;
        if node(d, id)?.element_data().is_none() {
            return Ok(Value::Undefined);
        }
        if get_attr(node(d, id)?, &name) == Some(value.as_str()) {
            return Ok(Value::Undefined);
        }
        d.mutate().set_attribute(id, qual(&name), &value);
        changed();
        Ok(Value::Undefined)
    })
    .sync("imageLoad", |_, a| {
        let d = doc()?;
        let id = nid(a, 0)?;
        if node(d, id)?.element_data().is_some() {
            d.mutate().request_image(id);
            changed();
        }
        Ok(Value::Undefined)
    })
    .sync("imageSize", |_, a| {
        let el = node(doc()?, nid(a, 0)?)?.element_data();
        let raster = el.and_then(|e| e.raster_image_data()).map(|i| (i.width as f64, i.height as f64));
        let (w, h) = raster
            .or_else(|| el.and_then(|e| e.svg_data()).map(|t| (t.size().width() as f64, t.size().height() as f64)))
            .unwrap_or_default();
        Ok(Value::Array(vec![Value::Number(w.round()), Value::Number(h.round())]))
    })
    .sync("removeAttr", |_, a| {
        let d = doc()?;
        let id = nid(a, 0)?;
        let name = a.string(1)?;
        let n = node(d, id)?;
        if let Some(at) = n.attrs().and_then(|v| v.iter().find(|x| attr_matches(x, &name))) {
            let q = at.name.clone();
            d.mutate().clear_attribute(id, q);
            changed();
        }
        Ok(Value::Undefined)
    })
    .sync("styleGet", |_, a| {
        let d = doc()?;
        let n = node(d, nid(a, 0)?)?;
        let css = get_attr(n, "style").unwrap_or_default();
        let prop = a.string(1)?;
        Ok(Value::String(if prop.is_empty() { d.style_attr_serialize(css) } else { d.style_attr_get_property(css, &prop) }))
    })
    .sync("styleSet", |_, a| {
        let d = doc()?;
        let id = nid(a, 0)?;
        let prop = a.string(1)?;
        let value = a.string(2)?;
        let important = a.kind(3) == "boolean" && a.bool(3)?;
        let css = get_attr(node(d, id)?, "style").unwrap_or_default().to_owned();
        let next = if prop.starts_with("--") {
            // Custom properties: Stylo parses them from the attribute; keep the declaration verbatim.
            let mut kept: Vec<String> = css.split(';').map(str::trim).filter(|s| !s.is_empty() && !s.starts_with(&format!("{prop}:")) && !s.starts_with(&format!("{prop} :"))).map(str::to_owned).collect();
            if !value.is_empty() {
                kept.push(format!("{prop}: {value}"));
            }
            Some(kept.join("; "))
        } else {
            d.style_attr_set_property(&css, &prop, &value, important)
        };
        if let Some(next) = next
            && next != css
        {
            set_style_attr(d, id, &next);
            changed();
        }
        Ok(Value::Undefined)
    })
    .sync("styleRemove", |_, a| {
        let d = doc()?;
        let id = nid(a, 0)?;
        let prop = a.string(1)?;
        let css = get_attr(node(d, id)?, "style").unwrap_or_default().to_owned();
        let Some((next, old)) = d.style_attr_remove_property(&css, &prop) else { return Ok(Value::String(String::new())) };
        if next != css {
            set_style_attr(d, id, &next);
            changed();
        }
        Ok(Value::String(old))
    })
    .sync("computed", |_, a| {
        let d = doc()?;
        let id = nid(a, 0)?;
        ensure_layout(d);
        let prop = a.string(1)?;
        Ok(Value::String(d.resolved_style_value(id, &prop)))
    })
    .sync("supports", |_, a| {
        let d = doc()?;
        Ok(Value::Bool(if a.len() > 1 { d.css_declaration_is_valid(&a.string(0)?, &a.string(1)?) } else { d.css_supports_condition(&a.string(0)?) }))
    })
}

fn layout_natives(m: Module) -> Module {
    m.sync("rect", |_, a| {
        let d = doc()?;
        ensure_layout(d);
        Ok(Value::F64Array(rect_of(d, nid(a, 0)?).to_vec()))
    })
    .sync("rects", |_, a| {
        let d = doc()?;
        ensure_layout(d);
        let list = a.value(0)?;
        let mut out = Vec::new();
        if let Value::Array(v) = list {
            for x in v {
                if let Value::Number(n) = x {
                    out.extend_from_slice(&rect_of(d, NodeId::from_u64(n as u64)));
                }
            }
        }
        Ok(Value::F64Array(out))
    })
    .sync("clientRects", |_, a| {
        let d = doc()?;
        ensure_layout(d);
        let id = nid(a, 0)?;
        let mut out = Vec::new();
        if d.get_node(id).is_some_and(|n| n.flags.is_in_document()) {
            for r in d.node_client_rects(id) {
                out.extend_from_slice(&[r.x, r.y, r.width, r.height]);
            }
        }
        Ok(Value::F64Array(out))
    })
    .sync("offset", |_, a| {
        let d = doc()?;
        ensure_layout(d);
        let id = nid(a, 0)?;
        let n = node(d, id)?;
        if !n.flags.is_in_document() {
            return Ok(Value::F64Array(vec![0.0, 0.0, 0.0, 0.0, -1.0]));
        }
        let r = d.offset_rect(id);
        let parent = n.offset_parent().map_or(-1.0, |p| num(p.id));
        Ok(Value::F64Array(r.map_or(vec![0.0, 0.0, 0.0, 0.0, parent], |r| vec![r.x, r.y, r.width, r.height, parent])))
    })
    .sync("box", |_, a| {
        let d = doc()?;
        ensure_layout(d);
        let id = nid(a, 0)?;
        let n = node(d, id)?;
        if root_element(d) == Some(id) {
            let (w, h, _) = viewport_css(d);
            let s = d.viewport_scroll();
            let sw = (n.scroll_width() as f64).max(w);
            let sh = (n.scroll_height() as f64).max(h);
            return Ok(Value::F64Array(vec![w, h, sw, sh, s.x, s.y, 0.0, 0.0]));
        }
        let l = n.final_layout();
        let s = n.scroll_offset();
        Ok(Value::F64Array(vec![
            n.client_width() as f64,
            n.client_height() as f64,
            n.scroll_width() as f64,
            n.scroll_height() as f64,
            s.x,
            s.y,
            l.border.left as f64,
            l.border.top as f64,
        ]))
    })
    .sync("scroll", |_, a| {
        let d = doc()?;
        ensure_layout(d);
        let id = if a.f64(0)? < 0.0 { root_element(d).ok_or_else(|| err("no root"))? } else { nid(a, 0)? };
        let (x, y) = (a.f64(1)?, a.f64(2)?);
        let by = a.bool(3)?;
        let smooth = a.bool(4)?;
        let cur = if root_element(d) == Some(id) { d.viewport_scroll() } else { *node(d, id)?.scroll_offset() };
        let x = if x.is_nan() { if by { 0.0 } else { cur.x } } else { x };
        let y = if y.is_nan() { if by { 0.0 } else { cur.y } } else { y };
        if by {
            d.scroll_by(id, x, y, behavior(smooth));
        } else {
            d.scroll_to(id, x, y, behavior(smooth));
        }
        changed();
        Ok(Value::Undefined)
    })
    .sync("scrollIntoView", |_, a| {
        let d = doc()?;
        ensure_layout(d);
        let id = nid(a, 0)?;
        d.scroll_into_view(id, behavior(a.bool(3)?), position(&a.string(1)?), position(&a.string(2)?));
        changed();
        Ok(Value::Undefined)
    })
    .sync("hit", |_, a| {
        let d = doc()?;
        ensure_layout(d);
        let id = d.element_from_point(a.f64(0)? as f32, a.f64(1)? as f32);
        Ok(opt_id(id.and_then(|i| d.nearest_non_anonymous_ancestor(i))))
    })
}

fn form_natives(m: Module) -> Module {
    m.sync("value", |_, a| {
        let d = doc()?;
        let n = node(d, nid(a, 0)?)?;
        let Some(e) = n.element_data() else { return Ok(Value::Null) };
        if let Some(t) = e.text_input_data() {
            return Ok(Value::String(t.editor.text().to_string()));
        }
        Ok(e.attr(LocalName::from("value")).map_or(Value::Null, |v| Value::String(v.to_owned())))
    })
    .sync("setValue", |_, a| {
        let d = doc()?;
        let id = nid(a, 0)?;
        let v = a.string(1)?;
        d.mutate().set_attribute(id, qual("value"), &v);
        d.set_text_input_value(id, &v);
        changed();
        Ok(Value::Undefined)
    })
    .sync("checked", |_, a| {
        let d = doc()?;
        let n = node(d, nid(a, 0)?)?;
        Ok(match n.element_data().and_then(|e| e.checkbox_input_checked()) {
            Some(c) => Value::Bool(c),
            None => Value::Null,
        })
    })
    .sync("setChecked", |_, a| {
        let d = doc()?;
        let id = nid(a, 0)?;
        let on = a.bool(1)?;
        let n = node(d, id)?;
        let Some(e) = n.element_data() else { return Ok(Value::Undefined) };
        if e.checkbox_input_checked() == Some(on) {
            return Ok(Value::Undefined);
        }
        let radio = e.attr(LocalName::from("type")).is_some_and(|t| t.eq_ignore_ascii_case("radio"));
        match e.attr(LocalName::from("name")).map(str::to_owned) {
            Some(name) if radio && on => d.toggle_radio(name, id),
            _ => d.mutate().set_attribute(id, qual("checked"), if on { "true" } else { "false" }),
        }
        changed();
        Ok(Value::Undefined)
    })
    .sync("focus", |_, a| {
        let d = doc()?;
        let id = nid(a, 0)?;
        if a.bool(1)? {
            d.set_focus_to(id);
        } else if d.get_focussed_node_id() == Some(id) {
            d.clear_focus();
        }
        changed();
        Ok(Value::Undefined)
    })
    .sync("active", |_, _| Ok(opt_id(doc()?.get_focussed_node_id())))
    .sync("hovered", |_, _| Ok(opt_id(doc()?.get_hover_node_id())))
}

mod bitmap;

fn canvas_natives(m: Module) -> Module {
    bitmap::module(m).sync("canvasDirty", |_, _| {
        CANVAS_DIRTY.set(true);
        host::invalidate();
        Ok(Value::Undefined)
    })
    .sync("canvasRun", |_, a| {
        let id = nid(a, 0)?;
        let raw = a.bytes(1)?;
        let ops: Vec<f64> = raw.chunks_exact(8).map(|b| f64::from_le_bytes(b.try_into().unwrap_or([0; 8]))).collect();
        let strs = a.string(2)?;
        let d = doc()?;
        if crate::canvas::run(d, id, &ops, &strs) {
            changed();
        }
        Ok(Value::Undefined)
    })
    .sync("canvasRead", |_, a| {
        let (x, y, w, h) = (a.f64(1)? as i64, a.f64(2)? as i64, a.f64(3)?.max(0.0) as u32, a.f64(4)?.max(0.0) as u32);
        if (w as u64) * (h as u64) > 1 << 28 {
            return Err(JsError::type_error("getImageData: too large"));
        }
        let id = nid(a, 0)?;
        if !crate::canvas::readable(id) {
            return Err(JsError::type_error("SecurityError: the canvas has been tainted by cross-origin data"));
        }
        Ok(Value::U8Array(crate::canvas::read(id, x, y, w, h)))
    })
    .sync("canvasWrite", |_, a| {
        let id = nid(a, 0)?;
        let data = a.bytes(1)?.to_vec();
        let (w, h, x, y) = (a.u32(2)?, a.u32(3)?, a.f64(4)? as i64, a.f64(5)? as i64);
        crate::canvas::write(doc()?, id, &data, w, h, x, y);
        changed();
        Ok(Value::Undefined)
    })
    .sync("canvasHit", |_, a| Ok(Value::Bool(crate::canvas::hit(nid(a, 0)?, a.u32(1)?, a.f64(2)?, a.f64(3)?, a.bool(4)?))))
    .sync("canvasMeasure", |_, a| {
        let m = crate::canvas::measure(doc()?, &a.string(0)?, a.f64(1)? as f32, a.f64(2)? as f32, &a.string(3)?);
        Ok(Value::F64Array(m.to_vec()))
    })
    .sync("canvasPng", |_, a| {
        let id = nid(a, 0)?;
        if !crate::canvas::readable(id) {
            return Err(JsError::type_error("SecurityError: the canvas has been tainted by cross-origin data"));
        }
        Ok(Value::U8Array(crate::canvas::png(id)))
    })
    .sync("pendingLoads", |_, _| Ok(Value::Number(host::ctx().map_or(0.0, |c| c.pending.load(std::sync::atomic::Ordering::Acquire) as f64))))
}

/// Starts the Hermes host one page's scripts run on; its thread is the page's thread.
pub(crate) fn start(webgl_page: bool) -> Result<Arc<Vm>, String> {
    let config = Config {
        name: "html-page".into(),
        init_heap_mb: 1,
        max_heap_mb: 512,
        modules: vec![Arc::new(module(webgl_page, false))],
        on_event: Arc::new(|_, e| match e {
            Event::Error { error, kind } => uncaught(format!("{kind}: {error}")),
            Event::Dead { reason } => host::fail(format!("the page's VM died: {reason}")),
            Event::GaveUp { reason } => host::fail(format!("the page's VM gave up: {reason}")),
            Event::Fresh { generation } if generation > 1 => host::fail("the page's VM restarted".into()),
            _ => {}
        }),
        ..Config::default()
    };
    let h = Host::start(config)?;
    Ok(Arc::new(Vm { handle: h.handle(), host: Mutex::new(Some(h)) }))
}

/// Runs `f` with `ctl` reachable for calls into JS.
pub(crate) fn with_control(ctl: &mut Control, f: Task) {
    struct Restore(*mut Control<'static>);
    impl Drop for Restore {
        fn drop(&mut self) {
            CTL.set(self.0);
        }
    }
    // SAFETY: the pointer is used only while `f` runs, inside this call, where `ctl` is alive; lifetimes are erased.
    let p = unsafe { std::mem::transmute::<*mut Control<'_>, *mut Control<'static>>(ctl as *mut Control<'_>) };
    let _restore = Restore(CTL.replace(p));
    LAYOUT_DIRTY.set(true);
    f();
}

/// Calls the page's dispatch function; false when there's no control to call it with or it threw.
fn call(args: Vec<Value>) -> bool {
    let Some(f) = ST.with_borrow(|s| s.dispatch) else { return false };
    let p = CTL.get();
    if p.is_null() {
        return false;
    }
    // SAFETY: set by `with_control` for the task running now, on this thread.
    let ctl = unsafe { &mut *p };
    match ctl.call(f, args) {
        Ok(()) => true,
        Err(e) => {
            uncaught(e.to_string());
            false
        }
    }
}

/// A script error: while the page loads it means the page can't be trusted to look right, so it falls back.
pub(crate) fn uncaught(msg: String) {
    if worker::report(&msg) { return; }
    if let Some(c) = host::ctx()
        && (c.booting || !c.painted)
    {
        host::fail(format!("script error: {}", msg.lines().next().unwrap_or_default()));
        return;
    }
    if std::env::var_os("STELLA_PAGE_LOG").is_some() {
        eprintln!("[page] {msg}");
    }
}

enum Src {
    Module { map: bool, source: Option<String>, unsupported: bool },
    Inline(String),
    Load(url::Url, Receiver<Result<Vec<u8>, String>>),
}

struct Script {
    id: NodeId,
    url: String,
    src: Src,
}

fn runnable(ty: Option<&str>) -> bool {
    match ty.map(|t| t.trim().to_ascii_lowercase()) {
        None => true,
        Some(t) => t.is_empty() || matches!(t.as_str(), "text/javascript" | "application/javascript" | "text/ecmascript" | "application/ecmascript" | "application/x-javascript" | "text/jscript"),
    }
}

fn script_of(d: &BaseDocument, id: NodeId) -> Option<(Script, bool)> {
    let n = d.get_node(id)?;
    let e = n.element_data()?;
    if &*e.name.local != "script" || e.name.ns != ns!(html) { return None; }
    let ty = e.attr(LocalName::from("type")).unwrap_or("").trim();
    let src = e.attr(LocalName::from("src"));
    let map = ty.eq_ignore_ascii_case("importmap");
    if map || ty.eq_ignore_ascii_case("module") {
        // A module's URL is its referrer (and import.meta.url), not the
        // diagnostic #script suffix we use to tell inline classic scripts apart.
        let url = match src {
            Some(raw) => d.base_url().join(raw).ok()?.to_string(),
            None => d.base_url().to_string(),
        };
        let unsupported = (map && src.is_some()) || e.attr(LocalName::from("integrity")).is_some();
        let src = Src::Module { map, source: src.is_none().then(|| n.text_content()), unsupported };
        return Some((Script { id, url, src }, !map));
    }
    if e.attr(LocalName::from("nomodule")).is_some() || !runnable(Some(ty)) { return None; }
    let deferred = e.attr(LocalName::from("defer")).is_some() || e.attr(LocalName::from("async")).is_some();
    Some(match src {
        Some(src) => {
            let url = d.base_url().join(src).ok()?;
            (Script { id, url: url.to_string(), src: Src::Load(url.clone(), load(url, crate::policy::Dest::Script)) }, deferred)
        }
        None => (Script { id, url: format!("{}#script{id}", d.url()), src: Src::Inline(n.text_content()) }, false),
    })
}

fn run_script(s: Script, dynamic: bool) {
    if host::ctx().is_none_or(|c| c.failed) { return; }
    let inline = matches!(&s.src, Src::Inline(_));
    let code = match s.src {
        Src::Module { map, source, unsupported } => {
            if unsupported { return host::fail("unsupported module script policy".into()); }
            let Some(loader) = ST.with_borrow(|s| s.modules) else { return };
            let notify = if dynamic || source.is_none() { num(s.id) } else { -1.0 };
            let p = CTL.get();
            if p.is_null() { return; }
            // SAFETY: as in `call`. A module runs with currentScript == null.
            let ctl = unsafe { &mut *p };
            if let Err(e) = ctl.call(loader, vec![map.into(), s.url.into(), source.into(), notify.into()]) {
                uncaught(e.to_string());
            }
            return;
        }
        Src::Inline(c) => Ok(c.into_bytes()),
        Src::Load(url, rx) => rx.recv_timeout(Duration::from_secs(20)).unwrap_or_else(|_| Err("timed out".into())).map_err(|e| format!("{url}: {e}")),
    };
    let booting = ST.with_borrow(|s| s.booting);
    // A local script that isn't there fails in a browser too and the page goes on without it; a remote one that
    // didn't arrive (offline, blocked) would have loaded in the WebView.
    let missing_local = s.url.starts_with("file:");
    let code = match code {
        Ok(c) => c,
        Err(e) if booting && !missing_local => return host::fail(format!("script didn't load: {e}")),
        Err(_) => {
            call(vec!["scriptdone".into(), Value::Number(num(s.id)), false.into()]);
            return;
        }
    };
    if host::ctx().is_none_or(|c| c.failed) {
        return;
    }
    call(vec!["script".into(), Value::Number(num(s.id))]);
    let p = CTL.get();
    if p.is_null() {
        return;
    }
    // SAFETY: as in `call`.
    let ctl = unsafe { &mut *p };
    let base = if inline { s.url.rsplit_once("#script").map_or(s.url.as_str(), |(url, _)| url) } else { &s.url };
    let transformed = modules::classic(&code, base);
    let r = ctl.load_unit(None, &s.url, transformed.as_deref().map_or(&code, str::as_bytes));
    call(vec!["script".into(), Value::Number(-1.0)]);
    if let Err(e) = r {
        uncaught(format!("{}: {e}", s.url));
    }
    if dynamic {
        call(vec!["scriptdone".into(), Value::Number(num(s.id)), true.into()]);
    }
}

/// Installs the DOM and queues the page's scripts in document order (deferred ones after), then DOMContentLoaded and
/// load; the first frame waits for all of it, so errors while loading can still fall back.
pub(crate) fn boot(webgl_page: bool, game: Option<host::Module>) -> Result<(), String> {
    let c = host::ctx().ok_or("no page")?;
    c.booting = true;
    ST.with_borrow_mut(|s| s.booting = true);
    let p = CTL.get();
    if p.is_null() {
        return Err("no VM control".into());
    }
    // SAFETY: as in `call`.
    let ctl = unsafe { &mut *p };
    if ctl.engine() == "hermes" {
        // SAFETY: Only our aligned, statically linked page.js, compiled by the VM's own pinned hermesc.
        unsafe { ctl.load_builtin("stella:page.js", PAGE_HBC) }
    } else {
        ctl.load_unit(None, "stella:page.js", include_bytes!("page.js")).map(|_| ())
    }
    .map_err(|e| format!("page shim: {e}"))?;
    if webgl_page {
        ctl.load_unit(None, "stella:webgl.js", webgl::INSTALL.as_bytes()).map_err(|e| format!("WebGL setup: {e}"))?;
        crate::webaudio::enable();
        const AUDIO: &str = concat!("(", include_str!("webaudio/audio.js"), ")(globalThis.__stellaNative.dom,globalThis);");
        ctl.load_unit(None, "stella:audio.js", AUDIO.as_bytes()).map_err(|e| format!("Audio setup: {e}"))?;
    }
    worker::install(ctl).map_err(|e| format!("worker setup: {e}"))?;
    if game.is_some() {
        ctl.load_unit(None, "stella:game.js", include_bytes!("game.js")).map_err(|e| format!("game setup: {e}"))?;
        ctl.load_unit(None, "stella:game-input.js", include_bytes!("game_input.js")).map_err(|e| format!("game input: {e}"))?;
    }
    // The last shim captures the loader and removes the native table before user scripts run.
    modules::install(ctl)?;
    let c = host::ctx().ok_or("no page")?;
    let runner = c.runner.clone();
    if let Some(game) = game {
        if c.policy.is_offline() {
            // Assets go to the VM as arguments, never as compiler literals, and raw ones only by name and size.
            let mut assets = Vec::new();
            for asset in game.assets.iter().flat_map(|a| a.list()) {
                assets.push(match asset {
                    crate::assets::Listed::Url(url) => Value::from(url),
                    crate::assets::Listed::Raw { mime, size } => Value::Array(vec![mime.into(), Value::Number(size as f64)]),
                });
            }
            let saved = match game.save {
                Some(path) => {
                    let saved = crate::saves::read(&path).unwrap_or_default();
                    SAVES.with_borrow_mut(|s| *s = Some(crate::saves::Saves::open(path)));
                    Value::String(saved)
                }
                None => Value::Undefined,
            };
            let factory = format!("(function(assets,saved){{var pinned=globalThis.__stellaPinnedGame;delete globalThis.__stellaPinnedGame;var module={{exports:{{}}}}; (function(module,exports){{\n{}\n}}).call(module.exports,module,module.exports);module.exports.play(Object.assign({{canvas:globalThis.canvas,hud:globalThis.hud}},pinned(assets,saved)));}})", game.source);
            let play = ctl.load_unit(None, "stella:game-module.js", factory.as_bytes())
                .map_err(|e| format!("game: {e}"))?.ok_or("missing game entry")?;
            ctl.call(play, vec![Value::Array(assets), saved]).map_err(|e| format!("game: {e}"))?;
        } else {
            // Synced games already contain their View bridge and module invocation.
            ctl.load_unit(None, "stella:game-module.js", game.source.as_bytes()).map_err(|e| format!("game: {e}"))?;
        }
        return ready(runner);
    }
    let d = &c.page.doc;
    let mut now = Vec::new();
    let mut later = Vec::new();
    let mut found = Vec::new();
    d.visit(|id, _| found.push(id));
    for id in found {
        // The WebView enforces additional document CSPs and base URL rules.
        // Decide from parsed attributes (including entity escapes), before any script runs.
        if c.policy.is_offline() && let Some(el) = d.get_node(id).and_then(Node::element_data)
            && (&*el.name.local == "base" || (&*el.name.local == "meta"
                && el.attr(LocalName::from("http-equiv")).is_some())) {
            return Err("unsupported offline document policy".into());
        }
        if let Some((s, deferred)) = script_of(d, id) {
            if deferred { later.push(s) } else { now.push(s) }
        }
    }
    for s in now.into_iter().chain(later) {
        runner.post(Box::new(move || run_script(s, false)));
    }
    ready(runner)
}

fn ready(runner: host::Runner) -> Result<(), String> {
    runner.post(Box::new(|| {
        call(vec!["ready".into()]);
    }));
    let r2 = runner.clone();
    runner.post(Box::new(move || {
        let Some(c) = host::ctx() else { return };
        if c.failed {
            return;
        }
        // `load` waits for what the document is still loading (images, fonts), briefly: the first frame waits for it.
        if c.pending.load(std::sync::atomic::Ordering::Acquire) == 0 || c.opened.elapsed() > Duration::from_millis(1500) {
            fire_load();
            finish_boot();
        } else {
            wait_load(r2);
        }
    }));
    Ok(())
}

fn wait_load(runner: host::Runner) {
    let r2 = runner.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(8));
        runner.post(Box::new(move || {
            let Some(c) = host::ctx() else { return };
            if c.failed {
                return;
            }
            if c.pending.load(std::sync::atomic::Ordering::Acquire) == 0 || c.opened.elapsed() > Duration::from_millis(1500) {
                c.page.resolve();
                report_images();
                fire_load();
                finish_boot();
            } else {
                wait_load(r2);
            }
        }));
    });
}

fn fire_load() {
    ST.with_borrow_mut(|s| s.loaded = true);
    call(vec!["load".into()]);
}

fn finish_boot() {
    let runner = host::ctx().map(|c| c.runner.clone());
    // Microtasks and zero-delay timers the load handlers queued run before the first frame.
    if let Some(r) = runner {
        r.post(Box::new(|| {
            ST.with_borrow_mut(|s| s.booting = false);
            if let Some(c) = host::ctx() {
                c.booting = false;
                c.dirty = true;
            }
            host::pump();
        }));
    }
}

/// Runs a script element inserted by a script, after the current task (as browsers run them, async).
pub(crate) fn run_inserted(id: NodeId) {
    let Ok(d) = doc() else { return };
    let Some((s, _)) = script_of(d, id) else { return };
    if let Some(c) = host::ctx() {
        c.runner.post(Box::new(move || run_script(s, true)));
    }
}

struct Handler;

/// A page which may cancel the gesture must hear it before the default scroll.
/// Scroll listeners themselves do not block: they observe the resulting offset.
pub(crate) fn scroll_listeners() -> (bool, bool, bool) {
    ST.with_borrow(|s| {
        let has = |name: &str| s.listened.get(name).is_some_and(|n| *n > 0);
        (has("wheel"), has("touchstart") || has("touchmove"), s.intersections)
    })
}

fn wants(name: &str) -> bool {
    let high = matches!(
        name,
        "pointermove" | "mousemove" | "pointerover" | "pointerout" | "mouseover" | "mouseout" | "pointerenter" | "pointerleave" | "mouseenter" | "mouseleave" | "wheel" | "scroll" | "touchmove" | "gotpointercapture" | "lostpointercapture" | "resize"
    );
    !high || ST.with_borrow(|s| s.listened.get(name).is_some_and(|n| *n > 0) || (name == "scroll" && s.intersections))
}

fn event_args(name: &str, chain: Vec<NodeId>, ev: &DomEvent) -> Vec<Value> {
    let mut nums = vec![0.0f64; 14];
    let mut text = String::new();
    let mut code = String::new();
    match &ev.data {
        DomEventData::PointerMove(p)
        | DomEventData::PointerDown(p)
        | DomEventData::PointerUp(p)
        | DomEventData::PointerCancel(p)
        | DomEventData::PointerEnter(p)
        | DomEventData::PointerLeave(p)
        | DomEventData::PointerOver(p)
        | DomEventData::PointerOut(p)
        | DomEventData::GotPointerCapture(p)
        | DomEventData::LostPointerCapture(p)
        | DomEventData::MouseMove(p)
        | DomEventData::MouseDown(p)
        | DomEventData::MouseUp(p)
        | DomEventData::MouseEnter(p)
        | DomEventData::MouseLeave(p)
        | DomEventData::MouseOver(p)
        | DomEventData::MouseOut(p)
        | DomEventData::TouchStart(p)
        | DomEventData::TouchMove(p)
        | DomEventData::TouchEnd(p)
        | DomEventData::TouchCancel(p)
        | DomEventData::Click(p)
        | DomEventData::ContextMenu(p)
        | DomEventData::DoubleClick(p) => {
            let c = &p.coords;
            nums[..9].copy_from_slice(&[c.client_x as f64, c.client_y as f64, c.page_x as f64, c.page_y as f64, p.element.x as f64, p.element.y as f64, button(p.button), p.buttons.bits() as f64, mods(p.mods)]);
            nums[11] = if matches!(ev.data, DomEventData::DoubleClick(_)) { 2.0 } else { 1.0 };
        }
        DomEventData::Wheel(w) => {
            let c = &w.coords;
            nums[..6].copy_from_slice(&[c.client_x as f64, c.client_y as f64, c.page_x as f64, c.page_y as f64, w.element.x as f64, w.element.y as f64]);
            nums[8] = mods(w.mods);
            let (dx, dy) = match w.delta {
                BlitzWheelDelta::Pixels(x, y) => (x, y),
                BlitzWheelDelta::Lines(x, y) => (x * 40.0, y * 40.0),
            };
            nums[9] = -dx;
            nums[10] = -dy;
        }
        DomEventData::KeyDown(k) | DomEventData::KeyUp(k) | DomEventData::KeyPress(k) => {
            text = k.key.to_string();
            code = k.code.to_string();
            nums[8] = mods(k.modifiers);
            nums[11] = if k.is_auto_repeating { 1.0 } else { 0.0 };
        }
        DomEventData::Input(i) => text = i.value.clone(),
        DomEventData::Scroll(s) => {
            nums[12] = s.scroll_top;
            nums[13] = s.scroll_left;
        }
        _ => {}
    }
    vec![
        "event".into(),
        Value::String(name.to_owned()),
        ids(chain),
        Value::F64Array(nums),
        Value::String(text),
        Value::String(code),
        Value::Number(((ev.bubbles as u8) | (ev.cancelable as u8) << 1 | (ev.is_trusted() as u8) << 2) as f64),
    ]
}

impl EventHandler for Handler {
    fn handle_event(&mut self, chain: &[NodeId], event: &mut DomEvent, doc: &mut dyn Document, state: &mut EventState) {
        let name = event.name();
        if !wants(name) {
            return;
        }
        let base: *mut BaseDocument = &mut *doc.inner_mut();
        // SAFETY: the driver lent `doc` for this call; the pointer lives in EVDOC only until the JS call returns.
        let full = if event.bubbles { chain.to_vec() } else { unsafe { &*base }.node_chain(event.target) };
        let prev = EVDOC.replace(base);
        ST.with_borrow_mut(|s| s.result = 0);
        LAYOUT_DIRTY.set(true);
        call(event_args(name, full, event));
        EVDOC.set(prev);
        let r = ST.with_borrow(|s| s.result);
        if r & 1 != 0 {
            state.prevent_default();
        }
        if r & 2 != 0 {
            state.stop_propagation();
        }
        if r & 4 != 0 {
            state.request_redraw();
        }
    }
}

pub(crate) fn dispatch_ui(ev: UiEvent) {
    let Some(c) = host::ctx() else { return };
    c.page.ui_event(ev, Handler);
}

/// Hands the document's queued events (scrolls, resizes it raised while resolving) to page scripts.
pub(crate) fn after_resolve() {
    let Some(c) = host::ctx() else { return };
    if c.page.doc.has_pending_events() {
        c.page.flush_events(Handler);
    }
    // In a task of its own: a load handler may start the next image, which needs a frame after this one.
    if c.page.doc.image_results() > 0 && !IMAGES_POSTED.replace(true) {
        c.runner.post(Box::new(report_images));
    }
}

/// Tells scripts which of the images they asked for loaded and which can't be shown.
fn report_images() {
    IMAGES_POSTED.set(false);
    let Some(c) = host::ctx() else { return };
    // Taken one at a time: a handler that gives a later image a new source takes back what that one had to say.
    for _ in 0..c.page.doc.image_results() {
        let Some(c) = host::ctx() else { return };
        if c.failed {
            return;
        }
        let Some((id, loaded)) = c.page.doc.take_image_result() else { return };
        call(vec!["image".into(), Value::Number(num(id)), loaded.into()]);
    }
}

/// Animation frame callbacks, then intersection and resize observers, before the frame is resolved.
pub(crate) fn before_frame() {
    worker::frame();
    let (frames, observing, booting) = ST.with_borrow(|s| (s.frames, s.observing, s.booting));
    if (frames || observing) && !booting {
        call(vec!["frame".into()]);
    }
    if has_webgl() {
        webgl::submit();
        host::next_gpu_frame();
    }
    // Canvas drawing (from the frame callbacks just run, or earlier tasks) lands in this frame.
    if CANVAS_DIRTY.replace(false) {
        call(vec!["canvas".into()]);
    }
    webgl::present();
}

/// A message from the embedder (JSON text) for `__stellaBridge.receive`. Errors receive throws take the uncaught path,
/// which falls back only while the page loads (before its first frame).
pub(crate) fn message(json: String) {
    call(vec!["message".into(), Value::String(json)]);
}

pub(crate) fn visibility(shown: bool) {
    call(vec!["visibility".into(), Value::Bool(shown)]);
}

pub(crate) fn resized() {
    call(vec!["resize".into()]);
}

pub(crate) fn wants_frames() -> bool {
    ST.with_borrow(|s| s.frames)
}