//! Binds the VM-free cores to stella-jsvm: one `Module` per namespace, Node errors, event sinks batched per loop turn.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use stella_jsvm::{Args, Callback, Cx, HostHandle, JsError, Module, Value};

use crate::error::NodeError;
use crate::events::{Event, Sink, SinkSlot, Val};

mod data;
mod io;
mod platform;
mod worker;

pub use worker::set_unit_cache;

/// Every namespace this crate provides, as one fresh set of native state (a VM gets its own set).
pub fn modules() -> Vec<Module> {
    let mut out = io::modules();
    out.push(platform::module());
    out.push(worker::module(None));
    out.extend(data::modules());
    out
}

pub fn js_error(e: NodeError) -> JsError {
    let mut j = JsError::named(e.name, e.message.clone()).with("code", e.code.clone());
    if let Some(n) = e.errno {
        j = j.with("errno", Value::Number(n.into()));
    }
    if let Some(s) = &e.syscall {
        j = j.with("syscall", s.as_str());
    }
    if let Some(p) = &e.path {
        j = j.with("path", p.as_str());
    }
    if let Some(d) = &e.dest {
        j = j.with("dest", d.as_str());
    }
    j
}

pub fn value(v: Val) -> Value {
    match v {
        Val::Undefined => Value::Undefined,
        Val::Null => Value::Null,
        Val::Bool(b) => Value::Bool(b),
        Val::Num(n) => Value::Number(n),
        Val::Str(s) => Value::String(s),
        Val::Bytes(b) => Value::Bytes(b),
        Val::U8Array(b) => Value::U8Array(b),
        Val::F64Array(f) => Value::F64Array(f),
        Val::Strs(list) => Value::Array(list.into_iter().map(Value::String).collect()),
        Val::Arr(list) => Value::Array(list.into_iter().map(value).collect()),
        Val::Obj(fields) => Value::Object(fields.into_iter().map(|(k, v)| (k.to_owned(), value(v))).collect()),
    }
}

/// `Bytes | string` argument as bytes (UTF-8 for strings).
pub fn data(a: &dyn Args, i: usize) -> Result<Vec<u8>, JsError> {
    if a.kind(i) == "string" { Ok(a.string(i)?.into_bytes()) } else { Ok(a.bytes(i)?.to_vec()) }
}

pub fn strings(v: &Value) -> Vec<String> {
    match v {
        Value::Array(items) => items.iter().filter_map(|i| if let Value::String(s) = i { Some(s.clone()) } else { None }).collect(),
        _ => Vec::new(),
    }
}

/// A flat `[name, value, name, value, ...]` list as pairs.
pub fn pairs(v: &Value) -> Vec<(String, String)> {
    let list = strings(v);
    list.chunks(2).filter(|c| c.len() == 2).map(|c| (c[0].clone(), c[1].clone())).collect()
}

pub fn field<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    match v {
        Value::Object(fields) => fields.iter().find(|(k, _)| k == key).map(|(_, v)| v).filter(|v| !matches!(v, Value::Undefined | Value::Null)),
        _ => None,
    }
}

pub fn field_str(v: &Value, key: &str) -> Option<String> {
    match field(v, key) {
        Some(Value::String(s)) => Some(s.clone()),
        _ => None,
    }
}

pub fn field_num(v: &Value, key: &str) -> Option<f64> {
    match field(v, key) {
        Some(Value::Number(n)) => Some(*n),
        _ => None,
    }
}

pub fn field_bool(v: &Value, key: &str) -> bool {
    matches!(field(v, key), Some(Value::Bool(true)))
}

/// Field bytes from a `Bytes | string` value.
pub fn field_data(v: &Value, key: &str) -> Option<Vec<u8>> {
    match field(v, key) {
        Some(Value::String(s)) => Some(s.clone().into_bytes()),
        Some(Value::Bytes(b)) | Some(Value::U8Array(b)) => Some(b.clone()),
        _ => None,
    }
}

/// Resolves or rejects a jsvm promise from a core's completion.
pub fn settle<T: Send + 'static>(resolver: stella_jsvm::Resolver, map: impl FnOnce(T) -> Value + Send + 'static) -> crate::events::Done<T> {
    Box::new(move |r| {
        match r {
            Ok(v) => resolver.resolve(map(v)),
            Err(e) => resolver.reject(js_error(e)),
        };
    })
}

pub fn err(e: NodeError) -> JsError {
    js_error(e)
}

/// A namespace sink in one VM: events queue here and reach JS as one task per batch, so a burst costs one wakeup.
struct VmSink(Arc<VmSinkInner>);

struct VmSinkInner {
    host: HostHandle,
    callback: Callback,
    generation: u32,
    queue: Mutex<Vec<Event>>,
    scheduled: AtomicBool,
}

impl Sink for VmSink {
    fn emit(&self, event: Event) {
        let inner = &self.0;
        inner.queue.lock().unwrap_or_else(|e| e.into_inner()).push(event);
        if inner.scheduled.swap(true, Ordering::AcqRel) {
            return;
        }
        let me = inner.clone();
        inner.host.run(move |control| {
            me.scheduled.store(false, Ordering::Release);
            let batch = std::mem::take(&mut *me.queue.lock().unwrap_or_else(|e| e.into_inner()));
            if me.host.generation() != me.generation {
                return;
            }
            for ev in batch {
                let mut args = Vec::with_capacity(2 + ev.args.len());
                args.push(Value::Number(ev.handle.into()));
                args.push(Value::String(ev.kind.to_owned()));
                args.extend(ev.args.into_iter().map(value));
                if let Err(e) = control.call(me.callback.id(), args) {
                    eprintln!("[js] uncaught exception in a native event sink: {e}");
                }
                drop(ev.credit);
            }
        });
    }
}

/// `setSink(fn)` for a namespace: installs the VM sink and, when the VM is a fresh generation, closes what the previous one left open.
pub fn set_sink(cx: &mut Cx, a: &dyn Args, slot: &SinkSlot, last_generation: &Mutex<u32>, close_all: impl FnOnce()) -> Result<Value, JsError> {
    let f = a.function(0)?;
    let generation = cx.host().generation();
    {
        let mut last = last_generation.lock().unwrap_or_else(|e| e.into_inner());
        if *last != 0 && *last != generation {
            close_all();
        }
        *last = generation;
    }
    slot.set(Arc::new(VmSink(Arc::new(VmSinkInner { host: cx.host().clone(), callback: cx.callback(f), generation, queue: Mutex::new(Vec::new()), scheduled: AtomicBool::new(false) }))));
    Ok(Value::Undefined)
}