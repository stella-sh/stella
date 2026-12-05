//! fs.watch on the OS's change notification (inotify, FSEvents, ReadDirectoryChangesW) through one shared watcher.
//! Kernel watches cost nothing while nothing changes: no polling, no wakeups.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use notify::event::{EventKind, ModifyKind};
use notify::{RecursiveMode, Watcher};

use crate::error::{NodeError, Result};
use crate::events::{SinkSlot, Val};

struct Entry {
    root: PathBuf,
    recursive: bool,
    file: bool,
}

#[derive(Default)]
struct State {
    entries: HashMap<u32, Entry>,
    /// Kernel watches per (path, recursive), shared by handles on the same path.
    roots: HashMap<(PathBuf, bool), u32>,
    next: u32,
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
        s.entries.insert(handle, Entry { root, recursive, file: meta.is_file() });
        Ok(handle)
    }

    pub fn unwatch(&self, handle: u32) {
        let mut w = self.watcher();
        let (root, last_for_root, none_left) = {
            let mut s = self.lock();
            let Some(e) = s.entries.remove(&handle) else { return };
            let key = (e.root.clone(), e.recursive && !e.file);
            let left = s.roots.get_mut(&key).map(|n| {
                *n -= 1;
                *n
            });
            if left == Some(0) {
                s.roots.remove(&key);
            }
            (e.root, left == Some(0), s.entries.is_empty())
        };
        if last_for_root && let Some(w) = w.as_mut() {
            let _ = w.unwatch(&root);
        }
        if none_left {
            *w = None;
        }
    }

    pub fn close_all(&self) {
        let mut w = self.watcher();
        {
            let mut s = self.lock();
            s.entries.clear();
            s.roots.clear();
        }
        *w = None;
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
                return;
            }
        };
        let kind = match event.kind {
            EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)) => "rename",
            EventKind::Modify(_) | EventKind::Any => "change",
            EventKind::Access(_) | EventKind::Other => return,
        };
        let s = state.lock().unwrap_or_else(|e| e.into_inner());
        for path in &event.paths {
            for (&h, e) in s.entries.iter() {
                if let Some(name) = relative(e, path) {
                    sink.emit(h, kind, vec![name.map_or(Val::Null, Val::Str)]);
                }
            }
        }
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