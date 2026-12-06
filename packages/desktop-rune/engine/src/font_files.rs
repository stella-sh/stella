/// Font files the engine registers with Rune. On Unix a font is mapped from a copy under the
/// launcher's cache, named by the source's path, size and modification time, so its pages are
/// file-backed (released when idle, read back on demand) instead of heap. The copy is never
/// written again once in place: a mapped file that shrinks underneath its mapping faults the process.
use rune::text::FontBytes;

pub fn load(path: &str) -> std::io::Result<FontBytes> {
    #[cfg(unix)]
    if let Some(mapped) = mapped::load(path) {
        return Ok(mapped);
    }
    std::fs::read(path).map(FontBytes::from)
}

#[cfg(unix)]
pub use mapped::each_range;

#[cfg(unix)]
mod mapped {
    use rune::text::FontBytes;
    use std::hash::{Hash, Hasher};
    use std::os::unix::fs::MetadataExt;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    static RANGES: Mutex<Vec<(usize, usize)>> = Mutex::new(Vec::new());

    struct Mapping {
        at: *const u8,
        len: usize,
    }

    // SAFETY: the mapping is read-only and lives until Drop; any thread may read it.
    unsafe impl Send for Mapping {}
    unsafe impl Sync for Mapping {}

    impl AsRef<[u8]> for Mapping {
        fn as_ref(&self) -> &[u8] {
            // SAFETY: [at, at+len) is a live read-only mapping owned by self.
            unsafe { std::slice::from_raw_parts(self.at, self.len) }
        }
    }

    impl Drop for Mapping {
        fn drop(&mut self) {
            let mut ranges = RANGES.lock().unwrap_or_else(|e| e.into_inner());
            ranges.retain(|&(start, _)| start != self.at as usize);
            // SAFETY: unmapped once, under the lock each_range holds while it advises these pages.
            unsafe { libc::munmap(self.at as *mut libc::c_void, self.len) };
        }
    }

    pub fn load(path: &str) -> Option<FontBytes> {
        let meta = std::fs::metadata(path).ok()?;
        if meta.len() == 0 {
            return None;
        }
        let dir = crate::launcher_root()?.join("cache").join("fonts");
        let mut key = std::collections::hash_map::DefaultHasher::new();
        (path, meta.len(), meta.mtime(), meta.mtime_nsec(), meta.ino()).hash(&mut key);
        let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("font");
        let copy = dir.join(format!("{:016x}.{ext}", key.finish()));
        if std::fs::metadata(&copy).map(|m| m.len()).ok() != Some(meta.len()) {
            write_copy(path, &dir, &copy)?;
        }
        map(&copy)
    }

    fn write_copy(path: &str, dir: &Path, copy: &PathBuf) -> Option<()> {
        std::fs::create_dir_all(dir).ok()?;
        let tmp = copy.with_extension(format!("tmp{}", std::process::id()));
        std::fs::copy(path, &tmp).ok()?;
        std::fs::rename(&tmp, copy).ok().or_else(|| {
            let _ = std::fs::remove_file(&tmp);
            None
        })
    }

    fn map(copy: &Path) -> Option<FontBytes> {
        use std::os::fd::AsRawFd;
        let file = std::fs::File::open(copy).ok()?;
        let len = usize::try_from(file.metadata().ok()?.len()).ok()?;
        // SAFETY: a private read-only mapping of a whole regular file; the fd may close after mmap.
        let at = unsafe { libc::mmap(std::ptr::null_mut(), len, libc::PROT_READ, libc::MAP_PRIVATE, file.as_raw_fd(), 0) };
        if at == libc::MAP_FAILED {
            return None;
        }
        RANGES.lock().unwrap_or_else(|e| e.into_inner()).push((at as usize, len));
        Some(FontBytes::shared(Arc::new(Mapping { at: at as *const u8, len })))
    }

    /// Calls `f` with each mapped font's address range while no mapping can be unmapped.
    pub fn each_range(mut f: impl FnMut(usize, usize)) {
        let ranges = RANGES.lock().unwrap_or_else(|e| e.into_inner());
        for &(start, len) in ranges.iter() {
            f(start, start + len);
        }
    }
}