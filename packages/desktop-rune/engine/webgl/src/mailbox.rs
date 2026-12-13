//! A one-way, one-frame mailbox. Only pixel data, never lengths, pointers,
//! offsets or commands, crosses this mapping. Both descriptors are closed
//! before ANGLE sees its first page command. No handle returns to the host.
use super::*;
#[cfg(target_os = "macos")]
use std::ffi::CString;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::ptr;

const MAX_FRAME: usize = MAX_PIXELS as usize * 4;

struct Mapping(*mut u8);
impl Mapping {
    fn new(fd: OwnedFd, write: bool) -> Result<Self, String> {
        let access = libc::PROT_READ | if write { libc::PROT_WRITE } else { 0 };
        // SAFETY: the host created a private, fixed-size object and unlinked it.
        // The worker maps it once, then closes its descriptor before sandboxing.
        let addr = unsafe {
            libc::mmap(
                ptr::null_mut(),
                MAX_FRAME,
                access,
                libc::MAP_SHARED,
                fd.as_raw_fd(),
                0,
            )
        };
        if addr == libc::MAP_FAILED || addr.is_null() {
            return Err(last());
        }
        Ok(Self(addr.cast()))
    }
}
impl Drop for Mapping {
    fn drop(&mut self) {
        // SAFETY: this mapping is uniquely owned. There are no outstanding borrows.
        unsafe {
            libc::munmap(self.0.cast(), MAX_FRAME);
        }
    }
}
fn last() -> String {
    io_error(io::Error::last_os_error())
}

pub struct Reader(Mapping);
pub struct Writer(Mapping);

impl Reader {
    pub fn create(socket: &UnixStream) -> Result<Self, String> {
        #[cfg(target_os = "macos")]
        let mut nonce = 0u128;
        // SAFETY: random name within Darwin's 31-byte limit. Exclusive creation,
        // no path component, no filesystem backing or inherited file capability.
        #[cfg(target_os = "macos")]
        let fd = unsafe {
            libc::arc4random_buf(ptr::from_mut(&mut nonce).cast(), 12);
            let name = CString::new(format!("/gl{:024x}", nonce)).unwrap();
            let raw = libc::shm_open(
                name.as_ptr(),
                libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
                0o600 as libc::c_int,
            );
            if raw < 0 {
                return Err(last());
            }
            let fd = OwnedFd::from_raw_fd(raw);
            if libc::shm_unlink(name.as_ptr()) != 0
                || libc::ftruncate(raw, MAX_FRAME as libc::off_t) != 0
            {
                return Err(last());
            }
            fd
        };
        #[cfg(target_os = "linux")]
        let fd = {
            // A malicious peer must not be able to shrink the mapping under
            // the reader. Keep this snapshot channel separate from presentation.
            let fd = unsafe {
                libc::memfd_create(
                    c"stella-webgl".as_ptr(),
                    libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING,
                )
            };
            if fd < 0 {
                return Err(last());
            }
            let file = unsafe { OwnedFd::from_raw_fd(fd) };
            let seals = libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_SEAL;
            if unsafe { libc::ftruncate(fd, MAX_FRAME as libc::off_t) } != 0
                || unsafe { libc::fcntl(fd, libc::F_ADD_SEALS, seals) } != 0
            {
                return Err(last());
            }
            (&*socket)
                .write_all(&crate::backend::gpu_id()?)
                .map_err(io_error)?;
            file
        };
        transfer(socket, Some(fd.as_raw_fd()))?;
        Ok(Self(Mapping::new(fd, false)?))
    }
    pub fn frame(&self, w: u32, h: u32) -> Result<Vec<u8>, String> {
        let len = dims(w, h)?;
        let mut frame = Vec::<u8>::with_capacity(len);
        let stride = w as usize * 4;
        // SAFETY: caller received an acknowledgement over the socket and has
        // not submitted another frame. Copy only fixed-size rows into private
        // storage; the contents are arbitrary bytes, never references or metadata.
        unsafe {
            for y in 0..h as usize {
                ptr::copy_nonoverlapping(
                    self.0.0.add((h as usize - 1 - y) * stride),
                    frame.as_mut_ptr().add(y * stride),
                    stride,
                );
            }
            frame.set_len(len);
        }
        Ok(frame)
    }
}
impl Writer {
    pub fn receive(socket: &UnixStream) -> Result<Self, String> {
        #[cfg(target_os = "linux")]
        {
            let mut uuid = [0; 32];
            (&*socket).read_exact(&mut uuid).map_err(io_error)?;
            GPU_ID.set(uuid).map_err(|_| "duplicate GPU handshake")?;
        }
        let fd = transfer(socket, None)?.ok_or("missing WebGL pixel buffer")?;
        Ok(Self(Mapping::new(fd, true)?))
    }
    pub fn pixels(&mut self, w: u32, h: u32) -> Result<&mut [u8], String> {
        let n = dims(w, h)?;
        // SAFETY: the only writer, bounded to the validated drawing buffer.
        Ok(unsafe { std::slice::from_raw_parts_mut(self.0.0, n) })
    }
}

/// A single descriptor on the existing private socket, host → worker only.
pub(crate) fn transfer(socket: &UnixStream, fd: Option<RawFd>) -> Result<Option<OwnedFd>, String> {
    let mut marker = 0x47u8;
    let mut body = libc::iovec {
        iov_base: ptr::from_mut(&mut marker).cast(),
        iov_len: 1,
    };
    let mut control = [0usize; 4];
    // SAFETY: cmsghdr-aligned storage, large enough for one descriptor. The
    // iovec and the ancillary buffer each live until sendmsg/recvmsg returns.
    unsafe {
        let size = size_of::<RawFd>() as u32;
        let mut msg: libc::msghdr = std::mem::zeroed();
        msg.msg_iov = &mut body;
        msg.msg_iovlen = 1;
        msg.msg_control = control.as_mut_ptr().cast();
        msg.msg_controllen = libc::CMSG_SPACE(size) as _;
        assert!(msg.msg_controllen as usize <= size_of_val(&control));
        if let Some(fd) = fd {
            let c = libc::CMSG_FIRSTHDR(&msg);
            (*c).cmsg_level = libc::SOL_SOCKET;
            (*c).cmsg_type = libc::SCM_RIGHTS;
            (*c).cmsg_len = libc::CMSG_LEN(size) as _;
            libc::CMSG_DATA(c).cast::<RawFd>().write_unaligned(fd);
            if libc::sendmsg(socket.as_raw_fd(), &msg, 0) != 1 {
                return Err(last());
            }
            return Ok(None);
        }
        if libc::recvmsg(socket.as_raw_fd(), &mut msg, 0) != 1
            || marker != 0x47
            || msg.msg_flags & libc::MSG_CTRUNC != 0
        {
            return Err("bad WebGL buffer handshake".into());
        }
        let c = libc::CMSG_FIRSTHDR(&msg);
        if c.is_null()
            || (*c).cmsg_level != libc::SOL_SOCKET
            || (*c).cmsg_type != libc::SCM_RIGHTS
            || (*c).cmsg_len as usize != libc::CMSG_LEN(size) as usize
        {
            return Err("bad WebGL frame descriptor".into());
        }
        Ok(Some(OwnedFd::from_raw_fd(
            libc::CMSG_DATA(c).cast::<RawFd>().read_unaligned(),
        )))
    }
}

#[cfg(target_os = "linux")]
static GPU_ID: std::sync::OnceLock<[u8; 32]> = std::sync::OnceLock::new();
#[cfg(target_os = "linux")]
pub(crate) fn gpu_id() -> &'static [u8; 32] {
    GPU_ID.get().expect("worker GPU handshake")
}
