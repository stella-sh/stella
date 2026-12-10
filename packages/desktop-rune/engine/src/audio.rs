use serde_json::{Value, json};

#[cfg(target_os = "macos")]
mod avplayer;
#[cfg(target_os = "macos")]
use avplayer as imp;

/// Whether any player is loaded.
pub use imp::active;

/// Stops every player a dead host generation started.
pub fn revoke() {
    imp::revoke();
}

pub fn command(cmd: &str, rid: Option<u64>, v: &Value) {
    imp::command(cmd, rid, v);
}

fn emit(id: &str, kind: &str, message: Option<String>) {
    let mut event = json!({ "t": "audio", "id": id, "kind": kind });
    if let Some(message) = message {
        event["message"] = message.into();
    }
    crate::windows::send_any_thread(event);
}

fn requested_device(v: &Value) -> Option<String> {
    v.as_str().filter(|d| !d.is_empty() && *d != "default").map(str::to_owned)
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{FromSample, SizedSample};
    use super::{emit, requested_device};
    use serde_json::{Value, json};
    use std::collections::{HashMap, VecDeque};
    use std::fs::File;
    use std::io::{Read, Seek, SeekFrom};
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};
    use symphonia::core::audio::SampleBuffer;
    use symphonia::core::codecs::{CODEC_TYPE_NULL, Decoder, DecoderOptions};
    use symphonia::core::errors::Error as DecodeError;
    use symphonia::core::formats::{FormatOptions, FormatReader};
    use symphonia::core::io::{MediaSource, MediaSourceStream};
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    const BUFFER_SECONDS: f32 = 0.5;
    const NULL_RATE: u32 = 48_000;
    const NULL_CHANNELS: u16 = 2;
    const TICK: Duration = Duration::from_millis(10);
    /// An output that reported an error and then asked for no audio this long is broken, not hiccuping: it is
    /// opened again. Backends report passing trouble through the same callback (ALSA's pulse and PipeWire plugins
    /// return POLLERR or a short write now and then, WASAPI a glitch) and keep playing; ending the sound there
    /// failed playbacks that would have carried on.
    const ERROR_STALL: Duration = Duration::from_millis(1500);
    /// An output that asks for no audio this long without any error has stalled silently (a server that went
    /// away under its client): opened again too, so the sound ends instead of hanging.
    const SILENT_STALL: Duration = Duration::from_secs(4);
    /// How many times one playback opens its output again before it fails with the backend's error.
    const MAX_REOPENS: u32 = 3;

    enum Control {
        Pause,
        Resume,
        Stop,
        Volume(f32),
        Output(Option<String>),
    }

    struct Player {
        token: u64,
        tx: Sender<Control>,
        feed: Option<Arc<Feed>>,
    }

    impl Player {
        fn stop(&self) {
            if let Some(feed) = &self.feed {
                feed.cancel();
            }
            let _ = self.tx.send(Control::Stop);
        }
    }

    static PLAYERS: Mutex<Option<HashMap<String, Player>>> = Mutex::new(None);

    pub fn active() -> bool {
        PLAYERS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|p| !p.is_empty())
    }
    static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

    pub fn revoke() {
        for (_, player) in players(std::mem::take) {
            player.stop();
        }
    }

    fn players<R>(f: impl FnOnce(&mut HashMap<String, Player>) -> R) -> R {
        let mut guard = PLAYERS.lock().unwrap_or_else(|e| e.into_inner());
        f(guard.get_or_insert_with(HashMap::new))
    }

    #[derive(Default)]
    struct Feed {
        state: Mutex<FeedState>,
        more: Condvar,
    }

    #[derive(Default)]
    struct FeedState {
        bytes: VecDeque<u8>,
        ended: bool,
        cancelled: bool,
    }

    impl Feed {
        fn update(&self, f: impl FnOnce(&mut FeedState)) {
            f(&mut self.state.lock().unwrap_or_else(|e| e.into_inner()));
            self.more.notify_all();
        }

        fn push(&self, bytes: &[u8]) {
            self.update(|s| s.bytes.extend(bytes));
        }

        fn end(&self) {
            self.update(|s| s.ended = true);
        }

        fn cancel(&self) {
            self.update(|s| s.cancelled = true);
        }
    }

    struct FeedReader(Arc<Feed>);

    impl Read for FeedReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if buf.is_empty() {
                return Ok(0);
            }
            let mut state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if state.cancelled {
                    return Ok(0);
                }
                if !state.bytes.is_empty() {
                    let n = buf.len().min(state.bytes.len());
                    for (slot, byte) in buf.iter_mut().zip(state.bytes.drain(..n)) {
                        *slot = byte;
                    }
                    return Ok(n);
                }
                if state.ended {
                    return Ok(0);
                }
                state = self.0.more.wait(state).unwrap_or_else(|e| e.into_inner());
            }
        }
    }

    impl Seek for FeedReader {
        fn seek(&mut self, _: SeekFrom) -> std::io::Result<u64> {
            Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "a stream can't seek"))
        }
    }

    impl MediaSource for FeedReader {
        fn is_seekable(&self) -> bool {
            false
        }

        fn byte_len(&self) -> Option<u64> {
            None
        }
    }

    enum Input {
        File(String),
        Stream { feed: Arc<Feed>, format: Option<String> },
    }

    pub fn command(cmd: &str, rid: Option<u64>, v: &Value) {
        match cmd {
            "audio.play" => play(rid, v),
            "audio.feed" => feed(rid, v),
            "audio.control" => control(rid, v),
            "audio.devices" => crate::engine::reply(rid, Ok(devices())),
            _ => crate::engine::reply(rid, Err(format!("{cmd}: unknown audio command"))),
        }
    }

    fn play(rid: Option<u64>, v: &Value) {
        let Some(id) = v["id"].as_str() else {
            return crate::engine::reply(rid, Err("audio.play needs id".into()));
        };
        let input = if v["stream"].as_bool() == Some(true) {
            Input::Stream { feed: Arc::new(Feed::default()), format: v["format"].as_str().map(str::to_owned) }
        } else if let Some(path) = v["path"].as_str() {
            Input::File(path.to_owned())
        } else {
            return crate::engine::reply(rid, Err("audio.play needs a path or stream: true".into()));
        };
        let id = id.to_owned();
        let volume = v["volume"].as_f64().unwrap_or(1.0).clamp(0.0, 1.0) as f32;
        let device = requested_device(&v["device"]);
        let (tx, rx) = mpsc::channel();
        let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
        let feed = match &input {
            Input::Stream { feed, .. } => Some(feed.clone()),
            Input::File(_) => None,
        };
        if let Some(previous) = players(|p| p.insert(id.clone(), Player { token, tx, feed })) {
            previous.stop();
        }
        let thread_id = id.clone();
        let spawned = std::thread::Builder::new()
            .name(format!("audio-{id}"))
            .spawn(move || run(thread_id, token, input, volume, device, rid, rx));
        if let Err(e) = spawned {
            players(|p| p.remove(&id));
            crate::engine::reply(rid, Err(format!("audio thread: {e}")));
        }
    }

    fn feed(rid: Option<u64>, v: &Value) {
        let Some(id) = v["id"].as_str() else {
            return crate::engine::reply(rid, Err("audio.feed needs id".into()));
        };
        let Some(feed) = players(|p| p.get(id).and_then(|player| player.feed.clone())) else {
            return crate::engine::reply(rid, Err(format!("audio.feed: no stream {id}")));
        };
        if let Some(blob) = v["blob"].as_u64() {
            let Some(bytes) = crate::engine::read(|e| e.blobs.get(&(blob as u32)).cloned()) else {
                return crate::engine::reply(rid, Err("audio.feed: no such blob".into()));
            };
            feed.push(&bytes);
        }
        if v["end"].as_bool() == Some(true) {
            feed.end();
        }
        crate::engine::reply(rid, Ok(json!({ "ok": true })));
    }

    fn control(rid: Option<u64>, v: &Value) {
        let Some(id) = v["id"].as_str() else {
            return crate::engine::reply(rid, Err("audio.control needs id".into()));
        };
        let message = match v["op"].as_str().unwrap_or("") {
            "pause" => Control::Pause,
            "resume" => Control::Resume,
            "stop" => Control::Stop,
            "volume" => Control::Volume(v["value"].as_f64().unwrap_or(1.0).clamp(0.0, 1.0) as f32),
            "output" => {
                let device = requested_device(&v["value"]);
                if let Some(name) = &device
                    && find_output(name).is_none()
                {
                    return crate::engine::reply(rid, Err(format!("Requested device not found: {name}")));
                }
                Control::Output(device)
            }
            op => return crate::engine::reply(rid, Err(format!("audio.control: unknown op {op}"))),
        };
        let sent = players(|p| {
            p.get(id).map(|player| {
                if matches!(message, Control::Stop) {
                    if let Some(feed) = &player.feed {
                        feed.cancel();
                    }
                }
                player.tx.send(message).is_ok()
            })
        })
        .unwrap_or(false);
        crate::engine::reply(rid, Ok(json!({ "playing": sent })));
    }

    fn group_of(name: &str) -> String {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for b in name.bytes() {
            h = (h ^ b as u64).wrapping_mul(0x100_0000_01b3);
        }
        format!("{h:016x}")
    }

    fn devices() -> Value {
        let host = cpal::default_host();
        let mut out = Vec::new();
        let kinds: [(&str, Option<cpal::Device>, Vec<cpal::Device>); 2] = [
            ("audioinput", host.default_input_device(), host.input_devices().map(|d| d.collect()).unwrap_or_default()),
            ("audiooutput", host.default_output_device(), host.output_devices().map(|d| d.collect()).unwrap_or_default()),
        ];
        for (kind, default, all) in kinds {
            if let Some(name) = default.and_then(|d| d.name().ok()) {
                out.push(json!({ "deviceId": "default", "kind": kind, "label": format!("Default - {name}"), "groupId": group_of(&name) }));
            }
            for name in all.iter().filter_map(|d| d.name().ok()) {
                out.push(json!({ "deviceId": name, "kind": kind, "label": name, "groupId": group_of(&name) }));
            }
        }
        Value::Array(out)
    }

    fn find_output(name: &str) -> Option<cpal::Device> {
        cpal::default_host()
            .output_devices()
            .ok()?
            .find(|d| d.name().map(|n| n == name).unwrap_or(false))
    }

    struct Shared {
        samples: Mutex<VecDeque<f32>>,
        volume: AtomicU32,
        paused: AtomicBool,
        /// Callbacks the output has made: the player watches it to tell a hiccup from a broken output.
        pulls: AtomicU64,
        health: Mutex<Health>,
    }

    #[derive(Default)]
    struct Health {
        errors: u32,
        lost: bool,
        last: Option<String>,
    }

    impl Shared {
        fn volume(&self) -> f32 {
            f32::from_bits(self.volume.load(Ordering::Relaxed))
        }

        fn stream_error(&self, output: &str, error: cpal::StreamError) {
            let text = error.to_string();
            let mut health = self.health.lock().unwrap_or_else(|e| e.into_inner());
            health.errors = health.errors.saturating_add(1);
            health.lost |= matches!(error, cpal::StreamError::DeviceNotAvailable);
            if health.errors <= 3 {
                eprintln!("stella-engine: audio output {output:?}: {text}");
            }
            health.last = Some(text);
        }

        fn pull(&self, out: &mut [f32]) {
            self.pulls.fetch_add(1, Ordering::Relaxed);
            if self.paused.load(Ordering::Relaxed) {
                out.fill(0.0);
                return;
            }
            let volume = self.volume();
            let mut samples = self.samples.lock().unwrap_or_else(|e| e.into_inner());
            for slot in out.iter_mut() {
                *slot = samples.pop_front().unwrap_or(0.0) * volume;
            }
        }
    }

    /// `live` is cleared when a playback moves on from an output: it then neither takes samples nor reports errors.
    enum Output {
        Device { _stream: cpal::Stream, name: String, live: Arc<AtomicBool> },
        Null { live: Arc<AtomicBool> },
    }

    impl Output {
        fn label(&self) -> String {
            match self {
                Output::Device { name, .. } => name.clone(),
                Output::Null { .. } => "silent output".into(),
            }
        }

        fn retire(&self) {
            let (Output::Device { live, .. } | Output::Null { live }) = self;
            live.store(false, Ordering::Relaxed);
        }
    }

    impl Drop for Output {
        fn drop(&mut self) {
            self.retire();
        }
    }

    struct Opened {
        output: Output,
        rate: u32,
        channels: u16,
    }

    fn open_output(device: Option<&str>, shared: &Arc<Shared>) -> Result<Opened, String> {
        let chosen = match device {
            Some(name) => Some(find_output(name).ok_or_else(|| format!("Requested device not found: {name}"))?),
            None => cpal::default_host().default_output_device(),
        };
        if let Some(output) = chosen {
            match open_device(&output, shared) {
                Ok(opened) => return Ok(opened),
                Err(e) if device.is_some() => return Err(e),
                Err(e) => eprintln!("stella-engine: audio output unavailable ({e}); playing silently"),
            }
        }
        Ok(open_null(shared))
    }

    fn device_name(device: &cpal::Device) -> String {
        device.name().unwrap_or_default()
    }

    fn open_device(device: &cpal::Device, shared: &Arc<Shared>) -> Result<Opened, String> {
        let supported = device.default_output_config().map_err(|e| e.to_string())?;
        let config: cpal::StreamConfig = supported.config();
        let live = Arc::new(AtomicBool::new(true));
        let stream = match supported.sample_format() {
            cpal::SampleFormat::F32 => build::<f32>(device, &config, shared, &live),
            cpal::SampleFormat::I16 => build::<i16>(device, &config, shared, &live),
            cpal::SampleFormat::U16 => build::<u16>(device, &config, shared, &live),
            cpal::SampleFormat::I32 => build::<i32>(device, &config, shared, &live),
            cpal::SampleFormat::U8 => build::<u8>(device, &config, shared, &live),
            other => return Err(format!("unsupported output sample format {other:?}")),
        }?;
        stream.play().map_err(|e| e.to_string())?;
        Ok(Opened {
            output: Output::Device { _stream: stream, name: device_name(device), live },
            rate: config.sample_rate.0,
            channels: config.channels,
        })
    }

    fn build<T: SizedSample + FromSample<f32>>(
        device: &cpal::Device,
        config: &cpal::StreamConfig,
        shared: &Arc<Shared>,
        live: &Arc<AtomicBool>,
    ) -> Result<cpal::Stream, String> {
        let data = shared.clone();
        let errors = shared.clone();
        let (pulling, reporting) = (live.clone(), live.clone());
        let name = device_name(device);
        let mut scratch: Vec<f32> = Vec::new();
        device
            .build_output_stream(
                config,
                move |out: &mut [T], _| {
                    scratch.resize(out.len(), 0.0);
                    if pulling.load(Ordering::Relaxed) {
                        data.pull(&mut scratch);
                    } else {
                        scratch.fill(0.0);
                    }
                    for (slot, sample) in out.iter_mut().zip(&scratch) {
                        *slot = T::from_sample(*sample);
                    }
                },
                move |e| {
                    if reporting.load(Ordering::Relaxed) {
                        errors.stream_error(&name, e);
                    }
                },
                None,
            )
            .map_err(|e| e.to_string())
    }

    fn open_null(shared: &Arc<Shared>) -> Opened {
        let live = Arc::new(AtomicBool::new(true));
        let flag = live.clone();
        let data = shared.clone();
        std::thread::spawn(move || {
            let per_second = (NULL_RATE * NULL_CHANNELS as u32) as f64;
            let mut last = Instant::now();
            let mut owed = 0.0f64;
            let mut scratch = Vec::new();
            while flag.load(Ordering::Relaxed) {
                std::thread::sleep(TICK);
                let now = Instant::now();
                owed += now.duration_since(last).as_secs_f64() * per_second;
                last = now;
                let whole = (owed as usize) / NULL_CHANNELS as usize * NULL_CHANNELS as usize;
                owed -= whole as f64;
                scratch.resize(whole, 0.0);
                data.pull(&mut scratch);
            }
        });
        Opened { output: Output::Null { live }, rate: NULL_RATE, channels: NULL_CHANNELS }
    }

    struct Source {
        format: Box<dyn FormatReader>,
        decoder: Box<dyn Decoder>,
        track: u32,
        rate: u32,
        channels: usize,
        duration: Option<f64>,
    }

    fn open_source(input: &Input) -> Result<Source, String> {
        let mut hint = Hint::new();
        let source: Box<dyn MediaSource> = match input {
            Input::File(path) => {
                if let Some(ext) = Path::new(path).extension().and_then(|e| e.to_str()) {
                    hint.with_extension(ext);
                }
                Box::new(File::open(path).map_err(|e| format!("{path}: {e}"))?)
            }
            Input::Stream { feed, format } => {
                if let Some(format) = format {
                    hint.with_extension(format);
                }
                Box::new(FeedReader(feed.clone()))
            }
        };
        let stream = MediaSourceStream::new(source, Default::default());
        let probed = symphonia::default::get_probe()
            .format(&hint, stream, &FormatOptions::default(), &MetadataOptions::default())
            .map_err(|e| format!("unsupported audio: {e}"))?;
        let format = probed.format;
        let track = format
            .tracks()
            .iter()
            .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
            .ok_or("no audio track")?;
        let params = &track.codec_params;
        let rate = params.sample_rate.ok_or("unknown sample rate")?;
        let channels = params.channels.map(|c| c.count()).unwrap_or(2).max(1);
        let duration = params.n_frames.map(|n| n as f64 / rate as f64);
        let decoder = symphonia::default::get_codecs()
            .make(params, &DecoderOptions::default())
            .map_err(|e| format!("unsupported codec: {e}"))?;
        let track = track.id;
        Ok(Source { format, decoder, track, rate, channels, duration })
    }

    impl Source {
        fn next(&mut self) -> Result<Option<(Vec<f32>, usize)>, String> {
            loop {
                let packet = match self.format.next_packet() {
                    Ok(packet) => packet,
                    Err(DecodeError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
                    Err(DecodeError::ResetRequired) => return Ok(None),
                    Err(e) => return Err(e.to_string()),
                };
                if packet.track_id() != self.track {
                    continue;
                }
                match self.decoder.decode(&packet) {
                    Ok(decoded) => {
                        let spec = *decoded.spec();
                        let mut buffer = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
                        buffer.copy_interleaved_ref(decoded);
                        return Ok(Some((buffer.samples().to_vec(), spec.channels.count().max(1))));
                    }
                    Err(DecodeError::DecodeError(_)) => continue,
                    Err(e) => return Err(e.to_string()),
                }
            }
        }
    }

    struct Converter {
        from_rate: u32,
        to_rate: u32,
        to_channels: usize,
        pending: Vec<f32>,
        pending_channels: usize,
        position: f64,
    }

    impl Converter {
        fn new(from_rate: u32, from_channels: usize, to_rate: u32, to_channels: u16) -> Self {
            Converter { from_rate, to_rate, to_channels: to_channels as usize, pending: Vec::new(), pending_channels: from_channels, position: 0.0 }
        }

        fn retarget(&mut self, to_rate: u32, to_channels: u16) {
            self.to_rate = to_rate;
            self.to_channels = to_channels as usize;
        }

        fn map(&self, frame: &[f32], out: &mut VecDeque<f32>) {
            let n = frame.len();
            for c in 0..self.to_channels {
                let sample = if n == 1 {
                    frame[0]
                } else if self.to_channels == 1 {
                    frame.iter().sum::<f32>() / n as f32
                } else if c < n {
                    frame[c]
                } else {
                    0.0
                };
                out.push_back(sample);
            }
        }

        fn push(&mut self, samples: &[f32], channels: usize, out: &mut VecDeque<f32>) {
            if channels != self.pending_channels {
                self.pending.clear();
                self.position = 0.0;
                self.pending_channels = channels;
            }
            self.pending.extend_from_slice(samples);
            self.drain(out, false);
        }

        fn finish(&mut self, out: &mut VecDeque<f32>) {
            self.drain(out, true);
        }

        fn drain(&mut self, out: &mut VecDeque<f32>, last: bool) {
            let ch = self.pending_channels;
            let frames = self.pending.len() / ch;
            let step = self.from_rate as f64 / self.to_rate as f64;
            let mut frame = vec![0.0f32; ch];
            loop {
                let i = self.position.floor() as usize;
                if i + 1 >= frames && !(last && i < frames) {
                    break;
                }
                let t = (self.position - i as f64) as f32;
                for c in 0..ch {
                    let a = self.pending[i * ch + c];
                    let b = if i + 1 < frames { self.pending[(i + 1) * ch + c] } else { a };
                    frame[c] = a + (b - a) * t;
                }
                self.map(&frame, out);
                self.position += step;
            }
            let used = (self.position.floor() as usize).min(frames);
            self.pending.drain(..used * ch);
            self.position -= used as f64;
        }
    }

    fn run(id: String, token: u64, input: Input, volume: f32, device: Option<String>, rid: Option<u64>, rx: Receiver<Control>) {
        // Every output this playback opened is dropped only after its end is sent: a backend stuck in its
        // stream thread (dropping a cpal stream joins it) must not hold the end back.
        let mut outputs = Vec::new();
        let result = play_until_done(&input, volume, device, rid, &rx, &mut outputs);
        players(|p| {
            if p.get(&id).is_some_and(|player| player.token == token) {
                p.remove(&id);
            }
        });
        match result {
            Ok(Finish::Ended) => emit(&id, "ended", None),
            Ok(Finish::Stopped) => {}
            Err(e) => {
                eprintln!("stella-engine: audio {id}: {e}");
                emit(&id, "error", Some(e))
            }
        }
        drop(outputs);
    }

    enum Finish {
        Ended,
        Stopped,
    }

    /// Opens the output and keeps it in `outputs`; returns its rate and channels.
    fn open_into(device: Option<&str>, shared: &Arc<Shared>, outputs: &mut Vec<Output>) -> Result<(u32, u16), String> {
        let Opened { output, rate, channels } = open_output(device, shared)?;
        outputs.push(output);
        Ok((rate, channels))
    }

    fn play_until_done(
        input: &Input,
        volume: f32,
        mut device: Option<String>,
        rid: Option<u64>,
        rx: &Receiver<Control>,
        outputs: &mut Vec<Output>,
    ) -> Result<Finish, String> {
        let mut source = match open_source(input) {
            Ok(source) => source,
            Err(e) => {
                eprintln!("stella-engine: audio source: {e}");
                crate::engine::reply_any_thread(rid, Err(e));
                return Ok(Finish::Stopped);
            }
        };
        let shared = Arc::new(Shared {
            samples: Mutex::new(VecDeque::new()),
            volume: AtomicU32::new(volume.to_bits()),
            paused: AtomicBool::new(false),
            pulls: AtomicU64::new(0),
            health: Mutex::new(Health::default()),
        });
        let (mut rate, mut channels) = match open_into(device.as_deref(), &shared, outputs) {
            Ok(opened) => opened,
            Err(e) => {
                eprintln!("stella-engine: audio output: {e}");
                crate::engine::reply_any_thread(rid, Err(e));
                return Ok(Finish::Stopped);
            }
        };
        let mut converter = Converter::new(source.rate, source.channels, rate, channels);
        let device_label = match outputs.last() {
            Some(Output::Device { name, .. }) => Value::from(name.clone()),
            _ => Value::Null,
        };
        let mut first = VecDeque::new();
        let mut decoded_all = false;
        while first.is_empty() && !decoded_all {
            match source.next() {
                Ok(Some((samples, channels))) => converter.push(&samples, channels, &mut first),
                Ok(None) => {
                    converter.finish(&mut first);
                    decoded_all = true;
                }
                Err(e) => {
                    eprintln!("stella-engine: audio decode: {e}");
                    crate::engine::reply_any_thread(rid, Err(e));
                    return Ok(Finish::Stopped);
                }
            }
        }
        if first.is_empty() {
            crate::engine::reply_any_thread(rid, Err("no audio in the source".into()));
            return Ok(Finish::Stopped);
        }
        shared.samples.lock().unwrap_or_else(|e| e.into_inner()).extend(first);
        crate::engine::reply_any_thread(
            rid,
            Ok(json!({ "device": device_label, "sampleRate": rate, "channels": channels, "duration": source.duration })),
        );
        let mut seen_pulls = shared.pulls.load(Ordering::Relaxed);
        let mut progress_at = Instant::now();
        let mut reopens = 0u32;
        loop {
            let target = (rate as f32 * channels as f32 * BUFFER_SECONDS) as usize;
            while !decoded_all && shared.samples.lock().unwrap_or_else(|e| e.into_inner()).len() < target {
                let mut converted = VecDeque::new();
                match source.next()? {
                    Some((samples, channels)) => converter.push(&samples, channels, &mut converted),
                    None => {
                        converter.finish(&mut converted);
                        decoded_all = true;
                    }
                }
                shared.samples.lock().unwrap_or_else(|e| e.into_inner()).extend(converted);
            }
            let mut reopen: Option<String> = None;
            match rx.recv_timeout(TICK) {
                Ok(Control::Stop) | Err(RecvTimeoutError::Disconnected) => return Ok(Finish::Stopped),
                Ok(Control::Pause) => shared.paused.store(true, Ordering::Relaxed),
                Ok(Control::Resume) => shared.paused.store(false, Ordering::Relaxed),
                Ok(Control::Volume(v)) => shared.volume.store(v.to_bits(), Ordering::Relaxed),
                Ok(Control::Output(next)) => {
                    device = next;
                    reopen = Some(String::new());
                }
                Err(RecvTimeoutError::Timeout) => {}
            }
            let pulls = shared.pulls.load(Ordering::Relaxed);
            if pulls != seen_pulls {
                seen_pulls = pulls;
                progress_at = Instant::now();
            }
            if reopen.is_none() {
                let health = shared.health.lock().unwrap_or_else(|e| e.into_inner());
                let last = health.last.clone().unwrap_or_default();
                let idle = progress_at.elapsed();
                reopen = if health.lost {
                    Some(format!("the device went away ({last})"))
                } else if health.errors > 0 && idle >= ERROR_STALL {
                    Some(format!("it stopped after an error ({last})"))
                } else if idle >= SILENT_STALL {
                    Some(format!("it asked for no audio in {} s", idle.as_secs()))
                } else {
                    None
                };
                if let Some(why) = &reopen {
                    let label = outputs.last().map(Output::label).unwrap_or_default();
                    if reopens == MAX_REOPENS {
                        return Err(format!("audio output {label:?} failed: {why}"));
                    }
                    reopens += 1;
                    eprintln!("stella-engine: audio output {label:?}: {why}; opening it again ({reopens}/{MAX_REOPENS})");
                }
            }
            if reopen.is_some() {
                // Only the newest output plays; the ones before it are dropped when this playback ends.
                if let Some(previous) = outputs.last() {
                    previous.retire();
                }
                *shared.health.lock().unwrap_or_else(|e| e.into_inner()) = Health::default();
                let (next_rate, next_channels) = open_into(device.as_deref(), &shared, outputs)?;
                if next_rate != rate || next_channels != channels {
                    shared.samples.lock().unwrap_or_else(|e| e.into_inner()).clear();
                    converter.retarget(next_rate, next_channels);
                    rate = next_rate;
                    channels = next_channels;
                }
                seen_pulls = shared.pulls.load(Ordering::Relaxed);
                progress_at = Instant::now();
            }
            if decoded_all && shared.samples.lock().unwrap_or_else(|e| e.into_inner()).is_empty() {
                std::thread::sleep(Duration::from_millis(60));
                return Ok(Finish::Ended);
            }
        }
    }
}
