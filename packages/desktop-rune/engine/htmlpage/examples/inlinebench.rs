//! inlinebench [N] [--scale S] [--w W] [--h H]
//! A chat's worth of inline HTML+canvas pages through the real PageHost: opens N, lets them settle awake, then puts all
//! but 3 to sleep (Paused, then Released), wakes them again, and closes the untouched ones; prints Pss (MB) and CPU (ms of
//! process time per second) at each step as JSON lines. Each page's raster is kept the way the engine keeps it (the
//! embedder holds the last frame; an empty frame drops it).
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use stella_htmlpage::{Embed, Open, PageHost, PageState, Sleep};

fn pss_mb() -> f64 {
    let s = std::fs::read_to_string("/proc/self/smaps_rollup").unwrap_or_default();
    let get = |k: &str| s.lines().find(|l| l.starts_with(k)).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
    (get("Pss:") + get("SwapPss:")) / 1024.0
}

fn cpu_ms() -> f64 {
    let s = std::fs::read_to_string("/proc/self/stat").unwrap_or_default();
    let rest = &s[s.rfind(')').map(|i| i + 2).unwrap_or(0)..];
    let f: Vec<&str> = rest.split_whitespace().collect();
    let t = f.get(11).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0) + f.get(12).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
    t * 10.0
}

fn threads() -> usize {
    std::fs::read_dir("/proc/self/task").map(|d| d.count()).unwrap_or(0)
}

const PAGE: &str = r#"<!doctype html><html><head><style>
body{margin:0;font:14px system-ui,sans-serif;color:#1d2433;background:#f6f7fb}
.card{margin:12px;padding:14px 16px;border-radius:14px;background:linear-gradient(135deg,#ffffff,#eef2ff);box-shadow:0 1px 3px rgba(0,0,0,.12)}
h3{margin:0 0 6px;font-size:16px}
.row{display:flex;gap:10px;align-items:center}
.pill{padding:3px 9px;border-radius:999px;background:#4f6bed;color:#fff;font-size:12px;animation:pulse 1.2s ease-in-out infinite alternate}
@keyframes pulse{from{opacity:.55}to{opacity:1}}
canvas{width:100%;height:150px;display:block;margin-top:8px}
</style></head><body><div class="card"><div class="row"><h3>Revenue · week __N__</h3><span class="pill">live</span></div>
<div>Orders <b id="o">0</b> · Conversion <b>3.1%</b></div><canvas id="c" width="600" height="150"></canvas></div>
<script>
var c=document.getElementById('c'),x=c.getContext('2d'),o=document.getElementById('o'),t=0;
function draw(){t+=1;x.clearRect(0,0,600,150);x.fillStyle='#e3e8ff';x.fillRect(0,0,600,150);
x.strokeStyle='#4f6bed';x.lineWidth=3;x.beginPath();for(var i=0;i<=60;i++){var y=75+45*Math.sin(i/6+t/20)+(i%7)*2;if(i==0)x.moveTo(i*10,y);else x.lineTo(i*10,y);}x.stroke();
x.fillStyle='#1d2433';x.font='13px sans-serif';x.fillText('t='+t,10,18);o.textContent=String(1200+t);requestAnimationFrame(draw);}
requestAnimationFrame(draw);
</script></body></html>"#;

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let n: usize = a.get(1).and_then(|v| v.parse().ok()).unwrap_or(50);
    let flag = |name: &str, d: f32| a.iter().position(|x| x == name).and_then(|i| a.get(i + 1)).and_then(|v| v.parse().ok()).unwrap_or(d);
    let scale = flag("--scale", 2.0);
    let (w, h) = (flag("--w", 640.0), flag("--h", 230.0));
    let (pw, ph) = ((w * scale) as u32, (h * scale) as u32);
    let base_pss = pss_mb();
    let painted = Arc::new(AtomicUsize::new(0));
    let frames = Arc::new(AtomicUsize::new(0));
    let mut kept: Vec<Arc<Mutex<Vec<u8>>>> = Vec::new();
    let mut hosts: Vec<Option<PageHost>> = Vec::new();
    let t0 = Instant::now();
    let content = Arc::new(Mutex::new(Vec::<f32>::new()));
    for i in 0..n {
        let keep = Arc::new(Mutex::new(Vec::new()));
        let k2 = keep.clone();
        let f2 = frames.clone();
        let p2 = painted.clone();
        let c2 = content.clone();
        let embed = Embed {
            frame: Arc::new(move |_w, _h, px| {
                f2.fetch_add(1, Ordering::Relaxed);
                *k2.lock().unwrap() = px;
            }),
            state: Arc::new(move |s| match s {
                PageState::Painted { first: true, .. } => {
                    p2.fetch_add(1, Ordering::Relaxed);
                }
                PageState::Content { h } => c2.lock().unwrap().push(h),
                PageState::Fallback(r) => eprintln!("fallback: {r}"),
                _ => {}
            }),
            custom: None,
            remote: false,
            clipboard: None,
            frames: None,
        };
        let mut html = PAGE.replace("__N__", &i.to_string());
        if a.iter().any(|x| x == "--noscript") {
            html = html[..html.find("<script>").unwrap()].to_owned() + "</body></html>";
        }
        let host = PageHost::open(Open { html, base_url: None, width: pw, height: ph, scale, dark: false, transparent: false }, embed).expect("native");
        kept.push(keep);
        hosts.push(Some(host));
    }
    while painted.load(Ordering::Relaxed) < n && t0.elapsed() < Duration::from_secs(60) {
        std::thread::sleep(Duration::from_millis(10));
    }
    let open_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let kept_mb = |kept: &Vec<Arc<Mutex<Vec<u8>>>>| kept.iter().map(|k| k.lock().unwrap().capacity()).sum::<usize>() as f64 / 1048576.0;
    let measure = |label: &str, kept: &Vec<Arc<Mutex<Vec<u8>>>>| {
        std::thread::sleep(Duration::from_millis(1500));
        let (c0, f0) = (cpu_ms(), frames.load(Ordering::Relaxed));
        std::thread::sleep(Duration::from_secs(3));
        let (c1, f1) = (cpu_ms(), frames.load(Ordering::Relaxed));
        println!(
            "{{\"step\":\"{label}\",\"pssMb\":{:.1},\"pagesMbOverBase\":{:.1},\"rasterKeptMb\":{:.1},\"cpuMsPerS\":{:.0},\"framesPerS\":{:.0},\"threads\":{}}}",
            pss_mb(),
            pss_mb() - base_pss,
            kept_mb(kept),
            (c1 - c0) / 3.0,
            (f1 - f0) as f64 / 3.0,
            threads()
        );
    };
    let ch = content.lock().unwrap().first().copied().unwrap_or(0.0);
    println!("{{\"pages\":{n},\"size\":\"{w}x{h}@{scale}\",\"basePssMb\":{base_pss:.1},\"allPaintedMs\":{open_ms:.0},\"contentH\":{ch}}}");
    measure("all awake", &kept);
    for (i, hst) in hosts.iter().enumerate() {
        if i >= 3 {
            hst.as_ref().unwrap().sleep(Sleep::Paused);
        }
    }
    measure("3 awake, rest paused", &kept);
    for (i, hst) in hosts.iter().enumerate() {
        if i >= 3 {
            hst.as_ref().unwrap().sleep(Sleep::Released);
        }
    }
    measure("3 awake, rest released", &kept);
    // Wake 3 more, as a scroll would.
    let f_before = frames.load(Ordering::Relaxed);
    let tw = Instant::now();
    for hst in hosts.iter().skip(3).take(3) {
        hst.as_ref().unwrap().sleep(Sleep::Paused);
    }
    while kept.iter().skip(3).take(3).any(|k| k.lock().unwrap().is_empty()) && tw.elapsed() < Duration::from_secs(5) {
        std::thread::sleep(Duration::from_millis(1));
    }
    println!("{{\"step\":\"released -> paused (3 pages repaint once)\",\"ms\":{:.1},\"frames\":{}}}", tw.elapsed().as_secs_f64() * 1000.0, frames.load(Ordering::Relaxed) - f_before);
    // Close the far untouched ones, as the engine does at sleep 2.
    for (i, hst) in hosts.iter_mut().enumerate() {
        if i >= 6 {
            *hst = None;
            kept[i].lock().unwrap().clear();
            kept[i].lock().unwrap().shrink_to_fit();
        }
    }
    measure("3 awake, 3 paused, rest closed", &kept);
    for hst in hosts.iter().flatten() {
        hst.sleep(Sleep::Awake);
    }
    measure("6 awake, rest closed", &kept);
}