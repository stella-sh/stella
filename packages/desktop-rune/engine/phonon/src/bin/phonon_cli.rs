//! Standalone CLI for verifying and benchmarking `stella-phonon` on Linux and Windows.

use std::fs::File;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use stella_phonon::infer::{Workspace, compute_rel_pos, run_conformer_layer, run_encoder, run_subsampling, run_tdt_decode};
use stella_phonon::PhononEngine;

fn read_wav_16k_f32(path: &Path) -> Result<Vec<f32>, String> {
    let f = File::open(path).map_err(|e| format!("open {}: {e}", path.display()))?;
    let mut r = BufReader::new(f);
    let mut buf = Vec::new();
    r.read_to_end(&mut buf).map_err(|e| format!("read wav: {e}"))?;
    if buf.len() < 44 || &buf[0..4] != b"RIFF" || &buf[8..12] != b"WAVE" {
        return Err("not a RIFF WAVE file".into());
    }
    let mut pos = 12usize;
    let mut channels = 1u16;
    let mut bits_per_sample = 16u16;
    let mut audio_format = 1u16;
    let mut sample_rate = 16000u32;
    let mut data_slice: Option<&[u8]> = None;

    while pos + 8 <= buf.len() {
        let id = &buf[pos..pos + 4];
        let sz = u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]) as usize;
        pos += 8;
        if pos + sz > buf.len() {
            break;
        }
        if id == b"fmt " && sz >= 16 {
            audio_format = u16::from_le_bytes([buf[pos], buf[pos + 1]]);
            channels = u16::from_le_bytes([buf[pos + 2], buf[pos + 3]]);
            sample_rate = u32::from_le_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]);
            bits_per_sample = u16::from_le_bytes([buf[pos + 14], buf[pos + 15]]);
        } else if id == b"data" {
            data_slice = Some(&buf[pos..pos + sz]);
            break;
        }
        pos += sz + (sz & 1);
    }
    if sample_rate != 16000 {
        return Err(format!("expected 16kHz wav, got {sample_rate}"));
    }
    let data = data_slice.ok_or("missing data chunk")?;
    let ch = channels.max(1) as usize;
    let mut mono = Vec::new();
    if audio_format == 1 && bits_per_sample == 16 {
        let frames = data.len() / (2 * ch);
        mono.reserve(frames);
        for f in 0..frames {
            let mut sum = 0.0f32;
            for c in 0..ch {
                let off = (f * ch + c) * 2;
                let s = i16::from_le_bytes([data[off], data[off + 1]]);
                sum += (s as f32) * (1.0 / 32768.0);
            }
            mono.push(sum / (ch as f32));
        }
    } else if audio_format == 3 && bits_per_sample == 32 {
        let frames = data.len() / (4 * ch);
        mono.reserve(frames);
        for f in 0..frames {
            let mut sum = 0.0f32;
            for c in 0..ch {
                let off = (f * ch + c) * 4;
                let s = f32::from_le_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]]);
                sum += s;
            }
            mono.push(sum / (ch as f32));
        }
    } else {
        return Err(format!("unsupported wav fmt={audio_format} bits={bits_per_sample}"));
    }
    Ok(mono)
}

#[derive(Deserialize)]
struct ManifestRow {
    id: String,
    lang: String,
    split: String,
    path: String,
    ref_: Option<String>,
    #[serde(rename = "ref")]
    reference: Option<String>,
}

#[derive(Serialize)]
struct BenchRow {
    id: String,
    lang: String,
    split: String,
    dur_s: f64,
    decode_ms: f64,
    mel_ms: f64,
    enc_ms: f64,
    tdt_ms: f64,
    text: String,
    #[serde(rename = "ref")]
    reference: String,
}

#[derive(Serialize)]
struct BenchReport {
    tier: String,
    threads: usize,
    load_s: f64,
    total_audio_s: f64,
    total_decode_s: f64,
    rtfx: f64,
    median_ms: f64,
    p90_ms: f64,
    rows: Vec<BenchRow>,
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        eprintln!("Usage:");
        eprintln!("  stella-phonon-cli transcribe <model.sphn|model_dir> <wav_path> [--threads N]");
        eprintln!("  stella-phonon-cli bench <model.sphn|model_dir> <audio_dir> [--out report.json] [--threads N]");
        eprintln!("  stella-phonon-cli bench-stream <model.sphn|model_dir> <audio_dir> [--realtime] [--tail-ms N] [--stream-only] [--out report.json] [--threads N]");
        eprintln!("  stella-phonon-cli pack <fermion_dir> <out.sphn> [--threads N]");
        eprintln!("  stella-phonon-cli pack-v2 <in_v1.sphn> <out_v2.sphn> [--threads N]");
        eprintln!("  stella-phonon-cli dump-stages <model.sphn|model_dir> <wav_path> <out_dir>");
        std::process::exit(2);
    }

    let cmd = args[1].as_str();
    let model_path = PathBuf::from(&args[2]);
    let mut threads: Option<usize> = None;
    let mut out_json: Option<PathBuf> = None;
    let mut realtime = false;
    let mut stream_only = false;
    let mut tail_ms: usize = 0;
    let mut i = 3usize;
    while i < args.len() {
        if args[i] == "--threads" && i + 1 < args.len() {
            threads = args[i + 1].parse().ok();
            i += 2;
        } else if args[i] == "--out" && i + 1 < args.len() {
            out_json = Some(PathBuf::from(&args[i + 1]));
            i += 2;
        } else if args[i] == "--realtime" {
            realtime = true;
            i += 1;
        } else if args[i] == "--stream-only" {
            stream_only = true;
            i += 1;
        } else if args[i] == "--tail-ms" && i + 1 < args.len() {
            tail_ms = args[i + 1].parse().unwrap_or(0);
            i += 2;
        } else {
            i += 1;
        }
    }

    if cmd == "pack" {
        let out_path = PathBuf::from(&args[3]);
        let t0 = Instant::now();
        let bytes = stella_phonon::sphn::pack_fermion_dir_to_sphn(&model_path, &out_path, threads)
            .expect("pack sphn");
        eprintln!(
            "[stella-phonon] packed {} ({} bytes / {:.2} MB) in {:.2}s",
            out_path.display(),
            bytes,
            (bytes as f64) / 1e6,
            t0.elapsed().as_secs_f64()
        );
        return;
    }

    if cmd == "pack-v2" {
        let out_path = PathBuf::from(&args[3]);
        let t0 = Instant::now();
        let bytes = stella_phonon::sphn2::pack_sphn1_to_sphn2(&model_path, &out_path, threads)
            .expect("pack sphn v2");
        eprintln!(
            "[stella-phonon] packed v2 {} ({} bytes / {:.2} MB) in {:.2}s",
            out_path.display(),
            bytes,
            (bytes as f64) / 1e6,
            t0.elapsed().as_secs_f64()
        );
        return;
    }

    let t0 = Instant::now();
    let engine = std::sync::Arc::new(PhononEngine::load(&model_path, threads).expect("load model"));
    let load_s = t0.elapsed().as_secs_f64();
    let st = engine.storage_info();
    eprintln!(
        "[stella-phonon] loaded in {:.3}s | tier={} | threads={} | storage={} ({})",
        load_s,
        engine.tier().name(),
        engine.num_threads(),
        st.mode,
        st.reason
    );

    match cmd {
        "transcribe" => {
            let wav_path = PathBuf::from(&args[3]);
            let wave = read_wav_16k_f32(&wav_path).expect("read wav");
            let ts = Instant::now();
            let tr = engine.transcribe_f32(&wave);
            let dt = ts.elapsed().as_secs_f64() * 1000.0;
            println!("{}", tr.text);
            eprintln!("[stella-phonon] {:.2}s audio -> {:.1} ms ({:.1}x)", wave.len() as f64 / 16000.0, dt, (wave.len() as f64 / 16000.0) / (dt / 1000.0));
        }
        "dump-stages" => {
            let wav_path = PathBuf::from(&args[3]);
            let out_dir = PathBuf::from(&args[4]);
            std::fs::create_dir_all(&out_dir).unwrap();
            let wave = read_wav_16k_f32(&wav_path).expect("read wav");
            let m = engine.model();
            let (mel, t_mel) = m.mel.compute(&wave);
            let write_f32 = |name: &str, data: &[f32]| {
                let bytes: Vec<u8> = data.iter().flat_map(|v| v.to_le_bytes()).collect();
                std::fs::write(out_dir.join(name), bytes).unwrap();
            };
            write_f32("mel.bin", &mel);
            let mut ws = Workspace::new();
            let t_sub = run_subsampling(m, &mel, t_mel, &mut ws);
            write_f32("sub.bin", &ws.x);
            let pos = compute_rel_pos(t_sub);
            write_f32("pos.bin", &pos);
            ws.q_pos.quantize_from(&pos, 2 * t_sub - 1, 1024);
            match &m.encoder {
                stella_phonon::model::EncoderWeights::Resident(layers) => {
                    run_conformer_layer(m, &layers[0], t_sub, &mut ws);
                    write_f32("l0.bin", &ws.x);
                    for l in 1..layers.len() {
                        run_conformer_layer(m, &layers[l], t_sub, &mut ws);
                    }
                    write_f32("enc.bin", &ws.x);
                }
                stella_phonon::model::EncoderWeights::Streamed { aux, metas, streamer, .. } => {
                    let mut pass = streamer.begin_pass();
                    for l in 0..aux.len() {
                        pass.prefetch(l, l & 1);
                        let blob = pass.wait_and_prefetch(l & 1, None).unwrap();
                        stella_phonon::infer::run_conformer_layer_streamed(m, &aux[l], &metas[l], blob, t_sub, &mut ws)
                            .expect("streamed layer failed");
                        if l == 0 {
                            write_f32("l0.bin", &ws.x);
                        }
                    }
                    write_f32("enc.bin", &ws.x);
                }
                stella_phonon::model::EncoderWeights::ResidentSm2 { aux, metas, blobs } => {
                    for l in 0..aux.len() {
                        stella_phonon::infer::run_conformer_layer_streamed(m, &aux[l], &metas[l], &blobs[l], t_sub, &mut ws)
                            .expect("resident-sm2 layer failed");
                        if l == 0 {
                            write_f32("l0.bin", &ws.x);
                        }
                    }
                    write_f32("enc.bin", &ws.x);
                }
            }
            let t_len = run_encoder(m, &mel, t_mel, &mut ws);
            write_f32("encp.bin", &ws.buf_encp);
            let tr = run_tdt_decode(m, &ws.buf_encp, t_len);
            eprintln!("stages dumped: t_mel={t_mel}, t_sub={t_sub}, text={:?}", tr.text);
        }
        "bench" => {
            let audio_dir = PathBuf::from(&args[3]);
            let manifest_text = std::fs::read_to_string(audio_dir.join("manifest.json")).expect("read manifest");
            let utts: Vec<ManifestRow> = serde_json::from_str(&manifest_text).expect("parse manifest");

            // Preload wavs so I/O isn't mixed into inference timing
            let waves: Vec<Vec<f32>> = utts
                .iter()
                .map(|u| {
                    let fname = Path::new(&u.path).file_name().unwrap();
                    read_wav_16k_f32(&audio_dir.join(fname)).expect("read wav")
                })
                .collect();

            // Warmup 2 runs
            let mut ws = Workspace::new();
            let m = engine.model();
            let _ = m.transcribe_f32(&waves[0], &mut ws);
            let _ = m.transcribe_f32(&waves[0], &mut ws);
            ws.prof = Default::default();

            let mut rows = Vec::with_capacity(utts.len());
            let mut total_audio = 0.0f64;
            let mut total_decode = 0.0f64;
            let mut total_mel = 0.0f64;
            let mut total_enc = 0.0f64;
            let mut total_tdt = 0.0f64;
            let mut times = Vec::with_capacity(utts.len());

            for (u, wave) in utts.iter().zip(waves.iter()) {
                let dur_s = wave.len() as f64 / 16000.0;
                let t_start = Instant::now();
                let (mel, t_mel) = m.mel.compute_par(&m.pool, wave);
                let t_after_mel = Instant::now();
                let t_len = run_encoder(m, &mel, t_mel, &mut ws);
                let t_after_enc = Instant::now();
                let tr = run_tdt_decode(m, &ws.buf_encp, t_len);
                let t_end = Instant::now();

                let mel_ms = (t_after_mel - t_start).as_secs_f64() * 1000.0;
                let enc_ms = (t_after_enc - t_after_mel).as_secs_f64() * 1000.0;
                let tdt_ms = (t_end - t_after_enc).as_secs_f64() * 1000.0;
                let decode_ms = (t_end - t_start).as_secs_f64() * 1000.0;

                total_audio += dur_s;
                total_decode += decode_ms / 1000.0;
                total_mel += mel_ms;
                total_enc += enc_ms;
                total_tdt += tdt_ms;
                times.push(decode_ms);

                let ref_str = u.reference.clone().or_else(|| u.ref_.clone()).unwrap_or_default();
                let preview: String = tr.text.chars().take(65).collect();
                println!(
                    "{:<22} ({:5.2}s) -> {:6.1} ms [mel {:4.1} | enc {:5.1} | tdt {:4.1}] ({:5.1}x) | {}",
                    u.id,
                    dur_s,
                    decode_ms,
                    mel_ms,
                    enc_ms,
                    tdt_ms,
                    dur_s / (decode_ms / 1000.0),
                    preview
                );
                rows.push(BenchRow {
                    id: u.id.clone(),
                    lang: u.lang.clone(),
                    split: u.split.clone(),
                    dur_s: (dur_s * 1000.0).round() / 1000.0,
                    decode_ms: (decode_ms * 100.0).round() / 100.0,
                    mel_ms: (mel_ms * 100.0).round() / 100.0,
                    enc_ms: (enc_ms * 100.0).round() / 100.0,
                    tdt_ms: (tdt_ms * 100.0).round() / 100.0,
                    text: tr.text,
                    reference: ref_str,
                });
            }

            times.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let median_ms = times[times.len() / 2];
            let p90_ms = times[(times.len() * 9) / 10];
            let rtfx = total_audio / total_decode;

            println!("\n=== stella-phonon Benchmark ===");
            println!(
                "Tier: {} | Threads: {} | Cold load: {:.3}s",
                engine.tier().name(),
                engine.num_threads(),
                load_s
            );
            println!(
                "Total audio: {:.2}s | Total decode: {:.3}s | RTFx: {:.1}x | Median: {:.1} ms | P90: {:.1} ms",
                total_audio, total_decode, rtfx, median_ms, p90_ms
            );
            println!(
                "Stage breakdown: mel={:.1}ms ({:.1}%) | enc={:.1}ms ({:.1}%) | tdt={:.1}ms ({:.1}%)",
                total_mel,
                100.0 * total_mel / (total_decode * 1000.0),
                total_enc,
                100.0 * total_enc / (total_decode * 1000.0),
                total_tdt,
                100.0 * total_tdt / (total_decode * 1000.0),
            );
            let p = ws.prof;
            println!(
                "Enc profile (ms): sub={:.1} pos={:.1} io={:.1} ln+q={:.1} silu+q={:.1} ff={:.1} qkv={:.1} rel={:.1} attn={:.1} o={:.1} pw={:.1} dw+glu={:.1} nout={:.1} proj={:.1}",
                p.sub_ms, p.pos_ms, p.io_wait_ms, p.ln_q_ms, p.silu_q_ms, p.gemm_ff_ms, p.gemm_qkv_ms, p.gemm_rel_ms, p.attn_ms, p.gemm_o_ms, p.gemm_pw_ms, p.conv_dw_ms, p.norm_out_ms, p.enc_proj_ms
            );

            if let Some(out) = out_json {
                let report = BenchReport {
                    tier: engine.tier().name().to_string(),
                    threads: engine.num_threads(),
                    load_s,
                    total_audio_s: total_audio,
                    total_decode_s: total_decode,
                    rtfx,
                    median_ms,
                    p90_ms,
                    rows,
                };
                std::fs::write(out, serde_json::to_string_pretty(&report).unwrap()).expect("write json");
            }
        }
        "bench-stream" => {
            let audio_dir = PathBuf::from(&args[3]);
            let manifest_text = std::fs::read_to_string(audio_dir.join("manifest.json")).expect("read manifest");
            let utts: Vec<ManifestRow> = serde_json::from_str(&manifest_text).expect("parse manifest");
            let load_utt_wav = |u: &ManifestRow| -> Vec<f32> {
                let fname = Path::new(&u.path).file_name().unwrap();
                read_wav_16k_f32(&audio_dir.join(fname)).expect("read wav")
            };

            // Warmup via a streaming session (loads only clip 0 so test harness never hoards 21 MB of WAVs!)
            {
                let w0 = load_utt_wav(&utts[0]);
                let mut s = engine.start_session();
                s.push_pcm_f32(&w0);
                let _ = s.finish();
            }

            let trailing_silence_ms = |w: &[f32]| -> f64 {
                let frame = 160usize; // 10ms
                let mut quiet = 0usize;
                let mut pos = w.len();
                while pos >= frame {
                    let s = &w[pos - frame..pos];
                    let rms = (s.iter().map(|&v| v * v).sum::<f32>() / frame as f32).sqrt();
                    if rms < 0.012 {
                        quiet += 1;
                        pos -= frame;
                    } else {
                        break;
                    }
                }
                (quiet * 10) as f64
            };

            let tail_zeros = vec![0.0f32; tail_ms * 16];
            let chunk_samples = if realtime { 320usize } else { 1600usize }; // 20ms realtime vs 100ms fast

            let mut keyup_times = Vec::with_capacity(utts.len());
            let mut keyup_natural = Vec::new();
            let mut keyup_abrupt = Vec::new();
            let mut exact_vs_batch = 0usize;
            let mut rows = Vec::with_capacity(utts.len());
            let mut total_audio = 0.0f64;
            let mut total_keyup = 0.0f64;

            for u in &utts {
                let wave = load_utt_wav(u);
                let dur_s = wave.len() as f64 / 16000.0;
                total_audio += dur_s;
                let batch_text = if !stream_only && !realtime {
                    Some(engine.transcribe_f32(&wave).text)
                } else {
                    None
                };

                let mut full_wave = Vec::with_capacity(wave.len() + tail_zeros.len());
                full_wave.extend_from_slice(&wave);
                full_wave.extend_from_slice(&tail_zeros);
                drop(wave);
                let trail_ms = trailing_silence_ms(&full_wave);

                let mut sess = engine.start_session();
                let start_rt = Instant::now();
                for (ci, chunk) in full_wave.chunks(chunk_samples).enumerate() {
                    if realtime {
                        let target = std::time::Duration::from_micros(((ci + 1) * chunk_samples * 1_000_000 / 16000) as u64);
                        if let Some(rem) = target.checked_sub(start_rt.elapsed()) {
                            std::thread::sleep(rem);
                        }
                    }
                    sess.push_pcm_f32(chunk);
                }
                let t_up = Instant::now();
                let tr = sess.finish();
                let keyup_ms = t_up.elapsed().as_secs_f64() * 1000.0;
                total_keyup += keyup_ms / 1000.0;
                keyup_times.push(keyup_ms);
                if trail_ms >= 200.0 {
                    keyup_natural.push(keyup_ms);
                } else {
                    keyup_abrupt.push(keyup_ms);
                }
                if let Some(ref bt) = batch_text {
                    if tr.text == *bt {
                        exact_vs_batch += 1;
                    }
                }
                let ref_str = u.reference.clone().or_else(|| u.ref_.clone()).unwrap_or_default();
                if realtime {
                    println!(
                        "{:<22} ({:5.2}s, trail {:4.0}ms) -> key-up {:6.1} ms | {}",
                        u.id,
                        dur_s,
                        trail_ms,
                        keyup_ms,
                        tr.text.chars().take(60).collect::<String>()
                    );
                }
                rows.push(BenchRow {
                    id: u.id.clone(),
                    lang: u.lang.clone(),
                    split: u.split.clone(),
                    dur_s: (dur_s * 1000.0).round() / 1000.0,
                    decode_ms: (keyup_ms * 100.0).round() / 100.0,
                    mel_ms: 0.0,
                    enc_ms: 0.0,
                    tdt_ms: 0.0,
                    text: tr.text,
                    reference: ref_str,
                });
            }
            let mut sorted = keyup_times.clone();
            sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let median_ms = sorted[sorted.len() / 2];
            let p90_ms = sorted[(sorted.len() * 9) / 10];
            println!(
                "Single-clip streaming (40 clips, realtime={}, tail_ms={}): median key-up={:.1} ms | p90={:.1} ms{}",
                realtime,
                tail_ms,
                median_ms,
                p90_ms,
                if !stream_only && !realtime {
                    format!(" | exact_vs_batch={exact_vs_batch}/40")
                } else {
                    String::new()
                }
            );
            if !keyup_natural.is_empty() {
                keyup_natural.sort_by(|a, b| a.partial_cmp(b).unwrap());
                println!(
                    "  clips with >=200ms trailing silence ({} clips): median={:.1} ms | p90={:.1} ms",
                    keyup_natural.len(),
                    keyup_natural[keyup_natural.len() / 2],
                    keyup_natural[(keyup_natural.len() * 9) / 10]
                );
            }
            if !keyup_abrupt.is_empty() {
                keyup_abrupt.sort_by(|a, b| a.partial_cmp(b).unwrap());
                println!(
                    "  clips with <200ms abrupt cutoff ({} clips): median={:.1} ms | p90={:.1} ms",
                    keyup_abrupt.len(),
                    keyup_abrupt[keyup_abrupt.len() / 2],
                    keyup_abrupt[(keyup_abrupt.len() * 9) / 10]
                );
            }

            if let Some(out) = out_json {
                let report = BenchReport {
                    tier: engine.tier().name().to_string(),
                    threads: engine.num_threads(),
                    load_s,
                    total_audio_s: total_audio,
                    total_decode_s: total_keyup,
                    rtfx: total_audio / total_keyup.max(1e-6),
                    median_ms,
                    p90_ms,
                    rows,
                };
                std::fs::write(out, serde_json::to_string_pretty(&report).unwrap()).expect("write json");
            }

            // 2. Multi-sentence long dictations (~25-49s each, 0.55s natural pause between sentences)
            if !realtime {
                let pause = vec![0.0f32; 8800]; // 0.55s silence
                for take in 0..4usize {
                    let base = take * 5;
                    if base + 5 > utts.len() {
                        break;
                    }
                    let mut long_wave = Vec::new();
                    for k in 0..5 {
                        if k > 0 {
                            long_wave.extend_from_slice(&pause);
                        }
                        let w = load_utt_wav(&utts[base + k]);
                        long_wave.extend_from_slice(&w);
                    }
                    let dur_s = long_wave.len() as f64 / 16000.0;

                    let mut sess = engine.start_session();
                    for chunk in long_wave.chunks(1600) {
                        sess.push_pcm_f32(chunk);
                    }
                    let clauses = sess.clauses_committed();
                    let t_up = Instant::now();
                    let stream_tr = sess.finish();
                    let keyup_ms = t_up.elapsed().as_secs_f64() * 1000.0;

                    if stream_only {
                        println!(
                            "Long dictation #{take} ({dur_s:.1}s, stream-only): key-up={keyup_ms:.1} ms ({clauses} pre-encoded clauses, {} words)",
                            stream_tr.text.split_whitespace().count(),
                        );
                    } else {
                        let t_b = Instant::now();
                        let batch_tr = engine.transcribe_f32(&long_wave);
                        let batch_ms = t_b.elapsed().as_secs_f64() * 1000.0;
                        println!(
                            "Long dictation #{take} ({dur_s:.1}s): batch={batch_ms:.1} ms -> stream key-up={keyup_ms:.1} ms ({:.1}x lower key-up, {clauses} pre-encoded clauses) | same_len={}/{}",
                            batch_ms / keyup_ms.max(0.1),
                            stream_tr.text.split_whitespace().count(),
                            batch_tr.text.split_whitespace().count(),
                        );
                    }
                }
            }
        }
        _ => {
            eprintln!("Unknown command: {cmd}");
            std::process::exit(2);
        }
    }
}
