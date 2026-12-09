#![allow(non_camel_case_types)]

use std::ffi::{c_char, c_void};

pub type Enc = u64;

#[repr(C)]
pub struct SjVm {
    _opaque: [u8; 0],
}

pub type SjSink = unsafe extern "C" fn(*mut c_void, *const c_char, usize);
pub type SjNative = unsafe extern "C" fn(data: *mut c_void, vm: *mut SjVm, argc: usize, argv: *const Enc, out: *mut Enc) -> i32;
pub type SjFree = unsafe extern "C" fn(data: *mut c_void, context: *mut c_void);

pub const K_UNDEFINED: i32 = 0;
pub const K_NULL: i32 = 1;
pub const K_BOOL: i32 = 2;
pub const K_NUMBER: i32 = 3;
pub const K_STRING: i32 = 4;
pub const K_OBJECT: i32 = 6;
pub const K_FUNCTION: i32 = 7;
pub const K_BIGINT: i32 = 8;
pub const K_ARRAY: i32 = 9;
pub const K_BYTES: i32 = 10;

pub const ERR_ERROR: i32 = 0;
pub const ERR_TYPE: i32 = 1;
pub const ERR_RANGE: i32 = 2;
pub const ERR_SYNTAX: i32 = 3;

pub const TYPED_U8: i32 = 0;
pub const TYPED_I32: i32 = 1;
pub const TYPED_F64: i32 = 2;

unsafe extern "C" {
    pub fn sj_init(options: *const c_char) -> bool;
    pub fn sj_set_heap_limit(vm: *mut SjVm, bytes: usize);
    pub fn sj_take_over_limit(vm: *mut SjVm) -> bool;
    pub fn sj_terminating(vm: *mut SjVm) -> bool;
    pub fn sj_thread_exit();
    pub fn sj_release_free();
    pub fn sj_note(phase: *const c_char, detail: *const u8, len: usize);
    pub fn sj_create() -> *mut SjVm;
    pub fn sj_set_wake(wake: Option<unsafe extern "C" fn(*mut c_void)>, ctx: *mut c_void);
    pub fn sj_destroy(vm: *mut SjVm);
    pub fn sj_lock(vm: *mut SjVm);
    pub fn sj_unlock(vm: *mut SjVm);
    pub fn sj_take_exception(vm: *mut SjVm) -> Enc;
    pub fn sj_global(vm: *mut SjVm) -> Enc;
    pub fn sj_undefined() -> Enc;
    pub fn sj_null() -> Enc;
    pub fn sj_bool(b: bool) -> Enc;
    pub fn sj_number(d: f64) -> Enc;
    pub fn sj_eval(vm: *mut SjVm, src: *const u8, len: usize, url: *const u8, url_len: usize, out: *mut Enc) -> i32;
    pub fn sj_eval_unit(vm: *mut SjVm, src: *const u8, len: usize, release_source: Option<unsafe extern "C" fn(*mut c_void)>, source_context: *mut c_void, url: *const u8, url_len: usize, bytecode: *const u8, bytecode_len: usize, release_bytecode: Option<unsafe extern "C" fn(*mut c_void)>, bytecode_context: *mut c_void, out: *mut Enc) -> i32;
    pub fn sj_bytecode(src: *const u8, len: usize, url: *const u8, url_len: usize, sink: SjSink, context: *mut c_void) -> i32;
    pub fn sj_call(vm: *mut SjVm, f: Enc, this: Enc, args: Enc, out: *mut Enc) -> i32;
    pub fn sj_drain(vm: *mut SjVm);
    pub fn sj_kind(v: Enc) -> i32;
    pub fn sj_as_number(v: Enc, out: *mut f64) -> bool;
    pub fn sj_as_bool(v: Enc, out: *mut bool) -> bool;
    pub fn sj_to_utf8(vm: *mut SjVm, v: Enc, sink: SjSink, ctx: *mut c_void) -> i32;
    pub fn sj_string(vm: *mut SjVm, p: *const u8, len: usize) -> Enc;
    pub fn sj_bytes(v: Enc, ptr: *mut *mut u8, len: *mut usize, pinned: *mut *mut c_void) -> bool;
    pub fn sj_unpin(pinned: *mut c_void);
    pub fn sj_bigint_i64(v: Enc, out: *mut i64) -> bool;
    pub fn sj_bigint(vm: *mut SjVm, n: i64) -> Enc;
    pub fn sj_object(vm: *mut SjVm) -> Enc;
    pub fn sj_array(vm: *mut SjVm, n: u32) -> Enc;
    pub fn sj_get(vm: *mut SjVm, obj: Enc, key: *const u8, len: usize, out: *mut Enc) -> i32;
    pub fn sj_get_value(vm: *mut SjVm, obj: Enc, key: Enc, out: *mut Enc) -> i32;
    pub fn sj_set(vm: *mut SjVm, obj: Enc, key: *const u8, len: usize, v: Enc) -> i32;
    pub fn sj_get_index(vm: *mut SjVm, obj: Enc, i: u32, out: *mut Enc) -> i32;
    pub fn sj_set_index(vm: *mut SjVm, obj: Enc, i: u32, v: Enc) -> i32;
    pub fn sj_length(vm: *mut SjVm, obj: Enc, out: *mut u32) -> i32;
    pub fn sj_keys(vm: *mut SjVm, obj: Enc, out: *mut Enc) -> i32;
    pub fn sj_array_buffer(vm: *mut SjVm, bytes: *mut c_void, len: usize, release: Option<SjFree>, ctx: *mut c_void) -> Enc;
    pub fn sj_typed_array(vm: *mut SjVm, ty: i32, buffer: Enc, count: usize) -> Enc;
    pub fn sj_json_parse(vm: *mut SjVm, p: *const u8, len: usize, out: *mut Enc) -> i32;
    pub fn sj_json_stringify(vm: *mut SjVm, v: Enc, sink: SjSink, ctx: *mut c_void) -> i32;
    pub fn sj_error(vm: *mut SjVm, kind: i32, msg: *const u8, len: usize) -> Enc;
    pub fn sj_function(vm: *mut SjVm, name: *const u8, len: usize, cb: SjNative, data: *mut c_void) -> Enc;
    pub fn sj_protect(vm: *mut SjVm, v: Enc);
    pub fn sj_unprotect(vm: *mut SjVm, v: Enc);
    pub fn sj_promise(vm: *mut SjVm) -> Enc;
    pub fn sj_settle(vm: *mut SjVm, promise: Enc, v: Enc, reject: bool) -> i32;
    pub fn sj_on_unhandled_rejection(vm: *mut SjVm, f: Enc) -> i32;
    pub fn sj_collect(vm: *mut SjVm, shrink: bool);
    pub fn sj_defer_jit(vm: *mut SjVm, scale: f64);
    pub fn sj_jit_enabled() -> bool;
    pub fn sj_trim() -> bool;
    pub fn sj_heap(vm: *mut SjVm, out: *mut f64);
    pub fn sj_timers_next_ms() -> f64;
    pub fn sj_timers_run() -> i32;
    pub fn sj_async_context_get(vm: *mut SjVm) -> Enc;
    pub fn sj_async_context_set(vm: *mut SjVm, v: Enc);
}