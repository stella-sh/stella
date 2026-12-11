//! `control.input` events aimed at a shown native webview on Linux: Rune's injected input never
//! reaches an OS view, so pointer events on a view's shown area, and keys while an injected press
//! last landed in one, go to the view's page through its display as the compositor would deliver
//! them, without moving the real pointer or taking the system's focus. Keys are a US layout's.
//! Everything else goes on to Rune.

use std::cell::Cell;

use serde_json::Value;

use crate::webview;

/// What one view gets, at `t` seconds from now, in its own points.
#[derive(Clone, Debug)]
enum Ev {
    Move(f32, f32),
    Down(f32, f32, u32),
    Up(f32, f32, u32),
    Wheel(f32, f32, f32, f32),
    Key { name: String, mods: Mods, press: bool },
}

#[derive(Clone, Copy, Debug, Default)]
struct Mods {
    shift: bool,
    ctrl: bool,
    alt: bool,
}

struct Step {
    t: f64,
    view: u32,
    ev: Ev,
}

thread_local! {
    /// The view an injected press last landed in, which then takes injected keys.
    static FOCUS: Cell<Option<u32>> = const { Cell::new(None) };
}

fn button(e: &Value) -> u32 {
    match e["button"].as_str() {
        Some("middle") => 2,
        Some("secondary") => 3,
        Some("back") => 8,
        Some("forward") => 9,
        _ => 1,
    }
}

fn mods(e: &Value) -> Mods {
    let flag = |k: &str| e[k].as_bool().unwrap_or(false);
    Mods { shift: flag("shift"), ctrl: flag("ctrl") || (flag("cmd") && !cfg!(target_os = "macos")), alt: flag("alt") }
}

/// Takes from `events` (a `control.input` script) those aimed at `window`'s webviews, sends them
/// to the views, and returns the rest for Rune.
pub fn route(window: u32, events: Vec<Value>) -> Vec<Value> {
    let mut rest = Vec::new();
    let mut steps: Vec<Step> = Vec::new();
    let mut pressed: Option<(u32, [f32; 4], f32, f32)> = None;
    let mut last: Option<(f32, f32)> = None;
    for e in events {
        let t = e["t"].as_f64().unwrap_or(0.0);
        let ty = e["type"].as_str().unwrap_or("tap");
        let xy = match (e["x"].as_f64(), e["y"].as_f64()) {
            (Some(x), Some(y)) if e["key"].is_null() => Some((x as f32, y as f32)),
            _ => None,
        };
        if let Some(p) = xy {
            last = Some(p);
        }
        let hit = xy.and_then(|(x, y)| webview::at(window, x, y));
        let local = |r: [f32; 4], (x, y): (f32, f32)| (x - r[0], y - r[1]);
        let mut push = |t: f64, view: u32, ev: Ev| steps.push(Step { t, view, ev });
        match ty {
            "tap" | "click" | "down" | "double-click" | "double-tap" | "triple-click" | "secondary-click" | "drag" if hit.is_some() => {
                let Some(((n, r), p)) = hit.zip(xy) else { continue };
                let (x, y) = local(r, p);
                let b = if ty == "secondary-click" { 3 } else { button(&e) };
                FOCUS.set(Some(n));
                push(t, n, Ev::Move(x, y));
                match ty {
                    "down" => pressed = Some((n, r, x, y)),
                    "drag" => {
                        let (dx, dy) = (e["dx"].as_f64().unwrap_or(0.0) as f32, e["dy"].as_f64().unwrap_or(0.0) as f32);
                        let dur = e["dur"].as_f64().unwrap_or(0.3).max(0.01);
                        push(t, n, Ev::Down(x, y, b));
                        let steps_n = (dur * 120.0).ceil() as usize;
                        for s in 1..=steps_n {
                            let f = s as f32 / steps_n as f32;
                            let f = f * f * (3.0 - 2.0 * f);
                            push(t + dur * s as f64 / steps_n as f64, n, Ev::Move(x + dx * f, y + dy * f));
                        }
                        push(t + dur + 0.02, n, Ev::Up(x + dx, y + dy, b));
                    }
                    _ => {
                        let presses = match ty {
                            "double-click" | "double-tap" => 2,
                            "triple-click" => 3,
                            _ => 1,
                        };
                        let hold = e["hold"].as_f64().unwrap_or(if presses > 1 { 0.06 } else { 0.08 });
                        let gap = e["gap"].as_f64().unwrap_or(0.15).max(hold + 0.01);
                        for k in 0..presses {
                            let start = t + gap * f64::from(k);
                            push(start, n, Ev::Down(x, y, b));
                            push(start + hold, n, Ev::Up(x, y, b));
                        }
                    }
                }
            }
            "up" if pressed.is_some() => {
                let Some((n, r, px, py)) = pressed.take() else { continue };
                let (x, y) = xy.map(|p| local(r, p)).unwrap_or((px, py));
                push(t, n, Ev::Up(x, y, button(&e)));
            }
            "move" if hit.is_some() || pressed.is_some() => {
                let (n, r) = match (pressed, hit) {
                    (Some((n, r, ..)), _) => (n, r),
                    (None, Some(h)) => h,
                    (None, None) => continue,
                };
                let Some(p) = xy else { continue };
                let (x, y) = local(r, p);
                push(t, n, Ev::Move(x, y));
            }
            "wheel" | "scroll" if hit.is_some() || (xy.is_none() && last.and_then(|(x, y)| webview::at(window, x, y)).is_some()) => {
                let Some(((n, r), p)) = hit.zip(xy).or_else(|| last.and_then(|p| webview::at(window, p.0, p.1).map(|h| (h, p)))) else { continue };
                let (x, y) = local(r, p);
                let (dx, dy) = (e["dx"].as_f64().unwrap_or(0.0) as f32, e["dy"].as_f64().unwrap_or(0.0) as f32);
                push(t, n, Ev::Move(x, y));
                if ty == "wheel" {
                    push(t, n, Ev::Wheel(x, y, dx, dy));
                } else {
                    let dur = e["dur"].as_f64().unwrap_or(0.2).max(0.01);
                    let steps_n = (dur * 120.0).ceil() as usize;
                    let mut prev = (0.0, 0.0);
                    for s in 1..=steps_n {
                        let f = s as f32 / steps_n as f32;
                        let f = f * (2.0 - f);
                        push(t + dur * s as f64 / steps_n as f64, n, Ev::Wheel(x, y, dx * f - prev.0, dy * f - prev.1));
                        prev = (dx * f, dy * f);
                    }
                }
            }
            "type" | "key" | "key-up" if FOCUS.get().is_some() && e["key"].is_null() => {
                let Some(n) = FOCUS.get() else { continue };
                if ty == "type" {
                    let every = e["every"].as_f64().unwrap_or(0.035);
                    for (k, c) in e["text"].as_str().unwrap_or("").chars().enumerate() {
                        let at = t + every * k as f64;
                        let name = c.to_string();
                        push(at, n, Ev::Key { name: name.clone(), mods: Mods::default(), press: true });
                        push(at, n, Ev::Key { name, mods: Mods::default(), press: false });
                    }
                } else {
                    let name = e["name"].as_str().unwrap_or("").to_owned();
                    let m = mods(&e);
                    if ty == "key" {
                        push(t, n, Ev::Key { name: name.clone(), mods: m, press: true });
                    }
                    push(t, n, Ev::Key { name, mods: m, press: false });
                }
            }
            _ => {
                let press = matches!(ty, "tap" | "click" | "down" | "double-click" | "double-tap" | "triple-click" | "secondary-click" | "secondary-down" | "drag");
                if press && xy.is_some() || !e["key"].is_null() && press {
                    FOCUS.set(None);
                }
                rest.push(e);
            }
        }
    }
    if !steps.is_empty() {
        platform::send(steps);
    }
    rest
}

/// Forgets a closed view.
/// The view moved to node `to` (a remount kept it).
pub fn rekey(from: u32, to: u32) {
    if FOCUS.get() == Some(from) {
        FOCUS.set(Some(to));
    }
}

pub fn forget(n: u32) {
    if FOCUS.get() == Some(n) {
        FOCUS.set(None);
    }
}

mod platform {
    //! Seat events from the web host's display (`crate::nest`), as the compositor would send
    //! them to the page's surface: trusted DOM events, click counts, focus and keys.
    use std::time::{Duration, Instant};

    use crate::nest::Inject;

    use super::{Ev, Step};

    pub fn send(steps: Vec<Step>) {
        let now = Instant::now();
        for (k, step) in steps.into_iter().enumerate() {
            // Steps due together keep their order.
            let due = now + Duration::from_secs_f64(step.t.max(0.0) + k as f64 * 1e-6);
            let z = crate::webview::zoom_of(step.view);
            let at = |x: f32, y: f32| (f64::from(x * z), f64::from(y * z));
            let ev = match &step.ev {
                Ev::Move(x, y) => {
                    let (x, y) = at(*x, *y);
                    Inject::Move(x, y)
                }
                Ev::Down(x, y, b) => {
                    let (x, y) = at(*x, *y);
                    Inject::Down(x, y, *b)
                }
                Ev::Up(x, y, b) => {
                    let (x, y) = at(*x, *y);
                    Inject::Up(x, y, *b)
                }
                Ev::Wheel(x, y, dx, dy) => {
                    let (x, y) = at(*x, *y);
                    Inject::Wheel(x, y, f64::from(*dx), f64::from(*dy))
                }
                Ev::Key { name, mods, press, .. } => {
                    let Some((code, shifted)) = key(name) else { continue };
                    Inject::Key { code, press: *press, shift: mods.shift || shifted, ctrl: mods.ctrl, alt: mods.alt }
                }
            };
            crate::webview::inject(step.view, due, ev);
        }
    }

    /// The evdev code for a script key name (DOM names, or one character on a US layout), and
    /// whether it takes Shift.
    fn key(name: &str) -> Option<(u32, bool)> {
        let named = match name {
            "Enter" | "Return" => 28,
            "Tab" => 15,
            "Escape" => 1,
            "Backspace" => 14,
            "Delete" => 111,
            "ArrowLeft" | "Left" => 105,
            "ArrowRight" | "Right" => 106,
            "ArrowUp" | "Up" => 103,
            "ArrowDown" | "Down" => 108,
            "Home" => 102,
            "End" => 107,
            "PageUp" => 104,
            "PageDown" => 109,
            "Space" | " " => 57,
            _ => {
                let mut chars = name.chars();
                let c = chars.next()?;
                if chars.next().is_some() {
                    return None;
                }
                return char_key(c);
            }
        };
        Some((named, false))
    }

    fn char_key(c: char) -> Option<(u32, bool)> {
        const LETTERS: [u32; 26] = [30, 48, 46, 32, 18, 33, 34, 35, 23, 36, 37, 38, 50, 49, 24, 25, 16, 19, 31, 20, 22, 47, 17, 45, 21, 44];
        const DIGITS: [u32; 10] = [11, 2, 3, 4, 5, 6, 7, 8, 9, 10];
        if c.is_ascii_lowercase() {
            return Some((LETTERS[(c as u8 - b'a') as usize], false));
        }
        if c.is_ascii_uppercase() {
            return Some((LETTERS[(c as u8 - b'A') as usize], true));
        }
        if c.is_ascii_digit() {
            return Some((DIGITS[(c as u8 - b'0') as usize], false));
        }
        Some(match c {
            '`' => (41, false),
            '-' => (12, false),
            '=' => (13, false),
            '[' => (26, false),
            ']' => (27, false),
            '\\' => (43, false),
            ';' => (39, false),
            '\'' => (40, false),
            ',' => (51, false),
            '.' => (52, false),
            '/' => (53, false),
            ' ' => (57, false),
            '\n' => (28, false),
            '\t' => (15, false),
            '~' => (41, true),
            '!' => (2, true),
            '@' => (3, true),
            '#' => (4, true),
            '$' => (5, true),
            '%' => (6, true),
            '^' => (7, true),
            '&' => (8, true),
            '*' => (9, true),
            '(' => (10, true),
            ')' => (11, true),
            '_' => (12, true),
            '+' => (13, true),
            '{' => (26, true),
            '}' => (27, true),
            '|' => (43, true),
            ':' => (39, true),
            '"' => (40, true),
            '<' => (51, true),
            '>' => (52, true),
            '?' => (53, true),
            _ => return None,
        })
    }
}
