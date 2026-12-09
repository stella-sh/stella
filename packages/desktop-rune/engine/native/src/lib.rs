//! The Rust side of the Hermes host's native ABI (`packages/hermes-host/src/native.ts`): one module per
//! namespace holding a VM-free core (bytes, strings, structs, handles), and `glue` binding those cores to a VM.
#![cfg(not(any(target_os = "ios", target_os = "android")))]

pub mod error;
pub mod handles;
pub mod events;
pub mod custody;
pub mod rt;
mod sys;
pub mod core;
pub mod fs;
pub mod proc;
pub mod net;
pub mod tls;
pub mod fetch;
pub mod ws;
pub mod http;
pub mod crypto;
pub mod pq;
pub mod curves;
pub mod zlib;
pub mod sqlite;
pub mod sqlite_lane;
pub mod sqlite_checkpoint;
pub mod markdown;
pub mod image;
#[cfg(feature = "intl")]
pub mod intl;
pub mod platform;
pub mod glue;

pub use glue::modules;
