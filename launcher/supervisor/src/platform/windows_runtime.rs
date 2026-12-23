//! Ends the runtime a relaunch kept, the way a quit of Stella does. It breaks away from Stella's job and Windows has no
//! signal for it, so it is asked over the pipe the app itself uses (packages/runtime/worker/transport.ts, runtime-auth.ts).
use super::*;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::URL_SAFE_NO_PAD;

/// Asks each runtime of this install to quit and waits up to `limit` seconds before it is terminated. Only one that
/// proves this install's runtime key is ended. Returns what still runs.
pub fn quit_runtimes(paths: &crate::paths::Paths, limit: f64) -> Vec<String> {
    let data = paths.data_dir();
    let root = format!("{}\\", paths.root.display()).to_lowercase();
    let mut left = vec![];
    for entry in std::fs::read_dir(data.join("runtime")).into_iter().flatten().flatten() {
        let app = std::fs::read_to_string(entry.path().join("root.txt")).unwrap_or_default().trim().to_string();
        if app.to_lowercase().starts_with(&root) {
            left.extend(quit(&data, &entry.path(), &entry.file_name().to_string_lossy(), app, limit));
        }
    }
    left
}

fn quit(data: &Path, dir: &Path, hash: &str, app: String, limit: f64) -> Option<String> {
    let key = B64.decode(std::fs::read_to_string(dir.join("runtime-auth.key")).ok()?.trim()).ok()?;
    let open = || std::fs::OpenOptions::new().read(true).write(true).security_qos_flags(SECURITY_IDENTIFICATION).open(format!("\\\\.\\pipe\\stella-runtime-{hash}"));
    let mut pipe = open();
    for _ in 0..20 {
        if !matches!(&pipe, Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32)) {
            break;
        }
        crate::util::sleep_ms(50);
        pipe = open();
    }
    let pipe = pipe.ok()?;
    let mut pid = 0u32;
    if unsafe { GetNamedPipeServerProcessId(pipe.as_raw_handle() as HANDLE, &mut pid) } == 0 {
        return None;
    }
    // Held from here on, so its id can't become another process's.
    let process = Handle(unsafe { OpenProcess(SYNCHRONIZE | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
    let label = format!("{pid} (Stella's runtime)");
    let asked = crate::util::monotonic();
    let (tell, told) = std::sync::mpsc::channel();
    let (hash, data) = (hash.to_string(), data.to_path_buf());
    std::thread::spawn(move || {
        if let Err(why) = ask(pipe, &key, &hash, pid, &app, &data, &tell) {
            log!("supervisor: asking the runtime ({pid}) to quit: {why}");
        }
    });
    let proven = told.recv_timeout(std::time::Duration::from_secs_f64(limit)).is_ok();
    let gone = |seconds: f64| process.valid() && unsafe { WaitForSingleObject(process.0, (seconds.max(0.0) * 1000.0) as u32) } == WAIT_OBJECT_0;
    if !proven || !process.valid() {
        if gone(0.0) {
            return None;
        }
        log!("supervisor: {pid} didn't prove to be this install's runtime; leaving it");
        return Some(label);
    }
    log!("supervisor: ending what the last start of Stella kept running: {label}, started {}", process_start_time(process.0));
    if !gone(limit - (crate::util::monotonic() - asked)) {
        log!("supervisor: {label} didn't end within {limit}s; terminating it");
        unsafe { TerminateProcess(process.0, 1) };
        if !gone(2.0) {
            log!("supervisor: {label} survives TerminateProcess; going on");
            return Some(label);
        }
    }
    log!("supervisor: ended after {:.1}s", crate::util::monotonic() - asked);
    None
}

/// The app's handshake, attach and quit. `proven` hears once the other end has shown the key.
fn ask(mut pipe: File, key: &[u8], hash: &str, pid: u32, app: &str, data: &Path, proven: &Sender<()>) -> Result<(), String> {
    let mut lines = BufReader::new(pipe.try_clone().map_err(|e| e.to_string())?);
    let mut random = [0u8; 32];
    getrandom::getrandom(&mut random).map_err(|e| e.to_string())?;
    let nonce = B64.encode(random);
    let ready = call(&mut pipe, &mut lines, "internal.worker.readyz", serde_json::json!({"clientNonce": nonce}))?;
    let text = |v: &serde_json::Value| v.as_str().unwrap_or_default().to_string();
    let (them, theirs) = (&ready["identity"], text(&ready["serverNonce"]));
    let expected = mac(key, &["stella-runtime-server-v1", &nonce, &theirs, &text(&them["serverId"]), hash, &pid.to_string(), &text(&them["protocolVersion"])]);
    if text(&ready["serverProof"]) != expected {
        return Err("it doesn't hold this install's key".into());
    }
    let _ = proven.send(());
    let proof = mac(key, &["stella-runtime-client-v1", &nonce, &theirs]);
    send(&mut pipe, serde_json::json!({"method": "internal.worker.authenticate", "params": {"clientProof": proof}}))?;
    let me = serde_json::json!({"clientName": "stella-launcher", "stellaAppDir": app, "stellaDataDirPath": data, "stellaWorkspacePath": data.join("workspace")});
    call(&mut pipe, &mut lines, "runtime.attach", serde_json::json!({"initializeParams": me, "expectedRootHash": hash}))?;
    // Answered once running work is saved; it closes when this end has gone.
    call(&mut pipe, &mut lines, "runtime.shutdown", serde_json::json!({"mode": "quit"}))?;
    Ok(())
}

fn send(pipe: &mut File, message: serde_json::Value) -> Result<(), String> {
    pipe.write_all(format!("{message}\n").as_bytes()).map_err(|e| e.to_string())
}

/// One request and its answer; what else the runtime sends meanwhile is for an app.
fn call(pipe: &mut File, lines: &mut BufReader<File>, method: &str, params: serde_json::Value) -> Result<serde_json::Value, String> {
    send(pipe, serde_json::json!({"id": method, "method": method, "params": params}))?;
    loop {
        let mut line = String::new();
        if lines.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
            return Err(format!("{method}: it closed the connection"));
        }
        let Ok(mut m) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        if m["id"] == method && m.get("method").is_none() {
            return match m.get("error").filter(|e| !e.is_null()) {
                Some(e) => Err(format!("{method}: {e}")),
                None => Ok(m["result"].take()),
            };
        }
    }
}

/// HMAC-SHA256 of the JSON array of `parts`, base64url.
fn mac(key: &[u8], parts: &[&str]) -> String {
    let mut block = [0u8; 64];
    block[..key.len().min(64)].copy_from_slice(&key[..key.len().min(64)]);
    let hash = |pad: u8, data: &[u8]| Sha256::new().chain_update(block.map(|b| b ^ pad)).chain_update(data).finalize();
    B64.encode(hash(0x5c, &hash(0x36, serde_json::json!(parts).to_string().as_bytes())))
}