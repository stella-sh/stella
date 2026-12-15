//! The embedder owns the graphics device. Install a weak handle to it, not a
//! second device or a global strong reference keeping a closed window alive.
use std::sync::{Arc, Mutex};
type Device = (wgpu::Device, wgpu::Queue);
type Acquire = Arc<dyn Fn() -> Option<Device> + Send + Sync>;
static GPU: Mutex<Option<Acquire>> = Mutex::new(None);

pub fn install(acquire: impl Fn() -> Option<Device> + Send + Sync + 'static) {
    *GPU.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(acquire));
}

pub fn device() -> Option<Device> {
    let acquire = GPU.lock().unwrap_or_else(|e| e.into_inner()).clone()?;
    acquire()
}

/// wgpu-core's Device equality compares IDs scoped to an instance. After
/// idle release Rune may recreate the instance and reuse those IDs. Compare
/// the logical HAL devices themselves, not the adapter or OS device (which
/// can be shared by distinct wgpu devices on Metal and D3D12).
pub(crate) fn same_device(owner: &wgpu::Device, current: &wgpu::Device) -> bool {
    #[cfg(windows)]
    use wgpu::hal::api::Dx12 as Backend;
    #[cfg(target_os = "macos")]
    use wgpu::hal::api::Metal as Backend;
    #[cfg(target_os = "linux")]
    use wgpu::hal::api::Vulkan as Backend;

    // SAFETY: both guards keep their devices alive. Only compare addresses.
    match unsafe { (owner.as_hal::<Backend>(), current.as_hal::<Backend>()) } {
        (Some(a), Some(b)) => std::ptr::eq(&*a, &*b),
        // Rune's custom Metal backend has no wgpu HAL. Custom device
        // equality already uses the Arc's address rather than a numeric ID.
        #[cfg(target_os = "macos")]
        (None, None) => owner == current,
        _ => false,
    }
}

/// A transferControlToOffscreen placeholder has no GL context on the page
/// thread. HTMLCanvasElement.toBlob and drawImage explicitly request its last
/// published pixels. This path is *not* used to present a frame to Rune.
pub fn snapshot(frame: &crate::backend::Frame) -> Result<Vec<u8>, String> {
    use wgpu::{BufferUsages, MapMode, TexelCopyBufferInfo, TexelCopyBufferLayout, TextureFormat};
    let (device, queue) = device().ok_or("GPU unavailable")?;
    let (w, h) = (frame.width(), frame.height());
    let len = crate::dims(w, h)?;
    let stride = (w * 4).next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
    let source = frame.texture(&device, &queue)?;
    let bgra = match source.format() {
        TextureFormat::Rgba8Unorm => false,
        TextureFormat::Bgra8Unorm => true,
        _ => return Err("unsupported WebGL frame format".into()),
    };
    if !source.usage().contains(wgpu::TextureUsages::COPY_SRC) {
        return Err("WebGL snapshot unavailable".into());
    }
    let staging = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("OffscreenCanvas explicit snapshot"),
        size: u64::from(stride) * u64::from(h),
        usage: BufferUsages::COPY_DST | BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let mut encoder = device.create_command_encoder(&Default::default());
    encoder.copy_texture_to_buffer(
        source.as_image_copy(),
        TexelCopyBufferInfo {
            buffer: &staging,
            layout: TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(stride),
                rows_per_image: Some(h),
            },
        },
        source.size(),
    );
    let lease = frame.clone();
    encoder.on_submitted_work_done(move || drop(lease));
    let submitted = queue.submit([encoder.finish()]);
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    staging.slice(..).map_async(MapMode::Read, move |r| {
        let _ = tx.send(r);
    });
    let timeout = std::time::Duration::from_secs(3);
    device
        .poll(wgpu::PollType::Wait {
            submission_index: Some(submitted),
            timeout: Some(timeout),
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(timeout)
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    let mapped = staging
        .slice(..)
        .get_mapped_range()
        .map_err(|e| e.to_string())?;
    let mut rgba = Vec::with_capacity(len);
    for y in 0..h {
        let sy = if frame.flip_y() { h - 1 - y } else { y };
        let start = (sy * stride) as usize;
        rgba.extend_from_slice(&mapped[start..start + (w * 4) as usize]);
    }
    if bgra {
        for p in rgba.chunks_exact_mut(4) {
            p.swap(0, 2)
        }
    }
    drop(mapped);
    staging.unmap();
    Ok(rgba)
}
