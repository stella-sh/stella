//! WebKitGTK's context menu on Linux. GTK can't place a pop-up beside a view that is a Wayland
//! subsurface of the engine's window, so the host draws the menu (`webview::open_menu`).
//!
//! It keeps what a page offers in Electron's: editing, copying a link or image, spelling and,
//! with devtools, Inspect Element. Navigation (Back, Forward, Stop, Reload, opening a link here or
//! in a new window), downloads and WebKit's own extras (Copy Link with Highlight) are not the
//! page's.

use std::ffi::{CStr, c_char, c_void};

use gtk::prelude::{Cast, GtkMenuExt, WidgetExt};
use webkit2gtk::{ContextMenuAction, ContextMenuExt, ContextMenuItemExt, WebViewExt};
use wry::{WebView, WebViewExtUnix};

unsafe extern "C" {
    fn webkit_context_menu_item_get_action(item: *mut c_void) -> *mut c_void;
    fn gtk_action_get_label(action: *mut c_void) -> *const c_char;
    fn gtk_action_get_sensitive(action: *mut c_void) -> i32;
    fn webkit_context_menu_item_get_gaction(item: *mut c_void) -> *mut c_void;
    fn g_action_activate(action: *mut c_void, parameter: *mut c_void);
    fn g_action_get_parameter_type(action: *mut c_void) -> *const c_void;
}

/// WebKitGTK's `webkit_context_menu_item_get_gaction_target` (new in 2.52), looked up at run time:
/// Ubuntu 22.04 and Debian 12 ship 2.50, and a link-time reference would stop the engine starting
/// there at all. Without it an item's action has no target, which is what WebKit's own items use.
fn gaction_target(item: *mut c_void) -> *mut c_void {
    type Get = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
    static GET: std::sync::OnceLock<Option<Get>> = std::sync::OnceLock::new();
    let get = GET.get_or_init(|| {
        // SAFETY: a lookup in the symbols already loaded (the engine links WebKitGTK).
        let f = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"webkit_context_menu_item_get_gaction_target".as_ptr()) };
        // SAFETY: `GVariant *webkit_context_menu_item_get_gaction_target(WebKitContextMenuItem *)`.
        (!f.is_null()).then(|| unsafe { std::mem::transmute::<*mut c_void, Get>(f) })
    });
    // SAFETY: a live WebKitContextMenuItem.
    get.map_or(std::ptr::null_mut(), |get| unsafe { get(item) })
}

/// An item of the page's menu: its label, whether it's enabled, and what picking it does (`None`
/// for a separator).
pub type Item = (String, bool, Option<Box<dyn Fn()>>);

/// The page's context menu, trimmed to what acts on the page, goes to `show` with where it opens
/// (the view's GTK units) instead of opening as GTK's own; nothing opens when that leaves nothing.
pub fn native_context_menu(view: &WebView, show: impl Fn(Vec<Item>, (f64, f64), Box<dyn FnOnce()>) + 'static) {
    view.webview().connect_context_menu(move |web, menu, event, _| {
        // What the page doesn't offer leaves WebKit's menu, which WebKit then builds as usual:
        // that is what ties each item's action to the page. Its GTK menu is never seen.
        let mut items: Vec<Item> = Vec::new();
        for item in menu.items() {
            if item.is_separator() {
                // No separator first, last, or after another.
                if items.last().is_some_and(|i| i.2.is_some()) {
                    items.push((String::new(), false, None));
                } else {
                    menu.remove(&item);
                }
                continue;
            }
            if !page_action(item.stock_action()) {
                menu.remove(&item);
                continue;
            }
            let ptr: *mut c_void = gtk::glib::object::ObjectType::as_ptr(&item).cast();
            // SAFETY: WebKit's item holds its actions as long as the item lives.
            let (action, gaction, target) = unsafe { (webkit_context_menu_item_get_action(ptr), webkit_context_menu_item_get_gaction(ptr), gaction_target(ptr)) };
            // An action that takes a parameter can't be picked without its target (older WebKit).
            if action.is_null() || gaction.is_null() || (target.is_null() && !unsafe { g_action_get_parameter_type(gaction) }.is_null()) {
                menu.remove(&item);
                continue;
            }
            // SAFETY: as above; GTK returns the action's own label string or null.
            let (label, enabled) = unsafe {
                let l = gtk_action_get_label(action);
                let label = if l.is_null() { String::new() } else { CStr::from_ptr(l).to_string_lossy().replace('_', "") };
                (label, gtk_action_get_sensitive(action) != 0)
            };
            // SAFETY: references the closure owns and gives back when dropped.
            let held = unsafe { Held(gtk::glib::gobject_ffi::g_object_ref(gaction.cast()) as usize, if target.is_null() { 0 } else { gtk::glib::ffi::g_variant_ref(target.cast()) as usize }) };
            items.push((label, enabled, Some(Box::new(move || {
                // SAFETY: the action and target the closure holds references to.
                unsafe { g_action_activate(held.0 as *mut c_void, held.1 as *mut c_void) };
            }))));
        }
        while items.last().is_some_and(|i| i.2.is_none()) {
            items.pop();
            if let Some(last) = menu.items().last() {
                menu.remove(last);
            }
        }
        let Some(gtk_menu) = gtk::Menu::for_attach_widget(web).last().and_then(|w| w.clone().downcast::<gtk::Menu>().ok()) else { return true };
        if items.is_empty() {
            return true;
        }
        if let Some(top) = gtk_menu.toplevel().and_then(|t| t.downcast::<gtk::Window>().ok()) {
            crate::webhost::host::never_shown(&top);
        }
        // Closing WebKit's (unseen) menu once the pick has run ends its context menu.
        show(items, event.coords().unwrap_or((0.0, 0.0)), Box::new(move || gtk_menu.popdown()));
        false
    });
}

/// A GAction reference and its target's, given back when the menu that holds them goes.
struct Held(usize, usize);

impl Drop for Held {
    fn drop(&mut self) {
        // SAFETY: the references `native_context_menu` took.
        unsafe {
            gtk::glib::gobject_ffi::g_object_unref((self.0 as *mut c_void).cast());
            if self.1 != 0 {
                gtk::glib::ffi::g_variant_unref((self.1 as *mut c_void).cast());
            }
        }
    }
}

fn page_action(action: ContextMenuAction) -> bool {
    use ContextMenuAction as A;
    matches!(
        action,
        A::Copy
            | A::Cut
            | A::Paste
            | A::PasteAsPlainText
            | A::SelectAll
            | A::CopyLinkToClipboard
            | A::CopyImageToClipboard
            | A::CopyImageUrlToClipboard
            | A::CopyVideoLinkToClipboard
            | A::CopyAudioLinkToClipboard
            | A::SpellingGuess
            | A::NoGuessesFound
            | A::IgnoreSpelling
            | A::LearnSpelling
            | A::IgnoreGrammar
            | A::InspectElement
    )
}
