//! What the engine asks of the app's native side, as JSON messages through the app's native
//! callback (`ffi::sme_create`): text fields to place over Rune boxes (`field`, `place`,
//! `hideField`, `fieldGone`, `setText`, `focusField`, `blurField`), web views placed the same
//! way (`web`, `webPlace`, `webHide`, `webGone`), haptics, the clipboard, the share sheet and
//! URLs. All on the main thread, during or right after a frame.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;

use serde_json::{Value, json};

use crate::props::Props;

pub type NativeCb = extern "C" fn(ctx: *mut c_void, json: *const u8, len: usize);

/// Only the engine can mark an overlay's content area. A hit on its visible stand-in
/// counts as a hit on the field, but no author-supplied element key can impersonate it.
pub struct RuneField(pub u32);

thread_local! {
    static CB: RefCell<Option<(NativeCb, usize)>> = const { RefCell::new(None) };
    /// Each field's look as last sent, so a frame only sends what changed.
    static LOOKS: RefCell<HashMap<u32, String>> = RefCell::new(HashMap::new());
    /// Each field's drawn rect in window points, as last sent.
    static RECTS: RefCell<HashMap<u32, [f32; 4]>> = RefCell::new(HashMap::new());
    /// Each field's text height as its text view last reported it.
    static HEIGHTS: RefCell<HashMap<u32, f32>> = RefCell::new(HashMap::new());
    /// Each field's element key and window, for the cover check.
    static KEYS: RefCell<HashMap<u32, (u32, String)>> = RefCell::new(HashMap::new());
    /// Fields hidden because something Rune draws covers them (a page, a drawer, a dialog).
    static COVERED: RefCell<std::collections::HashSet<u32>> = RefCell::new(Default::default());
    /// Each field's top-level layer (the window root's child it's drawn in) as a pick last found
    /// it. Only another layer covers a field (a page, a drawer, a menu, a sheet, the launch
    /// splash): within its own layer an element over the field's box is part of the same
    /// surface (an invisible full-window box, a container), not something drawn over its text.
    static PATHS: RefCell<HashMap<u32, String>> = RefCell::new(HashMap::new());
    /// Covered fields the last frame found uncovered, and since when (seconds): they show again
    /// once the screen settles, or after [`UNCOVER_WAIT`] if it keeps moving.
    static CLEARING: RefCell<HashMap<u32, f64>> = RefCell::new(HashMap::new());
    /// The clock [`CLEARING`] counts on.
    static EPOCH: std::time::Instant = std::time::Instant::now();
    /// The placed views that are web views (`webview.rs`) rather than text fields.
    static WEBS: RefCell<std::collections::HashSet<u32>> = RefCell::new(Default::default());
    /// Web views whose box doesn't show (a hidden ancestor, clipped away): hidden whatever covers them.
    static UNSEEN: RefCell<std::collections::HashSet<u32>> = RefCell::new(Default::default());
    /// Each field's window, element key and drawn rect, which the frame writes as it draws.
    static DRAWN: RefCell<HashMap<u32, (u32, String, rune::Live<[f32; 4]>)>> = RefCell::new(HashMap::new());
    /// The opacity of each field's stand-in: its text (or placeholder) drawn by Rune, shown while
    /// the text view is hidden under something Rune draws (`input::build`).
    static STANDINS: RefCell<HashMap<u32, rune::Live<f32>>> = RefCell::new(HashMap::new());
    /// How far each field's stand-in is shifted: up by the text view's scroll offset, so it draws
    /// the lines the text view shows (`input::build`).
    static SCROLLS: RefCell<HashMap<u32, rune::Live<[f32; 2]>>> = RefCell::new(HashMap::new());
    /// Hand-offs between a text view and its stand-in, each done at the sync after the frame
    /// numbered with it: the one taking over shows first and the other goes a frame later, so
    /// the text overlaps itself for a frame rather than blinking out.
    static HANDOFFS: RefCell<Vec<(u64, Handoff)>> = const { RefCell::new(Vec::new()) };
    /// Frames synced so far.
    static SYNCS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    /// Covered text fields whose text view waits for its stand-in to be drawn before it hides,
    /// and the sync it began waiting at.
    static HIDING: RefCell<HashMap<u32, u64>> = RefCell::new(HashMap::new());
}

/// The stand-in's key within its field (`input::build`).
pub const STANDIN_KEY: &str = "standin";

/// Syncs a covered text view waits at most for its stand-in to be drawn (one that isn't, under a
/// page faded out, say, still hides).
const HIDE_WAIT: u64 = 3;

enum Handoff {
    /// Drop the stand-in: the text view has shown since.
    Standin(u32),
}

/// The opacity of field `n`'s stand-in, which its box draws (`input::build`).
pub fn standin(n: u32) -> rune::Live<f32> {
    STANDINS.with(|m| m.borrow_mut().entry(n).or_insert_with(|| rune::Live::new(0.0)).clone())
}

/// The shift of field `n`'s stand-in: its text view's scroll offset, upward.
pub fn standin_shift(n: u32) -> rune::Live<[f32; 2]> {
    SCROLLS.with(|m| m.borrow_mut().entry(n).or_insert_with(|| rune::Live::new([0.0, 0.0])).clone())
}

/// Field `n`'s text view scrolled its text to `y` points.
pub fn set_scroll(n: u32, y: f32) {
    let y = if y.is_finite() { y.max(0.0) } else { 0.0 };
    standin_shift(n).set([0.0, -y]);
}

fn hand_off(h: Handoff) {
    // Two syncs on: made before this frame's sync, the change is first drawn in the next frame,
    // whose sync is the second from now.
    let at = SYNCS.with(|c| c.get()) + 2;
    HANDOFFS.with(|q| q.borrow_mut().push((at, h)));
}

fn run_handoffs() {
    let now = SYNCS.with(|c| {
        c.set(c.get() + 1);
        c.get()
    });
    let due: Vec<Handoff> = HANDOFFS.with(|q| {
        let mut q = q.borrow_mut();
        let (due, rest): (Vec<_>, Vec<_>) = q.drain(..).partition(|(at, _)| *at <= now);
        *q = rest;
        due.into_iter().map(|(_, h)| h).collect()
    });
    for h in due {
        match h {
            Handoff::Standin(n) => {
                if !COVERED.with(|c| c.borrow().contains(&n)) {
                    STANDINS.with(|m| {
                        if let Some(l) = m.borrow().get(&n) {
                            l.set(0.0);
                        }
                    });
                }
            }
        }
    }
}

/// Builds field `n` again, so its stand-in shows the text it has now.
fn rebuild(n: u32) {
    crate::engine::with(|e| e.tree.touch(n));
    crate::engine::with(|e| {
        let d: Vec<u32> = e.tree.dirty.drain().collect();
        for w in d {
            if let Some(slot) = e.windows.get_mut(&w) {
                slot.dirty = true;
            }
        }
    });
    // A frame while only a loop runs doesn't poll the app unless the host was woken.
    crate::windows::wake_all();
}

/// Where the frame draws field `n`: written while it draws (`El::drawn_rect_into`), through the
/// keyboard's ride, its box growing and every spring, so [`sync`] places the text view in the
/// frame that shows the box there rather than a frame or more behind it.
pub fn drawn_rect(window: u32, n: u32, key: &str) -> rune::Live<[f32; 4]> {
    DRAWN.with(|d| {
        let mut d = d.borrow_mut();
        let e = d.entry(n).or_insert_with(|| (window, key.to_owned(), rune::Live::new([0.0; 4])));
        if e.0 != window || e.1 != key {
            e.0 = window;
            e.1 = key.to_owned();
        }
        e.2.clone()
    })
}

/// After each frame: places every field where that frame drew its box. The app applies it in
/// the same Core Animation transaction the frame presents in (its Metal layer presents with
/// the transaction), so the text never comes loose from its box.
pub fn sync() {
    run_handoffs();
    let fields: Vec<(u32, u32, String, [f32; 4])> = DRAWN.with(|d| d.borrow().iter().map(|(n, (w, k, r))| (*n, *w, k.clone(), r.get())).collect());
    for (n, window, key, r) in fields {
        if r[2] > 0.0 || r[3] > 0.0 {
            place(window, n, &key, r);
        }
    }
}

pub fn set_callback(cb: NativeCb, ctx: *mut c_void) {
    CB.with(|c| *c.borrow_mut() = Some((cb, ctx as usize)));
}

pub fn send(v: Value) {
    let line = v.to_string();
    CB.with(|c| {
        if let Some((cb, ctx)) = *c.borrow() {
            cb(ctx as *mut c_void, line.as_ptr(), line.len());
        }
    });
}

/// Padding `[top, right, bottom, left]` as style.rs applies it (pad, then px/py, then sides).
pub fn pads(p: &Props) -> [f32; 4] {
    let mut t = [0.0f32; 4];
    if let Some(v) = p.pad {
        t = [v; 4];
    }
    if let Some(v) = p.px {
        t[1] = v;
        t[3] = v;
    }
    if let Some(v) = p.py {
        t[0] = v;
        t[2] = v;
    }
    if let Some(v) = p.pt {
        t[0] = v;
    }
    if let Some(v) = p.pr {
        t[1] = v;
    }
    if let Some(v) = p.pb {
        t[2] = v;
    }
    if let Some(v) = p.pl {
        t[3] = v;
    }
    t
}

fn hex(c: Option<crate::props::C>) -> Option<String> {
    c.map(|c| c.0.hex())
}

/// The message `field` names for a text field, or its web view twin for a web view.
fn verb(n: u32, field: &'static str) -> &'static str {
    if !WEBS.with(|w| w.borrow().contains(&n)) {
        return field;
    }
    match field {
        "place" => "webPlace",
        "hideField" => "webHide",
        "fieldGone" => "webGone",
        other => other,
    }
}

/// Sends web view `n`'s page and look when they changed: its `url` or inline `html`, the script
/// run before the page's own (`preload`), the fill
/// shown under the page (while it loads, and where a transparent page shows through) and its
/// corner radius.
pub fn describe_web(n: u32, p: &Props) {
    WEBS.with(|w| w.borrow_mut().insert(n));
    let hash = |h: &String| {
        use std::hash::{Hash, Hasher};
        let mut s = std::collections::hash_map::DefaultHasher::new();
        h.hash(&mut s);
        s.finish()
    };
    let look = json!({
        "t": "web",
        "n": n,
        "id": p.id,
        "url": p.url,
        "html": p.html.as_ref().map(hash),
        "preload": p.preload.as_ref().map(hash),
        "fill": hex(p.fill),
        "transparent": p.transparent,
        "radius": p.radius,
        "label": p.label,
    })
    .to_string();
    let changed = LOOKS.with(|l| {
        let mut l = l.borrow_mut();
        if l.get(&n) == Some(&look) {
            false
        } else {
            l.insert(n, look.clone());
            true
        }
    });
    if changed {
        let mut v: Value = serde_json::from_str(&look).unwrap_or(Value::Null);
        v["html"] = json!(p.html);
        v["preload"] = json!(p.preload);
        send(v);
    }
}

/// Sends the field's look when it changed: text style, colours, placeholder, padding, kind.
pub fn describe(n: u32, p: &Props, value: &str) {
    let style = crate::text::style_of(p);
    let look = json!({
        "t": "field",
        "n": n,
        "id": p.id,
        "placeholder": p.placeholder,
        "placeholderColor": hex(p.placeholder_color),
        "color": hex(p.color),
        "caret": hex(p.caret_color),
        "size": style.size,
        "weight": p.weight,
        "family": p.family,
        "lineHeight": style.line_px(),
        "tracking": p.tracking.map(|t| t * crate::text::scale()),
        "pad": pads(p),
        "multiline": p.multiline,
        "secure": p.secure,
        "spellcheck": p.spellcheck,
        "inputMode": p.input_mode,
        "autocapitalize": p.autocapitalize,
        "autocorrect": p.autocorrect,
        "autofill": p.autofill,
        "readOnly": p.read_only,
        "autoFocus": p.auto_focus,
        "maxLines": p.max_lines,
        "minLines": p.min_lines,
        "keys": p.keys,
        "submit": p.listens("submit"),
        "pasteFiles": p.listens("paste"),
        "align": p.text_align,
        "dir": p.dir,
        "label": p.label,
    })
    .to_string();
    let changed = LOOKS.with(|l| {
        let mut l = l.borrow_mut();
        if l.get(&n) == Some(&look) {
            false
        } else {
            l.insert(n, look.clone());
            true
        }
    });
    if changed {
        let mut v: Value = serde_json::from_str(&look).unwrap_or(Value::Null);
        v["value"] = json!(value);
        send(v);
    }
}

/// Places field `n` (element `key`) at its drawn rect (window points, as scrolled and clipped by nothing).
pub fn place(window: u32, n: u32, key: &str, r: [f32; 4]) {
    KEYS.with(|k| {
        let mut k = k.borrow_mut();
        if k.get(&n).is_none_or(|(w, old)| *w != window || old != key) {
            k.insert(n, (window, key.to_string()));
        }
    });
    let moved = RECTS.with(|m| {
        let mut m = m.borrow_mut();
        let old = m.insert(n, r);
        old.is_none_or(|o| o.iter().zip(r.iter()).any(|(a, b)| (a - b).abs() > 0.01))
    });
    // A covered field stays put, hidden, except while it waits to hide (still showing, over its
    // stand-in): it moves with the stand-in, so the two stay one. While the drawer stage is active,
    // skip resizing a sliding-page field that is already handing off to its stand-in (avoids a
    // ~2 ms TextKit2 relayout on the cold first frames of a drawer swipe).
    let is_hiding = hiding(n);
    let stage_skip_resize = is_hiding && crate::stage::stage_live().0 > 1e-4 && in_sliding_page(n);
    let shows = !COVERED.with(|c| c.borrow().contains(&n)) || (is_hiding && !stage_skip_resize);
    if moved && shows && !UNSEEN.with(|u| u.borrow().contains(&n)) {
        send(json!({ "t": verb(n, "place"), "n": n, "window": window, "rect": r }));
    }
}

/// Whether native field/view `n` belongs to the sliding page or one of its stage-riding chrome/tab
/// layers (`phone-stage`, `phone-tab-pages`, etc.) that shrink, translate and blur under
/// `phone-stage-blur` / `phone-stage-veil` whenever the drawer stage leaves rest. Foreground sheets
/// hoisted directly under `<window>` (such as `phone-feedback-sheet` or `phone-connect-server`) and
/// drawer panels (`phone-drawer-*`) are NOT sliding-page layers and keep normal hit-probe coverage
/// so their native text fields remain visible and editable while a drawer is open.
fn in_sliding_page(n: u32) -> bool {
    crate::engine::read(|e| {
        let Some(window) = e.tree.window_of(n) else {
            return false;
        };
        let mut cur = n;
        for _ in 0..4096 {
            let Some(node) = e.tree.get(cur) else {
                return false;
            };
            // A lifted (`fixed` / `anchor`) node is hoisted directly under `<window>` by
            // `windows.rs` and does not inherit its logical ancestors' stage transforms.
            if node.props.lifted() || node.parent == window {
                let id = node.props.id.as_deref().unwrap_or("");
                return node.props.stage.is_some()
                    && !id.starts_with("phone-drawer")
                    && !id.starts_with("phone-stage-chevron");
            }
            if node.parent == 0 {
                return false;
            }
            cur = node.parent;
        }
        false
    })
}

/// Called as soon as the drawer stage leaves rest (`v: 0 → >0`), before the first swipe frame
/// paints: hands sliding-page text fields over to their Rune stand-ins immediately so UIKit never
/// runs synchronous TextKit2 relayouts while the page shrinks underneath the veil.
pub fn on_stage_began() {
    let fields: Vec<u32> = KEYS.with(|k| k.borrow().keys().copied().collect());
    for n in fields {
        if WEBS.with(|w| w.borrow().contains(&n)) || COVERED.with(|c| c.borrow().contains(&n)) {
            continue;
        }
        if !in_sliding_page(n) {
            continue;
        }
        CLEARING.with(|c| c.borrow_mut().remove(&n));
        COVERED.with(|c| c.borrow_mut().insert(n));
        standin(n).set(1.0);
        HIDING.with(|h| h.borrow_mut().insert(n, SYNCS.with(|c| c.get())));
    }
}

/// Field `n`'s text view waits for its stand-in to show before it hides.
fn hiding(n: u32) -> bool {
    HIDING.with(|h| h.borrow().contains_key(&n))
}

/// Hides the covered text views whose stand-ins the frame just drawn shows (or that waited
/// [`HIDE_WAIT`] syncs): made before this frame's sync, the hide lands with this frame, so the
/// field's text is on screen throughout, the text view's or the stand-in's.
fn finish_hides<S: 'static>(rt: &rune::Runtime<S>) {
    let syncs = SYNCS.with(|c| c.get());
    let waiting: Vec<(u32, u64)> = HIDING.with(|h| h.borrow().iter().map(|(n, at)| (*n, *at)).collect());
    for (n, since) in waiting {
        let key = KEYS.with(|k| k.borrow().get(&n).map(|(_, key)| key.clone()));
        if !COVERED.with(|c| c.borrow().contains(&n)) || key.is_none() {
            HIDING.with(|h| h.borrow_mut().remove(&n));
            continue;
        }
        let drawn = key.and_then(|k| rt.presented(&format!("{k}/{STANDIN_KEY}"))).is_some_and(|(_, opacity)| opacity > 0.0);
        if drawn || syncs >= since + HIDE_WAIT {
            HIDING.with(|h| h.borrow_mut().remove(&n));
            send(json!({ "t": "hideField", "n": n }));
        }
    }
}

fn picked_is(p: &rune::Picked, key: &str) -> bool {
    if p.key() == Some(key) {
        return true;
    }
    let path = p.path();
    path.match_indices(key).any(|(i, _)| {
        let before = path[..i].chars().next_back();
        let after = path[i + key.len()..].chars().next();
        !before.is_some_and(|c| c.is_alphanumeric() || c == '-' || c == '_') && !after.is_some_and(|c| c.is_alphanumeric() || c == '-' || c == '_')
    })
}

/// How long a covered field waits, once nothing covers it, for the screen to settle before its
/// text view shows again (seconds). What closes over it (a menu, a sheet, the drawer's veil)
/// leaves with an exit animation that picks no longer find, so the text view, which sits above
/// everything Rune draws, would show through it; the stand-in draws the text under it meanwhile.
const UNCOVER_WAIT: f64 = 0.4;

/// A frame's wait (seconds), for a hand-off that needs the next frames drawn.
const FRAME: f64 = 0.016;

/// Where a field is probed for covers, as fractions of its drawn box: its middle and, just inside
/// them, its four corners, so a menu or a sheet over part of it counts.
const PROBES: [[f32; 2]; 5] = [[0.5, 0.5], [0.08, 0.2], [0.92, 0.2], [0.08, 0.8], [0.92, 0.8]];

/// A native view (a UIKit/Android text view, a web view) sits above everything Rune draws, so one
/// that Rune draws something over (a page or a drawer slid over it, a menu, a sheet) is hidden
/// while it's covered, its stand-in drawing its text in its place under the cover. Run right after
/// each frame (`sme_frame_at`), before [`sync`] places the views: the picks and the field rects
/// both come from the frame just drawn, so the view hides with the very frame that covers it,
/// while it moves too (a drawer sliding the page aside), rather than frames later. Returns how
/// soon (seconds) to check again when a field waits to show again and nothing else will draw.
pub fn check_covers<S: 'static>(rt: &rune::Runtime<S>, drew: bool, animating: bool) -> Option<f64> {
    finish_hides(rt);
    // Nothing drawn and no field waiting to show again: every field is as the last frame found
    // it (the frames a field's typing or caret costs, which draw nothing), so there is no field
    // to look at, only hand-offs and hides to wait for.
    let fields: Vec<(u32, u32, String, [f32; 4])> = if !drew && CLEARING.with(|c| c.borrow().is_empty()) {
        Vec::new()
    } else {
        DRAWN.with(|d| d.borrow().iter().map(|(n, (w, k, r))| (*n, *w, k.clone(), r.get())).collect())
    };
    let now = EPOCH.with(|e| e.elapsed().as_secs_f64());
    let mut wake: Option<f64> = None;
    let layer = |p: &rune::Picked| p.path().split('/').nth(1).unwrap_or("").to_owned();
    for (n, window, key, r) in fields {
        if crate::rune_page::is_field(n) {
            // An OS overlay cannot inherit Rune clipping. Keep guest fields inside their
            // own visible hit box, including on first placement and while scrolling.
            // The stand-in draws the text when the field is clipped or covered.
            if drew {
                let [x, y, w, h] = r;
                let shows = !UNSEEN.with(|u| u.borrow().contains(&n))
                    && w > 1.0 && h > 1.0 && r.iter().all(|v| v.is_finite())
                    && [(x + 0.5, y + 0.5), (x + w - 0.5, y + 0.5), (x + w - 0.5, y + h - 0.5), (x + 0.5, y + h - 0.5), (x + w * 0.5, y + h * 0.5)]
                        .iter().all(|&(x, y)| rt.element_at(x, y).is_some_and(|p| p.data::<RuneField>().is_some_and(|field| field.0 == n)));
                let changed = COVERED.with(|c| if shows { c.borrow_mut().remove(&n) } else { c.borrow_mut().insert(n) });
                if changed {
                    standin(n).set(if shows { 0.0 } else { 1.0 });
                    if shows {
                        RECTS.with(|m| m.borrow_mut().remove(&n));
                    } else {
                        send(json!({ "t": "hideField", "n": n }));
                    }
                }
            }
            continue;
        }
        if !KEYS.with(|k| k.borrow().contains_key(&n)) {
            continue;
        }
        let was = COVERED.with(|c| c.borrow().contains(&n));
        let covered = if !drew || (r[2] <= 0.0 && r[3] <= 0.0) {
            // Nothing new drawn (or the field wasn't, being out of sight): as the last frame found
            // it, a field waiting to show again still waiting.
            was && !CLEARING.with(|c| c.borrow().contains_key(&n))
        } else {
            let picks: Vec<rune::Picked> = PROBES.iter().filter_map(|[fx, fy]| rt.element_at(r[0] + r[2] * fx, r[1] + r[3] * fy)).collect();
            if let Some(p) = picks.iter().find(|p| picked_is(p, &key)) {
                PATHS.with(|m| m.borrow_mut().insert(n, layer(p)));
            }
            let own_layer = PATHS.with(|m| m.borrow().get(&n).cloned());
            let stage_covers = crate::stage::stage_live().0 > 1e-4 && in_sliding_page(n);
            let covered = stage_covers || picks.iter().any(|p| !picked_is(p, &key) && own_layer.as_deref() != Some(layer(p).as_str()));
            if covered && std::env::var_os("STELLA_DEBUG_COVERS").is_some() && !was {
                let by = picks.iter().find(|p| !picked_is(p, &key)).map(|p| p.path().to_owned());
                eprintln!("stella-engine: field {n} ({key}) covered by {by:?}");
            }
            covered
        };
        let web = WEBS.with(|w| w.borrow().contains(&n));
        if covered {
            CLEARING.with(|c| c.borrow_mut().remove(&n));
            if was {
                continue;
            }
            COVERED.with(|c| c.borrow_mut().insert(n));
            if web {
                send(json!({ "t": verb(n, "hideField"), "n": n }));
            } else {
                // The stand-in takes over under whatever covers the field (it slides, blurs and
                // fades with the page); the text view hides with the first frame that draws it
                // (`finish_hides`), so the text never blinks out.
                standin(n).set(1.0);
                rebuild(n);
                HIDING.with(|h| h.borrow_mut().insert(n, SYNCS.with(|c| c.get())));
            }
            continue;
        }
        if !was {
            continue;
        }
        let since = CLEARING.with(|c| *c.borrow_mut().entry(n).or_insert(now));
        let waited = now - since;
        if animating && waited < UNCOVER_WAIT {
            let left = UNCOVER_WAIT - waited;
            wake = Some(wake.map_or(left, |w: f64| w.min(left)));
            continue;
        }
        CLEARING.with(|c| c.borrow_mut().remove(&n));
        COVERED.with(|c| c.borrow_mut().remove(&n));
        if std::env::var_os("STELLA_DEBUG_COVERS").is_some() {
            eprintln!("stella-engine: field {n} ({key}) uncovered");
        }
        if UNSEEN.with(|u| u.borrow().contains(&n)) {
        } else if let Some(rect) = RECTS.with(|m| m.borrow().get(&n).copied()) {
            send(json!({ "t": verb(n, "place"), "n": n, "window": window, "rect": rect }));
            if !web {
                hand_off(Handoff::Standin(n));
            }
        }
    }
    if !HANDOFFS.with(|q| q.borrow().is_empty()) || !HIDING.with(|h| h.borrow().is_empty()) {
        // A hand-off or a hide waits for the next frames.
        wake = Some(wake.map_or(FRAME, |w: f64| w.min(FRAME)));
    }
    wake
}

/// Guests may be kept mounted behind other screens. Re-evaluate the actual hit box
/// at the next draw rather than showing the overlay at its last (possibly stale) rect.
pub fn set_rune_active(n: u32, active: bool) {
    UNSEEN.with(|u| {
        if active { u.borrow_mut().remove(&n); } else { u.borrow_mut().insert(n); }
    });
}

pub fn webs() -> Vec<u32> {
    WEBS.with(|w| w.borrow().iter().copied().collect())
}

/// Hides web view `n` while its box doesn't show, and places it again when it does.
pub fn set_unseen(n: u32, unseen: bool) {
    let changed = UNSEEN.with(|u| if unseen { u.borrow_mut().insert(n) } else { u.borrow_mut().remove(&n) });
    if !changed {
        return;
    }
    if unseen {
        send(json!({ "t": "webHide", "n": n }));
    } else if !COVERED.with(|c| c.borrow().contains(&n))
        && let (Some((window, _)), Some(rect)) = (KEYS.with(|k| k.borrow().get(&n).cloned()), RECTS.with(|m| m.borrow().get(&n).copied()))
    {
        send(json!({ "t": "webPlace", "n": n, "window": window, "rect": rect }));
    }
}

/// Each shown web view's window and its rect (window points) as last placed.
pub fn web_rects() -> Vec<(u32, u32, [f32; 4])> {
    webs()
        .into_iter()
        .filter(|n| !COVERED.with(|c| c.borrow().contains(n)) && !UNSEEN.with(|u| u.borrow().contains(n)))
        .filter_map(|n| Some((n, KEYS.with(|k| k.borrow().get(&n).map(|(w, _)| *w))?, RECTS.with(|r| r.borrow().get(&n).copied())?)))
        .collect()
}

/// Whether web view `n`'s page is what the last frame showed at `picked` (the topmost element
/// at a touch): not where Rune draws something over the page (a button laid on it), whose
/// touches are Rune's.
pub fn web_hit(picked: Option<&rune::Picked>, n: u32) -> bool {
    let Some(key) = KEYS.with(|k| k.borrow().get(&n).map(|(_, key)| key.clone())) else { return true };
    picked.is_some_and(|p| picked_is(p, &key))
}

/// The field's node left the tree.
pub fn forget(n: u32) {
    let had = LOOKS.with(|l| l.borrow_mut().remove(&n)).is_some();
    RECTS.with(|m| m.borrow_mut().remove(&n));
    HEIGHTS.with(|h| h.borrow_mut().remove(&n));
    KEYS.with(|k| k.borrow_mut().remove(&n));
    COVERED.with(|c| c.borrow_mut().remove(&n));
    UNSEEN.with(|u| u.borrow_mut().remove(&n));
    PATHS.with(|m| m.borrow_mut().remove(&n));
    CLEARING.with(|c| c.borrow_mut().remove(&n));
    HIDING.with(|h| h.borrow_mut().remove(&n));
    DRAWN.with(|d| d.borrow_mut().remove(&n));
    STANDINS.with(|m| m.borrow_mut().remove(&n));
    SCROLLS.with(|m| m.borrow_mut().remove(&n));
    if had {
        send(json!({ "t": verb(n, "fieldGone"), "n": n }));
    }
    WEBS.with(|w| w.borrow_mut().remove(&n));
}

pub fn height_of(n: u32) -> Option<f32> {
    HEIGHTS.with(|h| h.borrow().get(&n).copied())
}

/// The text view's content height changed; true when the box must lay out again.
pub fn set_height(n: u32, h: f32) -> bool {
    HEIGHTS.with(|m| {
        let mut m = m.borrow_mut();
        let old = m.insert(n, h);
        old.is_none_or(|o| (o - h).abs() > 0.25)
    })
}

/// TS (or a hot swap) set the field's text.
pub fn set_text(n: u32, v: &str) {
    if n != 0 {
        send(json!({ "t": "setText", "n": n, "value": v }));
    }
}

/// The native view (a text field or a web view) placed over the element keyed `key`, for the
/// screen reader's list (`a11y`): its number, whether it is a web view, and whether it shows now
/// (something Rune draws may cover it, or its box may be out of sight).
pub fn native_for_key(key: &str) -> Option<(u32, bool, bool)> {
    let n = KEYS.with(|k| k.borrow().iter().find(|(_, (_, k))| k == key).map(|(n, _)| *n))
        .or_else(|| DRAWN.with(|d| d.borrow().iter().find(|(_, (_, k, _))| k == key).map(|(n, _)| *n)))?;
    let web = WEBS.with(|w| w.borrow().contains(&n));
    let shows = !COVERED.with(|c| c.borrow().contains(&n)) && !UNSEEN.with(|u| u.borrow().contains(&n));
    Some((n, web, shows))
}
