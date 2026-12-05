//! The Rust side of the Hermes host's native ABI (`packages/hermes-host/src/native.ts`): one module per
//! namespace holding a VM-free core (bytes, strings, structs, handles), and `glue` binding those cores to a VM.

pub mod error;
pub mod handles;
pub mod events;
pub mod rt;
mod sys;
#[cfg(windows)]
mod tz;
pub mod core;
pub mod fs;
pub mod proc;
pub mod net;
pub mod tls;
mod decode;
pub mod fetch;
pub mod ws;
pub mod http;
pub mod crypto;
pub mod pq;
pub mod zlib;
pub mod sqlite;
pub mod markdown;
pub mod image;
#[cfg(feature = "intl")]
pub mod intl;
pub mod platform;
pub mod glue;

pub use glue::modules;
