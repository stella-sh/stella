//! ANGLE resolves framebuffer zero directly into a texture-backed private
//! IOSurface. Metal samples it in place. The CPU mailbox is for snapshots only.
mod export;
mod ipc;
use crate::{client::Wire, spawn::Worker};
pub(crate) use export::Exporter;
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained};
use objc2_io_surface::{
    IOSurfaceRef, kIOSurfaceBytesPerElement, kIOSurfaceBytesPerRow, kIOSurfaceHeight,
    kIOSurfacePixelFormat, kIOSurfaceWidth,
};
use rune_objc::metal::MTLPixelFormat;
use std::{
    io,
    sync::{Arc, Mutex, mpsc},
    time::{Duration, Instant},
};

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
    imported: Arc<Mutex<Option<(rune_gpu::Device, rune_gpu::Texture)>>>,
}
impl Frame {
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
        device: &rune_gpu::Device,
        _queue: &rune_gpu::Queue,
    ) -> Result<rune_gpu::Texture, String> {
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
    fn import(&self, device: &rune_gpu::Device) -> Result<rune_gpu::Texture, String> {
        let (width, height) = (self.width(), self.height());
        let desc = rune_gpu::TextureDescriptor {
            label: Some("WebGL IOSurface"),
            size: rune_gpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: rune_gpu::TextureDimension::D2,
            format: rune_gpu::TextureFormat::Rgba8Unorm,
            usage: rune_gpu::TextureUsages::TEXTURE_BINDING | rune_gpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        };
        // SAFETY: the worker finished writing this RGBA8 surface before publishing it.
        // The import owns a lease, so its plane cannot be reused until the GPU retires it.
        unsafe {
            device.texture_from_iosurface(
                CFRetained::as_ptr(&self.lease.image.0).as_ptr().cast(),
                0,
                MTLPixelFormat::RGBA8Unorm,
                &desc,
                self.lease.clone(),
            )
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
    /// None when the compositor holds every image for longer than `wait`.
    pub(crate) fn frame(
        &mut self,
        wait: Duration,
        w: u32,
        h: u32,
    ) -> Result<Option<(Frame, u8)>, String> {
        let pool = &mut self.1;
        if let Channel::Starting(inbox) = &pool.channel {
            pool.channel = Channel::Connected(inbox.receive()?);
        }
        let deadline = Instant::now() + wait;
        let index = loop {
            if let Ok(index) = pool.ready.try_recv() {
                break index;
            }
            // A finished draw gives its lease back in a callback. Run those that are due here: the window's own
            // thread may be busy resizing.
            if let Some((device, _)) = crate::gpu::device() {
                let _ = device.poll(rune_gpu::PollType::Poll);
            }
            if let Ok(index) = pool.ready.try_recv() {
                break index;
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            if let Ok(index) = pool.ready.recv_timeout(Duration::from_millis(1)) {
                break index;
            }
        };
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
        Ok(Some((
            Frame {
                imported: Default::default(),
                lease: Arc::new(Lease {
                    image,
                    index,
                    release: pool.release.clone(),
                }),
            },
            token,
        )))
    }
    pub(crate) fn sent(&mut self, _wire: &mut Wire, _slot: u8) -> Result<(), String> {
        Ok(())
    }
}
