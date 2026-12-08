use std::sync::Arc;

use stella_jsvm::{Args, JsError, Job, Module, Value};

use super::{data, err, field, field_bool, field_data, field_num, field_str, pairs, set_sink, settle, strings};
use crate::{core, fetch, fs, http, net, proc, ws};

type R = Result<Value, JsError>;

fn ok() -> R {
    Ok(Value::Undefined)
}

fn job<T: Into<Value>>(f: impl FnOnce() -> crate::error::Result<T> + Send + 'static) -> Result<Job, JsError> {
    Ok(Box::new(move || f().map(Into::into).map_err(err)))
}

fn stat_value(s: fs::Stat) -> Value {
    Value::F64Array(s.to_vec())
}

fn signal_arg(a: &dyn Args, i: usize) -> Result<SignalOwned, JsError> {
    Ok(match a.kind(i) {
        "number" => SignalOwned::Number(a.f64(i)? as i32),
        "undefined" | "null" => SignalOwned::Name("SIGTERM".into()),
        _ => SignalOwned::Name(a.string(i)?),
    })
}

enum SignalOwned {
    Name(String),
    Number(i32),
}

impl SignalOwned {
    fn arg(&self) -> core::SignalArg<'_> {
        match self {
            SignalOwned::Name(n) => core::SignalArg::Name(n),
            SignalOwned::Number(n) => core::SignalArg::Number(*n),
        }
    }
}

pub fn modules() -> Vec<Module> {
    let ws = ws::Ws::default();
    let fds = fs::fd::Fds::default();
    let sockets = net::Net::default();
    vec![core_module(), fs_module(fds.clone()), proc_module(fds.clone(), sockets.clone()), net_module(fds, sockets), http_module(ws.clone()), fetch_module(), ws_module(ws), custody_module()]
}

/// `custody`: what carried handles hold through a hibernation (see `crate::custody`).
fn custody_module() -> Module {
    Module::new("custody")
        .sync("abort", |_, _| {
            crate::custody::abort();
            Ok(Value::Undefined)
        })
        .sync("held", |_, _| Ok(Value::Number(crate::custody::held() as f64)))
        .sync("stats", |_, _| {
            let (events, bytes, most_events, most_bytes) = crate::custody::stats();
            Ok(Value::Object(vec![("events".into(), Value::Number(events as f64)), ("bytes".into(), Value::Number(bytes as f64)), ("mostEvents".into(), Value::Number(most_events as f64)), ("mostBytes".into(), Value::Number(most_bytes as f64))]))
        })
}

fn info_value() -> Value {
    let i = core::info();
    let versions = Value::Object(vec![("hermes".into(), Value::String(stella_jsvm::engine_rev().into())), ("stella".into(), Value::String(env!("CARGO_PKG_VERSION").into()))]);
    Value::Object(vec![
        ("pid".into(), i.pid.into()),
        ("ppid".into(), i.ppid.into()),
        ("platform".into(), i.platform.into()),
        ("arch".into(), i.arch.into()),
        ("execPath".into(), i.exec_path.into()),
        ("argv".into(), Value::Array(i.argv.into_iter().map(Value::String).collect())),
        ("execArgv".into(), Value::Array(Vec::new())),
        ("uid".into(), Value::Number(if i.uid == u32::MAX { -1.0 } else { i.uid.into() })),
        ("gid".into(), Value::Number(if i.gid == u32::MAX { -1.0 } else { i.gid.into() })),
        ("hostname".into(), i.hostname.into()),
        ("homedir".into(), i.homedir.into()),
        ("tmpdir".into(), i.tmpdir.into()),
        ("username".into(), i.username.into()),
        ("shell".into(), i.shell.into()),
        ("osRelease".into(), i.os_release.into()),
        ("osType".into(), i.os_type.into()),
        ("osVersion".into(), i.os_version.into()),
        ("totalmem".into(), Value::Number(i.totalmem)),
        ("cpuCount".into(), i.cpu_count.into()),
        ("cpuModel".into(), i.cpu_model.into()),
        ("versions".into(), versions),
        ("timeZone".into(), i.time_zone.into()),
        ("locale".into(), i.locale.into()),
    ])
}

fn core_module() -> Module {
    Module::new("core")
        .constant("info", info_value())
        .sync("env", |_, _| Ok(Value::Array(core::env().into_iter().map(Value::String).collect())))
        .sync("setEnv", |_, a| {
            let key = a.string(0)?;
            let v = a.opt_string(1)?;
            core::set_env(&key, v.as_deref());
            ok()
        })
        .sync("cwd", |_, _| core::cwd().map(Value::String).map_err(err))
        .sync("chdir", |_, a| core::chdir(&a.string(0)?).map(|_| Value::Undefined).map_err(err))
        .sync("writeStd", |_, a| {
            let fd = a.u32(0)?;
            if a.kind(1) == "string" {
                core::write_std(fd as u8, a.string(1)?.as_bytes());
            } else {
                core::write_std(fd as u8, a.bytes(1)?);
            }
            ok()
        })
        .sync("memoryUsage", |cx, _| {
            let h = cx.heap();
            let m = core::memory_usage();
            Ok(Value::Object(vec![
                ("rss".into(), Value::Number(m.rss)),
                ("heapTotal".into(), Value::Number(h.heap_size as f64)),
                ("heapUsed".into(), Value::Number(h.allocated as f64)),
                ("external".into(), Value::Number(h.malloc_estimate as f64)),
                ("arrayBuffers".into(), Value::Number(0.0)),
            ]))
        })
        // process.memoryUsage.rss(): the resident size alone, without the heap walk memoryUsage() does for heapUsed.
        .sync("rss", |_, _| Ok(Value::Number(core::memory_usage().rss)))
        .sync("cpuUsage", |_, _| {
            let (u, s) = core::cpu_usage();
            Ok(Value::Array(vec![Value::Number(u), Value::Number(s)]))
        })
        .sync("resourceUsage", |_, _| Ok(Value::Object(core::resource_usage().into_iter().map(|(k, v)| (k.to_owned(), Value::Number(v))).collect())))
        .sync("hrtime", |_, _| {
            let (s, ns) = core::hrtime();
            Ok(Value::Array(vec![Value::Number(s), Value::Number(ns)]))
        })
        .sync("kill", |_, a| {
            let pid = a.f64(0)? as i32;
            let sig = signal_arg(a, 1)?;
            core::kill(pid, sig.arg()).map(|_| Value::Undefined).map_err(err)
        })
        .sync("exit", |_, a| {
            core::exit(a.f64(0).unwrap_or(0.0) as i32);
            ok()
        })
        .sync("watchSignals", |cx, a| {
            let names = strings(&a.value(0)?);
            let cb = cx.callback(a.function(1)?);
            core::watch_signals(&names, Arc::new(move |name| {
                cb.call(vec![Value::String(name.into())]);
            }))
            .map(|_| Value::Undefined)
            .map_err(err)
        })
        .sync("setPriority", |_, a| core::set_priority(a.f64(0)? as i32, a.f64(1)? as i32).map(|_| Value::Undefined).map_err(err))
        .sync("getPriority", |_, a| core::get_priority(a.f64(0).unwrap_or(0.0) as i32).map(|p| Value::Number(p.into())).map_err(err))
        .sync("utf8Encode", |_, a| Ok(Value::Bytes(a.string(0)?.into_bytes())))
        .sync("utf8Decode", |_, a| {
            let b = a.bytes(0)?;
            let fatal = a.bool(1).unwrap_or(false);
            match std::str::from_utf8(b) {
                Ok(s) => Ok(Value::String(s.to_owned())),
                Err(_) if fatal => Err(JsError::type_error("The encoded data was not valid for encoding utf-8").with("code", "ERR_ENCODING_INVALID_ENCODED_DATA")),
                Err(_) => Ok(Value::String(String::from_utf8_lossy(b).into_owned())),
            }
        })
        .sync("sleepSync", |_, a| {
            core::sleep_sync(a.f64(0)?);
            ok()
        })
}

fn opt_flags(a: &dyn Args, i: usize, fallback: u32) -> u32 {
    a.f64(i).map(|f| f as u32).unwrap_or(fallback)
}

fn pinned(fds: &fs::fd::Fds, fd: i32, syscall: &str) -> Result<Arc<std::fs::File>, JsError> {
    fds.get(fd).map_err(|e| err(fs::fd_err(e, syscall)))
}

/// The bytes a `write(fd, data, offset, length, position)` call names: a string whole, or `length` bytes of a buffer from `offset` (all of them when negative).
fn with_write_data<T>(a: &dyn Args, f: impl FnOnce(&[u8]) -> T) -> Result<T, JsError> {
    if a.kind(1) == "string" {
        return Ok(f(a.string(1)?.as_bytes()));
    }
    let b = a.bytes(1)?;
    let (off, len) = (a.f64(2)? as usize, a.f64(3)?);
    let end = if len < 0.0 { b.len() } else { off.saturating_add(len as usize).min(b.len()) };
    Ok(f(&b[off.min(end)..end]))
}

fn write_data(a: &dyn Args) -> Result<Vec<u8>, JsError> {
    if a.kind(1) == "string" {
        return Ok(a.string(1)?.into_bytes());
    }
    with_write_data(a, <[u8]>::to_vec)
}
fn fs_module(fds: fs::fd::Fds) -> Module {
    let watches = fs::watch::Watches::default();
    let (w1, w2, w3, w4) = (watches.clone(), watches.clone(), watches.clone(), watches);
    Module::new("fs")
        .sync("stat", |_, a| {
            let (path, follow, throw) = (a.string(0)?, a.bool(1)?, a.bool(2)?);
            if throw {
                fs::stat(&path, follow).map(stat_value).map_err(err)
            } else {
                fs::stat_opt(&path, follow).map(|s| s.map_or(Value::Undefined, stat_value)).map_err(err)
            }
        })
        .task("statAsync", |_, a| {
            let (path, follow) = (a.string(0)?, a.bool(1)?);
            Ok(Box::new(move || fs::stat(&path, follow).map(stat_value).map_err(err)))
        })
        .sync("access", |_, a| Ok(Value::Bool(fs::access(&a.string(0)?, opt_flags(a, 1, 0)))))
        .sync("accessCheck", |_, a| fs::access_check(&a.string(0)?, opt_flags(a, 1, 0)).map(|_| Value::Undefined).map_err(err))
        .task("accessAsync", |_, a| {
            let (path, mode) = (a.string(0)?, opt_flags(a, 1, 0));
            job(move || fs::access_check(&path, mode))
        })
        .sync("readFile", |_, a| fs::read_file(&a.string(0)?).map(Value::Bytes).map_err(err))
        .sync("readFileUtf8", |_, a| fs::read_file_utf8(&a.string(0)?).map(Value::String).map_err(err))
        .task("readFileAsync", |_, a| {
            let (path, utf8) = (a.string(0)?, a.bool(1).unwrap_or(false));
            Ok(Box::new(move || if utf8 { fs::read_file_utf8(&path).map(Value::String) } else { fs::read_file(&path).map(Value::Bytes) }.map_err(err)))
        })
        .sync("writeFile", |_, a| {
            let path = a.string(0)?;
            let (flags, mode) = (opt_flags(a, 2, 0o1101), opt_flags(a, 3, 0o666));
            let r = if a.kind(1) == "string" { fs::write_file(&path, a.string(1)?.as_bytes(), flags, mode) } else { fs::write_file(&path, a.bytes(1)?, flags, mode) };
            r.map(|_| Value::Undefined).map_err(err)
        })
        .task("writeFileAsync", |_, a| {
            let (path, bytes, flags, mode) = (a.string(0)?, data(a, 1)?, opt_flags(a, 2, 0o1101), opt_flags(a, 3, 0o666));
            job(move || fs::write_file(&path, &bytes, flags, mode))
        })
        .sync("open", {
            let fds = fds.clone();
            move |_, a| {
                let file = fs::open(&a.string(0)?, opt_flags(a, 1, 0), opt_flags(a, 2, 0o666)).map_err(err)?;
                let generation = fds.generation();
                fds.adopt(file, generation).map(|fd| Value::Number(fd.into())).map_err(|e| err(fs::fd_err(e, "open")))
            }
        })
        .task("openAsync", {
            let fds = fds.clone();
            move |_, a| {
                let (path, flags, mode) = (a.string(0)?, opt_flags(a, 1, 0), opt_flags(a, 2, 0o666));
                let (fds, generation) = (fds.clone(), fds.generation());
                job(move || {
                    let file = fs::open(&path, flags, mode)?;
                    fds.adopt(file, generation).map(|fd| Value::Number(fd.into())).map_err(|e| fs::fd_err(e, "open"))
                })
            }
        })
        .sync("close", {
            let fds = fds.clone();
            move |_, a| fds.close(a.f64(0)? as i32).map(|_| Value::Undefined).map_err(|e| err(fs::fd_err(e, "close")))
        })
        .task("closeAsync", {
            let fds = fds.clone();
            move |_, a| {
                let fd = a.f64(0)? as i32;
                let fds = fds.clone();
                job(move || fds.close(fd).map_err(|e| fs::fd_err(e, "close")))
            }
        })
        .sync("fstat", {
            let fds = fds.clone();
            move |_, a| fs::fstat(&*pinned(&fds, a.f64(0)? as i32, "fstat")?).map(stat_value).map_err(err)
        })
        .sync("read", {
            let fds = fds.clone();
            move |_, a| {
                let (fd, off, len, pos) = (a.f64(0)? as i32, a.f64(2)? as usize, a.f64(3)? as usize, a.f64(4)? as i64);
                let file = pinned(&fds, fd, "read")?;
                let target = a.bytes_mut(1)?;
                let end = off.saturating_add(len).min(target.len());
                let slice = target.get_mut(off.min(end)..end).ok_or_else(|| JsError::range_error("offset is out of bounds"))?;
                fs::read(&file, slice, pos).map(|n| Value::Number(n as f64)).map_err(err)
            }
        })
        .task("readAsync", {
            let fds = fds.clone();
            move |_, a| {
                let (fd, len, pos) = (a.f64(0)? as i32, a.f64(1)? as usize, a.f64(2)? as i64);
                let file = fds.get(fd);
                Ok(Box::new(move || {
                    let file = file.map_err(|e| err(fs::fd_err(e, "read")))?;
                    let mut buf = vec![0u8; len];
                    let n = fs::read(&file, &mut buf, pos).map_err(err)?;
                    buf.truncate(n);
                    Ok(Value::Bytes(buf))
                }))
            }
        })
        .sync("write", {
            let fds = fds.clone();
            move |_, a| {
                let file = pinned(&fds, a.f64(0)? as i32, "write")?;
                let pos = a.f64(4)? as i64;
                with_write_data(a, |data| fs::write(&file, data, pos))?.map(|n| Value::Number(n as f64)).map_err(err)
            }
        })
        .task("writeAsync", {
            let fds = fds.clone();
            move |_, a| {
                let (file, pos, bytes) = (fds.get(a.f64(0)? as i32), a.f64(4)? as i64, write_data(a)?);
                job(move || fs::write(&*file.map_err(|e| fs::fd_err(e, "write"))?, &bytes, pos).map(|n| Value::Number(n as f64)))
            }
        })
        .sync("writeAll", {
            let fds = fds.clone();
            move |_, a| {
                let file = pinned(&fds, a.f64(0)? as i32, "write")?;
                let pos = a.f64(4)? as i64;
                with_write_data(a, |data| fs::write_all(&file, data, pos))?.map(|_| Value::Undefined).map_err(err)
            }
        })
        .task("writeAllAsync", {
            let fds = fds.clone();
            move |_, a| {
                let (file, pos, bytes) = (fds.get(a.f64(0)? as i32), a.f64(4)? as i64, write_data(a)?);
                job(move || fs::write_all(&*file.map_err(|e| fs::fd_err(e, "write"))?, &bytes, pos))
            }
        })
        .sync("fsync", {
            let fds = fds.clone();
            move |_, a| fs::fsync(&*pinned(&fds, a.f64(0)? as i32, "fsync")?).map(|_| Value::Undefined).map_err(err)
        })
        .task("fsyncAsync", {
            let fds = fds.clone();
            move |_, a| {
                let file = fds.get(a.f64(0)? as i32);
                job(move || fs::fsync(&*file.map_err(|e| fs::fd_err(e, "fsync"))?))
            }
        })
        .sync("ftruncate", {
            let fds = fds.clone();
            move |_, a| fs::ftruncate(&*pinned(&fds, a.f64(0)? as i32, "ftruncate")?, a.f64(1).unwrap_or(0.0) as u64).map(|_| Value::Undefined).map_err(err)
        })
        .sync("fchmod", {
            let fds = fds.clone();
            move |_, a| fs::fchmod(&*pinned(&fds, a.f64(0)? as i32, "fchmod")?, a.f64(1)? as u32).map(|_| Value::Undefined).map_err(err)
        })        .sync("mkdir", |_, a| fs::mkdir(&a.string(0)?, a.bool(1).unwrap_or(false), opt_flags(a, 2, 0o777)).map(|f| f.map_or(Value::Undefined, Value::String)).map_err(err))
        .task("mkdirAsync", |_, a| {
            let (path, rec, mode) = (a.string(0)?, a.bool(1).unwrap_or(false), opt_flags(a, 2, 0o777));
            Ok(Box::new(move || fs::mkdir(&path, rec, mode).map(|f| f.map_or(Value::Undefined, Value::String)).map_err(err)))
        })
        .sync("mkdtemp", |_, a| fs::mkdtemp(&a.string(0)?).map(Value::String).map_err(err))
        .task("mkdtempAsync", |_, a| {
            let p = a.string(0)?;
            job(move || fs::mkdtemp(&p))
        })
        .sync("readdir", |_, a| fs::readdir(&a.string(0)?, a.bool(1).unwrap_or(false)).map(readdir_value).map_err(err))
        .task("readdirAsync", |_, a| {
            let (path, types) = (a.string(0)?, a.bool(1).unwrap_or(false));
            Ok(Box::new(move || fs::readdir(&path, types).map(readdir_value).map_err(err)))
        })
        .sync("rm", |_, a| fs::rm(&a.string(0)?, a.bool(1).unwrap_or(false), a.bool(2).unwrap_or(false)).map(|_| Value::Undefined).map_err(err))
        .task("rmAsync", |_, a| {
            let (p, r, f) = (a.string(0)?, a.bool(1).unwrap_or(false), a.bool(2).unwrap_or(false));
            job(move || fs::rm(&p, r, f))
        })
        .sync("rmdir", |_, a| fs::rmdir(&a.string(0)?).map(|_| Value::Undefined).map_err(err))
        .task("rmdirAsync", |_, a| {
            let p = a.string(0)?;
            job(move || fs::rmdir(&p))
        })
        .sync("unlink", |_, a| fs::unlink(&a.string(0)?).map(|_| Value::Undefined).map_err(err))
        .task("unlinkAsync", |_, a| {
            let p = a.string(0)?;
            job(move || fs::unlink(&p))
        })
        .sync("rename", |_, a| fs::rename(&a.string(0)?, &a.string(1)?).map(|_| Value::Undefined).map_err(err))
        .task("renameAsync", |_, a| {
            let (x, y) = (a.string(0)?, a.string(1)?);
            job(move || fs::rename(&x, &y))
        })
        .sync("copyFile", |_, a| fs::copy_file(&a.string(0)?, &a.string(1)?, opt_flags(a, 2, 0)).map(|_| Value::Undefined).map_err(err))
        .task("copyFileAsync", |_, a| {
            let (x, y, f) = (a.string(0)?, a.string(1)?, opt_flags(a, 2, 0));
            job(move || fs::copy_file(&x, &y, f))
        })
        .task("cpAsync", |_, a| {
            let (x, y, r, f) = (a.string(0)?, a.string(1)?, a.bool(2).unwrap_or(false), a.bool(3).unwrap_or(true));
            job(move || fs::cp(&x, &y, r, f))
        })
        .sync("link", |_, a| fs::link(&a.string(0)?, &a.string(1)?).map(|_| Value::Undefined).map_err(err))
        .task("linkAsync", |_, a| {
            let (x, y) = (a.string(0)?, a.string(1)?);
            job(move || fs::link(&x, &y))
        })
        .sync("symlink", |_, a| fs::symlink(&a.string(0)?, &a.string(1)?, a.opt_string(2)?.as_deref()).map(|_| Value::Undefined).map_err(err))
        .task("symlinkAsync", |_, a| {
            let (x, y, t) = (a.string(0)?, a.string(1)?, a.opt_string(2)?);
            job(move || fs::symlink(&x, &y, t.as_deref()))
        })
        .sync("readlink", |_, a| fs::readlink(&a.string(0)?).map(Value::String).map_err(err))
        .task("readlinkAsync", |_, a| {
            let p = a.string(0)?;
            job(move || fs::readlink(&p))
        })
        .sync("realpath", |_, a| fs::realpath(&a.string(0)?).map(Value::String).map_err(err))
        .task("realpathAsync", |_, a| {
            let p = a.string(0)?;
            job(move || fs::realpath(&p))
        })
        .sync("chmod", |_, a| fs::chmod(&a.string(0)?, a.f64(1)? as u32).map(|_| Value::Undefined).map_err(err))
        .task("chmodAsync", |_, a| {
            let (p, m) = (a.string(0)?, a.f64(1)? as u32);
            job(move || fs::chmod(&p, m))
        })
        .sync("utimes", |_, a| fs::utimes(&a.string(0)?, a.f64(1)?, a.f64(2)?).map(|_| Value::Undefined).map_err(err))
        .task("utimesAsync", |_, a| {
            let (p, at, mt) = (a.string(0)?, a.f64(1)?, a.f64(2)?);
            job(move || fs::utimes(&p, at, mt))
        })
        .sync("watch", move |_, a| w1.watch(&a.string(0)?, a.bool(1).unwrap_or(false)).map(|h| Value::Number(h.into())).map_err(err))
        .sync("unwatch", move |_, a| {
            w2.unwatch(a.u32(0)?);
            ok()
        })
        .sync("wakeOnChange", move |_, a| {
            let list = |i: usize| -> Result<Vec<String>, JsError> {
                Ok(a.opt_string(i)?.map(|s| s.split('\n').filter(|x| !x.is_empty()).map(str::to_owned).collect()).unwrap_or_default())
            };
            let filter = fs::watch::WakeFilter { names: list(1)?, suffixes: list(2)?, skip_suffixes: list(3)?, skip_dirs: list(4)? };
            w4.wake_on_change(a.u32(0)?, filter);
            ok()
        })
        .on_reset({
            let all = w3.clone();
            move || {
                all.close_all();
                fds.close_all();
            }
        })
        .sync("setSink", move |cx, a| set_sink(cx, a, &w3.sink))
}

fn readdir_value((names, kinds): (Vec<String>, Option<Vec<u8>>)) -> Value {
    Value::Array(vec![Value::Array(names.into_iter().map(Value::String).collect()), kinds.map_or(Value::Null, Value::U8Array)])
}

fn stdio_spec(fds: &fs::fd::Fds, v: Option<&Value>) -> Result<Option<proc::StdioSpec>, JsError> {
    Ok(match v {
        Some(Value::String(s)) => Some(match s.as_str() {
            "ignore" => proc::StdioSpec::Ignore,
            "inherit" => proc::StdioSpec::Inherit,
            "ipc" => proc::StdioSpec::Ipc,
            _ => proc::StdioSpec::Pipe,
        }),
        Some(Value::Number(n)) => {
            let fd = *n as i32;
            if fds.owns(fd) {
                Some(proc::StdioSpec::File(Arc::new(fds.dup(fd).map_err(|e| err(fs::fd_err(e, "spawn")))?)))
            } else if (0..=2).contains(&fd) {
                Some(proc::StdioSpec::Std(fd))
            } else {
                return Err(err(fs::fd_err(fs::fd::ebadf(), "spawn")));
            }
        }
        _ => None,
    })
}

fn spawn_options(fds: &fs::fd::Fds, o: &Value) -> Result<proc::SpawnOptions, JsError> {
    let file = field_str(o, "file").ok_or_else(|| JsError::type_error("The \"file\" argument must be a string").with("code", "ERR_INVALID_ARG_TYPE"))?;
    let (stdio, extra) = match field(o, "stdio") {
        Some(Value::Array(slots)) => {
            let mut extra = Vec::with_capacity(slots.len().saturating_sub(3));
            for s in slots.iter().skip(3) {
                extra.push(match stdio_spec(fds, Some(s))? {
                    Some(proc::StdioSpec::Inherit) => Some(proc::StdioSpec::Ignore),
                    other => other,
                });
            }
            ([stdio_spec(fds, slots.first())?, stdio_spec(fds, slots.get(1))?, stdio_spec(fds, slots.get(2))?], extra)
        }
        _ => ([None, None, None], Vec::new()),
    };
    Ok(proc::SpawnOptions {
        file,
        args: field(o, "args").map(strings).unwrap_or_default(),
        cwd: field_str(o, "cwd"),
        env: field(o, "env").map(strings),
        stdio,
        extra,
        detached: field_bool(o, "detached"),
        windows_hide: field_bool(o, "windowsHide"),
        windows_verbatim_arguments: field_bool(o, "windowsVerbatimArguments"),
        argv0: field_str(o, "argv0"),
    })
}

/// The parent end of a child's extra pipe as a net socket handle.
fn pipe_socket(sockets: &net::Net, pipe: proc::ExtraPipe) -> Result<u32, JsError> {
    #[cfg(unix)]
    {
        let _rt = crate::rt::handle().enter();
        tokio::net::UnixStream::from_std(pipe).map(|s| sockets.attach(s)).map_err(|e| err(crate::error::NodeError::io(&e, "spawn", None, None)))
    }
    #[cfg(windows)]
    {
        Ok(sockets.attach(pipe))
    }
}

fn proc_module(fds: fs::fd::Fds, sockets: net::Net) -> Module {
    let procs = proc::Procs::default();
    let fds2 = fds.clone();
    let (p1, p2, p3, p4, p5, p6) = (procs.clone(), procs.clone(), procs.clone(), procs.clone(), procs.clone(), procs);
    let (p7, p8, p9) = (p6.clone(), p6.clone(), p6.clone());
    Module::new("proc")
        .sync("spawn", move |_, a| {
            let o = spawn_options(&fds, &a.value(0)?)?;
            let (handle, pid, pipes) = p1.spawn(&o).map_err(err)?;
            let mut extra = Vec::with_capacity(pipes.len());
            for pipe in pipes {
                extra.push(match pipe {
                    Some(p) => Value::Number(pipe_socket(&sockets, p)?.into()),
                    None => Value::Null,
                });
            }
            Ok(Value::Object(vec![("handle".into(), handle.into()), ("pid".into(), pid.into()), ("extra".into(), Value::Array(extra))]))
        })
        .sync("spawnSync", move |_, a| {
            let v = a.value(0)?;
            let r = proc::spawn_sync(proc::SpawnSyncOptions {
                spawn: spawn_options(&fds2, &v)?,
                input: field_data(&v, "input"),
                timeout_ms: field_num(&v, "timeoutMs"),
                max_buffer: field_num(&v, "maxBuffer"),
                kill_signal: field_str(&v, "killSignal"),
            });
            let error = r.error.map_or(Value::Undefined, |e| {
                Value::Object(vec![
                    ("code".into(), Value::String(e.code.clone())),
                    ("errno".into(), Value::Number(e.errno.unwrap_or(-1).into())),
                    ("syscall".into(), Value::String(e.syscall.clone().unwrap_or_default())),
                    ("message".into(), Value::String(e.message.clone())),
                    ("path".into(), e.path.clone().map_or(Value::Undefined, Value::String)),
                ])
            });
            Ok(Value::Object(vec![
                ("pid".into(), r.pid.into()),
                ("status".into(), r.status.map_or(Value::Null, |s| Value::Number(s.into()))),
                ("signal".into(), r.signal.map_or(Value::Null, Value::from)),
                ("stdout".into(), r.stdout.map_or(Value::Null, Value::Bytes)),
                ("stderr".into(), r.stderr.map_or(Value::Null, Value::Bytes)),
                ("error".into(), error),
            ]))
        })
        .promise("writeStdin", move |_, a, resolver| {
            p2.write_stdin(a.u32(0)?, data(a, 1)?, settle(resolver, |()| Value::Undefined));
            Ok(())
        })
        .sync("closeStdin", move |_, a| {
            p3.close_stdin(a.u32(0)?);
            ok()
        })
        .sync("sendIpc", move |_, a| p4.send_ipc(a.u32(0)?, a.string(1)?).map(|_| Value::Undefined).map_err(err))
        .sync("kill", move |_, a| {
            let sig = signal_arg(a, 1)?;
            p5.kill(a.u32(0)?, sig.arg()).map(Value::Bool).map_err(err)
        })
        .sync("pause", move |_, a| {
            p7.pause(a.u32(0)?, a.u32(1)?);
            ok()
        })
        .sync("resume", move |_, a| {
            p8.resume(a.u32(0)?, a.u32(1)?);
            ok()
        })
        .sync("disconnect", move |_, a| {
            p9.disconnect(a.u32(0)?);
            ok()
        })
        .sync("live", {
            let p = p6.clone();
            move |_, _| Ok(Value::Number(p.live() as f64))
        })
        .on_reset({
            let all = p6.clone();
            move || all.release_all()
        })
        .sync("setSink", move |cx, a| set_sink(cx, a, &p6.sink))
}

fn target(v: &Value) -> net::Target {
    net::Target { path: field_str(v, "path"), host: field_str(v, "host"), port: field_num(v, "port").map(|p| p as u16) }
}

fn net_module(fds: fs::fd::Fds, n: net::Net) -> Module {
    let c = |n: &net::Net| n.clone();
    let (n1, n2, n3, n4, n5, n6, n7, n8, n9, n10, n11) = (c(&n), c(&n), c(&n), c(&n), c(&n), c(&n), c(&n), c(&n), c(&n), c(&n), n);
    Module::new("net")
        .sync("requestSync", |_, a| {
            let target = a.string(0)?;
            let message = super::data(a, 1)?;
            let timeout = std::time::Duration::from_millis(a.f64(2)?.max(0.0) as u64);
            let until = match a.kind(3) {
                "undefined" | "null" => None,
                _ => Some(super::data(a, 3)?),
            };
            let r = net::request_sync(&target, message, timeout, until);
            Ok(Value::Object(vec![
                ("connected".into(), Value::Bool(r.connected)),
                ("reply".into(), Value::Bytes(r.reply)),
                ("closed".into(), Value::Bool(r.closed)),
                ("timedOut".into(), Value::Bool(r.timed_out)),
            ]))
        })
        .sync("connect", move |_, a| n1.connect(target(&a.value(0)?)).map(|h| Value::Number(h.into())).map_err(err))
        .sync("listen", move |_, a| {
            let (h, port, address) = n2.listen(target(&a.value(0)?)).map_err(err)?;
            Ok(Value::Object(vec![("handle".into(), h.into()), ("port".into(), u32::from(port).into()), ("address".into(), address.into())]))
        })
        .sync("adopt", move |_, a| {
            let owned = fds.dup(a.f64(0)? as i32).map_err(|e| err(fs::fd_err(e, "adopt")))?;
            n3.adopt(owned).map(|h| Value::Number(h.into())).map_err(err)
        })
        .promise("write", move |_, a, resolver| {
            n4.write(a.u32(0)?, data(a, 1)?, settle(resolver, |()| Value::Undefined));
            Ok(())
        })
        .sync("end", move |_, a| {
            n5.end(a.u32(0)?);
            ok()
        })
        .sync("destroy", move |_, a| {
            n6.destroy(a.u32(0)?);
            ok()
        })
        .sync("pause", move |_, a| {
            n7.pause(a.u32(0)?);
            ok()
        })
        .sync("resume", move |_, a| {
            n8.resume(a.u32(0)?);
            ok()
        })
        .sync("setNoDelay", move |_, a| {
            n9.set_no_delay(a.u32(0)?, a.bool(1).unwrap_or(true));
            ok()
        })
        .sync("closeServer", move |_, a| {
            n10.close_server(a.u32(0)?);
            ok()
        })
        .sync("live", {
            let n = n11.clone();
            move |_, _| Ok(Value::Number(n.live() as f64))
        })
        .sync("carryAll", {
            let n = n11.clone();
            move |_, _| Ok(Value::Number(n.carry_all() as f64))
        })
        .sync("carry", {
            let n = n11.clone();
            move |_, a| Ok(Value::Bool(n.carry(a.u32(0)?)))
        })
        .sync("carries", {
            let n = n11.clone();
            move |_, a| Ok(Value::Bool(n.carries(&a.string(0)?)))
        })
        .sync("keep", {
            let n = n11.clone();
            move |_, a| Ok(Value::Bool(n.keep(a.u32(0)?, a.string(1)?)))
        })
        .sync("kept", {
            let n = n11.clone();
            move |_, a| Ok(Value::Number(n.kept(&a.string(0)?).unwrap_or(0).into()))
        })
        .sync("closeCarried", {
            let n = n11.clone();
            move |_, _| {
                n.close_carried();
                ok()
            }
        })
        .on_reset({
            let all = n11.clone();
            move || all.close_all()
        })
        .sync("setSink", move |cx, a| set_sink(cx, a, &n11.sink))
        .promise("lookup", |_, a, resolver| {
            let family = a.f64(1).unwrap_or(0.0) as u8;
            net::lookup(
                a.string(0)?,
                family,
                settle(resolver, |list: Vec<(String, u8)>| Value::Array(list.into_iter().map(|(address, f)| Value::Object(vec![("address".into(), address.into()), ("family".into(), u32::from(f).into())])).collect())),
            );
            Ok(())
        })
}

fn http_module(ws: ws::Ws) -> Module {
    let h = http::Http::new(ws);
    let c = |h: &http::Http| h.clone();
    let (h1, h2, h3, h4, h5, h6, h7, h8) = (c(&h), c(&h), c(&h), c(&h), c(&h), c(&h), c(&h), h);
    Module::new("http")
        .sync("serve", move |_, a| {
            let o = a.value(0)?;
            let (handle, port) = h1
                .serve(http::ServeOptions {
                    host: field_str(&o, "host").unwrap_or_else(|| "127.0.0.1".into()),
                    port: field_num(&o, "port").unwrap_or(0.0) as u16,
                    path: field_str(&o, "path"),
                    max_body_bytes: field_num(&o, "maxBodyBytes").map_or(128 << 20, |n| n as usize),
                    idle_timeout_s: field_num(&o, "idleTimeoutS").unwrap_or(10.0),
                })
                .map_err(err)?;
            Ok(Value::Object(vec![("handle".into(), handle.into()), ("port".into(), u32::from(port).into())]))
        })
        .sync("respond", move |_, a| {
            let body = match a.kind(3) {
                "undefined" | "null" => Vec::new(),
                _ => data(a, 3)?,
            };
            h2.respond(a.u32(0)?, a.f64(1)? as u16, &pairs(&a.value(2)?), body).map(|_| Value::Undefined).map_err(err)
        })
        .sync("respondHead", move |_, a| h3.respond_head(a.u32(0)?, a.f64(1)? as u16, &pairs(&a.value(2)?)).map(|_| Value::Undefined).map_err(err))
        .promise("respondChunk", move |_, a, resolver| {
            h4.respond_chunk(a.u32(0)?, data(a, 1)?, settle(resolver, |()| Value::Undefined));
            Ok(())
        })
        .sync("respondEnd", move |_, a| {
            h5.respond_end(a.u32(0)?);
            ok()
        })
        .sync("upgrade", move |_, a| {
            let max = if a.kind(2) == "number" { Some(a.f64(2)? as usize).filter(|m| *m > 0) } else { None };
            h6.upgrade(a.u32(0)?, a.opt_string(1)?.as_deref(), max).map(|h| Value::Number(h.into())).map_err(err)
        })
        .sync("close", move |_, a| {
            h7.close(a.u32(0)?, a.len() > 1 && a.bool(1).unwrap_or(false));
            ok()
        })
        .sync("live", {
            let h = h8.clone();
            move |_, _| Ok(Value::Number(h.live() as f64))
        })
        .sync("carryAll", {
            let h = h8.clone();
            move |_, _| Ok(Value::Number(h.carry_all() as f64))
        })
        .sync("carry", {
            let h = h8.clone();
            move |_, a| Ok(Value::Bool(h.carry(a.u32(0)?)))
        })
        .sync("closeCarried", {
            let h = h8.clone();
            move |_, _| {
                h.close_carried();
                ok()
            }
        })
        .sync("destroy", {
            let h = h8.clone();
            move |_, a| {
                h.destroy(a.u32(0)?);
                ok()
            }
        })
        .on_reset({
            let all = h8.clone();
            move || all.close_all()
        })
        .sync("setSink", move |cx, a| set_sink(cx, a, &h8.sink))
}

fn fetch_module() -> Module {
    let f = fetch::Fetch::default();
    let c = |f: &fetch::Fetch| f.clone();
    let (f1, f2, f3, f4, f5, f6, f7) = (c(&f), c(&f), c(&f), c(&f), c(&f), c(&f), f);
    let f4b = f4.clone();
    Module::new("fetch")
        .sync("start", move |_, a| {
            let r = a.value(0)?;
            let start = fetch::Start {
                url: field_str(&r, "url").unwrap_or_default(),
                method: field_str(&r, "method").unwrap_or_else(|| "GET".into()),
                headers: field(&r, "headers").map(pairs).unwrap_or_default(),
                body: field_data(&r, "body"),
                body_file: field_str(&r, "bodyFile"),
                streaming_body: field_bool(&r, "streamingBody"),
                redirect: match field_str(&r, "redirect").as_deref() {
                    Some("manual") => fetch::Redirect::Manual,
                    Some("error") => fetch::Redirect::Error,
                    _ => fetch::Redirect::Follow,
                },
                timeout_ms: field_num(&r, "timeoutMs"),
                proxy: match field_str(&r, "proxy").as_deref() {
                    None | Some("env") => fetch::Proxy::Env,
                    Some("none") => fetch::Proxy::None,
                    Some(u) => fetch::Proxy::Url(u.to_owned()),
                },
                decompress: !matches!(field(&r, "decompress"), Some(Value::Bool(false))),
                public_only: field_str(&r, "reach").as_deref() == Some("public"),
                pin: match field(&r, "pin") {
                    Some(v @ Value::Array(_)) => Some(strings(v).iter().map(|s| s.parse()).collect::<std::result::Result<Vec<std::net::IpAddr>, _>>().map_err(|_| JsError::type_error("pin holds an address that is not an IP"))?),
                    _ => None,
                },
            };
            f1.start(start).map(|h| Value::Number(h.into())).map_err(err)
        })
        .promise("sendBody", move |_, a, resolver| {
            f2.send_body(a.u32(0)?, data(a, 1)?, settle(resolver, |()| Value::Undefined));
            Ok(())
        })
        .sync("endBody", move |_, a| {
            f3.end_body(a.u32(0)?);
            ok()
        })
        .sync("pause", move |_, a| {
            f4.pause(a.u32(0)?);
            ok()
        })
        .sync("collect", move |_, a| {
            f4b.collect(a.u32(0)?);
            ok()
        })
        .sync("resume", move |_, a| {
            f5.resume(a.u32(0)?);
            ok()
        })
        .sync("abort", move |_, a| {
            f6.abort(a.u32(0)?);
            ok()
        })
        .sync("live", {
            let f = f7.clone();
            move |_, _| Ok(Value::Number(f.live() as f64))
        })
        .on_reset({
            let all = f7.clone();
            move || all.close_all()
        })
        .sync("setSink", move |cx, a| set_sink(cx, a, &f7.sink))
}

fn ws_module(w: ws::Ws) -> Module {
    let c = |w: &ws::Ws| w.clone();
    let (w1, w2, w3, w4, w5, w6, w7) = (c(&w), c(&w), c(&w), c(&w), c(&w), c(&w), w);
    Module::new("ws")
        .sync("open", move |_, a| {
            let protocols = strings(&a.value(1)?);
            let headers = if a.len() > 2 { pairs(&a.value(2)?) } else { Vec::new() };
            w1.open(&a.string(0)?, protocols, headers).map(|h| Value::Number(h.into())).map_err(err)
        })
        .sync("send", move |_, a| {
            let h = a.u32(0)?;
            if a.kind(1) == "string" {
                w2.send_text(h, a.string(1)?);
            } else {
                w2.send_binary(h, a.bytes(1)?.to_vec());
            }
            ok()
        })
        .sync("close", move |_, a| {
            w3.close(a.u32(0)?, a.f64(1).unwrap_or(1000.0) as u16, a.opt_string(2)?.unwrap_or_default());
            ok()
        })
        .sync("bufferedAmount", move |_, a| Ok(Value::Number(w4.buffered_amount(a.u32(0)?) as f64)))
        .sync("terminate", {
            let w = w6.clone();
            move |_, a| {
                w.terminate(a.u32(0)?);
                ok()
            }
        })
        .sync("keepalive", move |_, a| {
            let keepalive = ws::Keepalive {
                interval_ms: a.f64(1)?.clamp(0.0, 2_147_483_647.0) as u64,
                text: a.opt_string(2)?.unwrap_or_default(),
                pong: a.opt_string(3)?,
                silence_ms: if a.kind(4) == "number" { a.f64(4)?.clamp(0.0, 2_147_483_647.0) as u64 } else { 0 },
            };
            w5.keepalive(a.u32(0)?, keepalive);
            ok()
        })
        .sync("autoReply", move |_, a| {
            w7.auto_reply(a.u32(0)?, a.string(1)?, a.opt_string(2)?);
            ok()
        })
        .sync("live", {
            let w = w6.clone();
            move |_, _| Ok(Value::Number(w.live() as f64))
        })
        .sync("carry", {
            let w = w6.clone();
            move |_, a| Ok(Value::Bool(w.carry(a.u32(0)?)))
        })
        .sync("droppable", {
            let w = w6.clone();
            move |_, a| {
                w.droppable(a.u32(0)?);
                ok()
            }
        })
        .sync("adopt", {
            let w = w6.clone();
            move |_, a| Ok(Value::Bool(w.adopt(a.u32(0)?)))
        })
        .sync("closeCarried", {
            let w = w6.clone();
            move |_, _| {
                w.close_carried();
                ok()
            }
        })
        .on_reset({
            let all = w6.clone();
            move || all.close_all()
        })
        .sync("setSink", move |cx, a| set_sink(cx, a, &w6.sink))
}

