use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};

type JobFn = unsafe fn(*const (), usize, usize);

struct Shared {
    n_threads: usize,
    epoch: AtomicUsize,
    active: AtomicUsize,
    job_fn: AtomicPtr<()>,
    job_ctx: AtomicPtr<()>,
    shutdown: AtomicBool,
    failed: AtomicBool,
    park_mu: Mutex<usize>,
    park_cv: Condvar,
    parked: AtomicUsize,
}

pub struct ThreadPool {
    dispatch_lock: Mutex<()>,
    shared: Arc<Shared>,
    workers: Vec<JoinHandle<()>>,
}

pub fn default_thread_count() -> usize {
    if let Ok(val) = std::env::var("STELLA_COHERE_THREADS") {
        if let Ok(n) = val.parse::<usize>() {
            if n >= 1 {
                return n.min(32);
            }
        }
    }
    let logical = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    if logical > 16 {
        (logical / 2).min(16)
    } else if logical >= 10 {
        (logical - 2).min(8)
    } else {
        logical.max(1)
    }
}

impl ThreadPool {
    pub fn new(n_threads: usize) -> Self {
        let n_threads = n_threads.max(1);
        let shared = Arc::new(Shared {
            n_threads,
            epoch: AtomicUsize::new(0),
            active: AtomicUsize::new(0),
            job_fn: AtomicPtr::new(std::ptr::null_mut()),
            job_ctx: AtomicPtr::new(std::ptr::null_mut()),
            shutdown: AtomicBool::new(false),
            failed: AtomicBool::new(false),
            park_mu: Mutex::new(0),
            park_cv: Condvar::new(),
            parked: AtomicUsize::new(0),
        });

        let mut workers = Vec::with_capacity(n_threads.saturating_sub(1));
        for tid in 1..n_threads {
            let s = Arc::clone(&shared);
            workers.push(thread::spawn(move || worker_loop(s, tid)));
        }

        Self {
            dispatch_lock: Mutex::new(()),
            shared,
            workers,
        }
    }

    pub fn num_threads(&self) -> usize {
        self.shared.n_threads
    }

    pub fn run_workers<F>(&self, f: F)
    where
        F: Fn(usize, usize) + Sync,
    {
        let n = self.shared.n_threads;
        if n <= 1 {
            f(0, 1);
            return;
        }
        let guard = self.dispatch_lock.lock().unwrap();

        unsafe fn trampoline<F: Fn(usize, usize) + Sync>(
            ctx: *const (),
            tid: usize,
            n_threads: usize,
        ) {
            let f = unsafe { &*(ctx as *const F) };
            f(tid, n_threads);
        }

        let fn_ptr: JobFn = trampoline::<F>;
        self.shared
            .job_fn
            .store(fn_ptr as *mut (), Ordering::Relaxed);
        self.shared
            .job_ctx
            .store((&f as *const F) as *mut (), Ordering::Relaxed);
        self.shared.active.store(n - 1, Ordering::Release);

        // Either we observe the parked worker or it observes the new epoch.
        let next_epoch = self.shared.epoch.fetch_add(1, Ordering::SeqCst) + 1;

        if self.shared.parked.load(Ordering::SeqCst) > 0 {
            let mut mu = self.shared.park_mu.lock().unwrap();
            *mu = next_epoch;
            self.shared.park_cv.notify_all();
        }

        // Workers borrow f from this stack frame. Never unwind before they finish.
        let result = catch_unwind(AssertUnwindSafe(|| f(0, n)));

        // Wait for workers
        let mut spins = 0u32;
        while self.shared.active.load(Ordering::Acquire) != 0 {
            if spins < 2048 {
                std::hint::spin_loop();
                spins += 1;
            } else {
                thread::yield_now();
            }
        }
        let failed = self.shared.failed.swap(false, Ordering::AcqRel);
        drop(guard);
        if let Err(error) = result {
            std::panic::resume_unwind(error);
        }
        assert!(!failed, "dictation worker failed");
    }

    pub fn parallel_for_chunks<F>(&self, total: usize, min_chunk: usize, f: F)
    where
        F: Fn(usize, usize) + Sync,
    {
        if total == 0 {
            return;
        }
        let n = self.shared.n_threads;
        if n <= 1 || total <= min_chunk {
            f(0, total);
            return;
        }
        let next = AtomicUsize::new(0);
        let chunk = (total / (n * 4)).max(min_chunk);
        self.run_workers(|_, _| {
            loop {
                let start = next.fetch_add(chunk, Ordering::Relaxed);
                if start >= total {
                    break;
                }
                let end = (start + chunk).min(total);
                f(start, end);
            }
        });
    }
}

fn worker_loop(s: Arc<Shared>, tid: usize) {
    let mut last_epoch = 0usize;
    loop {
        let mut spins = 0u32;
        let cur = loop {
            let e = s.epoch.load(Ordering::Acquire);
            if e != last_epoch {
                break e;
            }
            if s.shutdown.load(Ordering::Acquire) {
                return;
            }
            if spins < 8192 {
                std::hint::spin_loop();
                spins += 1;
            } else {
                s.parked.fetch_add(1, Ordering::SeqCst);
                let mut mu = s.park_mu.lock().unwrap();
                while s.epoch.load(Ordering::SeqCst) == last_epoch
                    && !s.shutdown.load(Ordering::Acquire)
                {
                    mu = s.park_cv.wait(mu).unwrap();
                }
                s.parked.fetch_sub(1, Ordering::AcqRel);
                if s.shutdown.load(Ordering::Acquire) {
                    return;
                }
                break s.epoch.load(Ordering::Acquire);
            }
        };
        last_epoch = cur;
        let fn_ptr = s.job_fn.load(Ordering::Acquire);
        let ctx = s.job_ctx.load(Ordering::Acquire);
        if !fn_ptr.is_null() {
            let job: JobFn = unsafe { std::mem::transmute(fn_ptr) };
            if catch_unwind(AssertUnwindSafe(|| unsafe { job(ctx, tid, s.n_threads) })).is_err() {
                s.failed.store(true, Ordering::Release);
            }
        }
        s.active.fetch_sub(1, Ordering::Release);
    }
}

impl Drop for ThreadPool {
    fn drop(&mut self) {
        self.shared.shutdown.store(true, Ordering::Release);
        {
            let _mu = self.shared.park_mu.lock().unwrap();
            self.shared.park_cv.notify_all();
        }
        for w in self.workers.drain(..) {
            let _ = w.join();
        }
    }
}
