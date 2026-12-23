//! Stella opened again while this launcher runs (the app icon, a stella:// link): the second launcher can't
//! take the lock, so it asks this one (Linux: a socket in the runtime dir; Windows: WM_COPYDATA to the hidden
//! window; macOS: the reopen and open-URL Apple Events), and the platform's listener hands the ask here. A
//! running, ready Stella is asked to come forward ({"op":"focus"}, with the second launch's activation token and
//! a link); otherwise the launcher's own window shows. Opening Stella on purpose ends a quiet relaunch.
//! One that is quitting can't come forward: it is started again once it has quit (open_again). An ask that comes
//! after that was settled is refused, and the second launcher starts Stella itself when this one is gone.
use crate::log;
use std::collections::VecDeque;
use std::sync::Mutex;

/// Links waiting for Stella, at most this many.
pub const LINK_LIMIT: usize = 16;
/// Stella takes up to about this long from its own quit to telling the launcher; what it was asked meanwhile is lost
/// with it. On a Mac a click in the Dock right before Cmd+Q is no wish to open it again.
const LATE_SECONDS: f64 = if cfg!(target_os = "macos") { 0.0 } else { 1.0 };

/// How long a refused launch waits for the launcher that is going: Stella gets 30 s to quit and 10 s for its teardown.
pub const GONE_SECONDS: f64 = 60.0;

struct State {
    focus: Option<String>,
    links: VecDeque<String>,
    /// A Stella runs under the supervisor (from spawn until it exits).
    running: bool,
    /// It is on its way out, for good.
    quitting: bool,
    /// Asked for while quitting, with its activation token (maybe empty).
    again: Option<String>,
    /// What Stella was sent in the last LATE_SECONDS: when, the token, the link.
    sent: VecDeque<(f64, String, Option<String>)>,
    closed: bool,
}
static STATE: Mutex<State> = Mutex::new(State { focus: None, links: VecDeque::new(), running: false, quitting: false, again: None, sent: VecDeque::new(), closed: false });

fn state() -> std::sync::MutexGuard<'static, State> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// stella:// links only, as every launcher took them.
pub fn is_stella_link(s: &str) -> bool {
    s.len() <= 4096 && s.starts_with("stella://") && !s.bytes().any(|b| b <= 0x20 || b == 0x7f)
}

/// Activation tokens are passed on as JSON strings: printable, no quotes or backslashes.
pub fn valid_token(t: &str) -> bool {
    !t.is_empty() && t.len() < 256 && t.bytes().all(|b| b > 0x20 && b < 0x7f && b != b'"' && b != b'\\')
}

pub fn set_running(running: bool) {
    let mut s = state();
    s.running = running;
    if running {
        s.quitting = false;
        s.sent.clear();
        // Asked for while the one before ended: this is the Stella that comes forward.
        if let Some(token) = s.again.take() {
            s.focus = Some(token);
        }
    }
}

/// Stella ended, but not for good: the next start or the launcher's window answers what was asked for.
pub fn not_quitting() {
    let mut s = state();
    s.quitting = false;
    s.again = None;
}

/// Stella is quitting and won't be started again by itself. `itself`: it says so only now, so what it was asked just
/// before came too late.
pub fn quitting(itself: bool) {
    let mut s = state();
    if s.quitting {
        return;
    }
    s.quitting = true;
    if let Some(token) = s.focus.take() {
        s.again = Some(token);
    }
    let since = crate::util::monotonic() - LATE_SECONDS;
    while let Some((at, token, link)) = s.sent.pop_back() {
        if itself && LATE_SECONDS > 0.0 && at >= since {
            s.again.get_or_insert(token);
            if let Some(l) = link {
                s.links.push_front(l);
            }
        }
    }
    if s.again.is_some() {
        log!("ui: Stella was opened again just before it quit; it starts again after that");
    }
}

/// This launcher is on its way out: what is asked for from now on starts Stella again, and what a Stella that quit left
/// behind (quitting). Anything older was answered by the window the person just closed.
pub fn leaving() {
    let mut s = state();
    if !s.quitting {
        s.focus = None;
        s.quitting = true;
    }
}

/// Stella is gone and this launcher is about to exit: whether it was opened again meanwhile (the activation token,
/// maybe empty; links stay in line for it). From a None on, asks are refused.
pub fn open_again() -> Option<String> {
    let mut s = state();
    match s.again.take() {
        Some(token) => {
            s.quitting = false;
            Some(token)
        }
        None => {
            s.closed = true;
            None
        }
    }
}

/// Links for Stella, sent over its channel when they're due.
pub fn queue(links: Vec<String>) {
    add(&mut state(), links);
}

fn add(s: &mut State, links: Vec<String>) {
    for l in links {
        if s.links.len() < LINK_LIMIT {
            s.links.push_back(l);
        }
    }
}

/// Another launch asked: bring Stella forward (`focus`) or just show the launcher's window; with links. false: this
/// launcher is exiting and can't.
pub fn ask(focus: bool, token: Option<String>, links: Vec<String>) -> bool {
    let links: Vec<String> = links.into_iter().filter(|l| is_stella_link(l)).collect();
    let mut s = state();
    // Told to quit by a signal, this launcher can't start anything again.
    if s.closed || crate::platform::quit_requested() {
        return false;
    }
    let focus = focus || s.quitting && !links.is_empty();
    if !links.is_empty() {
        log!("ui: Stella was opened again with {} stella:// link{}", links.len(), if links.len() == 1 { "" } else { "s" });
        add(&mut s, links);
    }
    crate::quiet::set(None);
    let token = token.filter(|t| valid_token(t));
    if focus && s.quitting {
        log!("ui: Stella was opened again while it quits; it starts again after that");
        s.again = Some(token.unwrap_or_default());
    } else if focus && s.running {
        log!("ui: Stella was opened again; bringing it forward{}", if token.is_some() { " (with its activation token)" } else { "" });
        s.focus = Some(token.unwrap_or_default());
    } else {
        drop(s);
        log!("ui: another launcher asked for the window");
        crate::platform::window::show(true);
    }
    true
}

/// The supervisor's turn: a focus asked for (its token, maybe empty), and the next link when links are due.
pub fn take(links_due: bool) -> Option<(String, Option<String>)> {
    let mut s = state();
    if s.quitting {
        return None;
    }
    let focus = s.focus.take();
    let link = if links_due { s.links.pop_front() } else { None };
    if focus.is_none() && link.is_none() {
        return None;
    }
    let token = focus.unwrap_or_default();
    let now = crate::util::monotonic();
    s.sent.retain(|(at, ..)| *at >= now - LATE_SECONDS);
    s.sent.push_back((now, token.clone(), link.clone()));
    Some((token, link))
}

/// Every link still waiting, for the launcher that takes over.
pub fn drain() -> Vec<String> {
    state().links.drain(..).collect()
}

/// The link next in line, left there.
pub fn first() -> Option<String> {
    state().links.front().cloned()
}

/// This link got there another way.
pub fn delivered(link: &str) {
    let mut s = state();
    if s.links.front().is_some_and(|l| l == link) {
        s.links.pop_front();
    }
}

/// A link that couldn't be sent waits for the next try.
pub fn requeue(link: String) {
    let mut s = state();
    s.sent.pop_back();
    s.links.push_front(link);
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