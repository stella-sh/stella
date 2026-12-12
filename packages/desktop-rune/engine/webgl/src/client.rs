use super::*;
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

static ACTIVE: AtomicUsize = AtomicUsize::new(0);
struct Permit;
impl Permit {
    fn try_acquire() -> Result<Self, String> {
        ACTIVE
            .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < 4).then_some(n + 1)
            })
            .map_err(|_| "WebGL context limit")?;
        Ok(Self)
    }
}
impl Drop for Permit {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::AcqRel);
    }
}

#[derive(Clone, Copy)]
pub struct Attributes {
    pub alpha: bool,
    pub depth: bool,
    pub stencil: bool,
    pub antialias: bool,
    pub premultiplied: bool,
    pub preserve: bool,
}
impl Attributes {
    pub fn json(self) -> String {
        serde_json::json!({"alpha":self.alpha,"depth":self.depth,"stencil":self.stencil,"antialias":self.antialias,"premultipliedAlpha":self.premultiplied,"preserveDrawingBuffer":self.preserve}).to_string()
    }
}

pub fn available() -> bool {
    let Some(dir) = crate::angle::library_dir() else {
        return false;
    };
    ["libEGL.dylib", "libGLESv2.dylib"]
        .iter()
        .all(|n| dir.join(n).is_file())
}

struct Transport {
    child: Child,
    socket: UnixStream,
    _permit: Permit,
}
impl Transport {
    fn start() -> Result<Self, String> {
        let permit = Permit::try_acquire()?;
        let (socket, peer) = UnixStream::pair().map_err(io_error)?;
        socket
            .set_read_timeout(Some(Duration::from_secs(10)))
            .map_err(io_error)?;
        socket
            .set_write_timeout(Some(Duration::from_secs(5)))
            .map_err(io_error)?;
        // Fixed-role invocation. The worker has no file, account or environment
        // capabilities and only speaks on the inherited full-duplex socket.
        let child = Command::new(std::env::current_exe().map_err(io_error)?)
            .arg("--webgl-worker")
            .env_clear()
            .current_dir("/")
            .stdin(Stdio::from(OwnedFd::from(peer)))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(io_error)?;
        Ok(Self {
            child,
            socket,
            _permit: permit,
        })
    }
    fn exchange(&mut self, packet: &[u8], max_bytes: usize) -> Result<Reply, String> {
        let wire = &mut self.socket;
        send(wire, packet)?;
        self.receive(max_bytes)
    }
    fn receive(&mut self, max_bytes: usize) -> Result<Reply, String> {
        let wire = &mut self.socket;
        let count = length(wire, MAX_REPLY)?;
        let mut json = vec![0; count];
        wire.read_exact(&mut json).map_err(io_error)?;
        let n = length(wire, max_bytes.min(MAX_DATA))?;
        let mut bytes = vec![0; n];
        wire.read_exact(&mut bytes).map_err(io_error)?;
        let value = if json.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_slice(&json).map_err(|_| "invalid WebGL response")?
        };
        if let Some(e) = value.get("workerError").and_then(|x| x.as_str()) {
            return Err(format!(
                "WebGL: {}",
                e.chars().take(256).collect::<String>()
            ));
        }
        Ok(Reply { value, bytes })
    }
}
impl Drop for Transport {
    fn drop(&mut self) {
        // A wedged shader/driver must never keep the VM or the UI alive.
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct Context {
    transport: Transport,
    mailbox: mailbox::Reader,
    pending: bool,
    draw_framebuffer: f64,
    buf: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub attrs: Attributes,
    pub dirty: bool,
}
impl Context {
    pub fn new(width: u32, height: u32, attrs: Attributes) -> Result<Self, String> {
        dims(width, height)?;
        let mut transport = Transport::start()?;
        let mailbox = mailbox::Reader::create(&transport.socket)?;
        let mut config = vec![OPEN];
        config.extend(width.to_le_bytes());
        config.extend(height.to_le_bytes());
        config.extend([
            attrs.alpha as u8,
            attrs.depth as u8,
            attrs.stencil as u8,
            attrs.antialias as u8,
            attrs.premultiplied as u8,
            attrs.preserve as u8,
        ]);
        transport.exchange(&config, 0)?;
        Ok(Self {
            transport,
            mailbox,
            pending: false,
            draw_framebuffer: 0.,
            width,
            height,
            attrs,
            buf: vec![SUBMIT],
            dirty: true,
        })
    }
    pub fn resize(&mut self, width: u32, height: u32) -> Result<(), String> {
        dims(width, height)?;
        self.idle()?;
        self.flush(0)?;
        let mut packet = vec![RESIZE];
        packet.extend(width.to_le_bytes());
        packet.extend(height.to_le_bytes());
        self.transport.exchange(&packet, 0)?;
        self.width = width;
        self.height = height;
        self.dirty = true;
        Ok(())
    }
    fn idle(&self) -> Result<(), String> {
        if self.pending {
            return Err("WebGL frame in flight".into());
        }
        Ok(())
    }
    // Buffer commands until a query, the frame boundary, or a bounded batch.
    // The op is never a function address or dynamic symbol. The peer only
    // dispatches its own closed match of safe, checked GLES operations.
    pub fn push(&mut self, op: &str, args: &[f64], data: &[u8]) -> Result<(), String> {
        self.idle()?;
        if op.is_empty()
            || op.len() > 80
            || !op.is_ascii()
            || args.len() > MAX_ARGS
            || data.len() > MAX_DATA
        {
            return Err("bad WebGL call size".into());
        }
        let extra = 6 + op.len() + 8 * args.len() + data.len();
        if self.buf.len() + extra > MAX_PACKET || self.buf.len() > 1 << 20 {
            self.flush(0)?;
        }
        self.buf.reserve(extra);
        self.buf.push(op.len() as u8);
        self.buf.push(args.len() as u8);
        self.buf.extend((data.len() as u32).to_le_bytes());
        self.buf.extend(op.as_bytes());
        for x in args {
            self.buf.extend(x.to_le_bytes());
        }
        self.buf.extend(data);
        if op == "bindFramebuffer"
            && args.len() == 2
            && (args[0] == glow::FRAMEBUFFER as f64 || args[0] == glow::DRAW_FRAMEBUFFER as f64)
        {
            self.draw_framebuffer = args[1];
        } else if op == "deleteFramebuffer" && args.first() == Some(&self.draw_framebuffer) {
            self.draw_framebuffer = 0.;
        }
        if self.draw_framebuffer == 0.
            && (matches!(
                op,
                "clear"
                    | "blitFramebuffer"
                    | "drawArrays"
                    | "drawArraysInstanced"
                    | "drawElements"
                    | "drawElementsInstanced"
                    | "drawRangeElements"
            ) || op.starts_with("clearBuffer"))
        {
            self.dirty = true;
        }
        Ok(())
    }
    pub fn flush(&mut self, max_bytes: usize) -> Result<Reply, String> {
        self.idle()?;
        if self.buf.len() == 1 {
            return Ok(Reply::default());
        }
        let reply = self.transport.exchange(&self.buf, max_bytes);
        self.buf.truncate(1);
        if self.buf.capacity() > 1 << 20 {
            self.buf.shrink_to(65536)
        }
        reply
    }
    pub fn submit(&mut self, present: bool) -> Result<(), String> {
        self.idle()?;
        self.buf[0] = if present { PRESENT } else { SNAPSHOT };
        send(&mut self.transport.socket, &self.buf)?;
        self.pending = true;
        self.buf.clear();
        if self.buf.capacity() > 1 << 20 {
            self.buf.shrink_to(65536)
        }
        self.buf.push(SUBMIT);
        Ok(())
    }
    pub fn pixels(&mut self, present: bool) -> Result<Vec<u8>, String> {
        if !present {
            self.idle()?;
        }
        if !self.pending {
            self.submit(present)?;
        }
        self.transport.receive(0)?;
        self.pending = false;
        if present {
            self.dirty = false;
        }
        self.mailbox.frame(self.width, self.height)
    }
}
