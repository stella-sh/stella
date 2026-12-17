use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;

use rune::{El, TextEdit, Tx, text_input};
use serde_json::json;

use crate::engine::{byte_of, element_event, try_touch};
use crate::keys::{Chords, mods_json, name};
use crate::props::Props;
use crate::view::{handlers, rune_key, selection16};
use crate::windows::Win;
use crate::{style, text};

/// Numbers every value the engine reports, across all inputs, so the host can say which report its
/// controlled `value` last caught up with (`inputSeen`).
static REPORT_REV: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

thread_local! {
    static CHORD_CACHE: RefCell<HashMap<Vec<String>, Rc<Chords>>> = RefCell::new(HashMap::new());
}

fn cached_chords(keys: &[String]) -> Rc<Chords> {
    if keys.is_empty() {
        thread_local! {
            static EMPTY: Rc<Chords> = Rc::new(Chords::default());
        }
        return EMPTY.with(Rc::clone);
    }
    CHORD_CACHE.with_borrow_mut(|cache| {
        if let Some(hit) = cache.get(keys) {
            return Rc::clone(hit);
        }
        if cache.len() >= 128 {
            cache.clear();
        }
        let parsed = Rc::new(Chords::new(keys));
        cache.insert(keys.to_vec(), Rc::clone(&parsed));
        parsed
    })
}

pub struct InputState {
    pub edit: TextEdit,
    pub sent: VecDeque<(u64, String)>,
    pub rev: u64,
    pub last_prop_ver: u64,
    pub last_sel_sent: Option<(usize, usize)>,
    /// The text is the person's (typed, pasted or restored for them), not a value the host set.
    pub user: bool,
}

impl InputState {
    pub fn new(value: &str) -> Self {
        let mut edit = TextEdit::new(value);
        edit.set_caret(value.len());
        InputState { edit, sent: VecDeque::new(), rev: 0, last_prop_ver: 0, last_sel_sent: None, user: false }
    }

    /// `seen` is the report the host's controlled value last matched: reports before it can't come
    /// back as late echoes (the host stopped echoing them), so a value equal to one of them is a real
    /// change, such as clearing the field after the user once emptied it.
    /// True when it replaced what the field held.
    pub fn control(&mut self, value: Option<&str>, prop_ver: u64, seen: Option<u64>) -> bool {
        if self.last_prop_ver == prop_ver {
            return false;
        }
        self.last_prop_ver = prop_ver;
        let Some(v) = value else { return false };
        if let Some(seen) = seen {
            while self.sent.front().is_some_and(|(rev, _)| *rev < seen) {
                self.sent.pop_front();
            }
        }
        if let Some(i) = self.sent.iter().position(|(_, s)| s == v) {
            self.sent.drain(..=i);
            return false;
        }
        if self.edit.text != v {
            self.set(v, None);
            return true;
        }
        false
    }

    pub fn set(&mut self, v: &str, sel: Option<(usize, usize)>) {
        self.edit.replace_text(v);
        match sel {
            Some((a, b)) => {
                let (a, b) = (byte_of(v, a), byte_of(v, b));
                self.edit.set_selection(a, b);
            }
            None => self.edit.set_caret(v.len()),
        }
        self.sent.clear();
        self.last_sel_sent = None;
        self.user = false;
    }

    pub fn paste(&mut self, text: &str) -> String {
        self.edit.paste(text);
        self.report()
    }

    pub fn restore(&mut self, v: &str) {
        self.set(v, None);
        self.report();
    }

    fn report(&mut self) -> String {
        self.user = true;
        let v = self.edit.text.clone();
        self.rev = REPORT_REV.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        self.sent.push_back((self.rev, v.clone()));
        if self.sent.len() > 64 {
            self.sent.pop_front();
        }
        v
    }
}

fn state(s: &mut Win, n: u32) -> &mut InputState {
    s.inputs.entry(n).or_insert_with(|| InputState::new(""))
}

fn centred(p: &Props) -> Option<Props> {
    let Some(crate::props::Size::Pt(h)) = p.h else { return None };
    if p.multiline || p.py.is_some() || p.pt.is_some() || p.pb.is_some() || p.pad.is_some() {
        return None;
    }
    let pad = ((h - text::style_of(p).line_px()) / 2.0).max(0.0);
    Some(Props { py: Some(pad), ..p.clone() })
}

/// Whether the field holds prose: HTML's `text` and `search` input modes (an address, number or code doesn't).
pub fn prose(p: &Props) -> bool {
    matches!(p.input_mode.as_deref(), None | Some("text" | "search"))
}

/// The field's spellcheck: as asked, else off where it isn't prose, as a browser leaves `type=email` and `type=url`
/// unchecked (no misspelling marks, and on macOS no smart quotes or dashes).
pub fn spellcheck_of(p: &Props) -> Option<bool> {
    p.spellcheck.or_else(|| (!prose(p)).then_some(false))
}

fn input_mode(v: &str) -> Option<rune::InputMode> {
    use rune::InputMode as M;
    Some(match v {
        "text" => M::Text,
        "email" => M::Email,
        "url" => M::Url,
        "search" => M::Search,
        "numeric" => M::Numeric,
        "decimal" => M::Decimal,
        "tel" => M::Tel,
        "none" => M::None,
        _ => return None,
    })
}

fn autocapitalize(v: &str) -> Option<rune::Autocapitalize> {
    use rune::Autocapitalize as A;
    Some(match v {
        "none" | "off" => A::None,
        "words" => A::Words,
        "sentences" | "on" => A::Sentences,
        "characters" => A::Characters,
        _ => return None,
    })
}

fn autofill(v: &str) -> Option<rune::Autofill> {
    use rune::Autofill as F;
    Some(match v {
        "off" => F::Off,
        "username" => F::Username,
        "email" => F::Email,
        "current-password" => F::CurrentPassword,
        "new-password" => F::NewPassword,
        "one-time-code" => F::OneTimeCode,
        "name" => F::Name,
        "given-name" => F::GivenName,
        "family-name" => F::FamilyName,
        "organization" => F::Organization,
        "tel" => F::Tel,
        "url" => F::Url,
        "street-address" => F::StreetAddress,
        "postal-code" => F::PostalCode,
        _ => return None,
    })
}

pub fn build(s: &Win, n: u32, p: &Props) -> El {
    let centred = centred(p);
    let p = centred.as_ref().unwrap_or(p);
    let blank;
    let edit = match s.inputs.get(&n) {
        Some(st) => &st.edit,
        None => {
            blank = TextEdit::new(p.value.as_deref().unwrap_or(""));
            &blank
        }
    };
    let mut e = text_input(edit, text::style_of(p))
        .key(rune_key(n, p))
        .on_edit(move |s: &mut Win| {
            try_touch(n);
            &mut state(s, n).edit
        })
        .on_input_change(move |s: &mut Win, tx: &mut Tx| {
            try_touch(n);
            let st = state(s, n);
            let v = st.report();
            let (a, b) = selection16(&st.edit);
            st.last_sel_sent = Some((a, b));
            let rev = st.rev;
            crate::unsaved_input::note(n, state(s, n));
            crate::swap_view::typed(s.node, n, &v);
            crate::metrics::METRICS.lock().unwrap_or_else(|e| e.into_inner()).typing_input = tx.input_time().map(crate::metrics::epoch_of);
            element_event(n, "input", json!({ "value": v, "start": a, "end": b, "rev": rev }), Some(tx));
        });
    if p.listens("submit") {
        e = e.on_submit(move |s: &mut Win, tx: &mut Tx| {
            let st = state(s, n);
            let v = st.edit.text.clone();
            st.sent.clear();
            if crate::last_frame::is_ours(n) {
                st.restore("");
                try_touch(n);
                crate::unsaved_input::note(n, state(s, n));
                crate::swap_view::typed(s.node, n, "");
            }
            element_event(n, "submit", json!({ "value": v }), Some(tx));
        });
    }
    if p.listens("selection") {
        e = e.on_input_selection(move |s: &mut Win, tx: &mut Tx| {
            let st = state(s, n);
            let sel = selection16(&st.edit);
            if st.last_sel_sent == Some(sel) {
                return;
            }
            st.last_sel_sent = Some(sel);
            element_event(n, "selection", json!({ "start": sel.0, "end": sel.1 }), Some(tx));
        });
    }
    if p.listens("paste") {
        let long = p.paste_as_event;
        e = e.on_input_paste(move |_s: &mut Win, c: &rune::ClipboardContent, tx: &mut Tx| {
            let files: Vec<String> = c.files().iter().map(|f| f.to_string_lossy().into_owned()).collect();
            let image = c.image().and_then(|img| crate::commands::save_png(img.png()));
            let text = c.text();
            let long_text = long.is_some_and(|l| {
                l.min_chars.is_some_and(|m| text.chars().count() >= m) || l.min_lines.is_some_and(|m| text.lines().count() >= m)
            });
            if files.is_empty() && image.is_none() && !long_text {
                return false;
            }
            element_event(n, "paste", json!({ "files": files, "image": image, "text": c.text() }), Some(tx));
            true
        });
    }
    if !p.keys.is_empty() || !p.keys_pass.is_empty() {
        let (chords, pass) = (cached_chords(&p.keys), cached_chords(&p.keys_pass));
        e = e.on_input_key(move |s: &mut Win, ev: &rune::KeyEvent, tx: &mut Tx| {
            let (chord, takes) = match chords.matching(ev) {
                Some(c) => (c, true),
                None => match pass.matching(ev) {
                    Some(c) => (c, false),
                    None => return false,
                },
            };
            let st = state(s, n);
            let (a, b) = selection16(&st.edit);
            let len = st.edit.text.encode_utf16().count();
            let key = name(&ev.key).unwrap_or_default();
            element_event(
                n,
                "key",
                json!({ "key": key, "chord": chord, "mods": mods_json(ev.mods), "value": st.edit.text, "start": a, "end": b, "length": len }),
                Some(tx),
            );
            takes
        });
    }
    if let Some(ph) = &p.placeholder {
        e = e.placeholder(ph.clone(), p.placeholder_color.map(|c| c.0).unwrap_or(rune::Color::TRANSPARENT));
    }
    if !p.multiline {
        e = e.single_line();
    }
    if p.secure {
        e = e.secure();
    }
    if let Some(on) = spellcheck_of(p) {
        e = e.spellcheck(on);
    }
    if let Some(mode) = p.input_mode.as_deref().and_then(input_mode) {
        e = e.input_mode(mode);
    }
    if let Some(cap) = p.autocapitalize.as_deref().and_then(autocapitalize) {
        e = e.autocapitalize(cap);
    }
    if let Some(on) = p.autocorrect {
        e = e.autocorrect(on);
    }
    if let Some(fill) = p.autofill.as_deref().and_then(autofill) {
        e = e.autofill(fill);
    }
    if p.read_only {
        e = e.read_only(true);
    }
    if let Some(c) = p.caret_color {
        e = e.caret(c.0, p.selection_color.map(|c| c.0).unwrap_or(c.0.alpha(0.3)));
    }
    if let Some(c) = p.color {
        e = e.color(c.0);
    }
    if p.select_on_focus {
        let key = rune_key(n, p);
        e = e.on_focus_change(move |_s: &mut Win, focused: bool, tx: &mut Tx| {
            if focused {
                tx.select_all_text(key.clone());
            }
            element_event(n, "focus", json!({ "focused": focused, "visible": tx.focus_visible() }), Some(tx));
        });
    }
    if p.auto_focus {
        e = e.autofocus();
    }
    if let Some(marks) = p.marks.as_ref().filter(|m| !m.is_empty()) {
        let value = edit.text.as_str();
        e = e.text_highlights(marks.iter().filter_map(|m| {
            let (a, b) = (byte_of(value, m.start), byte_of(value, m.end));
            (a < b).then(|| {
                let mut h = rune::TextHighlight::new(a..b, m.bg.map(|c| c.0).unwrap_or(rune::Color::TRANSPARENT));
                if let Some(c) = m.color {
                    h = h.color(c.0);
                }
                if let Some(r) = m.radius {
                    h = h.radius(r);
                }
                if let Some(pad) = m.pad {
                    h = h.pad(pad);
                }
                if let Some(vpad) = m.vpad {
                    h = h.vpad(vpad);
                }
                h
            })
        }));
    }
    if p.listens("lines") {
        let line = text::style_of(p).line_px().max(1.0);
        let last = std::cell::Cell::new(0usize);
        e = e.on_layout(move |_s: &mut Win, r: [f32; 4]| {
            let lines = ((r[3] / line).round() as usize).max(1);
            if lines != last.replace(lines) {
                element_event(n, "lines", json!({ "lines": lines, "height": r[3] }), None);
            }
        });
    }
    let grows = p.multiline && (p.max_lines.is_some() || p.min_lines.is_some() || p.max_h.is_some());
    if grows {
        let field = handlers(e, n, &Props { on: p.on.iter().filter(|h| h.as_str() != "layout").cloned().collect(), ..text_only(p) }, true);
        let field = match &p.label {
            Some(l) => field.label(l.clone()),
            None => field,
        };
        let grown = rune::auto_grow(field, p.min_lines.unwrap_or(1), p.max_lines.unwrap_or(10_000));
        return style::apply_unnamed(rune::col().key(format!("{}-box", rune_key(n, p))).child(grown), p);
    }
    let e = style::apply(e, p);
    handlers(e, n, p, true)
}

fn text_only(p: &Props) -> Props {
    Props { id: p.id.clone(), keys: p.keys.clone(), keys_pass: p.keys_pass.clone(), modal: None, ..Default::default() }
}
