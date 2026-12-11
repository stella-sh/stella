//! CPU and memory of the "Hey Stella" cascade as Stella runs it, on one thread:
//! `cargo run --release --example bench -- <stage1.stwk> <stage2.stwk> <speech.f32> [<wav>...]`
//! `speech.f32` is 16 kHz mono little-endian f32 (continuous speech, for false wakes and
//! stage-2 traffic); a quiet room (white noise at -60 dBFS) is made here. Each WAV (16 kHz mono
//! 16-bit) is fed with a second of silence around it and should wake.

use std::time::Instant;
use stella_wake::{Detector, DetectorConfig, STEP_SAMPLES};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let empty = peak_rss_mb();
    // As the engine does: read the files, build the detector, let the file bytes go.
    let t = Instant::now();
    let mut detector = {
        let stage1 = std::fs::read(&args[1]).expect("stage 1");
        let stage2 = std::fs::read(&args[2]).expect("stage 2");
        Detector::new(&stage1, &stage2, DetectorConfig::default()).expect("models")
    };
    let load_ms = t.elapsed().as_secs_f64() * 1000.0;
    let loaded = peak_rss_mb();
    println!("isa {}", detector.isa());
    println!("load both models: {load_ms:.1} ms");
    println!("memory: {:.1} MB resident with the detector loaded, {:.1} MB peak while loading ({:.1} MB before it)", rss_mb(), loaded, empty);
    let stage1 = std::fs::read(&args[1]).expect("stage 1");
    let stage2 = std::fs::read(&args[2]).expect("stage 2");
    let speech: Vec<f32> = std::fs::read(&args[3]).expect("speech").chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();

    // Continuous speech: what stage 1 costs while people talk, plus every stage-2 call it asks for.
    let t = Instant::now();
    let mut wakes = 0;
    for chunk in speech.chunks(STEP_SAMPLES) {
        if detector.push(chunk).is_some() {
            wakes += 1;
        }
    }
    let secs = speech.len() as f64 / 16000.0;
    let ms = t.elapsed().as_secs_f64() * 1000.0;
    println!("speech {:.0} s: {:.3} ms CPU per s of audio, {} stage-2 calls ({:.0}/h), {} wakes, stage 1 rested {:.1}% of steps", secs, ms / secs, detector.verifications, detector.verifications as f64 * 3600.0 / secs, wakes, rested(&detector, 0, 0));

    // A quiet room: a real microphone's noise floor, never digital silence. Once with stage 1
    // resting in room noise (as Stella runs it), once without, in this same process.
    let mut seed = 0x2545_f491_4f6c_dd1du64;
    let noise: Vec<f32> = (0..16000 * 300)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            ((seed >> 40) as f32 / (1u64 << 24) as f32 * 2.0 - 1.0) * 0.001 * 3f32.sqrt()
        })
        .collect();
    let mut always = Detector::new(&stage1, &stage2, DetectorConfig { rest_in_room_noise: false, ..DetectorConfig::default() }).expect("models");
    for (name, detector) in [("quiet room", &mut detector), ("quiet room, stage 1 never resting", &mut always)] {
        detector.reset();
        let (before, run0, rest0) = (detector.verifications, detector.steps_run, detector.steps_rested);
        let t = Instant::now();
        let mut settled = (Instant::now(), 0);
        for (i, chunk) in noise.chunks(STEP_SAMPLES).enumerate() {
            if i == 16000 * 5 / STEP_SAMPLES {
                settled = (Instant::now(), detector.verifications);
            }
            detector.push(chunk);
        }
        let ms = t.elapsed().as_secs_f64() * 1000.0;
        // After the first 5 s the noise floor is known; this is what a quiet room costs from then on.
        println!("{name} 300 s: {:.3} ms CPU per s of audio ({:.3} after the first 5 s), {} stage-2 calls, stage 1 rested {:.1}% of steps", ms / 300.0, settled.0.elapsed().as_secs_f64() * 1000.0 / 295.0, detector.verifications - before, rested(detector, run0, rest0));
        let _ = settled.1;
    }
    drop(always);

    // One stage-2 call, by itself: a "Hey Stella" (or something close) costs this once.
    let mut times = Vec::new();
    for path in &args[4..] {
        let clip = wav(path);
        detector.reset();
        let mut fed = vec![0.0f32; 16000];
        fed.extend_from_slice(&clip);
        fed.extend(std::iter::repeat_n(0.0, 16000));
        let calls = detector.verifications;
        let t = Instant::now();
        let mut woke = None;
        for chunk in fed.chunks(STEP_SAMPLES) {
            if let Some(w) = detector.push(chunk) {
                woke.get_or_insert(w.score);
            }
        }
        let n = detector.verifications - calls;
        times.push((t.elapsed().as_secs_f64() * 1000.0, n));
        println!("{}: {}", path.rsplit(['/', '\\']).next().unwrap_or(path), woke.map_or("no wake".into(), |s| format!("wake {s:.3}")));
    }
    let window = vec![0.01f32; 48000];
    let mut verifier = Detector::new(&stage1, &stage2, DetectorConfig { gate: 0.0, threshold: 2.0, rest_in_room_noise: false }).expect("models");
    // gate 0 asks stage 2 every 5 steps: time 20 calls over 100 steps, minus stage 1's share.
    let t2 = Instant::now();
    for _ in 0..100 {
        verifier.push(&window[..STEP_SAMPLES]);
    }
    let with = t2.elapsed().as_secs_f64() * 1000.0;
    let mut stage1_only = Detector::new(&stage1, &stage2, DetectorConfig { gate: 2.0, threshold: 2.0, rest_in_room_noise: false }).expect("models");
    let t3 = Instant::now();
    for _ in 0..100 {
        stage1_only.push(&window[..STEP_SAMPLES]);
    }
    let without = t3.elapsed().as_secs_f64() * 1000.0;
    let _ = times;
    println!("stage 2: {:.1} ms per call ({} calls)", (with - without) / verifier.verifications.max(1) as f64, verifier.verifications);
}

/// Share of 80 ms steps since (run0, rest0) where stage 1 rested in room noise.
fn rested(detector: &Detector, run0: u64, rest0: u64) -> f64 {
    let (run, rest) = (detector.steps_run - run0, detector.steps_rested - rest0);
    rest as f64 * 100.0 / (run + rest).max(1) as f64
}

/// Resident memory of this process now, in MB.
#[cfg(unix)]
fn rss_mb() -> f64 {
    let out = std::process::Command::new("ps").args(["-o", "rss=", "-p", &std::process::id().to_string()]).output().expect("ps");
    String::from_utf8_lossy(&out.stdout).trim().parse::<f64>().unwrap_or(0.0) / 1024.0
}

#[cfg(windows)]
fn rss_mb() -> f64 {
    memory().1
}

fn wav(path: &str) -> Vec<f32> {
    let b = std::fs::read(path).expect("wav");
    let data = b.windows(4).position(|w| w == b"data").expect("data chunk") + 8;
    b[data..].chunks_exact(2).map(|s| i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0).collect()
}

/// Peak resident memory of this process, in MB.
#[cfg(unix)]
fn peak_rss_mb() -> f64 {
    #[repr(C)]
    struct Rusage {
        times: [i64; 4],
        maxrss: i64,
        rest: [i64; 13],
    }
    unsafe extern "C" {
        fn getrusage(who: i32, usage: *mut Rusage) -> i32;
    }
    let mut usage = Rusage { times: [0; 4], maxrss: 0, rest: [0; 13] };
    unsafe { getrusage(0, &mut usage) };
    if cfg!(target_os = "macos") { usage.maxrss as f64 / 1048576.0 } else { usage.maxrss as f64 / 1024.0 }
}

#[cfg(windows)]
fn peak_rss_mb() -> f64 {
    memory().0
}

/// Peak and current working set, in MB.
#[cfg(windows)]
fn memory() -> (f64, f64) {
    #[repr(C)]
    #[derive(Default)]
    struct Counters {
        cb: u32,
        page_faults: u32,
        peak_working_set: usize,
        working_set: usize,
        rest: [usize; 6],
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> isize;
        fn K32GetProcessMemoryInfo(process: isize, counters: *mut Counters, cb: u32) -> i32;
    }
    let mut c = Counters { cb: std::mem::size_of::<Counters>() as u32, ..Default::default() };
    unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut c, c.cb) };
    (c.peak_working_set as f64 / 1048576.0, c.working_set as f64 / 1048576.0)
}