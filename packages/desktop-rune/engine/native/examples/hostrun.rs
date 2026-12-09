//! Runs a JS file on a Hermes VM with every stella-native namespace installed; `process.exit(code)` ends the run,
//! and an uncaught exception or unhandled rejection ends it with code 1, as in Node. With `HOSTRUN_RELOAD_AFTER_MS`, the VM
//! reloads once after that delay and the fresh generation evaluates the same file again (`core.generation()` tells them apart).

use std::sync::Arc;

use stella_jsvm::{Config, Event, Host};

fn main() {
    let path = std::env::args().nth(1).expect("usage: hostrun <file.js>");
    let (tx, rx) = std::sync::mpsc::channel::<i32>();
    let tx = Arc::new(std::sync::Mutex::new(tx));
    let exit = tx.clone();
    stella_native::core::set_exit_hook(move |code| {
        let _ = exit.lock().map(|t| t.send(code));
    });
    let defaults = Config::default();
    let print = defaults.on_event.clone();
    let reload_path = path.clone();
    let on_event: stella_jsvm::EventHook = Arc::new(move |h, e| {
        if matches!(e, Event::Fresh { generation } if generation > 1) {
            h.eval_file(reload_path.clone());
        }
        let fatal = matches!(e, Event::Error { .. } | Event::GaveUp { .. });
        print(h, e);
        if fatal {
            let _ = tx.lock().map(|t| t.send(1));
        }
    });
    let config = Config { name: "hostrun".into(), modules: stella_native::modules().into_iter().map(Arc::new).collect(), on_event, ..defaults };
    let host = Host::start(config).expect("the VM starts");
    host.handle().eval_file(path);
    if let Some(ms) = std::env::var("HOSTRUN_RELOAD_AFTER_MS").ok().and_then(|v| v.parse::<u64>().ok()) {
        let handle = host.handle().clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(ms));
            handle.reload();
        });
    }
    let code = rx.recv().unwrap_or(0);
    std::process::exit(code);
}