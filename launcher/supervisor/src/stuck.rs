//! What a start that never got ready was doing when its time ran out, for the counts: numbers and the fixed words
//! below, never a path, a file or another program's name. It is read on its own thread shortly before the limit, so
//! closing the copy never waits on it; what a struggling computer doesn't answer in time is left out.
use std::sync::mpsc::Receiver;

/// How long before the ready limit the reading starts, and how far apart its two samples are.
pub const BEFORE_LIMIT_S: f64 = 2.5;
#[cfg(windows)]
pub const SAMPLE_MS: u64 = 1500;

#[derive(Clone, Debug, Default)]
pub struct Reading {
    /// How far it got: "engine" (only the engine runs), "bun" (Stella's host runs too), "webview".
    pub reached: Option<&'static str>,
    /// Stella's own processes used the processor ("busy") or waited ("idle").
    pub app: Option<&'static str>,
    /// The whole computer, in tens of percent.
    pub cpu_free: Option<u32>,
    pub memory_free: Option<u32>,
    /// The disk Stella is on: "busy" or "quiet".
    pub disk: Option<&'static str>,
    /// In the engine: "driver" (the graphics card's own), "software", "system" (only Windows' part) or "none".
    pub graphics: Option<&'static str>,
}

#[derive(Clone, Debug)]
pub struct Stuck {
    pub reading: Reading,
    pub close_seconds: u32,
}

impl Stuck {
    pub fn json(&self) -> String {
        let r = &self.reading;
        let word = |k: &str, v: Option<&str>| v.map(|v| format!(",\"{k}\":\"{v}\"")).unwrap_or_default();
        let tens = |k: &str, v: Option<u32>| v.map(|v| format!(",\"{k}\":{}", (v.min(100) + 5) / 10 * 10)).unwrap_or_default();
        format!(
            "{{\"closeSeconds\":{}{}{}{}{}{}{}}}",
            self.close_seconds.min(3600),
            word("reached", r.reached),
            word("app", r.app),
            tens("cpuFree", r.cpu_free),
            tens("memoryFree", r.memory_free),
            word("disk", r.disk),
            word("graphics", r.graphics)
        )
    }
}

pub fn reached(names: &[String]) -> Option<&'static str> {
    let has = |n: &str| names.iter().any(|x| x.to_ascii_lowercase().trim_end_matches(".exe") == n);
    if has("msedgewebview2") {
        Some("webview")
    } else if has("bun") {
        Some("bun")
    } else {
        (!names.is_empty()).then_some("engine")
    }
}

/// The reading, once the limit has passed; it has normally been there for half a second.
pub fn take(from: Option<Receiver<Reading>>) -> Reading {
    from.and_then(|r| r.recv_timeout(std::time::Duration::from_millis(500)).ok()).unwrap_or_default()
}
