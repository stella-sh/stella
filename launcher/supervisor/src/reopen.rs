//! Stella opened again while this launcher runs (the app icon, a stella:// link): the second launcher can't
//! take the lock, so it asks this one (Linux: a socket in the runtime dir; Windows: WM_COPYDATA to the hidden
//! window; macOS: the reopen and open-URL Apple Events), and the platform's listener hands the ask here. A
//! running, ready Stella is asked to come forward ({"op":"focus"}, with the second launch's activation token and
//! a link); otherwise the launcher's own window shows. Opening Stella on purpose ends a quiet relaunch.
use crate::log;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

/// Links waiting for Stella, at most this many.
pub const LINK_LIMIT: usize = 16;

static FOCUS: Mutex<Option<String>> = Mutex::new(None);
static LINKS: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());
static RUNNING: AtomicBool = AtomicBool::new(false);

/// stella:// links only, as every launcher took them.
pub fn is_stella_link(s: &str) -> bool {
    s.len() <= 4096 && s.starts_with("stella://") && !s.bytes().any(|b| b <= 0x20 || b == 0x7f)
}

/// Activation tokens are passed on as JSON strings: printable, no quotes or backslashes.
pub fn valid_token(t: &str) -> bool {
    !t.is_empty() && t.len() < 256 && t.bytes().all(|b| b > 0x20 && b < 0x7f && b != b'"' && b != b'\\')
}

/// A Stella runs under the supervisor (from spawn until it exits).
pub fn set_running(running: bool) {
    RUNNING.store(running, Ordering::SeqCst);
}

/// Another launch asked: bring Stella forward (`focus`) or just show the launcher's window; with links.
pub fn ask(focus: bool, token: Option<String>, links: Vec<String>) {
    let links: Vec<String> = links.into_iter().filter(|l| is_stella_link(l)).collect();
    if !links.is_empty() {
        log!("ui: Stella was opened again with {} stella:// link{}", links.len(), if links.len() == 1 { "" } else { "s" });
        let mut q = LINKS.lock().unwrap_or_else(|e| e.into_inner());
        for l in links {
            if q.len() < LINK_LIMIT {
                q.push_back(l);
            }
        }
    }
    crate::quiet::set(None);
    let token = token.filter(|t| valid_token(t));
    if focus && RUNNING.load(Ordering::SeqCst) {
        log!("ui: Stella was opened again; bringing it forward{}", if token.is_some() { " (with its activation token)" } else { "" });
        *FOCUS.lock().unwrap_or_else(|e| e.into_inner()) = Some(token.unwrap_or_default());
    } else {
        log!("ui: another launcher asked for the window");
        crate::platform::window::show(true);
    }
}

/// The supervisor's turn: a focus asked for (its token, maybe empty), and the next link when links are due.
pub fn take(links_due: bool) -> Option<(String, Option<String>)> {
    let focus = FOCUS.lock().unwrap_or_else(|e| e.into_inner()).take();
    let link = if links_due { LINKS.lock().unwrap_or_else(|e| e.into_inner()).pop_front() } else { None };
    if focus.is_none() && link.is_none() {
        return None;
    }
    Some((focus.unwrap_or_default(), link))
}

/// A link that couldn't be sent waits for the next try.
pub fn requeue(link: String) {
    LINKS.lock().unwrap_or_else(|e| e.into_inner()).push_front(link);
}

/// The JSON line asking Stella to come forward.
pub fn focus_message(token: &str, link: Option<&str>) -> String {
    let mut m = serde_json::json!({ "op": "focus" });
    if !token.is_empty() {
        m["token"] = token.into();
    }
    if let Some(l) = link {
        m["url"] = l.into();
    }
    format!("{m}\n")
}