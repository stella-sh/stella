use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

const GRACE: Duration = Duration::from_millis(100);

static WAITING: AtomicU64 = AtomicU64::new(0);
static START: OnceLock<Instant> = OnceLock::new();
static SIGNAL: OnceLock<(Mutex<bool>, Condvar)> = OnceLock::new();

fn now_ms() -> u64 {
    START.get_or_init(Instant::now).elapsed().as_millis() as u64 + 1
}

fn signal() -> &'static (Mutex<bool>, Condvar) {
    SIGNAL.get_or_init(|| {
        std::thread::Builder::new().name("stella-pump".into()).spawn(run).expect("pump thread");
        (Mutex::new(false), Condvar::new())
    })
}

fn wake(signal: &(Mutex<bool>, Condvar)) {
    let (flag, cv) = signal;
    *flag.lock().unwrap_or_else(|e| e.into_inner()) = true;
    cv.notify_one();
}

pub fn note_waiting() {
    if WAITING.compare_exchange(0, now_ms(), Ordering::AcqRel, Ordering::Relaxed).is_ok() {
        wake(signal());
    }
}

pub fn app_ready() {
    if let Some(signal) = SIGNAL.get() {
        wake(signal);
    }
}

pub fn taken() -> bool {
    WAITING.swap(0, Ordering::AcqRel) != 0
}

fn run() {
    let (flag, cv) = signal();
    let mut drain_asked_for = 0;
    loop {
        let since = WAITING.load(Ordering::Acquire);
        let app = crate::services::APP.get();
        let wait = match app {
            Some(app) if since != 0 && since != drain_asked_for => {
                let due = since + GRACE.as_millis() as u64;
                let now = now_ms();
                if now >= due {
                    app.update_if(|_, _| {
                        crate::windows::pump_unpolled();
                        false
                    });
                    drain_asked_for = since;
                    continue;
                }
                Some(Duration::from_millis(due - now))
            }
            _ => None,
        };
        let mut set = flag.lock().unwrap_or_else(|e| e.into_inner());
        match wait {
            None => {
                while !*set {
                    set = cv.wait(set).unwrap_or_else(|e| e.into_inner());
                }
            }
            Some(limit) if !*set => set = cv.wait_timeout(set, limit).unwrap_or_else(|e| e.into_inner()).0,
            Some(_) => {}
        }
        *set = false;
    }
}