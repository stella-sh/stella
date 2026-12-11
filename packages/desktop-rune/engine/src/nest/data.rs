//! The web host's clipboard, drags and primary selection. Hyprland and KWin send a client's
//! selection and drags to its first data device alone, Rune's, so the web host's devices hear
//! them from Rune's taps (`rune::wayland_data`, forwarded as `TapEv` and `PrimaryEv`), and what
//! it asks of Rune's offers and devices is made on the main thread (`DataUp`). Its own sources
//! are real ones of the engine's, whose requests for data reach the web host's.

use std::collections::HashMap;
use std::os::fd::{AsFd, OwnedFd};
use std::sync::Mutex;

use wayland_client as wc;
use wayland_client::Proxy as _;
use wayland_protocols::wp::primary_selection::zv1::client as pc;
use wayland_protocols::wp::primary_selection::zv1::server as ps;
use wayland_server as ws;
use wayland_server::Resource as _;
use ws::protocol::{wl_data_device, wl_data_device_manager, wl_data_offer, wl_data_source};

use super::surface::{Role, Surf, conv};
use super::{State, Up, lock};

/// What Rune's data device told its tap (raw proxies as addresses).
#[derive(Debug)]
pub enum TapEv {
    DataOffer(usize),
    Mime(usize, String),
    SourceActions(usize, u32),
    Action(usize, u32),
    Enter { serial: u32, surface: usize, x: f64, y: f64, offer: usize },
    Motion { time: u32, x: f64, y: f64 },
    Leave,
    Drop,
    Selection(usize),
}

#[derive(Debug)]
pub enum PrimaryEv {
    DataOffer(usize),
    Mime(usize, String),
    Selection(usize),
}

/// For the main thread, on Rune's objects.
pub enum DataUp {
    Accept { offer: usize, serial: u32, mime: Option<String> },
    Receive { offer: usize, mime: String, fd: OwnedFd },
    Finish(usize),
    Actions { offer: usize, actions: u32, preferred: u32 },
    /// The offer is Rune's again (`release_tapped_offer`).
    Release(usize),
    SetSelection { source: Option<wc::protocol::wl_data_source::WlDataSource>, serial: u32 },
    StartDrag { source: wc::protocol::wl_data_source::WlDataSource, origin: wc::protocol::wl_surface::WlSurface, icon: Option<wc::protocol::wl_surface::WlSurface>, serial: u32 },
    PrimaryReceive { offer: usize, mime: String, fd: OwnedFd },
    SetPrimary { source: Option<pc::zwp_primary_selection_source_v1::ZwpPrimarySelectionSourceV1>, serial: u32 },
}

#[derive(Default)]
pub struct Data {
    devices: Vec<wl_data_device::WlDataDevice>,
    offers: HashMap<usize, wl_data_offer::WlDataOffer>,
    /// The drag over a web host surface: Rune's offer for it (0: none).
    dnd: Option<usize>,
    pdevices: Vec<ps::zwp_primary_selection_device_v1::ZwpPrimarySelectionDeviceV1>,
    poffers: HashMap<usize, ps::zwp_primary_selection_offer_v1::ZwpPrimarySelectionOfferV1>,
}

impl Data {
    pub fn reset(&mut self) {
        self.devices.clear();
        self.offers.clear();
        self.dnd = None;
        self.pdevices.clear();
        self.poffers.clear();
    }
}

pub fn globals(state: &mut State) {
    if state.g.ddm.is_some() {
        state.dh.create_global::<State, wl_data_device_manager::WlDataDeviceManager, ()>(3, ());
    }
    if state.g.primary.is_some() {
        state.dh.create_global::<State, ps::zwp_primary_selection_device_manager_v1::ZwpPrimarySelectionDeviceManagerV1, ()>(1, ());
    }
}

fn up(state: &State, u: DataUp) { state.up(Up::Data(u)) }

// --- Rune's taps ---------------------------------------------------------------------------------

/// An offer of the web host's for Rune's offer `ptr`.
pub struct OfferData {
    ptr: usize,
    st: Mutex<OfferState>,
}

#[derive(Default)]
struct OfferState {
    dnd: bool,
    dropped: bool,
    accepted: bool,
    action: u32,
}

pub fn tap(state: &mut State, ev: TapEv) {
    match ev {
        TapEv::DataOffer(ptr) => {
            let made = state.client.clone().zip(state.data.devices.first().cloned()).and_then(|(c, d)| {
                let o = c.create_resource::<wl_data_offer::WlDataOffer, OfferData, State>(&state.dh, d.version(), OfferData { ptr, st: Mutex::default() }).ok()?;
                d.data_offer(&o);
                Some(o)
            });
            match made {
                Some(o) => {
                    state.data.offers.insert(ptr, o);
                }
                None => up(state, DataUp::Release(ptr)),
            }
        }
        TapEv::Mime(ptr, mime) => {
            if let Some(o) = state.data.offers.get(&ptr) {
                o.offer(mime);
            }
        }
        TapEv::SourceActions(ptr, a) => {
            if let Some(o) = state.data.offers.get(&ptr).filter(|o| o.version() >= 3)
                && let Some(a) = wl_data_device_manager::DndAction::from_bits(a)
            {
                o.source_actions(a);
            }
        }
        TapEv::Action(ptr, a) => {
            if let Some(o) = state.data.offers.get(&ptr) {
                if let Some(d) = o.data::<OfferData>() {
                    lock(&d.st).action = a;
                }
                if o.version() >= 3
                    && let Some(a) = wl_data_device_manager::DndAction::from_bits(a)
                {
                    o.action(a);
                }
            }
        }
        TapEv::Enter { serial, surface, x, y, offer } => {
            let Some(s) = state.by_ptr.get(&surface).cloned() else { return };
            let o = state.data.offers.get(&offer).cloned();
            if let Some(d) = o.as_ref().and_then(|o| o.data::<OfferData>()) {
                lock(&d.st).dnd = true;
            }
            state.data.dnd = Some(offer);
            for d in &state.data.devices {
                d.enter(serial, &s, x, y, o.as_ref());
            }
        }
        TapEv::Motion { time, x, y } => {
            for d in &state.data.devices {
                d.motion(time, x, y);
            }
        }
        TapEv::Leave => {
            state.data.dnd = None;
            for d in &state.data.devices {
                d.leave();
            }
        }
        TapEv::Drop => {
            if let Some(ptr) = state.data.dnd
                && let Some(d) = state.data.offers.get(&ptr).and_then(|o| o.data::<OfferData>())
            {
                lock(&d.st).dropped = true;
            }
            for d in &state.data.devices {
                d.drop();
            }
        }
        TapEv::Selection(ptr) => {
            let o = state.data.offers.get(&ptr).cloned();
            for d in &state.data.devices {
                d.selection(o.as_ref());
            }
        }
    }
}

pub fn primary_tap(state: &mut State, ev: PrimaryEv) {
    match ev {
        PrimaryEv::DataOffer(ptr) => {
            let made = state.client.clone().zip(state.data.pdevices.first().cloned()).and_then(|(c, d)| {
                let o = c.create_resource::<ps::zwp_primary_selection_offer_v1::ZwpPrimarySelectionOfferV1, usize, State>(&state.dh, 1, ptr).ok()?;
                d.data_offer(&o);
                Some(o)
            });
            if let Some(o) = made {
                state.data.poffers.insert(ptr, o);
            }
        }
        PrimaryEv::Mime(ptr, mime) => {
            if let Some(o) = state.data.poffers.get(&ptr) {
                o.offer(mime);
            }
        }
        PrimaryEv::Selection(ptr) => {
            let o = state.data.poffers.get(&ptr).cloned();
            for d in &state.data.pdevices {
                d.selection(o.as_ref());
            }
            // Rune destroys the offers that are no longer the selection.
            state.data.poffers.retain(|p, _| *p == ptr);
        }
    }
}

// --- wl_data_device_manager ----------------------------------------------------------------------

impl ws::GlobalDispatch<wl_data_device_manager::WlDataDeviceManager, ()> for State {
    fn bind(_: &mut Self, _: &ws::DisplayHandle, _: &ws::Client, r: ws::New<wl_data_device_manager::WlDataDeviceManager>, _: &(), init: &mut ws::DataInit<'_, Self>) {
        init.init(r, ());
    }
}

/// A source of the web host's.
#[derive(Default)]
pub struct Src {
    st: Mutex<SrcState>,
}

#[derive(Default)]
struct SrcState {
    mimes: Vec<String>,
    actions: Option<u32>,
    real: Option<wc::protocol::wl_data_source::WlDataSource>,
    /// 1: a selection's, 2: a drag's.
    used: u8,
}

impl ws::Dispatch<wl_data_device_manager::WlDataDeviceManager, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, _: &wl_data_device_manager::WlDataDeviceManager, req: wl_data_device_manager::Request, _: &(), _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        match req {
            wl_data_device_manager::Request::CreateDataSource { id } => {
                init.init(id, Src::default());
            }
            wl_data_device_manager::Request::GetDataDevice { id, .. } => {
                let d = init.init(id, ());
                state.data.devices.push(d);
            }
            _ => {}
        }
    }
}

impl ws::Dispatch<wl_data_source::WlDataSource, Src> for State {
    fn request(_: &mut Self, _: &ws::Client, s: &wl_data_source::WlDataSource, req: wl_data_source::Request, data: &Src, _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {
        let mut st = lock(&data.st);
        match req {
            wl_data_source::Request::Offer { mime_type } => {
                if let Some(r) = &st.real {
                    r.offer(mime_type.clone());
                }
                st.mimes.push(mime_type);
            }
            wl_data_source::Request::SetActions { dnd_actions } => {
                let bits = match dnd_actions {
                    ws::WEnum::Value(a) => a.bits(),
                    ws::WEnum::Unknown(u) => u,
                };
                if bits > 7 {
                    s.post_error(wl_data_source::Error::InvalidActionMask, format!("actions {bits:#x}"));
                } else if st.used == 1 || st.actions.is_some() {
                    s.post_error(wl_data_source::Error::InvalidSource, "actions set twice or on a selection");
                } else {
                    st.actions = Some(bits);
                }
            }
            _ => {}
        }
    }

    fn destroyed(_: &mut Self, _: ws::backend::ClientId, _: &wl_data_source::WlDataSource, data: &Src) {
        if let Some(r) = lock(&data.st).real.take() {
            let _w = super::wire();
            r.destroy();
        }
    }
}

/// A real source of the engine's for the web host's `s`.
fn real_source(state: &State, s: &wl_data_source::WlDataSource, data: &Src) -> Option<wc::protocol::wl_data_source::WlDataSource> {
    let ddm = state.g.ddm.as_ref()?;
    let mut st = lock(&data.st);
    if let Some(old) = st.real.take() {
        let _w = super::wire();
        old.destroy();
    }
    let real = ddm.create_data_source(&state.qh, s.clone());
    for m in &st.mimes {
        real.offer(m.clone());
    }
    if let Some(a) = st.actions
        && real.version() >= 3
    {
        real.set_actions(wc::protocol::wl_data_device_manager::DndAction::from_bits_truncate(a));
    }
    st.real = Some(real.clone());
    Some(real)
}

impl ws::Dispatch<wl_data_device::WlDataDevice, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, d: &wl_data_device::WlDataDevice, req: wl_data_device::Request, _: &(), _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {
        match req {
            wl_data_device::Request::SetSelection { source, .. } => {
                let serial = state.input.last_serial;
                let Some(source) = source else {
                    up(state, DataUp::SetSelection { source: None, serial });
                    return;
                };
                let Some(data) = source.data::<Src>() else { return };
                {
                    let mut st = lock(&data.st);
                    if st.used == 2 || st.actions.is_some() {
                        drop(st);
                        d.post_error(wl_data_device::Error::UsedSource, "a drag's source as the selection");
                        return;
                    }
                    st.used = 1;
                }
                if let Some(real) = real_source(state, &source, data) {
                    up(state, DataUp::SetSelection { source: Some(real), serial });
                }
            }
            wl_data_device::Request::StartDrag { source, origin, icon, .. } => {
                let Some(source) = source else { return };
                let Some(data) = source.data::<Src>() else { return };
                if lock(&data.st).used != 0 {
                    d.post_error(wl_data_device::Error::UsedSource, "the source is already used");
                    return;
                }
                let icon_real = match &icon {
                    None => None,
                    Some(i) => {
                        let Some(id) = i.data::<Surf>() else { return };
                        let mut st = lock(&id.st);
                        if !matches!(st.role, Role::None | Role::DndIcon) || st.view.is_some() {
                            drop(st);
                            d.post_error(wl_data_device::Error::Role, "the icon has another role");
                            return;
                        }
                        st.role = Role::DndIcon;
                        Some(id.real.clone())
                    }
                };
                let Some(origin) = origin.data::<Surf>().map(|o| o.real.clone()) else { return };
                lock(&data.st).used = 2;
                let serial = state.input.press_serial;
                if let Some(real) = real_source(state, &source, data) {
                    up(state, DataUp::StartDrag { source: real, origin, icon: icon_real, serial });
                }
            }
            _ => {}
        }
    }

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, d: &wl_data_device::WlDataDevice, _: &()) {
        state.data.devices.retain(|x| x != d);
    }
}

impl ws::Dispatch<wl_data_offer::WlDataOffer, OfferData> for State {
    fn request(state: &mut Self, _: &ws::Client, o: &wl_data_offer::WlDataOffer, req: wl_data_offer::Request, data: &OfferData, _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {
        use wl_data_offer::{Error as E, Request as R};
        match req {
            R::Accept { serial, mime_type } => {
                lock(&data.st).accepted = mime_type.is_some();
                up(state, DataUp::Accept { offer: data.ptr, serial, mime: mime_type });
            }
            R::Receive { mime_type, fd } => up(state, DataUp::Receive { offer: data.ptr, mime: mime_type, fd }),
            R::Finish => {
                let st = lock(&data.st);
                if !st.dnd || !st.dropped || !st.accepted || st.action == 0 || st.action == 4 {
                    drop(st);
                    o.post_error(E::InvalidFinish, "finish before a drop with an accepted type and action");
                    return;
                }
                drop(st);
                up(state, DataUp::Finish(data.ptr));
            }
            R::SetActions { dnd_actions, preferred_action } => {
                let bits = |v: ws::WEnum<wl_data_device_manager::DndAction>| match v {
                    ws::WEnum::Value(a) => a.bits(),
                    ws::WEnum::Unknown(u) => u,
                };
                let (a, p) = (bits(dnd_actions), bits(preferred_action));
                if !lock(&data.st).dnd {
                    o.post_error(E::InvalidOffer, "actions on a selection's offer");
                } else if a > 7 {
                    o.post_error(E::InvalidActionMask, format!("actions {a:#x}"));
                } else if !matches!(p, 0 | 1 | 2 | 4) {
                    o.post_error(E::InvalidAction, format!("preferred {p:#x}"));
                } else {
                    up(state, DataUp::Actions { offer: data.ptr, actions: a, preferred: p });
                }
            }
            _ => {}
        }
    }

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, _: &wl_data_offer::WlDataOffer, data: &OfferData) {
        state.data.offers.remove(&data.ptr);
        if state.data.dnd == Some(data.ptr) {
            state.data.dnd = None;
        }
        up(state, DataUp::Release(data.ptr));
    }
}

impl wc::Dispatch<wc::protocol::wl_data_source::WlDataSource, wl_data_source::WlDataSource> for State {
    fn event(_: &mut Self, real: &wc::protocol::wl_data_source::WlDataSource, event: wc::protocol::wl_data_source::Event, s: &wl_data_source::WlDataSource, _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        use wc::protocol::wl_data_source::Event as E;
        match event {
            E::Target { mime_type } => s.target(mime_type),
            E::Send { mime_type, fd } => s.send(mime_type, fd.as_fd()),
            E::Cancelled => {
                s.cancelled();
                if let Some(d) = s.data::<Src>() {
                    lock(&d.st).real = None;
                }
                let _w = super::wire();
                real.destroy();
            }
            E::DndDropPerformed if s.version() >= 3 => s.dnd_drop_performed(),
            E::DndFinished if s.version() >= 3 => s.dnd_finished(),
            E::Action { dnd_action } if s.version() >= 3 => {
                if let wc::WEnum::Value(a) = dnd_action
                    && let Some(a) = wl_data_device_manager::DndAction::from_bits(a.bits())
                {
                    s.action(a);
                }
            }
            _ => {}
        }
    }
}

wc::delegate_noop!(State: ignore wc::protocol::wl_data_device_manager::WlDataDeviceManager);

// --- Primary selection ---------------------------------------------------------------------------

impl ws::GlobalDispatch<ps::zwp_primary_selection_device_manager_v1::ZwpPrimarySelectionDeviceManagerV1, ()> for State {
    fn bind(_: &mut Self, _: &ws::DisplayHandle, _: &ws::Client, r: ws::New<ps::zwp_primary_selection_device_manager_v1::ZwpPrimarySelectionDeviceManagerV1>, _: &(), init: &mut ws::DataInit<'_, Self>) {
        init.init(r, ());
    }
}

/// A primary source of the web host's: its types and its real source.
#[derive(Default)]
pub struct PSrc(Mutex<(Vec<String>, Option<pc::zwp_primary_selection_source_v1::ZwpPrimarySelectionSourceV1>)>);

impl ws::Dispatch<ps::zwp_primary_selection_device_manager_v1::ZwpPrimarySelectionDeviceManagerV1, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, _: &ps::zwp_primary_selection_device_manager_v1::ZwpPrimarySelectionDeviceManagerV1, req: ps::zwp_primary_selection_device_manager_v1::Request, _: &(), _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        use ps::zwp_primary_selection_device_manager_v1::Request as R;
        match req {
            R::CreateSource { id } => {
                init.init(id, PSrc::default());
            }
            R::GetDevice { id, .. } => {
                let d = init.init(id, ());
                state.data.pdevices.push(d);
            }
            _ => {}
        }
    }
}

impl ws::Dispatch<ps::zwp_primary_selection_source_v1::ZwpPrimarySelectionSourceV1, PSrc> for State {
    fn request(_: &mut Self, _: &ws::Client, _: &ps::zwp_primary_selection_source_v1::ZwpPrimarySelectionSourceV1, req: ps::zwp_primary_selection_source_v1::Request, data: &PSrc, _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {
        if let ps::zwp_primary_selection_source_v1::Request::Offer { mime_type } = req {
            let mut st = lock(&data.0);
            if let Some(r) = &st.1 {
                r.offer(mime_type.clone());
            }
            st.0.push(mime_type);
        }
    }

    fn destroyed(_: &mut Self, _: ws::backend::ClientId, _: &ps::zwp_primary_selection_source_v1::ZwpPrimarySelectionSourceV1, data: &PSrc) {
        if let Some(r) = lock(&data.0).1.take() {
            let _w = super::wire();
            r.destroy();
        }
    }
}

impl ws::Dispatch<ps::zwp_primary_selection_device_v1::ZwpPrimarySelectionDeviceV1, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, _: &ps::zwp_primary_selection_device_v1::ZwpPrimarySelectionDeviceV1, req: ps::zwp_primary_selection_device_v1::Request, _: &(), _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {
        let ps::zwp_primary_selection_device_v1::Request::SetSelection { source, .. } = req else { return };
        let serial = state.input.last_serial;
        let Some(source) = source else {
            up(state, DataUp::SetPrimary { source: None, serial });
            return;
        };
        let (Some(m), Some(data)) = (&state.g.primary, source.data::<PSrc>()) else { return };
        let mut st = lock(&data.0);
        if let Some(old) = st.1.take() {
            let _w = super::wire();
            old.destroy();
        }
        let real = m.create_source(&state.qh, source.clone());
        for mime in &st.0 {
            real.offer(mime.clone());
        }
        st.1 = Some(real.clone());
        drop(st);
        up(state, DataUp::SetPrimary { source: Some(real), serial });
    }

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, d: &ps::zwp_primary_selection_device_v1::ZwpPrimarySelectionDeviceV1, _: &()) {
        state.data.pdevices.retain(|x| x != d);
    }
}

impl ws::Dispatch<ps::zwp_primary_selection_offer_v1::ZwpPrimarySelectionOfferV1, usize> for State {
    fn request(state: &mut Self, _: &ws::Client, _: &ps::zwp_primary_selection_offer_v1::ZwpPrimarySelectionOfferV1, req: ps::zwp_primary_selection_offer_v1::Request, ptr: &usize, _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {
        if let ps::zwp_primary_selection_offer_v1::Request::Receive { mime_type, fd } = req {
            up(state, DataUp::PrimaryReceive { offer: *ptr, mime: mime_type, fd });
        }
    }
}

impl wc::Dispatch<pc::zwp_primary_selection_source_v1::ZwpPrimarySelectionSourceV1, ps::zwp_primary_selection_source_v1::ZwpPrimarySelectionSourceV1> for State {
    fn event(_: &mut Self, real: &pc::zwp_primary_selection_source_v1::ZwpPrimarySelectionSourceV1, event: pc::zwp_primary_selection_source_v1::Event, s: &ps::zwp_primary_selection_source_v1::ZwpPrimarySelectionSourceV1, _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        use pc::zwp_primary_selection_source_v1::Event as E;
        match event {
            E::Send { mime_type, fd } => s.send(mime_type, fd.as_fd()),
            E::Cancelled => {
                s.cancelled();
                if let Some(d) = s.data::<PSrc>() {
                    lock(&d.0).1 = None;
                }
                let _w = super::wire();
                real.destroy();
            }
            _ => {}
        }
    }
}

wc::delegate_noop!(State: ignore pc::zwp_primary_selection_device_manager_v1::ZwpPrimarySelectionDeviceManagerV1);

#[allow(dead_code)]
fn _unused() {
    let _ = conv::<u32, u32>;
}
