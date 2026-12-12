#![allow(non_camel_case_types)]

use std::ffi::{c_char, c_void};

pub type napi_env = *mut c_void;
pub type napi_value = *mut c_void;
pub type napi_ref = *mut c_void;
pub type napi_deferred = *mut c_void;
pub type napi_handle_scope = *mut c_void;
pub type napi_callback_info = *mut c_void;
pub type napi_status = i32;
/// Called by the shim's native entry with the function's data pointer, whose first field is this callback.
pub type native_call = unsafe extern "C" fn(napi_env, napi_callback_info, *mut c_void) -> napi_value;
pub type napi_finalize = Option<unsafe extern "C-unwind" fn(napi_env, *mut c_void, *mut c_void)>;
pub type buffer_finalize = Option<unsafe extern "C-unwind" fn(*const u8, usize, *mut c_void)>;

pub const NAPI_OK: napi_status = 0;
pub const NAPI_UNDEFINED: i32 = 0;
pub const NAPI_STRING: i32 = 4;
pub const NAPI_OBJECT: i32 = 6;
pub const NAPI_FUNCTION: i32 = 7;
pub const NAPI_UINT8_ARRAY: i32 = 1;
pub const NAPI_INT32_ARRAY: i32 = 5;
pub const NAPI_FLOAT64_ARRAY: i32 = 8;
pub const NAPI_BIGINT: i32 = 9;

#[repr(C)]
pub struct hermes_bytecode_flags {
    pub struct_size: usize,
    pub persistent: bool,
    pub hides_epilogue: bool,
    pub funcs_are_builtins: bool,
    pub names_frames_by_source_url: bool,
    pub reserved: [u8; 8],
}

#[repr(C)]
pub struct sth_config {
    pub size: u32,
    pub jit: u8,
    pub force_jit: u8,
    /// Allocate in the old generation until the VM's first full collection.
    pub boot_old_gen: u8,
    pub pad: [u8; 1],
    pub init_heap_mb: u32,
    pub max_heap_mb: u32,
    pub occupancy: f64,
    pub jit_threshold: u32,
}

#[repr(C)]
#[derive(Default)]
pub struct sth_heap {
    pub allocated: u64,
    pub heap_size: u64,
    pub va: u64,
    pub malloc_estimate: u64,
    pub external: u64,
    pub collections: u32,
}

unsafe extern "C-unwind" {
    pub fn sth_on_fatal(hook: unsafe extern "C-unwind" fn(*const c_char));
    pub fn sth_create(c: *const sth_config) -> *mut c_void;
    pub fn sth_env(rt: *mut c_void, host: *mut c_void) -> napi_env;
    pub fn sth_interrupt(rt: *mut c_void);
    pub fn sth_destroy(rt: *mut c_void);
    pub fn sth_guard(f: unsafe extern "C" fn(*mut c_void), data: *mut c_void, msg: *mut c_char, cap: usize) -> i32;
    pub fn sth_drain(rt: *mut c_void) -> i32;
    pub fn sth_escape_pending() -> i32;
    pub fn sth_create_native(env: napi_env, name: *const c_char, len: usize, data: *mut c_void, r: *mut napi_value) -> napi_status;
    pub fn sth_collect(rt: *mut c_void);
    pub fn sth_heap_info(rt: *mut c_void, out: *mut sth_heap);
    pub fn sth_heap_snapshot(rt: *mut c_void, path: *const c_char) -> i32;
    pub fn sth_heap_census(rt: *mut c_void, out: *mut c_char, cap: usize) -> usize;

    #[link_name = "sth_run_bytecode"]
    pub fn hermes_run_bytecode(env: napi_env, data: *const u8, size: usize, finalize: buffer_finalize, hint: *mut c_void, url: *const c_char, flags: *const hermes_bytecode_flags, result: *mut napi_value) -> napi_status;
    pub fn sth_free_bytecode(b: *mut u8);
    pub fn sth_run_source(env: napi_env, src: *const u8, size: usize, url: *const c_char, lazy: i32, interruptible: i32, result: *mut napi_value) -> napi_status;
    pub fn sth_compile_free(src: *const u8, size: usize, url: *const c_char, optimize: i32, out: *mut *mut u8, out_size: *mut usize, err: *mut c_char, cap: usize) -> i32;

    #[link_name = "sth_napi_create_bigint_int64"]
    pub fn napi_create_bigint_int64(env: napi_env, value: i64, result: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_get_value_bigint_int64"]
    pub fn napi_get_value_bigint_int64(env: napi_env, value: napi_value, result: *mut i64, lossless: *mut bool) -> napi_status;
    #[link_name = "sth_napi_get_property_names"]
    pub fn napi_get_property_names(env: napi_env, object: napi_value, result: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_get_array_length"]
    pub fn napi_get_array_length(env: napi_env, value: napi_value, result: *mut u32) -> napi_status;
    #[link_name = "sth_napi_get_element"]
    pub fn napi_get_element(env: napi_env, object: napi_value, index: u32, result: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_get_property"]
    pub fn napi_get_property(env: napi_env, object: napi_value, key: napi_value, result: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_get_global"]
    pub fn napi_get_global(env: napi_env, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_get_undefined"]
    pub fn napi_get_undefined(env: napi_env, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_get_null"]
    pub fn napi_get_null(env: napi_env, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_get_boolean"]
    pub fn napi_get_boolean(env: napi_env, v: bool, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_create_double"]
    pub fn napi_create_double(env: napi_env, v: f64, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_create_string_utf8"]
    pub fn napi_create_string_utf8(env: napi_env, s: *const c_char, len: usize, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_create_object"]
    pub fn napi_create_object(env: napi_env, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_create_array_with_length"]
    pub fn napi_create_array_with_length(env: napi_env, len: usize, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_set_element"]
    pub fn napi_set_element(env: napi_env, o: napi_value, i: u32, v: napi_value) -> napi_status;
    #[link_name = "sth_napi_is_array"]
    pub fn napi_is_array(env: napi_env, v: napi_value, r: *mut bool) -> napi_status;
    #[link_name = "sth_napi_set_property"]
    pub fn napi_set_property(env: napi_env, o: napi_value, k: napi_value, v: napi_value) -> napi_status;
    #[link_name = "sth_napi_set_named_property"]
    pub fn napi_set_named_property(env: napi_env, o: napi_value, k: *const c_char, v: napi_value) -> napi_status;
    #[link_name = "sth_napi_get_named_property"]
    pub fn napi_get_named_property(env: napi_env, o: napi_value, k: *const c_char, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_get_cb_info"]
    pub fn napi_get_cb_info(env: napi_env, info: napi_callback_info, argc: *mut usize, argv: *mut napi_value, this: *mut napi_value, data: *mut *mut c_void) -> napi_status;
    #[link_name = "sth_napi_call_function"]
    pub fn napi_call_function(env: napi_env, recv: napi_value, f: napi_value, argc: usize, argv: *const napi_value, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_typeof"]
    pub fn napi_typeof(env: napi_env, v: napi_value, r: *mut i32) -> napi_status;
    #[link_name = "sth_napi_get_value_double"]
    pub fn napi_get_value_double(env: napi_env, v: napi_value, r: *mut f64) -> napi_status;
    #[link_name = "sth_napi_get_value_bool"]
    pub fn napi_get_value_bool(env: napi_env, v: napi_value, r: *mut bool) -> napi_status;
    #[link_name = "sth_napi_get_value_string_utf8"]
    pub fn napi_get_value_string_utf8(env: napi_env, v: napi_value, buf: *mut c_char, size: usize, r: *mut usize) -> napi_status;
    #[link_name = "sth_napi_coerce_to_string"]
    pub fn napi_coerce_to_string(env: napi_env, v: napi_value, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_is_typedarray"]
    pub fn napi_is_typedarray(env: napi_env, v: napi_value, r: *mut bool) -> napi_status;
    #[link_name = "sth_napi_get_typedarray_info"]
    pub fn napi_get_typedarray_info(env: napi_env, v: napi_value, ty: *mut i32, len: *mut usize, data: *mut *mut c_void, ab: *mut napi_value, off: *mut usize) -> napi_status;
    #[link_name = "sth_napi_is_arraybuffer"]
    pub fn napi_is_arraybuffer(env: napi_env, v: napi_value, r: *mut bool) -> napi_status;
    #[link_name = "sth_napi_get_arraybuffer_info"]
    pub fn napi_get_arraybuffer_info(env: napi_env, v: napi_value, data: *mut *mut c_void, len: *mut usize) -> napi_status;
    #[link_name = "sth_napi_is_dataview"]
    pub fn napi_is_dataview(env: napi_env, v: napi_value, r: *mut bool) -> napi_status;
    #[link_name = "sth_napi_get_dataview_info"]
    pub fn napi_get_dataview_info(env: napi_env, v: napi_value, len: *mut usize, data: *mut *mut c_void, ab: *mut napi_value, off: *mut usize) -> napi_status;
    #[link_name = "sth_napi_detach_arraybuffer"]
    pub fn napi_detach_arraybuffer(env: napi_env, buffer: napi_value) -> napi_status;
    #[link_name = "sth_napi_create_arraybuffer"]
    pub fn napi_create_arraybuffer(env: napi_env, len: usize, data: *mut *mut c_void, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_create_external_arraybuffer"]
    pub fn napi_create_external_arraybuffer(env: napi_env, data: *mut c_void, len: usize, fin: napi_finalize, hint: *mut c_void, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_create_typedarray"]
    pub fn napi_create_typedarray(env: napi_env, ty: i32, len: usize, ab: napi_value, off: usize, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_create_reference"]
    pub fn napi_create_reference(env: napi_env, v: napi_value, count: u32, r: *mut napi_ref) -> napi_status;
    #[link_name = "sth_napi_delete_reference"]
    pub fn napi_delete_reference(env: napi_env, r: napi_ref) -> napi_status;
    #[link_name = "sth_napi_get_reference_value"]
    pub fn napi_get_reference_value(env: napi_env, r: napi_ref, v: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_create_promise"]
    pub fn napi_create_promise(env: napi_env, d: *mut napi_deferred, p: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_resolve_deferred"]
    pub fn napi_resolve_deferred(env: napi_env, d: napi_deferred, v: napi_value) -> napi_status;
    #[link_name = "sth_napi_reject_deferred"]
    pub fn napi_reject_deferred(env: napi_env, d: napi_deferred, v: napi_value) -> napi_status;
    #[link_name = "sth_napi_create_error"]
    pub fn napi_create_error(env: napi_env, code: napi_value, msg: napi_value, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_create_type_error"]
    pub fn napi_create_type_error(env: napi_env, code: napi_value, msg: napi_value, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_throw"]
    pub fn napi_throw(env: napi_env, e: napi_value) -> napi_status;
    #[link_name = "sth_napi_is_exception_pending"]
    pub fn napi_is_exception_pending(env: napi_env, r: *mut bool) -> napi_status;
    #[link_name = "sth_napi_get_and_clear_last_exception"]
    pub fn napi_get_and_clear_last_exception(env: napi_env, r: *mut napi_value) -> napi_status;
    #[link_name = "sth_napi_open_handle_scope"]
    pub fn napi_open_handle_scope(env: napi_env, r: *mut napi_handle_scope) -> napi_status;
    #[link_name = "sth_napi_close_handle_scope"]
    pub fn napi_close_handle_scope(env: napi_env, s: napi_handle_scope) -> napi_status;
}