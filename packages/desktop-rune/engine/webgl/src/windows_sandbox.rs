//! One capability-free AppContainer per GPU context. The worker never runs as the
//! desktop user first: Windows applies its token, job and handle list together.
use std::fs;
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::time::Duration;
use windows::Win32::{
    Foundation::*,
    Security::{
        Authorization::*,
        Isolation::{CreateAppContainerProfile, DeleteAppContainerProfile},
        *,
    },
    Storage::FileSystem::*,
    System::{
        Com::CoCreateGuid, Console::*, IO::*, JobObjects::*, LibraryLoader::*, Pipes::*,
        Threading::*,
    },
};
use windows::core::{Owned, PCWSTR, PWSTR};

fn raw(h: &OwnedHandle) -> HANDLE {
    HANDLE(h.as_raw_handle())
}

// SAFETY: only for handles just returned by a successful owning Win32 call.
unsafe fn own(h: HANDLE) -> OwnedHandle {
    unsafe { OwnedHandle::from_raw_handle(h.0) }
}

fn wide(s: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain([0]).collect()
}

/// Parent uses overlapped I/O so neither a wedged read nor a full pipe can
/// hang the host. The inherited client endpoint is synchronous.
pub(crate) struct Socket {
    pipe: OwnedHandle,
    event: Option<OwnedHandle>,
}
impl Socket {
    fn pair() -> io::Result<(Self, OwnedHandle)> {
        // SAFETY: open both ends here, before any untrusted code runs. A single
        // local instance, fresh name and PID check prevent an outside peer.
        unsafe {
            let name = wide(format!(r"\\.\pipe\stella-webgl-{:?}", CoCreateGuid()?));
            let server = CreateNamedPipeW(
                PCWSTR(name.as_ptr()),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
                PIPE_REJECT_REMOTE_CLIENTS,
                1,
                256 << 10,
                256 << 10,
                0,
                None,
            );
            if server.is_invalid() {
                return Err(io::Error::last_os_error());
            }
            let pipe = own(server);
            let peer = own(CreateFileW(
                PCWSTR(name.as_ptr()),
                GENERIC_READ.0 | GENERIC_WRITE.0,
                FILE_SHARE_NONE,
                None,
                OPEN_EXISTING,
                SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS,
                None,
            )?);
            let mut pid = 0;
            GetNamedPipeClientProcessId(server, &mut pid)?;
            if pid != GetCurrentProcessId() {
                return Err(io::Error::other("unexpected WebGL pipe peer"));
            }
            let event = Some(own(CreateEventW(None, true, false, None)?));
            Ok((Self { pipe, event }, peer))
        }
    }

    /// Reads what has come, or waits for it as long as `wait`, asked after each `look`, says so.
    pub(crate) fn read_while(
        &mut self,
        buf: &mut [u8],
        look: Duration,
        wait: &mut dyn FnMut() -> bool,
    ) -> io::Result<usize> {
        // SAFETY: transfer waits for completion before returning the buffer.
        self.transfer(look.as_millis() as u32, wait, |h, n, op| unsafe {
            ReadFile(h, Some(buf), Some(n), op)
        })
    }
    pub(crate) fn write_while(
        &mut self,
        buf: &[u8],
        look: Duration,
        wait: &mut dyn FnMut() -> bool,
    ) -> io::Result<usize> {
        // SAFETY: same lifetime as in read_while.
        self.transfer(look.as_millis() as u32, wait, |h, n, op| unsafe {
            WriteFile(h, Some(buf), Some(n), op)
        })
    }

    fn transfer(
        &mut self,
        timeout: u32,
        wait: &mut dyn FnMut() -> bool,
        start: impl FnOnce(HANDLE, *mut u32, Option<*mut OVERLAPPED>) -> windows::core::Result<()>,
    ) -> io::Result<usize> {
        let pipe = raw(&self.pipe);
        let mut n = 0;
        let Some(event) = &self.event else {
            start(pipe, &mut n, None)?;
            return Ok(n as usize);
        };
        let mut op = OVERLAPPED {
            hEvent: raw(event),
            ..Default::default()
        };
        if let Err(e) = start(pipe, &mut n, Some(&mut op)) {
            if e.code() != ERROR_IO_PENDING.to_hresult() {
                return Err(e.into());
            }
        }
        // SAFETY: never release the buffer, event or OVERLAPPED while the kernel
        // may still access it. Cancellation can race with successful completion.
        unsafe {
            while let Err(e) = GetOverlappedResultEx(pipe, &op, &mut n, timeout, false) {
                if e.code() == WIN32_ERROR(WAIT_TIMEOUT.0).to_hresult() && wait() {
                    continue;
                }
                let _ = CancelIoEx(pipe, Some(&op));
                let _ = GetOverlappedResult(pipe, &op, &mut n, true);
                if e.code() == WIN32_ERROR(WAIT_TIMEOUT.0).to_hresult() {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                return Err(e.into());
            }
        }
        Ok(n as usize)
    }
}
impl Read for Socket {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        // SAFETY: transfer waits for completion before returning the buffer.
        self.transfer(10_000, &mut || false, |h, n, op| unsafe {
            ReadFile(h, Some(buf), Some(n), op)
        })
    }
}
impl Write for Socket {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        // SAFETY: same lifetime as in read.
        self.transfer(5_000, &mut || false, |h, n, op| unsafe {
            WriteFile(h, Some(buf), Some(n), op)
        })
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Windows requires a registered identity to mint the lowbox token. Each worker
/// gets a fresh one. Remove its empty profile while the new thread is suspended,
/// before it can create any state, and on every failed launch.
struct Profile {
    name: Vec<u16>,
    sid: PSID,
}
impl Profile {
    fn create(name: &str) -> io::Result<Self> {
        let name = wide(name);
        let p = PCWSTR(name.as_ptr());
        // SAFETY: NUL-terminated name, no capabilities. Never reuse an existing
        // profile, even on an unlikely collision.
        let sid = unsafe { CreateAppContainerProfile(p, p, p, None)? };
        Ok(Self { name, sid })
    }
    fn remove(&mut self) -> io::Result<()> {
        if !self.name.is_empty() {
            // SAFETY: this launch owns that unique profile.
            unsafe {
                DeleteAppContainerProfile(PCWSTR(self.name.as_ptr()))?;
            }
            self.name.clear();
        }
        Ok(())
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        let _ = self.remove();
        // SAFETY: CreateAppContainerProfile transfers ownership.
        unsafe {
            FreeSid(self.sid);
        }
    }
}

/// A per-user install is normally inaccessible to AppContainers. Grant this
/// SID RX only on disposable copies, never on the install or user profile.
struct Stage {
    dir: PathBuf,
    lease: Option<fs::File>,
}
impl Stage {
    /// Reclaim images left after abrupt host exit (the kernel kills the job
    /// but cannot unlink mapped images). Never race another live context: the
    /// owner holds a non-shareable lease from before it creates any image.
    fn reclaim(root: &Path) {
        let Ok(entries) = fs::read_dir(root) else {
            return;
        };
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|ty| ty.is_dir())
                || !entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("Stella.WebGL.")
            {
                continue;
            }
            let dir = entry.path();
            if let Ok(lease) = fs::File::options()
                .read(true)
                .share_mode(0)
                .open(dir.join(".lease"))
            {
                drop(Self {
                    dir,
                    lease: Some(lease),
                });
            }
        }
    }
    fn create(name: &str, sid: PSID) -> io::Result<Self> {
        let root = std::env::temp_dir().join("Stella-WebGL");
        fs::create_dir_all(&root)?;
        Self::reclaim(&root);
        let dir = root.join(name);
        // SAFETY: converted SID and descriptor are LocalAlloc allocations kept
        // alive through CreateDirectoryW. Apply a protected DACL at creation.
        unsafe {
            let mut text = PWSTR::null();
            ConvertSidToStringSidW(sid, &mut text)?;
            let _text = Owned::new(HLOCAL(text.0.cast()));
            let sddl = wide(format!(
                "D:P(A;OICI;FA;;;OW)(A;OICI;FRFX;;;{})",
                text.to_string().map_err(io::Error::other)?
            ));
            let mut sd = PSECURITY_DESCRIPTOR::default();
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl.as_ptr()),
                SDDL_REVISION_1,
                &mut sd,
                None,
            )?;
            let _sd = Owned::new(HLOCAL(sd.0));
            let sa = SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd.0,
                ..Default::default()
            };
            CreateDirectoryW(PCWSTR(wide(&dir).as_ptr()), Some(&sa))?;
        }
        let mut stage = Self { dir, lease: None };
        stage.lease = Some(
            fs::File::options()
                .create_new(true)
                .write(true)
                .share_mode(0)
                .open(stage.dir.join(".lease"))?,
        );
        let engine = std::env::current_exe()?;
        fs::copy(&engine, stage.dir.join("worker.exe"))?;
        let angle = stage.dir.join("angle");
        fs::create_dir(&angle)?;
        for &(name, bytes) in crate::windows::LIBRARIES {
            fs::write(angle.join(name), bytes)?;
        }
        Ok(stage)
    }
}
impl Drop for Stage {
    fn drop(&mut self) {
        // An exiting driver can still have the images mapped. In that case
        // keep the lease file so the next launch can retry cleanup.
        if let Err(e) = fs::remove_file(self.dir.join("worker.exe"))
            && e.kind() != io::ErrorKind::NotFound
        {
            return;
        }
        if let Err(e) = fs::remove_dir_all(self.dir.join("angle"))
            && e.kind() != io::ErrorKind::NotFound
        {
            return;
        }
        drop(self.lease.take());
        let _ = fs::remove_file(self.dir.join(".lease"));
        let _ = fs::remove_dir(&self.dir);
    }
}

const LIMITS: JOB_OBJECT_LIMIT =
    JOB_OBJECT_LIMIT(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.0 | JOB_OBJECT_LIMIT_ACTIVE_PROCESS.0);
fn ui_limits() -> JOB_OBJECT_UILIMIT {
    JOB_OBJECT_UILIMIT_HANDLES
        | JOB_OBJECT_UILIMIT_GLOBALATOMS
        | JOB_OBJECT_UILIMIT_READCLIPBOARD
        | JOB_OBJECT_UILIMIT_WRITECLIPBOARD
        | JOB_OBJECT_UILIMIT_DESKTOP
        | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
        | JOB_OBJECT_UILIMIT_EXITWINDOWS
        | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS
}
fn job() -> io::Result<OwnedHandle> {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = LIMITS;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    // SAFETY: unnamed job, exact structure and length for each information class.
    unsafe {
        let job = own(CreateJobObjectW(None, None)?);
        SetInformationJobObject(
            raw(&job),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        )?;
        let ui = JOBOBJECT_BASIC_UI_RESTRICTIONS {
            UIRestrictionsClass: ui_limits(),
        };
        SetInformationJobObject(
            raw(&job),
            JobObjectBasicUIRestrictions,
            (&raw const ui).cast(),
            size_of_val(&ui) as u32,
        )?;
        Ok(job)
    }
}

pub(crate) struct Worker {
    process: OwnedHandle,
    job: OwnedHandle,
    stage: Option<Stage>,
}
impl Worker {
    pub(crate) fn spawn() -> io::Result<(Self, Socket)> {
        // SAFETY: CoCreateGuid takes no arguments and returns a fresh identifier.
        let name = format!("Stella.WebGL.{:?}", unsafe { CoCreateGuid()? });
        let mut profile = Profile::create(&name)?;
        let stage = Stage::create(&name, profile.sid)?;
        let job = job()?;
        let (socket, peer) = Socket::pair()?;
        let (process, thread) = launch(&stage.dir, profile.sid, raw(&job), raw(&peer))?;
        drop(peer);
        let worker = Self {
            process,
            job,
            stage: Some(stage),
        };
        profile.remove()?;
        // SAFETY: the primary thread has never run. On any error the job
        // closes and kills the still-suspended child.
        if unsafe { ResumeThread(raw(&thread)) } != 1 {
            return Err(io::Error::last_os_error());
        }
        Ok((worker, socket))
    }

    pub(crate) fn meter(&self) -> io::Result<crate::meter::Meter> {
        Ok(crate::meter::Meter(self.process.try_clone()?))
    }

    /// Only the host chooses a texture handle to export, never the worker.
    #[cfg(feature = "desktop")]
    pub(crate) fn duplicate(&self, source: HANDLE) -> io::Result<usize> {
        if source.is_invalid() {
            return Err(io::Error::other("invalid WebGL texture handle"));
        }
        let mut target = HANDLE::default();
        // SAFETY: the target value belongs to the child, not this process.
        unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                source,
                raw(&self.process),
                &mut target,
                0,
                false,
                DUPLICATE_SAME_ACCESS,
            )?;
        }
        Ok(target.0 as usize)
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        // SAFETY: only this worker can be in this job. Kill-on-close also
        // handles abrupt host exit. Bound the wait before removing its images.
        unsafe {
            let _ = TerminateJobObject(raw(&self.job), 1);
            if WaitForSingleObject(raw(&self.process), 100) == WAIT_TIMEOUT
                && let Ok(process) = self.process.try_clone()
            {
                // Don't block the page on a slow GPU teardown. The job is
                // already terminating; only the stage needs to wait for it.
                let stage = self.stage.take();
                let _ = std::thread::Builder::new()
                    .name("webgl-reap".into())
                    .spawn(move || {
                        WaitForSingleObject(raw(&process), 30_000);
                        drop(stage);
                    });
            }
        }
    }
}

fn launch(
    dir: &Path,
    sid: PSID,
    job: HANDLE,
    peer: HANDLE,
) -> io::Result<(OwnedHandle, OwnedHandle)> {
    let caps = SECURITY_CAPABILITIES {
        AppContainerSid: sid,
        ..Default::default()
    };
    let attrs = [
        (
            PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
            (&raw const caps).cast(),
            size_of_val(&caps),
        ),
        (
            PROC_THREAD_ATTRIBUTE_JOB_LIST,
            (&raw const job).cast(),
            size_of_val(&job),
        ),
        (
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            (&raw const peer).cast(),
            size_of_val(&peer),
        ),
    ];
    let exe = wide(dir.join("worker.exe"));
    let mut args = wide("worker.exe --webgl-worker");
    // Userenv requires LOCALAPPDATA to create an AppContainer process. Never
    // inherit the host environment; point it at the read-only stage instead.
    let mut minimal = std::ffi::OsString::from("LOCALAPPDATA=");
    minimal.push(dir);
    let mut environment = wide(minimal);
    environment.push(0);
    let mut info = PROCESS_INFORMATION::default();
    // SAFETY: use aligned storage sized by Windows. Both the backing storage
    // and all attribute values live until the list has been destroyed.
    unsafe {
        let mut bytes = 0;
        let count = attrs.len() as u32;
        let _ = InitializeProcThreadAttributeList(None, count, None, &mut bytes);
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let list = LPPROC_THREAD_ATTRIBUTE_LIST(storage.as_mut_ptr().cast());
        InitializeProcThreadAttributeList(Some(list), count, None, &mut bytes)?;
        let result = (|| -> windows::core::Result<()> {
            for (key, value, len) in attrs {
                UpdateProcThreadAttribute(list, 0, key as usize, Some(value), len, None, None)?;
            }
            let mut startup = STARTUPINFOEXW {
                lpAttributeList: list,
                ..Default::default()
            };
            startup.StartupInfo.cb = size_of_val(&startup) as u32;
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = peer;
            SetHandleInformation(peer, HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT)?;
            CreateProcessW(
                PCWSTR(exe.as_ptr()),
                Some(PWSTR(args.as_mut_ptr())),
                None,
                None,
                true,
                CREATE_SUSPENDED
                    | CREATE_NO_WINDOW
                    | EXTENDED_STARTUPINFO_PRESENT
                    | CREATE_UNICODE_ENVIRONMENT,
                Some(environment.as_ptr().cast()),
                PCWSTR(wide(dir).as_ptr()),
                &startup.StartupInfo,
                &mut info,
            )
        })();
        DeleteProcThreadAttributeList(list);
        result?;
        Ok((own(info.hProcess), own(info.hThread)))
    }
}

/// Check confinement before loading ANGLE, even for direct worker invocations.
pub(crate) fn inherited() -> io::Result<Socket> {
    verify()?;
    // SAFETY: worker-only startup. Clone the inherited handle, leaving ownership
    // of the original with the CRT, and restrict DLL search to trusted paths.
    unsafe {
        SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32 | LOAD_LIBRARY_SEARCH_USER_DIRS)?;
        let angle = wide(std::env::current_exe()?.with_file_name("angle"));
        if AddDllDirectory(PCWSTR(angle.as_ptr())).is_null() {
            return Err(io::Error::last_os_error());
        }
        let input = GetStdHandle(STD_INPUT_HANDLE)?;
        // Rust's startup may open NUL for the two absent output handles.
        if GetFileType(input) != FILE_TYPE_PIPE
            || [STD_OUTPUT_HANDLE, STD_ERROR_HANDLE]
                .iter()
                .any(|&h| GetStdHandle(h).is_ok_and(|h| GetFileType(h) != FILE_TYPE_CHAR))
        {
            return Err(io::Error::other("unexpected WebGL worker handles"));
        }
        SetHandleInformation(input, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0))?;
        let pipe = BorrowedHandle::borrow_raw(input.0).try_clone_to_owned()?;
        Ok(Socket { pipe, event: None })
    }
}

fn verify() -> io::Result<()> {
    // SAFETY: fixed-size token query buffers. A larger capability list fails
    // closed with ERROR_INSUFFICIENT_BUFFER; the only valid count is zero.
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)?;
        let token = own(token);
        let mut container = 0u32;
        let mut groups = TOKEN_GROUPS::default();
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        let mut bytes = 0;
        GetTokenInformation(
            raw(&token),
            TokenIsAppContainer,
            Some((&raw mut container).cast()),
            size_of_val(&container) as u32,
            &mut bytes,
        )?;
        GetTokenInformation(
            raw(&token),
            TokenCapabilities,
            Some((&raw mut groups).cast()),
            size_of_val(&groups) as u32,
            &mut bytes,
        )?;
        QueryInformationJobObject(
            None,
            JobObjectExtendedLimitInformation,
            (&raw mut limits).cast(),
            size_of_val(&limits) as u32,
            None,
        )?;
        let mut ui = JOBOBJECT_BASIC_UI_RESTRICTIONS::default();
        QueryInformationJobObject(
            None,
            JobObjectBasicUIRestrictions,
            (&raw mut ui).cast(),
            size_of_val(&ui) as u32,
            None,
        )?;
        let limits = limits.BasicLimitInformation;
        if container != 1
            || groups.GroupCount != 0
            || limits.ActiveProcessLimit != 1
            || !limits.LimitFlags.contains(LIMITS)
            || !ui.UIRestrictionsClass.contains(ui_limits())
        {
            return Err(io::Error::other("unconfined WebGL worker"));
        }
    }
    Ok(())
}

pub(crate) fn lock_down() -> Result<(), String> {
    verify().map_err(|e| format!("WebGL worker sandbox: {e}"))
}
