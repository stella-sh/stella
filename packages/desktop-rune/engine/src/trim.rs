//! Allocator arena bounds and coalesced memory reclamation for the Rune engine.
//!
//! On Linux glibc, a launch without a driver shader cache compiles every pipeline and large
//! scratch blocks raise glibc's dynamic mmap threshold, while uncapped per-thread arenas spread
//! freed buffers across many 64 MiB heaps (~30–60 MB fragmented until restart). Fixing the
//! allocator thresholds at startup and reclaiming arena slack from one persistent background
//! worker keeps resident memory close to live state across startups, bursts, image/view churn,
//! idle periods, and system memory pressure.

#[cfg(all(target_os = "linux", target_env = "gnu"))]
mod imp {
    use std::ffi::CStr;
    use std::sync::{Arc, Condvar, Mutex, OnceLock};
    use std::time::{Duration, Instant};

    /// Delay after the first content frame before the startup trim runs.
    const STARTUP_DELAY: Duration = Duration::from_secs(8);
    /// Trailing-edge debounce after `schedule()` so trims run after a burst, not mid-burst.
    const BURST_DEBOUNCE: Duration = Duration::from_millis(2_500);
    /// Upper bound on how long continuous `schedule()` calls can defer a trim.
    const BURST_MAX_WAIT: Duration = Duration::from_secs(10);
    /// Minimum gap between consecutive trims.
    const TRIM_COOLDOWN: Duration = Duration::from_secs(5);
    /// Low-frequency idle check interval (0.05 wakes/s) to reclaim arena slack from workloads
    /// that do not explicitly call `schedule()` (chat streams, file-image LRU eviction, hidden idle).
    const IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(20);
    /// Minimum gap before an automatic idle check trims again.
    const IDLE_COOLDOWN: Duration = Duration::from_secs(15);
    /// Minimum growth in free arena bytes (`mallinfo2().fordblks` above the post-trim floor)
    /// required to justify an automatic idle trim.
    const IDLE_FORDBLKS_THRESHOLD: usize = 2 << 20;
    /// Lower free-byte growth threshold when Linux PSI reports active memory pressure.
    const PRESSURE_FORDBLKS_THRESHOLD: usize = 512 << 10;
    /// PSI `some avg10` percentage above which the host is considered under memory pressure.
    const PRESSURE_SOME_AVG10_THRESHOLD: f64 = 5.0;

    #[repr(C)]
    struct Mallinfo2 {
        arena: libc::size_t,
        ordblks: libc::size_t,
        smblks: libc::size_t,
        hblks: libc::size_t,
        hblkhd: libc::size_t,
        usmblks: libc::size_t,
        fsmblks: libc::size_t,
        uordblks: libc::size_t,
        fordblks: libc::size_t,
        keepcost: libc::size_t,
    }

    type Mallinfo2Fn = unsafe extern "C" fn() -> Mallinfo2;

    struct TrimState {
        first_req: Option<Instant>,
        deadline: Option<Instant>,
        last_trim: Option<Instant>,
        /// Free arena bytes observed right after the previous `malloc_trim(0)`. Tracking growth
        /// above this floor prevents fragmented arenas (whose discarded pages still count in
        /// `fordblks`) from triggering a pointless trim every 20 seconds.
        settled_fordblks: usize,
        settled_keepcost: usize,
        has_settled: bool,
    }

    type SharedWorker = Arc<(Mutex<TrimState>, Condvar)>;

    static WORKER: Mutex<Option<SharedWorker>> = Mutex::new(None);
    static MALLINFO2: OnceLock<Option<Mallinfo2Fn>> = OnceLock::new();

    /// Fixed glibc arena and mmap thresholds:
    /// - Cap arenas to 8 (instead of 8 * num_cores = up to 256) so transient worker/decode/view
    ///   threads do not scatter freed pages across dozens of 64 MiB arenas, while keeping the UI,
    ///   bridge, decode, and driver threads completely uncontended.
    /// - Keep `M_MMAP_THRESHOLD` at 1 MiB so per-frame <1 MiB scratch buffers stay in-arena (zero
    ///   mmap/page-fault regression) while multi-MB blobs/images unmap immediately on free.
    /// - Return arena tops past 128 KiB.
    pub fn init() {
        unsafe {
            libc::mallopt(libc::M_ARENA_MAX, 8);
            libc::mallopt(libc::M_MMAP_THRESHOLD, 1 << 20);
            libc::mallopt(libc::M_TRIM_THRESHOLD, 128 << 10);
        }
    }

    pub fn after_startup() {
        schedule_with(STARTUP_DELAY, STARTUP_DELAY, Duration::ZERO);
    }

    pub fn schedule() {
        schedule_with(BURST_DEBOUNCE, BURST_MAX_WAIT, TRIM_COOLDOWN);
    }

    fn ensure_worker() -> Option<SharedWorker> {
        let mut slot = WORKER.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = slot.as_ref() {
            return Some(Arc::clone(existing));
        }
        let shared: SharedWorker = Arc::new((
            Mutex::new(TrimState {
                first_req: None,
                deadline: None,
                last_trim: None,
                settled_fordblks: 0,
                settled_keepcost: 0,
                has_settled: false,
            }),
            Condvar::new(),
        ));
        let bg = Arc::clone(&shared);
        match std::thread::Builder::new().name("stella-trim".into()).spawn(move || run_worker(bg)) {
            Ok(_) => {
                *slot = Some(Arc::clone(&shared));
                Some(shared)
            }
            // Leave `WORKER` as `None` so a transient spawn error can retry on the next request.
            Err(_) => None,
        }
    }

    fn schedule_with(delay: Duration, max_wait: Duration, cooldown: Duration) {
        let Some(shared) = ensure_worker() else {
            return;
        };
        let (lock, cvar) = &*shared;
        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let first = *st.first_req.get_or_insert(now);
        let mut target = (now + delay).min(first + max_wait);
        if let Some(last) = st.last_trim {
            let earliest = last + cooldown;
            if target < earliest {
                target = earliest;
            }
        }
        // Trailing-edge debounce: push deadline out when a burst keeps arriving, unless an earlier
        // startup deadline is already shorter than a new max_wait ceiling.
        st.deadline = Some(match st.deadline {
            Some(prev) => target.max(prev).min(first + max_wait.max(delay)),
            None => target,
        });
        cvar.notify_one();
    }

    fn run_worker(shared: SharedWorker) {
        let (lock, cvar) = &*shared;
        loop {
            let mut should_trim = false;
            let mut idle_probe = false;
            {
                let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                let now = Instant::now();
                if let Some(at) = st.deadline {
                    if now >= at {
                        st.first_req = None;
                        st.deadline = None;
                        st.last_trim = Some(now);
                        should_trim = true;
                    } else {
                        let wait = at.saturating_duration_since(now);
                        drop(cvar.wait_timeout(st, wait));
                    }
                } else {
                    let (st, res) = cvar.wait_timeout(st, IDLE_CHECK_INTERVAL).unwrap_or_else(|e| e.into_inner());
                    if res.timed_out() && st.deadline.is_none() {
                        idle_probe = true;
                    }
                    drop(st);
                }
            }

            // Probe `/proc/pressure/memory` and `mallinfo2()` completely outside the scheduling
            // mutex so frame-path callers (`schedule()`) are never blocked by I/O or arena walks.
            if idle_probe {
                let pressure = under_memory_pressure();
                let current_info = read_mallinfo2();
                let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                if st.deadline.is_none() {
                    let now = Instant::now();
                    let min_gap = if pressure { TRIM_COOLDOWN } else { IDLE_COOLDOWN };
                    let gap_ok = st.last_trim.is_none_or(|last| now.saturating_duration_since(last) >= min_gap);
                    if let Some((fordblks, keepcost)) = current_info {
                        if st.has_settled {
                            if fordblks < st.settled_fordblks {
                                st.settled_fordblks = fordblks;
                            }
                            if keepcost < st.settled_keepcost {
                                st.settled_keepcost = keepcost;
                            }
                        }
                        let threshold = if pressure { PRESSURE_FORDBLKS_THRESHOLD } else { IDLE_FORDBLKS_THRESHOLD };
                        let ford_grew = if st.has_settled {
                            fordblks.saturating_sub(st.settled_fordblks) >= threshold
                        } else {
                            fordblks >= threshold
                        };
                        let keep_grew = if st.has_settled {
                            keepcost.saturating_sub(st.settled_keepcost) >= threshold
                        } else {
                            keepcost >= threshold
                        };
                        if gap_ok && (ford_grew || keep_grew) {
                            st.last_trim = Some(now);
                            should_trim = true;
                        }
                    } else if gap_ok && pressure {
                        st.last_trim = Some(now);
                        should_trim = true;
                    }
                }
            }

            if should_trim {
                unsafe {
                    libc::malloc_trim(0);
                }
                if let Some((fordblks, keepcost)) = read_mallinfo2() {
                    let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                    st.settled_fordblks = fordblks;
                    st.settled_keepcost = keepcost;
                    st.has_settled = true;
                }
            }
        }
    }

    fn mallinfo2_fn() -> Option<Mallinfo2Fn> {
        *MALLINFO2.get_or_init(|| {
            const SYM: &CStr = c"mallinfo2";
            let ptr = unsafe { libc::dlsym(libc::RTLD_DEFAULT, SYM.as_ptr()) };
            if ptr.is_null() {
                None
            } else {
                // SAFETY: glibc exports `struct mallinfo2 mallinfo2(void)` with the matching ABI.
                Some(unsafe { std::mem::transmute::<*mut libc::c_void, Mallinfo2Fn>(ptr) })
            }
        })
    }

    fn read_mallinfo2() -> Option<(usize, usize)> {
        let f = mallinfo2_fn()?;
        let info = unsafe { f() };
        Some((info.fordblks, info.keepcost))
    }

    fn under_memory_pressure() -> bool {
        let Ok(content) = std::fs::read_to_string("/proc/pressure/memory") else {
            return false;
        };
        for line in content.lines() {
            if let Some(rest) = line.strip_prefix("some ") {
                for field in rest.split_whitespace() {
                    if let Some(val) = field.strip_prefix("avg10=") {
                        if let Ok(avg10) = val.parse::<f64>() {
                            return avg10 >= PRESSURE_SOME_AVG10_THRESHOLD;
                        }
                    }
                }
            }
        }
        false
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};

    const STARTUP_DELAY: Duration = Duration::from_secs(8);
    const BURST_DEBOUNCE: Duration = Duration::from_millis(2_500);
    const BURST_MAX_WAIT: Duration = Duration::from_secs(10);
    const TRIM_COOLDOWN: Duration = Duration::from_secs(5);

    unsafe extern "C" {
        fn malloc_zone_pressure_relief(zone: *mut libc::c_void, goal: libc::size_t) -> libc::size_t;
    }

    struct TrimState {
        first_req: Option<Instant>,
        deadline: Option<Instant>,
        last_trim: Option<Instant>,
    }

    type SharedWorker = Arc<(Mutex<TrimState>, Condvar)>;

    static WORKER: Mutex<Option<SharedWorker>> = Mutex::new(None);

    pub fn init() {}

    pub fn after_startup() {
        schedule_with(STARTUP_DELAY, STARTUP_DELAY, Duration::ZERO);
    }

    pub fn schedule() {
        schedule_with(BURST_DEBOUNCE, BURST_MAX_WAIT, TRIM_COOLDOWN);
    }

    fn ensure_worker() -> Option<SharedWorker> {
        let mut slot = WORKER.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = slot.as_ref() {
            return Some(Arc::clone(existing));
        }
        let shared: SharedWorker = Arc::new((
            Mutex::new(TrimState {
                first_req: None,
                deadline: None,
                last_trim: None,
            }),
            Condvar::new(),
        ));
        let bg = Arc::clone(&shared);
        match std::thread::Builder::new().name("stella-trim".into()).spawn(move || run_worker(bg)) {
            Ok(_) => {
                *slot = Some(Arc::clone(&shared));
                Some(shared)
            }
            Err(_) => None,
        }
    }

    fn schedule_with(delay: Duration, max_wait: Duration, cooldown: Duration) {
        let Some(shared) = ensure_worker() else {
            return;
        };
        let (lock, cvar) = &*shared;
        let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let first = *st.first_req.get_or_insert(now);
        let mut target = (now + delay).min(first + max_wait);
        if let Some(last) = st.last_trim {
            let earliest = last + cooldown;
            if target < earliest {
                target = earliest;
            }
        }
        st.deadline = Some(match st.deadline {
            Some(prev) => target.max(prev).min(first + max_wait.max(delay)),
            None => target,
        });
        cvar.notify_one();
    }

    fn run_worker(shared: SharedWorker) {
        let (lock, cvar) = &*shared;
        loop {
            let mut should_trim = false;
            {
                let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(at) = st.deadline {
                    let now = Instant::now();
                    if now >= at {
                        st.first_req = None;
                        st.deadline = None;
                        st.last_trim = Some(now);
                        should_trim = true;
                    } else {
                        let wait = at.saturating_duration_since(now);
                        drop(cvar.wait_timeout(st, wait));
                    }
                } else {
                    drop(cvar.wait(st));
                }
            }
            if should_trim {
                let _ = unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) };
            }
        }
    }
}

#[cfg(not(any(all(target_os = "linux", target_env = "gnu"), target_os = "macos")))]
mod imp {
    pub fn init() {}
    pub fn after_startup() {}
    pub fn schedule() {}
}

/// Configures platform allocator thresholds at process start.
pub fn init() {
    imp::init();
}

/// Returns free pages inside allocator arenas once the startup burst is over.
pub fn after_startup() {
    imp::after_startup();
}

/// Schedules a coalesced, trailing-edge debounced allocator trim after a burst (freeing blobs,
/// closing a window or view, settling a hot-swap transition) without trimming per op or spawning
/// a new thread per burst.
pub fn schedule() {
    imp::schedule();
}
