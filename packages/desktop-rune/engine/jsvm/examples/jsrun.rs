use std::sync::Arc;
use std::time::Duration;

use stella_jsvm::{Args, Config, Cx, Host, JsError, Module, Value};

fn example_module() -> Module {
    Module::new("demo")
        .sync("add", |_: &mut Cx, a: &dyn Args| Ok(Value::Number(a.f64(0)? + a.f64(1)?)))
        .sync("sum", |_, a| Ok(Value::Number(a.bytes(0)?.iter().map(|&b| b as f64).sum())))
        .sync("fill", |_, a| Ok(Value::Bytes(vec![a.u32(1)? as u8; a.u32(0)? as usize])))
        .sync("echoJson", |_, a| Ok(Value::Json(a.json(0)?)))
        .task("readFile", |_, a| {
            let path = a.string(0)?;
            Ok(Box::new(move || Ok(Value::Bytes(std::fs::read(&path)?))))
        })
        .sync("ticker", |cx, a| {
            let cb = cx.callback(a.function(0)?);
            let n = a.u32(1)?;
            std::thread::spawn(move || {
                for i in 0..n {
                    std::thread::sleep(Duration::from_millis(5));
                    cb.call(vec![Value::Number(i.into())]);
                }
            });
            Ok(Value::Undefined)
        })
        .sync("smaps", |_, _| {
            let m = std::fs::read_to_string("/proc/self/smaps_rollup").unwrap_or_default();
            let get = |k: &str| m.lines().find(|l| l.starts_with(&format!("{k}:"))).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0) / 1024.0;
            Ok(Value::Json(format!("{{\"rss\":{:.1},\"pss\":{:.1},\"anon\":{:.1}}}", get("Rss"), get("Pss"), get("Pss_Anon"))))
        })
        .sync("slurp", |_, a| Ok(Value::String(std::fs::read_to_string(a.string(0)?)?)))
        .sync("hbcResident", |_, _| {
            let m = std::fs::read_to_string("/proc/self/smaps").unwrap_or_default();
            let (mut size, mut rss, mut maps, mut on) = (0.0, 0.0, 0, false);
            for l in m.lines() {
                let head = l.split_whitespace().next().is_some_and(|r| r.contains('-') && r.chars().all(|c| c.is_ascii_hexdigit() || c == '-'));
                if head {
                    on = l.ends_with(".hbc");
                    maps += on as u32;
                } else if on && let Some(v) = l.strip_prefix("Size:") {
                    size += v.trim().trim_end_matches(" kB").trim().parse::<f64>().unwrap_or(0.0);
                } else if on && let Some(v) = l.strip_prefix("Rss:") {
                    rss += v.trim().trim_end_matches(" kB").trim().parse::<f64>().unwrap_or(0.0);
                }
            }
            Ok(Value::Json(format!("{{\"maps\":{maps},\"sizeMB\":{:.2},\"rssMB\":{:.2}}}", size / 1024.0, rss / 1024.0)))
        })
        .sync("fail", |_, a| Err(JsError::type_error(a.string(0)?)))
}

fn main() {
    let path = std::env::args().nth(1).expect("usage: jsrun <file.js|file.hbc>");
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let done = std::sync::Mutex::new(Some(done_tx));
    let finish = Module::new("run").sync("exit", move |_, _| {
        done.lock().unwrap().take();
        Ok(Value::Undefined)
    });
    let config = Config {
        name: "jsrun".into(),
        cache_dir: std::env::var_os("JSRUN_CACHE").map(Into::into),
        optimize: std::env::var_os("JSRUN_O0").is_none(),
        modules: vec![Arc::new(example_module()), Arc::new(finish)],
        ..Config::default()
    };
    let started = std::time::Instant::now();
    let host = Host::start(config).expect("VM");
    let h = host.handle();
    eprintln!("[jsrun] VM up in {:.2} ms", started.elapsed().as_secs_f64() * 1000.0);
    h.eval_file(&path);
    let _ = done_rx.recv_timeout(Duration::from_secs(600));
    host.stop();
}