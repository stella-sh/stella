use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Value, json};

/// stdout, one JSON object per line, shared by every thread.
#[derive(Clone)]
pub struct Out(Arc<Mutex<()>>);

impl Out {
    pub fn new() -> Self {
        Self(Arc::new(Mutex::new(())))
    }

    pub fn emit(&self, value: &Value) {
        let _guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let mut stdout = std::io::stdout().lock();
        let _ = serde_json::to_writer(&mut stdout, value);
        let _ = stdout.write_all(b"\n");
        let _ = stdout.flush();
    }

    pub fn state(&self, state: &str, reason: &str) {
        self.emit(&json!({"t": "state", "state": state, "reason": reason}));
    }
}

/// Signalling requests the host forwards to `social.callSignal` (leg "screen").
pub struct Signaller {
    out: Out,
    next: AtomicU64,
    #[cfg(target_os = "linux")]
    cancelled: std::sync::atomic::AtomicBool,
    pending: Mutex<HashMap<u64, mpsc::SyncSender<Result<Value>>>>,
}

impl Signaller {
    pub fn new(out: Out) -> Self {
        Self {
            out, next: AtomicU64::new(1), pending: Mutex::new(HashMap::new()),
            #[cfg(target_os = "linux")]
            cancelled: false.into(),
        }
    }

    // A portal can close while the offer is being made. Wake a pending
    // request and reject even one that hasn't registered its sender yet.
    #[cfg(target_os = "linux")]
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    pub fn reset(&self) {
        #[cfg(target_os = "linux")]
        self.cancelled.store(false, Ordering::Release);
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    pub fn request(&self, signal: Value, timeout: Duration) -> Result<Value> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::sync_channel(1);
        {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            #[cfg(target_os = "linux")]
            if self.cancelled.load(Ordering::Acquire) { bail!("stopped"); }
            pending.insert(id, tx);
        }
        self.out.emit(&json!({"t": "signal", "id": id, "signal": signal}));
        let result = rx.recv_timeout(timeout);
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        match result {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => bail!("signal {id} got no answer in {timeout:?}"),
            Err(mpsc::RecvTimeoutError::Disconnected) => bail!("signal {id} was dropped"),
        }
    }

    pub fn resolve(&self, message: &Value) {
        let Some(id) = message.get("id").and_then(Value::as_u64) else { return };
        let Some(tx) = self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id) else { return };
        let ok = message.get("ok").and_then(Value::as_bool).unwrap_or(false);
        let result = if ok {
            Ok(message.get("value").cloned().unwrap_or(Value::Null))
        } else {
            Err(anyhow!(
                "{}",
                message.get("error").and_then(Value::as_str).unwrap_or("signalling failed")
            ))
        };
        let _ = tx.send(result.context("social.callSignal"));
    }
}