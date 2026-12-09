use std::ffi::{CStr, CString, c_char, c_int};
use std::ptr::null_mut;
use std::sync::LazyLock;

use libsqlite3_sys as ffi;

use crate::error::{NodeError, Result};
use crate::handles::Handles;

pub enum SqlIn {
    Null,
    Number(f64),
    BigInt(i64),
    Text(String),
    Blob(Vec<u8>),
}

pub enum Params {
    None,
    Positional(Vec<SqlIn>),
    Named(Vec<(String, SqlIn)>),
}

pub enum SqlOut {
    Null,
    Int(i64),
    Float(f64),
    Text(String),
    Blob(Vec<u8>),
}

pub struct Run {
    pub changes: i64,
    pub last_insert_rowid: i64,
}

struct Db(*mut ffi::sqlite3);
// SAFETY: SQLite is built threadsafe (SQLITE_THREADSAFE=1) and every handle is used under the table's mutex.
unsafe impl Send for Db {}

struct Stmt {
    raw: *mut ffi::sqlite3_stmt,
    db: u32,
    columns: std::sync::Arc<[String]>,
}
// SAFETY: as for Db; a statement is only stepped under the table's mutex.
unsafe impl Send for Stmt {}

static DBS: LazyLock<Handles<Db>> = LazyLock::new(Handles::default);
static STMTS: LazyLock<Handles<Stmt>> = LazyLock::new(Handles::default);

const NAMES: &[(c_int, &str)] = &[
    (1, "SQLITE_ERROR"),
    (2, "SQLITE_INTERNAL"),
    (3, "SQLITE_PERM"),
    (4, "SQLITE_ABORT"),
    (5, "SQLITE_BUSY"),
    (6, "SQLITE_LOCKED"),
    (7, "SQLITE_NOMEM"),
    (8, "SQLITE_READONLY"),
    (9, "SQLITE_INTERRUPT"),
    (10, "SQLITE_IOERR"),
    (11, "SQLITE_CORRUPT"),
    (12, "SQLITE_NOTFOUND"),
    (13, "SQLITE_FULL"),
    (14, "SQLITE_CANTOPEN"),
    (15, "SQLITE_PROTOCOL"),
    (16, "SQLITE_EMPTY"),
    (17, "SQLITE_SCHEMA"),
    (18, "SQLITE_TOOBIG"),
    (19, "SQLITE_CONSTRAINT"),
    (20, "SQLITE_MISMATCH"),
    (21, "SQLITE_MISUSE"),
    (22, "SQLITE_NOLFS"),
    (23, "SQLITE_AUTH"),
    (24, "SQLITE_FORMAT"),
    (25, "SQLITE_RANGE"),
    (26, "SQLITE_NOTADB"),
    (261, "SQLITE_BUSY_RECOVERY"),
    (517, "SQLITE_BUSY_SNAPSHOT"),
    (773, "SQLITE_BUSY_TIMEOUT"),
    (262, "SQLITE_LOCKED_SHAREDCACHE"),
    (264, "SQLITE_READONLY_RECOVERY"),
    (520, "SQLITE_READONLY_CANTLOCK"),
    (776, "SQLITE_READONLY_ROLLBACK"),
    (1032, "SQLITE_READONLY_DBMOVED"),
    (270, "SQLITE_CANTOPEN_NOTEMPDIR"),
    (526, "SQLITE_CANTOPEN_ISDIR"),
    (782, "SQLITE_CANTOPEN_FULLPATH"),
    (275, "SQLITE_CONSTRAINT_CHECK"),
    (531, "SQLITE_CONSTRAINT_COMMITHOOK"),
    (787, "SQLITE_CONSTRAINT_FOREIGNKEY"),
    (1043, "SQLITE_CONSTRAINT_FUNCTION"),
    (1299, "SQLITE_CONSTRAINT_NOTNULL"),
    (1555, "SQLITE_CONSTRAINT_PRIMARYKEY"),
    (1811, "SQLITE_CONSTRAINT_TRIGGER"),
    (2067, "SQLITE_CONSTRAINT_UNIQUE"),
    (2323, "SQLITE_CONSTRAINT_VTAB"),
    (2579, "SQLITE_CONSTRAINT_ROWID"),
    (266, "SQLITE_IOERR_READ"),
    (522, "SQLITE_IOERR_SHORT_READ"),
    (778, "SQLITE_IOERR_WRITE"),
    (1034, "SQLITE_IOERR_FSYNC"),
    (3338, "SQLITE_IOERR_SHMOPEN"),
    (3594, "SQLITE_IOERR_SHMSIZE"),
    (3850, "SQLITE_IOERR_SHMLOCK"),
    (4106, "SQLITE_IOERR_SHMMAP"),
    (5898, "SQLITE_IOERR_LOCK"),
];

fn code_name(code: c_int) -> String {
    NAMES
        .iter()
        .find(|(c, _)| *c == code)
        .or_else(|| NAMES.iter().find(|(c, _)| *c == code & 0xff))
        .map_or_else(|| format!("SQLITE_{code}"), |(_, n)| (*n).to_string())
}

pub(crate) fn db_error(db: *mut ffi::sqlite3, code: c_int) -> NodeError {
    // SAFETY: `db` is open; errmsg returns a NUL-terminated string owned by SQLite.
    let message = unsafe {
        let m = if db.is_null() {
            ffi::sqlite3_errstr(code)
        } else {
            ffi::sqlite3_errmsg(db)
        };
        CStr::from_ptr(m).to_string_lossy().into_owned()
    };
    let code = if db.is_null() {
        code
    } else {
        unsafe { ffi::sqlite3_extended_errcode(db) }
    };
    let mut e = NodeError::new(code_name(code), message);
    e.errno = Some(code);
    e
}

fn closed() -> NodeError {
    NodeError::new("ERR_SQLITE_ERROR", "database is not open")
}
fn finalized() -> NodeError {
    NodeError::new("ERR_SQLITE_ERROR", "statement has been finalized")
}

pub fn open(path: &str, readonly: bool, create: bool) -> Result<u32> {
    let flags = if readonly {
        ffi::SQLITE_OPEN_READONLY
    } else {
        ffi::SQLITE_OPEN_READWRITE | if create { ffi::SQLITE_OPEN_CREATE } else { 0 }
    } | ffi::SQLITE_OPEN_URI
        | ffi::SQLITE_OPEN_FULLMUTEX;
    Ok(DBS.insert(Db(open_raw(path, flags)?)))
}

pub(crate) fn open_raw(path: &str, flags: c_int) -> Result<*mut ffi::sqlite3> {
    let cpath = CString::new(path).map_err(|_| {
        NodeError::type_error(
            "ERR_INVALID_ARG_VALUE",
            "The database path must not contain NUL",
        )
    })?;
    let mut db = null_mut();
    // SAFETY: valid C string and out pointer.
    let rc = unsafe { ffi::sqlite3_open_v2(cpath.as_ptr(), &mut db, flags, std::ptr::null()) };
    if rc != ffi::SQLITE_OK {
        let e = db_error(db, rc);
        // SAFETY: sqlite3_open_v2 hands back a handle to close even on failure.
        unsafe { ffi::sqlite3_close(db) };
        return Err(e);
    }
    // SAFETY: `db` is open.
    unsafe { ffi::sqlite3_extended_result_codes(db, 1) };
    Ok(db)
}

pub(crate) fn raw(db: u32) -> Result<*mut ffi::sqlite3> {
    DBS.with(db, |d| d.0).ok_or_else(closed)
}

pub fn close(db: u32) -> Result<()> {
    crate::sqlite_checkpoint::release_db(db);
    let d = DBS.remove(db).ok_or_else(closed)?;
    for id in STMTS.keys() {
        if STMTS.with(id, |s| s.db == db).unwrap_or(false)
            && let Some(s) = STMTS.remove(id)
        {
            // SAFETY: the statement belongs to this open connection and is removed from the table.
            unsafe { ffi::sqlite3_finalize(s.raw) };
        }
    }
    // SAFETY: every statement of this connection is finalized above.
    let rc = unsafe { ffi::sqlite3_close(d.0) };
    if rc != ffi::SQLITE_OK {
        return Err(db_error(null_mut(), rc));
    }
    Ok(())
}

/// Closes every connection and statement `owner` (a VM's natives) left open, rolling back open transactions,
/// so the locks a dead VM held are released at once.
pub fn reset_owner(owner: u32) {
    crate::sqlite_checkpoint::reset_owner(owner);
    crate::sqlite_lane::reset_owner(owner);
    for db in DBS.owned(owner) {
        if let Ok(d) = raw(db) {
            // SAFETY: open connection.
            if unsafe { ffi::sqlite3_get_autocommit(d) } == 0 {
                let _ = exec_raw(d, "ROLLBACK");
            }
        }
        let _ = close(db);
    }
    for (_, s) in STMTS.drain_owner(owner) {
        // SAFETY: the statement left the table and belongs to a connection that is closed or closing.
        unsafe { ffi::sqlite3_finalize(s.raw) };
    }
}

pub fn exec(db: u32, sql: &str) -> Result<()> {
    exec_raw(raw(db)?, sql)
}

pub(crate) fn exec_raw(d: *mut ffi::sqlite3, sql: &str) -> Result<()> {
    let csql = CString::new(sql)
        .map_err(|_| NodeError::type_error("ERR_INVALID_ARG_VALUE", "SQL must not contain NUL"))?;
    // SAFETY: open connection, valid SQL string, no callback.
    let rc = unsafe { ffi::sqlite3_exec(d, csql.as_ptr(), None, null_mut(), null_mut()) };
    if rc != ffi::SQLITE_OK {
        return Err(db_error(d, rc));
    }
    Ok(())
}

pub fn prepare(db: u32, sql: &str) -> Result<u32> {
    let (raw, columns) = prepare_raw(raw(db)?, sql)?;
    Ok(STMTS.insert(Stmt { raw, db, columns }))
}

pub(crate) type Prepared = (*mut ffi::sqlite3_stmt, std::sync::Arc<[String]>);

pub(crate) fn prepare_raw(d: *mut ffi::sqlite3, sql: &str) -> Result<Prepared> {
    let mut stmt = null_mut();
    // SAFETY: open connection; SQL passed with its byte length.
    let rc = unsafe {
        ffi::sqlite3_prepare_v3(
            d,
            sql.as_ptr() as *const c_char,
            sql.len() as c_int,
            ffi::SQLITE_PREPARE_PERSISTENT,
            &mut stmt,
            null_mut(),
        )
    };
    if rc != ffi::SQLITE_OK {
        return Err(db_error(d, rc));
    }
    // SAFETY: `stmt` is a prepared statement (or null for empty SQL).
    let columns = unsafe {
        let n = if stmt.is_null() {
            0
        } else {
            ffi::sqlite3_column_count(stmt)
        };
        (0..n)
            .map(|i| {
                CStr::from_ptr(ffi::sqlite3_column_name(stmt, i))
                    .to_string_lossy()
                    .into_owned()
            })
            .collect()
    };
    Ok((stmt, columns))
}

pub fn finalize(statement: u32) {
    if let Some(s) = STMTS.remove(statement) {
        // SAFETY: removed from the table, so no one else can step it.
        unsafe { ffi::sqlite3_finalize(s.raw) };
    }
}

pub fn columns(statement: u32) -> Result<std::sync::Arc<[String]>> {
    STMTS
        .with(statement, |s| s.columns.clone())
        .ok_or_else(finalized)
}

fn bind_one(stmt: *mut ffi::sqlite3_stmt, i: c_int, v: &SqlIn) -> c_int {
    // SAFETY: `stmt` is a live statement; SQLITE_TRANSIENT makes SQLite copy text and blobs.
    unsafe {
        match v {
            SqlIn::Null => ffi::sqlite3_bind_null(stmt, i),
            SqlIn::Number(n) if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 => {
                ffi::sqlite3_bind_int64(stmt, i, *n as i64)
            }
            SqlIn::Number(n) => ffi::sqlite3_bind_double(stmt, i, *n),
            SqlIn::BigInt(n) => ffi::sqlite3_bind_int64(stmt, i, *n),
            SqlIn::Text(s) => ffi::sqlite3_bind_text64(
                stmt,
                i,
                s.as_ptr() as *const c_char,
                s.len() as u64,
                ffi::SQLITE_TRANSIENT(),
                ffi::SQLITE_UTF8 as u8,
            ),
            SqlIn::Blob(b) => ffi::sqlite3_bind_blob64(
                stmt,
                i,
                b.as_ptr() as *const _,
                b.len() as u64,
                ffi::SQLITE_TRANSIENT(),
            ),
        }
    }
}

pub(crate) fn bind(
    stmt: *mut ffi::sqlite3_stmt,
    db: *mut ffi::sqlite3,
    params: &Params,
) -> Result<()> {
    // SAFETY: live statement.
    let count = unsafe { ffi::sqlite3_bind_parameter_count(stmt) };
    let check = |rc: c_int| {
        if rc == ffi::SQLITE_OK {
            Ok(())
        } else {
            Err(db_error(db, rc))
        }
    };
    match params {
        Params::None => Ok(()),
        Params::Positional(values) => {
            if values.len() > count as usize {
                return Err(NodeError::range_error(
                    "ERR_SQLITE_ERROR",
                    format!(
                        "SQLite query expected {count} values, received {}",
                        values.len()
                    ),
                ));
            }
            for (i, v) in values.iter().enumerate() {
                check(bind_one(stmt, i as c_int + 1, v))?;
            }
            Ok(())
        }
        Params::Named(values) => {
            for i in 1..=count {
                // SAFETY: live statement; the name is owned by SQLite.
                let name = unsafe { ffi::sqlite3_bind_parameter_name(stmt, i) };
                if name.is_null() {
                    continue;
                }
                let name = unsafe { CStr::from_ptr(name) }.to_string_lossy();
                let bare = &name[1..];
                if let Some((_, v)) = values.iter().find(|(k, _)| k == &name || k == bare) {
                    check(bind_one(stmt, i, v))?;
                }
            }
            Ok(())
        }
    }
}

pub(crate) fn column(stmt: *mut ffi::sqlite3_stmt, i: c_int) -> SqlOut {
    // SAFETY: the statement has a row; column pointers are valid until the next step.
    unsafe {
        match ffi::sqlite3_column_type(stmt, i) {
            ffi::SQLITE_INTEGER => SqlOut::Int(ffi::sqlite3_column_int64(stmt, i)),
            ffi::SQLITE_FLOAT => SqlOut::Float(ffi::sqlite3_column_double(stmt, i)),
            ffi::SQLITE_TEXT => {
                let p = ffi::sqlite3_column_text(stmt, i);
                let n = ffi::sqlite3_column_bytes(stmt, i) as usize;
                SqlOut::Text(if p.is_null() {
                    String::new()
                } else {
                    String::from_utf8_lossy(std::slice::from_raw_parts(p, n)).into_owned()
                })
            }
            ffi::SQLITE_BLOB => {
                let p = ffi::sqlite3_column_blob(stmt, i) as *const u8;
                let n = ffi::sqlite3_column_bytes(stmt, i) as usize;
                SqlOut::Blob(if p.is_null() {
                    Vec::new()
                } else {
                    std::slice::from_raw_parts(p, n).to_vec()
                })
            }
            _ => SqlOut::Null,
        }
    }
}

fn with_stmt<R>(
    statement: u32,
    params: &Params,
    f: impl FnOnce(*mut ffi::sqlite3_stmt, *mut ffi::sqlite3, usize) -> Result<R>,
) -> Result<R> {
    let (stmt, db_id, ncols) = STMTS
        .with(statement, |s| (s.raw, s.db, s.columns.len()))
        .ok_or_else(finalized)?;
    let db = raw(db_id)?;
    if stmt.is_null() {
        return f(stmt, db, 0);
    }
    let r = bind(stmt, db, params).and_then(|_| f(stmt, db, ncols));
    // SAFETY: live statement; reset keeps it reusable, clear drops the bound copies.
    unsafe {
        ffi::sqlite3_reset(stmt);
        ffi::sqlite3_clear_bindings(stmt);
    }
    r
}

pub(crate) fn step(stmt: *mut ffi::sqlite3_stmt, db: *mut ffi::sqlite3) -> Result<bool> {
    // SAFETY: live, bound statement.
    match unsafe { ffi::sqlite3_step(stmt) } {
        ffi::SQLITE_ROW => Ok(true),
        ffi::SQLITE_DONE => Ok(false),
        rc => Err(db_error(db, rc)),
    }
}

pub fn run(statement: u32, params: &Params) -> Result<Run> {
    with_stmt(statement, params, |stmt, db, _| {
        if !stmt.is_null() {
            while step(stmt, db)? {}
        }
        // SAFETY: open connection.
        Ok(unsafe {
            Run {
                changes: ffi::sqlite3_changes64(db),
                last_insert_rowid: ffi::sqlite3_last_insert_rowid(db),
            }
        })
    })
}

/// Every row, each as its column values in order.
pub fn all(statement: u32, params: &Params) -> Result<Vec<Vec<SqlOut>>> {
    with_stmt(statement, params, |stmt, db, n| {
        let mut rows = Vec::new();
        if stmt.is_null() {
            return Ok(rows);
        }
        while step(stmt, db)? {
            rows.push((0..n as c_int).map(|i| column(stmt, i)).collect());
        }
        Ok(rows)
    })
}

pub fn get(statement: u32, params: &Params) -> Result<Option<Vec<SqlOut>>> {
    with_stmt(statement, params, |stmt, db, n| {
        if stmt.is_null() || !step(stmt, db)? {
            return Ok(None);
        }
        Ok(Some((0..n as c_int).map(|i| column(stmt, i)).collect()))
    })
}

pub fn in_transaction(db: u32) -> Result<bool> {
    // SAFETY: open connection.
    Ok(unsafe { ffi::sqlite3_get_autocommit(raw(db)?) } == 0)
}
