//! A SQLite thread answering the requests of `packages/agent/src/storage/bun-sqlite.ts`'s database worker in order,
//! off the JS thread: connections, PRAGMAs and a per-connection statement cache live on the lane's thread.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, LazyLock};

use libsqlite3_sys as ffi;

use crate::error::{NodeError, Result};
use crate::handles::Handles;
use crate::sqlite::{
    Params, SqlOut, bind, column, db_error, exec_raw, open_raw, prepare_raw, step,
};

#[derive(Clone, Copy)]
pub struct LaneConfig {
    pub busy_timeout_ms: i64,
    pub auto_checkpoint_pages: i64,
    pub journal_size_limit_bytes: i64,
    pub page_cache_kib: i64,
    pub cache_size: usize,
}

pub enum LaneOp {
    Open {
        path: String,
        auto_checkpoint_pages: Option<i64>,
    },
    Close,
    Exec(String),
    Run(String, Params),
    RunCounted(String, Params),
    Get(String, Params),
    All(String, Params),
}

pub enum LaneOut {
    None,
    Count(i64),
    Row(Option<(Arc<[String]>, Vec<SqlOut>)>),
    Rows(Arc<[String]>, Vec<Vec<SqlOut>>),
}

type Done = Box<dyn FnOnce(Result<LaneOut>) + Send>;
type Job = (u32, LaneOp, Done);

struct Lane {
    tx: Sender<Job>,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

static LANES: LazyLock<Handles<Lane>> = LazyLock::new(Handles::default);

struct Cached {
    raw: *mut ffi::sqlite3_stmt,
    columns: Arc<[String]>,
    used: u64,
}

struct Conn {
    raw: *mut ffi::sqlite3,
    statements: HashMap<String, Cached>,
    tick: u64,
}

impl Conn {
    fn statement(
        &mut self,
        sql: &str,
        cache_size: usize,
    ) -> Result<(*mut ffi::sqlite3_stmt, Arc<[String]>)> {
        self.tick += 1;
        if let Some(c) = self.statements.get_mut(sql) {
            c.used = self.tick;
            return Ok((c.raw, c.columns.clone()));
        }
        let (raw, columns) = prepare_raw(self.raw, sql)?;
        self.statements.insert(
            sql.to_owned(),
            Cached {
                raw,
                columns: columns.clone(),
                used: self.tick,
            },
        );
        while self.statements.len() > cache_size.max(1) {
            let Some(oldest) = self
                .statements
                .iter()
                .min_by_key(|(_, c)| c.used)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(c) = self.statements.remove(&oldest) {
                // SAFETY: evicted from the cache, never stepped again.
                unsafe { ffi::sqlite3_finalize(c.raw) };
            }
        }
        Ok((raw, columns))
    }

    fn with_bound<R>(
        &mut self,
        sql: &str,
        params: &Params,
        cache_size: usize,
        f: impl FnOnce(*mut ffi::sqlite3_stmt, *mut ffi::sqlite3, &Arc<[String]>) -> Result<R>,
    ) -> Result<R> {
        let (stmt, columns) = self.statement(sql, cache_size)?;
        let db = self.raw;
        if stmt.is_null() {
            return f(stmt, db, &columns);
        }
        let r = bind(stmt, db, params).and_then(|_| f(stmt, db, &columns));
        // SAFETY: live statement; reset keeps it cached, clear drops the bound copies.
        unsafe {
            ffi::sqlite3_reset(stmt);
            ffi::sqlite3_clear_bindings(stmt);
        }
        r
    }

    fn finalize_all(&mut self) {
        for (_, c) in self.statements.drain() {
            // SAFETY: the cache owns its statements.
            unsafe { ffi::sqlite3_finalize(c.raw) };
        }
    }

    fn close(mut self, checkpoint: bool) -> Result<()> {
        self.finalize_all();
        let flushed = if checkpoint {
            exec_raw(self.raw, "PRAGMA wal_checkpoint(TRUNCATE)")
        } else {
            Ok(())
        };
        // SAFETY: every statement is finalized above.
        let rc = unsafe { ffi::sqlite3_close(self.raw) };
        flushed?;
        if rc != ffi::SQLITE_OK {
            return Err(db_error(std::ptr::null_mut(), rc));
        }
        Ok(())
    }
}

fn closed() -> NodeError {
    NodeError::new("ERR_SQLITE_ERROR", "SQLite database is closed")
}

fn answer(
    conns: &mut HashMap<u32, Conn>,
    cfg: &LaneConfig,
    id: u32,
    op: LaneOp,
) -> Result<LaneOut> {
    let cache = cfg.cache_size;
    match op {
        LaneOp::Open {
            path,
            auto_checkpoint_pages,
        } => {
            if let Some(old) = conns.remove(&id) {
                old.close(true)?;
            }
            let raw = open_raw(
                &path,
                ffi::SQLITE_OPEN_READWRITE | ffi::SQLITE_OPEN_CREATE | ffi::SQLITE_OPEN_NOMUTEX,
            )?;
            let conn = Conn {
                raw,
                statements: HashMap::new(),
                tick: 0,
            };
            let setup = format!(
                "PRAGMA busy_timeout = {}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = {}; PRAGMA journal_size_limit = {}; PRAGMA cache_size = {};",
                cfg.busy_timeout_ms,
                auto_checkpoint_pages.unwrap_or(cfg.auto_checkpoint_pages),
                cfg.journal_size_limit_bytes,
                cfg.page_cache_kib,
            );
            if let Err(e) = exec_raw(raw, &setup) {
                let _ = conn.close(false);
                return Err(e);
            }
            conns.insert(id, conn);
            Ok(LaneOut::None)
        }
        LaneOp::Close => {
            if let Some(conn) = conns.remove(&id) {
                conn.close(true)?;
            }
            Ok(LaneOut::None)
        }
        op => {
            let conn = conns.get_mut(&id).ok_or_else(closed)?;
            match op {
                LaneOp::Exec(sql) => exec_raw(conn.raw, &sql).map(|_| LaneOut::None),
                LaneOp::Run(sql, p) => conn.with_bound(&sql, &p, cache, |stmt, db, _| {
                    if !stmt.is_null() {
                        while step(stmt, db)? {}
                    }
                    Ok(LaneOut::None)
                }),
                LaneOp::RunCounted(sql, p) => conn.with_bound(&sql, &p, cache, |stmt, db, _| {
                    if !stmt.is_null() {
                        while step(stmt, db)? {}
                    }
                    // SAFETY: open connection.
                    Ok(LaneOut::Count(unsafe { ffi::sqlite3_changes64(db) }))
                }),
                LaneOp::Get(sql, p) => conn.with_bound(&sql, &p, cache, |stmt, db, cols| {
                    if stmt.is_null() || !step(stmt, db)? {
                        return Ok(LaneOut::Row(None));
                    }
                    Ok(LaneOut::Row(Some((
                        cols.clone(),
                        (0..cols.len() as i32).map(|i| column(stmt, i)).collect(),
                    ))))
                }),
                LaneOp::All(sql, p) => conn.with_bound(&sql, &p, cache, |stmt, db, cols| {
                    let mut rows = Vec::new();
                    if !stmt.is_null() {
                        while step(stmt, db)? {
                            rows.push((0..cols.len() as i32).map(|i| column(stmt, i)).collect());
                        }
                    }
                    Ok(LaneOut::Rows(cols.clone(), rows))
                }),
                LaneOp::Open { .. } | LaneOp::Close => unreachable!(),
            }
        }
    }
}

fn serve(rx: Receiver<Job>, cfg: LaneConfig, stop: Arc<AtomicBool>) {
    let mut conns: HashMap<u32, Conn> = HashMap::new();
    while let Ok((id, op, done)) = rx.recv() {
        if stop.load(Ordering::Acquire) {
            done(Err(closed()));
            continue;
        }
        done(answer(&mut conns, &cfg, id, op));
    }
    for (_, conn) in conns.drain() {
        let _ = conn.close(false);
    }
}

pub fn lane_open(cfg: LaneConfig) -> Result<u32> {
    let (tx, rx) = channel::<Job>();
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    let thread = std::thread::Builder::new()
        .name("stella-sqlite".into())
        .spawn(move || serve(rx, cfg, flag))
        .map_err(|e| {
            NodeError::new(
                "ERR_SQLITE_ERROR",
                format!("The SQLite database thread failed: {e}"),
            )
        })?;
    Ok(LANES.insert(Lane {
        tx,
        stop,
        thread: Some(thread),
    }))
}

pub fn lane_request(
    lane: u32,
    db: u32,
    op: LaneOp,
    done: impl FnOnce(Result<LaneOut>) + Send + 'static,
) {
    let sender = LANES.with(lane, |l| l.tx.clone());
    let job: Job = (db, op, Box::new(done));
    match sender {
        Some(tx) => {
            if let Err(failed) = tx.send(job) {
                (failed.0.2)(Err(closed()));
            }
        }
        None => (job.2)(Err(closed())),
    }
}

pub fn lane_close(lane: u32) {
    LANES.remove(lane);
}

/// Stops the lanes `owner` opened: queued requests are refused, connections close (rolling back), threads joined.
pub fn reset_owner(owner: u32) {
    for (_, mut lane) in LANES.drain_owner(owner) {
        lane.stop.store(true, Ordering::Release);
        let thread = lane.thread.take();
        drop(lane);
        if let Some(t) = thread {
            let _ = t.join();
        }
    }
}
