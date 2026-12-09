//! The JSON-lines protocol `stella-engine --transpile-server` speaks: one `{ "id", "config", "modules" }` request
//! per line on the input, one `{ "id", "ok", "modules" | "error" }` reply per line on the output.

use std::io::{BufRead, Write};

use serde::Deserialize;

use crate::{Config, ModulesRequest, Pipeline, release_freed_memory};

#[derive(Deserialize)]
struct Request {
    id: u64,
    config: Config,
    #[serde(default)]
    modules: ModulesRequest,
}

pub fn serve(input: impl BufRead, output: impl Write) {
    let mut output = std::io::BufWriter::new(output);
    let mut pipeline = Pipeline::new();
    let mut send = |reply: serde_json::Value| -> bool { serde_json::to_writer(&mut output, &reply).is_ok() && output.write_all(b"\n").is_ok() && output.flush().is_ok() };
    if !send(serde_json::json!({ "id": 0, "ok": true })) {
        return;
    }
    for line in input.lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Request>(&line) {
            Ok(request) => match pipeline.build(&request.config, &request.modules) {
                Ok(modules) => serde_json::json!({ "id": request.id, "ok": true, "modules": modules }),
                Err(e) => serde_json::json!({ "id": request.id, "ok": false, "error": e.0 }),
            },
            Err(e) => serde_json::json!({ "id": -1, "ok": false, "error": format!("bad request: {e}") }),
        };
        if !send(reply) {
            break;
        }
        release_freed_memory();
    }
}

pub fn serve_stdio() {
    serve(std::io::stdin().lock(), std::io::stdout().lock());
}
