//! Frames on a QUIC stream: a 4-byte big-endian length, then that many bytes of JSON.

use iroh::endpoint::{RecvStream, SendStream};
use serde_json::Value;

pub const MAX_FRAME: usize = 32 * 1024 * 1024;

/// Cheap O(1) capacity hint so large file-chunk frames serialize in one allocation without repeated growth.
fn approx_json_len(v: &Value) -> usize {
    let mut est = 256usize;
    if let Value::Object(map) = v {
        if let Some(Value::String(s)) = map.get("data") {
            est = est.saturating_add(s.len());
        }
        if let Some(Value::Object(body)) = map.get("body")
            && let Some(Value::String(s)) = body.get("data")
        {
            est = est.saturating_add(s.len());
        }
    }
    est.min(MAX_FRAME)
}

pub async fn write(send: &mut SendStream, value: &Value) -> Result<(), String> {
    let mut buf = Vec::with_capacity(4 + approx_json_len(value));
    buf.extend_from_slice(&[0u8; 4]);
    serde_json::to_writer(&mut buf, value).map_err(|e| e.to_string())?;
    let body_len = buf.len() - 4;
    if body_len > MAX_FRAME {
        return Err(format!("message is {body_len} bytes; the most is {MAX_FRAME}"));
    }
    buf[..4].copy_from_slice(&(body_len as u32).to_be_bytes());
    send.write_all(&buf).await.map_err(|e| e.to_string())
}

/// The next frame, or `None` when the stream ended cleanly between frames. Not cancel-safe: a read
/// dropped part way loses what it took off the stream, so a loop that selects on other things keeps
/// one read (or one reading future) alive across them rather than starting a new one each time.
pub async fn read(recv: &mut RecvStream) -> Result<Option<Value>, String> {
    let mut len = [0u8; 4];
    let first = match recv.read(&mut len).await.map_err(|e| e.to_string())? {
        None | Some(0) => return Ok(None),
        Some(n) => n,
    };
    if first < 4 {
        recv.read_exact(&mut len[first..]).await.map_err(|e| e.to_string())?;
    }
    let len = u32::from_be_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(format!("peer sent a {len}-byte frame; the most is {MAX_FRAME}"));
    }
    let mut body = vec![0u8; len];
    recv.read_exact(&mut body).await.map_err(|e| e.to_string())?;
    serde_json::from_slice(&body).map(Some).map_err(|e| format!("peer sent a frame that isn't JSON: {e}"))
}
