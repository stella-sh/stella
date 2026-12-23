//! The 380x460 launcher window: launcher/common/launcher_ui.c lays it out and draws it through the thin
//! native window for the OS (GTK on Linux, AppKit on macOS, Win32 on Windows), which only paints, forwards
//! input and runs the UI loop. Every LUI_ACT_* the window can ask for is answered here.
use crate::ffi::*;
use crate::log;
use std::ffi::CString;
use std::os::raw::{c_char, c_double, c_int};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

extern "C" {
    fn lui_new(platform: c_int) -> *mut Lui;
    fn lui_set_state(ui: *mut Lui, state: *const LuiState, now: c_double);
    fn lui_next_action(ui: *mut Lui, action: *mut LuiAction) -> c_int;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Start,
    Return,
    Reinstall,
    Repair,
    Accept,
    Quit,
}

pub const RETRYING: &str = "Connection lost. Trying again…";

pub struct Ui {
    pub lui: *mut Lui,
    pub shown: bool,
    pub available: bool,
}
unsafe impl Send for Ui {}

static SHUTDOWN: AtomicBool = AtomicBool::new(false);

fn now() -> f64 {
    crate::util::monotonic()
}

/// Which buttons a failure shows (LuiState.offer_recovery).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Offer {
    /// Try again alone: there is nothing to go back to.
    TryAgain = 0,
    /// Undo last change (or Reinstall): this version doesn't work.
    Undo = 1,
    /// Try again, with Undo last change below it: a start that ran out of time may well work the next time.
    TryAgainFirst = 2,
    /// Both side by side: trying again hasn't helped so far.
    Either = 3,
    /// Close, and Use Stella's cloud beside it (server.rs).
    OwnServer = 4,
}

pub const OWN_SERVER_TITLE: &str = "Stella didn\u{2019}t start";

impl Ui {
    pub fn new() -> Ui {
        let platform = if cfg!(windows) { LUI_WINDOWS } else if cfg!(target_os = "macos") { LUI_MACOS } else { LUI_LINUX };
        #[cfg(not(sup_no_native))]
        let lui = unsafe { lui_new(platform) };
        #[cfg(sup_no_native)]
        let lui: *mut Lui = { let _ = platform; std::ptr::null_mut() };
        let available = !lui.is_null() && crate::platform::window::init(lui);
        if available {
            let p = lui as usize;
            std::thread::spawn(move || poll_actions(p));
        }
        Ui { lui, shown: false, available }
    }
    fn set(&self, phase: c_int, status: &str, reason: &str, title: &str, progress: (f64, f64), output: &[String], known_good: bool, recovery: Offer) {
        if !self.available {
            return;
        }
        let cs = |s: &str| CString::new(s.replace('\0', "")).unwrap();
        let (st, re, ti, ve) = (cs(status), cs(reason), cs(title), cs(&crate::config::get().version.to_string()));
        let out_c: Vec<CString> = output.iter().map(|l| cs(l)).collect();
        let out_p: Vec<*const c_char> = out_c.iter().map(|c| c.as_ptr()).collect();
        let state = LuiState {
            phase,
            status: if status.is_empty() { std::ptr::null() } else { st.as_ptr() },
            reason: if reason.is_empty() { std::ptr::null() } else { re.as_ptr() },
            title: if title.is_empty() { std::ptr::null() } else { ti.as_ptr() },
            version: ve.as_ptr(),
            progress: progress.0,
            progress_to: progress.1,
            offer_recovery: recovery as c_int,
            can_repair: 0,
            has_known_good: known_good as c_int,
            output: if out_p.is_empty() { std::ptr::null() } else { out_p.as_ptr() },
            output_count: out_p.len() as c_int,
            changes: std::ptr::null(),
            change_count: 0,
            more_changes: 0,
        };
        crate::platform::window::lock();
        unsafe { lui_set_state(self.lui, &state, now()) };
        crate::platform::window::unlock();
        crate::platform::window::invalidate();
    }
    pub fn progress(&self, status: &str, from: f64, to: f64) {
        self.set(LUI_STARTING, status, "", "", (from, to), &[], false, Offer::TryAgain);
        self.show(false);
    }
    /// Hears a download whose size isn't known: `status` while bytes arrive, and that it is trying again between tries.
    pub fn downloading<'a>(&'a self, status: &'a str, from: f64, to: f64) -> impl FnMut(u64, bool) + 'a {
        self.progress(status, from, to);
        let mut lost = false;
        move |_, retrying| {
            if retrying != lost {
                lost = retrying;
                self.progress(if lost { RETRYING } else { status }, from, to);
            }
        }
    }
    pub fn running(&mut self) {
        self.set(LUI_RUNNING, "", "", "", (1.0, 1.0), &[], false, Offer::TryAgain);
        self.hide();
    }
    pub fn show(&self, focus: bool) {
        if self.available && !SHOWN.swap(true, Ordering::SeqCst) {
            crate::platform::window::show(focus);
        }
    }
    pub fn hide(&self) {
        if self.available && SHOWN.swap(false, Ordering::SeqCst) {
            crate::platform::window::hide();
        }
    }
    pub fn take_shutdown(&mut self) -> bool {
        SHUTDOWN.swap(false, Ordering::SeqCst)
    }
    /// The failure window: Start again, go back, reinstall, or shut down.
    pub fn fail(&mut self, title: &str, reason: &str, output: &[String], known_good: bool, offer: Offer) -> Answer {
        self.fail_with(title, reason, output, known_good, offer)
    }
    /// A first install that failed: there is nothing to go back to or repair, so its button is Try again.
    pub fn install_failed(&mut self, title: &str, reason: &str, output: &[String]) -> Answer {
        self.fail_with(title, reason, output, false, Offer::TryAgain)
    }
    /// Stella can't start on the person's own server: closed, or on Stella's cloud by their click. None once `until` holds.
    pub fn own_server(&mut self, title: &str, reason: &str, output: &[String], until: impl FnMut() -> bool) -> Option<Answer> {
        self.wait_with(title, reason, output, false, Offer::OwnServer, until)
    }
    fn fail_with(&mut self, title: &str, reason: &str, output: &[String], known_good: bool, recovery: Offer) -> Answer {
        self.wait_with(title, reason, output, known_good, recovery, || false).unwrap_or(Answer::Quit)
    }
    fn wait_with(&mut self, title: &str, reason: &str, output: &[String], known_good: bool, recovery: Offer, mut until: impl FnMut() -> bool) -> Option<Answer> {
        if !self.available {
            return Some(Answer::Quit);
        }
        *ANSWER.lock().unwrap_or_else(|e| e.into_inner()) = None;
        WAITING.store(true, Ordering::SeqCst);
        self.set(LUI_FAILED, "", reason, title, (0.0, 0.0), output, known_good, recovery);
        SHOWN.store(false, Ordering::SeqCst);
        self.show(true);
        let answer = loop {
            if let Some(a) = ANSWER.lock().unwrap_or_else(|e| e.into_inner()).take() {
                break Some(a);
            }
            if crate::platform::quit_requested() {
                break Some(Answer::Quit);
            }
            if until() {
                break None;
            }
            crate::util::sleep_ms(30);
        };
        WAITING.store(false, Ordering::SeqCst);
        answer
    }
}

static SHOWN: AtomicBool = AtomicBool::new(false);
/// A failure is shown and waits for the user's answer.
static WAITING: AtomicBool = AtomicBool::new(false);
static ANSWER: Mutex<Option<Answer>> = Mutex::new(None);

fn answer(a: Answer) {
    if WAITING.load(Ordering::SeqCst) {
        *ANSWER.lock().unwrap_or_else(|e| e.into_inner()) = Some(a);
    }
}

/// Every action the window asks for, taken as it happens (a drag needs the button still held), on its own
/// thread: the launcher's worker may be deep in a download or a start.
fn poll_actions(lui: usize) {
    let lui = lui as *mut Lui;
    loop {
        if crate::platform::window::take_close() {
            // The compositor's (or Cmd+W's) close already hid the window; it answers like the window's close.
            SHOWN.store(false, Ordering::SeqCst);
            answer(Answer::Quit);
        }
        loop {
            let mut a = LuiAction::default();
            crate::platform::window::lock();
            let got = unsafe { lui_next_action(lui, &mut a) };
            crate::platform::window::unlock();
            if got == 0 {
                break;
            }
            match a.kind {
                LUI_ACT_START => answer(Answer::Start),
                LUI_ACT_REPAIR => answer(Answer::Repair),
                LUI_ACT_RETURN => answer(Answer::Return),
                LUI_ACT_REINSTALL => answer(Answer::Reinstall),
                LUI_ACT_ACCEPT => answer(Answer::Accept),
                LUI_ACT_SHUTDOWN => {
                    SHUTDOWN.store(true, Ordering::SeqCst);
                    answer(Answer::Quit);
                }
                LUI_ACT_OPEN_LOGS => crate::platform::open_path(&crate::paths::Paths::resolve().logs()),
                LUI_ACT_CLOSE => {
                    if WAITING.load(Ordering::SeqCst) {
                        answer(Answer::Quit);
                    } else if SHOWN.swap(false, Ordering::SeqCst) {
                        crate::platform::window::hide();
                    }
                }
                LUI_ACT_REVEAL => {
                    SHOWN.store(true, Ordering::SeqCst);
                    crate::platform::window::show(true);
                }
                LUI_ACT_DRAG => crate::platform::window::drag(),
                LUI_ACT_COPY => {
                    crate::platform::window::lock();
                    let text = borrow_c(unsafe { lui_log_text(lui) });
                    crate::platform::window::unlock();
                    crate::platform::window::copy_text(&text);
                }
                other => log!("launcher: window action {other} has no handler"),
            }
        }
        crate::util::sleep_ms(16);
    }
}