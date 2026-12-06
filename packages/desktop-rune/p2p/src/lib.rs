pub mod bulk;
mod client;
mod host;
mod local;
mod nearby;
pub mod pairing;
pub mod pake;
pub mod pq;
mod short;
pub mod store;
mod wire;

#[cfg(feature = "ffi")]
pub mod ffi;

use std::collections::HashMap;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use iroh::endpoint::{BindOpts, PortmapperConfig, QuicTransportConfig, VarInt, presets};
use iroh::{Endpoint, RelayMode, RelayUrl, SecretKey};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};

pub use bulk::BULK_ALPN;
pub use store::{Computer, Device};

pub const ALPN: &[u8] = b"stella/p2p/1";
pub const PAIR_ALPN: &[u8] = b"stella/pair/1";
pub const CLOSE_NOT_PAIRED: u32 = 403;
pub const CLOSE_REVOKED: u32 = 4001;
pub const CLOSE_REPLACED: u32 = 4002;
pub const CLOSE_INSECURE: u32 = 4005;
pub const CLOSE_BEHIND: u32 = 4006;

pub type Emit = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Clone, Debug)]
pub enum Relay {
    Default,
    Custom(String),
    Off,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub data_dir: PathBuf,
    pub name: String,
    pub platform: String,
    pub relay: Relay,
    pub port: Option<u16>,
    pub discoverable: bool,
    pub local_network: bool,
    pub rendezvous: Option<String>,
}

pub const DEFAULT_RENDEZVOUS: &str = "https://p2p.stella.sh";

impl Config {
    pub fn from_json(v: &Value) -> Result<Config, String> {
        let s = |k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_owned);
        let data_dir = s("dataDir").filter(|d| !d.is_empty()).ok_or("dataDir is required")?;
        let relay = match s("relay").as_deref() {
            None | Some("") | Some("default") => Relay::Default,
            Some("off") => Relay::Off,
            Some(url) => Relay::Custom(url.to_owned()),
        };
        Ok(Config {
            data_dir: PathBuf::from(data_dir),
            name: s("name").unwrap_or_else(|| "Stella".into()),
            platform: s("platform").unwrap_or_else(|| std::env::consts::OS.into()),
            relay,
            port: v.get("port").and_then(|p| p.as_u64()).map(|p| p as u16),
            discoverable: v.get("discoverable").and_then(|d| d.as_bool()).unwrap_or(true),
            local_network: v.get("localNetwork").and_then(|d| d.as_bool()).unwrap_or(false),
            rendezvous: match s("rendezvous").as_deref() {
                None | Some("") | Some("default") => Some(DEFAULT_RENDEZVOUS.to_owned()),
                Some("off") => None,
                Some(url) => Some(url.to_owned()),
            },
        })
    }
}

struct DeviceLink {
    conn: iroh::endpoint::Connection,
    outbox: host::Outbox,
}

struct ComputerLink {
    generation: u64,
    stop: watch::Sender<bool>,
    retry: Arc<tokio::sync::Notify>,
    conn: Option<iroh::endpoint::Connection>,
    state: Value,
}

pub(crate) struct Inner {
    endpoint: Endpoint,
    store: Mutex<store::Store>,
    emit: Emit,
    name: Mutex<String>,
    platform: String,
    offers: Mutex<Vec<pairing::Offer>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>,
    next_rid: AtomicU64,
    devices: Mutex<HashMap<String, DeviceLink>>,
    computers: Mutex<HashMap<String, ComputerLink>>,
    local: local::LocalLookup,
    discoverable: bool,
    relay_enabled: bool,
    rendezvous: Option<String>,
    confirming: Mutex<Option<nearby::Confirming>>,
    nearby: Mutex<nearby::Nearby>,
    asking: Mutex<HashMap<String, nearby::Asking>>,
    short: Mutex<Option<short::Slot>>,
    stopped: AtomicBool,
    rev: AtomicU64,
    next_link: AtomicU64,
    enrolling: Mutex<HashMap<String, std::time::Instant>>,
    offer_owner: Mutex<OfferOwner>,
    bulk: Mutex<bulk::Bulk>,
    identity: pq::Identity,
}

#[derive(Default)]
pub(crate) struct OfferOwner {
    current: u64,
    closed: u64,
}

impl OfferOwner {
    pub(crate) fn holds(&self, owner: Option<u64>) -> bool {
        owner.is_none_or(|o| o > self.closed && o >= self.current)
    }
}

pub(crate) fn claim_offer(inner: &Inner, owner: Option<u64>) -> Result<(), String> {
    let mut owners = lock(&inner.offer_owner);
    if !owners.holds(owner) {
        return Err(OFFER_CLOSED.into());
    }
    if let Some(o) = owner {
        owners.current = o;
    }
    Ok(())
}

pub(crate) const OFFER_CLOSED: &str = "This pairing was closed.";

pub(crate) fn next_rev(inner: &Inner) -> u64 {
    inner.rev.fetch_add(1, Ordering::SeqCst) + 1
}

pub struct Node {
    runtime: tokio::runtime::Runtime,
    inner: Arc<Inner>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn transport_config() -> QuicTransportConfig {
    QuicTransportConfig::builder()
        .keep_alive_interval(Duration::from_secs(2))
        .max_idle_timeout(Some(Duration::from_secs(8).try_into().expect("idle timeout fits")))
        .stream_receive_window(VarInt::from_u32(4 * 1024 * 1024))
        .receive_window(VarInt::from_u32(16 * 1024 * 1024))
        .send_window(16 * 1024 * 1024)
        .build()
}

async fn bind(config: &Config, key: SecretKey, port: u16, local: &local::LocalLookup) -> Result<Endpoint, String> {
    let mut builder = match &config.relay {
        Relay::Off => Endpoint::builder(presets::N0DisableRelay),
        Relay::Default => Endpoint::builder(presets::N0),
        Relay::Custom(url) => {
            let url: RelayUrl = url.parse().map_err(|e| format!("relay {url} isn't a URL: {e}"))?;
            Endpoint::builder(presets::N0).relay_mode(RelayMode::custom([url]))
        }
    };
    builder = builder
        .crypto_provider(pq::provider())
        .secret_key(key)
        .alpns(vec![ALPN.to_vec(), PAIR_ALPN.to_vec(), BULK_ALPN.to_vec()])
        .transport_config(transport_config());
    builder = builder.address_lookup(local.clone());
    if !config.local_network {
        builder = builder.portmapper_config(PortmapperConfig::Disabled);
    }
    if port != 0 {
        builder = builder
            .bind_addr(SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)))
            .map_err(|e| e.to_string())?
            .bind_addr_with_opts(SocketAddr::from((Ipv6Addr::UNSPECIFIED, port)), BindOpts::default().set_is_required(false))
            .map_err(|e| e.to_string())?;
    }
    builder.bind().await.map_err(|e| e.to_string())
}

impl Node {
    pub fn start(config: Config, emit: Emit) -> Result<Node, String> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(std::env::var("STELLA_P2P_THREADS").ok().and_then(|v| v.parse().ok()).filter(|n: &usize| (1..=16).contains(n)).unwrap_or_else(|| std::thread::available_parallelism().map_or(2, |n| n.get()).clamp(2, 4)))
            .thread_name("stella-p2p")
            .enable_all()
            .build()
            .map_err(|e| format!("can't start the device link: {e}"))?;
        let (store, key) = store::Store::open(&config.data_dir)?;
        let identity = pq::Identity::load(&config.data_dir, &key)?;
        let port = config.port.or(store.peers.port).unwrap_or(0);
        let local = local::LocalLookup::default();
        let endpoint = runtime.block_on(async {
            match bind(&config, key.clone(), port, &local).await {
                Ok(bound) => Ok(bound),
                Err(e) if port != 0 => {
                    eprintln!("stella-p2p: port {port} is taken ({e}); listening on another");
                    bind(&config, key, 0, &local).await
                }
                Err(e) => Err(e),
            }
        })?;
        let inner = Arc::new(Inner {
            endpoint,
            store: Mutex::new(store),
            emit,
            name: Mutex::new(config.name.clone()),
            platform: config.platform.clone(),
            offers: Mutex::new(Vec::new()),
            pending: Mutex::new(HashMap::new()),
            next_rid: AtomicU64::new(1),
            devices: Mutex::new(HashMap::new()),
            computers: Mutex::new(HashMap::new()),
            local,
            discoverable: config.discoverable,
            relay_enabled: !matches!(config.relay, Relay::Off),
            rendezvous: config.rendezvous.clone(),
            confirming: Mutex::new(None),
            nearby: Mutex::new(nearby::Nearby::default()),
            asking: Mutex::new(HashMap::new()),
            short: Mutex::new(None),
            stopped: AtomicBool::new(false),
            rev: AtomicU64::new(0),
            next_link: AtomicU64::new(1),
            enrolling: Mutex::new(HashMap::new()),
            offer_owner: Mutex::new(OfferOwner::default()),
            bulk: Mutex::new(bulk::Bulk::default()),
            identity,
        });
        let bound = inner.endpoint.bound_sockets().into_iter().find(|a| a.is_ipv4()).map(|a| a.port());
        {
            let mut store = lock(&inner.store);
            if bound.is_some() && store.peers.port != bound {
                store.peers.port = bound;
                let _ = store.save();
            }
        }
        if config.local_network
            && let Err(e) = runtime.block_on(nearby::set_local(&inner, true))
        {
            eprintln!("stella-p2p: {e}");
        }
        runtime.spawn(host::accept_loop(inner.clone()));
        Ok(Node { runtime, inner })
    }

    pub fn id(&self) -> String {
        self.inner.endpoint.id().to_string()
    }

    pub fn command(&self, cmd: &str, mut args: Value, done: impl FnOnce(Result<Value, String>) + Send + 'static) {
        if self.inner.stopped.load(Ordering::Acquire) {
            return done(Err("the device link stopped".into()));
        }
        if let Some(result) = run_now(&self.inner, cmd, &mut args) {
            return done(result);
        }
        let inner = self.inner.clone();
        let cmd = cmd.to_owned();
        self.runtime.spawn(async move { done(run(inner, &cmd, args).await) });
    }

    pub fn bulk_stream(&self, args: &Value) -> Result<mpsc::Receiver<bulk::Piece>, String> {
        if self.inner.stopped.load(Ordering::Acquire) {
            return Err("the device link stopped".into());
        }
        let fetch = bulk::Fetch::from_json(args)?;
        let (tx, rx) = mpsc::channel(64);
        self.runtime.spawn(bulk::fetch_to_stream(self.inner.clone(), fetch, tx));
        Ok(rx)
    }

    pub fn command_blocking(&self, cmd: &str, args: Value) -> Result<Value, String> {
        if self.inner.stopped.load(Ordering::Acquire) {
            return Err("the device link stopped".into());
        }
        self.runtime.block_on(run(self.inner.clone(), cmd, args))
    }

    pub fn shutdown(self) {
        let inner = self.inner.clone();
        inner.stopped.store(true, Ordering::Release);
        drop(lock(&inner.store));
        short::withdraw(&inner);
        nearby::stop(&inner);
        self.runtime.block_on(async move {
            for (_, link) in lock(&inner.computers).drain() {
                let _ = link.stop.send(true);
            }
            inner.endpoint.close().await;
        });
        self.runtime.shutdown_timeout(Duration::from_secs(1));
    }
}

fn owner_arg(v: &Value) -> Option<u64> {
    v.get("owner").and_then(|o| o.as_u64())
}

fn str_arg<'a>(v: &'a Value, k: &str) -> Result<&'a str, String> {
    v.get(k).and_then(|x| x.as_str()).filter(|x| !x.is_empty()).ok_or_else(|| format!("{k} is required"))
}

fn take_field(v: &mut Value, k: &str) -> Value {
    v.as_object_mut().and_then(|o| o.remove(k)).unwrap_or(Value::Null)
}

fn run_now(inner: &Arc<Inner>, cmd: &str, args: &mut Value) -> Option<Result<Value, String>> {
    match cmd {
        "respond" => Some((|| {
            let rid = args.get("req").and_then(|r| r.as_u64()).ok_or("req is required")?;
            let Some(waiting) = lock(&inner.pending).remove(&rid) else { return Ok(json!(false)) };
            let ok = args.get("ok").and_then(|o| o.as_bool()).unwrap_or(true);
            let result = if ok { Ok(take_field(args, "body")) } else { Err(args.get("error").and_then(|e| e.as_str()).unwrap_or("failed").to_owned()) };
            Ok(json!(waiting.send(result).is_ok()))
        })()),
        "emit" => {
            let id = args.get("id").and_then(|x| x.as_str()).map(str::to_owned);
            let body = take_field(args, "body");
            Some(Ok(json!(host::emit(inner, id.as_deref(), body))))
        }
        _ => None,
    }
}

async fn run(inner: Arc<Inner>, cmd: &str, mut args: Value) -> Result<Value, String> {
    match cmd {
        "status" => {
            let wait = args.get("wait").and_then(|w| w.as_bool()).unwrap_or(true);
            Ok(status(&inner, wait).await)
        }
        "rename" => {
            *lock(&inner.name) = str_arg(&args, "name")?.to_owned();
            Ok(Value::Null)
        }
        "pairing.create" => {
            let owner = owner_arg(&args);
            claim_offer(&inner, owner)?;
            host::create_offer(&inner, args.get("ttlMs").and_then(|t| t.as_u64()), owner).await
        }
        "pairing.short" => short::create(&inner, owner_arg(&args)).await,
        "pairing.allow" => Ok(json!(nearby::decide(&inner, args.get("request").and_then(|r| r.as_u64()).ok_or("request is required")?, true))),
        "pairing.deny" => Ok(json!(nearby::decide(&inner, args.get("request").and_then(|r| r.as_u64()).ok_or("request is required")?, false))),
        "pair.short" => short::pair(&inner, str_arg(&args, "code")?).await,
        "local.set" => {
            let on = args.get("on").and_then(|o| o.as_bool()).ok_or("on is required")?;
            nearby::set_local(&inner, on).await?;
            Ok(json!({ "localNetwork": inner.local.is_on() }))
        }
        "nearby.start" => nearby::start(&inner),
        "nearby.stop" => {
            nearby::stop(&inner);
            Ok(Value::Null)
        }
        "nearby.list" => Ok(nearby::list(&inner)),
        "pair.nearby" => nearby::ask(&inner, str_arg(&args, "id")?).await,
        "pair.nearby.confirm" => nearby::confirm(&inner, str_arg(&args, "id")?, str_arg(&args, "code")?).await,
        "pair.nearby.cancel" => {
            nearby::cancel(&inner, str_arg(&args, "id")?);
            Ok(Value::Null)
        }
        "pairing.cancel" => {
            let mut owners = lock(&inner.offer_owner);
            if let Some(o) = owner_arg(&args) {
                if o < owners.current {
                    return Ok(Value::Null);
                }
                owners.closed = owners.closed.max(o);
            }
            short::withdraw(&inner);
            lock(&inner.offers).clear();
            drop(owners);
            (inner.emit)(json!({ "kind": "pairing", "state": "withdrawn" }));
            Ok(Value::Null)
        }
        "pair" => client::pair(&inner, str_arg(&args, "code")?).await,
        "pair.preview" => client::preview(&inner, str_arg(&args, "code")?).await,
        "peers" => Ok(peers(&inner)),
        "device.revoke" => host::revoke(&inner, str_arg(&args, "id")?),
        "computer.forget" => client::forget(&inner, str_arg(&args, "id")?),
        "computer.connect" => client::connect(&inner, str_arg(&args, "id")?),
        "computer.disconnect" => client::disconnect(&inner, str_arg(&args, "id")?),
        "computer.retry" => {
            client::retry(&inner, args.get("id").and_then(|x| x.as_str()));
            Ok(Value::Null)
        }
        "request" => {
            let timeout = Duration::from_millis(args.get("timeoutMs").and_then(|t| t.as_u64()).unwrap_or(60_000).clamp(1_000, 600_000));
            let id = str_arg(&args, "id")?.to_owned();
            let body = take_field(&mut args, "body");
            client::request(&inner, &id, body, timeout).await
        }
        "respond" | "emit" => run_now(&inner, cmd, &mut args).unwrap_or(Ok(Value::Null)),
        "bulk.grant" => {
            let device = str_arg(&args, "device")?.to_owned();
            let path = str_arg(&args, "path")?.to_owned();
            let grant_inner = inner.clone();
            tokio::task::spawn_blocking(move || bulk::grant(&grant_inner, &device, &path)).await.map_err(|e| e.to_string())?
        }
        "bulk.revoke" => bulk::revoke(&inner, &args),
        "bulk.stats" => Ok(bulk::stats(&inner)),
        "bulk.fetch" => bulk::fetch_to_file(inner, args).await,
        "stop" => {
            inner.stopped.store(true, Ordering::Release);
            drop(lock(&inner.store));
            short::withdraw(&inner);
            nearby::stop(&inner);
            for (_, link) in lock(&inner.computers).drain() {
                let _ = link.stop.send(true);
            }
            inner.endpoint.close().await;
            Ok(Value::Null)
        }
        _ => Err(format!("unknown p2p command {cmd}")),
    }
}

fn reachable(inner: &Inner) -> (Option<String>, Vec<String>) {
    let addr = inner.endpoint.addr();
    let relay = addr.relay_urls().next().map(|u| u.to_string());
    let mut ips: Vec<SocketAddr> = addr.ip_addrs().copied().filter(|a| !a.ip().is_loopback() && !a.ip().is_unspecified()).collect();
    ips.sort_by_key(|a| match a.ip() {
        std::net::IpAddr::V4(v4) if v4.octets()[..2] == [192, 168] => 0,
        std::net::IpAddr::V4(v4) if v4.octets()[0] == 10 => 1,
        std::net::IpAddr::V4(v4) if v4.is_private() => 2,
        std::net::IpAddr::V4(_) => 3,
        std::net::IpAddr::V6(_) => 4,
    });
    ips.truncate(6);
    (relay, ips.into_iter().map(|a| a.to_string()).collect())
}

pub(crate) async fn wait_relay_if_enabled(inner: &Inner) {
    if !inner.relay_enabled {
        return;
    }
    if inner.endpoint.addr().relay_urls().next().is_some() {
        return;
    }
    let _ = tokio::time::timeout(Duration::from_secs(3), inner.endpoint.online()).await;
}

async fn status(inner: &Inner, wait_online: bool) -> Value {
    if wait_online {
        wait_relay_if_enabled(inner).await;
    }
    let (relay, addrs) = reachable(inner);
    json!({
        "id": inner.endpoint.id().to_string(),
        "name": *lock(&inner.name),
        "platform": inner.platform,
        "relay": relay,
        "addrs": addrs,
        "port": lock(&inner.store).peers.port,
        "localNetwork": inner.local.is_on(),
    })
}

fn peers(inner: &Inner) -> Value {
    let store = lock(&inner.store);
    let live = lock(&inner.devices);
    let links = lock(&inner.computers);
    let rev = inner.rev.load(Ordering::SeqCst);
    let devices: Vec<Value> = store
        .peers
        .devices
        .iter()
        .map(|d| {
            let mut v = serde_json::to_value(d).unwrap_or(Value::Null);
            v["connected"] = json!(live.contains_key(&d.id));
            v
        })
        .collect();
    let computers: Vec<Value> = store
        .peers
        .computers
        .iter()
        .map(|c| {
            let mut v = serde_json::to_value(c).unwrap_or(Value::Null);
            v["link"] = links.get(&c.id).map(|l| l.state.clone()).unwrap_or(json!({ "state": "idle" }));
            v
        })
        .collect();
    json!({ "devices": devices, "computers": computers, "rev": rev })
}
