//! stella-engine: a compiled Rune engine whose whole app is TypeScript in one Bun process.
//!
//! The binary knows nothing about Stella's screens. It spawns the Bun host (`host/main.tsx`),
//! reads length-prefixed binary frames of tree mutations and commands from it, keeps a retained
//! mirror tree, and turns that tree into Rune `El`s per window on each commit. Layout, text,
//! scrolling, hover, springs and painting stay native; only state changes cross the bridge.
//! Events go back to the host as JSON lines. The protocol is in `host/ELEMENTS.md`.

#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod analyze;
mod audio;
mod backdrop;
mod capture;
mod inputhook;
mod commands;
mod control;
#[cfg(target_os = "linux")]
mod desktop_fonts;
mod dictation;
mod display_watch;
mod engine;
mod fx;
mod input;
mod keys;
#[cfg(target_os = "macos")]
mod keychain;
mod location;
mod p2p;
mod look_up;
mod markdown;
mod media;
mod metrics;
mod mic;
mod motion;
mod props;
mod protocol;
mod pump;
mod scroll_indicator;
mod services;
mod sleep_block;
mod style;
mod surface;
mod swap_view;
mod swapfx;
mod text;
mod text_services;
mod to_host;
mod trim;
mod tree;
mod view;
mod views;
mod wake;
#[cfg(feature = "webview")]
mod webview;
#[cfg(feature = "webview")]
mod webview_look;
#[cfg(all(target_os = "linux", feature = "webview"))]
mod webview_input;
#[cfg(all(target_os = "linux", feature = "webview"))]
mod webview_popups;
#[cfg(all(target_os = "linux", feature = "webview"))]
mod nest;
#[cfg(all(target_os = "linux", feature = "webview"))]
mod webhost;
mod windows;

use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};

use rune::{App, Waker};

use crate::metrics::METRICS;
use crate::windows::Win;

struct Boot {
    rx: mpsc::Receiver<protocol::Msg>,
    to_host: Box<dyn std::io::Write + Send>,
    child: Child,
    waker: Arc<Mutex<Option<Waker>>>,
}

/// On Unix the bridge gets its own pipes (host fd 4 → engine frames, engine → host fd 5) so
/// anything the host or its children print on stdout can't corrupt it; an inherited fd 3 (the
/// launcher's socket) passes through untouched. Windows uses the host's stdio for now.
#[cfg(unix)]
fn spawn_host(cmd: &mut Command) -> (Child, Box<dyn std::io::Read + Send>, Box<dyn std::io::Write + Send>) {
    use std::os::fd::{AsFd, AsRawFd};
    use std::os::unix::process::CommandExt;
    let (from_host, host_out) = std::io::pipe().expect("bridge pipe");
    let (host_in, to_host) = std::io::pipe().expect("bridge pipe");
    let (out_fd, in_fd) = (host_out.as_raw_fd(), host_in.as_raw_fd());
    let stderr = std::io::stderr().as_fd().try_clone_to_owned().expect("dup stderr");
    cmd.env("STELLA_RUNE_BRIDGE_OUT_FD", "4").env("STELLA_RUNE_BRIDGE_IN_FD", "5").stdin(Stdio::null()).stdout(Stdio::from(stderr));
    // SAFETY: only async-signal-safe fcntl/dup2 calls between fork and exec. Both ends move
    // above 9 first so neither is clobbered when it already sits on 4 or 5.
    unsafe {
        cmd.pre_exec(move || {
            let hi_out = libc::fcntl(out_fd, libc::F_DUPFD, 10);
            let hi_in = libc::fcntl(in_fd, libc::F_DUPFD, 10);
            if hi_out < 0 || hi_in < 0 || libc::dup2(hi_out, 4) < 0 || libc::dup2(hi_in, 5) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            libc::close(hi_out);
            libc::close(hi_in);
            libc::setpgid(0, 0);
            // A forked child keeps this thread's mask: without this the host never sees the
            // SIGTERM a quit sends it (`end_host`), so main's quit never runs and it is killed.
            let mut quit: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut quit);
            for sig in QUIT_SIGNALS {
                libc::sigaddset(&mut quit, sig);
            }
            libc::sigprocmask(libc::SIG_UNBLOCK, &quit, std::ptr::null_mut());
            #[cfg(target_os = "linux")]
            libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
            Ok(())
        });
    }
    let child = cmd.spawn().unwrap_or_else(|e| panic!("could not start the TS host: {e}"));
    HOST_GROUP.store(child.id() as i32, std::sync::atomic::Ordering::Relaxed);
    end_host_on_signals();
    drop(host_out);
    drop(host_in);
    (child, Box::new(from_host), Box::new(to_host))
}

#[cfg(not(unix))]
fn spawn_host(cmd: &mut Command) -> (Child, Box<dyn std::io::Read + Send>, Box<dyn std::io::Write + Send>) {
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped());
    let mut child = cmd.spawn().unwrap_or_else(|e| panic!("could not start the TS host: {e}"));
    let out = child.stdout.take().expect("piped stdout");
    let inp = child.stdin.take().expect("piped stdin");
    (child, Box::new(out), Box::new(inp))
}

/// The host's process group: the host and everything it starts (Bun workers, build children).
#[cfg(unix)]
static HOST_GROUP: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);

#[cfg(unix)]
pub fn end_host_group() {
    let g = HOST_GROUP.load(std::sync::atomic::Ordering::Relaxed);
    if g > 0 {
        // SAFETY: signals a process group this process created.
        unsafe { libc::killpg(g, libc::SIGTERM) };
    }
}

/// The host's own deadline for main's quit on a signal (`SIGNAL_QUIT_DEADLINE_MS`).
#[cfg(unix)]
const HOST_QUIT_GRACE: std::time::Duration = std::time::Duration::from_secs(8);

/// The host runs main's own quit on SIGTERM (before-quit cleanups, the runtime told to quit);
/// it is killed only if that outlasts `HOST_QUIT_GRACE`.
pub fn end_host(mut c: std::process::Child) {
    #[cfg(unix)]
    {
        end_host_group();
        let until = std::time::Instant::now() + HOST_QUIT_GRACE;
        while std::time::Instant::now() < until {
            if !matches!(c.try_wait(), Ok(None)) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    let _ = c.kill();
    let _ = c.wait();
}

#[cfg(unix)]
const QUIT_SIGNALS: [libc::c_int; 3] = [libc::SIGTERM, libc::SIGINT, libc::SIGHUP];

/// Leaves the quit signals to `end_host_on_signals`' thread: called first in `main`, so every
/// thread the process starts blocks them too (the host unblocks them in `spawn_host`).
#[cfg(unix)]
fn block_quit_signals() {
    // SAFETY: plain sigset calls on a local set, then the calling thread's mask.
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for sig in QUIT_SIGNALS {
            libc::sigaddset(&mut set, sig);
        }
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
    }
}

/// A launcher's terminate (SIGTERM), Ctrl+C or a closed terminal gives the host's whole group
/// the same grace as a quit (`HOST_QUIT_GRACE`), then kills what is left and exits. The wait runs
/// on its own thread, so the windows keep answering the compositor (no "not responding" prompt)
/// and close as soon as the host has quit.
#[cfg(unix)]
fn end_host_on_signals() {
    let spawned = std::thread::Builder::new().name("stella-quit-signals".into()).spawn(|| {
        // SAFETY: sigwait on a local set of the signals every thread blocks.
        let sig = unsafe {
            let mut set: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut set);
            for sig in QUIT_SIGNALS {
                libc::sigaddset(&mut set, sig);
            }
            let mut sig: libc::c_int = 0;
            libc::sigwait(&set, &mut sig);
            sig
        };
        p2p::close();
        let g = HOST_GROUP.load(std::sync::atomic::Ordering::Relaxed);
        if g > 0 {
            // SAFETY: signals the process group this process created.
            unsafe { libc::killpg(g, libc::SIGTERM) };
            let until = std::time::Instant::now() + HOST_QUIT_GRACE;
            // The host leads its group (pid = group id); reaping it here ends the wait as soon as
            // it has quit, and what it leaves behind in the group is killed below.
            // SAFETY: a non-blocking wait on this process's own child.
            while std::time::Instant::now() < until && unsafe { libc::waitpid(g, std::ptr::null_mut(), libc::WNOHANG) } == 0 {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            // SAFETY: as above.
            unsafe { libc::killpg(g, libc::SIGKILL) };
        }
        std::process::exit(128 + sig);
    });
    if let Err(e) = spawned {
        eprintln!("stella-engine: no quit-signal thread: {e}");
    }
}

/// Stella's pinned Bun (`bun.version` in packages/desktop/launcher.json), where the launchers install
/// it: `<launcher root>/runtimes/bun-<version>/bun[.exe]`. Only used when STELLA_RUNE_BUN is unset;
/// the host itself refuses any other version (host/services/stella-bun.ts).
fn pinned_bun(root: &str) -> Option<String> {
    let pins = std::fs::read_to_string(std::path::Path::new(root).join("../desktop/launcher.json")).ok()?;
    let pins: serde_json::Value = serde_json::from_str(&pins).ok()?;
    let version = pins.get("bun")?.get("version")?.as_str()?;
    let home = || std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(std::path::PathBuf::from);
    let launcher_root = match std::env::var_os("STELLA_LAUNCHER_ROOT").filter(|r| !r.is_empty()) {
        Some(r) => std::path::PathBuf::from(r),
        None if cfg!(windows) => std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from).or_else(|| home().map(|h| h.join("AppData/Local")))?.join("Stella"),
        None if cfg!(target_os = "macos") => home()?.join("Library/Application Support/Stella"),
        None => match std::env::var_os("XDG_DATA_HOME").filter(|x| !x.is_empty()) {
            Some(x) => std::path::PathBuf::from(x).join("stella"),
            None => home()?.join(".local/share/stella"),
        },
    };
    let bin = launcher_root.join("runtimes").join(format!("bun-{version}")).join(if cfg!(windows) { "bun.exe" } else { "bun" });
    bin.is_file().then(|| bin.to_string_lossy().into_owned())
}

/// `layer-pages`: a webview in a raised layer (a dialog) shows, over what that layer and the ones
/// below it draw.
/// `mic-prepare`: `mic.prepare` opens the dictation microphone ahead of its `mic.start`, and the
/// capture reports `signal` (mic.rs).
/// `audio-stream`: `audio.play {stream: true}` plays bytes as `audio.feed` hands them over (audio.rs).
/// `local-dictation`: `dictation.*` local Phonon-2.5 speech-to-text engine on Windows and Linux (dictation.rs).
/// `local-dictation-v2`: supports `.sphn` v2 streaming-layer models (<=100 MB RAM, <0.05 s cold load).
/// `wake-word`: `wake.start`/`wake.stop` listen for "Hey Stella" on the default microphone (wake.rs). Space-separated.
#[cfg(not(target_os = "macos"))]
const ENGINE_FEATURES: &str = "layer-pages mic-prepare webview-sync-safe audio-stream local-dictation local-dictation-v2 wake-word";
#[cfg(target_os = "macos")]
const ENGINE_FEATURES: &str = "layer-pages mic-prepare webview-sync-safe audio-stream wake-word";

/// The Rune app folder (packages/desktop-rune) the host runs from.
pub fn rune_root() -> String {
    std::env::var("STELLA_RUNE_ROOT").unwrap_or_else(|_| {
        let exe = std::env::current_exe().ok();
        exe.and_then(|p| p.ancestors().nth(4).map(|p| p.to_string_lossy().into_owned())).unwrap_or_else(|| ".".into())
    })
}

fn spawn_ts() -> Boot {
    let root = rune_root();
    let bun = std::env::var("STELLA_RUNE_BUN").ok().filter(|b| !b.is_empty()).or_else(|| pinned_bun(&root)).unwrap_or_else(|| "bun".into());
    let host = format!("{root}/host/main.tsx");
    let mut cmd = Command::new(&bun);
    cmd.arg(&host).args(std::env::args_os().skip(1)).current_dir(&root).stderr(Stdio::inherit());
    // What the UI may rely on that an older engine lacks, for source run on an older pinned engine.
    cmd.env("STELLA_RUNE_ENGINE_FEATURES", ENGINE_FEATURES);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if let Ok(exe) = std::env::current_exe() {
        // TCC prompts name the responsible app: only a bundled engine (Stella.app) may ask.
        if cfg!(target_os = "macos") && std::env::var_os("STELLA_RUNE_MEDIA_PROMPTS").is_none() && exe.to_string_lossy().contains(".app/Contents/MacOS/") {
            cmd.env("STELLA_RUNE_MEDIA_PROMPTS", "1");
        }
        // The Keychain trusts the signed Stella.app, not /usr/bin/security: the host reads
        // safeStorage's key through this executable (`keychain.rs`) so it opens without a prompt.
        if cfg!(target_os = "macos") && exe.to_string_lossy().contains(".app/Contents/MacOS/") {
            cmd.env("STELLA_RUNE_KEYCHAIN_HELPER", &exe);
        }
    }
    let (child, from_host, to_host) = spawn_host(&mut cmd);
    let (tx, rx) = mpsc::channel();
    let waker: Arc<Mutex<Option<Waker>>> = Arc::new(Mutex::new(None));
    let w2 = waker.clone();
    std::thread::Builder::new().name("ts-bridge".into()).spawn(move || protocol::read_loop_with(from_host, tx, w2, views::take_fast)).expect("bridge thread");
    Boot { rx, to_host, child, waker }
}

/// The main window comes on screen with the host's first content, which shows it
/// (`apply_window_props`), not with the empty frame before it; or a second after launch when
/// the host has sent none. On Windows Rune keeps a shown window cloaked until that frame lands,
/// so it appears with the launch screen instead of the engine's empty dark frame. Linux windows
/// map with their first buffer, which is the host's when it is ready in time. That first show is
/// the launch's open, so it takes the focus as a window opened visible would.
#[cfg(any(target_os = "macos", windows))]
fn hidden_until_content(mut options: rune::WindowOptions, p: &props::Props) -> rune::WindowOptions {
    if p.visible.is_some() {
        return options;
    }
    options.visible = false;
    windows::OPENS_ON_CONTENT.store(true, std::sync::atomic::Ordering::Release);
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(1));
        if !windows::MAIN_BOUND.load(std::sync::atomic::Ordering::Acquire)
            && windows::OPENS_ON_CONTENT.swap(false, std::sync::atomic::Ordering::AcqRel)
            && let Some(app) = services::APP.get()
        {
            // An update's relaunch of a minimized or hidden Stella shows nothing until the host does.
            match windows::quiet_relaunch() {
                Some("minimized" | "hidden") => {}
                _ if windows::opens_inactive() => app.show(),
                _ => app.open(),
            }
        }
    });
    options
}

fn main() {
    // The web host: the same binary, run as a child that owns every web frame on Linux, so a page,
    // WebKit or display fault ends that process and never the app (see webhost/mod.rs).
    #[cfg(all(target_os = "linux", feature = "webview"))]
    if std::env::args().nth(1).as_deref() == Some("--web-host") {
        std::process::exit(webhost::host::run());
    }
    #[cfg(target_os = "macos")]
    if let Some(code) = keychain::run_from_args() {
        std::process::exit(code);
    }
    trim::init();
    #[cfg(unix)]
    block_quit_signals();
    // DXBC for the engine's own WGSL pipelines (light blit, swap effects), so DX12 doesn't compile
    // them with FXC on the window thread; Rune's own come with Rune.
    #[cfg(windows)]
    {
        mod dxbc {
            include!("dxbc/wgpu_dxbc_table.rs");
        }
        rune::render::add_precompiled_dxbc(dxbc::SPANS, include_bytes!("dxbc/wgpu_dxbc.bin"));
    }
    metrics::mark_process_start();
    // A measured run counts from the start, before any window's GPU device is made: the device
    // then asks for the timestamps that time each frame on the GPU.
    std::sync::LazyLock::force(&metrics::METRICS);
    #[cfg(target_os = "linux")]
    let desktop_fonts = desktop_fonts::start();
    #[cfg(target_os = "macos")]
    rune::text::set_fallback_base(Some("Lucida Grande"));
    // Electron Stella's Wayland app_id is the root package name, so window rules and docks match both.
    #[cfg(target_os = "linux")]
    {
        rune::set_app_id("stella-v2");
        // Chromium names the AT-SPI application after argv[0], and the launcher runs Electron's own binary.
        rune::set_accessibility_app_name("electron");
        let _ = rune_notify::register(&rune_notify::Identity::new("stella", "Stella"));
    }
    // Electron Stella's AppUserModelID (STELLA_WINDOWS_APP_USER_MODEL_ID), taken before any window
    // opens so the windows group under the launcher's Start-menu shortcut, which also names the toasts.
    #[cfg(windows)]
    if rune_notify::adopt(&rune_notify::Identity::new("com.stella.app", "Stella")).is_ok() {
        // Electron writes its own shortcut for the id with a toast activator class, which then
        // takes the toasts' clicks: serve that class here, as Electron does, so they reach Stella.
        std::thread::spawn(|| {
            for clsid in rune_notify::shortcut_activators() {
                let _ = rune_notify::serve_activations(&clsid);
            }
        });
    }
    // Start the TS host before the window and GPU: Bun boots while Rune prewarms the GPU.
    let boot = spawn_ts();
    display_watch::start();
    engine::set_out(boot.to_host);
    engine::with(|e| {
        e.rx = Some(boot.rx);
        e.child = Some(boot.child);
        e.main_waker = boot.waker;
    });
    let env_size = |k: &str| std::env::var(k).ok().and_then(|v| v.parse::<f32>().ok());
    let (env_w, env_h) = (env_size("STELLA_RUNE_W"), env_size("STELLA_RUNE_H"));
    let main_props: props::Props = std::env::var("STELLA_RUNE_WINDOW")
        .ok()
        .and_then(|j| serde_json::from_str(&j).map_err(|e| eprintln!("stella-engine: STELLA_RUNE_WINDOW: {e}")).ok())
        .unwrap_or_default();
    let mut p = main_props.clone();
    let given = match (&p.w, &p.h) {
        (Some(props::Size::Pt(w)), Some(props::Size::Pt(h))) => Some((*w, *h)),
        _ => None,
    };
    let min = p.min_size.map_or(windows::MAIN_MIN_SIZE, |[w, h]| (w, h));
    let open = windows::MainOpen {
        size: given.unwrap_or((env_w.unwrap_or(windows::FULL_WINDOW.0), env_h.unwrap_or(windows::FULL_WINDOW.1))),
        fit: given.is_none() && env_w.is_none() && env_h.is_none(),
        min,
    };
    p.w = Some(props::Size::Pt(open.size.0));
    p.h = Some(props::Size::Pt(open.size.1));
    // Windows can say where the primary work area is before any window exists: the main window
    // is made at Electron's place and size, never moved or resized there.
    #[cfg(windows)]
    let made_at = p.position.is_none().then(windows::primary_work_area).flatten().map(|(work, k)| {
        let ([x, y], size) = open.bounds(work);
        p.w = Some(props::Size::Pt(size.0));
        p.h = Some(props::Size::Pt(size.1));
        ((x * k).round() as i32, (y * k).round() as i32)
    });
    #[cfg(not(windows))]
    let made_at: Option<(i32, i32)> = None;
    if p.title.is_none() {
        p.title = Some("Stella".into());
    }
    windows::main_opened(&p, min);
    let mut spec = windows::app_spec(&p);
    spec.min_size = Some(min);
    // Electron's globalShortcut takes a bare key (Show Stella's Escape discard).
    let app = App::new(spec).init(|| Win { node: 0, main: true, inputs: Default::default(), bg: None }).keep_running().allow_unmodified_shortcuts();
    // A window closed (hidden) this long also gives back its GPU device, renderer and surface:
    // ~80 MB of VRAM on NVIDIA, as much RAM on integrated GPUs and unified-memory Macs. Wayland's
    // hidden window has no surface already; on macOS, Windows and X11 the native window stays
    // hidden without one. The next open makes them again before the window shows.
    // `STELLA_RUNE_RELEASE_GPU_AFTER_S=0` keeps them.
    let app = match release_gpu_after() {
        Some(after) => app.release_gpu_after(after),
        None => app,
    };
    let mut options = windows::options(&p);
    if let Some(at) = made_at {
        options.position = Some(at);
        options.logical_position = None;
    }
    #[cfg(any(target_os = "macos", windows))]
    let options = hidden_until_content(options, &p);
    // An update's relaunch of a minimized or hidden Stella: the window maps when the host shows it.
    #[cfg(target_os = "linux")]
    let options = {
        let mut options = options;
        if matches!(windows::quiet_relaunch(), Some("minimized" | "hidden")) {
            options.visible = false;
        }
        options
    };
    let app = windows::decorate_main(app, &p).window_options(options);
    #[cfg(target_os = "linux")]
    let app = {
        let desktop = desktop_fonts::wait(&desktop_fonts, std::time::Duration::from_millis(250));
        rune::text::set_fallback_base(desktop.ui_family.as_deref());
        // At scale 1 until a window knows its output's (`windows::smoothing_at_scale`).
        let (mode, why) = desktop_fonts::smoothing(&desktop, 1.0);
        eprintln!("stella-engine: text {mode:?} ({why}, system-ui {:?})", desktop.ui_family);
        app.font_smoothing(mode)
    };
    #[cfg(target_os = "macos")]
    let app = app.font_smoothing(windows::font_smoothing(None));
    let schemes = std::env::var("STELLA_RUNE_URL_SCHEMES").unwrap_or_else(|_| "stella".into());
    rune::url_schemes(schemes.split(',').map(str::trim).filter(|s| !s.is_empty()));
    let app = app.on_open_url(|_s: &mut Win, url: &str, _tx| engine::send(serde_json::json!({ "t": "open-url", "url": url })));
    // A reopen (macOS: the Dock icon, or opening Stella again while it runs) goes to the host,
    // which owns the primary window: after ⌘W main destroyed its window object, so Rune's default
    // (unhide the native window hidden last) would bring back a window with nothing bound to it,
    // and a visible viewer would stop it from bringing back anything. Without a host, the default.
    let app = app.on_reopen(|s: &mut Win, visible, _tx| {
        if !s.main || engine::read(|e| e.child.is_none()) {
            return false;
        }
        engine::send(serde_json::json!({ "t": "reopen", "visible": visible }));
        true
    });
    #[cfg(not(windows))]
    let app = app.on_displays(display_watch::changed);
    let _ = services::APP.set(app.handle());
    // Electron opens the full window centred in the primary work area (full-window.js) when no
    // place is given; the system's default would cascade it. Windows made it there already.
    let place = std::cell::Cell::new((p.position.is_none() && made_at.is_none()).then_some(open));
    app.on_window(move |h| {
        if let Some(open) = place.take() {
            windows::place_main(h, open);
        }
        let h = h.clone();
        engine::with(|e| {
            e.main_handle = Some(h.clone());
            if let Some(n) = e.main_node
                && let Some(slot) = e.windows.get_mut(&n)
            {
                slot.handle = Some(h);
            }
        });
    })
    .on_frame_encoded(|f| {
        METRICS.lock().unwrap_or_else(|e| e.into_inner()).on_frame(f);
        crate::views::on_frame(f);
    })
    .on_frame_presented(|p| METRICS.lock().unwrap_or_else(|e| e.into_inner()).on_presented(p))
    .on_power(|_s: &mut Win, event, _| {
        // As Electron's powerMonitor names them; `user` is false for a dark wake.
        let (kind, user) = match event {
            rune::PowerEvent::WillSleep => ("suspend", None),
            rune::PowerEvent::DidWake { user } => ("resume", Some(user)),
            rune::PowerEvent::ScreenLocked => ("lock-screen", None),
            rune::PowerEvent::ScreenUnlocked => ("unlock-screen", None),
            _ => return,
        };
        let mut msg = serde_json::json!({ "t": "power", "kind": kind });
        if let Some(user) = user {
            msg["user"] = user.into();
        }
        engine::send(msg);
    })
    .on_quit(|_s: &mut Win, _| {
        p2p::close();
        to_host::flush(std::time::Duration::from_millis(200));
        if let Some(c) = engine::with(|e| e.child.take()) {
            end_host(c);
        }
    })
    .run();
}

/// How long the main window stays closed before its GPU device goes (`App::release_gpu_after`):
/// five minutes, or `STELLA_RUNE_RELEASE_GPU_AFTER_S` seconds (0: never; an invalid value: the default).
fn release_gpu_after() -> Option<std::time::Duration> {
    const DEFAULT: std::time::Duration = std::time::Duration::from_secs(5 * 60);
    match std::env::var("STELLA_RUNE_RELEASE_GPU_AFTER_S").ok().and_then(|s| s.trim().parse::<f64>().ok()) {
        Some(secs) if secs == 0.0 => None,
        // Negative, NaN or too long to represent: the default.
        Some(secs) => Some(std::time::Duration::try_from_secs_f64(secs).unwrap_or(DEFAULT)),
        None => Some(DEFAULT),
    }
}
