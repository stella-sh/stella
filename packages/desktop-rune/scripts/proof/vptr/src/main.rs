use wayland_client::{protocol::{wl_registry, wl_seat}, Connection, Dispatch, QueueHandle};
use wayland_protocols_wlr::virtual_pointer::v1::client::{zwlr_virtual_pointer_manager_v1::ZwlrVirtualPointerManagerV1, zwlr_virtual_pointer_v1::ZwlrVirtualPointerV1};

#[derive(Default)]
struct St { seat: Option<wl_seat::WlSeat>, mgr: Option<ZwlrVirtualPointerManagerV1> }

impl Dispatch<wl_registry::WlRegistry, ()> for St {
    fn event(s: &mut Self, r: &wl_registry::WlRegistry, e: wl_registry::Event, _: &(), _: &Connection, qh: &QueueHandle<Self>) {
        if let wl_registry::Event::Global { name, interface, version } = e {
            match interface.as_str() {
                "wl_seat" => s.seat = Some(r.bind(name, version.min(7), qh, ())),
                "zwlr_virtual_pointer_manager_v1" => s.mgr = Some(r.bind(name, version.min(2), qh, ())),
                _ => {}
            }
        }
    }
}
impl Dispatch<wl_seat::WlSeat, ()> for St { fn event(_: &mut Self, _: &wl_seat::WlSeat, _: wl_seat::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {} }
impl Dispatch<ZwlrVirtualPointerManagerV1, ()> for St { fn event(_: &mut Self, _: &ZwlrVirtualPointerManagerV1, _: <ZwlrVirtualPointerManagerV1 as wayland_client::Proxy>::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {} }
impl Dispatch<ZwlrVirtualPointerV1, ()> for St { fn event(_: &mut Self, _: &ZwlrVirtualPointerV1, _: <ZwlrVirtualPointerV1 as wayland_client::Proxy>::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {} }

fn main() {
    let conn = Connection::connect_to_env().expect("wayland");
    let mut q = conn.new_event_queue();
    let qh = q.handle();
    conn.display().get_registry(&qh, ());
    let mut st = St::default();
    q.roundtrip(&mut st).unwrap();
    let mgr = st.mgr.as_ref().expect("no zwlr_virtual_pointer_manager_v1");
    let _vp = mgr.create_virtual_pointer(st.seat.as_ref(), &qh, ());
    q.roundtrip(&mut st).unwrap();
    println!("ready");
    loop { q.blocking_dispatch(&mut st).unwrap(); }
}
