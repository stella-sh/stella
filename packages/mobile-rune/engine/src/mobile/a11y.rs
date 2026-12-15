//! Screen readers (VoiceOver, TalkBack) on the phone. Rune builds a semantic tree of what it
//! draws (roles, names, values, states, actions, bounds), but its platform adapters stop at the
//! desktops and Rune's own Android activity; the phone engine draws through an embedded
//! `LayerHost`, so it feeds the tree to the apps itself.
//!
//! While a reader listens (`sme_a11y_active`), each frame takes the tree's changes from an
//! `AccessibilityLink` and keeps them in an AccessKit consumer tree. The app is told the tree
//! changed (`a11yDirty`, once until it reads) and asks for the list a reader moves through
//! (`elements`): the tree flattened into reading order, one entry per thing a reader stops on
//! (a button with its text folded into its name, a paragraph, a heading, a link), in window
//! points, with the app's own native views (text fields, web pages) in their place. Actions
//! (activate, adjust, scroll) run through the same handlers a finger reaches.

use std::cell::RefCell;

use accesskit::{Action, NodeId, Rect, Role, Toggled, TreeId};
use accesskit_consumer::{NodeRef, Tree};
use rune::AccessibilityLink;
use rune_a11y::ak_compat::{from_ak_action, to_ak_tree_update};
use serde_json::{Value, json};

use crate::windows::Win;

/// What the root is called when a reader asks.
const NAME: &str = "Stella";

struct Listening {
    link: AccessibilityLink,
    tree: Option<Tree>,
    /// The app was told the tree changed and hasn't read it since.
    told: bool,
    /// Bumped by every update the tree takes.
    generation: u64,
}

thread_local! {
    static STATE: RefCell<Option<Listening>> = const { RefCell::new(None) };
}

pub fn active() -> bool {
    STATE.with(|s| s.borrow().is_some())
}

/// A reader started (`on`) or stopped listening. Starting builds the whole tree at the next
/// update; stopping drops it, and the runtime stops building it.
pub fn set_active(rt: &mut rune::Runtime<Win>, on: bool) {
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        match (on, s.is_some()) {
            (true, false) => {
                let link = AccessibilityLink::new();
                link.activate();
                // What shows now, at once: the link's own tree waits for the next frame.
                let tree = Some(Tree::new(to_ak_tree_update(rt.accessibility_tree()), true));
                *s = Some(Listening { link, tree, told: false, generation: 1 });
            }
            (false, true) => {
                // A fresh link drops the runtime's tree the first time it is serviced.
                let mut fresh = AccessibilityLink::new();
                let _ = fresh.service(rt, NAME);
                *s = None;
            }
            _ => {}
        }
    });
    if on {
        update(rt);
    }
}

/// After each frame (and on activation): takes what the frame changed in the tree.
pub fn update(rt: &mut rune::Runtime<Win>) {
    let tell = STATE.with(|s| {
        let mut s = s.borrow_mut();
        let Some(l) = s.as_mut() else { return false };
        let Some(update) = l.link.service(rt, NAME) else { return false };
        let update = to_ak_tree_update(update);
        match l.tree.as_mut() {
            Some(tree) => tree.update_and_process_changes(update, &mut Ignore),
            None if update.tree.is_some() => l.tree = Some(Tree::new(update, true)),
            None => return false,
        }
        l.generation += 1;
        !std::mem::replace(&mut l.told, true)
    });
    if tell {
        crate::native::send(json!({ "t": "a11yDirty" }));
    }
}

struct Ignore;
impl accesskit_consumer::TreeChangeHandler for Ignore {
    fn node_added(&mut self, _: &NodeRef) {}
    fn node_updated(&mut self, _: &NodeRef, _: &NodeRef) {}
    fn focus_moved(&mut self, _: Option<&NodeRef>, _: Option<&NodeRef>) {}
    fn node_removed(&mut self, _: &NodeRef) {}
}

/// The list a reader moves through, as JSON: `{generation, screen, focus, items: [...]}`. Each
/// item: `id`; `kind` (`button`, `link`, `heading`, `text`, `image`, `toggle`, `adjustable`,
/// `field` for one of the app's native views, `input` for a field Rune draws itself); `label`,
/// `value`, `hint`; `frame` `[x, y, w, h]` in window points; `actions` it takes; states
/// (`selected`, `checked`, `disabled`, `expanded`, `level`); `native` and `web` for the app's
/// own views; `offscreen` for one scrolled out of sight inside a list that shows (or under the
/// bars over it). What a page or a sheet drawn over it covers is left out.
/// `screen` names what is up (the open dialogs): a change is a new screen to a reader.
pub fn elements(rt: &rune::Runtime<Win>) -> Value {
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        let Some(l) = s.as_mut() else { return json!({ "items": [] }) };
        l.told = false;
        let Some(tree) = l.tree.as_ref() else { return json!({ "generation": l.generation, "items": [] }) };
        let state = tree.state();
        let root = state.root();
        let scale = root.direct_transform().as_coeffs()[0].max(0.01);
        let screen = root.bounding_box().map(|r| points(r, scale)).unwrap_or(Rect::new(0.0, 0.0, 1e5, 1e5));
        let mut flat = Flat { rt, scale, screen, items: Vec::new(), dialogs: Vec::new() };
        for child in root.children() {
            flat.walk(&child, Seen::Shown);
        }
        let focus = state.focus().map(|f| f.locate().0.0);
        json!({ "generation": l.generation, "screen": flat.dialogs.join(","), "focus": focus, "items": flat.items })
    })
}

/// An item's place relative to the screen as its ancestors show it.
#[derive(Clone, Copy, PartialEq)]
enum Seen {
    Shown,
    /// Inside a list that shows, scrolled out of sight: a reader may still move to it, and the
    /// list scrolls it into view.
    InList,
}

struct Flat<'r> {
    rt: &'r rune::Runtime<Win>,
    scale: f64,
    screen: Rect,
    items: Vec<Value>,
    dialogs: Vec<String>,
}

fn points(r: Rect, scale: f64) -> Rect {
    Rect::new(r.x0 / scale, r.y0 / scale, r.x1 / scale, r.y1 / scale)
}

fn meets(a: Rect, b: Rect) -> bool {
    a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1
}

fn nonempty(s: Option<String>) -> Option<String> {
    s.map(|s| once(s.trim()).to_owned()).filter(|s| !s.is_empty())
}

/// A phrase drawn twice over itself (a shimmer's highlight layer) is named once: "a b a b" → "a b".
fn once(s: &str) -> &str {
    let words: Vec<&str> = s.split_whitespace().collect();
    let half = words.len() / 2;
    if half == 0 || words.len() % 2 != 0 || words[..half] != words[half..] {
        return s;
    }
    let mut seen = 0;
    for (i, c) in s.char_indices() {
        if c.is_whitespace() && (i == 0 || !s[..i].ends_with(char::is_whitespace)) {
            seen += 1;
            if seen == half {
                return &s[..i];
            }
        }
    }
    s
}

/// What a reader says for `node`'s content: its own name or text, else its children's, in order.
fn text_of(node: &NodeRef, out: &mut Vec<String>) {
    if node.is_hidden() {
        return;
    }
    if let Some(t) = nonempty(node.label()).or_else(|| nonempty(node.value())) {
        out.push(t);
        return;
    }
    for c in node.children() {
        text_of(&c, out);
    }
}

fn joined(node: &NodeRef) -> Option<String> {
    let mut parts = Vec::new();
    for c in node.children() {
        text_of(&c, &mut parts);
    }
    // A text drawn twice over itself (a shimmer's highlight) is read once.
    parts.dedup();
    (!parts.is_empty()).then(|| once(&parts.join(" ")).to_owned())
}

/// Whether `node` holds more than one block of text (paragraphs, headings, list items).
fn structured(node: &NodeRef) -> bool {
    fn count(n: &NodeRef, k: &mut u32) {
        for c in n.children() {
            if *k > 1 || c.is_hidden() {
                continue;
            }
            if matches!(c.role(), Role::Paragraph | Role::Heading | Role::ListItem | Role::Blockquote | Role::Code) {
                *k += 1;
            } else {
                count(&c, k);
            }
        }
    }
    let mut k = 0;
    count(node, &mut k);
    k > 1
}

/// Whether a control sits inside `node` (a status line with its Stop button): such a node is
/// read part by part, so the control stays one of its own.
fn holds_control(node: &NodeRef) -> bool {
    // Links in a paragraph are read with it and reached on their own (`Flat::links`).
    node.children().any(|c| {
        !c.is_hidden()
            && c.role() != Role::Link
            && (supports(&c, Action::Click) || matches!(c.role(), Role::Button | Role::DefaultButton | Role::CheckBox | Role::Switch | Role::Slider | Role::TextInput) || holds_control(&c))
    })
}

fn supports(node: &NodeRef, a: Action) -> bool {
    node.data().supports_action(a)
}

fn is_text(role: Role) -> bool {
    matches!(
        role,
        Role::Label | Role::Paragraph | Role::Heading | Role::Caption | Role::Code | Role::Blockquote | Role::Emphasis | Role::Strong | Role::Mark | Role::Time | Role::Abbr | Role::Math | Role::ListMarker | Role::Note | Role::Status | Role::Alert | Role::Log | Role::Marquee | Role::Timer | Role::Definition | Role::Term | Role::Figure | Role::FigureCaption | Role::Legend
    )
}

impl Flat<'_> {
    fn walk(&mut self, node: &NodeRef, seen: Seen) {
        if node.is_hidden() {
            return;
        }
        let role = node.role();
        if node.is_modal() || node.is_dialog() {
            self.dialogs.push(node.locate().0.0.to_string());
        }
        let frame = node.bounding_box().map(|r| points(r, self.scale));
        // Out of sight and not in a list that shows: a drawer pushed aside, a page slid away.
        let off = frame.is_some_and(|f| !meets(f, self.screen));
        if off && seen == Seen::Shown {
            return;
        }
        // The app's own text field or web page over this box.
        if let Some(key) = node.author_id()
            && let Some((n, web, shows)) = crate::native::native_for_key(key)
        {
            if shows {
                let label = nonempty(node.label()).or_else(|| nonempty(node.data().placeholder().map(str::to_owned)));
                self.push(node, "field", label, None, frame, seen, json!({ "native": n, "web": web }));
            }
            return;
        }
        let clicks = supports(node, Action::Click);
        let adjusts = supports(node, Action::Increment) || supports(node, Action::Decrement);
        let toggle = node.toggled().is_some();
        let control = clicks || adjusts || toggle || node.is_text_input()
            || matches!(role, Role::Button | Role::DefaultButton | Role::Link | Role::CheckBox | Role::RadioButton | Role::Switch | Role::Tab | Role::MenuItem | Role::MenuItemCheckBox | Role::MenuItemRadio | Role::Slider | Role::SpinButton | Role::ComboBox | Role::ListBoxOption | Role::TreeItem);
        // A pressable reply or card holding paragraphs and headings (or marked an article, as a
        // chat message is) is read part by part, as a page is; a press on any part still reaches it.
        if control && role != Role::Article && !(matches!(role, Role::GenericContainer | Role::Group | Role::Article | Role::Section | Role::Region | Role::ListItem) && structured(node)) {
            let kind = if node.is_text_input() {
                "input"
            } else if adjusts || matches!(role, Role::Slider | Role::SpinButton) {
                "adjustable"
            } else if toggle || matches!(role, Role::CheckBox | Role::Switch | Role::RadioButton) {
                "toggle"
            } else if role == Role::Link {
                "link"
            } else if role == Role::Tab {
                "tab"
            } else {
                "button"
            };
            let label = nonempty(node.label()).or_else(|| joined(node));
            let value = if node.is_text_input() || adjusts { nonempty(node.value()) } else { None };
            self.push(node, kind, label, value, frame, seen, json!({}));
            return;
        }
        let scrolls = node.scroll_y().is_some() || node.scroll_x().is_some() || supports(node, Action::ScrollDown) || supports(node, Action::ScrollUp);
        let inner = if scrolls && !off { Seen::InList } else { seen };
        if (is_text(role) || role == Role::Image) && !holds_control(node) {
            let label = nonempty(node.label()).or_else(|| nonempty(node.value())).or_else(|| joined(node));
            if label.is_some() {
                let kind = match role {
                    Role::Heading => "heading",
                    Role::Image => "image",
                    _ => "text",
                };
                self.push(node, kind, label, None, frame, seen, json!({}));
                // Links inside a paragraph stay reachable on their own.
                for c in node.children() {
                    self.links(&c, seen);
                }
                return;
            }
        }
        // A dialog's own name is read where it begins, as its title.
        if node.is_dialog()
            && let Some(label) = nonempty(node.data().label().map(str::to_owned))
        {
            self.push(node, "heading", Some(label), None, frame, seen, json!({}));
        }
        for c in node.children() {
            self.walk(&c, inner);
        }
    }

    fn links(&mut self, node: &NodeRef, seen: Seen) {
        if node.is_hidden() {
            return;
        }
        if node.role() == Role::Link {
            let frame = node.bounding_box().map(|r| points(r, self.scale));
            let label = nonempty(node.label()).or_else(|| joined(node));
            self.push(node, "link", label, None, frame, seen, json!({}));
            return;
        }
        for c in node.children() {
            self.links(&c, seen);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn push(&mut self, node: &NodeRef, kind: &str, label: Option<String>, value: Option<String>, frame: Option<Rect>, seen: Seen, mut extra: Value) {
        let Some(f) = frame else { return };
        if f.x1 - f.x0 < 0.5 || f.y1 - f.y0 < 0.5 {
            return;
        }
        if label.is_none() && value.is_none() && kind != "field" {
            return;
        }
        // A text drawn twice over itself (a shimmer's highlight layer) is read once.
        if let Some(last) = self.items.last()
            && last.get("label").and_then(Value::as_str) == label.as_deref()
            && last.get("frame").and_then(Value::as_array).is_some_and(|a| {
                let v: Vec<f64> = a.iter().filter_map(Value::as_f64).collect();
                v.len() == 4 && meets(Rect::new(v[0], v[1], v[0] + v[2], v[1] + v[3]), f)
            })
        {
            return;
        }
        let off = !meets(f, self.screen);
        let covered = !off && kind != "field" && self.covered(node, f);
        if covered && seen == Seen::Shown {
            return;
        }
        let mut actions = Vec::new();
        // Text in a pressable message takes its press (and hold) too.
        let article = std::iter::successors(Some(*node), |n| n.parent()).find(|n| n.role() == Role::Article);
        if supports(node, Action::Click) || article.is_some_and(|a| supports(&a, Action::Click)) {
            actions.push("press");
        }
        if supports(node, Action::Increment) {
            actions.push("increment");
        }
        if supports(node, Action::Decrement) {
            actions.push("decrement");
        }
        if supports(node, Action::Focus) {
            actions.push("focus");
        }
        let o = extra.as_object_mut().expect("object");
        o.insert("id".into(), json!(node.locate().0.0));
        o.insert("kind".into(), json!(kind));
        o.insert("frame".into(), json!([f.x0, f.y0, f.x1 - f.x0, f.y1 - f.y0]));
        if let Some(l) = label {
            o.insert("label".into(), json!(l));
        }
        if let Some(v) = value {
            o.insert("value".into(), json!(v));
        }
        if let Some(h) = nonempty(node.description()) {
            o.insert("hint".into(), json!(h));
        }
        if !actions.is_empty() {
            o.insert("actions".into(), json!(actions));
        }
        if node.is_selected() == Some(true) {
            o.insert("selected".into(), json!(true));
        }
        match node.toggled() {
            Some(Toggled::True) => {
                o.insert("checked".into(), json!(true));
            }
            Some(Toggled::False) => {
                o.insert("checked".into(), json!(false));
            }
            Some(Toggled::Mixed) => {
                o.insert("checked".into(), json!("mixed"));
            }
            None => {}
        }
        if node.is_disabled() {
            o.insert("disabled".into(), json!(true));
        }
        if let Some(x) = node.data().is_expanded() {
            o.insert("expanded".into(), json!(x));
        }
        if let Some(l) = node.level() {
            o.insert("level".into(), json!(l));
        }
        if off || covered || seen == Seen::InList && !inside(f, self.screen) {
            o.insert("offscreen".into(), json!(off || covered));
        }
        self.items.push(extra);
    }

    /// Whether something else is drawn over the middle of what shows of `node`: a page or a
    /// sheet over the screen it sits on, or the bars over a list scrolled under them. What is
    /// drawn over it in its own subtree, or the containers it sits in, doesn't count.
    fn covered(&self, node: &NodeRef, f: Rect) -> bool {
        let s = self.screen;
        let (x0, y0, x1, y1) = (f.x0.max(s.x0), f.y0.max(s.y0), f.x1.min(s.x1), f.y1.min(s.y1));
        let at = self.rt.elements_at(((x0 + x1) / 2.0) as f32, ((y0 + y1) / 2.0) as f32);
        // A link or a line inside a text is known by the text element it is part of.
        let mut own = None;
        let mut n = Some(*node);
        while let Some(m) = n {
            if let Some(key) = m.author_id()
                && let Some(i) = at.iter().position(|p| p.key() == Some(key))
            {
                own = Some(i);
                break;
            }
            n = m.parent();
        }
        let Some(own) = own else { return false };
        let path = at[own].path();
        at[..own].iter().any(|p| {
            let q = p.path();
            !(q.starts_with(path) && q[path.len()..].starts_with('/')) && !(path.starts_with(q) && path[q.len()..].starts_with('/'))
        })
    }
}

fn inside(a: Rect, b: Rect) -> bool {
    a.x0 >= b.x0 && a.y0 >= b.y0 && a.x1 <= b.x1 && a.y1 <= b.y1
}

/// What a reader asks of an item (`action`): 0 activate, 1 increment, 2 decrement, 3 scroll it
/// into view, 4 scroll its list forward (the next page), 5 back, 6 focus. Runs at the next frame
/// through the handlers a finger reaches. False when the item can't: the app then does what a
/// reader does by default (VoiceOver taps the item's middle).
pub fn act(rt: &mut rune::Runtime<Win>, id: u64, action: u32) -> bool {
    let target: Option<(String, Action)> = STATE.with(|s| {
        let s = s.borrow();
        let tree = s.as_ref()?.tree.as_ref()?;
        let node = tree.state().node_by_tree_local_id(NodeId(id), TreeId::ROOT)?;
        let simple = |a: Action| -> Option<(String, Action)> {
            // The item, or the control a folded-in part of it belongs to.
            let mut at = Some(node);
            while let Some(n) = at {
                if supports(&n, a) {
                    return Some((n.author_id()?.to_owned(), a));
                }
                at = n.parent();
            }
            None
        };
        match action {
            0 => simple(Action::Click),
            1 => simple(Action::Increment),
            2 => simple(Action::Decrement),
            3 => Some((node.author_id()?.to_owned(), Action::ScrollIntoView)),
            4 => simple(Action::ScrollDown).or_else(|| simple(Action::ScrollRight)),
            5 => simple(Action::ScrollUp).or_else(|| simple(Action::ScrollLeft)),
            6 => simple(Action::Focus),
            _ => None,
        }
    });
    let Some((key, a)) = target else { return false };
    let done = rt.accessibility_action(&key, from_ak_action(a), None);
    if done {
        crate::windows::wake_all();
    }
    done
}
