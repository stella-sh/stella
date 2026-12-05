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

pub fn note_waiting() {
    if WAITING.compare_exchange(0, now_ms(), Ordering::AcqRel, Ordering::Relaxed).is_ok() {
        let (flag, cv) = signal();
        *flag.lock().unwrap_or_else(|e| e.into_inner()) = true;
        cv.notify_one();
    }
}

pub fn taken() -> bool {
    WAITING.swap(0, Ordering::AcqRel) != 0
}

fn run() {
    let (flag, cv) = signal();
    loop {
        {
            let mut set = flag.lock().unwrap_or_else(|e| e.into_inner());
            while !*set {
                set = cv.wait(set).unwrap_or_else(|e| e.into_inner());
            }
            *set = false;
        }
        loop {
            let since = WAITING.load(Ordering::Acquire);
            if since == 0 {
                break;
            }
            let due = since + GRACE.as_millis() as u64;
            let now = now_ms();
            if now < due {
                std::thread::sleep(Duration::from_millis(due - now));
                continue;
            }
            // No window polled in time: drain on the UI thread without one.
            let Some(app) = crate::services::APP.get() else {
                std::thread::sleep(GRACE);
                continue;
            };
            app.update_if(|_, _| {
                crate::windows::pump_unpolled();
                false
            });
            // The update runs on the UI thread's next turn; look again a grace later.
            std::thread::sleep(GRACE);
        }
    }
}
