//! The web host's Wayland display: a validating proxy from the web host process's GTK to the
//! real compositor, on the engine's own connection.
//!
//! The web host (`webhost::host`) connects here, not to the compositor. Every surface it makes
//! gets a real surface on the engine's connection; each commit's state (buffer, damage, scale,
//! regions, frame callbacks) is checked against what the real compositor would refuse and
//! forwarded whole, so the buffers WebKit and GTK draw reach the screen without a copy, as a
//! subsurface of the engine's window, placed by the engine. Anything the real compositor would
//! answer with a protocol error (which ends the whole connection, and so the app) is refused
//! here instead, as a protocol error to the web host alone. Input goes the other way: the
//! engine's own pointer and keyboard objects hear the compositor and pass to the web host what
//! falls on its surfaces. Its clipboard, drags and primary selection go through Rune's data
//! devices (`rune::wayland_data`), which Hyprland and KWin give a client alone.
//!
//! Sommelier (ChromeOS) and Chromium's out-of-process rendering take the same shape. Only what
//! GTK and WebKitGTK use is offered: no explicit sync (`wp_linux_drm_syncobj`), so NVIDIA's
//! driver keeps implicit sync, which drew the first web frame's protocol error.
//!
//! It runs on a thread of its own, with its own event queue on the engine's connection: a host
//! that floods or stalls it never holds the window's thread. The main thread places views
//! (`Nest::show`, `move_to`, under `Shared::views`) so a view moves with the commit that moves
//! the UI around it.

pub mod data;
mod input;
mod shell;
mod surface;

use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::c_void;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use wayland_client as wc;
use wayland_client::Proxy as _;
use wayland_client::globals::{GlobalListContents, registry_queue_init};
use wayland_protocols::wp::linux_dmabuf::zv1::client as dmabuf_c;
use wayland_protocols::wp::primary_selection::zv1::client as primary_c;
use wayland_protocols::wp::text_input::zv3::client as ti_c;
use wayland_protocols::xdg::foreign::zv2::client as foreign_c;
use wayland_protocols::xdg::xdg_output::zv1::client as xout_c;
use wayland_server as ws;
use wayland_server::Resource as _;

pub use input::{Inject, TouchStep};

pub(crate) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

/// The life of the engine-side proxies the main thread sends requests with by address: selection
/// and drag sources, and the surfaces a drag starts from or shows. A clone of a proxy doesn't keep
/// the native object from an explicit destroy, so this thread destroys them holding this lock and
/// the main thread holds it from checking they live until its request is sent.
/// (Lock order: the nest's own locks, then this; the main thread takes only this.)
static WIRE: Mutex<()> = Mutex::new(());

pub(crate) fn wire() -> std::sync::MutexGuard<'static, ()> { lock(&WIRE) }

/// A view's place on the engine's side, shared with the main thread.
#[derive(Default)]
pub struct Slot {
    /// The web host's surface for the view, and its real surface.
    child: Option<ws::protocol::wl_surface::WlSurface>,
    real: Option<wc::protocol::wl_surface::WlSurface>,
    /// Its subsurface on the engine window's surface while shown.
    sub: Option<wc::protocol::wl_subsurface::WlSubsurface>,
    /// The engine window's surface (a raw `wl_surface`, winit's).
    parent: usize,
    at: (i32, i32),
    shown: bool,
    /// Where it takes the pointer, in its own logical units; `None` everywhere.
    input: Option<Vec<[i32; 4]>>,
}

/// What the main thread and the proxy's thread share. Every real request on a view's surface is
/// made under `views`, so the main thread's (its place, its input region and the commit that
/// applies it) never falls between a forwarded commit's requests.
#[derive(Default)]
pub struct Shared {
    pub(crate) views: Mutex<HashMap<u32, Slot>>,
    /// The real surfaces standing for the web host's, as raw pointers (`rune::wayland_data`'s
    /// taps ask whether a drag's surface is one).
    pub(crate) surfaces: Mutex<HashSet<usize>>,
    /// What the proxy has for the main thread.
    pub(crate) ups: Mutex<Vec<Up>>,
}

/// From the main thread to the proxy's.
pub enum Cmd {
    /// The web host of this generation connected, on this end of its socket. It replaces the one
    /// before, which may still be connected while it dies (a crash writing its core dump).
    Client(UnixStream, u64),
    /// View `n` is the web host's surface with this protocol id.
    Bind { n: u32, id: u32 },
    Unbind(u32),
    /// The view the engine window's keys go to, if any.
    Keys(Option<u32>),
    /// Input for a view from `control.input`, when due.
    Inject(Instant, u32, Inject),
    /// Export view `n`'s window (xdg-foreign) for a dialog of the web host's: `Up::Exported`.
    Export { n: u32, generation: u64, token: u64 },
    /// The dialog closed: the window's export goes.
    Unexport(u64),
    /// What Rune's data device heard, for the web host.
    Data(data::TapEv),
    Primary(data::PrimaryEv),
}

/// From the proxy to the main thread.
pub enum Up {
    /// A press landed in view `n`: it takes the keys.
    Pressed(u32),
    /// The pointer is over view `n` at these logical units of it (`entered`: just came in).
    Hover { n: u32, x: f64, y: f64, entered: bool },
    /// View `n`'s subsurface was made: its window's next commit shows it.
    Redraw(u32),
    /// The connection of the web host of this generation ended (it closed, crashed, broke the
    /// protocol, or a newer one replaced it).
    HostGone(u64, String),
    /// The proxy itself stopped (its thread ended or panicked).
    Stopped(String),
    /// Requests on Rune's offers and data devices, made on the main thread, Rune's.
    Data(data::DataUp),
    /// The compositor's handle for the window of a view, which a dialog of the web host of this
    /// generation is made the child of (`Cmd::Export`); `None` when there is none.
    Exported { generation: u64, token: u64, handle: Option<String> },
}

/// The real compositor's globals the proxy uses, bound on its own queue.
pub(crate) struct Real {
    compositor: wc::protocol::wl_compositor::WlCompositor,
    subcompositor: wc::protocol::wl_subcompositor::WlSubcompositor,
    shm: wc::protocol::wl_shm::WlShm,
    dmabuf: Option<dmabuf_c::zwp_linux_dmabuf_v1::ZwpLinuxDmabufV1>,
    seat: Option<wc::protocol::wl_seat::WlSeat>,
    ddm: Option<wc::protocol::wl_data_device_manager::WlDataDeviceManager>,
    primary: Option<primary_c::zwp_primary_selection_device_manager_v1::ZwpPrimarySelectionDeviceManagerV1>,
    text_input: Option<ti_c::zwp_text_input_manager_v3::ZwpTextInputManagerV3>,
    xdg_output: Option<xout_c::zxdg_output_manager_v1::ZxdgOutputManagerV1>,
    exporter: Option<foreign_c::zxdg_exporter_v2::ZxdgExporterV2>,
}

/// The proxy: server side for the web host, client side on the engine's connection.
pub struct State {
    pub(crate) dh: ws::DisplayHandle,
    pub(crate) qh: wc::QueueHandle<State>,
    pub(crate) g: Real,
    pub(crate) shared: Arc<Shared>,
    pub(crate) client: Option<ws::Client>,
    /// Views to bind once the web host's request making their surface arrives.
    binds: HashMap<u32, u32>,
    /// Real surfaces by raw pointer, for what Rune's taps name.
    pub(crate) by_ptr: HashMap<usize, ws::protocol::wl_surface::WlSurface>,
    /// Surfaces whose commits wait for a buffer still being imported.
    pub(crate) deferred: Vec<ws::protocol::wl_surface::WlSurface>,
    pub(crate) surface: surface::Formats,
    pub(crate) input: input::Input,
    pub(crate) data: data::Data,
    pub(crate) outputs: shell::Outputs,
    injects: VecDeque<(Instant, u32, Inject)>,
    /// Window exports for the web host's dialogs, by token, with the view each is for.
    exports: HashMap<u64, (u32, foreign_c::zxdg_exported_v2::ZxdgExportedV2)>,
}

impl State {
    pub(crate) fn up(&self, u: Up) {
        lock(&self.shared.ups).push(u);
        crate::windows::wake_all();
    }

    /// The view a surface of the web host's belongs to: the one it is, or the one it sits in.
    pub(crate) fn view_of(&self, s: &ws::protocol::wl_surface::WlSurface) -> Option<u32> {
        let mut at = s.clone();
        for _ in 0..32 {
            let data = at.data::<surface::Surf>()?;
            let st = lock(&data.st);
            if let Some(n) = st.view {
                return Some(n);
            }
            let parent = st.parent.clone()?;
            drop(st);
            at = parent;
        }
        None
    }

    fn try_binds(&mut self) {
        let Some(client) = self.client.clone() else { return };
        let pending: Vec<(u32, u32)> = self.binds.iter().map(|(n, id)| (*n, *id)).collect();
        for (n, id) in pending {
            let Ok(s) = client.object_from_protocol_id::<ws::protocol::wl_surface::WlSurface>(&self.dh, id) else { continue };
            self.binds.remove(&n);
            let Some(data) = s.data::<surface::Surf>() else { continue };
            {
                let mut st = lock(&data.st);
                if !matches!(st.role, surface::Role::None) || st.view.is_some() {
                    eprintln!("stella-engine: web host surface {id} can't be view {n}");
                    continue;
                }
                st.view = Some(n);
            }
            let made = {
                let mut views = lock(&self.shared.views);
                let slot = views.entry(n).or_default();
                slot.child = Some(s.clone());
                slot.real = Some(data.real.clone());
                apply_input(&self.g.compositor, &self.qh, slot);
                show_slot(&self.g.subcompositor, &self.qh, slot, &data.real)
            };
            if made {
                self.up(Up::Redraw(n));
            }
            self.input.refocus(&self.g, &self.shared);
        }
    }
}

/// Gives a shown view's real surface its subsurface on the engine window's surface, if it has
/// none; whether it made one.
fn show_slot(subcompositor: &wc::protocol::wl_subcompositor::WlSubcompositor, qh: &wc::QueueHandle<State>, slot: &mut Slot, real: &wc::protocol::wl_surface::WlSurface) -> bool {
    if !slot.shown || slot.sub.is_some() || slot.parent == 0 || !real.is_alive() {
        return false;
    }
    let Some(parent) = foreign_surface(real, slot.parent) else { return false };
    let sub = subcompositor.get_subsurface(real, &parent, qh, ());
    sub.set_desync();
    sub.set_position(slot.at.0, slot.at.1);
    slot.sub = Some(sub);
    true
}

/// Sets the view's input region on its real surface and applies it.
fn apply_input(compositor: &wc::protocol::wl_compositor::WlCompositor, qh: &wc::QueueHandle<State>, slot: &Slot) {
    let Some(real) = slot.real.as_ref().filter(|r| r.is_alive()) else { return };
    match &slot.input {
        None => real.set_input_region(None),
        Some(rows) => {
            let region = compositor.create_region(qh, ());
            for r in rows {
                region.add(r[0], r[1], r[2].max(0), r[3].max(0));
            }
            real.set_input_region(Some(&region));
            region.destroy();
        }
    }
    real.commit();
}

/// A wl_surface proxy for a surface winit made, on the connection `like` is on.
fn foreign_surface(like: &impl wc::Proxy, ptr: usize) -> Option<wc::protocol::wl_surface::WlSurface> {
    let conn = like.backend().upgrade()?;
    let conn = wc::Connection::from_backend(conn);
    // SAFETY: `ptr` is a live wl_surface proxy on this display (an engine window's, which closes
    // its views first).
    let id = unsafe { wc::backend::ObjectId::from_ptr(wc::protocol::wl_surface::WlSurface::interface(), ptr as *mut _) }.ok()?;
    wc::protocol::wl_surface::WlSurface::from_id(&conn, id).ok()
}

/// The main thread's handle on the proxy.
pub struct Nest {
    shared: Arc<Shared>,
    qh: wc::QueueHandle<State>,
    compositor: wc::protocol::wl_compositor::WlCompositor,
    subcompositor: wc::protocol::wl_subcompositor::WlSubcompositor,
    cmds: mpsc::Sender<Cmd>,
    wake: Arc<OwnedFd>,
}

/// The pieces the thread hands back once it has bound the real globals.
type Started = Result<(wc::QueueHandle<State>, wc::protocol::wl_compositor::WlCompositor, wc::protocol::wl_subcompositor::WlSubcompositor), String>;

impl Nest {
    /// Starts the proxy on the engine's connection (`display`, winit's raw `wl_display`).
    pub fn start(display: *mut c_void) -> Result<Nest, String> {
        // SAFETY: winit's display lives as long as the event loop; the proxy's thread only ends
        // with the process.
        let backend = unsafe { wc::backend::Backend::from_foreign_display(display.cast()) };
        let conn = wc::Connection::from_backend(backend);
        // SAFETY: a plain eventfd, owned from here.
        let efd = unsafe { libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK) };
        if efd < 0 {
            return Err(format!("eventfd: {}", std::io::Error::last_os_error()));
        }
        // SAFETY: just created.
        let wake = Arc::new(unsafe { OwnedFd::from_raw_fd(efd) });
        let shared = Arc::new(Shared::default());
        let (tx, rx) = mpsc::channel::<Cmd>();
        let (started_tx, started_rx) = mpsc::channel::<Started>();
        let (s2, w2) = (shared.clone(), wake.clone());
        std::thread::Builder::new()
            .name("stella-nest".into())
            .spawn(move || {
                let s3 = s2.clone();
                let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(conn, s2, rx, w2, started_tx)));
                let why = match ran {
                    Ok(Ok(())) => return,
                    Ok(Err(e)) => e,
                    Err(_) => "the web display's thread panicked".to_string(),
                };
                eprintln!("stella-engine: web display stopped: {why}");
                lock(&s3.ups).push(Up::Stopped(why));
                crate::windows::wake_all();
            })
            .map_err(|e| e.to_string())?;
        let (qh, compositor, subcompositor) = started_rx.recv_timeout(Duration::from_secs(5)).map_err(|_| "the web display didn't start".to_string())??;
        Ok(Nest { shared, qh, compositor, subcompositor, cmds: tx, wake })
    }

    pub fn send(&self, c: Cmd) {
        let _ = self.cmds.send(c);
        let one: u64 = 1;
        // SAFETY: an 8-byte write to our eventfd.
        unsafe { libc::write(self.wake.as_raw_fd(), (&one as *const u64).cast(), 8) };
    }

    /// A socket for the new web host of `generation`: its end, as `WAYLAND_SOCKET`.
    pub fn connect(&self, generation: u64) -> Result<UnixStream, String> {
        let (ours, theirs) = UnixStream::pair().map_err(|e| e.to_string())?;
        self.send(Cmd::Client(ours, generation));
        Ok(theirs)
    }

    pub fn take_ups(&self) -> Vec<Up> { std::mem::take(&mut *lock(&self.shared.ups)) }

    /// Shows view `n` at `(x, y)` on the engine window's surface `parent`; whether its
    /// subsurface was made now (the window's next commit shows it).
    pub fn show(&self, n: u32, parent: *mut c_void, x: i32, y: i32) -> bool {
        let mut views = lock(&self.shared.views);
        let slot = views.entry(n).or_default();
        if slot.parent != parent as usize {
            if let Some(sub) = slot.sub.take() {
                sub.destroy();
            }
            slot.parent = parent as usize;
        }
        slot.shown = true;
        slot.at = (x, y);
        if let Some(sub) = &slot.sub {
            sub.set_position(x, y);
            return false;
        }
        let Some(real) = slot.real.clone() else { return false };
        show_slot(&self.subcompositor, &self.qh, slot, &real)
    }

    pub fn hide(&self, n: u32) {
        let mut views = lock(&self.shared.views);
        if let Some(slot) = views.get_mut(&n) {
            slot.shown = false;
            if let Some(sub) = slot.sub.take() {
                sub.destroy();
            }
        }
    }

    /// Adds the shown view `n`'s box (`w`×`h` at its place) to its engine window surface's
    /// pending damage, for that surface's next commit.
    ///
    /// The page's subsurface commits on its own (desynchronized), so the compositor's damage for
    /// a window frame that changed only the app around it misses the page. Hyprland repaints such
    /// a frame into an older buffer of its own, one frame behind the page there: at 240 Hz the
    /// page shows its previous frame for one refresh. Damaging the page's box with every window
    /// commit has the compositor redraw it from the page's newest buffer each time. It costs the
    /// compositor one more rectangle to draw, not the app.
    pub fn damage_under(&self, n: u32, w: i32, h: i32) {
        let views = lock(&self.shared.views);
        let Some(slot) = views.get(&n).filter(|s| s.shown && s.sub.is_some() && s.parent != 0) else { return };
        let Some(conn) = self.compositor.backend().upgrade() else { return };
        let conn = wc::Connection::from_backend(conn);
        // SAFETY: `slot.parent` is a live wl_surface proxy on this display (an engine window's,
        // which closes its views first).
        let Ok(id) = (unsafe { wc::backend::ObjectId::from_ptr(wc::protocol::wl_surface::WlSurface::interface(), slot.parent as *mut _) }) else { return };
        let Ok(parent) = wc::protocol::wl_surface::WlSurface::from_id(&conn, id) else { return };
        parent.damage(slot.at.0, slot.at.1, w.max(1), h.max(1));
    }

    pub fn move_to(&self, n: u32, x: i32, y: i32) {
        let mut views = lock(&self.shared.views);
        if let Some(slot) = views.get_mut(&n) {
            slot.at = (x, y);
            if let Some(sub) = &slot.sub {
                sub.set_position(x, y);
            }
        }
    }

    /// Where view `n` takes the pointer, in its logical units; `None` everywhere.
    pub fn set_input(&self, n: u32, rows: Option<Vec<[i32; 4]>>) {
        let mut views = lock(&self.shared.views);
        let slot = views.entry(n).or_default();
        if slot.input == rows {
            return;
        }
        slot.input = rows;
        apply_input(&self.compositor, &self.qh, slot);
    }

    /// Forgets view `n` (closed, or its web host gone).
    /// (Its slot goes on the proxy's thread, which unties the web host's surface from it.)
    pub fn forget(&self, n: u32) {
        if let Some(slot) = lock(&self.shared.views).get_mut(&n) {
            slot.shown = false;
            if let Some(sub) = slot.sub.take() {
                sub.destroy();
            }
        }
        self.send(Cmd::Unbind(n));
    }

    /// Takes every view's subsurface off the engine's windows (the proxy's thread is gone).
    pub fn clear(&self) {
        let mut views = lock(&self.shared.views);
        for (_, mut slot) in views.drain() {
            if let Some(sub) = slot.sub.take() {
                sub.destroy();
            }
        }
        lock(&self.shared.surfaces).clear();
    }

    /// Whether `ptr` (a raw `wl_surface`) is one of the web host's.
    pub fn owns(&self, ptr: usize) -> bool { lock(&self.shared.surfaces).contains(&ptr) }
}

fn run(conn: wc::Connection, shared: Arc<Shared>, rx: mpsc::Receiver<Cmd>, wake: Arc<OwnedFd>, started: mpsc::Sender<Started>) -> Result<(), String> {
    let (globals, mut queue) = match registry_queue_init::<State>(&conn) {
        Ok(x) => x,
        Err(e) => {
            let _ = started.send(Err(e.to_string()));
            return Ok(());
        }
    };
    let qh = queue.handle();
    let compositor = match globals.bind::<wc::protocol::wl_compositor::WlCompositor, _, _>(&qh, 4..=surface::COMPOSITOR_MAX, ()) {
        Ok(c) => c,
        Err(e) => {
            let _ = started.send(Err(format!("wl_compositor: {e}")));
            return Ok(());
        }
    };
    let (subcompositor, shm): (wc::protocol::wl_subcompositor::WlSubcompositor, wc::protocol::wl_shm::WlShm) = match (globals.bind(&qh, 1..=1, ()), globals.bind(&qh, 1..=1, ())) {
        (Ok(a), Ok(b)) => (a, b),
        _ => {
            let _ = started.send(Err("the compositor has no wl_subcompositor or wl_shm".into()));
            return Ok(());
        }
    };
    let dmabuf = globals.bind::<dmabuf_c::zwp_linux_dmabuf_v1::ZwpLinuxDmabufV1, _, _>(&qh, 3..=4, ()).ok();
    let seat = globals.bind::<wc::protocol::wl_seat::WlSeat, _, _>(&qh, 5..=input::SEAT_MAX, ()).ok();
    let ddm = globals.bind(&qh, 3..=3, ()).ok();
    let primary = globals.bind(&qh, 1..=1, ()).ok();
    let text_input = globals.bind(&qh, 1..=1, ()).ok();
    let xdg_output = globals.bind(&qh, 2..=3, ()).ok();
    let exporter = globals.bind(&qh, 1..=1, ()).ok();
    let mut display = ws::Display::<State>::new().map_err(|e| e.to_string())?;
    let dh = display.handle();
    let g = Real { compositor: compositor.clone(), subcompositor: subcompositor.clone(), shm, dmabuf, seat, ddm, primary, text_input, xdg_output, exporter };
    let mut state = State {
        dh: dh.clone(),
        qh: qh.clone(),
        g,
        shared: shared.clone(),
        client: None,
        binds: HashMap::new(),
        by_ptr: HashMap::new(),
        deferred: Vec::new(),
        surface: surface::Formats::default(),
        input: input::Input::default(),
        data: data::Data::default(),
        outputs: shell::Outputs::default(),
        injects: VecDeque::new(),
        exports: HashMap::new(),
    };
    // What the real globals tell at once (formats, the seat's devices, outputs).
    state.surface.start(&state.g, &qh);
    state.input.start(&state.g, &qh);
    shell::start_outputs(&mut state, &globals);
    queue.roundtrip(&mut state).map_err(|e| e.to_string())?;
    queue.roundtrip(&mut state).map_err(|e| e.to_string())?;
    surface::globals(&mut state);
    input::globals(&mut state);
    data::globals(&mut state);
    shell::globals(&mut state);
    let _ = started.send(Ok((qh.clone(), compositor, subcompositor)));

    loop {
        let _ = queue.dispatch_pending(&mut state);
        let _ = conn.flush();
        let _ = display.flush_clients();
        let timeout = state.injects.front().map(|(due, ..)| due.saturating_duration_since(Instant::now()));
        // The engine's connection is shared with winit's thread (and the GPU driver's), and any
        // of them may read events meant for this queue: then there is no read to prepare, and
        // polling without the connection would sleep on events already here (a frame callback
        // never delivered, a page that stops drawing), so they're dispatched first.
        let Some(guard) = queue.prepare_read() else { continue };
        let server_fd = display.backend().poll_fd().as_raw_fd();
        let mut fds = [
            libc::pollfd { fd: guard.connection_fd().as_raw_fd(), events: libc::POLLIN, revents: 0 },
            libc::pollfd { fd: server_fd, events: libc::POLLIN, revents: 0 },
            libc::pollfd { fd: wake.as_raw_fd(), events: libc::POLLIN, revents: 0 },
        ];
        let ms = timeout.map(|t| t.as_millis().min(i32::MAX as u128) as i32).unwrap_or(-1);
        // SAFETY: polling descriptors that live across the call.
        let n = unsafe { libc::poll(fds.as_mut_ptr(), 3, ms) };
        if n < 0 && std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return Err(format!("poll: {}", std::io::Error::last_os_error()));
        }
        if fds[0].revents & libc::POLLIN != 0 {
            if let Err(e) = guard.read() {
                // The engine's own connection broke: the app is going down anyway.
                return Err(format!("the compositor connection: {e}"));
            }
        } else {
            drop(guard);
        }
        if fds[1].revents & libc::POLLIN != 0 {
            let _ = display.dispatch_clients(&mut state);
            state.try_binds();
        }
        if fds[2].revents & libc::POLLIN != 0 {
            let mut buf = [0u8; 8];
            // SAFETY: draining our nonblocking eventfd.
            unsafe { libc::read(wake.as_raw_fd(), buf.as_mut_ptr().cast(), 8) };
        }
        while let Ok(cmd) = rx.try_recv() {
            match cmd {
                Cmd::Client(stream, generation) => {
                    if let Some(old) = state.client.take() {
                        old.kill(&dh, wayland_server::backend::protocol::ProtocolError { code: 0, object_id: 1, object_interface: "wl_display".into(), message: "replaced".into() });
                    }
                    state.input.reset();
                    state.data.reset();
                    // The dialogs of the host before went with it.
                    for (_, (_, e)) in state.exports.drain() {
                        e.destroy();
                    }
                    let data = Arc::new(ClientState { shared: shared.clone(), generation });
                    match display.handle().insert_client(stream, data) {
                        Ok(client) => state.client = Some(client),
                        Err(e) => eprintln!("stella-engine: web display: {e}"),
                    }
                }
                Cmd::Bind { n, id } => {
                    state.binds.insert(n, id);
                    state.try_binds();
                }
                Cmd::Unbind(n) => {
                    state.binds.remove(&n);
                    // A dialog of the view's stays up, no longer tied to the window.
                    state.exports.retain(|_, (v, e)| {
                        if *v == n {
                            e.destroy();
                        }
                        *v != n
                    });
                    state.input.forget(n);
                    let child = lock(&state.shared.views).remove(&n).and_then(|s| s.child);
                    if let Some(c) = child
                        && let Some(d) = c.data::<surface::Surf>()
                    {
                        lock(&d.st).view = None;
                    }
                    state.input.refocus(&state.g, &state.shared);
                }
                Cmd::Keys(n) => {
                    state.input.keys = n;
                    state.input.refocus(&state.g, &state.shared);
                }
                Cmd::Inject(due, n, ev) => {
                    let at = state.injects.iter().position(|(d, ..)| *d > due).unwrap_or(state.injects.len());
                    state.injects.insert(at, (due, n, ev));
                }
                Cmd::Export { n, generation, token } => {
                    let parent = lock(&state.shared.views).get(&n).map(|s| s.parent).filter(|p| *p != 0);
                    let exported = match (parent, &state.g.exporter) {
                        (Some(p), Some(ex)) => foreign_surface(ex, p).map(|s| ex.export_toplevel(&s, &qh, (generation, token))),
                        _ => None,
                    };
                    match exported {
                        Some(e) => drop(state.exports.insert(token, (n, e))),
                        None => state.up(Up::Exported { generation, token, handle: None }),
                    }
                }
                Cmd::Unexport(token) => {
                    if let Some((_, e)) = state.exports.remove(&token) {
                        e.destroy();
                    }
                }
                Cmd::Data(ev) => data::tap(&mut state, ev),
                Cmd::Primary(ev) => data::primary_tap(&mut state, ev),
            }
        }
        let now = Instant::now();
        while state.injects.front().is_some_and(|(d, ..)| *d <= now) {
            if let Some((_, n, ev)) = state.injects.pop_front() {
                input::inject(&mut state, n, ev);
            }
        }
    }
}

struct ClientState {
    shared: Arc<Shared>,
    generation: u64,
}

impl ws::backend::ClientData for ClientState {
    fn disconnected(&self, _: ws::backend::ClientId, reason: ws::backend::DisconnectReason) {
        let why = match reason {
            ws::backend::DisconnectReason::ConnectionClosed => "closed".to_string(),
            ws::backend::DisconnectReason::ProtocolError(e) => format!("protocol error: {} on {}#{}: {}", e.code, e.object_interface, e.object_id, e.message),
        };
        lock(&self.shared.ups).push(Up::HostGone(self.generation, why));
        crate::windows::wake_all();
    }
}

impl wc::Dispatch<wc::protocol::wl_registry::WlRegistry, GlobalListContents> for State {
    fn event(state: &mut Self, registry: &wc::protocol::wl_registry::WlRegistry, event: wc::protocol::wl_registry::Event, _: &GlobalListContents, _: &wc::Connection, qh: &wc::QueueHandle<Self>) {
        match event {
            wc::protocol::wl_registry::Event::Global { name, interface, version } if interface == "wl_output" => shell::output_added(state, registry, name, version, qh),
            wc::protocol::wl_registry::Event::GlobalRemove { name } => shell::output_removed(state, name),
            _ => {}
        }
    }
}

wc::delegate_noop!(State: ignore wc::protocol::wl_compositor::WlCompositor);
wc::delegate_noop!(State: ignore wc::protocol::wl_subcompositor::WlSubcompositor);
wc::delegate_noop!(State: ignore wc::protocol::wl_subsurface::WlSubsurface);
wc::delegate_noop!(State: ignore wc::protocol::wl_region::WlRegion);
wc::delegate_noop!(State: ignore foreign_c::zxdg_exporter_v2::ZxdgExporterV2);

impl wc::Dispatch<foreign_c::zxdg_exported_v2::ZxdgExportedV2, (u64, u64)> for State {
    fn event(state: &mut Self, _: &foreign_c::zxdg_exported_v2::ZxdgExportedV2, event: foreign_c::zxdg_exported_v2::Event, &(generation, token): &(u64, u64), _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        if let foreign_c::zxdg_exported_v2::Event::Handle { handle } = event {
            state.up(Up::Exported { generation, token, handle: Some(handle) });
        }
    }
}

#[allow(dead_code)]
fn _assert_send() {
    fn s<T: Send>() {}
    s::<Cmd>();
    s::<Up>();
}
