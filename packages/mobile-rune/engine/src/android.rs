//! The Android app's JNI surface over the C API (`ffi.rs`): `com.stella.rune.Engine`'s native
//! methods, one per `sme_*` function, plus the `ANativeWindow` a `SurfaceView` hands over and
//! the engine's stderr routed to logcat (`adb logcat -s stella-engine`).
//!
//! Threads are as in `ffi.rs`: `nativePush` from the JS thread, everything else on the main
//! (UI) thread. The callbacks object's `event([B)`, `nativeMessage([B)` and `wake()` are called
//! on the main thread (`wake` from any thread).

#![allow(unsafe_code)]

use std::ffi::{CString, c_char, c_void};
use std::sync::OnceLock;

use jni::JNIEnv;
use jni::JavaVM;
use jni::objects::{GlobalRef, JByteArray, JByteBuffer, JClass, JDoubleArray, JObject, JString, JValue};
use jni::sys::{jboolean, jdouble, jfloat, jint, jlong};

use crate::ffi::{self, Host};

#[link(name = "android")]
unsafe extern "C" {
    fn ANativeWindow_fromSurface(env: *mut jni::sys::JNIEnv, surface: jni::sys::jobject) -> *mut c_void;
    fn ANativeWindow_release(window: *mut c_void);
}

#[link(name = "log")]
unsafe extern "C" {
    fn __android_log_write(prio: i32, tag: *const c_char, text: *const c_char) -> i32;
}

/// Releases a window reference taken with `ANativeWindow_fromSurface`.
///
/// # Safety
/// `window` must be null or a reference the caller owns.
pub(crate) unsafe fn release_window(window: *mut c_void) {
    if !window.is_null() {
        // SAFETY: per the contract above.
        unsafe { ANativeWindow_release(window) };
    }
}

static JVM: OnceLock<JavaVM> = OnceLock::new();
static CALLBACKS: OnceLock<GlobalRef> = OnceLock::new();

fn call(method: &str, sig: &str, bytes: Option<&[u8]>) {
    let (Some(vm), Some(cb)) = (JVM.get(), CALLBACKS.get()) else { return };
    let Ok(mut env) = vm.attach_current_thread_permanently() else { return };
    match bytes {
        Some(b) => {
            let Ok(arr) = env.byte_array_from_slice(b) else { return };
            let _ = env.call_method(cb.as_obj(), method, sig, &[JValue::Object(&arr)]);
            let _ = env.delete_local_ref(arr);
        }
        None => {
            let _ = env.call_method(cb.as_obj(), method, sig, &[]);
        }
    }
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_describe();
        let _ = env.exception_clear();
    }
}

extern "C" fn on_event(_ctx: *mut c_void, json: *const u8, len: usize) {
    // SAFETY: the engine passes `len` readable bytes.
    call("event", "([B)V", Some(unsafe { std::slice::from_raw_parts(json, len) }));
}

extern "C" fn on_native(_ctx: *mut c_void, json: *const u8, len: usize) {
    // SAFETY: the engine passes `len` readable bytes.
    call("nativeMessage", "([B)V", Some(unsafe { std::slice::from_raw_parts(json, len) }));
}

extern "C" fn on_wake(_ctx: *mut c_void) {
    call("wake", "()V", None);
}

/// The engine reports on stderr (`eprintln!`), which Android drops: a pipe carries it to logcat.
fn stderr_to_logcat() {
    static STARTED: OnceLock<()> = OnceLock::new();
    STARTED.get_or_init(|| {
        let mut fds = [0i32; 2];
        // SAFETY: plain POSIX calls on fds this process owns.
        unsafe {
            if libc::pipe(fds.as_mut_ptr()) != 0 {
                return;
            }
            libc::dup2(fds[1], 1);
            libc::dup2(fds[1], 2);
            libc::close(fds[1]);
        }
        let read_fd = fds[0];
        let _ = std::thread::Builder::new().name("stella-engine-log".into()).spawn(move || {
            use std::io::{BufRead, BufReader};
            use std::os::fd::FromRawFd;
            // SAFETY: the read end is ours alone from here on.
            let file = unsafe { std::fs::File::from_raw_fd(read_fd) };
            let tag = c"stella-engine";
            for line in BufReader::new(file).lines() {
                let Ok(line) = line else { break };
                if let Ok(text) = CString::new(line) {
                    // SAFETY: both strings are NUL-terminated and live for the call.
                    unsafe { __android_log_write(4, tag.as_ptr(), text.as_ptr()) };
                }
            }
        });
    });
}

/// Hands ndk-context the JVM and the application Context, once. The app is an ordinary Activity
/// with a JNI bridge, not a NativeActivity, so nothing else sets it; the relayed device link's DNS
/// resolver (Iroh, in stella-p2p) reads Android's system DNS servers through it.
fn init_android_context(env: &JNIEnv, vm: &JavaVM, context: &JObject) {
    static CONTEXT: OnceLock<GlobalRef> = OnceLock::new();
    if CONTEXT.get().is_some() || context.is_null() {
        return;
    }
    let Ok(global) = env.new_global_ref(context) else { return };
    let raw = global.as_obj().as_raw();
    if CONTEXT.set(global).is_ok() {
        // SAFETY: the VM pointer is this process's JavaVM and `raw` a global reference kept alive
        // in CONTEXT for the life of the process; this runs once.
        unsafe { ndk_context::initialize_android_context(vm.get_java_vm_pointer().cast(), raw.cast()) };
    }
}

/// Gives Rune the app's cache directory (`Context.getCacheDir()`), where it keeps the Vulkan
/// pipeline cache between launches, so a warm launch reuses the pipelines an earlier one compiled.
/// HTML pages keep their compiled page shim in its `stella` folder (Android has no HOME for their usual one).
/// Runs before `sme_init` and the first `LayerHost`, as Rune requires; a JNI call that fails
/// leaves the cache off for this run and clears its exception.
fn set_pipeline_cache_dir(env: &mut JNIEnv, context: &JObject) {
    if context.is_null() {
        return;
    }
    let dir = app_cache_dir(env, context);
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
    }
    if let Some(dir) = dir {
        // In a folder of its own: the bytecode cache trusts a folder only when its parent is private, and Android's
        // cache dir is group-writable (the app's own cache group).
        stella_htmlpage::set_cache_dir(std::path::Path::new(&dir).join("stella"));
        rune::embed::set_pipeline_cache_dir(dir);
    }
}

/// `context.getCacheDir().getAbsolutePath()`, or None when any step fails.
fn app_cache_dir(env: &mut JNIEnv, context: &JObject) -> Option<String> {
    let file = env.call_method(context, "getCacheDir", "()Ljava/io/File;", &[]).ok()?.l().ok()?;
    if file.is_null() {
        return None;
    }
    let path = env.call_method(&file, "getAbsolutePath", "()Ljava/lang/String;", &[]).ok()?.l().ok()?;
    let _ = env.delete_local_ref(file);
    if path.is_null() {
        return None;
    }
    let path = JString::from(path);
    let dir: String = env.get_string(&path).ok()?.into();
    let _ = env.delete_local_ref(path);
    Some(dir)
}

fn host(h: jlong) -> *mut Host {
    h as usize as *mut Host
}

/// Once per process: `callbacks` must live as long as it (the app's process-level `App`, not an
/// activity, which the system may destroy and recreate while the engine and the JS carry on). A
/// later call (a recreated activity) changes nothing.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeInit(mut env: JNIEnv, _class: JClass, callbacks: JObject, context: JObject) {
    if CALLBACKS.get().is_some() {
        return;
    }
    stderr_to_logcat();
    if let Ok(vm) = env.get_java_vm() {
        init_android_context(&env, &vm, &context);
        let _ = JVM.set(vm);
    }
    if let Ok(g) = env.new_global_ref(callbacks) {
        let _ = CALLBACKS.set(g);
    }
    set_pipeline_cache_dir(&mut env, &context);
    ffi::sme_init(on_event, on_native, std::ptr::null_mut());
}

/// The JS was stopped for a new run (`app.reload`): clears what the old run left in the tree.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeResetTree(_env: JNIEnv, _class: JClass) {
    ffi::sme_reset_tree();
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativePush(env: JNIEnv, _class: JClass, frame: JByteArray, len: jint) {
    // Copied out first: pushing wakes the view through JNI, which a critical array section forbids.
    let Ok(mut bytes) = env.convert_byte_array(&frame) else { return };
    bytes.truncate(len.max(0) as usize);
    if bytes.is_empty() {
        return;
    }
    // SAFETY: `bytes` is a live buffer of its length.
    unsafe { ffi::sme_push(bytes.as_ptr(), bytes.len()) };
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativePushDirect(env: JNIEnv, _class: JClass, buffer: JByteBuffer, offset: jint, len: jint) {
    let (Ok(ptr), Ok(cap)) = (env.get_direct_buffer_address(&buffer), env.get_direct_buffer_capacity(&buffer)) else { return };
    let (off, len) = (offset.max(0) as usize, len.max(0) as usize);
    if ptr.is_null() || len == 0 || off.saturating_add(len) > cap {
        return;
    }
    // SAFETY: `off + len` lies within the live direct buffer; sme_push copies before returning.
    unsafe { ffi::sme_push(ptr.add(off), len) };
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeCreate(
    env: JNIEnv,
    _class: JClass,
    surface: JObject,
    w: jfloat,
    h: jfloat,
    scale: jfloat,
    dark: jboolean,
) -> jlong {
    // SAFETY: `surface` is a live android.view.Surface; the reference returned is ours.
    let window = unsafe { ANativeWindow_fromSurface(env.get_raw(), surface.as_raw()) };
    if window.is_null() {
        eprintln!("stella-mobile-engine: the Surface has no ANativeWindow");
        return 0;
    }
    // SAFETY: the window reference passes to the host.
    let h = unsafe { ffi::sme_create_android(window, w, h, scale, dark != 0, on_wake, std::ptr::null_mut()) };
    h as usize as jlong
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeSurfaceCreated(
    env: JNIEnv,
    _class: JClass,
    h: jlong,
    surface: JObject,
    w: jfloat,
    ht: jfloat,
    scale: jfloat,
) -> jboolean {
    // SAFETY: as in nativeCreate.
    let window = unsafe { ANativeWindow_fromSurface(env.get_raw(), surface.as_raw()) };
    if window.is_null() {
        return 0;
    }
    // SAFETY: the window reference passes to the host.
    unsafe { ffi::sme_surface_created(host(h), window, w, ht, scale) as jboolean }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeSurfaceDestroyed(_env: JNIEnv, _class: JClass, h: jlong) {
    ffi::sme_surface_destroyed(host(h));
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeDestroy(_env: JNIEnv, _class: JClass, h: jlong) {
    // SAFETY: made by nativeCreate.
    unsafe { ffi::sme_destroy(host(h)) };
}

/// One frame; `out` gets `[drew, animating, wake_after (s, negative: none), cpu_us]`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeFrame(env: JNIEnv, _class: JClass, h: jlong, out: JDoubleArray) {
    let f = ffi::sme_frame(host(h));
    let v = [f.drew as u8 as f64, f.animating as u8 as f64, f.wake_after, f.cpu_us as f64];
    let _ = env.set_double_array_region(&out, 0, &v);
}

/// One frame stepped to `ahead` seconds from now (display presentation time); `out` gets
/// `[drew, animating, wake_after (s, negative: none), cpu_us, scrolling]`.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeFrameAt(env: JNIEnv, _class: JClass, h: jlong, ahead: jdouble, out: JDoubleArray) {
    let f = ffi::sme_frame_at(host(h), ahead);
    let v = [f.drew as u8 as f64, f.animating as u8 as f64, f.wake_after, f.cpu_us as f64, f.scrolling as u8 as f64];
    let _ = env.set_double_array_region(&out, 0, &v);
}

/// Direct `views.deliver` from the JS thread straight to the view run without waiting for a frame poll.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeViewsDeliver(env: JNIEnv, _class: JClass, json: JByteArray) {
    let Ok(bytes) = env.convert_byte_array(&json) else { return };
    if bytes.is_empty() {
        return;
    }
    // SAFETY: `bytes` is a live buffer of its length.
    unsafe { ffi::sme_views_deliver(bytes.as_ptr(), bytes.len()) };
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeResize(_env: JNIEnv, _class: JClass, h: jlong, w: jfloat, ht: jfloat, scale: jfloat) {
    ffi::sme_resize(host(h), w, ht, scale);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeSafeArea(
    _env: JNIEnv,
    _class: JClass,
    h: jlong,
    top: jfloat,
    right: jfloat,
    bottom: jfloat,
    left: jfloat,
) {
    ffi::sme_safe_area(host(h), top, right, bottom, left);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeSetDark(_env: JNIEnv, _class: JClass, h: jlong, dark: jboolean) {
    ffi::sme_set_dark(host(h), dark != 0);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeKeyboard(_env: JNIEnv, _class: JClass, h: jlong, height: jfloat) {
    // Sets both target and live keyboard height at once (settled state or non-animated updates).
    ffi::sme_keyboard(host(h), height);
    ffi::sme_keyboard_frame(host(h), height);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeKeyboardTarget(_env: JNIEnv, _class: JClass, h: jlong, height: jfloat) {
    ffi::sme_keyboard(host(h), height);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeKeyboardFrame(_env: JNIEnv, _class: JClass, h: jlong, height: jfloat) {
    ffi::sme_keyboard_frame(host(h), height);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeRest(_env: JNIEnv, _class: JClass, h: jlong, all: jboolean) {
    ffi::sme_rest(host(h), all != 0);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeTrim(_env: JNIEnv, _class: JClass, h: jlong) {
    ffi::sme_trim(host(h));
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeMemoryLow(_env: JNIEnv, _class: JClass, h: jlong) {
    ffi::sme_memory_low(host(h));
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeAccessibility(
    _env: JNIEnv,
    _class: JClass,
    h: jlong,
    reduce_transparency: jboolean,
    increase_contrast: jboolean,
    reduce_motion: jboolean,
) {
    ffi::sme_accessibility(host(h), reduce_transparency != 0, increase_contrast != 0, reduce_motion != 0);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeA11yActive(_env: JNIEnv, _class: JClass, h: jlong, on: jboolean) {
    ffi::sme_a11y_active(host(h), on != 0);
}

/// The list TalkBack moves through (`a11y::elements`), as UTF-8 JSON.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeA11yElements<'l>(env: JNIEnv<'l>, _class: JClass, h: jlong) -> JByteArray<'l> {
    let v = ffi::a11y_elements(host(h));
    env.byte_array_from_slice(v.as_bytes()).unwrap_or_default()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeA11yAction(_env: JNIEnv, _class: JClass, h: jlong, id: jlong, action: jint) -> jboolean {
    ffi::sme_a11y_action(host(h), id as u64, action as u32) as jboolean
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeTextScale(_env: JNIEnv, _class: JClass, h: jlong, scale: jfloat) {
    ffi::sme_text_scale(host(h), scale);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeKeepsKeyboard(
    _env: JNIEnv,
    _class: JClass,
    h: jlong,
    x: jfloat,
    y: jfloat,
) -> jni::sys::jboolean {
    ffi::sme_keeps_keyboard(host(h), x, y) as jni::sys::jboolean
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeTouch(
    _env: JNIEnv,
    _class: JClass,
    h: jlong,
    id: jlong,
    phase: jint,
    x: jfloat,
    y: jfloat,
    time: jdouble,
) {
    ffi::sme_touch(host(h), id as u64, phase as u32, x, y, time);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeTouchReset(_env: JNIEnv, _class: JClass, h: jlong, time: jdouble) {
    ffi::sme_touch_reset(host(h), time);
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeFieldEvent(env: JNIEnv, _class: JClass, node: jint, json: JByteArray) {
    let Ok(bytes) = env.convert_byte_array(&json) else { return };
    // SAFETY: `bytes` is a live buffer of its length.
    unsafe { ffi::sme_field_event(node as u32, bytes.as_ptr(), bytes.len()) };
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeWebEvent(env: JNIEnv, _class: JClass, node: jint, json: JByteArray) {
    let Ok(bytes) = env.convert_byte_array(&json) else { return };
    // SAFETY: `bytes` is a live buffer of its length.
    unsafe { ffi::sme_web_event(node as u32, bytes.as_ptr(), bytes.len()) };
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeWebHit(
    _env: JNIEnv,
    _class: JClass,
    h: jlong,
    node: jint,
    x: jfloat,
    y: jfloat,
) -> jni::sys::jboolean {
    ffi::sme_web_hit(host(h), node as u32, x, y) as jni::sys::jboolean
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeTraceStart(_env: JNIEnv, _class: JClass) {
    ffi::sme_trace_start();
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeTraceStop<'l>(env: JNIEnv<'l>, _class: JClass) -> JByteArray<'l> {
    let s = crate::trace::stop();
    env.byte_array_from_slice(s.as_bytes()).unwrap_or_default()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeAccount<'l>(env: JNIEnv<'l>, _class: JClass, h: jlong) -> JByteArray<'l> {
    let s = ffi::account_json(host(h));
    env.byte_array_from_slice(s.as_bytes()).unwrap_or_default()
}

// winit's NativeActivity glue (linked in through Rune) names an `android_main` entry, which Rune
// itself defines (rune/src/platform/android.rs); the app has its own Activity, so it never runs.

/// A direct buffer's memory, or None.
fn direct(env: &JNIEnv, b: &JByteBuffer) -> Option<(*const u8, usize)> {
    let (Ok(ptr), Ok(len)) = (env.get_direct_buffer_address(b), env.get_direct_buffer_capacity(b)) else { return None };
    (!ptr.is_null()).then_some((ptr as *const u8, len))
}

/// `<video>` node `node`'s next picture (Videos.kt, on its frame thread): a decoded YUV 4:2:0
/// image's planes as the decoder laid them out, its visible rect, the track's rotation and colour.
#[unsafe(no_mangle)]
#[allow(clippy::too_many_arguments)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeVideoFrame(
    env: JNIEnv,
    _class: JClass,
    node: jint,
    owner: jlong,
    y: JByteBuffer,
    y_row: jint,
    u: JByteBuffer,
    u_row: jint,
    u_pixel: jint,
    v: JByteBuffer,
    v_row: jint,
    v_pixel: jint,
    left: jint,
    top: jint,
    width: jint,
    height: jint,
    rotation: jint,
    bt601: jboolean,
    full: jboolean,
) {
    let (Some(yb), Some(ub), Some(vb)) = (direct(&env, &y), direct(&env, &u), direct(&env, &v)) else { return };
    let plane = |(ptr, len): (*const u8, usize), row: jint, pixel: jint| crate::video::Plane { ptr, len, row: row.max(0) as usize, pixel: pixel.max(1) as usize };
    let n = |v: jint| v.max(0) as usize;
    let r = crate::video::frame(
        node as u32,
        owner as u64,
        &plane(yb, y_row, 1),
        &plane(ub, u_row, u_pixel),
        &plane(vb, v_row, v_pixel),
        n(left),
        n(top),
        n(width),
        n(height),
        rotation,
        crate::video::Yuv { bt601: bt601 != 0, full: full != 0 },
    );
    if let Err(e) = r {
        eprintln!("stella-engine: video frame: {e}");
    }
}

/// `<video>` node `node`'s still (its first frame, before a player runs): RGBA rows of `stride` bytes.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeVideoStill(env: JNIEnv, _class: JClass, node: jint, owner: jlong, rgba: JByteBuffer, width: jint, height: jint, stride: jint) {
    let Some((ptr, len)) = direct(&env, &rgba) else { return };
    // SAFETY: the direct buffer is live for this call and `len` long.
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    if let Err(e) = crate::video::still(node as u32, owner as u64, bytes, width.max(0) as usize, height.max(0) as usize, stride.max(0) as usize) {
        eprintln!("stella-engine: video still: {e}");
    }
}

/// Player `owner` now plays into `<video>` node `node`: only its pictures show there.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeVideoClaim(_env: JNIEnv, _class: JClass, node: jint, owner: jlong) {
    crate::video::claim(node as u32, owner as u64);
}

/// Player `owner` is gone (or its clip moved to another node): its picture on `node` goes.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_stella_rune_Engine_nativeVideoClear(_env: JNIEnv, _class: JClass, node: jint, owner: jlong) {
    crate::video::clear(node as u32, owner as u64);
}