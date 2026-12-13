//! Lines to the TS host go out on their own thread. A host that stops reading (a GC pause, a busy
//! event loop) fills the 64 KiB pipe in about 100 ms of layout reports, and a `write` on the UI
//! thread then waits for it with every window. Queued instead, a state report the host hasn't
//! read yet gives way to a newer one of the same element; nothing else is ever dropped.

use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};

pub type Key = (u32, &'static str);

pub const SUPERSEDED: &[&str] = &["layout", "scroll", "size", "visibleRows", "lines"];

const LIMIT: usize = 256 << 20;

const STALL_LOG: Duration = Duration::from_millis(100);

const STALL_LOG_EVERY: Duration = Duration::from_secs(5);

const BATCH: usize = 256 << 10;

const ENTRY: usize = std::mem::size_of::<(Option<Key>, Vec<u8>)>();

#[derive(Default)]
struct Queue {
    lines: VecDeque<(Option<Key>, Vec<u8>)>,
    front: u64,
    newest: HashMap<Key, u64>,
    bytes: usize,
    most: usize,
    superseded: u64,
    closed: bool,
    writing: bool,
}

struct Out {
    queue: Mutex<Queue>,
    ready: Condvar,
    drained: Condvar,
    dead: AtomicBool,
}

static OUT: RwLock<Option<Arc<Out>>> = RwLock::new(None);

fn current() -> Option<Arc<Out>> {
    OUT.read().unwrap_or_else(|e| e.into_inner()).clone()
}

pub fn start(mut w: Box<dyn Write + Send>) {
    let out = Arc::new(Out { queue: Mutex::new(Queue::default()), ready: Condvar::new(), drained: Condvar::new(), dead: AtomicBool::new(false) });
    if let Some(old) = OUT.write().unwrap_or_else(|e| e.into_inner()).replace(out.clone()) {
        *old.queue.lock().unwrap_or_else(|e| e.into_inner()) = Queue { closed: true, ..Queue::default() };
        old.ready.notify_one();
    }
    let spawned = std::thread::Builder::new().name("stella-to-host".into()).spawn(move || {
        let mut buf = Vec::with_capacity(BATCH);
        let mut logged: Option<Instant> = None;
        let mut unlogged = 0u32;
        loop {
            {
                let mut q = out.queue.lock().unwrap_or_else(|e| e.into_inner());
                q.writing = false;
                while q.lines.is_empty() && !q.closed {
                    out.drained.notify_all();
                    q = out.ready.wait(q).unwrap_or_else(|e| e.into_inner());
                }
                if q.lines.is_empty() {
                    return;
                }
                while buf.len() < BATCH
                    && let Some((key, line)) = q.lines.pop_front()
                {
                    let id = q.front;
                    q.front += 1;
                    if let Some(key) = key
                        && q.newest.get(&key) == Some(&id)
                    {
                        q.newest.remove(&key);
                    }
                    q.bytes -= line.len() + ENTRY;
                    buf.extend_from_slice(&line);
                }
                q.writing = true;
            }
            let began = Instant::now();
            let ok = w.write_all(&buf).and_then(|_| w.flush()).is_ok();
            let took = began.elapsed();
            if took >= STALL_LOG {
                if logged.is_some_and(|at| at.elapsed() < STALL_LOG_EVERY) {
                    unlogged += 1;
                } else {
                    let mut q = out.queue.lock().unwrap_or_else(|e| e.into_inner());
                    eprintln!(
                        "stella-engine: the host read nothing for {} ms; {} lines ({} KiB) queued meanwhile; since the last report, at most {} KiB queued, {} superseded state reports dropped, {} more such stalls",
                        took.as_millis(),
                        q.lines.len(),
                        q.bytes >> 10,
                        std::mem::take(&mut q.most) >> 10,
                        std::mem::take(&mut q.superseded),
                        std::mem::take(&mut unlogged),
                    );
                    drop(q);
                    logged = Some(Instant::now());
                }
            }
            buf.clear();
            if !ok {
                out.dead.store(true, Ordering::Release);
                let mut q = out.queue.lock().unwrap_or_else(|e| e.into_inner());
                *q = Queue { closed: true, ..Queue::default() };
                out.drained.notify_all();
                return;
            }
        }
    });
    if let Err(e) = spawned {
        eprintln!("stella-engine: no thread to write to the host: {e}");
        if let Some(out) = current() {
            out.dead.store(true, Ordering::Release);
        }
    }
}

pub fn push(line: Vec<u8>, key: Option<Key>) -> bool {
    crate::trim::active();
    let Some(out) = current() else { return false };
    if out.dead.load(Ordering::Acquire) {
        return false;
    }
    let mut q = out.queue.lock().unwrap_or_else(|e| e.into_inner());
    if q.closed {
        return false;
    }
    let id = q.front + q.lines.len() as u64;
    if let Some(key) = key
        && let Some(old) = q.newest.insert(key, id)
        && let Some(stale) = old.checked_sub(q.front).and_then(|i| q.lines.get_mut(i as usize))
    {
        let freed = std::mem::take(&mut stale.1).len();
        q.bytes -= freed;
        q.superseded += 1;
    }
    q.bytes += line.len() + ENTRY;
    q.most = q.most.max(q.bytes);
    q.lines.push_back((key, line));
    if q.bytes > LIMIT {
        eprintln!("stella-engine: the host left {} MiB unread; taking it as gone", q.bytes >> 20);
        out.dead.store(true, Ordering::Release);
        *q = Queue { closed: true, ..Queue::default() };
        return false;
    }
    drop(q);
    out.ready.notify_one();
    true
}

pub fn flush(limit: Duration) {
    let Some(out) = current() else { return };
    let until = Instant::now() + limit;
    let mut q = out.queue.lock().unwrap_or_else(|e| e.into_inner());
    while (!q.lines.is_empty() || q.writing) && !out.dead.load(Ordering::Acquire) {
        let Some(left) = until.checked_duration_since(Instant::now()) else { return };
        q = out.drained.wait_timeout(q, left).unwrap_or_else(|e| e.into_inner()).0;
    }
}
