use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

const GRACE: Duration = Duration::from_millis(100);

static WAITING: AtomicU64 = AtomicU64::new(0);
static GENERATION: AtomicU32 = AtomicU32::new(0);
static START: OnceLock<Instant> = OnceLock::new();
static SIGNAL: OnceLock<(Mutex<bool>, Condvar)> = OnceLock::new();

fn now_ms() -> u32 {
    START.get_or_init(Instant::now).elapsed().as_millis() as u32
}

fn since_ms(token: u64) -> u32 {
    token as u32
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
    if WAITING.load(Ordering::Acquire) != 0 {
        return;
    }
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed).wrapping_add(1).max(1);
    let token = (u64::from(generation) << 32) | u64::from(now_ms());
    if WAITING.compare_exchange(0, token, Ordering::AcqRel, Ordering::Relaxed).is_ok() {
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

pub fn take(token: u64) -> bool {
    WAITING.compare_exchange(token, 0, Ordering::AcqRel, Ordering::Relaxed).is_ok()
}

fn run() {
    let (flag, cv) = signal();
    let mut drain_asked_for = 0;
    loop {
        let token = WAITING.load(Ordering::Acquire);
        let app = crate::services::APP.get();
        let wait = match app {
            Some(app) if token != 0 && token != drain_asked_for => {
                let waited = Duration::from_millis(u64::from(now_ms().wrapping_sub(since_ms(token))));
                if waited >= GRACE {
                    app.update_if(move |_, _| {
                        crate::windows::pump_unpolled(token);
                        false
                    });
                    drain_asked_for = token;
                    continue;
                }
                Some(GRACE - waited)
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