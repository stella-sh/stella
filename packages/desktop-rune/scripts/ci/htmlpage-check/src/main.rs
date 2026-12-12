//! scrollcheck [--out DIR]   (cargo run --release -- [--out DIR], in packages/desktop-rune/scripts/ci/htmlpage-check)
//! Headless check of native HTML wheel scrolling and position: sticky, through the real PageHost (what the engine's
//! <htmlpage> drives): a wheel with a positive DOM deltaY must move the content up (scroll down) and a negative one
//! back, both for the page and for an overflow scroller under the pointer, and sticky headers must stay where they
//! stick. Reads the frame's pixels; prints one JSON line per case and exits 1 if any fails.
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use stella_htmlpage::{Embed, Input, Open, PageHost, PageState, WheelKind, WheelPhase};

const W: u32 = 400;
const H: u32 = 600;
type Frame = Arc<Mutex<Option<(u32, u32, Vec<u8>)>>>;

struct Page {
    host: PageHost,
    frame: Frame,
    rx: std::sync::mpsc::Receiver<PageState>,
}

impl Page {
    fn open(html: String) -> Result<Page, String> {
        let frame: Frame = Arc::new(Mutex::new(None));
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
        let host = PageHost::open(Open { html, base_url: None, width: W, height: H, scale: 1.0, dark: false }, embed).map_err(|r| r.join("; "))?;
        let page = Page { host, frame, rx };
        if !page.settle(Duration::from_secs(10))? {
            return Err("no first frame in 10 s".into());
        }
        Ok(page)
    }

    /// Waits until frames stop coming for 300 ms (at most `cap`); false if none came at all.
    fn settle(&self, cap: Duration) -> Result<bool, String> {
        let start = Instant::now();
        let mut last: Option<Instant> = None;
        loop {
            let left = cap.saturating_sub(start.elapsed());
            if left.is_zero() {
                return Ok(last.is_some() || self.frame.lock().unwrap().is_some());
            }
            let wait = match last {
                Some(at) => Duration::from_millis(300).saturating_sub(at.elapsed()).min(left),
                None => left,
            };
            if last.is_some() && wait.is_zero() {
                return Ok(true);
            }
            match self.rx.recv_timeout(wait) {
                Ok(PageState::Painted { .. }) => last = Some(Instant::now()),
                Ok(PageState::Fallback(reason)) => return Err(format!("fell back to the WebView: {reason}")),
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => {
                    if last.is_some() || self.frame.lock().unwrap().is_some() {
                        return Ok(true);
                    }
                }
                Err(RecvTimeoutError::Disconnected) => return Err("page thread ended".into()),
            }
        }
    }

    fn pixel(&self, x: u32, y: u32) -> [u8; 3] {
        let guard = self.frame.lock().unwrap();
        let (fw, _, px) = guard.as_ref().expect("frame");
        let at = ((y * fw + x) * 4) as usize;
        [px[at], px[at + 1], px[at + 2]]
    }

    fn wheel(&self, x: f32, y: f32, dy: f64, kind: WheelKind) {
        self.host.input(Input::Move { x, y, buttons: 0, mods: 0 });
        match kind {
            WheelKind::Finger => {
                // A trackpad gesture: began, a few moves, ended.
                let steps = 6;
                for i in 0..steps {
                    let phase = if i == 0 { WheelPhase::Began } else { WheelPhase::Moved };
                    self.host.input(Input::Wheel { x, y, dx: 0.0, dy: dy / steps as f64, mods: 0, kind, phase });
                }
                self.host.input(Input::Wheel { x, y, dx: 0.0, dy: 0.0, mods: 0, kind, phase: WheelPhase::Ended });
            }
            _ => self.host.input(Input::Wheel { x, y, dx: 0.0, dy, mods: 0, kind, phase: WheelPhase::Moved }),
        }
    }

    fn shot(&self, out: &Option<String>, name: &str) {
        let Some(dir) = out else { return };
        let guard = self.frame.lock().unwrap();
        let Some((fw, fh, px)) = guard.as_ref() else { return };
        let file = std::fs::File::create(format!("{dir}/{name}.png")).expect("create png");
        let mut enc = png::Encoder::new(std::io::BufWriter::new(file), *fw, *fh);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.write_header().unwrap().write_image_data(px).unwrap();
    }
}

/// Rows whose red channel is 10 + 5·index, so a pixel says which row is under it.
fn rows(count: usize, height: u32) -> String {
    (0..count).map(|i| format!("<div style=\"height:{height}px;background:rgb({},0,200)\"></div>", 10 + 5 * i)).collect()
}
fn row_at(rgb: [u8; 3]) -> Option<i32> {
    (rgb[1] < 40 && rgb[2] > 160 && rgb[0] >= 8).then(|| ((rgb[0] as i32 - 10) as f32 / 5.0).round() as i32)
}
fn near(rgb: [u8; 3], want: [u8; 3]) -> bool {
    rgb.iter().zip(want).all(|(a, b)| (*a as i32 - b as i32).abs() <= 24)
}

const STYLE: &str = "html,body{margin:0;padding:0;background:#fff}";
const GREEN: [u8; 3] = [0, 255, 0];
const BLUE: [u8; 3] = [0, 0, 255];
const GRAY: [u8; 3] = [128, 128, 128];

struct Case {
    name: &'static str,
    html: String,
    /// Where the wheel goes, the probe that reads the row, and the sticky (and steady) points to check.
    wheel_at: (f32, f32),
    probe: (u32, u32),
    holds: Vec<((u32, u32), [u8; 3], &'static str)>,
    kind: WheelKind,
}

fn run(case: &Case, out: &Option<String>) -> Result<String, String> {
    let page = Page::open(case.html.clone())?;
    let pixel = |p: (u32, u32)| page.pixel(p.0, p.1);
    let check_holds = |when: &str| -> Result<(), String> {
        for (at, want, what) in &case.holds {
            let got = pixel(*at);
            if !near(got, *want) {
                return Err(format!("{what} at {at:?} is {got:?} {when}, expected {want:?}"));
            }
        }
        Ok(())
    };
    check_holds("before scrolling")?;
    let before = row_at(pixel(case.probe)).ok_or_else(|| format!("no row under {:?} before scrolling: {:?}", case.probe, pixel(case.probe)))?;
    page.shot(out, &format!("{}-0", case.name));
    page.wheel(case.wheel_at.0, case.wheel_at.1, 300.0, case.kind);
    page.settle(Duration::from_secs(3))?;
    page.shot(out, &format!("{}-1-down", case.name));
    let down = row_at(pixel(case.probe)).ok_or_else(|| format!("no row under {:?} after +300: {:?}", case.probe, pixel(case.probe)))?;
    if down <= before {
        return Err(format!("deltaY +300 should scroll down (a later row under the probe) but row {before} became {down}: reversed or no scroll"));
    }
    check_holds("after scrolling down")?;
    page.wheel(case.wheel_at.0, case.wheel_at.1, -150.0, case.kind);
    page.settle(Duration::from_secs(3))?;
    page.shot(out, &format!("{}-2-up", case.name));
    let up = row_at(pixel(case.probe)).ok_or_else(|| format!("no row under {:?} after -150: {:?}", case.probe, pixel(case.probe)))?;
    if up >= down {
        return Err(format!("deltaY -150 should scroll back up but row {down} became {up}"));
    }
    check_holds("after scrolling up")?;
    page.host.close();
    Ok(format!("rows {before} → {down} → {up}"))
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let out = args.iter().position(|a| a == "--out").and_then(|i| args.get(i + 1)).cloned();
    if let Some(dir) = &out {
        std::fs::create_dir_all(dir).expect("out dir");
    }
    let page_html = format!(
        "<!doctype html><html><head><style>{STYLE}header{{position:sticky;top:0;height:60px;background:rgb(0,255,0)}}</style></head><body><header></header>{}</body></html>",
        rows(40, 100)
    );
    let scroller_html = format!(
        "<!doctype html><html><head><style>{STYLE}#banner{{height:100px;background:rgb(128,128,128)}}#s{{height:400px;overflow:auto}}#s h2{{position:sticky;top:0;margin:0;height:50px;background:rgb(0,0,255)}}</style></head><body><div id=banner></div><div id=s><h2></h2>{}</div>{}</body></html>",
        rows(30, 80),
        "<div style=\"height:1200px\"></div>"
    );
    let cases = [
        Case { name: "page-notch", html: page_html.clone(), wheel_at: (200.0, 300.0), probe: (200, 300), holds: vec![((200, 30), GREEN, "the page's sticky header")], kind: WheelKind::Notch },
        Case { name: "page-finger", html: page_html, wheel_at: (200.0, 300.0), probe: (200, 300), holds: vec![((200, 30), GREEN, "the page's sticky header")], kind: WheelKind::Finger },
        Case {
            name: "scroller-notch",
            html: scroller_html,
            wheel_at: (200.0, 300.0),
            probe: (200, 300),
            holds: vec![((200, 125), BLUE, "the scroller's sticky header"), ((200, 50), GRAY, "the page above the scroller (only the scroller moves)")],
            kind: WheelKind::Notch,
        },
    ];
    let mut failed = 0;
    for case in &cases {
        match run(case, &out) {
            Ok(detail) => println!("{{\"case\":\"{}\",\"ok\":true,\"detail\":{}}}", case.name, serde_json::to_string(&detail).unwrap()),
            Err(error) => {
                failed += 1;
                println!("{{\"case\":\"{}\",\"ok\":false,\"error\":{}}}", case.name, serde_json::to_string(&error).unwrap());
            }
        }
    }
    std::process::exit(if failed > 0 { 1 } else { 0 });
}