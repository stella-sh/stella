//! `p2p.*`: Stella's relayed device link (crate `stella-p2p`, ../p2p). `p2p.start {dataDir, name,
//! platform}` starts this computer's node once and `p2p.stop` shuts it down (a later start
//! makes a new one); every other `p2p.<command>` is that crate's command of the same name, with
//! its reply. Its events reach TS as `{t:"p2p", ...event}`.
//!
//! Events and fd5 replies push directly to `to_host::push` (both desktop and mobile), keeping one
//! strictly FIFO event stream that never waits on a display vblank or wakes Rune windows. On
//! desktop, `p2p.start` also exposes an authenticated loopback (`127.0.0.1`) command/reply socket
//! whose port and 256-bit token are written atomically to an owner-only (`0600`) file inside the
//! node's `dataDir` (never returned in generic engine command replies), so high-frequency P2P
//! commands (`request`, `respond`, `emit`) bypass the UI bridge completely.

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use stella_p2p::{Config, Node};

static NODE: Mutex<Option<Node>> = Mutex::new(None);

fn push_host_json(v: &Value) {
    let mut line = serde_json::to_vec(v).unwrap_or_default();
    line.push(b'\n');
    crate::to_host::push(line, None);
}

fn reply_host(rid: Option<u64>, result: Result<Value, String>) {
    match (rid, result) {
        (Some(rid), Ok(value)) => push_host_json(&json!({ "t": "reply", "rid": rid, "ok": true, "value": value })),
        (Some(rid), Err(error)) => push_host_json(&json!({ "t": "reply", "rid": rid, "ok": false, "error": error })),
        (None, Err(e)) => eprintln!("stella-engine: p2p command failed: {e}"),
        (None, Ok(_)) => {}
    }
}

/// Every P2P event flows strictly FIFO through `to_host::push` (its own writer thread: sub-ms,
/// zero UI-thread wakeups, zero fd5/TCP handoff reordering or dropped frames).
fn emit(event: Value) {
    let mut frame = json!({ "t": "p2p" });
    if let (Some(frame), Value::Object(event)) = (frame.as_object_mut(), event) {
        frame.extend(event);
    }
    push_host_json(&frame);
}

/// Ends the node before the engine exits, so every device sees this computer leave at once instead
/// of waiting out the silence. Bounded: a quit never waits on the network for long.
pub fn close() {
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    fast::stop();
    let Some(node) = NODE.lock().unwrap_or_else(|e| e.into_inner()).take() else { return };
    let (closed, done) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        node.shutdown();
        let _ = closed.send(());
    });
    let _ = done.recv_timeout(std::time::Duration::from_millis(500));
}

pub fn command(cmd: &str, rid: Option<u64>, v: &Value) {
    let name = cmd.trim_start_matches("p2p.").to_owned();
    if name == "start" {
        let v = v.clone();
        std::thread::spawn(move || {
            let mut node = NODE.lock().unwrap_or_else(|e| e.into_inner());
            let config = match Config::from_json(&v) {
                Ok(c) => c,
                Err(e) => return reply_host(rid, Err(e)),
            };
            if node.is_none() {
                match Node::start(config.clone(), Arc::new(emit)) {
                    Ok(started) => *node = Some(started),
                    Err(e) => return reply_host(rid, Err(e)),
                }
            }
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            fast::ensure_started(&config.data_dir);
            let started = node.as_ref().expect("started");
            started.command("status", json!({ "wait": false }), move |result| reply_host(rid, result));
        });
        return;
    }
    if name == "stop" {
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        fast::stop();
        // Taken out first, so a later `p2p.start` makes a live node instead of finding this closed one.
        let stopping = NODE.lock().unwrap_or_else(|e| e.into_inner()).take();
        std::thread::spawn(move || {
            if let Some(node) = stopping {
                node.shutdown();
            }
            reply_host(rid, Ok(Value::Null));
        });
        return;
    }
    let node = NODE.lock().unwrap_or_else(|e| e.into_inner());
    match node.as_ref() {
        Some(node) => node.command(&name, v.clone(), move |result| reply_host(rid, result)),
        None => reply_host(rid, Err("the device link hasn't started (p2p.start)".into())),
    }
}

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod fast {
    use std::fs;
    use std::io::{Read, Write};
    use std::net::{Shutdown, TcpListener, TcpStream};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex, mpsc};
    use std::time::Duration;

    use serde_json::{Value, json};

    use super::NODE;

    const MAX_FRAME: usize = 64 * 1024 * 1024;
    /// Unauthenticated sockets may only send the small `{"token":"<64 hex>"}` frame.
    const MAX_AUTH_FRAME: usize = 512;
    const AUTH_TIMEOUT: Duration = Duration::from_secs(2);
    const MAX_CONCURRENT_SOCKETS: usize = 4;
    const REPLY_QUEUE_BOUND: usize = 128;
    const IPC_FILE: &str = ".ipc.json";

    struct Server {
        port: u16,
        ipc_path: PathBuf,
        stopped: Arc<AtomicBool>,
    }

    struct Client {
        epoch: u64,
        stream: TcpStream,
    }

    static SERVER: Mutex<Option<Server>> = Mutex::new(None);
    static CLIENT: Mutex<Option<Client>> = Mutex::new(None);
    static NEXT_EPOCH: AtomicU64 = AtomicU64::new(1);
    static ACTIVE_SOCKETS: AtomicUsize = AtomicUsize::new(0);

    fn approx_json_len(v: &Value) -> usize {
        let mut est = 256usize;
        if let Value::Object(map) = v {
            for key in ["value", "body"] {
                if let Some(Value::Object(inner)) = map.get(key)
                    && let Some(Value::String(s)) = inner.get("data")
                {
                    est = est.saturating_add(s.len());
                }
            }
        }
        est.min(MAX_FRAME)
    }

    fn encode_frame(v: &Value) -> Option<Vec<u8>> {
        let mut buf = Vec::with_capacity(4 + approx_json_len(v));
        buf.extend_from_slice(&[0u8; 4]);
        serde_json::to_writer(&mut buf, v).ok()?;
        let body_len = buf.len() - 4;
        if body_len > MAX_FRAME {
            return None;
        }
        buf[..4].copy_from_slice(&(body_len as u32).to_be_bytes());
        Some(buf)
    }

    fn read_frame(stream: &mut TcpStream, scratch: &mut Vec<u8>, max_len: usize) -> std::io::Result<Option<Value>> {
        let mut hdr = [0u8; 4];
        match stream.read(&mut hdr[..1])? {
            0 => return Ok(None),
            _ => {}
        }
        stream.read_exact(&mut hdr[1..])?;
        let len = u32::from_be_bytes(hdr) as usize;
        if len > max_len {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "frame too large"));
        }
        scratch.resize(len, 0);
        stream.read_exact(scratch)?;
        let parsed = serde_json::from_slice(scratch).map(Some).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e));
        if scratch.capacity() > 4 * 1024 * 1024 && len < 64 * 1024 {
            scratch.clear();
            scratch.shrink_to(64 * 1024);
        }
        parsed
    }

    fn ct_eq(a: &[u8], b: &[u8]) -> bool {
        if a.len() != b.len() {
            return false;
        }
        a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
    }

    fn random_token_hex() -> String {
        let a = stella_p2p::pairing::random_secret();
        let b = stella_p2p::pairing::random_secret();
        let mut out = String::with_capacity(64);
        for byte in a.into_iter().chain(b) {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
        }
        out
    }

    fn write_ipc_file(path: &Path, port: u16, token: &str) -> std::io::Result<()> {
        let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
        let bytes = serde_json::to_vec(&json!({ "port": port, "token": token, "pid": std::process::id() }))
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
        {
            let mut options = fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&tmp)?;
            file.write_all(&bytes)?;
        }
        fs::rename(&tmp, path)
    }

    pub fn ensure_started(data_dir: &Path) {
        let mut guard = SERVER.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_some() {
            return;
        }
        let Ok(listener) = TcpListener::bind(("127.0.0.1", 0)) else { return };
        let Ok(port) = listener.local_addr().map(|a| a.port()) else { return };
        let token = random_token_hex();
        let ipc_path = data_dir.join(IPC_FILE);
        if write_ipc_file(&ipc_path, port, &token).is_err() {
            return;
        }
        let stopped = Arc::new(AtomicBool::new(false));
        let stop_flag = stopped.clone();
        let expected_token = token;
        if std::thread::Builder::new()
            .name("stella-p2p-ipc".into())
            .spawn(move || accept_loop(listener, expected_token, stop_flag))
            .is_err()
        {
            let _ = fs::remove_file(&ipc_path);
            return;
        }
        *guard = Some(Server { port, ipc_path, stopped });
    }

    pub fn stop() {
        if let Some(server) = SERVER.lock().unwrap_or_else(|e| e.into_inner()).take() {
            server.stopped.store(true, Ordering::Release);
            let _ = fs::remove_file(&server.ipc_path);
            // Unblock `listener.accept()` cleanly without polling.
            let _ = TcpStream::connect_timeout(&([127, 0, 0, 1], server.port).into(), Duration::from_millis(50));
        }
        if let Some(client) = CLIENT.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = client.stream.shutdown(Shutdown::Both);
        }
    }

    struct SocketSlot;
    impl Drop for SocketSlot {
        fn drop(&mut self) {
            ACTIVE_SOCKETS.fetch_sub(1, Ordering::AcqRel);
        }
    }

    fn accept_loop(listener: TcpListener, expected_token: String, stopped: Arc<AtomicBool>) {
        for incoming in listener.incoming() {
            if stopped.load(Ordering::Acquire) {
                break;
            }
            let Ok(stream) = incoming else { continue };
            // Bound concurrent socket handlers so unauthenticated probes cannot exhaust threads.
            let prev = ACTIVE_SOCKETS.fetch_add(1, Ordering::AcqRel);
            if prev >= MAX_CONCURRENT_SOCKETS {
                ACTIVE_SOCKETS.fetch_sub(1, Ordering::AcqRel);
                drop(stream);
                continue;
            }
            let slot = SocketSlot;
            let token = expected_token.clone();
            let stop_flag = stopped.clone();
            if std::thread::Builder::new()
                .name("stella-p2p-rx".into())
                .spawn(move || {
                    let _slot = slot;
                    handle_client(stream, &token, &stop_flag);
                })
                .is_err()
            {
                // `slot` drops here if spawn fails and decrements ACTIVE_SOCKETS.
            }
        }
    }

    fn handle_client(mut stream: TcpStream, expected_token: &str, stopped: &AtomicBool) {
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(AUTH_TIMEOUT));
        let mut scratch = Vec::new();
        let Ok(Some(auth)) = read_frame(&mut stream, &mut scratch, MAX_AUTH_FRAME) else { return };
        let given = auth.get("token").and_then(|t| t.as_str()).unwrap_or("");
        if !ct_eq(given.as_bytes(), expected_token.as_bytes()) {
            return;
        }
        if stopped.load(Ordering::Acquire) {
            return;
        }
        let _ = stream.set_read_timeout(None);
        let Ok(mut writer_stream) = stream.try_clone() else { return };
        let Ok(shutdown_handle) = stream.try_clone() else { return };
        let Ok(overflow_handle) = stream.try_clone() else { return };
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(REPLY_QUEUE_BOUND);
        let epoch = NEXT_EPOCH.fetch_add(1, Ordering::Relaxed);
        {
            let mut active = CLIENT.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(prev) = active.replace(Client { epoch, stream: shutdown_handle }) {
                let _ = prev.stream.shutdown(Shutdown::Both);
            }
        }
        let writer = std::thread::Builder::new().name("stella-p2p-tx".into()).spawn(move || {
            let mut batch = Vec::new();
            while let Ok(frame) = rx.recv() {
                match rx.try_recv() {
                    Err(_) => {
                        if writer_stream.write_all(&frame).is_err() {
                            break;
                        }
                    }
                    Ok(second) => {
                        batch.clear();
                        batch.extend_from_slice(&frame);
                        batch.extend_from_slice(&second);
                        while batch.len() < 1024 * 1024 {
                            match rx.try_recv() {
                                Ok(next) => batch.extend_from_slice(&next),
                                Err(_) => break,
                            }
                        }
                        if writer_stream.write_all(&batch).is_err() {
                            break;
                        }
                        if batch.capacity() > 2 * 1024 * 1024 {
                            batch.clear();
                            batch.shrink_to(64 * 1024);
                        }
                    }
                }
            }
        });
        if let Some(ready) = encode_frame(&json!({ "t": "ready" })) {
            let _ = tx.try_send(ready);
        }
        while !stopped.load(Ordering::Acquire) {
            let Ok(Some(mut msg)) = read_frame(&mut stream, &mut scratch, MAX_FRAME) else { break };
            let rid = msg.get("rid").and_then(|r| r.as_u64());
            let Some(cmd) = msg.get("cmd").and_then(|c| c.as_str()).map(str::to_owned) else { continue };
            let args = msg.as_object_mut().and_then(|o| o.remove("args")).unwrap_or(Value::Null);
            let tx_reply = tx.clone();
            let close_on_stall = overflow_handle.try_clone().ok();
            let send_reply = move |result: Result<Value, String>| {
                let tx_reply = tx_reply;
                let Some(rid) = rid else { return };
                let payload = match result {
                    Ok(value) => json!({ "t": "reply", "rid": rid, "ok": true, "value": value }),
                    Err(error) => json!({ "t": "reply", "rid": rid, "ok": false, "error": error }),
                };
                if let Some(frame) = encode_frame(&payload)
                    && tx_reply.try_send(frame).is_err()
                    && let Some(s) = close_on_stall
                {
                    let _ = s.shutdown(Shutdown::Both);
                }
                drop(tx_reply);
            };
            if cmd == "stop" {
                let stopping = NODE.lock().unwrap_or_else(|e| e.into_inner()).take();
                std::thread::spawn(move || {
                    if let Some(node) = stopping {
                        node.shutdown();
                    }
                    send_reply(Ok(Value::Null));
                    stop();
                });
                break;
            }
            let node = NODE.lock().unwrap_or_else(|e| e.into_inner());
            match node.as_ref() {
                Some(node) => node.command(&cmd, args, send_reply),
                None => send_reply(Err("the device link hasn't started (p2p.start)".into())),
            }
        }
        {
            let mut active = CLIENT.lock().unwrap_or_else(|e| e.into_inner());
            if active.as_ref().is_some_and(|c| c.epoch == epoch) {
                active.take();
            }
        }
        drop(tx);
        if let Ok(handle) = writer {
            let _ = handle.join();
        }
    }
}
