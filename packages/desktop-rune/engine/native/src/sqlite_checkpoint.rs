//! PASSIVE WAL checkpoints off the JS thread for connections the JS thread writes. A WAL hook on the
//! caller's connection replaces SQLite's automatic checkpoint (which runs, fsyncs included, inside the
//! COMMIT) and wakes one checkpoint thread with its own connection per database. The thread waits
//! without a timeout while every database is clean.

use std::collections::HashMap;
use std::ffi::{CStr, c_char, c_int, c_void};
use std::sync::{Condvar, LazyLock, Mutex, Once};
use std::time::{Duration, Instant};

use libsqlite3_sys as ffi;

use crate::error::{NodeError, Result};
use crate::handles::Handles;
use crate::sqlite::{exec_raw, open_raw, raw};

const CHECKPOINT_FRAMES: c_int = 1_000;
const IDLE: Duration = Duration::from_secs(10);
const RETRY: Duration = Duration::from_secs(1);
const CLOSE_IDLE: Duration = Duration::from_secs(30);
/// Consecutive failures to open the database (deleted, moved, unreadable) after which a watch is dropped.
const GIVE_UP: u32 = 10;

struct Conn(*mut ffi::sqlite3);
// SAFETY: a checkpoint connection is only used by the checkpoint thread.
unsafe impl Send for Conn {}

impl Drop for Conn {
    fn drop(&mut self) {
        // SAFETY: the connection has no statements.
        unsafe { ffi::sqlite3_close(self.0) };
    }
}

struct Watch {
    path: String,
    frames: c_int,
    generation: u64,
    clean_generation: u64,
    changed: Instant,
    retry_at: Option<Instant>,
    conn: Option<Conn>,
    last_used: Instant,
    failures: u32,
}

impl Watch {
    fn dirty(&self) -> bool {
        self.generation != self.clean_generation
    }
}

struct Shared {
    watches: Mutex<HashMap<u32, Watch>>,
    wake: Condvar,
}

static SHARED: LazyLock<Shared> = LazyLock::new(|| Shared {
    watches: Mutex::new(HashMap::new()),
    wake: Condvar::new(),
});
static START: Once = Once::new();

struct Registration {
    db: u32,
    context: *mut u32,
}
// SAFETY: the context box is only freed by `release` after the hook is removed.
unsafe impl Send for Registration {}

static REGISTRATIONS: LazyLock<Handles<Registration>> = LazyLock::new(Handles::default);

unsafe extern "C" fn on_commit(
    context: *mut c_void,
    _db: *mut ffi::sqlite3,
    _name: *const c_char,
    frames: c_int,
) -> c_int {
    // SAFETY: `context` is the registration's boxed id, alive while the hook is installed.
    let id = unsafe { *(context as *const u32) };
    if let Ok(mut watches) = SHARED.watches.lock()
        && let Some(w) = watches.get_mut(&id)
    {
        w.frames = frames;
        w.generation += 1;
        w.changed = Instant::now();
        w.retry_at = None;
    }
    SHARED.wake.notify_one();
    ffi::SQLITE_OK
}

#[derive(PartialEq, Eq)]
enum Outcome {
    Complete,
    Incomplete,
    Unopened,
}

/// Whether the WAL was fully copied back with nobody in the way.
fn checkpoint(conn: &mut Option<Conn>, path: &str) -> Outcome {
    if conn.is_none() {
        let Ok(db) = open_raw(path, ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_NOMUTEX) else {
            return Outcome::Unopened;
        };
        let opened = Conn(db);
        if exec_raw(opened.0, "PRAGMA busy_timeout = 0").is_err() {
            return Outcome::Unopened;
        }
        // A connection opens the WAL on its first read; until then a checkpoint reports log = -1.
        if exec_raw(opened.0, "SELECT 1 FROM sqlite_schema LIMIT 1").is_err() {
            return Outcome::Incomplete;
        }
        *conn = Some(opened);
    }
    let Some(c) = conn.as_ref() else {
        return Outcome::Unopened;
    };
    let (mut log, mut done) = (0, 0);
    // SAFETY: open connection owned by this thread; "main" is a valid schema name.
    let rc = unsafe {
        ffi::sqlite3_wal_checkpoint_v2(
            c.0,
            c"main".as_ptr(),
            ffi::SQLITE_CHECKPOINT_PASSIVE,
            &mut log,
            &mut done,
        )
    };
    if rc != ffi::SQLITE_OK && rc != ffi::SQLITE_BUSY {
        *conn = None;
        return Outcome::Incomplete;
    }
    if rc == ffi::SQLITE_OK && log >= 0 && done >= log {
        Outcome::Complete
    } else {
        Outcome::Incomplete
    }
}

fn serve() {
    let mut watches = SHARED.watches.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        let now = Instant::now();
        let mut next: Option<Instant> = None;
        let mut due = Vec::new();
        for (id, w) in watches.iter_mut() {
            if w.dirty() {
                let mut at = if w.frames >= CHECKPOINT_FRAMES {
                    w.changed
                } else {
                    w.changed + IDLE
                };
                if let Some(r) = w.retry_at {
                    at = at.max(r);
                }
                if at <= now {
                    due.push((*id, w.path.clone(), w.conn.take(), w.generation));
                } else {
                    next = Some(next.map_or(at, |n| n.min(at)));
                }
            } else if w.conn.is_some() {
                let at = w.last_used + CLOSE_IDLE;
                if at <= now {
                    w.conn = None;
                } else {
                    next = Some(next.map_or(at, |n| n.min(at)));
                }
            }
        }
        if !due.is_empty() {
            drop(watches);
            let results: Vec<_> = due
                .into_iter()
                .map(|(id, path, mut conn, generation)| {
                    let outcome = checkpoint(&mut conn, &path);
                    (id, conn, generation, outcome)
                })
                .collect();
            watches = SHARED.watches.lock().unwrap_or_else(|e| e.into_inner());
            let done = Instant::now();
            for (id, conn, generation, outcome) in results {
                let Some(w) = watches.get_mut(&id) else {
                    continue;
                };
                w.conn = conn;
                w.last_used = done;
                w.failures = if outcome == Outcome::Unopened {
                    w.failures + 1
                } else {
                    0
                };
                if w.failures >= GIVE_UP {
                    watches.remove(&id);
                } else if outcome == Outcome::Complete {
                    w.clean_generation = generation;
                } else if w.generation == generation {
                    w.retry_at = Some(done + RETRY);
                }
            }
            continue;
        }
        watches = match next {
            Some(at) => match SHARED
                .wake
                .wait_timeout(watches, at.saturating_duration_since(now))
            {
                Ok((g, _)) => g,
                Err(e) => e.into_inner().0,
            },
            None => SHARED.wake.wait(watches).unwrap_or_else(|e| e.into_inner()),
        };
    }
}

/// Moves `db`'s checkpoints to the checkpoint thread; `release` hands them back to SQLite.
pub fn checkpoint_off_thread(db: u32) -> Result<u32> {
    let conn = raw(db)?;
    // SAFETY: open connection; the name is owned by SQLite and copied at once.
    let path = unsafe {
        let p = ffi::sqlite3_db_filename(conn, c"main".as_ptr());
        if p.is_null() {
            String::new()
        } else {
            CStr::from_ptr(p).to_string_lossy().into_owned()
        }
    };
    if path.is_empty() {
        return Err(NodeError::new(
            "ERR_SQLITE_ERROR",
            "an in-memory database has no WAL to checkpoint",
        ));
    }
    START.call_once(|| {
        let _ = std::thread::Builder::new()
            .name("stella-wal".into())
            .spawn(serve);
    });
    let id = REGISTRATIONS.insert(Registration {
        db,
        context: std::ptr::null_mut(),
    });
    let context = Box::into_raw(Box::new(id));
    REGISTRATIONS.with(id, |r| r.context = context);
    let now = Instant::now();
    SHARED
        .watches
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            id,
            Watch {
                path,
                frames: 0,
                generation: 1,
                clean_generation: 0,
                changed: now,
                retry_at: None,
                conn: None,
                last_used: now,
                failures: 0,
            },
        );
    // SAFETY: open connection; `context` outlives the hook (freed in `release` after removing it).
    unsafe { ffi::sqlite3_wal_hook(conn, Some(on_commit), context.cast()) };
    SHARED.wake.notify_one();
    Ok(id)
}

pub fn release(id: u32) {
    if let Some(r) = REGISTRATIONS.remove(id) {
        unregister(id, r);
    }
}

/// Releases the registrations of a connection that is about to close.
pub fn release_db(db: u32) {
    for id in REGISTRATIONS.keys() {
        if REGISTRATIONS.with(id, |r| r.db == db).unwrap_or(false) {
            release(id);
        }
    }
}

/// Releases every registration `owner` (a VM's natives) made.
pub fn reset_owner(owner: u32) {
    for (id, r) in REGISTRATIONS.drain_owner(owner) {
        unregister(id, r);
    }
}

fn unregister(id: u32, r: Registration) {
    if let Ok(conn) = raw(r.db) {
        // SAFETY: open connection; removing the hook first means `on_commit` no longer sees the context.
        unsafe {
            ffi::sqlite3_wal_hook(conn, None, std::ptr::null_mut());
            ffi::sqlite3_wal_autocheckpoint(conn, CHECKPOINT_FRAMES);
        }
    }
    SHARED
        .watches
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    if !r.context.is_null() {
        // SAFETY: allocated by Box::into_raw in `checkpoint_off_thread`; the hook is gone (or its connection closed).
        drop(unsafe { Box::from_raw(r.context) });
    }
}
