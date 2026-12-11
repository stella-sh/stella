//! The web host's seat: the engine's own pointer, keyboard and touch on the real seat hear what
//! the compositor sends the app, and what falls on the web host's surfaces (the pointer over them;
//! touch points that went down on them; keys while a view has them, `Input::keys`) passes on with
//! the compositor's own serials, which the web host then uses for its cursor and selections as
//! given. Its text input (IME) is a real `zwp_text_input_v3` of the engine's, its cursor rectangle
//! moved into the engine window.

use std::collections::HashMap;
use std::os::fd::{AsFd, OwnedFd};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use wayland_client as wc;
use wayland_client::Proxy as _;
use wayland_protocols::wp::text_input::zv3::client as tc;
use wayland_protocols::wp::text_input::zv3::server as ts;
use wayland_server as ws;
use wayland_server::Resource as _;
use ws::protocol::{wl_keyboard, wl_pointer, wl_seat, wl_surface, wl_touch};

use super::surface::{Role, Surf, conv, wc_enum};
use super::{Shared, State, Up, lock};

pub const SEAT_MAX: u32 = 8;

/// Input from `control.input` for a view, in its logical units.
#[derive(Clone, Debug)]
pub enum Inject {
    Move(f64, f64),
    Down(f64, f64, u32),
    Up(f64, f64, u32),
    Wheel(f64, f64, f64, f64),
    /// An evdev key code, pressed or released, with Shift, Ctrl and Alt held.
    Key { code: u32, press: bool, shift: bool, ctrl: bool, alt: bool },
    /// A touchscreen's event on the view, through the same path as the real seat's (which a
    /// headless test display has none of): the web host's seat gains touch first if it hasn't.
    Touch(TouchStep),
}

/// A touch event on a view, in its coordinates.
#[derive(Clone, Copy, Debug)]
pub enum TouchStep {
    Down(i32, f64, f64),
    Motion(i32, f64, f64),
    Up(i32),
    Frame,
    Cancel,
}

/// A touch event for the web host, from the real seat or injected.
enum Touch {
    /// `surface`: the web host's surface it went down on (None: not a page's; the engine's own).
    Down { serial: u32, time: u32, surface: Option<wl_surface::WlSurface>, id: i32, x: f64, y: f64 },
    Up { serial: u32, time: u32, id: i32 },
    Motion { time: u32, id: i32, x: f64, y: f64 },
    Shape { id: i32, major: f64, minor: f64 },
    Orientation { id: i32, orientation: f64 },
    Frame,
    Cancel,
}

#[derive(Default, Clone, Copy, PartialEq)]
enum KbWin {
    /// The compositor hasn't said (the keyboard was made while the window had focus).
    #[default]
    Unknown,
    In(usize),
    Out,
}

#[derive(Default)]
pub struct Input {
    pointer: Option<wc::protocol::wl_pointer::WlPointer>,
    keyboard: Option<wc::protocol::wl_keyboard::WlKeyboard>,
    pointers: Vec<wl_pointer::WlPointer>,
    keyboards: Vec<wl_keyboard::WlKeyboard>,
    ptr_focus: Option<wl_surface::WlSurface>,
    ptr_serial: u32,
    hover_told: Option<Instant>,
    /// The latest serial the compositor gave the app.
    pub last_serial: u32,
    /// The latest pointer button press's serial (a drag starts from it).
    pub press_serial: u32,
    keymap: Option<(u32, Arc<OwnedFd>, u32)>,
    repeat: Option<(i32, i32)>,
    mods: [u32; 4],
    window: KbWin,
    /// The view the engine window's keys go to.
    pub keys: Option<u32>,
    kb_focus: Option<wl_surface::WlSurface>,
    /// Scroll in 120ths not yet a whole step, for a web host seat older than `axis_value120`.
    acc120: [i32; 2],
    text_inputs: Vec<(ts::zwp_text_input_v3::ZwpTextInputV3, tc::zwp_text_input_v3::ZwpTextInputV3)>,
    /// The real text input has entered the window.
    ti_entered: bool,
    /// Buttons `control.input` holds down.
    injected_held: u32,
    touch: Option<wc::protocol::wl_touch::WlTouch>,
    touches: Vec<wl_touch::WlTouch>,
    /// The web host's surface each touch point went down on, by its id: a point stays with its
    /// surface until it lifts, its coordinates that surface's.
    points: HashMap<i32, wl_surface::WlSurface>,
    /// A touch event went to the web host since its last frame.
    touch_unframed: bool,
    /// The web host's seats, told when the real seat gains or loses touch.
    seats: Vec<wl_seat::WlSeat>,
    has_touch: bool,
}

impl Input {
    pub fn start(&mut self, g: &super::Real, qh: &wc::QueueHandle<State>) {
        let _ = (g, qh);
    }

    /// A new web host: nothing of the last one's stays.
    pub fn reset(&mut self) {
        self.pointers.clear();
        self.keyboards.clear();
        self.touches.clear();
        self.points.clear();
        self.touch_unframed = false;
        self.seats.clear();
        self.ptr_focus = None;
        self.kb_focus = None;
        self.text_inputs.clear();
        self.keys = None;
    }

    pub fn forget(&mut self, n: u32) {
        if self.keys == Some(n) {
            self.keys = None;
        }
    }

    pub fn surface_gone(&mut self, s: &wl_surface::WlSurface) {
        if self.ptr_focus.as_ref() == Some(s) {
            self.ptr_focus = None;
        }
        if self.kb_focus.as_ref() == Some(s) {
            self.kb_focus = None;
        }
        self.points.retain(|_, c| c != s);
    }

    /// What the web host's seat offers: the pointer and keyboard always, touch while the real
    /// seat has it.
    fn caps(&self) -> wl_seat::Capability {
        let mut c = wl_seat::Capability::Pointer | wl_seat::Capability::Keyboard;
        if self.has_touch {
            c |= wl_seat::Capability::Touch;
        }
        c
    }

    /// The real seat gained or lost touch: the web host's seats hear it (a touchscreen gone
    /// cancels what the page was touching).
    fn set_touch(&mut self, has: bool) {
        if !has {
            self.cancel_touch();
        }
        if self.has_touch != has {
            self.has_touch = has;
            let c = self.caps();
            for s in &self.seats {
                s.capabilities(c);
            }
        }
    }

    /// Ends every touch sequence the web host is in (the compositor took the touch back, or the
    /// touchscreen went away).
    fn cancel_touch(&mut self) {
        if self.points.is_empty() && !self.touch_unframed {
            return;
        }
        self.points.clear();
        self.touch_unframed = false;
        for t in &self.touches {
            t.cancel();
        }
    }

    /// Moves the web host's keyboard focus to the view that has the keys (`None`: off it).
    pub fn refocus(&mut self, _g: &super::Real, shared: &Arc<Shared>) {
        let target = self.keys.and_then(|n| {
            let views = lock(&shared.views);
            let slot = views.get(&n)?;
            let ok = match self.window {
                KbWin::Unknown => true,
                KbWin::In(w) => w == slot.parent || slot.parent == 0,
                KbWin::Out => false,
            };
            if ok { slot.child.clone().filter(|c| c.is_alive()) } else { None }
        });
        self.focus(target, shared);
    }

    fn focus(&mut self, target: Option<wl_surface::WlSurface>, shared: &Arc<Shared>) {
        if target == self.kb_focus {
            return;
        }
        let serial = self.last_serial;
        if let Some(old) = self.kb_focus.take().filter(|s| s.is_alive()) {
            for k in &self.keyboards {
                k.leave(serial, &old);
            }
            for (t, _) in &self.text_inputs {
                t.leave(&old);
            }
        }
        if let Some(new) = &target {
            for k in &self.keyboards {
                k.enter(serial, new, Vec::new());
                k.modifiers(serial, self.mods[0], self.mods[1], self.mods[2], self.mods[3]);
            }
            if self.ti_entered {
                for (t, _) in &self.text_inputs {
                    t.enter(new);
                }
            }
        }
        self.kb_focus = target;
        let _ = shared;
    }

    /// Where the view holding the keyboard sits in its window.
    fn kb_offset(&self, state_views: &Arc<Shared>) -> (i32, i32) {
        let Some(n) = self.keys else { return (0, 0) };
        lock(&state_views.views).get(&n).map(|s| s.at).unwrap_or((0, 0))
    }
}

pub fn globals(state: &mut State) {
    if state.g.seat.is_some() {
        state.dh.create_global::<State, wl_seat::WlSeat, ()>(state.g.seat.as_ref().map(|s| s.version()).unwrap_or(5).min(SEAT_MAX), ());
    }
    if state.g.text_input.is_some() {
        state.dh.create_global::<State, ts::zwp_text_input_manager_v3::ZwpTextInputManagerV3, ()>(1, ());
    }
}

// --- The real seat -------------------------------------------------------------------------------

impl wc::Dispatch<wc::protocol::wl_seat::WlSeat, ()> for State {
    fn event(state: &mut Self, seat: &wc::protocol::wl_seat::WlSeat, event: wc::protocol::wl_seat::Event, _: &(), _: &wc::Connection, qh: &wc::QueueHandle<Self>) {
        // The seat's devices come and go (a mouse unplugged or reconnecting, a virtual pointer or
        // keyboard): a pointer or keyboard made while the seat had one hears nothing once it
        // lost it, so each loss lets it go and each gain makes a new one. The web host's seat
        // keeps both throughout and just hears from whichever is current.
        if let wc::protocol::wl_seat::Event::Capabilities { capabilities: wc::WEnum::Value(caps) } = event {
            use wc::protocol::wl_seat::Capability as C;
            let inp = &mut state.input;
            if !caps.contains(C::Pointer)
                && let Some(p) = inp.pointer.take()
            {
                if p.version() >= 3 {
                    p.release();
                }
                if let Some(c) = inp.ptr_focus.take().filter(|c| c.is_alive()) {
                    for cp in &inp.pointers {
                        cp.leave(inp.last_serial, &c);
                        if cp.version() >= 5 {
                            cp.frame();
                        }
                    }
                }
            }
            if caps.contains(C::Pointer) && inp.pointer.is_none() {
                inp.pointer = Some(seat.get_pointer(qh, ()));
            }
            // A keyboard gone is a keyboard leave (no key or modifier stays down in the page); the
            // next one's enter puts the keys back.
            if !caps.contains(C::Keyboard)
                && let Some(k) = inp.keyboard.take()
            {
                if k.version() >= 3 {
                    k.release();
                }
                inp.window = KbWin::Out;
                inp.mods = [0; 4];
                inp.refocus(&state.g, &state.shared);
            }
            if caps.contains(C::Keyboard) && inp.keyboard.is_none() {
                inp.keyboard = Some(seat.get_keyboard(qh, ()));
            }
            if !caps.contains(C::Touch)
                && let Some(t) = inp.touch.take()
                && t.version() >= 3
            {
                t.release();
            }
            if caps.contains(C::Touch) && inp.touch.is_none() {
                inp.touch = Some(seat.get_touch(qh, ()));
            }
            inp.set_touch(caps.contains(C::Touch));
        }
    }
}

impl wc::Dispatch<wc::protocol::wl_pointer::WlPointer, ()> for State {
    fn event(state: &mut Self, _: &wc::protocol::wl_pointer::WlPointer, event: wc::protocol::wl_pointer::Event, _: &(), _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        use wc::protocol::wl_pointer::Event as E;
        let inp = &mut state.input;
        match event {
            E::Enter { serial, surface, surface_x, surface_y } => {
                inp.last_serial = serial;
                let child = surface.data::<super::surface::SurfLink>().and_then(|l| lock(&l.0).clone());
                inp.ptr_focus = child.clone();
                inp.ptr_serial = serial;
                inp.injected_held = 0;
                if let Some(c) = child {
                    for p in &inp.pointers {
                        p.enter(serial, &c, surface_x, surface_y);
                    }
                    if let Some(n) = state.view_of(&c) {
                        state.input.hover_told = Some(Instant::now());
                        state.up(Up::Hover { n, x: surface_x, y: surface_y, entered: true });
                    }
                }
            }
            E::Leave { serial, .. } => {
                inp.last_serial = serial;
                if let Some(c) = inp.ptr_focus.take().filter(|c| c.is_alive()) {
                    for p in &inp.pointers {
                        p.leave(serial, &c);
                    }
                }
            }
            E::Motion { time, surface_x, surface_y } => {
                let Some(c) = inp.ptr_focus.clone() else { return };
                for p in &inp.pointers {
                    p.motion(time, surface_x, surface_y);
                }
                // Rune hears where the pointer is over a view (for what holds it to light its
                // hover), at most every 100 ms.
                if inp.hover_told.is_none_or(|t| t.elapsed() >= Duration::from_millis(100))
                    && let Some(n) = state.view_of(&c)
                {
                    state.input.hover_told = Some(Instant::now());
                    state.up(Up::Hover { n, x: surface_x, y: surface_y, entered: false });
                }
            }
            E::Button { serial, time, button, state: bs } => {
                inp.last_serial = serial;
                let Some(c) = inp.ptr_focus.clone() else { return };
                let Some(bs) = wc_enum(bs).and_then(conv::<u32, wl_pointer::ButtonState>) else { return };
                for p in &inp.pointers {
                    p.button(serial, time, button, bs);
                }
                if bs == wl_pointer::ButtonState::Pressed {
                    inp.press_serial = serial;
                    if let Some(n) = state.view_of(&c) {
                        state.up(Up::Pressed(n));
                    }
                }
            }
            E::Axis { time, axis, value } => {
                if inp.ptr_focus.is_none() {
                    return;
                }
                if let Some(a) = wc_enum(axis).and_then(conv::<u32, wl_pointer::Axis>) {
                    for p in &inp.pointers {
                        p.axis(time, a, value);
                    }
                }
            }
            E::AxisSource { axis_source } => {
                if inp.ptr_focus.is_none() {
                    return;
                }
                if let Some(a) = wc_enum(axis_source).and_then(conv::<u32, wl_pointer::AxisSource>) {
                    for p in inp.pointers.iter().filter(|p| p.version() >= 5) {
                        p.axis_source(a);
                    }
                }
            }
            E::AxisStop { time, axis } => {
                if inp.ptr_focus.is_none() {
                    return;
                }
                if let Some(a) = wc_enum(axis).and_then(conv::<u32, wl_pointer::Axis>) {
                    for p in inp.pointers.iter().filter(|p| p.version() >= 5) {
                        p.axis_stop(time, a);
                    }
                }
            }
            E::AxisDiscrete { axis, discrete } => {
                if inp.ptr_focus.is_none() {
                    return;
                }
                if let Some(a) = wc_enum(axis).and_then(conv::<u32, wl_pointer::Axis>) {
                    for p in inp.pointers.iter().filter(|p| (5..8).contains(&p.version())) {
                        p.axis_discrete(a, discrete);
                    }
                }
            }
            E::AxisValue120 { axis, value120 } => {
                if inp.ptr_focus.is_none() {
                    return;
                }
                let Some(raw) = wc_enum(axis) else { return };
                let Some(a) = conv::<u32, wl_pointer::Axis>(raw) else { return };
                for p in inp.pointers.iter().filter(|p| p.version() >= 8) {
                    p.axis_value120(a, value120);
                }
                // An older seat counts whole steps.
                let i = (raw as usize).min(1);
                inp.acc120[i] += value120;
                let steps = inp.acc120[i] / 120;
                if steps != 0 {
                    inp.acc120[i] -= steps * 120;
                    for p in inp.pointers.iter().filter(|p| (5..8).contains(&p.version())) {
                        p.axis_discrete(a, steps);
                    }
                }
            }
            E::Frame => {
                if inp.ptr_focus.is_none() {
                    return;
                }
                for p in inp.pointers.iter().filter(|p| p.version() >= 5) {
                    p.frame();
                }
            }
            _ => {}
        }
    }
}

impl wc::Dispatch<wc::protocol::wl_touch::WlTouch, ()> for State {
    fn event(state: &mut Self, _: &wc::protocol::wl_touch::WlTouch, event: wc::protocol::wl_touch::Event, _: &(), _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        use wc::protocol::wl_touch::Event as E;
        let t = match event {
            // Only points that go down on a web host's surface are the page's; the rest are the
            // engine window's, which Rune's own touch hears.
            E::Down { serial, time, surface, id, x, y } => {
                let surface = surface.data::<super::surface::SurfLink>().and_then(|l| lock(&l.0).clone());
                Touch::Down { serial, time, surface, id, x, y }
            }
            E::Up { serial, time, id } => Touch::Up { serial, time, id },
            E::Motion { time, id, x, y } => Touch::Motion { time, id, x, y },
            E::Shape { id, major, minor } => Touch::Shape { id, major, minor },
            E::Orientation { id, orientation } => Touch::Orientation { id, orientation },
            E::Frame => Touch::Frame,
            E::Cancel => Touch::Cancel,
            _ => return,
        };
        touch(state, t);
    }
}

/// Passes a touch event on to the web host: a point that went down on its surface stays with
/// that surface until it lifts or the sequence is cancelled.
fn touch(state: &mut State, t: Touch) {
    let inp = &mut state.input;
    match t {
        Touch::Down { serial, time, surface, id, x, y } => {
            inp.last_serial = serial;
            let Some(c) = surface.filter(|c| c.is_alive()) else { return };
            for t in &inp.touches {
                t.down(serial, time, &c, id, x, y);
            }
            inp.points.insert(id, c.clone());
            inp.touch_unframed = true;
            // A touch gives the view the keys, as a press does (and a drag may start from it).
            inp.press_serial = serial;
            if let Some(n) = state.view_of(&c) {
                state.up(Up::Pressed(n));
            }
        }
        Touch::Up { serial, time, id } => {
            inp.last_serial = serial;
            if inp.points.remove(&id).is_none() {
                return;
            }
            for t in &inp.touches {
                t.up(serial, time, id);
            }
            inp.touch_unframed = true;
        }
        Touch::Motion { time, id, x, y } => {
            if !inp.points.contains_key(&id) {
                return;
            }
            for t in &inp.touches {
                t.motion(time, id, x, y);
            }
            inp.touch_unframed = true;
        }
        Touch::Shape { id, major, minor } => {
            if !inp.points.contains_key(&id) {
                return;
            }
            for t in inp.touches.iter().filter(|t| t.version() >= 6) {
                t.shape(id, major, minor);
            }
            inp.touch_unframed = true;
        }
        Touch::Orientation { id, orientation } => {
            if !inp.points.contains_key(&id) {
                return;
            }
            for t in inp.touches.iter().filter(|t| t.version() >= 6) {
                t.orientation(id, orientation);
            }
            inp.touch_unframed = true;
        }
        Touch::Frame => {
            if !std::mem::take(&mut inp.touch_unframed) {
                return;
            }
            for t in &inp.touches {
                t.frame();
            }
        }
        Touch::Cancel => inp.cancel_touch(),
    }
}

impl wc::Dispatch<wc::protocol::wl_keyboard::WlKeyboard, ()> for State {
    fn event(state: &mut Self, _: &wc::protocol::wl_keyboard::WlKeyboard, event: wc::protocol::wl_keyboard::Event, _: &(), _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        use wc::protocol::wl_keyboard::Event as E;
        let inp = &mut state.input;
        match event {
            E::Keymap { format, fd, size } => {
                let Some(f) = wc_enum(format) else { return };
                let fd = Arc::new(fd);
                if let Some(sf) = conv::<u32, wl_keyboard::KeymapFormat>(f) {
                    for k in &inp.keyboards {
                        k.keymap(sf, fd.as_fd(), size);
                    }
                }
                inp.keymap = Some((f, fd, size));
            }
            E::Enter { serial, surface, .. } => {
                inp.last_serial = serial;
                inp.window = KbWin::In(surface.id().as_ptr() as usize);
                inp.refocus(&state.g, &state.shared);
            }
            E::Leave { serial, .. } => {
                inp.last_serial = serial;
                inp.window = KbWin::Out;
                inp.refocus(&state.g, &state.shared);
            }
            E::Key { serial, time, key, state: ks } => {
                inp.last_serial = serial;
                if inp.kb_focus.is_none() {
                    return;
                }
                let Some(ks) = wc_enum(ks).and_then(conv::<u32, wl_keyboard::KeyState>) else { return };
                for k in &inp.keyboards {
                    k.key(serial, time, key, ks);
                }
            }
            E::Modifiers { serial, mods_depressed, mods_latched, mods_locked, group } => {
                inp.last_serial = serial;
                inp.mods = [mods_depressed, mods_latched, mods_locked, group];
                if inp.kb_focus.is_some() {
                    for k in &inp.keyboards {
                        k.modifiers(serial, mods_depressed, mods_latched, mods_locked, group);
                    }
                }
            }
            E::RepeatInfo { rate, delay } => {
                inp.repeat = Some((rate, delay));
                for k in inp.keyboards.iter().filter(|k| k.version() >= 4) {
                    k.repeat_info(rate, delay);
                }
            }
            _ => {}
        }
    }
}

// --- The web host's seat -------------------------------------------------------------------------

impl ws::GlobalDispatch<wl_seat::WlSeat, ()> for State {
    fn bind(state: &mut Self, _: &ws::DisplayHandle, _: &ws::Client, r: ws::New<wl_seat::WlSeat>, _: &(), init: &mut ws::DataInit<'_, Self>) {
        let seat = init.init(r, ());
        seat.capabilities(state.input.caps());
        if seat.version() >= 2 {
            seat.name("seat0".into());
        }
        state.input.seats.push(seat);
    }
}

impl ws::Dispatch<wl_seat::WlSeat, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, _: &wl_seat::WlSeat, req: wl_seat::Request, _: &(), _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        match req {
            wl_seat::Request::GetPointer { id } => {
                let p = init.init(id, ());
                state.input.pointers.push(p);
            }
            wl_seat::Request::GetKeyboard { id } => {
                let k = init.init(id, ());
                let inp = &mut state.input;
                if let Some((f, fd, size)) = &inp.keymap
                    && let Some(f) = conv::<u32, wl_keyboard::KeymapFormat>(*f)
                {
                    k.keymap(f, fd.as_fd(), *size);
                }
                if let Some((rate, delay)) = inp.repeat
                    && k.version() >= 4
                {
                    k.repeat_info(rate, delay);
                }
                if let Some(s) = &inp.kb_focus {
                    k.enter(inp.last_serial, s, Vec::new());
                    k.modifiers(inp.last_serial, inp.mods[0], inp.mods[1], inp.mods[2], inp.mods[3]);
                }
                inp.keyboards.push(k);
            }
            wl_seat::Request::GetTouch { id } => {
                let t = init.init(id, ());
                state.input.touches.push(t);
            }
            _ => {}
        }
    }

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, s: &wl_seat::WlSeat, _: &()) {
        state.input.seats.retain(|x| x != s);
    }
}

impl ws::Dispatch<wl_pointer::WlPointer, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, p: &wl_pointer::WlPointer, req: wl_pointer::Request, _: &(), _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {
        let wl_pointer::Request::SetCursor { serial, surface, hotspot_x, hotspot_y } = req else { return };
        let inp = &state.input;
        if inp.ptr_focus.is_none() || serial != inp.ptr_serial {
            return;
        }
        let Some(real_ptr) = &inp.pointer else { return };
        let real = match &surface {
            None => None,
            Some(s) => {
                let Some(d) = s.data::<Surf>() else { return };
                let mut st = lock(&d.st);
                if !matches!(st.role, Role::None | Role::Cursor) || st.view.is_some() {
                    drop(st);
                    p.post_error(wl_pointer::Error::Role, "the cursor surface has another role");
                    return;
                }
                st.role = Role::Cursor;
                Some(d.real.clone())
            }
        };
        real_ptr.set_cursor(inp.ptr_serial, real.as_ref(), hotspot_x, hotspot_y);
    }

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, p: &wl_pointer::WlPointer, _: &()) {
        state.input.pointers.retain(|x| x != p);
    }
}

impl ws::Dispatch<wl_keyboard::WlKeyboard, ()> for State {
    fn request(_: &mut Self, _: &ws::Client, _: &wl_keyboard::WlKeyboard, _: wl_keyboard::Request, _: &(), _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {}

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, k: &wl_keyboard::WlKeyboard, _: &()) {
        state.input.keyboards.retain(|x| x != k);
    }
}

impl ws::Dispatch<wl_touch::WlTouch, ()> for State {
    fn request(_: &mut Self, _: &ws::Client, _: &wl_touch::WlTouch, _: wl_touch::Request, _: &(), _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {}

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, t: &wl_touch::WlTouch, _: &()) {
        state.input.touches.retain(|x| x != t);
    }
}

// --- Text input ----------------------------------------------------------------------------------

impl ws::GlobalDispatch<ts::zwp_text_input_manager_v3::ZwpTextInputManagerV3, ()> for State {
    fn bind(_: &mut Self, _: &ws::DisplayHandle, _: &ws::Client, r: ws::New<ts::zwp_text_input_manager_v3::ZwpTextInputManagerV3>, _: &(), init: &mut ws::DataInit<'_, Self>) {
        init.init(r, ());
    }
}

/// The real text input's link back.
#[derive(Default)]
pub struct TiLink(Mutex<Option<ts::zwp_text_input_v3::ZwpTextInputV3>>);

impl ws::Dispatch<ts::zwp_text_input_manager_v3::ZwpTextInputManagerV3, ()> for State {
    fn request(state: &mut Self, _: &ws::Client, _: &ts::zwp_text_input_manager_v3::ZwpTextInputManagerV3, req: ts::zwp_text_input_manager_v3::Request, _: &(), _: &ws::DisplayHandle, init: &mut ws::DataInit<'_, Self>) {
        let ts::zwp_text_input_manager_v3::Request::GetTextInput { id, .. } = req else { return };
        let (Some(m), Some(seat)) = (&state.g.text_input, &state.g.seat) else {
            init.init(id, None);
            return;
        };
        let real = m.get_text_input(seat, &state.qh, TiLink::default());
        let t = init.init(id, Some(real.clone()));
        if let Some(l) = real.data::<TiLink>() {
            *lock(&l.0) = Some(t.clone());
        }
        if state.input.ti_entered
            && let Some(f) = &state.input.kb_focus
        {
            t.enter(f);
        }
        state.input.text_inputs.push((t, real));
    }
}

impl ws::Dispatch<ts::zwp_text_input_v3::ZwpTextInputV3, Option<tc::zwp_text_input_v3::ZwpTextInputV3>> for State {
    fn request(state: &mut Self, _: &ws::Client, _: &ts::zwp_text_input_v3::ZwpTextInputV3, req: ts::zwp_text_input_v3::Request, real: &Option<tc::zwp_text_input_v3::ZwpTextInputV3>, _: &ws::DisplayHandle, _: &mut ws::DataInit<'_, Self>) {
        let Some(real) = real else { return };
        use ts::zwp_text_input_v3::Request as R;
        match req {
            R::Enable => real.enable(),
            R::Disable => real.disable(),
            R::SetSurroundingText { text, cursor, anchor } => real.set_surrounding_text(text, cursor, anchor),
            R::SetTextChangeCause { cause } => {
                if let Some(c) = conv_ws(cause) {
                    real.set_text_change_cause(c);
                }
            }
            R::SetContentType { hint, purpose } => {
                let hint = match hint {
                    ws::WEnum::Value(h) => h.bits(),
                    ws::WEnum::Unknown(u) => u,
                };
                if let Some(p) = conv_ws(purpose) {
                    real.set_content_type(tc::zwp_text_input_v3::ContentHint::from_bits_truncate(hint), p);
                }
            }
            R::SetCursorRectangle { x, y, width, height } => {
                let (dx, dy) = state.input.kb_offset(&state.shared);
                real.set_cursor_rectangle(x + dx, y + dy, width, height);
            }
            R::Commit => real.commit(),
            _ => {}
        }
    }

    fn destroyed(state: &mut Self, _: ws::backend::ClientId, t: &ts::zwp_text_input_v3::ZwpTextInputV3, real: &Option<tc::zwp_text_input_v3::ZwpTextInputV3>) {
        if let Some(r) = real {
            r.destroy();
        }
        state.input.text_inputs.retain(|(x, _)| x != t);
    }
}

fn conv_ws<A: Into<u32>, B: TryFrom<u32>>(v: ws::WEnum<A>) -> Option<B> {
    match v {
        ws::WEnum::Value(v) => conv(v),
        ws::WEnum::Unknown(_) => None,
    }
}

impl wc::Dispatch<tc::zwp_text_input_v3::ZwpTextInputV3, TiLink> for State {
    fn event(state: &mut Self, _: &tc::zwp_text_input_v3::ZwpTextInputV3, event: tc::zwp_text_input_v3::Event, link: &TiLink, _: &wc::Connection, _: &wc::QueueHandle<Self>) {
        use tc::zwp_text_input_v3::Event as E;
        let Some(t) = lock(&link.0).clone() else { return };
        match event {
            E::Enter { .. } => {
                state.input.ti_entered = true;
                if let Some(f) = &state.input.kb_focus {
                    t.enter(f);
                }
            }
            E::Leave { .. } => {
                state.input.ti_entered = false;
                if let Some(f) = &state.input.kb_focus {
                    t.leave(f);
                }
            }
            E::PreeditString { text, cursor_begin, cursor_end } => t.preedit_string(text, cursor_begin, cursor_end),
            E::CommitString { text } => t.commit_string(text),
            E::DeleteSurroundingText { before_length, after_length } => t.delete_surrounding_text(before_length, after_length),
            E::Done { serial } => t.done(serial),
            _ => {}
        }
    }
}

wc::delegate_noop!(State: ignore tc::zwp_text_input_manager_v3::ZwpTextInputManagerV3);

// --- control.input -------------------------------------------------------------------------------

/// `control.input` for view `n`, as the compositor would send it.
pub fn inject(state: &mut State, n: u32, ev: Inject) {
    let Some(child) = lock(&state.shared.views).get(&n).and_then(|s| s.child.clone()).filter(|c| c.is_alive()) else { return };
    let inp = &mut state.input;
    inp.last_serial = inp.last_serial.wrapping_add(1);
    let serial = inp.last_serial;
    let time = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() & 0xffff_ffff) as u32;
    let point = |x: f64, y: f64, inp: &mut Input| {
        if inp.ptr_focus.as_ref() != Some(&child) {
            if let Some(old) = inp.ptr_focus.take().filter(|c| c.is_alive()) {
                for p in &inp.pointers {
                    p.leave(serial, &old);
                }
            }
            for p in &inp.pointers {
                p.enter(serial, &child, x, y);
            }
            inp.ptr_focus = Some(child.clone());
            inp.ptr_serial = serial;
        }
        for p in &inp.pointers {
            p.motion(time, x, y);
        }
    };
    let frame = |inp: &Input| {
        for p in inp.pointers.iter().filter(|p| p.version() >= 5) {
            p.frame();
        }
    };
    match ev {
        Inject::Move(x, y) => {
            point(x, y, inp);
            frame(inp);
        }
        Inject::Down(x, y, b) | Inject::Up(x, y, b) => {
            let down = matches!(ev, Inject::Down(..));
            point(x, y, inp);
            let code = match b {
                2 => 0x112,
                3 => 0x111,
                8 => 0x113,
                9 => 0x114,
                _ => 0x110,
            };
            let bs = if down { wl_pointer::ButtonState::Pressed } else { wl_pointer::ButtonState::Released };
            for p in &inp.pointers {
                p.button(serial, time, code, bs);
            }
            frame(inp);
            if down {
                inp.press_serial = serial;
                inp.injected_held |= 1 << b.min(31);
                // An injected press gives the view the keys, as a real one does.
                inp.keys = Some(n);
                inp.focus(Some(child.clone()), &state.shared);
                state.up(Up::Pressed(n));
            } else {
                inp.injected_held &= !(1 << b.min(31));
            }
        }
        Inject::Wheel(x, y, dx, dy) => {
            point(x, y, inp);
            for p in inp.pointers.iter().filter(|p| p.version() >= 5) {
                p.axis_source(wl_pointer::AxisSource::Finger);
            }
            // GTK takes a tenth of an axis value as a step, which WebKit scrolls 50 px: a script's
            // positive delta scrolls toward the start, as Rune's wheel does.
            for p in &inp.pointers {
                if dy != 0.0 {
                    p.axis(time, wl_pointer::Axis::VerticalScroll, -dy / 5.0);
                }
                if dx != 0.0 {
                    p.axis(time, wl_pointer::Axis::HorizontalScroll, -dx / 5.0);
                }
            }
            frame(inp);
        }
        Inject::Touch(step) => {
            inp.set_touch(true);
            let t = match step {
                TouchStep::Down(id, x, y) => Touch::Down { serial, time, surface: Some(child.clone()), id, x, y },
                TouchStep::Motion(id, x, y) => Touch::Motion { time, id, x, y },
                TouchStep::Up(id) => Touch::Up { serial, time, id },
                TouchStep::Frame => Touch::Frame,
                TouchStep::Cancel => Touch::Cancel,
            };
            touch(state, t);
        }
        Inject::Key { code, press, shift, ctrl, alt } => {
            if inp.kb_focus.as_ref() != Some(&child) {
                inp.keys = Some(n);
                inp.focus(Some(child.clone()), &state.shared);
            }
            // The standard xkb modifier bits: Shift, Lock, Control, Mod1 (Alt).
            let depressed = u32::from(shift) | (u32::from(ctrl) << 2) | (u32::from(alt) << 3);
            for k in &inp.keyboards {
                k.modifiers(serial, depressed, 0, inp.mods[2], inp.mods[3]);
                k.key(serial, time, code, if press { wl_keyboard::KeyState::Pressed } else { wl_keyboard::KeyState::Released });
                if !press {
                    k.modifiers(serial, inp.mods[0], inp.mods[1], inp.mods[2], inp.mods[3]);
                }
            }
        }
    }
}
