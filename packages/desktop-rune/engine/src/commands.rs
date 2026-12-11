//! Commands from TS (`{cmd, rid?, ...}`). `route` runs the global ones at once and queues the
//! rest on the window they concern (named by `window`, or the window holding `target`), where
//! `run` executes them with that window's `Tx`. A command with a `rid` always gets one reply.

use std::path::PathBuf;
use std::time::Instant;

use rune::{FileDialogOptions, PopupItem, PopupMenu, Tx};
use serde_json::{Value, json};

use crate::engine::{self, byte_of, reply};
use crate::windows::{self, Win};

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("")
}

fn f(v: &Value, k: &str) -> Option<f32> {
    v.get(k).and_then(|x| x.as_f64()).map(|x| x as f32)
}

fn rid_of(v: &Value) -> Option<u64> {
    v.get("rid").and_then(|r| r.as_u64())
}

/// The blob a `webview.*` command names (`blob`), taken out of the engine before the command runs.
#[cfg(feature = "webview")]
fn webview_blob(v: &Value) -> Option<std::sync::Arc<[u8]>> {
    let id = v.get("blob").and_then(Value::as_u64)? as u32;
    engine::read(|e| e.blobs.get(&id).cloned())
}

/// The node a command names: `target` (an element `id` prop, in the `window` it names) or `n` (a
/// node number).
pub fn target(v: &Value) -> Option<u32> {
    if let Some(n) = v.get("n").and_then(|n| n.as_u64()) {
        return Some(n as u32);
    }
    let key = v.get("target").and_then(|t| t.as_str())?;
    match v.get("window").and_then(|w| w.as_str()) {
        Some(w) => engine::read(|e| match e.tree.find_window(w) {
            Some(w) if e.tree.get(w).is_some_and(|n| n.props.isolated) => e.tree.find_key_in(key, w),
            Some(w) => e.tree.find_key_in(key, w).or_else(|| e.tree.find_key(key)),
            None => e.tree.find_key(key),
        }),
        None => engine::read(|e| e.tree.find_key(key)),
    }
}

fn window_named(v: &Value) -> Option<u32> {
    if let Some(w) = v.get("window").and_then(|w| w.as_str()) {
        return engine::read(|e| e.tree.find_window(w).filter(|n| e.windows.contains_key(n)));
    }
    if let Some(w) = v.get("window").and_then(|w| w.as_u64()) {
        return Some(w as u32);
    }
    let t = target(v)?;
    engine::read(|e| e.tree.window_of(t))
}

/// The window a command runs in: the one it names, else the one holding its target, else the
/// main window. A name no open window has runs nowhere.
fn window_for(v: &Value) -> Option<u32> {
    match v.get("window").filter(|w| !w.is_null()) {
        Some(_) => window_named(v),
        None => window_named(v).or_else(windows::first_window),
    }
}

pub fn route(v: Value) {
    let cmd = s(&v, "cmd").to_owned();
    let rid = rid_of(&v);
    match cmd.as_str() {
        "fonts" => reply(rid, fonts(&v)),
        #[cfg(feature = "webview")]
        "webview.respond" => reply(rid, crate::webview::command(&cmd, 0, &v, webview_blob(&v))),
        #[cfg(feature = "webview")]
        "webview.menuPicked" => reply(rid, crate::webview::menu_picked(&v)),
        #[cfg(feature = "webview")]
        "webview.dataDir" => {
            let prewarm = v.get("prewarm").and_then(Value::as_bool).unwrap_or(true);
            reply(rid, crate::webview::set_data_dir(s(&v, "dir"), prewarm).map(|()| Value::Null));
        }
        #[cfg(feature = "webview")]
        "webview.colorScheme" => {
            crate::webview_look::set_color_scheme(v.get("dark").and_then(|d| d.as_bool()).unwrap_or(false));
            reply(rid, Ok(Value::Null));
        }
        // Stella's Reduce motion setting: "system", "on" or "off" (motion.rs).
        "motion.reduce" => {
            if crate::motion::set(s(&v, "pref")) {
                engine::with(|e| {
                    for slot in e.windows.values_mut() {
                        slot.dirty = true;
                    }
                });
                windows::wake_all();
            }
            reply(rid, Ok(Value::Null));
        }
        "colorMotion" => {
            engine::with(|e| e.color_motion = f(&v, "dur").filter(|d| *d > 0.0));
            reply(rid, Ok(Value::Null));
        }
        "recStart" => {
            crate::metrics::METRICS.lock().unwrap_or_else(|e| e.into_inner()).rec_start(v.get("label").and_then(|l| l.as_str()).unwrap_or("run"), v.get("gpuLog").and_then(|l| l.as_bool()).unwrap_or(false));
            reply(rid, Ok(Value::Null));
        }
        "recStop" => {
            let out = crate::metrics::METRICS.lock().unwrap_or_else(|e| e.into_inner()).rec_stop(v.get("frames").and_then(|f| f.as_bool()).unwrap_or(false));
            engine::send(json!({ "t": "rec", "result": out }));
            reply(rid, Ok(out));
        }
        // The textures the engine holds now, largest first, and the bytes of its textures and
        // buffers (`wgpu::hal::work`).
        "gpuMemory" => {
            let textures: Vec<Value> = wgpu::hal::work::textures().into_iter().map(|(what, bytes)| json!([what, bytes])).collect();
            reply(rid, Ok(json!({
                "texture_mb": wgpu::hal::work::texture_bytes() as f64 / 1048576.0,
                "buffer_mb": wgpu::hal::work::buffer_bytes() as f64 / 1048576.0,
                "textures": textures,
            })));
        }
        "mark" => {
            crate::metrics::METRICS.lock().unwrap_or_else(|e| e.into_inner()).log(json!({ "mark": v.get("name"), "at": crate::metrics::epoch_ms() }));
        }
        "screen.displays" => reply(rid, Ok(displays())),
        "capture.sources" | "capture.start" | "capture.stop" => crate::capture::command(&cmd, rid, &v),
        "inputhook.start" | "inputhook.stop" => crate::inputhook::command(&cmd, rid, &v),
        "audio.play" | "audio.feed" | "audio.control" | "audio.devices" => crate::audio::command(&cmd, rid, &v),
        "mic.start" | "mic.stop" | "mic.prepare" => crate::mic::command(&cmd, rid, &v),
        c if c.starts_with("dictation.") => crate::dictation::command(c, rid, &v),
        "wake.start" | "wake.stop" => crate::wake::command(&cmd, rid, &v),
        "media.probe" => crate::media::probe(rid, &v),
        "media.analyze" => crate::analyze::command(rid, &v),
        "views.start" | "views.deliver" | "views.stop" | "views.pause" | "views.resume" => crate::views::command(&cmd, rid, &v),
        "location.get" => crate::location::command(rid, &v),
        c if c.starts_with("p2p.") => crate::p2p::command(c, rid, &v),
        "views.frame" => {
            crate::views::want_frame();
            reply(rid, Ok(Value::Null));
        }
        "appearance.get" => reply(rid, Ok(windows::appearance())),
        // How an update's relaunch left Stella when it wasn't in front ("minimized", "behind",
        // "hidden"; null otherwise): the launch frame keeps the main window hidden for "hidden".
        "launch.quiet" => reply(rid, Ok(windows::quiet_relaunch().map_or(Value::Null, |q| json!(q)))),
        // How long since Stella's windows last took a key, pointer, wheel or touch from the user
        // (milliseconds; null before any): the UI waits for a calm moment with it.
        "input.last" => reply(rid, Ok(rune::last_input().map_or(Value::Null, |at| json!(at.elapsed().as_millis() as u64)))),
        "selection.get" => {
            let w = window_for(&v);
            let text = w.and_then(windows::selected_text);
            let rect = w.and_then(windows::selection_rect);
            reply(rid, Ok(text.map_or(Value::Null, |t| match rect {
                Some(r) => json!({ "text": t, "rect": r }),
                None => json!({ "text": t }),
            })));
        }
        "selection.lookUp" => reply(rid, Ok(json!(window_for(&v).is_some_and(crate::look_up::show)))),
        "window.isFocused" => reply(rid, Ok(json!(window_for(&v).is_some_and(|w| engine::read(|e| e.windows.get(&w).is_some_and(|s| s.focused)))))),
        "menu.setApplicationMenu" => reply(rid, crate::services::app_menu(&v)),
        "screen.cursorPoint" => reply(rid, Err("screen.cursorPoint: Rune doesn't report the pointer outside its windows".into())),
        "notify" => reply(rid, crate::services::notify(&v)),
        "app.setAppUserModelId" => reply(rid, crate::services::set_app_user_model_id(&v)),
        "power.block" | "power.unblock" => crate::sleep_block::command(rid, &cmd, &v),
        "app.setBadge" => reply(rid, crate::services::badge(&v)),
        "tray.create" | "tray.setMenu" | "tray.setTooltip" | "tray.setIcon" | "tray.destroy" => reply(rid, crate::services::tray(&cmd, &v)),
        "shortcut.register" | "shortcut.unregister" | "shortcut.unregisterAll" => reply(rid, crate::services::shortcut(&cmd, &v)),
        // The host's exit code: main failing at startup quits with a nonzero one, which the
        // launcher must see as a failure rather than a person quitting.
        "quit" => quit(v.get("code").and_then(Value::as_i64).map_or(0, |c| c as i32)),
        "swapfx.begin" => engine::with(crate::swapfx::begin),
        "swapfx.cancel" => engine::with(crate::swapfx::cancel),
        "swapfx.warm" => engine::with(crate::swapfx::warm),
        "view.restore" => {
            let marked: Vec<u32> = engine::read(|e| e.windows.iter().filter(|(_, s)| s.swap_view.is_some()).map(|(w, _)| *w).collect());
            for w in marked {
                windows::queue(w, None, v.clone());
            }
            reply(rid, Ok(Value::Null));
        }
        _ => {
            let w = window_for(&v);
            let missing = match v.get("window").filter(|w| !w.is_null()) {
                Some(w) => format!("{cmd}: no open window {w}"),
                None => format!("{cmd}: no window to run it in"),
            };
            match w {
                Some(w) if windows::queue(w, rid, v) => {}
                _ => reply(rid, Err(missing)),
            }
        }
    }
}

/// The host's process ended (or closed the bridge) without asking to quit: a crash, or an exit
/// before its "quit" reached the engine. Nothing can draw or answer any more, so the engine ends
/// with the host's own exit status, which is how a launcher tells a Stella that failed to start
/// from a person quitting. Keeping the last frame on screen instead left a window that never
/// answered, and a launcher that saw exit 0 or waited out its ready timeout.
pub fn host_gone() {
    let Some(mut c) = engine::with(|e| e.child.take()) else { return };
    let until = std::time::Instant::now() + std::time::Duration::from_secs(3);
    let status = loop {
        match c.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if std::time::Instant::now() < until => std::thread::sleep(std::time::Duration::from_millis(10)),
            _ => break None,
        }
    };
    let code = match status {
        Some(status) => exit_code(status),
        None => {
            // Its end of the bridge is closed but it still runs: it can't be reached any more.
            eprintln!("stella-engine: the TS host closed the bridge but is still running; ending it");
            crate::end_host(c);
            1
        }
    };
    eprintln!("stella-engine: the TS host ended without quitting ({code}); exiting with its status");
    crate::p2p::close();
    #[cfg(unix)]
    crate::end_host_group();
    std::process::exit(code);
}

/// A process's exit status as a shell reports it: its code, or 128 + the signal that ended it.
fn exit_code(status: std::process::ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return 128 + sig;
        }
    }
    1
}

pub fn quit(code: i32) {
    crate::p2p::close();
    if let Some(mut c) = engine::with(|e| e.child.take()) {
        let _ = c.kill();
        let _ = c.wait();
    }
    std::process::exit(code);
}

fn fonts(v: &Value) -> Result<Value, String> {
    let mut families = Vec::new();
    let mut errors = Vec::new();
    let files: Vec<String> = v.get("files").and_then(|f| f.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect()).unwrap_or_default();
    let mut loaded = Vec::new();
    let mut count = 0;
    for path in files {
        let stamp = std::fs::metadata(&path).map(|m| (m.len(), m.modified().ok()));
        if stamp.as_ref().is_ok_and(|s| engine::read(|e| e.font_files.get(&path) == Some(s))) {
            count += 1;
            continue;
        }
        match std::fs::read(&path) {
            Ok(bytes) => {
                count += 1;
                loaded.push((path, stamp.ok(), std::sync::Arc::<[u8]>::from(bytes)));
            }
            Err(e) => errors.push(format!("{path}: {e}")),
        }
    }
    engine::with(|e| {
        for (path, stamp, bytes) in loaded {
            if let Some(stamp) = stamp {
                e.font_files.insert(path, stamp);
            }
            e.fonts.push(bytes);
        }
        let sans = v.get("sans").and_then(|x| x.as_str());
        let mono = v.get("mono").and_then(|x| x.as_str());
        if sans.is_some() || mono.is_some() {
            let cur = e.families.clone().unwrap_or(("Inter".into(), "ui-monospace".into()));
            e.families = Some((sans.map(str::to_owned).unwrap_or(cur.0), mono.map(str::to_owned).unwrap_or(cur.1)));
            e.families_gen += 1;
        }
        if let Some((s, m)) = &e.families {
            families.push(s.clone());
            families.push(m.clone());
        }
        for slot in e.windows.values_mut() {
            slot.dirty = true;
        }
    });
    windows::wake_all();
    if !errors.is_empty() && count == 0 {
        return Err(errors.join("; "));
    }
    Ok(json!({ "loaded": count, "errors": errors, "families": families }))
}

/// Electron display ids are numbers; this one is stable for a monitor name and position.
pub(crate) fn display_id(name: &str, at: (i32, i32)) -> u32 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    (name, at).hash(&mut h);
    h.finish() as u32
}

/// A display's rect in Electron's DIP space from Rune's `(position, size)`. Rune's sizes are
/// physical pixels everywhere, but its origins differ: Wayland gives the compositor's logical
/// layout (already DIP: a 1.5x monitor right of a 1920-wide one starts at x=1920), while Windows,
/// X11 and macOS give physical desktop pixels, which one monitor's scale turns into DIP. Dividing
/// a Wayland origin by its scale put that monitor at x=1280, inside the first one.
fn dip_rect(logical_origin: bool, k: f64, (x, y): (i32, i32), (w, h): (u32, u32)) -> Value {
    let pt = |v: f64| (v / k).round();
    let origin = |v: i32| if logical_origin { f64::from(v) } else { pt(f64::from(v)) };
    json!({ "x": origin(x), "y": origin(y), "width": pt(f64::from(w)), "height": pt(f64::from(h)) })
}

fn displays() -> Value {
    let list: Vec<Value> = rune::displays()
        .into_iter()
        .map(|d| {
            let (work_at, work_size) = d.work_area();
            let k = if d.scale > 0.0 { d.scale } else { 1.0 };
            let logical_origin = matches!(d.native_id(), Some(rune::NativeDisplayId::Wayland(_)));
            json!({
                "id": display_id(d.name.as_deref().unwrap_or(""), d.position),
                "label": d.name,
                "primary": d.primary,
                "scaleFactor": d.scale,
                "bounds": dip_rect(logical_origin, k, d.position, d.size),
                "workArea": dip_rect(logical_origin, k, work_at, work_size),
                "physical": { "x": d.position.0, "y": d.position.1, "width": d.size.0, "height": d.size.1 },
            })
        })
        .collect();
    json!(list)
}

/// Saves clipboard/pasted PNG bytes to a temp file and returns its path.
pub fn save_png(png: &[u8]) -> Option<String> {
    let dir = std::env::temp_dir().join("stella-rune-paste");
    std::fs::create_dir_all(&dir).ok()?;
    let name = format!("paste-{}-{}.png", std::process::id(), crate::metrics::epoch_ms() as u64);
    let path = dir.join(name);
    std::fs::write(&path, png).ok()?;
    Some(path.to_string_lossy().into_owned())
}

fn dialog_options(v: &Value) -> FileDialogOptions {
    let mut o = FileDialogOptions { title: s(v, "title").to_owned(), ..Default::default() };
    if let Some(p) = v.get("defaultPath").and_then(|x| x.as_str()) {
        let p = PathBuf::from(p);
        if p.is_dir() {
            o.directory = Some(p);
        } else {
            o.directory = p.parent().map(|d| d.to_path_buf());
            o.file_name = p.file_name().map(|n| n.to_string_lossy().into_owned());
        }
    }
    if let Some(filters) = v.get("filters").and_then(|x| x.as_array()) {
        for fl in filters {
            let name = s(fl, "name").to_owned();
            let exts: Vec<String> = fl.get("extensions").and_then(|e| e.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect()).unwrap_or_default();
            o.filters.push((name, exts));
        }
    }
    o
}

fn menu_of(items: &[Value]) -> PopupMenu {
    let mut m = PopupMenu::new();
    for it in items {
        if s(it, "type") == "separator" || it.get("separator").and_then(|x| x.as_bool()) == Some(true) {
            m = m.separator();
            continue;
        }
        let label = s(it, "label").to_owned();
        if let Some(sub) = it.get("submenu").and_then(|x| x.as_array()) {
            let enabled = it.get("enabled").and_then(|x| x.as_bool()).unwrap_or(true);
            m = m.submenu_enabled(label, menu_of(sub), enabled);
            continue;
        }
        let mut item = PopupItem::new(s(it, "id"), label);
        if let Some(e) = it.get("enabled").and_then(|x| x.as_bool()) {
            item = item.enabled(e);
        }
        if let Some(c) = it.get("checked").and_then(|x| x.as_bool()) {
            item = item.checked(c);
        }
        m = m.item(item);
    }
    m
}

/// [`menu_of`] the other way: a menu Rune built (a text field's) as the host's `MenuItem`s.
fn items_of(menu: &PopupMenu) -> Vec<Value> {
    menu.entries()
        .iter()
        .map(|entry| match entry {
            rune::PopupEntry::Item(it) => {
                let mut item = json!({ "id": it.id(), "label": it.title(), "enabled": it.is_enabled() });
                // Only a checked item says so: the host draws any item with `checked` as a checkbox row.
                if it.is_checked() {
                    item["checked"] = json!(true);
                }
                item
            }
            rune::PopupEntry::Separator => json!({ "type": "separator" }),
            rune::PopupEntry::Submenu { title, menu, enabled } => json!({ "label": title, "enabled": enabled, "submenu": items_of(menu) }),
            // `PopupEntry` is non-exhaustive: an entry kind added later draws as a divider.
            _ => json!({ "type": "separator" }),
        })
        .collect()
}

/// Linux has no native pop-up menus: a text field's own menu (spelling, Cut, Copy, Paste, Select
/// all) goes to the host, which draws it in the field's window as it draws `menu.popup`, and the
/// pick comes back as `menu.fieldPicked` (macOS and Windows open it natively; Rune never calls this there).
pub fn field_menu(st: &mut Win, req: rune::FieldMenuRequest, _tx: &mut Tx) {
    let at = req.point();
    let window = engine::read(|e| e.tree.get(st.node).and_then(|n| n.props.id.clone()));
    let token=FIELD_MENU_SEQ.with(|s| {
        let next = s.get() + 1;
        s.set(next);
        next
    });
    FIELD_MENUS.with(|m| m.borrow_mut().insert(st.node, token));
    engine::send(json!({ "t": "fieldMenu", "window": window, "n": st.node, "token": token, "x": at.x, "y": at.y, "items": items_of(req.menu()) }));
}

thread_local! {
    static FIELD_MENU_SEQ: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    /// The field menu each window has open, by window node: an answer naming another (one the host
    /// dropped when a newer menu opened, arriving after it) must not resolve the newer one.
    static FIELD_MENUS: std::cell::RefCell<std::collections::HashMap<u32, u64>> = std::cell::RefCell::new(std::collections::HashMap::new());
}

/// Resolves the window's open field menu if `token` is still the one it has.
fn field_menu_picked(st: &Win, tx: &mut Tx, token: Option<u64>, id: Option<&str>) {
    let current = FIELD_MENUS.with(|m| {
        let mut m = m.borrow_mut();
        let open = m.get(&st.node).copied();
        if open.is_some() && open == token {
            m.remove(&st.node);
        }
        open
    });
    if current.is_some() && current == token {
        tx.resolve_field_menu(id);
    }
}

fn window_node(s: &Win) -> u32 {
    s.node
}

fn handle(s: &Win) -> Option<rune::WindowHandle> {
    engine::read(|e| e.windows.get(&s.node).and_then(|w| w.handle.clone()))
}

fn key_of(n: u32) -> Option<String> {
    engine::read(|e| e.tree.get(n).map(|node| crate::view::rune_key(n, &node.props)))
}

/// Runs a window command with that window's `Tx`.
pub fn run(st: &mut Win, tx: &mut Tx, rid: Option<u64>, v: Value) {
    let cmd = s(&v, "cmd").to_owned();
    // In the order asked: a later show, restore, focus, hide or close supersedes a parked minimize.
    if crate::windows::supersedes_minimize(&cmd) {
        crate::windows::cancel_minimize(window_node(st));
    }
    let tkey = target(&v).and_then(key_of);
    let r: Result<Value, String> = (|| {
        match cmd.as_str() {
            "lookUpAt" => {
                crate::look_up::show_word_at(st, tx, [f(&v, "x").unwrap_or(f32::NAN), f(&v, "y").unwrap_or(f32::NAN)]);
            }
            "bg" => {
                st.bg = Some(v.get("color").and_then(|c| c.as_str()).and_then(crate::props::parse_color).ok_or("bg: needs a color")?);
            }
            "scrollTo" => {
                let key = tkey.clone().ok_or("scrollTo: no target")?;
                let x = f(&v, "x").unwrap_or(0.0);
                if v.get("y").and_then(|y| y.as_str()) == Some("end") {
                    if v.get("animate").and_then(|a| a.as_bool()) == Some(false) {
                        tx.scroll_to_bottom_instant(key);
                    } else {
                        tx.scroll_to_bottom(key);
                    }
                } else {
                    let y = f(&v, "y").unwrap_or(0.0);
                    match (f(&v, "spring"), v.get("animate").and_then(|a| a.as_bool())) {
                        (Some(d), _) if d > 0.0 => tx.scroll_to_with(key, x, y, rune::Spring::new(d, 0.0)),
                        (_, Some(false)) => tx.scroll_to_instant(key, x, y),
                        _ => tx.scroll_to(key, x, y),
                    }
                }
            }
            "scrollIntoView" => tx.scroll_into_view(tkey.clone().ok_or("scrollIntoView: no target")?),
            "scrollPage" => tx.scroll_page(tkey.clone().ok_or("no target")?, f(&v, "pages").unwrap_or(1.0) as i32),
            "stopScroll" => tx.stop_scroll(tkey.clone().ok_or("no target")?),
            "scrollKeyTo" => tx.scroll_key_to(v.get("key").and_then(|k| k.as_str()).ok_or("scrollKeyTo: needs a key")?, f(&v, "at").unwrap_or(0.0)),
            "keepOnScreen" => tx.keep_on_screen(v.get("key").and_then(|k| k.as_str()).ok_or("keepOnScreen: needs a key")?),
            "focus" => match tkey.clone() {
                Some(key) => {
                    crate::webview::keys_to_window(window_node(st));
                    tx.focus(key, v.get("ring").and_then(|r| r.as_bool()).unwrap_or(false));
                }
                None => return Ok(json!(false)),
            },
            "view.restore" => crate::swap_view::arm(st, tx),
            "blur" => tx.blur(),
            "selectText" => {
                let key = tkey.clone().ok_or("no target")?;
                match (v.get("start").and_then(|x| x.as_u64()), v.get("end").and_then(|x| x.as_u64())) {
                    (Some(a), Some(b)) => tx.select_text(key, a as usize..b as usize),
                    _ => tx.select_all_text(key),
                }
            }
            "input.set" | "input.select" | "input.get" => {
                let Some(n) = target(&v) else {
                    return if cmd == "input.get" { Err("no target".into()) } else { Ok(Value::Null) };
                };
                let state = st.inputs.get_mut(&n).ok_or("no such input")?;
                if cmd == "input.set" {
                    let value = s(&v, "value").to_owned();
                    let sel = match (v.get("start").and_then(|x| x.as_u64()), v.get("end").and_then(|x| x.as_u64())) {
                        (Some(a), Some(b)) => Some((a as usize, b as usize)),
                        _ => None,
                    };
                    state.set(&value, sel);
                } else if cmd == "input.select" {
                    let text = state.edit.text.clone();
                    let a = byte_of(&text, v.get("start").and_then(|x| x.as_u64()).unwrap_or(0) as usize);
                    let b = byte_of(&text, v.get("end").and_then(|x| x.as_u64()).map(|x| x as usize).unwrap_or(usize::MAX));
                    state.edit.set_selection(a, b);
                }
                let (a, b) = crate::view::selection16(&state.edit);
                return Ok(json!({ "value": state.edit.text, "start": a, "end": b }));
            }
            "window.minimize" => {
                // Its show still on the way: minimized once it is on screen (windows.rs `park_minimize`).
                let node = window_node(st);
                if crate::windows::show_pending(node, tx) {
                    crate::windows::park_minimize(node);
                } else {
                    crate::windows::cancel_minimize(node);
                    tx.minimize();
                }
            }
            "window.maximize" | "window.unmaximize" | "window.toggleMaximize" => {
                let maxed = handle(st).and_then(|h| h.placement()).map(|p| p.maximized).unwrap_or(false);
                let want = match cmd.as_str() {
                    "window.maximize" => true,
                    "window.unmaximize" => false,
                    _ => !maxed,
                };
                if want != maxed {
                    tx.toggle_maximized();
                }
            }
            "window.setFullScreen" => tx.set_full_screen(v.get("on").and_then(|x| x.as_bool()).unwrap_or(true)),
            "window.center" => tx.center_window(),
            "window.focus" => handle(st).ok_or("window not open")?.focus(),
            "window.activate" => handle(st).ok_or("window not open")?.activate(s(&v, "token").to_owned()),
            "window.show" => handle(st).ok_or("window not open")?.show(),
            "window.restore" => {
                let h = handle(st).ok_or("window not open")?;
                h.show();
                h.focus();
            }
            "window.hide" => handle(st).ok_or("window not open")?.hide(),
            "window.close" => {
                let node = window_node(st);
                let is_main = engine::read(|e| e.windows.get(&node).map(|w| w.is_main).unwrap_or(false));
                let h = handle(st).ok_or("window not open")?;
                if is_main { h.hide() } else { h.close() }
            }
            "window.setTitle" => tx.set_title(s(&v, "title").to_owned()),
            "window.setAlwaysOnTop" => handle(st).ok_or("window not open")?.set_always_on_top(v.get("on").and_then(|x| x.as_bool()).unwrap_or(true)),
            "window.setBounds" => {
                let h = handle(st).ok_or("window not open")?;
                let at = h.placement();
                let k = at.as_ref().map(|p| p.scale).filter(|k| *k > 0.0).unwrap_or(1.0);
                let pt = |v: i32| (v as f64 / k) as f32;
                let node = window_node(st);
                let unseen = engine::read(|e| e.tree.get(node).is_some_and(|n| crate::windows::unseen(&n.props)));
                let (x, y) = if unseen { (None, None) } else { (f(&v, "x"), f(&v, "y")) };
                let origin = match (x, y) {
                    (Some(x), Some(y)) => Some((x, y)),
                    (x, y) => at.as_ref().map(|p| (x.unwrap_or(pt(p.position.0)), y.unwrap_or(pt(p.position.1)))),
                };
                let size = match (f(&v, "width"), f(&v, "height")) {
                    (Some(w), Some(h)) => Some((w, h)),
                    (w, h) => at.as_ref().map(|p| (w.unwrap_or(pt(p.content_size.0 as i32)), h.unwrap_or(pt(p.content_size.1 as i32)))),
                };
                match (origin, size) {
                    (Some(origin), Some(size)) => h.set_bounds(origin, size),
                    (None, Some(size)) => tx.resize_window_instant(size),
                    (Some((x, y)), None) => h.set_position(((x as f64 * k).round() as i32, (y as f64 * k).round() as i32)),
                    (None, None) => {}
                }
            }
            "window.getBounds" | "window.state" => {
                let h = handle(st).ok_or("window not open")?;
                let p = h.placement().ok_or("window not placed yet")?;
                let k = if p.scale > 0.0 { p.scale } else { 1.0 };
                let pt = |v: f64| (v / k).round();
                return Ok(json!({
                    "x": pt(p.position.0 as f64), "y": pt(p.position.1 as f64),
                    "width": pt(p.content_size.0 as f64), "height": pt(p.content_size.1 as f64),
                    "scaleFactor": p.scale, "maximized": p.maximized, "minimized": p.minimized, "fullScreen": p.full_screen,
                    "visible": h.is_ready(),
                }));
            }
            "clipboard.writeText" => tx.copy(s(&v, "text").to_owned()),
            "clipboard.writeHTML" => tx.copy_rich(rune::ClipboardContent::new(s(&v, "text").to_owned()).with_html(s(&v, "html").to_owned())),
            "clipboard.writeImage" => {
                let png = match v.get("blob").and_then(|b| b.as_u64()) {
                    Some(id) => engine::read(|e| e.blobs.get(&(id as u32)).cloned()).ok_or("no such blob")?,
                    None => std::fs::read(s(&v, "path")).map_err(|e| e.to_string())?.into(),
                };
                let img = rune::ClipboardImage::from_png(png).ok_or("not a PNG")?;
                tx.copy_rich(rune::ClipboardContent::new(String::new()).with_image(img));
            }
            "clipboard.read" => {
                tx.read_clipboard(move |_s: &mut Win, c: &rune::ClipboardContent, _tx: &mut Tx| {
                    let files: Vec<String> = c.files().iter().map(|p| p.to_string_lossy().into_owned()).collect();
                    let image = c.image().and_then(|i| save_png(i.png()));
                    let mut formats = Vec::new();
                    if !c.text().is_empty() {
                        formats.push("text/plain");
                    }
                    if c.html().is_some() {
                        formats.push("text/html");
                    }
                    if !files.is_empty() {
                        formats.push("text/uri-list");
                    }
                    if image.is_some() {
                        formats.push("image/png");
                    }
                    reply(rid, Ok(json!({ "text": c.text(), "html": c.html(), "files": files, "image": image, "formats": formats })));
                });
                return Err(String::from("\u{0}pending"));
            }
            "dialog.openFile" | "dialog.openFiles" | "dialog.openFolder" | "dialog.saveFile" => {
                let o = dialog_options(&v);
                let one = move |_s: &mut Win, r: rune::FileDialogResult, _tx: &mut Tx| {
                    reply(rid, r.map(|p| json!(p.map(|p| vec![p.to_string_lossy().into_owned()]))).map_err(|e| e.to_string()))
                };
                let multi = v.get("multi").and_then(|m| m.as_bool()).unwrap_or(false);
                match cmd.as_str() {
                    "dialog.saveFile" => tx.save_file(o, move |_s: &mut Win, r: rune::FileDialogResult, _tx: &mut Tx| {
                        reply(rid, r.map(|p| json!(p.map(|p| p.to_string_lossy().into_owned()))).map_err(|e| e.to_string()))
                    }),
                    "dialog.openFolder" => tx.open_folder(o, one),
                    _ if v.get("directory").and_then(|d| d.as_bool()) == Some(true) => tx.open_folder(o, one),
                    _ if multi || cmd == "dialog.openFiles" => tx.open_files(o, move |_s: &mut Win, r: rune::FileDialogFilesResult, _tx: &mut Tx| {
                        reply(rid, r.map(|p| json!(p.map(|ps| ps.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>()))).map_err(|e| e.to_string()))
                    }),
                    _ => tx.open_file(o, one),
                }
                return Err(String::from("\u{0}pending"));
            }
            // The pick from a text field's menu the host drew (`field_menu`); null dismisses it.
            "menu.fieldPicked" => field_menu_picked(st, tx, v.get("token").and_then(Value::as_u64), v.get("id").and_then(Value::as_str)),
            "menu.popup" => {
                let items = v.get("items").and_then(|i| i.as_array()).cloned().unwrap_or_default();
                let menu = menu_of(&items);
                let anchor: rune::PopupAnchor = match (tkey.clone(), f(&v, "x"), f(&v, "y")) {
                    (_, Some(x), Some(y)) => (x, y).into(),
                    (Some(k), _, _) => k.into(),
                    _ => (0.0, 0.0).into(),
                };
                tx.popup_menu(menu, anchor, move |_s: &mut Win, picked: Option<&str>, _tx: &mut Tx| {
                    if let Some(id) = picked {
                        engine::send(json!({ "t": "menu", "id": id }));
                    }
                    reply(rid, Ok(json!(picked)));
                });
                return Err(String::from("\u{0}pending"));
            }
            "shell.openExternal" => tx.open_url(s(&v, "url")).map_err(|e| format!("{e:?}"))?,
            "shell.openPath" => tx.open_path(s(&v, "path")).map_err(|e| format!("{e:?}"))?,
            "shell.showItemInFolder" => tx.reveal_path(s(&v, "path")).map_err(|e| format!("{e:?}"))?,
            "media.play" | "media.pause" | "media.seek" | "media.state" => {
                let n = target(&v).ok_or("no target")?;
                let p = crate::media::player(n).ok_or("no player")?;
                match cmd.as_str() {
                    "media.play" => p.play(),
                    "media.pause" => p.pause(),
                    "media.seek" => p.seek(v.get("time").and_then(|t| t.as_f64()).unwrap_or(0.0)),
                    _ => {}
                }
                let error = match p.state() {
                    rune::PlayerState::Failed(e) => Some(e),
                    _ => None,
                };
                return Ok(json!({ "time": p.time(), "duration": p.duration(), "playing": p.is_playing(), "buffered": p.buffered(), "error": error }));
            }
            c if c.starts_with("webview.") => {
                #[cfg(feature = "webview")]
                {
                    let n = target(&v).ok_or("no target")?;
                    return crate::webview::command(c, n, &v, webview_blob(&v));
                }
                #[cfg(not(feature = "webview"))]
                return Err("built without webviews".into());
            }
            c if c.starts_with("control.") => return crate::control::command(st, tx, rid, c, &v),
            "resize" => tx.resize_window((f(&v, "w").unwrap_or(1280.0), f(&v, "h").unwrap_or(820.0))),
            "resizeAnim" => crate::control::resize_anim(&v),
            "scrollRun" => crate::control::scroll_run(tkey.clone().unwrap_or_default(), f(&v, "speed").unwrap_or(4000.0), f(&v, "dur").unwrap_or(5.0), Instant::now()),
            other => return Err(format!("unknown command {other}")),
        }
        Ok(Value::Null)
    })();
    match r {
        Err(e) if e.starts_with('\u{0}') => {}
        r => reply(rid, r),
    }
}
