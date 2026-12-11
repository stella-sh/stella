//! "Hey Stella": the wake word listens on the default microphone in the engine, on every
//! platform, and tells the host only when it hears it (`wake/`, a stage-1 streaming Conformer
//! and a stage-2 verifier). Audio never leaves this thread.
//!
//! - `wake.start {gen, stage1, stage2, testMic?}`: loads the two model files and listens until its
//!   stop; any other listener stops first. A test copy's stand-in microphone (`testMic`, its
//!   `RUNE_TEST_MIC`: `silence` or a 16 kHz mono 16-bit WAV, played once in real time) takes the
//!   device's place, so a copy never opens a real microphone.
//! - `wake.stop {gen}`
//!
//! Events: `{t:"wake", gen, kind:"listening", device, isa}` each time an input opens,
//! `{kind:"wake", score}` when it hears "Hey Stella", `{kind:"failed", message}` when it can't
//! load or the input fails (it keeps trying the input), `{kind:"ended"}` after its stop.
//!
//! The input follows the system's default microphone: a different default, or one that fails,
//! is reopened within a few seconds. It doesn't share `mic.rs`'s capture: that one is held only
//! while a dictation runs, this one the whole time the wake word is on.

use serde_json::Value;

pub fn command(cmd: &str, rid: Option<u64>, v: &Value) {
    imp::command(cmd, v);
    crate::engine::reply(rid, Ok(Value::Null));
}

mod imp {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{FromSample, SampleFormat, SizedSample};
    use serde_json::{Value, json};
    use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use stella_wake::{Detector, DetectorConfig, Resampler};

    /// How often the thread takes what the device delivered.
    const TICK: Duration = Duration::from_millis(80);
    /// How often it checks the default input is still the one it has open.
    const DEVICE_CHECK: Duration = Duration::from_secs(3);
    /// How long after a failed open it tries again.
    const REOPEN_AFTER: Duration = Duration::from_secs(3);
    /// Two seconds at 48 kHz: a thread held up (stage 2, a busy machine) loses audio, not memory.
    const MAX_PENDING: usize = 96_000;

    static CURRENT: Mutex<Option<(u64, Sender<()>)>> = Mutex::new(None);
    /// Held by the one worker that may load models and hold an input: a replacement waits for its
    /// predecessor (told to stop as it was replaced) to let go of the device, so quick off/on or
    /// pause/resume never stacks loads or opens two inputs.
    static WORKER: Mutex<()> = Mutex::new(());

    pub fn command(cmd: &str, v: &Value) {
        let Some(generation) = v["gen"].as_u64() else { return };
        match cmd {
            "wake.start" => {
                let stage1 = v["stage1"].as_str().unwrap_or_default().to_string();
                let stage2 = v["stage2"].as_str().unwrap_or_default().to_string();
                let test = v["testMic"].as_str().filter(|t| !t.is_empty()).map(str::to_string);
                start(generation, stage1, stage2, test);
            }
            "wake.stop" => {
                let current = CURRENT.lock().unwrap_or_else(|e| e.into_inner()).take_if(|(g, _)| *g == generation);
                if let Some((_, stop)) = current {
                    let _ = stop.send(());
                }
            }
            _ => {}
        }
    }

    fn emit(generation: u64, mut event: Value) {
        event["t"] = "wake".into();
        event["gen"] = generation.into();
        crate::windows::send_any_thread(event);
    }

    fn start(generation: u64, stage1: String, stage2: String, test: Option<String>) {
        let (stop, stopped) = mpsc::channel();
        if let Some((_, previous)) = CURRENT.lock().unwrap_or_else(|e| e.into_inner()).replace((generation, stop)) {
            let _ = previous.send(());
        }
        let spawned = std::thread::Builder::new().name("stella-wake".into()).spawn(move || {
            let _worker = WORKER.lock().unwrap_or_else(|e| e.into_inner());
            // Stopped (or replaced) while waiting its turn: nothing to load.
            if stopped.try_recv().is_ok() || CURRENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_none_or(|(g, _)| *g != generation) {
                return emit(generation, json!({ "kind": "ended" }));
            }
            let detector = std::fs::read(&stage1)
                .and_then(|one| std::fs::read(&stage2).map(|two| (one, two)))
                .map_err(|e| format!("The wake word model could not be read: {e}"))
                .and_then(|(one, two)| Detector::new(&one, &two, DetectorConfig::default()).map_err(|e| format!("The wake word model is damaged: {e}")));
            match detector {
                Ok(detector) => match test {
                    Some(test) => listen_test(generation, detector, stopped, &test),
                    None => listen(generation, detector, stopped),
                },
                Err(message) => {
                    CURRENT.lock().unwrap_or_else(|e| e.into_inner()).take_if(|(g, _)| *g == generation);
                    emit(generation, json!({ "kind": "failed", "message": message }));
                }
            }
        });
        if let Err(e) = spawned {
            CURRENT.lock().unwrap_or_else(|e| e.into_inner()).take_if(|(g, _)| *g == generation);
            emit(generation, json!({ "kind": "failed", "message": format!("wake word thread: {e}") }));
        }
    }

    /// What the device's callback hands the thread: mono samples at the device's rate.
    #[derive(Default)]
    struct Shared {
        pending: Mutex<Vec<f32>>,
        failed: Mutex<Option<String>>,
    }

    struct Input {
        stream: cpal::Stream,
        shared: Arc<Shared>,
        name: String,
        resampler: Resampler,
    }

    fn listen(generation: u64, mut detector: Detector, stopped: Receiver<()>) {
        let mut input: Option<Input> = None;
        let mut next_open = Instant::now();
        let mut next_check = Instant::now() + DEVICE_CHECK;
        // A failure is said once until the input works again.
        let mut reported = false;
        let mut samples = Vec::new();
        let mut resampled = Vec::new();
        loop {
            match stopped.recv_timeout(TICK) {
                Err(RecvTimeoutError::Timeout) => {}
                _ => break,
            }
            if input.is_none() && Instant::now() >= next_open {
                match open() {
                    Ok(opened) => {
                        detector.reset();
                        emit(generation, json!({ "kind": "listening", "device": opened.name, "isa": detector.isa() }));
                        reported = false;
                        input = Some(opened);
                    }
                    Err(message) => {
                        if !reported {
                            reported = true;
                            emit(generation, json!({ "kind": "failed", "message": message }));
                        }
                        next_open = Instant::now() + REOPEN_AFTER;
                    }
                }
                next_check = Instant::now() + DEVICE_CHECK;
            }
            let Some(current) = input.as_mut() else { continue };
            let failure = current.shared.failed.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(message) = failure {
                input = None;
                if !reported {
                    reported = true;
                    emit(generation, json!({ "kind": "failed", "message": message }));
                }
                next_open = Instant::now() + REOPEN_AFTER;
                continue;
            }
            samples.clear();
            std::mem::swap(&mut samples, &mut *current.shared.pending.lock().unwrap_or_else(|e| e.into_inner()));
            resampled.clear();
            current.resampler.push(&samples, &mut resampled);
            if let Some(wake) = detector.push(&resampled) {
                emit(generation, json!({ "kind": "wake", "score": wake.score }));
            }
            if Instant::now() >= next_check {
                next_check = Instant::now() + DEVICE_CHECK;
                let default = cpal::default_host().default_input_device().and_then(|d| d.name().ok());
                if default.as_deref() != Some(current.name.as_str()) {
                    // A new default (or none): reopen on the next tick.
                    input = None;
                    next_open = Instant::now();
                }
            }
        }
        drop(input);
        emit(generation, json!({ "kind": "ended" }));
    }

    /// A test copy's stand-in: the file once in real time, then silence; never a device.
    fn listen_test(generation: u64, mut detector: Detector, stopped: Receiver<()>, test: &str) {
        let samples = if test == "silence" {
            Ok(Vec::new())
        } else {
            std::fs::read(test).map_err(|e| e.to_string()).and_then(|wav| wav_samples(&wav))
        };
        let samples = match samples {
            Ok(samples) => samples,
            Err(message) => {
                CURRENT.lock().unwrap_or_else(|e| e.into_inner()).take_if(|(g, _)| *g == generation);
                return emit(generation, json!({ "kind": "failed", "message": format!("{test}: {message}") }));
            }
        };
        emit(generation, json!({ "kind": "listening", "device": "test microphone", "isa": detector.isa() }));
        let started = Instant::now();
        let mut fed = 0usize;
        let silence = vec![0.0f32; 16_000];
        while let Err(RecvTimeoutError::Timeout) = stopped.recv_timeout(TICK) {
            // Like a microphone, time goes on after the file ends: silence, so a phrase that ends
            // the file still gets the steps after it that stage 2 waits for.
            let due = (started.elapsed().as_secs_f64() * stella_wake::SAMPLE_RATE as f64) as usize;
            while due > fed {
                let part = if fed < samples.len() { &samples[fed..due.min(samples.len())] } else { &silence[..(due - fed).min(silence.len())] };
                fed += part.len();
                if let Some(wake) = detector.push(part) {
                    emit(generation, json!({ "kind": "wake", "score": wake.score }));
                }
            }
        }
        emit(generation, json!({ "kind": "ended" }));
    }

    /// The samples of a 16 kHz mono 16-bit WAV file.
    fn wav_samples(wav: &[u8]) -> Result<Vec<f32>, String> {
        if wav.len() < 12 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
            return Err("not a WAV file".into());
        }
        let mut offset = 12;
        let mut format = None;
        while offset + 8 <= wav.len() {
            let size = u32::from_le_bytes([wav[offset + 4], wav[offset + 5], wav[offset + 6], wav[offset + 7]]) as usize;
            let body = &wav[offset + 8..(offset + 8 + size).min(wav.len())];
            match &wav[offset..offset + 4] {
                b"fmt " if body.len() >= 16 => {
                    format = Some((u16::from_le_bytes([body[2], body[3]]), u32::from_le_bytes([body[4], body[5], body[6], body[7]]), u16::from_le_bytes([body[14], body[15]])));
                }
                b"data" => {
                    if format != Some((1, stella_wake::SAMPLE_RATE, 16)) {
                        return Err("must be 16 kHz mono 16-bit PCM".into());
                    }
                    return Ok(body.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect());
                }
                _ => {}
            }
            offset += 8 + size + (size & 1);
        }
        Err("no audio data".into())
    }

    fn open() -> Result<Input, String> {
        let device = cpal::default_host().default_input_device().ok_or("No microphone is connected.")?;
        let name = device.name().unwrap_or_default();
        let supported = device.default_input_config().map_err(|e| format!("The microphone could not be opened: {e}"))?;
        let format = supported.sample_format();
        let config: cpal::StreamConfig = supported.into();
        let shared = Arc::new(Shared::default());
        let stream = match format {
            SampleFormat::F32 => build::<f32>(&device, &config, shared.clone()),
            SampleFormat::I16 => build::<i16>(&device, &config, shared.clone()),
            SampleFormat::U16 => build::<u16>(&device, &config, shared.clone()),
            SampleFormat::I32 => build::<i32>(&device, &config, shared.clone()),
            SampleFormat::U8 => build::<u8>(&device, &config, shared.clone()),
            other => return Err(format!("The microphone's sample format {other} isn't supported.")),
        }
        .map_err(|e| format!("The microphone could not be opened: {e}"))?;
        stream.play().map_err(|e| format!("The microphone could not start: {e}"))?;
        Ok(Input { stream, shared, name, resampler: Resampler::new(config.sample_rate.0) })
    }

    fn build<T: SizedSample + Send + 'static>(device: &cpal::Device, config: &cpal::StreamConfig, shared: Arc<Shared>) -> Result<cpal::Stream, cpal::BuildStreamError>
    where
        f32: FromSample<T>,
    {
        let channels = config.channels.max(1) as usize;
        let errors = shared.clone();
        device.build_input_stream(
            config,
            move |data: &[T], _: &cpal::InputCallbackInfo| {
                let mut pending = shared.pending.lock().unwrap_or_else(|e| e.into_inner());
                if pending.len() + data.len() / channels > MAX_PENDING {
                    return;
                }
                for frame in data.chunks(channels) {
                    let sum: f32 = frame.iter().map(|s| s.to_sample::<f32>()).sum();
                    pending.push(sum / frame.len() as f32);
                }
            },
            move |e| {
                errors.failed.lock().unwrap_or_else(|x| x.into_inner()).get_or_insert_with(|| format!("The microphone stopped: {e}"));
            },
            None,
        )
    }

    impl Drop for Input {
        fn drop(&mut self) {
            let _ = self.stream.pause();
        }
    }
}