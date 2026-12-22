//! GPU worker. This process never hosts the page VM. It consumes only bounded
//! drawing-buffer attributes before acquiring its platform sandbox.
use super::*;
#[cfg(unix)]
use std::os::fd::AsFd;

fn take<'a>(r: &mut &'a [u8], n: usize) -> Result<&'a [u8], String> {
    let (head, tail) = r.split_at_checked(n).ok_or("truncated WebGL command")?;
    *r = tail;
    Ok(head)
}
fn word(r: &mut &[u8]) -> Result<u32, String> {
    Ok(u32::from_le_bytes(take(r, 4)?.try_into().unwrap()))
}
fn size(r: &mut &[u8]) -> Result<(u32, u32), String> {
    let (w, h) = (word(r)?, word(r)?);
    dims(w, h)?;
    Ok((w, h))
}
fn reply(socket: &mut Socket, value: &Reply) -> Result<(), String> {
    let data = if value.value.is_null() {
        Vec::new()
    } else {
        serde_json::to_vec(&value.value).map_err(|_| "invalid query result")?
    };
    if data.len() > MAX_REPLY || value.bytes.len() > MAX_DATA {
        return Err("WebGL response too large".into());
    }
    send(socket, &data)?;
    send(socket, &value.bytes)
}
fn commands(d: &mut dispatch::Dispatch, mut packet: &[u8]) -> Result<Reply, String> {
    let mut result = Reply::default();
    while !packet.is_empty() {
        let head = take(&mut packet, 2)?;
        let (len, argc) = (head[0] as usize, head[1] as usize);
        let bytes = word(&mut packet)? as usize;
        if argc > MAX_ARGS || bytes > MAX_DATA || len > 80 {
            return Err("WebGL call too large".into());
        }
        let name = std::str::from_utf8(take(&mut packet, len)?).map_err(|_| "bad WebGL opcode")?;
        let mut args = [0.0; MAX_ARGS];
        for n in &mut args[..argc] {
            *n = f64::from_le_bytes(take(&mut packet, 8)?.try_into().unwrap());
        }
        let data = take(&mut packet, bytes)?;
        result = d.call(name, &args[..argc], data)?;
    }
    Ok(result)
}
/// What the driver says of the context after a GPU reset, by any of the names ANGLE may give it.
fn reset_status(surface: &angle::Surface) -> Option<unsafe extern "system" fn() -> u32> {
    ["glGetGraphicsResetStatusEXT", "glGetGraphicsResetStatusKHR"]
        .iter()
        .map(|name| surface.proc(name))
        .find(|address| !address.is_null())
        // SAFETY: both names have this exact GLES signature.
        .map(|address| unsafe {
            std::mem::transmute::<*const std::ffi::c_void, unsafe extern "system" fn() -> u32>(
                address,
            )
        })
}
fn serve(socket: &mut Socket, lost: &mut bool) -> Result<(), String> {
    #[cfg(windows)]
    crate::windows::select_adapter(socket)?;
    #[cfg(unix)]
    let mut mailbox = mailbox::Writer::receive(socket)?;
    if length(socket, 17)? != 17 {
        return Err("invalid WebGL setup".into());
    }
    let mut preamble = [0; 17];
    socket.read_exact(&mut preamble).map_err(io_error)?;
    let mut init = &preamble[1..];
    let (mut w, mut h) = size(&mut init)?;
    if preamble[0] != OPEN || init.iter().any(|&b| b > 1) {
        return Err("invalid WebGL setup".into());
    }
    let (alpha, preserve) = (init[0] != 0, init[5] != 0);
    let mut surface = angle::Surface::new(
        w.max(1),
        h.max(1),
        alpha,
        init[1] != 0,
        init[2] != 0,
        init[3] != 0,
        init[4] != 0,
        init[6] != 0,
    )?;
    // SAFETY: Surface has made the thread's own WebGL-compatible GLES
    // context current. Its library and context outlive every use of `gl`.
    let gl = unsafe {
        glow::Context::from_loader_function(|name| {
            surface.proc(dispatch::entry_point(init[6] != 0, name))
        })
    };
    let mut d = dispatch::Dispatch::new(gl, |name| surface.proc(name), alpha, init[7] != 0);
    #[cfg(feature = "desktop")]
    let mut exporter = backend::Exporter::new(&surface)?;
    sandbox::lock_down()?;
    d.resize(w.max(1), h.max(1))?;
    reply(socket, &Reply::default())?;
    let reset = reset_status(&surface);
    // SAFETY: the context stays current on this thread for the whole loop.
    let was_reset = || reset.is_some_and(|status| unsafe { status() } != glow::NO_ERROR);
    let mut packet = Vec::new();
    loop {
        if was_reset() {
            *lost = true;
            return Err("the graphics driver restarted".into());
        }
        let n = length(socket, MAX_PACKET)?;
        if n == 0 {
            return Ok(());
        }
        packet.resize(n, 0);
        socket.read_exact(&mut packet).map_err(io_error)?;
        let mut body = &packet[1..];
        let res = match packet[0] {
            SUBMIT => commands(&mut d, body)?,
            POST => {
                commands(&mut d, body)?;
                if packet.capacity() > 1 << 20 {
                    packet = Vec::new()
                }
                continue;
            }
            RESIZE => {
                (w, h) = size(&mut body)?;
                surface.resize(w.max(1), h.max(1))?;
                d.resize(w.max(1), h.max(1))?;
                Reply::default()
            }
            #[cfg(feature = "desktop")]
            GPU_PRESENT => {
                let (&slot, queue) = body.split_last().ok_or("missing GPU slot")?;
                commands(&mut d, queue)?;
                exporter.present(socket, &surface, &mut d, w.max(1), h.max(1), preserve, slot)?;
                Reply::default()
            }
            PRESENT | SNAPSHOT => {
                commands(&mut d, body)?;
                #[cfg(unix)]
                let frame = mailbox.pixels(w.max(1), h.max(1))?;
                #[cfg(windows)]
                let mut data = vec![0; dims(w.max(1), h.max(1))?];
                #[cfg(windows)]
                let frame = data.as_mut_slice();
                d.present(w.max(1), h.max(1), preserve || packet[0] == SNAPSHOT, frame)?;
                #[cfg(windows)]
                {
                    Reply {
                        bytes: data,
                        ..Reply::default()
                    }
                }
                #[cfg(unix)]
                {
                    Reply::default()
                }
            }
            _ => return Err("unknown WebGL message".into()),
        };
        reply(socket, &res)?;
        if packet.capacity() > 1 << 20 {
            packet = Vec::new()
        }
    }
}

/// Invoked before any desktop or account runtime is initialized.
pub fn run_worker() {
    #[cfg(windows)]
    let Ok(mut socket) = sandbox::inherited() else {
        return;
    };
    #[cfg(unix)]
    let mut socket = {
        if sandbox::check_inheritance().is_err() {
            return;
        }
        let Ok(inherited) = std::io::stdin().as_fd().try_clone_to_owned() else {
            return;
        };
        let socket = Socket::from(inherited);
        if socket.peer_addr().is_err() {
            return;
        }
        socket
    };
    let mut lost = false;
    if let Err(error) = serve(&mut socket, &mut lost) {
        let error = error.chars().take(256).collect::<String>();
        let _ = reply(
            &mut socket,
            &serde_json::json!({"workerError": error, "contextLost": lost}).into(),
        );
    }
}
