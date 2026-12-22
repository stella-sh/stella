use std::collections::{BTreeSet, HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};

use crate::props::{Kind, Props};
use crate::protocol::Op;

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
    pub ver: u64,
    pub prop_ver: u64,
}

#[derive(Default)]
pub struct Tree {
    pub nodes: IdMap<Node>,
    clock: u64,
    pub dirty: IdSet,
    pub removed: Vec<u32>,
    pub lifted: BTreeSet<u32>,
    pub(crate) live: IdSet,
    pub live_above: IdSet,
    pub clip_of: IdMap<Vec<u32>>,
    pub clippers: IdSet,
    pub web_above: IdSet,
    pub fx: IdSet,
    pub inputs: IdSet,
    pub webviews: IdSet,
    pub by_id: HashMap<String, Vec<u32>>,
    pub closing: IdMap<std::time::Instant>,
    pub morph_absorbed: IdSet,
    pub morph_releasing: IdMap<std::time::Instant>,
    fresh: Vec<u32>,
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

    pub fn lifted_in(&self, window: u32) -> Vec<u32> {
        self.lifted.iter().copied().filter(|n| self.window_of(*n) == Some(window)).collect()
    }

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

    pub fn find_key(&self, key: &str) -> Option<u32> {
        let ids = self.by_id.get(key)?;
        let mut detached = None;
        for &id in ids {
            if crate::last_frame::is_ours(id) {
                continue;
            }
            match self.window_of(id) {
                Some(w) if self.nodes.get(&w).is_some_and(|w| w.props.isolated) => {}
                Some(_) => return Some(id),
                None => {
                    detached.get_or_insert(id);
                }
            }
        }
        detached
    }

    pub fn find_key_in(&self, key: &str, window: u32) -> Option<u32> {
        let ids = self.by_id.get(key)?;
        ids.iter().copied().find(|&id| self.window_of(id) == Some(window))
    }

    fn index_id(&mut self, id: u32, key: &str) {
        let entry = self.by_id.entry(key.to_owned()).or_default();
        if !entry.contains(&id) {
            entry.push(id);
        }
    }

    fn unindex_id(&mut self, id: u32, key: &str) {
        if let Some(list) = self.by_id.get_mut(key) {
            list.retain(|&x| x != id);
            if list.is_empty() {
                self.by_id.remove(key);
            }
        }
    }

    pub fn find_window(&self, key: &str) -> Option<u32> {
        self.nodes.get(&0)?.children.iter().copied().find(|w| !crate::last_frame::is_ours(*w) && self.nodes.get(w).is_some_and(|n| n.props.id.as_deref() == Some(key)))
    }

    pub fn settle(&mut self) {
        if !std::mem::take(&mut self.live_moved) {
            return;
        }
        let mut newly_absorbed: Vec<u32> = Vec::new();
        let mut unplaced: Vec<u32> = Vec::new();
        for id in std::mem::take(&mut self.fresh) {
            if !self.nodes.contains_key(&id) || self.closing.contains_key(&id) {
                continue;
            }
            if self.window_of(id).is_none() {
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
            if let Some(ref key) = n.props.id {
                self.unindex_id(id, key);
            }
            crate::view::forget_size(id);
            crate::scroll_indicator::forget(id);
            self.closing.remove(&id);
            self.morph_absorbed.remove(&id);
            self.morph_releasing.remove(&id);
            self.just_absorbed.remove(&id);
            self.removed.push(id);
            self.lifted.remove(&id);
            self.fx.remove(&id);
            self.inputs.remove(&id);
            self.webviews.remove(&id);
            if self.live.remove(&id) {
                self.live_moved = true;
            }
            for c in n.children {
                self.destroy(c);
            }
        }
    }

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

    pub fn finish_closing(&mut self, done: &[u32]) {
        let now = std::time::Instant::now();
        let gone: Vec<u32> = self.closing.iter().filter(|(id, at)| done.contains(id) || now.duration_since(**at) > crate::fx::CLOSE_MAX).map(|(id, _)| *id).collect();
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
    }

    pub fn apply(&mut self, op: Op) {
        match op {
            Op::Create { id, kind } => {
                if matches!(kind, Kind::Video | Kind::Audio | Kind::Webview | Kind::Pdf) {
                    self.live.insert(id);
                }
                match kind {
                    Kind::Input => { self.inputs.insert(id); }
                    Kind::Webview => { self.webviews.insert(id); }
                    _ => {}
                }
                self.nodes.insert(id, Node { kind, ..Default::default() });
                self.fresh.push(id);
            }
            Op::Props { id, props } => {
                if let Some(n) = self.nodes.get_mut(&id)
                    && n.kind == Kind::Vector
                    && props.drawing_rest != 0
                    && n.props.drawing_rest == props.drawing_rest
                    && crate::media::redraw_vector(id, &props)
                {
                    n.props = props;
                    return;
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
                let old_id = self.nodes.get(&id).and_then(|n| n.props.id.clone());
                let new_id = props.id.clone();
                if old_id != new_id {
                    if let Some(ref old) = old_id {
                        self.unindex_id(id, old);
                    }
                    if let Some(ref new) = new_id {
                        self.index_id(id, new);
                    }
                }
                if let Some(n) = self.nodes.get_mut(&id) {
                    n.props = props;
                    n.prop_ver = n.prop_ver.wrapping_add(1);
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
