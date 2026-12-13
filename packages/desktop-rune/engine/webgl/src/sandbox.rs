//! Seatbelt for the dedicated macOS WebGL worker, not the page or the host.

use std::ffi::{CStr, c_char};
use std::mem::size_of_val;
use std::ptr;

unsafe extern "C" {
    fn sandbox_init(profile: *const c_char, flags: u64, error: *mut *mut c_char) -> i32;
    fn sandbox_free_error(error: *mut c_char);
}

/// Run in the new worker before duplicating stdin or opening ANGLE. Seatbelt
/// cannot revoke inherited file/socket capabilities. Inspect one more entry
/// than permitted so a truncated result also fails closed, without scanning
/// the entire descriptor limit (often a million on macOS).
pub fn check_inheritance() -> Result<(), String> {
    let mut fds = [libc::proc_fdinfo {
        proc_fd: -1,
        proc_fdtype: 0,
    }; 4];
    // SAFETY: PROC_PIDLISTFDS writes at most the supplied buffer size, in
    // complete proc_fdinfo records. Only query the current process.
    let bytes = unsafe {
        libc::proc_pidinfo(
            libc::getpid(),
            libc::PROC_PIDLISTFDS,
            0,
            fds.as_mut_ptr().cast(),
            size_of_val(&fds) as i32,
        )
    };
    if bytes != 3 * libc::PROC_PIDLISTFD_SIZE
        || !fds[..3].iter().all(|fd| (0..=2).contains(&fd.proc_fd))
        || !fds[..3].iter().any(|fd| {
            fd.proc_fd == libc::STDIN_FILENO && fd.proc_fdtype == libc::PROX_FDTYPE_SOCKET as u32
        })
    {
        return Err("unexpected WebGL worker descriptors".into());
    }
    Ok(())
}

// Metal already owns its device and command queue. No system.sb import: no
// paths (including shader caches), network, process creation or general IPC.
const PROFILE: &CStr = c"(version 1)
(deny default (with no-log))
(allow mach-lookup (global-name \"com.apple.MTLCompilerService\"))";

/// Call once after trusted ANGLE setup, before receiving any GL commands.
/// Launch with only the connected control socket and null stdio: Seatbelt
/// restricts new access, not the capabilities of already-open descriptors.
/// An inherited sandbox cannot be tightened with sandbox_init. Treat this as
/// a failure too: the caller must abandon this worker and use the WebView.
pub fn lock_down() -> Result<(), String> {
    let mut error = ptr::null_mut();
    // SAFETY: flags 0 selects an inline, NUL-terminated profile. The error
    // out-parameter receives either NULL or a string owned by libsandbox.
    let status = unsafe { sandbox_init(PROFILE.as_ptr(), 0, &mut error) };
    if status == 0 {
        return Ok(());
    }
    let reason = if error.is_null() {
        std::io::Error::last_os_error().to_string()
    } else {
        // SAFETY: copy the returned C string before releasing it exactly once.
        unsafe {
            let reason = CStr::from_ptr(error).to_string_lossy().into_owned();
            sandbox_free_error(error);
            reason
        }
    };
    Err(format!("WebGL worker sandbox: {reason}"))
}
