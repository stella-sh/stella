//! Recording the user's own outgoing share to an MP4, from the packets the share already
//! encodes: no second capture or encode. Each platform's encode loop hands every H.264 access
//! unit to `Recorder::video` (Annex B, keyframes carrying SPS/PPS, the same bytes it sends) and,
//! with share audio, every captured 48 kHz stereo block to `Recorder::audio`. Those calls never
//! block: a bounded queue feeds the writer thread, and when it is full the recording drops to
//! the next keyframe and counts the gap; the share is never delayed. The file is Isocast's
//! crash-safe fragmented MP4 (a fragment every 500 ms), finished on stop; after a crash
//! `repair` finishes it up to its last complete fragment. Audio is AAC from the platform's
//! encoder (`AacEncode`); without one the file is video only.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Context, Result, anyhow, bail};
use isocast_mux::{AudioConfig, Config, Framing, VideoCodec, VideoConfig, VideoPacket, Writer};
use isocast_protocol::Container;
use serde_json::{Value, json};

const RATE: u64 = 48_000;
const VIDEO_TIMESCALE: u64 = 90_000;
const QUEUE: usize = 256;
const QUEUE_BYTES: u64 = 16 << 20;
/// Below this much free space on the recording's drive it stops cleanly instead of failing.
pub const MIN_FREE_BYTES: u64 = 512 << 20;
const STOP_FREE_BYTES: u64 = 200 << 20;
/// After Stop, a disk that can't keep up gets this long to write what is queued; the rest of the tail is dropped so the
/// file is ready (and announced) within seconds rather than after the whole backlog.
const STOP_DRAIN: Duration = Duration::from_secs(5);

/// A platform AAC-LC encoder at 48 kHz stereo.
pub trait AacEncode: Send {
    /// Encoder delay in samples, removed by the file's edit list.
    fn priming(&self) -> u32;
    fn encode(&mut self, interleaved: &[f32]) -> Result<()>;
    /// `(raw AAC access unit, decode time in samples including priming, samples)`.
    fn receive(&mut self) -> Result<Option<(Vec<u8>, u64, u32)>>;
    fn finish(&mut self) -> Result<()>;
}

pub type AacFactory = Box<dyn FnOnce() -> Result<Box<dyn AacEncode>> + Send>;

/// Where a share keeps its recorder; the encode loop and the audio thread read it per packet.
pub type Slot = Arc<Mutex<Option<Arc<Recorder>>>>;

/// The current recorder, if any (cheap: one lock and an Arc clone).
pub fn current(slot: &Slot) -> Option<Arc<Recorder>> {
    slot.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

enum Msg {
    Video { data: Vec<u8>, pts_ns: i64, keyframe: bool, wall: Instant },
    Audio { samples: Vec<f32>, wall_end: Instant },
}

pub struct Recorder {
    tx: Mutex<Option<SyncSender<Msg>>>,
    queued: Arc<AtomicU64>,
    skip_to_key: AtomicBool,
    dropped_frames: AtomicU64,
    gaps: AtomicU64,
    dropped_audio: AtomicU64,
    stop_reason: Arc<Mutex<Option<String>>>,
    stopped_at: Arc<std::sync::OnceLock<Instant>>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

pub struct Start {
    pub path: PathBuf,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub aac: Option<AacFactory>,
}

impl Recorder {
    /// Starts the writer thread. The first packet it keeps is the next keyframe: ask the encoder
    /// for one. `emit` hears `{t:"record", state:"saved"|"failed", ...}` once, at the end.
    pub fn start(start: Start, emit: impl Fn(Value) + Send + 'static) -> Result<Arc<Self>> {
        let folder = start.path.parent().context("recording path has no folder")?;
        std::fs::create_dir_all(folder).with_context(|| format!("create {}", folder.display()))?;
        if let Some(free) = free_bytes(folder)
            && free < MIN_FREE_BYTES
        {
            bail!("disk_full: only {} MB free on the recording's drive", free >> 20);
        }
        let (tx, rx) = mpsc::sync_channel(QUEUE);
        let queued = Arc::new(AtomicU64::new(0));
        let stop_reason = Arc::new(Mutex::new(None));
        let stopped_at = Arc::new(std::sync::OnceLock::new());
        let recorder = Arc::new(Self {
            tx: Mutex::new(Some(tx)),
            queued: queued.clone(),
            skip_to_key: AtomicBool::new(true),
            dropped_frames: AtomicU64::new(0),
            gaps: AtomicU64::new(0),
            dropped_audio: AtomicU64::new(0),
            stop_reason: stop_reason.clone(),
            stopped_at: stopped_at.clone(),
            thread: Mutex::new(None),
        });
        let weak = Arc::downgrade(&recorder);
        let thread = std::thread::Builder::new().name("share recording".into()).spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| write(start, rx, &queued, &stop_reason, &stopped_at, &emit)));
            let counts = weak.upgrade().map(|r| (r.dropped_frames.load(Ordering::Relaxed), r.gaps.load(Ordering::Relaxed)));
            let (mut dropped, mut gaps) = counts.unwrap_or((0, 0));
            if let Ok(Ok(saved)) = &result
                && saved.tail_dropped > 0
            {
                dropped += saved.tail_dropped;
                gaps += 1;
            }
            let reason = stop_reason.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_else(|| "stopped".into());
            emit(match result {
                Ok(Ok(saved)) => json!({
                    "t": "record", "state": "saved", "reason": reason, "path": saved.path, "seconds": saved.seconds,
                    "bytes": saved.bytes, "audio": saved.audio, "droppedFrames": dropped, "gaps": gaps,
                }),
                Ok(Err(error)) => json!({"t": "record", "state": "failed", "reason": classify(&error), "detail": format!("{error:#}")}),
                Err(_) => json!({"t": "record", "state": "failed", "reason": "failed", "detail": "the recording thread crashed"}),
            });
        })?;
        *recorder.thread.lock().unwrap_or_else(|e| e.into_inner()) = Some(thread);
        Ok(recorder)
    }

    /// One encoded picture, as sent to the call. Never blocks.
    pub fn video(&self, annexb: &[u8], pts_ns: i64, keyframe: bool, wall: Instant) {
        if self.skip_to_key.load(Ordering::Relaxed) && !keyframe {
            self.dropped_frames.fetch_add(1, Ordering::Relaxed);
            return;
        }
        let msg = Msg::Video { data: annexb.to_vec(), pts_ns, keyframe, wall };
        if self.send(msg, annexb.len() as u64) {
            self.skip_to_key.store(false, Ordering::Relaxed);
        } else {
            self.dropped_frames.fetch_add(1, Ordering::Relaxed);
            if !self.skip_to_key.swap(true, Ordering::Relaxed) {
                self.gaps.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    /// One block of the share's own sound, 48 kHz stereo interleaved, ending at `wall_end`.
    pub fn audio(&self, interleaved: &[f32], wall_end: Instant) {
        let bytes = (interleaved.len() * 4) as u64;
        if !self.send(Msg::Audio { samples: interleaved.to_vec(), wall_end }, bytes) {
            self.dropped_audio.fetch_add(interleaved.len() as u64 / 2, Ordering::Relaxed);
        }
    }

    fn send(&self, msg: Msg, bytes: u64) -> bool {
        if self.queued.load(Ordering::Relaxed) + bytes > QUEUE_BYTES {
            return false;
        }
        let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        let Some(tx) = guard.as_ref() else { return false };
        match tx.try_send(msg) {
            Ok(()) => {
                self.queued.fetch_add(bytes, Ordering::Relaxed);
                true
            }
            Err(TrySendError::Full(_) | TrySendError::Disconnected(_)) => false,
        }
    }

    /// Finish the file (writes what is queued, then the index) and wait for it.
    pub fn stop(&self, reason: &str) {
        self.stop_reason.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(|| reason.to_owned());
        let _ = self.stopped_at.set(Instant::now());
        self.tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(thread) = self.thread.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = thread.join();
        }
    }
}

struct Saved {
    path: String,
    seconds: f64,
    bytes: u64,
    audio: bool,
    /// Pictures still queued when the stop's drain time ran out.
    tail_dropped: u64,
}

fn classify(error: &anyhow::Error) -> &'static str {
    let text = format!("{error:#}").to_ascii_lowercase();
    let full = error.chain().any(|e| {
        e.downcast_ref::<std::io::Error>()
            .is_some_and(|io| matches!(io.raw_os_error(), Some(112) | Some(39) | Some(28)) || io.kind() == std::io::ErrorKind::StorageFull)
    });
    if full || text.contains("disk_full") || text.contains("not enough space") || text.contains("no space left") { "disk_full" } else { "failed" }
}

/// SPS and PPS from an Annex B keyframe.
fn parameter_sets(annexb: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut sps = None;
    let mut pps = None;
    for nal in nals(annexb) {
        match nal.first().map(|b| b & 0x1f) {
            Some(7) if sps.is_none() => sps = Some(nal.to_vec()),
            Some(8) if pps.is_none() => pps = Some(nal.to_vec()),
            _ => {}
        }
    }
    Some((sps?, pps?))
}

fn nals(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            starts.push(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut out = Vec::new();
    for (n, &start) in starts.iter().enumerate() {
        let mut end = starts.get(n + 1).map(|next| next - 3).unwrap_or(data.len());
        while end > start && data[end - 1] == 0 {
            end -= 1;
        }
        if end > start {
            out.push(&data[start..end]);
        }
    }
    out
}

fn avcc(sps: &[u8], pps: &[u8]) -> Vec<u8> {
    let mut out = vec![1, sps[1], sps[2], sps[3], 0xff, 0xe1];
    out.extend_from_slice(&(sps.len() as u16).to_be_bytes());
    out.extend_from_slice(sps);
    out.push(1);
    out.extend_from_slice(&(pps.len() as u16).to_be_bytes());
    out.extend_from_slice(pps);
    out
}

struct Audio {
    encoder: Box<dyn AacEncode>,
    /// Samples (per channel) given to the encoder, on the recording's timeline.
    fed: u64,
}

impl Audio {
    fn feed(&mut self, mut samples: &[f32], writer: &mut Writer) -> Result<()> {
        while !samples.is_empty() {
            let n = samples.len().min(8192 * 2);
            self.encoder.encode(&samples[..n])?;
            self.fed += (n / 2) as u64;
            samples = &samples[n..];
            self.drain(writer)?;
        }
        Ok(())
    }

    fn silence(&mut self, frames: u64, writer: &mut Writer) -> Result<()> {
        let zeros = vec![0f32; 8192 * 2];
        let mut left = frames;
        while left > 0 {
            let n = left.min(8192);
            self.feed(&zeros[..(n * 2) as usize], writer)?;
            left -= n;
        }
        Ok(())
    }

    fn drain(&mut self, writer: &mut Writer) -> Result<()> {
        while let Some((data, time, samples)) = self.encoder.receive()? {
            writer.audio(0, data, time, samples)?;
        }
        Ok(())
    }
}

fn write(start: Start, rx: Receiver<Msg>, queued: &AtomicU64, stop_reason: &Mutex<Option<String>>, stopped_at: &std::sync::OnceLock<Instant>, emit: &dyn Fn(Value)) -> Result<Saved> {
    let delay = std::env::var("STELLA_SCREEN_SHARE_RECORD_DELAY_MS").ok().and_then(|v| v.parse::<u64>().ok()).map(Duration::from_millis);
    let mut audio_encoder = match start.aac {
        Some(factory) => match factory() {
            Ok(encoder) => Some(encoder),
            Err(error) => {
                eprintln!("stella-screen-share: recording without sound, AAC unavailable: {error:#}");
                None
            }
        },
        None => None,
    };
    let folder = start.path.parent().map(Path::to_path_buf).unwrap_or_default();
    let mut writer: Option<Writer> = None;
    let mut audio: Option<Audio> = None;
    let mut t0: Option<(i64, Instant)> = None;
    let mut last_ticks: Option<u64> = None;
    let mut first_audio = true;
    let mut checked = Instant::now();
    let mut tail_dropped = 0u64;
    let failed_free = |stop_reason: &Mutex<Option<String>>| {
        stop_reason.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(|| "disk_full".into());
    };
    while let Ok(msg) = rx.recv() {
        match msg {
            Msg::Video { data, pts_ns, keyframe, wall } => {
                queued.fetch_sub(data.len() as u64, Ordering::Relaxed);
                if let Some(delay) = delay {
                    std::thread::sleep(delay);
                }
                if writer.is_none() {
                    if !keyframe {
                        continue;
                    }
                    let (sps, pps) = parameter_sets(&data).context("the first keyframe has no SPS/PPS")?;
                    let video = VideoConfig {
                        codec: VideoCodec::H264,
                        width: start.width as u16,
                        height: start.height as u16,
                        timescale: VIDEO_TIMESCALE as u32,
                        frame_duration: (VIDEO_TIMESCALE / u64::from(start.fps.max(1))) as u32,
                        decoder_config: avcc(&sps, &pps),
                    };
                    let audio_config: Vec<AudioConfig> = audio_encoder.as_ref().map(|e| AudioConfig { channels: 2, priming: e.priming() }).into_iter().collect();
                    let config = Config { interval: Duration::from_millis(500), sync_every: Some(Duration::from_secs(2)) };
                    writer = Some(Writer::create(&start.path, Container::Mp4, SystemTime::now(), video, &audio_config, config).with_context(|| format!("create {}", start.path.display()))?);
                    audio = audio_encoder.take().map(|encoder| Audio { encoder, fed: 0 });
                    emit(json!({"t": "record", "state": "recording", "path": start.path.display().to_string(), "audio": audio.is_some()}));
                    t0 = Some((pts_ns, wall));
                }
                let w = writer.as_mut().expect("writer");
                let (pts0, _) = t0.expect("t0");
                let mut ticks = ((pts_ns - pts0).max(0) as u128 * VIDEO_TIMESCALE as u128 / 1_000_000_000) as u64;
                if let Some(last) = last_ticks
                    && ticks <= last
                {
                    ticks = last + 1;
                }
                last_ticks = Some(ticks);
                w.video(VideoPacket { data, pts: ticks, dts: ticks, sync: keyframe, framing: Framing::AnnexB })?;
            }
            Msg::Audio { samples, wall_end } => {
                queued.fetch_sub((samples.len() * 4) as u64, Ordering::Relaxed);
                let (Some(w), Some(a), Some((_, wall0))) = (writer.as_mut(), audio.as_mut(), t0) else { continue };
                let frames = (samples.len() / 2) as u64;
                let end = wall_end.checked_duration_since(wall0).map(|d| (d.as_secs_f64() * RATE as f64) as i64).unwrap_or(-1);
                let begin = end - frames as i64;
                if end <= 0 {
                    continue;
                }
                let mut skip = 0u64;
                if first_audio || begin > a.fed as i64 + 2400 {
                    // The start, or silence the capture delivered no packets for: hold the timeline.
                    if begin > a.fed as i64 {
                        a.silence(begin as u64 - a.fed, w)?;
                    } else if first_audio {
                        skip = (a.fed as i64 - begin).max(0) as u64;
                    }
                    first_audio = false;
                } else if begin < a.fed as i64 - 4800 {
                    skip = (a.fed as i64 - begin) as u64;
                }
                let skip = (skip.min(frames) * 2) as usize;
                a.feed(&samples[skip..], w)?;
            }
        }
        if stopped_at.get().is_some_and(|at| at.elapsed() > STOP_DRAIN) {
            tail_dropped = rx.try_iter().filter(|m| matches!(m, Msg::Video { .. })).count() as u64;
            break;
        }
        if checked.elapsed() > Duration::from_secs(2) {
            checked = Instant::now();
            if let Some(free) = free_bytes(&folder)
                && free < STOP_FREE_BYTES
            {
                failed_free(stop_reason);
                break;
            }
        }
    }
    let mut writer = writer.ok_or_else(|| anyhow!("no keyframe reached the recording"))?;
    let has_audio = audio.is_some();
    if let Some(a) = audio.as_mut() {
        a.encoder.finish()?;
        a.drain(&mut writer)?;
    }
    let progress = writer.finish()?;
    let bytes = std::fs::metadata(&start.path).map(|m| m.len()).unwrap_or(0);
    Ok(Saved {
        path: start.path.display().to_string(),
        seconds: progress.committed.map(|d| d.as_secs_f64()).unwrap_or(0.0),
        bytes,
        audio: has_audio,
        tail_dropped,
    })
}

/// A new file `<Videos>/Stella/<name>`, with " (2)", " (3)"… before the extension if it exists.
pub fn new_file(name: &str) -> Option<PathBuf> {
    let clean: String = name.chars().map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { '_' } else { c }).collect();
    let clean = clean.trim().trim_end_matches('.');
    let stem = clean.strip_suffix(".mp4").unwrap_or(clean);
    let stem = if stem.is_empty() { "Screen recording" } else { stem };
    let folder = videos_dir()?.join("Stella");
    let mut path = folder.join(format!("{stem}.mp4"));
    let mut n = 2;
    while path.exists() {
        path = folder.join(format!("{stem} ({n}).mp4"));
        n += 1;
    }
    Some(path)
}

#[cfg(windows)]
fn videos_dir() -> Option<PathBuf> {
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::{FOLDERID_Videos, KF_FLAG_DEFAULT, SHGetKnownFolderPath};
    unsafe {
        let path = SHGetKnownFolderPath(&FOLDERID_Videos, KF_FLAG_DEFAULT, None).ok()?;
        let text = path.to_string().ok();
        CoTaskMemFree(Some(path.0 as *const _));
        text.map(PathBuf::from)
    }
}

#[cfg(unix)]
fn videos_dir() -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    let config = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".config"));
    let line = std::fs::read_to_string(config.join("user-dirs.dirs")).ok().and_then(|text| text.lines().find(|l| l.starts_with("XDG_VIDEOS_DIR=")).map(str::to_owned));
    let from_config = line.map(|l| l["XDG_VIDEOS_DIR=".len()..].trim_matches('"').replace("$HOME", &home.to_string_lossy())).map(PathBuf::from);
    Some(from_config.filter(|p| p != &home).unwrap_or_else(|| home.join("Videos")))
}

/// Finish a recording a crash left open, up to its last complete fragment.
pub fn repair(path: &Path) -> Result<Value> {
    let folder = path.parent().context("no folder")?;
    let name = path.file_name().context("no file name")?;
    let mut file = isocast_mux::mp4::open_for_repair(folder, name)?;
    let report = isocast_mux::mp4::recover(&mut file)?;
    drop(file);
    let bytes = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    Ok(match report {
        Some(report) => json!({"t": "repaired", "ok": true, "path": path.display().to_string(), "seconds": report.longest().unwrap_or(0.0), "bytes": bytes}),
        None => json!({"t": "repaired", "ok": true, "path": path.display().to_string(), "complete": true, "bytes": bytes}),
    })
}

#[cfg(windows)]
pub fn free_bytes(folder: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    use windows::core::PCWSTR;
    let wide: Vec<u16> = folder.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    unsafe { GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut free), None, None) }.ok()?;
    Some(free)
}

#[cfg(unix)]
pub fn free_bytes(folder: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(folder.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    (unsafe { libc::statvfs(path.as_ptr(), &mut stat) } == 0).then(|| stat.f_bavail as u64 * stat.f_frsize as u64)
}