//! Runs a JS file on a Hermes VM with every stella-native namespace installed; `process.exit(code)` ends the run.

use std::sync::Arc;

use stella_jsvm::{Config, Host};

fn main() {
    let path = std::env::args().nth(1).expect("usage: hostrun <file.js>");
    let (tx, rx) = std::sync::mpsc::channel::<i32>();
    let tx = std::sync::Mutex::new(tx);
    stella_native::core::set_exit_hook(move |code| {
        let _ = tx.lock().map(|t| t.send(code));
    });
    let config = Config { name: "hostrun".into(), modules: stella_native::modules().into_iter().map(Arc::new).collect(), ..Config::default() };
    let host = Host::start(config).expect("the VM starts");
    host.handle().eval_file(path);
    let code = rx.recv().unwrap_or(0);
    std::process::exit(code);
}