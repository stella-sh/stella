//! Desktop WebGL pages are regular Rune paint slots. Imported textures are
//! sampled in their real stacking position, not presented in a child window.
//! Only completed, host-owned graphics objects reach this side of the fence.
use crate::gl_paint::Painter;
use rune::compose::{Frame, GpuHandle};
use rune::render::{EffectSite, KIND_EFFECT};
use std::collections::HashMap;
use std::sync::Arc;
use stella_htmlpage::GpuPage;

pub const ROLE: f32 = 5.0;

pub fn remember(gpu: &GpuHandle) {
    #[cfg(target_os = "macos")]
    stella_htmlpage::GlFrame::install_metal(
        rune_gpu::metal::raw_device,
        rune_gpu::metal::texture_from_raw,
    );
    let handle = gpu.clone();
    stella_htmlpage::gpu::install(move || {
        handle.with(|device, queue| (device.clone(), queue.clone()))
    });
}

struct Page {
    painter: Painter,
    contents: Option<Arc<GpuPage>>,
    seen: bool,
}

#[derive(Default)]
pub struct Pages(HashMap<u32, Page>);

impl Pages {
    pub fn prepare(&mut self, frame: &mut Frame<'_, crate::windows::Win>, changed: &mut Vec<u32>) {
        for entry in self.0.values_mut() {
            entry.seen = false;
        }
        let mut leases = Vec::new();
        for (index, inst) in frame.rt.instances.iter().enumerate() {
            if inst.params[1] != KIND_EFFECT || inst.uv[1] != ROLE {
                continue;
            }
            let node = crate::fx::effect_mark(inst);
            let Some(contents) = crate::html_page::gpu_page(node) else {
                continue;
            };
            let entry = self.0.entry(node).or_insert_with(|| Page {
                painter: Painter::new(frame.device),
                contents: None,
                seen: false,
            });
            if !entry
                .contents
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, &contents))
            {
                if let Err(reason) = entry.painter.prepare(frame.device, frame.queue, &contents) {
                    crate::html_page::gpu_failure(node, reason);
                    continue;
                }
                entry.contents = Some(contents.clone());
                changed.push(index as u32);
            }
            entry.seen = true;
            leases.push(contents);
        }
        self.0.retain(|_, entry| entry.seen);
        if !leases.is_empty() {
            // A new upload to the page can replace the cached bindings while a
            // previous draw is still on the GPU. Never recycle a slot that the
            // display queue is still sampling, including on a partial redraw.
            frame.encoder.on_submitted_work_done(move || drop(leases));
        }
    }

    pub fn draw(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        pass: &mut wgpu::RenderPass<'_>,
        site: &EffectSite<'_>,
    ) {
        if let Some(entry) = self.0.get_mut(&site.mark) {
            entry.painter.draw(device, queue, pass, site);
        }
    }
}
