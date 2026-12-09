use std::sync::Arc;
use std::time::Duration;

use stella_jsvm::{Config, Host, Module, Value};

fn main() {
    let path = std::env::args().nth(1).expect("usage: datarun <file.js>");
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let done = std::sync::Mutex::new(Some(done_tx));
    let finish = Module::new("run").sync("exit", move |_, _| {
        done.lock().unwrap_or_else(|e| e.into_inner()).take();
        Ok(Value::Undefined)
    });
    let mut modules: Vec<Arc<Module>> = stella_native::glue::modules()
        .into_iter()
        .map(Arc::new)
        .collect();
    modules.push(Arc::new(finish));
    let host = Host::start(Config {
        name: "datarun".into(),
        modules,
        ..Config::default()
    })
    .expect("VM");
    host.handle().eval_file(&path);
    let _ = done_rx.recv_timeout(Duration::from_secs(600));
    host.stop();
}
