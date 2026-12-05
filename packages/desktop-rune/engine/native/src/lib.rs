//! The Rust side of the Hermes host's native ABI (`packages/hermes-host/src/native.ts`): one module per
//! namespace holding a VM-free core (bytes, strings, structs, handles), and `glue` binding those cores to a VM.

pub mod error;
pub mod handles;
