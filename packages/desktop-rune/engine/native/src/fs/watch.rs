//! fs.watch on the OS's change notification (inotify, FSEvents, ReadDirectoryChangesW) through one shared watcher.
//! Kernel watches cost nothing while nothing changes: no polling, no wakeups.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use notify::event::{EventKind, ModifyKind};
use notify::{RecursiveMode, Watcher};

use crate::error::{NodeError, Result};
use crate::events::{SinkSlot, Val};

struct Entry {
    root: PathBuf,
    recursive: bool,
    file: bool,
    wakes: Option<WakeFilter>,
}

/// Which changes under a watch kept past its generation's reset wake the host: what its owner would act on.
#[derive(Clone, Default)]
pub struct WakeFilter {
    /// Exact relative names; empty: any.
    pub names: Vec<String>,
    /// Name endings that count; empty: any.
    pub suffixes: Vec<String>,
    pub skip_suffixes: Vec<String>,
    /// Path components (directory names) whose contents never count.
    pub skip_dirs: Vec<String>,
}

impl WakeFilter {
    fn accepts(&self, name: &str) -> bool {
        if !self.names.is_empty() && !self.names.iter().any(|n| n == name) {
            return false;
        }
        if !self.suffixes.is_empty() && !self.suffixes.iter().any(|s| name.ends_with(s.as_str())) {
            return false;
        }
        if self.skip_suffixes.iter().any(|s| name.ends_with(s.as_str())) {
            return false;
        }
        !Path::new(name).components().any(|c| self.skip_dirs.iter().any(|d| c.as_os_str() == d.as_str()))
    }
}

impl Entry {
    fn key(&self) -> (PathBuf, bool) {
        (self.root.clone(), self.recursive && !self.file)
    }
}

type Wake = Box<dyn Fn(&'static str) + Send + Sync>;

static WAKE: OnceLock<Wake> = OnceLock::new();

/// What a change under a watch kept past its generation's reset calls: the engine's host wake.
pub fn set_wake(f: impl Fn(&'static str) + Send + Sync + 'static) {
    let _ = WAKE.set(Box::new(f));
}

/// The cutover between the host's decision to hibernate and its generation's reset. A change the owner of a watch kept
/// past the reset acts on is stamped here; once fenced, such a change wakes the host instead of reaching only the
/// generation being disposed.
struct Fence {
    fenced: bool,
    last_change_ms: u64,
}

static FENCE: Mutex<Fence> = Mutex::new(Fence { fenced: false, last_change_ms: 0 });

fn fence_state() -> std::sync::MutexGuard<'static, Fence> {
    FENCE.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// Fences kept watches for a hibernation: from now until `unfence`, a change they wake for wakes the host. True when
/// such a change came within `quiet_ms` before the fence (the host is not quiet).
pub fn fence(quiet_ms: u64) -> bool {
    let mut f = fence_state();
    f.fenced = true;
    f.last_change_ms > 0 && now_ms().saturating_sub(f.last_change_ms) < quiet_ms
}

/// The hibernation was called off, or the generation is reset and its kept watches are dormant.
pub fn unfence() {
    fence_state().fenced = false;
}

/// Epoch ms of the last change a kept watch's owner acts on, or 0.
pub fn last_change_ms() -> u64 {
    fence_state().last_change_ms
}

/// Notes a change kept watches wake for; true when it must wake the host now (fenced).
fn note_kept_change() -> bool {
    let mut f = fence_state();
    f.last_change_ms = now_ms();
    f.fenced
}

fn wake_host() {
    if let Some(w) = WAKE.get() {
        w("source");
    }
}

#[derive(Default)]
struct State {
    entries: HashMap<u32, Entry>,
    /// Kernel watches per (path, recursive), shared by handles on the same path.
    roots: HashMap<(PathBuf, bool), u32>,
    next: u32,
    /// Watches marked `wake_on_change` that outlived their generation: a change under one wakes the host, once.
    dormant: Vec<Entry>,
    dormant_fired: bool,
}

#[derive(Clone, Default)]
pub struct Watches {
    state: Arc<Mutex<State>>,
    /// Locked apart from `state`: the watcher's own thread delivers events under `state`, and a watcher call can wait for that thread.
    watcher: Arc<Mutex<Option<notify::RecommendedWatcher>>>,
    pub sink: SinkSlot,
}

impl Watches {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn watcher(&self) -> std::sync::MutexGuard<'_, Option<notify::RecommendedWatcher>> {
        self.watcher.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn watch(&self, path: &str, recursive: bool) -> Result<u32> {
        let root = std::path::absolute(path).unwrap_or_else(|_| PathBuf::from(path));
        let meta = std::fs::metadata(&root).map_err(|e| NodeError::io(&e, "watch", Some(path), None))?;
        let mut w = self.watcher();
        if w.is_none() {
            let state = self.state.clone();
            let sink = self.sink.clone();
            *w = Some(notify::recommended_watcher(move |r: notify::Result<notify::Event>| deliver(&state, &sink, r)).map_err(|e| watch_error(e, path))?);
        }
        let key = (root.clone(), recursive && !meta.is_file());
        if !self.lock().roots.contains_key(&key) {
            let mode = if key.1 { RecursiveMode::Recursive } else { RecursiveMode::NonRecursive };
            w.as_mut().expect("created above").watch(&root, mode).map_err(|e| watch_error(e, path))?;
        }
        let mut s = self.lock();
        *s.roots.entry(key).or_insert(0) += 1;
        s.next += 1;
        let handle = s.next;
        s.entries.insert(handle, Entry { root, recursive, file: meta.is_file(), wakes: None });
        let dormant = std::mem::take(&mut s.dormant);
        let gone = release_roots(&mut s, &dormant);
        drop(s);
        if let Some(w) = w.as_mut() {
            for root in gone {
                let _ = w.unwatch(&root);
            }
        }
        Ok(handle)
    }

    /// Keeps `handle`'s kernel watch across a reset of its generation so a change under it wakes the host.
    pub fn wake_on_change(&self, handle: u32, filter: WakeFilter) {
        if let Some(e) = self.lock().entries.get_mut(&handle) {
            e.wakes = Some(filter);
        }
    }

    pub fn unwatch(&self, handle: u32) {
        let mut w = self.watcher();
        let (root, last_for_root, none_left) = {
            let mut s = self.lock();
            let Some(e) = s.entries.remove(&handle) else { return };
            let key = e.key();
            let left = s.roots.get_mut(&key).map(|n| {
                *n -= 1;
                *n
            });
            if left == Some(0) {
                s.roots.remove(&key);
            }
            (e.root, left == Some(0), s.entries.is_empty() && s.dormant.is_empty())
        };
        if last_for_root && let Some(w) = w.as_mut() {
            let _ = w.unwatch(&root);
        }
        if none_left {
            self.lock().roots.clear();
            *w = None;
        }
    }

    pub fn close_all(&self) {
        let mut w = self.watcher();
        let (gone, keep) = {
            let mut s = self.lock();
            let (kept, dropped): (Vec<Entry>, Vec<Entry>) = s.entries.drain().map(|(_, e)| e).partition(|e| e.wakes.is_some());
            let mut gone = release_roots(&mut s, &dropped);
            let stale = std::mem::take(&mut s.dormant);
            gone.extend(release_roots(&mut s, &stale));
            s.dormant_fired = false;
            s.dormant = kept;
            (gone, !s.dormant.is_empty())
        };
        if !keep {
            self.lock().roots.clear();
            *w = None;
        } else if let Some(w) = w.as_mut() {
            for root in gone {
                let _ = w.unwatch(&root);
            }
        }
    }
}

fn deliver(state: &Mutex<State>, sink: &SinkSlot, r: notify::Result<notify::Event>) {
    let event = match r {
        Ok(e) => e,
        Err(e) => {
            let s = state.lock().unwrap_or_else(|e| e.into_inner());
            for &h in s.entries.keys() {
                sink.emit(h, "error", vec![Val::Str(watch_error_code(&e).into()), Val::Str(e.to_string())]);
            }
            invalidate(s);
            return;
        }
    };
    if event.need_rescan() {
        let s = state.lock().unwrap_or_else(|e| e.into_inner());
        for &h in s.entries.keys() {
            sink.emit(h, "rename", vec![Val::Null]);
        }
        invalidate(s);
        return;
    }
    let kind = match event.kind {
        EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)) => "rename",
        EventKind::Modify(_) | EventKind::Any => "change",
        EventKind::Access(_) | EventKind::Other => return,
    };
    let mut s = state.lock().unwrap_or_else(|e| e.into_inner());
    let mut kept: Option<&Path> = None;
    for path in &event.paths {
        for (&h, e) in s.entries.iter() {
            if let Some(name) = relative(e, path) {
                if e.wakes.as_ref().is_some_and(|f| f.accepts(name.as_deref().unwrap_or(""))) {
                    kept = kept.or(Some(path));
                }
                sink.emit(h, kind, vec![name.map_or(Val::Null, Val::Str)]);
            }
        }
    }
    let dormant = event.paths.iter().find(|path| {
        s.dormant.iter().any(|e| match (relative(e, path), &e.wakes) {
            (Some(name), Some(filter)) => filter.accepts(name.as_deref().unwrap_or("")),
            _ => false,
        })
    });
    let fenced = kept.is_some() && note_kept_change();
    let by = if fenced { kept } else if dormant.is_some() && !std::mem::replace(&mut s.dormant_fired, true) { dormant.map(|p| p.as_path()) } else { None };
    drop(s);
    if let Some(path) = by {
        eprintln!("[watch] {} changed: {kind} wakes the host", path.display());
        wake_host();
    }
}

/// The watcher failed or lost events (the OS asks for a rescan): every kept watch may have missed a change its owner
/// acts on, so it counts as one.
fn invalidate(mut s: std::sync::MutexGuard<'_, State>) {
    let kept = s.entries.values().any(|e| e.wakes.is_some());
    let fenced = kept && note_kept_change();
    let dormant = !s.dormant.is_empty() && !std::mem::replace(&mut s.dormant_fired, true);
    drop(s);
    if fenced || dormant {
        eprintln!("[watch] the watcher lost events: a rescan wakes the host");
        wake_host();
    }
}

/// Drops `entries`' counts from the shared kernel watches; returns the roots no handle uses any more.
fn release_roots(s: &mut State, entries: &[Entry]) -> Vec<PathBuf> {
    let mut gone = Vec::new();
    for e in entries {
        let key = e.key();
        if let Some(n) = s.roots.get_mut(&key) {
            *n -= 1;
            if *n == 0 {
                s.roots.remove(&key);
                gone.push(key.0);
            }
        }
    }
    gone
}

/// The filename Node reports for `path` under a watch, or None when the watch doesn't cover it.
fn relative(e: &Entry, path: &Path) -> Option<Option<String>> {
    let base = |p: &Path| p.file_name().map(|n| n.to_string_lossy().into_owned());
    if e.file || path == e.root {
        return (path == e.root).then(|| base(path));
    }
    let rest = path.strip_prefix(&e.root).ok()?;
    if !e.recursive && rest.components().count() != 1 {
        return None;
    }
    Some(Some(rest.to_string_lossy().into_owned()))
}

fn watch_error_code(e: &notify::Error) -> &'static str {
    match &e.kind {
        notify::ErrorKind::Io(io) => crate::error::code_of(io).0,
        notify::ErrorKind::PathNotFound => "ENOENT",
        notify::ErrorKind::MaxFilesWatch => "ENOSPC",
        _ => "EIO",
    }
}

fn watch_error(e: notify::Error, path: &str) -> NodeError {
    NodeError::sys(watch_error_code(&e), "watch", Some(path), None)
}