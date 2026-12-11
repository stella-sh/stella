//! Surfaces, their buffers (`wl_shm`, `zwp_linux_dmabuf_v1`) and subsurfaces: each a real one on
//! the engine's connection. A surface's requests are held until its commit, checked as a whole,
//! and forwarded together (`commit`); what the compositor would refuse never reaches it.

use std::collections::VecDeque;
use std::os::fd::{AsFd, AsRawFd, OwnedFd};
use std::sync::Mutex;

use wayland_client as wc;
use wayland_client::Proxy as _;
use wayland_protocols::wp::linux_dmabuf::zv1::client as dc;
use wayland_protocols::wp::linux_dmabuf::zv1::server as ds;
use wayland_server as ws;
use wayland_server::Resource as _;
use ws::protocol::{wl_buffer, wl_callback, wl_compositor, wl_region, wl_shm, wl_shm_pool, wl_subcompositor, wl_subsurface, wl_surface};

use super::{State, lock};

pub const COMPOSITOR_MAX: u32 = 6;

/// A protocol enum value from one side's type to the other's.
pub(crate) fn conv<A: Into<u32>, B: TryFrom<u32>>(a: A) -> Option<B> { B::try_from(a.into()).ok() }

fn wenum<T: Into<u32>>(v: ws::WEnum<T>) -> u32 {
    match v {
        ws::WEnum::Value(v) => v.into(),
        ws::WEnum::Unknown(u) => u,
    }
}

// --- State ---------------------------------------------------------------------------------------

#[derive(Default, Clone, Copy, PartialEq, Debug)]
pub enum Role {
    #[default]
    None,
    Sub,
    Cursor,
    Xdg,
    DndIcon,
}

type Ops = Vec<(bool, [i32; 4])>;

/// A surface's requests since its last commit.
#[derive(Default)]
struct Pending {
    /// `Some(None)`: detach.
    buffer: Option<Option<(wl_buffer::WlBuffer, i32, i32)>>,
    /// `(buffer coordinates, rect)`.
    damage: Vec<(bool, [i32; 4])>,
    frames: Vec<wl_callback::WlCallback>,
    opaque: Option<Option<Ops>>,
    input: Option<Option<Ops>>,
    scale: Option<i32>,
    transform: Option<u32>,
    offset: Option<(i32, i32)>,
}

#[derive(Default)]
pub struct SurfState {
    pending: Pending,
    /// Commits waiting for a buffer still being imported, in order.
    deferred: VecDeque<Pending>,
    scale: i32,
    transform: u32,
    /// The attached buffer's size.
    size: Option<(i32, i32)>,
    pub role: Role,
    /// Its real subsurface, when the web host made it one of its own surface's.
    pub sub: Option<wc::protocol::wl_subsurface::WlSubsurface>,
    /// The surface it is a subsurface of.
    pub parent: Option<wl_surface::WlSurface>,
    /// The view it is.
    pub view: Option<u32>,
}

/// A web host surface.
pub struct Surf {
    pub real: wc::protocol::wl_surface::WlSurface,
    pub st: Mutex<SurfState>,
}

/// The real surface's link back.
#[derive(Default)]
pub struct SurfLink(pub Mutex<Option<wl_surface::WlSurface>>);

pub enum BufReal {
    Ready(wc::protocol::wl_buffer::WlBuffer),
    /// Its DMA-BUF is still being imported.
    Pending,
    Failed,
    /// Destroyed by the web host before its import finished.
    Gone,
}

/// A web host buffer.
pub struct Buf {
    pub w: i32,
    pub h: i32,
    pub real: Mutex<BufReal>,
}

/// The real buffer's link back.
#[derive(Default)]
pub struct BufLink(pub Mutex<Option<wl_buffer::WlBuffer>>);

pub struct Pool {
    real: Option<wc::protocol::wl_shm_pool::WlShmPool>,
    fd: Option<OwnedFd>,
    size: Mutex<i32>,
}

#[derive(Default)]
pub struct Params {
    planes: Mutex<([Option<(OwnedFd, u32, u32, u64)>; 4], bool)>,
}

/// What a real `params` answers for.
pub struct ParamsLink {
    child: Option<ds::zwp_linux_buffer_params_v1::ZwpLinuxBufferParamsV1>,
    immed: Option<wl_buffer::WlBuffer>,
    w: i32,
    h: i32,
}

/// The real compositor's buffer formats and DMA-BUF feedback, relayed as they are.
#[derive(Default)]
pub struct Formats {
    shm: Vec<u32>,
    /// `(fourcc, modifier)`, from the feedback's format table (v4) or `modifier` events (v3).
    table: Vec<(u32, u64)>,
    table_fd: Option<(OwnedFd, u32)>,
    main_device: Vec<u8>,
    tranches: Vec<(Vec<u8>, Vec<u8>, u32)>,
    building: Option<(Vec<u8>, Vec<u8>, u32)>,
    feedback_ready: bool,
    /// A `done` closed the last round: the next tranche starts the list anew.
    fresh: bool,
    feedbacks: Vec<ds::zwp_linux_dmabuf_feedback_v1::ZwpLinuxDmabufFeedbackV1>,
}

/// 32-bit RGB formats GTK and Cairo draw: `wl_shm` codes (ARGB8888 and XRGB8888 are 0 and 1,
/// the rest their DRM fourcc).
const SHM_OK: [u32; 6] = [0, 1, 0x34324241 /* AB24 */, 0x34324258 /* XB24 */, 0x30334241 /* AB30 */, 0x30335241 /* AR30 */];

impl Formats {
    pub fn start(&mut self, g: &super::Real, qh: &wc::QueueHandle<State>) {
        if let Some(d) = &g.dmabuf
            && d.version() >= 4
        {
            d.get_default_feedback(qh, ());
        }
    }
}

// --- Globals -------------------------------------------------------------------------------------

pub fn globals(state: &mut State) {
    let v = state.g.compositor.version().min(COMPOSITOR_MAX);
    state.dh.create_global::<State, wl_compositor::WlCompositor, ()>(v, ());
    state.dh.create_global::<State, wl_subcompositor::WlSubcompositor, ()>(1, ());
    state.dh.create_global::<State, wl_shm::WlShm, ()>(1, ());
    if let Some(d) = &state.g.dmabuf {
        // Version 4 needs the feedback (its device and format table); 3 lists formats itself.
        let v = if d.version() >= 4 && state.surface.feedback_ready { 4 } else { 3 };
        if v == 3 || !state.surface.table.is_empty() {
            state.dh.create_global::<State, ds::zwp_linux_dmabuf_v1::ZwpLinuxDmabufV1, ()>(v, ());
        }
    }
}

impl ws::GlobalDispatch<wl_compositor::WlCompositor, ()> for State {
    fn bind(_: &mut Self, _: &ws::DisplayHandle, _: &ws::Client, r: ws::New<wl_compositor::WlCompositor>, _: &(), init: &mut ws::DataInit<'_, Self>) {
        init.init(r, ());
    }
}

impl ws::Dispatch<wl_compositor::WlCompositor, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, _: &wl_compositor::WlCompositor, req: wl_compositor::Request, _: &(), _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        match req {
            wl_compositor::Request::CreateSurface { id } => {
                let real = state.g.compositor.create_surface(&state.qh, SurfLink::default());
                let ptr = real.id().as_ptr() as usize;
                let s = init.init(id, Surf { real: real.clone(), st: Mutex::new(SurfState { scale: 1, ..Default::default() }) });
                if let Some(link) = real.data::<SurfLink>() {
                    *lock(&link.0) = Some(s.clone());
                }
                lock(&state.shared.surfaces).insert(ptr);
                state.by_ptr.insert(ptr, s);
            }
            wl_compositor::Request::CreateRegion { id } => {
                init.init(id, Mutex::new(Ops::new()));
            }
            _ => {}
        }
    }
}

impl ws::Dispatch<wl_region::WlRegion, Mutex<Ops>> for State {
    fn request(_: &mut Self, _: &ws::Client, _: &wl_region::WlRegion, req: wl_region::Request, ops: &Mutex<Ops>, _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {
        match req {
            wl_region::Request::Add { x, y, width, height } => lock(ops).push((true, [x, y, width, height])),
            wl_region::Request::Subtract { x, y, width, height } => lock(ops).push((false, [x, y, width, height])),
            _ => {}
        }
    }
}

fn ops_of(region: Option<wl_region::WlRegion>) -> Option<Ops> { region.and_then(|r| r.data::<Mutex<Ops>>().map(|o| lock(o).clone())) }

impl ws::Dispatch<wl_surface::WlSurface, Surf> for State {
    fn request(state: &mut Self, _: &ws::Client, s: &wl_surface::WlSurface, req: wl_surface::Request, data: &Surf, _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        use wl_surface::Request as R;
        match req {
            R::Attach { buffer, x, y } => {
                if s.version() >= 5 && (x != 0 || y != 0) {
                    s.post_error(wl_surface::Error::InvalidOffset, "attach with an offset (use offset)");
                    return;
                }
                lock(&data.st).pending.buffer = Some(buffer.map(|b| (b, x, y)));
            }
            R::Damage { x, y, width, height } => lock(&data.st).pending.damage.push((false, [x, y, width, height])),
            R::DamageBuffer { x, y, width, height } => lock(&data.st).pending.damage.push((true, [x, y, width, height])),
            R::Frame { callback } => {
                let cb = init.init(callback, ());
                lock(&data.st).pending.frames.push(cb);
            }
            R::SetOpaqueRegion { region } => lock(&data.st).pending.opaque = Some(ops_of(region)),
            R::SetInputRegion { region } => lock(&data.st).pending.input = Some(ops_of(region)),
            R::SetBufferTransform { transform } => {
                let t = wenum(transform);
                if t > 7 {
                    s.post_error(wl_surface::Error::InvalidTransform, format!("transform {t}"));
                    return;
                }
                lock(&data.st).pending.transform = Some(t);
            }
            R::SetBufferScale { scale } => {
                if scale < 1 {
                    s.post_error(wl_surface::Error::InvalidScale, format!("scale {scale}"));
                    return;
                }
                lock(&data.st).pending.scale = Some(scale);
            }
            R::Offset { x, y } => lock(&data.st).pending.offset = Some((x, y)),
            R::Commit => commit(state, s, data),
            _ => {}
        }
    }

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, s: &wl_surface::WlSurface, data: &Surf) {
        let ptr = data.real.id().as_ptr() as usize;
        lock(&state.shared.surfaces).remove(&ptr);
        state.by_ptr.remove(&ptr);
        state.deferred.retain(|d| d != s);
        state.input.surface_gone(s);
        let mut st = lock(&data.st);
        let mut views = lock(&state.shared.views);
        // Role objects first: the compositor may refuse a surface destroyed before its role's.
        if let Some(n) = st.view.take()
            && let Some(slot) = views.get_mut(&n)
        {
            if let Some(sub) = slot.sub.take() {
                sub.destroy();
            }
            slot.real = None;
            slot.child = None;
        }
        if let Some(sub) = st.sub.take() {
            sub.destroy();
        }
        st.deferred.clear();
        // A drag's origin or icon: the main thread may be sending its request with it right now.
        let _w = super::wire();
        data.real.destroy();
    }
}

impl ws::Dispatch<wl_callback::WlCallback, ()> for State {
    fn request(_: &mut Self, _: &ws::Client, _: &wl_callback::WlCallback, _: wl_callback::Request, _: &(), _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {}
}

/// A commit: applied now, or after the commits before it wait no longer.
fn commit(state: &mut State, s: &wl_surface::WlSurface, data: &Surf) {
    let mut st = lock(&data.st);
    let p = std::mem::take(&mut st.pending);
    let waits = matches!(&p.buffer, Some(Some((b, ..))) if b.data::<Buf>().is_some_and(|d| matches!(*lock(&d.real), BufReal::Pending)));
    if waits || !st.deferred.is_empty() {
        st.deferred.push_back(p);
        if !state.deferred.contains(s) {
            state.deferred.push(s.clone());
        }
        return;
    }
    drop(st);
    apply(state, s, data, p);
}

/// Applies the deferred commits whose buffers are ready now.
pub fn flush_deferred(state: &mut State) {
    let surfaces = std::mem::take(&mut state.deferred);
    for s in surfaces {
        let Some(data) = s.data::<Surf>() else { continue };
        loop {
            let mut st = lock(&data.st);
            let ready = match st.deferred.front() {
                None => break,
                Some(p) => !matches!(&p.buffer, Some(Some((b, ..))) if b.data::<Buf>().is_some_and(|d| matches!(*lock(&d.real), BufReal::Pending))),
            };
            if !ready {
                drop(st);
                state.deferred.push(s.clone());
                break;
            }
            let p = st.deferred.pop_front();
            drop(st);
            if let Some(p) = p {
                apply(state, &s, data, p);
            }
        }
    }
}

fn apply(state: &mut State, s: &wl_surface::WlSurface, data: &Surf, p: Pending) {
    let mut st = lock(&data.st);
    let scale = p.scale.unwrap_or(st.scale);
    let transform = p.transform.unwrap_or(st.transform);
    // What gets attached, and its size.
    let mut attach: Option<Option<(wc::protocol::wl_buffer::WlBuffer, i32, i32)>> = None;
    let mut size = st.size;
    if let Some(b) = &p.buffer {
        match b {
            None => {
                attach = Some(None);
                size = None;
            }
            Some((buf, x, y)) => {
                let Some(d) = buf.data::<Buf>() else {
                    s.post_error(wl_surface::Error::InvalidSize, "not a buffer of this display");
                    return;
                };
                match &*lock(&d.real) {
                    BufReal::Ready(real) => attach = Some(Some((real.clone(), *x, *y))),
                    _ => {
                        // Its import failed: the web host's surface can't show it.
                        s.post_error(wl_surface::Error::InvalidSize, "a buffer that failed to import");
                        return;
                    }
                }
                size = Some((d.w, d.h));
            }
        }
    }
    if let Some((w, h)) = size {
        let (w, h) = if transform % 2 == 1 { (h, w) } else { (w, h) };
        if w % scale != 0 || h % scale != 0 {
            s.post_error(wl_surface::Error::InvalidSize, format!("a {w}x{h} buffer at scale {scale}"));
            return;
        }
    }
    st.scale = scale;
    st.transform = transform;
    st.size = size;
    let is_view = st.view.is_some();
    drop(st);
    let real = &data.real;
    let rv = real.version();
    let _views = lock(&state.shared.views);
    if let Some(a) = attach {
        match a {
            None => real.attach(None, 0, 0),
            Some((b, x, y)) if rv >= 5 => {
                real.attach(Some(&b), 0, 0);
                if x != 0 || y != 0 {
                    real.offset(x, y);
                }
            }
            Some((b, x, y)) => real.attach(Some(&b), x, y),
        }
    }
    if let Some((x, y)) = p.offset
        && rv >= 5
    {
        real.offset(x, y);
    }
    if p.scale.is_some() {
        real.set_buffer_scale(scale);
    }
    if p.transform.is_some()
        && let Some(t) = conv::<u32, wc::protocol::wl_output::Transform>(transform)
    {
        real.set_buffer_transform(t);
    }
    for (buffer, r) in &p.damage {
        if *buffer && rv >= 4 {
            real.damage_buffer(r[0], r[1], r[2], r[3]);
        } else if *buffer {
            real.damage(0, 0, i32::MAX, i32::MAX);
        } else {
            real.damage(r[0], r[1], r[2], r[3]);
        }
    }
    let region = |ops: &Option<Ops>| {
        ops.as_ref().map(|ops| {
            let r = state.g.compositor.create_region(&state.qh, ());
            for (add, q) in ops {
                if *add { r.add(q[0], q[1], q[2], q[3]) } else { r.subtract(q[0], q[1], q[2], q[3]) }
            }
            r
        })
    };
    if let Some(ops) = &p.opaque {
        let r = region(ops);
        real.set_opaque_region(r.as_ref());
        if let Some(r) = r {
            r.destroy();
        }
    }
    // A view's input region is the engine's (`Nest::set_input`).
    if let Some(ops) = &p.input
        && !is_view
    {
        let r = region(ops);
        real.set_input_region(r.as_ref());
        if let Some(r) = r {
            r.destroy();
        }
    }
    for cb in p.frames {
        real.frame(&state.qh, cb);
    }
    real.commit();
}

// --- Real surface events -------------------------------------------------------------------------

impl wc::Dispatch<wc::protocol::wl_surface::WlSurface, SurfLink> for State {
    fn event(state: &mut Self, _: &wc::protocol::wl_surface::WlSurface, event: wc::protocol::wl_surface::Event, link: &SurfLink, _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        let Some(s) = lock(&link.0).clone() else { return };
        use wc::protocol::wl_surface::Event as E;
        match event {
            E::Enter { output } => {
                for o in super::shell::children_of(state, &output, &s) {
                    s.enter(&o);
                }
            }
            E::Leave { output } => {
                for o in super::shell::children_of(state, &output, &s) {
                    s.leave(&o);
                }
            }
            E::PreferredBufferScale { factor } if s.version() >= 6 => s.preferred_buffer_scale(factor),
            E::PreferredBufferTransform { transform } if s.version() >= 6 => {
                if let Some(t) = wc_enum(transform).and_then(conv::<u32, ws::protocol::wl_output::Transform>) {
                    s.preferred_buffer_transform(t);
                }
            }
            _ => {}
        }
    }
}

pub(crate) fn wc_enum<T: Into<u32>>(v: wc::WEnum<T>) -> Option<u32> {
    match v {
        wc::WEnum::Value(v) => Some(v.into()),
        wc::WEnum::Unknown(_) => None,
    }
}

impl wc::Dispatch<wc::protocol::wl_callback::WlCallback, wl_callback::WlCallback> for State {
    fn event(_: &mut Self, _: &wc::protocol::wl_callback::WlCallback, event: wc::protocol::wl_callback::Event, cb: &wl_callback::WlCallback, _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        if let wc::protocol::wl_callback::Event::Done { callback_data } = event {
            cb.done(callback_data);
        }
    }
}

// --- Subsurfaces ---------------------------------------------------------------------------------

impl ws::GlobalDispatch<wl_subcompositor::WlSubcompositor, ()> for State {
    fn bind(_: &mut Self, _: &ws::DisplayHandle, _: &ws::Client, r: ws::New<wl_subcompositor::WlSubcompositor>, _: &(), init: &mut ws::DataInit<'_, Self>) {
        init.init(r, ());
    }
}

impl ws::Dispatch<wl_subcompositor::WlSubcompositor, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, sc: &wl_subcompositor::WlSubcompositor, req: wl_subcompositor::Request, _: &(), _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        let wl_subcompositor::Request::GetSubsurface { id, surface, parent } = req else { return };
        let link = init.init(id, surface.clone());
        let (Some(sd), Some(pd)) = (surface.data::<Surf>(), parent.data::<Surf>()) else { return };
        {
            let st = lock(&sd.st);
            if !matches!(st.role, Role::None | Role::Sub) || st.sub.is_some() || st.view.is_some() {
                sc.post_error(wl_subcompositor::Error::BadSurface, "the surface already has a role");
                return;
            }
        }
        // The parent mustn't be the surface or sit under it.
        let mut at = Some(parent.clone());
        for _ in 0..64 {
            let Some(p) = at else { break };
            if p == surface {
                sc.post_error(wl_subcompositor::Error::BadParent, "a surface can't sit under itself");
                return;
            }
            at = p.data::<Surf>().and_then(|d| lock(&d.st).parent.clone());
        }
        let _views = lock(&state.shared.views);
        let sub = state.g.subcompositor.get_subsurface(&sd.real, &pd.real, &state.qh, ());
        let mut st = lock(&sd.st);
        st.role = Role::Sub;
        st.sub = Some(sub);
        st.parent = Some(parent);
        let _ = link;
    }
}

impl ws::Dispatch<wl_subsurface::WlSubsurface, wl_surface::WlSurface> for State {
    fn request(state: &mut Self, _: &ws::Client, ss: &wl_subsurface::WlSubsurface, req: wl_subsurface::Request, surface: &wl_surface::WlSurface, _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {
        let Some(d) = surface.data::<Surf>() else { return };
        let st = lock(&d.st);
        let Some(sub) = st.sub.clone() else { return };
        let parent = st.parent.clone();
        drop(st);
        let _views = lock(&state.shared.views);
        use wl_subsurface::Request as R;
        match req {
            R::SetPosition { x, y } => sub.set_position(x, y),
            R::PlaceAbove { sibling } => {
                if let Some(real) = sibling_of(ss, &sibling, parent.as_ref()) {
                    sub.place_above(&real);
                }
            }
            R::PlaceBelow { sibling } => {
                if let Some(real) = sibling_of(ss, &sibling, parent.as_ref()) {
                    sub.place_below(&real);
                }
            }
            R::SetSync => sub.set_sync(),
            R::SetDesync => sub.set_desync(),
            _ => {}
        }
    }

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, _: &wl_subsurface::WlSubsurface, surface: &wl_surface::WlSurface) {
        let Some(d) = surface.data::<Surf>() else { return };
        let _views = lock(&state.shared.views);
        let mut st = lock(&d.st);
        if let Some(sub) = st.sub.take() {
            sub.destroy();
        }
        st.parent = None;
    }
}

/// A subsurface's sibling (or parent) to restack against, as its real surface; a protocol error
/// to the web host otherwise.
fn sibling_of(ss: &wl_subsurface::WlSubsurface, sibling: &wl_surface::WlSurface, parent: Option<&wl_surface::WlSurface>) -> Option<wc::protocol::wl_surface::WlSurface> {
    let sd = sibling.data::<Surf>()?;
    let ok = Some(sibling) == parent || (parent.is_some() && lock(&sd.st).parent.as_ref() == parent);
    if !ok {
        ss.post_error(wl_subsurface::Error::BadSurface, "not a sibling or the parent");
        return None;
    }
    Some(sd.real.clone())
}

// --- wl_shm --------------------------------------------------------------------------------------

impl ws::GlobalDispatch<wl_shm::WlShm, ()> for State {
    fn bind(state: &mut Self, _: &ws::DisplayHandle, _: &ws::Client, r: ws::New<wl_shm::WlShm>, _: &(), init: &mut ws::DataInit<'_, Self>) {
        let shm = init.init(r, ());
        for f in state.surface.shm.iter().filter(|f| SHM_OK.contains(f)) {
            if let Ok(f) = wl_shm::Format::try_from(*f) {
                shm.format(f);
            }
        }
    }
}

fn file_size(fd: &OwnedFd) -> i64 {
    // SAFETY: fstat on a descriptor we own, into a zeroed struct.
    unsafe {
        let mut st: libc::stat = std::mem::zeroed();
        if libc::fstat(fd.as_raw_fd(), &mut st) != 0 {
            return -1;
        }
        st.st_size
    }
}

impl ws::Dispatch<wl_shm::WlShm, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, shm: &wl_shm::WlShm, req: wl_shm::Request, _: &(), _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        let wl_shm::Request::CreatePool { id, fd, size } = req else { return };
        if size <= 0 || file_size(&fd) < i64::from(size) {
            init.init(id, Pool { real: None, fd: None, size: Mutex::new(0) });
            shm.post_error(wl_shm::Error::InvalidFd, format!("a pool of {size} bytes on a smaller file"));
            return;
        }
        let real = state.g.shm.create_pool(fd.as_fd(), size, &state.qh, ());
        init.init(id, Pool { real: Some(real), fd: Some(fd), size: Mutex::new(size) });
    }
}

impl ws::Dispatch<wl_shm_pool::WlShmPool, Pool> for State {
    fn request(state: &mut Self, _: &ws::Client, pool: &wl_shm_pool::WlShmPool, req: wl_shm_pool::Request, data: &Pool, _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        let Some(real) = &data.real else { return };
        match req {
            wl_shm_pool::Request::CreateBuffer { id, offset, width, height, stride, format } => {
                let f = wenum(format);
                let size = *lock(&data.size);
                let fits = offset >= 0 && width > 0 && height > 0 && i64::from(stride) >= i64::from(width) * 4 && i64::from(offset) + i64::from(stride) * i64::from(height) <= i64::from(size);
                let known = SHM_OK.contains(&f) && state.surface.shm.contains(&f);
                let cf = conv::<u32, wc::protocol::wl_shm::Format>(f);
                match (known, fits, cf) {
                    (true, true, Some(cf)) => {
                        let rb = real.create_buffer(offset, width, height, stride, cf, &state.qh, BufLink::default());
                        let b = init.init(id, Buf { w: width, h: height, real: Mutex::new(BufReal::Ready(rb.clone())) });
                        if let Some(l) = rb.data::<BufLink>() {
                            *lock(&l.0) = Some(b);
                        }
                    }
                    (false, ..) | (_, _, None) => {
                        init.init(id, Buf { w: 0, h: 0, real: Mutex::new(BufReal::Failed) });
                        pool.post_error(wl_shm::Error::InvalidFormat, format!("format {f:#x}"));
                    }
                    _ => {
                        init.init(id, Buf { w: 0, h: 0, real: Mutex::new(BufReal::Failed) });
                        pool.post_error(wl_shm::Error::InvalidStride, format!("{width}x{height} stride {stride} at {offset} in {size}"));
                    }
                }
            }
            wl_shm_pool::Request::Resize { size } => {
                let mut cur = lock(&data.size);
                let file = data.fd.as_ref().map(file_size).unwrap_or(-1);
                if size < *cur || file < i64::from(size) {
                    pool.post_error(wl_shm::Error::InvalidFd, format!("resize to {size} (from {}, file {file})", *cur));
                    return;
                }
                *cur = size;
                real.resize(size);
            }
            _ => {}
        }
    }

    fn destroyed(_: &mut Self, _: ws::backend::ClientId, _: &wl_shm_pool::WlShmPool, data: &Pool) {
        if let Some(r) = &data.real {
            r.destroy();
        }
    }
}

impl wc::Dispatch<wc::protocol::wl_shm::WlShm, ()> for State {
    fn event(state: &mut Self, _: &wc::protocol::wl_shm::WlShm, event: wc::protocol::wl_shm::Event, _: &(), _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        if let wc::protocol::wl_shm::Event::Format { format } = event
            && let Some(f) = wc_enum(format)
        {
            state.surface.shm.push(f);
        }
    }
}

wc::delegate_noop!(State: ignore wc::protocol::wl_shm_pool::WlShmPool);

// --- Buffers -------------------------------------------------------------------------------------

impl ws::Dispatch<wl_buffer::WlBuffer, Buf> for State {
    fn request(_: &mut Self, _: &ws::Client, _: &wl_buffer::WlBuffer, _: wl_buffer::Request, _: &Buf, _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {}

    fn destroyed(_: &mut Self, _: ws::backend::ClientId, _: &wl_buffer::WlBuffer, data: &Buf) {
        let mut r = lock(&data.real);
        match std::mem::replace(&mut *r, BufReal::Gone) {
            BufReal::Ready(b) => b.destroy(),
            BufReal::Pending => {}
            _ => {}
        }
    }
}

impl wc::Dispatch<wc::protocol::wl_buffer::WlBuffer, BufLink> for State {
    fn event(_: &mut Self, _: &wc::protocol::wl_buffer::WlBuffer, event: wc::protocol::wl_buffer::Event, link: &BufLink, _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        if let wc::protocol::wl_buffer::Event::Release = event
            && let Some(b) = lock(&link.0).as_ref()
        {
            b.release();
        }
    }
}

// --- DMA-BUF -------------------------------------------------------------------------------------

impl ws::GlobalDispatch<ds::zwp_linux_dmabuf_v1::ZwpLinuxDmabufV1, ()> for State {
    fn bind(state: &mut Self, _: &ws::DisplayHandle, _: &ws::Client, r: ws::New<ds::zwp_linux_dmabuf_v1::ZwpLinuxDmabufV1>, _: &(), init: &mut ws::DataInit<'_, Self>) {
        let d = init.init(r, ());
        if d.version() < 4 {
            let mut seen = std::collections::HashSet::new();
            for (f, m) in &state.surface.table {
                if d.version() >= 3 {
                    d.modifier(*f, (*m >> 32) as u32, *m as u32);
                } else if seen.insert(*f) {
                    d.format(*f);
                }
            }
        }
    }
}

impl ws::Dispatch<ds::zwp_linux_dmabuf_v1::ZwpLinuxDmabufV1, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, _: &ds::zwp_linux_dmabuf_v1::ZwpLinuxDmabufV1, req: ds::zwp_linux_dmabuf_v1::Request, _: &(), _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        use ds::zwp_linux_dmabuf_v1::Request as R;
        match req {
            R::CreateParams { params_id } => {
                init.init(params_id, Params::default());
            }
            R::GetDefaultFeedback { id } | R::GetSurfaceFeedback { id, .. } => {
                let fb = init.init(id, ());
                send_feedback(&state.surface, &fb);
                state.surface.feedbacks.push(fb);
            }
            _ => {}
        }
    }
}

fn send_feedback(f: &Formats, fb: &ds::zwp_linux_dmabuf_feedback_v1::ZwpLinuxDmabufFeedbackV1) {
    let Some((fd, size)) = &f.table_fd else { return };
    fb.format_table(fd.as_fd(), *size);
    fb.main_device(f.main_device.clone());
    for (device, formats, flags) in &f.tranches {
        fb.tranche_target_device(device.clone());
        fb.tranche_formats(formats.clone());
        fb.tranche_flags(ds::zwp_linux_dmabuf_feedback_v1::TrancheFlags::from_bits_truncate(*flags));
        fb.tranche_done();
    }
    fb.done();
}

impl ws::Dispatch<ds::zwp_linux_dmabuf_feedback_v1::ZwpLinuxDmabufFeedbackV1, ()> for State {
    fn request(_: &mut Self, _: &ws::Client, _: &ds::zwp_linux_dmabuf_feedback_v1::ZwpLinuxDmabufFeedbackV1, _: ds::zwp_linux_dmabuf_feedback_v1::Request, _: &(), _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {}

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, fb: &ds::zwp_linux_dmabuf_feedback_v1::ZwpLinuxDmabufFeedbackV1, _: &()) {
        state.surface.feedbacks.retain(|f| f != fb);
    }
}

fn plane_fits(fd: &OwnedFd, offset: u32, stride: u32, height: u32, first: bool) -> bool {
    if u64::from(offset) + u64::from(stride) > u64::from(u32::MAX) || u64::from(offset) + u64::from(stride) * u64::from(height) > u64::from(u32::MAX) {
        return false;
    }
    // SAFETY: lseek on a descriptor we own; it doesn't change what others see of the file's
    // contents. A DMA-BUF reports its size this way; anything else may not (-1: unknown).
    let size = unsafe { libc::lseek(fd.as_raw_fd(), 0, libc::SEEK_END) };
    // SAFETY: as above, back to the start.
    unsafe { libc::lseek(fd.as_raw_fd(), 0, libc::SEEK_SET) };
    if size <= 0 {
        return true;
    }
    let size = size as u64;
    if u64::from(offset) >= size || u64::from(offset) + u64::from(stride) > size {
        return false;
    }
    !first || u64::from(offset) + u64::from(stride) * u64::from(height) <= size
}

impl ws::Dispatch<ds::zwp_linux_buffer_params_v1::ZwpLinuxBufferParamsV1, Params> for State {
    fn request(state: &mut Self, client: &ws::Client, p: &ds::zwp_linux_buffer_params_v1::ZwpLinuxBufferParamsV1, req: ds::zwp_linux_buffer_params_v1::Request, data: &Params, _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        use ds::zwp_linux_buffer_params_v1::{Error as E, Request as R};
        let (immed_id, w, h, format, flags) = match req {
            R::Add { fd, plane_idx, offset, stride, modifier_hi, modifier_lo } => {
                let mut planes = lock(&data.planes);
                if planes.1 {
                    p.post_error(E::AlreadyUsed, "params already used");
                } else if plane_idx >= 4 {
                    p.post_error(E::PlaneIdx, format!("plane {plane_idx}"));
                } else if planes.0[plane_idx as usize].is_some() {
                    p.post_error(E::PlaneSet, format!("plane {plane_idx} set twice"));
                } else {
                    planes.0[plane_idx as usize] = Some((fd, offset, stride, (u64::from(modifier_hi) << 32) | u64::from(modifier_lo)));
                }
                return;
            }
            R::Create { width, height, format, flags } => (None, width, height, format, flags),
            R::CreateImmed { buffer_id, width, height, format, flags } => (Some(buffer_id), width, height, format, flags),
            _ => return,
        };
        let immed = immed_id.map(|id| init.init(id, Buf { w, h, real: Mutex::new(BufReal::Pending) }));
        let fail = |code: E, msg: String| {
            if let Some(b) = &immed {
                *lock(&b.data::<Buf>().expect("buf").real) = BufReal::Failed;
            }
            p.post_error(code, msg);
        };
        let mut planes = lock(&data.planes);
        if planes.1 {
            return fail(E::AlreadyUsed, "params already used".into());
        }
        planes.1 = true;
        let n = planes.0.iter().take_while(|x| x.is_some()).count();
        if n == 0 || planes.0[n..].iter().any(Option::is_some) {
            return fail(E::Incomplete, "missing planes".into());
        }
        if w <= 0 || h <= 0 {
            return fail(E::InvalidDimensions, format!("{w}x{h}"));
        }
        let modifier = planes.0[0].as_ref().map(|x| x.3).unwrap_or(0);
        if planes.0[..n].iter().flatten().any(|x| x.3 != modifier) || (!state.surface.table.is_empty() && !state.surface.table.contains(&(format, modifier))) {
            return fail(E::InvalidFormat, format!("format {format:#x} modifier {modifier:#x}"));
        }
        for (i, plane) in planes.0[..n].iter().flatten().enumerate() {
            if !plane_fits(&plane.0, plane.1, plane.2, h as u32, i == 0) {
                return fail(E::OutOfBounds, format!("plane {i} out of its buffer"));
            }
        }
        let Some(dmabuf) = &state.g.dmabuf else { return fail(E::InvalidFormat, "no DMA-BUF".into()) };
        // The real import is always the one that can fail without a protocol error: its answer
        // (`created` or `failed`) comes back on the proxy's queue.
        let link = ParamsLink { child: if immed.is_none() { Some(p.clone()) } else { None }, immed: immed.clone(), w, h };
        let real = dmabuf.create_params(&state.qh, link);
        for (i, plane) in planes.0[..n].iter().flatten().enumerate() {
            real.add(plane.0.as_fd(), i as u32, plane.1, plane.2, (plane.3 >> 32) as u32, plane.3 as u32);
        }
        let bits = match flags {
            ws::WEnum::Value(f) => f.bits(),
            ws::WEnum::Unknown(u) => u,
        };
        real.create(w, h, format, dc::zwp_linux_buffer_params_v1::Flags::from_bits_truncate(bits));
        let _ = client;
    }
}

impl wc::Dispatch<dc::zwp_linux_buffer_params_v1::ZwpLinuxBufferParamsV1, ParamsLink> for State {
    fn event(state: &mut Self, real: &dc::zwp_linux_buffer_params_v1::ZwpLinuxBufferParamsV1, event: dc::zwp_linux_buffer_params_v1::Event, link: &ParamsLink, _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        use dc::zwp_linux_buffer_params_v1::Event as E;
        match event {
            E::Created { buffer } => {
                if let Some(b) = &link.immed {
                    let Some(d) = b.data::<Buf>() else { return };
                    let mut r = lock(&d.real);
                    if matches!(*r, BufReal::Gone) {
                        buffer.destroy();
                    } else {
                        *r = BufReal::Ready(buffer.clone());
                        if let Some(l) = buffer.data::<BufLink>() {
                            *lock(&l.0) = Some(b.clone());
                        }
                    }
                    drop(r);
                    flush_deferred(state);
                } else if let Some(p) = &link.child {
                    match p.client().map(|c| c.create_resource::<wl_buffer::WlBuffer, Buf, State>(&state.dh, 1, Buf { w: link.w, h: link.h, real: Mutex::new(BufReal::Ready(buffer.clone())) })) {
                        Some(Ok(b)) => {
                            if let Some(l) = buffer.data::<BufLink>() {
                                *lock(&l.0) = Some(b.clone());
                            }
                            p.created(&b);
                        }
                        _ => buffer.destroy(),
                    }
                } else {
                    buffer.destroy();
                }
            }
            E::Failed => {
                if let Some(b) = &link.immed {
                    if let Some(d) = b.data::<Buf>() {
                        *lock(&d.real) = BufReal::Failed;
                    }
                    // `create_immed`'s buffer can't fail quietly: the web host's connection ends.
                    if let Some(c) = b.client() {
                        c.kill(&state.dh, ws::backend::protocol::ProtocolError { code: 7, object_id: b.id().protocol_id(), object_interface: "wl_buffer".into(), message: "its DMA-BUF import failed".into() });
                    }
                    flush_deferred(state);
                } else if let Some(p) = &link.child {
                    p.failed();
                }
            }
            _ => {}
        }
        real.destroy();
    }

    wc::event_created_child!(State, dc::zwp_linux_buffer_params_v1::ZwpLinuxBufferParamsV1, [
        dc::zwp_linux_buffer_params_v1::EVT_CREATED_OPCODE => (wc::protocol::wl_buffer::WlBuffer, BufLink::default()),
    ]);
}

impl wc::Dispatch<dc::zwp_linux_dmabuf_v1::ZwpLinuxDmabufV1, ()> for State {
    fn event(state: &mut Self, _: &dc::zwp_linux_dmabuf_v1::ZwpLinuxDmabufV1, event: dc::zwp_linux_dmabuf_v1::Event, _: &(), _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        if let dc::zwp_linux_dmabuf_v1::Event::Modifier { format, modifier_hi, modifier_lo } = event {
            state.surface.table.push((format, (u64::from(modifier_hi) << 32) | u64::from(modifier_lo)));
        }
    }
}

impl wc::Dispatch<dc::zwp_linux_dmabuf_feedback_v1::ZwpLinuxDmabufFeedbackV1, ()> for State {
    fn event(state: &mut Self, _: &dc::zwp_linux_dmabuf_feedback_v1::ZwpLinuxDmabufFeedbackV1, event: dc::zwp_linux_dmabuf_feedback_v1::Event, _: &(), _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        use dc::zwp_linux_dmabuf_feedback_v1::Event as E;
        let f = &mut state.surface;
        if f.fresh && matches!(event, E::TrancheTargetDevice { .. } | E::TrancheFormats { .. } | E::TrancheFlags { .. } | E::TrancheDone) {
            f.fresh = false;
            f.tranches.clear();
        }
        match event {
            E::FormatTable { fd, size } => {
                f.table = read_table(&fd, size);
                f.table_fd = Some((fd, size));
                f.tranches.clear();
            }
            E::MainDevice { device } => f.main_device = device,
            E::TrancheTargetDevice { device } => f.building.get_or_insert_with(Default::default).0 = device,
            E::TrancheFormats { indices } => f.building.get_or_insert_with(Default::default).1.extend(indices),
            E::TrancheFlags { flags } => {
                f.building.get_or_insert_with(Default::default).2 = match flags {
                    wc::WEnum::Value(v) => v.bits(),
                    wc::WEnum::Unknown(u) => u,
                }
            }
            E::TrancheDone => {
                if let Some(t) = f.building.take() {
                    f.tranches.push(t);
                }
            }
            E::Done => {
                let first = !f.feedback_ready;
                f.feedback_ready = true;
                f.fresh = true;
                if !first {
                    for fb in &f.feedbacks {
                        send_feedback(f, fb);
                    }
                }
            }
            _ => {}
        }
    }
}

/// The format table: 16-byte entries of a `u32` fourcc, padding and a `u64` modifier.
fn read_table(fd: &OwnedFd, size: u32) -> Vec<(u32, u64)> {
    let mut buf = vec![0u8; size as usize];
    // SAFETY: pread into a buffer of `size` bytes.
    let got = unsafe { libc::pread(fd.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len(), 0) };
    if got != size as isize {
        return Vec::new();
    }
    buf.chunks_exact(16).map(|c| (u32::from_ne_bytes([c[0], c[1], c[2], c[3]]), u64::from_ne_bytes([c[8], c[9], c[10], c[11], c[12], c[13], c[14], c[15]]))).collect()
}

