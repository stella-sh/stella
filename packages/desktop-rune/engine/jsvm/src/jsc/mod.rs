mod ffi;

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::{CStr, CString, c_char, c_void};
use std::rc::Rc;
use std::sync::{Arc, Once};
use std::time::Duration;

use ffi::*;

use crate::host::{Config, DeferredId, FnId, HostHandle, Msg};
use crate::value::{Args, Cx, CxShared, JsError, Module, NativeFn, Resolver, Value};
use crate::{Code, Failure, HeapStats, Vm};

struct State {
    vm: *mut SjVm,
    generation: u32,
    cache: Option<std::sync::Arc<crate::cache::BytecodeCache>>,
    fns: RefCell<Slots>,
    deferreds: RefCell<HashMap<u32, Enc>>,
    next_deferred: RefCell<u32>,
    cx: RefCell<Option<CxShared>>,
}

#[derive(Default)]
struct Slots {
    items: Vec<Option<Enc>>,
    free: Vec<u32>,
}

impl Slots {
    fn insert(&mut self, v: Enc) -> u32 {
        match self.free.pop() {
            Some(i) => {
                self.items[i as usize] = Some(v);
                i
            }
            None => {
                self.items.push(Some(v));
                (self.items.len() - 1) as u32
            }
        }
    }
    fn get(&self, i: u32) -> Option<Enc> {
        self.items.get(i as usize).copied().flatten()
    }
    fn take(&mut self, i: u32) -> Option<Enc> {
        let v = self.items.get_mut(i as usize).and_then(Option::take);
        if v.is_some() {
            self.free.push(i);
        }
        v
    }
}

struct Entry {
    state: *const State,
    module: Arc<Module>,
    index: usize,
}

struct Builtin {
    state: *const State,
    kind: u8,
}

const LOAD_UNIT: u8 = 0;
const GC: u8 = 1;
const HEAP_STATS: u8 = 2;
const ON_REJECTION: u8 = 3;
const ASYNC_GET: u8 = 4;
const ASYNC_SET: u8 = 5;

#[expect(clippy::vec_box, reason = "JSC keeps raw pointers to each entry, so entries must not move")]
pub struct Jsc {
    vm: *mut SjVm,
    state: Rc<State>,
    entries: Vec<Box<Entry>>,
    builtins: Vec<Box<Builtin>>,
    wake: Option<Box<HostHandle>>,
    over_limit: bool,
    ran_js: bool,
    jit_deferred: Option<BusyWindow>,
}

/// JS time within the current second, while JIT tier-up is deferred.
struct BusyWindow {
    start: std::time::Instant,
    busy: Duration,
}

/// After an idle collection drops all compiled code, JS that runs while idle (clocks, periodic renders) stays in the
/// interpreter instead of compiling again on the JIT's helper threads; this much JS within a second ends the deferral. A
/// generation that has not run JS yet is booting, not idle, so collecting it leaves the JIT alone.
const IDLE_JIT_DEFERRAL: f64 = 1000.0;
const BUSY_PER_SECOND: Duration = Duration::from_millis(20);

static INIT: Once = Once::new();

fn note(phase: &CStr, detail: &str) {
    // SAFETY: both pointers are valid for the call; the shim copies them into its crash note.
    unsafe { sj_note(phase.as_ptr(), detail.as_ptr(), detail.len()) };
}

fn options(config: &Config) -> String {
    let mut o = vec![
        "heapGrowthSteepnessFactor=1.0".to_string(),
        "heapGrowthMaxIncrease=2.0".into(),
        "largeHeapSize=8388608".into(),
        "useWarmUpMarkedBlocks=false".into(),
        "useJITCage=false".into(),
        format!("forceRAMSize={}", u64::from(config.max_heap_mb.max(64)) << 20),
    ];
    if !config.jit_enabled() {
        o.push("useJIT=false".into());
    }
    if let Ok(extra) = std::env::var("STELLA_JSC_OPTIONS") {
        o.extend(extra.split(|c: char| c == ',' || c.is_whitespace()).filter(|s| !s.is_empty()).map(str::to_owned));
    }
    o.join(" ")
}

unsafe extern "C" fn sink_string(ctx: *mut c_void, p: *const c_char, len: usize) {
    // SAFETY: `ctx` is the `Vec<u8>` passed by `State::read`; JSC hands `len` bytes at `p`.
    let out = unsafe { &mut *(ctx as *mut Vec<u8>) };
    if len > 0 {
        out.extend_from_slice(unsafe { std::slice::from_raw_parts(p as *const u8, len) });
    }
}

unsafe extern "C" fn wake_loop(ctx: *mut c_void) {
    // SAFETY: `ctx` is the boxed `HostHandle` owned by the `Jsc` that registered it.
    let host = unsafe { &*(ctx as *const HostHandle) };
    host.send(Msg::Run(Box::new(|_| {})));
}

unsafe extern "C" fn free_bytes(_data: *mut c_void, ctx: *mut c_void) {
    // SAFETY: `ctx` is the `Box<BytesOwner>` leaked in `State::buffer`.
    drop(unsafe { Box::from_raw(ctx as *mut BytesOwner) });
}

enum BytesOwner {
    Vec(#[allow(dead_code)] Vec<u8>),
    Shared(#[allow(dead_code)] Arc<[u8]>),
    I32(#[allow(dead_code)] Vec<i32>),
    F64(#[allow(dead_code)] Vec<f64>),
}

impl BytesOwner {
    fn raw(&self) -> (*mut c_void, usize) {
        match self {
            BytesOwner::Vec(v) => (v.as_ptr() as *mut c_void, v.len()),
            BytesOwner::Shared(s) => (s.as_ptr() as *mut c_void, s.len()),
            BytesOwner::I32(v) => (v.as_ptr() as *mut c_void, v.len() * 4),
            BytesOwner::F64(v) => (v.as_ptr() as *mut c_void, v.len() * 8),
        }
    }
}

/// Rewrites JSC's `fn@url:line:col` frames as `at fn (url:line:col)` so stacks read like the rest of Stella's.
fn node_stack(name: &str, message: &str, stack: &str) -> String {
    let mut out = format!("{name}: {message}");
    for line in stack.lines().map(str::trim).filter(|l| !l.is_empty()) {
        match line.split_once('@') {
            Some(("", loc)) => out.push_str(&format!("\n    at {loc}")),
            Some((f, loc)) => out.push_str(&format!("\n    at {f} ({loc})")),
            None => out.push_str(&format!("\n    at {line}")),
        }
    }
    out
}

impl State {
    fn undefined(&self) -> Enc {
        unsafe { sj_undefined() }
    }

    fn take(&self) -> JsError {
        if unsafe { sj_terminating(self.vm) } {
            return JsError::new("JavaScript execution terminated");
        }
        let e = unsafe { sj_take_exception(self.vm) };
        self.error_of(e)
    }

    /// A native's failure: its error thrown into JS, or, once the VM is terminating, the termination left pending.
    fn fail(&self, e: &JsError, out: *mut Enc) -> i32 {
        if unsafe { sj_terminating(self.vm) } {
            return 2;
        }
        unsafe { *out = self.error(e) };
        1
    }

    fn check(&self, status: i32) -> Result<(), JsError> {
        if status == 0 { Ok(()) } else { Err(self.take()) }
    }

    fn read(&self, v: Enc) -> Result<String, JsError> {
        let mut buf = Vec::new();
        self.check(unsafe { sj_to_utf8(self.vm, v, sink_string, &mut buf as *mut Vec<u8> as *mut c_void) })?;
        String::from_utf8(buf).map_err(|_| JsError::new("invalid UTF-8"))
    }

    fn get(&self, obj: Enc, key: &str) -> Result<Enc, JsError> {
        let mut out = 0;
        self.check(unsafe { sj_get(self.vm, obj, key.as_ptr(), key.len(), &mut out) })?;
        Ok(out)
    }

    fn set(&self, obj: Enc, key: &str, v: Enc) -> Result<(), JsError> {
        self.check(unsafe { sj_set(self.vm, obj, key.as_ptr(), key.len(), v) })
    }

    fn string(&self, s: &str) -> Enc {
        unsafe { sj_string(self.vm, s.as_ptr(), s.len()) }
    }

    fn error_of(&self, e: Enc) -> JsError {
        let kind = unsafe { sj_kind(e) };
        if kind != K_OBJECT && kind != K_FUNCTION {
            return JsError::new(self.read(e).unwrap_or_else(|_| "(unprintable exception)".into()));
        }
        let prop = |name: &str| -> Option<Value> {
            let v = match self.get(e, name) {
                Ok(v) => v,
                Err(_) => return None,
            };
            match unsafe { sj_kind(v) } {
                K_UNDEFINED => None,
                K_STRING => self.read(v).ok().map(Value::String),
                K_NUMBER => {
                    let mut n = 0.0;
                    unsafe { sj_as_number(v, &mut n) };
                    Some(Value::Number(n))
                }
                _ => self.read(v).ok().map(Value::String),
            }
        };
        let text = |v: Option<Value>| match v {
            Some(Value::String(s)) => Some(s),
            Some(Value::Number(n)) => Some(n.to_string()),
            _ => None,
        };
        let Some(message) = text(prop("message")) else {
            return JsError::new(self.read(e).unwrap_or_else(|_| "(unprintable exception)".into()));
        };
        let name = text(prop("name")).unwrap_or_else(|| "Error".into());
        let mut raw = text(prop("stack")).unwrap_or_default();
        if raw.trim().is_empty()
            && let Some(url) = text(prop("sourceURL"))
        {
            raw = format!("{url}:{}:{}", text(prop("line")).unwrap_or_default(), text(prop("column")).unwrap_or_default());
        }
        let stack = (!raw.trim().is_empty()).then(|| node_stack(&name, &message, &raw));
        let mut props = Vec::new();
        for key in ["code", "errno", "syscall", "path", "dest"] {
            if let Some(v) = prop(key) {
                props.push((key.to_owned(), v));
            }
        }
        JsError { name, message, stack, props }
    }

    fn error(&self, e: &JsError) -> Enc {
        let kind = match e.name.as_str() {
            "TypeError" => ERR_TYPE,
            "RangeError" => ERR_RANGE,
            "SyntaxError" => ERR_SYNTAX,
            _ => ERR_ERROR,
        };
        let err = unsafe { sj_error(self.vm, kind, e.message.as_ptr(), e.message.len()) };
        if kind == ERR_ERROR && e.name != "Error" {
            let _ = self.set(err, "name", self.string(&e.name));
        }
        for (k, v) in &e.props {
            if let Ok(v) = self.to_js(v.clone()) {
                let _ = self.set(err, k, v);
            }
        }
        let header = if e.message.is_empty() { e.name.clone() } else { format!("{}: {}", e.name, e.message) };
        let stack = match &e.stack {
            Some(s) if !s.is_empty() => Some(if s.starts_with(&header) { s.clone() } else { format!("{header}\n{s}") }),
            _ => match self.get(err, "stack").ok().filter(|s| unsafe { sj_kind(*s) } == K_STRING).and_then(|s| self.read(s).ok()) {
                Some(own) if !own.is_empty() && !own.starts_with(&header) => Some(match own.split_once('\n') {
                    Some((_, frames)) => format!("{header}\n{frames}"),
                    None => header,
                }),
                Some(own) if !own.is_empty() => None,
                _ => Some(header),
            },
        };
        if let Some(stack) = stack {
            let _ = self.set(err, "stack", self.string(&stack));
        }
        err
    }

    fn keep_fn(&self, f: Enc) -> FnId {
        unsafe { sj_protect(self.vm, f) };
        FnId { generation: self.generation, slot: self.fns.borrow_mut().insert(f) }
    }

    fn buffer(&self, owner: BytesOwner) -> Enc {
        let (ptr, len) = owner.raw();
        if len == 0 {
            return unsafe { sj_array_buffer(self.vm, std::ptr::null_mut(), 0, None, std::ptr::null_mut()) };
        }
        let ctx = Box::into_raw(Box::new(owner)) as *mut c_void;
        unsafe { sj_array_buffer(self.vm, ptr, len, Some(free_bytes), ctx) }
    }

    fn typed(&self, owner: BytesOwner, ty: i32, size: usize) -> Enc {
        let count = owner.raw().1 / size;
        let ab = self.buffer(owner);
        unsafe { sj_typed_array(self.vm, ty, ab, count) }
    }

    fn to_js(&self, v: Value) -> Result<Enc, JsError> {
        let vm = self.vm;
        Ok(match v {
            Value::Undefined => self.undefined(),
            Value::Null => unsafe { sj_null() },
            Value::Bool(b) => unsafe { sj_bool(b) },
            Value::Number(n) => unsafe { sj_number(n) },
            Value::String(s) => self.string(&s),
            Value::Bytes(b) => self.buffer(BytesOwner::Vec(b)),
            Value::Shared(b) => self.buffer(BytesOwner::Shared(b)),
            Value::U8Array(b) => self.typed(BytesOwner::Vec(b), TYPED_U8, 1),
            Value::I32Array(b) => self.typed(BytesOwner::I32(b), TYPED_I32, 4),
            Value::F64Array(b) => self.typed(BytesOwner::F64(b), TYPED_F64, 8),
            Value::BigInt(n) => unsafe { sj_bigint(vm, n) },
            Value::Object(props) => {
                let obj = unsafe { sj_object(vm) };
                for (k, v) in props {
                    let v = self.to_js(v)?;
                    self.set(obj, &k, v)?;
                }
                obj
            }
            Value::Rows { columns, rows } => {
                let arr = unsafe { sj_array(vm, rows.len() as u32) };
                for (i, row) in rows.into_iter().enumerate() {
                    let obj = unsafe { sj_object(vm) };
                    for (key, v) in columns.iter().zip(row) {
                        let v = self.to_js(v)?;
                        self.set(obj, key, v)?;
                    }
                    self.check(unsafe { sj_set_index(vm, arr, i as u32, obj) })?;
                }
                arr
            }
            Value::Array(items) => {
                let arr = unsafe { sj_array(vm, items.len() as u32) };
                for (i, item) in items.into_iter().enumerate() {
                    let v = self.to_js(item)?;
                    self.check(unsafe { sj_set_index(vm, arr, i as u32, v) })?;
                }
                arr
            }
            Value::Json(s) => {
                let mut out = 0;
                self.check(unsafe { sj_json_parse(vm, s.as_ptr(), s.len(), &mut out) })?;
                out
            }
            Value::Function(f) => {
                if f.generation != self.generation {
                    return Err(JsError::new("function from an earlier VM"));
                }
                self.fns.borrow().get(f.slot).ok_or_else(|| JsError::new("released function"))?
            }
        })
    }

    fn bytes_of(&self, v: Enc, pins: Option<&RefCell<Vec<*mut c_void>>>) -> Option<&'static mut [u8]> {
        let (mut ptr, mut len, mut pinned) = (std::ptr::null_mut(), 0usize, std::ptr::null_mut::<c_void>());
        let pin_out = if pins.is_some() { &mut pinned as *mut *mut c_void } else { std::ptr::null_mut() };
        if !unsafe { sj_bytes(v, &mut ptr, &mut len, pin_out) } {
            return None;
        }
        if let Some(pins) = pins.filter(|_| !pinned.is_null()) {
            pins.borrow_mut().push(pinned);
        }
        if ptr.is_null() || len == 0 {
            return Some(&mut []);
        }
        // SAFETY: a copied value is read before JS runs again; a borrowed argument's buffer is pinned (JS cannot detach or
        // transfer it) and referenced until the native call returns.
        Some(unsafe { std::slice::from_raw_parts_mut(ptr, len) })
    }

    fn value_of(&self, v: Enc, depth: u32) -> Result<Value, JsError> {
        if depth > 64 {
            return Err(JsError::range_error("argument nests too deeply"));
        }
        let vm = self.vm;
        Ok(match unsafe { sj_kind(v) } {
            K_UNDEFINED => Value::Undefined,
            K_NULL => Value::Null,
            K_BOOL => {
                let mut b = false;
                unsafe { sj_as_bool(v, &mut b) };
                Value::Bool(b)
            }
            K_NUMBER => {
                let mut n = 0.0;
                unsafe { sj_as_number(v, &mut n) };
                Value::Number(n)
            }
            K_STRING => Value::String(self.read(v)?),
            K_FUNCTION => Value::Function(self.keep_fn(v)),
            K_BIGINT => {
                let mut n = 0i64;
                unsafe { sj_bigint_i64(v, &mut n) };
                Value::BigInt(n)
            }
            K_BYTES => Value::Bytes(self.bytes_of(v, None).map(|b| b.to_vec()).unwrap_or_default()),
            K_ARRAY => {
                let mut len = 0u32;
                self.check(unsafe { sj_length(vm, v, &mut len) })?;
                crate::value::check_arg_len(len)?;
                let mut items = Vec::with_capacity(crate::value::reserve_for(len));
                for i in 0..len {
                    let mut item = 0;
                    self.check(unsafe { sj_get_index(vm, v, i, &mut item) })?;
                    items.push(self.value_of(item, depth + 1)?);
                }
                Value::Array(items)
            }
            K_OBJECT => {
                let mut keys = 0;
                self.check(unsafe { sj_keys(vm, v, &mut keys) })?;
                let mut len = 0u32;
                self.check(unsafe { sj_length(vm, keys, &mut len) })?;
                crate::value::check_arg_len(len)?;
                let mut props = Vec::with_capacity(crate::value::reserve_for(len));
                for i in 0..len {
                    let (mut key, mut item) = (0, 0);
                    self.check(unsafe { sj_get_index(vm, keys, i, &mut key) })?;
                    self.check(unsafe { sj_get_value(vm, v, key, &mut item) })?;
                    props.push((self.read(key)?, self.value_of(item, depth + 1)?));
                }
                Value::Object(props)
            }
            _ => Value::Undefined,
        })
    }

    fn new_deferred(&self) -> (u32, Enc) {
        let promise = unsafe { sj_promise(self.vm) };
        unsafe { sj_protect(self.vm, promise) };
        let mut next = self.next_deferred.borrow_mut();
        *next = next.wrapping_add(1);
        self.deferreds.borrow_mut().insert(*next, promise);
        (*next, promise)
    }

    fn settle(&self, id: u32, r: Result<Value, JsError>) -> Result<(), JsError> {
        let Some(promise) = self.deferreds.borrow_mut().remove(&id) else { return Ok(()) };
        let (value, reject) = match r {
            Ok(v) => match self.to_js(v) {
                Ok(v) => (v, false),
                Err(e) => (self.error(&e), true),
            },
            Err(e) => (self.error(&e), true),
        };
        let status = unsafe { sj_settle(self.vm, promise, value, reject) };
        unsafe { sj_unprotect(self.vm, promise) };
        self.check(status)
    }

    fn heap(&self) -> HeapStats {
        let mut h = [0f64; 5];
        unsafe { sj_heap(self.vm, h.as_mut_ptr()) };
        HeapStats { allocated: h[0] as u64, heap_size: h[1] as u64, va: h[1] as u64, malloc_estimate: h[2] as u64 + h[4] as u64, collections: 0 }
    }
}

struct JscArgs<'a> {
    state: &'a State,
    argv: &'a [Enc],
    pins: RefCell<Vec<*mut c_void>>,
}

impl Drop for JscArgs<'_> {
    fn drop(&mut self) {
        for p in self.pins.get_mut().drain(..) {
            unsafe { sj_unpin(p) };
        }
    }
}

const KINDS: [&str; 11] = ["undefined", "null", "boolean", "number", "string", "symbol", "object", "function", "bigint", "array", "bytes"];

impl JscArgs<'_> {
    fn arg(&self, i: usize) -> Result<Enc, JsError> {
        self.argv.get(i).copied().ok_or_else(|| JsError::type_error(format!("missing argument {i}")))
    }
    fn kind_of(&self, i: usize) -> i32 {
        self.argv.get(i).map_or(K_UNDEFINED, |&v| unsafe { sj_kind(v) })
    }
}

impl Args for JscArgs<'_> {
    fn len(&self) -> usize {
        self.argv.len()
    }
    fn kind(&self, i: usize) -> &'static str {
        KINDS.get(self.kind_of(i) as usize).copied().unwrap_or("object")
    }
    fn f64(&self, i: usize) -> Result<f64, JsError> {
        let mut n = 0.0;
        if unsafe { sj_as_number(self.arg(i)?, &mut n) } { Ok(n) } else { Err(JsError::type_error(format!("argument {i} must be a number"))) }
    }
    fn bool(&self, i: usize) -> Result<bool, JsError> {
        let mut b = false;
        if unsafe { sj_as_bool(self.arg(i)?, &mut b) } { Ok(b) } else { Err(JsError::type_error(format!("argument {i} must be a boolean"))) }
    }
    fn string(&self, i: usize) -> Result<String, JsError> {
        if self.kind_of(i) != K_STRING {
            return Err(JsError::type_error(format!("argument {i} must be a string")));
        }
        self.state.read(self.arg(i)?)
    }
    fn bytes(&self, i: usize) -> Result<&[u8], JsError> {
        self.state.bytes_of(self.arg(i)?, Some(&self.pins)).map(|b| &*b).ok_or_else(|| JsError::type_error(format!("argument {i} must be a Uint8Array or ArrayBuffer")))
    }
    fn bytes_mut(&self, i: usize) -> Result<&mut [u8], JsError> {
        self.state.bytes_of(self.arg(i)?, Some(&self.pins)).ok_or_else(|| JsError::type_error(format!("argument {i} must be a Uint8Array or ArrayBuffer")))
    }
    fn bigint(&self, i: usize) -> Result<i64, JsError> {
        match self.state.value_of(self.arg(i)?, 0)? {
            Value::BigInt(n) => Ok(n),
            Value::Number(n) if n.fract() == 0.0 => Ok(n as i64),
            _ => Err(JsError::type_error(format!("argument {i} must be a bigint"))),
        }
    }
    fn prop(&self, i: usize, name: &str) -> Result<Value, JsError> {
        let k = self.kind_of(i);
        if k != K_OBJECT && k != K_ARRAY && k != K_BYTES {
            return Ok(Value::Undefined);
        }
        let v = self.state.get(self.arg(i)?, name)?;
        self.state.value_of(v, 0)
    }
    fn json(&self, i: usize) -> Result<String, JsError> {
        let mut buf = Vec::new();
        match unsafe { sj_json_stringify(self.state.vm, self.arg(i)?, sink_string, &mut buf as *mut Vec<u8> as *mut c_void) } {
            0 => String::from_utf8(buf).map_err(|_| JsError::new("invalid UTF-8")),
            2 => Err(JsError::type_error(format!("argument {i} is not JSON-serializable"))),
            _ => Err(self.state.take()),
        }
    }
    fn function(&self, i: usize) -> Result<FnId, JsError> {
        if self.kind_of(i) != K_FUNCTION {
            return Err(JsError::type_error(format!("argument {i} must be a function")));
        }
        Ok(self.state.keep_fn(self.arg(i)?))
    }
    fn value(&self, i: usize) -> Result<Value, JsError> {
        match self.argv.get(i) {
            Some(&v) => self.state.value_of(v, 0),
            None => Ok(Value::Undefined),
        }
    }
}

fn args_of<'a>(argc: usize, argv: *const Enc) -> &'a [Enc] {
    if argc == 0 || argv.is_null() {
        return &[];
    }
    // SAFETY: JSC passes `argc` argument slots of the current call frame, alive for the call.
    unsafe { std::slice::from_raw_parts(argv, argc) }
}

unsafe extern "C" fn trampoline(data: *mut c_void, _vm: *mut SjVm, argc: usize, argv: *const Enc, out: *mut Enc) -> i32 {
    // SAFETY: `data` is the `Entry` registered with this function, alive as long as the VM.
    let entry = unsafe { &*(data as *const Entry) };
    let state = unsafe { &*entry.state };
    let args = JscArgs { state, argv: args_of(argc, argv), pins: RefCell::new(Vec::new()) };
    let shared = state.cx.borrow().clone().expect("modules installed");
    let heap = || state.heap();
    let mut cx = Cx { shared: &shared, heap: &heap };
    let f = &entry.module.functions[entry.index].1;
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match f {
        NativeFn::Sync(f) => f(&mut cx, &args).and_then(|v| state.to_js(v)),
        NativeFn::Task(f) => {
            let job = f(&mut cx, &args)?;
            let (slot, promise) = state.new_deferred();
            crate::value::run_task(&shared.host, DeferredId { generation: state.generation, slot }, job);
            Ok(promise)
        }
        NativeFn::Promise(f) => {
            let (slot, promise) = state.new_deferred();
            let resolver = Resolver { host: shared.host.clone(), id: DeferredId { generation: state.generation, slot }, done: false };
            if let Err(e) = f(&mut cx, &args, resolver) {
                state.settle(slot, Err(e))?;
            }
            Ok(promise)
        }
    }));
    let r = match result {
        Ok(r) => r,
        Err(_) => Err(JsError::new(format!("native {}.{} panicked", entry.module.name, entry.module.functions[entry.index].0))),
    };
    match r {
        Ok(v) => {
            unsafe { *out = v };
            0
        }
        Err(e) => state.fail(&e, out),
    }
}

unsafe extern "C" fn builtin(data: *mut c_void, _vm: *mut SjVm, argc: usize, argv: *const Enc, out: *mut Enc) -> i32 {
    // SAFETY: `data` is the `Builtin` registered with this function, alive as long as the VM.
    let b = unsafe { &*(data as *const Builtin) };
    let state = unsafe { &*b.state };
    let argv = args_of(argc, argv);
    let args = JscArgs { state, argv, pins: RefCell::new(Vec::new()) };
    if b.kind == LOAD_UNIT {
        return match load_unit(state, &args) {
            Ok(Some(v)) => {
                unsafe { *out = v };
                0
            }
            Ok(None) => 2,
            Err(e) => state.fail(&e, out),
        };
    }
    let r: Result<Enc, JsError> = (|| match b.kind {
        GC => {
            unsafe { sj_collect(state.vm, false) };
            Ok(state.undefined())
        }
        HEAP_STATS => {
            let mut h = [0f64; 5];
            unsafe { sj_heap(state.vm, h.as_mut_ptr()) };
            state.to_js(Value::Json(format!("{{\"allocated\":{},\"heapSize\":{},\"va\":{},\"malloc\":{},\"external\":{},\"objects\":{},\"icu\":{}}}", h[0], h[1], h[1], h[2], h[2], h[3], h[4])))
        }
        ON_REJECTION => {
            if args.kind(0) != "function" {
                return Err(JsError::type_error("argument 0 must be a function"));
            }
            state.check(unsafe { sj_on_unhandled_rejection(state.vm, args.arg(0)?) })?;
            Ok(state.undefined())
        }
        ASYNC_GET => Ok(unsafe { sj_async_context_get(state.vm) }),
        ASYNC_SET => {
            unsafe { sj_async_context_set(state.vm, argv.first().copied().unwrap_or_else(|| state.undefined())) };
            Ok(state.undefined())
        }
        _ => Ok(state.undefined()),
    })();
    match r {
        Ok(v) => {
            unsafe { *out = v };
            0
        }
        Err(e) => state.fail(&e, out),
    }
}

fn init(config: &Config) {
    INIT.call_once(|| {
        let opts = CString::new(options(config)).unwrap_or_default();
        if !unsafe { sj_init(opts.as_ptr()) } {
            eprintln!("[js] JSC rejected some options: {}", opts.to_string_lossy());
        }
    });
}

/// A unit's program bytecode, encoded by a VM of the calling thread's own (made on first use, gone with the thread).
pub(crate) fn bytecode(source: &[u8], url: &str) -> Result<Vec<u8>, JsError> {
    init(&Config::default());
    let mut out = Vec::new();
    let failed = unsafe { sj_bytecode(source.as_ptr(), source.len(), url.as_ptr(), url.len(), sink_string, &mut out as *mut Vec<u8> as *mut c_void) } != 0;
    if failed { Err(JsError::new(format!("{url}: {}", String::from_utf8_lossy(&out)))) } else { Ok(out) }
}

unsafe extern "C" fn release_slice(ctx: *mut c_void) {
    // SAFETY: `ctx` is a boxed `Slice` `load_unit` handed JSC with its bytes; JSC releases each once.
    drop(unsafe { Box::from_raw(ctx as *mut crate::cache::Slice) });
}

/// Evaluates one unit from source: the source given, or the one the unit cache holds under its key (mapped; an ASCII
/// source is used in place, with the VM bytecode stored beside it when there is one); `Ok(None)` leaves the unit's own
/// exception pending so it is rethrown as is.
fn load_unit(state: &State, args: &JscArgs) -> Result<Option<Enc>, JsError> {
    let key = args.opt_string(0)?;
    let url = args.string(1)?;
    note(c"load", &url);
    let owned;
    let given: &[u8] = match args.kind(2) {
        "string" => {
            owned = args.string(2)?;
            owned.as_bytes()
        }
        "undefined" | "null" => &[],
        _ => args.bytes(2)?,
    };
    let cached = match (&state.cache, &key) {
        (Some(cache), Some(key)) if given.is_empty() => cache.find(Some(key), &[]).or_else(|| cache.recover(Some(key), &url)),
        _ => None,
    };
    let source = match &cached {
        Some(slice) => slice.bytes(),
        None if given.is_empty() => return Err(JsError::new(format!("no source for {url}")).with("code", "ENOUNIT")),
        None => given,
    };
    if cached.is_none()
        && let (Some(cache), Some(_)) = (&state.cache, &key)
    {
        cache.fill_later((key.clone(), url.clone(), given.to_vec()));
    }
    let bytecode = match (&state.cache, &key, &cached) {
        (Some(cache), Some(key), Some(_)) => cache.vm_bytecode(key),
        _ => None,
    };
    let mut result = 0;
    let failed = if cached.is_none() && bytecode.is_none() {
        unsafe { sj_eval(state.vm, source.as_ptr(), source.len(), url.as_ptr(), url.len(), &mut result) }
    } else {
        let held = |slice: Option<crate::cache::Slice>| match slice {
            Some(s) => (s.bytes().as_ptr(), s.len, Some(release_slice as unsafe extern "C" fn(*mut c_void)), Box::into_raw(Box::new(s)) as *mut c_void),
            None => (std::ptr::null(), 0, None, std::ptr::null_mut()),
        };
        let (src, src_len, release_src, src_held) = match cached.clone().filter(|s| s.bytes().is_ascii()) {
            Some(s) => held(Some(s)),
            None => (source.as_ptr(), source.len(), None, std::ptr::null_mut()),
        };
        let (bc, bc_len, release_bc, bc_held) = held(bytecode);
        unsafe { sj_eval_unit(state.vm, src, src_len, release_src, src_held, url.as_ptr(), url.len(), bc, bc_len, release_bc, bc_held, &mut result) }
    };
    if failed != 0 {
        return Ok(None);
    }
    Ok(Some(result))
}

/// Drops the engine binary's resident code pages; they fault back in from the file when next used.
fn page_out_text() {
    #[cfg(target_os = "linux")]
    {
        let Ok(exe) = std::fs::read_link("/proc/self/exe") else { return };
        let exe = exe.to_string_lossy().into_owned();
        let Ok(maps) = std::fs::read_to_string("/proc/self/maps") else { return };
        for line in maps.lines() {
            let mut parts = line.split_whitespace();
            let (Some(range), Some(perms)) = (parts.next(), parts.next()) else { continue };
            if perms != "r-xp" || !line.ends_with(exe.as_str()) {
                continue;
            }
            let Some((a, b)) = range.split_once('-') else { continue };
            let (Ok(a), Ok(b)) = (usize::from_str_radix(a, 16), usize::from_str_radix(b, 16)) else { continue };
            unsafe extern "C" {
                fn madvise(addr: *mut c_void, len: usize, advice: i32) -> i32;
            }
            const MADV_PAGEOUT: i32 = 21;
            // SAFETY: a file-backed, read-only executable mapping of this process; PAGEOUT only drops clean pages.
            unsafe { madvise(a as *mut c_void, b - a, MADV_PAGEOUT) };
        }
    }
}

/// The thread's JavaScriptCore VM outlives its generations and goes with the thread.
struct ThreadVm;

impl Drop for ThreadVm {
    fn drop(&mut self) {
        unsafe { sj_thread_exit() };
    }
}

thread_local! {
    static THREAD_VM: ThreadVm = const { ThreadVm };
}

impl Jsc {
    pub fn create(config: &Config, generation: u32, cache: Option<std::sync::Arc<crate::cache::BytecodeCache>>) -> Result<Jsc, String> {
        init(config);
        note(c"create", "");
        THREAD_VM.with(|_| ());
        let vm = unsafe { sj_create() };
        if vm.is_null() {
            return Err("JavaScriptCore could not create a context".into());
        }
        unsafe { sj_set_heap_limit(vm, (config.max_heap_mb.max(64) as usize) << 20) };
        let state = Rc::new(State {
            vm,
            generation,
            cache,
            fns: RefCell::new(Slots::default()),
            deferreds: RefCell::new(HashMap::new()),
            next_deferred: RefCell::new(0),
            cx: RefCell::new(None),
        });
        Ok(Jsc { vm, state, entries: Vec::new(), builtins: Vec::new(), wake: None, over_limit: false, ran_js: false, jit_deferred: None })
    }

    fn entry_call<R>(&mut self, f: impl FnOnce(&State) -> Result<R, JsError>) -> Result<R, Failure> {
        let over_limit = || Failure::Oom("the JavaScript heap stayed over its limit after a full collection".into());
        if self.over_limit || unsafe { sj_take_over_limit(self.vm) } {
            self.over_limit = true;
            return Err(over_limit());
        }
        let s = self.state.clone();
        self.ran_js = true;
        let started = self.jit_deferred.is_some().then(std::time::Instant::now);
        unsafe { sj_lock(self.vm) };
        let r = f(&s);
        if let (Some(t), Some(w)) = (started, self.jit_deferred.as_mut()) {
            if t.duration_since(w.start) >= Duration::from_secs(1) {
                *w = BusyWindow { start: t, busy: Duration::ZERO };
            }
            w.busy += t.elapsed();
            if w.busy >= BUSY_PER_SECOND {
                unsafe { sj_defer_jit(self.vm, 1.0) };
                self.jit_deferred = None;
            }
        }
        unsafe { sj_unlock(self.vm) };
        if unsafe { sj_take_over_limit(self.vm) } {
            self.over_limit = true;
            return Err(over_limit());
        }
        r.map_err(Failure::Js)
    }
}

impl Vm for Jsc {
    fn engine(&self) -> &'static str {
        "jsc"
    }

    fn install(&mut self, modules: &[Arc<Module>], cx: CxShared) -> Result<(), Failure> {
        let wake = Box::new(cx.host.clone());
        unsafe { sj_set_wake(Some(wake_loop), &*wake as *const HostHandle as *mut c_void) };
        self.wake = Some(wake);
        *self.state.cx.borrow_mut() = Some(cx);
        let state_ptr = Rc::as_ptr(&self.state);
        let mut entries = Vec::new();
        let builtins: Vec<Box<Builtin>> = [LOAD_UNIT, GC, HEAP_STATS, ON_REJECTION, ASYNC_GET, ASYNC_SET].into_iter().map(|kind| Box::new(Builtin { state: state_ptr, kind })).collect();
        for m in modules {
            for index in 0..m.functions.len() {
                entries.push(Box::new(Entry { state: state_ptr, module: m.clone(), index }));
            }
        }
        let r = self.entry_call(|s| {
            let vm = s.vm;
            let native = unsafe { sj_object(vm) };
            let mut objects: Vec<(&str, Enc)> = Vec::new();
            let mut i = 0;
            let func = |name: &str, cb: SjNative, data: *mut c_void| unsafe { sj_function(vm, name.as_ptr(), name.len(), cb, data) };
            for m in modules {
                let obj = match objects.iter().find(|(n, _)| *n == m.name) {
                    Some(&(_, o)) => o,
                    None => {
                        let o = unsafe { sj_object(vm) };
                        s.set(native, &m.name, o)?;
                        objects.push((&m.name, o));
                        o
                    }
                };
                for (name, v) in &m.constants {
                    let v = s.to_js(v.clone())?;
                    s.set(obj, name, v)?;
                }
                for (name, _) in &m.functions {
                    let entry = &entries[i];
                    i += 1;
                    s.set(obj, name, func(name, trampoline, &**entry as *const Entry as *mut c_void))?;
                }
                if m.name == "core" {
                    for (b, name) in builtins.iter().zip(["loadUnit", "gc", "heapStats", "onUnhandledRejection"]) {
                        s.set(obj, name, func(name, builtin, &**b as *const Builtin as *mut c_void))?;
                    }
                    let ac = unsafe { sj_object(vm) };
                    s.set(ac, "get", func("get", builtin, &*builtins[4] as *const Builtin as *mut c_void))?;
                    s.set(ac, "set", func("set", builtin, &*builtins[5] as *const Builtin as *mut c_void))?;
                    s.set(obj, "asyncContext", ac)?;
                }
            }
            s.set(unsafe { sj_global(vm) }, "__stellaNative", native)
        });
        self.entries.extend(entries);
        self.builtins.extend(builtins);
        r
    }

    fn eval(&mut self, code: Code<'_>, url: &str) -> Result<Option<FnId>, Failure> {
        let src: &[u8] = match &code {
            Code::Source(src) => src,
            Code::Bytecode(_) => return Err(Failure::Js(JsError::new("JavaScriptCore runs source, not Hermes bytecode"))),
        };
        note(c"eval", url);
        self.entry_call(|s| {
            let mut out = 0;
            s.check(unsafe { sj_eval(s.vm, src.as_ptr(), src.len(), url.as_ptr(), url.len(), &mut out) })?;
            Ok((unsafe { sj_kind(out) } == K_FUNCTION).then(|| s.keep_fn(out)))
        })
    }

    fn compile(&mut self, _src: &[u8], _url: &str, _optimize: bool) -> Result<Vec<u8>, Failure> {
        Err(Failure::Js(JsError::new("JavaScriptCore has no Hermes bytecode")))
    }

    fn call(&mut self, f: FnId, args: Vec<Value>) -> Result<(), Failure> {
        note(c"call", "");
        self.entry_call(|s| {
            let Some(func) = s.fns.borrow().get(f.slot) else { return Ok(()) };
            let argv = unsafe { sj_array(s.vm, args.len() as u32) };
            for (i, a) in args.into_iter().enumerate() {
                let v = s.to_js(a)?;
                s.check(unsafe { sj_set_index(s.vm, argv, i as u32, v) })?;
            }
            let mut out = 0;
            s.check(unsafe { sj_call(s.vm, func, s.undefined(), argv, &mut out) })
        })
    }

    fn release(&mut self, f: FnId) {
        let vm = self.vm;
        if let Some(v) = self.state.fns.borrow_mut().take(f.slot) {
            unsafe {
                sj_lock(vm);
                sj_unprotect(vm, v);
                sj_unlock(vm);
            }
        }
    }

    fn settle(&mut self, d: DeferredId, r: Result<Value, JsError>) -> Result<(), Failure> {
        note(c"settle", "");
        self.entry_call(|s| s.settle(d.slot, r))
    }

    fn drain(&mut self) -> Result<(), Failure> {
        let vm = self.vm;
        note(c"jobs", "");
        self.entry_call(|_| {
            unsafe { sj_drain(vm) };
            Ok(())
        })
    }

    fn collect(&mut self) -> Result<(), Failure> {
        let vm = self.vm;
        note(c"gc", "");
        unsafe {
            sj_lock(vm);
            sj_collect(vm, true);
            if self.ran_js && sj_jit_enabled() {
                sj_defer_jit(vm, IDLE_JIT_DEFERRAL);
                self.jit_deferred = Some(BusyWindow { start: std::time::Instant::now(), busy: Duration::ZERO });
            }
            sj_unlock(vm);
        }
        crate::trim_malloc();
        page_out_text();
        Ok(())
    }

    fn trim(&mut self) -> bool {
        // SAFETY: on the JS thread, between calls into JS: only this thread's allocator state is swept.
        unsafe { sj_trim() }
    }

    fn heap(&mut self) -> HeapStats {
        let vm = self.vm;
        unsafe { sj_lock(vm) };
        let h = self.state.heap();
        unsafe { sj_unlock(vm) };
        h
    }

    fn timer_due(&mut self) -> Option<Duration> {
        let ms = unsafe { sj_timers_next_ms() };
        (ms >= 0.0).then(|| Duration::from_secs_f64(ms / 1000.0))
    }

    fn run_timers(&mut self) -> Result<(), Failure> {
        let vm = self.vm;
        note(c"timers", "");
        self.entry_call(|_| {
            unsafe { sj_timers_run() };
            unsafe { sj_drain(vm) };
            Ok(())
        })
    }

    fn dispose(self: Box<Self>, leak: bool) {
        note(c"dispose", "");
        let Jsc { vm, state, entries, builtins, wake, .. } = *self;
        unsafe { sj_set_wake(None, std::ptr::null_mut()) };
        unsafe { sj_lock(vm) };
        for v in state.fns.borrow_mut().items.drain(..).flatten() {
            unsafe { sj_unprotect(vm, v) };
        }
        for (_, v) in state.deferreds.borrow_mut().drain() {
            unsafe { sj_unprotect(vm, v) };
        }
        unsafe { sj_unlock(vm) };
        unsafe { sj_destroy(vm) };
        if leak {
            std::mem::forget((state, entries, builtins, wake));
            return;
        }
        drop(state);
        drop(entries);
        drop(builtins);
        drop(wake);
    }
}

/// Ends the thread's JavaScriptCore VM after its last generation was disposed (the next generation makes a new one) and
/// returns the allocator's free pages.
pub(crate) fn release_thread() {
    unsafe { sj_thread_exit() };
    unsafe { sj_release_free() };
}

pub(crate) fn rev() -> &'static str {
    env!("STELLA_JSC_REV")
}