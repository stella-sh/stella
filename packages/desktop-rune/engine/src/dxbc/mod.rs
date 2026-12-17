//! Stella's DX12 shaders, looked up after Rune's built-ins. Keys include the exact
//! translated HLSL, entry point, profile and FXC flags; stale entries safely miss.
//!
//! Refresh on Windows after a shader/compiler change. Start the new engine with
//! RUNE_WGPU_HLSL_CAPTURE set to an empty directory. Exercise light blits, window
//! swaps (including blur and shape morphs) and WebGL pages. Unset the variable,
//! then run from the pinned Rune checkout, with absolute paths:
//!
//! cargo run -p rune --example regen_wgpu_dxbc -- --out <engine>/src/dxbc/wgpu_dxbc.bin <engine>/src/dxbc/wgpu_dxbc_table.rs <capture-dir>...
//!
//! Pass every capture directory together; the generator replaces both files.

include!("wgpu_dxbc_table.rs");

pub fn register() {
    rune::render::add_precompiled_dxbc(SPANS, include_bytes!("wgpu_dxbc.bin"));
}
