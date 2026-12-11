//! Outputs, relayed from the real compositor as they are (GTK draws at their scale), and a shell
//! of the web host's own: GTK won't start without `xdg_wm_base`, but its windows never show
//! (the views have no role there; the engine places them), so their surfaces get roles here
//! alone and nothing of them reaches the compositor's shell.

use std::collections::HashMap;

use wayland_client as wc;
use wayland_client::Proxy as _;
use wayland_client::globals::GlobalList;
use wayland_protocols::xdg::shell::server::{xdg_popup, xdg_positioner, xdg_surface, xdg_toplevel, xdg_wm_base};
use wayland_protocols::xdg::xdg_output::zv1::client as xc;
use wayland_protocols::xdg::xdg_output::zv1::server as xs;
use wayland_server as ws;
use wayland_server::Resource as _;
use ws::protocol::{wl_output, wl_surface};

use super::surface::{Role, Surf, conv, wc_enum};
use super::{State, lock};

#[derive(Default, Clone)]
struct Info {
    geometry: Option<(i32, i32, i32, i32, u32, String, String, u32)>,
    mode: Option<(u32, i32, i32, i32)>,
    scale: i32,
    name: Option<String>,
    description: Option<String>,
}

#[derive(Default, Clone)]
struct XInfo {
    position: (i32, i32),
    size: (i32, i32),
    name: Option<String>,
    description: Option<String>,
}

struct Out {
    real: wc::protocol::wl_output::WlOutput,
    info: Info,
    global: Option<ws::backend::GlobalId>,
    children: Vec<wl_output::WlOutput>,
    xdg: Option<xc::zxdg_output_v1::ZxdgOutputV1>,
    xinfo: XInfo,
    xchildren: Vec<xs::zxdg_output_v1::ZxdgOutputV1>,
}

#[derive(Default)]
pub struct Outputs {
    list: HashMap<u32, Out>,
    serial: u32,
}

pub fn start_outputs(state: &mut State, globals: &GlobalList) {
    let registry = globals.registry().clone();
    let outputs: Vec<(u32, u32)> = globals.contents().with_list(|l| l.iter().filter(|g| g.interface == "wl_output").map(|g| (g.name, g.version)).collect());
    let qh = state.qh.clone();
    for (name, version) in outputs {
        output_added(state, &registry, name, version, &qh);
    }
}

pub fn output_added(state: &mut State, registry: &wc::protocol::wl_registry::WlRegistry, name: u32, version: u32, qh: &wc::QueueHandle<State>) {
    let real = registry.bind::<wc::protocol::wl_output::WlOutput, _, _>(name, version.min(4), qh, name);
    let xdg = state.g.xdg_output.as_ref().map(|m| m.get_xdg_output(&real, qh, name));
    state.outputs.list.insert(name, Out { real, info: Info { scale: 1, ..Default::default() }, global: None, children: Vec::new(), xdg, xinfo: XInfo::default(), xchildren: Vec::new() });
}

pub fn output_removed(state: &mut State, name: u32) {
    if let Some(o) = state.outputs.list.remove(&name) {
        if let Some(g) = o.global {
            state.dh.remove_global::<State>(g);
        }
        if let Some(x) = o.xdg {
            x.destroy();
        }
        if o.real.version() >= 3 {
            o.real.release();
        }
    }
}

/// The web host's objects for real output `output`, of the client `like` belongs to.
pub fn children_of(state: &State, output: &wc::protocol::wl_output::WlOutput, like: &wl_surface::WlSurface) -> Vec<wl_output::WlOutput> {
    let Some(name) = output.data::<u32>() else { return Vec::new() };
    state.outputs.list.get(name).map(|o| o.children.iter().filter(|c| c.id().same_client_as(&like.id())).cloned().collect()).unwrap_or_default()
}

fn send_info(o: &wl_output::WlOutput, info: &Info) {
    if let Some((x, y, pw, ph, sub, make, model, t)) = &info.geometry
        && let (Some(sub), Some(t)) = (conv::<u32, wl_output::Subpixel>(*sub), conv::<u32, wl_output::Transform>(*t))
    {
        o.geometry(*x, *y, *pw, *ph, sub, make.clone(), model.clone(), t);
    }
    if let Some((flags, w, h, refresh)) = info.mode {
        o.mode(wl_output::Mode::from_bits_truncate(flags), w, h, refresh);
    }
    if o.version() >= 2 {
        o.scale(info.scale);
    }
    if o.version() >= 4 {
        if let Some(n) = &info.name {
            o.name(n.clone());
        }
        if let Some(d) = &info.description {
            o.description(d.clone());
        }
    }
    if o.version() >= 2 {
        o.done();
    }
}

impl wc::Dispatch<wc::protocol::wl_output::WlOutput, u32> for State {
    fn event(state: &mut Self, real: &wc::protocol::wl_output::WlOutput, event: wc::protocol::wl_output::Event, name: &u32, _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        use wc::protocol::wl_output::Event as E;
        let dh = state.dh.clone();
        let Some(o) = state.outputs.list.get_mut(name) else { return };
        match event {
            E::Geometry { x, y, physical_width, physical_height, subpixel, make, model, transform } => {
                o.info.geometry = Some((x, y, physical_width, physical_height, wc_enum(subpixel).unwrap_or(0), make, model, wc_enum(transform).unwrap_or(0)));
            }
            E::Mode { flags, width, height, refresh } => {
                let flags = match flags {
                    wc::WEnum::Value(f) => f.bits(),
                    wc::WEnum::Unknown(u) => u,
                };
                // The current mode is the one that counts.
                if flags & 1 != 0 || o.info.mode.is_none() {
                    o.info.mode = Some((flags, width, height, refresh));
                }
            }
            E::Scale { factor } => o.info.scale = factor,
            E::Name { name } => o.info.name = Some(name),
            E::Description { description } => o.info.description = Some(description),
            E::Done => {
                if o.global.is_none() {
                    o.global = Some(dh.create_global::<State, wl_output::WlOutput, u32>(real.version().min(4), *name));
                } else {
                    for c in &o.children {
                        send_info(c, &o.info);
                    }
                }
            }
            _ => {}
        }
    }
}

impl ws::GlobalDispatch<wl_output::WlOutput, u32> for State {
    fn bind(state: &mut Self, _: &ws::DisplayHandle, _: &ws::Client, r: ws::New<wl_output::WlOutput>, name: &u32, init: &mut ws::DataInit<'_, Self>) {
        let o = init.init(r, *name);
        if let Some(out) = state.outputs.list.get_mut(name) {
            send_info(&o, &out.info);
            out.children.push(o);
        }
    }
}

impl ws::Dispatch<wl_output::WlOutput, u32> for State {
    fn request(_: &mut Self, _: &ws::Client, _: &wl_output::WlOutput, _: wl_output::Request, _: &u32, _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {}

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, o: &wl_output::WlOutput, name: &u32) {
        if let Some(out) = state.outputs.list.get_mut(name) {
            out.children.retain(|c| c != o);
        }
    }
}

// --- xdg_output ----------------------------------------------------------------------------------

pub fn globals(state: &mut State) {
    if let Some(m) = &state.g.xdg_output {
        state.dh.create_global::<State, xs::zxdg_output_manager_v1::ZxdgOutputManagerV1, ()>(m.version().min(3), ());
    }
    state.dh.create_global::<State, xdg_wm_base::XdgWmBase, ()>(3, ());
}

fn send_xinfo(x: &xs::zxdg_output_v1::ZxdgOutputV1, i: &XInfo, out: Option<&wl_output::WlOutput>) {
    x.logical_position(i.position.0, i.position.1);
    x.logical_size(i.size.0, i.size.1);
    if x.version() >= 2 {
        if let Some(n) = &i.name {
            x.name(n.clone());
        }
        if let Some(d) = &i.description {
            x.description(d.clone());
        }
    }
    if x.version() < 3 {
        x.done();
    } else if let Some(o) = out.filter(|o| o.version() >= 2) {
        o.done();
    }
}

impl wc::Dispatch<xc::zxdg_output_v1::ZxdgOutputV1, u32> for State {
    fn event(state: &mut Self, _: &xc::zxdg_output_v1::ZxdgOutputV1, event: xc::zxdg_output_v1::Event, name: &u32, _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        use xc::zxdg_output_v1::Event as E;
        let Some(o) = state.outputs.list.get_mut(name) else { return };
        match event {
            E::LogicalPosition { x, y } => o.xinfo.position = (x, y),
            E::LogicalSize { width, height } => o.xinfo.size = (width, height),
            E::Name { name } => o.xinfo.name = Some(name),
            E::Description { description } => o.xinfo.description = Some(description),
            E::Done => {
                for x in &o.xchildren {
                    send_xinfo(x, &o.xinfo, None);
                }
            }
            _ => {}
        }
    }
}

wc::delegate_noop!(State: ignore xc::zxdg_output_manager_v1::ZxdgOutputManagerV1);

impl ws::GlobalDispatch<xs::zxdg_output_manager_v1::ZxdgOutputManagerV1, ()> for State {
    fn bind(_: &mut Self, _: &ws::DisplayHandle, _: &ws::Client, r: ws::New<xs::zxdg_output_manager_v1::ZxdgOutputManagerV1>, _: &(), init: &mut ws::DataInit<'_, Self>) {
        init.init(r, ());
    }
}

impl ws::Dispatch<xs::zxdg_output_manager_v1::ZxdgOutputManagerV1, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, _: &xs::zxdg_output_manager_v1::ZxdgOutputManagerV1, req: xs::zxdg_output_manager_v1::Request, _: &(), _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        let xs::zxdg_output_manager_v1::Request::GetXdgOutput { id, output } = req else { return };
        let name = output.data::<u32>().copied().unwrap_or(0);
        let x = init.init(id, name);
        if let Some(o) = state.outputs.list.get_mut(&name) {
            send_xinfo(&x, &o.xinfo, Some(&output));
            o.xchildren.push(x);
        }
    }
}

impl ws::Dispatch<xs::zxdg_output_v1::ZxdgOutputV1, u32> for State {
    fn request(_: &mut Self, _: &ws::Client, _: &xs::zxdg_output_v1::ZxdgOutputV1, _: xs::zxdg_output_v1::Request, _: &u32, _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {}

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, x: &xs::zxdg_output_v1::ZxdgOutputV1, name: &u32) {
        if let Some(o) = state.outputs.list.get_mut(name) {
            o.xchildren.retain(|c| c != x);
        }
    }
}

// --- The web host's own shell ----------------------------------------------------------------------

impl ws::GlobalDispatch<xdg_wm_base::XdgWmBase, ()> for State {
    fn bind(_: &mut Self, _: &ws::DisplayHandle, _: &ws::Client, r: ws::New<xdg_wm_base::XdgWmBase>, _: &(), init: &mut ws::DataInit<'_, Self>) {
        init.init(r, ());
    }
}

impl ws::Dispatch<xdg_wm_base::XdgWmBase, ()> for State {
    fn request(_: &mut Self, _: &ws::Client, wm: &xdg_wm_base::XdgWmBase, req: xdg_wm_base::Request, _: &(), _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        match req {
            xdg_wm_base::Request::CreatePositioner { id } => {
                init.init(id, ());
            }
            xdg_wm_base::Request::GetXdgSurface { id, surface } => {
                let x = init.init(id, surface.clone());
                let Some(d) = surface.data::<Surf>() else { return };
                let mut st = lock(&d.st);
                if !matches!(st.role, Role::None | Role::Xdg) || st.view.is_some() {
                    drop(st);
                    wm.post_error(xdg_wm_base::Error::Role, "the surface has another role");
                    let _ = x;
                    return;
                }
                st.role = Role::Xdg;
            }
            _ => {}
        }
    }
}

impl ws::Dispatch<xdg_positioner::XdgPositioner, ()> for State {
    fn request(_: &mut Self, _: &ws::Client, _: &xdg_positioner::XdgPositioner, _: xdg_positioner::Request, _: &(), _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {}
}

impl ws::Dispatch<xdg_surface::XdgSurface, wl_surface::WlSurface> for State {
    fn request(state: &mut Self, _: &ws::Client, x: &xdg_surface::XdgSurface, req: xdg_surface::Request, _: &wl_surface::WlSurface, _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        state.outputs.serial = state.outputs.serial.wrapping_add(1);
        let serial = state.outputs.serial;
        match req {
            xdg_surface::Request::GetToplevel { id } => {
                let t = init.init(id, ());
                t.configure(0, 0, Vec::new());
                x.configure(serial);
            }
            xdg_surface::Request::GetPopup { id, .. } => {
                let p = init.init(id, ());
                p.configure(0, 0, 1, 1);
                x.configure(serial);
            }
            _ => {}
        }
    }
}

impl ws::Dispatch<xdg_toplevel::XdgToplevel, ()> for State {
    fn request(_: &mut Self, _: &ws::Client, _: &xdg_toplevel::XdgToplevel, _: xdg_toplevel::Request, _: &(), _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {}
}

impl ws::Dispatch<xdg_popup::XdgPopup, ()> for State {
    fn request(_: &mut Self, _: &ws::Client, p: &xdg_popup::XdgPopup, req: xdg_popup::Request, _: &(), _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {
        if let xdg_popup::Request::Reposition { token, .. } = req
            && p.version() >= 3
        {
            p.repositioned(token);
            p.configure(0, 0, 1, 1);
        }
    }
}
