//! Saves the files an agent downloads in the user's own browser straight into
//! the agent's download folder, so Chrome never shows its "Save as" prompt.
//!
//! The extension refuses `Browser.setDownloadBehavior`, so the service catches
//! downloads before Chrome's download manager sees them, with methods any tab
//! debugger may use:
//! - A document response that would download (an attachment, or a type Chrome
//!   cannot show) pauses at the Fetch response stage; its body is streamed to
//!   disk and the navigation is dropped, so the page stays as it was. Only
//!   documents pause: subresources never do.
//! - `<a download>` for blob:, data: and same-origin URLs, which Chrome hands
//!   to its download manager without a request a tab debugger can intercept,
//!   is taken in the page by `download_hook.js`. The service keeps one
//!   `Runtime.evaluate` waiting in each document for the hook's messages and
//!   answers in the next one. A binding would need `Runtime.enable`, which
//!   bot detectors notice, and would show the page a global.
//!
//! Each saved file is listed in the folder's `.downloads.jsonl`, the ledger
//! the runtime's `browser.downloads()` and `tab.waitForDownload()` read for
//! Stella's own browser too.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as SyncMutex, Weak};
use std::time::{Duration, Instant};

use base64::Engine;
use serde_json::{json, Value};
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::watch;

use super::cdp::client::{CdpClient, MAIN_WORLD_PARAM};
use super::cdp::types::CdpEvent;

const CHANNEL: &str = "stella-downloads-c4f1e7a9";
const HOOK: &str = include_str!("download_hook.js");
pub const LEDGER: &str = ".downloads.jsonl";
const READ_CHUNK: u64 = 1024 * 1024;
const STALE_TRANSFER: Duration = Duration::from_secs(120);
const MAX_FILENAME_CHARS: usize = 180;
const ABSENT_RETRIES: u32 = 6;

pub fn document_response_pattern() -> Value {
    json!({ "urlPattern": "*", "resourceType": "Document", "requestStage": "Response" })
}

pub fn is_response_stage(params: &Value) -> bool {
    params.get("responseStatusCode").is_some() || params.get("responseErrorReason").is_some()
}

#[derive(Clone)]
pub struct Downloads {
    inner: Arc<Inner>,
}

struct Inner {
    client: Arc<CdpClient>,
    dir: SyncMutex<Option<PathBuf>>,
    /// Only this service's polls know it, so the page cannot answer them.
    key: String,
    hooks: SyncMutex<HashMap<String, Hook>>,
    reserved: SyncMutex<HashSet<PathBuf>>,
    transfers: SyncMutex<HashMap<(String, String), PageTransfer>>,
}

struct Hook {
    script: Option<String>,
    root_frame: Option<String>,
    navigated: watch::Sender<u64>,
}

struct PageTransfer {
    file: File,
    record: Record,
    part: PathBuf,
    last_seen: Instant,
}

#[derive(Clone)]
struct Record {
    id: String,
    path: PathBuf,
    url: String,
    mime: String,
    received: u64,
    total: u64,
    started_at: u64,
}

impl Downloads {
    pub fn new(client: Arc<CdpClient>) -> Self {
        let downloads = Self {
            inner: Arc::new(Inner {
                client,
                key: format!("stella-dl-{}", uuid::Uuid::new_v4().simple()),
                dir: SyncMutex::default(),
                hooks: SyncMutex::default(),
                reserved: SyncMutex::default(),
                transfers: SyncMutex::default(),
            }),
        };
        tokio::spawn(watch(
            downloads.inner.client.subscribe(),
            Arc::downgrade(&downloads.inner),
        ));
        downloads
    }

    pub fn set_dir(&self, dir: Option<&str>) {
        let dir = dir
            .map(str::trim)
            .filter(|dir| !dir.is_empty())
            .map(PathBuf::from)
            .filter(|dir| dir.is_absolute());
        let Some(dir) = dir else {
            return;
        };
        *self.inner.dir.lock().unwrap() = Some(dir);
    }

    pub fn enabled(&self) -> bool {
        self.inner.dir.lock().unwrap().is_some()
    }

    pub async fn install(&self, session_id: &str) {
        if !self.enabled() || self.inner.hooks.lock().unwrap().contains_key(session_id) {
            return;
        }
        let client = &self.inner.client;
        let _ = client
            .send_command_no_params("Page.enable", Some(session_id))
            .await;
        let root_frame = client
            .send_command_no_params("Page.getFrameTree", Some(session_id))
            .await
            .ok()
            .and_then(|tree| {
                tree.pointer("/frameTree/frame/id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            });
        let source = HOOK
            .replace("__KEY__", &self.inner.key)
            .replace("__CHANNEL__", CHANNEL);
        let added = client
            .send_command(
                "Page.addScriptToEvaluateOnNewDocument",
                Some(json!({ "source": source, "runImmediately": true })),
                Some(session_id),
            )
            .await;
        let Ok(added) = added else {
            return;
        };
        let script = added
            .get("identifier")
            .and_then(Value::as_str)
            .map(str::to_string);
        let (navigated, seen) = watch::channel(0u64);
        {
            let mut hooks = self.inner.hooks.lock().unwrap();
            if hooks.contains_key(session_id) {
                return;
            }
            hooks.insert(
                session_id.to_string(),
                Hook {
                    script,
                    root_frame,
                    navigated,
                },
            );
        }
        tokio::spawn(poll(
            Arc::downgrade(&self.inner),
            session_id.to_string(),
            seen,
        ));
    }

    pub async fn release(&self) {
        let sessions: Vec<(String, Hook)> = self.inner.hooks.lock().unwrap().drain().collect();
        let client = &self.inner.client;
        let off = format!(
            "dispatchEvent(new CustomEvent({}, {{ detail: {{ off: true }} }}))",
            json!(CHANNEL)
        );
        for (session_id, hook) in sessions {
            if let Some(identifier) = hook.script {
                let _ = client
                    .send_command(
                        "Page.removeScriptToEvaluateOnNewDocument",
                        Some(json!({ "identifier": identifier })),
                        Some(&session_id),
                    )
                    .await;
            }
            let _ = client
                .send_command(
                    "Runtime.evaluate",
                    Some(json!({ "expression": off, MAIN_WORLD_PARAM: true })),
                    Some(&session_id),
                )
                .await;
        }
        self.forget_all();
    }

    pub fn forget(&self, session_id: &str) {
        self.inner.hooks.lock().unwrap().remove(session_id);
        let gone: Vec<PageTransfer> = {
            let mut transfers = self.inner.transfers.lock().unwrap();
            let keys: Vec<(String, String)> = transfers
                .keys()
                .filter(|(session, _)| session == session_id)
                .cloned()
                .collect();
            keys.into_iter()
                .filter_map(|key| transfers.remove(&key))
                .collect()
        };
        for transfer in gone {
            self.inner.abandon(transfer);
        }
    }

    pub fn forget_all(&self) {
        self.inner.hooks.lock().unwrap().clear();
        let gone: Vec<PageTransfer> = self
            .inner
            .transfers
            .lock()
            .unwrap()
            .drain()
            .map(|(_, transfer)| transfer)
            .collect();
        for transfer in gone {
            self.inner.abandon(transfer);
        }
    }

    pub async fn answer_response(&self, event: CdpEvent) {
        let Some(session_id) = event.session_id.clone() else {
            return;
        };
        let params = &event.params;
        let request_id = params
            .get("requestId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let client = self.inner.client.clone();
        let dir = self.inner.dir.lock().unwrap().clone();
        let download = dir
            .filter(|_| params.get("responseErrorReason").is_none())
            .and_then(|dir| {
                let status = params.get("responseStatusCode").and_then(Value::as_i64)?;
                let headers = Headers::from_fetch(params.get("responseHeaders"));
                is_download(status, &headers).then_some((dir, headers))
            });
        let Some((dir, headers)) = download else {
            continue_response(&client, &session_id, &request_id).await;
            return;
        };
        let url = params
            .pointer("/request/url")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let mime = headers.mime();
        let filename = choose_filename(
            headers.get("content-disposition").unwrap_or_default(),
            "",
            &url,
            &mime,
        );
        let total = headers
            .get("content-length")
            .and_then(|length| length.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let Ok((path, part, file)) = self.inner.open(&dir, &filename) else {
            continue_response(&client, &session_id, &request_id).await;
            return;
        };
        let mut record = Record {
            id: uuid::Uuid::new_v4().to_string(),
            path,
            url,
            mime,
            received: 0,
            total,
            started_at: now_ms(),
        };
        self.inner
            .announce(&session_id, &record, params.get("frameId"));
        let saved = stream_body(&client, &session_id, &request_id, file, &mut record).await;
        let _ = client
            .send_command(
                "Fetch.failRequest",
                Some(json!({ "requestId": request_id, "errorReason": "Aborted" })),
                Some(&session_id),
            )
            .await;
        match saved {
            Ok(()) => {
                if record.total == 0 {
                    record.total = record.received;
                }
                self.inner
                    .finish(Some(&session_id), record, &part, "completed");
            }
            Err(_) => self
                .inner
                .finish(Some(&session_id), record, &part, "interrupted"),
        }
    }
}

async fn continue_response(client: &CdpClient, session_id: &str, request_id: &str) {
    let params = json!({ "requestId": request_id });
    if client
        .send_command(
            "Fetch.continueResponse",
            Some(params.clone()),
            Some(session_id),
        )
        .await
        .is_err()
    {
        let _ = client
            .send_command("Fetch.continueRequest", Some(params), Some(session_id))
            .await;
    }
}

async fn stream_body(
    client: &CdpClient,
    session_id: &str,
    request_id: &str,
    mut file: File,
    record: &mut Record,
) -> Result<(), String> {
    let stream = client
        .send_command(
            "Fetch.takeResponseBodyAsStream",
            Some(json!({ "requestId": request_id })),
            Some(session_id),
        )
        .await
        .ok()
        .and_then(|taken| {
            taken
                .get("stream")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    let Some(stream) = stream else {
        let body = client
            .send_command(
                "Fetch.getResponseBody",
                Some(json!({ "requestId": request_id })),
                Some(session_id),
            )
            .await?;
        let bytes = decode_body(&body)?;
        file.write_all(&bytes).map_err(|error| error.to_string())?;
        record.received = bytes.len() as u64;
        return file.sync_all().map_err(|error| error.to_string());
    };
    let result = async {
        loop {
            let read = client
                .send_command(
                    "IO.read",
                    Some(json!({ "handle": stream, "size": READ_CHUNK })),
                    Some(session_id),
                )
                .await?;
            let bytes = decode_body(&read)?;
            if !bytes.is_empty() {
                file.write_all(&bytes).map_err(|error| error.to_string())?;
                record.received += bytes.len() as u64;
            }
            if read.get("eof").and_then(Value::as_bool).unwrap_or(false) {
                return file.sync_all().map_err(|error| error.to_string());
            }
        }
    }
    .await;
    let _ = client
        .send_command(
            "IO.close",
            Some(json!({ "handle": stream })),
            Some(session_id),
        )
        .await;
    result
}

fn decode_body(value: &Value) -> Result<Vec<u8>, String> {
    let data = value
        .get("data")
        .or_else(|| value.get("body"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    if value
        .get("base64Encoded")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|error| format!("Invalid download data: {}", error))
    } else {
        Ok(data.as_bytes().to_vec())
    }
}

impl Inner {
    fn open(&self, dir: &Path, filename: &str) -> Result<(PathBuf, PathBuf, File), String> {
        fs::create_dir_all(dir).map_err(|error| error.to_string())?;
        let path = self.reserve(dir, filename)?;
        let part = dir.join(format!(".{}.part", uuid::Uuid::new_v4().simple()));
        match File::create(&part) {
            Ok(file) => Ok((path, part, file)),
            Err(error) => {
                self.reserved.lock().unwrap().remove(&path);
                Err(error.to_string())
            }
        }
    }

    fn reserve(&self, dir: &Path, filename: &str) -> Result<PathBuf, String> {
        let (stem, extension) = split_extension(filename);
        let mut reserved = self.reserved.lock().unwrap();
        for index in 0..10_000 {
            let name = match index {
                0 => filename.to_string(),
                n => format!("{} ({}){}", stem, n, extension),
            };
            let candidate = dir.join(name);
            if reserved.contains(&candidate) || candidate.exists() {
                continue;
            }
            reserved.insert(candidate.clone());
            return Ok(candidate);
        }
        Err("No free download filename".to_string())
    }

    fn announce(&self, session_id: &str, record: &Record, frame_id: Option<&Value>) {
        self.client.emit_event(CdpEvent {
            method: "Browser.downloadWillBegin".to_string(),
            params: json!({
                "frameId": frame_id.cloned().unwrap_or_else(|| json!("")),
                "guid": record.id,
                "url": record.url,
                "suggestedFilename": file_name(&record.path),
            }),
            session_id: Some(session_id.to_string()),
        });
    }

    fn finish(&self, session_id: Option<&str>, mut record: Record, part: &Path, state: &str) {
        let completed = state == "completed" && fs::rename(part, &record.path).is_ok();
        if !completed {
            let _ = fs::remove_file(part);
        }
        self.reserved.lock().unwrap().remove(&record.path);
        let state = if completed {
            "completed"
        } else {
            "interrupted"
        };
        if completed {
            record.total = record.total.max(record.received);
        }
        let finished_at = now_ms();
        self.client.emit_event(CdpEvent {
            method: "Browser.downloadProgress".to_string(),
            params: json!({
                "guid": record.id,
                "totalBytes": record.total,
                "receivedBytes": record.received,
                "state": if completed { "completed" } else { "canceled" },
                "filePath": if completed { json!(record.path.to_string_lossy()) } else { Value::Null },
            }),
            session_id: session_id.map(str::to_string),
        });
        let Some(dir) = record.path.parent() else {
            return;
        };
        let line = json!({
            "id": record.id,
            "path": record.path.to_string_lossy(),
            "filename": file_name(&record.path),
            "url": record.url,
            "mimeType": record.mime,
            "state": state,
            "receivedBytes": record.received,
            "totalBytes": record.total,
            "startedAt": record.started_at,
            "finishedAt": finished_at,
        });
        if let Ok(mut ledger) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join(LEDGER))
        {
            let _ = ledger.write_all(format!("{}\n", line).as_bytes());
        }
    }

    fn abandon(&self, transfer: PageTransfer) {
        drop(transfer.file);
        self.finish(None, transfer.record, &transfer.part, "interrupted");
    }

    fn on_message(&self, session_id: &str, message: &Value) -> Option<Value> {
        let text = |key: &str| {
            message
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        let id = text("id");
        if id.is_empty() || id.len() > 64 {
            return None;
        }
        let key = (session_id.to_string(), id.clone());
        self.sweep();
        match text("t").as_str() {
            "begin" => {
                let dir = self.dir.lock().unwrap().clone();
                let total = message.get("size").and_then(Value::as_u64).unwrap_or(0);
                let url = text("url");
                let mime = text("mime");
                let filename = choose_filename(&text("disposition"), &text("name"), &url, &mime);
                let opened = dir
                    .ok_or_else(|| "No download folder".to_string())
                    .and_then(|dir| self.open(&dir, &filename));
                let Ok((path, part, file)) = opened else {
                    return Some(json!({ "id": id, "ok": false }));
                };
                let record = Record {
                    id: uuid::Uuid::new_v4().to_string(),
                    path,
                    url: if url.starts_with("data:") {
                        url.chars().take(64).collect()
                    } else {
                        url
                    },
                    mime,
                    received: 0,
                    total,
                    started_at: now_ms(),
                };
                self.announce(session_id, &record, None);
                self.transfers.lock().unwrap().insert(
                    key,
                    PageTransfer {
                        file,
                        record,
                        part,
                        last_seen: Instant::now(),
                    },
                );
                Some(json!({ "id": id, "ok": true, "want": 0 }))
            }
            "chunk" => {
                let at = message.get("at").and_then(Value::as_u64);
                let data = message
                    .get("data")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let answer = {
                    let mut transfers = self.transfers.lock().unwrap();
                    match transfers.get_mut(&key) {
                        None => json!({ "id": id, "error": "unknown download" }),
                        Some(transfer) => {
                            transfer.last_seen = Instant::now();
                            let expected = transfer.record.received;
                            match (at == Some(expected))
                                .then(|| base64::engine::general_purpose::STANDARD.decode(data))
                            {
                                None => json!({ "id": id, "want": expected }),
                                Some(Err(_)) => json!({ "id": id, "want": expected }),
                                Some(Ok(bytes)) => {
                                    let fits =
                                        expected + bytes.len() as u64 <= transfer.record.total;
                                    match fits && transfer.file.write_all(&bytes).is_ok() {
                                        true => {
                                            transfer.record.received += bytes.len() as u64;
                                            json!({ "id": id, "want": transfer.record.received })
                                        }
                                        false => json!({ "id": id, "error": "write failed" }),
                                    }
                                }
                            }
                        }
                    }
                };
                if answer.get("error").is_some() {
                    if let Some(transfer) = self.transfers.lock().unwrap().remove(&key) {
                        self.abandon(transfer);
                    }
                }
                Some(answer)
            }
            "end" => {
                let transfer = self.transfers.lock().unwrap().remove(&key);
                let Some(transfer) = transfer else {
                    return Some(json!({ "id": id, "error": "unknown download" }));
                };
                let whole = transfer.record.received == transfer.record.total
                    && transfer.file.sync_all().is_ok();
                let path = transfer.record.path.to_string_lossy().to_string();
                drop(transfer.file);
                self.finish(
                    Some(session_id),
                    transfer.record,
                    &transfer.part,
                    if whole { "completed" } else { "interrupted" },
                );
                Some(match whole {
                    true => json!({ "id": id, "done": true, "path": path }),
                    false => json!({ "id": id, "error": "incomplete" }),
                })
            }
            "abort" => {
                if let Some(transfer) = self.transfers.lock().unwrap().remove(&key) {
                    self.abandon(transfer);
                }
                None
            }
            _ => None,
        }
    }

    fn poll_expression(&self, answers: &[Value]) -> String {
        format!(
            "(() => {{ const d = {{ answers: {}, taken: false }}; const p = new Promise((r) => {{ d.resolve = r; }}); dispatchEvent(new CustomEvent({}, {{ detail: d }})); return d.taken ? p : \"absent\"; }})()",
            Value::from(answers.to_vec()),
            json!(self.key),
        )
    }

    fn navigated(&self, session_id: &str, frame: &Value) {
        let hooks = self.hooks.lock().unwrap();
        let Some(hook) = hooks.get(session_id) else {
            return;
        };
        let id = frame.get("id").and_then(Value::as_str);
        let root = match &hook.root_frame {
            Some(root) => id == Some(root.as_str()),
            None => frame.get("parentId").is_none(),
        };
        if root {
            hook.navigated.send_modify(|count| *count += 1);
        }
    }

    fn sweep(&self) {
        let stale: Vec<PageTransfer> = {
            let mut transfers = self.transfers.lock().unwrap();
            let keys: Vec<(String, String)> = transfers
                .iter()
                .filter(|(_, transfer)| transfer.last_seen.elapsed() > STALE_TRANSFER)
                .map(|(key, _)| key.clone())
                .collect();
            keys.into_iter()
                .filter_map(|key| transfers.remove(&key))
                .collect()
        };
        for transfer in stale {
            self.abandon(transfer);
        }
    }
}

async fn watch(mut events: tokio::sync::broadcast::Receiver<CdpEvent>, inner: Weak<Inner>) {
    loop {
        let event = match events.recv().await {
            Ok(event) => event,
            Err(RecvError::Lagged(_)) => continue,
            Err(RecvError::Closed) => return,
        };
        if event.method != "Page.frameNavigated" {
            continue;
        }
        let Some(inner) = inner.upgrade() else {
            return;
        };
        if let (Some(session_id), Some(frame)) =
            (event.session_id.as_deref(), event.params.get("frame"))
        {
            inner.navigated(session_id, frame);
        }
    }
}

async fn poll(inner: Weak<Inner>, session_id: String, mut navigated: watch::Receiver<u64>) {
    let mut answers: Vec<Value> = Vec::new();
    let mut absent = 0u32;
    loop {
        if navigated.has_changed().is_err() {
            return;
        }
        navigated.borrow_and_update();
        let Some((client, expression)) = inner
            .upgrade()
            .map(|inner| (inner.client.clone(), inner.poll_expression(&answers)))
        else {
            return;
        };
        let asked = client.send_command(
            "Runtime.evaluate",
            Some(json!({
                "expression": expression,
                "awaitPromise": true,
                "returnByValue": true,
                MAIN_WORLD_PARAM: true,
            })),
            Some(&session_id),
        );
        // A new document makes the waiting evaluate moot (one put in the
        // back/forward cache would not answer for a while).
        let reply = tokio::select! {
            reply = asked => Some(reply),
            changed = navigated.changed() => {
                if changed.is_err() {
                    return;
                }
                None
            }
        };
        answers.clear();
        let value = reply
            .and_then(Result::ok)
            .filter(|reply| reply.get("exceptionDetails").is_none())
            .and_then(|reply| reply.pointer("/result/value").cloned());
        match value {
            Some(Value::Array(messages)) => {
                absent = 0;
                let Some(inner) = inner.upgrade() else {
                    return;
                };
                answers.extend(
                    messages
                        .iter()
                        .filter_map(|message| inner.on_message(&session_id, message)),
                );
            }
            Some(Value::String(text)) if text == "off" && absent == 0 => absent = 1,
            _ if absent < ABSENT_RETRIES => {
                let wait = Duration::from_millis(50 << absent);
                absent += 1;
                tokio::select! {
                    _ = tokio::time::sleep(wait) => {}
                    changed = navigated.changed() => {
                        if changed.is_err() {
                            return;
                        }
                        absent = 0;
                    }
                }
            }
            _ => {
                absent = 0;
                if navigated.changed().await.is_err() {
                    return;
                }
            }
        }
    }
}

struct Headers(Vec<(String, String)>);

impl Headers {
    fn from_fetch(value: Option<&Value>) -> Self {
        let pairs = value
            .and_then(Value::as_array)
            .map(|headers| {
                headers
                    .iter()
                    .filter_map(|header| {
                        Some((
                            header.get("name")?.as_str()?.to_ascii_lowercase(),
                            header.get("value")?.as_str()?.to_string(),
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default();
        Self(pairs)
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.0
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    fn mime(&self) -> String {
        self.get("content-type")
            .and_then(|value| value.split(';').next())
            .map(|mime| mime.trim().to_ascii_lowercase())
            .unwrap_or_default()
    }
}

/// Whether Chrome would hand this document response to its download manager:
/// an attachment, or a type it has no viewer for. Unsure cases render.
fn is_download(status: i64, headers: &Headers) -> bool {
    if !(200..300).contains(&status) || status == 204 || status == 205 {
        return false;
    }
    let disposition = headers.get("content-disposition").unwrap_or_default();
    let kind = disposition
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if kind == "attachment" {
        return true;
    }
    if kind == "inline" {
        return false;
    }
    let mime = headers.mime();
    !mime.is_empty() && !renders(&mime)
}

fn renders(mime: &str) -> bool {
    let Some((kind, subtype)) = mime.split_once('/') else {
        return true;
    };
    if subtype.ends_with("+xml") || subtype.ends_with("+json") {
        return true;
    }
    match kind {
        "text" | "multipart" => true,
        "image" => !matches!(
            subtype,
            "tiff"
                | "x-tiff"
                | "vnd.adobe.photoshop"
                | "x-photoshop"
                | "heic"
                | "heif"
                | "x-xcf"
                | "x-raw"
                | "x-dcraw"
        ),
        "audio" | "video" => !matches!(
            subtype,
            "x-msvideo"
                | "x-ms-wmv"
                | "x-ms-asf"
                | "x-flv"
                | "x-matroska-3d"
                | "x-ms-wma"
                | "vnd.rn-realaudio"
                | "x-realaudio"
        ),
        "application" => {
            matches!(
                subtype,
                "json"
                    | "xml"
                    | "xhtml+xml"
                    | "javascript"
                    | "ecmascript"
                    | "x-javascript"
                    | "pdf"
                    | "x-pdf"
                    | "x-shockwave-flash"
                    | "signed-exchange"
                    | "wasm"
            ) || subtype.starts_with("x-www-form-urlencoded")
        }
        // Unknown top-level types: Chrome sniffs or renders; leave them be.
        _ => true,
    }
}

/// The name Chrome would pick: the Content-Disposition filename (RFC 6266,
/// `filename*` first), then the page's `download` name, then the URL, with an
/// extension from the type when the name has none.
pub(crate) fn choose_filename(disposition: &str, suggested: &str, url: &str, mime: &str) -> String {
    let picked = disposition_filename(disposition)
        .filter(|name| !name.trim().is_empty())
        .or_else(|| Some(suggested.to_string()).filter(|name| !name.trim().is_empty()))
        .or_else(|| url_filename(url))
        .unwrap_or_default();
    let mut name = sanitize(&picked);
    if split_extension(&name).1.is_empty() {
        if let Some(extension) = extension_for(mime) {
            name.push('.');
            name.push_str(extension);
        }
    }
    name
}

fn disposition_filename(value: &str) -> Option<String> {
    let mut plain = None;
    let mut extended = None;
    for (key, raw) in disposition_params(value) {
        match key.as_str() {
            "filename*" => extended = extended.or_else(|| decode_extended(&raw)),
            "filename" => plain = plain.or(Some(decode_plain(&raw))),
            _ => {}
        }
    }
    extended.or(plain)
}

fn disposition_params(value: &str) -> Vec<(String, String)> {
    let mut params = Vec::new();
    let mut chars = value.chars().peekable();
    for c in chars.by_ref() {
        if c == ';' {
            break;
        }
    }
    loop {
        while chars.peek().is_some_and(|c| c.is_whitespace() || *c == ';') {
            chars.next();
        }
        let mut key = String::new();
        while let Some(&c) = chars.peek() {
            if c == '=' || c == ';' {
                break;
            }
            key.push(c);
            chars.next();
        }
        if key.trim().is_empty() && chars.peek().is_none() {
            break;
        }
        let mut raw = String::new();
        if chars.peek() == Some(&'=') {
            chars.next();
            while chars.peek().is_some_and(|c| c.is_whitespace()) {
                chars.next();
            }
            if chars.peek() == Some(&'"') {
                chars.next();
                while let Some(c) = chars.next() {
                    match c {
                        '\\' => {
                            if let Some(escaped) = chars.next() {
                                raw.push(escaped);
                            }
                        }
                        '"' => break,
                        c => raw.push(c),
                    }
                }
                while chars.peek().is_some_and(|c| *c != ';') {
                    chars.next();
                }
            } else {
                while let Some(&c) = chars.peek() {
                    if c == ';' {
                        break;
                    }
                    raw.push(c);
                    chars.next();
                }
                raw = raw.trim().to_string();
            }
        }
        params.push((key.trim().to_ascii_lowercase(), raw));
        if chars.peek().is_none() {
            break;
        }
    }
    params
}

/// RFC 5987 `charset'language'percent-encoded`.
fn decode_extended(raw: &str) -> Option<String> {
    let mut parts = raw.splitn(3, '\'');
    let charset = parts.next()?.trim().to_ascii_lowercase();
    let _language = parts.next()?;
    let bytes = percent_decode(parts.next()?);
    match charset.as_str() {
        "utf-8" | "utf8" | "" => String::from_utf8(bytes).ok(),
        "iso-8859-1" | "latin1" | "us-ascii" => Some(bytes.iter().map(|b| *b as char).collect()),
        _ => None,
    }
}

/// A plain `filename=` may carry raw UTF-8 (seen here as Latin-1 characters)
/// or percent escapes, which Chrome both decode.
fn decode_plain(raw: &str) -> String {
    let latin1 = raw.chars().all(|c| (c as u32) < 0x100);
    if latin1 && raw.chars().any(|c| (c as u32) >= 0x80) {
        let bytes: Vec<u8> = raw.chars().map(|c| c as u8).collect();
        if let Ok(text) = String::from_utf8(bytes) {
            return text;
        }
    }
    if raw.contains('%') {
        if let Ok(text) = String::from_utf8(percent_decode(raw)) {
            return text;
        }
    }
    raw.to_string()
}

fn percent_decode(raw: &str) -> Vec<u8> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
            if let Some(byte) = hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    out
}

fn url_filename(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https" | "file" | "ftp") {
        return None;
    }
    let segment = parsed
        .path_segments()?
        .rev()
        .find(|segment| !segment.is_empty())?;
    let decoded = String::from_utf8_lossy(&percent_decode(segment)).into_owned();
    Some(decoded).filter(|name| !name.trim().is_empty())
}

fn sanitize(raw: &str) -> String {
    let base = raw.replace('\\', "/");
    let base = base.rsplit('/').next().unwrap_or_default();
    let mut cleaned = String::new();
    let mut replaced = false;
    for c in base.chars() {
        let bad = (c as u32) < 0x20 || (c as u32) == 0x7f || "<>:\"/\\|?*".contains(c);
        if bad {
            if !replaced {
                cleaned.push('_');
            }
            replaced = true;
        } else {
            cleaned.push(c);
            replaced = false;
        }
    }
    let cleaned = cleaned.trim().trim_start_matches('.').trim().to_string();
    if cleaned.is_empty() {
        return "download".to_string();
    }
    if cleaned.chars().count() <= MAX_FILENAME_CHARS {
        return cleaned;
    }
    let (stem, extension) = split_extension(&cleaned);
    let extension: String = extension.chars().take(20).collect();
    let keep = MAX_FILENAME_CHARS.saturating_sub(extension.chars().count());
    format!(
        "{}{}",
        stem.chars().take(keep).collect::<String>(),
        extension
    )
}

fn split_extension(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(index) if index > 0 && index < name.len() - 1 => (&name[..index], &name[index..]),
        _ => (name, ""),
    }
}

fn extension_for(mime: &str) -> Option<&'static str> {
    Some(match mime {
        "application/pdf" => "pdf",
        "application/zip" | "application/x-zip-compressed" => "zip",
        "application/gzip" | "application/x-gzip" => "gz",
        "application/x-tar" => "tar",
        "application/x-7z-compressed" => "7z",
        "application/json" => "json",
        "application/xml" | "text/xml" => "xml",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => "xlsx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => "docx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" => "pptx",
        "application/vnd.ms-excel" => "xls",
        "application/msword" => "doc",
        "text/csv" => "csv",
        "text/plain" => "txt",
        "text/html" => "html",
        "text/calendar" => "ics",
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "audio/mpeg" => "mp3",
        "audio/wav" | "audio/x-wav" => "wav",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        _ => return None,
    })
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}
