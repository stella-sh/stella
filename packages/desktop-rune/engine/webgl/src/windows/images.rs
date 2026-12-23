//! Three leased, host-owned D3D12 images per WebGL context. D3D11 resolves
//! into the selected image, never into CPU or JS memory. The parent receives
//! a completion reply, not an arbitrary handle or a queue wait on a foreign
//! fence. Until the compositor releases its last clone, the image is frozen.
use super::Worker;
use crate::{Socket, angle::Surface, client::Wire, dispatch::Dispatch, io_error};
use glow::HasContext;
use rune_gpu::win_com::{DxWrapper, d3d12 as rune_d3d12};
use std::io::{self, Read, Write};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows::Win32::{
    Foundation::{GENERIC_ALL, HANDLE, WAIT_OBJECT_0},
    Graphics::{Direct3D11::*, Direct3D12::*, Dxgi::Common::*},
    System::Threading::{CreateEventW, WaitForSingleObject},
};
use windows::core::Interface;

const SLOTS: usize = 3;
const NEW: u8 = 0x80;

pub(super) fn adapter() -> io::Result<u64> {
    let (device, _) = crate::gpu::device().ok_or_else(|| io::Error::other("missing Rune GPU"))?;
    let id = device.adapter_luid();
    Ok((id.HighPart as u64) << 32 | id.LowPart as u64)
}

struct Image {
    texture: rune_gpu::Texture,
    device: rune_gpu::Device,
    handle: OwnedHandle,
}

/// The page owns a frame until it is superseded. Compositor submissions
/// retain another clone through their GPU completion callback.
#[derive(Clone)]
pub struct Frame(Arc<Image>);
impl Frame {
    pub fn width(&self) -> u32 {
        self.0.texture.width()
    }
    pub fn height(&self) -> u32 {
        self.0.texture.height()
    }
    pub fn flip_y(&self) -> bool {
        true
    }
    pub fn texture(
        &self,
        device: &rune_gpu::Device,
        _: &rune_gpu::Queue,
    ) -> Result<rune_gpu::Texture, String> {
        if !crate::gpu::same_device(&self.0.device, device) {
            return Err("WebGL compositor device changed".into());
        }
        Ok(self.0.texture.clone())
    }
}

impl Image {
    fn new(device: rune_gpu::Device, width: u32, height: u32) -> Result<Self, String> {
        crate::dims(width, height)?;
        let desc = rune_gpu::TextureDescriptor {
            label: Some("WebGL drawing buffer"),
            size: rune_gpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: rune_gpu::TextureDimension::D2,
            format: rune_gpu::TextureFormat::Rgba8Unorm,
            // COPY_SRC is for an explicit script snapshot, never presentation.
            usage: rune_gpu::TextureUsages::TEXTURE_BINDING | rune_gpu::TextureUsages::COPY_SRC,
            view_formats: &[],
        };
        // SAFETY: the raw device is borrowed from Rune and both
        // descriptions specify a single-sample, one-mip RGBA8 texture. Shared
        // simultaneous-access textures implicitly promote from COMMON for
        // shader reads, and decay to COMMON at the end of each submission.
        let (texture, handle) = unsafe {
            // Rune reaches D3D12 through its own COM tables; the objects are the same.
            let pointer = DxWrapper::as_raw(device.raw_d3d12_device());
            let raw = ID3D12Device::from_raw_borrowed(&pointer).ok_or("no D3D12 device")?;
            let mut resource: Option<ID3D12Resource> = None;
            raw.CreateCommittedResource(
                &D3D12_HEAP_PROPERTIES {
                    Type: D3D12_HEAP_TYPE_DEFAULT,
                    CreationNodeMask: 1,
                    VisibleNodeMask: 1,
                    ..Default::default()
                },
                D3D12_HEAP_FLAG_SHARED,
                &D3D12_RESOURCE_DESC {
                    Dimension: D3D12_RESOURCE_DIMENSION_TEXTURE2D,
                    Width: width as u64,
                    Height: height,
                    DepthOrArraySize: 1,
                    MipLevels: 1,
                    Format: DXGI_FORMAT_R8G8B8A8_UNORM,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Flags: D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET
                        | D3D12_RESOURCE_FLAG_ALLOW_SIMULTANEOUS_ACCESS,
                    ..Default::default()
                },
                D3D12_RESOURCE_STATE_COMMON,
                None,
                &mut resource,
            )
            .map_err(|e| format!("WebGL D3D12 image: {e}"))?;
            let resource = resource.ok_or("missing WebGL image")?;
            let handle = raw
                .CreateSharedHandle(&resource, None, GENERIC_ALL.0, None)
                .map_err(|e| format!("WebGL shared image: {e}"))?;
            let handle = OwnedHandle::from_raw_handle(handle.0);
            let resource = <rune_d3d12::ID3D12Resource as DxWrapper>::from_raw(resource.into_raw());
            let texture =
                device.texture_from_d3d12(resource, &desc, rune_d3d12::D3D12_RESOURCE_STATE_COMMON);
            (texture, handle)
        };
        Ok(Self {
            texture,
            device,
            handle,
        })
    }
}

#[derive(Default)]
pub(super) struct Pool([Option<Arc<Image>>; SLOTS]);
impl Worker {
    /// None when the compositor holds every image for longer than `wait`.
    pub(crate) fn frame(
        &mut self,
        wait: Duration,
        w: u32,
        h: u32,
    ) -> Result<Option<(Frame, u8)>, String> {
        let (device, _) = crate::gpu::device().ok_or("missing Rune GPU")?;
        let start = Instant::now();
        loop {
            for (index, slot) in self.images.0.iter_mut().enumerate() {
                if slot
                    .as_ref()
                    .is_some_and(|image| Arc::strong_count(image) > 1)
                {
                    continue;
                }
                let mut tag = index as u8;
                if !slot.as_ref().is_some_and(|image| {
                    image.texture.width() == w
                        && image.texture.height() == h
                        && crate::gpu::same_device(&image.device, &device)
                }) {
                    *slot = Some(Arc::new(Image::new(device, w, h)?));
                    tag |= NEW;
                }
                return Ok(Some((Frame(slot.as_ref().unwrap().clone()), tag)));
            }
            // A delayed completion shouldn't spin or recycle a live image.
            let _ = device.poll(rune_gpu::PollType::Poll);
            if self
                .images
                .0
                .iter()
                .flatten()
                .any(|image| Arc::strong_count(image) == 1)
            {
                continue;
            }
            if start.elapsed() >= wait {
                return Ok(None);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    pub(crate) fn sent(&mut self, wire: &mut Wire, tag: u8) -> Result<(), String> {
        if tag & NEW != 0 {
            let image = self.images.0[usize::from(tag & !NEW)]
                .as_ref()
                .ok_or("missing GPU image")?;
            let remote = self
                .process
                .duplicate(HANDLE(image.handle.as_raw_handle()))
                .map_err(io_error)?;
            wire.write_all(&(remote as u64).to_le_bytes())
                .map_err(io_error)?;
        }
        Ok(())
    }
}

pub(crate) struct Exporter {
    context: ID3D11DeviceContext4,
    fence: ID3D11Fence,
    event: OwnedHandle,
    serial: u64,
    slots: [Option<ID3D11Texture2D>; SLOTS],
}
impl Exporter {
    pub(crate) fn new(surface: &Surface) -> Result<Self, String> {
        // SAFETY: all D3D11 objects are worker-thread private. The event and
        // fence are never shared with the parent.
        let create = || -> windows::core::Result<_> {
            unsafe {
                let dev = surface.device.cast::<ID3D11Device5>()?;
                let context = dev.GetImmediateContext()?.cast::<ID3D11DeviceContext4>()?;
                let mut fence = None;
                dev.CreateFence(0, D3D11_FENCE_FLAG_NONE, &mut fence)?;
                let event = OwnedHandle::from_raw_handle(CreateEventW(None, false, false, None)?.0);
                Ok((context, fence, event))
            }
        };
        let (context, fence, event) =
            create().map_err(|e| format!("WebGL GPU synchronization: {e}"))?;
        Ok(Self {
            context,
            fence: fence.ok_or("no GPU fence")?,
            event,
            serial: 0,
            slots: Default::default(),
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn present(
        &mut self,
        socket: &mut Socket,
        surface: &Surface,
        d: &mut Dispatch,
        w: u32,
        h: u32,
        preserve: bool,
        tag: u8,
    ) -> Result<(), String> {
        let slot = self
            .slots
            .get_mut(usize::from(tag & !NEW))
            .ok_or("invalid GPU slot")?;
        if tag & NEW != 0 {
            let mut wire = [0; 8];
            socket.read_exact(&mut wire).map_err(io_error)?;
            let handle = HANDLE(u64::from_le_bytes(wire) as usize as *mut _);
            if handle.is_invalid() {
                return Err("invalid GPU handle".into());
            }
            // SAFETY: the trusted host duplicated one owned texture handle
            // into this child, not a name. Close it even if opening fails.
            let owned = unsafe { OwnedHandle::from_raw_handle(handle.0) };
            let device: ID3D11Device1 = surface.device.cast().map_err(|e| e.to_string())?;
            let image: ID3D11Texture2D =
                unsafe { device.OpenSharedResource1(HANDLE(owned.as_raw_handle())) }
                    .map_err(|e| format!("opening WebGL shared image: {e}"))?;
            *slot = Some(image);
        }
        let target = slot.as_ref().ok_or("missing GPU texture")?;
        let source = surface.color.as_ref().ok_or("missing drawing buffer")?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { target.GetDesc(&mut desc) };
        if desc.Width != w
            || desc.Height != h
            || desc.Format != DXGI_FORMAT_R8G8B8A8_UNORM
            || desc.SampleDesc.Count != 1
            || desc.ArraySize != 1
            || desc.MipLevels != 1
        {
            return Err("mismatched WebGL texture".into());
        }
        self.serial += 1;
        let serial = self.serial;
        d.present_gpu(w, h, preserve, |gl| {
            // SAFETY: flush ANGLE's work into its immediate context. Neither
            // resolve nor copy mutates ANGLE's pipeline bindings. Queue the
            // fence before discard so the next frame cannot overwrite this one.
            unsafe {
                gl.flush();
                if surface.samples > 1 {
                    self.context
                        .ResolveSubresource(target, 0, source, 0, desc.Format);
                } else {
                    self.context.CopyResource(target, source);
                }
                self.context
                    .Signal(&self.fence, serial)
                    .map_err(|e| e.to_string())?;
                self.context.Flush();
            }
            Ok(())
        })?;
        // SAFETY: this auto-reset event is live for the whole CPU wait. A
        // removed device signals UINT64_MAX; never expose an unfinished image.
        unsafe {
            if self.fence.GetCompletedValue() < serial {
                let event = HANDLE(self.event.as_raw_handle());
                self.fence
                    .SetEventOnCompletion(serial, event)
                    .map_err(|e| e.to_string())?;
                // Windows itself takes away a GPU that hangs, and the host ends a worker that stands still.
                while WaitForSingleObject(event, 1000) != WAIT_OBJECT_0 {
                    self.context
                        .GetDevice()
                        .and_then(|device| device.GetDeviceRemovedReason())
                        .map_err(|_| "WebGL device lost")?;
                }
            }
            if self.fence.GetCompletedValue() != serial {
                return Err("WebGL device lost".into());
            }
        }
        Ok(())
    }
}
