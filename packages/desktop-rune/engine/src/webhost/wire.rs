//! The engine ↔ web host channel: one Unix stream socket, each message a little-endian `u32`
//! byte length, a `u32` count of file descriptors and that many bytes of JSON. Descriptors (a
//! page snapshot's pixels, a scheme response's body, the ends of a clipboard pipe) ride the same
//! `sendmsg` as their message's header, so they arrive no later than it and in order.

use std::collections::VecDeque;
use std::io;
use std::os::fd::{AsRawFd, BorrowedFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;

/// Most descriptors one message carries.
const MAX_FDS: usize = 8;

fn cmsg_space(n: usize) -> usize {
    // SAFETY: a size computation.
    unsafe { libc::CMSG_SPACE((n * std::mem::size_of::<RawFd>()) as u32) as usize }
}

/// Writes one message, whole, with `fds`.
pub fn send(sock: &UnixStream, msg: &serde_json::Value, fds: &[BorrowedFd<'_>]) -> io::Result<()> {
    let body = msg.to_string().into_bytes();
    let fds = &fds[..fds.len().min(MAX_FDS)];
    let mut head = Vec::with_capacity(8 + body.len());
    head.extend_from_slice(&(body.len() as u32).to_le_bytes());
    head.extend_from_slice(&(fds.len() as u32).to_le_bytes());
    head.extend_from_slice(&body);
    let mut sent = 0usize;
    let mut first = true;
    while sent < head.len() {
        let mut iov = libc::iovec { iov_base: head[sent..].as_ptr() as *mut _, iov_len: head.len() - sent };
        let mut control = vec![0u8; cmsg_space(MAX_FDS)];
        // SAFETY: a zeroed msghdr pointing at live buffers; the control buffer is sized for the
        // descriptors written into it.
        let n = unsafe {
            let mut m: libc::msghdr = std::mem::zeroed();
            m.msg_iov = &mut iov;
            m.msg_iovlen = 1;
            if first && !fds.is_empty() {
                m.msg_control = control.as_mut_ptr().cast();
                m.msg_controllen = cmsg_space(fds.len()) as _;
                let c = libc::CMSG_FIRSTHDR(&m);
                (*c).cmsg_level = libc::SOL_SOCKET;
                (*c).cmsg_type = libc::SCM_RIGHTS;
                (*c).cmsg_len = libc::CMSG_LEN((fds.len() * std::mem::size_of::<RawFd>()) as u32) as _;
                let data = libc::CMSG_DATA(c).cast::<RawFd>();
                for (i, fd) in fds.iter().enumerate() {
                    data.add(i).write_unaligned(fd.as_raw_fd());
                }
            }
            libc::sendmsg(sock.as_raw_fd(), &m, libc::MSG_NOSIGNAL)
        };
        if n < 0 {
            let e = io::Error::last_os_error();
            if e.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(e);
        }
        first = false;
        sent += n as usize;
    }
    Ok(())
}

/// Reads messages from a stream, keeping the descriptors that came with them.
pub struct Reader {
    buf: Vec<u8>,
    fds: VecDeque<OwnedFd>,
}

impl Default for Reader {
    fn default() -> Self { Self::new() }
}

impl Reader {
    pub fn new() -> Self { Self { buf: Vec::new(), fds: VecDeque::new() } }

    /// The next whole message already read, if any.
    pub fn take(&mut self) -> Option<(serde_json::Value, Vec<OwnedFd>)> {
        loop {
            if self.buf.len() < 8 {
                return None;
            }
            let len = u32::from_le_bytes(self.buf[0..4].try_into().ok()?) as usize;
            let nfds = u32::from_le_bytes(self.buf[4..8].try_into().ok()?) as usize;
            if self.buf.len() < 8 + len {
                return None;
            }
            let body: Vec<u8> = self.buf.drain(..8 + len).skip(8).collect();
            let fds: Vec<OwnedFd> = (0..nfds).filter_map(|_| self.fds.pop_front()).collect();
            match serde_json::from_slice(&body) {
                Ok(v) => return Some((v, fds)),
                // A message that isn't JSON is dropped, with its descriptors.
                Err(_) => continue,
            }
        }
    }

    /// Reads what the socket has (blocking if it is blocking); `Ok(false)` at end of stream.
    pub fn fill(&mut self, sock: &UnixStream) -> io::Result<bool> {
        let mut chunk = vec![0u8; 64 * 1024];
        let mut control = vec![0u8; cmsg_space(MAX_FDS * 4)];
        let mut iov = libc::iovec { iov_base: chunk.as_mut_ptr().cast(), iov_len: chunk.len() };
        // SAFETY: a zeroed msghdr pointing at live buffers; descriptors the kernel hands over are
        // taken into `OwnedFd`s once each.
        let n = unsafe {
            let mut m: libc::msghdr = std::mem::zeroed();
            m.msg_iov = &mut iov;
            m.msg_iovlen = 1;
            m.msg_control = control.as_mut_ptr().cast();
            m.msg_controllen = control.len() as _;
            let n = libc::recvmsg(sock.as_raw_fd(), &mut m, libc::MSG_CMSG_CLOEXEC);
            if n >= 0 {
                let mut c = libc::CMSG_FIRSTHDR(&m);
                while !c.is_null() {
                    if (*c).cmsg_level == libc::SOL_SOCKET && (*c).cmsg_type == libc::SCM_RIGHTS {
                        let data = libc::CMSG_DATA(c).cast::<RawFd>();
                        let count = ((*c).cmsg_len as usize - libc::CMSG_LEN(0) as usize) / std::mem::size_of::<RawFd>();
                        for i in 0..count {
                            self.fds.push_back(OwnedFd::from_raw_fd(data.add(i).read_unaligned()));
                        }
                    }
                    c = libc::CMSG_NXTHDR(&m, c);
                }
            }
            n
        };
        if n < 0 {
            let e = io::Error::last_os_error();
            return match e.kind() {
                io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock => Ok(true),
                _ => Err(e),
            };
        }
        if n == 0 {
            return Ok(false);
        }
        self.buf.extend_from_slice(&chunk[..n as usize]);
        Ok(true)
    }
}

/// An anonymous memory file holding `bytes`, sealed against changes.
pub fn memfd(name: &str, bytes: &[u8]) -> io::Result<OwnedFd> {
    let cname = std::ffi::CString::new(name).unwrap_or_default();
    // SAFETY: memfd_create with a valid name; the descriptor is owned from here.
    let fd = unsafe { libc::memfd_create(cname.as_ptr(), libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: just created.
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    let mut file = std::fs::File::from(fd);
    io::Write::write_all(&mut file, bytes)?;
    // SAFETY: fcntl on our own descriptor.
    unsafe { libc::fcntl(file.as_raw_fd(), libc::F_ADD_SEALS, libc::F_SEAL_SHRINK | libc::F_SEAL_GROW | libc::F_SEAL_WRITE | libc::F_SEAL_SEAL) };
    Ok(file.into())
}

/// The whole contents of a memory file (or any file) from its start.
pub fn read_all(fd: OwnedFd) -> io::Result<Vec<u8>> {
    use std::io::{Read, Seek};
    let mut file = std::fs::File::from(fd);
    file.seek(io::SeekFrom::Start(0))?;
    let mut out = Vec::new();
    file.read_to_end(&mut out)?;
    Ok(out)
}
