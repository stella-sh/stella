//! htmlshot <in.html> <out.png> [css-width] [css-height] [scale]: renders a page headless and prints timings.
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use stella_htmlpage::{Page, PageConfig, Shell, net::Net};

fn rss_mb() -> f64 {
    let s = std::fs::read_to_string("/proc/self/smaps_rollup").unwrap_or_default();
    let get = |k: &str| s.lines().find(|l| l.starts_with(k)).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0) / 1024.0;
    get("Pss:")
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let (inp, out) = (&a[1], &a[2]);
    let w: u32 = a.get(3).and_then(|v| v.parse().ok()).unwrap_or(1200);
    let h: u32 = a.get(4).and_then(|v| v.parse().ok()).unwrap_or(900);
    let scale: f32 = a.get(5).and_then(|v| v.parse().ok()).unwrap_or(1.0);
    let base_rss = rss_mb();
    let t0 = Instant::now();
    let html = std::fs::read_to_string(inp).expect("read");
    let verdict = stella_htmlpage::scan(&html, cfg!(feature = "js"));
    let t_scan = t0.elapsed();
    let path = std::fs::canonicalize(inp).unwrap();
    let base = url::Url::from_file_path(&path).unwrap().to_string();
    let net = Arc::new(Net::new(Arc::new(|| {}), None, true, Arc::new(stella_htmlpage::policy::Policy::for_page(Some(&base)))));
    let pending = net.pending.clone();
    let shell = Arc::new(Shell { redraw: Arc::new(|| {}), cursor: Mutex::new(None), clipboard: None });
    let mut page = Page::new(PageConfig { html, base_url: Some(base), width: (w as f32 * scale) as u32, height: (h as f32 * scale) as u32, scale, dark: false, net, shell });
    let t_parse = t0.elapsed();
    page.resolve();
    let t_resolve = t0.elapsed();
    let deadline = Instant::now() + Duration::from_secs(8);
    while (pending.load(Ordering::Acquire) > 0 || page.blocked()) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
        page.resolve();
    }
    page.resolve();
    let t_loaded = t0.elapsed();
    page.render();
    let t_paint = t0.elapsed();
    let t1 = Instant::now();
    page.render();
    let repaint = t1.elapsed();
    let (pw, ph) = page.size();
    let file = std::fs::File::create(out).unwrap();
    let mut enc = png::Encoder::new(std::io::BufWriter::new(file), pw, ph);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.write_header().unwrap().write_image_data(&page.frame).unwrap();
    let ms = |d: Duration| d.as_secs_f64() * 1000.0;
    println!(
        "{{\"native\":{},\"reasons\":{:?},\"scripts\":{},\"scanMs\":{:.2},\"parseMs\":{:.1},\"resolveMs\":{:.1},\"loadedMs\":{:.1},\"firstPaintMs\":{:.1},\"repaintMs\":{:.1},\"pssBaseMB\":{:.1},\"pssMB\":{:.1}}}",
        verdict.native(), verdict.reasons, verdict.scripts, ms(t_scan), ms(t_parse), ms(t_resolve), ms(t_loaded), ms(t_paint), ms(repaint), base_rss, rss_mb()
    );
}