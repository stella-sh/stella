//! stella-mobile-engine: Stella's Rune engine for phones.
//!
//! The desktop engine (`packages/desktop-rune/engine`) is a binary that spawns a Bun host and
//! reads its frames from a pipe. On a phone the TS UI runs in the app's own JavaScriptCore (iOS)
//! or V8 (Android, through Javet) on a JS thread, and this library is linked into the app:
//!
//! - the TS side hands each React commit's frame to [`ffi::sme_push`] (any thread);
//! - the app's display link (iOS `CADisplayLink`, Android `Choreographer`) calls
//!   [`ffi::sme_frame`] on the main thread, which drains frames, rebuilds the dirty tree into
//!   Rune `El`s and presents one Metal (iOS) or Vulkan (Android) frame through
//!   `rune::embed::LayerHost`;
//! - engine events (presses, layout, scroll, ...) reach the TS side as the same JSON lines the
//!   desktop host reads, through the app's event callback.
//!
//! Tree, props, styles, text, markdown, media, effects (`rune-fx` Liquid Glass) and the hot-swap
//! view, Stella Views' program runs (`views.rs`, PsychoScript) and the relayed device link
//! (`p2p.rs`, crate stella-p2p) and native HTML pages (`html_page.rs`, `<htmlpage>`: crate stella-htmlpage, Blitz
//! with Hermes for page scripts) are the desktop modules themselves, included by path. Only
//! windowing, commands, native text fields and the transport live in `mobile/`.

#![allow(dead_code)]

#[path = "../../../desktop-rune/engine/src/audio_file.rs"]
mod audio_file;
#[path = "../../../desktop-rune/engine/src/backdrop.rs"]
mod backdrop;
#[path = "../../../desktop-rune/engine/src/engine.rs"]
mod engine;
#[path = "../../../desktop-rune/engine/src/fx.rs"]
mod fx;
#[path = "../../../desktop-rune/engine/src/html_page.rs"]
mod html_page;
#[path = "../../../desktop-rune/engine/src/rune_page.rs"]
mod rune_page;
#[path = "../../../desktop-rune/engine/src/keys.rs"]
mod keys;
#[path = "../../../desktop-rune/engine/src/markdown.rs"]
mod markdown;
#[path = "../../../desktop-rune/engine/src/media.rs"]
mod media;
#[path = "../../../desktop-rune/engine/src/metrics.rs"]
mod metrics;
#[path = "../../../desktop-rune/engine/src/motion.rs"]
mod motion;
#[path = "../../../desktop-rune/engine/src/p2p.rs"]
mod p2p;
#[path = "../../../desktop-rune/engine/src/props.rs"]
mod props;
#[path = "../../../desktop-rune/engine/src/protocol.rs"]
mod protocol;
#[path = "../../../desktop-rune/engine/src/scroll_indicator.rs"]
mod scroll_indicator;
#[path = "../../../desktop-rune/engine/src/style.rs"]
mod style;
#[path = "../../../desktop-rune/engine/src/surface.rs"]
mod surface;
#[path = "../../../desktop-rune/engine/src/swap_view.rs"]
mod swap_view;
#[path = "../../../desktop-rune/engine/src/swapfx.rs"]
mod swapfx;
#[path = "../../../desktop-rune/engine/src/text.rs"]
mod text;
#[path = "../../../desktop-rune/engine/src/to_host.rs"]
mod to_host;
#[path = "../../../desktop-rune/engine/src/tree.rs"]
mod tree;
#[path = "../../../desktop-rune/engine/src/trim.rs"]
mod trim;
#[path = "../../../desktop-rune/engine/src/view.rs"]
mod view;
#[path = "../../../desktop-rune/engine/src/views.rs"]
mod views;

#[path = "mobile/a11y.rs"]
mod a11y;
#[path = "mobile/commands.rs"]
mod commands;
#[path = "mobile/control.rs"]
mod control;
#[path = "mobile/handoff.rs"]
mod handoff;
#[path = "mobile/input.rs"]
mod input;
#[path = "mobile/native.rs"]
mod native;
#[cfg(any(target_os = "ios", target_os = "android"))]
#[path = "mobile/webview.rs"]
mod webview;
#[path = "mobile/pump.rs"]
mod pump;
#[path = "mobile/stage.rs"]
mod stage;
#[path = "mobile/trace.rs"]
mod trace;
#[cfg(any(target_os = "android", target_os = "ios"))]
#[path = "mobile/video.rs"]
mod video;
#[path = "mobile/view_frames.rs"]
mod view_frames;
#[path = "mobile/windows.rs"]
mod windows;

pub mod ffi;

#[cfg(target_os = "android")]
mod android;
