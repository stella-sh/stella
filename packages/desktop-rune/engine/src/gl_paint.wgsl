struct Layer {
    x: vec4f, // inverse affine row, alpha mode (-1 mask, 0 opaque, 1 premultiplied, 2 straight)
    y: vec4f, // inverse affine row, nearest
}
struct Page {
    rect: vec4f,
    radii: vec4f,
    clip: vec4f,
    fade: vec4u,
    target_px: vec4f, // origin, size
    shape: vec4f, // opacity, slant, fade stops
    color: vec4f, // root gray, sRGB blend
    layers: array<Layer, 16>,
}
@group(0) @binding(0) var<uniform> page: Page;
@group(0) @binding(1) var linear_sampler: sampler;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let corner = vec2f(f32(i & 1u), f32(i >> 1u));
    let p = floor(page.rect.xy) + corner * (ceil(page.rect.xy + page.rect.zw) - floor(page.rect.xy));
    let uv = (p - page.target_px.xy) / page.target_px.zw;
    return vec4f(uv * vec2f(2., -2.) + vec2f(-1., 1.), 0., 1.);
}

fn premul(c: vec4f) -> vec4f { return vec4f(c.rgb * c.a, c.a); }

// Straight-alpha texels must be premultiplied *before* filtering, otherwise
// transparent edge texels leave dark or colored outlines on scaled canvases.
fn sample_image(tex: texture_2d<f32>, uv: vec2f, mode: f32, nearest: bool) -> vec4f {
    let size = vec2f(textureDimensions(tex));
    let px = clamp(uv * size, vec2f(0.5), size - 0.5);
    if (nearest) {
        let c = textureLoad(tex, vec2i(px), 0);
        return select(c, premul(c), mode == 2.);
    }
    if (mode != 2.) { return textureSampleLevel(tex, linear_sampler, uv, 0.); }
    let lo = vec2i(px - 0.5);
    let hi = min(lo + 1, vec2i(size) - 1);
    let t = fract(px - 0.5);
    let a = premul(textureLoad(tex, lo, 0));
    let b = premul(textureLoad(tex, vec2i(hi.x, lo.y), 0));
    let c = premul(textureLoad(tex, vec2i(lo.x, hi.y), 0));
    let d = premul(textureLoad(tex, hi, 0));
    return mix(mix(a, b, t.x), mix(c, d, t.x), t.y);
}

// The root is opaque, so state.rgb is the composited CSS color and state.a
// carries the next canvas's coverage (-1 if there is no coverage texture).
fn over(state: vec4f, p: vec2f, tex: texture_2d<f32>, layer: Layer) -> vec4f {
    let mode = layer.x.w;
    if (mode < 0.) {
        return vec4f(state.rgb, textureSampleLevel(tex, linear_sampler, p, 0.).r);
    }
    let uv = vec2f(dot(layer.x.xyz, vec3f(p, 1.)), dot(layer.y.xyz, vec3f(p, 1.)));
    var coverage = state.a;
    if (coverage < 0.) {
        coverage = select(0., 1., all(uv >= vec2f(0.)) && all(uv <= vec2f(1.)));
    }
    if (coverage == 0.) { return vec4f(state.rgb, -1.); }
    let c = sample_image(tex, uv, mode, layer.y.w == 1.);
    let alpha = select(c.a, 1., mode == 0.);
    return vec4f(min(c.rgb * coverage + state.rgb * (1. - alpha * coverage), vec3f(1.)), -1.);
}

fn finish(rgb: vec3f, pos: vec2f) -> vec4f {
    let half_size = page.rect.zw * 0.5;
    let d = sd_slanted(pos - page.rect.xy - half_size, half_size, page.radii, page.shape.y);
    let clip = clip_alpha_stops(pos, page.clip, page.fade, page.shape.zw);
    let a = clamp(0.5 - d, 0., 1.) * clip * page.shape.x;
    var color = rgb;
    if (page.color.y == 0.) {
        color = select(pow((rgb + 0.055) / 1.055, vec3f(2.4)), rgb / 12.92, rgb <= vec3f(0.04045));
    }
    return vec4f(color * a, a);
}