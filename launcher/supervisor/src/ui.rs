//! The 380x460 launcher window: launcher/common/launcher_ui.c lays it out and draws it through the thin
//! native window for the OS (GTK on Linux, AppKit on macOS, Win32 on Windows), which only paints, forwards
//! input and runs the UI loop. Every LUI_ACT_* the window can ask for is answered here.
use crate::ffi::*;
use crate::log;
use std::ffi::CString;
use std::os::raw::{c_char, c_double, c_int};
use std::sync::atomic::{AtomicBool, Ordering};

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

impl Ui {
    pub fn new() -> Ui {
        let platform = if cfg!(windows) { LUI_WINDOWS } else if cfg!(target_os = "macos") { LUI_MACOS } else { LUI_LINUX };
        #[cfg(not(sup_no_native))]
        let lui = unsafe { lui_new(platform) };
        #[cfg(sup_no_native)]
        let lui = { let _ = platform; std::ptr::null_mut() };
        let available = !lui.is_null() && crate::platform::window::init(lui);
        Ui { lui, shown: false, available }
    }
    fn set(&mut self, phase: c_int, status: &str, reason: &str, title: &str, progress: (f64, f64), output: &[String], known_good: bool) {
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
            offer_recovery: (phase == LUI_FAILED) as c_int,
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
    pub fn progress(&mut self, status: &str, from: f64, to: f64) {
        self.set(LUI_STARTING, status, "", "", (from, to), &[], false);
        self.show(false);
    }
    pub fn running(&mut self) {
        self.set(LUI_RUNNING, "", "", "", (1.0, 1.0), &[], false);
        self.hide();
    }
    pub fn show(&mut self, focus: bool) {
        if self.available && !self.shown {
            self.shown = true;
            crate::platform::window::show(focus);
        }
    }
    pub fn hide(&mut self) {
        if self.available && self.shown {
            self.shown = false;
            crate::platform::window::hide();
        }
    }
    pub fn take_shutdown(&mut self) -> bool {
        self.poll_actions(None);
        SHUTDOWN.swap(false, Ordering::SeqCst)
    }
    /// Handles every action the window asked for; with a failure shown, returns the user's answer.
    fn poll_actions(&mut self, mut answer: Option<&mut Option<Answer>>) {
        if !self.available {
            return;
        }
        loop {
            let mut a = LuiAction::default();
            crate::platform::window::lock();
            let got = unsafe { lui_next_action(self.lui, &mut a) };
            crate::platform::window::unlock();
            if got == 0 {
                break;
            }
            let pick = |x: Answer, answer: &mut Option<&mut Option<Answer>>| {
                if let Some(slot) = answer.as_deref_mut() {
                    *slot = Some(x);
                }
            };
            match a.kind {
                LUI_ACT_START => pick(Answer::Start, &mut answer),
                LUI_ACT_REPAIR => pick(Answer::Repair, &mut answer),
                LUI_ACT_RETURN => pick(Answer::Return, &mut answer),
                LUI_ACT_REINSTALL => pick(Answer::Reinstall, &mut answer),
                LUI_ACT_ACCEPT => pick(Answer::Accept, &mut answer),
                LUI_ACT_SHUTDOWN => {
                    SHUTDOWN.store(true, Ordering::SeqCst);
                    pick(Answer::Quit, &mut answer);
                }
                LUI_ACT_OPEN_LOGS => crate::platform::open_path(&crate::paths::Paths::resolve().logs()),
                LUI_ACT_CLOSE => {
                    if answer.is_some() {
                        pick(Answer::Quit, &mut answer);
                    } else {
                        self.hide();
                    }
                }
                LUI_ACT_REVEAL => crate::platform::window::show(true),
                LUI_ACT_DRAG => crate::platform::window::drag(),
                LUI_ACT_COPY => {
                    let text = borrow_c(unsafe { lui_log_text(self.lui) });
                    crate::platform::window::copy_text(&text);
                }
                other => log!("launcher: window action {other} has no handler"),
            }
        }
    }
    /// The failure window: Start again, go back, reinstall, or shut down.
    pub fn fail(&mut self, title: &str, reason: &str, output: &[String], known_good: bool) -> Answer {
        if !self.available {
            return Answer::Quit;
        }
        self.set(LUI_FAILED, "", reason, title, (0.0, 0.0), output, known_good);
        self.shown = false;
        self.show(true);
        loop {
            let mut answer = None;
            self.poll_actions(Some(&mut answer));
            if let Some(a) = answer {
                return a;
            }
            if crate::platform::quit_requested() {
                return Answer::Quit;
            }
            crate::util::sleep_ms(50);
        }
    }
}