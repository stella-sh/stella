//! The send-only WebRTC leg to the call's SFU session (Cloudflare Realtime, an ICE-lite server):
//! one H.264 video track and, with audio, one Opus track, negotiated through `social.callSignal`.
//! str0m is sans-IO; this module owns the UDP socket and the run loop.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use str0m::bwe::{Bitrate, BweKind};
use str0m::change::SdpAnswer;
use str0m::format::Codec;
use str0m::media::{Direction, Frequency, MediaKind, MediaTime, Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

use crate::TrackNames;
use crate::out::Signaller;

pub const MIN_VIDEO_BPS: u64 = 250_000;
const AUDIO_BPS: u64 = 64_000;

pub enum Media {
    Video { data: Vec<u8>, rtp_90k: u64, captured: Instant },
    Audio { data: Vec<u8>, rtp_48k: u64 },
}

enum Msg {
    Packet(Vec<u8>, SocketAddr),
    Media(Media),
    Stop,
}

/// What the run loop reports to the capture and encoder side.
#[derive(Default)]
pub struct Feedback {
    pub keyframe: AtomicBool,
    pub connected: AtomicBool,
    /// The bitrate the video encoder should aim for now.
    pub video_bps: AtomicU64,
    pub ended: Mutex<Option<String>>,
    pub sent_frames: AtomicU64,
    pub sent_bytes: AtomicU64,
    pub capture_to_send_us: AtomicU64,
    pub estimate_bps: AtomicU64,
    /// The most the video may use: set once the capture's size is known.
    pub ceiling_bps: AtomicU64,
}

pub struct Publisher {
    tx: mpsc::Sender<Msg>,
    stop: Arc<AtomicBool>,
    threads: Vec<JoinHandle<()>>,
    pub feedback: Arc<Feedback>,
    /// The negotiated H.264 is High profile (otherwise Constrained Baseline).
    pub high_profile: bool,
}

impl Publisher {
    pub fn sender(&self) -> MediaSender {
        MediaSender(self.tx.clone())
    }

    pub fn stop(mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = self.tx.send(Msg::Stop);
        for thread in self.threads.drain(..) {
            let _ = thread.join();
        }
    }
}

#[derive(Clone)]
pub struct MediaSender(mpsc::Sender<Msg>);

impl MediaSender {
    pub fn send(&self, media: Media) {
        let _ = self.0.send(Msg::Media(media));
    }
}

/// The interface address the default route leaves from (no packet is sent).
fn local_ip() -> IpAddr {
    UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| s.connect("1.1.1.1:53").map(|_| s))
        .and_then(|s| s.local_addr())
        .map(|a| a.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

pub fn start(
    signaller: &Signaller,
    tracks: &TrackNames,
    audio: bool,
    max_video_bps: u64,
) -> Result<Publisher> {
    let socket = UdpSocket::bind("0.0.0.0:0").context("bind UDP")?;
    let local = SocketAddr::new(local_ip(), socket.local_addr()?.port());
    let mut config = Rtc::builder().clear_codecs();
    // Constrained Baseline first: every subscriber must accept the publisher's format, and
    // Chromium on Linux (the Linux call page) receives no High profile. Level 4.0 covers 1080p30.
    config.codec_config().add_h264(108.into(), Some(109.into()), true, 0x42e028);
    config.codec_config().add_h264(114.into(), Some(115.into()), true, 0x640028);
    let mut rtc = config
        .enable_opus(audio, false)
        .enable_bwe(Some(Bitrate::bps(max_video_bps + if audio { AUDIO_BPS } else { 0 })))
        .set_send_buffer_video(4000)
        .build(Instant::now());
    rtc.add_local_candidate(Candidate::host(local, "udp").context("local candidate")?);
    let mut change = rtc.sdp_api();
    let video_mid = change.add_media(MediaKind::Video, Direction::SendOnly, Some("stella-screen".into()), Some(tracks.screen.clone()), None);
    let audio_mid = audio.then(|| {
        change.add_media(MediaKind::Audio, Direction::SendOnly, Some("stella-screen".into()), Some(tracks.screen_audio.clone()), None)
    });
    let (offer, pending) = change.apply().context("no offer")?;
    let mut published = vec![json!({"mid": video_mid.to_string(), "trackName": tracks.screen})];
    if let Some(mid) = audio_mid {
        published.push(json!({"mid": mid.to_string(), "trackName": tracks.screen_audio}));
    }
    let value = signaller.request(
        json!({"op": "publish", "offer": {"type": "offer", "sdp": offer.to_sdp_string()}, "tracks": published}),
        Duration::from_secs(20),
    )?;
    let sdp = value
        .get("sdp")
        .and_then(|s| s.get("sdp"))
        .and_then(Value::as_str)
        .context("publish: the SFU returned no answer")?;
    if let Some(errors) = value.get("tracks").and_then(Value::as_array) {
        for track in errors {
            if let Some(error) = track.get("error").and_then(Value::as_str) {
                bail!("publish: {error}");
            }
        }
    }
    let answer = SdpAnswer::from_sdp_string(&readable_candidates(sdp)).context("publish: unreadable answer")?;
    rtc.sdp_api().accept_answer(pending, answer).context("publish: answer refused")?;

    let (video_pt, high_profile) = pick_h264(&mut rtc, video_mid)?;
    let audio_pt = match audio_mid {
        Some(mid) => Some((
            mid,
            rtc.writer(mid)
                .and_then(|w| w.payload_params().find(|p| p.spec().codec == Codec::Opus).map(|p| p.pt()))
                .context("the SFU did not accept Opus")?,
        )),
        None => None,
    };

    let feedback = Arc::new(Feedback::default());
    feedback.video_bps.store(max_video_bps, Ordering::Relaxed);
    feedback.ceiling_bps.store(max_video_bps, Ordering::Relaxed);
    let stop = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::channel();
    let receiver = {
        let socket = socket.try_clone()?;
        let tx = tx.clone();
        let stop = stop.clone();
        socket.set_read_timeout(Some(Duration::from_millis(250)))?;
        std::thread::Builder::new().name("webrtc recv".into()).spawn(move || {
            let mut buf = vec![0u8; 2048];
            while !stop.load(Ordering::Acquire) {
                match socket.recv_from(&mut buf) {
                    Ok((n, from)) => {
                        if tx.send(Msg::Packet(buf[..n].to_vec(), from)).is_err() {
                            return;
                        }
                    }
                    Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                    Err(_) => {}
                }
            }
        })?
    };
    let runner = {
        let feedback = feedback.clone();
        let stop = stop.clone();
        std::thread::Builder::new().name("webrtc".into()).spawn(move || {
            let result = run(rtc, socket, local, rx, &feedback, &stop, (video_mid, video_pt), audio_pt, audio);
            let reason = match result {
                Ok(reason) => reason,
                Err(error) => format!("{error:#}"),
            };
            feedback.ended.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(reason);
        })?
    };
    Ok(Publisher { tx, stop, threads: vec![runner, receiver], feedback, high_profile })
}

/// Cloudflare writes its candidates as `… typ host ufrag <u> generation 0`; str0m reads the
/// extensions only in the order generation, network-id, ufrag, network-cost, and silently drops a
/// candidate line it can't read, leaving ICE with nothing to check. `generation` carries nothing
/// str0m uses, so it is removed.
fn readable_candidates(sdp: &str) -> String {
    let mut out = String::with_capacity(sdp.len());
    for line in sdp.split_inclusive('\n') {
        if line.starts_with("a=candidate:")
            && let Some(at) = line.find(" generation ")
        {
            let rest = &line[at + " generation ".len()..];
            let end = rest.find(|c: char| c == ' ' || c == '\r' || c == '\n').unwrap_or(rest.len());
            out.push_str(&line[..at]);
            out.push_str(&rest[end..]);
        } else {
            out.push_str(line);
        }
    }
    out
}

/// Constrained Baseline when the SFU took it (see the offer), High only when it took nothing else.
fn pick_h264(rtc: &mut Rtc, mid: Mid) -> Result<(Pt, bool)> {
    let writer = rtc.writer(mid).context("no video writer")?;
    let h264: Vec<_> = writer
        .payload_params()
        .filter(|p| p.spec().codec == Codec::H264 && p.spec().format.packetization_mode == Some(1))
        .map(|p| (p.pt(), p.spec().format.profile_level_id.unwrap_or(0)))
        .collect();
    let profile = |id: u32| id >> 16;
    if let Some((pt, _)) = h264.iter().find(|(_, id)| profile(*id) == 0x42) {
        return Ok((*pt, false));
    }
    if let Some((pt, _)) = h264.iter().find(|(_, id)| profile(*id) == 0x64) {
        return Ok((*pt, true));
    }
    bail!("the SFU did not accept H.264 (offered {h264:?})")
}

#[allow(clippy::too_many_arguments)]
fn run(
    mut rtc: Rtc,
    socket: UdpSocket,
    local: SocketAddr,
    rx: mpsc::Receiver<Msg>,
    feedback: &Feedback,
    stop: &AtomicBool,
    (video_mid, video_pt): (Mid, Pt),
    audio: Option<(Mid, Pt)>,
    has_audio: bool,
) -> Result<String> {
    let started = Instant::now();
    let mut ever_connected = false;
    let audio_bps = if has_audio { AUDIO_BPS } else { 0 };
    let mut ceiling = 0;
    loop {
        let wanted = feedback.ceiling_bps.load(Ordering::Relaxed);
        if wanted != ceiling {
            ceiling = wanted;
            rtc.bwe().set_bitrate(Bitrate::bps(0), Bitrate::bps(ceiling + audio_bps));
        }
        let deadline = loop {
            match rtc.poll_output()? {
                Output::Timeout(at) => break at,
                Output::Transmit(t) => {
                    let _ = socket.send_to(&t.contents, t.destination);
                }
                Output::Event(event) => match event {
                    Event::Connected => {
                        ever_connected = true;
                        feedback.connected.store(true, Ordering::Release);
                        feedback.keyframe.store(true, Ordering::Release);
                    }
                    Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                        return Ok(if ever_connected { "the connection to the call dropped".into() } else { "could not reach the call over UDP".into() });
                    }
                    Event::KeyframeRequest(_) => feedback.keyframe.store(true, Ordering::Release),
                    Event::EgressBitrateEstimate(BweKind::Twcc { estimate, .. } | BweKind::Remb { estimate, .. }) => {
                        let estimate = estimate.as_u64();
                        feedback.estimate_bps.store(estimate, Ordering::Relaxed);
                        let video = (estimate.saturating_sub(audio_bps) * 9 / 10).clamp(MIN_VIDEO_BPS, ceiling.max(MIN_VIDEO_BPS));
                        feedback.video_bps.store(video, Ordering::Relaxed);
                    }
                    _ => {}
                },
            }
        };
        if stop.load(Ordering::Acquire) {
            return Ok("stopped".into());
        }
        if !ever_connected && started.elapsed() > Duration::from_secs(6) {
            return Ok("could not reach the call over UDP".into());
        }
        let wait = deadline.saturating_duration_since(Instant::now()).min(Duration::from_millis(100));
        let input = match rx.recv_timeout(wait) {
            Ok(Msg::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => return Ok("stopped".into()),
            Ok(Msg::Packet(data, source)) => {
                let Ok(contents) = data.as_slice().try_into() else { continue };
                rtc.handle_input(Input::Receive(Instant::now(), Receive { proto: Protocol::Udp, source, destination: local, contents }))?;
                continue;
            }
            Ok(Msg::Media(media)) => {
                if !ever_connected {
                    continue;
                }
                match media {
                    Media::Video { data, rtp_90k, captured } => {
                        let bytes = data.len() as u64;
                        if let Some(writer) = rtc.writer(video_mid) {
                            writer.write(video_pt, captured, MediaTime::new(rtp_90k, Frequency::NINETY_KHZ), data)?;
                            feedback.sent_frames.fetch_add(1, Ordering::Relaxed);
                            feedback.sent_bytes.fetch_add(bytes, Ordering::Relaxed);
                            feedback.capture_to_send_us.fetch_add(captured.elapsed().as_micros() as u64, Ordering::Relaxed);
                        }
                    }
                    Media::Audio { data, rtp_48k } => {
                        if let Some((mid, pt)) = audio
                            && let Some(writer) = rtc.writer(mid)
                        {
                            writer.write(pt, Instant::now(), MediaTime::new(rtp_48k, Frequency::FORTY_EIGHT_KHZ), data)?;
                        }
                    }
                }
                continue;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => Input::Timeout(Instant::now()),
        };
        rtc.handle_input(input)?;
    }
}
/// Whether UDP reaches the internet from here: a STUN binding request to `server`, retried at
/// 0, 400 and 1200 ms, answered within 2.5 s. Without UDP the publisher can't reach the SFU.
pub fn probe_udp(server: &str) -> Value {
    let started = Instant::now();
    let result = (|| -> Result<bool> {
        use std::net::ToSocketAddrs;
        let to = server.to_socket_addrs()?.find(SocketAddr::is_ipv4).context("no IPv4 address")?;
        let socket = UdpSocket::bind("0.0.0.0:0")?;
        let mut request = [0u8; 20];
        request[0..2].copy_from_slice(&1u16.to_be_bytes());
        request[4..8].copy_from_slice(&0x2112_A442u32.to_be_bytes());
        let seed = started.elapsed().as_nanos() as u64 ^ (std::process::id() as u64) << 32;
        request[8..16].copy_from_slice(&seed.to_be_bytes());
        request[16..20].copy_from_slice(&0x5374_656cu32.to_be_bytes());
        let mut buf = [0u8; 512];
        for at in [0u64, 400, 1200] {
            let wait = Duration::from_millis(at).saturating_sub(started.elapsed());
            std::thread::sleep(wait);
            socket.send_to(&request, to)?;
            let deadline = Instant::now() + Duration::from_millis(if at == 1200 { 1300 } else { 400 });
            while Instant::now() < deadline {
                socket.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1))))?;
                match socket.recv_from(&mut buf) {
                    Ok((n, _)) if n >= 20 && buf[0..2] == [0x01, 0x01] && buf[8..20] == request[8..20] => return Ok(true),
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
        }
        Ok(false)
    })();
    match result {
        Ok(udp) => json!({"t": "probe", "udp": udp, "ms": started.elapsed().as_millis() as u64}),
        Err(error) => json!({"t": "probe", "udp": false, "ms": started.elapsed().as_millis() as u64, "error": format!("{error:#}")}),
    }
}