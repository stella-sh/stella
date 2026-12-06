use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicU32, Ordering};

/// Positive integer handles over native objects, as every streaming or stateful namespace hands to JS.
pub struct Handles<T> {
    next: Arc<AtomicU32>,
    items: Mutex<HashMap<u32, T>>,
}

impl<T> Default for Handles<T> {
    fn default() -> Self {
        Handles { next: Arc::new(AtomicU32::new(1)), items: Mutex::new(HashMap::new()) }
    }
}

impl<T> Handles<T> {
    /// A table numbering from the same counter as `other`, for kinds JS routes through one handle space.
    pub fn sharing<U>(other: &Handles<U>) -> Self {
        Handles { next: other.next.clone(), items: Mutex::new(HashMap::new()) }
    }
    pub fn insert(&self, item: T) -> u32 {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.lock().insert(id, item);
        id
    }
    pub fn remove(&self, id: u32) -> Option<T> {
        self.lock().remove(&id)
    }
    pub fn with<R>(&self, id: u32, f: impl FnOnce(&mut T) -> R) -> Option<R> {
        self.lock().get_mut(&id).map(f)
    }
    pub fn keys(&self) -> Vec<u32> {
        self.lock().keys().copied().collect()
    }
    pub fn len(&self) -> usize {
        self.lock().len()
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<u32, T>> {
        self.items.lock().unwrap_or_else(|e| e.into_inner())
    }
}
