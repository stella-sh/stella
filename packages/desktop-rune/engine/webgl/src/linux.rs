//! Only the host allocates Vulkan storage. No handles or untrusted sizes are
//! accepted from the worker. The GL worker imports dedicated RGBA8 allocations
//! on the same physical device; the engine gets only its own wgpu textures.
#[cfg(feature = "desktop")]
mod export;
#[cfg(feature = "desktop")]
mod host;
#[cfg(feature = "desktop")]
pub(crate) use export::Exporter;
#[cfg(feature = "desktop")]
pub use host::Frame;
#[cfg(feature = "desktop")]
pub(crate) use host::{Slots, gpu_id};

#[cfg(feature = "desktop")]
const SLOTS: usize = 3;
#[cfg(feature = "desktop")]
const NEW: u8 = 0x80;
// GL_ANGLE_memory_object_flags bits have the corresponding Vulkan values.
#[cfg(feature = "desktop")]
const USAGE: u32 = 0x01 | 0x02 | 0x04 | 0x10; // transfer src/dst, sampled, color attachment

#[cfg(not(feature = "desktop"))]
pub(crate) fn gpu_id() -> Result<[u8; 32], String> {
    Err("WebGL needs the desktop Vulkan device".into())
}

pub fn available() -> bool {
    gpu_id().is_ok()
}
