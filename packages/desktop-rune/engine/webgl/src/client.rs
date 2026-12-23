use super::meter::Meter;
#[cfg(unix)]
use super::spawn::Worker;
#[cfg(windows)]
use super::windows::Worker;
use super::*;

use std::cell::RefCell;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

static ACTIVE: AtomicUsize = AtomicUsize::new(0);

struct Page {
    closed: Arc<AtomicBool>,
    waited: Box<dyn Fn(Duration)>,
}
thread_local! {
    static PAGE: RefCell<Option<Page>> = const { RefCell::new(None) };
}
/// For the thread a page's script runs on. Once `closed` is set its contexts stop waiting for their graphics process.
/// `waited` hears how long script was held up by it, while it still is.
pub fn for_page(closed: Arc<AtomicBool>, waited: impl Fn(Duration) + 'static) {
    PAGE.set(Some(Page {
        closed,
        waited: Box::new(waited),
    }));
}

/// How often a waiting page looks whether it was closed and whether its worker still works.
const LOOK: Duration = Duration::from_millis(250);
/// A worker that neither answers nor uses the CPU for this long is hung, in its driver or on its GPU.
const QUIET: Duration = Duration::from_secs(10);
/// CPU time that shows work: little, for a compile has to share a busy computer, but more than an idle process uses.
const WORK: Duration = Duration::from_millis(50);

/// Compiling a game's shaders can take minutes, at link or first draw, so no answer is too late while the worker works
/// on it. Only one that stands still is given up. It holds up the page's own thread and nothing else.
struct Patience {
    worker: Meter,
    /// When the worker was last seen working, and the CPU time it had used by then.
    progress: Option<(Instant, Option<Duration>)>,
}
impl Patience {
    /// After each [`LOOK`] without an answer: whether to go on waiting.
    fn wait(&mut self) -> bool {
        let open = PAGE.with_borrow(|page| {
            page.as_ref().is_none_or(|page| {
                (page.waited)(LOOK);
                !page.closed.load(Ordering::Acquire)
            })
        });
        // None: it can't be measured. One that has ended closes the socket, so this one is still there.
        let now = self.worker.cpu_time();
        let worked = match (now, self.progress) {
            (Some(now), Some((_, Some(before)))) => now.saturating_sub(before) >= WORK,
            _ => true,
        };
        if worked {
            self.progress = Some((Instant::now(), now));
        } else if let (Some(now), Some((_, Some(before)))) = (now, &mut self.progress) {
            // On macOS another app's compiler takes its time out of the sum when it ends. That is no work, but what
            // comes after it counts from there.
            *before = now.min(*before);
        }
        open && self.progress.is_some_and(|(at, _)| at.elapsed() < QUIET)
    }
}

/// The host's end of the socket, patient with a busy worker.
pub(crate) struct Wire<'a> {
    pub(crate) socket: &'a mut Socket,
    patience: &'a mut Patience,
}
impl Wire<'_> {
    fn transfer(
        &mut self,
        mut run: impl FnMut(&mut Socket, &mut Patience) -> io::Result<usize>,
    ) -> io::Result<usize> {
        let began = Instant::now();
        let mut looks = 0;
        let result = loop {
            match run(self.socket, self.patience) {
                #[cfg(unix)]
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    looks += 1;
                    if !self.patience.wait() {
                        break Err(io::ErrorKind::TimedOut.into());
                    }
                }
                result => break result,
            }
        };
        self.patience.progress = None;
        // Many short waits hold a game up as one long one does.
        let rest = began.elapsed().saturating_sub(LOOK * looks);
        if rest >= Duration::from_millis(4) && rest < LOOK {
            PAGE.with_borrow(|page| {
                if let Some(page) = page {
                    (page.waited)(rest);
                }
            });
        }
        result
    }
    /// Until a few bytes can be written without waiting.
    #[cfg(target_os = "linux")]
    pub(crate) fn writable(&mut self) -> io::Result<()> {
        self.transfer(|socket, _| {
            let mut fd = libc::pollfd {
                fd: std::os::fd::AsRawFd::as_raw_fd(socket),
                events: libc::POLLOUT,
                revents: 0,
            };
            // SAFETY: one live pollfd.
            match unsafe { libc::poll(&mut fd, 1, LOOK.as_millis() as libc::c_int) } {
                0 => Err(io::ErrorKind::TimedOut.into()),
                -1 => Err(io::Error::last_os_error()),
                _ => Ok(0),
            }
        })
        .map(drop)
    }
}
impl Read for Wire<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        #[cfg(unix)]
        return self.transfer(|socket, _| socket.read(buf));
        #[cfg(windows)]
        self.transfer(|socket, patience| socket.read_while(buf, LOOK, &mut || patience.wait()))
    }
}
impl Write for Wire<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        #[cfg(unix)]
        return self.transfer(|socket, _| socket.write(buf));
        #[cfg(windows)]
        self.transfer(|socket, patience| socket.write_while(buf, LOOK, &mut || patience.wait()))
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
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
    pub webgl1: bool,
    /// The owner's own pinned game, checked by its hash: bigger budgets and the extensions kept from everyone else's.
    pub owner: bool,
}
impl Attributes {
    pub fn json(self) -> String {
        serde_json::json!({"alpha":self.alpha,"depth":self.depth,"stencil":self.stencil,"antialias":self.antialias,"premultipliedAlpha":self.premultiplied,"preserveDrawingBuffer":self.preserve}).to_string()
    }
}

#[cfg(not(target_os = "macos"))]
pub fn available() -> bool {
    backend::available()
}
#[cfg(target_os = "macos")]
pub fn available() -> bool {
    let Some(dir) = crate::angle::library_dir() else {
        return false;
    };
    ["libEGL.dylib", "libGLESv2.dylib"]
        .iter()
        .all(|n| dir.join(n).is_file())
}

struct Transport {
    _worker: Worker,
    socket: Socket,
    patience: Patience,
    /// The worker or its GPU is gone, not refusing a command: the page can start over in a new one.
    lost: bool,
    _permit: Permit,
}
impl Transport {
    fn start() -> Result<Self, String> {
        let permit = Permit::try_acquire()?;
        #[cfg(windows)]
        let (worker, socket) = Worker::spawn().map_err(io_error)?;
        #[cfg(unix)]
        let (worker, socket) = {
            let (socket, peer) = Socket::pair().map_err(io_error)?;
            socket.set_read_timeout(Some(LOOK)).map_err(io_error)?;
            socket.set_write_timeout(Some(LOOK)).map_err(io_error)?;
            // Fixed-role invocation. The worker has no file, account or environment
            // capabilities and only speaks on the inherited full-duplex socket.
            let worker = Worker::spawn(peer).map_err(io_error)?;
            (worker, socket)
        };
        let patience = Patience {
            worker: worker.meter().map_err(io_error)?,
            progress: None,
        };
        Ok(Self {
            _worker: worker,
            socket,
            patience,
            lost: false,
            _permit: permit,
        })
    }
    fn wire(&mut self) -> Wire<'_> {
        Wire {
            socket: &mut self.socket,
            patience: &mut self.patience,
        }
    }
    fn exchange(&mut self, packet: &[u8], max_bytes: usize) -> Result<Reply, String> {
        self.send(packet)?;
        self.receive(max_bytes)
    }
    /// A worker that refused an earlier posted batch has left its reason on the wire and gone. Prefer that to the
    /// broken pipe: only a worker that went without a word is a lost context.
    fn send(&mut self, packet: &[u8]) -> Result<(), String> {
        send(&mut self.wire(), packet).map_err(|broken| match self.receive(0) {
            Err(reason) if !self.lost => reason,
            _ => {
                self.lost = true;
                broken
            }
        })
    }
    fn receive(&mut self, max_bytes: usize) -> Result<Reply, String> {
        let reply = self.read(max_bytes);
        if let Ok(Reply { value, .. }) = &reply
            && let Some(e) = value.get("workerError").and_then(|x| x.as_str())
        {
            self.lost = value.get("contextLost").and_then(|x| x.as_bool()) == Some(true);
            return Err(format!(
                "WebGL: {}",
                e.chars().take(256).collect::<String>()
            ));
        }
        self.lost |= reply.is_err();
        reply
    }
    fn read(&mut self, max_bytes: usize) -> Result<Reply, String> {
        let mut wire = self.wire();
        let count = length(&mut wire, MAX_REPLY)?;
        let mut json = vec![0; count];
        wire.read_exact(&mut json).map_err(io_error)?;
        let n = length(&mut wire, max_bytes.min(MAX_DATA))?;
        let mut bytes = vec![0; n];
        wire.read_exact(&mut bytes).map_err(io_error)?;
        let value = if json.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_slice(&json).map_err(|_| "invalid WebGL response")?
        };
        Ok(Reply { value, bytes })
    }
}
impl Drop for Transport {
    fn drop(&mut self) {
        // A wedged shader/driver must never keep the VM or the UI alive.
        #[cfg(unix)]
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
    }
}

pub struct Context {
    transport: Transport,
    #[cfg(feature = "desktop")]
    in_flight: Option<backend::Frame>,
    #[cfg(unix)]
    mailbox: mailbox::Reader,
    pending: bool,
    /// The compositor still held every drawing buffer at the last frame.
    #[cfg(feature = "desktop")]
    starved: bool,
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
        #[cfg(unix)]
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
            attrs.webgl1 as u8,
            attrs.owner as u8,
        ]);
        transport.exchange(&config, 0)?;
        Ok(Self {
            transport,
            #[cfg(feature = "desktop")]
            in_flight: None,
            #[cfg(unix)]
            mailbox,
            pending: false,
            #[cfg(feature = "desktop")]
            starved: false,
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
    /// Whether the last error means the graphics process is gone, rather than that it refused the page.
    pub fn lost(&self) -> bool {
        self.transport.lost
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
            self.post()?;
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
                    | "drawMulti"
            ) || op.starts_with("clearBuffer"))
        {
            self.dirty = true;
        }
        // The batch starts now, as the call promises, but its results are nobody's to wait for.
        if op == "flush" {
            self.post()?;
        }
        Ok(())
    }
    /// Hands the batch to the worker without waiting for it to run. The socket's own buffer is the only backlog.
    fn post(&mut self) -> Result<(), String> {
        self.idle()?;
        if self.buf.len() == 1 {
            return Ok(());
        }
        self.buf[0] = POST;
        let sent = self.transport.send(&self.buf);
        self.reset_queue();
        sent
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
    /// Submit the page's actual draws and a private slot token. The token is
    /// sent by the host, never supplied by a script or returned by the worker.
    ///
    /// False when the compositor still holds every drawing buffer (a window changing size, a busy GPU): the draws
    /// have run, the picture stays the last one, and the context stays dirty for the next frame. Script waits for a
    /// buffer at most [`FRAME_WAIT`], and only once until one is free again.
    #[cfg(feature = "desktop")]
    pub fn submit_gpu(&mut self) -> Result<bool, String> {
        self.idle()?;
        let t = &mut self.transport;
        let wait = if self.starved {
            std::time::Duration::ZERO
        } else {
            FRAME_WAIT
        };
        let next = t
            ._worker
            .frame(wait, self.width.max(1), self.height.max(1))?;
        self.starved = next.is_none();
        let Some((frame, slot)) = next else {
            // Wait for the draws themselves, as a presented frame does, so an unseen one can't run ahead of the GPU.
            self.push("finish", &[], &[])?;
            self.flush(0)?;
            return Ok(false);
        };
        self.buf[0] = GPU_PRESENT;
        self.buf.push(slot);
        t.send(&self.buf)?;
        if let Err(reason) = t._worker.sent(
            &mut Wire {
                socket: &mut t.socket,
                patience: &mut t.patience,
            },
            slot,
        ) {
            t.lost = true;
            return Err(reason);
        }
        self.in_flight = Some(frame);
        self.pending = true;
        self.reset_queue();
        Ok(true)
    }
    #[cfg(feature = "desktop")]
    pub fn submitted_gpu(&self) -> bool {
        self.in_flight.is_some()
    }
    #[cfg(feature = "desktop")]
    pub fn acquire(&mut self) -> Result<backend::Frame, String> {
        let frame = self.in_flight.take().ok_or("missing GPU frame")?;
        self.transport.receive(0)?;
        self.pending = false;
        self.dirty = false;
        Ok(frame)
    }
    pub fn submit(&mut self, present: bool) -> Result<(), String> {
        self.idle()?;
        self.buf[0] = if present { PRESENT } else { SNAPSHOT };
        self.transport.send(&self.buf)?;
        self.pending = true;
        self.reset_queue();
        Ok(())
    }
    fn reset_queue(&mut self) {
        self.buf.clear();
        if self.buf.capacity() > 1 << 20 {
            self.buf.shrink_to(65536)
        }
        self.buf.push(SUBMIT);
    }
    pub fn pixels(&mut self, present: bool) -> Result<Vec<u8>, String> {
        if !present {
            self.idle()?;
        }
        if !self.pending {
            self.submit(present)?;
        }
        #[cfg(unix)]
        self.transport.receive(0)?;
        #[cfg(windows)]
        let frame = {
            let expected = dims(self.width.max(1), self.height.max(1))?;
            let r = self.transport.receive(expected)?;
            if r.bytes.len() != expected {
                return Err("invalid frame size".into());
            }
            // GLES returns scanlines bottom-up. Match Unix mailbox::frame,
            // including empty canvases backed by a one-texel pbuffer.
            let mut pixels = r.bytes;
            if self.width == 0 || self.height == 0 {
                pixels.clear()
            } else {
                let row = self.width as usize * 4;
                let count = self.height as usize;
                for y in 0..count / 2 {
                    let (top, bottom) = pixels.split_at_mut((count - 1 - y) * row);
                    top[y * row..(y + 1) * row].swap_with_slice(&mut bottom[..row]);
                }
            }
            pixels
        };
        self.pending = false;
        if present {
            self.dirty = false;
        }
        #[cfg(windows)]
        return Ok(frame);
        #[cfg(unix)]
        self.mailbox.frame(self.width, self.height)
    }
}
