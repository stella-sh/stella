//! One uncached Hermes host per dedicated worker. No PageHost, owner document, file loader,
//! custom schemes, audio, clipboard or bridge on the worker thread. Its empty, private Blitz
//! document is just backing storage for the shared canvas bindings.
use super::{Aligned, PAGE_HBC, call, err, with_control};
use crate::host::{self, NOTICED, waiting};
use blitz_dom::BaseDocument;
use std::cell::{Cell, RefCell, UnsafeCell};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;
use stella_jsvm::{Args, Config, Control, Engine, Event, Host, HostHandle, JsError, Module, Value, outside_generation};

static WORKER_HBC: &[u8] = &Aligned(*include_bytes!(concat!(env!("OUT_DIR"), "/worker.hbc"))).0;
const MAX_WORKERS: usize = 4;
pub(super) const MAX_SCRIPT: usize = 8 << 20;
const MAX_PACKET: usize = 32 << 20;
const MAX_QUEUE: usize = 64 << 20;
const MAX_MESSAGES: usize = 128;

pub(super) fn install(ctl: &mut Control) -> Result<(), JsError> {
    if ctl.engine() == "hermes" {
        // SAFETY: aligned static bytecode from this build's pinned Hermes compiler.
        unsafe { ctl.load_builtin("stella:worker.js", WORKER_HBC) }
    } else {
        ctl.load_unit(None, "stella:worker.js", include_bytes!("../worker.js")).map(|_| ())
    }
}

#[derive(Default)]
struct Group {
    next: u32,
    held: bool,
    children: HashMap<u32, Worker>,
    // Count even hosts still shutting down, and charge both directions against one budget.
    live: Arc<AtomicUsize>,
    queue: Arc<Mutex<(usize, usize)>>,
}

struct Worker {
    host: Option<Host>,
    handle: HostHandle,
    link: Arc<Link>,
    live: Arc<AtomicUsize>,
}

// No native references to a JS value ever cross a VM boundary.
type DeliveryTask = Box<dyn FnOnce(&mut Control) + Send>;
struct Link {
    id: u32,
    owner: HostHandle,
    queue: Arc<Mutex<(usize, usize)>>,
    // Keep the original packet charges until the module graph has evaluated.
    // Blocking the worker thread would deadlock top-level await and timers.
    starting: Mutex<Option<Vec<DeliveryTask>>>,
    closed: Arc<AtomicBool>,
    held: Mutex<bool>,
    resume: Condvar,
    frame: AtomicBool,
    interrupt: OnceLock<Arc<dyn Fn() + Send + Sync>>,
}

thread_local! {
    static GROUP: RefCell<Group> = RefCell::new(Group::default());
    static PARENT: OnceLock<Arc<Link>> = const { OnceLock::new() };
    static DOCUMENT: OnceLock<UnsafeCell<BaseDocument>> = const { OnceLock::new() };
    static IN_FRAME: Cell<bool> = const { Cell::new(false) };
    /// How long this worker waited for its graphics process since its last picture.
    static WAITED: Cell<Duration> = const { Cell::new(Duration::ZERO) };
}

impl Link {
    fn open(&self) -> bool {
        !self.closed.load(Ordering::Acquire)
    }

    // The worker's queue, unlike the owner's, may block here. No message is lost or
    // reordered while hidden, and termination always unblocks a sleeping worker.
    fn wait_visible(&self) -> bool {
        let mut held = self.held.lock().unwrap_or_else(|e| e.into_inner());
        while *held && self.open() {
            held = self.resume.wait(held).unwrap_or_else(|e| e.into_inner());
        }
        self.open()
    }

    fn hold(&self, held: bool) {
        *self.held.lock().unwrap_or_else(|e| e.into_inner()) = held;
        if !held {
            self.resume.notify_one();
        }
    }

    fn close(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            let id = self.id;
            self.owner.run(move |ctl| {
                with_control(
                    ctl,
                    Box::new(move || {
                        if remove(id) {
                            dispatch(id, "close", "".into(), vec![]);
                        }
                    }),
                )
            });
        }
    }

    fn error(&self, message: &str) {
        if self.open() {
            let text: String = message.chars().take(4096).collect();
            let _ = self.send(&self.owner, true, "error", text, &[]);
        }
    }

    fn send(&self, to: &HostHandle, to_owner: bool, kind: &'static str, text: String, buffers: &[&[u8]]) -> Result<bool, JsError> {
        if !self.open() {
            return Ok(false);
        }
        let size = buffers.iter().fold(text.len(), |n, b| n.saturating_add(b.len()));
        if text.len() > 4 << 20 || size > MAX_PACKET {
            return Err(JsError::named("DataCloneError", "Worker message too large"));
        }
        let mut queue = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        if queue.0 >= MAX_MESSAGES || queue.1 + size > MAX_QUEUE {
            return Err(JsError::named("QuotaExceededError", "Worker message queue full"));
        }
        queue.0 += 1;
        queue.1 += size;
        drop(queue);
        let charge = Charge(self.queue.clone(), size);
        let id = self.id;
        let bytes = buffers.iter().map(|b| Value::U8Array(b.to_vec())).collect();
        let deliver = move |ctl: &mut Control| {
            let ready = if to_owner {
                GROUP.with_borrow(|g| g.children.contains_key(&id))
            } else {
                PARENT.with(|p| p.get().is_some_and(|link| link.wait_visible()))
            };
            drop(charge);
            if ready {
                with_control(ctl, Box::new(move || dispatch(if to_owner { id } else { 0 }, kind, text, bytes)));
            }
        };
        if !to_owner && let Some(inbox) = self.starting.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            inbox.push(Box::new(deliver));
            return Ok(true);
        }
        Ok(to.run(deliver))
    }

    fn ready(&self, worker: &HostHandle) {
        // Hold the lock through submission so a concurrent post cannot overtake
        // this batch. The existing queue enforces the normal visibility gate.
        let mut starting = self.starting.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(inbox) = starting.take() {
            for deliver in inbox {
                worker.run(deliver);
            }
        }
    }
}

struct Charge(Arc<Mutex<(usize, usize)>>, usize);
impl Drop for Charge {
    fn drop(&mut self) {
        let mut q = self.0.lock().unwrap_or_else(|e| e.into_inner());
        q.0 -= 1;
        q.1 -= self.1;
    }
}

fn dispatch(id: u32, kind: &str, text: String, bytes: Vec<Value>) {
    call(vec!["worker".into(), id.into(), kind.into(), text.into(), Value::Array(bytes)]);
}

/// Deliver a worker's leased GPU image to its own page. The native lease stays
/// outside JS, scoped to one synchronous dispatch. Neither side waits for the
/// other; the producer's finite frame pool bounds the number of pending images.
#[cfg(feature = "desktop")]
pub(super) fn present_gl(token: u32, image: crate::GpuImage) -> Result<(), String> {
    struct Delivery;
    impl Drop for Delivery {
        fn drop(&mut self) {
            super::webgl::set_delivery(None);
        }
    }

    PARENT.with(|p| {
        let link = p.get().filter(|link| link.open()).ok_or("worker is closed")?;
        let id = link.id;
        let waited = WAITED.replace(Duration::ZERO) >= NOTICED;
        let queued = outside_generation(|| {
            link.owner.run(move |ctl| {
                if !GROUP.with_borrow(|g| g.children.contains_key(&id)) {
                    return;
                }
                if waited {
                    waiting(id, false);
                }
                with_control(
                    ctl,
                    Box::new(move || {
                        let meta = serde_json::json!({"token": token, "width": image.frame.width(), "height": image.frame.height()});
                        super::webgl::set_delivery(Some(image));
                        let _delivery = Delivery;
                        dispatch(id, "gpu", meta.to_string(), vec![]);
                    }),
                );
            })
        });
        if queued { Ok(()) } else { Err("worker owner is closed".into()) }
    })
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.link.closed.store(true, Ordering::Release);
        self.handle.hold_timers(true);
        self.link.hold(false);
        if let Some(interrupt) = self.link.interrupt.get() {
            interrupt();
        }
        let Some(host) = self.host.take() else { return };
        let live = self.live.clone();
        // A stop must not join on the UI/page thread. The last task could be compiling
        // source or blocked on a GL readback, not executing interruptible JS.
        let _ = std::thread::Builder::new().name("html-worker-stop".into()).spawn(move || {
            host.stop();
            live.fetch_sub(1, Ordering::Release);
        });
    }
}

fn remove(id: u32) -> bool {
    waiting(id, false);
    GROUP.with_borrow_mut(|g| g.children.remove(&id)).is_some()
}

pub(crate) fn stop_all() {
    GROUP.with_borrow_mut(|g| g.children.clear());
}

pub(crate) fn hold(held: bool) {
    GROUP.with_borrow_mut(|g| {
        g.held = held;
        for worker in g.children.values() {
            worker.handle.hold_timers(held);
            worker.link.hold(held);
            if !held && worker.link.frame.load(Ordering::Acquire) {
                worker.link.owner.run(|_| host::worker_frame());
            }
        }
    });
}

pub(crate) fn report(message: &str) -> bool {
    PARENT.with(|p| {
        if let Some(link) = p.get() {
            outside_generation(|| link.error(message));
            true
        } else {
            false
        }
    })
}

thread_local! { static RETRY: Cell<bool> = const { Cell::new(false) }; }
/// Asks for one more frame after this one: a picture is waiting for a free drawing buffer.
#[cfg(feature = "desktop")]
pub(super) fn invalidate_next() {
    RETRY.set(true);
}

pub(crate) fn invalidate() {
    if IN_FRAME.get() {
        return;
    }
    PARENT.with(|p| {
        if let Some(link) = p.get()
            && link.open()
            && !link.frame.swap(true, Ordering::AcqRel)
        {
            link.owner.run(|_| host::worker_frame());
        }
    });
}

/// Workers borrow the owner's display clock. One tick in flight per worker, no ticker
/// threads, no polling, and no raster of its private document.
pub(super) fn frame() {
    GROUP.with_borrow(|g| {
        if g.held {
            return;
        }
        for worker in g.children.values() {
            if !worker.link.frame.swap(false, Ordering::AcqRel) {
                continue;
            }
            worker.handle.run(|ctl| {
                if !PARENT.with(|p| p.get().is_some_and(|link| link.wait_visible())) {
                    return;
                }
                with_control(
                    ctl,
                    Box::new(|| {
                        IN_FRAME.set(true);
                        if super::wants_frames() {
                            call(vec!["frame".into()]);
                        }
                        dispatch(0, "present", String::new(), vec![]);
                        if super::CANVAS_DIRTY.replace(false) {
                            call(vec!["canvas".into()]);
                        }
                        IN_FRAME.set(false);
                        if RETRY.replace(false) || super::wants_frames() {
                            invalidate();
                        }
                    }),
                );
            });
        }
    });
}

fn boot(ctl: &mut Control, link: &Link, source: Option<&[u8]>, webgl: bool, owner: bool) -> Result<(), JsError> {
    super::webgl::set_owner(owner);
    let (id, page) = (link.id, link.owner.clone());
    stella_webgl::for_page(link.closed.clone(), move |more| {
        let waited = WAITED.get();
        WAITED.set(waited + more);
        if waited < NOTICED && waited + more >= NOTICED {
            outside_generation(|| page.run(move |_| {
                if GROUP.with_borrow(|g| g.children.contains_key(&id)) {
                    waiting(id, true);
                }
            }));
        }
    });
    // No page host is installed. Even a call to a private DOM binding therefore has
    // no owner or grants. The empty document itself has no network/shell providers.
    let config = blitz_dom::DocumentConfig {
        #[cfg(target_os = "macos")]
        font_ctx: crate::fonts::page_fonts(),
        ..Default::default()
    };
    let doc = blitz_html::HtmlDocument::from_html("<!doctype html>", config).into_inner();
    // The document lives in this thread's TLS until after its VM stops. As during
    // DOM events, doc() never lends its pointer across a call that could re-enter JS.
    DOCUMENT.with(|slot| {
        slot.set(UnsafeCell::new(doc)).map_err(|_| err("worker already initialized"))?;
        super::EVDOC.set(slot.get().unwrap().get());
        Ok::<_, JsError>(())
    })?;
    // SAFETY: same trusted linked bytecode as page boot; untrusted source goes
    // through load_unit (never a bytecode loader) below.
    unsafe { ctl.load_builtin("stella:page.js", PAGE_HBC)? };
    if webgl {
        ctl.load_unit(None, "stella:webgl.js", super::webgl::INSTALL.as_bytes())?;
    }
    install(ctl)?;
    // Last trusted bootstrap: captures the worker-private loader and removes
    // __stellaNative before either kind of user code can run.
    let loader = super::modules::install(ctl).map_err(err)?;
    let interrupt = ctl.enable_interrupts().ok_or_else(|| err("worker cannot be interrupted"))?;
    let _ = link.interrupt.set(interrupt);
    if link.wait_visible() {
        if let Some(code) = source {
            // The classic dynamic-import hook already holds this worker's URL.
            let transformed = super::modules::classic(code, "");
            ctl.load_unit(None, "worker.js", transformed.as_deref().map_or(code, str::as_bytes))?;
        } else {
            ctl.call(loader, vec![])?;
        }
    }
    Ok(())
}

fn open(owner: &HostHandle, url: String, name: String, module: bool, webgl: bool) -> Result<u32, JsError> {
    if host::ctx().is_none_or(|c| c.failed) {
        return Err(err("page closed"));
    }
    if url.len() > MAX_SCRIPT * 3 + 1024 || name.len() > 1024 {
        return Err(JsError::range_error("Worker URL or name too large"));
    }
    // URL.createObjectURL(Blob) in this renderer produces a self-contained data URL.
    // Never resolve relative paths, custom protocols or a caller's file/network URL.
    let source = crate::net::data_url(&url).map_err(|_| JsError::named("SecurityError", "Worker requires an embedded script"))?;
    if source.len() > MAX_SCRIPT || std::str::from_utf8(&source).is_err() {
        return Err(JsError::range_error("Worker requires at most 8 MiB of UTF-8"));
    }
    // Module entries are loaded by URL (including MIME checks) exactly like
    // their dependencies; only classic worker boot needs to retain the bytes.
    let source = (!module).then_some(source);
    let (id, held, live, queue) = GROUP.with_borrow_mut(|g| {
        if g.live.load(Ordering::Acquire) >= MAX_WORKERS {
            return Err(JsError::named("QuotaExceededError", "Worker limit reached"));
        }
        g.next = g.next.checked_add(1).ok_or_else(|| err("Worker IDs exhausted"))?;
        Ok((g.next, g.held, g.live.clone(), g.queue.clone()))
    })?;
    let link = Arc::new(Link {
        id,
        owner: owner.clone(),
        queue,
        starting: Mutex::new(module.then(Vec::new)),
        closed: Arc::default(),
        held: Mutex::new(held),
        resume: Condvar::new(),
        frame: AtomicBool::new(false),
        interrupt: OnceLock::new(),
    });
    let m = super::module(webgl, true).constant("workerName", name).constant("workerURL", url);
    let events = link.clone();
    let host = Host::start(Config {
        engine: Engine::Hermes,
        name: format!("html-worker-{id}"),
        init_heap_mb: 1,
        max_heap_mb: 128,
        modules: vec![Arc::new(m)],
        on_event: Arc::new(move |_, e| {
            outside_generation(|| match e {
                Event::Error { error, .. } => events.error(&error.to_string()),
                Event::Dead { reason } | Event::GaveUp { reason } => {
                    events.error(reason);
                    events.close();
                }
                _ => {}
            })
        }),
        ..Config::default()
    })
    .map_err(err)?;
    let handle = host.handle();
    handle.hold_timers(held);
    let start = link.clone();
    let owner = super::webgl::owner();
    live.fetch_add(1, Ordering::Release);
    GROUP.with_borrow_mut(|g| {
        g.children.insert(
            id,
            Worker {
                host: Some(host),
                handle: handle.clone(),
                link,
                live,
            },
        )
    });
    handle.run(move |ctl| {
        PARENT.with(|slot| {
            let _ = slot.set(start.clone());
        });
        if start.wait_visible()
            && let Err(e) = boot(ctl, &start, source.as_deref(), webgl, owner)
        {
            outside_generation(|| {
                start.error(&e.to_string());
                start.close();
            });
        }
    });
    Ok(id)
}

pub(super) fn natives(m: Module, dedicated: bool, webgl: bool) -> Module {
    let m = m.sync("workerPost", |_, a: &dyn Args| {
        if !(3..=131).contains(&a.len()) {
            return Err(JsError::range_error("too many Worker buffers"));
        }
        let id = a.u32(0)?;
        let present = a.bool(1)?;
        let bytes = (3..a.len()).map(|i| a.bytes(i)).collect::<Result<Vec<_>, _>>()?;
        outside_generation(|| {
            let text = a.string(2)?;
            let sent = if id == 0 {
                PARENT.with(|p| {
                    let link = p.get().ok_or_else(|| err("not a worker"))?;
                    link.send(&link.owner, true, if present { "apply" } else { "message" }, text, &bytes)
                })?
            } else {
                GROUP.with_borrow(|g| {
                    let Some(w) = g.children.get(&id) else { return Ok(false) };
                    w.link.send(&w.handle, false, "message", text, &bytes)
                })?
            };
            Ok(Value::Bool(sent))
        })
    });
    if dedicated {
        m.sync("workerReady", |cx, _| {
            PARENT.with(|p| {
                if let Some(link) = p.get() {
                    outside_generation(|| link.ready(cx.host()));
                }
            });
            Ok(Value::Undefined)
        })
        .sync("workerClose", |cx, _| {
            cx.host().hold_timers(true);
            PARENT.with(|p| {
                if let Some(link) = p.get() {
                    outside_generation(|| link.close());
                }
            });
            Ok(Value::Undefined)
        })
    } else {
        m.sync("workerOpen", move |cx, a| {
            outside_generation(|| open(cx.host(), a.string(0)?, a.string(1)?, a.bool(2)?, webgl).map(Value::from))
        })
        .sync("workerTerminate", |_, a| {
            remove(a.u32(0)?);
            Ok(Value::Undefined)
        })
        .on_reset(stop_all)
    }
}
