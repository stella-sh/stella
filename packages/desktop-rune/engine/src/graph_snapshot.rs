//! Module-graph snapshots: a full build whose every unit is already in the VM's unit cache is kept on disk with the
//! stamp of each input the build read. A later process that asks a fresh pipeline for the same full build gets the
//! same reply back without parsing, resolving or transforming anything, as long as every stamp and every unit still
//! matches. A file under `.cache/js-graphs/` per config; the reply text is stored verbatim after a one-line header.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use stella_jsvm::BytecodeCache;
use stella_transpile::{Config, ModulesRequest, Stamp, stamp_of};

const VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
struct Header {
    v: u32,
    units: Vec<String>,
    stamps: Vec<(String, Option<Stamp>)>,
}

/// The engine binary's identity: a new engine may emit other code for the same sources.
fn engine_identity() -> &'static str {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| {
        let meta = std::env::current_exe().and_then(std::fs::metadata);
        let stamp = meta.ok().map(|m| (m.len(), m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos())));
        format!("{stamp:?}")
    })
}

fn file_for(dir: &Path, config: &Config) -> PathBuf {
    let config = serde_json::to_string(config).unwrap_or_default();
    let key = stella_transpile::hash36(format!("{VERSION}\n{}\n{}\n{config}", stella_transpile::PIPELINE_VERSION, engine_identity()).as_bytes());
    dir.join(format!("{key}.graph"))
}

/// Whether `request` asks for a whole graph from nothing (a boot), the only build a snapshot answers.
pub fn answers(request: &ModulesRequest) -> bool {
    request.omit_cached && request.have.is_empty() && request.deps.is_none() && request.helpers.is_none() && request.sync_token.is_none()
}

fn all_current(stamps: &[(String, Option<Stamp>)]) -> bool {
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).clamp(1, 16);
    let chunk = stamps.len().div_ceil(threads).max(1);
    std::thread::scope(|s| {
        let parts: Vec<_> = stamps.chunks(chunk).map(|part| s.spawn(move || part.iter().all(|(p, st)| stamp_of(Path::new(p)) == *st))).collect();
        parts.into_iter().all(|h| h.join().unwrap_or(false))
    })
}

/// The stored reply for `config`, when every input is unchanged and every unit is still cached.
pub fn load(dir: &Path, config: &Config, cache: &BytecodeCache) -> Option<String> {
    let t0 = std::time::Instant::now();
    let text = std::fs::read_to_string(file_for(dir, config)).ok()?;
    let (head, reply) = text.split_once('\n')?;
    let header: Header = serde_json::from_str(head).ok()?;
    let t1 = std::time::Instant::now();
    let units = header.v == VERSION && header.units.iter().all(|k| cache.contains(Some(k), &[]));
    let t2 = std::time::Instant::now();
    if !units || !all_current(&header.stamps) {
        return None;
    }
    if crate::boot_probe::enabled() {
        let ms = |a: std::time::Instant, b: std::time::Instant| (b - a).as_secs_f64() * 1000.0;
        let extra = serde_json::json!({ "readMs": ms(t0, t1), "unitsMs": ms(t1, t2), "stampsMs": ms(t2, std::time::Instant::now()), "stamps": header.stamps.len() });
        crate::boot_probe::mark_at("snapshot-load", crate::metrics::epoch_ms(), extra);
    }
    Some(reply.to_string())
}

/// Keeps `reply` for the next boot. `units` are every unit key the build named; all must be cached.
pub fn store(dir: &Path, config: &Config, units: Vec<String>, stamps: Vec<(String, Option<Stamp>)>, reply: &str) {
    if stamps.iter().any(|(_, s)| s.is_none()) {
        return;
    }
    let Ok(head) = serde_json::to_string(&Header { v: VERSION, units, stamps }) else { return };
    let path = file_for(dir, config);
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    let written = std::fs::create_dir_all(dir).and_then(|_| {
        let mut body = String::with_capacity(head.len() + reply.len() + 1);
        body.push_str(&head);
        body.push('\n');
        body.push_str(reply);
        std::fs::write(&tmp, body)
    });
    if written.and_then(|_| std::fs::rename(&tmp, &path)).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}
const CONFIGS: &str = "boot-graphs.json";
const ROOT_TOKEN: &str = "${root}";

/// The kind of graph a pipeline name builds (`ui-1` and `ui-2` are both `ui`).
fn kind_of(name: &str) -> &str {
    name.trim_end_matches(|c: char| c.is_ascii_digit()).trim_end_matches('-')
}

fn read_configs(file: &Path) -> std::collections::BTreeMap<String, serde_json::Value> {
    std::fs::read_to_string(file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

/// Records the config a boot built `name`'s graph with, for `stella-engine --warm-units` (the first one of each kind).
pub fn remember_config(dir: &Path, name: &str, config: &Config) {
    let kind = kind_of(name);
    if kind.starts_with("import:") || kind.starts_with("require:") {
        return;
    }
    let kind = format!("{kind}@{}", config.target.as_deref().unwrap_or("esnext"));
    let kind = kind.as_str();
    let file = dir.join(CONFIGS);
    let mut all = read_configs(&file);
    let Ok(value) = serde_json::to_value(config) else { return };
    if all.get(kind) == Some(&value) {
        return;
    }
    all.insert(kind.to_string(), value);
    let tmp = file.with_extension(format!("tmp{}", std::process::id()));
    if std::fs::create_dir_all(dir).and_then(|_| std::fs::write(&tmp, serde_json::to_vec_pretty(&all).unwrap_or_default())).and_then(|_| std::fs::rename(&tmp, &file)).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// The graph configs to warm, keyed `<kind>@<target>`: this checkout's last boot, else the release's `engine/boot-graphs.json`, whose paths start
/// with `${root}` (the repository root).
pub fn remembered_configs(dir: &Path, rune_root: &Path) -> Vec<(String, Config)> {
    let mut all = read_configs(&dir.join(CONFIGS));
    if all.is_empty() {
        let repo = rune_root.join("../..").canonicalize().unwrap_or_else(|_| rune_root.join("../.."));
        let text = std::fs::read_to_string(rune_root.join("engine/boot-graphs.json")).unwrap_or_default();
        let repo = serde_json::to_string(&repo.to_string_lossy()).unwrap_or_default();
        all = serde_json::from_str(&text.replace(&format!("\"{ROOT_TOKEN}"), &repo[..repo.len() - 1])).unwrap_or_default();
    }
    all.into_iter().filter_map(|(kind, v)| Some((kind, serde_json::from_value(v).ok()?))).collect()
}
