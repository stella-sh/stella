//! Windows uses the very same adapter as Rune's D3D12 window. The only GPU
//! capability sent to ANGLE is a duplicated handle to a host-allocated image.
//! No shared memory, fence, adapter choice or resource descriptor from a page
//! or worker is ever accepted back into the desktop.
use crate::{Socket, io_error, windows_sandbox};
use std::io::{self, Read, Write};
use std::sync::OnceLock;

pub(crate) const LIBRARIES: &[(&str, &[u8])] = &[
    (
        "libEGL.dll",
        include_bytes!(concat!(env!("OUT_DIR"), "/libEGL.dll")),
    ),
    (
        "libGLESv2.dll",
        include_bytes!(concat!(env!("OUT_DIR"), "/libGLESv2.dll")),
    ),
    (
        "LICENSES.chromium.html.gz",
        include_bytes!(concat!(env!("OUT_DIR"), "/LICENSES.chromium.html.gz")),
    ),
];

pub fn available() -> bool {
    // These verified members are compiled into the engine. Device creation
    // is deferred until JS actually requests a context, never at page scan.
    true
}

pub(crate) static ADAPTER: OnceLock<u64> = OnceLock::new();
pub(crate) fn select_adapter(socket: &mut Socket) -> Result<(), String> {
    let mut bytes = [0; 8];
    socket.read_exact(&mut bytes).map_err(io_error)?;
    ADAPTER
        .set(u64::from_le_bytes(bytes))
        .map_err(|_| "WebGL adapter already selected".into())
}

pub(crate) struct Worker {
    #[cfg_attr(not(feature = "desktop"), allow(dead_code))]
    process: windows_sandbox::Worker,
    #[cfg(feature = "desktop")]
    images: images::Pool,
}
impl Worker {
    pub(crate) fn meter(&self) -> io::Result<crate::meter::Meter> {
        self.process.meter()
    }
    pub(crate) fn spawn() -> io::Result<(Self, Socket)> {
        #[cfg(feature = "desktop")]
        let luid = images::adapter()?;
        #[cfg(not(feature = "desktop"))]
        let luid = 0u64;
        let (process, mut socket) = windows_sandbox::Worker::spawn()?;
        socket.write_all(&luid.to_le_bytes())?;
        Ok((
            Self {
                process,
                #[cfg(feature = "desktop")]
                images: Default::default(),
            },
            socket,
        ))
    }
}

#[cfg(feature = "desktop")]
mod images;
#[cfg(feature = "desktop")]
pub(crate) use images::Exporter;
#[cfg(feature = "desktop")]
pub use images::Frame;
