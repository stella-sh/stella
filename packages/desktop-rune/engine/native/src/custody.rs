//! Native handles that outlive a hibernated host VM: listeners and held WebSockets keep running while no VM exists.
//! A carried handle (an owner) holds its events, and those of connections accepted on it, in arrival order from the
//! moment it is carried; the first held event after `arm` wakes the host. The generation that adopts the owner gets its
//! events then, in order, ahead of anything newer; an owner nobody adopts is dropped with its events.
//!
//! Held events are bounded in total (`HELD_BYTES`, `HELD_EVENTS`): a producer for a held owner waits for room before
//! it reads or accepts more (`admit`), so a full custody stops reading sockets and accepting connections, pushing back
//! on the peers until the woken generation adopts the owners or their grace ends. Nothing held is dropped for room.

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::events::{Event, SinkSlot};

type Wake = Box<dyn Fn(&'static str) + Send + Sync>;
type Key = (usize, u32);

/// Bytes of held events across every carried handle.
pub const HELD_BYTES: usize = 8 << 20;
/// Held events across every carried handle.
pub const HELD_EVENTS: usize = 4096;

/// Room taken in custody by one held event; returned once the event leaves custody (delivered or dropped).
pub struct Admit {
    key: Key,
    _events: Option<OwnedSemaphorePermit>,
    bytes: Vec<OwnedSemaphorePermit>,
}

impl Admit {
    /// Gives back room beyond `bytes` (an admission taken for a full read that brought less).
    pub fn fit(&mut self, bytes: usize) {
        let mut left = bytes.max(1);
        for p in &mut self.bytes {
            crate::events::fit_permit(p, left);
            left = left.saturating_sub(p.num_permits());
        }
        self.bytes.retain(|p| p.num_permits() > 0);
    }

    /// Takes `more` bytes of room on top of what this admission holds; waits while custody is full and the owner held.
    pub async fn grow(&mut self, more: usize) {
        if more > 0
            && let Some(p) = take(&budget().bytes, more, self.key).await
        {
            self.bytes.push(p);
        }
    }
}

/// Room on `sem`, waiting while there is none; None once `key` is no longer held (adopted or dropped), as its events
/// then go straight to their generation.
async fn take(sem: &Arc<Semaphore>, n: usize, key: Key) -> Option<OwnedSemaphorePermit> {
    loop {
        let changed = CHANGED.notified();
        if !state().owners.contains(&key) {
            return None;
        }
        if let Ok(p) = sem.clone().try_acquire_many_owned(clamp(n)) {
            return Some(p);
        }
        wake_if_armed();
        tokio::select! {
            p = sem.clone().acquire_many_owned(clamp(n)) => return p.ok(),
            _ = changed => {}
        }
    }
}

fn wake_if_armed() {
    if state().armed
        && let Some(w) = WAKE.get()
    {
        w("socket");
    }
}

struct Budget {
    bytes: Arc<Semaphore>,
    events: Arc<Semaphore>,
}

fn budget() -> &'static Budget {
    static B: OnceLock<Budget> = OnceLock::new();
    B.get_or_init(|| Budget { bytes: Arc::new(Semaphore::new(HELD_BYTES)), events: Arc::new(Semaphore::new(HELD_EVENTS)) })
}

fn clamp(n: usize) -> u32 {
    n.clamp(1, HELD_BYTES.max(HELD_EVENTS)) as u32
}

struct Held {
    key: Key,
    slot: SinkSlot,
    event: Event,
    _admit: Option<Admit>,
}

#[derive(Default)]
struct State {
    owners: HashSet<Key>,
    queue: VecDeque<Held>,
    armed: bool,
    most_events: usize,
    most_bytes: usize,
}

static STATE: std::sync::LazyLock<Mutex<State>> = std::sync::LazyLock::new(Mutex::default);
/// Producers take it shared around their unheld fast path; `carry` takes it exclusively, so once a handle is carried
/// no event for it can still be on its way to the generation that carried it.
static GATE: RwLock<()> = RwLock::new(());
static OWNERS: AtomicUsize = AtomicUsize::new(0);
static WAKE: OnceLock<Wake> = OnceLock::new();
/// Signalled whenever an owner stops being held, so producers waiting for room for it go on.
static CHANGED: tokio::sync::Notify = tokio::sync::Notify::const_new();

fn state() -> std::sync::MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// The engine's wake for a hibernated host; called with a short reason when a carried handle has an event.
pub fn set_wake(f: impl Fn(&'static str) + Send + Sync + 'static) {
    let _ = WAKE.set(Box::new(f));
}

/// A hibernation begins: nothing wakes the host until `arm`.
pub fn hold() {
    state().armed = false;
}

/// The VM is gone and the natives were reset: from now on a held event wakes the host. True when one is already waiting.
pub fn arm() -> bool {
    let mut s = state();
    s.armed = true;
    !s.queue.is_empty()
}

/// The hibernation did not happen: every carried handle goes back to the current generation with its events, in order.
pub fn abort() {
    let mut s = state();
    s.armed = false;
    for h in std::mem::take(&mut s.queue) {
        h.slot.current().emit(h.event);
    }
    s.owners.clear();
    OWNERS.store(0, Ordering::Release);
    drop(s);
    CHANGED.notify_waiters();
}

/// Events held for handles no generation adopted yet.
pub fn held() -> usize {
    state().queue.len()
}

fn bytes_held() -> usize {
    HELD_BYTES - budget().bytes.available_permits()
}

/// (events held, bytes of room taken, most events held, most bytes taken) since the last call.
pub fn stats() -> (usize, usize, usize, usize) {
    let mut s = state();
    let now = (s.queue.len(), bytes_held());
    let most = (std::mem::replace(&mut s.most_events, now.0), std::mem::replace(&mut s.most_bytes, now.1));
    (now.0, now.1, most.0.max(now.0), most.1.max(now.1))
}

/// Starts holding `owner`'s events on `slot` (see the module docs); false when it already was.
pub(crate) fn carry(slot: &SinkSlot, owner: u32) -> bool {
    let _gate = GATE.write().unwrap_or_else(|e| e.into_inner());
    let mut s = state();
    let fresh = s.owners.insert((slot.id(), owner));
    if fresh {
        OWNERS.fetch_add(1, Ordering::AcqRel);
    }
    fresh
}

pub(crate) fn is_held(slot: &SinkSlot, owner: u32) -> bool {
    OWNERS.load(Ordering::Acquire) > 0 && state().owners.contains(&(slot.id(), owner))
}

/// The current generation takes `owner` back: its held events go to the slot's sink now, in their order, ahead of any
/// later one. False when it was not held.
pub(crate) fn adopt(slot: &SinkSlot, owner: u32) -> bool {
    let key = (slot.id(), owner);
    let mut s = state();
    if !s.owners.remove(&key) {
        return false;
    }
    let sink = slot.current();
    let (mine, rest): (VecDeque<Held>, VecDeque<Held>) = std::mem::take(&mut s.queue).into_iter().partition(|h| h.key == key);
    s.queue = rest;
    for h in mine {
        sink.emit(h.event);
    }
    OWNERS.fetch_sub(1, Ordering::AcqRel);
    drop(s);
    CHANGED.notify_waiters();
    true
}

/// Nobody adopted `owner`: it stops being held and its events (with their room and stream credit) are dropped.
pub(crate) fn drop_owner(slot: &SinkSlot, owner: u32) -> bool {
    let key = (slot.id(), owner);
    let mut s = state();
    if !s.owners.remove(&key) {
        return false;
    }
    s.queue.retain(|h| h.key != key);
    OWNERS.fetch_sub(1, Ordering::AcqRel);
    drop(s);
    CHANGED.notify_waiters();
    true
}

/// Room for an event of about `bytes` for `owner`: waits while custody is full. None (at once) when `owner` is not held.
pub(crate) async fn admit(slot: &SinkSlot, owner: u32, bytes: usize) -> Option<Admit> {
    if !is_held(slot, owner) {
        return None;
    }
    let key = (slot.id(), owner);
    let events = take(&budget().events, 1, key).await?;
    let mut admit = Admit { key, _events: Some(events), bytes: Vec::new() };
    admit.grow(bytes).await;
    Some(admit)
}

/// Sends `event` for `owner`: held while `owner` is carried, else to the slot's current sink, after anything held for it.
pub(crate) fn route(slot: &SinkSlot, owner: u32, event: Event, admit: Option<Admit>) {
    {
        let _gate = GATE.read().unwrap_or_else(|e| e.into_inner());
        if OWNERS.load(Ordering::Acquire) == 0 {
            slot.current().emit(event);
            return;
        }
    }
    let key = (slot.id(), owner);
    let wake = {
        let mut s = state();
        if !s.owners.contains(&key) {
            slot.current().emit(event);
            return;
        }
        s.queue.push_back(Held { key, slot: slot.clone(), event, _admit: admit });
        s.most_events = s.most_events.max(s.queue.len());
        s.most_bytes = s.most_bytes.max(bytes_held());
        s.armed
    };
    if wake && let Some(w) = WAKE.get() {
        w("socket");
    }
}