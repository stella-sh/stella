//! Linux GPU workers inherit only the connected control socket and null stdio.
use std::os::fd::OwnedFd;
use std::{
    io,
    os::unix::{net::UnixStream, process::CommandExt},
    process::{Child, Command, Stdio},
};

pub(crate) struct Worker {
    child: Child,
    #[cfg(feature = "desktop")]
    pub(crate) slots: crate::backend::Slots,
}
impl Worker {
    pub(crate) fn meter(&self) -> io::Result<crate::meter::Meter> {
        Ok(crate::meter::Meter(self.child.id()))
    }
    pub(crate) fn spawn(peer: UnixStream) -> io::Result<Self> {
        let mut cmd = Command::new(std::env::current_exe()?);
        cmd.arg("--webgl-worker")
            .current_dir("/")
            .env_clear()
            .env("__GL_SHADER_DISK_CACHE", "0")
            .env("MESA_SHADER_CACHE_DISABLE", "true")
            .stdin(Stdio::from(OwnedFd::from(peer)))
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // SAFETY: only async-signal-safe operations after fork. Leave Command's
        // error-reporting pipe available until exec; never touch the host table.
        unsafe {
            cmd.pre_exec(|| {
                if libc::syscall(
                    libc::SYS_close_range,
                    3u32,
                    u32::MAX,
                    libc::CLOSE_RANGE_CLOEXEC,
                ) != 0
                {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        Ok(Self {
            child: cmd.spawn()?,
            #[cfg(feature = "desktop")]
            slots: Default::default(),
        })
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
