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

const VERSION: u32 = 3;
/// Larger than any graph reply; a bigger file is damage, never read.
const MAX_BYTES: u64 = 256 << 20;

use stella_transpile::RACY_NS;

#[derive(Serialize, Deserialize)]
struct Header {
    v: u32,
    /// The snapshot's own name (`key_for`): a file copied or renamed onto another config's name is not its reply.
    key: String,
    units: Vec<String>,
    inputs: Vec<Input>,
    built_ns: i128,
    /// Length and XXH3-128 (hex) of the reply that follows the header line.
    len: usize,
    digest: String,
}

fn digest_of(reply: &str) -> String {
    format!("{:032x}", xxhash_rust::xxh3::xxh3_128(reply.as_bytes()))
}

/// The directory graph snapshots and recorded configs live in, under the same trust rule as the unit cache
/// (`stella_jsvm::fsafe`): this user's and writable by nobody else, else a private one for this run.
pub fn dir(rune_root: &Path) -> PathBuf {
    static DIRS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<PathBuf, PathBuf>>> = std::sync::OnceLock::new();
    let wanted = rune_root.join(".cache/js-graphs");
    DIRS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner()).entry(wanted.clone()).or_insert_with(|| stella_jsvm::fsafe::trusted_root(&wanted)).clone()
}

pub use stella_transpile::now_ns;

fn key_for(config: &Config) -> String {
    let config = serde_json::to_string(config).unwrap_or_default();
    stella_transpile::hash36(format!("{VERSION}\n{}\n{}\n{config}", stella_transpile::PIPELINE_VERSION, stella_transpile::FINGERPRINT).as_bytes())
}

fn file_for(dir: &Path, config: &Config) -> PathBuf {
    dir.join(format!("{}.graph", key_for(config)))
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
/// hide an edit (a racy one, or any on Windows, which has no change time); a file whose change time alone moved
/// (bun links package files from its shared cache, so another install moves their link count) still holds while it
/// has the same content, and a directory whose stamp moved while it lists the same entries.
fn holds(input: &Input, built_ns: i128) -> bool {
    let Some(stamp) = input.stamp else { return false };
    let now = input.current();
    if now != input.stamp {
        return match now {
            Some(now) if stamp.same_but_ctime(&now) => input.same_content() == Some(true),
            _ => input.same_listing(),
        };
    }
    let by_content = input.digest.is_some() && (cfg!(not(unix)) || racy(input, built_ns));
    !by_content || input.same_content() == Some(true)
}

/// Up to this many inputs are checked on the calling thread: a few hundred stats take about 2 ms there, while the
/// kernel's check, the first thing a boot does, spawned its workers while the window and GPU were still being set up and
/// waited about 30 ms for them (Linux, 4 cores).
const SERIAL_MAX: usize = 1024;

/// The first input that no longer holds.
fn changed(inputs: &[Input], built_ns: i128) -> Option<String> {
    if inputs.len() <= SERIAL_MAX {
        return inputs.iter().find(|i| !holds(i, built_ns)).map(|i| i.path.clone());
    }
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).clamp(1, 16);
    let chunk = inputs.len().div_ceil(threads).max(1);
    std::thread::scope(|s| {
        let parts: Vec<_> = inputs.chunks(chunk).map(|part| s.spawn(move || part.iter().find(|i| !holds(i, built_ns)).map(|i| i.path.clone()))).collect();
        parts.into_iter().find_map(|h| h.join().unwrap_or(Some("a check failed".into())))
    })
}

/// The stored reply for `config` and the unit keys it names, when everything the build depended on still holds and
/// every unit is still cached.
pub fn load(dir: &Path, config: &Config, cache: &BytecodeCache) -> Option<(String, Vec<String>)> {
    check(dir, config, cache).ok()
}

/// The snapshot file's text, read only when it is a regular file inside `dir` within `MAX_BYTES`.
fn read_bounded(path: &Path) -> Result<String, String> {
    use std::io::Read;
    let file = stella_jsvm::fsafe::open_file(path).map_err(|_| "no snapshot".to_string())?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    if size > MAX_BYTES {
        return Err(format!("{size} bytes is larger than any graph"));
    }
    let mut text = String::new();
    file.take(MAX_BYTES + 1).read_to_string(&mut text).map_err(|e| e.to_string())?;
    Ok(text)
}

/// `load`, or why there is no stored reply to give. A snapshot whose envelope doesn't hold (truncated, damaged, another
/// config's, unparsable) is removed, so no later boot reads it again.
pub fn check(dir: &Path, config: &Config, cache: &BytecodeCache) -> Result<(String, Vec<String>), String> {
    let t0 = std::time::Instant::now();
    let path = file_for(dir, config);
    let mut text = read_bounded(&path)?;
    let header = match envelope(&text, config) {
        Ok(header) => header,
        Err(why) => {
            quarantine_file(&path);
            return Err(format!("quarantined: {why}"));
        }
    };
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
    touch(&path);
    let at = text.find('\n').map_or(text.len(), |n| n + 1);
    text.drain(..at);
    Ok((text, header.units))
}

/// The header of a snapshot whose envelope holds: this version, this config's key, and a reply of the recorded length
/// and digest.
fn envelope(text: &str, config: &Config) -> Result<Header, String> {
    let (head, reply) = text.split_once('\n').ok_or("no header")?;
    let header: Header = serde_json::from_str(head).map_err(|e| format!("header: {e}"))?;
    if header.v != VERSION {
        return Err("other version".into());
    }
    if header.key != key_for(config) {
        return Err("another config's snapshot".into());
    }
    if header.len != reply.len() || header.digest != digest_of(reply) {
        return Err("the reply is not the one recorded".into());
    }
    Ok(header)
}

/// Removes `config`'s snapshot (a reply that failed to load); true when there was one.
pub fn quarantine(dir: &Path, config: &Config) -> bool {
    quarantine_file(&file_for(dir, config))
}

fn quarantine_file(path: &Path) -> bool {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else { return false };
    stella_jsvm::fsafe::Dir::open(parent).is_ok_and(|d| d.remove_file(name))
}

fn touch(path: &Path) {
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name())
        && let Ok(d) = stella_jsvm::fsafe::Dir::open(parent)
    {
        d.touch(name);
    }
}

/// Once per process, off the boot path: deletes abandoned temps, snapshots unused for `UNUSED_FOR` (other engine or
/// pipeline builds, other configs, dynamic import graphs), and while the directory holds more than `HIGH`, the least
/// recently used ones unused for `IDLE_FOR`. Every graph a boot or import uses is touched on each hit, so live ones
/// stay young. Only regular `*.graph` and temp files directly in the directory are deleted.
pub fn sweep(dir: &Path) {
    const UNUSED_FOR: std::time::Duration = std::time::Duration::from_secs(14 * 24 * 3600);
    const IDLE_FOR: std::time::Duration = std::time::Duration::from_secs(24 * 3600);
    const ABANDONED: std::time::Duration = std::time::Duration::from_secs(600);
    const HIGH: u64 = 32 << 20;
    let Ok(listing) = stella_jsvm::fsafe::Dir::open(dir) else { return };
    let mut graphs = Vec::new();
    for name in listing.names() {
        let Some(text) = name.to_str() else { continue };
        let Some(st) = listing.stat(&name).filter(|s| s.kind == stella_jsvm::fsafe::Kind::File) else { continue };
        let age = st.modified.elapsed().unwrap_or_default();
        if text.contains(".tmp") {
            if age > ABANDONED {
                listing.remove_file(&name);
            }
        } else if text.ends_with(".graph") {
            graphs.push((age, st.len, name));
        }
    }
    graphs.sort_by_key(|g| std::cmp::Reverse(g.0));
    let mut total: u64 = graphs.iter().map(|g| g.1).sum();
    for (age, len, name) in graphs {
        if (age > UNUSED_FOR || (total > HIGH && age > IDLE_FOR)) && listing.remove_file(&name) {
            total -= len;
        }
    }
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
    let inputs = stella_transpile::with_fallbacks(inputs);
    if let Some(why) = unfit(&inputs, built_ns) {
        return Err(why);
    }
    let head = serde_json::to_string(&Header { v: VERSION, key: key_for(config), units, inputs, built_ns, len: reply.len(), digest: digest_of(reply) }).map_err(|e| e.to_string())?;
    let mut body = String::with_capacity(head.len() + reply.len() + 1);
    body.push_str(&head);
    body.push('\n');
    body.push_str(reply);
    publish(&file_for(dir, config), body.as_bytes())
}

/// Writes `path` whole through a temporary file no other writer shares, makes it durable, then renames it into place
/// and syncs the directory.
fn publish(path: &Path, bytes: &[u8]) -> Result<(), String> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let dir = path.parent().ok_or("no directory")?;
    stella_jsvm::fsafe::create_private(dir).map_err(|e| e.to_string())?;
    if !stella_jsvm::fsafe::real_dir(dir) {
        return Err(format!("{} is a link", dir.display()));
    }
    let tmp = path.with_extension(format!("tmp{}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    let mut open = std::fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }
    let written = open.open(&tmp).and_then(|mut f| {
        use std::io::Write;
        f.write_all(bytes)?;
        f.sync_all()
    });
    if let Err(e) = written.and_then(|_| std::fs::rename(&tmp, path)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    #[cfg(unix)]
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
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
/// target, written whole, so recorders of different graphs never overwrite each other. A graph built for one file (an
/// import, a require or a worker entry, named `<how>:<file>`: lazy prose like the release notes, a worker) is recorded
/// as `<how>~<its entry's hash>`, so an update's prewarm builds those units too. Configs with paths outside their root
/// (a file of the user's, not the app's) aren't recorded.
pub fn remember_config(dir: &Path, name: &str, config: &Config) {
    let Some(rel) = relative(config) else { return };
    let kind = match name.split_once(':') {
        Some((how, _)) => format!("{how}~{:016x}", xxhash_rust::xxh3::xxh3_64(rel.entry.to_string_lossy().as_bytes())),
        None => kind_of(name).to_string(),
    };
    if kind.contains([':', '/', '\\', '@']) {
        return;
    }
    let file = dir.join(CONFIGS).join(recorded_name(&kind, config));
    let Ok(text) = serde_json::to_vec_pretty(&rel) else { return };
    let old = std::fs::read(&file).ok();
    if old.as_deref() == Some(text.as_slice()) {
        return;
    }
    if let Some(old) = old.and_then(|o| serde_json::from_slice::<serde_json::Value>(&o).ok())
        && let Ok(serde_json::Value::Object(new)) = serde_json::to_value(&rel)
    {
        let changed: Vec<&str> = new.iter().filter(|(k, v)| old.get(k.as_str()) != Some(v)).map(|(k, _)| k.as_str()).collect();
        if !changed.is_empty() {
            eprintln!("[graphs] {kind} boot config changed since it was recorded ({}): a prewarm made from the old record built other units", changed.join(", "));
        }
    }
    let _ = publish(&file, &text);
}

/// The graph configs to warm for `target` under `repo_root`, by kind: this checkout's recorded boots, and for a kind
/// none recorded, the release's `<rune root>/engine/boot-graphs.json` (made by `scripts/build-boot-graphs.ts`). Every
/// path is rebased onto `repo_root`. Records this target can't use (unreadable, not a config, not named `<kind>@<target>.json`)
/// come back as errors, so a prewarm never silently skips a graph a boot recorded.
pub fn remembered_configs(dir: &Path, rune_root: &Path, repo_root: &Path, target: &str) -> (Vec<(String, Config)>, Vec<String>) {
    let mut all: std::collections::BTreeMap<String, Config> = std::collections::BTreeMap::new();
    let release = read_bounded(&rune_root.join("engine/boot-graphs.json")).ok().and_then(|t| serde_json::from_str::<std::collections::BTreeMap<String, Config>>(&t).ok());
    for (key, config) in release.into_iter().flatten() {
        if let Some((kind, t)) = key.split_once('@') && t == target {
            all.insert(kind.to_string(), config);
        }
    }
    let mut unusable = Vec::new();
    for entry in std::fs::read_dir(dir.join(CONFIGS)).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(stem) = name.strip_suffix(".json") else { continue };
        let Some((kind, t)) = stem.split_once('@') else {
            unusable.push(format!("{name}: not named <kind>@<target>.json"));
            continue;
        };
        if t != target {
            continue;
        }
        match read_bounded(&entry.path()).and_then(|b| serde_json::from_str::<Config>(&b).map_err(|e| e.to_string())) {
            Ok(config) => {
                all.insert(kind.to_string(), config);
            }
            Err(why) => unusable.push(format!("{name}: {why}")),
        }
    }
    (all.into_iter().map(|(kind, config)| (kind, rebased(&config, repo_root))).collect(), unusable)
}