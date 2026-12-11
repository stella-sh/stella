//! Low-latency spin-barrier thread pool with dynamic atomic work-stealing.
//!
//! Designed specifically for Conformer inference on both symmetric desktop CPUs (AMD Zen 5)
//! and hybrid P-core + E-core laptops (Intel Core Ultra / 12th-14th gen):
//! - Short spin window before parking eliminates ~30-50 us OS futex latency across ~150 barriers/clip.
//! - Dynamic atomic tile stealing keeps P-cores fed without waiting on slower E-cores.

use std::any::Any;
use std::cell::Cell;
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};

type JobFn = unsafe fn(*const (), usize);

thread_local! {
    /// Address of the `Shared` allocation currently executing a job on this thread (0 if none),
    /// used to prevent reentrant deadlocks on the same `ThreadPool`.
    static ACTIVE_POOL: Cell<usize> = const { Cell::new(0) };
}

struct ActivePoolGuard {
    prev: usize,
}

impl ActivePoolGuard {
    fn enter(pool_id: usize) -> Self {
        let prev = ACTIVE_POOL.with(|c| {
            let p = c.get();
            c.set(pool_id);
            p
        });
        Self { prev }
    }
}

impl Drop for ActivePoolGuard {
    fn drop(&mut self) {
        ACTIVE_POOL.with(|c| c.set(self.prev));
    }
}

struct Shared {
    n_threads: usize,
    /// Generation counter incremented on each dispatch.
    epoch: AtomicUsize,
    /// Number of workers that have finished the current generation.
    done_count: AtomicUsize,
    /// Current work function and context pointer.
    job_fn: AtomicPtr<()>,
    job_ctx: AtomicPtr<()>,
    /// First panic payload captured by any worker during the current dispatch.
    has_worker_panic: AtomicBool,
    worker_panic: Mutex<Option<Box<dyn Any + Send>>>,
    /// Shutdown signal.
    shutdown: AtomicBool,
    /// Fallback condvar when workers sleep after spin timeout.
    park_mu: Mutex<usize>,
    park_cv: Condvar,
    /// Number of currently parked workers.
    parked: AtomicUsize,
}

pub struct ThreadPool {
    /// Serializes concurrent callers to `broadcast` so only one job is ever in flight.
    dispatch_lock: Mutex<()>,
    shared: Arc<Shared>,
    workers: Vec<JoinHandle<()>>,
}

/// Detect recommended physical-core thread count for CPU inference.
pub fn default_thread_count() -> usize {
    if let Ok(val) = std::env::var("STELLA_PHONON_THREADS") {
        if let Ok(n) = val.parse::<usize>() {
            if n >= 1 {
                return n.min(32);
            }
        }
    }
    let logical = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);

    #[cfg(target_os = "linux")]
    {
        if let Some(phys) = detect_linux_compute_physical_cores() {
            // Physical cores on the L3 compute tile avoid SMT contention and SoC LP-E stalls.
            return phys.clamp(1, 16);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(phys) = detect_windows_compute_physical_cores() {
            return phys.clamp(1, 16);
        }
    }

    // Fallback: avoid SMT oversubscription and cap at 16.
    if logical > 16 {
        (logical / 2).min(16)
    } else if logical >= 10 {
        (logical - 2).min(12)
    } else {
        logical.max(1)
    }
}

#[cfg(target_os = "linux")]
fn detect_linux_compute_physical_cores() -> Option<usize> {
    use std::collections::HashSet;
    use std::fs;
    let mut l3_cores = HashSet::new();
    let mut all_cores = HashSet::new();
    let entries = fs::read_dir("/sys/devices/system/cpu").ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let s = name.to_string_lossy();
        if let Some(rest) = s.strip_prefix("cpu") {
            if rest.chars().all(|c| c.is_ascii_digit()) && !rest.is_empty() {
                let p = entry.path().join("topology");
                let core_id = fs::read_to_string(p.join("core_id")).ok()?;
                let pkg_id = fs::read_to_string(p.join("physical_package_id")).ok()?;
                let key = (pkg_id.trim().to_string(), core_id.trim().to_string());
                all_cores.insert(key.clone());
                // Check if this CPU is connected to an L3 cache (excludes off-tile LP-E cores on hybrid CPUs).
                let cache_dir = entry.path().join("cache");
                if let Ok(caches) = fs::read_dir(&cache_dir) {
                    for c in caches.flatten() {
                        if let Ok(lvl) = fs::read_to_string(c.path().join("level")) {
                            if lvl.trim() == "3" {
                                l3_cores.insert(key.clone());
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
    if !l3_cores.is_empty() {
        Some(l3_cores.len())
    } else if !all_cores.is_empty() {
        Some(all_cores.len())
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn detect_windows_compute_physical_cores() -> Option<usize> {
    // Query Windows GetLogicalProcessorInformationEx (zero external crate deps):
    // 1. RelationCache (2): union KAFFINITY masks of all Level-3 caches (compute tile P+E cores;
    //    excludes SoC-tile LP-E cores on Intel Meteor/Arrow/Lunar Lake which lack L3).
    // 2. RelationProcessorCore (0): count distinct physical cores overlapping that L3 mask.
    const RELATION_PROCESSOR_CORE: u32 = 0;
    const RELATION_CACHE: u32 = 2;

    unsafe extern "system" {
        fn GetLogicalProcessorInformationEx(
            relationship_type: u32,
            buffer: *mut u8,
            returned_length: *mut u32,
        ) -> i32;
    }

    fn query(rel: u32) -> Option<Vec<u8>> {
        let mut len: u32 = 0;
        unsafe {
            GetLogicalProcessorInformationEx(rel, std::ptr::null_mut(), &mut len);
        }
        if len == 0 {
            return None;
        }
        let mut buf = vec![0u8; len as usize];
        let ok = unsafe { GetLogicalProcessorInformationEx(rel, buf.as_mut_ptr(), &mut len) };
        if ok == 0 {
            return None;
        }
        buf.truncate(len as usize);
        Some(buf)
    }

    // Collect L3 cache affinity mask per processor group (group -> mask).
    let mut l3_masks: std::collections::HashMap<u16, usize> = std::collections::HashMap::new();
    if let Some(cbuf) = query(RELATION_CACHE) {
        let mut off = 0usize;
        while off + 8 <= cbuf.len() {
            let rel = u32::from_le_bytes(cbuf[off..off + 4].try_into().ok()?);
            let sz = u32::from_le_bytes(cbuf[off + 4..off + 8].try_into().ok()?) as usize;
            if sz < 48 || off + sz > cbuf.len() {
                break;
            }
            if rel == RELATION_CACHE {
                // SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX header is 8 bytes (Relationship: u32, Size: u32).
                // CACHE_RELATIONSHIP starts at off + 8:
                //   +0: Level (u8)
                //   +1: Associativity (u8)
                //   +2: LineSize (u16)
                //   +4: CacheSize (u32)
                //   +8: Type (u32)
                //   +12..30: Reserved[18] + GroupCount (u16 at +30)
                //   +32: GroupMask (GROUP_AFFINITY: Mask usize + Group u16 + Reserved[3] u16)
                let level = cbuf[off + 8];
                if level == 3 {
                    let gcount = u16::from_le_bytes(cbuf[off + 8 + 30..off + 8 + 32].try_into().ok()?) as usize;
                    let n_groups = gcount.max(1);
                    let mask_sz = std::mem::size_of::<usize>();
                    let ga_sz = mask_sz + 8; // Mask + Group(2) + Reserved(6)
                    for g in 0..n_groups {
                        let goff = off + 8 + 32 + g * ga_sz;
                        if goff + ga_sz > off + sz {
                            break;
                        }
                        let mask = if mask_sz == 8 {
                            u64::from_le_bytes(cbuf[goff..goff + 8].try_into().ok()?) as usize
                        } else {
                            u32::from_le_bytes(cbuf[goff..goff + 4].try_into().ok()?) as usize
                        };
                        let group = u16::from_le_bytes(cbuf[goff + mask_sz..goff + mask_sz + 2].try_into().ok()?);
                        *l3_masks.entry(group).or_insert(0) |= mask;
                    }
                }
            }
            off += sz;
        }
    }

    let pbuf = query(RELATION_PROCESSOR_CORE)?;
    let mut l3_phys = 0usize;
    let mut all_phys = 0usize;
    let mut off = 0usize;
    let mask_sz = std::mem::size_of::<usize>();
    let ga_sz = mask_sz + 8;
    while off + 8 <= pbuf.len() {
        let rel = u32::from_le_bytes(pbuf[off..off + 4].try_into().ok()?);
        let sz = u32::from_le_bytes(pbuf[off + 4..off + 8].try_into().ok()?) as usize;
        if sz < 8 + 24 + ga_sz || off + sz > pbuf.len() {
            break;
        }
        if rel == RELATION_PROCESSOR_CORE {
            all_phys += 1;
            // PROCESSOR_RELATIONSHIP starts at off + 8:
            //   +0: Flags (u8), +1: EfficiencyClass (u8), +2..22: Reserved[20], +22: GroupCount (u16)
            //   +24: GroupMask[0] (GROUP_AFFINITY)
            let goff = off + 8 + 24;
            let mask = if mask_sz == 8 {
                u64::from_le_bytes(pbuf[goff..goff + 8].try_into().ok()?) as usize
            } else {
                u32::from_le_bytes(pbuf[goff..goff + 4].try_into().ok()?) as usize
            };
            let group = u16::from_le_bytes(pbuf[goff + mask_sz..goff + mask_sz + 2].try_into().ok()?);
            if let Some(&l3m) = l3_masks.get(&group) {
                if (mask & l3m) != 0 {
                    l3_phys += 1;
                }
            }
        }
        off += sz;
    }

    if l3_phys > 0 {
        Some(l3_phys)
    } else if all_phys > 0 {
        Some(all_phys)
    } else {
        None
    }
}

impl ThreadPool {
    pub fn new(n_threads: usize) -> Self {
        let n_threads = n_threads.max(1);
        let shared = Arc::new(Shared {
            n_threads,
            epoch: AtomicUsize::new(0),
            done_count: AtomicUsize::new(0),
            job_fn: AtomicPtr::new(std::ptr::null_mut()),
            job_ctx: AtomicPtr::new(std::ptr::null_mut()),
            has_worker_panic: AtomicBool::new(false),
            worker_panic: Mutex::new(None),
            shutdown: AtomicBool::new(false),
            park_mu: Mutex::new(0),
            park_cv: Condvar::new(),
            parked: AtomicUsize::new(0),
        });

        let mut workers = Vec::with_capacity(n_threads.saturating_sub(1));
        for tid in 1..n_threads {
            let s = Arc::clone(&shared);
            let h = thread::Builder::new()
                .name(format!("phonon-w{tid}"))
                .spawn(move || worker_loop(s, tid))
                .expect("spawn phonon worker");
            workers.push(h);
        }

        Self {
            dispatch_lock: Mutex::new(()),
            shared,
            workers,
        }
    }

    #[inline]
    pub fn num_threads(&self) -> usize {
        self.shared.n_threads
    }

    #[inline]
    fn pool_id(&self) -> usize {
        Arc::as_ptr(&self.shared) as usize
    }

    #[inline]
    fn is_reentrant(&self) -> bool {
        let id = self.pool_id();
        ACTIVE_POOL.with(|c| c.get() == id)
    }

    /// Execute `f(tid)` across all `n_threads` (caller runs `tid = 0`).
    /// Blocks until all threads complete. Concurrent callers serialize cleanly,
    /// reentrant calls run sequentially on the current thread, and panics on either
    /// caller or worker threads always rendezvous before unwinding.
    pub fn broadcast<F: Fn(usize) + Sync>(&self, f: &F) {
        if self.shared.n_threads == 1 {
            f(0);
            return;
        }
        if self.is_reentrant() {
            for tid in 0..self.shared.n_threads {
                f(tid);
            }
            return;
        }

        let _dispatch_guard = self.dispatch_lock.lock().unwrap_or_else(|e| e.into_inner());

        unsafe fn trampoline<F: Fn(usize) + Sync>(ctx: *const (), tid: usize) {
            let f = unsafe { &*(ctx as *const F) };
            f(tid);
        }

        let fn_ptr = trampoline::<F> as *mut ();
        let ctx_ptr = (f as *const F) as *mut ();

        if self.shared.has_worker_panic.swap(false, Ordering::Relaxed) {
            *self.shared.worker_panic.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        self.shared.done_count.store(0, Ordering::Relaxed);
        self.shared.job_fn.store(fn_ptr, Ordering::Relaxed);
        self.shared.job_ctx.store(ctx_ptr, Ordering::Relaxed);

        // SeqCst pairs with worker_loop's `parked.fetch_add(1, SeqCst)` + `epoch.load(SeqCst)`
        // to make lost wakeups impossible without taking `park_mu` on the hot spinning path.
        let next_gen = self.shared.epoch.fetch_add(1, Ordering::SeqCst) + 1;

        if self.shared.parked.load(Ordering::SeqCst) > 0 {
            let mut g = self.shared.park_mu.lock().unwrap_or_else(|e| e.into_inner());
            *g = next_gen;
            self.shared.park_cv.notify_all();
        }

        // Caller executes tid = 0 inside catch_unwind so we ALWAYS rendezvous with workers
        // before `f` (borrowed by workers via `job_ctx`) can be dropped/unwound.
        let caller_res = {
            let _active = ActivePoolGuard::enter(self.pool_id());
            catch_unwind(AssertUnwindSafe(|| f(0)))
        };

        // Wait for all worker threads (n_threads - 1) to finish before releasing borrowed state.
        let target = self.shared.n_threads - 1;
        let mut spins = 0u32;
        while self.shared.done_count.load(Ordering::Acquire) < target {
            if spins < 2000 {
                std::hint::spin_loop();
                spins += 1;
            } else {
                thread::yield_now();
            }
        }

        // Clear raw pointers once all workers have exited the job.
        self.shared.job_fn.store(std::ptr::null_mut(), Ordering::Relaxed);
        self.shared.job_ctx.store(std::ptr::null_mut(), Ordering::Relaxed);

        let worker_err = if self.shared.has_worker_panic.load(Ordering::Acquire) {
            self.shared
                .worker_panic
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
        } else {
            None
        };

        if let Err(payload) = caller_res {
            resume_unwind(payload);
        }
        if let Some(payload) = worker_err {
            resume_unwind(payload);
        }
    }

    /// Parallel dynamic-stealing loop over `0..total` in chunks of at least `min_chunk`.
    /// Auto-scales chunk size to ~4 chunks per thread to eliminate cross-CCD atomic contention
    /// while preserving dynamic work-stealing for hybrid P-core + E-core CPUs.
    pub fn parallel_for_chunks<F: Fn(usize, usize) + Sync>(
        &self,
        total: usize,
        min_chunk: usize,
        f: F,
    ) {
        if total == 0 {
            return;
        }
        let n_t = self.shared.n_threads;
        if n_t == 1 || total <= min_chunk || self.is_reentrant() {
            f(0, total);
            return;
        }
        let target_chunks = n_t * 4;
        let chunk_size = ((total + target_chunks - 1) / target_chunks).max(min_chunk);
        let next = AtomicUsize::new(0);
        self.broadcast(&|_tid| loop {
            let start = next.fetch_add(chunk_size, Ordering::Relaxed);
            if start >= total {
                break;
            }
            let end = (start + chunk_size).min(total);
            f(start, end);
        });
    }
}

fn worker_loop(shared: Arc<Shared>, tid: usize) {
    let pool_id = Arc::as_ptr(&shared) as usize;
    let mut last_gen = 0usize;
    loop {
        // Spin briefly to catch consecutive GEMMs in a layer with <1 us latency
        let mut cur_gen = shared.epoch.load(Ordering::Acquire);
        if cur_gen == last_gen {
            let mut spins = 0u32;
            while cur_gen == last_gen && spins < 40_000 {
                std::hint::spin_loop();
                spins += 1;
                if (spins & 63) == 0 {
                    if shared.shutdown.load(Ordering::Acquire) {
                        return;
                    }
                    cur_gen = shared.epoch.load(Ordering::Acquire);
                }
            }
        }

        // If still idle, park on condvar so idle CPU usage is 0%
        while cur_gen == last_gen {
            if shared.shutdown.load(Ordering::Acquire) {
                return;
            }
            shared.parked.fetch_add(1, Ordering::SeqCst);
            {
                let mut g = shared.park_mu.lock().unwrap_or_else(|e| e.into_inner());
                cur_gen = shared.epoch.load(Ordering::SeqCst);
                while cur_gen == last_gen && !shared.shutdown.load(Ordering::Acquire) {
                    g = shared.park_cv.wait(g).unwrap_or_else(|e| e.into_inner());
                    cur_gen = shared.epoch.load(Ordering::Acquire);
                }
            }
            shared.parked.fetch_sub(1, Ordering::SeqCst);
            if shared.shutdown.load(Ordering::Acquire) {
                return;
            }
        }

        last_gen = cur_gen;
        let fn_ptr = shared.job_fn.load(Ordering::Acquire);
        let ctx_ptr = shared.job_ctx.load(Ordering::Acquire);
        let func: JobFn = unsafe { std::mem::transmute(fn_ptr) };
        let res = {
            let _active = ActivePoolGuard::enter(pool_id);
            catch_unwind(AssertUnwindSafe(|| unsafe { func(ctx_ptr, tid) }))
        };
        if let Err(payload) = res {
            let mut slot = shared.worker_panic.lock().unwrap_or_else(|e| e.into_inner());
            if slot.is_none() {
                *slot = Some(payload);
            }
            shared.has_worker_panic.store(true, Ordering::Release);
        }
        shared.done_count.fetch_add(1, Ordering::Release);
    }
}

impl Drop for ThreadPool {
    fn drop(&mut self) {
        self.shared.shutdown.store(true, Ordering::SeqCst);
        {
            let mut g = self.shared.park_mu.lock().unwrap_or_else(|e| e.into_inner());
            *g = usize::MAX;
            self.shared.park_cv.notify_all();
        }
        for w in self.workers.drain(..) {
            let _ = w.join();
        }
    }
}
