//! `STELLA_JS_HOST=hermes|jsc`: the host JavaScript runs on a VM inside the engine instead of a Bun
//! process, with the bridge as an in-process queue. Default (unset) is the Bun host process.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

static ACTIVE: AtomicBool = AtomicBool::new(false);

pub fn active() -> bool {
    ACTIVE.load(Ordering::Acquire)
}

#[cfg(feature = "js-vm")]
pub fn wanted() -> bool {
    std::env::var("STELLA_JS_HOST").is_ok_and(|v| (v == "hermes" && cfg!(feature = "hermes")) || (v == "jsc" && cfg!(feature = "jsc")))
}

static ID_BASE: AtomicU32 = AtomicU32::new(1);
static EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static DORMANT: AtomicBool = AtomicBool::new(false);
static WAKING: AtomicBool = AtomicBool::new(false);
static WOKE_FROM_DORMANT: AtomicBool = AtomicBool::new(false);
/// Between the host's decision to hibernate and the VM's disposal: engine lines are held, and anything that would wake a
/// dormant host is remembered (`FENCED_WAKE`) and acted on as soon as the disposal completes.
static PREPARING: AtomicBool = AtomicBool::new(false);
static FENCED_WAKE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
/// From a wake until the fresh generation said it is ready.
static BOOTING: AtomicBool = AtomicBool::new(false);
/// The signal-watch stamp when the host last hibernated: a quit sink newer than this belongs to a woken generation.
#[cfg(feature = "js-vm")]
static SIGNALS_AT_HIBERNATE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static HIBERNATED_AT: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

/// Which OS windows have keyboard focus and which have the pointer, by window key, as their UI callbacks last said: a
/// woken host's UI rebinding a window to new nodes changes neither. Only a hint for waking and rebinding; whether the app
/// is attended is Rune's live reading, which also clears these when it says no window is.
static ATTENDED: std::sync::Mutex<(Vec<String>, Vec<String>)> = std::sync::Mutex::new((Vec::new(), Vec::new()));

/// An OS window gained or lost keyboard focus (`focus`) or the pointer (`hover`). Gaining either wakes a hibernated
/// host ahead of the input that usually follows.
pub fn note_attention(window: &str, focus: bool, on: bool) {
    {
        let mut a = ATTENDED.lock().unwrap_or_else(|e| e.into_inner());
        let set = if focus { &mut a.0 } else { &mut a.1 };
        set.retain(|w| w != window);
        if on {
            set.push(window.to_owned());
        }
    }
    #[cfg(feature = "js-vm")]
    if on {
        imp::wake(if focus { "focus" } else { "pointer-enter" });
    }
}

/// Whether the OS window `window` has keyboard focus.
pub fn focused(window: &str) -> bool {
    ATTENDED.lock().unwrap_or_else(|e| e.into_inner()).0.iter().any(|w| w == window)
}

/// An OS window closed or was hidden: it holds no focus or pointer any more.
pub fn window_gone(window: &str) {
    let mut a = ATTENDED.lock().unwrap_or_else(|e| e.into_inner());
    a.0.retain(|w| w != window);
    a.1.retain(|w| w != window);
}

/// Whether a quit must wait for the host: it is hibernated, being disposed, or a woken generation is still booting.
pub fn quit_must_wait() -> bool {
    DORMANT.load(Ordering::Acquire) || PREPARING.load(Ordering::Acquire) || BOOTING.load(Ordering::Acquire)
}

/// A quit sink for `name` registered by a generation that booted after the last hibernation.
#[cfg(feature = "js-vm")]
pub fn quit_sink_current(name: &str) -> bool {
    stella_native::core::signal_sink_stamp(name).is_some_and(|s| s > SIGNALS_AT_HIBERNATE.load(Ordering::Acquire))
}

/// No window has keyboard focus or the pointer over it, as the OS says now (`AppHandle::attended`).
pub fn unattended() -> bool {
    let Some(app) = crate::services::APP.get() else {
        let a = ATTENDED.lock().unwrap_or_else(|e| e.into_inner());
        return a.0.is_empty() && a.1.is_empty();
    };
    if app.attended() {
        return false;
    }
    let mut a = ATTENDED.lock().unwrap_or_else(|e| e.into_inner());
    a.0.clear();
    a.1.clear();
    true
}

/// What the engine runs natively for the host that a hibernation would stop (the woken generation starts afresh), or None.
/// The global input listener is not here: a hibernation carries it (inputhook.rs).
pub fn engine_holds() -> Option<String> {
    let holds = [
        ("microphone", crate::mic::active()),
        ("audio", crate::audio::active()),
        ("media", crate::media::playing()),
        ("wake-word", crate::wake::active()),
        ("capture", crate::capture::active()),
        ("power-block", crate::sleep_block::active()),
        ("unsaved-input", crate::unsaved_input::any()),
    ];
    let on: Vec<&str> = holds.iter().filter(|(_, on)| *on).map(|(name, _)| *name).collect();
    (!on.is_empty()).then(|| on.join(","))
}

/// Whether the host VM is hibernated (disposed, natives' carried handles held, no generation running).
pub fn dormant() -> bool {
    DORMANT.load(Ordering::Acquire)
}

/// Whether no host generation can take an event now: it is hibernated or being disposed.
pub fn host_away() -> bool {
    dormant() || PREPARING.load(Ordering::Acquire)
}
static DIED_AT: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

/// When the VM the current host replaced died, taken once: the fresh host's UI took over its windows now.
pub fn took_over() -> Option<std::time::Duration> {
    DIED_AT.lock().unwrap_or_else(|e| e.into_inner()).take().map(|at| at.elapsed())
}

#[cfg(any(feature = "js-vm", target_os = "macos", windows))]
fn note_death() {
    DIED_AT.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(std::time::Instant::now);
}

/// Where a fresh VM generation's host numbers its nodes, texts, blobs and requests from: above every id the dead one used.
pub fn id_base() -> u32 {
    ID_BASE.load(Ordering::Acquire)
}

/// Which host generation owns the engine's native capabilities now; a start that completes after the owner changed must not keep running.
pub fn epoch() -> u64 {
    EPOCH.load(Ordering::Acquire)
}

/// Runs on the engine loop where the bridge reaches a fresh generation's reset marker, after the dead host's display ops and
/// before anything the fresh one sent: what the dead generation started natively stops, so nothing it held outlives the
/// controls its UI had for it.
pub fn end_dead_generation() {
    EPOCH.fetch_add(1, Ordering::AcqRel);
    eprintln!("stella-engine: host epoch {}: what the dead generation started natively stops", epoch());
    crate::capture::revoke();
    crate::mic::revoke();
    crate::wake::revoke();
    crate::inputhook::revoke();
    crate::audio::revoke();
    crate::services::host_reset();
}

#[cfg(any(feature = "js-vm", target_os = "macos", windows))]
pub fn begin_generation() -> u32 {
    note_death();
    let base = (crate::protocol::highest_host_id().saturating_add(1) | 0xFFFF).saturating_add(1);
    ID_BASE.store(base, Ordering::Release);
    base
}

pub fn entry_override() -> Option<String> {
    std::env::var("STELLA_JS_HOST_ENTRY").ok().filter(|e| !e.is_empty())
}

#[cfg(feature = "js-vm")]
pub use imp::{boot, wake};

#[cfg(feature = "js-vm")]
mod imp {
    use std::io::Write;
    use std::sync::atomic::Ordering;
    use std::sync::{Arc, Mutex, OnceLock, mpsc};

    use rune::Waker;
    use stella_jsvm::{Callback, Config, Event, Host, Module, Value};

    use crate::protocol;

    static HOST: OnceLock<Host> = OnceLock::new();
    static WAKE_AT: Mutex<(u64, Option<std::time::SystemTime>)> = Mutex::new((0, None));
    static CARRY: Mutex<Option<String>> = Mutex::new(None);
    static LAST_TO_HOST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    /// Brings a hibernated host back: a fresh VM generation boots it in place. Once per hibernation; false when awake.
    pub fn wake(reason: &str) -> bool {
        if super::PREPARING.load(Ordering::Acquire) {
            super::FENCED_WAKE.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(|| reason.to_owned());
            if !super::DORMANT.load(Ordering::Acquire) {
                return false;
            }
        }
        if !super::DORMANT.load(Ordering::Acquire) || super::WAKING.swap(true, Ordering::AcqRel) {
            return false;
        }
        super::BOOTING.store(true, Ordering::Release);
        let slept = super::HIBERNATED_AT.lock().unwrap_or_else(|e| e.into_inner()).map(|t| t.elapsed().as_secs_f64()).unwrap_or(0.0);
        eprintln!("[js-host] waking the hibernated host ({reason}) after {slept:.1} s");
        crate::boot_probe::mark_at("host-wake", crate::metrics::epoch_ms(), serde_json::json!({ "reason": reason }));
        super::WOKE_FROM_DORMANT.store(true, Ordering::Release);
        HOST.get().is_some_and(|h| h.handle().wake())
    }

    /// Wakes the host at `at` (wall clock) unless it woke for another reason first.
    fn arm_wake_timer(at: std::time::SystemTime) {
        let ticket = {
            let mut w = WAKE_AT.lock().unwrap_or_else(|e| e.into_inner());
            w.0 += 1;
            w.1 = Some(at);
            w.0
        };
        let _ = std::thread::Builder::new().name("stella-host-wake".into()).spawn(move || {
            loop {
                let current = *WAKE_AT.lock().unwrap_or_else(|e| e.into_inner());
                if current.0 != ticket || !super::DORMANT.load(Ordering::Acquire) {
                    return;
                }
                let left = at.duration_since(std::time::SystemTime::now()).unwrap_or_default();
                if left.is_zero() {
                    wake("timer");
                    return;
                }
                std::thread::sleep(left.min(std::time::Duration::from_secs(30)));
            }
        });
    }

    fn cancel_wake_timer() {
        let mut w = WAKE_AT.lock().unwrap_or_else(|e| e.into_inner());
        w.0 += 1;
        w.1 = None;
    }

    /// While the host is hibernated, a line from the engine for it wakes it; the line waits for the next generation.
    /// The first engine line in `chunk` a dormant host must wake for, by kind. A window's first size report after it was
    /// built or taken over (`initial`) is the engine's own layout, not something a person did, and waits for the next wake.
    fn wakes_host(chunk: &[u8]) -> Option<String> {
        chunk.split(|b| *b == b'\n').filter(|l| !l.is_empty() && !is_global_input(l)).find_map(|line| {
            let v: serde_json::Value = serde_json::from_slice(line).ok()?;
            if v.get("initial").and_then(|i| i.as_bool()) == Some(true) {
                return None;
            }
            Some(v.get("t").and_then(|t| t.as_str()).unwrap_or("message").to_string())
        })
    }

    /// A line from the global input listener (inputhook.rs): input in other apps. It neither wakes a hibernated host
    /// (the carried listener wakes it for the Option tap itself) nor counts as activity.
    fn is_global_input(line: &[u8]) -> bool {
        const TAG: &[u8] = br#""t":"inputhook""#;
        line.windows(TAG.len()).any(|w| w == TAG)
    }

    fn only_global_input(chunk: &[u8]) -> bool {
        let mut lines = chunk.split(|b| *b == b'\n').filter(|l| !l.is_empty()).peekable();
        lines.peek().is_some() && lines.all(is_global_input)
    }
    static LISTENER: Mutex<(Option<Callback>, Vec<u8>)> = Mutex::new((None, Vec::new()));
    /// Engine lines held for a host that is not listening (hibernated, being disposed or booting). Past this the writer
    /// thread waits on `DRAINED` until a generation listens; `to_host` keeps the rest of the backlog.
    const HOST_LINE_BUDGET: usize = 8 << 20;
    static DRAINED: std::sync::Condvar = std::sync::Condvar::new();
    /// The generation whose boot script is still evaluating (an exception now is a boot failure) and the one that hasn't
    /// said it is ready (`rune.ready`) yet.
    static BOOT: Mutex<Boot> = Mutex::new(Boot { evaluating: None, unready: None });
    static KEPT: Mutex<Option<std::collections::HashMap<String, String>>> = Mutex::new(None);
    const BOOT_DEADLINE: std::time::Duration = std::time::Duration::from_secs(180);

    struct Boot {
        evaluating: Option<u64>,
        unready: Option<u64>,
    }

    fn boot_state() -> std::sync::MutexGuard<'static, Boot> {
        BOOT.lock().unwrap_or_else(|e| e.into_inner())
    }

    struct ToJs {
        pending: Vec<u8>,
    }

    impl Write for ToJs {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.pending.extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            if self.pending.is_empty() {
                return Ok(());
            }
            let chunk = std::mem::take(&mut self.pending);
            // What the global input listener hears in other apps is not activity of this host's.
            if !only_global_input(&chunk) {
                LAST_TO_HOST.store(crate::metrics::epoch_ms() as u64, Ordering::Release);
            }
            let mut l = LISTENER.lock().unwrap_or_else(|e| e.into_inner());
            match l.0.as_ref() {
                Some(cb) => {
                    if !cb.call(vec![Value::U8Array(chunk)]) {
                        return Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "the JS host is gone"));
                    }
                }
                None => {
                    let reason = (super::dormant() || super::PREPARING.load(Ordering::Acquire)).then(|| wakes_host(&chunk)).flatten();
                    l.1.extend_from_slice(&chunk);
                    if let Some(kind) = reason {
                        wake(&format!("engine:{kind}"));
                    }
                    if l.1.len() > HOST_LINE_BUDGET {
                        wake("engine:backlog");
                        while l.0.is_none() && l.1.len() > HOST_LINE_BUDGET {
                            l = DRAINED.wait(l).unwrap_or_else(|e| e.into_inner());
                        }
                    }
                }
            }
            Ok(())
        }
    }

    /// The host's end of the bridge; dropped when the VM host gives up, so the engine sees the host leave as with a Bun host.
    type Bridge = Arc<Mutex<Option<mpsc::Sender<protocol::Msg>>>>;

    /// Ends the bridge as a Bun host's exit would: the engine leaves non-zero and the launcher takes over (its restart and known-good recovery).
    fn host_ended(bridge: &Bridge, waker: &Mutex<Option<Waker>>) {
        bridge.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(w) = waker.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            w();
        }
    }

    fn boot_failed(why: &str, bridge: &Bridge, waker: &Mutex<Option<Waker>>) {
        eprintln!("[js-host] the host failed to boot ({why}); ending the engine so the launcher restarts or recovers it");
        host_ended(bridge, waker);
    }

    fn supervise_boot(generation: u64, bridge: Bridge, waker: Arc<Mutex<Option<Waker>>>) {
        {
            let mut boot = boot_state();
            boot.evaluating = Some(generation);
            boot.unready = Some(generation);
        }
        let spawned = std::thread::Builder::new().name("stella-boot-deadline".into()).spawn(move || {
            std::thread::sleep(BOOT_DEADLINE);
            if boot_state().unready == Some(generation) {
                boot_failed(&format!("generation {generation} did not get ready within {} s", BOOT_DEADLINE.as_secs()), &bridge, &waker);
            }
        });
        if let Err(e) = spawned {
            eprintln!("[js-host] no boot deadline thread: {e}");
        }
    }

    fn rune_module(bridge: Bridge, waker: Arc<Mutex<Option<Waker>>>) -> Module {
        Module::new("rune")
            .sync("send", move |_, a| {
                let frame = a.bytes(0)?;
                let body = frame.get(4..).unwrap_or_default();
                crate::windows::HOST_SPOKE.store(true, std::sync::atomic::Ordering::Release);
                crate::trim::active();
                if let Some(tx) = bridge.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                    stella_jsvm::outside_generation(|| protocol::deliver(body, tx, &waker, &|ops: &mut Vec<protocol::Op>| crate::views::take_fast(ops)));
                }
                Ok(Value::Undefined)
            })
            .sync("listen", |cx, a| {
                let cb = cx.callback(a.function(0)?);
                let mut l = LISTENER.lock().unwrap_or_else(|e| e.into_inner());
                let held = std::mem::take(&mut l.1);
                if !held.is_empty() {
                    cb.call(vec![Value::U8Array(held)]);
                }
                l.0 = Some(cb);
                DRAINED.notify_all();
                Ok(Value::Undefined)
            })
            .sync("env", |_, a| Ok(std::env::var(a.string(0)?).ok().into()))
            .sync("idBase", |_, _| Ok(Value::Number(super::id_base().into())))
            // What the launch frame needs from the engine (the seeded appearance, a quiet relaunch's state), answered here on
            // the VM's thread: the engine loop that answers `appearance.get` and `launch.quiet` is still setting up the GPU.
            .sync("launch", |_, _| {
                let state = serde_json::json!({ "appearance": crate::windows::boot_appearance(), "quiet": crate::windows::quiet_relaunch() });
                Ok(Some(state.to_string()).into())
            })
            .sync("windowState", |_, _| Ok(crate::windows::BOOT_WINDOW_STATE.lock().unwrap_or_else(|e| e.into_inner()).clone().into()))
            .sync("booted", |_, _| {
                boot_state().evaluating = None;
                Ok(Value::Undefined)
            })
            .sync("ready", |_, _| {
                super::BOOTING.store(false, Ordering::Release);
                crate::dormant_input::host_ready();
                let mut boot = boot_state();
                boot.evaluating = None;
                boot.unready = None;
                Ok(Value::Undefined)
            })
            .sync("restored", |_, _| {
                crate::dormant_input::restored();
                Ok(Value::Undefined)
            })
            .sync("keep", |_, a| {
                let (key, value) = (a.string(0)?, a.string(1).ok());
                stella_jsvm::outside_generation(|| {
                    let (key, value) = (key.as_str().to_owned(), value.map(|v| v.as_str().to_owned()));
                    let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
                    let kept = kept.get_or_insert_with(Default::default);
                    match value {
                        Some(value) => kept.insert(key, value),
                        None => kept.remove(&key),
                    };
                });
                Ok(Value::Undefined)
            })
            .sync("kept", |_, a| {
                let key = a.string(0)?;
                Ok(KEPT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|k| k.get(&key).cloned()).into())
            })
            .sync("hibernate", |_, a| stella_jsvm::outside_generation(|| {
                let carry = a.opt_string(1)?;
                let wake_at = if a.kind(0) == "number" { Some(std::time::UNIX_EPOCH + stella_jsvm::duration_from_ms(a.f64(0)?)) } else { None };
                let quiet_ms = if a.kind(2) == "number" { a.f64(2)? } else { 0.0 };
                let Some(h) = HOST.get() else { return Ok(Value::Bool(false)) };
                if super::DORMANT.load(Ordering::Acquire) || super::PREPARING.load(Ordering::Acquire) {
                    return Ok(Value::Bool(false));
                }
                let mut l = LISTENER.lock().unwrap_or_else(|e| e.into_inner());
                let last = LAST_TO_HOST.load(Ordering::Acquire) as f64;
                let raced = (last > 0.0 && crate::metrics::epoch_ms() - last < quiet_ms) || !super::unattended() || !l.1.is_empty();
                *super::FENCED_WAKE.lock().unwrap_or_else(|e| e.into_inner()) = raced.then(|| "activity at the fence".to_owned());
                super::PREPARING.store(true, Ordering::Release);
                if stella_native::fs::watch::fence(quiet_ms as u64) {
                    super::FENCED_WAKE.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(|| "source change at the fence".to_owned());
                }
                crate::dormant_input::begin();
                crate::inputhook::carry();
                let listener = l.0.take();
                drop(l);
                *CARRY.lock().unwrap_or_else(|e| e.into_inner()) = carry;
                stella_native::custody::hold();
                WAKE_AT.lock().unwrap_or_else(|e| e.into_inner()).1 = wake_at;
                let sent = h.handle().hibernate();
                if !sent {
                    super::PREPARING.store(false, Ordering::Release);
                    stella_native::fs::watch::unfence();
                    crate::inputhook::uncarry();
                    crate::dormant_input::abandon();
                    crate::services::release_held_shortcuts();
                    stella_native::custody::abort();
                    let mut l = LISTENER.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(cb) = listener {
                        let held = std::mem::take(&mut l.1);
                        if !held.is_empty() {
                            cb.call(vec![Value::U8Array(held)]);
                        }
                        l.0 = Some(cb);
                    }
                    DRAINED.notify_all();
                }
                Ok(Value::Bool(sent))
            }))
            .sync("carried", |_, _| Ok(CARRY.lock().unwrap_or_else(|e| e.into_inner()).take().into()))
            .sync("quietMs", |_, _| {
                let last = LAST_TO_HOST.load(Ordering::Acquire).max(stella_native::fs::watch::last_change_ms()) as f64;
                Ok(Value::Number(if last > 0.0 { (crate::metrics::epoch_ms() - last).max(0.0) } else { 0.0 }))
            })
            .sync("unattended", |_, _| Ok(Value::Bool(super::unattended())))
            .sync("engineHolds", |_, _| Ok(super::engine_holds().into()))
            .sync("woke", |_, _| Ok(Value::Bool(super::WOKE_FROM_DORMANT.load(Ordering::Acquire))))
            .sync("releaseCustody", |_, _| Ok(Value::Number(stella_native::custody::held() as f64)))
            .sync("exit", |_, a| {
                let code = a.f64(0).unwrap_or(0.0) as i32;
                crate::to_host::flush(std::time::Duration::from_millis(50));
                crate::end_process(code);
            })
    }

    fn run_module() -> Module {
        Module::new("run").sync("exit", |_, _| {
            crate::to_host::flush(std::time::Duration::from_millis(50));
            crate::end_process(0);
        })
    }

    /// Capability modules (T2d's `engine/native` cores) installed as `globalThis.__stellaNative.<name>`.
    fn native_modules() -> Vec<Module> {
        stella_native::modules()
    }

    /// Evaluates the host: a prebuilt entry when `STELLA_JS_HOST_ENTRY` names one, else the kernel graph from source, supervised:
    /// an exception while it evaluates, or no `rune.ready` within the deadline, ends the engine for the launcher.
    fn start(h: &stella_jsvm::HostHandle, entry: &Option<String>, root: &str, generation: u64, bridge: &Bridge, waker: &Arc<Mutex<Option<Waker>>>) {
        match entry {
            Some(file) => {
                h.eval_file(file);
            }
            None => {
                supervise_boot(generation, bridge.clone(), waker.clone());
                h.eval_source("stella-host-boot.js", format!("{}\n__stellaNative.rune.booted();\n", crate::js_modules::kernel_boot(std::path::Path::new(root))));
            }
        }
    }

    pub type Booted = (mpsc::Receiver<protocol::Msg>, Box<dyn Write + Send>, Arc<Mutex<Option<Waker>>>);

    pub fn boot(root: &str) -> Booted {
        let entry = super::entry_override();
        let (tx, rx) = mpsc::channel();
        let bridge: Bridge = Arc::new(Mutex::new(Some(tx)));
        let waker: Arc<Mutex<Option<Waker>>> = Arc::new(Mutex::new(None));
        let (gone_bridge, gone_waker) = (bridge.clone(), waker.clone());
        let (first_bridge, first_waker) = (bridge.clone(), waker.clone());
        let entry_for_boot = entry.clone();
        let root_for_boot = root.to_string();
        stella_transpile::on_worker_start(stella_jsvm::vm_worker);
        let cache_dir = crate::js_modules::unit_cache_dir(std::path::Path::new(root));
        stella_native::glue::set_unit_cache(Some(cache_dir.clone()));
        let max_heap_mb = std::env::var("STELLA_JS_MAX_HEAP_MB").ok().and_then(|v| v.parse().ok()).unwrap_or(512);
        stella_native::glue::set_heap_limit_mb(max_heap_mb);
        stella_native::fs::watch::set_wake(|reason| {
            wake(reason);
        });
        stella_native::custody::set_wake(|reason| {
            wake(reason);
        });
        stella_native::core::set_exit_hook(|code| {
            crate::to_host::flush(std::time::Duration::from_millis(50));
            crate::end_process(code)
        });
        let config = Config {
            name: "host".into(),
            max_heap_mb,
            cache_dir: Some(cache_dir),
            optimize: false,
            unit_source: Some(Arc::new(|| {
                let mut sources = crate::js_modules::UnitSources::default();
                Box::new(move |key: &str| sources.get(key).map(String::into_bytes))
            })),
            modules: [rune_module(bridge.clone(), waker.clone()), run_module(), crate::js_modules::transpile_module(std::path::PathBuf::from(root))].into_iter().chain(native_modules()).map(Arc::new).collect(),
            on_event: Arc::new(move |h, e| match e {
                Event::Error { error, kind } => {
                    eprintln!("[js-host] {kind}: {error}");
                    if boot_state().evaluating.take().is_some() {
                        boot_failed(&format!("{kind} while its boot script ran: {error}"), &gone_bridge, &gone_waker);
                    }
                }
                Event::Dead { reason } => {
                    super::note_death();
                    eprintln!("[js-host] the VM died ({reason}); reloading the UI");
                }
                Event::GaveUp { reason } => {
                    eprintln!("[js-host] the VM host gave up ({reason}); ending the engine so the launcher restarts it");
                    host_ended(&gone_bridge, &gone_waker);
                }
                Event::Hibernated { generation } => {
                    LISTENER.lock().unwrap_or_else(|e| e.into_inner()).0 = None;
                    super::SIGNALS_AT_HIBERNATE.store(stella_native::core::signal_watches(), Ordering::Release);
                    crate::js_modules::drop_pipelines();
                    stella_transpile::on_each_worker(stella_jsvm::idle_vm_worker);
                    if let Some(app) = crate::services::APP.get() {
                        app.rest();
                    }
                    *super::HIBERNATED_AT.lock().unwrap_or_else(|e| e.into_inner()) = Some(std::time::Instant::now());
                    super::WAKING.store(false, Ordering::Release);
                    super::WOKE_FROM_DORMANT.store(false, Ordering::Release);
                    super::DORMANT.store(true, Ordering::Release);
                    super::PREPARING.store(false, Ordering::Release);
                    stella_native::fs::watch::unfence();
                    let due = WAKE_AT.lock().unwrap_or_else(|e| e.into_inner()).1;
                    eprintln!("[js-host] VM generation {generation} hibernated{}", due.and_then(|at| at.duration_since(std::time::SystemTime::now()).ok()).map(|d| format!(", wake due in {:.0} s", d.as_secs_f64())).unwrap_or_default());
                    if let Some(at) = due {
                        arm_wake_timer(at);
                    }
                    let fenced = super::FENCED_WAKE.lock().unwrap_or_else(|e| e.into_inner()).take();
                    if stella_native::custody::arm() {
                        wake("socket");
                    } else if let Some(reason) = fenced {
                        wake(&format!("{reason}, during disposal"));
                    }
                    let _ = std::thread::Builder::new().name("stella-hib-trim".into()).spawn(|| {
                        std::thread::sleep(std::time::Duration::from_secs(2));
                        if super::dormant() {
                            let kb = crate::trim::release_cold_pages_now() / 1024;
                            eprintln!("[js-host] hibernated: released {kb} KiB of cold code and read-only data");
                        }
                    });
                }
                Event::Fresh { generation } => {
                    let from_dormant = super::DORMANT.swap(false, Ordering::AcqRel);
                    if from_dormant {
                        cancel_wake_timer();
                        crate::views::stop_all();
                        LISTENER.lock().unwrap_or_else(|e| e.into_inner()).0 = None;
                    } else {
                        *LISTENER.lock().unwrap_or_else(|e| e.into_inner()) = (None, Vec::new());
                    }
                    if generation > 1 {
                        let base = super::begin_generation();
                        if let Some(tx) = gone_bridge.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                            let _ = tx.send(protocol::Msg::Reset(base));
                        }
                        if let Some(w) = gone_waker.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                            w();
                        }
                        eprintln!("[js-host] VM generation {generation} boots the host in place (ids from {base})");
                        start(h, &entry_for_boot, &root_for_boot, generation.into(), &gone_bridge, &gone_waker);
                    }
                }
            }),
            ..Config::default()
        };
        let jit = config.jit_enabled();
        let started = std::time::Instant::now();
        let host = Host::start(config).unwrap_or_else(|e| panic!("could not start the JS host VM: {e}"));
        eprintln!("[js-host] {} VM up in {:.1} ms (JIT {}), entry {}", stella_jsvm::Engine::default().name(), started.elapsed().as_secs_f64() * 1000.0, jit, entry.as_deref().unwrap_or("host/hermes-main.ts"));
        start(&host.handle(), &entry, root, 1, &first_bridge, &first_waker);
        let _ = HOST.set(host);
        super::ACTIVE.store(true, std::sync::atomic::Ordering::Release);
        (rx, Box::new(ToJs { pending: Vec::new() }), waker)
    }
}