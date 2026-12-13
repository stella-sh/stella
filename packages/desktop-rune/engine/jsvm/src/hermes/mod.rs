mod ffi;

use std::cell::RefCell;
use std::ffi::{CStr, CString, c_char, c_void};
use std::ptr::null_mut;
use std::rc::Rc;
use std::sync::{Arc, Mutex, Once};

use ffi::*;

use crate::cache::BytecodeCache;
use crate::host::{Config, DeferredId, FnId};
use crate::value::{Args, Cx, CxShared, JsError, Module, NativeFn, Resolver, Value};
use crate::{Code, Failure, HeapStats, Vm};

struct Slab<T> {
    items: Vec<Option<T>>,
    free: Vec<u32>,
}

impl<T> Slab<T> {
    fn new() -> Self {
        Slab { items: Vec::new(), free: Vec::new() }
    }
    fn insert(&mut self, v: T) -> u32 {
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
    fn get(&self, i: u32) -> Option<&T> {
        self.items.get(i as usize).and_then(Option::as_ref)
    }
    fn take(&mut self, i: u32) -> Option<T> {
        let v = self.items.get_mut(i as usize).and_then(Option::take);
        if v.is_some() {
            self.free.push(i);
        }
        v
    }
}

/// Pending promises keyed by ids that are never reused, so a late settle can't reach a newer promise.
struct Pending {
    items: std::collections::HashMap<u32, napi_deferred>,
    next: u32,
}

impl Pending {
    fn insert(&mut self, d: napi_deferred) -> u32 {
        self.next = self.next.wrapping_add(1);
        self.items.insert(self.next, d);
        self.next
    }
    fn take(&mut self, id: u32) -> Option<napi_deferred> {
        self.items.remove(&id)
    }
}

struct State {
    env: napi_env,
    generation: u32,
    fns: RefCell<Slab<napi_ref>>,
    deferreds: RefCell<Pending>,
    json_parse: RefCell<napi_ref>,
    json_stringify: RefCell<napi_ref>,
    cx: RefCell<Option<CxShared>>,
}

#[repr(C)]
struct Entry {
    call: native_call,
    state: *const State,
    rt: *mut c_void,
    module: Arc<Module>,
    index: usize,
}

#[expect(clippy::vec_box, reason = "napi keeps raw pointers to each entry, so entries must not move")]
pub struct Hermes {
    rt: *mut c_void,
    state: Rc<State>,
    entries: Vec<Box<Entry>>,
    builtins: Vec<Box<Builtin>>,
    interrupt: Option<Arc<Mutex<Option<usize>>>>,
    cache: Option<Arc<BytecodeCache>>,
}

#[repr(C)]
struct Builtin {
    call: native_call,
    state: *const State,
    rt: *mut c_void,
    cache: Option<Arc<BytecodeCache>>,
    kind: u8,
}

/// Byte results up to this size are copied into a VM-owned ArrayBuffer: cheaper than an external buffer's finalizer.
const COPY_BELOW: usize = 4096;
const LOAD_UNIT: u8 = 0;
/// Hermes compiles files under 64 KB eagerly even when lazy compilation is requested.
const LAZY_ABOVE: usize = 1 << 16;
const GC: u8 = 1;
const HEAP_STATS: u8 = 2;
const HEAP_CENSUS: u8 = 3;
const HEAP_SNAPSHOT: u8 = 4;
const DETACH_ARRAY_BUFFER: u8 = 5;

unsafe extern "C" fn builtin(env: napi_env, info: napi_callback_info, data: *mut c_void) -> napi_value {
    let mut argc = 3usize;
    let mut argv = vec![null_mut(); 3];
    unsafe { napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), null_mut(), null_mut()) };
    argv.truncate(argc.min(3));
    // SAFETY: `data` is the `Builtin` registered with this function, alive as long as the VM.
    let b = unsafe { &*(data as *const Builtin) };
    let state = unsafe { &*b.state };
    let args = NapiArgs { state, argv };
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match b.kind {
        GC => {
            unsafe { sth_collect(b.rt) };
            crate::trim_malloc();
            state.to_js(Value::Undefined)
        }
        HEAP_STATS => {
            let mut h = sth_heap::default();
            unsafe { sth_heap_info(b.rt, &mut h) };
            state.to_js(Value::Json(format!("{{\"allocated\":{},\"heapSize\":{},\"va\":{},\"malloc\":{},\"external\":{},\"collections\":{}}}", h.allocated, h.heap_size, h.va, h.malloc_estimate, h.external, h.collections)))
        }
        DETACH_ARRAY_BUFFER => {
            let &buffer = args.argv.first().ok_or_else(|| JsError::type_error("expected ArrayBuffer"))?;
            state.check(unsafe { napi_detach_arraybuffer(env, buffer) })?;
            state.to_js(Value::Undefined)
        }
        HEAP_CENSUS => state.to_js(Value::Json(census(b.rt))),
        HEAP_SNAPSHOT => args.string(0).and_then(|path| {
            let path = CString::new(path).map_err(|_| JsError::type_error("path contains NUL"))?;
            match unsafe { sth_heap_snapshot(b.rt, path.as_ptr()) } {
                0 => state.to_js(Value::Undefined),
                1 => Err(JsError::new("could not open the snapshot file").with("code", "EIO")),
                _ => Err(JsError::new("this Hermes build has no memory instrumentation")),
            }
        }),
        _ => load_unit(state, b, &args),
    }))
    .unwrap_or_else(|_| Err(JsError::new("a core builtin panicked")));
    match r {
        Ok(v) => v,
        Err(e) => {
            state.throw(&e);
            null_mut()
        }
    }
}

fn load_unit(state: &State, b: &Builtin, args: &NapiArgs) -> Result<napi_value, JsError> {
    let key = args.opt_string(0)?;
    let url = args.string(1)?;
    let owned_source;
    let source: &[u8] = match args.kind(2) {
        "string" => {
            owned_source = args.string(2)?;
            owned_source.as_bytes()
        }
        "undefined" | "null" => &[],
        _ => args.bytes(2)?,
    };
    let curl = CString::new(url.as_str()).unwrap_or_default();
    let mut found = b.cache.as_ref().and_then(|c| c.find(key.as_deref(), source));
    if found.is_none()
        && !source.is_empty()
        && source.len() <= LAZY_ABOVE
        && let Some(cache) = &b.cache
    {
        found = cache.compile_store(key.as_deref(), &url, source).ok();
    }
    if found.is_none()
        && source.is_empty()
        && let Some(cache) = &b.cache
    {
        found = cache.recover(key.as_deref(), &url);
    }
    if found.is_some()
        && let Some(cache) = &b.cache
    {
        cache.note_use(key.as_deref(), &url);
    }
    if found.is_none() && source.is_empty() {
        return Err(JsError::new(format!("no cached bytecode for {url}")).with("code", "ENOUNIT"));
    }
    let mut result = null_mut();
    let status = match found {
        Some(slice) => {
            let (ptr, len) = (slice.bytes().as_ptr(), slice.len);
            let hint = Box::into_raw(Box::new(Owned::Slice(slice))) as *mut c_void;
            let flags = hermes_bytecode_flags { struct_size: std::mem::size_of::<hermes_bytecode_flags>(), persistent: true, hides_epilogue: false, funcs_are_builtins: false, names_frames_by_source_url: true, reserved: [0; 8] };
            unsafe { hermes_run_bytecode(state.env, ptr, len, Some(free_owned), hint, curl.as_ptr(), &flags, &mut result) }
        }
        None => {
            let lazy = source.len() > LAZY_ABOVE;
            let status = unsafe { sth_run_source(state.env, source.as_ptr(), source.len(), curl.as_ptr(), lazy as i32, 0, &mut result) };
            if status == NAPI_OK
                && let Some(cache) = &b.cache
            {
                cache.fill_later((key, url, source.to_vec()));
            }
            status
        }
    };
    let mut pending = false;
    unsafe { napi_is_exception_pending(state.env, &mut pending) };
    if status != NAPI_OK && pending {
        return Ok(null_mut());
    }
    state.check(status)?;
    Ok(result)
}

fn census(rt: *mut c_void) -> String {
    let mut buf = vec![0u8; 1 << 16];
    let need = unsafe { sth_heap_census(rt, buf.as_mut_ptr() as *mut c_char, buf.len()) };
    if need > buf.len() {
        buf = vec![0u8; need];
        unsafe { sth_heap_census(rt, buf.as_mut_ptr() as *mut c_char, buf.len()) };
    }
    buf.truncate(need.saturating_sub(1));
    String::from_utf8_lossy(&buf).into_owned()
}

pub(crate) fn compile_free(src: &[u8], url: &str, optimize: bool) -> Result<Vec<u8>, JsError> {
    let url = CString::new(url).unwrap_or_default();
    let (mut out, mut len) = (null_mut(), 0usize);
    let mut err = vec![0u8; 1024];
    let rc = unsafe { sth_compile_free(src.as_ptr(), src.len(), url.as_ptr(), optimize as i32, &mut out, &mut len, err.as_mut_ptr() as *mut c_char, err.len()) };
    if rc != 0 {
        let msg = CStr::from_bytes_until_nul(&err).map(|c| c.to_string_lossy().into_owned()).unwrap_or_default();
        return Err(JsError::named("SyntaxError", msg));
    }
    // SAFETY: Hermes returned `len` malloc'd bytes at `out`, freed right after copying.
    let bytes = unsafe { std::slice::from_raw_parts(out, len) }.to_vec();
    unsafe { sth_free_bytecode(out) };
    Ok(bytes)
}


static FATAL: Once = Once::new();

unsafe extern "C-unwind" fn on_fatal(msg: *const c_char) {
    // SAFETY: Hermes passes a NUL-terminated message.
    let msg = unsafe { CStr::from_ptr(msg) }.to_string_lossy();
    eprintln!("[js] Hermes fatal error: {msg}");
}

struct Guarded<'a> {
    f: Option<Box<dyn FnOnce() + 'a>>,
}

unsafe extern "C" fn guarded_call(data: *mut c_void) {
    // SAFETY: `data` is the `Guarded` owned by `guard` for the duration of this call.
    let g = unsafe { &mut *(data as *mut Guarded) };
    if let Some(f) = g.f.take() {
        f();
    }
}

/// Runs `f` inside the shim's C++ boundary: an OOM or Hermes fatal anywhere in it comes back as `Failure::Oom`/`Dead`.
fn guard<R>(f: impl FnOnce() -> R) -> Result<R, Failure> {
    let mut out = None;
    let mut panicked = false;
    let mut g = Guarded { f: Some(Box::new(|| match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(r) => out = Some(r),
        Err(_) => panicked = true,
    })) };
    let mut msg = [0 as c_char; 512];
    // SAFETY: `g` outlives the call; `msg` is a writable buffer of the given size.
    let code = unsafe { sth_guard(guarded_call, &mut g as *mut Guarded as *mut c_void, msg.as_mut_ptr(), msg.len()) };
    drop(g);
    // SAFETY: the shim NUL-terminates `msg`.
    let text = || unsafe { CStr::from_ptr(msg.as_ptr()) }.to_string_lossy().into_owned();
    match code {
        0 if panicked => Err(Failure::Js(JsError::new("the engine panicked inside a VM call"))),
        0 => out.ok_or_else(|| Failure::Js(JsError::new("the VM call did not run"))),
        2 => Err(Failure::Oom(text())),
        _ => Err(Failure::Dead(text())),
    }
}

impl State {
    fn check(&self, status: napi_status) -> Result<(), JsError> {
        if status == NAPI_OK {
            return Ok(());
        }
        if unsafe { sth_escape_pending() } != 0 {
            return Err(JsError::new("the VM ran out of memory or hit a fatal error"));
        }
        Err(self.take_exception().unwrap_or_else(|| JsError::new(format!("napi status {status}"))))
    }

    fn take_exception(&self) -> Option<JsError> {
        let mut pending = false;
        // SAFETY: valid env on its own thread.
        unsafe { napi_is_exception_pending(self.env, &mut pending) };
        if !pending {
            return None;
        }
        let mut e = null_mut();
        // SAFETY: as above.
        unsafe { napi_get_and_clear_last_exception(self.env, &mut e) };
        Some(self.error_of(e))
    }

    fn error_of(&self, e: napi_value) -> JsError {
        let prop = |name: &str| -> Option<String> {
            let mut t = 0;
            // SAFETY: valid env/value.
            unsafe { napi_typeof(self.env, e, &mut t) };
            if t != NAPI_OBJECT && t != NAPI_FUNCTION {
                return None;
            }
            let key = CString::new(name).ok()?;
            let mut v = null_mut();
            // SAFETY: valid env/value; failures leave an exception we clear below.
            if unsafe { napi_get_named_property(self.env, e, key.as_ptr(), &mut v) } != NAPI_OK {
                self.clear();
                return None;
            }
            let mut vt = 0;
            unsafe { napi_typeof(self.env, v, &mut vt) };
            if vt == NAPI_UNDEFINED { None } else { self.to_string(v).ok() }
        };
        match (prop("message"), prop("name"), prop("stack")) {
            (Some(message), name, stack) => {
                let props = prop("code").map(|c| vec![("code".to_owned(), Value::String(c))]).unwrap_or_default();
                JsError { name: name.unwrap_or_else(|| "Error".into()), message, stack, props }
            }
            (None, ..) => JsError::new(self.to_string(e).unwrap_or_else(|_| "(unprintable exception)".into())),
        }
    }

    fn clear(&self) {
        let mut pending = false;
        unsafe { napi_is_exception_pending(self.env, &mut pending) };
        if pending {
            let mut e = null_mut();
            unsafe { napi_get_and_clear_last_exception(self.env, &mut e) };
        }
    }

    fn to_string(&self, v: napi_value) -> Result<String, JsError> {
        let mut s = null_mut();
        // SAFETY: valid env/value.
        if unsafe { napi_coerce_to_string(self.env, v, &mut s) } != NAPI_OK {
            self.clear();
            return Err(JsError::type_error("value can't be converted to a string"));
        }
        self.read_string(s)
    }

    fn read_string(&self, s: napi_value) -> Result<String, JsError> {
        let mut len = 0usize;
        // SAFETY: a null buffer asks for the length.
        self.check(unsafe { napi_get_value_string_utf8(self.env, s, null_mut(), 0, &mut len) })?;
        let mut buf = vec![0u8; len + 1];
        let mut got = 0usize;
        self.check(unsafe { napi_get_value_string_utf8(self.env, s, buf.as_mut_ptr() as *mut c_char, len + 1, &mut got) })?;
        buf.truncate(got);
        String::from_utf8(buf).map_err(|_| JsError::new("invalid UTF-8"))
    }

    fn string(&self, s: &str) -> Result<napi_value, JsError> {
        let mut v = null_mut();
        self.check(unsafe { napi_create_string_utf8(self.env, s.as_ptr() as *const c_char, s.len(), &mut v) })?;
        Ok(v)
    }

    fn global(&self) -> napi_value {
        let mut g = null_mut();
        unsafe { napi_get_global(self.env, &mut g) };
        g
    }

    fn ref_value(&self, r: napi_ref) -> napi_value {
        let mut v = null_mut();
        unsafe { napi_get_reference_value(self.env, r, &mut v) };
        v
    }

    fn keep_fn(&self, f: napi_value) -> Result<FnId, JsError> {
        let mut r = null_mut();
        self.check(unsafe { napi_create_reference(self.env, f, 1, &mut r) })?;
        Ok(FnId { generation: self.generation, slot: self.fns.borrow_mut().insert(r) })
    }

    fn to_js(&self, v: Value) -> Result<napi_value, JsError> {
        let env = self.env;
        let mut out = null_mut();
        match v {
            Value::Undefined => unsafe { napi_get_undefined(env, &mut out) },
            Value::Null => unsafe { napi_get_null(env, &mut out) },
            Value::Bool(b) => unsafe { napi_get_boolean(env, b, &mut out) },
            Value::Number(n) => unsafe { napi_create_double(env, n, &mut out) },
            Value::String(s) => return self.string(&s),
            Value::Bytes(b) => return self.buffer(BytesOwner::Vec(b)),
            Value::Shared(b) => return self.buffer(BytesOwner::Shared(b)),
            Value::U8Array(b) => return self.typed(BytesOwner::Vec(b), NAPI_UINT8_ARRAY, 1),
            Value::I32Array(b) => return self.typed(BytesOwner::I32(b), NAPI_INT32_ARRAY, 4),
            Value::F64Array(b) => return self.typed(BytesOwner::F64(b), NAPI_FLOAT64_ARRAY, 8),
            Value::BigInt(n) => unsafe { napi_create_bigint_int64(env, n, &mut out) },
            Value::Rows { columns, rows } => {
                let keys = columns.iter().map(|c| self.string(c)).collect::<Result<Vec<_>, _>>()?;
                self.check(unsafe { napi_create_array_with_length(env, rows.len(), &mut out) })?;
                for (i, row) in rows.into_iter().enumerate() {
                    let mut obj = null_mut();
                    self.check(unsafe { napi_create_object(env, &mut obj) })?;
                    for (key, v) in keys.iter().zip(row) {
                        let v = self.to_js(v)?;
                        self.check(unsafe { napi_set_property(env, obj, *key, v) })?;
                    }
                    self.check(unsafe { napi_set_element(env, out, i as u32, obj) })?;
                }
                return Ok(out);
            }
            Value::Object(props) => {
                self.check(unsafe { napi_create_object(env, &mut out) })?;
                for (k, v) in props {
                    let key = self.string(&k)?;
                    let v = self.to_js(v)?;
                    self.check(unsafe { napi_set_property(env, out, key, v) })?;
                }
                return Ok(out);
            }
            Value::Array(items) => {
                self.check(unsafe { napi_create_array_with_length(env, items.len(), &mut out) })?;
                for (i, item) in items.into_iter().enumerate() {
                    let v = self.to_js(item)?;
                    self.check(unsafe { napi_set_element(env, out, i as u32, v) })?;
                }
                return Ok(out);
            }
            Value::Json(s) => {
                let parse = self.ref_value(*self.json_parse.borrow());
                let arg = self.string(&s)?;
                self.check(unsafe { napi_call_function(env, self.global(), parse, 1, &arg, &mut out) })?;
                return Ok(out);
            }
            Value::Function(f) => {
                if f.generation != self.generation {
                    return Err(JsError::new("function from an earlier VM"));
                }
                let r = self.fns.borrow().get(f.slot).copied().ok_or_else(|| JsError::new("released function"))?;
                return Ok(self.ref_value(r));
            }
        };
        Ok(out)
    }

    fn typed(&self, owner: BytesOwner, ty: i32, size: usize) -> Result<napi_value, JsError> {
        let count = owner.len() / size;
        let ab = self.buffer(owner)?;
        let mut arr = null_mut();
        self.check(unsafe { napi_create_typedarray(self.env, ty, count, ab, 0, &mut arr) })?;
        Ok(arr)
    }

    fn buffer(&self, owner: BytesOwner) -> Result<napi_value, JsError> {
        let len = owner.len();
        let mut ab = null_mut();
        if len <= COPY_BELOW {
            let mut data = null_mut();
            self.check(unsafe { napi_create_arraybuffer(self.env, len, &mut data, &mut ab) })?;
            if len > 0 {
                // SAFETY: Hermes just allocated `len` writable bytes at `data`.
                unsafe { std::ptr::copy_nonoverlapping(owner.ptr(), data as *mut u8, len) };
            }
        } else {
            let boxed = Box::new(owner);
            let ptr = boxed.ptr() as *mut c_void;
            let hint = Box::into_raw(boxed) as *mut c_void;
            let status = unsafe { napi_create_external_arraybuffer(self.env, ptr, len, Some(free_bytes), hint, &mut ab) };
            if status != NAPI_OK {
                // SAFETY: the VM didn't take the buffer.
                drop(unsafe { Box::from_raw(hint as *mut BytesOwner) });
                return Err(self.take_exception().unwrap_or_else(|| JsError::new("could not create an ArrayBuffer")));
            }
        }
        Ok(ab)
    }

    fn error(&self, e: &JsError) -> Result<napi_value, JsError> {
        let msg = self.string(&e.message)?;
        let mut err = null_mut();
        if e.name == "TypeError" {
            self.check(unsafe { napi_create_type_error(self.env, null_mut(), msg, &mut err) })?;
        } else {
            self.check(unsafe { napi_create_error(self.env, null_mut(), msg, &mut err) })?;
            if e.name != "Error" {
                let name = self.string(&e.name)?;
                self.check(unsafe { napi_set_named_property(self.env, err, c"name".as_ptr(), name) })?;
            }
        }
        for (k, v) in &e.props {
            let key = self.string(k)?;
            let v = self.to_js(v.clone())?;
            self.check(unsafe { napi_set_property(self.env, err, key, v) })?;
        }
        if let Some(stack) = &e.stack {
            let stack = self.string(stack)?;
            self.check(unsafe { napi_set_named_property(self.env, err, c"stack".as_ptr(), stack) })?;
        }
        Ok(err)
    }

    fn throw(&self, e: &JsError) {
        if let Ok(err) = self.error(e) {
            unsafe { napi_throw(self.env, err) };
        }
    }

    fn value_of(&self, v: napi_value, depth: u32) -> Result<Value, JsError> {
        let env = self.env;
        if depth > 64 {
            return Err(JsError::range_error("argument nests too deeply"));
        }
        if let Some((ptr, len)) = byte_view(env, v) {
            return Ok(Value::Bytes(if len == 0 || ptr.is_null() { Vec::new() } else { unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec() }));
        }
        let mut t = 0;
        unsafe { napi_typeof(env, v, &mut t) };
        Ok(match t {
            0 => Value::Undefined,
            1 => Value::Null,
            2 => {
                let mut b = false;
                unsafe { napi_get_value_bool(env, v, &mut b) };
                Value::Bool(b)
            }
            3 => {
                let mut n = 0.0;
                unsafe { napi_get_value_double(env, v, &mut n) };
                Value::Number(n)
            }
            NAPI_STRING => Value::String(self.read_string(v)?),
            NAPI_FUNCTION => Value::Function(self.keep_fn(v)?),
            NAPI_BIGINT => {
                let (mut n, mut lossless) = (0i64, false);
                self.check(unsafe { napi_get_value_bigint_int64(env, v, &mut n, &mut lossless) })?;
                if !lossless {
                    return Err(JsError::named("RangeError", "The BigInt is outside the 64-bit integer range"));
                }
                Value::BigInt(n)
            }
            NAPI_OBJECT => {
                let mut arr = false;
                unsafe { napi_is_array(env, v, &mut arr) };
                let (keys, len) = if arr {
                    (None, self.length(v)?)
                } else {
                    let mut names = null_mut();
                    self.check(unsafe { napi_get_property_names(env, v, &mut names) })?;
                    (Some(names), self.length(names)?)
                };
                crate::value::check_arg_len(len)?;
                let mut items = Vec::with_capacity(if arr { crate::value::reserve_for(len) } else { 0 });
                let mut props = Vec::with_capacity(if arr { 0 } else { crate::value::reserve_for(len) });
                for i in 0..len {
                    let mut item = null_mut();
                    match keys {
                        None => {
                            self.check(unsafe { napi_get_element(env, v, i, &mut item) })?;
                            items.push(self.value_of(item, depth + 1)?);
                        }
                        Some(names) => {
                            let mut key = null_mut();
                            self.check(unsafe { napi_get_element(env, names, i, &mut key) })?;
                            self.check(unsafe { napi_get_property(env, v, key, &mut item) })?;
                            props.push((self.to_string(key)?, self.value_of(item, depth + 1)?));
                        }
                    }
                }
                if arr { Value::Array(items) } else { Value::Object(props) }
            }
            _ => Value::Undefined,
        })
    }

    fn length(&self, v: napi_value) -> Result<u32, JsError> {
        let mut n = 0u32;
        self.check(unsafe { napi_get_array_length(self.env, v, &mut n) })?;
        Ok(n)
    }
}

enum BytesOwner {
    Vec(Vec<u8>),
    Shared(Arc<[u8]>),
    I32(Vec<i32>),
    F64(Vec<f64>),
}

impl BytesOwner {
    fn len(&self) -> usize {
        match self {
            BytesOwner::Vec(v) => v.len(),
            BytesOwner::Shared(s) => s.len(),
            BytesOwner::I32(v) => v.len() * 4,
            BytesOwner::F64(v) => v.len() * 8,
        }
    }
    fn ptr(&self) -> *const u8 {
        match self {
            BytesOwner::Vec(v) => v.as_ptr(),
            BytesOwner::Shared(s) => s.as_ptr(),
            BytesOwner::I32(v) => v.as_ptr() as *const u8,
            BytesOwner::F64(v) => v.as_ptr() as *const u8,
        }
    }
}

unsafe extern "C-unwind" fn free_bytes(_env: napi_env, _data: *mut c_void, hint: *mut c_void) {
    // SAFETY: `hint` is the `Box<BytesOwner>` leaked in `State::bytes`.
    drop(unsafe { Box::from_raw(hint as *mut BytesOwner) });
}

struct NapiArgs<'a> {
    state: &'a State,
    argv: Vec<napi_value>,
}

impl NapiArgs<'_> {
    fn arg(&self, i: usize) -> Result<napi_value, JsError> {
        self.argv.get(i).copied().ok_or_else(|| JsError::type_error(format!("missing argument {i}")))
    }
    fn typeof_(&self, v: napi_value) -> i32 {
        let mut t = 0;
        unsafe { napi_typeof(self.state.env, v, &mut t) };
        t
    }
}

fn byte_view(env: napi_env, v: napi_value) -> Option<(*const u8, usize)> {
    let mut is = false;
    unsafe { napi_is_typedarray(env, v, &mut is) };
    if is {
        let (mut ty, mut len, mut data, mut ab, mut off) = (0, 0usize, null_mut(), null_mut(), 0usize);
        unsafe { napi_get_typedarray_info(env, v, &mut ty, &mut len, &mut data, &mut ab, &mut off) };
        let size = match ty {
            0..=2 => 1,
            3 | 4 => 2,
            5..=7 => 4,
            _ => 8,
        };
        return Some((data as *const u8, len * size));
    }
    unsafe { napi_is_arraybuffer(env, v, &mut is) };
    if is {
        let (mut data, mut len) = (null_mut(), 0usize);
        unsafe { napi_get_arraybuffer_info(env, v, &mut data, &mut len) };
        return Some((data as *const u8, len));
    }
    let mut dv = false;
    unsafe { napi_is_dataview(env, v, &mut dv) };
    if dv {
        let (mut len, mut data, mut ab, mut off) = (0usize, null_mut(), null_mut(), 0usize);
        unsafe { napi_get_dataview_info(env, v, &mut len, &mut data, &mut ab, &mut off) };
        return Some((data as *const u8, len));
    }
    None
}

const KINDS: [&str; 10] = ["undefined", "null", "boolean", "number", "string", "symbol", "object", "function", "external", "bigint"];

impl Args for NapiArgs<'_> {
    fn len(&self) -> usize {
        self.argv.len()
    }
    fn kind(&self, i: usize) -> &'static str {
        match self.argv.get(i) {
            None => "undefined",
            Some(&v) => {
                if byte_view(self.state.env, v).is_some() {
                    return "bytes";
                }
                let mut arr = false;
                unsafe { napi_is_array(self.state.env, v, &mut arr) };
                if arr { "array" } else { KINDS.get(self.typeof_(v) as usize).copied().unwrap_or("object") }
            }
        }
    }
    fn f64(&self, i: usize) -> Result<f64, JsError> {
        let mut n = 0.0;
        match unsafe { napi_get_value_double(self.state.env, self.arg(i)?, &mut n) } {
            NAPI_OK => Ok(n),
            _ => Err(JsError::type_error(format!("argument {i} must be a number"))),
        }
    }
    fn bool(&self, i: usize) -> Result<bool, JsError> {
        let mut b = false;
        match unsafe { napi_get_value_bool(self.state.env, self.arg(i)?, &mut b) } {
            NAPI_OK => Ok(b),
            _ => Err(JsError::type_error(format!("argument {i} must be a boolean"))),
        }
    }
    fn string(&self, i: usize) -> Result<String, JsError> {
        let v = self.arg(i)?;
        if self.typeof_(v) != NAPI_STRING {
            return Err(JsError::type_error(format!("argument {i} must be a string")));
        }
        self.state.read_string(v)
    }
    fn bytes(&self, i: usize) -> Result<&[u8], JsError> {
        let (ptr, len) = byte_view(self.state.env, self.arg(i)?).ok_or_else(|| JsError::type_error(format!("argument {i} must be a Uint8Array or ArrayBuffer")))?;
        if len == 0 || ptr.is_null() {
            return Ok(&[]);
        }
        // SAFETY: the buffer belongs to an argument the VM keeps alive for the duration of this call.
        Ok(unsafe { std::slice::from_raw_parts(ptr, len) })
    }
    fn bytes_mut(&self, i: usize) -> Result<&mut [u8], JsError> {
        let (ptr, len) = byte_view(self.state.env, self.arg(i)?).ok_or_else(|| JsError::type_error(format!("argument {i} must be a Uint8Array or ArrayBuffer")))?;
        if len == 0 || ptr.is_null() {
            return Ok(&mut []);
        }
        // SAFETY: as `bytes`; JS can't run while the native call holds the view, so nothing else touches the buffer.
        Ok(unsafe { std::slice::from_raw_parts_mut(ptr as *mut u8, len) })
    }
    fn bigint(&self, i: usize) -> Result<i64, JsError> {
        let v = self.arg(i)?;
        match self.state.value_of(v, 0)? {
            Value::BigInt(n) => Ok(n),
            Value::Number(n) if n.fract() == 0.0 => Ok(n as i64),
            _ => Err(JsError::type_error(format!("argument {i} must be a bigint"))),
        }
    }
    fn prop(&self, i: usize, name: &str) -> Result<Value, JsError> {
        let v = self.arg(i)?;
        if self.typeof_(v) != NAPI_OBJECT {
            return Ok(Value::Undefined);
        }
        let key = CString::new(name).map_err(|_| JsError::type_error("bad property name"))?;
        let mut out = null_mut();
        self.state.check(unsafe { napi_get_named_property(self.state.env, v, key.as_ptr(), &mut out) })?;
        self.state.value_of(out, 0)
    }
    fn json(&self, i: usize) -> Result<String, JsError> {
        let v = self.arg(i)?;
        let s = self.state.ref_value(*self.state.json_stringify.borrow());
        let mut out = null_mut();
        self.state.check(unsafe { napi_call_function(self.state.env, self.state.global(), s, 1, &v, &mut out) })?;
        self.state.read_string(out)
    }
    fn function(&self, i: usize) -> Result<FnId, JsError> {
        let v = self.arg(i)?;
        if self.typeof_(v) != NAPI_FUNCTION {
            return Err(JsError::type_error(format!("argument {i} must be a function")));
        }
        self.state.keep_fn(v)
    }
    fn value(&self, i: usize) -> Result<Value, JsError> {
        match self.argv.get(i) {
            Some(&v) => self.state.value_of(v, 0),
            None => Ok(Value::Undefined),
        }
    }
}

fn heap_stats(rt: *mut c_void) -> HeapStats {
    let mut h = sth_heap::default();
    unsafe { sth_heap_info(rt, &mut h) };
    HeapStats { allocated: h.allocated, heap_size: h.heap_size, va: h.va, malloc_estimate: h.malloc_estimate, collections: h.collections }
}

unsafe extern "C" fn trampoline(env: napi_env, info: napi_callback_info, data: *mut c_void) -> napi_value {
    let mut argc = 8usize;
    let mut argv = vec![null_mut(); 8];
    unsafe { napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), null_mut(), null_mut()) };
    if argc > argv.len() {
        argv.resize(argc, null_mut());
        unsafe { napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), null_mut(), null_mut()) };
    }
    argv.truncate(argc);
    // SAFETY: `data` is the `Entry` registered with this function, alive as long as the VM.
    let entry = unsafe { &*(data as *const Entry) };
    let state = unsafe { &*entry.state };
    let args = NapiArgs { state, argv };
    let Some(shared) = state.cx.borrow().clone() else { return null_mut() };
    let rt = entry.rt;
    let heap = move || heap_stats(rt);
    let mut cx = Cx { shared: &shared, heap: &heap };
    let f = &entry.module.functions[entry.index].1;
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match f {
        NativeFn::Sync(f) => f(&mut cx, &args).and_then(|v| state.to_js(v)),
        NativeFn::Task(f) => {
            let job = f(&mut cx, &args)?;
            let (mut deferred, mut promise) = (null_mut(), null_mut());
            state.check(unsafe { napi_create_promise(env, &mut deferred, &mut promise) })?;
            let slot = state.deferreds.borrow_mut().insert(deferred);
            crate::value::run_task(&shared.host, DeferredId { generation: state.generation, slot }, job);
            Ok(promise)
        }
        NativeFn::Promise(f) => {
            let (mut deferred, mut promise) = (null_mut(), null_mut());
            state.check(unsafe { napi_create_promise(env, &mut deferred, &mut promise) })?;
            let slot = state.deferreds.borrow_mut().insert(deferred);
            let resolver = Resolver { host: shared.host.clone(), id: DeferredId { generation: state.generation, slot }, done: false };
            if let Err(e) = f(&mut cx, &args, resolver)
                && let Some(d) = state.deferreds.borrow_mut().take(slot)
            {
                let err = state.error(&e)?;
                state.check(unsafe { napi_reject_deferred(env, d, err) })?;
            }
            Ok(promise)
        }
    }));
    match result {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => {
            state.throw(&e);
            null_mut()
        }
        Err(_) => {
            state.throw(&JsError::new(format!("native {}.{} panicked", entry.module.name, entry.module.functions[entry.index].0)));
            null_mut()
        }
    }
}

unsafe extern "C-unwind" fn free_owned(data: *const u8, size: usize, hint: *mut c_void) {
    let _ = (data, size);
    // SAFETY: `hint` is the boxed owner leaked in `eval`.
    drop(unsafe { Box::from_raw(hint as *mut Owned) });
}

enum Owned {
    Slice(#[allow(dead_code)] crate::cache::Slice),
}

struct Scope(napi_env, napi_handle_scope);

impl Scope {
    fn open(env: napi_env) -> Self {
        let mut s = null_mut();
        unsafe { napi_open_handle_scope(env, &mut s) };
        Scope(env, s)
    }
}

impl Drop for Scope {
    fn drop(&mut self) {
        unsafe { napi_close_handle_scope(self.0, self.1) };
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn jit_available() -> bool {
    static PROBE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *PROBE.get_or_init(|| unsafe {
        let p = libc::mmap(null_mut(), 16384, libc::PROT_READ | libc::PROT_WRITE | libc::PROT_EXEC, libc::MAP_PRIVATE | libc::MAP_ANON | libc::MAP_JIT, -1, 0);
        if p == libc::MAP_FAILED {
            eprintln!("[js] JIT unavailable (MAP_JIT refused; sign with com.apple.security.cs.allow-jit); interpreting");
            return false;
        }
        libc::munmap(p, 16384);
        true
    })
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn jit_available() -> bool {
    true
}

impl Hermes {
    pub fn create(config: &Config, generation: u32, cache: Option<Arc<BytecodeCache>>) -> Result<Hermes, String> {
        FATAL.call_once(|| unsafe { sth_on_fatal(on_fatal) });
        let c = sth_config {
            size: std::mem::size_of::<sth_config>() as u32,
            jit: config.jit_enabled() as u8,
            force_jit: 0,
            boot_old_gen: config.boot_old_gen as u8,
            pad: [0; 1],
            init_heap_mb: config.init_heap_mb,
            max_heap_mb: config.max_heap_mb,
            occupancy: config.occupancy,
            jit_threshold: config.jit_threshold,
        };
        let rt = unsafe { sth_create(&c) };
        if rt.is_null() {
            return Err("Hermes could not create a runtime".into());
        }
        let env = unsafe { sth_env(rt, null_mut()) };
        let state = Rc::new(State {
            env,
            generation,
            fns: RefCell::new(Slab::new()),
            deferreds: RefCell::new(Pending { items: std::collections::HashMap::new(), next: 0 }),
            json_parse: RefCell::new(null_mut()),
            json_stringify: RefCell::new(null_mut()),
            cx: RefCell::new(None),
        });
        let h = Hermes { rt, state, entries: Vec::new(), builtins: Vec::new(), interrupt: None, cache };
        let s = h.state.clone();
        guard(|| -> Result<(), JsError> {
            let _scope = Scope::open(env);
            let mut json = null_mut();
            s.check(unsafe { napi_get_named_property(env, s.global(), c"JSON".as_ptr(), &mut json) })?;
            for (name, slot) in [(c"parse", &s.json_parse), (c"stringify", &s.json_stringify)] {
                let mut f = null_mut();
                s.check(unsafe { napi_get_named_property(env, json, name.as_ptr(), &mut f) })?;
                let mut r = null_mut();
                s.check(unsafe { napi_create_reference(env, f, 1, &mut r) })?;
                *slot.borrow_mut() = r;
            }
            Ok(())
        })
        .map_err(|_| "Hermes died while starting".to_string())?
        .map_err(|e| e.to_string())?;
        Ok(h)
    }

    fn entry_call<R>(&mut self, f: impl FnOnce(&State) -> Result<R, JsError>) -> Result<R, Failure> {
        let s = self.state.clone();
        guard(|| {
            let _scope = Scope::open(s.env);
            f(&s)
        })?
        .map_err(Failure::Js)
    }
}

impl Vm for Hermes {
    fn engine(&self) -> &'static str {
        "hermes"
    }

    fn enable_interrupts(&mut self) -> Option<Arc<dyn Fn() + Send + Sync>> {
        let guard = self.interrupt.get_or_insert_with(|| Arc::new(Mutex::new(Some(self.rt as usize))));
        let weak = Arc::downgrade(guard);
        Some(Arc::new(move || {
            let Some(guard) = weak.upgrade() else { return };
            let rt = guard.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ptr) = *rt {
                // SAFETY: dispose clears this slot under the same lock before releasing the runtime.
                // Hermes documents triggerTimeoutAsyncBreak as safe to call from any thread.
                unsafe { sth_interrupt(ptr as *mut c_void) };
            }
        }))
    }

    fn install(&mut self, modules: &[Arc<Module>], cx: CxShared) -> Result<(), Failure> {
        *self.state.cx.borrow_mut() = Some(cx);
        let state_ptr = Rc::as_ptr(&self.state);
        let mut entries = Vec::new();
        let builtins: Vec<Box<Builtin>> = [LOAD_UNIT, GC, HEAP_STATS, HEAP_CENSUS, HEAP_SNAPSHOT, DETACH_ARRAY_BUFFER].into_iter().map(|kind| Box::new(Builtin { call: builtin, state: state_ptr, rt: self.rt, cache: self.cache.clone(), kind })).collect();
        for m in modules {
            for index in 0..m.functions.len() {
                entries.push(Box::new(Entry { call: trampoline, state: state_ptr, rt: self.rt, module: m.clone(), index }));
            }
        }
        let r = self.entry_call(|s| {
            let env = s.env;
            let mut native = null_mut();
            s.check(unsafe { napi_create_object(env, &mut native) })?;
            let mut i = 0;
            let mut objects: Vec<(&str, napi_value)> = Vec::new();
            for m in modules {
                let obj = match objects.iter().find(|(n, _)| *n == m.name) {
                    Some(&(_, o)) => o,
                    None => {
                        let mut o = null_mut();
                        s.check(unsafe { napi_create_object(env, &mut o) })?;
                        let key = s.string(&m.name)?;
                        s.check(unsafe { napi_set_property(env, native, key, o) })?;
                        objects.push((&m.name, o));
                        o
                    }
                };
                for (name, v) in &m.constants {
                    let key = s.string(name)?;
                    let v = s.to_js(v.clone())?;
                    s.check(unsafe { napi_set_property(env, obj, key, v) })?;
                }
                for (name, _) in &m.functions {
                    let entry = &entries[i];
                    i += 1;
                    let mut f = null_mut();
                    s.check(unsafe { sth_create_native(env, name.as_ptr() as *const c_char, name.len(), &**entry as *const Entry as *mut c_void, &mut f) })?;
                    let key = s.string(name)?;
                    s.check(unsafe { napi_set_property(env, obj, key, f) })?;
                }
                if m.name == "core" {
                    for (b, name) in builtins.iter().zip(["loadUnit", "gc", "heapStats", "heapCensus", "heapSnapshot", "detachArrayBuffer"]) {
                        let mut f = null_mut();
                        s.check(unsafe { sth_create_native(env, name.as_ptr() as *const c_char, name.len(), &**b as *const Builtin as *mut c_void, &mut f) })?;
                        let key = s.string(name)?;
                        s.check(unsafe { napi_set_property(env, obj, key, f) })?;
                    }
                }
            }
            s.check(unsafe { napi_set_named_property(env, s.global(), c"__stellaNative".as_ptr(), native) })
        });
        self.entries.extend(entries);
        self.builtins.extend(builtins);
        r
    }

    fn eval(&mut self, code: Code<'_>, url: &str) -> Result<Option<FnId>, Failure> {
        let url = CString::new(url).unwrap_or_default();
        let interruptible = self.interrupt.is_some();
        self.entry_call(|s| {
            let mut result = null_mut();
            let mut run_bytecode = |ptr, len, finalize: buffer_finalize, hint| {
                let flags = hermes_bytecode_flags { struct_size: std::mem::size_of::<hermes_bytecode_flags>(), persistent: true, hides_epilogue: false, funcs_are_builtins: false, names_frames_by_source_url: true, reserved: [0; 8] };
                unsafe { hermes_run_bytecode(s.env, ptr, len, finalize, hint, url.as_ptr(), &flags, &mut result) }
            };
            let status = match code {
                Code::Source(src) => unsafe { sth_run_source(s.env, src.as_ptr(), src.len(), url.as_ptr(), (src.len() > LAZY_ABOVE) as i32, interruptible as i32, &mut result) },
                Code::Builtin(bytes) => run_bytecode(bytes.as_ptr(), bytes.len(), None, null_mut()),
                Code::Bytecode(slice) => {
                    let (ptr, len) = (slice.bytes().as_ptr(), slice.len);
                    let hint = Box::into_raw(Box::new(Owned::Slice(slice))) as *mut c_void;
                    run_bytecode(ptr, len, Some(free_owned), hint)
                }
            };
            s.check(status)?;
            let mut t = 0;
            unsafe { napi_typeof(s.env, result, &mut t) };
            if t == NAPI_FUNCTION { s.keep_fn(result).map(Some) } else { Ok(None) }
        })
    }

    fn compile(&mut self, src: &[u8], url: &str, optimize: bool) -> Result<Vec<u8>, Failure> {
        compile_free(src, url, optimize).map_err(Failure::Js)
    }

    fn call(&mut self, f: FnId, args: Vec<Value>) -> Result<(), Failure> {
        self.entry_call(|s| {
            let Some(r) = s.fns.borrow().get(f.slot).copied() else { return Ok(()) };
            let func = s.ref_value(r);
            let argv = args.into_iter().map(|a| s.to_js(a)).collect::<Result<Vec<_>, _>>()?;
            let mut out = null_mut();
            let mut undef = null_mut();
            unsafe { napi_get_undefined(s.env, &mut undef) };
            s.check(unsafe { napi_call_function(s.env, undef, func, argv.len(), argv.as_ptr(), &mut out) })
        })
    }

    fn release(&mut self, f: FnId) {
        if let Some(r) = self.state.fns.borrow_mut().take(f.slot) {
            unsafe { napi_delete_reference(self.state.env, r) };
        }
    }

    fn settle(&mut self, d: DeferredId, r: Result<Value, JsError>) -> Result<(), Failure> {
        self.entry_call(|s| {
            let Some(deferred) = s.deferreds.borrow_mut().take(d.slot) else { return Ok(()) };
            match r {
                Ok(v) => {
                    let v = s.to_js(v)?;
                    s.check(unsafe { napi_resolve_deferred(s.env, deferred, v) })
                }
                Err(e) => {
                    let err = s.error(&e)?;
                    s.check(unsafe { napi_reject_deferred(s.env, deferred, err) })
                }
            }
        })
    }

    fn drain(&mut self) -> Result<(), Failure> {
        let rt = self.rt;
        match guard(|| unsafe { sth_drain(rt) })? {
            0 => Ok(()),
            _ => Err(Failure::Js(JsError::new("a microtask threw"))),
        }
    }

    fn collect(&mut self) -> Result<(), Failure> {
        let rt = self.rt;
        guard(|| unsafe { sth_collect(rt) })?;
        crate::trim_malloc();
        Ok(())
    }

    fn heap(&mut self) -> HeapStats {
        heap_stats(self.rt)
    }

    fn census(&mut self) -> Result<String, Failure> {
        let rt = self.rt;
        guard(|| census(rt))
    }

    fn dispose(self: Box<Self>, leak: bool) {
        if let Some(guard) = &self.interrupt {
            *guard.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        if leak {
            std::mem::forget(self);
            return;
        }
        let rt = self.rt;
        let Hermes { state, entries, builtins, .. } = *self;
        let _ = guard(|| unsafe { sth_destroy(rt) });
        drop(state);
        drop(entries);
        drop(builtins);
    }
}