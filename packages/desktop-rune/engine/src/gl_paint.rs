//! Composite a page in CSS color space, then apply the Rune slot's clip and
//! opacity once. No intermediate target, frame download or extra submission.
use rune::render::{CLIP_WGSL, EffectSite};
use std::collections::HashMap;
use std::fmt::Write;
use stella_htmlpage::{GpuPage, page::Layer};
use wgpu::util::DeviceExt;
use wgpu::{Device, Queue, TextureFormat as Format};

const LABEL: Option<&str> = Some("WebGL page");
const MAX_TEXTURES: usize = 16;
const HEADER: usize = 7;
type Uniform = [[f32; 4]; HEADER + 2 * MAX_TEXTURES];

struct Upload {
    texture: wgpu::Texture,
    blob: Option<u64>,
}

pub struct Painter {
    sampler: wgpu::Sampler,
    pipelines: HashMap<(Format, usize), wgpu::RenderPipeline>,
    uploads: Vec<Upload>,
    views: Vec<wgpu::TextureView>,
    uniform: Uniform,
    buffer: Option<([u8; size_of::<Uniform>()], wgpu::Buffer)>,
    bindings: Option<(Format, wgpu::BindGroup)>,
}

impl Painter {
    pub fn new(device: &Device) -> Self {
        Self {
            sampler: device.create_sampler(&wgpu::SamplerDescriptor {
                label: LABEL,
                mag_filter: wgpu::FilterMode::Linear,
                min_filter: wgpu::FilterMode::Linear,
                ..Default::default()
            }),
            pipelines: HashMap::new(),
            uploads: Vec::new(),
            views: Vec::new(),
            uniform: [[0.; 4]; HEADER + 2 * MAX_TEXTURES],
            buffer: None,
            bindings: None,
        }
    }

    pub fn prepare(&mut self, device: &Device, queue: &Queue, page: &GpuPage) -> Result<(), String> {
        self.bindings = None;
        self.views.clear();
        let limits = device.limits();
        let count = page.layers.len()
            + page
                .layers
                .iter()
                .filter(|l| matches!(l, Layer::Image { mask: Some(_), .. }))
                .count();
        if count > MAX_TEXTURES.min(limits.max_sampled_textures_per_shader_stage as usize) {
            return Err("WebGL page exceeds the GPU texture binding limit".into());
        }
        let (w, h) = (page.width, page.height);
        if w == 0 || h == 0 {
            return Err("Empty WebGL viewport".into());
        }
        self.uniform[6][0] = if page.dark { 0. } else { 1. };
        let mut uploaded = 0;
        for layer in &page.layers {
            let (texture, mut rows, alpha, premultiplied, nearest) = match layer {
                Layer::Image {
                    id,
                    transform,
                    mask,
                    nearest,
                } => {
                    let image = page.images.get(id).ok_or("Missing WebGL frame")?;
                    let rows = inverse(*transform, w, h, image.frame.flip_y())?;
                    if let Some(mask) = mask {
                        let texture = self.upload(device, queue, uploaded, w, h, mask, None)?;
                        uploaded += 1;
                        self.push(texture, [[0., 0., 0., -1.], [0.; 4]]);
                    }
                    let texture = image.frame.texture(device, queue)?;
                    (texture, rows, image.alpha, image.premultiplied, *nearest)
                }
                Layer::Pixels {
                    width,
                    height,
                    bytes,
                    premultiplied,
                    nearest,
                } => {
                    let texture = self.upload(device, queue, uploaded, *width, *height, bytes.data(), Some(bytes.id()))?;
                    uploaded += 1;
                    (texture, [[1., 0., 0., 0.], [0., 1., 0., 0.]], true, *premultiplied, *nearest)
                }
            };
            rows[0][3] = if !alpha {
                0.
            } else if premultiplied {
                1.
            } else {
                2.
            };
            rows[1][3] = f32::from(nearest);
            self.push(texture, rows);
        }
        self.uploads.truncate(uploaded);
        Ok(())
    }

    fn push(&mut self, texture: wgpu::Texture, rows: [[f32; 4]; 2]) {
        let offset = HEADER + 2 * self.views.len();
        self.uniform[offset..offset + 2].copy_from_slice(&rows);
        self.views.push(texture.create_view(&Default::default()));
    }

    fn upload(
        &mut self,
        device: &Device,
        queue: &Queue,
        index: usize,
        width: u32,
        height: u32,
        bytes: &[u8],
        blob: Option<u64>,
    ) -> Result<wgpu::Texture, String> {
        let (format, stride) = if blob.is_some() {
            (Format::Rgba8Unorm, 4)
        } else {
            (Format::R8Unorm, 1)
        };
        if width == 0
            || height == 0
            || width.max(height) > device.limits().max_texture_dimension_2d
            || bytes.len() as u64 != u64::from(width) * u64::from(height) * stride as u64
        {
            return Err("Invalid WebGL overlay size".into());
        }
        let size = wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        };
        if self
            .uploads
            .get(index)
            .is_some_and(|u| u.texture.size() != size || u.texture.format() != format)
        {
            self.uploads.truncate(index);
        }
        if index == self.uploads.len() {
            let texture = device.create_texture(&wgpu::TextureDescriptor {
                label: LABEL,
                size,
                format,
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                usage: wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            });
            self.uploads.push(Upload { texture, blob: None });
        }
        let upload = &mut self.uploads[index];
        if blob.is_none() || blob != upload.blob {
            queue.write_texture(
                upload.texture.as_image_copy(),
                bytes,
                wgpu::TexelCopyBufferLayout {
                    bytes_per_row: Some(width * stride),
                    ..Default::default()
                },
                size,
            );
            upload.blob = blob;
        }
        Ok(upload.texture.clone())
    }

    pub fn draw(&mut self, device: &Device, _queue: &Queue, pass: &mut wgpu::RenderPass<'_>, site: &EffectSite<'_>) {
        let [w, h] = site.size;
        let [x, y, sw, sh] = site.scissor;
        let inst = site.instance;
        if w == 0 || h == 0 || sw == 0 || sh == 0 || site.opacity <= 0. || inst.rect[2] <= 0. || inst.rect[3] <= 0. {
            return;
        }
        self.uniform[0] = inst.rect;
        self.uniform[1] = inst.radii;
        self.uniform[2] = inst.clip;
        self.uniform[3] = inst.fade.map(f32::from_bits);
        self.uniform[4] = [site.origin[0], site.origin[1], w as f32, h as f32];
        self.uniform[5] = [site.opacity, site.slant, site.fade_stops[0], site.fade_stops[1]];
        self.uniform[6][1] = f32::from(site.srgb_blend);
        let bytes = self.uniform.map(|row| row.map(f32::to_ne_bytes));
        let bytes = bytes.as_flattened().as_flattened();
        // The same page can be drawn in multiple targets in one command buffer.
        // Queue writes to a shared uniform would change all those draws at once.
        if self.buffer.as_ref().is_none_or(|(last, _)| last != bytes) {
            let buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: LABEL,
                contents: bytes,
                usage: wgpu::BufferUsages::UNIFORM,
            });
            self.buffer = Some((bytes.try_into().unwrap(), buffer));
            self.bindings = None;
        }
        let n = self.views.len();
        let pipe = self
            .pipelines
            .entry((site.format, n))
            .or_insert_with(|| pipeline(device, site.format, n));
        if self.bindings.as_ref().is_none_or(|(format, _)| *format != site.format) {
            let mut entries = Vec::with_capacity(n + 2);
            entries.push(wgpu::BindGroupEntry {
                binding: 0,
                resource: self.buffer.as_ref().unwrap().1.as_entire_binding(),
            });
            if n > 0 {
                entries.push(wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&self.sampler),
                });
            }
            for (i, view) in self.views.iter().enumerate() {
                entries.push(wgpu::BindGroupEntry {
                    binding: i as u32 + 2,
                    resource: wgpu::BindingResource::TextureView(view),
                });
            }
            let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: LABEL,
                layout: &pipe.get_bind_group_layout(0),
                entries: &entries,
            });
            self.bindings = Some((site.format, group));
        }
        pass.set_viewport(0., 0., w as f32, h as f32, 0., 1.);
        pass.set_scissor_rect(x, y, sw, sh);
        pass.set_pipeline(pipe);
        pass.set_bind_group(0, &self.bindings.as_ref().unwrap().1, &[]);
        pass.draw(0..4, 0..1);
    }
}

fn inverse(transform: [f32; 6], w: u32, h: u32, flip_y: bool) -> Result<[[f32; 4]; 2], String> {
    let [a, b, c, d, e, f] = transform.map(f64::from);
    let (w, h) = (f64::from(w), f64::from(h));
    let det = a * d - b * c;
    let mut rows = [
        [d * w / det, -c * h / det, (c * f - d * e) / det, 0.],
        [-b * w / det, a * h / det, (b * e - a * f) / det, 0.],
    ];
    if flip_y {
        rows[1] = [-rows[1][0], -rows[1][1], 1. - rows[1][2], 0.];
    }
    let rows = rows.map(|r| r.map(|v| v as f32));
    if !rows.iter().flatten().all(|v| v.is_finite()) {
        return Err("Invalid WebGL canvas transform".into());
    }
    Ok(rows)
}

fn pipeline(device: &Device, format: Format, count: usize) -> wgpu::RenderPipeline {
    // Separate bindings work without optional texture-array indexing features.
    let mut source = [CLIP_WGSL, "\n", include_str!("gl_paint.wgsl")].concat();
    for i in 0..count {
        writeln!(source, "@group(0) @binding({}) var tex{i}: texture_2d<f32>;", i + 2).unwrap();
    }
    source.push_str(
        "@fragment fn fs(@builtin(position) pixel: vec4f) -> @location(0) vec4f {\n\
        let pos = pixel.xy + page.target_px.xy;\n\
        let uv = (pos - page.rect.xy) / page.rect.zw;\n\
        var state = vec4f(vec3f(page.color.x), -1.);\n",
    );
    for i in 0..count {
        writeln!(source, "state = over(state, uv, tex{i}, page.layers[{i}]);").unwrap();
    }
    source.push_str("return finish(state.rgb, pos); }");
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: LABEL,
        source: wgpu::ShaderSource::Wgsl(source.into()),
    });
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: LABEL,
        layout: None,
        vertex: wgpu::VertexState {
            module: &module,
            entry_point: Some("vs"),
            compilation_options: Default::default(),
            buffers: &[],
        },
        fragment: Some(wgpu::FragmentState {
            module: &module,
            entry_point: Some("fs"),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState {
                format,
                blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        primitive: wgpu::PrimitiveState {
            topology: wgpu::PrimitiveTopology::TriangleStrip,
            ..Default::default()
        },
        depth_stencil: None,
        multisample: Default::default(),
        multiview_mask: None,
        cache: None,
    })
}
