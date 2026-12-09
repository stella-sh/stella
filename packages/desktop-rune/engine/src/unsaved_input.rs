//! Text a person put in a field that a hibernation would lose: the woken generation rebuilds every field from its own
//! state, and only the fields the UI keeps itself come back with it.

use std::collections::HashMap;
use std::sync::Mutex;

use crate::input::InputState;
use crate::props::Props;

/// Fields whose text the UI keeps across a host reboot itself (the chat composer's per-conversation drafts).
const KEPT_BY_UI: [&str; 1] = ["composer-input:"];

static FIELDS: Mutex<Option<HashMap<u32, &'static str>>> = Mutex::new(None);

fn kind(p: &Props, st: &InputState) -> Option<&'static str> {
    if !st.user || st.edit.text.is_empty() || p.read_only || p.disabled {
        return None;
    }
    if !crate::swap_view::recordable(p) {
        return Some("secret field");
    }
    let kept = p.id.as_deref().is_some_and(|id| KEPT_BY_UI.iter().any(|k| id.starts_with(k)));
    (!kept).then_some("typed field")
}

/// Field `n` changed (typed, pasted, restored or set by the host).
pub fn note(n: u32, st: &InputState) {
    let what = crate::engine::read(|e| e.tree.get(n).and_then(|node| kind(&node.props, st)));
    let mut fields = FIELDS.lock().unwrap_or_else(|e| e.into_inner());
    let fields = fields.get_or_insert_with(HashMap::new);
    match what {
        Some(what) => {
            fields.insert(n, what);
        }
        None => {
            fields.remove(&n);
        }
    }
}

/// Field `n` left the tree.
pub fn forget(n: u32) {
    if let Some(fields) = FIELDS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        fields.remove(&n);
    }
}

/// Whether some field holds text of the person's that the woken host would not show again.
pub fn any() -> bool {
    FIELDS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|f| !f.is_empty())
}
