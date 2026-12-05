use iroh::endpoint::{RecvStream, SendStream};
use serde_json::Value;

pub const MAX_FRAME: usize = 32 * 1024 * 1024;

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

pub struct Reader {
    recv: RecvStream,
    head: [u8; 4],
    filled: usize,
    body: Option<Vec<u8>>,
}

impl Reader {
    pub fn new(recv: RecvStream) -> Self {
        Self { recv, head: [0; 4], filled: 0, body: None }
    }

    pub async fn next(&mut self) -> Result<Option<Value>, String> {
        loop {
            let into = match &mut self.body {
                None => &mut self.head[self.filled..],
                Some(body) if self.filled == body.len() => {
                    let body = self.body.take().unwrap_or_default();
                    self.filled = 0;
                    return serde_json::from_slice(&body).map(Some).map_err(|e| format!("peer sent a frame that isn't JSON: {e}"));
                }
                Some(body) => &mut body[self.filled..],
            };
            match self.recv.read(into).await.map_err(|e| e.to_string())? {
                None | Some(0) if self.body.is_none() && self.filled == 0 => return Ok(None),
                None | Some(0) => return Err("the stream ended inside a frame".to_owned()),
                Some(n) => self.filled += n,
            }
            if self.body.is_none() && self.filled == self.head.len() {
                let len = u32::from_be_bytes(self.head) as usize;
                if len > MAX_FRAME {
                    return Err(format!("peer sent a {len}-byte frame; the most is {MAX_FRAME}"));
                }
                self.body = Some(vec![0u8; len]);
                self.filled = 0;
            }
        }
    }
}

pub async fn read(reader: &mut Reader) -> Result<Option<Value>, String> {
    reader.next().await
}