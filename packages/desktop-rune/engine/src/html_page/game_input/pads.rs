//! Connected extended gamepads only, sampled from GameController on the window thread.
//! Never start discovery or subscribe to background input. No hardware IDs are exposed.
use super::{Duration, GameInput, Input, Instant, PageHost, Tx};
use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};

#[link(name = "GameController", kind = "framework")]
unsafe extern "C" {}

struct Pad {
    controller: Retained<AnyObject>,
    last: Option<[f64; 21]>,
}

#[derive(Default)]
pub(super) struct Pads {
    slots: Vec<Option<Pad>>,
    next: Option<Instant>,
}

impl Pads {
    pub(super) fn poll(&mut self, host: &PageHost, tx: &mut Tx) {
        let now = Instant::now();
        if self.next.is_none_or(|t| now >= t) {
            // SAFETY: +controllers returns an NSArray of GCController objects.
            // Keep controller identities alive across samples; all borrowed profile
            // objects below stay inside the pool with their owning controller.
            objc2::rc::autoreleasepool(|_| unsafe {
                let list: Retained<AnyObject> = msg_send![class!(GCController), controllers];
                let count: usize = msg_send![&*list, count];
                let mut attached = Vec::with_capacity(count);
                for i in 0..count {
                    let controller: Retained<AnyObject> = msg_send![&*list, objectAtIndex:i];
                    let profile: *mut AnyObject = msg_send![&*controller, extendedGamepad];
                    if !profile.is_null() {
                        attached.push((controller, profile));
                    }
                }
                for (i, slot) in self.slots.iter_mut().enumerate() {
                    if let Some(old) = slot
                        && !attached.iter().any(|(c, _)| std::ptr::eq(&**c, &*old.controller))
                    {
                        if old.last.is_some() {
                            host.input(Input::Game(GameInput::Pad { index: i as u32, values: None }));
                        }
                        *slot = None;
                    }
                }
                for (controller, profile) in attached {
                    let index = self
                        .slots
                        .iter()
                        .position(|p| p.as_ref().is_some_and(|p| std::ptr::eq(&*p.controller, &*controller)))
                        .or_else(|| self.slots.iter().position(Option::is_none))
                        .unwrap_or_else(|| {
                            self.slots.push(None);
                            self.slots.len() - 1
                        });
                    let pad = self.slots[index].get_or_insert(Pad { controller, last: None });
                    let values = sample(profile);
                    // Like a browser, expose a controller only after deliberate input.
                    if pad.last.is_none() && !values.iter().any(|v| v.abs() >= 0.5) {
                        continue;
                    }
                    if pad.last != Some(values) {
                        pad.last = Some(values);
                        host.input(Input::Game(GameInput::Pad { index: index as u32, values: Some(values.to_vec()) }));
                    }
                }
            });
            let ms = if self.slots.iter().any(Option::is_some) { 7 } else { 500 };
            self.next = Some(now + Duration::from_millis(ms));
        }
        if let Some(next) = self.next {
            tx.wake_after(next.saturating_duration_since(now));
        }
    }
}

// SAFETY: `p` is the controller's GCExtendedGamepad. Standard Gamepad layout:
// four axes (DOM y increases down), then 17 buttons including both analog triggers.
unsafe fn sample(p: *mut AnyObject) -> [f64; 21] {
    unsafe {
        let left: *mut AnyObject = msg_send![p, leftThumbstick];
        let right: *mut AnyObject = msg_send![p, rightThumbstick];
        let dpad: *mut AnyObject = msg_send![p, dpad];
        let value = |obj: *mut AnyObject| -> f64 {
            if obj.is_null() {
                return 0.;
            }
            let v: f32 = msg_send![obj, value];
            v as f64
        };
        [
            value(msg_send![left, xAxis]),
            -value(msg_send![left, yAxis]),
            value(msg_send![right, xAxis]),
            -value(msg_send![right, yAxis]),
            value(msg_send![p, buttonA]),
            value(msg_send![p, buttonB]),
            value(msg_send![p, buttonX]),
            value(msg_send![p, buttonY]),
            value(msg_send![p, leftShoulder]),
            value(msg_send![p, rightShoulder]),
            value(msg_send![p, leftTrigger]),
            value(msg_send![p, rightTrigger]),
            value(msg_send![p, buttonOptions]),
            value(msg_send![p, buttonMenu]),
            value(msg_send![p, leftThumbstickButton]),
            value(msg_send![p, rightThumbstickButton]),
            value(msg_send![dpad, up]),
            value(msg_send![dpad, down]),
            value(msg_send![dpad, left]),
            value(msg_send![dpad, right]),
            value(msg_send![p, buttonHome]),
        ]
    }
}
