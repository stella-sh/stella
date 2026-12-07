//! The retained mirror of the TS element tree. Root children are `<window>` nodes; every
//! mutation bumps versions up to the root and marks the owning window dirty.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};

use crate::props::{Kind, Props};
use crate::protocol::Op;

/// Fast non-cryptographic hasher for internal monotonic `u32` node IDs.
#[derive(Default)]
pub struct FxU32Hasher(u64);

impl Hasher for FxU32Hasher {
    #[inline(always)]
    fn finish(&self) -> u64 {
        self.0
    }
    #[inline(always)]
    fn write(&mut self, bytes: &[u8]) {
        let mut h = self.0;
        for &b in bytes {
            h = (h.rotate_left(5) ^ (b as u64)).wrapping_mul(0x517c_c1b7_2722_0a95);
        }
        self.0 = h;
    }
    #[inline(always)]
    fn write_u32(&mut self, i: u32) {
        self.0 = (self.0.rotate_left(5) ^ (i as u64)).wrapping_mul(0x517c_c1b7_2722_0a95);
    }
}

pub type IdMap<V> = HashMap<u32, V, BuildHasherDefault<FxU32Hasher>>;
pub type IdSet = HashSet<u32, BuildHasherDefault<FxU32Hasher>>;

#[derive(Default)]
pub struct Node {
    pub kind: Kind,
    pub props: Box<Props>,
    pub children: Vec<u32>,
    pub parent: u32,
    /// Bumped whenever this node or anything under it changes; the memo version.
    pub ver: u64,
}

#[derive(Default)]
pub struct Tree {
    pub nodes: IdMap<Node>,
    clock: u64,
    /// Windows (root children) whose subtree changed since the last take.
    pub dirty: IdSet,
    /// Nodes removed since the last take (webviews and inputs drop their native state).
    pub removed: Vec<u32>,
    /// Nodes built at their window's root (fixed layers, anchored overlays), in creation order.
    pub lifted: BTreeSet<u32>,
    /// Nodes whose element carries state the window keeps (inputs, media, webviews).
    pub live: IdSet,
    /// Ancestors of live nodes: never memoized, since a cached subtree would hold stale state.
    pub live_above: IdSet,
    /// Each webview's scrolling or clipping ancestors, nearest first, which its native view must
    /// stay inside.
    pub clip_of: IdMap<Vec<u32>>,
    pub clippers: IdSet,
    /// Ancestors of webviews, up to their window: where siblings drawn over a native view are found.
    pub web_above: IdSet,
    /// Nodes with effect props (`fx`, `light`, `lit`): their windows draw through `fx::Comp`.
    pub fx: IdSet,
    /// Removed `morphFrom` glass elements kept (childless, inert) while their glass morphs back
    /// into its source, since when; `fx::Comp` reports when to let them go.
    pub closing: IdMap<std::time::Instant>,
    /// Standalone glass triggers currently absorbed by a unified `morphFrom` menu/popover:
    /// their own glass is hidden by `fx::Comp` and their children fade/scale out in `view`.
    pub morph_absorbed: IdSet,
    /// Recently released unified triggers whose children are springing back in (`opacity 0 -> 1`).
    pub morph_releasing: IdMap<std::time::Instant>,
    /// Nodes created since the last `settle`: only a menu that has just mounted is absorbed
    /// there, ahead of `fx::Comp` seeing it drawn.
    fresh: Vec<u32>,
    /// Triggers `settle` absorbed for menus mounted in the latest commit, which `fx::Comp` hasn't
    /// drawn yet: a sync it worked out before they mounted mustn't release them.
    just_absorbed: IdSet,
    live_moved: bool,
}

impl Tree {
    pub fn new() -> Self {
        let mut t = Tree::default();
        t.nodes.insert(0, Node { kind: Kind::Col, ..Default::default() });
        t
    }

    pub fn get(&self, id: u32) -> Option<&Node> {
        self.nodes.get(&id)
    }

    /// The `<window>` node above `id` (itself for a window), if attached.
    pub fn window_of(&self, mut id: u32) -> Option<u32> {
        for _ in 0..4096 {
            let n = self.nodes.get(&id)?;
            if n.parent == 0 {
                return self.nodes.get(&0).filter(|r| r.children.contains(&id)).map(|_| id);
            }
            id = n.parent;
        }
        None
    }

    /// Lifted nodes shown in `window`.
    pub fn lifted_in(&self, window: u32) -> Vec<u32> {
        self.lifted.iter().copied().filter(|n| self.window_of(*n) == Some(window)).collect()
    }

    /// The `dir` a lifted node takes from where it sits in the tree, as CSS direction reaches
    /// fixed descendants: its own, else its nearest ancestor's.
    pub fn dir_of(&self, mut id: u32) -> Option<&str> {
        for _ in 0..4096 {
            let n = self.nodes.get(&id)?;
            if let Some(d) = n.props.dir.as_deref() {
                return Some(d);
            }
            if n.parent == 0 {
                return None;
            }
            id = n.parent;
        }
        None
    }

    /// The node with `id` `key`, one shown in a window over one React holds detached. Elements of
    /// an `isolated` window are found only by [`Tree::find_key_in`].
    pub fn find_key(&self, key: &str) -> Option<u32> {
        let mut detached = None;
        for (id, n) in &self.nodes {
            if n.props.id.as_deref() == Some(key) {
                match self.window_of(*id) {
                    Some(w) if self.nodes.get(&w).is_some_and(|w| w.props.isolated) => {}
                    Some(_) => return Some(*id),
                    None => { detached.get_or_insert(*id); }
                }
            }
        }
        detached
    }

    /// The node with `id` `key` in `window`.
    pub fn find_key_in(&self, key: &str, window: u32) -> Option<u32> {
        self.nodes.iter().find(|(id, n)| n.props.id.as_deref() == Some(key) && self.window_of(**id) == Some(window)).map(|(id, _)| *id)
    }

    /// The window whose `id` is `key`.
    pub fn find_window(&self, key: &str) -> Option<u32> {
        self.nodes.get(&0)?.children.iter().copied().find(|w| self.nodes.get(w).is_some_and(|n| n.props.id.as_deref() == Some(key)))
    }

    /// Recomputes `live_above` after the tree's shape changed.
    pub fn settle(&mut self) {
        if !std::mem::take(&mut self.live_moved) {
            return;
        }
        // Immediately absorb the standalone glass triggers of unified `morphFrom` menus mounted in
        // this commit, so frame 0 starts crossfading with zero delay. Only those: whether a glass
        // that has been up a while absorbs its source is `fx::Comp`'s to say (`take_trigger_sync`).
        // Asking again here on every later commit hid sources for good: the chat's scroll button
        // grows out of the composer in their shared glass group, and while the composer sits on
        // its own glass over a viewer, that button read as a menu absorbing it, which nothing
        // ever released.
        let mut newly_absorbed: Vec<u32> = Vec::new();
        let mut unplaced: Vec<u32> = Vec::new();
        for id in std::mem::take(&mut self.fresh) {
            if !self.nodes.contains_key(&id) || self.closing.contains_key(&id) {
                continue;
            }
            if self.window_of(id).is_none() {
                // Not in a window yet: a later commit may place it.
                unplaced.push(id);
                continue;
            }
            if self.fx.contains(&id)
                && let Some(trigger) = crate::fx::unified_trigger(self, id)
                && !self.morph_absorbed.contains(&trigger)
            {
                newly_absorbed.push(trigger);
            }
        }
        self.fresh = unplaced;
        self.just_absorbed.clear();
        for trigger in newly_absorbed {
            self.morph_releasing.remove(&trigger);
            self.morph_absorbed.insert(trigger);
            self.just_absorbed.insert(trigger);
            self.touch(trigger);
        }
        self.live_above.clear();
        self.clip_of.clear();
        self.clippers.clear();
        self.web_above.clear();
        for &l in &self.live {
            let web = self.nodes.get(&l).is_some_and(|n| n.kind == Kind::Webview);
            if web {
                let chain = self.clippers_above(l);
                if !chain.is_empty() {
                    self.clippers.extend(chain.iter().copied());
                    self.clip_of.insert(l, chain);
                }
            }
            let mut id = self.nodes.get(&l).map_or(0, |n| n.parent);
            for _ in 0..4096 {
                if id == 0 {
                    break;
                }
                let new_live = self.live_above.insert(id);
                let new_web = web && self.web_above.insert(id);
                if !new_live && !new_web {
                    break;
                }
                id = self.nodes.get(&id).map_or(0, |n| n.parent);
            }
        }
    }

    /// The spring an element under `id` moves with when it names none, as the built tree hands it
    /// down: the nearest one above it that names one (`instant` included), none past a lifted
    /// element (built at its window's root) or at the window, whose root lands changes at once.
    fn inherited_motion(&self, mut id: u32) -> Option<rune::Spring> {
        for _ in 0..4096 {
            let Some(n) = self.nodes.get(&id) else { break };
            if let Some(m) = crate::view::own_motion(&n.props) {
                return m;
            }
            if id == 0 || n.kind == Kind::Window || n.props.lifted() {
                break;
            }
            id = n.parent;
        }
        None
    }

    fn clippers_above(&self, id: u32) -> Vec<u32> {
        let mut out = Vec::new();
        let Some(mut id) = self.nodes.get(&id).map(|n| n.parent) else { return out };
        for _ in 0..4096 {
            let Some(n) = self.nodes.get(&id) else { break };
            if id == 0 || n.kind == Kind::Window {
                break;
            }
            if n.props.scroll_y || n.props.scroll_x || n.props.clip.is_some() {
                out.push(id);
            }
            id = n.parent;
        }
        out
    }

    pub fn touch(&mut self, mut id: u32) {
        self.clock += 1;
        let v = self.clock;
        for _ in 0..4096 {
            let Some(n) = self.nodes.get_mut(&id) else { return };
            n.ver = v;
            if id == 0 {
                return;
            }
            let parent = n.parent;
            if parent == 0 {
                self.dirty.insert(id);
            }
            id = parent;
        }
    }

    fn detach(&mut self, parent: u32, child: u32) {
        if let Some(p) = self.nodes.get_mut(&parent) {
            p.children.retain(|c| *c != child);
        }
    }

    fn destroy(&mut self, id: u32) {
        if let Some(n) = self.nodes.remove(&id) {
            crate::view::forget_size(id);
            crate::view::forget_live(id);
            crate::scroll_indicator::forget(id);
            self.closing.remove(&id);
            self.morph_absorbed.remove(&id);
            self.morph_releasing.remove(&id);
            self.just_absorbed.remove(&id);
            self.removed.push(id);
            self.lifted.remove(&id);
            self.fx.remove(&id);
            if self.live.remove(&id) {
                self.live_moved = true;
            }
            for c in n.children {
                self.destroy(c);
            }
        }
    }

    /// Synchronizes unified morph trigger content visibility with `fx::Comp`'s live morph state:
    /// `want` is, for each window it drew, the triggers its menus absorb there now.
    /// Returns true if any trigger changed state (caller should wake dirty windows).
    pub fn sync_morph_triggers(&mut self, want: &HashMap<u32, HashSet<u32>>) -> bool {
        let mut changed = false;
        let now = std::time::Instant::now();
        let to_release: Vec<u32> = self
            .morph_absorbed
            .iter()
            .copied()
            .filter(|id| !self.just_absorbed.contains(id))
            .filter(|&id| self.window_of(id).and_then(|w| want.get(&w)).is_some_and(|hidden| !hidden.contains(&id)))
            .collect();
        self.just_absorbed.clear();
        let want_hidden: Vec<u32> = want.values().flatten().copied().collect();
        for id in to_release {
            self.morph_absorbed.remove(&id);
            if self.nodes.contains_key(&id) {
                self.morph_releasing.insert(id, now);
                self.touch(id);
                changed = true;
            }
        }
        for id in want_hidden {
            if self.nodes.contains_key(&id) && self.morph_absorbed.insert(id) {
                self.morph_releasing.remove(&id);
                self.touch(id);
                changed = true;
            }
        }
        self.morph_releasing.retain(|id, at| self.nodes.contains_key(id) && now.duration_since(*at) < std::time::Duration::from_millis(450));
        changed
    }

    fn detach_from_old(&mut self, child: u32) {
        if let Some(old) = self.nodes.get(&child).map(|c| c.parent)
            && self.nodes.get(&old).is_some_and(|p| p.children.contains(&child))
        {
            self.detach(old, child);
            self.touch(old);
        }
    }

    /// Lets closing elements go: the ones `fx::Comp` reported back in their source, and any held
    /// longer than `fx::CLOSE_MAX`.
    pub fn finish_closing(&mut self, done: &[u32]) -> bool {
        let now = std::time::Instant::now();
        let gone: Vec<u32> = self.closing.iter().filter(|(id, at)| done.contains(id) || now.duration_since(**at) > crate::fx::CLOSE_MAX).map(|(id, _)| *id).collect();
        let any = !gone.is_empty();
        for id in gone {
            let parent = self.nodes.get(&id).map_or(0, |n| n.parent);
            self.live_moved = true;
            if parent == 0 {
                self.dirty.insert(id);
            }
            self.detach(parent, id);
            self.destroy(id);
            self.touch(parent);
        }
        any
    }

    pub fn apply(&mut self, op: Op) {
        match op {
            Op::Create { id, kind } => {
                if matches!(kind, Kind::Input | Kind::Video | Kind::Audio | Kind::Webview) {
                    self.live.insert(id);
                }
                self.nodes.insert(id, Node { kind, ..Default::default() });
                self.fresh.push(id);
            }
            Op::Props { id, props } => {
                // A `<vector>` whose drawing alone changed (an animated mascot's frame, a canvas
                // redrawn every frame) redraws in place: the window shows it on its next frame
                // without building its view or committing its tree again.
                if let Some(n) = self.nodes.get_mut(&id)
                    && n.kind == Kind::Vector
                    && props.drawing_rest != 0
                    && n.props.drawing_rest == props.drawing_rest
                    && crate::media::redraw_vector(id, &props)
                {
                    n.props = props;
                    return;
                }
                // A phone's field whose text alone changed, to what its native view typed (TS echoing
                // the field's own `input`), shows it already: nothing to build or draw.
                #[cfg(any(target_os = "ios", target_os = "android"))]
                if let Some(n) = self.nodes.get_mut(&id)
                    && n.kind == Kind::Input
                    && props.value_rest != 0
                    && n.props.value_rest == props.value_rest
                    && crate::input::echo(id, props.value.as_deref())
                {
                    n.props = props;
                    return;
                }
                // One whose transform alone moved, and is bound live, draws it where it is without
                // building its window again (`view::live_props`).
                if let Some(n) = self.nodes.get(&id) {
                    let only_transform = props.transform_rest != 0 && n.props.transform_rest == props.transform_rest && !self.web_above.contains(&id);
                    let inherited = || self.inherited_motion(n.parent);
                    if crate::view::live_props(id, n.kind, &n.props, &props, only_transform, &inherited) {
                        if let Some(n) = self.nodes.get_mut(&id) {
                            n.props = props;
                        }
                        return;
                    }
                }
                if self.web_above.contains(&id) {
                    self.live_moved = true;
                }
                if crate::fx::has_fx(&props) {
                    self.fx.insert(id);
                } else {
                    self.fx.remove(&id);
                }
                if props.lifted() {
                    self.lifted.insert(id);
                } else {
                    self.lifted.remove(&id);
                }
                if let Some(n) = self.nodes.get_mut(&id) {
                    n.props = props;
                }
                self.touch(id);
            }
            Op::Append { parent, child } => {
                self.live_moved = true;
                self.detach_from_old(child);
                if let Some(p) = self.nodes.get_mut(&parent) {
                    p.children.push(child);
                }
                if let Some(c) = self.nodes.get_mut(&child) {
                    c.parent = parent;
                }
                self.touch(child);
            }
            Op::Insert { parent, child, before } => {
                self.live_moved = true;
                self.detach_from_old(child);
                if let Some(p) = self.nodes.get_mut(&parent) {
                    let at = p.children.iter().position(|c| *c == before).unwrap_or(p.children.len());
                    p.children.insert(at, child);
                }
                if let Some(c) = self.nodes.get_mut(&child) {
                    c.parent = parent;
                }
                self.touch(child);
            }
            Op::Remove { parent, child } if parent != 0 && !self.closing.contains_key(&child) && self.nodes.get(&child).is_some_and(|n| crate::fx::morphs(&n.props)) => {
                self.live_moved = true;
                // A menu going back into its button keeps its rows, which ride inside the shrinking
                // glass (`fx::move_content`); other closing glass lets its content go at once.
                if crate::fx::unified_trigger(self, child).is_none() {
                    for c in self.nodes.get_mut(&child).map(|n| std::mem::take(&mut n.children)).unwrap_or_default() {
                        self.destroy(c);
                    }
                }
                self.closing.insert(child, std::time::Instant::now());
                self.touch(child);
            }
            Op::Remove { parent, child } => {
                self.live_moved = true;
                if parent == 0 {
                    self.dirty.insert(child);
                }
                self.detach(parent, child);
                self.destroy(child);
                self.touch(parent);
            }
            Op::Commit { .. } | Op::Cmd(_) | Op::Blob { .. } | Op::FreeBlob { .. } => {}
        }
    }
}
