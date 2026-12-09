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
                    on = l.ends_with(".hbc") || l.ends_with(".hbp");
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

fn example_extras() -> Module {
    Module::new("demo")
        .constant("answer", 42u32)
        .sync("stat", |cx, _| {
            let heap = cx.heap();
            Ok(Value::Object(vec![
                ("times".into(), Value::F64Array(vec![1.5, 2.5])),
                ("kinds".into(), Value::I32Array(vec![1, 2, 3])),
                ("blob".into(), Value::U8Array(vec![7, 8])),
                ("raw".into(), Value::Bytes(vec![1, 2, 3, 4])),
                ("rowid".into(), Value::BigInt(9_007_199_254_740_993)),
                ("heapCollections".into(), Value::Number(heap.collections.into())),
            ]))
        })
        .sync("rows", |_, a| {
            let n = a.u32(0)?;
            Ok(Value::Rows { columns: vec!["id".into(), "name".into(), "blob".into()], rows: (0..n).map(|i| vec![Value::Number(i.into()), Value::String(format!("r{i}")), Value::U8Array(vec![i as u8; 32])]).collect() })
        })
        .sync("echoTree", |_, a| a.value(0))
        .sync("body", |_, a| a.prop(0, "body"))
        .sync("collectHost", |cx, _| Ok(Value::Bool(cx.host().collect())))
        .sync("big", |_, a| Ok(Value::BigInt(a.bigint(0)? * 2)))
        .sync("fillIn", |_, a| {
            let buf = a.bytes_mut(0)?;
            buf.iter_mut().enumerate().for_each(|(i, b)| *b = i as u8 * 3);
            Ok(Value::Number(buf.len() as f64))
        })
        .promise("later", |_, a, resolver| {
            let ms = a.u32(0)?;
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(ms.into()));
                resolver.resolve(Value::String(format!("after {ms} ms")));
            });
            Ok(())
        })
        .promise("withJs", |_, _, resolver| {
            std::thread::spawn(move || {
                resolver.settle_with(|cx| Ok(Value::String(format!("settled on the JS thread of {}", cx.engine()))));
            });
            Ok(())
        })
        .promise("dropped", |_, _, resolver| {
            drop(resolver);
            Ok(())
        })
        .promise("refuse", |_, _, _| Err(JsError::new("refused at once").with("code", "EREFUSED")))
        .task("missing", |_, _| Ok(Box::new(|| Ok(Value::Bytes(std::fs::read("/nonexistent/x")?)))))
        .sync("failCode", |_, _| Err(JsError::new("EACCES: denied").with("code", "EACCES").with("syscall", "open").with("path", "/x")))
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
        jit_threshold: std::env::var("JSRUN_JIT_THRESHOLD").ok().and_then(|v| v.parse().ok()).unwrap_or(0),
        max_heap_mb: std::env::var("JSRUN_MAX_HEAP_MB").ok().and_then(|v| v.parse().ok()).unwrap_or(Config::default().max_heap_mb),
        unit_source: std::env::var_os("JSRUN_UNITS").map(|dir| {
            let dir = std::path::PathBuf::from(dir);
            Arc::new(move |key: &str| std::fs::read(dir.join(format!("{key}.js"))).ok()) as stella_jsvm::UnitSource
        }),
        idle_gc_after: std::env::var("JSRUN_IDLE_MS").ok().and_then(|v| v.parse().ok()).map(Duration::from_millis).or(Config::default().idle_gc_after),
        modules: vec![Arc::new(example_module()), Arc::new(example_extras()), Arc::new(finish)],
        ..Config::default()
    };
    let config = match std::env::var_os("JSRUN_RERUN") {
        Some(_) => {
            let (log, rerun) = (config.on_event.clone(), path.clone());
            Config {
                on_event: Arc::new(move |h, e| match e {
                    stella_jsvm::Event::Fresh { generation } if generation > 1 => {
                        h.eval_file(&rerun);
                    }
                    e => log(h, e),
                }),
                ..config
            }
        }
        None => config,
    };
    let started = std::time::Instant::now();
    let host = Host::start(config).expect("VM");
    let h = host.handle();
    eprintln!("[jsrun] VM up in {:.2} ms", started.elapsed().as_secs_f64() * 1000.0);
    h.eval_file(&path);
    let _ = done_rx.recv_timeout(Duration::from_secs(600));
    host.stop();
}