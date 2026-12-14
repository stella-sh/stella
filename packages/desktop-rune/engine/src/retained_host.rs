use std::io::{Read, Write};
#[cfg(unix)]
use std::io::{PipeReader, PipeWriter};
#[cfg(unix)]
use std::os::fd::AsRawFd;
#[cfg(windows)]
use std::process::{ChildStdout as PipeReader, ChildStdin as PipeWriter};
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::{dormant_input, engine, js_host, windows};

struct Boot {
    bun: String,
    pin: String,
}

static BOOT: OnceLock<Boot> = OnceLock::new();
static RETIRING: AtomicBool = AtomicBool::new(false);
static DEADLINE: AtomicU64 = AtomicU64::new(0);
static STAGE: Mutex<Option<Stage>> = Mutex::new(None);

struct Stage {
    request: u64,
    input: u64,
    host: Option<Candidate>,
}

struct Candidate {
    child: Child,
    reader: PipeReader,
    writer: PipeWriter,
}

impl Stage {
    fn discard(self) {
        if let Some(mut host) = self.host {
            let _ = host.child.kill();
            let _ = host.child.wait();
        }
    }
}

pub fn configure(root: &str, bun: &str) {
    let channel = if cfg!(windows) { "STELLA_LAUNCHER_PIPE" } else { "STELLA_LAUNCHER_SOCKET" };
    if js_host::entry_override().is_some() || (std::env::var_os("STELLA_LAUNCHER").is_some_and(|v| v == "1") && std::env::var_os(channel).is_none_or(|s| s.is_empty())) {
        return;
    }
    if let Some(pin) = crate::pinned_bun_version(root) {
        let _ = BOOT.set(Boot { bun: bun.into(), pin });
    }
}

pub fn supported() -> bool {
    BOOT.get().is_some()
}

#[cfg(unix)]
pub fn release_launcher_channel() {
    if !supported() || std::env::var_os("STELLA_LAUNCHER").is_none_or(|v| v != "1") {
        return;
    }
    // The first Bun inherited the supervisor's socket on fd 3. Its exit must deliver EOF to the supervisor;
    // the replacement connects to STELLA_LAUNCHER_SOCKET and never reads another host's replies.
    unsafe {
        let mut stat: libc::stat = std::mem::zeroed();
        if libc::fstat(3, &mut stat) == 0 && stat.st_mode & libc::S_IFMT == libc::S_IFSOCK && libc::fcntl(3, libc::F_GETFD) == 0 {
            libc::close(3);
        }
    }
}

#[cfg(windows)]
fn handshake(mut reader: PipeReader) -> Result<PipeReader, String> {
    // Windows anonymous pipes are synchronous; time out the staged process without blocking the engine loop.
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new().name("host-stage-pipe".into()).spawn(move || {
        let mut bytes = [0; 7];
        let ready = reader.read_exact(&mut bytes).is_ok() && &bytes == b"STAGED\n";
        let _ = tx.send(ready.then_some(reader));
    }).map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(15))
        .map_err(|_| "The next host timed out before it was staged".to_string())?
        .ok_or_else(|| "The next host refused its boot files".to_string())
}

#[cfg(unix)]
fn handshake(mut reader: PipeReader) -> Result<PipeReader, String> {
    let until = Instant::now() + Duration::from_secs(15);
    let mut fd = libc::pollfd { fd: reader.as_raw_fd(), events: libc::POLLIN, revents: 0 };
    for expected in b"STAGED\n" {
        let remaining = until.saturating_duration_since(Instant::now());
        // SAFETY: fd refers to this thread's live bridge reader, and poll gets one writable pollfd.
        if remaining.is_zero() || unsafe { libc::poll(&mut fd, 1, remaining.as_millis() as i32) } <= 0 {
            return Err("The next host timed out before it was staged".into());
        }
        let mut byte = [0];
        if reader.read_exact(&mut byte).is_err() || byte[0] != *expected {
            return Err("The next host refused its boot files".into());
        }
    }
    Ok(reader)
}

fn prepare(app: &Path, generation: u64) -> Result<Candidate, String> {
    let boot = BOOT.get().ok_or("Host replacement unavailable")?;
    if !app.is_absolute() {
        return Err("An absolute app directory is required".into());
    }
    let canonical = app.canonicalize().map_err(|e| e.to_string())?;
    if let Some(root) = std::env::var_os("STELLA_APP_ROOT").filter(|_| std::env::var_os("STELLA_SUPERVISOR_SLOTS").is_some()) {
        let root = Path::new(&root).canonicalize().map_err(|e| e.to_string())?;
        if canonical != root.join("app") && canonical.parent() != Some(root.join("releases").as_path()) {
            return Err("Not a Stella app slot".into());
        }
    }
    // Windows canonicalization adds a verbatim prefix; Bun and the prebuilt app use the ordinary drive path.
    #[cfg(unix)]
    let app = canonical.as_path();
    let rune = app.join("packages/desktop-rune");
    let root = rune.to_str().ok_or("Invalid app directory")?;
    let entry = rune.join("host/main.tsx");
    if crate::pinned_bun_version(root).as_ref() != Some(&boot.pin) || !std::fs::read_to_string(&entry).is_ok_and(|s| s.contains("STELLA_RETAINED_BOOT_V1")) {
        return Err("The next host requires another engine launch".into());
    }
    let mut cmd = crate::host_command(root, &boot.bun, entry.to_str().ok_or("Invalid host entry")?, None);
    cmd.env("STELLA_RUNE_ROOT", root)
        .env("STELLA_RUNNING_APP_DIR", app)
        .env("STELLA_RUNE_RETAINED_HOST", "1")
        .env("STELLA_RUNE_RETAINED_HOST_ID", generation.to_string())
        .env_remove("STELLA_LAUNCH_QUIET");
    let (mut child, reader, writer) = crate::spawn_piped_host(&mut cmd).map_err(|e| e.to_string())?;
    let reader = handshake(reader).inspect_err(|_| {
        let _ = child.kill();
        let _ = child.wait();
    })?;
    Ok(Candidate { child, reader, writer })
}

fn idle() -> Result<(), String> {
    if dormant_input::holding() || crate::last_frame::active() || engine::read(|e| e.main_node.is_none()) {
        return Err("Host replacement busy: window not ready".into());
    }
    retained_window().map_err(|e| format!("Host replacement busy: {e}"))?;
    if let Some(holds) = js_host::engine_holds() {
        return Err(format!("Host replacement busy: {holds}"));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn schedule_stage(task: impl FnOnce() + Send + 'static) -> Result<(), String> {
    // PR_SET_PDEATHSIG follows the spawning *thread*. Keep it alive through every handoff.
    type Job = Box<dyn FnOnce() + Send>;
    static SPAWNER: OnceLock<Result<std::sync::mpsc::SyncSender<Job>, String>> = OnceLock::new();
    let tx = SPAWNER.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::sync_channel::<Job>(1);
        std::thread::Builder::new().name("stage-host".into()).spawn(move || {
            for job in rx {
                job();
            }
        }).map_err(|e| e.to_string())?;
        Ok(tx)
    }).as_ref().map_err(Clone::clone)?;
    tx.try_send(Box::new(task)).map_err(|e| e.to_string())
}

#[cfg(not(target_os = "linux"))]
fn schedule_stage(task: impl FnOnce() + Send + 'static) -> Result<(), String> {
    std::thread::Builder::new().name("stage-host".into()).spawn(task).map(|_| ()).map_err(|e| e.to_string())
}

fn stage(request: u64, app: PathBuf) -> Result<(), String> {
    idle()?;
    let generation = js_host::epoch() + 1;
    let mut slot = STAGE.lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_some() {
        return Err("Another host is staged".into());
    }
    *slot = Some(Stage { request, input: crate::swap_view::USER_INPUT.load(Ordering::Acquire), host: None });
    let worker = schedule_stage(move || {
        let host = prepare(&app, generation);
        let mut slot = STAGE.lock().unwrap_or_else(|e| e.into_inner());
        let Some(staged) = slot.as_mut().filter(|s| s.request == request) else {
            if let Ok(mut h) = host {
                let _ = h.child.kill();
                let _ = h.child.wait();
            }
            return;
        };
        let result = match host {
            Ok(host) => {
                staged.host = Some(host);
                Ok(json!(request))
            }
            Err(error) => {
                *slot = None;
                Err(error)
            }
        };
        drop(slot);
        engine::reply_any_thread(Some(request), result);
    });
    if let Err(e) = worker {
        *slot = None;
        return Err(e);
    }
    Ok(())
}

pub fn retiring() -> bool {
    RETIRING.load(Ordering::Acquire)
}

fn commit(ticket: u64) -> Result<Value, String> {
    idle()?;
    let mut slot = STAGE.lock().unwrap_or_else(|e| e.into_inner());
    let staged = slot.as_mut().filter(|s| s.request == ticket).ok_or("Host stage expired")?;
    let host = staged.host.as_mut().ok_or("Host not staged")?;
    if staged.input != crate::swap_view::USER_INPUT.load(Ordering::Acquire) {
        return Err("Host replacement busy: window changed".into());
    }
    if host.child.try_wait().map_err(|e| e.to_string())?.is_some() {
        return Err("The next host exited".into());
    }
    let generation = js_host::epoch() + 1;
    std::thread::Builder::new().name("host-takeover-deadline".into()).spawn(move || {
        std::thread::sleep(Duration::from_secs(30));
        if DEADLINE.load(Ordering::Acquire) == generation {
            eprintln!("stella-engine: host replacement {generation} timed out; returning to supervisor");
            #[cfg(unix)]
            crate::signal_host_group(libc::SIGKILL);
            crate::end_process(1);
        }
    }).map_err(|e| e.to_string())?;
    DEADLINE.store(generation, Ordering::Release);
    RETIRING.store(true, Ordering::Release);
    engine::with(crate::swapfx::retain_begin);
    dormant_input::begin();
    Ok(Value::Null)
}

fn retained_window() -> Result<Value, String> {
    engine::read(|e| {
        let node = e.main_node.ok_or("No retained window")?;
        let slot = e.windows.get(&node).ok_or("No retained window")?;
        let handle = slot.handle.as_ref().ok_or("No retained window")?;
        let (bounds, minimized, maximized, fullscreen) = if let Some(p) = handle.placement() {
            let pt = |v: f64| (v / p.scale.max(1.0)).round();
            let bounds = json!({ "x": pt(p.position.0.into()), "y": pt(p.position.1.into()),
                "width": pt(p.content_size.0.into()), "height": pt(p.content_size.1.into()) });
            (bounds, p.minimized, p.maximized, p.full_screen)
        } else {
            #[cfg(not(target_os = "linux"))]
            return Err("No retained placement".into());
            #[cfg(target_os = "linux")]
            {
                // Wayland owns the position. Keep the existing surface and the last measured logical size.
                let (width, height) = slot.size.ok_or("No retained size")?;
                let [x, y] = slot.applied.position.unwrap_or_default();
                let (minimized, maximized, full) = windows::retained_window_state(node);
                (json!({ "x": x, "y": y, "width": width, "height": height }), handle.is_minimized().unwrap_or(minimized), maximized, full)
            }
        };
        Ok(json!({
            "bounds": bounds, "visible": slot.applied.visible == Some(true), "focused": slot.focused,
            "minimized": minimized, "maximized": maximized, "fullscreen": fullscreen,
        }))
    })
}

pub fn route(cmd: &str, rid: Option<u64>, v: &Value) -> bool {
    if retiring() {
        if cmd == "quit" {
            return false;
        }
        engine::reply(rid, Err("Host retiring".into()));
        return true;
    }
    if !supported() || !cmd.starts_with("host.") {
        return false;
    }
    let ticket = v["ticket"].as_u64().unwrap_or(0);
    match cmd {
        "host.stage" => {
            if let Some(request) = rid && let Err(error) = stage(request, PathBuf::from(v["appDir"].as_str().unwrap_or_default())) {
                engine::reply(rid, Err(error));
            }
        }
        "host.cancel" => {
            let discarded = STAGE.lock().unwrap_or_else(|e| e.into_inner()).take_if(|s| s.request == ticket);
            if let Some(staged) = discarded {
                staged.discard();
            }
        }
        "host.commit" => engine::reply(rid, commit(ticket)),
        "host.window" => engine::reply(rid, retained_window()),
        "host.restored" => dormant_input::restored(),
        _ => return false,
    }
    true
}

pub fn taken_over() {
    if DEADLINE.swap(0, Ordering::AcqRel) != 0 {
        engine::with(crate::swapfx::retain_landed);
        dormant_input::host_ready();
    }
}

pub fn replace() -> bool {
    if !retiring() {
        return false;
    }
    if let Err(error) = hand_over() {
        eprintln!("stella-engine: host replacement failed: {error}; returning to supervisor");
        crate::commands::quit(1);
    }
    true
}

fn hand_over() -> Result<(), String> {
    let mut old = engine::with(|e| e.child.take()).ok_or("No active host")?;
    let old_id = old.id();
    let until = Instant::now() + Duration::from_secs(2);
    loop {
        match crate::reap_host(&mut old) {
            Ok(Some(status)) if status.code() == Some(75) => break,
            Ok(Some(status)) => return Err(format!("Unexpected host exit: {status}")),
            Ok(None) if Instant::now() < until => std::thread::sleep(Duration::from_millis(1)),
            _ => {
                crate::kill_host(&mut old);
                return Err("Outgoing host still running".into());
            }
        }
    }
    crate::release_shared_exe_hold(old_id);
    crate::views::stop_all();
    let base = js_host::begin_generation();
    if base >= crate::last_frame::BASE {
        return Err("Host IDs exhausted".into());
    }
    let Candidate { mut child, reader, mut writer } = STAGE.lock().unwrap_or_else(|e| e.into_inner()).take().and_then(|s| s.host).ok_or("Missing replacement")?;
    let waker = engine::read(|e| e.main_waker.clone());
    let rx = crate::host_reader(reader, waker, Some(base)).map_err(|e| {
        crate::kill_host(&mut child);
        e.to_string()
    })?;
    #[cfg(unix)]
    {
        *crate::host_group() = child.id() as i32;
    }
    eprintln!("stella-engine: retained windows, host {old_id} -> {} (ID base {base})", child.id());
    windows::replace_bridge(rx, child);
    writeln!(writer, "{base}").map_err(|e| e.to_string())?;
    engine::set_out(Box::new(writer));
    RETIRING.store(false, Ordering::Release);
    windows::wake_all();
    Ok(())
}