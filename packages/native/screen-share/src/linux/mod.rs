//! System picker → PipeWire → one adaptive Constrained Baseline upload.
mod portal;
mod software;
mod video;

use crate::{
    StartRequest,
    out::{Out, Signaller},
    record,
    rtc::{self, Media},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::thread;
use std::time::{Duration, Instant};
use video::{Format, Video};

fn runtime() -> std::io::Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_current_thread().enable_all().build()
}

pub fn caps() -> Value {
    // Include native driver initialization in the deadline, not just D-Bus.
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send((|| -> Result<()> {
            runtime()?.block_on(portal::check())?;
            video::probe()
        })());
    });
    match rx
        .recv_timeout(Duration::from_millis(2800))
        .context("The desktop screen sharing check timed out")
        .and_then(|v| v)
    {
        Ok(()) => json!({"t":"caps","share":true,"picker":"system","audio":false}),
        Err(error) => json!({"t":"caps","share":false,"picker":"system","audio":false,"reason":format!("{error:#}")}),
    }
}

#[derive(Default)]
struct Control {
    stop: AtomicBool,
    reason: Mutex<Option<String>>,
    format: Mutex<Option<Format>>,
    slot: record::Slot,
    key: AtomicBool,
}

pub struct Share {
    control: Arc<Control>,
    thread: thread::JoinHandle<()>,
    finishing: Mutex<Vec<thread::JoinHandle<()>>>,
    signaller: Arc<Signaller>,
    out: Out,
}
impl Share {
    pub fn start(request: StartRequest, out: Out, signaller: Arc<Signaller>) -> Self {
        let control = Arc::new(Control::default());
        let thread = {
            let control = control.clone();
            let signaller = signaller.clone();
            let out = out.clone();
            thread::spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    runtime()?.block_on(portal::run(request, out.clone(), signaller, control.clone()))
                }));
                control.format.lock().unwrap_or_else(|e| e.into_inner()).take();
                let recorder = control.slot.lock().unwrap_or_else(|e| e.into_inner()).take();
                if let Some(r) = recorder {
                    r.stop("share_ended");
                }
                let reason = control
                    .reason
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .unwrap_or_else(|| match result {
                        Ok(Ok(reason)) => reason,
                        Ok(Err(error)) => format!("{error:#}"),
                        Err(_) => "Screen sharing stopped unexpectedly".into(),
                    });
                out.state("ended", &reason);
            })
        };
        Self {
            control,
            thread,
            signaller,
            out,
            finishing: Mutex::default(),
        }
    }
    pub fn stop(mut self, reason: &str) {
        *self.control.reason.lock().unwrap_or_else(|e| e.into_inner()) = Some(reason.into());
        self.control.stop.store(true, Ordering::Release);
        self.signaller.cancel();
        let _ = self.thread.join();
        for finishing in self.finishing.get_mut().unwrap_or_else(|e| e.into_inner()).drain(..) {
            let _ = finishing.join();
        }
    }
    pub fn record(&self, path: &str) -> Result<()> {
        let guard = self.control.format.lock().unwrap_or_else(|e| e.into_inner());
        let Format { width, height, fps } = guard.context("The share is not live")?;
        let mut slot = self.control.slot.lock().unwrap_or_else(|e| e.into_inner());
        ensure!(slot.is_none(), "Already recording");
        let out = self.out.clone();
        *slot = Some(record::Recorder::start(
            record::Start {
                path: path.into(),
                width,
                height,
                fps,
                aac: None,
            },
            move |event| out.emit(&event),
        )?);
        self.control.key.store(true, Ordering::Release);
        Ok(())
    }
    pub fn stop_record(&self, reason: &str) {
        let recorder = self.control.slot.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(r) = recorder {
            let reason = reason.to_owned();
            let finishing = thread::spawn(move || r.stop(&reason));
            self.finishing.lock().unwrap_or_else(|e| e.into_inner()).push(finishing);
        }
    }
}

fn publish(
    remote: portal::Remote,
    request: &StartRequest,
    out: &Out,
    signaller: &Signaller,
    control: &Control,
) -> Result<String> {
    let start = Instant::now();
    let fps = request.fps.min(30);
    let max_height = request.max_height.min(1080);
    let mut video = Video::open(remote, fps, max_height)?;
    // Wait for a usable picture before touching the call. Nothing is published
    // on cancellation or a portal that grants access but provides no video.
    while video.next(25)?.is_none() {
        if control.stop.load(Ordering::Acquire) {
            return Ok("stopped".into());
        }
        ensure!(
            start.elapsed() < Duration::from_secs(6),
            "The desktop did not send a picture"
        );
    }
    let (format, encoder) = video.info().context("No encoder")?;
    let text = format!(
        "PipeWire {} -> {}x{} @{fps} on {encoder}, H.264 Constrained Baseline, capture+encoder {} ms",
        video.description,
        format.width,
        format.height,
        start.elapsed().as_millis()
    );
    out.emit(&json!({"t":"log", "level":"debug", "text":text}));
    if control.stop.load(Ordering::Acquire) {
        return Ok("stopped".into());
    }
    let publisher = rtc::start(signaller, &request.tracks, false, format.bps() as u64)?;
    let result = send(&mut video, format, &publisher, control, out, start);
    publisher.stop();
    result
}

fn send(
    video: &mut Video,
    format: Format,
    publisher: &rtc::Publisher,
    control: &Control,
    out: &Out,
    start: Instant,
) -> Result<String> {
    ensure!(!publisher.high_profile, "The call did not accept H.264 Baseline");
    let feedback = &publisher.feedback;
    let sender = publisher.sender();
    let period = Duration::from_secs_f64(1.0 / format.fps as f64);
    let mut changed = Instant::now();
    let mut fresh = None;
    let mut last = changed;
    let mut rate = format.bps();
    let mut checked = last;
    let mut live = None;
    let mut stats = Stats::new();
    loop {
        if control.stop.load(Ordering::Acquire) {
            return Ok("stopped".into());
        }
        if let Some(reason) = feedback.ended.lock().unwrap_or_else(|e| e.into_inner()).take() {
            return Ok(reason);
        }
        let force = feedback.keyframe.load(Ordering::Acquire) || control.key.load(Ordering::Acquire);
        // Refine at full rate for 1s, then send 5 fps from the retained input.
        let interval = if fresh.is_some() || changed.elapsed() < Duration::from_secs(1) {
            period
        } else {
            Duration::from_millis(200)
        };
        let wait = if force {
            0
        } else {
            interval
                .saturating_sub(last.elapsed())
                .as_micros()
                .div_ceil(1000)
                .min(20) as i32
        };
        if let Some(wall) = video.next(if live.is_none() { 10 } else { wait })? {
            if fresh.replace(wall).is_some() {
                stats.dropped += 1;
            }
            changed = Instant::now();
        }
        if !feedback.connected.load(Ordering::Acquire) {
            continue;
        }
        let base = *live.get_or_insert_with(|| {
            let encoder = video.info().map(|(_, name)| name).unwrap_or_default();
            *control.format.lock().unwrap_or_else(|e| e.into_inner()) = Some(format);
            out.emit(&json!({
                "t":"state", "state":"live", "reason":"", "encoder":encoder,
                "w":format.width, "h":format.height, "connectMs":start.elapsed().as_millis(), "record":true,
            }));
            changed = Instant::now();
            feedback.keyframe.store(true, Ordering::Release);
            changed
        });
        let key = feedback.keyframe.swap(false, Ordering::AcqRel) | control.key.swap(false, Ordering::AcqRel);
        if !key && last.elapsed() < interval && (fresh.is_none() || last.elapsed() < period) {
            continue;
        }
        last = Instant::now();
        let wall = fresh.take().unwrap_or_else(|| {
            stats.repeats += 1;
            last
        });
        let pts = last.duration_since(base).as_nanos() as i64;
        let packet = video.encode(key)?;
        stats.encode += last.elapsed();
        stats.encoded += 1;
        if packet.is_empty() {
            continue;
        }
        if let Some(r) = record::current(&control.slot) {
            r.video(&packet, pts, video::is_keyframe(&packet), wall);
        }
        sender.send(Media::Video {
            data: packet,
            rtp_90k: (pts as u128 * 90_000 / 1_000_000_000) as u64,
            captured: wall,
        });
        if checked.elapsed() >= Duration::from_millis(250) {
            checked = Instant::now();
            let wanted = feedback.video_bps.load(Ordering::Relaxed) as u32;
            if wanted.abs_diff(rate) * 10 > rate {
                rate = wanted;
                if let Err(e) = video.rate(rate) {
                    out.emit(&json!({"t":"log","level":"warn","text":format!("set rate: {e:#}")}));
                }
            }
        }
        if stats.since.elapsed() >= Duration::from_secs(2) {
            stats.emit(out, feedback, rate, video.count);
        }
    }
}
struct Stats {
    since: Instant,
    dropped: u64,
    encoded: u64,
    encode: Duration,
    repeats: u64,
    sent_frames: u64,
    sent_bytes: u64,
    capture_to_send_us: u64,
}

impl Stats {
    fn new() -> Self {
        Self {
            since: Instant::now(),
            dropped: 0,
            encoded: 0,
            encode: Duration::ZERO,
            repeats: 0,
            sent_frames: 0,
            sent_bytes: 0,
            capture_to_send_us: 0,
        }
    }

    fn emit(&mut self, out: &Out, feedback: &rtc::Feedback, rate: u32, captured: u64) {
        let secs = self.since.elapsed().as_secs_f64();
        let sent_frames = feedback.sent_frames.load(Ordering::Relaxed);
        let sent_bytes = feedback.sent_bytes.load(Ordering::Relaxed);
        let c2s = feedback.capture_to_send_us.load(Ordering::Relaxed);
        let frames = sent_frames - self.sent_frames;
        out.emit(&json!({
            "t": "stats",
            "fps": ((frames as f64 / secs) * 10.0).round() / 10.0,
            "kbps": ((sent_bytes - self.sent_bytes) as f64 * 8.0 / secs / 1000.0).round(),
            "encodeMs": if self.encoded > 0 { (self.encode.as_secs_f64() * 1000.0 / self.encoded as f64 * 10.0).round() / 10.0 } else { 0.0 },
            "captureToSendMs": if frames > 0 { ((c2s - self.capture_to_send_us) as f64 / frames as f64 / 100.0).round() / 10.0 } else { 0.0 },
            "targetKbps": rate / 1000,
            "estimateKbps": feedback.estimate_bps.load(Ordering::Relaxed) / 1000,
            "captured": captured,
            "repeats": self.repeats,
            "droppedBeforeEncode": self.dropped,
        }));
        *self = Self {
            since: Instant::now(),
            sent_frames,
            sent_bytes,
            capture_to_send_us: c2s,
            ..Self::new()
        };
    }
}
