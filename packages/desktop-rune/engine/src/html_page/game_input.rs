//! Rune already routes physical key transitions to the focused element, and owns
//! the per-window mouse grab. Never install a keyboard monitor or a global cursor hook.
use super::{PAGES, Slot, Win, bit, button, mods, press, with_slot};
use rune::{El, KeyEvent, Phase, PhysicalInput, PointerButton, PointerMode, Tx};
use std::collections::HashMap;
use std::sync::{Arc, atomic::Ordering};
use std::time::{Duration, Instant};
use stella_htmlpage::{
    Input, PageHost, WheelKind, WheelPhase,
    host::{GameControls, GameInput},
};

#[cfg(target_os = "macos")]
mod pads;

#[derive(Default)]
pub(super) struct State {
    focus: Option<Arc<GameControls>>,
    keys: HashMap<String, String>,
    buttons: u8,
    position: [f32; 2],
    primary: Option<Instant>,
    requested: Option<Instant>,
    locked: bool,
    #[cfg(target_os = "macos")]
    pads: pads::Pads,
}

impl State {
    fn activate(&mut self, host: &PageHost) {
        if self.focus.is_none() {
            self.focus = Some(Arc::default());
            host.input(Input::Game(GameInput::Focus(self.focus.clone())));
        }
    }

    pub(super) fn blur(&mut self, host: &PageHost) {
        if self.focus.is_some() {
            *self = Self::default();
            host.input(Input::Game(GameInput::Focus(None)));
        }
    }

    fn button(&mut self, host: &PageHost, b: PointerButton, down: bool, mods: u32) {
        let mask = bit(b);
        if mask == 0 || (self.buttons & mask != 0) == down {
            return;
        }
        self.buttons ^= mask;
        let [x, y] = self.position;
        let button = button(b);
        let buttons = self.buttons;
        if down && b == PointerButton::Primary && !self.locked {
            self.primary = Some(Instant::now());
        }
        host.input(if down { Input::Down { x, y, button, buttons, mods } } else { Input::Up { x, y, button, buttons, mods } });
    }

    /// Ask Rune on the window thread, and report success only after the platform
    /// actually locked. Confined is not a lock: the cursor can reach other controls.
    fn pointer(&mut self, host: &PageHost, tx: &mut Tx, focused: bool) -> (bool, usize) {
        let Some(control) = &self.focus else { return (false, 0) };
        let wants = control.lock.load(Ordering::Acquire);
        if !wants && self.requested.is_none() {
            return (false, 0);
        }
        let granted = tx.pointer_mode() == PointerMode::locked();
        let fresh = self.primary.is_some_and(|t| t.elapsed() < Duration::from_secs(2));
        let timeout = self.requested.is_some_and(|t| t.elapsed() > Duration::from_millis(250));
        if !wants || !focused || (self.requested.is_none() && !fresh) || (!granted && (self.locked || timeout)) {
            control.lock.store(false, Ordering::Release);
            self.requested = None;
            self.primary = None;
            if self.locked {
                self.buttons = 0;
            }
            self.locked = false;
            host.input(Input::Game(GameInput::Lock(false)));
            return (false, 0);
        }
        self.requested.get_or_insert_with(Instant::now);
        tx.wake_after(Duration::from_millis(16));
        if !granted {
            return (true, 0);
        }
        if !self.locked {
            self.locked = true;
            host.input(Input::Game(GameInput::Lock(true)));
        }
        let mods = mods(tx);
        let [dx, dy] = tx.take_raw_pointer_motion();
        if dx != 0. || dy != 0. {
            host.input(Input::Game(GameInput::Motion { dx, dy, mods }));
        }
        let mut presses = 0;
        for event in tx.take_raw_pointer_buttons() {
            if event.pressed && event.button == PointerButton::Primary {
                presses += 1;
            }
            self.button(host, event.button, event.pressed, mods);
        }
        (true, presses)
    }
}

/// Run even when a game has just unmounted: no stale grab may carry over to the
/// next tab. The window is also released immediately on FocusLost and Escape.
pub(super) fn poll(window: u32, tx: &mut Tx) {
    let mut lock = false;
    let mut presses = None;
    PAGES.with_borrow_mut(|pages| {
        for (&n, slot) in pages.iter_mut() {
            if slot.window != Some(window) || slot.input.focus.is_none() {
                continue;
            }
            let Some(host) = slot.host.as_ref() else { continue };
            let (focused, target) = crate::engine::read(|e| {
                let focused = e.windows.get(&window).is_some_and(|w| w.focused);
                let target =
                    e.tree.get(n).is_some_and(|node| tx.focused() == Some(crate::view::rune_key(n, &node.props).as_str()));
                (focused, target)
            });
            if !target || !tx.window_visible() || !interactive(slot) {
                slot.input.blur(host);
                continue;
            }
            #[cfg(target_os = "macos")]
            if focused && slot.input.focus.as_ref().is_some_and(|c| c.pads.load(Ordering::Acquire)) {
                slot.input.pads.poll(host, tx);
            }
            let (wants_lock, primary) = slot.input.pointer(host, tx, focused);
            lock |= wants_lock;
            if primary > 0 {
                presses = Some((n, primary));
            }
        }
    });
    if lock {
        tx.set_pointer_mode(PointerMode::locked());
    } else if tx.pointer_mode() != PointerMode::FREE {
        tx.set_pointer_mode(PointerMode::FREE);
    }
    if let Some((n, count)) = presses {
        for _ in 0..count {
            press(n, tx);
        }
    }
}

fn interactive(s: &Slot) -> bool {
    s.game && !s.still && s.shows(Instant::now())
}

fn surface(n: u32, f: impl FnOnce(&mut State, &PageHost)) -> bool {
    with_slot(n, |s| {
        if !interactive(s) {
            return false;
        }
        let Some(h) = s.host.as_ref() else { return false };
        f(&mut s.input, h);
        true
    })
    .unwrap_or(false)
}

fn blur(n: u32, tx: &mut Tx) {
    with_slot(n, |s| {
        if let Some(host) = &s.host {
            if s.input.requested.is_some() {
                tx.set_pointer_mode(PointerMode::FREE);
            }
            s.input.blur(host);
        }
    });
}

fn key(n: u32, code: String, mut key: String, down: bool, repeat: bool, tx: &mut Tx) -> bool {
    let modifier = matches!(key.as_str(), "Shift" | "Control" | "Alt" | "Meta" | "CapsLock" | "Fn");
    let escape = code == "Escape";
    if !escape && (tx.key_fallback().is_some() || (down && !modifier && tx.mods().cmd)) {
        return false;
    }
    let mut consumed = false;
    let mut notify = false;
    surface(n, |s, host| {
        let mut repeating = repeat;
        if down {
            if repeat && !s.keys.contains_key(&code) {
                return;
            }
            s.activate(host);
            repeating |= s.keys.insert(code.clone(), key.clone()).is_some();
            notify = !modifier && !repeating && !escape;
        } else {
            let Some(old) = s.keys.remove(&code) else { return };
            key = old;
        }
        consumed = true;
        host.input(Input::Game(GameInput::Key { down, key, code, mods: mods(tx), repeat: repeating }));
        if escape && down {
            // Invalidate the whole channel, including a click still queued in Hermes.
            tx.set_pointer_mode(PointerMode::FREE);
            s.blur(host);
        }
    });
    if notify {
        press(n, tx);
    }
    consumed
}

fn physical(n: u32, ev: &PhysicalInput, tx: &mut Tx) -> bool {
    let PhysicalInput::Key { key: physical, pressed, repeat, text, mods, .. } = ev else {
        if matches!(ev, PhysicalInput::FocusLost) {
            blur(n, tx);
        }
        return false;
    };
    // Rune exposes winit's physical KeyCode. Names follow UI Events, except Super.
    // Preserve the platform text (including non-US keyboard layouts) separately.
    let code = format!("{physical:?}").replace("Super", "Meta");
    let key_name = match code.as_str() {
        "ShiftLeft" | "ShiftRight" => "Shift".into(),
        "AltLeft" | "AltRight" => "Alt".into(),
        "ControlLeft" | "ControlRight" => "Control".into(),
        "MetaLeft" | "MetaRight" => "Meta".into(),
        "Space" => " ".into(),
        "NumpadEnter" => "Enter".into(),
        // AppKit can supply private-use characters for the navigation/function keys.
        "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" | "Home" | "End" | "PageUp" | "PageDown" | "Delete" | "Insert" => {
            code.clone()
        }
        _ if code.starts_with('F') && code[1..].parse::<u8>().is_ok() => code.clone(),
        _ => text.as_ref().filter(|s| !s.is_empty() && !s.chars().any(char::is_control)).cloned().unwrap_or_else(|| {
            if let Some(c) = code.strip_prefix("Key") {
                if mods.shift { c.into() } else { c.to_ascii_lowercase() }
            } else if let Some(c) = code.strip_prefix("Digit") {
                c.into()
            } else {
                code.clone()
            }
        }),
    };
    key(n, code, key_name, *pressed, *repeat, tx)
}

// Rune can also supply a logical-only key (IME, accessibility or control input).
fn logical(n: u32, ev: &KeyEvent, down: bool, tx: &mut Tx) -> bool {
    if ev.is_command_chord() {
        return false;
    }
    let Some(name) = crate::keys::name(&ev.key) else { return false };
    let code = match name.as_str() {
        " " => "Space".into(),
        _ if name.len() == 1 && name.as_bytes()[0].is_ascii_alphabetic() => format!("Key{}", name.to_ascii_uppercase()),
        _ if name.len() == 1 && name.as_bytes()[0].is_ascii_digit() => format!("Digit{name}"),
        _ => name.clone(),
    };
    key(n, code, name, down, tx.key_repeat(), tx)
}

pub(super) fn install(page: El, n: u32, focus_key: String) -> El {
    page.focusable(true)
        .on_physical_input(move |_: &mut Win, ev, tx| physical(n, ev, tx))
        .on_key(move |_: &mut Win, ev, tx| logical(n, ev, true, tx))
        .on_key_up(move |_: &mut Win, ev, tx| logical(n, ev, false, tx))
        .pointer_buttons([PointerButton::Secondary, PointerButton::Middle])
        .on_pointer_move_local(move |_: &mut Win, ev, tx| {
            if ev.pressing {
                return;
            }
            surface(n, |s, host| {
                if s.locked {
                    return;
                }
                s.position = [ev.x, ev.y];
                host.input(Input::Move { x: ev.x, y: ev.y, buttons: s.buttons, mods: mods(tx) });
            });
        })
        .on_drag(move |_: &mut Win, d, tx| {
            let b = tx.button();
            let mut notify = false;
            surface(n, |s, host| {
                // Rune cancels the original drag when switching to raw buttons;
                // the hardware release will still come through the raw queue.
                if s.locked || tx.pointer_mode() == PointerMode::locked() {
                    return;
                }
                s.position = [d.x, d.y];
                match d.phase {
                    Phase::Down => {
                        tx.focus(focus_key.clone(), false);
                        s.activate(host);
                        notify = b == PointerButton::Primary;
                        s.button(host, b, true, mods(tx));
                    }
                    Phase::Move => host.input(Input::Move { x: d.x, y: d.y, buttons: s.buttons, mods: mods(tx) }),
                    Phase::Up if d.cancelled() => {
                        s.buttons = 0;
                        s.primary = None;
                        host.input(Input::Game(GameInput::Cancel));
                        if d.escaped() {
                            s.blur(host);
                            tx.set_pointer_mode(PointerMode::FREE);
                        }
                    }
                    Phase::Up => s.button(host, b, false, mods(tx)),
                }
            });
            if notify {
                press(n, tx);
            }
        })
        .on_hover_change(move |_: &mut Win, inside, _| {
            if !inside {
                surface(n, |s, h| {
                    if !s.locked {
                        h.input(Input::Leave);
                    }
                });
            }
        })
        .on_wheel(move |_: &mut Win, w, tx| {
            surface(n, |_, h| {
                h.input(Input::Wheel {
                    x: w.x,
                    y: w.y,
                    dx: -w.dx as f64,
                    dy: -w.dy as f64,
                    mods: mods(tx),
                    kind: WheelKind::Unknown,
                    phase: WheelPhase::Moved,
                })
            })
        })
}
