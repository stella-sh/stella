//! Linux `<webview>`s out of the engine's process: one web host process (`host`, this same
//! binary run as `stella-engine --web-host`) holds every page's WebKitGTK view, on a Wayland
//! display of the engine's own (`crate::nest`), and talks to the engine over a socket (`wire`).
//!
//! Nothing the web host does can end the engine: a crash, an abort, a hang or a protocol error
//! there ends that process (or its display connection) alone. The engine hears it (end of the
//! socket, a protocol error on its display, a missed ping) and every page shows as stopped in
//! place, with a reload that starts a new web host. One for all pages, as Electron has one
//! browser process: one WebKit context and session, one set of scheme handlers.

pub mod host;
pub mod view;
pub mod wire;

use std::cell::RefCell;
use std::ffi::c_void;
use std::os::fd::{AsFd, AsRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::nest::{self, Nest};

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

/// One message from a web host, with its generation (a new host after a failure is the next).
pub struct Msg {
    pub generation: u64,
    pub v: Value,
    pub fds: Vec<OwnedFd>,
}

static INBOX: Mutex<Vec<Msg>> = Mutex::new(Vec::new());
static GENERATION: AtomicU64 = AtomicU64::new(0);

/// A running web host.
struct Host {
    generation: u64,
    pid: u32,
    out: mpsc::Sender<(Value, Vec<OwnedFd>)>,
    /// Set (under the lock) once the process is being reaped: its pid may no longer be ours.
    reaped: Arc<Mutex<bool>>,
    alive: Arc<AtomicBool>,
}

thread_local! {
    static HOST: RefCell<Option<Host>> = const { RefCell::new(None) };
    static NEST: RefCell<Option<Rc<Nest>>> = const { RefCell::new(None) };
    /// The engine's display, to find Rune's data and primary devices for what the web host sets.
    /// (Asked at each use: Rune destroys a device on this thread when its seat goes.)
    static DISPLAY: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// Rune's primary offer that is the selection now: the only one still sure to live.
    static PRIMARY_NOW: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

use std::rc::Rc;

/// The proxy, once started.
/// (`try_with`: views still open at exit drop while thread-locals are torn down.)
pub fn nest() -> Option<Rc<Nest>> { NEST.try_with(|n| n.borrow().clone()).ok().flatten() }

/// The current web host's generation, if one runs.
pub fn generation() -> Option<u64> { HOST.try_with(|h| h.borrow().as_ref().filter(|h| h.alive.load(Ordering::Acquire)).map(|h| h.generation)).ok().flatten() }

/// Starts the proxy on `display` (winit's) and a web host, unless they run.
pub fn ensure(display: *mut c_void) -> Result<u64, String> {
    if let Some(g) = generation() {
        return Ok(g);
    }
    let nest = match nest() {
        Some(n) => n,
        None => {
            if display.is_null() {
                return Err("webviews need a Wayland session".into());
            }
            let n = Rc::new(Nest::start(display)?);
            NEST.with(|x| *x.borrow_mut() = Some(n.clone()));
            DISPLAY.with(|d| d.set(display as usize));
            // Shared now, so Rune keeps the devices for the web host's selections.
            let _ = rune::wayland_data::share_data_device(display);
            let _ = rune::wayland_data::share_primary_device(display);
            n
        }
    };
    // A tap set anew is handed the current selection: the new web host hears it.
    rune::wayland_data::set_data_tap(Some(Box::new(Tap(nest.clone()))));
    rune::wayland_data::set_primary_tap(Some(Box::new(PTap(nest.clone()))));
    spawn(&nest)
}

fn spawn(nest: &Nest) -> Result<u64, String> {
    let generation = GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
    let wl = nest.connect(generation)?;
    let (ours, theirs) = UnixStream::pair().map_err(|e| e.to_string())?;
    let (wl_fd, ctl_fd) = (wl.as_raw_fd(), theirs.as_raw_fd());
    let parent = std::process::id();
    let mut cmd = std::process::Command::new("/proc/self/exe");
    cmd.arg("--web-host")
        .env("WAYLAND_SOCKET", "3")
        .env("STELLA_WEBHOST_FD", "4")
        .env("GDK_BACKEND", "wayland")
        .env_remove("WAYLAND_DISPLAY")
        .env_remove("DISPLAY")
        .stdin(std::process::Stdio::null());
    // The real display, for the host's own dialogs (a colour chooser): a window there is the
    // host's connection, so whatever goes wrong with it ends the host, never the engine.
    if let Some(d) = std::env::var_os("WAYLAND_DISPLAY") {
        cmd.env("STELLA_WEBHOST_DIALOG_DISPLAY", d);
    }
    // SAFETY: only async-signal-safe calls between fork and exec: the two sockets go to fds 3 and
    // 4 (dup2 clears close-on-exec there), and the host dies with the engine.
    unsafe {
        cmd.pre_exec(move || {
            let a = libc::fcntl(wl_fd, libc::F_DUPFD, 10);
            let b = libc::fcntl(ctl_fd, libc::F_DUPFD, 10);
            if a < 0 || b < 0 || libc::dup2(a, 3) < 0 || libc::dup2(b, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            libc::close(a);
            libc::close(b);
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
            if libc::getppid() as u32 != parent {
                libc::_exit(0);
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|e| format!("the web host didn't start: {e}"))?;
    drop(wl);
    drop(theirs);
    let pid = child.id();
    let alive = Arc::new(AtomicBool::new(true));
    let reaped = Arc::new(Mutex::new(false));
    let (tx, rx) = mpsc::channel::<(Value, Vec<OwnedFd>)>();
    // Writes never block the window's thread, however slow the host.
    let w = ours.try_clone().map_err(|e| e.to_string())?;
    std::thread::Builder::new()
        .name("stella-webhost-out".into())
        .spawn(move || {
            while let Ok((v, fds)) = rx.recv() {
                let borrowed: Vec<_> = fds.iter().map(|f| f.as_fd()).collect();
                if wire::send(&w, &v, &borrowed).is_err() {
                    break;
                }
            }
        })
        .map_err(|e| e.to_string())?;
    let pong = Arc::new(AtomicU64::new(0));
    let (a2, r2, p2) = (alive.clone(), reaped.clone(), pong.clone());
    std::thread::Builder::new()
        .name("stella-webhost-in".into())
        .spawn(move || {
            let mut rd = wire::Reader::new();
            let t0 = Instant::now();
            loop {
                match rd.fill(&ours) {
                    Ok(true) => {}
                    _ => break,
                }
                let mut got = Vec::new();
                while let Some((v, fds)) = rd.take() {
                    if v.get("t").and_then(Value::as_str) == Some("pong") {
                        p2.store(t0.elapsed().as_millis() as u64, Ordering::Release);
                        continue;
                    }
                    got.push(Msg { generation, v, fds });
                }
                if !got.is_empty() {
                    lock(&INBOX).extend(got);
                    crate::windows::wake_all();
                }
            }
            // Its pages stop now, not once a crashed host's core dump is written.
            a2.store(false, Ordering::Release);
            lock(&INBOX).push(Msg { generation, v: json!({ "t": "gone", "why": "its connection closed" }), fds: Vec::new() });
            crate::windows::wake_all();
            *lock(&r2) = true;
            let status = child.wait().map(|s| format!("{s}")).unwrap_or_else(|e| e.to_string());
            eprintln!("stella-engine: web host {pid} ended: {status}");
        })
        .map_err(|e| e.to_string())?;
    // A host that stops answering (a hang in GTK or WebKit's UI side) is told apart from a busy
    // one by its pings: no answer in 6 s and its pages show as stopped.
    let (a3, tx3) = (alive.clone(), tx.clone());
    std::thread::Builder::new()
        .name("stella-webhost-ping".into())
        .spawn(move || {
            let t0 = Instant::now();
            let mut hung = false;
            while a3.load(Ordering::Acquire) {
                std::thread::sleep(Duration::from_secs(2));
                if tx3.send((json!({ "t": "ping" }), Vec::new())).is_err() {
                    break;
                }
                let last = Duration::from_millis(pong.load(Ordering::Acquire));
                let silent = t0.elapsed().saturating_sub(last.max(Duration::from_secs(4)));
                if silent > Duration::from_secs(6) && !hung && a3.load(Ordering::Acquire) {
                    hung = true;
                    lock(&INBOX).push(Msg { generation, v: json!({ "t": "hung" }), fds: Vec::new() });
                    crate::windows::wake_all();
                }
            }
        })
        .map_err(|e| e.to_string())?;
    HOST.with(|h| *h.borrow_mut() = Some(Host { generation, pid, out: tx, reaped, alive }));
    eprintln!("stella-engine: web host {pid} started");
    Ok(generation)
}

/// Sends `v` to the web host of `generation` (none other: a stopped host's views stay stopped).
pub fn send(generation: u64, v: Value, fds: Vec<OwnedFd>) {
    let _ = HOST.try_with(|h| {
        if let Some(h) = h.borrow().as_ref().filter(|h| h.generation == generation) {
            let _ = h.out.send((v, fds));
        }
    });
}

/// Sends `v` to the current web host, if any.
pub fn send_any(v: Value) {
    HOST.with(|h| {
        if let Some(h) = h.borrow().as_ref() {
            let _ = h.out.send((v, Vec::new()));
        }
    });
}

/// Ends the current web host (hung, or broken): SIGKILL to the process this engine started,
/// while it is still unreaped, so the pid is still its.
pub fn kill() {
    let host = HOST.with(|h| h.borrow_mut().take());
    if let Some(h) = host {
        let reaped = lock(&h.reaped);
        if !*reaped {
            // SAFETY: a signal to our own child, not yet reaped (see `reaped`).
            unsafe { libc::kill(h.pid as i32, libc::SIGKILL) };
        }
        h.alive.store(false, Ordering::Release);
    }
}

/// The proxy's thread ended: its subsurfaces leave the engine's windows, and the next view starts
/// a new proxy (and web host) on the same connection.
pub fn nest_lost() {
    kill();
    if let Some(n) = NEST.with(|n| n.borrow_mut().take()) {
        n.clear();
    }
    rune::wayland_data::set_data_tap(None);
    rune::wayland_data::set_primary_tap(None);
}

/// The pid of the web host, for tests and metrics.
pub fn pid() -> Option<u32> { HOST.with(|h| h.borrow().as_ref().map(|h| h.pid)) }

/// What the web hosts and the proxy said since the last call.
pub fn take() -> (Vec<Msg>, Vec<nest::Up>) {
    let msgs = std::mem::take(&mut *lock(&INBOX));
    let ups = nest().map(|n| n.take_ups()).unwrap_or_default();
    (msgs, ups)
}

/// Marks the host of `generation` gone, so the next view starts a new one: one that stopped
/// answering, or whose display connection broke, is killed; one that closed its socket is ending.
pub fn lost(generation: u64, end_it: bool) {
    let current = HOST.with(|h| h.borrow().as_ref().map(|h| h.generation));
    if current != Some(generation) {
        return;
    }
    if end_it {
        kill();
    } else if let Some(h) = HOST.with(|h| h.borrow_mut().take()) {
        h.alive.store(false, Ordering::Release);
    }
}

// --- Rune's data devices -------------------------------------------------------------------------

struct Tap(Rc<Nest>);

impl rune::wayland_data::DataTap for Tap {
    fn claims(&mut self, surface: *mut c_void) -> bool { !surface.is_null() && self.0.owns(surface as usize) }

    fn event(&mut self, event: rune::wayland_data::DataTapEvent<'_>) {
        use nest::data::TapEv;
        use rune::wayland_data::DataTapEvent as E;
        let ev = match event {
            E::DataOffer(o) => TapEv::DataOffer(o as usize),
            E::Mime(o, m) => TapEv::Mime(o as usize, m.to_owned()),
            E::SourceActions(o, a) => TapEv::SourceActions(o as usize, a),
            E::Action(o, a) => TapEv::Action(o as usize, a),
            E::Enter { serial, surface, x, y, offer } => TapEv::Enter { serial, surface: surface as usize, x, y, offer: offer as usize },
            E::Motion { time, x, y } => TapEv::Motion { time, x, y },
            E::Leave => TapEv::Leave,
            E::Drop => TapEv::Drop,
            E::Selection(o) => TapEv::Selection(o as usize),
        };
        self.0.send(nest::Cmd::Data(ev));
    }
}

struct PTap(Rc<Nest>);

impl rune::wayland_data::PrimaryTap for PTap {
    fn event(&mut self, event: rune::wayland_data::PrimaryTapEvent<'_>) {
        use nest::data::PrimaryEv;
        use rune::wayland_data::PrimaryTapEvent as E;
        let ev = match event {
            E::DataOffer(o) => PrimaryEv::DataOffer(o as usize),
            E::Mime(o, m) => PrimaryEv::Mime(o as usize, m.to_owned()),
            E::Selection(o) => {
                PRIMARY_NOW.with(|p| p.set(o as usize));
                PrimaryEv::Selection(o as usize)
            }
        };
        self.0.send(nest::Cmd::Primary(ev));
    }
}

#[link(name = "wayland-client")]
unsafe extern "C" {
    fn wl_proxy_marshal_flags(proxy: *mut c_void, opcode: u32, interface: *const c_void, version: u32, flags: u32, ...) -> *mut c_void;
    fn wl_proxy_get_version(proxy: *mut c_void) -> u32;
}

/// Makes what the web host asked of Rune's offers and devices, on the main thread (Rune's).
pub fn data_up(u: nest::data::DataUp) {
    use nest::data::DataUp as D;
    use wayland_client::Proxy;
    let display = DISPLAY.with(|d| d.get()) as *mut c_void;
    let device = || rune::wayland_data::share_data_device(display).filter(|d| !d.is_null());
    let primary = || rune::wayland_data::share_primary_device(display).filter(|d| !d.is_null());
    let p = |x: usize| x as *mut c_void;
    // The address of a proxy of the nest's, or None once destroyed. Only meaningful under
    // `nest::wire()`, which the nest holds to destroy them.
    fn live<P: Proxy>(x: &P) -> Option<*mut c_void> { Some(x.id().as_ptr().cast::<c_void>()).filter(|p| !p.is_null() && x.is_alive()) }
    // SAFETY: each request is made on a live proxy: a data offer Rune handed the tap and the tap
    // hasn't given back (released only by `Release` here, after the web host's own offer went),
    // the primary offer that is the selection now (Rune destroys others), Rune's devices (asked for
    // now, on the thread that destroys them), and the nest's sources and surfaces, checked alive
    // with `nest::wire()` held until the request is sent (the nest destroys them holding it).
    // Strings are NUL-ended for the call and fds stay open across it (libwayland dups them).
    unsafe {
        match u {
            D::Accept { offer, serial, mime } => {
                let m = mime.and_then(|m| std::ffi::CString::new(m).ok());
                wl_proxy_marshal_flags(p(offer), 0, std::ptr::null(), wl_proxy_get_version(p(offer)), 0, serial, m.as_ref().map(|c| c.as_ptr()).unwrap_or(std::ptr::null()));
            }
            D::Receive { offer, mime, fd } => {
                if let Ok(m) = std::ffi::CString::new(mime) {
                    wl_proxy_marshal_flags(p(offer), 1, std::ptr::null(), wl_proxy_get_version(p(offer)), 0, m.as_ptr(), fd.as_raw_fd());
                }
            }
            D::Finish(offer) => {
                if wl_proxy_get_version(p(offer)) >= 3 {
                    wl_proxy_marshal_flags(p(offer), 3, std::ptr::null(), wl_proxy_get_version(p(offer)), 0);
                }
            }
            D::Actions { offer, actions, preferred } => {
                if wl_proxy_get_version(p(offer)) >= 3 {
                    wl_proxy_marshal_flags(p(offer), 4, std::ptr::null(), wl_proxy_get_version(p(offer)), 0, actions, preferred);
                }
            }
            D::Release(offer) => rune::wayland_data::release_tapped_offer(p(offer)),
            D::SetSelection { source, serial } => {
                let _w = nest::wire();
                // A source already gone was replaced or withdrawn: setting null would clear the
                // clipboard instead, so nothing is sent. (None is the web host clearing it.)
                let s = match &source {
                    None => std::ptr::null_mut(),
                    Some(s) => match live(s) {
                        Some(s) => s,
                        None => return,
                    },
                };
                if let Some(d) = device() {
                    wl_proxy_marshal_flags(d, 1, std::ptr::null(), wl_proxy_get_version(d), 0, s, serial);
                }
            }
            D::StartDrag { source, origin, icon, serial } => {
                let _w = nest::wire();
                // The source and origin are required; an icon gone just leaves the drag without one.
                let (Some(s), Some(o)) = (live(&source), live(&origin)) else { return };
                let i = icon.as_ref().and_then(live).unwrap_or(std::ptr::null_mut());
                if let Some(d) = device() {
                    wl_proxy_marshal_flags(d, 0, std::ptr::null(), wl_proxy_get_version(d), 0, s, o, i, serial);
                }
            }
            D::PrimaryReceive { offer, mime, fd } => {
                if offer != 0
                    && PRIMARY_NOW.with(|n| n.get()) == offer
                    && let Ok(m) = std::ffi::CString::new(mime)
                {
                    wl_proxy_marshal_flags(p(offer), 0, std::ptr::null(), wl_proxy_get_version(p(offer)), 0, m.as_ptr(), fd.as_raw_fd());
                }
            }
            D::SetPrimary { source, serial } => {
                let _w = nest::wire();
                let s = match &source {
                    None => std::ptr::null_mut(),
                    Some(s) => match live(s) {
                        Some(s) => s,
                        None => return,
                    },
                };
                if let Some(d) = primary() {
                    wl_proxy_marshal_flags(d, 0, std::ptr::null(), wl_proxy_get_version(d), 0, s, serial);
                }
            }
        }
    }
}
