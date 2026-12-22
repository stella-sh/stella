//! Linux deny-by-default syscall policy for the ANGLE worker, not the UI.
//! Neither the dynamic loader nor GPU discovery needs to run on page input.
use libc::*;
use std::io;

pub(crate) fn check_inheritance() -> Result<(), String> {
    // The iterator holds one descriptor for /proc/self/fd itself.
    let mut count = 0;
    for entry in std::fs::read_dir("/proc/self/fd").map_err(crate::io_error)? {
        let entry = entry.map_err(crate::io_error)?;
        let fd = entry
            .file_name()
            .to_string_lossy()
            .parse::<i32>()
            .map_err(|_| "invalid worker descriptor")?;
        let name = std::fs::read_link(entry.path()).map_err(crate::io_error)?;
        let valid = match fd {
            0 => name.to_string_lossy().starts_with("socket:["),
            1 | 2 => name == std::path::Path::new("/dev/null"),
            _ => name == std::path::Path::new(&format!("/proc/{}/fd", std::process::id())),
        };
        if !valid {
            return Err("unexpected worker descriptor".into());
        }
        count += 1;
    }
    if count != 4 {
        return Err("unexpected worker descriptor count".into());
    }
    // SAFETY: process-local, monotonic policy prior to driver thread creation.
    if unsafe { prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    // Vulkan loaders can otherwise leave e.g. a system D-Bus socket open
    // before the final policy. Block socket creation from bootstrap onward.
    install(&mut [
        load(4),
        eq(ARCH, 1, 0),
        ret(SECCOMP_RET_KILL_PROCESS),
        load(0),
        eq(SYS_socket as u32, 0, 1),
        ret(SECCOMP_RET_ERRNO | EPERM as u32),
        eq(SYS_socketpair as u32, 0, 1),
        ret(SECCOMP_RET_ERRNO | EPERM as u32),
        ret(SECCOMP_RET_ALLOW),
    ])
}

#[cfg(target_arch = "x86_64")]
const ARCH: u32 = 0xc000003e;
#[cfg(target_arch = "aarch64")]
const ARCH: u32 = 0xc00000b7;

fn ins(code: u32, k: u32, jt: u8, jf: u8) -> sock_filter {
    sock_filter {
        code: code as u16,
        k,
        jt,
        jf,
    }
}
fn ret(v: u32) -> sock_filter {
    ins(BPF_RET | BPF_K, v, 0, 0)
}
fn eq(v: u32, jt: u8, jf: u8) -> sock_filter {
    ins(BPF_JMP | BPF_JEQ | BPF_K, v, jt, jf)
}
fn load(offset: u32) -> sock_filter {
    ins(BPF_LD | BPF_W | BPF_ABS, offset, 0, 0)
}

// The NVIDIA Vulkan ICD reopens the control/device nodes on allocation. Only
// permit this if Landlock can confine every existing driver thread atomically.
// Other ICDs keep their existing device fds and need no open syscall at all.
fn nvidia_reopen() -> Result<bool, String> {
    use std::collections::BTreeSet;
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::{ffi::OsStrExt, fs::FileTypeExt};
    let mut nodes = BTreeSet::new();
    for fd in std::fs::read_dir("/proc/self/fd").map_err(crate::io_error)? {
        let Ok(path) = std::fs::read_link(fd.map_err(crate::io_error)?.path()) else {
            continue;
        };
        let Some(name) = path.to_str().and_then(|s| s.strip_prefix("/dev/nvidia")) else {
            continue;
        };
        if name == "ctl" || (!name.is_empty() && name.bytes().all(|c| c.is_ascii_digit())) {
            nodes.insert(path);
        }
    }
    if nodes.is_empty() {
        return Ok(false);
    }
    #[repr(C, packed)]
    struct PathRule {
        allowed_access: u64,
        parent_fd: i32,
    }
    const HANDLED: u64 = (1 << 16) - 1; // FS_EXECUTE through FS_IOCTL_DEV
    const DEVICE: u64 = (1 << 1) | (1 << 2) | (1 << 15); // write, read, ioctl
    const TSYNC: u32 = 1 << 3;
    let fail = || {
        format!(
            "NVIDIA worker requires Landlock TSYNC: {}",
            io::Error::last_os_error()
        )
    };
    // SAFETY: Linux UAPI ruleset (first 8 bytes), PATH_BENEATH on individual
    // character devices, never directories. No pathname is supplied by a page.
    unsafe {
        let fd = syscall(SYS_landlock_create_ruleset, &HANDLED, 8usize, 0u32);
        if fd < 0 {
            return Err(fail());
        }
        let rules = OwnedFd::from_raw_fd(fd as i32);
        for path in nodes {
            let name = CString::new(path.as_os_str().as_bytes()).map_err(|_| "invalid device")?;
            let fd = open(name.as_ptr(), O_PATH | O_CLOEXEC | O_NOFOLLOW);
            if fd < 0 {
                return Err(fail());
            }
            let file = std::fs::File::from_raw_fd(fd);
            if !file
                .metadata()
                .map_err(crate::io_error)?
                .file_type()
                .is_char_device()
            {
                return Err("invalid GPU node".into());
            }
            let rule = PathRule {
                allowed_access: DEVICE,
                parent_fd: file.as_raw_fd(),
            };
            if syscall(SYS_landlock_add_rule, rules.as_raw_fd(), 1u32, &rule, 0u32) != 0 {
                return Err(fail());
            }
        }
        if syscall(SYS_landlock_restrict_self, rules.as_raw_fd(), TSYNC) != 0 {
            return Err(fail());
        }
    }
    Ok(true)
}
pub(crate) fn lock_down() -> Result<(), String> {
    // Fixed-width seccomp_data: nr@0, arch@4, args[0]@16. No general file opens,
    // socket/connect, filesystem mutation, exec, new processes, ptrace,
    // io_uring or descriptor acquisition except host-sent handles on our IPC.
    let mut filter = vec![
        load(4),
        eq(ARCH, 1, 0),
        ret(SECCOMP_RET_KILL_PROCESS),
        load(0),
    ];
    for &nr in &[
        SYS_read,
        SYS_readv,
        SYS_write,
        SYS_writev,
        SYS_close,
        SYS_dup,
        SYS_fcntl,
        SYS_fstat,
        SYS_recvfrom,
        SYS_recvmsg,
        SYS_sendto,
        SYS_sendmsg,
        SYS_shutdown,
        SYS_ioctl,
        SYS_ppoll,
        SYS_epoll_pwait,
        SYS_epoll_ctl,
        SYS_epoll_create1,
        SYS_eventfd2,
        SYS_brk,
        SYS_mmap,
        SYS_munmap,
        SYS_mremap,
        SYS_mprotect,
        SYS_madvise,
        SYS_rt_sigaction,
        SYS_rt_sigprocmask,
        SYS_rt_sigreturn,
        SYS_sigaltstack,
        SYS_getpid,
        SYS_gettid,
        SYS_getuid,
        SYS_geteuid,
        SYS_getgid,
        SYS_getegid,
        SYS_futex,
        // How the kernel resumes a timed wait after a stop, a frozen process group, system sleep, or
        // Landlock's own TSYNC. Refusing it returns EPERM from the wait, and glibc aborts the worker.
        SYS_restart_syscall,
        SYS_set_tid_address,
        SYS_set_robust_list,
        SYS_rseq,
        SYS_clock_gettime,
        SYS_clock_nanosleep,
        SYS_nanosleep,
        SYS_gettimeofday,
        SYS_sched_yield,
        SYS_sched_getaffinity,
        SYS_getrandom,
        SYS_exit,
        SYS_exit_group,
        #[cfg(target_arch = "x86_64")]
        SYS_poll,
        #[cfg(target_arch = "x86_64")]
        SYS_epoll_wait,
        #[cfg(target_arch = "x86_64")]
        SYS_time,
    ] {
        filter.extend([eq(nr as u32, 0, 1), ret(SECCOMP_RET_ALLOW)]);
    }
    if nvidia_reopen()? {
        // Landlock checks the node itself; exact flags also rule out O_PATH,
        // creation and truncation. seccomp_data.args[2] starts at byte 32.
        filter.extend([
            eq(SYS_openat as u32, 0, 4),
            load(32),
            eq((O_RDWR | O_CLOEXEC) as u32, 0, 1),
            ret(SECCOMP_RET_ALLOW),
            ret(SECCOMP_RET_ERRNO | EPERM as u32),
        ]);
    }
    // glibc can start shader-compiler threads. clone3's pointer argument is
    // opaque to BPF; force its legacy clone fallback, then require pthread's
    // exact shared-process flags. All new threads inherit this same policy.
    let pthread = CLONE_VM
        | CLONE_FS
        | CLONE_FILES
        | CLONE_SIGHAND
        | CLONE_THREAD
        | CLONE_SYSVSEM
        | CLONE_SETTLS
        | CLONE_PARENT_SETTID
        | CLONE_CHILD_CLEARTID;
    filter.extend([
        eq(SYS_clone3 as u32, 0, 1),
        ret(SECCOMP_RET_ERRNO | ENOSYS as u32),
        eq(SYS_clone as u32, 0, 3),
        load(16),
        eq(pthread as u32, 0, 1),
        ret(SECCOMP_RET_ALLOW),
        ret(SECCOMP_RET_ERRNO | EPERM as u32),
    ]);
    install(&mut filter)
}

fn install(filter: &mut [sock_filter]) -> Result<(), String> {
    let program = sock_fprog {
        len: filter.len() as u16,
        filter: filter.as_mut_ptr(),
    };
    // SAFETY: valid BPF array for the duration of seccomp. Require TSYNC:
    // ANGLE and the ICD have already started threads. A nonzero return may
    // also be an unsynchronizable thread ID; both cases are terminal.
    if unsafe {
        syscall(
            SYS_seccomp,
            SECCOMP_SET_MODE_FILTER,
            SECCOMP_FILTER_FLAG_TSYNC,
            &program,
        )
    } != 0
    {
        return Err(format!(
            "WebGL sandbox unavailable: {}",
            io::Error::last_os_error()
        ));
    }
    Ok(())
}
