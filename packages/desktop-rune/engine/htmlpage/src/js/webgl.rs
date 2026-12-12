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

pub(super) const INSTALL: &str = concat!(
    "globalThis.__installWebGL((",
    include_str!("../webgl.js"),
    ")(globalThis.__stellaNative.dom,globalThis));"
);

fn fatal(reason: String) -> JsError {
    host::fail(reason.clone());
    err(reason)
}
fn access<T>(id: NodeId, f: impl FnOnce(&mut Context) -> Result<T, String>) -> Result<T, JsError> {
    CONTEXTS
        .with_borrow_mut(|map| {
            let c = map
                .get_mut(&id.as_u64())
                .ok_or_else(|| "WebGL context not available".to_owned())?;
            f(c)
        })
        .map_err(fatal)
}

pub(super) fn module(m: Module) -> Module {
    let mut m = m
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
            };
            CONTEXTS
                .with_borrow_mut(|map| {
                    if map.len() >= 2 || map.contains_key(&id.as_u64()) {
                        return Err("WebGL context limit".to_owned());
                    }
                    let gl = Context::new(w, h, attrs)?;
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
            Ok(Value::Undefined)
        })
        .sync("glSnapshot", |_, a| {
            let id = nid(a, 0)?;
            access(id, |g| publish(id, g, false))?;
            Ok(Value::Undefined)
        });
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
