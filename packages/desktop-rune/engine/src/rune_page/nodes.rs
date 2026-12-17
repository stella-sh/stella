//! Small extensions to the upstream UI. No node accepts file paths, XML, focus targets,
//! window commands or handles into the trusted renderer's input state.
use std::collections::HashMap;
use std::rc::{Rc, Weak};
use std::sync::OnceLock;

use rune::{Color, El, Shadow, Tx};
use rune_psychoscript::{Data, HostNode, NodeArgs, Press, ScriptOptions};

use super::{Bridge, Win};

pub(super) fn install(options: ScriptOptions, page: &Rc<Bridge>) -> ScriptOptions {
    let vectors = page.clone();
    let page = page.clone();
    options
        .node(HostNode::new("vector", move |a| super::vector::build(a, &vectors)).props(|_| false))
        .node(HostNode::new("icon", icon).props(|_| false))
        .node(HostNode::new("glass", glass).props(|_| false))
        .node(HostNode::new("input", move |a| input(a, &page)).props(|_| false))
}

fn icon(args: &mut NodeArgs) -> Result<El, String> {
    // Exactly the packaged Views Lucide catalog. A lookup miss never falls through to
    // filesystem lookup, image loading, or decoding bytes supplied by the VM.
    static ICONS: OnceLock<HashMap<String, String>> = OnceLock::new();
    let icons = ICONS.get_or_init(|| {
        // Engine-only checkouts cannot reach packages/views. gen-icons.ts writes both.
        serde_json::from_str(include_str!("lucide.gen.json")).expect("generated Lucide catalog")
    });
    let name = args.string("name").ok_or("expected a Lucide icon name")?;
    let body = icons.get(name).ok_or("unknown Lucide icon")?;
    let svg = format!(
        r#"<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">{body}</g>"#
    );
    let size = args.number("size").unwrap_or(16.0) as f32;
    let color = args
        .color("color")
        .or_else(|| args.palette("text"))
        .unwrap_or(Color::BLACK);
    Ok(rune::icon(
        crate::media::icon_of(&format!("lucide/{name}"), &svg, 24.0),
        size,
    )
    .color(color))
}

fn glass(args: &mut NodeArgs) -> Result<El, String> {
    let blur = args.number("blur").unwrap_or(16.0).clamp(0.0, 48.0) as f32;
    let mut e = rune::col().backdrop_blur(blur);
    if let Some(text) = args.content() {
        e = e
            .child(rune::text(text.to_owned()).color(args.palette("text").unwrap_or(Color::BLACK)));
    }
    for child in args.children.drain(..) {
        e = e.child(child);
    }
    Ok(e)
}

// The native field identity belongs to the host, never the guest or the host React tree.
// Retire an ID on unmount (including source/session replacement), so a delayed UIKit or
// EditText notification cannot land in a different page with the same author key.
thread_local! {
    static NEXT_FIELD: std::cell::Cell<u32> = const { std::cell::Cell::new(u32::MAX) };
}

struct Field {
    id: u32,
    page: Weak<Bridge>,
    text: String,
    change: Option<Press>,
    submit: Option<Press>,
    focused: bool,
    keyboard: f32,
}

impl Drop for Field {
    fn drop(&mut self) {
        if self.focused
            && let Some(page) = self.page.upgrade()
            && page.alive.get()
        {
            focus(&page, false, None);
        }
        crate::native::forget(self.id);
    }
}

#[derive(Clone, Default)]
pub struct Fields(Rc<std::cell::RefCell<HashMap<String, Field>>>);

impl Fields {
    /// Only while the keyboard rises. A later scroll by the user wins.
    pub(super) fn reveal(&self, tx: &mut Tx) {
        let height = crate::windows::keyboard_live();
        for field in self.0.borrow_mut().values_mut().filter(|f| f.focused) {
            if height > field.keyboard
                && let Some(page) = field.page.upgrade()
                && page.shown()
            {
                tx.scroll_into_view_in(
                    page.namespace.clone(),
                    format!("stella-field-{}", field.id),
                );
            }
            field.keyboard = height;
        }
    }

    pub(super) fn prune(&self) {
        self.0.borrow_mut().retain(|key, field| {
            field.page.upgrade().is_some_and(|page| {
                page.alive.get() && !page.failed.get() && page.render.borrow().inputs.contains(key)
            })
        });
    }
}

fn focus(page: &Bridge, focused: bool, tx: Option<&mut Tx>) {
    crate::engine::element_event(
        page.n,
        "focus",
        serde_json::json!({"focused": focused, "visible": false}),
        tx,
    );
}

/// Native events run only against the live, visible owner on this window. Never send
/// them through TS's ordinary input event channel (including late events after teardown).
pub fn field_event(s: &mut Win, tx: &mut Tx, id: u32, event: &serde_json::Value) {
    let mut fields = s.rune_fields.0.borrow_mut();
    let Some(field) = fields.values_mut().find(|f| f.id == id) else {
        return;
    };
    let Some(page) = field
        .page
        .upgrade()
        .filter(|p| p.window == s.node && p.current())
    else {
        return;
    };
    let kind = event.get("e").and_then(|v| v.as_str());
    if kind == Some("focus") {
        let focused = event.get("focused").and_then(|v| v.as_bool()) == Some(true);
        if focused == field.focused || (focused && !page.shown()) {
            return;
        }
        field.focused = focused;
        field.keyboard = 0.0;
        if focused {
            // Some IMEs report a new field's focus before the previous blur.
            for old in fields.values_mut().filter(|f| f.id != id) {
                old.focused = false;
            }
        }
        focus(&page, focused, Some(tx));
        return;
    }
    if !page.shown() {
        return;
    }
    let (kind, handler) = match kind {
        Some("input") => {
            let Some(value) = event.get("value").and_then(|v| v.as_str()) else {
                return;
            };
            let limited = &value[..value.floor_char_boundary(65536)];
            if limited.len() != value.len() {
                crate::native::set_text(id, limited);
            }
            field.text = limited.to_owned();
            ("input", field.change.clone())
        }
        Some("submit") => ("submit", field.submit.clone()),
        _ => return,
    };
    let value = field.text.clone();
    drop(fields);
    if let Some(callback) = handler {
        callback.run(
            s,
            tx,
            vec![
                ("kind", Data::String(kind.into())),
                ("value", Data::String(value)),
            ],
        );
    }
    crate::engine::try_touch(page.n);
    crate::windows::redraw();
}

fn input(args: &mut NodeArgs, page: &Rc<Bridge>) -> Result<El, String> {
    let key = args
        .string("key")
        .ok_or("input needs a stable key")?
        .to_owned();
    let mut render = page.render.borrow_mut();
    if render.inputs.len() >= 256 || !render.inputs.insert(key.clone()) {
        return Err("Too many inputs or duplicate input key".into());
    }
    let supplied = args.string("value");
    if supplied.is_some_and(|v| v.len() > 65536) {
        return Err("Input value is too long".into());
    }
    let size = args.number("size").unwrap_or(13.0) as f32;
    let color = args
        .color("color")
        .or_else(|| args.palette("text"))
        .unwrap_or(Color::BLACK);
    let placeholder = args.string("placeholder").unwrap_or_default().to_owned();
    let change = args.press_later("onInput");
    let submit = args.press_later("onSubmit");
    let read_only = page.still || (supplied.is_some() && change.is_none());
    let props = crate::props::Props {
        size: Some(size),
        color: Some(crate::props::C(color)),
        placeholder_color: Some(crate::props::C(color.alpha(0.55))),
        placeholder: Some(placeholder.clone()),
        on: if submit.is_some() {
            vec!["submit".into()]
        } else {
            vec![]
        },
        ..Default::default()
    };
    let mut fields = page.fields.0.borrow_mut();
    let field = if read_only {
        fields.remove(&key);
        None
    } else {
        let field = match fields.entry(key.clone()) {
            std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::hash_map::Entry::Vacant(e) => {
                let id = NEXT_FIELD.with(|next| {
                    let id = next.get();
                    if !is_field(id) {
                        return Err("Too many Rune field mounts");
                    }
                    next.set(id - 1);
                    Ok(id)
                })?;
                e.insert(Field {
                    id,
                    page: Rc::downgrade(page),
                    text: supplied.unwrap_or_default().to_owned(),
                    change: None,
                    submit: None,
                    focused: false,
                    keyboard: 0.0,
                })
            }
        };
        field.change = change;
        field.submit = submit;
        // Echoes must not reset the insertion point or a marked-text composition.
        if let Some(value) = supplied
            && field.text != value
        {
            field.text = value.to_owned();
            crate::native::set_text(field.id, value);
        }
        crate::native::describe(field.id, &props, &field.text);
        crate::native::set_rune_active(field.id, page.active.get());
        Some(field)
    };
    let value = field
        .as_ref()
        .map(|f| f.text.as_str())
        .or(supplied)
        .unwrap_or_default();
    let (line, ink) = if value.is_empty() {
        (placeholder.as_str(), color.alpha(0.55))
    } else {
        (value, color)
    };
    let mut label = rune::text(line.to_owned())
        .font(crate::text::style_of(&props))
        .color(ink)
        .truncate()
        .inert();
    let mut el = rune::col().key(key).justify_center().clip_rounded(0.0);
    if let Some(field) = field {
        let id = field.id;
        // The guest may set padding on the outer box. A host-keyed child measures the
        // actual content area and gives the cover check an unforgeable hit target.
        let target = format!("stella-field-{id}");
        label = label.live_opacity(&crate::native::standin(id));
        el = el.child(
            rune::col()
                .key(target.clone())
                .data(crate::native::RuneField(id))
                .w_full()
                .grow(1.0)
                .justify_center()
                .drawn_rect_into(&crate::native::drawn_rect(page.window, id, &target))
                .child(label),
        );
    } else {
        el = el.child(label);
    }
    Ok(el)
}

/// High end of the native overlay namespace. TS allocates upwards from 1 in blocks
/// of 100 million on reload; guest handles descend from the opposite end.
pub fn is_field(n: u32) -> bool {
    n >= 0xff00_0000
}

/// Match the named desktop token elevations in ui/theme/tokens.ts.
pub(super) fn shadows(name: &str, dark: bool) -> Option<Vec<Shadow>> {
    let layer = |y, blur, light_alpha, dark_alpha| Shadow {
        y,
        blur,
        color: Color::BLACK.alpha(if dark { dark_alpha } else { light_alpha }),
        ..Default::default()
    };
    match name {
        "sm" | "raised" => Some(vec![layer(1., 2., 0.05, 0.35), layer(1., 3., 0.05, 0.30)]),
        "md" | "floating" => Some(vec![layer(1., 2., 0.05, 0.40), layer(4., 12., 0.08, 0.35)]),
        "lg" | "overlay" => Some(vec![layer(2., 6., 0.06, 0.45), layer(12., 32., 0.12, 0.50)]),
        _ => None,
    }
}
