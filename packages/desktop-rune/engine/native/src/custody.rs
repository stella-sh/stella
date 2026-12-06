//! Native handles that outlive a hibernated host VM: listeners and held WebSockets keep running while no VM exists,
//! their events wait here in order and wake the host, and the next VM generation adopts them and gets the events.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use crate::events::{Event, Sink, SinkRef, SinkSlot};

type Wake = Box<dyn Fn(&'static str) + Send + Sync>;

#[derive(Default)]
struct State {
    queue: Vec<(SinkSlot, Event)>,
    armed: bool,
}

static HOLDING: AtomicBool = AtomicBool::new(false);
static STATE: Mutex<State> = Mutex::new(State { queue: Vec::new(), armed: false });
static WAKE: OnceLock<Wake> = OnceLock::new();

/// The engine's wake for a hibernated host; called with a short reason when a carried handle has an event.
pub fn set_wake(f: impl Fn(&'static str) + Send + Sync + 'static) {
    let _ = WAKE.set(Box::new(f));
}

/// Whether events are being held (from `hold` until `release`).
pub fn holding() -> bool {
    HOLDING.load(Ordering::Acquire)
}

/// Starts holding every namespace event in arrival order, before the VM goes away; nothing wakes the host until `arm`.
pub fn hold() {
    let mut s = STATE.lock().unwrap_or_else(|e| e.into_inner());
    s.armed = false;
    HOLDING.store(true, Ordering::Release);
}

/// The VM is gone and the natives were reset: from now on a held event wakes the host. True when one is already waiting.
pub fn arm() -> bool {
    let mut s = STATE.lock().unwrap_or_else(|e| e.into_inner());
    s.armed = true;
    !s.queue.is_empty()
}

/// The new generation adopted what it carries: held events go to its sinks in their original order (the namespaces'
/// `closeCarried` then drops what nobody adopted).
pub fn release() {
    let mut s = STATE.lock().unwrap_or_else(|e| e.into_inner());
    HOLDING.store(false, Ordering::Release);
    s.armed = false;
    for (slot, event) in std::mem::take(&mut s.queue) {
        slot.current().emit(event);
    }
}

/// Events held so far (for the log).
pub fn held() -> usize {
    STATE.lock().unwrap_or_else(|e| e.into_inner()).queue.len()
}

pub(crate) struct Forward(pub(crate) SinkSlot);

impl Sink for Forward {
    fn emit(&self, event: Event) {
        let wake = {
            let mut s = STATE.lock().unwrap_or_else(|e| e.into_inner());
            if !HOLDING.load(Ordering::Acquire) {
                drop(s);
                self.0.current().emit(event);
                return;
            }
            s.queue.push((self.0.clone(), event));
            s.armed && s.queue.len() == 1
        };
        if wake && let Some(w) = WAKE.get() {
            w("socket");
        }
    }
}

pub(crate) fn forward(slot: &SinkSlot) -> SinkRef {
    Arc::new(Forward(slot.clone()))
}