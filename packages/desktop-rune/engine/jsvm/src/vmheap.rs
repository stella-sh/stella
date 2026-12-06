//! A VM generation's JS thread allocates from a mimalloc heap of its own (C, C++ and Rust alike, through the process's
//! `malloc`), and disposing the generation deletes that heap, so the pages the generation used return to the OS whole
//! instead of pinning glibc arenas a later generation only partly reuses. Threads that work for the VM in bursts (its
//! native task pool, bytecode compiles, the transpile pool) allocate from mimalloc's main heap and sweep it when they go
//! idle, so a burst leaves no fragments in the glibc arenas the engine's long-lived threads use. Every other thread
//! allocates from glibc as before (GPU drivers included); `free` hands each block back to whichever allocator owns its
//! address.
use std::cell::Cell;
use std::ffi::{CStr, c_void};
use std::sync::atomic::{AtomicPtr, Ordering};

#[repr(C)]
struct MiHeap {
    _opaque: [u8; 0],
}
#[repr(C)]
struct MiTheap {
    _opaque: [u8; 0],
}
#[repr(C)]
struct MiArea {
    blocks: *mut c_void,
    reserved: usize,
    committed: usize,
    used: usize,
    block_size: usize,
    full_block_size: usize,
    reserved1: *mut c_void,
}

type Visitor = extern "C" fn(*const MiHeap, *const MiArea, *mut c_void, usize, *mut c_void) -> bool;

unsafe extern "C" {
    fn mi_heap_new() -> *mut MiHeap;
    fn mi_heap_delete(heap: *mut MiHeap);
    fn mi_heap_collect(heap: *mut MiHeap, force: bool);
    fn mi_heap_theap(heap: *mut MiHeap) -> *mut MiTheap;
    fn mi_theap_set_default(theap: *mut MiTheap) -> *mut MiTheap;
    fn mi_heap_visit_blocks(heap: *mut MiHeap, visit_blocks: bool, visitor: Visitor, arg: *mut c_void) -> bool;
    fn mi_heap_visit_abandoned_blocks(heap: *mut MiHeap, visit_blocks: bool, visitor: Visitor, arg: *mut c_void) -> bool;
    fn mi_heap_main() -> *mut MiHeap;
    fn mi_process_info(
        elapsed: *mut usize,
        user: *mut usize,
        system: *mut usize,
        rss: *mut usize,
        peak_rss: *mut usize,
        commit: *mut usize,
        peak_commit: *mut usize,
        faults: *mut usize,
    );
    fn mi_malloc(size: usize) -> *mut c_void;
    fn mi_calloc(count: usize, size: usize) -> *mut c_void;
    fn mi_realloc(p: *mut c_void, size: usize) -> *mut c_void;
    fn mi_free(p: *mut c_void);
    fn mi_malloc_aligned(size: usize, alignment: usize) -> *mut c_void;
    fn mi_usable_size(p: *const c_void) -> usize;
    fn mi_is_in_heap_region(p: *const c_void) -> bool;
    fn mi_collect(force: bool);
    fn mi_on_thread_idle();
    fn mi_on_thread_idle_pending() -> bool;
    fn mi_thread_done();
    fn __libc_malloc(size: usize) -> *mut c_void;
    fn __libc_calloc(count: usize, size: usize) -> *mut c_void;
    fn __libc_realloc(p: *mut c_void, size: usize) -> *mut c_void;
    fn __libc_free(p: *mut c_void);
    fn __libc_memalign(alignment: usize, size: usize) -> *mut c_void;
    fn __libc_valloc(size: usize) -> *mut c_void;
    fn __libc_pvalloc(size: usize) -> *mut c_void;
}

thread_local! {
    static BOUND: Cell<bool> = const { Cell::new(false) };
}

#[inline(always)]
fn bound() -> bool {
    BOUND.with(Cell::get)
}

#[inline(always)]
fn owned(p: *const c_void) -> bool {
    // SAFETY: mimalloc's page map answers for any address, before or after its own initialization.
    !p.is_null() && unsafe { mi_is_in_heap_region(p) }
}

/// Runs `f` with this thread's allocations on glibc: for data the engine keeps past the generation (scene ops, carried
/// state), so a generation's heap holds only what dies with it.
pub fn outside<R>(f: impl FnOnce() -> R) -> R {
    struct Rebind(bool);
    impl Drop for Rebind {
        fn drop(&mut self) {
            BOUND.set(self.0);
        }
    }
    let _rebind = Rebind(BOUND.replace(false));
    f()
}

/// This thread works for the VM in bursts: from now on it allocates from mimalloc's main heap; `idle` when it waits.
pub fn worker() {
    BOUND.set(true);
}

/// A `worker` thread waits for its next burst: it gives up its pages (mimalloc abandons them), so the blocks other threads
/// free into them later, as a VM generation's teardown does, release them at once instead of waiting for this thread's
/// next sweep. Its next allocation sets it up again.
pub fn idle() {
    // SAFETY: the calling thread allocates nothing while mimalloc tears its thread state down, and mimalloc supports a thread
    // allocating again after `mi_thread_done`.
    unsafe { mi_thread_done() };
}

/// The heap of the generation running on this thread; `end` deletes it.
pub struct Generation {
    heap: *mut MiHeap,
    previous: *mut MiTheap,
}

/// What a generation's heap still held when it was deleted (moved to mimalloc's main heap, so nothing dangles).
#[derive(Clone, Copy, Debug, Default)]
pub struct Outlived {
    pub blocks: usize,
    pub bytes: usize,
    pub committed: usize,
    pub pages: usize,
}

impl Generation {
    /// Binds this thread's allocations to a fresh heap until `end`.
    pub fn begin() -> Generation {
        // SAFETY: a new heap is ours alone; its theap belongs to this thread, which becomes its only allocating thread.
        unsafe {
            let heap = mi_heap_new();
            let previous = mi_theap_set_default(mi_heap_theap(heap));
            BOUND.set(true);
            Generation { heap, previous }
        }
    }

    /// Unbinds the thread and deletes the heap: its empty pages go back to the OS, and blocks something still holds move to
    /// the main heap. Only this thread allocated from the heap, and it no longer does.
    pub fn end(self, census: bool) -> Option<Outlived> {
        BOUND.set(false);
        let mut outlived = Outlived::default();
        // SAFETY: `previous` is the theap this thread used before `begin`; no other thread allocates from `heap`. The census
        // walks the heap's pages while other threads may free into them, so it only runs when asked for.
        unsafe {
            mi_heap_collect(self.heap, true);
            mi_theap_set_default(self.previous);
            if census {
                mi_heap_visit_blocks(self.heap, false, count_area, (&mut outlived as *mut Outlived).cast());
            }
            mi_heap_delete(self.heap);
            mi_collect(true);
        }
        census.then_some(outlived)
    }
}

/// What mimalloc holds while no generation runs: (the main heap's pages in use by threads, its abandoned pages, the bytes
/// mimalloc has committed). Walks pages other threads own, so only for a census while they are idle.
pub fn dormant_census() -> (Outlived, Outlived, usize) {
    let (mut owned, mut abandoned) = (Outlived::default(), Outlived::default());
    let mut commit = 0usize;
    let mut unused = 0usize;
    // SAFETY: a census on the dormant JS thread; the visitors only read the areas mimalloc hands them.
    unsafe {
        mi_heap_visit_blocks(mi_heap_main(), false, count_area, (&mut owned as *mut Outlived).cast());
        mi_heap_visit_abandoned_blocks(mi_heap_main(), false, count_area, (&mut abandoned as *mut Outlived).cast());
        mi_process_info(&mut unused, &mut unused, &mut unused, &mut unused, &mut unused, &mut commit, &mut unused, &mut unused);
    }
    (owned, abandoned, commit)
}

/// Discards the free memory around blocks that outlived their generation, in the pages they keep (also pages the heap's
/// deletion left without an owner); true while some was held back for a later call (a large page used moments ago).
pub fn sweep() -> bool {
    // SAFETY: the calling thread allocates nothing during the sweep.
    unsafe {
        mi_on_thread_idle();
        mi_on_thread_idle_pending()
    }
}

extern "C" fn count_area(_: *const MiHeap, area: *const MiArea, _: *mut c_void, _: usize, arg: *mut c_void) -> bool {
    // SAFETY: mimalloc passes a valid area, and `arg` is the `Outlived` that `end` handed in.
    let (area, out) = unsafe { (&*area, &mut *arg.cast::<Outlived>()) };
    out.blocks += area.used;
    out.bytes += area.used * area.block_size;
    out.committed += area.committed;
    out.pages += 1;
    true
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn malloc(size: usize) -> *mut c_void {
    // SAFETY: both allocators accept any size.
    unsafe { if bound() { mi_malloc(size) } else { __libc_malloc(size) } }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn calloc(count: usize, size: usize) -> *mut c_void {
    // SAFETY: both check the product for overflow.
    unsafe { if bound() { mi_calloc(count, size) } else { __libc_calloc(count, size) } }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn realloc(p: *mut c_void, size: usize) -> *mut c_void {
    if p.is_null() {
        return unsafe { malloc(size) };
    }
    // SAFETY: `p` is a live block of the allocator that owns its address.
    unsafe { if owned(p) { mi_realloc(p, size) } else { __libc_realloc(p, size) } }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn reallocarray(p: *mut c_void, count: usize, size: usize) -> *mut c_void {
    match count.checked_mul(size) {
        Some(total) => unsafe { realloc(p, total) },
        None => {
            // SAFETY: errno is thread-local.
            unsafe { *libc::__errno_location() = libc::ENOMEM };
            std::ptr::null_mut()
        }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn free(p: *mut c_void) {
    if p.is_null() {
        return;
    }
    // SAFETY: `p` is a live block of the allocator that owns its address.
    unsafe { if owned(p) { mi_free(p) } else { __libc_free(p) } }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn memalign(alignment: usize, size: usize) -> *mut c_void {
    // SAFETY: both reject alignments that are not a power of two.
    unsafe { if bound() { mi_malloc_aligned(size, alignment) } else { __libc_memalign(alignment, size) } }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn aligned_alloc(alignment: usize, size: usize) -> *mut c_void {
    unsafe { memalign(alignment, size) }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn posix_memalign(out: *mut *mut c_void, alignment: usize, size: usize) -> i32 {
    if !alignment.is_power_of_two() || !alignment.is_multiple_of(std::mem::size_of::<usize>()) {
        return libc::EINVAL;
    }
    let p = unsafe { memalign(alignment, size) };
    if p.is_null() {
        return libc::ENOMEM;
    }
    // SAFETY: POSIX requires `out` to be writable.
    unsafe { *out = p };
    0
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn valloc(size: usize) -> *mut c_void {
    // SAFETY: as `memalign`.
    unsafe { if bound() { mi_malloc_aligned(size, 4096) } else { __libc_valloc(size) } }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn pvalloc(size: usize) -> *mut c_void {
    // SAFETY: as `memalign`.
    unsafe { if bound() { mi_malloc_aligned(size.div_ceil(4096).max(1) * 4096, 4096) } else { __libc_pvalloc(size) } }
}

static GLIBC_USABLE_SIZE: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());

#[unsafe(no_mangle)]
pub unsafe extern "C" fn malloc_usable_size(p: *mut c_void) -> usize {
    if p.is_null() {
        return 0;
    }
    if owned(p) {
        // SAFETY: `p` is a live mimalloc block.
        return unsafe { mi_usable_size(p) };
    }
    let mut f = GLIBC_USABLE_SIZE.load(Ordering::Acquire);
    if f.is_null() {
        const NAME: &CStr = c"malloc_usable_size";
        // SAFETY: RTLD_NEXT finds glibc's definition behind this one.
        f = unsafe { libc::dlsym(libc::RTLD_NEXT, NAME.as_ptr()) };
        GLIBC_USABLE_SIZE.store(f, Ordering::Release);
    }
    // SAFETY: glibc's malloc_usable_size, on a block glibc owns.
    unsafe { std::mem::transmute::<*mut c_void, unsafe extern "C" fn(*mut c_void) -> usize>(f)(p) }
}