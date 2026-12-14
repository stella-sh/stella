//! A Rune View owns a real PsychoScript VM, not a renderer-side tree of trusted Stella nodes.
//! No bytecode, directories, URLs, engine IDs or window handles cross into it. Commands and
//! events are scoped to a mounted leaf *and* the host's attachment, never an author-supplied key.

#[path = "rune_page/nodes.rs"]
mod nodes;
#[path = "rune_page/sandbox.rs"]
mod sandbox;
#[path = "rune_page/vector.rs"]
mod vector;

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::time::{Duration, Instant};

use rune::{El, Tx, col};
use rune_psychoscript::{Data, LogLevel, Script, ScriptOptions, Sources};
use serde_json::{Value, json};

use crate::engine::{self, Engine, element_event};
use crate::props::{Kind, Props};
use crate::tree::Node;
use crate::windows::{self, Win};

pub use nodes::{Fields, field_event, is_field};

thread_local! {
    static PAGES: RefCell<HashMap<u32, Page>> = RefCell::new(HashMap::new());
    static NEXT: Cell<u64> = const { Cell::new(0) };
}

const MAX_MESSAGE: usize = 1 << 20;

fn valid_json(s: &str, limit: usize) -> bool {
    s.len() <= limit && serde_json::from_str::<Value>(s).is_ok()
}

struct Bridge {
    n: u32,
    window: u32,
    session: String,
    namespace: String,
    still: bool,
    alive: Cell<bool>,
    active: Cell<bool>,
    visible: Cell<bool>,
    drawn: Cell<bool>,
    intersecting: Cell<bool>,
    ready: Cell<bool>,
    activated: Cell<bool>,
    failed: Cell<bool>,
    pending: RefCell<Vec<String>>,
    allowance: Cell<(Instant, usize, usize)>,
    render: RefCell<sandbox::Budget>,
    fields: Fields,
}

impl Bridge {
    fn current(&self) -> bool {
        self.alive.get()
            && engine::read(|eng| {
                eng.tree.get(self.n).is_some_and(|node| {
                    node.kind == Kind::RunePage
                        && node.props.rune_session.as_deref() == Some(self.session.as_str())
                        && node.props.rune_version == Some(1)
                        && node.props.still == self.still
                        && !eng.tree.closing.contains_key(&self.n)
                        && eng.tree.window_of(self.n) == Some(self.window)
                })
            })
    }

    fn shown(&self) -> bool {
        !self.still
            && !self.failed.get()
            && self.active.get()
            && self.visible.get()
            && self.drawn.get()
            && self.intersecting.get()
            && self.current()
    }

    fn error(&self, error: &str) {
        if !self.alive.get() || self.failed.replace(true) {
            return;
        }
        let message = &error[..error.floor_char_boundary(4096)];
        element_event(
            self.n,
            "runeError",
            json!({"session":self.session,"message":message}),
            None,
        );
    }

    fn post(&self, message: &str) -> Result<(), &'static str> {
        if self.still || !self.alive.get() || self.failed.get() {
            return Ok(());
        }
        let (mut start, mut count, mut bytes) = self.allowance.get();
        if start.elapsed() >= Duration::from_secs(1) {
            (start, count, bytes) = (Instant::now(), 0, 0);
        }
        if count >= 128 || bytes + message.len() > 4 << 20 {
            return Err("Too many Rune messages");
        }
        self.allowance
            .set((start, count + 1, bytes + message.len()));
        if !valid_json(message, MAX_MESSAGE) {
            return Err("Expected a JSON message of at most 1 MiB");
        }
        if !self.activated.get() {
            // A module may request data from its top-level code. Do not release these
            // requests until the first frame actually shows in a visible window.
            let mut pending = self.pending.borrow_mut();
            if pending.len() >= 128
                || pending.iter().map(String::len).sum::<usize>() + message.len() > 4 << 20
            {
                return Err("Rune startup queue full");
            }
            pending.push(message.to_owned());
        } else if self.shown() {
            self.emit(message);
        }
        Ok(())
    }

    fn emit(&self, message: &str) {
        element_event(
            self.n,
            "runePost",
            json!({"session":self.session,"message":message}),
            None,
        );
    }

    fn options(self: &Rc<Self>, initial: String) -> ScriptOptions {
        let host_bridge = self.clone();
        let events = self.clone();
        let errors = self.clone();
        let options = ScriptOptions::new()
            .strict_props(true)
            .memory_limit(64 << 20)
            .time_limit(Duration::from_millis(75))
            .shadows(Rc::new(nodes::shadows))
            .setup(move |host| sandbox::bind(host, &host_bridge, &initial))
            .around(move |state, tx, run| {
                let Some(tx) = tx else { return };
                if !events.shown()
                    || !tx.window_visible()
                    || !state
                        .downcast_ref::<Win>()
                        .is_some_and(|s| s.node == events.window)
                {
                    return;
                }
                // The VM cannot mint a transaction, nor does a hover, timer, message or
                // programmatic invocation of a JS handler have a press point.
                if tx.press_point().is_some() || tx.by_keys() {
                    element_event(
                        events.n,
                        "runePress",
                        json!({"session":events.session}),
                        Some(tx),
                    );
                }
                run(Some(tx));
                engine::try_touch(events.n);
            })
            .on_log(move |level, line| {
                if level == LogLevel::Error {
                    errors.error(line);
                }
            });
        sandbox::rows(nodes::install(options, self), self)
    }
}

struct Page {
    bridge: Rc<Bridge>,
    script: Option<Script>,
    start: Instant,
    props_revision: u64,
}

impl Drop for Page {
    fn drop(&mut self) {
        // A task.signal abort handler can still run while Script is dropping.
        self.bridge.alive.set(false);
        self.bridge.fields.prune();
    }
}

impl Page {
    fn mount(eng: &Engine, s: &Win, n: u32, node: &Node, p: &Props) -> Self {
        let window = s.node;
        let namespace = NEXT.with(|next| {
            next.set(next.get() + 1);
            format!("stella-rune-{}", next.get())
        });
        let bridge = Rc::new(Bridge {
            n,
            window,
            session: p.rune_session.as_deref().unwrap_or_default().to_owned(),
            namespace,
            still: p.still,
            alive: Cell::new(true),
            active: Cell::new(false),
            visible: Cell::new(false),
            drawn: Cell::new(false),
            intersecting: Cell::new(false),
            ready: Cell::new(false),
            activated: Cell::new(false),
            failed: Cell::new(false),
            pending: RefCell::default(),
            allowance: Cell::new((Instant::now(), 0, 0)),
            render: RefCell::default(),
            fields: s.rune_fields.clone(),
        });
        let mut page = Self {
            bridge,
            script: None,
            start: Instant::now(),
            props_revision: node.ver,
        };
        let b = &page.bridge;
        let source = p.rune_source.as_deref().unwrap_or_default();
        let initial = p.rune_initial.as_deref().unwrap_or_default();
        if p.rune_version != Some(1)
            || b.session.is_empty()
            || b.session.len() > 256
            || !node.children.is_empty()
            || source.is_empty()
            || source.len() > 512 << 10
            || !valid_json(initial, 2 << 20)
        {
            b.error("Invalid runepage v1 payload");
            return page;
        }
        // Only give the module the portable view flags. Native memo builders and
        // virtual-list controls must not bypass the checked construction budget.
        const ENTRY: &str = r#"
            const array = Array.isArray;
            const col = require("@rune/ui").col;
            const guest = require("./view.tsx");
            module.exports = { render(view) {
                const root = guest.render({ dark: view.dark, reducedMotion: view.reducedMotion, Handler: view.Handler });
                return array(root) ? col(root) : root;
            } };
        "#;
        let sources = Sources::single(ENTRY).with("view.tsx", source);
        let script = Script::with_options(&b.namespace, sources, b.options(initial.to_owned()));
        if let Some(waker) = eng.windows.get(&window).and_then(|w| w.waker.clone()) {
            script.set_waker(waker);
        }
        page.script = Some(script);
        page
    }

    fn view(&self, p: &Props) -> El {
        let b = &self.bridge;
        let Some(script) = self.script.as_ref() else {
            return rune::el();
        };
        // Retained tabs can remain drawn behind a sheet. The screen owner, not just
        // the geometry, decides whether the guest may run or receive touches.
        b.active.set(p.rune_active.unwrap_or(true));
        let dark = p.dark.or_else(windows::system_dark).unwrap_or(false);
        script.set_reduced_motion(windows::reduced_motion());
        b.render.borrow_mut().begin();
        let content = script.render_uncached::<Win>("render", dark);
        b.render.borrow_mut().finish();
        b.fields.prune();
        if !b.failed.get() && !b.ready.replace(true) {
            element_event(b.n, "runeReady", json!({"session":b.session}), None);
        }
        let screen = b.clone();
        let draw = b.clone();
        // Isolate guest layout, transforms, hit-testing, and focus from the surrounding UI.
        let body = col()
            .w_full()
            .h_full()
            .clip_rounded(0.0)
            .key(b.namespace.clone())
            .child(content)
            .on_intersection(
                rune::IntersectionSpec::new(),
                move |_s: &mut Win, e: rune::IntersectionEntry, tx: &mut Tx| {
                    screen.intersecting.set(e.is_intersecting);
                    if e.is_intersecting {
                        tx.wake_after(Duration::ZERO);
                    }
                    tx.live_only();
                },
            )
            .on_drawn_shows(move |_s: &mut Win, on: bool, tx: &mut Tx| {
                draw.drawn.set(on);
                if on {
                    tx.wake_after(Duration::ZERO);
                }
                tx.live_only();
            });
        col().child(if b.still || !b.active.get() {
            body.inert()
        } else {
            body
        })
    }
}

pub fn build(s: &Win, eng: &Engine, id: u32, node: &Node, p: &Props) -> El {
    PAGES.with_borrow_mut(|pages| {
        let fresh = pages.get(&id).is_none_or(|page| {
            page.bridge.window != s.node
                || page.bridge.session != p.rune_session.as_deref().unwrap_or_default()
                || page.bridge.still != p.still
                || (page.props_revision != node.ver
                    && (p.rune_version != Some(1)
                        || page.script.as_ref().is_none_or(|script| {
                            script.sources().get("view.tsx") != p.rune_source.as_deref()
                        })))
        });
        if fresh {
            pages.remove(&id);
            pages.insert(id, Page::mount(eng, s, id, node, p));
        }
        let page = pages.get_mut(&id).expect("mounted Rune page");
        page.props_revision = node.ver;
        page.view(p)
    })
}

pub fn forget(n: u32) {
    let page = PAGES.with_borrow_mut(|pages| pages.remove(&n));
    drop(page);
}

pub fn post(window: u32, n: u32, session: &str, message: &str) -> Result<Value, String> {
    if !valid_json(message, 16 << 20) {
        return Err("Invalid Rune message".into());
    }
    PAGES.with_borrow(|pages| {
        let page = pages.get(&n).ok_or("Rune page is not mounted")?;
        let b = &page.bridge;
        if window != b.window
            || b.session != session
            || !b.current()
            || b.failed.get()
            || !b.ready.get()
        {
            return Err("Stale Rune page".into());
        }
        let script = page.script.as_ref().ok_or("Rune script is not running")?;
        if !script.fire("message", [Data::String(message.to_owned())]) {
            return Err("Rune message could not be delivered".into());
        }
        engine::try_touch(n);
        Ok(Value::Null)
    })
}

pub fn poll(s: &mut Win, tx: &mut Tx) -> bool {
    let visible = tx.window_visible();
    s.rune_fields.reveal(tx);
    PAGES.with_borrow(|pages| {
        let mut changed = false;
        for page in pages.values() {
            let b = &page.bridge;
            if b.window != s.node {
                continue;
            }
            b.visible.set(visible);
            if !b.shown() {
                continue;
            }
            let Some(script) = &page.script else { continue };
            b.activated.set(true);
            for message in b.pending.take() {
                b.emit(&message);
            }
            let now = page.start.elapsed().as_secs_f64();
            if script.poll(now, tx) {
                engine::try_touch(b.n);
                changed = true;
            }
            // Re-arm even for a VM that scheduled its first timer before set_waker,
            // or one whose last deadline fired while the window was hidden.
            if let Some(due) = script.next_deadline()
                && let Ok(wait) = Duration::try_from_secs_f64((due - now).max(0.0))
            {
                tx.wake_after(wait);
            }
        }
        changed
    })
}
