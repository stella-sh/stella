//! Spawn with an explicit descriptor allowlist. Command's default inheritance
//! can pass the launcher's channel (fd 3) or handles opened by platform APIs.
//! Never change process-wide descriptor flags in the multithreaded desktop.
use std::ffi::CString;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;
use std::ptr::null_mut;

pub(super) struct Worker(
    libc::pid_t,
    #[cfg(feature = "desktop")] pub(crate) crate::metal::Pool,
);

fn check(code: libc::c_int) -> io::Result<()> {
    if code == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(code))
    }
}

impl Worker {
    pub(super) fn meter(&self) -> io::Result<crate::meter::Meter> {
        Ok(crate::meter::Meter(self.0 as u32))
    }
    pub(super) fn spawn(peer: UnixStream) -> io::Result<Self> {
        let exe = CString::new(std::env::current_exe()?.as_os_str().as_bytes())?;
        let argv = [
            exe.as_ptr().cast_mut(),
            c"--webgl-worker".as_ptr().cast_mut(),
            null_mut(),
        ];
        let envp = [null_mut()];
        let mut actions = null_mut();
        let mut attr = null_mut();
        // SAFETY: all pointers and the socket are live until posix_spawn has
        // returned. Destroy each successfully initialized object on every exit.
        unsafe {
            check(libc::posix_spawn_file_actions_init(&mut actions))?;
            if let Err(e) = check(libc::posix_spawnattr_init(&mut attr)) {
                libc::posix_spawn_file_actions_destroy(&mut actions);
                return Err(e);
            }
            let result = (|| {
                check(libc::posix_spawnattr_setflags(
                    &mut attr,
                    libc::POSIX_SPAWN_CLOEXEC_DEFAULT as libc::c_short,
                ))?;
                check(libc::posix_spawn_file_actions_adddup2(
                    &mut actions,
                    peer.as_raw_fd(),
                    libc::STDIN_FILENO,
                ))?;
                for fd in [libc::STDOUT_FILENO, libc::STDERR_FILENO] {
                    check(libc::posix_spawn_file_actions_addopen(
                        &mut actions,
                        fd,
                        c"/dev/null".as_ptr(),
                        libc::O_WRONLY,
                        0,
                    ))?;
                }
                check(libc::posix_spawn_file_actions_addchdir_np(
                    &mut actions,
                    c"/".as_ptr(),
                ))?;
                #[cfg(feature = "desktop")]
                let pool = crate::metal::Pool::register(&mut attr)?;
                let mut pid = 0;
                check(libc::posix_spawn(
                    &mut pid,
                    exe.as_ptr(),
                    &actions,
                    &attr,
                    argv.as_ptr(),
                    envp.as_ptr(),
                ))?;
                Ok(Self(
                    pid,
                    #[cfg(feature = "desktop")]
                    pool,
                ))
            })();
            libc::posix_spawnattr_destroy(&mut attr);
            libc::posix_spawn_file_actions_destroy(&mut actions);
            result
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        // SAFETY: the only owner of this child and its wait status. Reap an
        // already exited worker, otherwise stop it even if a driver is stuck.
        let mut flags = libc::WNOHANG;
        loop {
            let result = unsafe { libc::waitpid(self.0, null_mut(), flags) };
            if result == 0 && flags != 0 {
                unsafe { libc::kill(self.0, libc::SIGKILL) };
                flags = 0;
            } else if result >= 0 || io::Error::last_os_error().kind() != io::ErrorKind::Interrupted
            {
                return;
            }
        }
    }
}
