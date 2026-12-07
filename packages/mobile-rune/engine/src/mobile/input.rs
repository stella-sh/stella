//! `<input>` on a phone: the field is a real platform text view (`UITextView` on iOS,
//! `EditText` on Android) that the app places over the box Rune lays out and paints here. So
//! selection handles and the loupe, autocorrect, dictation, IME, autofill and the space-bar
//! trackpad are the system's own; Rune draws the field's box (fill, border, radius, glass) at
//! display rate and keeps its place in layout.
//!
//! Rune → app: each frame's drawn rect, placed after the frame that drew it (`native::sync`), and
//! the field's look (`native::describe`). App → Rune: the
//! text and focus (`ffi::sme_field_event`), reported to TS as the same `input`/`submit`/`focus`/
//! `key` element events a desktop field sends, and the text view's content height, which sizes
//! a growing field's box (`native::height_of`).

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use rune::{El, TextEdit, el};

use crate::engine::byte_of;
use crate::props::Props;
use crate::view::{handlers, rune_key};
use crate::windows::Win;
use crate::{native, style, text};

pub struct InputState {
    /// The field's node.
    n: u32,
    pub edit: TextEdit,
    /// The text changed here (TS `value`, `input.set`, a hot swap) and the native view must show it.
    pub push: bool,
}

/// What TS may still echo back through a field's `value`: the values the field reported, and the
/// last `value` it set. Shared by the window, which reports typing (`InputState`), and the tree,
/// which lets an echo go before it costs a build (`echo`).
#[derive(Default)]
struct Echoes {
    sent: VecDeque<String>,
    last_prop: Option<String>,
}

static ECHOES: Mutex<Option<HashMap<u32, Echoes>>> = Mutex::new(None);

fn echoes<R>(n: u32, f: impl FnOnce(&mut Echoes) -> R) -> R {
    let mut m = ECHOES.lock().unwrap_or_else(|e| e.into_inner());
    f(m.get_or_insert_with(HashMap::new).entry(n).or_default())
}

/// Whether `value`, set on field `n`, is TS echoing text the field reported (or the value it
/// already had): then it changes nothing, and is taken as the field's value without a build.
/// Anything else is left to `InputState::control`, which the window's build runs.
pub fn echo(n: u32, value: Option<&str>) -> bool {
    let Some(v) = value else { return false };
    let mut m = ECHOES.lock().unwrap_or_else(|e| e.into_inner());
    let Some(e) = m.as_mut().and_then(|m| m.get_mut(&n)) else { return false };
    if e.last_prop.as_deref() == Some(v) {
        return true;
    }
    let Some(i) = e.sent.iter().position(|s| s == v) else { return false };
    e.sent.drain(..=i);
    e.last_prop = Some(v.to_owned());
    true
}

impl Drop for InputState {
    fn drop(&mut self) {
        if let Some(m) = ECHOES.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            m.remove(&self.n);
        }
    }
}

impl InputState {
    pub fn new(n: u32, value: &str) -> Self {
        let mut edit = TextEdit::new(value);
        edit.set_caret(value.len());
        echoes(n, |e| *e = Echoes { sent: VecDeque::new(), last_prop: Some(value.to_owned()) });
        InputState { n, edit, push: false }
    }

    /// Applies a `value` prop: a TS echo of a value the field sent changes nothing; anything
    /// else replaces the native text.
    pub fn control(&mut self, value: Option<&str>) {
        let Some(v) = value else { return };
        let echoed = echoes(self.n, |e| {
            if e.last_prop.as_deref() == Some(v) {
                return true;
            }
            e.last_prop = Some(v.to_owned());
            match e.sent.iter().position(|s| s == v) {
                Some(i) => {
                    e.sent.drain(..=i);
                    true
                }
                None => false,
            }
        });
        if !echoed && self.edit.text != v {
            self.set(v, None);
        }
    }

    /// Replaces the text; `sel` is a UTF-16 range, else the caret goes to the end.
    pub fn set(&mut self, v: &str, sel: Option<(usize, usize)>) {
        self.edit.replace_text(v);
        match sel {
            Some((a, b)) => {
                let (a, b) = (byte_of(v, a), byte_of(v, b));
                self.edit.set_selection(a, b);
            }
            None => self.edit.set_caret(v.len()),
        }
        echoes(self.n, |e| e.sent.clear());
        self.push = true;
    }

    /// Puts back text a hot swap took, reported as typed so the UI's echo of it changes nothing.
    pub fn restore(&mut self, v: &str) {
        self.set(v, None);
        self.report();
    }

    /// Records text the native field reported, for TS to echo.
    pub fn typed(&mut self, v: &str, sel: Option<(usize, usize)>) -> String {
        self.edit.replace_text(v);
        if let Some((a, b)) = sel {
            let (a, b) = (byte_of(v, a), byte_of(v, b));
            self.edit.set_selection(a, b);
        }
        self.report()
    }

    fn report(&mut self) -> String {
        let v = self.edit.text.clone();
        echoes(self.n, |e| {
            e.sent.push_back(v.clone());
            if e.sent.len() > 64 {
                e.sent.pop_front();
            }
        });
        v
    }
}

/// A single-line field of fixed height centres its line, as a browser's does.
fn centred(p: &Props) -> Option<Props> {
    let Some(crate::props::Size::Pt(h)) = p.h else { return None };
    if p.multiline || p.py.is_some() || p.pt.is_some() || p.pb.is_some() || p.pad.is_some() {
        return None;
    }
    let pad = ((h - text::style_of(p).line_px()) / 2.0).max(0.0);
    Some(Props { py: Some(pad), ..p.clone() })
}

/// A field whose text grew past its fixed height with the system's text size keeps that height
/// as its least and grows to fit its line, with the room around the line it was designed with.
fn outgrown(p: &Props) -> Option<Props> {
    let Some(crate::props::Size::Pt(h)) = p.h else { return None };
    if text::scale() <= 1.0 {
        return None;
    }
    let line = text::style_of(p).line_px();
    if line + 8.0 <= h {
        return None;
    }
    let designed = line / text::scale();
    let room = ((h - designed) / 2.0).clamp(4.0, 16.0);
    let [pt, _, pb, _] = native::pads(p);
    let fixed_pads = p.multiline || p.py.is_some() || p.pt.is_some() || p.pb.is_some() || p.pad.is_some();
    let (top, bottom) = if fixed_pads { (pt, pb) } else { (room, room) };
    Some(Props { h: None, min_h: Some(crate::props::Size::Pt(h)), pt: Some(top), pb: Some(bottom), ..p.clone() })
}

pub fn build(s: &Win, n: u32, p: &Props) -> El {
    let outgrown = outgrown(p);
    let p = outgrown.as_ref().unwrap_or(p);
    let centred = centred(p);
    let p = centred.as_ref().unwrap_or(p);
    let value = s.inputs.get(&n).map(|st| st.edit.text.clone()).or_else(|| p.value.clone()).unwrap_or_default();
    native::describe(n, p, &value);
    let line = text::style_of(p).line_px().max(1.0);
    let fixed_h = matches!(p.h, Some(crate::props::Size::Pt(_)));
    let mut e = el().key(rune_key(n, p));
    if !fixed_h {
        // The box is as tall as the text view says its text is (one line until it reports),
        // within the field's own line limits, plus its padding.
        let content = native::height_of(n).unwrap_or(line);
        let lo = p.min_lines.map(|l| l as f32 * line).unwrap_or(line);
        let hi = p.max_lines.map(|l| l as f32 * line).unwrap_or(f32::MAX);
        let [pt, _, pb, _] = native::pads(p);
        let pad_y = pt + pb;
        e = e.h(content.clamp(lo, hi.max(lo)) + pad_y);
    }
    let window = s.node;
    let key = rune_key(n, p);
    e = e.drawn_rect_into(&native::drawn_rect(window, n, &key)).child(standin(n, p, &value));
    let e = style::apply(e, &Props { on: p.on.iter().filter(|h| h.as_str() != "press").cloned().collect(), ..p.clone() });
    handlers(e, n, p, true)
}

/// The field's text (or its placeholder) drawn by Rune where the text view shows it, seen only
/// while the text view is hidden because something Rune draws covers the field (`native`'s
/// cover check): a drawer's veil and blur, a tab page sliding over. So the text stays on the
/// composer as the page moves aside and back, under the same blur, instead of blinking out
/// while it's covered and back in a frame or two after.
fn standin(n: u32, p: &Props, value: &str) -> El {
    let (content, color) = if value.is_empty() {
        (p.placeholder.clone().unwrap_or_default(), p.placeholder_color.or(p.color))
    } else if p.secure {
        ("\u{2022}".repeat(value.chars().count()), p.color)
    } else {
        (value.to_owned(), p.color)
    };
    // Every line of a multi-line field, as the text view lays them out: the box (`maxLines` sets
    // its height) clips them, and the text view's scroll shifts them.
    let look = Props {
        color,
        max_lines: None,
        truncate: if p.multiline { None } else { Some(crate::props::TruncateP::On(true)) },
        selectable: false,
        ..p.clone()
    };
    let len = content.len();
    let text = text::apply(rune::text(content), &look, len).w_full().live_offset(&native::standin_shift(n));
    // Over the field's box, out of flow (the box's height is the text view's, `build`), clipped
    // where the text view clips: a UITextView draws scrolled lines into its insets, up to its
    // bounds; Android's EditText only inside its padding.
    let [pt, pr, pb, pl] = native::pads(p);
    let standin = el().key(native::STANDIN_KEY).inert().live_opacity(&native::standin(n));
    let standin = if cfg!(target_os = "android") {
        standin.pin(Some(pl), Some(pt), Some(pr), Some(pb)).clip_rounded(0.0)
    } else {
        standin.pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).pt(pt).pr(pr).pb(pb).pl(pl).clip_rounded(p.radius.unwrap_or(0.0))
    };
    standin.child(text)
}
