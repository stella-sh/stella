//! Electron's `powerSaveBlocker`, held by the OS against this process so nothing outlives it:
//! - Windows, as Chromium does: a kernel power request (`PowerCreateRequest`) set as
//!   system-required, plus display-required for `prevent-display-sleep`.
//! - Linux: a logind inhibitor (`org.freedesktop.login1.Manager.Inhibit`), which lasts as long
//!   as its file descriptor; a crash closes it, where a `systemd-inhibit` child would live on.
//! - macOS: the host's `caffeinate -w <pid>` already ends with the host.
//!
//! One worker thread runs every request in order, so an unblock never overtakes its block and a
//! slow system bus never stalls the UI thread.

use serde_json::{Value, json};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Mutex, OnceLock};

type Job = (Option<u64>, Op);

enum Op {
    Block { id: u32, display: bool, reason: String },
    Unblock { id: u32 },
    UnblockAll,
}

static HELD: Mutex<Vec<u32>> = Mutex::new(Vec::new());

/// Whether the host holds any power block.
pub fn active() -> bool {
    !HELD.lock().unwrap_or_else(|e| e.into_inner()).is_empty()
}

fn id(v: &Value) -> Result<u32, String> {
    v.get("id").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()).ok_or_else(|| "power: id missing".to_string())
}

pub fn command(rid: Option<u64>, cmd: &str, v: &Value) {
    let op = match id(v) {
        Ok(id) if cmd == "power.block" => Op::Block {
            id,
            display: v.get("display").and_then(Value::as_bool).unwrap_or(false),
            reason: v.get("reason").and_then(Value::as_str).filter(|r| !r.is_empty()).unwrap_or("Stella is working").to_owned(),
        },
        Ok(id) => Op::Unblock { id },
        Err(e) => return crate::engine::reply(rid, Err(e)),
    };
    {
        let mut held = HELD.lock().unwrap_or_else(|e| e.into_inner());
        match &op {
            Op::Block { id, .. } if !held.contains(id) => held.push(*id),
            Op::Unblock { id } => held.retain(|h| h != id),
            _ => {}
        }
    }
    if send((rid, op)).is_err() {
        crate::engine::reply(rid, Err("power: the blocker thread stopped".into()));
    }
}

/// A fresh host VM generation numbers its blockers from scratch: lift every hold the dead one left.
pub fn release_all() {
    HELD.lock().unwrap_or_else(|e| e.into_inner()).clear();
    let _ = send((None, Op::UnblockAll));
}

fn send(job: Job) -> Result<(), std::sync::mpsc::SendError<Job>> {
    static WORKER: OnceLock<Mutex<Sender<Job>>> = OnceLock::new();
    let worker = WORKER.get_or_init(|| {
        let (send, receive) = channel::<Job>();
        std::thread::spawn(move || {
            let mut held = std::collections::HashMap::new();
            for (rid, op) in receive {
                let result = match op {
                    Op::Block { id, .. } if held.contains_key(&id) => Ok(json!(true)),
                    Op::Block { id, display, reason } => os::hold(display, &reason).map(|h| {
                        held.insert(id, h);
                        json!(true)
                    }),
                    Op::Unblock { id } => Ok(json!(held.remove(&id).is_some())),
                    Op::UnblockAll => {
                        held.clear();
                        Ok(json!(true))
                    }
                };
                crate::engine::reply_any_thread(rid, result);
            }
        });
        Mutex::new(send)
    });
    worker.lock().unwrap_or_else(|e| e.into_inner()).send(job)
}

#[cfg(windows)]
mod os {
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::Power::{
        POWER_REQUEST_TYPE, PowerClearRequest, PowerCreateRequest, PowerRequestDisplayRequired, PowerRequestSystemRequired, PowerSetRequest,
    };
    use windows::Win32::System::SystemServices::POWER_REQUEST_CONTEXT_VERSION;
    use windows::Win32::System::Threading::{POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0};
    use windows::core::PWSTR;

    pub struct Hold {
        handle: HANDLE,
        types: &'static [POWER_REQUEST_TYPE],
    }

    // SAFETY: a power request handle is a plain kernel handle, usable from any thread.
    unsafe impl Send for Hold {}

    impl Drop for Hold {
        fn drop(&mut self) {
            // SAFETY: the request this hold created and alone owns.
            unsafe {
                for &t in self.types {
                    let _ = PowerClearRequest(self.handle, t);
                }
                let _ = CloseHandle(self.handle);
            }
        }
    }

    pub fn hold(display: bool, reason: &str) -> Result<Hold, String> {
        let types: &'static [POWER_REQUEST_TYPE] =
            if display { &[PowerRequestSystemRequired, PowerRequestDisplayRequired] } else { &[PowerRequestSystemRequired] };
        let mut wide: Vec<u16> = reason.encode_utf16().chain(Some(0)).collect();
        let context = REASON_CONTEXT {
            Version: POWER_REQUEST_CONTEXT_VERSION,
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 { SimpleReasonString: PWSTR(wide.as_mut_ptr()) },
        };
        // SAFETY: `context` and the string it points at outlive the call, which copies them.
        let handle = unsafe { PowerCreateRequest(&context) }.map_err(|e| format!("PowerCreateRequest: {e}"))?;
        let mut hold = Hold { handle, types: &[] };
        for (i, &t) in types.iter().enumerate() {
            // SAFETY: the request created above.
            unsafe { PowerSetRequest(handle, t) }.map_err(|e| format!("PowerSetRequest: {e}"))?;
            hold.types = &types[..=i];
        }
        Ok(hold)
    }
}

#[cfg(target_os = "linux")]
mod os {
    /// The inhibitor's file descriptor; logind lifts the inhibitor when it closes.
    pub type Hold = zbus::zvariant::OwnedFd;

    pub fn hold(display: bool, reason: &str) -> Result<Hold, String> {
        use zbus::blocking::{Connection, Proxy};
        let err = |e: zbus::Error| format!("logind: {e}");
        let conn = Connection::system().map_err(err)?;
        let manager = Proxy::new(&conn, "org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager").map_err(err)?;
        let what = if display { "idle:sleep" } else { "sleep" };
        manager.call("Inhibit", &(what, "Stella", reason, "block")).map_err(err)
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
mod os {
    pub enum Hold {}

    pub fn hold(_display: bool, _reason: &str) -> Result<Hold, String> {
        Err("power.block: the host holds sleep off itself here".into())
    }
}
