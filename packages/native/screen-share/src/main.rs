//! Stella's native screen-share publisher: JSON lines with Stella's host on stdin/stdout.
//! On Windows `sources` lists Isocast targets. Linux uses the desktop portal picker.
//! `start` publishes the selection to the call's SFU over WebRTC; `stop` ends it.

#[cfg(target_os = "linux")]
mod linux;
mod out;
mod record;
mod rtc;
#[cfg(windows)]
mod win;

use std::io::BufRead;
use std::sync::Arc;
use std::sync::mpsc;

use serde_json::{Value, json};

use crate::out::{Out, Signaller};

pub struct StartRequest {
    pub source: String,
    #[cfg(target_os = "linux")]
    pub restore_token: Option<String>,
    pub audio: bool,
    pub fps: u32,
    pub max_height: u32,
    pub tracks: TrackNames,
    /// The process tree screen audio leaves out; by default Stella's, found from this helper's ancestors.
    pub exclude_pid: Option<u32>,
}

#[derive(Clone)]
pub struct TrackNames {
    pub screen: String,
    pub screen_audio: String,
}

enum Command {
    Line(Value),
    Closed,
}

fn main() {
    #[cfg(windows)]
    win::init_process();
    let out = Out::new();
    let signaller = Arc::new(Signaller::new(out.clone()));
    let (tx, rx) = mpsc::channel::<Command>();
    std::thread::Builder::new()
        .name("stdin".into())
        .spawn(move || {
            let stdin = std::io::stdin();
            for line in stdin.lock().lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(&line) {
                    Ok(value) => {
                        if tx.send(Command::Line(value)).is_err() {
                            return;
                        }
                    }
                    Err(error) => eprintln!("stella-screen-share: bad input line: {error}"),
                }
            }
            let _ = tx.send(Command::Closed);
        })
        .expect("stdin thread");

    let mut share: Option<Share> = None;
    while let Ok(command) = rx.recv() {
        let message = match command {
            Command::Closed => break,
            Command::Line(message) => message,
        };
        match message.get("t").and_then(Value::as_str).unwrap_or("") {
            "caps" => {
                #[cfg(windows)]
                out.emit(&json!({"t":"caps", "share":true, "picker":"own", "audio":true}));
                #[cfg(target_os = "linux")]
                out.emit(&linux::caps());
                #[cfg(not(any(target_os = "linux", windows)))]
                out.emit(&json!({"t":"caps", "share":false, "picker":"system", "audio":false}));
            }
            "sources" => {
                let out = out.clone();
                std::thread::spawn(move || out.emit(&sources()));
            }
            "start" => {
                if let Some(old) = share.take() {
                    old.stop("replaced");
                }
                signaller.reset();
                match parse_start(&message) {
                    Ok(request) => share = Some(Share::start(request, out.clone(), signaller.clone())),
                    Err(error) => out.emit(&json!({"t": "state", "state": "ended", "reason": format!("{error:#}")})),
                }
            }
            "probe" => {
                let out = out.clone();
                let server = message.get("stun").and_then(Value::as_str).unwrap_or("stun.cloudflare.com:3478").to_owned();
                std::thread::spawn(move || out.emit(&rtc::probe_udp(&server)));
            }
            "signalRet" => signaller.resolve(&message),
            "record" => {
                let name = message.get("name").and_then(Value::as_str).unwrap_or("");
                let path = message.get("path").and_then(Value::as_str).map(std::path::PathBuf::from).or_else(|| record::new_file(name));
                let result = match (&share, path) {
                    (Some(share), Some(path)) => share.record(&path.to_string_lossy()),
                    (Some(_), None) => Err(anyhow::anyhow!("record: no Videos folder or file name")),
                    (None, _) => Err(anyhow::anyhow!("nothing is being shared")),
                };
                if let Err(error) = result {
                    let text = format!("{error:#}");
                    let reason = if text.starts_with("disk_full") { "disk_full" } else { "failed" };
                    out.emit(&json!({"t": "record", "state": "failed", "reason": reason, "detail": text}));
                }
            }
            "stopRecord" => {
                if let Some(share) = &share {
                    share.stop_record("stopped");
                }
            }
            "repairRecording" => {
                let out = out.clone();
                let path = message.get("path").and_then(Value::as_str).unwrap_or("").to_owned();
                std::thread::spawn(move || {
                    let reply = record::repair(std::path::Path::new(&path)).unwrap_or_else(|error| json!({"t": "repaired", "ok": false, "path": path, "error": format!("{error:#}")}));
                    out.emit(&reply);
                });
            }
            "stop" => {
                if let Some(old) = share.take() {
                    old.stop("stopped");
                }
            }
            other => eprintln!("stella-screen-share: unknown message {other:?}"),
        }
    }
    if let Some(old) = share.take() {
        old.stop("host closed");
    }
}

fn parse_start(message: &Value) -> anyhow::Result<StartRequest> {
    let text = |key: &str| message.get(key).and_then(Value::as_str).map(str::to_owned);
    let tracks = message.get("tracks").cloned().unwrap_or(Value::Null);
    let track = |key: &str| tracks.get(key).and_then(Value::as_str).map(str::to_owned);
    Ok(StartRequest {
        #[cfg(target_os = "linux")]
        restore_token: text("restoreToken"),
        source: text("source").ok_or_else(|| anyhow::anyhow!("start: missing source"))?,
        audio: message.get("audio").and_then(Value::as_bool).unwrap_or(false),
        fps: message.get("fps").and_then(Value::as_u64).unwrap_or(30).clamp(1, 60) as u32,
        max_height: message.get("maxHeight").and_then(Value::as_u64).unwrap_or(1080).clamp(240, 2160) as u32,
        tracks: TrackNames {
            screen: track("screen").ok_or_else(|| anyhow::anyhow!("start: missing tracks.screen"))?,
            screen_audio: track("screenAudio").ok_or_else(|| anyhow::anyhow!("start: missing tracks.screenAudio"))?,
        },
        exclude_pid: message.get("excludePid").and_then(Value::as_u64).map(|pid| pid as u32),
    })
}

#[cfg(windows)]
fn sources() -> Value {
    win::sources::list()
}

#[cfg(not(windows))]
fn sources() -> Value {
    json!({"t": "sources", "screens": [], "windows": []})
}

#[cfg(windows)]
use win::share::Share;

#[cfg(target_os = "linux")]
use linux::Share;

#[cfg(not(any(windows, target_os = "linux")))]
struct Share;

#[cfg(not(any(windows, target_os = "linux")))]
impl Share {
    fn start(_request: StartRequest, out: Out, _signaller: Arc<Signaller>) -> Self {
        out.emit(&json!({"t": "state", "state": "ended", "reason": "native screen share is unavailable on this platform"}));
        Share
    }
    fn stop(self, _reason: &str) {}
    fn record(&self, _path: &str) -> anyhow::Result<()> {
        anyhow::bail!("recording needs the native share")
    }
    fn stop_record(&self, _reason: &str) {}
}