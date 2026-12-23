//! Ends the runtime a relaunch kept, the way a quit of Stella does. Windows has no signal for it, so it is asked over
//! the pipe the app itself uses (packages/runtime/worker/transport.ts, runtime-auth.ts).
use super::*;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::URL_SAFE_NO_PAD;

/// How long a runtime asked to quit gets before it is terminated, and one that didn't take the request: it refuses while
/// an update replaces it, and then closes by itself (client-server.ts notAdmitted).
const ASKED: f64 = 20.0;
const REFUSED: f64 = 10.0;

enum Said {
    Proven,
    Asked,
    Refused(String),
}

/// Asks each runtime of this install to quit, then terminates one that stays. Only one that proves this install's runtime
/// key is ended. Returns what still runs.
pub fn quit_runtimes(paths: &crate::paths::Paths, waiting: &mut dyn FnMut()) -> Vec<String> {
    let data = paths.data_dir();
    let root = format!("{}\\", paths.root.display()).to_lowercase();
    let mut left = vec![];
    for entry in std::fs::read_dir(data.join("runtime")).into_iter().flatten().flatten() {
        let app = std::fs::read_to_string(entry.path().join("root.txt")).unwrap_or_default().trim().to_string();
        if app.to_lowercase().starts_with(&root) {
            left.extend(quit(&data, &entry.path(), &entry.file_name().to_string_lossy(), app, waiting));
        }
    }
    left
}

fn quit(data: &Path, dir: &Path, hash: &str, app: String, waiting: &mut dyn FnMut()) -> Option<String> {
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
    let Ok(pipe) = pipe else {
        // No runtime, or one that doesn't answer: named, never ended.
        let pid = std::fs::read_to_string(dir.join("runtime.pid")).ok()?.trim().parse::<u32>().ok()?;
        let process = Handle(unsafe { OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
        let runs = process.valid() && unsafe { WaitForSingleObject(process.0, 0) } == WAIT_TIMEOUT && crate::platform::is_stella_image(&process_image(process.0));
        return runs.then(|| format!("{pid} (Stella's runtime)"));
    };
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
            let _ = tell.send(Said::Refused(why));
        }
    });
    let gone = || process.valid() && unsafe { WaitForSingleObject(process.0, 50) } == WAIT_OBJECT_0;
    let (mut proven, mut heard, mut why_not, mut limit) = (false, false, String::from("no answer"), ASKED);
    while !gone() && crate::util::monotonic() < asked + limit {
        waiting();
        match told.try_recv() {
            Ok(Said::Proven) => proven = true,
            Ok(Said::Asked) => heard = true,
            Ok(Said::Refused(why)) => {
                log!("supervisor: the runtime ({pid}) didn't take the request to quit: {why}");
                if !proven {
                    break;
                }
                (why_not, limit) = (why, REFUSED);
            }
            Err(_) if !process.valid() => crate::util::sleep_ms(50),
            Err(_) => {}
        }
    }
    if gone() {
        log!("supervisor: {label}, kept by the last start of Stella, ended after {:.1}s", crate::util::monotonic() - asked);
        return None;
    }
    if !proven || !process.valid() {
        log!("supervisor: {pid} didn't prove to be this install's runtime; leaving it");
        return Some(label);
    }
    if heard {
        log!("supervisor: {label} was asked to quit and still runs after {limit}s; terminating it");
    } else {
        log!("supervisor: {label} couldn't be asked to quit ({why_not}) and still runs after {limit}s; terminating it");
    }
    unsafe { TerminateProcess(process.0, 1) };
    let until = crate::util::monotonic() + 2.0;
    while crate::util::monotonic() < until {
        if gone() {
            return None;
        }
    }
    log!("supervisor: {label} survives TerminateProcess; going on");
    Some(label)
}

/// The app's handshake, attach and quit. `tell` hears once the other end has shown the key.
fn ask(mut pipe: File, key: &[u8], hash: &str, pid: u32, app: &str, data: &Path, tell: &Sender<Said>) -> Result<(), String> {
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
    let _ = tell.send(Said::Proven);
    let proof = mac(key, &["stella-runtime-client-v1", &nonce, &theirs]);
    send(&mut pipe, serde_json::json!({"method": "internal.worker.authenticate", "params": {"clientProof": proof}}))?;
    // It serves the folder it was started from, which it names: a release's, not always the app folder.
    let app = them["runtimeDir"].as_str().unwrap_or(app);
    let me = serde_json::json!({"clientName": "stella-launcher", "stellaAppDir": app, "stellaDataDirPath": data, "stellaWorkspacePath": data.join("workspace")});
    call(&mut pipe, &mut lines, "runtime.attach", serde_json::json!({"initializeParams": me, "expectedRootHash": hash}))?;
    // Answered once running work is saved, unless it closes first; it closes when this end has gone.
    let _ = tell.send(Said::Asked);
    let _ = call(&mut pipe, &mut lines, "runtime.shutdown", serde_json::json!({"mode": "quit"}));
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