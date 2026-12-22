//! On the page's VM thread. A context belongs to a particular DOM node
//! (including its generation), never to a URL or a globally reusable handle.
use super::{Args, JsError, Module, Value, changed, doc, err, host, nid, node};
use blitz_traits::node_id::NodeId;
use std::cell::RefCell;
use std::collections::HashMap;
use stella_webgl::{Attributes, Context};

thread_local! {
    static CONTEXTS:RefCell<HashMap<u64,Context>> = RefCell::new(HashMap::new());
}

pub(super) fn active() -> bool {
    CONTEXTS.with_borrow(|m| !m.is_empty())
}

thread_local! {
    /// On a worker's thread: whether its page is the owner's pinned game.
    static OWNER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
/// Only the desktop UI opens a page offline, once it has matched the owner's file to its pinned hash.
pub(super) fn owner() -> bool {
    OWNER.get() || host::ctx().is_some_and(|c| c.policy.is_offline())
}
pub(super) fn set_owner(owner: bool) {
    OWNER.set(owner);
}

pub(super) const INSTALL: &str = concat!(
    "globalThis.__installWebGL((",
    include_str!("../webgl.js"),
    "));"
);

/// The name webgl.js knows a lost context by.
const LOST: &str = "WebGLContextLost";
thread_local! {
    /// Canvases whose graphics process died, until they get a new context. A call that comes before the page heard of
    /// it finds the loss here rather than no context at all.
    static CRASHED: RefCell<HashMap<u64, String>> = RefCell::new(HashMap::new());
}

/// A dead graphics process is the page's to hear about first, as in a browser: webgl.js raises `webglcontextlost` and
/// opens a new context for a page that asks for one. The last picture stays up meanwhile.
fn announce(lost: Vec<(u64, String)>) {
    for (key, reason) in lost {
        CRASHED.with_borrow_mut(|m| m.insert(key, reason.clone()));
        super::call(vec![
            "gllost".into(),
            Value::Number(super::num(NodeId::from_u64(key))),
            reason.into(),
        ]);
    }
}
fn fatal(reason: String) -> JsError {
    host::fail(reason.clone());
    err(reason)
}
fn access<T>(id: NodeId, f: impl FnOnce(&mut Context) -> Result<T, String>) -> Result<T, JsError> {
    CONTEXTS.with_borrow_mut(|map| {
        let Some(c) = map.get_mut(&id.as_u64()) else {
            return Err(
                match CRASHED.with_borrow(|m| m.get(&id.as_u64()).cloned()) {
                    Some(reason) => JsError::named(LOST, reason),
                    None => fatal("WebGL context not available".into()),
                },
            );
        };
        let result = f(c);
        let lost = c.lost();
        result.map_err(|reason| {
            if !lost {
                return fatal(reason);
            }
            map.remove(&id.as_u64());
            CRASHED.with_borrow_mut(|m| m.insert(id.as_u64(), reason.clone()));
            JsError::named(LOST, reason)
        })
    })
}

pub(super) fn module(m: Module) -> Module {
    let m = m
        .sync("glOpen", |_, a| {
            let id = nid(a, 0)?;
            if !node(doc()?, id)?
                .element_data()
                .is_some_and(|e| &*e.name.local == "canvas")
            {
                return Err(err("expected canvas"));
            }
            let w = a.u32(1)?;
            let h = a.u32(2)?;
            let attrs = Attributes {
                alpha: a.bool(3)?,
                depth: a.bool(4)?,
                stencil: a.bool(5)?,
                antialias: a.bool(6)?,
                premultiplied: a.bool(7)?,
                preserve: a.bool(8)?,
                webgl1: a.bool(9)?,
                owner: owner(),
            };
            CONTEXTS
                .with_borrow_mut(|map| {
                    if map.len() >= 2 || map.contains_key(&id.as_u64()) {
                        return Err("WebGL context limit".to_owned());
                    }
                    let gl = Context::new(w, h, attrs)?;
                    CRASHED.with_borrow_mut(|m| m.remove(&id.as_u64()));
                    map.insert(id.as_u64(), gl);
                    Ok(())
                })
                .map_err(fatal)?;
            changed();
            Ok(Value::String(attrs.json()))
        })
        .sync("glResize", |_, a| {
            let (id, w, h) = (nid(a, 0)?, a.u32(1)?, a.u32(2)?);
            access(id, |g| g.resize(w, h))?;
            changed();
            Ok(Value::Undefined)
        })
        .sync("glClose", |_, a| {
            let id = nid(a, 0)?;
            CONTEXTS.with_borrow_mut(|m| m.remove(&id.as_u64()));
            CRASHED.with_borrow_mut(|m| m.remove(&id.as_u64()));
            #[cfg(feature = "desktop")]
            DISPLAY.with_borrow_mut(|m| m.remove(&id.as_u64()));
            Ok(Value::Undefined)
        })
        .sync("glWorkerFrame", |_, a| {
            let id = nid(a, 0)?;
            #[cfg(feature = "desktop")]
            let token = a.u32(1)?;
            access(id, |g| {
                if !g.dirty {
                    return Ok(Value::Null);
                }
                if g.width == 0 || g.height == 0 {
                    g.flush(0)?;
                    g.dirty = false;
                    return Ok(Value::U8Array(Vec::new()));
                }
                #[cfg(feature = "desktop")]
                {
                    if !g.submit_gpu()? {
                        // Still dirty: the next frame tries again.
                        super::worker::invalidate_next();
                        return Ok(Value::Null);
                    }
                    let frame = g.acquire()?;
                    super::worker::present_gl(
                        token,
                        crate::GpuImage {
                            frame,
                            alpha: g.attrs.alpha,
                            premultiplied: g.attrs.premultiplied,
                        },
                    )?;
                    Ok(Value::Null)
                }
                #[cfg(not(feature = "desktop"))]
                {
                    let mut data = g.pixels(true)?;
                    if g.attrs.premultiplied && g.attrs.alpha {
                        crate::canvas::straight_alpha(&mut data);
                    }
                    Ok(Value::U8Array(data))
                }
            })
        })
        .sync("glSnapshot", |_, a| {
            let id = nid(a, 0)?;
            access(id, |g| publish(id, g, false))?;
            Ok(Value::Undefined)
        });
    #[cfg(feature = "desktop")]
    let m = m
        .sync("glAttachDelivery", |_, a| {
            let id = nid(a, 0)?;
            let image = DELIVERY.take().ok_or_else(|| err("no GPU delivery"))?;
            attach(id, image).map_err(fatal)?;
            Ok(Value::Undefined)
        })
        .sync("glClearDelivery", |_, a| {
            let id = nid(a, 0)?;
            DISPLAY.with_borrow_mut(|m| m.remove(&id.as_u64()));
            Ok(Value::Undefined)
        })
        .sync("glPlaceholderSnapshot", |_, a| {
            let id = nid(a, 0)?;
            let image = DISPLAY
                .with_borrow(|display| display.get(&id.as_u64()).map(|(_, image)| image.clone()));
            if let Some(image) = image {
                let rgba = stella_webgl::gpu::snapshot(&image.frame).map_err(fatal)?;
                crate::canvas::webgl_frame(
                    doc()?,
                    id,
                    image.frame.width(),
                    image.frame.height(),
                    rgba,
                    image.premultiplied,
                    image.alpha,
                    true,
                );
            }
            Ok(Value::Undefined)
        });
    let mut m = m;
    for (name, payload, query, bytes) in [
        ("gl", false, false, false),
        ("glData", true, false, false),
        ("glGet", false, true, false),
        ("glGetData", true, true, false),
        ("glBytes", false, true, true),
        ("glBytesData", true, true, true),
    ] {
        m = m.sync(name, move |_, a| call(a, payload, query, bytes));
    }
    m
}
fn call(a: &dyn Args, payload: bool, query: bool, bytes: bool) -> Result<Value, JsError> {
    let id = nid(a, 0)?;
    let name = a.string(1)?;
    let offset = if payload { 3 } else { 2 };
    if a.len() < offset || a.len() - offset > 32 {
        return Err(err("WebGL argument count"));
    }
    let mut args = [0.; 32];
    let args = &mut args[..a.len() - offset];
    for (i, x) in args.iter_mut().enumerate() {
        *x = a.f64(i + offset)?;
    }
    let string;
    let data = if !payload {
        &[][..]
    } else if a.kind(2) == "string" {
        string = a.string(2)?;
        string.as_bytes()
    } else {
        a.bytes(2)?
    };
    access(id, |g| {
        let was_dirty = g.dirty;
        g.push(&name, args, data)?;
        if !was_dirty && g.dirty {
            host::invalidate();
        }
        if query {
            let reply = g.flush(if bytes { 64 << 20 } else { 0 })?;
            Ok(if bytes {
                Value::U8Array(reply.bytes)
            } else {
                Value::String(reply.value.to_string())
            })
        } else {
            Ok(Value::Undefined)
        }
    })
}
fn publish(id: NodeId, g: &mut Context, present: bool) -> Result<(), String> {
    let pixels = g.pixels(present)?;
    let d = doc().map_err(|_| "page closed")?;
    crate::canvas::webgl_frame(
        d,
        id,
        g.width,
        g.height,
        pixels,
        g.attrs.premultiplied,
        g.attrs.alpha,
        !present,
    );
    Ok(())
}
#[cfg(feature = "desktop")]
pub(super) fn submit() {
    if let Err(reason) = submit_attached() {
        host::fail(reason)
    }
}
#[cfg(feature = "desktop")]
pub(super) fn present() {
    if let Err(reason) = publish_attached() {
        host::fail(reason)
    }
}
#[cfg(not(feature = "desktop"))]
pub(super) fn submit() {
    let result: Result<(), String> = CONTEXTS.with_borrow_mut(|m| {
        for g in m.values_mut() {
            if g.dirty {
                g.submit(true)?;
            }
        }
        Ok(())
    });
    if let Err(reason) = result {
        host::fail(reason)
    }
}
#[cfg(not(feature = "desktop"))]
pub(super) fn present() {
    let result: Result<(), String> = CONTEXTS.with_borrow_mut(|contexts| {
        for (&key, g) in contexts.iter_mut() {
            if g.dirty {
                publish(NodeId::from_u64(key), g, true)?;
            } else {
                g.flush(0)?;
            }
        }
        Ok(())
    });
    if let Err(reason) = result {
        host::fail(reason)
    }
}

#[cfg(feature = "desktop")]
thread_local! {
    // Node key -> (Blitz image id, most recent immutable drawing buffer).
    static DISPLAY: RefCell<HashMap<u64, (u64,crate::GpuImage)>> = RefCell::new(HashMap::new());
}

#[cfg(feature = "desktop")]
fn connected(key: u64) -> bool {
    doc()
        .ok()
        .and_then(|d| d.get_node(NodeId::from_u64(key)))
        .is_some_and(|node| node.flags.is_in_document())
}

#[cfg(feature = "desktop")]
fn submit_attached() -> Result<(), String> {
    let mut starved = false;
    each_context(|key, g| {
        let shown = DISPLAY.with_borrow_mut(|display| {
            if g.width == 0 || g.height == 0 || !connected(key) {
                // A detached canvas still has a drawing buffer. Only explicit
                // snapshots may copy it to the CPU; don't present or discard it.
                display.remove(&key);
                None
            } else {
                Some(display.contains_key(&key))
            }
        });
        match shown {
            None => {
                g.flush(0)?;
                g.dirty = false;
            }
            Some(shown) if g.dirty || !shown => starved |= !g.submit_gpu()?,
            Some(_) => {
                g.flush(0)?;
            }
        }
        Ok(())
    })?;
    if starved {
        host::retry_frame();
    }
    Ok(())
}

/// Runs `f` on every context. One whose graphics process died leaves the table and the page is told; any other failure
/// is the page's own and ends the pass.
#[cfg(feature = "desktop")]
fn each_context(mut f: impl FnMut(u64, &mut Context) -> Result<(), String>) -> Result<(), String> {
    let mut lost = Vec::new();
    let result = CONTEXTS.with_borrow_mut(|contexts| {
        for (&key, g) in contexts.iter_mut() {
            if let Err(reason) = f(key, g) {
                if !g.lost() {
                    return Err(reason);
                }
                lost.push((key, reason));
            }
        }
        for (key, _) in &lost {
            contexts.remove(key);
        }
        Ok(())
    });
    if result.is_ok() {
        announce(lost);
    }
    result
}

#[cfg(feature = "desktop")]
fn publish_attached() -> Result<(), String> {
    each_context(|key, g| {
        if !g.submitted_gpu() {
            return Ok(());
        }
        let frame = g.acquire()?;
        if (frame.width(), frame.height()) != (g.width, g.height) {
            return Err("WebGL presentation size mismatch".into());
        }
        attach(
            NodeId::from_u64(key),
            crate::GpuImage {
                frame,
                alpha: g.attrs.alpha,
                premultiplied: g.attrs.premultiplied,
            },
        )
    })
}

// A worker delivers a lease only during the owner VM's trusted dispatch. JS
// verifies the Worker and per-transfer token, then names its own placeholder;
// it never receives a texture handle or a node belonging to another document.
#[cfg(feature = "desktop")]
thread_local! { static DELIVERY: RefCell<Option<crate::GpuImage>> = const { RefCell::new(None) }; }
#[cfg(feature = "desktop")]
pub(super) fn set_delivery(image: Option<crate::GpuImage>) {
    DELIVERY.set(image);
}

#[cfg(feature = "desktop")]
fn attach(id: NodeId, image: crate::GpuImage) -> Result<(), String> {
    let d = doc().map_err(|_| "page closed")?;
    let key = id.as_u64();
    let (w, h) = (image.frame.width(), image.frame.height());
    DISPLAY.with_borrow_mut(|display| {
        let image_id = match display.get(&key) {
            Some((raster, prev)) if (prev.frame.width(), prev.frame.height()) == (w, h) => *raster,
            _ => crate::canvas::gpu_placeholder(d, id, w, h)?,
        };
        display.insert(key, (image_id, image));
        Ok::<_, String>(())
    })?;
    host::invalidate();
    Ok(())
}

#[cfg(feature = "desktop")]
pub(crate) fn display_page(page: &mut crate::Page) -> Result<Option<crate::GpuPage>, String> {
    DISPLAY.with_borrow(|display| {
        if display.is_empty() {
            return Ok(None);
        }
        let (width, height) = page.size();
        let opaque = display.values().map(|(id, im)| (*id, !im.alpha)).collect();
        let layers = page.gpu_layers(&opaque)?;
        let images = display
            .values()
            .map(|(id, image)| (*id, image.clone()))
            .collect();
        Ok(Some(crate::GpuPage {
            width,
            height,
            dark: page.dark,
            layers,
            images,
        }))
    })
}
