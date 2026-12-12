//! launcher.log: one line per event, "<ISO time> <message>", also on stderr; trimmed to its last 1 MB past 5 MB.
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::Mutex;

static LOG: Mutex<Option<File>> = Mutex::new(None);
const MAX_BYTES: u64 = 5 << 20;
const KEEP_BYTES: u64 = 1 << 20;

pub fn trim(path: &Path) {
    let Ok(meta) = fs::metadata(path) else { return };
    if meta.len() <= MAX_BYTES {
        return;
    }
    let Ok(mut f) = File::open(path) else { return };
    let mut tail = Vec::new();
    if f.seek(SeekFrom::End(-(KEEP_BYTES as i64))).is_err() || f.read_to_end(&mut tail).is_err() {
        return;
    }
    let start = tail.iter().position(|&b| b == b'\n').map(|i| i + 1).unwrap_or(0);
    let _ = crate::util::durable_write(path, &tail[start..]);
}

pub fn open(path: &Path) {
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    trim(path);
    let file = OpenOptions::new().create(true).append(true).open(path).ok();
    #[cfg(unix)]
    if let Some(f) = &file {
        use std::os::unix::io::AsRawFd;
        unsafe { libc::fcntl(f.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
    }
    *LOG.lock().unwrap() = file;
}

pub fn write(message: &str) {
    let line = format!("{} {}\n", crate::util::iso_now(), message);
    let mut guard = LOG.lock().unwrap();
    if let Some(f) = guard.as_mut() {
        let _ = f.write_all(line.as_bytes());
    }
    let _ = std::io::stderr().write_all(line.as_bytes());
}

#[macro_export]
macro_rules! log {
    ($($arg:tt)*) => { $crate::log::write(&format!($($arg)*)) };
}