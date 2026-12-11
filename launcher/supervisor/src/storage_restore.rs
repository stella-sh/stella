//! Before the supervisor starts an older version (a rollback to knownGood), every conversation store that
//! version can't read is set aside and the newest snapshot it reads put back, the way
//! packages/agent/src/storage/format-guard.ts restoreReadableStore does it from inside the app (which a
//! pre-#104 build doesn't have). Pi's id/seq allocator is kept above what the replaced store issued.
use crate::log;
use crate::util;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default)]
pub struct Formats {
    pub schema: Option<i64>,
    pub documents: BTreeMap<String, i64>,
}

/// What a tree reads: (pi.sqlite schema, document kind → version).
#[derive(Debug, Clone, Default)]
pub struct Reader {
    pub schema: Option<i64>,
    pub documents: BTreeMap<String, i64>,
    pub source: String,
}

fn version_parts(v: &str) -> (i64, i64) {
    let t = v.trim().trim_start_matches(|c| matches!(c, '~' | '^' | '=' | 'v'));
    let mut it = t.split('.');
    let a = it.next().and_then(|x| x.parse().ok()).unwrap_or(0);
    let b = it.next().and_then(|x| x.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().ok()).unwrap_or(0);
    (a, b)
}

/// manifest.json when the tree has one, else what formats.ts legacyStorageFormats infers from the
/// pi-durable pin in packages/agent/package.json (and pi-way-back.ts's way-backs).
pub fn reader_of(tree: &Path) -> Reader {
    let manifest = tree.join("packages/node-shared/storage-formats/manifest.json");
    if let Some(m) = util::read_json(&manifest) {
        let mut r = Reader { source: "manifest.json".into(), ..Default::default() };
        r.schema = m.pointer("/stores/pi.sqlite/reads").and_then(|v| v.as_i64());
        if let Some(docs) = m.get("documents").and_then(|d| d.as_object()) {
            for (k, v) in docs {
                if let Some(n) = v.get("reads").and_then(|x| x.as_i64()) {
                    r.documents.insert(k.clone(), n);
                }
            }
        }
        return r;
    }
    let pkg = util::read_json(&tree.join("packages/agent/package.json"));
    let pin = pkg.as_ref().and_then(|p| {
        ["dependencies", "devDependencies", "peerDependencies"].iter().find_map(|g| p.get(g)?.get("@earendil-works/pi-durable")?.as_str().map(String::from))
    });
    let (major, minor) = pin.as_deref().map(version_parts).unwrap_or((1, 8));
    let at = |want: i64| major > 1 || (major == 1 && minor >= want);
    let way_back = util::read_string(&tree.join("packages/agent/src/storage/pi-way-back.ts")).unwrap_or_default();
    let live_way_back = way_back.contains("pi.live");
    let schema_way_back = way_back.contains("durable_schema");
    let schema = if at(8) { 3 } else if at(4) { 2 } else { 1 };
    let live = if at(9) { 4 } else if at(4) { 3 } else { 1 };
    let mut r = Reader { source: format!("legacy (pi-durable {})", pin.unwrap_or_else(|| "unknown".into())), ..Default::default() };
    r.schema = Some(if schema_way_back && schema == 2 { 3 } else { schema });
    r.documents.insert("pi.live".into(), if live_way_back && live == 3 { 4 } else { live });
    r
}

fn plain_kind(kind: &str) -> String {
    if kind.starts_with('"') {
        serde_json::from_str::<String>(kind).unwrap_or_else(|_| kind.to_string())
    } else {
        kind.to_string()
    }
}

pub fn read_formats(file: &Path) -> Option<Formats> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok()?;
    let has = |name: &str| db.query_row("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1", [name], |_| Ok(())).is_ok();
    if !has("durable_schema") {
        return Some(Formats::default());
    }
    let mut f = Formats { schema: db.query_row("SELECT version FROM durable_schema WHERE singleton = 1", [], |r| r.get(0)).ok(), ..Default::default() };
    if has("documents") && has("document_revisions") {
        let mut st = db
            .prepare(
                "SELECT d.kind, max((SELECT r.version FROM document_revisions r WHERE r.document_id = d.id ORDER BY r.seq DESC LIMIT 1))
                 FROM documents d WHERE d.retired_at IS NULL GROUP BY d.kind",
            )
            .ok()?;
        let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?))).ok()?;
        for (kind, v) in rows.flatten() {
            if let Some(v) = v {
                let k = plain_kind(&kind);
                let e = f.documents.entry(k).or_insert(0);
                *e = (*e).max(v);
            }
        }
    }
    Some(f)
}

pub fn unreadable(f: &Formats, r: &Reader) -> Vec<String> {
    let mut out = vec![];
    if let (Some(s), Some(reads)) = (f.schema, r.schema) {
        if s > reads {
            out.push(format!("pi.sqlite@{s}>{reads}"));
        }
    }
    for (k, v) in &f.documents {
        if let Some(reads) = r.documents.get(k) {
            if v > reads {
                out.push(format!("{k}@{v}>{reads}"));
            }
        }
    }
    out
}

fn formats_of_meta(v: &Value) -> Formats {
    let mut f = Formats { schema: v.pointer("/formats/schema").and_then(|x| x.as_i64()), ..Default::default() };
    if let Some(d) = v.pointer("/formats/documents").and_then(|x| x.as_object()) {
        for (k, n) in d {
            if let Some(n) = n.as_i64() {
                f.documents.insert(k.clone(), n);
            }
        }
    }
    f
}

fn formats_json(f: &Formats) -> Value {
    json!({ "schema": f.schema, "documents": f.documents })
}

pub fn stores(data_dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = fs::read_dir(data_dir.join("agent"))
        .map(|d| d.flatten().map(|e| e.path()).filter(|p| p.extension().map(|x| x == "sqlite").unwrap_or(false) && p.is_file()).collect())
        .unwrap_or_default();
    out.sort();
    out
}

fn snapshot_dir(file: &Path) -> PathBuf {
    file.parent().unwrap().join("format-snapshots").join(file.file_name().unwrap())
}

struct Saved {
    name: String,
    file: PathBuf,
    meta: Value,
}

fn list_saved(file: &Path) -> Vec<Saved> {
    let dir = snapshot_dir(file);
    let mut out = vec![];
    for e in fs::read_dir(&dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(base) = name.strip_suffix(".json") else { continue };
        if base == "live" {
            continue;
        }
        let db = dir.join(format!("{base}.sqlite"));
        if let (Some(meta), true) = (util::read_json(&e.path()), db.is_file()) {
            out.push(Saved { name: base.into(), file: db, meta });
        }
    }
    out.sort_by_key(|s| -s.meta.get("at").and_then(|v| v.as_i64()).unwrap_or(0));
    out
}

fn allocator(file: &Path) -> Option<(i64, i64)> {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    db.query_row("SELECT CAST(next_id AS TEXT), next_seq FROM durable_metadata WHERE singleton = 1", [], |r| {
        let id: String = r.get(0)?;
        Ok((id.trim().parse::<i64>().unwrap_or(0), r.get::<_, i64>(1)?))
    })
    .ok()
}

fn raise_allocator(file: &Path, floor: Option<(i64, i64)>) -> Result<(), String> {
    let Some((fid, fseq)) = floor else { return Ok(()) };
    let db = Connection::open(file).map_err(|e| e.to_string())?;
    let cur = db
        .query_row("SELECT CAST(next_id AS TEXT), next_seq FROM durable_metadata WHERE singleton = 1", [], |r| {
            let id: String = r.get(0)?;
            Ok((id.trim().parse::<i64>().unwrap_or(0), r.get::<_, i64>(1)?))
        })
        .map_err(|e| e.to_string())?;
    // Pi keeps next_id as TEXT: compared here as numbers, written back as a decimal string.
    db.execute("UPDATE durable_metadata SET next_id = ?1, next_seq = ?2 WHERE singleton = 1", rusqlite::params![cur.0.max(fid).to_string(), cur.1.max(fseq)])
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn checkpoint(file: &Path) {
    if let Ok(db) = Connection::open(file) {
        let _ = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
    }
}

#[derive(Debug)]
pub enum Plan {
    /// Every store reads under the target: nothing to do.
    Readable,
    /// These stores get their newest readable snapshot back.
    Restore(Vec<(PathBuf, Vec<String>)>),
    /// A store the target can't read has no snapshot it reads: the rollback must not happen.
    Refused(String),
}

pub fn plan(data_dir: &Path, reader: &Reader) -> Plan {
    let mut restore = vec![];
    for file in stores(data_dir) {
        let Some(f) = read_formats(&file) else { continue };
        let why = unreadable(&f, reader);
        if why.is_empty() {
            continue;
        }
        let has = list_saved(&file).iter().any(|s| s.meta.get("kind").and_then(|k| k.as_str()) == Some("snapshot") && unreadable(&formats_of_meta(&s.meta), reader).is_empty());
        if !has {
            return Plan::Refused(format!("{} holds {} and has no snapshot {} reads", file.display(), why.join(","), reader.source));
        }
        restore.push((file, why));
    }
    if restore.is_empty() { Plan::Readable } else { Plan::Restore(restore) }
}

/// Restores per the plan; the newer stores are kept as format-snapshots/<store>/aside-<ISO>.sqlite.
pub fn restore(plan: &[(PathBuf, Vec<String>)], reader: &Reader, target: &str) -> Result<usize, String> {
    let mut done = 0;
    for (file, why) in plan {
        let dir = snapshot_dir(file);
        let snap = list_saved(file)
            .into_iter()
            .find(|s| s.meta.get("kind").and_then(|k| k.as_str()) == Some("snapshot") && unreadable(&formats_of_meta(&s.meta), reader).is_empty())
            .ok_or_else(|| format!("{}: no readable snapshot", file.display()))?;
        checkpoint(file);
        let floor = allocator(file);
        let formats = read_formats(file).unwrap_or_default();
        let now = util::wall_ms();
        let aside = format!("aside-{}", util::stamp_now());
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        fs::copy(file, dir.join(format!("{aside}.sqlite"))).map_err(|e| format!("setting aside {}: {e}", file.display()))?;
        let wal = PathBuf::from(format!("{}-wal", file.display()));
        let had_wal = wal.is_file();
        if had_wal {
            let _ = fs::copy(&wal, dir.join(format!("{aside}.sqlite-wal")));
        }
        let meta = json!({ "kind": "aside", "formats": formats_json(&formats), "app": null, "at": now, "why": format!("newer than {} reads ({}); set aside by the launcher", util::short(target), why.join(",")), "wal": had_wal });
        util::durable_write(&dir.join(format!("{aside}.json")), format!("{}\n", serde_json::to_string_pretty(&meta).unwrap()).as_bytes()).map_err(|e| e.to_string())?;
        let restoring = PathBuf::from(format!("{}.restoring", file.display()));
        fs::copy(&snap.file, &restoring).map_err(|e| e.to_string())?;
        let _ = fs::remove_file(format!("{}-shm", file.display()));
        let snap_wal = PathBuf::from(format!("{}-wal", snap.file.display()));
        let wal_used = snap.meta.get("wal").and_then(|v| v.as_bool()).unwrap_or(false) && snap_wal.is_file();
        crate::platform::replace_file(&restoring, file).map_err(|e| e.to_string())?;
        if wal_used {
            let _ = fs::copy(&snap_wal, &wal);
        } else {
            let _ = fs::remove_file(&wal);
        }
        raise_allocator(file, floor)?;
        let live = json!({ "kind": "snapshot", "formats": snap.meta.get("formats").cloned().unwrap_or(Value::Null), "app": null, "at": now, "why": format!("restored from {} by the launcher", snap.name), "wal": false, "aside": aside });
        util::durable_write(&dir.join("live.json"), format!("{}\n", serde_json::to_string_pretty(&live).unwrap()).as_bytes()).map_err(|e| e.to_string())?;
        log!("storage: {}: restored snapshot {} over a store {} can't read ({}); that store is kept as {aside}", file.display(), snap.name, util::short(target), why.join(","));
        done += 1;
    }
    Ok(done)
}