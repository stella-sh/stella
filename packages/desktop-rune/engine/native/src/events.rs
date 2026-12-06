//! VM-neutral values and event delivery shared by every streaming namespace.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore};

/// Completes an async native call on whichever thread finished it.
pub type Done<T> = Box<dyn FnOnce(crate::error::Result<T>) + Send>;

/// A value handed to JS; glue maps each variant to the VM's own.
#[derive(Debug, Clone)]
pub enum Val {
    Undefined,
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    /// An ArrayBuffer over this memory, owned by JS afterwards.
    Bytes(Vec<u8>),
    U8Array(Vec<u8>),
    F64Array(Vec<f64>),
    Strs(Vec<String>),
    Arr(Vec<Val>),
    Obj(Vec<(&'static str, Val)>),
}

impl From<&str> for Val {
    fn from(s: &str) -> Val {
        Val::Str(s.to_owned())
    }
}
impl From<String> for Val {
    fn from(s: String) -> Val {
        Val::Str(s)
    }
}
impl From<f64> for Val {
    fn from(n: f64) -> Val {
        Val::Num(n)
    }
}
impl From<u32> for Val {
    fn from(n: u32) -> Val {
        Val::Num(n.into())
    }
}
impl From<bool> for Val {
    fn from(b: bool) -> Val {
        Val::Bool(b)
    }
}
impl<T: Into<Val>> From<Option<T>> for Val {
    fn from(v: Option<T>) -> Val {
        v.map_or(Val::Null, Into::into)
    }
}

/// One event for a namespace sink: `(handle, kind, ...args)`. `credit` returns to its budgets once JS has run the sink.
pub struct Event {
    pub handle: u32,
    pub kind: &'static str,
    pub args: Vec<Val>,
    pub credit: Option<Credit>,
}

/// Budget an undelivered event holds: its stream's, and for ingress from peers (sockets, WebSockets) the process-wide
/// share as well.
pub struct Credit {
    _permits: Vec<OwnedSemaphorePermit>,
}

impl Credit {
    pub(crate) fn of(permits: Vec<OwnedSemaphorePermit>) -> Credit {
        Credit { _permits: permits }
    }
}

/// Bytes of peer ingress (socket data, WebSocket messages) read but not yet run by JS, across every stream: past it
/// producers stop reading, so many streams together can't outgrow the heap either.
pub const INGRESS_BUDGET: usize = 16 << 20;

fn ingress() -> &'static Arc<Semaphore> {
    static S: std::sync::OnceLock<Arc<Semaphore>> = std::sync::OnceLock::new();
    S.get_or_init(|| Arc::new(Semaphore::new(INGRESS_BUDGET)))
}

/// Where a namespace's events go; glue implements it by batching events into one JS-thread task per loop turn.
pub trait Sink: Send + Sync {
    fn emit(&self, event: Event);
}

/// A sink that drops everything (before JS called `setSink`).
pub struct NoSink;
impl Sink for NoSink {
    fn emit(&self, _event: Event) {}
}

pub type SinkRef = Arc<dyn Sink>;

/// A swappable sink: set once JS calls `setSink`, read by producers on any thread.
#[derive(Clone)]
pub struct SinkSlot(Arc<std::sync::RwLock<SinkRef>>);

impl Default for SinkSlot {
    fn default() -> Self {
        SinkSlot(Arc::new(std::sync::RwLock::new(Arc::new(NoSink))))
    }
}

impl SinkSlot {
    pub fn set(&self, sink: SinkRef) {
        *self.0.write().unwrap_or_else(|e| e.into_inner()) = sink;
    }
    pub fn get(&self) -> SinkRef {
        self.current()
    }
    pub(crate) fn current(&self) -> SinkRef {
        self.0.read().unwrap_or_else(|e| e.into_inner()).clone()
    }
    /// Identifies this slot (one per namespace instance) to custody.
    pub(crate) fn id(&self) -> usize {
        Arc::as_ptr(&self.0) as *const () as usize
    }
    pub fn emit(&self, handle: u32, kind: &'static str, args: Vec<Val>) {
        self.get().emit(Event { handle, kind, args, credit: None });
    }
    /// Emits for a handle a carried `owner` may hold (see `custody`).
    pub(crate) fn emit_for(&self, owner: u32, handle: u32, kind: &'static str, args: Vec<Val>) {
        crate::custody::route(self, owner, Event { handle, kind, args, credit: None }, None);
    }
    pub(crate) fn send_for(&self, owner: u32, event: Event, admit: Option<crate::custody::Admit>) {
        crate::custody::route(self, owner, event, admit);
    }
}

/// Flow control for one byte stream into JS: a byte budget of undelivered events plus a pause switch.
/// A producer waits for budget before reading more, so a fast source can't grow the JS heap faster than JS drains it.
pub struct Flow {
    budget: Arc<Semaphore>,
    paused: AtomicBool,
    resumed: Notify,
    shared: bool,
}

/// Bytes of data events a stream may have queued for JS before its producer stops reading.
pub const FLOW_BUDGET: usize = 1 << 20;

impl Default for Flow {
    fn default() -> Self {
        Flow { budget: Arc::new(Semaphore::new(FLOW_BUDGET)), paused: AtomicBool::new(false), resumed: Notify::new(), shared: false }
    }
}

impl Flow {
    /// A stream of peer ingress: it also counts against `INGRESS_BUDGET`.
    pub fn ingress() -> Self {
        Flow { shared: true, ..Flow::default() }
    }
    pub fn pause(&self) {
        self.paused.store(true, Ordering::Release);
    }
    pub fn resume(&self) {
        self.paused.store(false, Ordering::Release);
        self.resumed.notify_waiters();
    }
    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Acquire)
    }
    /// Waits until the stream isn't paused and `len` bytes of budget are free; the permits ride on the event.
    pub async fn ready(&self, len: usize) -> Option<Credit> {
        let stream = self.ready_own(len).await?;
        let mut permits = vec![stream];
        permits.extend(self.shared_room(len).await);
        Some(Credit::of(permits))
    }

    /// Waits until the stream isn't paused and `len` bytes of its own budget are free. Only this stream waits on it.
    pub async fn ready_own(&self, len: usize) -> Option<OwnedSemaphorePermit> {
        loop {
            let notified = self.resumed.notified();
            if !self.is_paused() {
                break;
            }
            notified.await;
        }
        self.budget.clone().acquire_many_owned(len.clamp(1, FLOW_BUDGET) as u32).await.ok()
    }

    /// `len` bytes of the process-wide ingress share, for data this stream has in hand; None for a stream outside it.
    /// Take it only once data is readable: an idle stream holding it would stall every other.
    pub async fn shared_room(&self, len: usize) -> Option<OwnedSemaphorePermit> {
        if !self.shared {
            return None;
        }
        ingress().clone().acquire_many_owned(len.clamp(1, FLOW_BUDGET) as u32).await.ok()
    }
}

/// Gives back what `permit` holds beyond `keep` permits.
pub fn fit_permit(permit: &mut OwnedSemaphorePermit, keep: usize) {
    let extra = permit.num_permits().saturating_sub(keep);
    if extra > 0 {
        drop(permit.split(extra));
    }
}

/// Emits a data chunk through `slot` after waiting on `flow`.
pub async fn emit_data(slot: &SinkSlot, flow: &Flow, handle: u32, kind: &'static str, data: Vec<u8>) {
    let credit = flow.ready(data.len()).await;
    slot.get().emit(Event { handle, kind, args: vec![Val::Bytes(data)], credit });
}