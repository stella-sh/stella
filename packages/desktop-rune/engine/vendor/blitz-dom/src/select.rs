//! `<select>` (single choice, no `size`): the closed control shows the selected option's label,
//! laid out here and drawn by blitz-paint next to a chevron when `appearance` isn't `none`.
//! Pressing it opens a dropdown list the document owns (never part of the DOM) and draws above
//! the page; until it closes, the pointer over it and the keyboard go to it rather than the page.
//! Picking an option moves the `selected` attribute to it and fires `input` at the select
//! (page scripts follow with `change`).

use std::hash::{Hash, Hasher};

use blitz_traits::events::{BlitzInputEvent, BlitzKeyEvent, DomEventData, UiEvent};
use keyboard_types::{Key, Modifiers, NamedKey};
use markup5ever::{QualName, local_name, ns};
use parley::{FontWeight, Layout};

use crate::BaseDocument;
use crate::layout::damage::ALL_DAMAGE;
use crate::node::{NodeData, SpecialElementData, TextBrush};
use blitz_traits::node_id::NodeId;

/// Room the chevron takes at the end of the content box, in CSS px.
pub const SELECT_ARROW_SPACE: f32 = 20.0;
/// Horizontal padding of a dropdown row, in CSS px.
pub const POPUP_ROW_PAD_X: f32 = 12.0;
/// Space above the first and below the last row, in CSS px.
pub const POPUP_PAD_Y: f32 = 4.0;
const POPUP_MAX_ROWS: usize = 20;

#[derive(Clone, Debug)]
pub struct SelectOption {
    /// The `<option>` (or, for a group heading, the `<optgroup>`).
    pub id: NodeId,
    pub label: String,
    pub value: String,
    pub disabled: bool,
    pub hidden: bool,
    /// An `<optgroup>` heading: shown in the list but never picked.
    pub group: bool,
}

impl SelectOption {
    fn pickable(&self) -> bool {
        !self.disabled && !self.hidden && !self.group
    }
}

pub struct SelectData {
    pub options: Vec<SelectOption>,
    /// Index into `options` of the selected option.
    pub selected: Option<usize>,
    /// The selected option's label in the select's font (device pixels).
    pub label: Layout<TextBrush>,
    /// The widest label, in CSS px (the select's intrinsic content width less the chevron).
    pub max_label_width: f32,
    sig: u64,
}

impl Clone for SelectData {
    fn clone(&self) -> Self {
        Self {
            options: self.options.clone(),
            selected: self.selected,
            label: self.label.clone(),
            max_label_width: self.max_label_width,
            sig: self.sig,
        }
    }
}

pub struct PopupRow {
    pub option: usize,
    pub layout: Layout<TextBrush>,
    pub disabled: bool,
    pub group: bool,
    pub selected: bool,
}

/// An open dropdown list. Geometry is in CSS px, relative to the viewport.
pub struct SelectPopup {
    pub select: NodeId,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub row_height: f32,
    pub rows: Vec<PopupRow>,
    pub hovered: Option<usize>,
    /// How far the rows are scrolled up, in CSS px.
    pub scroll: f32,
}

impl SelectPopup {
    fn content_height(&self) -> f32 {
        self.rows.len() as f32 * self.row_height + 2.0 * POPUP_PAD_Y
    }

    fn contains(&self, x: f32, y: f32) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }

    /// The row at viewport point `y`.
    fn row_at(&self, y: f32) -> Option<usize> {
        let offset = y - self.y - POPUP_PAD_Y + self.scroll;
        if offset < 0.0 {
            return None;
        }
        let row = (offset / self.row_height) as usize;
        (row < self.rows.len()).then_some(row)
    }

    fn pickable(&self, row: usize) -> bool {
        self.rows.get(row).is_some_and(|r| !r.disabled && !r.group)
    }

    fn scroll_into_view(&mut self, row: usize) {
        let top = row as f32 * self.row_height;
        let view = self.height - 2.0 * POPUP_PAD_Y;
        if top < self.scroll {
            self.scroll = top;
        } else if top + self.row_height > self.scroll + view {
            self.scroll = top + self.row_height - view;
        }
    }
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn is_dropdown_select(doc: &BaseDocument, id: NodeId) -> bool {
    doc.get_node(id).and_then(|n| n.element_data()).is_some_and(|e| {
        e.name.local == local_name!("select")
            && e.attr(local_name!("multiple")).is_none()
            && e.attr(local_name!("size")).and_then(|s| s.trim().parse::<u32>().ok()).is_none_or(|s| s <= 1)
    })
}

fn collect_options(doc: &BaseDocument, select: NodeId) -> Vec<SelectOption> {
    fn option(doc: &BaseDocument, id: NodeId, group_disabled: bool) -> Option<SelectOption> {
        let node = doc.get_node(id)?;
        let el = node.element_data()?;
        let text = collapse_ws(&node.text_content());
        let label = el.attr(local_name!("label")).map(collapse_ws).filter(|l| !l.is_empty()).unwrap_or_else(|| text.clone());
        Some(SelectOption {
            id,
            value: el.attr(local_name!("value")).map(str::to_owned).unwrap_or(text),
            label,
            disabled: group_disabled || el.attr(local_name!("disabled")).is_some(),
            hidden: el.attr(local_name!("hidden")).is_some(),
            group: false,
        })
    }
    let mut out = Vec::new();
    let Some(node) = doc.get_node(select) else { return out };
    for &child in &node.children {
        let Some(el) = doc.get_node(child).and_then(|n| n.element_data()) else { continue };
        if el.name.local == local_name!("option") {
            out.extend(option(doc, child, false));
        } else if el.name.local == local_name!("optgroup") {
            let disabled = el.attr(local_name!("disabled")).is_some();
            out.push(SelectOption {
                id: child,
                label: el.attr(local_name!("label")).map(collapse_ws).unwrap_or_default(),
                value: String::new(),
                disabled: true,
                hidden: el.attr(local_name!("hidden")).is_some(),
                group: true,
            });
            for &grandchild in &doc.nodes[child].children {
                if doc.get_node(grandchild).and_then(|n| n.element_data()).is_some_and(|e| e.name.local == local_name!("option")) {
                    out.extend(option(doc, grandchild, disabled));
                }
            }
        }
    }
    out
}

/// The option a select shows: the first marked `selected`, else the first that isn't disabled.
fn selected_index(doc: &BaseDocument, options: &[SelectOption]) -> Option<usize> {
    let marked = options.iter().position(|o| {
        !o.group && doc.get_node(o.id).and_then(|n| n.element_data()).is_some_and(|e| e.attr(local_name!("selected")).is_some())
    });
    marked.or_else(|| options.iter().position(|o| !o.group && !o.disabled))
}

fn layout_text(doc: &mut BaseDocument, select: NodeId, text: &str, bold: bool) -> Option<Layout<TextBrush>> {
    let node = &doc.nodes[select];
    let style = node.primary_styles()?;
    let mut parley_style = crate::stylo_to_parley::style(node.id, &style);
    parley_style.white_space_collapse = parley::WhiteSpaceCollapse::Preserve;
    parley_style.text_wrap_mode = parley::TextWrapMode::NoWrap;
    if bold {
        parley_style.font_weight = FontWeight::BOLD;
    }
    let mut font_ctx = doc.font_ctx.lock().unwrap();
    let mut builder = doc.layout_ctx.tree_builder(&mut font_ctx, doc.viewport.scale(), true, &parley_style);
    // An empty label still takes a line's height.
    builder.push_text(if text.is_empty() { "\u{200B}" } else { text });
    let mut layout = builder.build().0;
    layout.break_all_lines(None);
    Some(layout)
}

/// Brings a select's options, selection and label up to date. With `force` (its box was just
/// constructed, so its font may have changed) the label is laid out again even if nothing changed.
/// Returns whether its label or intrinsic width changed.
pub(crate) fn sync_select(doc: &mut BaseDocument, select: NodeId, force: bool) -> bool {
    if !is_dropdown_select(doc, select) {
        return false;
    }
    let options = collect_options(doc, select);
    let selected = selected_index(doc, &options);
    let sig = {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        for o in &options {
            (o.id, &o.label, o.disabled, o.hidden, o.group).hash(&mut h);
        }
        selected.hash(&mut h);
        h.finish()
    };
    let existing = doc.nodes[select].element_data().and_then(|e| match &e.special_data {
        SpecialElementData::Select(data) => Some(data.sig),
        _ => None,
    });
    if !force && existing == Some(sig) {
        return false;
    }

    let scale = doc.viewport.scale();
    let label_text = selected.map(|i| options[i].label.clone()).unwrap_or_default();
    let Some(label) = layout_text(doc, select, &label_text, false) else { return false };
    let mut max_label_width: f32 = 0.0;
    for o in options.iter().filter(|o| !o.hidden && !o.group) {
        if let Some(l) = layout_text(doc, select, &o.label, false) {
            max_label_width = max_label_width.max(l.calculate_content_widths().max / scale);
        }
    }
    let width_changed = !matches!(&doc.nodes[select].element_data().map(|e| &e.special_data),
        Some(SpecialElementData::Select(d)) if d.max_label_width == max_label_width);

    let node = &mut doc.nodes[select];
    let Some(el) = node.element_data_mut() else { return false };
    el.special_data = SpecialElementData::Select(Box::new(SelectData { options, selected, label, max_label_width, sig }));
    if !force {
        if width_changed {
            node.clear_layout_cache();
            node.insert_damage(ALL_DAMAGE);
        }
        node.mark_ancestors_dirty();
        doc.shell_provider.request_redraw();
    }
    true
}

impl BaseDocument {
    /// The open `<select>` dropdown, for painting.
    pub fn select_popup(&self) -> Option<&SelectPopup> {
        self.select_popup.as_ref()
    }

    /// Re-syncs every select the document has laid out (their options or selection may have
    /// changed through attributes, children or text since). Runs once per resolve, after styling.
    pub(crate) fn sync_selects(&mut self) {
        let ids: Vec<NodeId> = self.select_nodes.iter().copied().collect();
        for id in ids {
            let alive = self.get_node(id).is_some_and(|n| {
                matches!(&n.data, NodeData::Element(e) if matches!(e.special_data, SpecialElementData::Select(_)))
            });
            if !alive {
                self.select_nodes.remove(&id);
                continue;
            }
            sync_select(self, id, false);
        }
        if let Some(popup) = &self.select_popup
            && !self.select_nodes.contains(&popup.select)
        {
            self.select_popup = None;
        }
    }

    pub(crate) fn open_select_popup(&mut self, select: NodeId) {
        sync_select(self, select, false);
        let Some(rect) = self.get_client_bounding_rect(select) else { return };
        let Some(SpecialElementData::Select(data)) = self.nodes[select].element_data().map(|e| &e.special_data) else { return };
        let options: Vec<(usize, SelectOption)> =
            data.options.iter().cloned().enumerate().filter(|(_, o)| !o.hidden).collect();
        let selected = data.selected;
        if options.is_empty() {
            return;
        }
        let scale = self.viewport.scale();
        let mut rows = Vec::with_capacity(options.len());
        let mut widest: f32 = 0.0;
        let mut line: f32 = 0.0;
        for (i, o) in options {
            let Some(layout) = layout_text(self, select, &o.label, o.group) else { return };
            widest = widest.max(layout.calculate_content_widths().max / scale);
            line = line.max(layout.height() / scale);
            rows.push(PopupRow { option: i, layout, disabled: o.disabled, group: o.group, selected: Some(i) == selected });
        }
        let row_height = (line + 8.0).round();
        let (vw, vh) = (
            self.viewport.window_size.0 as f32 / scale,
            self.viewport.window_size.1 as f32 / scale,
        );
        let width = (rect.width as f32).max(widest + 2.0 * POPUP_ROW_PAD_X);
        let full = rows.len() as f32 * row_height + 2.0 * POPUP_PAD_Y;
        let cap = POPUP_MAX_ROWS as f32 * row_height + 2.0 * POPUP_PAD_Y;
        let below = vh - (rect.y + rect.height) as f32 - 4.0;
        let above = rect.y as f32 - 4.0;
        let want = full.min(cap);
        let (y, height) = if want <= below || below >= above {
            ((rect.y + rect.height) as f32 + 2.0, want.min(below.max(row_height + 2.0 * POPUP_PAD_Y)))
        } else {
            let h = want.min(above);
            (rect.y as f32 - 2.0 - h, h)
        };
        let x = (rect.x as f32).min(vw - width).max(0.0);
        let hovered = rows.iter().position(|r| r.selected);
        let mut popup = SelectPopup { select, x, y, width, height, row_height, rows, hovered, scroll: 0.0 };
        if let Some(h) = hovered {
            popup.scroll_into_view(h);
        }
        self.select_popup = Some(popup);
        self.shell_provider.request_redraw();
    }

    fn close_select_popup(&mut self) {
        if self.select_popup.take().is_some() {
            self.shell_provider.request_redraw();
        }
    }

    /// Makes `option` (an index into the select's options) the selected one; fires `input` when
    /// that changes the selection.
    pub(crate) fn pick_select_option(&mut self, select: NodeId, option: usize) {
        let Some(SpecialElementData::Select(data)) = self.nodes[select].element_data().map(|e| &e.special_data) else { return };
        let Some(chosen) = data.options.get(option).filter(|o| o.pickable()).cloned() else { return };
        if data.selected == Some(option) {
            return;
        }
        let others: Vec<NodeId> = data.options.iter().filter(|o| !o.group && o.id != chosen.id).map(|o| o.id).collect();
        let selected_attr = QualName::new(None, ns!(), local_name!("selected"));
        {
            let mut m = self.mutate();
            for id in others {
                m.clear_attribute(id, selected_attr.clone());
            }
            m.set_attribute(chosen.id, selected_attr, "");
        }
        sync_select(self, select, false);
        self.queue_ua_event(select, DomEventData::Input(BlitzInputEvent { value: chosen.value }));
        self.shell_provider.request_redraw();
    }

    /// The next pickable option after (`dir` 1) or before (`dir` -1) the selected one.
    fn step_select(&mut self, select: NodeId, dir: i32, to_end: bool) {
        let Some(SpecialElementData::Select(data)) = self.nodes[select].element_data().map(|e| &e.special_data) else { return };
        let n = data.options.len() as i32;
        let target = if to_end {
            let mut range: Box<dyn Iterator<Item = i32>> = if dir > 0 { Box::new((0..n).rev()) } else { Box::new(0..n) };
            range.find(|&i| data.options[i as usize].pickable())
        } else {
            let mut i = data.selected.map(|s| s as i32).unwrap_or(-1);
            loop {
                i += dir;
                if i < 0 || i >= n {
                    break None;
                }
                if data.options[i as usize].pickable() {
                    break Some(i);
                }
            }
        };
        if let Some(i) = target {
            self.pick_select_option(select, i as usize);
        }
    }

    /// A key pressed on a focused, closed select: arrows step through its options (as Chrome on
    /// Linux and Windows does), Space, Enter or Alt+Down open it. Returns whether it was used.
    pub(crate) fn select_keypress(&mut self, select: NodeId, event: &BlitzKeyEvent) -> bool {
        if !event.state.is_pressed() || !is_dropdown_select(self, select) || self.select_popup.is_some() {
            return false;
        }
        if self.nodes[select].element_data().is_some_and(|e| e.attr(local_name!("disabled")).is_some()) {
            return false;
        }
        match &event.key {
            Key::Named(NamedKey::ArrowDown) if event.modifiers.contains(Modifiers::ALT) => self.open_select_popup(select),
            Key::Named(NamedKey::ArrowDown | NamedKey::ArrowRight) => self.step_select(select, 1, false),
            Key::Named(NamedKey::ArrowUp | NamedKey::ArrowLeft) => self.step_select(select, -1, false),
            Key::Named(NamedKey::Home | NamedKey::PageUp) => self.step_select(select, -1, true),
            Key::Named(NamedKey::End | NamedKey::PageDown) => self.step_select(select, 1, true),
            Key::Named(NamedKey::Enter) => self.open_select_popup(select),
            Key::Character(c) if c == " " => self.open_select_popup(select),
            _ => return false,
        }
        true
    }

    /// Routes `event` to the open dropdown. Returns whether it took the event (then the page
    /// never sees it).
    pub(crate) fn select_popup_event(&mut self, event: &UiEvent) -> bool {
        // The release of a press that closed the list (outside it) is the list's too.
        if self.select_swallow_up {
            if let UiEvent::PointerUp(_) | UiEvent::PointerCancel(_) = event {
                self.select_swallow_up = false;
                return true;
            }
        }
        let Some(popup) = self.select_popup.as_mut() else { return false };
        match event {
            UiEvent::PointerMove(e) => {
                let (x, y) = (e.coords.client_x, e.coords.client_y);
                if !popup.contains(x, y) {
                    return false;
                }
                let row = popup.row_at(y).filter(|&r| popup.pickable(r));
                if row.is_some() && row != popup.hovered {
                    popup.hovered = row;
                    self.shell_provider.request_redraw();
                }
                true
            }
            UiEvent::PointerDown(e) => {
                if !popup.contains(e.coords.client_x, e.coords.client_y) {
                    self.close_select_popup();
                    self.select_swallow_up = true;
                }
                true
            }
            UiEvent::PointerUp(e) => {
                let (x, y) = (e.coords.client_x, e.coords.client_y);
                if !popup.contains(x, y) {
                    // The release of the press that opened the list.
                    return false;
                }
                if let Some(row) = popup.row_at(y).filter(|&r| popup.pickable(r)) {
                    let (select, option) = (popup.select, popup.rows[row].option);
                    self.close_select_popup();
                    self.pick_select_option(select, option);
                }
                true
            }
            UiEvent::PointerCancel(_) => true,
            UiEvent::Wheel(e) => {
                if !popup.contains(e.coords.client_x, e.coords.client_y) {
                    self.close_select_popup();
                    return false;
                }
                let dy = match e.delta {
                    blitz_traits::events::BlitzWheelDelta::Pixels(_, y) => y as f32,
                    blitz_traits::events::BlitzWheelDelta::Lines(_, y) => y as f32 * popup.row_height,
                };
                let max = (popup.content_height() - popup.height).max(0.0);
                popup.scroll = (popup.scroll - dy).clamp(0.0, max);
                self.shell_provider.request_redraw();
                true
            }
            UiEvent::KeyDown(k) => {
                let n = popup.rows.len();
                let step = |popup: &SelectPopup, from: Option<usize>, dir: isize| -> Option<usize> {
                    let mut i = from.map(|f| f as isize).unwrap_or(if dir > 0 { -1 } else { n as isize });
                    loop {
                        i += dir;
                        if i < 0 || i >= n as isize {
                            return from;
                        }
                        if popup.pickable(i as usize) {
                            return Some(i as usize);
                        }
                    }
                };
                let hovered = popup.hovered;
                let confirm = matches!(&k.key, Key::Named(NamedKey::Enter)) || matches!(&k.key, Key::Character(c) if c == " ");
                if confirm {
                    let pick = hovered.map(|h| (popup.select, popup.rows[h].option));
                    self.close_select_popup();
                    if let Some((select, option)) = pick {
                        self.pick_select_option(select, option);
                    }
                    return true;
                }
                let next = match &k.key {
                    Key::Named(NamedKey::ArrowDown) => step(popup, hovered, 1),
                    Key::Named(NamedKey::ArrowUp) => step(popup, hovered, -1),
                    Key::Named(NamedKey::Home | NamedKey::PageUp) => step(popup, None, 1),
                    Key::Named(NamedKey::End | NamedKey::PageDown) => step(popup, None, -1),
                    Key::Named(NamedKey::Escape | NamedKey::Tab) => {
                        self.close_select_popup();
                        return true;
                    }
                    _ => return true,
                };
                if next != hovered {
                    popup.hovered = next;
                    if let Some(r) = next {
                        popup.scroll_into_view(r);
                    }
                    self.shell_provider.request_redraw();
                }
                true
            }
            UiEvent::KeyUp(_) | UiEvent::Ime(_) | UiEvent::Paste(_) | UiEvent::AppleStandardKeybinding(_) => true,
            _ => false,
        }
    }
}