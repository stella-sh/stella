//! One share: Isocast WGC capture of a screen or window (cursor drawn), the GPU fit to the
//! encode size, Isocast's live H.264 encoder (NVENC, then Media Foundation hardware, then
//! software), and the WebRTC leg. Keyframes on the SFU's PLI/FIR; bitrate follows the BWE.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use isocast_engine::{EncodedVideo, LiveVideoSpec, Time, VideoEncoder, VideoSink};
use isocast_platform_windows::{CaptureTarget, Frame, GraphicsDevice, TexturePool, WindowsVideoEncoder, capture_screen};
use isocast_protocol::api::H264Profile;
use serde_json::json;

use super::Source;
use super::audio::{self, AudioFrom};
use super::scale::{Scaler, fit};
use crate::out::{Out, Signaller};
use crate::record;
use crate::rtc::{self, Media};
use crate::StartRequest;

pub struct Share {
    stop: Arc<AtomicBool>,
    reason: Arc<Mutex<Option<String>>>,
    thread: Option<JoinHandle<()>>,
    hooks: RecordHooks,
    out: Out,
    /// Recordings being finished after Stop; the share waits for them before the helper exits.
    finishing: Mutex<Vec<JoinHandle<()>>>,
}

/// What a recording needs from the running share: its encoded packets (the slot), a keyframe
/// to start on, the encode size, and whether the share has sound.
#[derive(Clone, Default)]
struct RecordHooks {
    slot: record::Slot,
    want_key: Arc<AtomicBool>,
    format: Arc<Mutex<Option<(u32, u32, u32)>>>,
    audio_on: Arc<AtomicBool>,
}

impl Share {
    pub fn start(request: StartRequest, out: Out, signaller: Arc<Signaller>) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let reason = Arc::new(Mutex::new(None));
        let hooks = RecordHooks::default();
        let share_out = out.clone();
        let thread = {
            let stop = stop.clone();
            let reason = reason.clone();
            let hooks = hooks.clone();
            std::thread::Builder::new()
                .name("share".into())
                .spawn(move || {
                    let ended = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&request, &out, &signaller, &stop, &hooks))) {
                        Ok(Ok(why)) => why,
                        Ok(Err(error)) => format!("{error:#}"),
                        Err(_) => "the share crashed".into(),
                    };
                    let why = reason.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or(ended);
                    out.state("ended", &why);
                })
                .expect("share thread")
        };
        Self { stop, reason, thread: Some(thread), hooks, out: share_out, finishing: Mutex::new(Vec::new()) }
    }

    /// Start saving what this share sends to `path` (an MP4 that must not exist yet).
    pub fn record(&self, path: &str) -> Result<()> {
        let (width, height, fps) = self.hooks.format.lock().unwrap_or_else(|e| e.into_inner()).context("the share isn't live yet")?;
        let mut slot = self.hooks.slot.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_some() {
            anyhow::bail!("already recording");
        }
        let aac: Option<record::AacFactory> = self.hooks.audio_on.load(Ordering::Acquire).then(|| Box::new(super::aac::open) as record::AacFactory);
        let out = self.out.clone();
        let recorder = record::Recorder::start(record::Start { path: path.into(), width, height, fps, aac }, move |event| out.emit(&event))?;
        *slot = Some(recorder);
        self.hooks.want_key.store(true, Ordering::Release);
        Ok(())
    }

    /// Finish the recording, if one is on (on its own thread: a slow disk may still be writing).
    pub fn stop_record(&self, reason: &str) {
        let taken = self.hooks.slot.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(recorder) = taken {
            let reason = reason.to_owned();
            let finishing = std::thread::spawn(move || recorder.stop(&reason));
            self.finishing.lock().unwrap_or_else(|e| e.into_inner()).push(finishing);
        }
    }

    pub fn stop(mut self, reason: &str) {
        self.reason.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(|| reason.to_owned());
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        for finishing in self.finishing.get_mut().unwrap_or_else(|e| e.into_inner()).drain(..) {
            let _ = finishing.join();
        }
    }
}

const MAX_BPS_1080P30: u64 = 2_500_000;

fn max_bps(w: u32, h: u32, fps: u32) -> u64 {
    let pixels = (w as u64 * h as u64 * fps as u64) as f64;
    let reference = (1920u64 * 1080 * 30) as f64;
    ((MAX_BPS_1080P30 as f64 * (pixels / reference).powf(0.75)) as u64).clamp(600_000, 6_000_000)
}

/// After a change the encoder keeps getting frames at the full rate this long, so a still
/// picture sharpens within a second (each frame spends one frame's share of the bitrate);
/// then a repeat every `KEEPALIVE` keeps viewers' decoders and jitter buffers fed.
const REFINE: Duration = Duration::from_millis(1000);
const KEEPALIVE: Duration = Duration::from_millis(200);

struct Opened {
    capture: isocast_platform_windows::DisplayCapture,
    size: (u32, u32),
    format: (u32, u32),
    encoder: WindowsVideoEncoder,
    ms: u128,
}

fn open_video(device: &GraphicsDevice, target: CaptureTarget, request: &StartRequest, sink: VideoSink<Frame>, opened: Instant) -> Result<Opened> {
    let (capture, format) = capture_screen(device, target, request.fps, true, sink).context("capture")?;
    let size = fit(format.width, format.height, request.max_height);
    let encoder = WindowsVideoEncoder::new(device, &spec(size, request.fps, H264Profile::ConstrainedBaseline)).context("open the H.264 encoder")?;
    Ok(Opened { capture, size, format: (format.width, format.height), encoder, ms: opened.elapsed().as_millis() })
}

fn spec(size: (u32, u32), fps: u32, profile: H264Profile) -> LiveVideoSpec {
    LiveVideoSpec {
        profile,
        width: size.0,
        height: size.1,
        fps,
        bitrate_kbps: (max_bps(size.0, size.1, fps) / 1000) as u32,
        constant_bitrate: false,
        keyframe_interval: fps * 4,
        low_latency: true,
    }
}

fn run(request: &StartRequest, out: &Out, signaller: &Signaller, stop: &AtomicBool, hooks: &RecordHooks) -> Result<String> {
    let opened = Instant::now();
    let source = super::Source::parse(&request.source)?;
    let target = match source {
        Source::Screen(handle) => CaptureTarget::Monitor(handle),
        Source::Window(handle) => CaptureTarget::Window(handle),
    };
    let device = GraphicsDevice::new().context("open the GPU")?;
    let (frames_tx, frames) = mpsc::sync_channel::<(Frame, Time)>(2);
    let capture_ended: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let dropped = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let sink = VideoSink {
        frame: Box::new({
            let dropped = dropped.clone();
            move |frame, at| {
                if frames_tx.try_send((frame, at)).is_err() {
                    dropped.fetch_add(1, Ordering::Relaxed);
                }
            }
        }),
        stopped: Box::new({
            let capture_ended = capture_ended.clone();
            move |reason| {
                capture_ended.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(reason);
            }
        }),
    };

    // The offer/answer round trip through the backend runs while the capture and encoder open.
    let provisional = fit(request.max_height * 16 / 9, request.max_height, request.max_height);
    let (publisher, video) = std::thread::scope(|scope| {
        let negotiation = scope.spawn(|| {
            let publisher = rtc::start(signaller, &request.tracks, request.audio, max_bps(provisional.0, provisional.1, request.fps));
            (publisher, opened.elapsed().as_millis())
        });
        let video = open_video(&device, target, request, sink, opened);
        let (publisher, publish_ms) = negotiation.join().unwrap_or_else(|_| (Err(anyhow::anyhow!("the WebRTC setup crashed")), 0));
        (publisher.map(|p| (p, publish_ms)), video)
    });
    let ((publisher, publish_ms), video) = match (publisher, video) {
        (Ok((publisher, ms)), Ok(video)) => ((publisher, ms), video),
        (Ok((publisher, _)), Err(error)) => {
            publisher.stop();
            return Err(error);
        }
        (Err(error), _) => return Err(error),
    };
    let Opened { capture, size, format, mut encoder, ms: capture_ms } = video;
    let feedback = publisher.feedback.clone();
    let ceiling = max_bps(size.0, size.1, request.fps);
    feedback.ceiling_bps.store(ceiling, Ordering::Relaxed);
    feedback.video_bps.store(ceiling, Ordering::Relaxed);
    let profile = if publisher.high_profile { H264Profile::High } else { H264Profile::ConstrainedBaseline };
    if publisher.high_profile {
        encoder = match WindowsVideoEncoder::new(&device, &spec(size, request.fps, profile)) {
            Ok(encoder) => encoder,
            Err(error) => {
                publisher.stop();
                return Err(error.context("open the H.264 encoder"));
            }
        };
    }
    let backend = encoder.backend().to_string();
    out.emit(&json!({
        "t": "log", "level": "debug",
        "text": format!("share {}x{} -> {}x{} @{} on {} ({}; fallbacks: {:?}), H.264 {:?}, capture+encoder {} ms, publish {} ms",
            format.0, format.1, size.0, size.1, request.fps, backend, device.name(), encoder.fallback_reasons(), profile, capture_ms, publish_ms),
    }));

    *hooks.format.lock().unwrap_or_else(|e| e.into_inner()) = Some((size.0, size.1, request.fps));
    let _audio = request.audio.then(|| start_audio(request, source, &publisher, out, hooks));

    let sender = publisher.sender();
    let mut pool = TexturePool::new(device.clone());
    let mut scaler: Option<Scaler> = None;
    let mut submitted: VecDeque<(i64, Instant, Instant)> = VecDeque::new();
    let mut rate = ceiling;
    let mut rate_checked = Instant::now();
    let mut live = false;
    let mut stats = Stats::new();
    let period = Duration::from_secs_f64(1.0 / request.fps.max(1) as f64);
    // The newest picture, in this helper's own texture so the capture's buffers stay free.
    let mut last: Option<(Frame, Instant)> = None;
    let mut changed = Instant::now();
    let mut encoded_at = Instant::now();
    // Isocast takes only pts ≥ 0 that rise frame to frame; the clock starts at the first frame sent.
    let mut base: Option<Time> = None;
    let mut last_pts: i64 = -1_000_000;
    let reason = loop {
        if hooks.want_key.swap(false, Ordering::AcqRel) {
            feedback.keyframe.store(true, Ordering::Release);
        }
        if stop.load(Ordering::Acquire) {
            break "stopped".to_string();
        }
        if let Some(reason) = capture_ended.lock().unwrap_or_else(|e| e.into_inner()).take() {
            break reason;
        }
        if let Some(reason) = feedback.ended.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            break reason;
        }
        if !live && feedback.connected.load(Ordering::Acquire) {
            live = true;
            feedback.keyframe.store(true, Ordering::Release);
            out.emit(&json!({"t": "state", "state": "live", "reason": "", "encoder": backend, "w": size.0, "h": size.1, "connectMs": opened.elapsed().as_millis() as u64, "record": true}));
        }
        let mut fresh = None;
        match frames.recv_timeout(Duration::from_millis(2)) {
            Ok((frame, at)) => {
                let kept = if (frame.width(), frame.height()) == size {
                    pool.copy(frame.texture(), size.0, size.1)?
                } else {
                    let scaler = match &mut scaler {
                        Some(s) => s,
                        None => scaler.insert(Scaler::new(&frame, size)?),
                    };
                    scaler.scale(&frame, &mut pool)?
                };
                if let Some(kept) = kept {
                    last = Some((kept, captured_instant(at)));
                    changed = Instant::now();
                    fresh = Some(at);
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break "the capture stopped".into(),
        }
        if live && let Some((input, captured)) = &last {
            let since = encoded_at.elapsed();
            let due = fresh.is_some()
                || feedback.keyframe.load(Ordering::Acquire)
                || (changed.elapsed() < REFINE && since >= period)
                || since >= KEEPALIVE;
            if due {
                let at = fresh.unwrap_or_else(isocast_platform_windows::now);
                let base = *base.get_or_insert(at);
                let pts = (at.as_nanos() - base.as_nanos()).max(last_pts + 1_000_000);
                last_pts = pts;
                let wall = if fresh.is_some() { *captured } else { Instant::now() };
                let keyframe = feedback.keyframe.swap(false, Ordering::AcqRel);
                submitted.push_back((pts, Instant::now(), wall));
                if submitted.len() > 64 {
                    submitted.pop_front();
                }
                encoder.encode(input, Time::from_nanos(pts), keyframe).context("encode")?;
                encoded_at = Instant::now();
                stats.frames_in += 1;
                if fresh.is_none() {
                    stats.repeats += 1;
                }
            }
        }
        while let Some(packet) = encoder.receive().context("encoder output")? {
            let (encode, wall) = match submitted.iter().position(|(pts, _, _)| *pts == packet.pts.as_nanos()) {
                Some(index) => {
                    let (_, at, wall) = submitted.remove(index).expect("index from position");
                    (at.elapsed(), wall)
                }
                None => (Duration::ZERO, Instant::now()),
            };
            stats.encode += encode;
            stats.encoded += 1;
            let rtp_90k = (packet.pts.as_nanos().max(0) as u128 * 90_000 / 1_000_000_000) as u64;
            let data = annex_b(&packet);
            if let Some(recorder) = record::current(&hooks.slot) {
                recorder.video(&data, packet.pts.as_nanos(), packet.keyframe, wall);
            }
            sender.send(Media::Video { data, rtp_90k, captured: wall });
        }
        if rate_checked.elapsed() > Duration::from_millis(250) {
            rate_checked = Instant::now();
            let wanted = feedback.video_bps.load(Ordering::Relaxed);
            if wanted.abs_diff(rate) * 10 > rate {
                rate = wanted;
                if let Err(error) = encoder.set_rate(request.fps, (rate / 1000) as u32) {
                    out.emit(&json!({"t": "log", "level": "warn", "text": format!("set_rate: {error:#}")}));
                }
            }
        }
        if stats.since.elapsed() >= Duration::from_secs(2) {
            stats.emit(out, &feedback, rate, capture.stats().received, dropped.load(Ordering::Relaxed));
        }
    };
    let recorder = hooks.slot.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(recorder) = recorder {
        recorder.stop("share_ended");
    }
    drop(_audio);
    drop(capture);
    publisher.stop();
    Ok(reason)
}

/// A window's app by its process tree, or for a screen everything but Stella's own tree.
fn start_audio(request: &StartRequest, source: Source, publisher: &rtc::Publisher, out: &Out, hooks: &RecordHooks) -> Option<audio::AudioShare> {
    let all = super::process::snapshot();
    let stella = request.exclude_pid.unwrap_or_else(|| super::process::stella_root(&all));
    let from = match source {
        Source::Screen(_) => AudioFrom::AllExcept(stella),
        Source::Window(hwnd) => match super::process::window_pid(&all, hwnd) {
            Some(pid) if super::process::ancestors(&all, pid).contains(&stella) => {
                out.emit(&json!({"t": "audio", "ok": false, "reason": "the window is Stella's own, whose sound is the call"}));
                return None;
            }
            Some(pid) => AudioFrom::App(pid),
            None => {
                out.emit(&json!({"t": "audio", "ok": false, "reason": "the window's app could not be identified"}));
                return None;
            }
        },
    };
    let report = out.clone();
    let opened = Instant::now();
    let audio_on = hooks.audio_on.clone();
    Some(audio::start(from, publisher.sender(), hooks.slot.clone(), move |result| match result {
        Ok(description) => {
            audio_on.store(true, Ordering::Release);
            report.emit(&json!({"t": "log", "level": "debug", "text": format!("share audio: {description}, open in {} ms", opened.elapsed().as_millis())}))
        }
        Err(reason) => report.emit(&json!({"t": "audio", "ok": false, "reason": reason})),
    }))
}

fn captured_instant(at: Time) -> Instant {
    let now = isocast_platform_windows::now();
    let age = Duration::from_nanos(now.as_nanos().saturating_sub(at.as_nanos()).max(0) as u64);
    Instant::now().checked_sub(age).unwrap_or_else(Instant::now)
}

/// Isocast packets are length-prefixed NAL units (AVC layout); RTP wants Annex B, with the
/// parameter sets ahead of every keyframe so a viewer that joins on it can decode.
fn annex_b(packet: &EncodedVideo) -> Vec<u8> {
    let mut data = Vec::with_capacity(packet.data.len() + 128);
    let mut has_sps = false;
    let mut nals = Vec::new();
    let mut rest = &packet.data[..];
    while rest.len() >= 4 {
        let len = u32::from_be_bytes([rest[0], rest[1], rest[2], rest[3]]) as usize;
        if rest.len() < 4 + len {
            break;
        }
        let nal = &rest[4..4 + len];
        has_sps |= nal.first().is_some_and(|b| b & 0x1f == 7);
        nals.push(nal);
        rest = &rest[4 + len..];
    }
    if packet.keyframe && !has_sps
        && let Some(sets) = &packet.parameter_sets
    {
        for set in sets.sps.iter().chain(sets.pps.iter()) {
            data.extend_from_slice(&[0, 0, 0, 1]);
            data.extend_from_slice(set);
        }
    }
    for nal in nals {
        data.extend_from_slice(&[0, 0, 0, 1]);
        data.extend_from_slice(nal);
    }
    data
}

struct Stats {
    since: Instant,
    frames_in: u64,
    encoded: u64,
    encode: Duration,
    repeats: u64,
    sent_frames: u64,
    sent_bytes: u64,
    capture_to_send_us: u64,
}

impl Stats {
    fn new() -> Self {
        Self { since: Instant::now(), frames_in: 0, encoded: 0, encode: Duration::ZERO, repeats: 0, sent_frames: 0, sent_bytes: 0, capture_to_send_us: 0 }
    }

    fn emit(&mut self, out: &Out, feedback: &rtc::Feedback, rate: u64, captured: u64, dropped: u64) {
        let secs = self.since.elapsed().as_secs_f64();
        let sent_frames = feedback.sent_frames.load(Ordering::Relaxed);
        let sent_bytes = feedback.sent_bytes.load(Ordering::Relaxed);
        let c2s = feedback.capture_to_send_us.load(Ordering::Relaxed);
        let frames = sent_frames - self.sent_frames;
        out.emit(&json!({
            "t": "stats",
            "fps": ((frames as f64 / secs) * 10.0).round() / 10.0,
            "kbps": (((sent_bytes - self.sent_bytes) as f64 * 8.0 / secs / 1000.0)).round(),
            "encodeMs": if self.encoded > 0 { (self.encode.as_secs_f64() * 1000.0 / self.encoded as f64 * 10.0).round() / 10.0 } else { 0.0 },
            "captureToSendMs": if frames > 0 { ((c2s - self.capture_to_send_us) as f64 / frames as f64 / 100.0).round() / 10.0 } else { 0.0 },
            "targetKbps": rate / 1000,
            "estimateKbps": feedback.estimate_bps.load(Ordering::Relaxed) / 1000,
            "captured": captured,
            "repeats": self.repeats,
            "droppedBeforeEncode": dropped,
        }));
        *self = Self { since: Instant::now(), sent_frames, sent_bytes, capture_to_send_us: c2s, ..Self::new() };
    }
}

