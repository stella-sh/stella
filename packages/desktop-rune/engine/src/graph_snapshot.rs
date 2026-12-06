//! Module-graph snapshots: a full build whose every unit is already in the VM's unit cache is kept on disk with
//! everything the build depended on (each file with the digest of the bytes it consumed, each directory it listed,
//! each path a resolution looked at, the package manifests the bundler resolved through, the lockfile). A later
//! process that asks a fresh pipeline for the same full build gets the same reply back without parsing, resolving or
//! transforming anything while all of it still holds. A file under `.cache/js-graphs/` per config and transpiler
//! build; the reply text is stored verbatim after a one-line header.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use stella_jsvm::BytecodeCache;
use stella_transpile::{Config, Input, ModulesRequest};

const VERSION: u32 = 2;

use stella_transpile::RACY_NS;

#[derive(Serialize, Deserialize)]
struct Header {
    v: u32,
    units: Vec<String>,
    inputs: Vec<Input>,
    built_ns: i128,
}

pub use stella_transpile::now_ns;

fn file_for(dir: &Path, config: &Config) -> PathBuf {
    let config = serde_json::to_string(config).unwrap_or_default();
    let key = stella_transpile::hash36(format!("{VERSION}\n{}\n{}\n{config}", stella_transpile::PIPELINE_VERSION, stella_transpile::FINGERPRINT).as_bytes());
    dir.join(format!("{key}.graph"))
}

/// Whether `request` asks for a whole graph from nothing (a boot), the only build a snapshot answers.
pub fn answers(request: &ModulesRequest) -> bool {
    request.omit_cached && request.have.is_empty() && request.deps.is_none() && request.helpers.is_none() && request.sync_token.is_none()
}

/// An input changed recently enough that an equal stamp doesn't prove equal content.
fn racy(input: &Input, built_ns: i128) -> bool {
    input.stamp.is_none_or(|s| s.changed_ns() + RACY_NS >= built_ns)
}

/// Whether an input still is what the build read: an equal stamp, and equal content for a file whose stamp could
/// hide an edit (a racy one, or any on Windows, which has no change time).
fn holds(input: &Input, built_ns: i128) -> bool {
    let by_content = input.digest.is_some() && (cfg!(not(unix)) || racy(input, built_ns));
    input.stamp.is_some() && input.current() == input.stamp && (!by_content || input.same_content() == Some(true))
}

/// The first input that no longer holds.
fn changed(inputs: &[Input], built_ns: i128) -> Option<String> {
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).clamp(1, 16);
    let chunk = inputs.len().div_ceil(threads).max(1);
    std::thread::scope(|s| {
        let parts: Vec<_> = inputs.chunks(chunk).map(|part| s.spawn(move || part.iter().find(|i| !holds(i, built_ns)).map(|i| i.path.clone()))).collect();
        parts.into_iter().find_map(|h| h.join().unwrap_or(Some("a check failed".into())))
    })
}

/// The stored reply for `config`, when everything the build depended on still holds and every unit is still cached.
pub fn load(dir: &Path, config: &Config, cache: &BytecodeCache) -> Option<String> {
    check(dir, config, cache).ok()
}

/// `load`, or why there is no stored reply to give.
pub fn check(dir: &Path, config: &Config, cache: &BytecodeCache) -> Result<String, String> {
    let t0 = std::time::Instant::now();
    let text = std::fs::read_to_string(file_for(dir, config)).map_err(|_| "no snapshot".to_string())?;
    let (head, reply) = text.split_once('\n').ok_or("no header")?;
    let header: Header = serde_json::from_str(head).map_err(|e| e.to_string())?;
    if header.v != VERSION {
        return Err("other version".into());
    }
    let t1 = std::time::Instant::now();
    if let Some(k) = header.units.iter().find(|k| !cache.contains(Some(k), &[])) {
        return Err(format!("unit {k} isn't cached"));
    }
    let t2 = std::time::Instant::now();
    if let Some(path) = changed(&header.inputs, header.built_ns) {
        return Err(format!("{path} changed"));
    }
    if crate::boot_probe::enabled() {
        let ms = |a: std::time::Instant, b: std::time::Instant| (b - a).as_secs_f64() * 1000.0;
        let extra = serde_json::json!({ "readMs": ms(t0, t1), "unitsMs": ms(t1, t2), "stampsMs": ms(t2, std::time::Instant::now()), "stamps": header.inputs.len() });
        crate::boot_probe::mark_at("snapshot-load", crate::metrics::epoch_ms(), extra);
    }
    Ok(reply.to_string())
}

/// Why a build can't be kept, if it can't: an input it read is unknown, changed since, or (without a digest of the
/// consumed bytes) changed so close to the build's start that a later edit could keep its stamp.
fn unfit(inputs: &[Input], built_ns: i128) -> Option<String> {
    inputs.iter().find_map(|i| match i.stamp {
        None => Some(format!("{} has no stamp", i.path)),
        Some(_) if i.current() != i.stamp => Some(format!("{} changed during the build", i.path)),
        // A resolver probe stands for a path's existence and link target, which a same-tick write can't hide.
        Some(_) if i.digest.is_none() && !i.link && racy(i, built_ns) => Some(format!("{} changed within {}s of the build", i.path, RACY_NS / 1_000_000_000)),
        Some(_) => None,
    })
}

/// Keeps `reply` for the next boot. `units` are every unit key the build named, all cached; `built_ns` is when the
/// build started reading. Returns why it wasn't kept.
pub fn store(dir: &Path, config: &Config, units: Vec<String>, inputs: Vec<Input>, built_ns: i128, reply: &str) -> Result<(), String> {
    if let Some(why) = unfit(&inputs, built_ns) {
        return Err(why);
    }
    let head = serde_json::to_string(&Header { v: VERSION, units, inputs, built_ns }).map_err(|e| e.to_string())?;
    let mut body = String::with_capacity(head.len() + reply.len() + 1);
    body.push_str(&head);
    body.push('\n');
    body.push_str(reply);
    publish(&file_for(dir, config), body.as_bytes())
}

/// Writes `path` whole through a temporary file no other writer shares, then renames it into place.
fn publish(path: &Path, bytes: &[u8]) -> Result<(), String> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let dir = path.parent().ok_or("no directory")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!("tmp{}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    let written = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp).and_then(|mut f| {
        use std::io::Write;
        f.write_all(bytes)
    });
    if let Err(e) = written.and_then(|_| std::fs::rename(&tmp, path)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

const CONFIGS: &str = "boot-configs";

/// The kind of graph a pipeline name builds (`ui-1` and `ui-2` are both `ui`).
pub fn kind_of(name: &str) -> &str {
    name.trim_end_matches(|c: char| c.is_ascii_digit()).trim_end_matches('-')
}

fn recorded_name(kind: &str, config: &Config) -> String {
    format!("{kind}@{}.json", config.target.as_deref().unwrap_or("esnext"))
}

/// `config` with every path made relative to its root (`root` itself becomes empty), so a record holds for the tree it
/// is replayed against rather than the one it was made in.
fn relative(config: &Config) -> Option<Config> {
    let root = config.root.clone();
    let rel = |p: &Path| p.strip_prefix(&root).ok().map(Path::to_path_buf);
    let mut c = config.clone();
    c.root = PathBuf::new();
    c.entry = rel(&config.entry)?;
    c.ui_src = rel(&config.ui_src)?;
    c.read_roots = config.read_roots.iter().map(|p| rel(p)).collect::<Option<_>>()?;
    c.host_files = config.host_files.iter().map(|(k, v)| Some((rel(Path::new(k))?.to_string_lossy().into_owned(), v.clone()))).collect::<Option<_>>()?;
    Some(c)
}

fn rebased(config: &Config, root: &Path) -> Config {
    let mut c = config.clone();
    c.root = root.to_path_buf();
    c.entry = root.join(&config.entry);
    c.ui_src = root.join(&config.ui_src);
    c.read_roots = config.read_roots.iter().map(|p| root.join(p)).collect();
    c.host_files = config.host_files.iter().map(|(k, v)| (root.join(k).to_string_lossy().into_owned(), v.clone())).collect();
    c
}

/// Records the config a boot built `name`'s graph with, for `stella-engine --warm-units`: one file per kind and
/// target, written whole, so recorders of different graphs never overwrite each other. Graphs built for an import
/// or require, and configs with paths outside their root, aren't recorded.
pub fn remember_config(dir: &Path, name: &str, config: &Config) {
    let kind = kind_of(name);
    if kind.starts_with("import:") || kind.starts_with("require:") {
        return;
    }
    let Some(rel) = relative(config) else { return };
    let file = dir.join(CONFIGS).join(recorded_name(kind, config));
    let Ok(text) = serde_json::to_vec_pretty(&rel) else { return };
    if std::fs::read(&file).is_ok_and(|old| old == text) {
        return;
    }
    let _ = publish(&file, &text);
}

/// The graph configs to warm for `target` under `repo_root`, by kind: this checkout's recorded boots, and for a kind
/// none recorded, the release's `<rune root>/engine/boot-graphs.json` (made by `scripts/build-boot-graphs.ts`). Every
/// path is rebased onto `repo_root`.
pub fn remembered_configs(dir: &Path, rune_root: &Path, repo_root: &Path, target: &str) -> Vec<(String, Config)> {
    let mut all: std::collections::BTreeMap<String, Config> = std::collections::BTreeMap::new();
    let release = std::fs::read_to_string(rune_root.join("engine/boot-graphs.json")).ok().and_then(|t| serde_json::from_str::<std::collections::BTreeMap<String, Config>>(&t).ok());
    for (key, config) in release.into_iter().flatten() {
        if let Some((kind, t)) = key.split_once('@') && t == target {
            all.insert(kind.to_string(), config);
        }
    }
    for entry in std::fs::read_dir(dir.join(CONFIGS)).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((kind, t)) = name.strip_suffix(".json").and_then(|n| n.split_once('@')) else { continue };
        if t != target {
            continue;
        }
        if let Some(config) = std::fs::read(entry.path()).ok().and_then(|b| serde_json::from_slice::<Config>(&b).ok()) {
            all.insert(kind.to_string(), config);
        }
    }
    all.into_iter().map(|(kind, config)| (kind, rebased(&config, repo_root))).collect()
}