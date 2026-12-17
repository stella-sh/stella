//! bridgeshot <in.html> <out-prefix> [--size WxH] [--scale S] [--post JSON]...
//! Proves `window.__stellaBridge` through the real PageHost (run with `--features js`): every `--post` is sent with
//! `PageHost::post` right after open (before the page's scripts set `receive`, so they wait in the page), then the
//! page paints; `<out-prefix>-1.png` is that settled frame. One more message goes after the first paint
//! (`{"after":"paint"}`) and `<out-prefix>-2.png` shows what `receive` did with it. Every `PageState::Message` the
//! page sent is printed as `message: <json>`, and a fallback as `fallback: <reason>`.
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use stella_htmlpage::{Embed, Open, PageHost, PageState};

fn write_png(path: &str, w: u32, h: u32, rgba: &[u8]) {
    let file = std::fs::File::create(path).expect("create png");
    let mut enc = png::Encoder::new(std::io::BufWriter::new(file), w, h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.write_header().unwrap().write_image_data(rgba).unwrap();
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let (inp, out) = (a[1].clone(), a[2].clone());
    let (mut w, mut h, mut scale) = (480u32, 640u32, 2.0f32);
    let mut posts = Vec::new();
    let mut i = 3;
    while i + 1 < a.len() {
        let val = a[i + 1].clone();
        match a[i].as_str() {
            "--size" => {
                let (x, y) = val.split_once('x').expect("WxH");
                (w, h) = (x.parse().unwrap(), y.parse().unwrap());
            }
            "--scale" => scale = val.parse().unwrap(),
            "--post" => posts.push(val),
            f => panic!("unknown flag {f}"),
        }
        i += 2;
    }
    let html = std::fs::read_to_string(&inp).expect("read");
    let base = url::Url::from_file_path(std::fs::canonicalize(&inp).unwrap()).unwrap().to_string();
    let frame: Arc<Mutex<Option<(u32, u32, Vec<u8>)>>> = Arc::new(Mutex::new(None));
    let (tx, rx) = channel::<PageState>();
    let tx = Mutex::new(tx);
    let f2 = frame.clone();
    let embed = Embed {
        frame: Arc::new(move |fw, fh, px| *f2.lock().unwrap() = Some((fw, fh, px))),
        state: Arc::new(move |s| {
            let _ = tx.lock().unwrap().send(s);
        }),
        custom: None,
        remote: false,
        clipboard: None,
        frames: None,
    };
    let t0 = Instant::now();
    let host = match PageHost::open(Open { html, base_url: Some(base), width: (w as f32 * scale) as u32, height: (h as f32 * scale) as u32, scale, dark: false, transparent: false }, embed) {
        Ok(p) => p,
        Err(r) => {
            println!("fallback: {}", r.join("; "));
            return;
        }
    };
    for p in &posts {
        host.post(p.clone());
    }
    // Waits for the first frame, then until frames stop for 150 ms (at most `cap`); false on a fallback.
    let mut first = false;
    let mut settle = |cap: Duration| -> bool {
        let start = Instant::now();
        let mut last = Instant::now();
        loop {
            let left = cap.saturating_sub(start.elapsed());
            let wait = if first { Duration::from_millis(150).saturating_sub(last.elapsed()).min(left) } else { left };
            if wait.is_zero() {
                return true;
            }
            match rx.recv_timeout(wait) {
                Ok(PageState::Painted { first: f, ms, .. }) => {
                    if f {
                        println!("first paint: {ms:.1} ms");
                        first = true;
                    }
                    last = Instant::now();
                }
                Ok(PageState::Message(json)) => println!("message: {json}"),
                Ok(PageState::Fallback(r)) => {
                    println!("fallback: {r}");
                    return false;
                }
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) if first => return true,
                Err(RecvTimeoutError::Timeout) => return false,
                Err(RecvTimeoutError::Disconnected) => return false,
            }
        }
    };
    let shot = |path: String| {
        if let Some((fw, fh, px)) = frame.lock().unwrap().as_ref() {
            write_png(&path, *fw, *fh, px);
            println!("wrote {path}");
        }
    };
    if !settle(Duration::from_secs(10)) {
        return;
    }
    shot(format!("{out}-1.png"));
    host.post(r#"{"after":"paint"}"#.into());
    if settle(Duration::from_secs(3)) {
        shot(format!("{out}-2.png"));
    }
    // receive throws for this one: after the first frame that is logged, and the page stays native.
    host.post(r#"{"throw":true}"#.into());
    if settle(Duration::from_secs(1)) {
        println!("still native after a throwing receive ({:.0} ms in)", t0.elapsed().as_secs_f64() * 1000.0);
    }
    host.close();
    std::thread::sleep(Duration::from_millis(30));
}