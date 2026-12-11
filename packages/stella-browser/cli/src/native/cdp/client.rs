use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::sync::{broadcast, mpsc, oneshot, Mutex};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

use super::types::{CdpCommand, CdpEvent, CdpMessage};

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<CdpMessage>>>>;
type WorldMap = Arc<Mutex<HashMap<String, i64>>>;

pub const ISOLATED_WORLD: &str = "stella-observation";
pub const MAIN_WORLD_PARAM: &str = "stellaMainWorld";
const CDP_COMMAND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

#[derive(Debug, Clone)]
pub struct RawCdpMessage {
    pub text: String,
    pub session_id: Option<String>,
}

type WsSink = futures_util::stream::SplitSink<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    Message,
>;

enum CdpSink {
    WebSocket(Mutex<WsSink>),
    Channel(mpsc::UnboundedSender<String>),
}

impl CdpSink {
    async fn send(&self, json: String) -> Result<(), String> {
        match self {
            CdpSink::WebSocket(sink) => sink
                .lock()
                .await
                .send(Message::Text(json))
                .await
                .map_err(|e| e.to_string()),
            CdpSink::Channel(sender) => sender
                .send(json)
                .map_err(|_| "the browser connection closed".to_string()),
        }
    }
}

pub struct CdpClient {
    sink: Arc<CdpSink>,
    next_id: AtomicU64,
    pending: PendingMap,
    event_tx: broadcast::Sender<CdpEvent>,
    page_event_tx: broadcast::Sender<CdpEvent>,
    raw_tx: broadcast::Sender<RawCdpMessage>,
    _reader_handle: tokio::task::JoinHandle<()>,
    frame_sessions: Arc<Mutex<HashMap<(String, String), String>>>,
    worlds: WorldMap,
}

fn world_param(method: &str, params: &Value) -> Option<&'static str> {
    let has = |key: &str| params.get(key).is_some();
    match method {
        "Runtime.evaluate" if !has("contextId") && !has("uniqueContextId") => Some("contextId"),
        "Runtime.callFunctionOn" if !has("objectId") && !has("executionContextId") => {
            Some("executionContextId")
        }
        "DOM.resolveNode" if !has("executionContextId") => Some("executionContextId"),
        _ => None,
    }
}

fn context_gone(error: &str) -> bool {
    error.contains("Cannot find context")
        || error.contains("Execution context was destroyed")
        || error.contains("Cannot find execution context")
}

impl CdpClient {
    pub async fn connect(url: &str) -> Result<Self, String> {
        // Use unlimited message/frame sizes to handle large CDP responses
        // (e.g. Accessibility.getFullAXTree) over remote WSS connections where
        // proxies may produce frames exceeding the default 16 MiB limit.
        let ws_config = WebSocketConfig {
            max_message_size: None,
            max_frame_size: None,
            ..Default::default()
        };

        let (ws_stream, _) =
            tokio_tungstenite::connect_async_with_config(url, Some(ws_config), false)
                .await
                .map_err(|e| format!("CDP WebSocket connect failed: {}", e))?;

        let (ws_tx, mut ws_rx) = ws_stream.split();
        let (incoming_tx, incoming_rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            while let Some(msg) = ws_rx.next().await {
                // Accept both Text and Binary frames — remote CDP proxies
                // (e.g. Browserless) may send responses as Binary frames.
                let text = match msg {
                    Ok(Message::Text(text)) => text,
                    Ok(Message::Binary(data)) => match String::from_utf8(data) {
                        Ok(text) => text,
                        Err(_) => continue,
                    },
                    Ok(Message::Close(_)) => break,
                    Ok(_) => continue,
                    Err(_) => break,
                };
                if incoming_tx.send(text).is_err() {
                    break;
                }
            }
        });
        Ok(Self::start(
            CdpSink::WebSocket(Mutex::new(ws_tx)),
            incoming_rx,
        ))
    }

    pub fn over_channel(
        outgoing: mpsc::UnboundedSender<String>,
        incoming: mpsc::UnboundedReceiver<String>,
    ) -> Self {
        Self::start(CdpSink::Channel(outgoing), incoming)
    }

    fn start(sink: CdpSink, mut incoming: mpsc::UnboundedReceiver<String>) -> Self {
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let (event_tx, _) = broadcast::channel(4096);
        let (page_event_tx, _) = broadcast::channel(4096);
        let (raw_tx, _) = broadcast::channel(512);

        let frame_sessions: Arc<Mutex<HashMap<(String, String), String>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let pending_clone = pending.clone();
        let event_tx_clone = event_tx.clone();
        let page_event_tx_clone = page_event_tx.clone();
        let raw_tx_clone = raw_tx.clone();
        let frame_sessions_clone = frame_sessions.clone();
        let worlds: WorldMap = Arc::new(Mutex::new(HashMap::new()));
        let worlds_clone = worlds.clone();

        let reader_handle = tokio::spawn(async move {
            while let Some(msg) = incoming.recv().await {
                if raw_tx_clone.receiver_count() > 0 {
                    let session_id = serde_json::from_str::<serde_json::Value>(&msg)
                        .ok()
                        .and_then(|v| v.get("sessionId")?.as_str().map(String::from));
                    let _ = raw_tx_clone.send(RawCdpMessage {
                        text: msg.clone(),
                        session_id,
                    });
                }

                let parsed: CdpMessage = match serde_json::from_str(&msg) {
                    Ok(m) => m,
                    Err(_) => continue,
                };

                if let Some(id) = parsed.id {
                    if let Ok(id) = u64::try_from(id) {
                        let mut pending = pending_clone.lock().await;
                        if let Some(tx) = pending.remove(&id) {
                            let _ = tx.send(parsed);
                        }
                    }
                } else if let Some(ref method) = parsed.method {
                    let main_frame_navigated = method == "Page.frameNavigated"
                        && parsed
                            .params
                            .as_ref()
                            .and_then(|params| params.pointer("/frame/parentId"))
                            .is_none();
                    if main_frame_navigated || method == "Runtime.executionContextsCleared" {
                        worlds_clone
                            .lock()
                            .await
                            .remove(parsed.session_id.as_deref().unwrap_or_default());
                    }
                    if method == "Target.detachedFromTarget" {
                        if let Some(detached) = parsed
                            .params
                            .as_ref()
                            .and_then(|params| params.get("sessionId"))
                            .and_then(Value::as_str)
                        {
                            worlds_clone.lock().await.remove(detached);
                            frame_sessions_clone
                                .lock()
                                .await
                                .retain(|(parent, _), child| {
                                    parent != detached && child != detached
                                });
                        }
                    }
                    let event = CdpEvent {
                        method: method.clone(),
                        params: parsed.params.clone().unwrap_or(Value::Null),
                        session_id: parsed.session_id.clone(),
                    };
                    if !method.starts_with("Network.") {
                        let _ = page_event_tx_clone.send(event.clone());
                    }
                    let _ = event_tx_clone.send(event);
                }
            }

            pending_clone.lock().await.clear();
        });

        Self {
            sink: Arc::new(sink),
            next_id: AtomicU64::new(1),
            pending,
            event_tx,
            page_event_tx,
            raw_tx,
            _reader_handle: reader_handle,
            frame_sessions,
            worlds,
        }
    }

    pub async fn send_command(
        &self,
        method: &str,
        params: Option<Value>,
        session_id: Option<&str>,
    ) -> Result<Value, String> {
        let mut params = params;
        let main_world = params
            .as_mut()
            .and_then(Value::as_object_mut)
            .and_then(|object| object.remove(MAIN_WORLD_PARAM))
            .is_some_and(|value| value != Value::Bool(false));
        let key = match (&params, main_world) {
            (Some(p), false) => world_param(method, p),
            _ => None,
        };
        let Some(key) = key else {
            return self.dispatch(method, params, session_id).await;
        };
        for fresh in [false, true] {
            let Some(context) = self.isolated_context(session_id, fresh).await else {
                break;
            };
            let mut scoped = params
                .clone()
                .unwrap_or_else(|| Value::Object(Default::default()));
            scoped[key] = Value::from(context);
            match self.dispatch(method, Some(scoped), session_id).await {
                Err(error) if context_gone(&error) => continue,
                result => return result,
            }
        }
        self.dispatch(method, params, session_id).await
    }

    async fn isolated_context(&self, session_id: Option<&str>, fresh: bool) -> Option<i64> {
        let key = session_id.unwrap_or_default().to_string();
        if !fresh {
            if let Some(context) = self.worlds.lock().await.get(&key) {
                return Some(*context);
            }
        }
        let tree = self
            .dispatch("Page.getFrameTree", None, session_id)
            .await
            .ok()?;
        let frame_id = tree.pointer("/frameTree/frame/id")?.as_str()?.to_string();
        let world = self
            .dispatch(
                "Page.createIsolatedWorld",
                Some(serde_json::json!({
                    "frameId": frame_id,
                    "worldName": ISOLATED_WORLD,
                })),
                session_id,
            )
            .await
            .ok()?;
        let context = world.get("executionContextId")?.as_i64()?;
        self.worlds.lock().await.insert(key, context);
        Some(context)
    }

    async fn dispatch(
        &self,
        method: &str,
        params: Option<Value>,
        session_id: Option<&str>,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);

        let cmd = CdpCommand {
            id,
            method: method.to_string(),
            params,
            session_id: session_id.map(|s| s.to_string()),
        };

        let json = serde_json::to_string(&cmd)
            .map_err(|e| format!("Failed to serialize CDP command: {}", e))?;

        let (tx, rx) = oneshot::channel();

        {
            let mut pending = self.pending.lock().await;
            pending.insert(id, tx);
        }

        let operation = async {
            self.sink
                .send(json)
                .await
                .map_err(|e| format!("Failed to send CDP command: {}", e))?;
            rx.await
                .map_err(|_| "CDP response channel closed".to_string())
        };
        let response = match tokio::time::timeout(CDP_COMMAND_TIMEOUT, operation).await {
            Ok(Ok(resp)) => resp,
            Ok(Err(error)) => {
                self.pending.lock().await.remove(&id);
                return Err(error);
            }
            Err(_) => {
                self.pending.lock().await.remove(&id);
                return Err(format!("CDP command timed out: {}. The page did not respond: it may be showing a dialog, be frozen, or still be loading. Navigate the tab again (tab.goto), or close it and open a new tab with browser.tabs.new().", method));
            }
        };

        if let Some(error) = response.error {
            return Err(format!("CDP error ({}): {}", method, error));
        }

        Ok(response.result.unwrap_or(Value::Null))
    }

    pub async fn attach_frame(
        &self,
        parent_session: &str,
        frame_id: &str,
    ) -> Result<String, String> {
        let key = (parent_session.to_string(), frame_id.to_string());
        let previous = self.frame_sessions.lock().await.get(&key).cloned();
        if let Some(previous) = previous {
            if self
                .send_command_no_params("Page.getFrameTree", Some(&previous))
                .await
                .is_ok()
            {
                return Ok(previous);
            }
            self.frame_sessions.lock().await.remove(&key);
        }
        let attached = self
            .send_command(
                "Target.attachToTarget",
                Some(serde_json::json!({"targetId": frame_id,"flatten":true})),
                Some(parent_session),
            )
            .await?;
        let session = attached
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or("Missing child frame session")?
            .to_string();
        self.frame_sessions
            .lock()
            .await
            .insert(key, session.clone());
        Ok(session)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CdpEvent> {
        self.event_tx.subscribe()
    }

    pub fn emit_event(&self, event: CdpEvent) {
        let _ = self.page_event_tx.send(event.clone());
        let _ = self.event_tx.send(event);
    }

    pub fn subscribe_to_pages(&self) -> broadcast::Receiver<CdpEvent> {
        self.page_event_tx.subscribe()
    }

    pub fn subscribe_raw(&self) -> broadcast::Receiver<RawCdpMessage> {
        self.raw_tx.subscribe()
    }

    pub fn inspect_handle(&self) -> InspectProxyHandle {
        InspectProxyHandle {
            sink: self.sink.clone(),
            raw_tx: self.raw_tx.clone(),
        }
    }

    pub async fn send_command_typed<P: serde::Serialize, R: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        params: &P,
        session_id: Option<&str>,
    ) -> Result<R, String> {
        let params_value = serde_json::to_value(params)
            .map_err(|e| format!("Failed to serialize params: {}", e))?;
        let result = self
            .send_command(method, Some(params_value), session_id)
            .await?;
        serde_json::from_value(result)
            .map_err(|e| format!("Failed to deserialize CDP response for {}: {}", method, e))
    }

    pub async fn send_command_no_params(
        &self,
        method: &str,
        session_id: Option<&str>,
    ) -> Result<Value, String> {
        self.send_command(method, None, session_id).await
    }

    pub async fn send_raw(&self, json: String) -> Result<(), String> {
        self.sink
            .send(json)
            .await
            .map_err(|e| format!("Failed to send raw CDP message: {}", e))
    }
}

pub struct InspectProxyHandle {
    sink: Arc<CdpSink>,
    raw_tx: broadcast::Sender<RawCdpMessage>,
}

impl InspectProxyHandle {
    pub async fn send_raw(&self, json: String) -> Result<(), String> {
        self.sink
            .send(json)
            .await
            .map_err(|e| format!("Failed to send raw CDP message: {}", e))
    }

    pub fn subscribe_raw(&self) -> broadcast::Receiver<RawCdpMessage> {
        self.raw_tx.subscribe()
    }
}
