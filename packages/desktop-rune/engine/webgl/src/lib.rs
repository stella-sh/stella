//! Native WebGL 2. One disposable, sandboxed GPU process per context. No GPU
//! libraries are loaded in the UI process and pages never get native pointers.
#![cfg(target_os = "macos")]
mod angle;
mod client;
mod dispatch;
mod mailbox;
mod sandbox;
mod service;
mod spawn;
const MAX_PIXELS: u64 = 8_388_608;

pub use client::{Attributes, Context, available};
pub use service::run_worker;

use std::io::{self, Read, Write};
const MAX_DATA: usize = 64 << 20;
const MAX_PACKET: usize = MAX_DATA + 4096;
const MAX_ARGS: usize = 32;
const MAX_REPLY: usize = 1 << 20;
const OPEN: u8 = 1;
const SUBMIT: u8 = 2;
const RESIZE: u8 = 3;
const PRESENT: u8 = 4;
const SNAPSHOT: u8 = 5;

#[derive(Default)]
pub struct Reply {
    pub value: serde_json::Value,
    pub bytes: Vec<u8>,
}
impl From<serde_json::Value> for Reply {
    fn from(value: serde_json::Value) -> Self {
        Self {
            value,
            bytes: Vec::new(),
        }
    }
}
fn io_error(err: io::Error) -> String {
    format!("WebGL transport: {err}")
}
fn dims(width: u32, height: u32) -> Result<usize, String> {
    if width > 4096 || height > 4096 || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err("WebGL drawing buffer exceeds limit".into());
    }
    Ok(width as usize * height as usize * 4)
}
fn length(r: &mut impl Read, limit: usize) -> Result<usize, String> {
    let mut word = [0; 4];
    r.read_exact(&mut word).map_err(io_error)?;
    let n = u32::from_le_bytes(word) as usize;
    if n > limit {
        return Err("WebGL response exceeds limit".into());
    }
    Ok(n)
}
fn send(w: &mut impl Write, data: &[u8]) -> Result<(), String> {
    w.write_all(&(data.len() as u32).to_le_bytes())
        .map_err(io_error)?;
    w.write_all(data).map_err(io_error)
}
