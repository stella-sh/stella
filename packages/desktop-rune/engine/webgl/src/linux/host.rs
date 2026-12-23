//! Host side. Ownership cycles GL → EXTERNAL → Rune transfer → EXTERNAL → GL.
//! Never wait on a semaphore controlled by the worker: GL finishes its release
//! before replying, and we hold the slot until the host copy has completed.
use super::{NEW, SLOTS, USAGE};
use crate::{client::Wire, io_error, mailbox, spawn::Worker};
use ash::{khr, vk, vk::Handle};
use rune_gpu::vulkan::vk_ffi as rune_vk;
use std::{
    io::Write,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    sync::{Arc, OnceLock, Weak},
    time::{Duration, Instant},
};

const MEM: vk::ExternalMemoryHandleTypeFlags = vk::ExternalMemoryHandleTypeFlags::OPAQUE_FD;
const SEM: vk::ExternalSemaphoreHandleTypeFlags = vk::ExternalSemaphoreHandleTypeFlags::OPAQUE_FD;
fn vk_error(err: vk::Result) -> String {
    format!("WebGL Vulkan: {err}")
}

/// `ash` function tables over Rune's own instance and device, which Rune reaches through its first-party Vulkan
/// bindings. Both come from the one `libvulkan.so.1` this process has loaded; the handles stay Rune's.
fn ash_tables(device: &rune_gpu::Device) -> Result<(ash::Instance, ash::Device), String> {
    static ENTRY: OnceLock<Option<ash::Entry>> = OnceLock::new();
    // SAFETY: the loader is already initialised (Rune draws with it) and stays loaded in the static.
    let entry = ENTRY
        .get_or_init(|| unsafe { ash::Entry::load() }.ok())
        .as_ref()
        .ok_or("no Vulkan loader")?;
    // SAFETY: both handles are live in `device`, and callers keep a clone of it as long as the tables.
    unsafe {
        let instance = vk::Instance::from_raw(device.raw_vk_instance().handle().as_raw());
        let instance = ash::Instance::load(entry.static_fn(), instance);
        let raw = vk::Device::from_raw(device.raw_vk_device().handle().as_raw());
        let raw = ash::Device::load(instance.fp_v1_0(), raw);
        Ok((instance, raw))
    }
}

fn physical(device: &rune_gpu::Device) -> vk::PhysicalDevice {
    vk::PhysicalDevice::from_raw(device.raw_physical_device().as_raw())
}

pub(crate) fn gpu_id() -> Result<[u8; 32], String> {
    let (device, _) = crate::gpu::device().ok_or("WebGL has no desktop GPU")?;
    if !device.has_external_memory_fd() || !device.has_external_semaphore_fd() {
        return Err("Vulkan external sharing unavailable".into());
    }
    let (instance, _) = ash_tables(&device)?;
    // SAFETY: all physical-device queries borrow the live Rune device.
    unsafe {
        let mut ids = vk::PhysicalDeviceIDProperties::default();
        let mut props = vk::PhysicalDeviceProperties2::default().push_next(&mut ids);
        instance.get_physical_device_properties2(physical(&device), &mut props);
        if props.properties.device_type == vk::PhysicalDeviceType::CPU {
            return Err("WebGL needs hardware Vulkan".into());
        }
        let mut uuid = [0; 32];
        uuid[..16].copy_from_slice(&ids.device_uuid);
        uuid[16..].copy_from_slice(&ids.driver_uuid);
        Ok(uuid)
    }
}

struct Image {
    device: rune_gpu::Device,
    raw: ash::Device,
    image: vk::Image,
    family: u32,
    memory: vk::DeviceMemory,
    size: rune_gpu::Extent3d,
}
impl Drop for Image {
    fn drop(&mut self) {
        // SAFETY: Rune's imported texture also holds a strong reference for
        // the lifetime of every use by a submitted command buffer.
        unsafe {
            self.raw.destroy_image(self.image, None);
            self.raw.free_memory(self.memory, None)
        }
    }
}
struct Handles {
    memory: OwnedFd,
    semaphore: OwnedFd,
    bytes: u64,
}
impl Image {
    fn new(device: &rune_gpu::Device, w: u32, h: u32) -> Result<(Self, Handles), String> {
        crate::dims(w, h)?;
        // SAFETY: every Vulkan object belongs to this device. Use dedicated
        // allocations, never an exportable slice of the engine's own heap.
        unsafe {
            let (instance, raw) = ash_tables(device)?;
            let physical = physical(device);
            let usage = vk::ImageUsageFlags::from_raw(USAGE);
            let mut external =
                vk::PhysicalDeviceExternalImageFormatInfo::default().handle_type(MEM);
            let format = vk::Format::R8G8B8A8_UNORM;
            let query = vk::PhysicalDeviceImageFormatInfo2::default()
                .format(format)
                .ty(vk::ImageType::TYPE_2D)
                .tiling(vk::ImageTiling::OPTIMAL)
                .usage(usage)
                .push_next(&mut external);
            let mut external_info = vk::ExternalImageFormatProperties::default();
            let mut info = vk::ImageFormatProperties2::default().push_next(&mut external_info);
            instance
                .get_physical_device_image_format_properties2(physical, &query, &mut info)
                .map_err(vk_error)?;
            if !external_info
                .external_memory_properties
                .external_memory_features
                .contains(
                    vk::ExternalMemoryFeatureFlags::EXPORTABLE
                        | vk::ExternalMemoryFeatureFlags::IMPORTABLE,
                )
            {
                return Err("GPU cannot share RGBA8 images".into());
            }
            let mut external = vk::ExternalMemoryImageCreateInfo::default().handle_types(MEM);
            let create = vk::ImageCreateInfo::default()
                .image_type(vk::ImageType::TYPE_2D)
                .format(format)
                .extent(vk::Extent3D {
                    width: w,
                    height: h,
                    depth: 1,
                })
                .mip_levels(1)
                .array_layers(1)
                .samples(vk::SampleCountFlags::TYPE_1)
                .tiling(vk::ImageTiling::OPTIMAL)
                .usage(usage)
                .sharing_mode(vk::SharingMode::EXCLUSIVE)
                .push_next(&mut external);
            let mut image = Self {
                device: device.clone(),
                raw: raw.clone(),
                image: raw.create_image(&create, None).map_err(vk_error)?,
                family: device.graphics_queue_family(),
                memory: vk::DeviceMemory::null(),
                size: rune_gpu::Extent3d {
                    width: w,
                    height: h,
                    depth_or_array_layers: 1,
                },
            };
            let req = raw.get_image_memory_requirements(image.image);
            let props = instance.get_physical_device_memory_properties(physical);
            let index = (0..props.memory_type_count)
                .find(|&i| {
                    req.memory_type_bits & (1 << i) != 0
                        && props.memory_types[i as usize]
                            .property_flags
                            .contains(vk::MemoryPropertyFlags::DEVICE_LOCAL)
                })
                .ok_or("no device local memory")?;
            let mut export = vk::ExportMemoryAllocateInfo::default().handle_types(MEM);
            let mut dedicated = vk::MemoryDedicatedAllocateInfo::default().image(image.image);
            let alloc = vk::MemoryAllocateInfo::default()
                .allocation_size(req.size)
                .memory_type_index(index)
                .push_next(&mut export)
                .push_next(&mut dedicated);
            image.memory = raw.allocate_memory(&alloc, None).map_err(vk_error)?;
            raw.bind_image_memory(image.image, image.memory, 0)
                .map_err(vk_error)?;
            let mem = khr::external_memory_fd::Device::new(&instance, &raw);
            let get = vk::MemoryGetFdInfoKHR::default()
                .memory(image.memory)
                .handle_type(MEM);
            let memory = OwnedFd::from_raw_fd(mem.get_memory_fd(&get).map_err(vk_error)?);
            // GL_EXT_semaphore needs a binary semaphore for its explicit queue
            // ownership operations. The worker is its only signaler and waiter.
            let sem = khr::external_semaphore_fd::Device::new(&instance, &raw);
            let mut export = vk::ExportSemaphoreCreateInfo::default().handle_types(SEM);
            let create = vk::SemaphoreCreateInfo::default().push_next(&mut export);
            let handle = raw.create_semaphore(&create, None).map_err(vk_error)?;
            let get = vk::SemaphoreGetFdInfoKHR::default()
                .semaphore(handle)
                .handle_type(SEM);
            let fd = sem.get_semaphore_fd(&get);
            raw.destroy_semaphore(handle, None);
            let semaphore = OwnedFd::from_raw_fd(fd.map_err(vk_error)?);
            Ok((
                image,
                Handles {
                    memory,
                    semaphore,
                    bytes: req.size,
                },
            ))
        }
    }

    fn barrier(&self, encoder: &mut rune_gpu::CommandEncoder, acquire: bool) -> Result<(), String> {
        let external = vk::QUEUE_FAMILY_EXTERNAL;
        let read = vk::AccessFlags::TRANSFER_READ;
        let none = vk::AccessFlags::empty();
        let (from, to, src, dst) = if acquire {
            (external, self.family, none, read)
        } else {
            (self.family, external, read, none)
        };
        let layout = vk::ImageLayout::TRANSFER_SRC_OPTIMAL;
        let range = vk::ImageSubresourceRange::default()
            .aspect_mask(vk::ImageAspectFlags::COLOR)
            .level_count(1)
            .layer_count(1);
        let barrier = vk::ImageMemoryBarrier::default()
            .image(self.image)
            .old_layout(layout)
            .new_layout(layout)
            .src_queue_family_index(from)
            .dst_queue_family_index(to)
            .src_access_mask(src)
            .dst_access_mask(dst)
            .subresource_range(range);
        // SAFETY: encoder and source use the same device. Only transfer queue
        // ownership here, leaving the layout tracked by Rune unchanged.
        unsafe {
            encoder
                .with_raw_vk_cmd(|_, command| {
                    self.raw.cmd_pipeline_barrier(
                        vk::CommandBuffer::from_raw(command.as_raw()),
                        vk::PipelineStageFlags::ALL_COMMANDS,
                        vk::PipelineStageFlags::ALL_COMMANDS,
                        vk::DependencyFlags::empty(),
                        &[],
                        &[],
                        &[barrier],
                    );
                })
                .ok_or_else(|| "no Vulkan command encoder".into())
        }
    }

    fn copy(
        self: &Arc<Self>,
        queue: &rune_gpu::Queue,
        lease: Arc<()>,
    ) -> Result<rune_gpu::Texture, String> {
        let device = &self.device;
        let mut desc = rune_gpu::TextureDescriptor {
            label: Some("WebGL shared source"),
            size: self.size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: rune_gpu::TextureDimension::D2,
            format: rune_gpu::TextureFormat::Rgba8Unorm,
            usage: rune_gpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        };
        let keep = self.clone();
        // SAFETY: ANGLE released this exact image in TRANSFER_SRC_OPTIMAL
        // and completed glFinish before the socket acknowledgement. The drop
        // callback holds image + memory even if the context closes mid-copy.
        let source = unsafe {
            device.texture_from_vk_image_with_components(
                rune_vk::Image::from_raw(self.image.as_raw()),
                &desc,
                Some(Box::new(move || drop(keep))),
                rune_vk::ComponentMapping::default(),
                rune_vk::ImageLayout::TRANSFER_SRC_OPTIMAL,
            )
        };
        desc.label = Some("WebGL canvas");
        // The same retained copy is sampled for display and used for explicit
        // canvas snapshots. A normal frame never maps or reads its pixels.
        desc.usage = rune_gpu::TextureUsages::COPY_DST
            | rune_gpu::TextureUsages::TEXTURE_BINDING
            | rune_gpu::TextureUsages::COPY_SRC;
        let dst = device.create_texture(&desc);
        let mut commands = device.create_command_encoder(&Default::default());
        let mut acquire = device.create_command_encoder(&Default::default());
        let mut release = device.create_command_encoder(&Default::default());
        self.barrier(&mut acquire, true)?;
        commands.copy_texture_to_texture(source.as_image_copy(), dst.as_image_copy(), self.size);
        self.barrier(&mut release, false)?;
        queue.submit([acquire.finish(), commands.finish(), release.finish()]);
        queue.on_submitted_work_done(move || drop(lease));
        Ok(dst)
    }
}

#[derive(Clone)]
pub struct Frame {
    image: Arc<Image>,
    lease: Arc<()>,
    result: Arc<OnceLock<Result<rune_gpu::Texture, String>>>,
}
impl Frame {
    pub fn width(&self) -> u32 {
        self.image.size.width
    }
    pub fn height(&self) -> u32 {
        self.image.size.height
    }
    pub fn flip_y(&self) -> bool {
        true
    }
    pub fn texture(
        &self,
        device: &rune_gpu::Device,
        queue: &rune_gpu::Queue,
    ) -> Result<rune_gpu::Texture, String> {
        if !crate::gpu::same_device(&self.image.device, device) {
            return Err("WebGL GPU changed".into());
        }
        self.result
            .get_or_init(|| self.image.copy(queue, self.lease.clone()))
            .clone()
    }
}

#[derive(Default)]
struct Slot {
    image: Option<Arc<Image>>,
    lease: Weak<()>,
}
#[derive(Default)]
pub(crate) struct Slots {
    pool: [Slot; SLOTS],
    pending: Option<Handles>,
}
impl Worker {
    /// None when the compositor holds every image for longer than `wait`.
    pub(crate) fn frame(
        &mut self,
        wait: Duration,
        w: u32,
        h: u32,
    ) -> Result<Option<(Frame, u8)>, String> {
        let (device, _) = crate::gpu::device().ok_or("no Rune GPU")?;
        let deadline = Instant::now() + wait;
        let (index, slot) = loop {
            if let Some(found) = self
                .slots
                .pool
                .iter_mut()
                .enumerate()
                .find(|(_, s)| s.lease.strong_count() == 0)
            {
                break found;
            }
            // A finished copy gives its lease back in a callback, which otherwise runs only when the window draws.
            let _ = device.poll(rune_gpu::PollType::Poll);
            if self.slots.pool.iter().any(|s| s.lease.strong_count() == 0) {
                continue;
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            std::thread::sleep(Duration::from_millis(1));
        };
        let mut id = index as u8;
        if !slot.image.as_ref().is_some_and(|s| {
            s.size.width == w && s.size.height == h && crate::gpu::same_device(&s.device, &device)
        }) {
            let (image, handles) = Image::new(&device, w, h)?;
            self.slots.pending = Some(handles);
            slot.image = Some(Arc::new(image));
            id |= NEW;
        }
        let lease = Arc::new(());
        slot.lease = Arc::downgrade(&lease);
        Ok(Some((
            Frame {
                image: slot.image.as_ref().unwrap().clone(),
                lease,
                result: Default::default(),
            },
            id,
        )))
    }
    pub(crate) fn sent(&mut self, wire: &mut Wire, slot: u8) -> Result<(), String> {
        if slot & NEW != 0 {
            let handles = self
                .slots
                .pending
                .take()
                .ok_or("missing WebGL allocation")?;
            wire.write_all(&handles.bytes.to_le_bytes())
                .map_err(io_error)?;
            for fd in [handles.memory, handles.semaphore] {
                wire.writable().map_err(io_error)?;
                mailbox::transfer(wire.socket, Some(fd.as_raw_fd()))?;
            }
        }
        Ok(())
    }
}
