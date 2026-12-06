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
static DIED_AT: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

/// When the VM the current host replaced died, taken once: the fresh host's UI took over its windows now.
pub fn took_over() -> Option<std::time::Duration> {
    DIED_AT.lock().unwrap_or_else(|e| e.into_inner()).take().map(|at| at.elapsed())
}

#[cfg(feature = "js-vm")]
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

#[cfg(feature = "js-vm")]
fn begin_generation() -> u32 {
    note_death();
    let base = (crate::protocol::highest_host_id().saturating_add(1) | 0xFFFF).saturating_add(1);
    ID_BASE.store(base, Ordering::Release);
    base
}

pub fn entry_override() -> Option<String> {
    std::env::var("STELLA_JS_HOST_ENTRY").ok().filter(|e| !e.is_empty())
}

#[cfg(feature = "js-vm")]
pub use imp::boot;

#[cfg(feature = "js-vm")]
mod imp {
    use std::io::Write;
    use std::sync::{Arc, Mutex, OnceLock, mpsc};

    use rune::Waker;
    use stella_jsvm::{Callback, Config, Event, Host, Module, Value};

    use crate::protocol;

    static HOST: OnceLock<Host> = OnceLock::new();
    static LISTENER: Mutex<(Option<Callback>, Vec<u8>)> = Mutex::new((None, Vec::new()));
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
            let mut l = LISTENER.lock().unwrap_or_else(|e| e.into_inner());
            match l.0.as_ref() {
                Some(cb) => {
                    if !cb.call(vec![Value::U8Array(chunk)]) {
                        return Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "the JS host is gone"));
                    }
                }
                None => l.1.extend_from_slice(&chunk),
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
                    protocol::deliver(body, tx, &waker, &|ops: &mut Vec<protocol::Op>| crate::views::take_fast(ops));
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
                Ok(Value::Undefined)
            })
            .sync("env", |_, a| Ok(std::env::var(a.string(0)?).ok().into()))
            .sync("idBase", |_, _| Ok(Value::Number(super::id_base().into())))
            .sync("booted", |_, _| {
                boot_state().evaluating = None;
                Ok(Value::Undefined)
            })
            .sync("ready", |_, _| {
                let mut boot = boot_state();
                boot.evaluating = None;
                boot.unready = None;
                Ok(Value::Undefined)
            })
            .sync("keep", |_, a| {
                let key = a.string(0)?;
                let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
                let kept = kept.get_or_insert_with(Default::default);
                match a.string(1) {
                    Ok(value) => kept.insert(key, value),
                    Err(_) => kept.remove(&key),
                };
                Ok(Value::Undefined)
            })
            .sync("kept", |_, a| {
                let key = a.string(0)?;
                Ok(KEPT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|k| k.get(&key).cloned()).into())
            })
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
        let cache_dir = crate::js_modules::unit_cache_dir(std::path::Path::new(root));
        stella_native::glue::set_unit_cache(Some(cache_dir.clone()));
        let max_heap_mb = std::env::var("STELLA_JS_MAX_HEAP_MB").ok().and_then(|v| v.parse().ok()).unwrap_or(512);
        stella_native::glue::set_heap_limit_mb(max_heap_mb);
        stella_native::core::set_exit_hook(|code| {
            crate::to_host::flush(std::time::Duration::from_millis(50));
            crate::end_process(code)
        });
        let config = Config {
            name: "host".into(),
            max_heap_mb,
            cache_dir: Some(cache_dir),
            optimize: false,
            unit_source: Some(Arc::new(|key: &str| crate::js_modules::unit_source(key).map(String::into_bytes))),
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
                Event::Fresh { generation } => {
                    *LISTENER.lock().unwrap_or_else(|e| e.into_inner()) = (None, Vec::new());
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