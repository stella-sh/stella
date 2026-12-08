//! `<htmlpage>`: an HTML document drawn natively (stella-htmlpage: Blitz, vello_cpu, Hermes for its
//! scripts) as a pixel surface in Rune's own frame, instead of an OS WebView. The page opens once the
//! element has a size; a page the engine can't draw (refused by the check, or failing while it loads)
//! is reported as `pageState` `{ state: "fallback", reason }` and the UI shows it in a `<webview>`.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

use rune::{El, KeyEvent, PointerButton, Tx, el};
use serde_json::{Value, json};
use stella_htmlpage::{Button, Embed, Input, Open, PageHost, PageState};

use crate::engine::Engine;
use crate::props::Props;
use crate::windows::Win;

struct Slot {
    key: u64,
    host: Option<PageHost>,
    pixels: rune::Pixels,
    size: (u32, u32, f32),
    /// The document and where it resolves its links, until it opens.
    doc: Option<(String, Option<String>, bool)>,
    refused: bool,
}

thread_local! {
    static PAGES: RefCell<HashMap<u32, Slot>> = RefCell::new(HashMap::new());
}

pub fn forget(n: u32) {
    let slot = PAGES.with(|m| m.borrow_mut().remove(&n));
    drop(slot);
}

fn event(n: u32, state: Value) {
    let mut v = json!({ "t": "ev", "n": n, "e": "pageState", "seq": 0, "at": crate::metrics::epoch_ms() });
    if let (Some(o), Value::Object(extra)) = (v.as_object_mut(), state) {
        o.extend(extra);
    }
    crate::windows::send_any_thread(v);
}

fn key_of(html: &str, base: Option<&str>, dark: bool) -> u64 {
    let mut h = xxhash_rust::xxh3::Xxh3::new();
    h.update(html.as_bytes());
    h.update(base.unwrap_or("").as_bytes());
    h.update(&[dark as u8]);
    h.digest()
}

fn open(n: u32, slot: &mut Slot) {
    let Some((html, base, dark)) = slot.doc.take() else { return };
    let html = if html.is_empty() { base.as_deref().and_then(stella_htmlpage::net::read_file_url).unwrap_or_default() } else { html };
    let (width, height, scale) = slot.size;
    let pixels = slot.pixels.clone();
    let embed = Embed {
        frame: Arc::new(move |w, h, rgba| pixels.set(w, h, rgba)),
        state: Arc::new(move |s| match s {
            PageState::Painted { first: true, ms } => event(n, json!({ "state": "painted", "ms": ms })),
            PageState::Painted { .. } | PageState::Cursor(_) => {}
            PageState::Fallback(reason) => event(n, json!({ "state": "fallback", "reason": reason })),
            PageState::Navigate(url) => event(n, json!({ "state": "navigate", "url": url })),
        }),
        custom: None,
        remote: true,
        clipboard: None,
    };
    match PageHost::open(Open { html, base_url: base, width, height, scale, dark }, embed) {
        Ok(host) => slot.host = Some(host),
        Err(reasons) => {
            slot.refused = true;
            event(n, json!({ "state": "fallback", "reason": reasons.join(", ") }));
        }
    }
}

fn with_slot<R>(n: u32, f: impl FnOnce(&mut Slot) -> R) -> Option<R> {
    PAGES.with(|m| m.borrow_mut().get_mut(&n).map(f))
}

fn send(n: u32, input: Input) {
    with_slot(n, |s| {
        if let Some(h) = &s.host {
            h.input(input);
        }
    });
}

fn mods(tx: &Tx) -> u32 {
    let m = tx.mods();
    let mut bits = 0;
    // keyboard-types Modifiers: ALT 0x1, CONTROL 0x8, META 0x40, SHIFT 0x200
    if m.alt {
        bits |= 0x1;
    }
    if m.ctrl {
        bits |= 0x8;
    }
    if m.logo {
        bits |= 0x40;
    }
    if m.shift {
        bits |= 0x200;
    }
    bits
}

fn button(b: PointerButton) -> Button {
    match b {
        PointerButton::Secondary => Button::Right,
        PointerButton::Middle => Button::Middle,
        _ => Button::Left,
    }
}

fn bit(b: PointerButton) -> u8 {
    match b {
        PointerButton::Primary => 1,
        PointerButton::Secondary => 2,
        PointerButton::Middle => 4,
        _ => 0,
    }
}

fn key(n: u32, down: bool, ev: &KeyEvent, tx: &Tx) -> bool {
    let text = match &ev.key {
        rune::Key::Text(t) if !ev.is_command_chord() => Some(t.clone()),
        _ => None,
    };
    let Some(name) = crate::keys::name(&ev.key).or_else(|| text.clone()) else { return false };
    let key = match name.as_str() {
        "Space" => " ".to_owned(),
        _ => name,
    };
    send(n, Input::Key { down, key, text, mods: mods(tx), repeat: false });
    true
}

pub fn build(_eng: &Engine, n: u32, p: &Props) -> El {
    let focus_key = crate::view::rune_key(n, p);
    let html = p.html.clone().unwrap_or_default();
    let base = p.url.clone();
    let dark = p.dark.unwrap_or(false);
    let k = key_of(&html, base.as_deref(), dark);
    let pixels = PAGES.with(|m| {
        let mut m = m.borrow_mut();
        let slot = m.entry(n).or_insert_with(|| Slot { key: 0, host: None, pixels: rune::Pixels::new(), size: (0, 0, 1.0), doc: None, refused: false });
        if slot.key != k {
            slot.key = k;
            slot.host = None;
            slot.refused = false;
            slot.doc = Some((html, base, dark));
            if slot.size.0 > 0 {
                open(n, slot);
            }
        }
        slot.pixels.clone()
    });
    el().pixels(&pixels)
        .on_layout_tx(move |s: &mut Win, r: [f32; 4], _tx: &mut Tx| {
            let scale = crate::engine::read(|e| e.windows.get(&s.node).and_then(|w| w.handle.as_ref()?.scale())).unwrap_or(1.0) as f32;
            let (w, h) = ((r[2] * scale).round().max(1.0) as u32, (r[3] * scale).round().max(1.0) as u32);
            with_slot(n, |slot| {
                if slot.size == (w, h, scale) {
                    return;
                }
                slot.size = (w, h, scale);
                match &slot.host {
                    Some(host) => host.resize(w, h, scale, false),
                    None if !slot.refused => open(n, slot),
                    None => {}
                }
            });
        })
        .pointer_buttons([PointerButton::Secondary, PointerButton::Middle])
        .on_pointer_move_local(move |_s: &mut Win, ev: rune::PointerEvent, tx: &mut Tx| {
            if !ev.pressing {
                send(n, Input::Move { x: ev.x, y: ev.y, buttons: 0, mods: mods(tx) });
            }
        })
        .on_drag(move |_s: &mut Win, d: &mut rune::Drag, tx: &mut Tx| {
            let b = tx.button();
            let m = mods(tx);
            match d.phase {
                rune::Phase::Down => {
                    tx.focus(focus_key.clone(), false);
                    send(n, Input::Down { x: d.x, y: d.y, button: button(b), buttons: bit(b), mods: m });
                }
                rune::Phase::Move => send(n, Input::Move { x: d.x, y: d.y, buttons: bit(b), mods: m }),
                rune::Phase::Up => send(n, Input::Up { x: d.x, y: d.y, button: button(b), buttons: 0, mods: m }),
            }
        })
        .on_hover_change(move |_s: &mut Win, inside: bool, _tx: &mut Tx| {
            if !inside {
                send(n, Input::Leave);
            }
        })
        .on_wheel(move |_s: &mut Win, w: rune::WheelEvent, tx: &mut Tx| {
            let (dx, dy) = match w.lines.filter(|_| !w.precise) {
                Some((lx, ly)) => (lx as f64 * 40.0, ly as f64 * 40.0),
                None => (w.dx as f64, w.dy as f64),
            };
            send(n, Input::Wheel { x: w.x, y: w.y, dx: -dx, dy: -dy, mods: mods(tx) });
            true
        })
        .focusable(true)
        .on_key(move |_s: &mut Win, ev: &KeyEvent, tx: &mut Tx| key(n, true, ev, tx))
        .on_key_up(move |_s: &mut Win, ev: &KeyEvent, tx: &mut Tx| key(n, false, ev, tx))
}