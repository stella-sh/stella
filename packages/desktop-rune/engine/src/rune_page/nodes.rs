//! Small extensions to the upstream UI. No node accepts file paths, XML, focus targets,
//! window commands or handles into the trusted renderer's input state.
use std::collections::HashMap;
use std::rc::{Rc, Weak};
use std::sync::OnceLock;

use rune::{Color, El, Shadow, TextEdit, TextStyle, Tx};
use rune_psychoscript::{Data, HostNode, NodeArgs, ScriptOptions};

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

struct Field {
    page: Weak<Bridge>,
    edit: TextEdit,
}

/// Rune needs a mutable TextEdit in Win during a key/IME event. Only a snapshot
/// of *this* VM's edits is available while Script is rendering its next frame.
#[derive(Default)]
pub struct Fields(HashMap<String, Field>);

impl Fields {
    pub(super) fn prune(&mut self) {
        self.0.retain(|key, field| {
            field
                .page
                .upgrade()
                .is_some_and(|page| page.alive.get() && page.render.borrow().inputs.contains(key))
        });
    }

    pub(super) fn snapshot(&self, namespace: &str) -> HashMap<String, TextEdit> {
        self.0
            .iter()
            .filter(|(_, field)| {
                field
                    .page
                    .upgrade()
                    .is_some_and(|page| page.namespace == namespace)
            })
            .map(|(key, field)| (key.clone(), field.edit.clone()))
            .collect()
    }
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
    let previous = render.fields.remove(&key);
    let supplied = args.string("value");
    let value = supplied
        .or_else(|| previous.as_ref().map(|edit| edit.text.as_str()))
        .unwrap_or_default()
        .to_owned();
    if value.len() > 65536 {
        return Err("Input value is too long".into());
    }
    let reset = previous.as_ref().is_some_and(|edit| edit.text != value);
    let mut edit = previous.unwrap_or_default();
    edit.set_max_len(Some(65536));
    if edit.text != value {
        edit.replace_text(&value);
        edit.set_caret(value.len());
    }
    let size = args.number("size").unwrap_or(13.0) as f32;
    let color = args
        .color("color")
        .or_else(|| args.palette("text"))
        .unwrap_or(Color::BLACK);
    let placeholder = args.string("placeholder").unwrap_or_default().to_owned();
    let change = args.press_later("onInput");
    let submit = args.press_later("onSubmit");
    let access = key.clone();
    let input_key = key.clone();
    let owner = Rc::downgrade(page);
    let n = page.n;
    let reset = std::cell::Cell::new(reset);
    Ok(rune::text_input(&edit, TextStyle::new(size, 400.0))
        .key(key.clone())
        .single_line()
        .read_only(supplied.is_some() && change.is_none())
        .color(color)
        .placeholder(placeholder, color.alpha(0.55))
        .on_edit_opt(move |s: &mut Win| {
            let page = owner.upgrade()?;
            if !page.shown() || s.node != page.window {
                return None;
            }
            let field = s
                .rune_fields
                .0
                .entry(access.clone())
                .or_insert_with(|| Field {
                    page: owner.clone(),
                    edit: edit.clone(),
                });
            if reset.replace(false) {
                field.edit = edit.clone();
            }
            Some(&mut field.edit)
        })
        .on_input_selection(move |_s: &mut Win, _tx: &mut Tx| crate::engine::try_touch(n))
        .on_input_change(move |s: &mut Win, tx: &mut Tx| {
            let Some(field) = s.rune_fields.0.get_mut(&input_key) else {
                return;
            };
            if field.edit.text.len() > 65536 {
                let end = field.edit.text.floor_char_boundary(65536);
                let limited = field.edit.text[..end].to_owned();
                field.edit.replace_text(&limited);
            }
            if let Some(ref f) = change {
                let value = Data::String(field.edit.text.clone());
                f.run(
                    s,
                    tx,
                    vec![("kind", Data::String("input".into())), ("value", value)],
                );
            }
            crate::engine::try_touch(n);
        })
        .on_submit(move |s: &mut Win, tx: &mut Tx| {
            if let Some(ref f) = submit
                && let Some(field) = s.rune_fields.0.get(&key)
            {
                let value = Data::String(field.edit.text.clone());
                f.run(
                    s,
                    tx,
                    vec![("kind", Data::String("submit".into())), ("value", value)],
                );
            }
        }))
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
