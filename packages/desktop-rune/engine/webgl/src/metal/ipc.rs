//! A per-child Mach channel, never a global IOSurface ID or bootstrap name.
//! The spawned worker gets a send right to a fresh rendezvous port. Before
//! lockdown it returns its own send right, which carries IOSurface ports to
//! that worker only. The socket still orders every draw, resize and ack.
use mach2::{
    mach_port::*, message::*, port::*, task::mach_ports_lookup, traps::mach_task_self,
    vm::mach_vm_deallocate,
};
use std::{io, ptr};

unsafe extern "C" {
    fn posix_spawnattr_set_registered_ports_np(
        attr: *mut libc::posix_spawnattr_t,
        ports: *const mach_port_t,
        count: u32,
    ) -> libc::c_int;
}

pub(super) struct SendRight(pub mach_port_t);
impl Drop for SendRight {
    fn drop(&mut self) {
        // SAFETY: one send reference from lookup, receive, or IOSurface.
        unsafe { mach_port_deallocate(mach_task_self(), self.0) };
    }
}

#[derive(Default)]
#[repr(C)]
struct Message {
    header: mach_msg_header_t,
    body: mach_msg_body_t,
    right: mach_msg_port_descriptor_t,
}

impl SendRight {
    pub(super) fn send(&self, right: mach_port_t) -> Result<(), String> {
        let size = size_of::<Message>() as u32;
        let mut msg = Message {
            header: mach_msg_header_t {
                msgh_bits: MACH_MSGH_BITS_COMPLEX | MACH_MSG_TYPE_COPY_SEND,
                msgh_remote_port: self.0,
                msgh_size: size,
                ..Default::default()
            },
            body: mach_msg_body_t {
                msgh_descriptor_count: 1,
            },
            right: mach_msg_port_descriptor_t::new(right, MACH_MSG_TYPE_COPY_SEND),
        };
        // SAFETY: a fixed Mach message. COPY_SEND leaves both references owned here.
        let rc = unsafe {
            mach_msg(
                &mut msg.header,
                MACH_SEND_MSG | MACH_SEND_TIMEOUT,
                size,
                0,
                0,
                1000,
                0,
            )
        };
        if rc != 0 {
            return Err(format!("WebGL port send: {rc:#x}"));
        }
        Ok(())
    }
}

pub(super) struct Inbox(mach_port_t);
impl Inbox {
    fn new() -> io::Result<Self> {
        // SAFETY: one private receive right and one local send right. Destruction
        // of this newly allocated port releases both and any queued messages.
        unsafe {
            let mut name = 0;
            if mach_port_allocate(mach_task_self(), MACH_PORT_RIGHT_RECEIVE, &mut name) != 0 {
                return Err(io::Error::other("WebGL port allocation"));
            }
            let inbox = Self(name);
            if mach_port_insert_right(mach_task_self(), name, name, MACH_MSG_TYPE_MAKE_SEND) != 0 {
                return Err(io::Error::other("WebGL local port right"));
            }
            Ok(inbox)
        }
    }
    pub(super) fn register(attr: &mut libc::posix_spawnattr_t) -> io::Result<Self> {
        let inbox = Self::new()?;
        // SAFETY: initialized spawn attributes; the send right outlives posix_spawn.
        let rc = unsafe { posix_spawnattr_set_registered_ports_np(attr, &inbox.0, 1) };
        if rc != 0 {
            return Err(io::Error::from_raw_os_error(rc));
        }
        Ok(inbox)
    }
    pub(super) fn connect() -> Result<Self, String> {
        let inbox = Self::new().map_err(crate::io_error)?;
        // SAFETY: lookup returns a kernel-allocated array of send references.
        // Free the array and release all of the references after the handshake.
        let mut ports = ptr::null_mut();
        let mut count = 0;
        let rights = unsafe {
            if mach_ports_lookup(mach_task_self(), &mut ports, &mut count) != 0 || ports.is_null() {
                return Err("WebGL worker has no port".into());
            }
            let names = std::slice::from_raw_parts(ports, count as usize);
            let rights: Vec<_> = names
                .iter()
                .copied()
                .filter(|&p| p != MACH_PORT_NULL)
                .map(SendRight)
                .collect();
            mach_vm_deallocate(mach_task_self(), ports as u64, size_of_val(names) as u64);
            rights
        };
        let [host] = rights.as_slice() else {
            return Err("unexpected WebGL worker ports".into());
        };
        host.send(inbox.0)?;
        Ok(inbox)
    }
    pub(super) fn receive(&self) -> Result<SendRight, String> {
        #[derive(Default)]
        #[repr(C)]
        struct Packet(Message, mach_msg_trailer_t);
        let mut packet = Packet::default();
        // SAFETY: size includes the default trailer; no indirect data is read.
        let rc = unsafe {
            mach_msg(
                &mut packet.0.header,
                MACH_RCV_MSG | MACH_RCV_TIMEOUT,
                0,
                size_of::<Packet>() as u32,
                self.0,
                1000,
                0,
            )
        };
        if rc != 0 {
            return Err(format!("WebGL port receive: {rc:#x}"));
        }
        let msg = &mut packet.0;
        if msg.header.msgh_size != size_of::<Message>() as u32
            || msg.header.msgh_bits & MACH_MSGH_BITS_COMPLEX == 0
            || msg.header.msgh_remote_port != MACH_PORT_NULL
            || msg.body.msgh_descriptor_count != 1
            || msg.right.type_ != MACH_MSG_PORT_DESCRIPTOR as u8
            || msg.right.disposition != MACH_MSG_TYPE_MOVE_SEND as u8
            || matches!(msg.right.name, MACH_PORT_NULL | MACH_PORT_DEAD)
        {
            // SAFETY: release all rights in this successfully received message.
            unsafe { mach_msg_destroy(&mut msg.header) };
            return Err("invalid WebGL port message".into());
        }
        Ok(SendRight(msg.right.name))
    }
}
impl Drop for Inbox {
    fn drop(&mut self) {
        // SAFETY: this task's unique receive right, never transferred.
        unsafe { mach_port_destroy(mach_task_self(), self.0) };
    }
}
