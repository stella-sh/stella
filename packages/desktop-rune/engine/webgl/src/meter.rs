//! How much CPU time a graphics process has used: one that works on a long shader compile is busy, a hung one is not.
use std::time::Duration;

#[cfg(windows)]
pub(crate) struct Meter(pub(crate) std::os::windows::io::OwnedHandle);
/// The process stays unreaped, so the id its own, as long as its Worker lives.
#[cfg(unix)]
pub(crate) struct Meter(pub(crate) u32);

impl Meter {
    /// None when it can't be read.
    #[cfg(windows)]
    pub(crate) fn cpu_time(&self) -> Option<Duration> {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::{
            Foundation::{FILETIME, HANDLE},
            System::Threading::GetProcessTimes,
        };
        let [mut created, mut ended, mut kernel, mut user] = [FILETIME::default(); 4];
        // SAFETY: a live process handle and four FILETIMEs to fill.
        unsafe {
            GetProcessTimes(
                HANDLE(self.0.as_raw_handle()),
                &mut created,
                &mut ended,
                &mut kernel,
                &mut user,
            )
        }
        .ok()?;
        let ticks = |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
        Some(Duration::from_nanos((ticks(kernel) + ticks(user)) * 100))
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn cpu_time(&self) -> Option<Duration> {
        let stat = std::fs::read_to_string(format!("/proc/{}/stat", self.0)).ok()?;
        // The name before the last parenthesis may hold spaces; user and system time are fields 14 and 15 of the line.
        let mut fields = stat.rsplit_once(')')?.1.split_ascii_whitespace().skip(11);
        let ticks = fields.next()?.parse::<u64>().ok()? + fields.next()?.parse::<u64>().ok()?;
        // SAFETY: no arguments besides a constant.
        let hz = u64::try_from(unsafe { libc::sysconf(libc::_SC_CLK_TCK) }).ok()?;
        Some(Duration::from_millis(ticks * 1000 / hz.max(1)))
    }

    /// With the processes macOS compiles Metal shaders in: ours only waits for them. They may be at work for someone
    /// else, which at worst lets a hung worker go later.
    #[cfg(target_os = "macos")]
    pub(crate) fn cpu_time(&self) -> Option<Duration> {
        let mut time = used(self.0 as libc::pid_t)?;
        let mut pids = vec![0 as libc::pid_t; 4096];
        // SAFETY: the buffer and its size in bytes; the kernel fills whole ids and returns how many.
        let count = unsafe {
            libc::proc_listallpids(
                pids.as_mut_ptr().cast(),
                size_of_val(pids.as_slice()) as libc::c_int,
            )
        };
        for &pid in &pids[..usize::try_from(count).unwrap_or(0).min(pids.len())] {
            let mut name = [0u8; 64];
            // SAFETY: a live buffer of the size given.
            let n = unsafe { libc::proc_name(pid, name.as_mut_ptr().cast(), name.len() as u32) };
            if name[..usize::try_from(n).unwrap_or(0)] == *b"MTLCompilerService" {
                time += used(pid).unwrap_or_default();
            }
        }
        Some(time)
    }
}

#[cfg(target_os = "macos")]
#[allow(deprecated, reason = "libc points at another crate for the timebase; it isn't worth one")]
fn used(pid: libc::pid_t) -> Option<Duration> {
    // SAFETY: plain integers the calls fill, live throughout.
    unsafe {
        let mut usage: libc::rusage_info_v2 = std::mem::zeroed();
        if libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, (&raw mut usage).cast()) != 0 {
            return None;
        }
        let mut base: libc::mach_timebase_info = std::mem::zeroed();
        libc::mach_timebase_info(&mut base);
        let ticks = u128::from(usage.ri_user_time + usage.ri_system_time);
        let nanos = ticks * u128::from(base.numer) / u128::from(base.denom.max(1));
        Some(Duration::from_nanos(nanos as u64))
    }
}
