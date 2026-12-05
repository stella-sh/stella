//! JSON-lines server: one `{ "id", "config", "modules" }` request per line on stdin, one
//! `{ "id", "ok", "modules" | "error" }` reply per line on stdout.

use std::io::{BufRead, Write};

use serde::Deserialize;
use stella_transpile::{Config, ModulesRequest, Pipeline};

#[derive(Deserialize)]
struct Request {
    id: u64,
    config: Config,
    #[serde(default)]
    modules: ModulesRequest,
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn release_freed_memory() {
    unsafe extern "C" {
        fn malloc_trim(pad: usize) -> i32;
    }
    unsafe {
        malloc_trim(0);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn release_freed_memory() {}

fn main() {
    let stdin = std::io::stdin();
    let mut stdout = std::io::BufWriter::new(std::io::stdout().lock());
    let mut pipeline = Pipeline::new();
    writeln!(stdout, "{{\"id\":0,\"ok\":true}}").ok();
    stdout.flush().ok();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let request: Request = match serde_json::from_str(&line) {
            Ok(r) => r,
            Err(e) => {
                writeln!(stdout, "{}", serde_json::json!({ "id": -1, "ok": false, "error": format!("bad request: {e}") })).ok();
                stdout.flush().ok();
                continue;
            }
        };
        let reply = match pipeline.build(&request.config, &request.modules) {
            Ok(modules) => serde_json::json!({ "id": request.id, "ok": true, "modules": modules }),
            Err(e) => serde_json::json!({ "id": request.id, "ok": false, "error": e.0 }),
        };
        serde_json::to_writer(&mut stdout, &reply).ok();
        stdout.write_all(b"\n").ok();
        stdout.flush().ok();
        drop(reply);
        release_freed_memory();
    }
}