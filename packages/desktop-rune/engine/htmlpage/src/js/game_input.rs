//! Games have one input target (the CSS-viewport canvas), not editable document nodes.
//! Reuse the page's event dispatch and JS sandbox, but don't send keys through Blitz's
//! focus/form driver or turn a mouse wheel into a scrolling animation.

use super::{call, host, mods};
use crate::host::{Button, GameControls, GameInput, Input};
use keyboard_types::Modifiers;
use std::cell::{Cell, RefCell};
use std::sync::{Arc, atomic::Ordering};
use stella_jsvm::{Module, Value};

thread_local! {
    static FOCUS: RefCell<Option<Arc<GameControls>>> = const { RefCell::new(None) };
    // Set around native dispatch only. Neither dispatchEvent nor a script setting
    // isTrusted to true can manufacture the gesture that authorizes pointer capture.
    static GESTURE: Cell<bool> = const { Cell::new(false) };
}

pub(super) fn natives(m: Module) -> Module {
    m.sync("isGame", |_, _| Ok(host::ctx().is_some_and(|c| c.game).into()))
        .sync("gameLock", |_, a| {
            let lock = a.bool(0)?;
            if lock && !GESTURE.replace(false) {
                return Ok(false.into());
            }
            let accepted = FOCUS.with_borrow(|focus| {
                let Some(control) = focus else { return false };
                control.lock.store(lock, Ordering::Release);
                true
            });
            if accepted {
                host::invalidate();
            }
            Ok(accepted.into())
        })
        .sync("gamepads", |_, _| {
            #[cfg(target_os = "macos")]
            FOCUS.with_borrow(|focus| {
                if let Some(control) = focus
                    && !control.pads.swap(true, Ordering::AcqRel)
                {
                    host::invalidate();
                }
            });
            Ok(cfg!(target_os = "macos").into())
        })
}

fn flags(m: u32) -> Value {
    mods(Modifiers::from_bits_truncate(m)).into()
}

pub(crate) fn dispatch(input: Input) {
    let primary = matches!(&input, Input::Down { button: Button::Left, .. } | Input::Up { button: Button::Left, .. });
    let args = match input {
        Input::Game(game) => match game {
            GameInput::Focus(next) => {
                let active = next.is_some();
                FOCUS.set(next);
                vec!["game".into(), "focus".into(), active.into()]
            }
            GameInput::Key { down, code, key, mods, repeat } => {
                vec!["game".into(), "key".into(), down.into(), code.into(), key.into(), flags(mods), repeat.into()]
            }
            GameInput::Lock(on) => vec!["game".into(), "lock".into(), on.into()],
            GameInput::Motion { dx, dy, mods } => {
                vec!["game".into(), "relative".into(), (dx as f64).into(), (dy as f64).into(), flags(mods)]
            }
            GameInput::Cancel => vec!["game".into(), "cancel".into()],
            GameInput::Pad { index, values } => {
                vec!["game".into(), "pad".into(), index.into(), values.map(Value::F64Array).into()]
            }
        },
        Input::Down { x, y, button, buttons, mods } | Input::Up { x, y, button, buttons, mods } => {
            let b = match button {
                Button::Left => 0.,
                Button::Middle => 1.,
                Button::Right => 2.,
            };
            let kind = if matches!(input, Input::Down { .. }) { "down" } else { "up" };
            vec![
                "game".into(),
                kind.into(),
                (x as f64).into(),
                (y as f64).into(),
                Value::Number(b),
                (buttons as u32).into(),
                flags(mods),
            ]
        }
        Input::Move { x, y, buttons, mods } => {
            vec!["game".into(), "move".into(), (x as f64).into(), (y as f64).into(), (buttons as u32).into(), flags(mods)]
        }
        Input::Wheel { x, y, dx, dy, mods, .. } => {
            vec!["game".into(), "wheel".into(), (x as f64).into(), (y as f64).into(), dx.into(), dy.into(), flags(mods)]
        }
        Input::Leave => vec!["game".into(), "leave".into()],
        Input::Key { .. } | Input::Paste(_) => return,
    };
    GESTURE.set(primary);
    call(args);
    GESTURE.set(false);
}
