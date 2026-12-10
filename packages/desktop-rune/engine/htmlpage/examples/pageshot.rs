//! pageshot <in.html> <out.png> [--size WxH] [--scale S] [--dark] [--settle MS] [--click X,Y | --wheel DY | --wheel-at X,Y,DY[,DX] | --key K | --wait MS]...
//! Opens a page through the real PageHost (scripts on Hermes with `--features js`), waits for its first frame or its
//! fallback, writes the settled frame to out.png and, after each action, out-1.png, out-2.png, …; prints one JSON line.
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use stella_htmlpage::{Button, Embed, Input, Open, PageHost, PageState};

fn pss_mb() -> f64 {
    let s = std::fs::read_to_string("/proc/self/smaps_rollup").unwrap_or_default();
    s.lines().find(|l| l.starts_with("Pss:")).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0) / 1024.0
}

fn write_png(path: &str, w: u32, h: u32, rgba: &[u8]) {
    let file = std::fs::File::create(path).expect("create png");
    let mut enc = png::Encoder::new(std::io::BufWriter::new(file), w, h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.write_header().unwrap().write_image_data(rgba).unwrap();
}

fn esc(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_default()
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let (inp, out) = (a[1].clone(), a[2].clone());
    let (mut w, mut h, mut scale, mut dark, mut settle) = (1200u32, 900u32, 1.0f32, false, 250u64);
    let mut actions: Vec<(String, String)> = Vec::new();
    let mut i = 3;
    while i < a.len() {
        let flag = a[i].as_str();
        let val = a.get(i + 1).cloned().unwrap_or_default();
        match flag {
            "--size" => {
                let (x, y) = val.split_once('x').expect("WxH");
                w = x.parse().unwrap();
                h = y.parse().unwrap();
            }
            "--scale" => scale = val.parse().unwrap(),
            "--settle" => settle = val.parse().unwrap(),
            "--dark" => {
                dark = true;
                i += 1;
                continue;
            }
            _ => actions.push((flag.to_owned(), val)),
        }
        i += 2;
    }
    let html = std::fs::read_to_string(&inp).expect("read");
    let base = url::Url::from_file_path(std::fs::canonicalize(&inp).unwrap()).unwrap().to_string();
    let frame: Arc<Mutex<Option<(u32, u32, Vec<u8>)>>> = Arc::new(Mutex::new(None));
    let (tx, rx) = channel::<PageState>();
    let f2 = frame.clone();
    let tx2 = Mutex::new(tx);
    let embed = Embed {
        frame: Arc::new(move |fw, fh, px| *f2.lock().unwrap() = Some((fw, fh, px))),
        state: Arc::new(move |s| {
            let _ = tx2.lock().unwrap().send(s);
        }),
        custom: None,
        remote: true,
        clipboard: None,
        frames: None,
    };
    let pss_before = pss_mb();
    let t0 = Instant::now();
    let host = match PageHost::open(Open { html, base_url: Some(base), width: (w as f32 * scale) as u32, height: (h as f32 * scale) as u32, scale, dark }, embed) {
        Ok(p) => p,
        Err(reasons) => {
            println!("{{\"native\":false,\"stage\":\"scan\",\"reason\":{},\"openMs\":{:.2}}}", esc(&reasons.join("; ")), t0.elapsed().as_secs_f64() * 1000.0);
            return;
        }
    };
    let mut first_ms = None;
    let mut fallback = None;
    let mut frames = 0u32;
    // Waits for frames to stop coming for `quiet` (at most `cap`); returns early on a fallback.
    let pump = |quiet: Duration, cap: Duration, first_ms: &mut Option<f64>, fallback: &mut Option<String>, frames: &mut u32| {
        let start = Instant::now();
        let mut last = Instant::now();
        loop {
            let left = cap.saturating_sub(start.elapsed());
            if left.is_zero() {
                return;
            }
            let wait = if first_ms.is_none() { left } else { quiet.saturating_sub(last.elapsed()).min(left) };
            if first_ms.is_some() && wait.is_zero() {
                return;
            }
            match rx.recv_timeout(wait) {
                Ok(PageState::Painted { first, ms }) => {
                    *frames += 1;
                    if first {
                        *first_ms = Some(ms);
                    }
                    last = Instant::now();
                }
                Ok(PageState::Fallback(r)) => {
                    *fallback = Some(r);
                    return;
                }
                Ok(PageState::Navigate(u)) => eprintln!("navigate: {u}"),
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => {
                    if first_ms.is_some() {
                        return;
                    }
                }
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
    };
    pump(Duration::from_millis(settle), Duration::from_secs(10), &mut first_ms, &mut fallback, &mut frames);
    let pss = pss_mb();
    let shot = |path: &str| {
        if let Some((fw, fh, px)) = frame.lock().unwrap().as_ref() {
            write_png(path, *fw, *fh, px);
        }
    };
    if fallback.is_none() && first_ms.is_some() {
        shot(&out);
        for (n, (act, val)) in actions.iter().enumerate() {
            match act.as_str() {
                "--click" => {
                    let (x, y) = val.split_once(',').expect("X,Y");
                    let (x, y) = (x.parse::<f32>().unwrap(), y.parse::<f32>().unwrap());
                    host.input(Input::Move { x, y, buttons: 0, mods: 0 });
                    host.input(Input::Down { x, y, button: Button::Left, buttons: 1, mods: 0 });
                    host.input(Input::Up { x, y, button: Button::Left, buttons: 0, mods: 0 });
                }
                "--wheel" => {
                    let dy = val.parse::<f64>().unwrap();
                    host.input(Input::Wheel { x: w as f32 / 2.0, y: h as f32 / 2.0, dx: 0.0, dy, mods: 0, kind: Default::default(), phase: Default::default() });
                }
                "--wheel-at" => {
                    // X,Y,DY[,DX]: a wheel over a point (CSS px), e.g. inside a scrolling box.
                    let v: Vec<f64> = val.split(',').map(|s| s.parse().unwrap()).collect();
                    host.input(Input::Move { x: v[0] as f32, y: v[1] as f32, buttons: 0, mods: 0 });
                    host.input(Input::Wheel { x: v[0] as f32, y: v[1] as f32, dx: v.get(3).copied().unwrap_or(0.0), dy: v[2], mods: 0, kind: Default::default(), phase: Default::default() });
                }
                "--key" => {
                    host.input(Input::Key { down: true, key: val.clone(), text: (val.chars().count() == 1).then(|| val.clone()), mods: 0, repeat: false });
                    host.input(Input::Key { down: false, key: val.clone(), text: None, mods: 0, repeat: false });
                }
                "--wait" => std::thread::sleep(Duration::from_millis(val.parse().unwrap())),
                _ => panic!("unknown action {act}"),
            }
            pump(Duration::from_millis(settle), Duration::from_secs(3), &mut first_ms, &mut fallback, &mut frames);
            if fallback.is_some() {
                break;
            }
            let stem = out.trim_end_matches(".png");
            shot(&format!("{stem}-{}.png", n + 1));
        }
    }
    match (&fallback, first_ms) {
        (Some(r), _) => println!("{{\"native\":false,\"stage\":\"load\",\"reason\":{},\"afterMs\":{:.1}}}", esc(r), t0.elapsed().as_secs_f64() * 1000.0),
        (None, Some(ms)) => println!("{{\"native\":true,\"firstPaintMs\":{ms:.1},\"frames\":{frames},\"pssMB\":{pss:.1},\"pssBeforeMB\":{pss_before:.1}}}"),
        (None, None) => println!("{{\"native\":false,\"stage\":\"load\",\"reason\":\"no frame in 10 s\"}}"),
    }
    host.close();
    std::thread::sleep(Duration::from_millis(30));
}