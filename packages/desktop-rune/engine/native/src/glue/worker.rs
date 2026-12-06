//! `worker`: a second JS VM on its own thread with the same natives (worker_threads), messages as JSON + ArrayBuffers.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use stella_jsvm::{Callback, Config, Event as VmEvent, Host, JsError, Module, Value};

use super::{set_sink, strings};
use crate::events::{SinkSlot, Val};
use crate::handles::Handles;

/// Script every worker VM evaluates before its entry (the host's shims and module linker), set by the main host.
static BOOT: Mutex<Option<String>> = Mutex::new(None);
/// The main host's bytecode cache directory: worker VMs load the boot graph's units from it by key.
static UNIT_CACHE: Mutex<Option<PathBuf>> = Mutex::new(None);

pub fn set_unit_cache(dir: Option<PathBuf>) {
    *UNIT_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = dir;
}

/// Heap cap of a worker VM that names none (`resourceLimits.maxOldGenerationSizeMb`): the main host's, as in Node.
static HEAP_LIMIT_MB: AtomicU32 = AtomicU32::new(0);

pub fn set_heap_limit_mb(mb: u32) {
    HEAP_LIMIT_MB.store(mb, Ordering::Relaxed);
}

/// A `new Worker(source, { eval: true })` body as CommonJS over the shims' builtin modules.
fn eval_wrapper(source: &str) -> String {
    format!(
        "(function () {{ var b = globalThis.__stellaBuiltins || {{}}; var require = function (id) {{ var k = String(id).replace(/^node:/, ''); if (!(k in b)) throw new Error(\"Cannot find module '\" + id + \"'\"); return b[k]; }}; var module = {{ exports: {{}} }}; (function (require, module, exports) {{\n{source}\n}})(require, module, module.exports); }})();"
    )
}

type Reset = Arc<dyn Fn() + Send + Sync>;

#[derive(Default)]
struct Worker {
    host: Option<Host>,
    inbox: Option<Callback>,
    queued: Vec<Vec<Value>>,
    /// The worker VM's namespace teardowns, run once after its thread has stopped: a stopped or dead VM never
    /// enters another generation, so its own `on_reset` hooks would not run.
    teardown: Vec<Reset>,
}

type Workers = Arc<Handles<Arc<Mutex<Worker>>>>;

/// What a worker VM's `worker` namespace talks to: its parent's sink and its own entry there.
#[derive(Clone)]
pub struct ParentLink {
    sink: SinkSlot,
    handle: u32,
    entry: Arc<Mutex<Worker>>,
    workers: Workers,
}

fn buffers(v: Value) -> Vec<Value> {
    match v {
        Value::Array(items) => items.into_iter().filter(|i| matches!(i, Value::Bytes(_) | Value::U8Array(_))).collect(),
        _ => Vec::new(),
    }
}

fn stop(workers: &Workers, handle: u32, sink: &SinkSlot, code: i32) {
    let Some(entry) = workers.remove(handle) else { return };
    let (host, teardown) = {
        let mut w = entry.lock().unwrap_or_else(|e| e.into_inner());
        (w.host.take(), std::mem::take(&mut w.teardown))
    };
    let sink = sink.clone();
    std::thread::spawn(move || {
        if let Some(h) = host {
            h.stop();
        }
        for t in teardown {
            t();
        }
        sink.emit(handle, "exit", vec![Val::Num(code.into())]);
    });
}

pub fn module(parent: Option<ParentLink>) -> Module {
    let workers: Workers = Arc::default();
    let sink = SinkSlot::default();
    let mut m = Module::new("worker").constant("isWorker", parent.is_some());
    let (w1, w2, w3) = (workers.clone(), workers.clone(), workers.clone());
    let (s1, s2, s3) = (sink.clone(), sink.clone(), sink);
    let (w4, s4) = (workers.clone(), s3.clone());
    m = m
        .sync("spawn", move |_, a| {
            let entry_path = a.string(0)?;
            let data = a.opt_string(1)?;
            let env = match a.kind(2) {
                "undefined" | "null" => None,
                _ => Some(strings(&a.value(2)?)),
            };
            let is_source = a.kind(3) == "boolean" && a.bool(3)?;
            let max_heap_mb = match a.kind(4) {
                "number" => Some(a.u32(4)?.max(16)),
                _ => Some(HEAP_LIMIT_MB.load(Ordering::Relaxed)).filter(|mb| *mb > 0),
            };
            let entry = Arc::new(Mutex::new(Worker::default()));
            let handle = w1.insert(entry.clone());
            let link = ParentLink { sink: s1.clone(), handle, entry: entry.clone(), workers: w1.clone() };
            let mut modules = super::io::modules();
            modules.push(super::platform::module());
            modules.extend(super::data::modules());
            let mut worker = module(Some(link)).constant("workerData", data.map_or(Value::Null, Value::String));
            if let Some(env) = env {
                worker = worker.constant("env", Value::Array(env.into_iter().map(Value::String).collect()));
            }
            modules.push(worker);
            entry.lock().unwrap_or_else(|e| e.into_inner()).teardown = modules.iter().filter_map(|m| m.on_reset.clone()).collect();
            let (sink, workers) = (s1.clone(), w1.clone());
            let config = Config {
                name: format!("worker-{handle}"),
                cache_dir: UNIT_CACHE.lock().unwrap_or_else(|e| e.into_inner()).clone(),
                max_heap_mb: max_heap_mb.unwrap_or(Config::default().max_heap_mb),
                modules: modules.into_iter().map(Arc::new).collect(),
                on_event: Arc::new(move |_, e| match e {
                    VmEvent::Error { error, .. } => sink.emit(handle, "error", vec![Val::Str(error.to_string())]),
                    VmEvent::Dead { reason } | VmEvent::GaveUp { reason } => {
                        sink.emit(handle, "error", vec![Val::Str(reason.to_owned())]);
                        stop(&workers, handle, &sink, 1);
                    }
                    VmEvent::Fresh { .. } | VmEvent::Hibernated { .. } => {}
                }),
                ..Config::default()
            };
            let host = Host::start(config).map_err(|e| {
                w1.remove(handle);
                JsError::new(e).with("code", "ERR_WORKER_INIT_FAILED")
            })?;
            let h = host.handle();
            let (sink, workers) = (s1.clone(), w1.clone());
            h.run(move |_| {
                crate::core::set_thread_exit(Box::new(move |code| stop(&workers, handle, &sink, code)));
            });
            if let Some(boot) = BOOT.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                h.eval_source("stella-worker-boot.js", boot);
            }
            if is_source {
                h.eval_source("stella-worker-eval.js", eval_wrapper(&entry_path));
            } else {
                h.eval_file(entry_path);
            }
            entry.lock().unwrap_or_else(|e| e.into_inner()).host = Some(host);
            Ok(Value::Number(handle.into()))
        })
        .sync("post", move |_, a| {
            let h = a.u32(0)?;
            let msg = vec![Value::String(a.string(1)?), Value::Array(if a.len() > 2 { buffers(a.value(2)?) } else { Vec::new() })];
            if let Some(entry) = w2.with(h, |e| e.clone()) {
                let mut w = entry.lock().unwrap_or_else(|e| e.into_inner());
                match &w.inbox {
                    Some(cb) => {
                        cb.call(msg);
                    }
                    None => w.queued.push(msg),
                }
            }
            Ok(Value::Undefined)
        })
        .sync("terminate", move |_, a| {
            stop(&w3, a.u32(0)?, &s2, 1);
            Ok(Value::Undefined)
        })
        .on_reset(move || {
            for h in w4.keys() {
                stop(&w4, h, &s4, 1);
            }
        })
        .sync("setSink", move |cx, a| set_sink(cx, a, &s3))
        .sync("setBoot", |_, a| {
            *BOOT.lock().unwrap_or_else(|e| e.into_inner()) = a.opt_string(0)?;
            Ok(Value::Undefined)
        });
    if let Some(link) = parent {
        let l2 = link.clone();
        m = m
            .sync("parentPost", move |_, a| {
                let mut args = vec![Val::Str(a.string(0)?)];
                let bufs: Vec<Val> = if a.len() > 1 {
                    buffers(a.value(1)?)
                        .into_iter()
                        .filter_map(|b| match b {
                            Value::Bytes(b) | Value::U8Array(b) => Some(Val::Bytes(b)),
                            _ => None,
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                args.push(Val::Arr(bufs));
                link.sink.emit(link.handle, "message", args);
                Ok(Value::Undefined)
            })
            .sync("setParentSink", move |cx, a| {
                let cb = cx.callback(a.function(0)?);
                let mut w = l2.entry.lock().unwrap_or_else(|e| e.into_inner());
                for msg in w.queued.drain(..) {
                    cb.call(msg);
                }
                w.inbox = Some(cb);
                let _ = &l2.workers;
                Ok(Value::Undefined)
            });
    }
    m
}