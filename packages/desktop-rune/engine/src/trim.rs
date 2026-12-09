#[cfg(all(target_os = "linux", target_env = "gnu"))]
mod imp {
    use std::ffi::CStr;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Condvar, Mutex, OnceLock};
    use std::time::{Duration, Instant};

    const STARTUP_DELAY: Duration = Duration::from_secs(8);
    const BURST_DEBOUNCE: Duration = Duration::from_millis(2_500);
    const BURST_MAX_WAIT: Duration = Duration::from_secs(10);
    const TRIM_COOLDOWN: Duration = Duration::from_secs(5);
    const IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(20);
    const IDLE_COOLDOWN: Duration = Duration::from_secs(15);
    const IDLE_FORDBLKS_THRESHOLD: usize = 2 << 20;
    const PRESSURE_FORDBLKS_THRESHOLD: usize = 512 << 10;
    const PRESSURE_SOME_AVG10_THRESHOLD: f64 = 5.0;
    const COLD_PAGES_QUIET: Duration = Duration::from_secs(30);
    const COLD_PAGES_AGAIN: Duration = Duration::from_secs(60);

    static STARTED: OnceLock<Instant> = OnceLock::new();
    static ACTIVE_AT_MS: AtomicU64 = AtomicU64::new(0);
    static COLD_RELEASED_FOR_MS: AtomicU64 = AtomicU64::new(u64::MAX);
    static COLD_RELEASED_MS: AtomicU64 = AtomicU64::new(0);
    static COLD_RELEASES: AtomicU64 = AtomicU64::new(0);
    static COLD_FILE_BYTES_AFTER: AtomicU64 = AtomicU64::new(0);
    const COLD_REGROWN_BYTES: u64 = 4 << 20;
    /// The worker found nothing left to do for the current quiet spell and waits, without
    /// probing, for host traffic (`active`), a released GPU or a trim request.
    static PARKED: AtomicBool = AtomicBool::new(false);

    fn ms_since_start() -> u64 {
        STARTED.get_or_init(Instant::now).elapsed().as_millis() as u64
    }

    pub fn active() {
        ACTIVE_AT_MS.store(ms_since_start(), Ordering::SeqCst);
        unpark();
    }

    /// The window let go of its GPU: what the frames touched before is cold, so the quiet
    /// spell's cold pages are released again at the next probe.
    pub fn gpu_released() {
        COLD_RELEASED_FOR_MS.store(u64::MAX, Ordering::SeqCst);
        unpark();
    }

    fn unpark() {
        if PARKED.load(Ordering::SeqCst) && PARKED.swap(false, Ordering::SeqCst) {
            let shared = WORKER.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(Arc::clone);
            if let Some(shared) = shared {
                let (lock, cvar) = &*shared;
                let _st = lock.lock().unwrap_or_else(|e| e.into_inner());
                cvar.notify_one();
            }
        }
    }

    /// Resident file-backed bytes: `/proc/self/status` RssFile, as statm's shared count also
    /// holds shared memory (`wl_shm` pools, driver mappings), which no release takes back.
    fn resident_file_bytes() -> Option<u64> {
        let status = std::fs::read_to_string("/proc/self/status").ok()?;
        let kib: u64 = status.lines().find_map(|l| l.strip_prefix("RssFile:"))?.trim().trim_end_matches("kB").trim().parse().ok()?;
        Some(kib * 1024)
    }

    fn regrown() -> bool {
        resident_file_bytes().is_some_and(|now| now.saturating_sub(COLD_FILE_BYTES_AFTER.load(Ordering::Relaxed)) > COLD_REGROWN_BYTES)
    }

    fn quiet_due() -> Option<u64> {
        let now = ms_since_start();
        let at = ACTIVE_AT_MS.load(Ordering::Relaxed);
        if now.saturating_sub(at) < COLD_PAGES_QUIET.as_millis() as u64 {
            return None;
        }
        let again = now.saturating_sub(COLD_RELEASED_MS.load(Ordering::Relaxed)) >= COLD_PAGES_AGAIN.as_millis() as u64
            && (COLD_RELEASES.load(Ordering::Relaxed) < 2 || regrown());
        (COLD_RELEASED_FOR_MS.load(Ordering::SeqCst) != at || again).then_some(at)
    }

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
        STARTED.get_or_init(Instant::now);
        match std::env::var_os("STELLA_GPU_PIPELINE_CACHE") {
            Some(v) if v == "0" => {}
            Some(path) if !path.is_empty() => wgpu::hal::vulkan::pipeline_store::set_file(path.into()),
            _ => {
                if let Some(root) = crate::launcher_root() {
                    wgpu::hal::vulkan::pipeline_store::set_file(root.join("cache").join("gpu-pipelines.vk"));
                }
            }
        }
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
                } else if PARKED.load(Ordering::SeqCst) {
                    drop(cvar.wait_while(st, |st| st.deadline.is_none() && PARKED.load(Ordering::SeqCst)));
                } else {
                    let (st, res) = cvar.wait_timeout(st, IDLE_CHECK_INTERVAL).unwrap_or_else(|e| e.into_inner());
                    if res.timed_out() && st.deadline.is_none() {
                        idle_probe = true;
                    }
                    drop(st);
                }
            }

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

            if idle_probe || should_trim {
                wgpu::hal::vulkan::pipeline_store::save();
            }

            let seen = ACTIVE_AT_MS.load(Ordering::SeqCst);
            let due = if idle_probe { quiet_due() } else { None };
            let settled = idle_probe
                && !should_trim
                && due.is_none()
                && COLD_RELEASED_FOR_MS.load(Ordering::SeqCst) == seen
                && ms_since_start().saturating_sub(COLD_RELEASED_MS.load(Ordering::Relaxed)) >= COLD_PAGES_AGAIN.as_millis() as u64;
            if let Some(at) = due {
                let first = COLD_RELEASED_FOR_MS.swap(at, Ordering::SeqCst) != at;
                COLD_RELEASES.store(if first { 1 } else { COLD_RELEASES.load(Ordering::Relaxed) + 1 }, Ordering::Relaxed);
                COLD_RELEASED_MS.store(ms_since_start(), Ordering::Relaxed);
                let shaders = wgpu::hal::vulkan::shader_store::release();
                if shaders > 0 {
                    unsafe {
                        libc::malloc_trim(0);
                    }
                }
                let released = if super::cold_pages::enabled() { super::cold_pages::release() } else { 0 };
                COLD_FILE_BYTES_AFTER.store(resident_file_bytes().unwrap_or(0), Ordering::Relaxed);
                if std::env::var_os("STELLA_RUNE_METRICS").is_some() {
                    eprintln!("stella-engine: released {} KiB of idle code and read-only data and the IR of {shaders} shader modules", released >> 10);
                }
            }
            if settled {
                PARKED.store(true, Ordering::SeqCst);
                if ACTIVE_AT_MS.load(Ordering::SeqCst) != seen || COLD_RELEASED_FOR_MS.load(Ordering::SeqCst) != seen { PARKED.store(false, Ordering::SeqCst); }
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
                    if let Some(val) = field.strip_prefix("avg10=")
                        && let Ok(avg10) = val.parse::<f64>()
                    {
                        return avg10 >= PRESSURE_SOME_AVG10_THRESHOLD;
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

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub fn active() {}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn active() {
    imp::active();
}

/// The host VM just went away, so its code and memory stay cold: drops the present clean file pages (Linux), returns the
/// free pages every malloc zone holds (macOS), or compacts the process heaps, decommits what they keep free and empties the
/// working set (Windows); bytes released.
pub fn release_cold_pages_now() -> usize {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    if cold_pages::enabled() {
        return cold_pages::release();
    }
    #[cfg(target_os = "macos")]
    {
        unsafe extern "C" {
            fn malloc_zone_pressure_relief(zone: *mut libc::c_void, goal: libc::size_t) -> libc::size_t;
        }
        // SAFETY: a null zone with goal 0 asks every malloc zone to return all the free pages it can.
        return unsafe { malloc_zone_pressure_relief(std::ptr::null_mut(), 0) };
    }
    #[cfg(windows)]
    return windows_release::release();
    #[allow(unreachable_code)]
    0
}

/// Windows has no clean-page drop like Linux's: after the host VM is disposed, every process heap is compacted (the
/// free blocks a dead VM left in the CRT and system heaps are coalesced and their large runs decommitted) and the working
/// set is emptied (what the next wake touches soft-faults back in). STELLA_JS_COMMIT_CENSUS=1 logs where the process's commit
/// sits before and after (region type, protection, heap, largest allocations): the VMMap-style view of what a dormant
/// engine still holds.
#[cfg(windows)]
mod windows_release {
    use std::ffi::c_void;

    #[repr(C)]
    #[derive(Default)]
    struct Counters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set: usize,
        working_set: usize,
        quota_peak_paged_pool: usize,
        quota_paged_pool: usize,
        quota_peak_non_paged_pool: usize,
        quota_non_paged_pool: usize,
        pagefile: usize,
        peak_pagefile: usize,
        private: usize,
    }

    #[repr(C)]
    struct Mbi {
        base: *mut c_void,
        allocation_base: *mut c_void,
        allocation_protect: u32,
        partition_id: u16,
        region_size: usize,
        state: u32,
        protect: u32,
        kind: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct HeapSummary {
        cb: u32,
        allocated: usize,
        committed: usize,
        reserved: usize,
        max_reserve: usize,
    }

    /// PROCESS_HEAP_ENTRY with the Region arm of its union (the Block arm is the same size).
    #[repr(C)]
    struct HeapEntry {
        data: *mut c_void,
        cb_data: u32,
        cb_overhead: u8,
        region_index: u8,
        flags: u16,
        committed: u32,
        uncommitted: u32,
        first_block: *mut c_void,
        last_block: *mut c_void,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct WsEx {
        address: *mut c_void,
        attributes: usize,
    }

    unsafe extern "system" {
        fn GetCurrentProcess() -> *mut c_void;
        fn GetProcessHeaps(count: u32, heaps: *mut *mut c_void) -> u32;
        fn HeapCompact(heap: *mut c_void, flags: u32) -> usize;
        fn HeapSummary(heap: *mut c_void, flags: u32, summary: *mut HeapSummary) -> i32;
        fn HeapSetInformation(heap: *mut c_void, class: u32, info: *const c_void, length: usize) -> i32;
        fn HeapLock(heap: *mut c_void) -> i32;
        fn HeapUnlock(heap: *mut c_void) -> i32;
        fn HeapWalk(heap: *mut c_void, entry: *mut HeapEntry) -> i32;
        fn SetProcessWorkingSetSizeEx(process: *mut c_void, min: usize, max: usize, flags: u32) -> i32;
        fn K32GetProcessMemoryInfo(process: *mut c_void, counters: *mut Counters, size: u32) -> i32;
        fn K32QueryWorkingSetEx(process: *mut c_void, info: *mut WsEx, size: u32) -> i32;
        fn VirtualQuery(address: *const c_void, info: *mut Mbi, size: usize) -> usize;
        fn GetModuleFileNameW(module: *mut c_void, name: *mut u16, size: u32) -> u32;
    }

    const MEM_COMMIT: u32 = 0x1000;
    const MEM_PRIVATE: u32 = 0x20000;
    const MEM_MAPPED: u32 = 0x40000;
    const PAGE_GUARD: u32 = 0x100;
    const PAGE_NOCACHE: u32 = 0x200;
    const PAGE_WRITECOMBINE: u32 = 0x400;

    fn counters() -> Counters {
        let mut c = Counters { cb: std::mem::size_of::<Counters>() as u32, ..Default::default() };
        // SAFETY: `c` is a PROCESS_MEMORY_COUNTERS_EX of the size it declares, for the current process's pseudo-handle.
        unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut c, c.cb) };
        c
    }

    fn heaps() -> Vec<*mut c_void> {
        let mut heaps: Vec<*mut c_void> = vec![std::ptr::null_mut(); 64];
        // SAFETY: GetProcessHeaps writes at most `len` heap handles and returns how many exist.
        let mut n = unsafe { GetProcessHeaps(heaps.len() as u32, heaps.as_mut_ptr()) } as usize;
        if n > heaps.len() {
            heaps.resize(n + 8, std::ptr::null_mut());
            // SAFETY: as above, with room for every heap.
            n = unsafe { GetProcessHeaps(heaps.len() as u32, heaps.as_mut_ptr()) } as usize;
        }
        heaps.truncate(n.min(heaps.len()));
        heaps
    }

    fn mib(b: usize) -> f64 {
        b as f64 / 1048576.0
    }

    /// Bytes the private commit and working set shrank by, summed.
    pub fn release() -> usize {
        let census = std::env::var_os("STELLA_JS_COMMIT_CENSUS").is_some_and(|v| v != "0");
        if census {
            log_census("before release");
        }
        let before = counters();
        let heaps = heaps();
        for &heap in &heaps {
            // SAFETY: a heap handle of this process; HeapCompact only coalesces free blocks and decommits large free runs.
            unsafe { HeapCompact(heap, 0) };
        }
        let info: [u32; 2] = [1, 0];
        // SAFETY: HeapOptimizeResources (class 3) with a HEAP_OPTIMIZE_RESOURCES_INFORMATION { Version 1, Flags 0 } and a
        // null heap decommits the free memory every heap of the process caches (its low-fragmentation buckets included),
        // which HeapCompact leaves committed.
        unsafe { HeapSetInformation(std::ptr::null_mut(), 3, info.as_ptr().cast(), std::mem::size_of_val(&info)) };
        let compacted = counters();
        // SAFETY: (SIZE_T)-1 for both sizes asks the system to remove every page it can from the current process's
        // working set; nothing is freed, the pages fault back in when touched.
        unsafe { SetProcessWorkingSetSizeEx(GetCurrentProcess(), usize::MAX, usize::MAX, 0) };
        let after = counters();
        eprintln!(
            "[trim] hibernate release: commit {:.1} -> {:.1} MiB, working set {:.1} -> {:.1} MiB ({} heaps compacted)",
            mib(before.private),
            mib(compacted.private),
            mib(before.working_set),
            mib(after.working_set),
            heaps.len()
        );
        if census {
            log_census("after release");
        }
        before.private.saturating_sub(compacted.private) + before.working_set.saturating_sub(after.working_set)
    }

    struct Group {
        base: usize,
        label: &'static str,
        committed: usize,
        resident: usize,
        regions: usize,
    }

    fn resident_bytes(base: usize, size: usize) -> usize {
        let pages = size / 4096;
        let mut info: Vec<WsEx> = (0..pages).map(|i| WsEx { address: (base + i * 4096) as *mut c_void, attributes: 0 }).collect();
        // SAFETY: `info` holds one PSAPI_WORKING_SET_EX_INFORMATION per page, its size given in bytes.
        let ok = unsafe { K32QueryWorkingSetEx(GetCurrentProcess(), info.as_mut_ptr(), (info.len() * std::mem::size_of::<WsEx>()) as u32) };
        if ok == 0 {
            return 0;
        }
        info.iter().filter(|e| e.attributes & 1 != 0).count() * 4096
    }

    /// Address ranges of every heap's segments and of its large (separately allocated) blocks, with the busy, free and
    /// uncommitted bytes the walk saw.
    struct HeapWalkSummary {
        ranges: Vec<(usize, usize, &'static str)>,
        busy: usize,
        free: usize,
        uncommitted: usize,
        large: (usize, usize),
    }

    fn walk_heaps(heaps: &[*mut c_void]) -> HeapWalkSummary {
        const REGION: u16 = 0x1;
        const UNCOMMITTED: u16 = 0x2;
        const BUSY: u16 = 0x4;
        let mut s = HeapWalkSummary { ranges: Vec::new(), busy: 0, free: 0, uncommitted: 0, large: (0, 0) };
        for &heap in heaps {
            // SAFETY: a heap of this process; HeapWalk needs it locked for a consistent walk, unlocked right after.
            if unsafe { HeapLock(heap) } == 0 {
                continue;
            }
            let mut e: HeapEntry = unsafe { std::mem::zeroed() };
            let mut segment: Option<(usize, usize)> = None;
            // SAFETY: `e` starts zeroed (data null = first entry) and is only passed back to HeapWalk.
            while unsafe { HeapWalk(heap, &mut e) } != 0 {
                let at = e.data as usize;
                if e.flags & REGION != 0 {
                    let end = at + e.committed as usize + e.uncommitted as usize;
                    s.ranges.push((at, end, "heap"));
                    segment = Some((at, end));
                } else if e.flags & UNCOMMITTED != 0 {
                    s.uncommitted += e.cb_data as usize;
                } else if e.flags & BUSY != 0 {
                    s.busy += e.cb_data as usize;
                    let inside = segment.is_some_and(|(lo, hi)| at >= lo && at < hi);
                    if !inside && e.cb_data as usize >= 1 << 18 {
                        s.large.0 += 1;
                        s.large.1 += e.cb_data as usize;
                        s.ranges.push((at & !0xffff, at + e.cb_data as usize, "heap-large"));
                    }
                } else {
                    s.free += e.cb_data as usize;
                }
            }
            // SAFETY: locked above.
            unsafe { HeapUnlock(heap) };
        }
        s
    }
    /// Walks the address space and logs committed bytes by kind (heap, executable, write-combined, guarded, other
    /// private, mapped, image) and the largest private allocations, each with how much of it is resident.
    fn log_census(when: &str) {
        let heaps = heaps();
        let mut heap_line = String::new();
        let (mut heap_committed, mut heap_allocated) = (0usize, 0usize);
        for &heap in &heaps {
            let mut s = HeapSummary { cb: std::mem::size_of::<HeapSummary>() as u32, ..Default::default() };
            // SAFETY: `s` is a HEAP_SUMMARY of the size it declares; the heap belongs to this process.
            if unsafe { HeapSummary(heap, 0, &mut s) } != 0 {
                heap_committed += s.committed;
                heap_allocated += s.allocated;
                if s.committed >= 1 << 20 {
                    heap_line.push_str(&format!(" {:x}:{:.1}/{:.1}", heap as usize, mib(s.allocated), mib(s.committed)));
                }
            }
        }
        let walk = walk_heaps(&heaps);
        let heap_of = |address: usize| walk.ranges.iter().find(|(lo, hi, _)| address >= *lo && address < *hi).map(|r| r.2);
        let mut groups: std::collections::HashMap<usize, Group> = std::collections::HashMap::new();
        let mut kinds: std::collections::BTreeMap<&'static str, (usize, usize)> = std::collections::BTreeMap::new();
        let mut writable_images: std::collections::HashMap<usize, usize> = std::collections::HashMap::new();
        let mut address = 0usize;
        loop {
            let mut m = std::mem::MaybeUninit::<Mbi>::uninit();
            // SAFETY: VirtualQuery fills a MEMORY_BASIC_INFORMATION for any address of this process, 0 past the end.
            if unsafe { VirtualQuery(address as *const c_void, m.as_mut_ptr(), std::mem::size_of::<Mbi>()) } == 0 {
                break;
            }
            // SAFETY: VirtualQuery returned non-zero, so it wrote the structure.
            let m = unsafe { m.assume_init() };
            let size = m.region_size;
            if m.state == MEM_COMMIT {
                let ab = m.allocation_base as usize;
                let low = m.protect & 0xff;
                let label = if m.kind == MEM_PRIVATE {
                    if let Some(kind) = heap_of(ab).or_else(|| heap_of(m.base as usize)) {
                        kind
                    } else if m.protect & PAGE_WRITECOMBINE != 0 {
                        "write-combined"
                    } else if m.protect & PAGE_NOCACHE != 0 {
                        "uncached"
                    } else if m.protect & PAGE_GUARD != 0 {
                        "guard"
                    } else if matches!(low, 0x10 | 0x20 | 0x40 | 0x80) {
                        "executable"
                    } else if low == 0x01 {
                        "no-access"
                    } else {
                        "private"
                    }
                } else if m.kind == MEM_MAPPED {
                    "mapped"
                } else if matches!(low, 0x04 | 0x08 | 0x40 | 0x80) {
                    "image-writable"
                } else {
                    "image"
                };
                if label == "image-writable" {
                    *writable_images.entry(ab).or_default() += size;
                }
                let resident = resident_bytes(m.base as usize, size);
                let k = kinds.entry(label).or_default();
                k.0 += size;
                k.1 += resident;
                if m.kind == MEM_PRIVATE {
                    let g = groups.entry(ab).or_insert(Group { base: ab, label, committed: 0, resident: 0, regions: 0 });
                    if g.label == "private" && label != "private" && label != "guard" {
                        g.label = label;
                    }
                    g.committed += size;
                    g.resident += resident;
                    g.regions += 1;
                }
            }
            address = match (m.base as usize).checked_add(size) {
                Some(next) if next > address => next,
                _ => break,
            };
        }
        let c = counters();
        let kinds_line: Vec<String> = kinds.iter().map(|(k, (committed, resident))| format!("{k} {:.1}/{:.1}", mib(*committed), mib(*resident))).collect();
        eprintln!(
            "[census] {when}: private bytes {:.1} MiB, working set {:.1} MiB; committed/resident MiB by kind: {}; heaps {} allocated {:.1} committed {:.1} (walk: busy {:.1}, free {:.1}, uncommitted {:.1}, {} large blocks {:.1}):{heap_line}",
            mib(c.private),
            mib(c.working_set),
            kinds_line.join(", "),
            heaps.len(),
            mib(heap_allocated),
            mib(heap_committed),
            mib(walk.busy),
            mib(walk.free),
            mib(walk.uncommitted),
            walk.large.0,
            mib(walk.large.1)
        );
        let mut top: Vec<Group> = groups.into_values().collect();
        top.sort_by(|a, b| b.committed.cmp(&a.committed));
        let mut sizes: std::collections::BTreeMap<usize, (usize, usize)> = std::collections::BTreeMap::new();
        for g in &top {
            let e = sizes.entry(g.committed.next_power_of_two()).or_default();
            e.0 += 1;
            e.1 += g.committed;
        }
        let top_line: Vec<String> = top.iter().take(16).map(|g| format!("{:x} {} {:.1}/{:.1} ({} regions)", g.base, g.label, mib(g.committed), mib(g.resident), g.regions)).collect();
        let size_line: Vec<String> = sizes.iter().rev().map(|(cap, (n, bytes))| format!("<={:.2}MiB x{n} = {:.1}", mib(*cap), mib(*bytes))).collect();
        eprintln!("[census] {when}: largest private allocations (committed/resident MiB): {}", top_line.join("; "));
        eprintln!("[census] {when}: private allocations by size: {}", size_line.join(", "));
        let mut images: Vec<(usize, usize)> = writable_images.into_iter().collect();
        images.sort_by(|a, b| b.1.cmp(&a.1));
        let image_line: Vec<String> = images
            .iter()
            .take(10)
            .map(|&(base, bytes)| {
                let mut name = [0u16; 260];
                // SAFETY: an image's allocation base is its HMODULE; the name buffer holds 260 UTF-16 units.
                let n = unsafe { GetModuleFileNameW(base as *mut c_void, name.as_mut_ptr(), name.len() as u32) } as usize;
                let path = String::from_utf16_lossy(&name[..n.min(name.len())]);
                format!("{} {:.1}", path.rsplit('\\').next().unwrap_or(&path), mib(bytes))
            })
            .collect();
        eprintln!("[census] {when}: writable image pages by module (MiB): {}", image_line.join(", "));
    }
}
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub fn gpu_released() {
    imp::gpu_released();
}

/// Linux counts a process's resident clean code and read-only data in its PSS until the kernel
/// needs the memory; macOS footprint and Windows private bytes leave them out. Once the app has
/// been quiet a while, the pages of the engine's and its libraries' non-writable segments, and of
/// the font files it maps, are unmapped (MADV_DONTNEED): they stay in the page cache, reclaimable, and the next touch maps
/// them again as minor faults. Pages a segment holds privately (text relocations) or in swap are
/// never touched: only present file pages are released.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
mod cold_pages {
    use std::fs::File;
    use std::os::unix::fs::FileExt;

    const PRESENT: u64 = 1 << 63;
    const FILE_OR_SHARED: u64 = 1 << 61;

    pub fn enabled() -> bool {
        std::env::var_os("STELLA_COLD_PAGES").is_none_or(|v| v != "0")
    }

    struct Walk {
        pagemap: File,
        entries: Vec<u64>,
        released: usize,
        page: usize,
    }

    pub fn release() -> usize {
        let Ok(pagemap) = File::open("/proc/self/pagemap") else { return 0 };
        // SAFETY: sysconf only reads a system constant.
        let page = match unsafe { libc::sysconf(libc::_SC_PAGESIZE) } {
            p if p > 0 => p as usize,
            _ => return 0,
        };
        let mut walk = Walk { pagemap, entries: Vec::new(), released: 0, page };
        // SAFETY: the callback only reads the loader's program headers for the duration of the call;
        // dl_iterate_phdr holds the loader lock, so no object is unmapped while its segments are released.
        unsafe { libc::dl_iterate_phdr(Some(each_object), (&raw mut walk).cast()) };
        crate::font_files::each_range(|start, end| walk.release_range(start, end));
        walk.released
    }

    unsafe extern "C" fn each_object(info: *mut libc::dl_phdr_info, _size: libc::size_t, data: *mut libc::c_void) -> libc::c_int {
        // SAFETY: dl_iterate_phdr passes a valid info for this call and the Walk given to it.
        let (info, walk) = unsafe { (&*info, &mut *data.cast::<Walk>()) };
        if info.dlpi_phdr.is_null() {
            return 0;
        }
        // SAFETY: dlpi_phdr points at dlpi_phnum program headers of a loaded object.
        let headers = unsafe { std::slice::from_raw_parts(info.dlpi_phdr, info.dlpi_phnum as usize) };
        for h in headers {
            if h.p_type != libc::PT_LOAD || h.p_flags & libc::PF_W != 0 || h.p_memsz == 0 {
                continue;
            }
            walk.release_range(info.dlpi_addr as usize + h.p_vaddr as usize, info.dlpi_addr as usize + h.p_vaddr as usize + h.p_memsz as usize);
        }
        0
    }

    impl Walk {
        fn release_range(&mut self, start: usize, end: usize) {
            let page = self.page;
            let (start, end) = (start.next_multiple_of(page), end / page * page);
            if end <= start {
                return;
            }
            let pages = (end - start) / page;
            self.entries.resize(pages, 0);
            // SAFETY: u64 has no invalid bit patterns; the buffer is exactly pages * 8 bytes.
            let bytes = unsafe { std::slice::from_raw_parts_mut(self.entries.as_mut_ptr().cast::<u8>(), pages * 8) };
            if self.pagemap.read_exact_at(bytes, (start / page * 8) as u64).is_err() {
                return;
            }
            let mut run: Option<usize> = None;
            for i in 0..=pages {
                let e = self.entries.get(i).copied().unwrap_or(0);
                let file_page = e & PRESENT != 0 && e & FILE_OR_SHARED != 0;
                match (run, file_page) {
                    (None, true) => run = Some(i),
                    (Some(first), false) => {
                        let at = start + first * page;
                        let len = (i - first) * page;
                        // SAFETY: [at, at+len) lies inside a mapped, non-writable segment of a loaded
                        // object, and every page in it is a present file page: dropping the mapping
                        // loses nothing the file doesn't hold.
                        if unsafe { libc::madvise(at as *mut libc::c_void, len, libc::MADV_DONTNEED) } == 0 {
                            self.released += len;
                        }
                        run = None;
                    }
                    _ => {}
                }
            }
        }
    }
}

pub fn init() {
    imp::init();
}

pub fn after_startup() {
    imp::after_startup();
}

pub fn schedule() {
    imp::schedule();
}
