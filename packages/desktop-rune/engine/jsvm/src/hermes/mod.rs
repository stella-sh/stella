mod ffi;

use std::cell::RefCell;
use std::ffi::{CStr, CString, c_char, c_void};
use std::ptr::null_mut;
use std::rc::Rc;
use std::sync::{Arc, Once};

use ffi::*;

use crate::cache::BytecodeCache;
use crate::host::{Config, DeferredId, FnId};
use crate::value::{Args, Cx, CxShared, JsError, Module, NativeFn, Value};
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

struct State {
    env: napi_env,
    generation: u32,
    fns: RefCell<Slab<napi_ref>>,
    deferreds: RefCell<Slab<napi_deferred>>,
    json_parse: RefCell<napi_ref>,
    json_stringify: RefCell<napi_ref>,
    cx: RefCell<Option<CxShared>>,
}

struct Entry {
    state: *const State,
    module: Arc<Module>,
    index: usize,
}

#[expect(clippy::vec_box, reason = "napi keeps raw pointers to each entry, so entries must not move")]
pub struct Hermes {
    rt: *mut c_void,
    state: Rc<State>,
    entries: Vec<Box<Entry>>,
    builtins: Vec<Box<Builtin>>,
    cache: Option<Arc<BytecodeCache>>,
}

struct Builtin {
    state: *const State,
    rt: *mut c_void,
    cache: Option<Arc<BytecodeCache>>,
    kind: u8,
}

const LOAD_UNIT: u8 = 0;
/// Hermes compiles files under 64 KB eagerly even when lazy compilation is requested.
const LAZY_ABOVE: usize = 1 << 16;
const GC: u8 = 1;
const HEAP_STATS: u8 = 2;

unsafe extern "C-unwind" fn builtin(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc = 3usize;
    let mut argv = vec![null_mut(); 3];
    let mut data = null_mut();
    unsafe { napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), null_mut(), &mut data) };
    argv.truncate(argc.min(3));
    // SAFETY: `data` is the `Builtin` registered with this function, alive as long as the VM.
    let b = unsafe { &*(data as *const Builtin) };
    let state = unsafe { &*b.state };
    let args = NapiArgs { state, argv };
    let r = match b.kind {
        GC => {
            unsafe { sth_collect(b.rt) };
            state.to_js(Value::Undefined)
        }
        HEAP_STATS => {
            let mut h = sth_heap::default();
            unsafe { sth_heap_info(b.rt, &mut h) };
            state.to_js(Value::Json(format!("{{\"allocated\":{},\"heapSize\":{},\"va\":{},\"malloc\":{},\"external\":{},\"collections\":{}}}", h.allocated, h.heap_size, h.va, h.malloc_estimate, h.external, h.collections)))
        }
        _ => load_unit(state, b, &args),
    };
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
    let source: &[u8] = if args.kind(2) == "string" {
        owned_source = args.string(2)?;
        owned_source.as_bytes()
    } else {
        args.bytes(2)?
    };
    let curl = CString::new(url.as_str()).unwrap_or_default();
    let map = b.cache.as_ref().and_then(|c| c.lookup(key.as_deref(), source));
    let mut result = null_mut();
    let status = match map {
        Some(map) => {
            let (ptr, len) = (map.as_ptr(), map.len());
            let hint = Box::into_raw(Box::new(Owned::Map(map))) as *mut c_void;
            let flags = hermes_bytecode_flags { struct_size: std::mem::size_of::<hermes_bytecode_flags>(), persistent: true, hides_epilogue: false, funcs_are_builtins: false };
            unsafe { hermes_run_bytecode(state.env, ptr, len, Some(free_owned), hint, curl.as_ptr(), &flags, &mut result) }
        }
        None => {
            let lazy = source.len() > LAZY_ABOVE;
            let status = unsafe { sth_run_source(state.env, source.as_ptr(), source.len(), curl.as_ptr(), lazy as i32, &mut result) };
            if status == NAPI_OK
                && let Some(cache) = &b.cache
            {
                cache.fill_later((key, url, source.to_vec()));
            }
            status
        }
    };
    state.check(status)?;
    Ok(result)
}

pub(crate) fn compile_free(src: &[u8], url: &str, optimize: bool) -> Result<Vec<u8>, JsError> {
    let url = CString::new(url).unwrap_or_default();
    let (mut out, mut len) = (null_mut(), 0usize);
    let mut err = vec![0u8; 1024];
    let rc = unsafe { sth_compile_free(src.as_ptr(), src.len(), url.as_ptr(), optimize as i32, &mut out, &mut len, err.as_mut_ptr() as *mut c_char, err.len()) };
    if rc != 0 {
        let msg = CStr::from_bytes_until_nul(&err).map(|c| c.to_string_lossy().into_owned()).unwrap_or_default();
        return Err(JsError { name: "SyntaxError".into(), message: msg, stack: None });
    }
    // SAFETY: Hermes returned `len` malloc'd bytes at `out`, freed right after copying.
    let bytes = unsafe { std::slice::from_raw_parts(out, len) }.to_vec();
    unsafe { sth_free_bytecode(out) };
    Ok(bytes)
}

fn compile_in(s: &State, src: &[u8], url: &CStr, optimize: bool) -> Result<Vec<u8>, JsError> {
    let mut owned = Vec::with_capacity(src.len() + 1);
    owned.extend_from_slice(src);
    owned.push(0);
    let flags = hermes_compile_flags { struct_size: std::mem::size_of::<hermes_compile_flags>(), strict: false, optimize, emit_async_break_check: false, enable_ts: false };
    let (mut out, mut len) = (null_mut(), 0usize);
    s.check(unsafe { sth_compile(s.env, owned.as_ptr(), owned.len(), url.as_ptr(), &flags, &mut out, &mut len) })?;
    // SAFETY: Hermes returned `len` bytes at `out`, freed right after copying.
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

unsafe extern "C-unwind" fn guarded_call(data: *mut c_void) {
    // SAFETY: `data` is the `Guarded` owned by `guard` for the duration of this call.
    let g = unsafe { &mut *(data as *mut Guarded) };
    if let Some(f) = g.f.take() {
        f();
    }
}

fn guard<R>(f: impl FnOnce() -> R) -> Result<R, Failure> {
    let mut out = None;
    let mut g = Guarded { f: Some(Box::new(|| out = Some(f()))) };
    let mut msg = [0 as c_char; 512];
    // SAFETY: `g` outlives the call; `msg` is a writable buffer of the given size.
    let code = unsafe { sth_guard(guarded_call, &mut g as *mut Guarded as *mut c_void, msg.as_mut_ptr(), msg.len()) };
    drop(g);
    // SAFETY: the shim NUL-terminates `msg`.
    let text = || unsafe { CStr::from_ptr(msg.as_ptr()) }.to_string_lossy().into_owned();
    match code {
        0 => Ok(out.expect("guarded closure ran")),
        2 => Err(Failure::Oom(text())),
        _ => Err(Failure::Dead(text())),
    }
}

impl State {
    fn check(&self, status: napi_status) -> Result<(), JsError> {
        if status == NAPI_OK {
            return Ok(());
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
            (Some(message), name, stack) => JsError { name: name.unwrap_or_else(|| "Error".into()), message, stack },
            (None, ..) => JsError { name: "Error".into(), message: self.to_string(e).unwrap_or_else(|_| "(unprintable exception)".into()), stack: None },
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
            Value::Bytes(b) => return self.bytes(BytesOwner::Vec(b)),
            Value::Shared(b) => return self.bytes(BytesOwner::Shared(b)),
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

    fn bytes(&self, owner: BytesOwner) -> Result<napi_value, JsError> {
        let len = owner.len();
        let mut ab = null_mut();
        if len == 0 {
            let mut data = null_mut();
            self.check(unsafe { napi_create_arraybuffer(self.env, 0, &mut data, &mut ab) })?;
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
        let mut arr = null_mut();
        self.check(unsafe { napi_create_typedarray(self.env, NAPI_UINT8_ARRAY, len, ab, 0, &mut arr) })?;
        Ok(arr)
    }

    fn throw(&self, e: &JsError) {
        let (Ok(msg), Ok(name)) = (self.string(&e.message), self.string(&e.name)) else { return };
        let mut err = null_mut();
        unsafe {
            if e.name == "TypeError" {
                napi_create_type_error(self.env, null_mut(), msg, &mut err);
            } else {
                napi_create_error(self.env, null_mut(), msg, &mut err);
                napi_set_named_property(self.env, err, c"name".as_ptr(), name);
            }
            napi_throw(self.env, err);
        }
    }
}

enum BytesOwner {
    Vec(Vec<u8>),
    Shared(Arc<[u8]>),
}

impl BytesOwner {
    fn len(&self) -> usize {
        match self {
            BytesOwner::Vec(v) => v.len(),
            BytesOwner::Shared(s) => s.len(),
        }
    }
    fn ptr(&self) -> *const u8 {
        match self {
            BytesOwner::Vec(v) => v.as_ptr(),
            BytesOwner::Shared(s) => s.as_ptr(),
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
    fn byte_view(&self, v: napi_value) -> Option<(*const u8, usize)> {
        let env = self.state.env;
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
                if self.byte_view(v).is_some() {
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
        let (ptr, len) = self.byte_view(self.arg(i)?).ok_or_else(|| JsError::type_error(format!("argument {i} must be a Uint8Array or ArrayBuffer")))?;
        if len == 0 || ptr.is_null() {
            return Ok(&[]);
        }
        // SAFETY: the buffer belongs to an argument the VM keeps alive for the duration of this call.
        Ok(unsafe { std::slice::from_raw_parts(ptr, len) })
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
        let Some(&v) = self.argv.get(i) else { return Ok(Value::Undefined) };
        Ok(match self.kind(i) {
            "undefined" => Value::Undefined,
            "null" => Value::Null,
            "boolean" => Value::Bool(self.bool(i)?),
            "number" => Value::Number(self.f64(i)?),
            "string" => Value::String(self.string(i)?),
            "bytes" => Value::Bytes(self.bytes(i)?.to_vec()),
            "function" => Value::Function(self.state.keep_fn(v)?),
            _ => Value::Json(self.json(i)?),
        })
    }
}

unsafe extern "C-unwind" fn trampoline(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc = 8usize;
    let mut argv = vec![null_mut(); 8];
    let mut data = null_mut();
    unsafe { napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), null_mut(), &mut data) };
    if argc > argv.len() {
        argv.resize(argc, null_mut());
        unsafe { napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), null_mut(), &mut data) };
    }
    argv.truncate(argc);
    // SAFETY: `data` is the `Entry` registered with this function, alive as long as the VM.
    let entry = unsafe { &*(data as *const Entry) };
    let state = unsafe { &*entry.state };
    let args = NapiArgs { state, argv };
    let shared = state.cx.borrow().clone().expect("modules installed");
    let mut cx = Cx { shared: &shared };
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
    Vec(#[allow(dead_code)] Vec<u8>),
    Map(#[allow(dead_code)] Arc<memmap2::Mmap>),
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

impl Hermes {
    pub fn create(config: &Config, generation: u32, cache: Option<Arc<BytecodeCache>>) -> Result<Hermes, String> {
        FATAL.call_once(|| unsafe { sth_on_fatal(on_fatal) });
        let c = sth_config {
            size: std::mem::size_of::<sth_config>() as u32,
            jit: config.jit as u8,
            force_jit: 0,
            pad: [0; 2],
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
            deferreds: RefCell::new(Slab::new()),
            json_parse: RefCell::new(null_mut()),
            json_stringify: RefCell::new(null_mut()),
            cx: RefCell::new(None),
        });
        let h = Hermes { rt, state, entries: Vec::new(), builtins: Vec::new(), cache };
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

    fn install(&mut self, modules: &[Arc<Module>], cx: CxShared) -> Result<(), Failure> {
        *self.state.cx.borrow_mut() = Some(cx);
        let state_ptr = Rc::as_ptr(&self.state);
        let mut entries = Vec::new();
        let builtins: Vec<Box<Builtin>> = [LOAD_UNIT, GC, HEAP_STATS].into_iter().map(|kind| Box::new(Builtin { state: state_ptr, rt: self.rt, cache: self.cache.clone(), kind })).collect();
        for m in modules {
            for index in 0..m.functions.len() {
                entries.push(Box::new(Entry { state: state_ptr, module: m.clone(), index }));
            }
        }
        let r = self.entry_call(|s| {
            let env = s.env;
            let mut native = null_mut();
            s.check(unsafe { napi_create_object(env, &mut native) })?;
            let mut i = 0;
            for m in modules {
                let mut obj = null_mut();
                s.check(unsafe { napi_create_object(env, &mut obj) })?;
                for (name, _) in &m.functions {
                    let entry = &entries[i];
                    i += 1;
                    let mut f = null_mut();
                    s.check(unsafe { napi_create_function(env, name.as_ptr() as *const c_char, name.len(), Some(trampoline), &**entry as *const Entry as *mut c_void, &mut f) })?;
                    let key = s.string(name)?;
                    s.check(unsafe { napi_set_property(env, obj, key, f) })?;
                }
                if m.name == "core" {
                    for (b, name) in builtins.iter().zip(["loadUnit", "gc", "heapStats"]) {
                        let mut f = null_mut();
                        s.check(unsafe { napi_create_function(env, name.as_ptr() as *const c_char, name.len(), Some(builtin), &**b as *const Builtin as *mut c_void, &mut f) })?;
                        let key = s.string(name)?;
                        s.check(unsafe { napi_set_property(env, obj, key, f) })?;
                    }
                }
                let key = s.string(&m.name)?;
                s.check(unsafe { napi_set_property(env, native, key, obj) })?;
            }
            s.check(unsafe { napi_set_named_property(env, s.global(), c"__stellaNative".as_ptr(), native) })
        });
        self.entries.extend(entries);
        self.builtins.extend(builtins);
        r
    }

    fn eval(&mut self, code: Code<'_>, url: &str) -> Result<Option<FnId>, Failure> {
        let url = CString::new(url).unwrap_or_default();
        self.entry_call(|s| {
            let mut result = null_mut();
            let status = match code {
                Code::Source(src) => {
                    let mut owned = Vec::with_capacity(src.len() + 1);
                    owned.extend_from_slice(src);
                    owned.push(0);
                    let (ptr, len) = (owned.as_ptr(), owned.len());
                    let hint = Box::into_raw(Box::new(Owned::Vec(owned))) as *mut c_void;
                    let flags = hermes_run_script_flags { struct_size: std::mem::size_of::<hermes_run_script_flags>(), strict: false, enable_ts: false, persistent: false };
                    unsafe { hermes_run_script(s.env, ptr, len, Some(free_owned), hint, url.as_ptr(), &flags, &mut result) }
                }
                Code::Bytecode(map) => {
                    let (ptr, len) = (map.as_ptr(), map.len());
                    let hint = Box::into_raw(Box::new(Owned::Map(map))) as *mut c_void;
                    let flags = hermes_bytecode_flags { struct_size: std::mem::size_of::<hermes_bytecode_flags>(), persistent: true, hides_epilogue: false, funcs_are_builtins: false };
                    unsafe { hermes_run_bytecode(s.env, ptr, len, Some(free_owned), hint, url.as_ptr(), &flags, &mut result) }
                }
            };
            s.check(status)?;
            let mut t = 0;
            unsafe { napi_typeof(s.env, result, &mut t) };
            if t == NAPI_FUNCTION { s.keep_fn(result).map(Some) } else { Ok(None) }
        })
    }

    fn compile(&mut self, src: &[u8], url: &str, optimize: bool) -> Result<Vec<u8>, Failure> {
        let url = CString::new(url).unwrap_or_default();
        self.entry_call(|s| compile_in(s, src, &url, optimize))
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

    fn settle(&mut self, d: DeferredId, r: Result<Value, String>) -> Result<(), Failure> {
        self.entry_call(|s| {
            let Some(deferred) = s.deferreds.borrow_mut().take(d.slot) else { return Ok(()) };
            match r {
                Ok(v) => {
                    let v = s.to_js(v)?;
                    s.check(unsafe { napi_resolve_deferred(s.env, deferred, v) })
                }
                Err(msg) => {
                    let m = s.string(&msg)?;
                    let mut err = null_mut();
                    unsafe { napi_create_error(s.env, null_mut(), m, &mut err) };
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

    fn collect(&mut self) {
        let rt = self.rt;
        let _ = guard(|| unsafe { sth_collect(rt) });
    }

    fn heap(&mut self) -> HeapStats {
        let mut h = sth_heap::default();
        unsafe { sth_heap_info(self.rt, &mut h) };
        HeapStats { allocated: h.allocated, heap_size: h.heap_size, va: h.va, malloc_estimate: h.malloc_estimate, collections: h.collections }
    }

    fn dispose(self: Box<Self>, leak: bool) {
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