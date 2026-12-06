use std::cell::Cell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

thread_local! {
    static OWNER: Cell<u32> = const { Cell::new(0) };
}

/// Tags the handles created on this thread while it lives with `owner` (a VM's set of native modules), so that
/// set can take back everything its VM left open with [`Handles::drain_owner`].
pub struct OwnerScope(u32);

pub fn owned_by(owner: u32) -> OwnerScope {
    OwnerScope(OWNER.replace(owner))
}

impl Drop for OwnerScope {
    fn drop(&mut self) {
        OWNER.set(self.0);
    }
}

/// A fresh owner id for [`owned_by`].
pub fn new_owner() -> u32 {
    static NEXT: AtomicU32 = AtomicU32::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

/// Positive integer handles over native objects, as every streaming or stateful namespace hands to JS.
pub struct Handles<T> {
    next: Arc<AtomicU32>,
    items: Mutex<HashMap<u32, (u32, T)>>,
}

impl<T> Default for Handles<T> {
    fn default() -> Self {
        Handles {
            next: Arc::new(AtomicU32::new(1)),
            items: Mutex::new(HashMap::new()),
        }
    }
}

impl<T> Handles<T> {
    /// A table numbering from the same counter as `other`, for kinds JS routes through one handle space.
    pub fn sharing<U>(other: &Handles<U>) -> Self {
        Handles {
            next: other.next.clone(),
            items: Mutex::new(HashMap::new()),
        }
    }
    pub fn insert(&self, item: T) -> u32 {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.lock().insert(id, (OWNER.get(), item));
        id
    }
    pub fn remove(&self, id: u32) -> Option<T> {
        self.lock().remove(&id).map(|(_, item)| item)
    }
    pub fn with<R>(&self, id: u32, f: impl FnOnce(&mut T) -> R) -> Option<R> {
        self.lock().get_mut(&id).map(|(_, item)| f(item))
    }
    pub fn keys(&self) -> Vec<u32> {
        self.lock().keys().copied().collect()
    }
    /// Removes and returns every item created under `owner`.
    pub fn drain_owner(&self, owner: u32) -> Vec<(u32, T)> {
        let mut items = self.lock();
        let ids: Vec<u32> = items
            .iter()
            .filter(|(_, (o, _))| *o == owner)
            .map(|(id, _)| *id)
            .collect();
        ids.into_iter()
            .filter_map(|id| items.remove(&id).map(|(_, item)| (id, item)))
            .collect()
    }
    /// Ids of the items created under `owner`.
    pub fn owned(&self, owner: u32) -> Vec<u32> {
        self.lock()
            .iter()
            .filter(|(_, (o, _))| *o == owner)
            .map(|(id, _)| *id)
            .collect()
    }
    pub fn len(&self) -> usize {
        self.lock().len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<u32, (u32, T)>> {
        self.items.lock().unwrap_or_else(|e| e.into_inner())
    }
}
