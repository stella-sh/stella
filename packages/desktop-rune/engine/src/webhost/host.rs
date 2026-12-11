//! The web host process (`stella-engine --web-host`): every Linux `<webview>`'s WebKitGTK page,
//! out of the engine's process.
//!
//! GTK runs here on a Wayland display of the engine's own (`crate::nest`), handed over as
//! `WAYLAND_SOCKET`, so nothing GTK, GDK, EGL or WebKit's UI side does can touch the engine's
//! connection to the real compositor or its memory: a crash, an abort, a protocol error or a hang
//! here ends this process alone, and the engine shows each page's slot as stopped, with a reload.
//! Each view is a GTK window with no role (`gdk_wayland_window_set_use_custom_surface`); the
//! engine draws its surface's buffers as a subsurface of its own window, places it, takes its
//! input and hands it the keyboard. Everything else (creation, loads, scripts, posts, scheme
//! requests and answers, menus, snapshots) goes over the control socket (`wire`).

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::{CStr, c_char, c_void};
use std::os::fd::{AsFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::rc::Rc;
use std::sync::Mutex;

use gtk::prelude::*;
use gtk::{gdk, glib};
use serde_json::{Value, json};
use wry::http::{Request, Response};
use wry::{PageLoadEvent, RequestAsyncResponder, WebView, WebViewBuilder, WebViewBuilderExtUnix, WebViewExtUnix};

use super::wire;

#[link(name = "wayland-client")]
unsafe extern "C" {
    fn gdk_wayland_window_set_use_custom_surface(window: *mut gdk::ffi::GdkWindow);
    fn gdk_wayland_window_get_wl_surface(window: *mut gdk::ffi::GdkWindow) -> *mut c_void;
    fn wl_proxy_get_id(proxy: *mut c_void) -> u32;
    fn wl_proxy_marshal_flags(proxy: *mut c_void, opcode: u32, interface: *const c_void, version: u32, flags: u32, ...) -> *mut c_void;
    fn wl_proxy_get_version(proxy: *mut c_void) -> u32;
}

/// The engine's end of the control socket.
static SOCK: Mutex<Option<UnixStream>> = Mutex::new(None);

fn send_with(v: Value, fds: &[std::os::fd::BorrowedFd<'_>]) {
    let guard = SOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(s) = guard.as_ref()
        && wire::send(s, &v, fds).is_err()
    {
        // The engine is gone: nothing here outlives it.
        std::process::exit(0);
    }
}

fn send(v: Value) { send_with(v, &[]) }

struct HView {
    view: WebView,
    child: Child,
    /// The HTML it was last given, if it shows HTML rather than a URL: WebKit reloads such a
    /// page as an empty `about:blank`, so a reload loads it again instead.
    html: RefCell<Option<String>>,
}

thread_local! {
    static VIEWS: RefCell<HashMap<u32, HView>> = RefCell::new(HashMap::new());
    static CONTEXT: RefCell<Option<wry::WebContext>> = const { RefCell::new(None) };
    /// What picking from each open page menu does, by token.
    static MENUS: RefCell<HashMap<u64, Box<dyn FnOnce(Option<&str>)>>> = RefCell::new(HashMap::new());
    /// File choosers waiting for the engine's dialog, by token.
    static CHOOSERS: RefCell<HashMap<u64, webkit2gtk::FileChooserRequest>> = RefCell::new(HashMap::new());
    /// Colour choosers by token, waiting for their window's export or with their dialog up.
    static COLORS: RefCell<HashMap<u64, ColorChooser>> = RefCell::new(HashMap::new());
    /// The real display, opened for the first dialog.
    static DIALOG_DISPLAY: RefCell<Option<gdk::Display>> = const { RefCell::new(None) };
}

/// A page's colour chooser: WebKit's request, its dialog once shown, and the page's view.
type ColorChooser = (webkit2gtk::ColorChooserRequest, Option<gtk::ColorChooserDialog>, webkit2gtk::WebView);

static PENDING: Mutex<Option<HashMap<u64, RequestAsyncResponder>>> = Mutex::new(None);
static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn next_token() -> u64 { NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed) }

/// Runs the host; returns the process's exit code.
pub fn run() -> i32 {
    let Some(fd) = std::env::var("STELLA_WEBHOST_FD").ok().and_then(|v| v.parse::<i32>().ok()) else {
        eprintln!("stella-webhost: no control socket");
        return 2;
    };
    // SAFETY: the descriptor the engine passed this process for the control socket, ours alone.
    let sock = unsafe { UnixStream::from(OwnedFd::from_raw_fd(fd)) };
    on_crash_close(fd);
    let reader = match sock.try_clone() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("stella-webhost: control socket: {e}");
            return 2;
        }
    };
    *SOCK.lock().unwrap_or_else(|e| e.into_inner()) = Some(sock);
    // NVIDIA's GL driver crashes the page's process (SIGFPE in libnvidia-eglcore, under
    // GStreamer's GL framebuffer) when WebKit plays a video through its GL sink.
    let nvidia = std::path::Path::new("/proc/driver/nvidia/version").exists();
    if nvidia && std::env::var_os("WEBKIT_GST_DISABLE_GL_SINK").is_none() {
        // SAFETY: single-threaded here, before GTK and any page's process start.
        unsafe { std::env::set_var("WEBKIT_GST_DISABLE_GL_SINK", "1") };
    }
    // NVIDIA: WebKit's DMA-BUF renderer shows a stale frame for a refresh every few seconds on an
    // animated page (and its explicit sync raised protocol errors); its GL path draws them right.
    if nvidia && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // SAFETY: as above.
        unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1") };
    }
    // SAFETY: as above.
    unsafe { std::env::set_var("GDK_BACKEND", "wayland") };
    glib::set_prgname(Some("electron"));
    // The prgname names the AT-SPI application; the application name names the pages' sound
    // streams (WebKit hands it to its page processes, and GStreamer's Pulse sink uses it). Left
    // unset it falls back to "electron", which PipeWire's stream-restore shares with every Electron
    // app, so muting any of them once in a mixer muted read-aloud, voice and cues for good.
    glib::set_application_name("Stella");
    if let Err(e) = gtk::init() {
        eprintln!("stella-webhost: GTK didn't start: {e}");
        return 3;
    }
    atk_bridge::set(false);
    // The control socket's messages, read on a thread and handled on GTK's, in order.
    let spawned = std::thread::Builder::new().name("stella-webhost-read".into()).spawn(move || {
        let mut rd = wire::Reader::new();
        loop {
            match rd.fill(&reader) {
                Ok(true) => {}
                // The engine is gone: nothing here outlives it.
                _ => std::process::exit(0),
            }
            while let Some((v, fds)) = rd.take() {
                glib::MainContext::default().invoke(move || handle(&v, fds));
            }
        }
    });
    if spawned.is_err() {
        return 4;
    }
    send(json!({ "t": "hello", "pid": std::process::id() }));
    gtk::main();
    0
}

/// A crash (a fault, an abort) shuts the control socket first, so the engine shows the pages as
/// stopped at once rather than once the core dump is written; the signal's default action follows.
fn on_crash_close(fd: i32) {
    static FD: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);
    extern "C" fn handler(_: libc::c_int) {
        let fd = FD.load(std::sync::atomic::Ordering::Relaxed);
        if fd >= 0 {
            // SAFETY: shutdown(2) is async-signal-safe.
            unsafe { libc::shutdown(fd, libc::SHUT_RDWR) };
        }
    }
    FD.store(fd, std::sync::atomic::Ordering::Relaxed);
    for sig in [libc::SIGSEGV, libc::SIGBUS, libc::SIGILL, libc::SIGFPE, libc::SIGABRT] {
        // SAFETY: a plain handler, reset to the default as it runs, so the signal's own action
        // (a core dump) follows when the faulting instruction runs again or abort raises again.
        unsafe {
            let mut sa: libc::sigaction = std::mem::zeroed();
            sa.sa_sigaction = handler as *const () as usize;
            sa.sa_flags = libc::SA_RESETHAND | libc::SA_NODEFER;
            libc::sigemptyset(&mut sa.sa_mask);
            libc::sigaction(sig, &sa, std::ptr::null_mut());
        }
    }
}

fn u(v: &Value, k: &str) -> Option<u32> { v.get(k).and_then(Value::as_u64).map(|x| x as u32) }
fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> { v.get(k).and_then(Value::as_str) }

fn with_view<R>(n: u32, f: impl FnOnce(&HView) -> R) -> Option<R> { VIEWS.with(|v| v.borrow().get(&n).map(f)) }

fn handle(v: &Value, mut fds: Vec<OwnedFd>) {
    let n = u(v, "n").unwrap_or(0);
    match s(v, "t").unwrap_or("") {
        "create" => {
            let html = if v.get("htmlFd").and_then(Value::as_bool) == Some(true) { fds.pop().and_then(|fd| wire::read_all(fd).ok()).and_then(|b| String::from_utf8(b).ok()) } else { None };
            if let Err(e) = create(n, v, html) {
                send(json!({ "t": "error", "n": n, "error": e }));
            }
        }
        "close" => {
            if let Some(h) = VIEWS.with(|x| x.borrow_mut().remove(&n)) {
                drop(h);
            }
            bridge_views();
        }
        "size" => {
            let (w, h) = (v.get("w").and_then(Value::as_i64).unwrap_or(1) as i32, v.get("h").and_then(Value::as_i64).unwrap_or(1) as i32);
            with_view(n, |x| x.child.set_size(w, h));
        }
        "visible" => {
            let on = v.get("on").and_then(Value::as_bool).unwrap_or(false);
            with_view(n, |x| {
                let _ = x.view.set_visible(on);
                if on {
                    x.child.show();
                }
            });
            tell_surface(n);
        }
        "mask" => {
            let shows = v.get("shows").and_then(|r| r.as_array()).map(|rows| {
                let rows: Vec<[i32; 4]> = rows.iter().filter_map(|q| serde_json::from_value::<[i32; 4]>(q.clone()).ok()).collect();
                (rows, v.get("scale").and_then(Value::as_f64).unwrap_or(1.0))
            });
            with_view(n, |x| x.child.set_mask(shows));
        }
        "background" => {
            let color = v.get("color").and_then(|c| serde_json::from_value::<[u8; 4]>(c.clone()).ok());
            with_view(n, |x| {
                if let Some([r, g, b, a]) = color {
                    use webkit2gtk::WebViewExt;
                    let c = [r, g, b, a].map(|c| f64::from(c) / 255.0);
                    x.view.webview().set_background_color(&gdk::RGBA::new(c[0], c[1], c[2], c[3]));
                }
                x.child.set_background(color);
            });
        }
        "eval" => {
            with_view(n, |x| x.view.evaluate_script(s(v, "js").unwrap_or("")));
        }
        "load" => {
            with_view(n, |x| {
                x.html.replace(None);
                x.view.load_url(s(v, "url").unwrap_or("about:blank"))
            });
        }
        "loadHtml" => {
            let html = match fds.pop() {
                Some(fd) => wire::read_all(fd).ok().and_then(|b| String::from_utf8(b).ok()).unwrap_or_default(),
                None => s(v, "html").unwrap_or("").to_owned(),
            };
            with_view(n, |x| {
                let r = x.view.load_html(&html);
                x.html.replace(Some(html));
                r
            });
        }
        "reload" => {
            with_view(n, |x| {
                let blank = webkit2gtk::WebViewExt::uri(&x.view.webview()).is_none_or(|u| u == "about:blank");
                match x.html.borrow().as_deref() {
                    Some(h) if blank => x.view.load_html(h),
                    _ => x.view.reload(),
                }
            });
        }
        "zoom" => {
            let z = v.get("z").and_then(Value::as_f64).unwrap_or(1.0);
            with_view(n, |x| x.view.zoom(z));
        }
        "focus" => {
            with_view(n, |x| {
                let web = x.view.webview();
                if !web.has_focus() {
                    web.grab_focus();
                }
            });
        }
        "snapshot" => {
            let id = v.get("id").and_then(Value::as_u64).unwrap_or(0);
            let shot = with_view(n, |x| {
                snapshot(&x.view, move |img| match img {
                    Some((w, h, px)) => match wire::memfd("stella-snapshot", &px) {
                        Ok(fd) => send_with(json!({ "t": "snapshot", "id": id, "w": w, "h": h }), &[fd.as_fd()]),
                        Err(_) => send(json!({ "t": "snapshot", "id": id })),
                    },
                    None => send(json!({ "t": "snapshot", "id": id })),
                });
            });
            if shot.is_none() {
                send(json!({ "t": "snapshot", "id": id }));
            }
        }
        "respond" => {
            let rid = v.get("rid").and_then(Value::as_u64).unwrap_or(0);
            let Some(responder) = PENDING.lock().unwrap_or_else(|e| e.into_inner()).as_mut().and_then(|m| m.remove(&rid)) else { return };
            let body = match fds.pop() {
                Some(fd) => wire::read_all(fd).unwrap_or_default(),
                None => s(v, "body").unwrap_or("").as_bytes().to_vec(),
            };
            let mut res = Response::builder().status(v.get("status").and_then(Value::as_u64).unwrap_or(200) as u16);
            if let Some(h) = v.get("headers").and_then(Value::as_object) {
                for (k, val) in h {
                    if let Some(val) = val.as_str() {
                        res = res.header(k.as_str(), val);
                    }
                }
            }
            match res.body(body) {
                Ok(r) => responder.respond(r),
                Err(_) => responder.respond(Response::builder().status(500).body(Vec::new()).unwrap_or_default()),
            }
        }
        "menuPicked" => {
            let token = v.get("token").and_then(Value::as_u64).unwrap_or(0);
            if let Some(f) = MENUS.with(|m| m.borrow_mut().remove(&token)) {
                f(s(v, "id"));
            }
        }
        "fileChosen" => {
            use webkit2gtk::FileChooserRequestExt;
            let token = v.get("token").and_then(Value::as_u64).unwrap_or(0);
            if let Some(req) = CHOOSERS.with(|c| c.borrow_mut().remove(&token)) {
                let paths: Vec<String> = v.get("paths").and_then(Value::as_array).map(|a| a.iter().filter_map(|p| p.as_str().map(str::to_owned)).collect()).unwrap_or_default();
                if paths.is_empty() {
                    req.cancel();
                } else {
                    let refs: Vec<&str> = paths.iter().map(String::as_str).collect();
                    req.select_files(&refs);
                }
            }
        }
        "scheme" => {
            use gtk::prelude::GtkSettingsExt;
            if let (Some(dark), Some(settings)) = (v.get("dark").and_then(Value::as_bool), gtk::Settings::default()) {
                settings.set_gtk_application_prefer_dark_theme(dark);
            }
        }
        "colorParent" => {
            let token = v.get("token").and_then(Value::as_u64).unwrap_or(0);
            color_dialog(token, s(v, "handle"));
        }
        "a11y" => atk_bridge::set(v.get("on").and_then(Value::as_bool).unwrap_or(false)),
        "ping" => send(json!({ "t": "pong", "id": v.get("id") })),
        "debug" => debug(s(v, "what").unwrap_or(""), n),
        _ => {}
    }
}

/// Failures the engine's isolation is proven against, on request (`webview.debugHost`).
fn debug(what: &str, n: u32) {
    match what {
        "abort" => std::process::abort(),
        "hang" => loop {
            std::thread::sleep(std::time::Duration::from_secs(3600));
        },
        // A request the display must refuse (a buffer scale of 0 on a view's surface): the
        // display ends this process's connection, as the real compositor ended the engine's
        // over NVIDIA's explicit sync before the pages had a process of their own.
        "protocolError" => {
            let surface = with_view(n, |x| x.child.surface()).flatten().or_else(|| VIEWS.with(|v| v.borrow().values().find_map(|x| x.child.surface())));
            if let Some(surface) = surface {
                // SAFETY: GDK's live wl_surface; opcode 8 is `set_buffer_scale(int)`, which creates
                // nothing.
                unsafe {
                    let version = wl_proxy_get_version(surface);
                    wl_proxy_marshal_flags(surface, 8, std::ptr::null(), version, 0, 0i32);
                }
                if let Some(d) = gdk::Display::default() {
                    d.flush();
                }
            }
        }
        // The web host takes the clipboard and the primary selection thousands of times in a
        // row, each a new source the display makes a real one for and destroys the last: the
        // engine sets them while the display's thread destroys them.
        "clipStorm" => {
            // Test hook: fast clipboard/primary churn, paced so the host keeps reading its socket.
            let left = Rc::new(Cell::new(1500u32));
            glib::timeout_add_local(std::time::Duration::from_millis(2), move || {
                let i = left.get();
                let clip = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
                if i == 0 {
                    clip.set_text("storm-done");
                    return glib::ControlFlow::Break;
                }
                left.set(i - 1);
                clip.set_text(&format!("storm-{i}"));
                gtk::Clipboard::get(&gdk::SELECTION_PRIMARY).set_text(&format!("storm-p{i}"));
                glib::ControlFlow::Continue
            });
        }
        "colorPick" => {
            // Test hook: picks red in the open colour dialog and presses Select.
            use gtk::prelude::*;
            let open: Vec<gtk::ColorChooserDialog> = COLORS.with(|c| c.borrow().values().filter_map(|x| x.1.clone()).collect());
            for d in open {
                d.set_rgba(&gdk::RGBA::new(0.878, 0.106, 0.141, 1.0));
                d.response(gtk::ResponseType::Ok);
            }
        }
        "killPage" => {
            with_view(n, |x| {
                use webkit2gtk::WebViewExt;
                x.view.webview().terminate_web_process();
            });
        }
        _ => {}
    }
}

/// Props fixed at creation, as the engine sends them.
fn create(n: u32, v: &Value, html_fd: Option<String>) -> Result<(), String> {
    if VIEWS.with(|x| x.borrow().contains_key(&n)) {
        return Ok(());
    }
    let p = v.get("props").cloned().unwrap_or(Value::Null);
    let protocols: Vec<String> = p.get("protocols").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect()).unwrap_or_default();
    let background = v.get("background").and_then(|c| serde_json::from_value::<[u8; 4]>(c.clone()).ok());
    let (w, h) = (v.get("w").and_then(Value::as_i64).unwrap_or(1) as i32, v.get("h").and_then(Value::as_i64).unwrap_or(1) as i32);
    let child = Child::new(background);
    child.set_size(w, h);
    let view = CONTEXT.with(|c| {
        let mut c = c.borrow_mut();
        let context = c.get_or_insert_with(wry::WebContext::default);
        let schemes: Vec<String> = protocols.iter().filter(|s| !context.is_custom_protocol_registered(s)).cloned().collect();
        build(n, &p, background, WebViewBuilder::new_with_web_context(context), &schemes, &child)
    })?;
    wayland_input(n, &view);
    main_frame_navigations(n, &view);
    page_state(n, &view);
    file_chooser(n, &view);
    color_chooser(n, &view);
    {
        use webkit2gtk::{SettingsExt, WebViewExt};
        if let Some(settings) = WebViewExt::settings(&view.webview()) {
            settings.set_enable_webrtc(true);
            // WebKitGTK falls back to sans-serif; Chromium's Linux defaults are Times New Roman
            // for standard and serif text, Arial and Monospace, at 16 and 13 px.
            settings.set_default_font_family("Times New Roman");
            settings.set_serif_font_family("Times New Roman");
            settings.set_sans_serif_font_family("Arial");
            settings.set_monospace_font_family("Monospace");
            settings.set_default_font_size(16);
            settings.set_default_monospace_font_size(13);
        }
    }
    if let Some(dark) = v.get("dark").and_then(Value::as_bool)
        && let Some(settings) = gtk::Settings::default()
    {
        use gtk::prelude::GtkSettingsExt;
        settings.set_gtk_application_prefer_dark_theme(dark);
    }
    let html = html_fd.as_deref().or_else(|| v.get("html").and_then(Value::as_str));
    let mut shown_html = None;
    match (p.get("url").and_then(Value::as_str), html) {
        (Some(u), _) => view.load_url(u).map_err(|e| e.to_string())?,
        (None, Some(h)) => {
            view.load_html(h).map_err(|e| e.to_string())?;
            shown_html = Some(h.to_owned());
        }
        (None, None) => {}
    }
    if v.get("visible").and_then(Value::as_bool).unwrap_or(false) {
        child.show();
    }
    // GTK draws the page at its window's integer scale, which the engine's shapes follow.
    child.window.connect_scale_factor_notify(move |w| send(json!({ "t": "scale", "n": n, "k": w.scale_factor() })));
    send(json!({ "t": "scale", "n": n, "k": child.window.scale_factor() }));
    VIEWS.with(|x| x.borrow_mut().insert(n, HView { view, child, html: RefCell::new(shown_html) }));
    send(json!({ "t": "created", "n": n }));
    tell_surface(n);
    Ok(())
}

/// Tells the engine which surface on its display is view `n`'s, once GTK has made it.
fn tell_surface(n: u32) {
    let Some(id) = with_view(n, |x| x.child.surface()).flatten() else { return };
    // SAFETY: GDK's live wl_surface proxy.
    let id = unsafe { wl_proxy_get_id(id) };
    if with_view(n, |x| x.child.told.replace(id)) == Some(id) {
        return;
    }
    // The surface's creation reaches the display before the engine looks for it.
    if let Some(d) = gdk::Display::default() {
        d.flush();
    }
    send(json!({ "t": "surface", "n": n, "id": id }));
}

fn build(n: u32, p: &Value, background: Option<[u8; 4]>, b: WebViewBuilder<'_>, schemes: &[String], child: &Child) -> Result<WebView, String> {
    let id = format!("stella-{n}");
    let pb = |k: &str| p.get(k).and_then(Value::as_bool).unwrap_or(false);
    let mut b = b
        .with_id(&id)
        .with_focused(false)
        .with_devtools(pb("devtools") || cfg!(debug_assertions))
        .with_initialization_script(crate::webview::PARENT_SHIM)
        .with_initialization_script(crate::webview::SCROLL_SHIM)
        .with_ipc_handler(move |req: Request<String>| send(json!({ "t": "message", "n": n, "body": req.body() })))
        .with_document_title_changed_handler(move |title: String| send(json!({ "t": "title", "n": n, "title": title })))
        .with_on_page_load_handler(move |ev: PageLoadEvent, url: String| {
            let phase = match ev {
                PageLoadEvent::Started => "started",
                PageLoadEvent::Finished => "finished",
            };
            send(json!({ "t": "load", "n": n, "phase": phase, "url": url }));
        });
    if let Some([r, g, b_, _]) = background {
        b = b.with_background_color((r, g, b_, 255));
    }
    if pb("microphone") {
        b = b.with_permission_handler(|kind| match kind {
            wry::PermissionKind::Microphone => wry::PermissionResponse::Allow,
            _ => wry::PermissionResponse::Default,
        });
    }
    if let Some(ua) = p.get("userAgent").and_then(Value::as_str) {
        b = b.with_user_agent(ua);
    }
    if let Some(js) = p.get("preload").and_then(Value::as_str) {
        b = b.with_initialization_script(js);
    }
    for scheme in schemes {
        let scheme = scheme.clone();
        b = b.with_asynchronous_custom_protocol(scheme.clone(), move |id, req: Request<Vec<u8>>, responder: RequestAsyncResponder| {
            // One handler per scheme serves every view: the asking view picks the node.
            let n = id.strip_prefix("stella-").and_then(|v| v.parse().ok()).unwrap_or(n);
            let rid = next_token();
            PENDING.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(rid, responder);
            let headers: serde_json::Map<String, Value> = req.headers().iter().map(|(k, v)| (k.to_string(), json!(v.to_str().unwrap_or("")))).collect();
            let body = String::from_utf8(req.body().clone()).ok();
            send(json!({ "t": "request", "n": n, "rid": rid, "scheme": scheme, "url": req.uri().to_string(), "method": req.method().as_str(), "headers": headers, "body": body }));
        });
    }
    b.build_gtk(&child.vbox).map_err(|e| e.to_string())
}

/// Main-frame navigations: from the document response (the policy for subframes doesn't say
/// which frame), and through `load-failed` for a load that gets none.
fn main_frame_navigations(n: u32, view: &WebView) {
    use webkit2gtk::{PolicyDecisionType, ResponsePolicyDecision, ResponsePolicyDecisionExt, URIResponseExt, WebViewExt};
    let reported = Rc::new(RefCell::new(String::new()));
    let seen = reported.clone();
    let web = view.webview();
    web.connect_decide_policy(move |_, decision, kind| {
        if kind != PolicyDecisionType::Response {
            return false;
        }
        let Some(r) = decision.downcast_ref::<ResponsePolicyDecision>() else { return false };
        if r.is_main_frame_main_resource() {
            let url = r.response().and_then(|res| res.uri()).map(|u| u.to_string()).unwrap_or_default();
            *seen.borrow_mut() = url.clone();
            send(json!({ "t": "navigate", "n": n, "url": url, "mainFrame": true }));
        }
        false
    });
    web.connect_load_failed(move |_, _, uri, _| {
        if *reported.borrow() != uri {
            *reported.borrow_mut() = uri.to_owned();
            send(json!({ "t": "navigate", "n": n, "url": uri, "mainFrame": true }));
        }
        false
    });
}

/// The page's URL as it changes, its page process ending, and whether that process answers.
fn page_state(n: u32, view: &WebView) {
    use webkit2gtk::WebViewExt;
    let web = view.webview();
    web.connect_uri_notify(move |w| send(json!({ "t": "url", "n": n, "url": w.uri().map(|u| u.to_string()) })));
    web.connect_web_process_terminated(move |_, reason| {
        let reason = match reason {
            webkit2gtk::WebProcessTerminationReason::Crashed => "crashed",
            webkit2gtk::WebProcessTerminationReason::ExceededMemoryLimit => "memory",
            webkit2gtk::WebProcessTerminationReason::TerminatedByApi => "killed",
            _ => "ended",
        };
        send(json!({ "t": "crashed", "n": n, "reason": reason }));
    });
    web.connect_is_web_process_responsive_notify(move |w| send(json!({ "t": "responsive", "n": n, "on": w.is_web_process_responsive() })));
}

/// `<input type=file>` opens the engine's own file dialog: a GTK dialog here would be a window
/// of the web host's display, which nothing shows.
fn file_chooser(n: u32, view: &WebView) {
    use webkit2gtk::{FileChooserRequestExt, WebViewExt};
    view.webview().connect_run_file_chooser(move |_, req| {
        let token = next_token();
        let mimes: Vec<String> = req.mime_types().iter().map(|m| m.to_string()).collect();
        let multiple = req.selects_multiple();
        CHOOSERS.with(|c| c.borrow_mut().insert(token, req.clone()));
        send(json!({ "t": "fileChooser", "n": n, "token": token, "multiple": multiple, "mimes": mimes }));
        true
    });
}

/// `<input type=color>` opens GTK's colour dialog, which WebKit would make a window of the web
/// host's display, which nothing shows. The engine exports the page's window first (`colorParent`
/// brings its handle), so the dialog opens as its child.
fn color_chooser(n: u32, view: &WebView) {
    use webkit2gtk::{ColorChooserRequestExt, WebViewExt};
    view.webview().connect_run_color_chooser(move |web, req| {
        let token = next_token();
        COLORS.with(|c| c.borrow_mut().insert(token, (req.clone(), None, web.clone())));
        // WebKit ends a request itself when the page goes or the input is removed.
        req.connect_finished(move |_| color_done(token));
        send(json!({ "t": "colorChooser", "n": n, "token": token }));
        true
    });
}

/// Shows colour chooser `token`'s dialog on the real display, the child of the window whose
/// export `handle` is, if any.
fn color_dialog(token: u64, handle: Option<&str>) {
    use gtk::prelude::*;
    use webkit2gtk::ColorChooserRequestExt;
    let Some((req, web)) = COLORS.with(|c| c.borrow().get(&token).map(|x| (x.0.clone(), x.2.clone()))) else { return };
    let Some(display) = dialog_display() else {
        req.finish();
        return;
    };
    let dialog = gtk::ColorChooserDialog::new(None, None::<&gtk::Window>);
    dialog.set_screen(&display.default_screen());
    if let (Some(ours), Some(theirs)) = (gtk::Settings::default(), gtk::Settings::for_screen(&display.default_screen())) {
        theirs.set_gtk_application_prefer_dark_theme(ours.is_gtk_application_prefer_dark_theme());
    }
    dialog.set_use_alpha(false);
    dialog.set_rgba(&req.rgba());
    dialog.set_modal(true);
    dialog.realize();
    if let (Some(h), Some(w)) = (handle, dialog.window()) {
        transient_for_exported(&w, h);
    }
    dialog.connect_response(move |d, r| {
        if r == gtk::ResponseType::Ok {
            req.set_rgba(&d.rgba());
        }
        // `finish` ends the request, whose handler closes this dialog.
        req.finish();
        end_color_picker(&web);
    });
    COLORS.with(|c| {
        if let Some(x) = c.borrow_mut().get_mut(&token) {
            x.1 = Some(dialog.clone());
        }
    });
    dialog.present();
}

/// Ends the page's colour picker after the app finished its request. WebKitGTK (2.54) only drops
/// its request then and never tells the page, so the input's next click would take down the
/// stale picker instead of opening one; the input losing focus is the page's own way to end it
/// (`ColorInputType::elementDidBlur`), and it takes the focus straight back. An isolated world,
/// so the page's scripts can't stand in for these calls.
fn end_color_picker(web: &webkit2gtk::WebView) {
    use webkit2gtk::WebViewExt;
    const JS: &str = r#"(() => { let d = document, e = d.activeElement;
  while (e && (e.localName === "iframe" || e.localName === "frame")) { try { d = e.contentDocument; e = d && d.activeElement; } catch { e = null; } }
  if (e && e.localName === "input" && e.type === "color") { e.blur(); e.focus({ preventScroll: true }); } })()"#;
    web.evaluate_javascript(JS, Some("stella-color"), None, None::<&gtk::gio::Cancellable>, |_| {});
}

/// Colour chooser `token` ended: its dialog closes and the window's export goes.
fn color_done(token: u64) {
    use gtk::prelude::*;
    let Some((_, dialog, _)) = COLORS.with(|c| c.borrow_mut().remove(&token)) else { return };
    if let Some(d) = dialog {
        // SAFETY: the dialog is ours, made in `color_dialog`, and nothing uses it after.
        unsafe { d.destroy() };
    }
    send(json!({ "t": "colorDone", "token": token }));
}

/// The real display the engine runs on, for dialogs; `None` (logged) when it can't be opened.
fn dialog_display() -> Option<gdk::Display> {
    DIALOG_DISPLAY.with(|d| {
        let mut d = d.borrow_mut();
        if d.is_none() {
            let name = std::env::var("STELLA_WEBHOST_DIALOG_DISPLAY").ok();
            *d = name.as_deref().and_then(gdk::Display::open);
            if d.is_none() {
                eprintln!("stella-web-host: no display for dialogs ({name:?})");
            }
        }
        d.clone()
    })
}

/// GDK's `gdk_wayland_window_set_transient_for_exported`: `window` becomes the child of the
/// window another client exported as `handle`.
fn transient_for_exported(window: &gdk::Window, handle: &str) {
    use glib::translate::ToGlibPtr;
    let Ok(h) = std::ffi::CString::new(handle) else { return };
    // SAFETY: a lookup in the symbols already loaded (GTK links GDK's Wayland backend).
    let f = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"gdk_wayland_window_set_transient_for_exported".as_ptr()) };
    if f.is_null() {
        return;
    }
    // SAFETY: `gboolean gdk_wayland_window_set_transient_for_exported(GdkWindow *, char *)`,
    // given a realized Wayland window and a NUL-ended handle it copies, on GTK's thread.
    let f: unsafe extern "C" fn(*mut gdk::ffi::GdkWindow, *mut std::ffi::c_char) -> i32 = unsafe { std::mem::transmute(f) };
    unsafe { f(window.to_glib_none().0, h.as_ptr().cast_mut()) };
}

/// A page's own menus (its context menu, a `<select>` list) open as the app's menus, which the
/// engine draws; tooltips (which GTK places as pop-up windows) don't open.
fn wayland_input(n: u32, view: &WebView) {
    use webkit2gtk::{OptionMenuExt, WebViewExt};
    let web = view.webview();
    web.connect_query_tooltip(|_, _, _, _, _| false);
    web.connect_show_option_menu(move |_, menu, _, rect| {
        let mut items = Vec::new();
        for i in 0..menu.n_items() {
            let Some(mut item) = menu.item(i) else { continue };
            let label = item.label().map(|l| l.to_string()).unwrap_or_default();
            if item.is_group_label() {
                items.push(json!({ "label": label, "enabled": false }));
                continue;
            }
            let label = if item.is_group_child() { format!("  {label}") } else { label };
            items.push(json!({ "id": i.to_string(), "label": label, "enabled": item.is_enabled(), "type": "radio", "checked": item.is_selected() }));
        }
        let token = next_token();
        let menu = menu.clone();
        MENUS.with(|m| {
            m.borrow_mut().insert(
                token,
                Box::new(move |picked: Option<&str>| {
                    if let Some(i) = picked.and_then(|p| p.parse::<u32>().ok()) {
                        menu.activate_item(i);
                    }
                    menu.close();
                }),
            )
        });
        send(json!({ "t": "menu", "n": n, "token": token, "x": rect.x(), "y": rect.y() + rect.height(), "width": rect.width(), "items": items, "refocus": true }));
        true
    });
    crate::webview_popups::native_context_menu(view, move |entries, (x, y), close| {
        let mut items = Vec::new();
        let mut actions = Vec::new();
        for (label, enabled, action) in entries {
            match action {
                None => items.push(json!({ "type": "separator" })),
                Some(a) => {
                    items.push(json!({ "id": actions.len().to_string(), "label": label, "enabled": enabled }));
                    actions.push(a);
                }
            }
        }
        let token = next_token();
        MENUS.with(|m| {
            m.borrow_mut().insert(
                token,
                Box::new(move |picked: Option<&str>| {
                    if let Some(a) = picked.and_then(|p| p.parse::<usize>().ok()).and_then(|i| actions.get(i)) {
                        a();
                    }
                    close();
                }),
            )
        });
        send(json!({ "t": "menu", "n": n, "token": token, "x": x, "y": y, "width": 0, "items": items, "refocus": true }));
    });
}

/// The page's visible pixels, unpremultiplied RGBA, with their size.
fn snapshot(view: &WebView, done: impl FnOnce(Option<(u32, u32, Vec<u8>)>) + 'static) {
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};
    view.webview().snapshot(SnapshotRegion::Visible, SnapshotOptions::TRANSPARENT_BACKGROUND, None::<&gtk::gio::Cancellable>, move |res| {
        done(res.ok().and_then(decode));
    });
}

/// Cairo's ARGB32 is premultiplied, in native-endian words (BGRA bytes here).
fn decode(surface: gtk::cairo::Surface) -> Option<(u32, u32, Vec<u8>)> {
    let mut img = gtk::cairo::ImageSurface::try_from(surface).ok()?;
    img.flush();
    let (w, h, stride) = (img.width() as usize, img.height() as usize, img.stride() as usize);
    let data = img.data().ok()?;
    let mut px = Vec::with_capacity(w * h * 4);
    for y in 0..h {
        for x in 0..w {
            let i = y * stride + x * 4;
            let (b, g, r, a) = (data[i], data[i + 1], data[i + 2], data[i + 3]);
            let un = |c: u8| if a == 0 { 0 } else { ((u32::from(c) * 255 + u32::from(a) / 2) / u32::from(a)).min(255) as u8 };
            px.extend_from_slice(&[un(r), un(g), un(b), a]);
        }
    }
    Some((w as u32, h as u32, px))
}

/// GTK's AT-SPI bridge registers the process as an accessibility application of its own,
/// holding the pages. It runs only while a view sits in a shown window (the engine says).
mod atk_bridge {
    use std::cell::Cell;
    use std::ffi::{CStr, c_char, c_int};

    thread_local! {
        static ON: Cell<bool> = const { Cell::new(true) };
    }

    fn symbol(name: &CStr) -> *mut libc::c_void {
        // SAFETY: a lookup in the symbols already loaded (GTK links libatk-bridge).
        unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) }
    }

    pub fn set(on: bool) {
        if ON.get() == on {
            return;
        }
        if on {
            let init = symbol(c"atk_bridge_adaptor_init");
            if init.is_null() {
                return;
            }
            // SAFETY: at-spi2-atk's `int atk_bridge_adaptor_init(int *argc, char ***argv)`, which
            // takes null arguments, called on GTK's thread.
            let init: unsafe extern "C" fn(*mut c_int, *mut *mut *mut c_char) -> c_int = unsafe { std::mem::transmute(init) };
            unsafe { init(std::ptr::null_mut(), std::ptr::null_mut()) };
        } else {
            let cleanup = symbol(c"atk_bridge_adaptor_cleanup");
            if cleanup.is_null() {
                return;
            }
            // SAFETY: at-spi2-atk's `void atk_bridge_adaptor_cleanup(void)`, on GTK's thread.
            let cleanup: unsafe extern "C" fn() = unsafe { std::mem::transmute(cleanup) };
            unsafe { cleanup() };
        }
        ON.set(on);
        eprintln!("stella-web-host: accessibility bridge {}", if on { "on" } else { "off" });
    }
}

fn bridge_views() {
    // The engine turns the bridge on and off (`a11y`); with no views left it goes off.
    if VIEWS.with(|v| v.borrow().is_empty()) {
        atk_bridge::set(false);
    }
}

// --- A view's window ---------------------------------------------------------------------------

/// What of a view shows: device-pixel rows at `scale` pixels a point, or `None` for all of it.
#[derive(Default)]
struct Mask {
    shows: Option<(Vec<[i32; 4]>, f64)>,
}

/// A view's GTK window: a surface with no role, which the engine shows as a subsurface of its
/// window. Its pixels outside what shows (`Mask`) are cleared after GTK draws, so the engine's
/// surface shows through there.
pub struct Child {
    window: gtk::Window,
    vbox: gtk::Box,
    size: Cell<(i32, i32)>,
    mask: Rc<RefCell<Mask>>,
    fill: Rc<Cell<Option<[f64; 4]>>>,
    /// The surface id last told to the engine.
    told: Cell<u32>,
}

impl Child {
    fn new(background: Option<[u8; 4]>) -> Self {
        let window = gtk::Window::new(gtk::WindowType::Popup);
        if let Some(visual) = WidgetExt::screen(&window).and_then(|s| s.rgba_visual()) {
            window.set_visual(Some(&visual));
        }
        window.set_app_paintable(true);
        let mask: Rc<RefCell<Mask>> = Rc::default();
        let fill_cell: Rc<Cell<Option<[f64; 4]>>> = Rc::new(Cell::new(background.map(|c| c.map(|v| f64::from(v) / 255.0))));
        let fill = fill_cell.clone();
        // Before the view draws: its page colour, which shows until WebKit's first frame.
        window.connect_draw(move |_, cr| {
            match fill.get() {
                Some([r, g, b, _]) => cr.set_source_rgb(r, g, b),
                None => cr.set_source_rgba(0.0, 0.0, 0.0, 0.0),
            }
            cr.set_operator(gtk::cairo::Operator::Source);
            let _ = cr.paint();
            cr.set_operator(gtk::cairo::Operator::Over);
            glib::Propagation::Proceed
        });
        // After it drew: what doesn't show is cleared.
        let m = mask.clone();
        window.connect_local("draw", true, move |args| {
            if let Some(cr) = args.get(1).and_then(|v| v.get::<gtk::cairo::Context>().ok()) {
                clear_outside(&cr, &m.borrow());
            }
            if let Some(w) = args.first().and_then(|v| v.get::<gtk::Window>().ok()) {
                clear_outside_gl(&w, &m.borrow());
            }
            Some(false.to_value())
        });
        let vbox = gtk::Box::new(gtk::Orientation::Vertical, 0);
        window.add(&vbox);
        window.realize();
        if let Some(gw) = window.window() {
            // SAFETY: GDK's own window, realized and not yet mapped.
            unsafe { gdk_wayland_window_set_use_custom_surface(gw.as_ptr()) };
            gw.set_opaque_region(None);
        }
        Self { window, vbox, size: Cell::new((0, 0)), mask, fill: fill_cell, told: Cell::new(0) }
    }

    /// The window's wl_surface, once GDK has one.
    fn surface(&self) -> Option<*mut c_void> {
        let gw = self.window.window()?;
        // SAFETY: GDK's own realized window.
        let ptr = unsafe { gdk_wayland_window_get_wl_surface(gw.as_ptr()) };
        (!ptr.is_null()).then_some(ptr)
    }

    fn show(&self) {
        if !self.window.is_visible() {
            self.window.show_all();
        }
        self.window.queue_draw();
    }

    fn set_background(&self, color: Option<[u8; 4]>) {
        self.fill.set(color.map(|c| c.map(|v| f64::from(v) / 255.0)));
        self.window.queue_draw();
    }

    fn set_size(&self, w: i32, h: i32) {
        let (w, h) = (w.max(1), h.max(1));
        if self.size.get() == (w, h) {
            return;
        }
        self.size.set((w, h));
        self.window.resize(w, h);
        if let Some(gw) = self.window.window() {
            gw.resize(w, h);
        }
        self.window.size_allocate(&gtk::Allocation::new(0, 0, w, h));
    }

    fn set_mask(&self, shows: Option<(Vec<[i32; 4]>, f64)>) {
        self.mask.borrow_mut().shows = shows;
        self.window.queue_draw();
    }
}

impl Drop for Child {
    fn drop(&mut self) {
        // SAFETY: the window is ours; nothing uses it after.
        unsafe { self.window.destroy() };
    }
}

/// Clears the window's pixels outside what shows, so the engine's surface shows through there.
fn clear_outside(cr: &gtk::cairo::Context, mask: &Mask) {
    let Some((rows, scale)) = &mask.shows else { return };
    let _ = cr.save();
    cr.set_operator(gtk::cairo::Operator::Clear);
    cr.set_fill_rule(gtk::cairo::FillRule::EvenOdd);
    let (x0, y0, x1, y1) = cr.clip_extents().unwrap_or((0.0, 0.0, 1e6, 1e6));
    cr.rectangle(x0, y0, x1 - x0, y1 - y0);
    for r in rows {
        cr.rectangle(f64::from(r[0]) / scale, f64::from(r[1]) / scale, f64::from(r[2]) / scale, f64::from(r[3]) / scale);
    }
    let _ = cr.fill();
    let _ = cr.restore();
}

/// The same in GL: the page WebKit drew with GL is already in the window's framebuffer, where GDK
/// never composites cairo drawing over it, so what doesn't show is cleared there too.
fn clear_outside_gl(window: &gtk::Window, mask: &Mask) {
    let Some((rows, _)) = &mask.shows else { return };
    let Some(gw) = window.window() else { return };
    let Some(ctx) = gdk::GLContext::current() else { return };
    if ctx.window().as_ref() != Some(&gw) {
        return;
    }
    let Some(gl) = Gl::get() else { return };
    let k = gw.scale_factor();
    let (w, h) = (gw.width() * k, gw.height() * k);
    let holes = gtk::cairo::Region::create_rectangle(&gtk::cairo::RectangleInt::new(0, 0, w, h));
    for r in rows {
        let _ = holes.subtract_rectangle(&gtk::cairo::RectangleInt::new(r[0], r[1], r[2], r[3]));
    }
    if holes.is_empty() {
        return;
    }
    // SAFETY: GL calls on GDK's current context for this window, inside its paint; the state
    // touched is put back.
    unsafe {
        let mut clear = [0f32; 4];
        (gl.get_floatv)(GL_COLOR_CLEAR_VALUE, clear.as_mut_ptr());
        let scissor = (gl.is_enabled)(GL_SCISSOR_TEST) != 0;
        let mut fbo = 0i32;
        (gl.get_integerv)(GL_FRAMEBUFFER_BINDING, &mut fbo);
        (gl.bind_framebuffer)(GL_FRAMEBUFFER, 0);
        (gl.enable)(GL_SCISSOR_TEST);
        (gl.clear_color)(0.0, 0.0, 0.0, 0.0);
        for i in 0..holes.num_rectangles() {
            let q = holes.rectangle(i);
            (gl.scissor)(q.x(), h - q.y() - q.height(), q.width(), q.height());
            (gl.clear)(GL_COLOR_BUFFER_BIT);
        }
        (gl.clear_color)(clear[0], clear[1], clear[2], clear[3]);
        if !scissor {
            (gl.disable)(GL_SCISSOR_TEST);
        }
        (gl.bind_framebuffer)(GL_FRAMEBUFFER, fbo as u32);
    }
}

const GL_SCISSOR_TEST: u32 = 0x0C11;
const GL_COLOR_CLEAR_VALUE: u32 = 0x0C22;
const GL_COLOR_BUFFER_BIT: u32 = 0x4000;
const GL_FRAMEBUFFER: u32 = 0x8D40;
const GL_FRAMEBUFFER_BINDING: u32 = 0x8CA6;

/// The GL calls `clear_outside_gl` makes, through libepoxy (GTK's GL loader, already loaded).
struct Gl {
    get_floatv: unsafe extern "C" fn(u32, *mut f32),
    get_integerv: unsafe extern "C" fn(u32, *mut i32),
    is_enabled: unsafe extern "C" fn(u32) -> u8,
    enable: unsafe extern "C" fn(u32),
    disable: unsafe extern "C" fn(u32),
    bind_framebuffer: unsafe extern "C" fn(u32, u32),
    clear_color: unsafe extern "C" fn(f32, f32, f32, f32),
    scissor: unsafe extern "C" fn(i32, i32, i32, i32),
    clear: unsafe extern "C" fn(u32),
}

impl Gl {
    fn get() -> Option<&'static Gl> {
        static GL: std::sync::OnceLock<Option<Gl>> = std::sync::OnceLock::new();
        GL.get_or_init(|| {
            // libepoxy exports each GL function as a pointer variable (`epoxy_glClear`), which
            // resolves the context's real function on first call.
            fn f<T: Copy>(name: &str) -> Option<T> {
                let c = std::ffi::CString::new(format!("epoxy_{name}")).ok()?;
                // SAFETY: a lookup in the loaded libepoxy.
                let var = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c.as_ptr()) };
                if var.is_null() {
                    return None;
                }
                // SAFETY: the variable holds a function pointer of the GL signature named.
                Some(unsafe { std::mem::transmute_copy::<*const c_void, T>(&*(var as *const *const c_void)) })
            }
            Some(Gl {
                get_floatv: f("glGetFloatv")?,
                get_integerv: f("glGetIntegerv")?,
                is_enabled: f("glIsEnabled")?,
                enable: f("glEnable")?,
                disable: f("glDisable")?,
                bind_framebuffer: f("glBindFramebuffer")?,
                clear_color: f("glClearColor")?,
                scissor: f("glScissor")?,
                clear: f("glClear")?,
            })
        })
        .as_ref()
    }
}

/// Keeps a GTK pop-up `window` (a menu WebKit builds and opens itself) from ever showing: its
/// surface gets no role.
pub fn never_shown(window: &gtk::Window) {
    if window.is_visible() {
        return;
    }
    window.realize();
    if let Some(gw) = window.window() {
        // SAFETY: GDK's own window, realized and not yet mapped.
        unsafe { gdk_wayland_window_set_use_custom_surface(gw.as_ptr()) };
    }
}

#[allow(dead_code)]
fn cstr(p: *const c_char) -> String {
    if p.is_null() {
        return String::new();
    }
    // SAFETY: a NUL-terminated string from C.
    unsafe { CStr::from_ptr(p) }.to_string_lossy().into_owned()
}

// --- Clipboard targets ---------------------------------------------------------------------------

type TargetsReceived = unsafe extern "C" fn(*mut c_void, *mut c_void, i32, *mut c_void);

struct TargetsRequest {
    callback: TargetsReceived,
    data: *mut c_void,
}

unsafe extern "C" fn targets_received(clipboard: *mut c_void, atoms: *mut c_void, count: i32, request: *mut c_void) {
    // SAFETY: the request `gtk_clipboard_request_targets` boxed, which GTK answers once.
    let request = unsafe { Box::from_raw(request.cast::<TargetsRequest>()) };
    let count = if atoms.is_null() { 0 } else { count.max(0) };
    // SAFETY: the caller's callback, with what GTK answered.
    unsafe { (request.callback)(clipboard, atoms, count, request.data) };
}

/// GTK answers a targets request that fails (an empty selection) with no targets and a count of
/// -1, which WebKit's `Clipboard::formats` reads as that many (a crash on a middle-click into a
/// text field with nothing selected anywhere, or a paste with the clipboard empty): it gets a
/// count of 0 from here.
///
/// # Safety
/// As GTK's `gtk_clipboard_request_targets`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn gtk_clipboard_request_targets(clipboard: *mut c_void, callback: Option<TargetsReceived>, data: *mut c_void) {
    static F: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    // SAFETY: a symbol lookup; GTK is loaded.
    let f = *F.get_or_init(|| unsafe { libc::dlsym(libc::RTLD_NEXT, c"gtk_clipboard_request_targets".as_ptr()) } as usize);
    if f == 0 {
        return;
    }
    // SAFETY: GTK's own `gtk_clipboard_request_targets`.
    let request_targets = unsafe { std::mem::transmute::<usize, unsafe extern "C" fn(*mut c_void, Option<TargetsReceived>, *mut c_void)>(f) };
    let Some(callback) = callback else {
        // SAFETY: as the caller asked.
        return unsafe { request_targets(clipboard, None, data) };
    };
    let request = Box::into_raw(Box::new(TargetsRequest { callback, data }));
    // SAFETY: GTK calls `targets_received` once with the request.
    unsafe { request_targets(clipboard, Some(targets_received), request.cast()) };
}
