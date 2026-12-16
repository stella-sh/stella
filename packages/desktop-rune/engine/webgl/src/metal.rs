//! ANGLE resolves framebuffer zero directly into a texture-backed private
//! IOSurface. Metal samples it in place. The CPU mailbox is for snapshots only.
mod export;
mod ipc;
use crate::{Socket, spawn::Worker};
pub(crate) use export::Exporter;
use objc2::{rc::Retained, runtime::ProtocolObject};
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained};
use objc2_io_surface::{
    IOSurfaceRef, kIOSurfaceBytesPerElement, kIOSurfaceBytesPerRow, kIOSurfaceHeight,
    kIOSurfacePixelFormat, kIOSurfaceWidth,
};
use objc2_metal::{
    MTLDevice, MTLPixelFormat, MTLTexture, MTLTextureDescriptor, MTLTextureType, MTLTextureUsage,
};
use std::{
    io,
    sync::{Arc, Mutex, OnceLock, mpsc},
    time::Duration,
};

// Rune can provide its own wgpu backend. The two functions are installed by
// the engine, so standalone pages and workers need no second pinned Rune tree.
type RawDevice = fn(&wgpu::Device) -> Option<&ProtocolObject<dyn MTLDevice>>;
type Import = fn(
    Retained<ProtocolObject<dyn MTLTexture>>,
    &wgpu::TextureDescriptor<'_>,
    Arc<dyn std::any::Any + Send + Sync>,
) -> wgpu::Texture;
static NATIVE: OnceLock<(RawDevice, Import)> = OnceLock::new();
const SLOTS: usize = 3;
const NEW: u8 = 0x80;
const FORMAT: u32 = u32::from_be_bytes(*b"RGBA");

struct Image(CFRetained<IOSurfaceRef>);
// SAFETY: IOSurface retain/release and immutable geometry queries are thread-safe.
// No CPU mapping is exposed. Only the worker writes, and only outside a lease.
unsafe impl Send for Image {}
unsafe impl Sync for Image {}

impl Image {
    fn new(w: u32, h: u32) -> Result<Self, String> {
        crate::dims(w, h)?;
        // SAFETY: all keys are static CFStrings with CFNumber values. Use the
        // platform alignment and the exact RGBA8 layout used on both GPUs.
        let io = unsafe {
            let stride = IOSurfaceRef::align_property(kIOSurfaceBytesPerRow, w as usize * 4);
            let properties = CFDictionary::from_slices(
                &[
                    kIOSurfaceWidth,
                    kIOSurfaceHeight,
                    kIOSurfaceBytesPerElement,
                    kIOSurfaceBytesPerRow,
                    kIOSurfacePixelFormat,
                ],
                &[
                    &*CFNumber::new_i32(w as i32),
                    &*CFNumber::new_i32(h as i32),
                    &*CFNumber::new_i32(4),
                    &*CFNumber::new_i64(stride as i64),
                    &*CFNumber::new_i32(FORMAT as i32),
                ],
            );
            IOSurfaceRef::new(properties.as_opaque())
        };
        Ok(Self(io.ok_or("WebGL IOSurface allocation failed")?))
    }
}

struct Lease {
    image: Arc<Image>,
    index: usize,
    release: mpsc::Sender<usize>,
}
impl Drop for Lease {
    fn drop(&mut self) {
        let _ = self.release.send(self.index);
    }
}

/// A completed frame may outlive its context, resize, or worker. The slot is
/// returned only once the last frame *and* the last GPU reference retire.
#[derive(Clone)]
pub struct Frame {
    lease: Arc<Lease>,
    imported: Arc<Mutex<Option<(wgpu::Device, wgpu::Texture)>>>,
}
impl Frame {
    /// Register the native backend once; wgpu's own Metal backend needs no registration.
    pub fn install_metal(device: RawDevice, import: Import) {
        let _ = NATIVE.set((device, import));
    }
    pub fn width(&self) -> u32 {
        self.lease.image.0.width() as u32
    }
    pub fn height(&self) -> u32 {
        self.lease.image.0.height() as u32
    }
    pub fn flip_y(&self) -> bool {
        true
    }
    pub fn texture(
        &self,
        device: &wgpu::Device,
        _queue: &wgpu::Queue,
    ) -> Result<wgpu::Texture, String> {
        // Snapshots can race painting on another thread. Share one import per
        // frame and device; never retain the cache itself in the GPU owner.
        let mut cached = self.imported.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((owner, texture)) = cached.as_ref()
            && crate::gpu::same_device(owner, device)
        {
            return Ok(texture.clone());
        }
        let texture = self.import(device)?;
        *cached = Some((device.clone(), texture.clone()));
        Ok(texture)
    }
    fn import(&self, device: &wgpu::Device) -> Result<wgpu::Texture, String> {
        let (width, height) = (self.width(), self.height());
        let desc = wgpu::TextureDescriptor {
            label: Some("WebGL IOSurface"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        };
        let mtl = MTLTextureDescriptor::new();
        mtl.setTextureType(MTLTextureType::Type2D);
        mtl.setPixelFormat(MTLPixelFormat::RGBA8Unorm);
        // SAFETY: validated nonzero dimensions from our own bounded allocation.
        unsafe {
            mtl.setWidth(width as usize);
            mtl.setHeight(height as usize);
        }
        mtl.setUsage(MTLTextureUsage::ShaderRead);
        let image = &*self.lease.image.0;
        if let Some((raw_device, import)) = NATIVE.get()
            && let Some(native) = raw_device(device)
        {
            let texture = native
                .newTextureWithDescriptor_iosurface_plane(&mtl, image, 0)
                .ok_or("Rune Metal WebGL import failed")?;
            return Ok(import(texture, &desc, self.lease.clone()));
        }
        // SAFETY: only borrow this device to create a new texture. Its layout
        // matches both descriptors and the worker has completed its writes.
        let raw = unsafe { device.as_hal::<wgpu::hal::api::Metal>() }
            .ok_or("WebGL needs a Metal device")?
            .raw_device()
            .newTextureWithDescriptor_iosurface_plane(&mtl, image, 0)
            .ok_or("Metal WebGL import failed")?;
        let owner = self.lease.clone();
        // SAFETY: this new, initialized, single-sampled texture belongs to this
        // device. The drop callback keeps its backing leased through retirement.
        unsafe {
            let texture = wgpu::hal::metal::Device::texture_from_raw(
                raw,
                desc.format,
                MTLTextureType::Type2D,
                1,
                1,
                wgpu::hal::CopyExtent {
                    width,
                    height,
                    depth: 1,
                },
                Some(Box::new(move || drop(owner))),
            );
            Ok(device.create_texture_from_hal::<wgpu::hal::api::Metal>(
                texture,
                &desc,
                wgpu::TextureUses::RESOURCE,
            ))
        }
    }
}

enum Channel {
    Starting(ipc::Inbox),
    Connected(ipc::SendRight),
}

pub(crate) struct Pool {
    channel: Channel,
    slots: [Option<Arc<Image>>; SLOTS],
    ready: mpsc::Receiver<usize>,
    release: mpsc::Sender<usize>,
}
impl Pool {
    pub(crate) fn register(attr: &mut libc::posix_spawnattr_t) -> io::Result<Self> {
        let (release, ready) = mpsc::channel();
        for index in 0..SLOTS {
            release.send(index).unwrap();
        }
        Ok(Self {
            channel: Channel::Starting(ipc::Inbox::register(attr)?),
            slots: Default::default(),
            ready,
            release,
        })
    }
}
impl Worker {
    pub(crate) fn frame(
        &mut self,
        _socket: &mut Socket,
        w: u32,
        h: u32,
    ) -> Result<(Frame, u8), String> {
        let pool = &mut self.1;
        if let Channel::Starting(inbox) = &pool.channel {
            pool.channel = Channel::Connected(inbox.receive()?);
        }
        let index = pool
            .ready
            .recv_timeout(Duration::from_millis(750))
            .map_err(|_| "WebGL Metal slots did not retire")?;
        let slot = &mut pool.slots[index];
        let mut token = index as u8;
        if slot
            .as_ref()
            .is_none_or(|image| image.0.width() != w as usize || image.0.height() != h as usize)
        {
            let image = Image::new(w, h)?;
            let port = image.0.create_mach_port();
            if port == 0 {
                return Err("WebGL IOSurface port creation failed".into());
            }
            let right = ipc::SendRight(port);
            let Channel::Connected(worker) = &pool.channel else {
                unreachable!()
            };
            worker.send(right.0)?;
            token |= NEW;
            *slot = Some(Arc::new(image));
        }
        let image = slot.as_ref().unwrap().clone();
        Ok((
            Frame {
                imported: Default::default(),
                lease: Arc::new(Lease {
                    image,
                    index,
                    release: pool.release.clone(),
                }),
            },
            token,
        ))
    }
    pub(crate) fn sent(&mut self, _socket: &mut Socket, _slot: u8) -> Result<(), String> {
        Ok(())
    }
}
