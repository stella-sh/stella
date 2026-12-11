//! `stella/bulk/1`: a file's raw bytes from a computer to a device paired to it, on connections of
//! their own beside the `stella/p2p/1` link (which keeps carrying every small request at once).
//!
//! The computer's embedder decides what a device may read, exactly as for `file.read`; when it says
//! yes it asks this node for a ticket (`bulk.grant {device, path}`): the node opens the file there
//! and then, holding that one open file, serves byte ranges of it to that device only, until the
//! ticket expires, is revoked (`bulk.revoke`), or the device's link ends. One open file means one
//! version: a file replaced (renamed over) while it is read still comes whole from the old one, and
//! one changed in place (its size or modification time moved) fails the read instead of joining two.
//!
//! The device fetches a ticket's range (`bulk.fetch {id, ticket, offset, length, dest}`, or
//! [`Node::bulk_stream`] for bytes in order) over several connections and several streams per
//! connection, each stripe a QUIC stream that carries: a 34-byte request (version, op, ticket,
//! offset, length), then the computer's answer (status byte; size and length, or an error message),
//! then the raw bytes. Nothing is JSON or base64 on the way; bytes go from `pread` on the computer to
//! `pwrite` on the device (or to the embedder's reader) as the QUIC stack hands them over. A stripe
//! whose connection breaks resumes where it stopped, on a fresh connection.
//!
//! Only direct paths carry bulk: over a relay the device answers `bulk: relay` and the embedder
//! keeps its chunked requests (the relay is the bottleneck there, not framing). A computer from
//! before this protocol refuses the ALPN; the device answers `bulk: unsupported` and remembers it
//! for that link.

use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime};

use bytes::Bytes;
use iroh::EndpointId;
use iroh::endpoint::{ConnectOptions, Connection, QuicTransportConfig, ReadError, RecvStream, SendStream, VarInt};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::{CLOSE_NOT_PAIRED, Inner, lock};

pub const BULK_ALPN: &[u8] = b"stella/bulk/1";

const VERSION: u8 = 1;
const OP_READ: u8 = 1;
const REQUEST_LEN: usize = 2 + 16 + 8 + 8;

const STATUS_OK: u8 = 0;
const STATUS_NO_TICKET: u8 = 1;
const STATUS_CHANGED: u8 = 2;
const STATUS_BAD: u8 = 3;

/// Stream reset codes, mid-range.
const RESET_CHANGED: u32 = 1;
const RESET_REVOKED: u32 = 2;
const RESET_IO: u32 = 3;

/// One `pread` on the computer, and the most one QUIC write takes at once.
const READ_BLOCK: usize = 1024 * 1024;
/// What the device gathers before one `pwrite`.
const WRITE_BATCH: usize = 4 * 1024 * 1024;
/// What the device gathers before handing bytes on in order.
const STREAM_PIECE: usize = 256 * 1024;

const TICKET_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_TICKETS: usize = 256;
const MAX_TICKETS_PER_DEVICE: usize = 64;
/// A device's bulk connections close after this long unused.
const POOL_IDLE: Duration = Duration::from_secs(20);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
/// How often one stripe resumes on a fresh connection before the fetch fails.
const STRIPE_ATTEMPTS: u32 = 3;
/// A stripe that moves no byte for this long is broken: it resumes elsewhere (or the fetch fails).
const STALL: Duration = Duration::from_secs(15);
/// What one paired device may hold open on this computer at once.
const MAX_CONNS_PER_DEVICE: usize = 16;
const MAX_STRIPES_PER_DEVICE: usize = 64;
/// How long a dial that failed beside a live direct link keeps bulk off for that computer.
const UNSUPPORTED_FOR: Duration = Duration::from_secs(60);

pub const ERR_RELAY: &str = "bulk: relay";
pub const ERR_UNSUPPORTED: &str = "bulk: unsupported";
pub const ERR_OFFLINE: &str = "bulk: offline";

fn env_usize(key: &str, default: usize, max: usize) -> usize {
    std::env::var(key).ok().and_then(|v| v.parse().ok()).filter(|v: &usize| *v >= 1).unwrap_or(default).min(max)
}

/// Connections per computer (each its own congestion controller and crypto task).
fn conns_per_fetch() -> usize {
    env_usize("STELLA_BULK_CONNS", 4, 16)
}

/// Stripes in flight per fetch, spread over the connections.
fn stripes_in_flight() -> usize {
    env_usize("STELLA_BULK_STREAMS", 8, 64)
}

/// Device side: a LAN-sized receive window, so a stripe is never waiting on window updates. The
/// buffers only fill when this side reads slower than the network delivers (memory is bounded by
/// the windows; nothing is allocated up front).
fn bulk_transport() -> QuicTransportConfig {
    QuicTransportConfig::builder()
        .keep_alive_interval(Duration::from_secs(2))
        .max_idle_timeout(Some(Duration::from_secs(8).try_into().expect("idle timeout fits")))
        .stream_receive_window(VarInt::from_u32(32 * 1024 * 1024))
        .receive_window(VarInt::from_u32(128 * 1024 * 1024))
        .send_window(8 * 1024 * 1024)
        .build()
}

struct Ticket {
    device: String,
    file: Arc<File>,
    size: u64,
    modified: Option<SystemTime>,
    used: Instant,
}

struct Pool {
    /// The control connection this pool was opened beside: a new link starts a new pool.
    control: usize,
    conns: Vec<Option<Connection>>,
    unsupported: Option<Instant>,
}

#[derive(Default)]
pub(crate) struct Bulk {
    tickets: HashMap<[u8; 16], Ticket>,
    /// Bulk connections devices opened to this computer, closed with their device's link.
    served: HashMap<String, Vec<Connection>>,
    /// This device's bulk connections to each computer.
    pools: HashMap<String, Pool>,
    /// Fetches running per computer, and when one last began or ended: its pool closes once idle.
    active: HashMap<String, (usize, Instant)>,
    /// Stripes being served per device (bounded by MAX_STRIPES_PER_DEVICE).
    stripes: HashMap<String, usize>,
    /// Whether a task is expiring idle tickets (their open files go with them).
    sweeping: bool,
}

/// What went over bulk since the node started (`bulk.stats`): which path a transfer took, in proof.
static SERVED_BYTES: AtomicU64 = AtomicU64::new(0);
static FETCHED_BYTES: AtomicU64 = AtomicU64::new(0);
static FETCHES: AtomicU64 = AtomicU64::new(0);
static GRANTS: AtomicU64 = AtomicU64::new(0);

pub(crate) fn stats(inner: &Inner) -> Value {
    let bulk = lock(&inner.bulk);
    json!({
        "servedBytes": SERVED_BYTES.load(Ordering::Relaxed),
        "fetchedBytes": FETCHED_BYTES.load(Ordering::Relaxed),
        "fetches": FETCHES.load(Ordering::Relaxed),
        "grants": GRANTS.load(Ordering::Relaxed),
        "tickets": bulk.tickets.len(),
        "servedConnections": bulk.served.values().map(Vec::len).sum::<usize>(),
        "pools": bulk.pools.values().map(|p| p.conns.iter().flatten().count()).sum::<usize>(),
    })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn parse_ticket(text: &str) -> Result<[u8; 16], String> {
    let text = text.trim();
    if text.len() != 32 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("ticket is required".into());
    }
    let mut out = [0u8; 16];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).map_err(|_| "ticket isn't hex".to_owned())?;
    }
    Ok(out)
}

fn stamp(meta: &std::fs::Metadata) -> (u64, Option<SystemTime>) {
    (meta.len(), meta.modified().ok())
}

fn read_at(file: &File, buf: &mut [u8], offset: u64) -> std::io::Result<usize> {
    #[cfg(unix)]
    {
        std::os::unix::fs::FileExt::read_at(file, buf, offset)
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::FileExt::seek_read(file, buf, offset)
    }
}

fn write_all_at(file: &File, mut buf: &[u8], mut offset: u64) -> std::io::Result<()> {
    while !buf.is_empty() {
        #[cfg(unix)]
        let n = std::os::unix::fs::FileExt::write_at(file, buf, offset)?;
        #[cfg(windows)]
        let n = std::os::windows::fs::FileExt::seek_write(file, buf, offset)?;
        if n == 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::WriteZero, "short write"));
        }
        buf = &buf[n..];
        offset += n as u64;
    }
    Ok(())
}

/// Up to `len` bytes at `offset`, fewer only at the end of the file.
fn read_block(file: &File, offset: u64, len: usize) -> std::io::Result<Bytes> {
    let mut buf = vec![0u8; len];
    let mut filled = 0;
    while filled < len {
        let n = read_at(file, &mut buf[filled..], offset + filled as u64)?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    Ok(Bytes::from(buf))
}

// ---- The computer's side -------------------------------------------------------------------

/// A ticket for `device` to read the file at `path` (already allowed by the embedder).
pub(crate) fn grant(inner: &Arc<Inner>, device: &str, path: &str) -> Result<Value, String> {
    if lock(&inner.store).device(device).is_none() {
        return Err("not paired".into());
    }
    if !lock(&inner.devices).contains_key(device) {
        return Err("That device isn't connected.".into());
    }
    // Expired tickets close their files before this one opens another.
    drop(expire(inner));
    let file = File::open(Path::new(path)).map_err(|e| format!("can't open that file: {e}"))?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("That isn't a file.".into());
    }
    let (size, modified) = stamp(&meta);
    let ticket = crate::pairing::random_secret();
    let mut bulk = lock(&inner.bulk);
    let now = Instant::now();
    if !bulk.sweeping
        && let Ok(handle) = tokio::runtime::Handle::try_current()
    {
        bulk.sweeping = true;
        let inner = Arc::downgrade(inner);
        handle.spawn(async move {
            loop {
                tokio::time::sleep(TICKET_TTL / 4).await;
                let Some(inner) = inner.upgrade() else { return };
                let mut bulk = expire(&inner);
                if bulk.tickets.is_empty() {
                    bulk.sweeping = false;
                    return;
                }
            }
        });
    }
    let evict = |bulk: &mut Bulk, only: Option<&str>| {
        let oldest = bulk.tickets.iter().filter(|(_, t)| only.is_none_or(|d| t.device == d)).min_by_key(|(_, t)| t.used).map(|(k, _)| *k);
        if let Some(k) = oldest {
            bulk.tickets.remove(&k);
        }
    };
    while bulk.tickets.values().filter(|t| t.device == device).count() >= MAX_TICKETS_PER_DEVICE {
        evict(&mut bulk, Some(device));
    }
    while bulk.tickets.len() >= MAX_TICKETS {
        evict(&mut bulk, None);
    }
    GRANTS.fetch_add(1, Ordering::Relaxed);
    bulk.tickets.insert(ticket, Ticket { device: device.to_owned(), file: Arc::new(file), size, modified, used: now });
    Ok(json!({ "ticket": hex(&ticket), "size": size }))
}

/// Drops tickets unused for TICKET_TTL (closing their files).
fn expire(inner: &Inner) -> std::sync::MutexGuard<'_, Bulk> {
    let mut bulk = lock(&inner.bulk);
    bulk.tickets.retain(|_, t| t.used.elapsed() < TICKET_TTL);
    bulk
}

/// Withdraws one ticket, every ticket of one device, or all (`bulk.revoke {ticket}` / `{device}` / `{all: true}`).
pub(crate) fn revoke(inner: &Inner, args: &Value) -> Result<Value, String> {
    let mut bulk = lock(&inner.bulk);
    let before = bulk.tickets.len();
    if let Some(ticket) = args.get("ticket").and_then(|t| t.as_str()) {
        let ticket = parse_ticket(ticket)?;
        bulk.tickets.remove(&ticket);
    } else if let Some(device) = args.get("device").and_then(|d| d.as_str()) {
        bulk.tickets.retain(|_, t| t.device != device);
    } else if args.get("all").and_then(|a| a.as_bool()) == Some(true) {
        bulk.tickets.clear();
    } else {
        return Err("ticket or device is required".into());
    }
    Ok(json!(before - bulk.tickets.len()))
}

/// A device's link ended or it was unpaired: its tickets go, and its bulk connections close.
pub(crate) fn forget_device(inner: &Inner, device: &str) {
    let conns = {
        let mut bulk = lock(&inner.bulk);
        bulk.tickets.retain(|_, t| t.device != device);
        bulk.served.remove(device).unwrap_or_default()
    };
    for conn in conns {
        conn.close(crate::CLOSE_REVOKED.into(), b"link ended");
    }
}

pub(crate) async fn incoming(inner: Arc<Inner>, conn: Connection) {
    let device = conn.remote_id().to_string();
    if lock(&inner.store).device(&device).is_none() || !lock(&inner.devices).contains_key(&device) {
        conn.close(CLOSE_NOT_PAIRED.into(), b"not paired");
        return;
    }
    if crate::host::path_is_relay(&conn) == Some(true) {
        conn.close(400u32.into(), b"bulk is direct only");
        return;
    }
    let stable = conn.stable_id();
    {
        let mut bulk = lock(&inner.bulk);
        let list = bulk.served.entry(device.clone()).or_default();
        list.retain(|c| c.close_reason().is_none());
        if list.len() >= MAX_CONNS_PER_DEVICE {
            drop(bulk);
            conn.close(429u32.into(), b"too many bulk connections");
            return;
        }
        list.push(conn.clone());
    }
    loop {
        tokio::select! {
            accepted = conn.accept_bi() => match accepted {
                Ok((send, recv)) => {
                    tokio::spawn(serve_stripe(inner.clone(), device.clone(), send, recv));
                }
                Err(_) => break,
            },
            _ = conn.closed() => break,
        }
    }
    let mut bulk = lock(&inner.bulk);
    if let Some(list) = bulk.served.get_mut(&device) {
        list.retain(|c| c.stable_id() != stable);
        if list.is_empty() {
            bulk.served.remove(&device);
        }
    }
}

async fn refuse(mut send: SendStream, status: u8, message: &str) {
    let msg = message.as_bytes();
    let mut out = Vec::with_capacity(3 + msg.len());
    out.push(status);
    out.extend_from_slice(&(msg.len().min(u16::MAX as usize) as u16).to_be_bytes());
    out.extend_from_slice(&msg[..msg.len().min(u16::MAX as usize)]);
    if send.write_all(&out).await.is_ok() {
        let _ = send.finish();
        let _ = send.stopped().await;
    }
}

/// The ticket's file, while it is still this device's.
fn ticket_file(inner: &Inner, ticket: &[u8; 16], device: &str) -> Option<(Arc<File>, u64, Option<SystemTime>)> {
    let mut bulk = lock(&inner.bulk);
    let t = bulk.tickets.get_mut(ticket)?;
    if t.device != device || t.used.elapsed() >= TICKET_TTL {
        return None;
    }
    t.used = Instant::now();
    Some((t.file.clone(), t.size, t.modified))
}

fn ticket_live(inner: &Inner, ticket: &[u8; 16]) -> bool {
    lock(&inner.bulk).tickets.contains_key(ticket)
}

fn unchanged(file: &File, size: u64, modified: Option<SystemTime>) -> bool {
    file.metadata().map(|m| stamp(&m) == (size, modified)).unwrap_or(false)
}

/// Counts one stripe against its device's budget while it lives.
struct StripeSlot {
    inner: Arc<Inner>,
    device: String,
}

impl Drop for StripeSlot {
    fn drop(&mut self) {
        let mut bulk = lock(&self.inner.bulk);
        if let Some(n) = bulk.stripes.get_mut(&self.device) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                bulk.stripes.remove(&self.device);
            }
        }
    }
}

async fn serve_stripe(inner: Arc<Inner>, device: String, mut send: SendStream, mut recv: RecvStream) {
    let admitted = {
        let mut bulk = lock(&inner.bulk);
        let n = bulk.stripes.entry(device.clone()).or_default();
        (*n < MAX_STRIPES_PER_DEVICE).then(|| {
            *n += 1;
            StripeSlot { inner: inner.clone(), device: device.clone() }
        })
    };
    let Some(_slot) = admitted else {
        return refuse(send, STATUS_BAD, "Too many reads at once.").await;
    };
    let mut head = [0u8; REQUEST_LEN];
    match tokio::time::timeout(HEAD_TIMEOUT, recv.read_exact(&mut head)).await {
        Ok(Ok(())) => {}
        _ => return,
    }
    if head[0] != VERSION || head[1] != OP_READ {
        return refuse(send, STATUS_BAD, "This computer's Stella reads files another way. Update Stella.").await;
    }
    let ticket: [u8; 16] = head[2..18].try_into().expect("16 bytes");
    let offset = u64::from_be_bytes(head[18..26].try_into().expect("8 bytes"));
    let length = u64::from_be_bytes(head[26..34].try_into().expect("8 bytes"));
    let Some((file, size, modified)) = ticket_file(&inner, &ticket, &device) else {
        return refuse(send, STATUS_NO_TICKET, "That file isn't shared with this device.").await;
    };
    let check = file.clone();
    if !tokio::task::spawn_blocking(move || unchanged(&check, size, modified)).await.unwrap_or(false) {
        return refuse(send, STATUS_CHANGED, "That file changed on the computer while it was being read.").await;
    }
    let start = offset.min(size);
    let end = offset.saturating_add(length).min(size);
    let mut answer = [0u8; 17];
    answer[0] = STATUS_OK;
    answer[1..9].copy_from_slice(&size.to_be_bytes());
    answer[9..17].copy_from_slice(&(end - start).to_be_bytes());
    if send.write_all(&answer).await.is_err() {
        return;
    }
    let read = |pos: u64| {
        let file = file.clone();
        let len = (end - pos).min(READ_BLOCK as u64) as usize;
        tokio::task::spawn_blocking(move || read_block(&file, pos, len))
    };
    let mut pos = start;
    // One read ahead of the one being sent: the disk and the network work at once.
    let mut next = (pos < end).then(|| read(pos));
    while let Some(pending) = next.take() {
        let block = match pending.await {
            Ok(Ok(block)) if !block.is_empty() => block,
            Ok(Ok(_)) => {
                // Shorter than when the ticket was granted.
                let _ = send.reset(RESET_CHANGED.into());
                return;
            }
            _ => {
                let _ = send.reset(RESET_IO.into());
                return;
            }
        };
        pos += block.len() as u64;
        if pos < end {
            next = Some(read(pos));
        } else {
            // The range's last bytes leave only once the file is still the one the ticket opened:
            // a reader can never hold the whole range of a file that changed under it.
            let check = file.clone();
            if !tokio::task::spawn_blocking(move || unchanged(&check, size, modified)).await.unwrap_or(false) {
                let _ = send.reset(RESET_CHANGED.into());
                return;
            }
        }
        if !ticket_live(&inner, &ticket) {
            let _ = send.reset(RESET_REVOKED.into());
            return;
        }
        let n = block.len() as u64;
        match tokio::time::timeout(STALL, send.write_chunk(block)).await {
            Ok(Ok(())) => {}
            Ok(Err(_)) => return,
            Err(_) => {
                // The device stopped taking bytes: let the stripe (its file and buffer) go.
                let _ = send.reset(RESET_IO.into());
                return;
            }
        }
        SERVED_BYTES.fetch_add(n, Ordering::Relaxed);
    }
    let _ = send.finish();
    let _ = tokio::time::timeout(STALL, send.stopped()).await;
}

// ---- The device's side ---------------------------------------------------------------------

/// What a fetch asks for: a ticket's range, from one computer.
#[derive(Clone)]
pub struct Fetch {
    pub computer: String,
    pub ticket: [u8; 16],
    pub offset: u64,
    pub length: u64,
    /// The size the ticket was granted at (`file.open`), when the caller knows it.
    pub size: Option<u64>,
}

impl Fetch {
    pub fn from_json(args: &Value) -> Result<Fetch, String> {
        Ok(Fetch {
            computer: args.get("id").and_then(|x| x.as_str()).filter(|x| !x.is_empty()).ok_or("id is required")?.to_owned(),
            ticket: parse_ticket(args.get("ticket").and_then(|t| t.as_str()).unwrap_or(""))?,
            offset: args.get("offset").and_then(|x| x.as_u64()).unwrap_or(0),
            length: args.get("length").and_then(|x| x.as_u64()).unwrap_or(u64::MAX),
            size: args.get("size").and_then(|x| x.as_u64()),
        })
    }
}

/// What a stripe failed with: the computer's answer (the whole fetch fails) or the network (the
/// stripe resumes on a fresh connection).
enum StripeError {
    Fatal(String),
    Retry(String),
}

fn path_is_direct(conn: &Connection) -> bool {
    crate::host::path_is_relay(conn) == Some(false)
}

/// The control connection's direct address, to dial the bulk connection straight there.
fn direct_addr(conn: &Connection) -> Option<String> {
    conn.paths().iter().find(|p| p.is_selected() && !p.is_relay()).and_then(|p| match p.remote_addr() {
        iroh::TransportAddr::Ip(addr) => Some(addr.to_string()),
        _ => None,
    })
}

/// Connection `slot` to `computer`, opening it if needed.
async fn connection(inner: &Arc<Inner>, computer: &str, slot: usize, slots: usize) -> Result<Connection, StripeError> {
    let control = lock(&inner.computers).get(computer).and_then(|l| l.conn.clone()).ok_or(StripeError::Fatal(ERR_OFFLINE.into()))?;
    if !path_is_direct(&control) {
        return Err(StripeError::Fatal(ERR_RELAY.into()));
    }
    {
        let mut bulk = lock(&inner.bulk);
        let pool = bulk.pools.entry(computer.to_owned()).or_insert_with(|| Pool { control: control.stable_id(), conns: Vec::new(), unsupported: None });
        if pool.control != control.stable_id() {
            for conn in pool.conns.drain(..).flatten() {
                conn.close(0u32.into(), b"new link");
            }
            pool.control = control.stable_id();
            pool.unsupported = None;
        }
        if pool.unsupported.is_some_and(|at| at.elapsed() < UNSUPPORTED_FOR) {
            return Err(StripeError::Fatal(ERR_UNSUPPORTED.into()));
        }
        if pool.conns.len() < slots {
            pool.conns.resize(slots, None);
        }
        if let Some(conn) = pool.conns[slot].as_ref().filter(|c| c.close_reason().is_none()) {
            // The bulk connection's own path, not just the link's: one that moved to a relay stops.
            if !path_is_direct(conn) {
                return Err(StripeError::Fatal(ERR_RELAY.into()));
            }
            return Ok(conn.clone());
        }
    }
    let host: EndpointId = computer.parse().map_err(|_| StripeError::Fatal(format!("{computer} isn't a device id")))?;
    let addrs: Vec<String> = direct_addr(&control).into_iter().collect();
    let addr = crate::pairing::endpoint_addr(host, None, &addrs);
    let opts = ConnectOptions::new().with_transport_config(bulk_transport());
    let connecting = async { inner.endpoint.connect_with_opts(addr, BULK_ALPN, opts).await.map_err(|e| e.to_string())?.await.map_err(|e| e.to_string()) };
    let conn = match tokio::time::timeout(CONNECT_TIMEOUT, connecting).await {
        Ok(Ok(conn)) => conn,
        Ok(Err(e)) => {
            // The control link is up and direct, so a refused bulk connection is a computer that
            // doesn't speak it (an ALPN it never offered): remember that for this link.
            if control.close_reason().is_none() {
                if let Some(pool) = lock(&inner.bulk).pools.get_mut(computer).filter(|p| p.control == control.stable_id()) {
                    pool.unsupported = Some(Instant::now());
                }
                return Err(StripeError::Fatal(format!("{ERR_UNSUPPORTED} ({e})")));
            }
            return Err(StripeError::Retry(e));
        }
        Err(_) => return Err(StripeError::Retry("bulk connect timed out".into())),
    };
    if !path_is_direct(&conn) {
        conn.close(0u32.into(), b"relay");
        return Err(StripeError::Fatal(ERR_RELAY.into()));
    }
    let mut bulk = lock(&inner.bulk);
    let Some(pool) = bulk.pools.get_mut(computer).filter(|p| p.control == control.stable_id()) else {
        conn.close(0u32.into(), b"new link");
        return Err(StripeError::Retry("link changed".into()));
    };
    if pool.conns.len() <= slot {
        pool.conns.resize(slot + 1, None);
    }
    if let Some(existing) = pool.conns[slot].as_ref().filter(|c| c.close_reason().is_none()) {
        // Another stripe opened this slot meanwhile.
        conn.close(0u32.into(), b"duplicate");
        return Ok(existing.clone());
    }
    pool.conns[slot] = Some(conn.clone());
    Ok(conn)
}

/// Closes this device's bulk connections to `computer` (its link was disconnected or forgotten).
pub(crate) fn drop_pool(inner: &Inner, computer: &str) {
    if let Some(pool) = lock(&inner.bulk).pools.remove(computer) {
        for conn in pool.conns.into_iter().flatten() {
            conn.close(0u32.into(), b"bye");
        }
    }
}

fn begin(inner: &Inner, computer: &str) {
    let mut bulk = lock(&inner.bulk);
    let entry = bulk.active.entry(computer.to_owned()).or_insert((0, Instant::now()));
    entry.0 += 1;
    entry.1 = Instant::now();
}

fn finish(inner: &Arc<Inner>, computer: &str) {
    if let Some(entry) = lock(&inner.bulk).active.get_mut(computer) {
        entry.0 = entry.0.saturating_sub(1);
        entry.1 = Instant::now();
    }
    let inner = inner.clone();
    let computer = computer.to_owned();
    tokio::spawn(async move {
        tokio::time::sleep(POOL_IDLE).await;
        let mut bulk = lock(&inner.bulk);
        if bulk.active.get(&computer).is_some_and(|(n, at)| *n == 0 && at.elapsed() >= POOL_IDLE) {
            bulk.active.remove(&computer);
            let pool = bulk.pools.remove(&computer);
            drop(bulk);
            for conn in pool.into_iter().flat_map(|p| p.conns).flatten() {
                conn.close(0u32.into(), b"idle");
            }
        }
    });
}

/// Opens one stripe's stream and reads the computer's answer: (file size, bytes coming).
async fn open_stripe(conn: &Connection, ticket: &[u8; 16], offset: u64, length: u64) -> Result<(RecvStream, u64, u64), StripeError> {
    let (mut send, mut recv) = conn.open_bi().await.map_err(|e| StripeError::Retry(e.to_string()))?;
    let mut head = [0u8; REQUEST_LEN];
    head[0] = VERSION;
    head[1] = OP_READ;
    head[2..18].copy_from_slice(ticket);
    head[18..26].copy_from_slice(&offset.to_be_bytes());
    head[26..34].copy_from_slice(&length.to_be_bytes());
    send.write_all(&head).await.map_err(|e| StripeError::Retry(e.to_string()))?;
    let _ = send.finish();
    let mut status = [0u8; 1];
    tokio::time::timeout(HEAD_TIMEOUT, recv.read_exact(&mut status))
        .await
        .map_err(|_| StripeError::Retry("the computer didn't answer".into()))?
        .map_err(|e| StripeError::Retry(e.to_string()))?;
    if status[0] != STATUS_OK {
        let mut len = [0u8; 2];
        let message = match tokio::time::timeout(HEAD_TIMEOUT, recv.read_exact(&mut len)).await.unwrap_or(Err(iroh::endpoint::ReadExactError::FinishedEarly(0))) {
            Ok(()) => {
                let mut msg = vec![0u8; u16::from_be_bytes(len) as usize];
                tokio::time::timeout(HEAD_TIMEOUT, recv.read_exact(&mut msg)).await.ok().and_then(Result::ok).map(|_| String::from_utf8_lossy(&msg).into_owned())
            }
            Err(_) => None,
        };
        return Err(StripeError::Fatal(message.unwrap_or_else(|| "The computer refused the read.".into())));
    }
    let mut sizes = [0u8; 16];
    tokio::time::timeout(HEAD_TIMEOUT, recv.read_exact(&mut sizes))
        .await
        .map_err(|_| StripeError::Retry("the computer didn't answer".into()))?
        .map_err(|e| StripeError::Retry(e.to_string()))?;
    let size = u64::from_be_bytes(sizes[..8].try_into().expect("8 bytes"));
    let coming = u64::from_be_bytes(sizes[8..].try_into().expect("8 bytes"));
    Ok((recv, size, coming))
}

fn read_error(e: ReadError) -> StripeError {
    // A reset the computer chose is its answer, not the network's.
    match e {
        ReadError::Reset(code) if code == VarInt::from_u32(RESET_CHANGED) => StripeError::Fatal("That file changed on the computer while it was being read.".into()),
        ReadError::Reset(code) if code == VarInt::from_u32(RESET_REVOKED) => StripeError::Fatal("That file isn't shared with this device.".into()),
        other => StripeError::Retry(other.to_string()),
    }
}

/// The stripes of `[offset, offset+length)`, made as they are taken: about two per stream in
/// flight, 1–16 MiB each.
struct Stripes {
    at: u64,
    end: u64,
    per: u64,
}

impl Stripes {
    fn new(offset: u64, length: u64, max_stripe: u64) -> Stripes {
        let per = (length / (stripes_in_flight() as u64 * 2)).clamp(1024 * 1024, max_stripe);
        Stripes { at: offset, end: offset.saturating_add(length), per }
    }

    fn pop_front(&mut self) -> Option<(u64, u64)> {
        (self.at < self.end).then(|| {
            let len = self.per.min(self.end - self.at);
            let stripe = (self.at, len);
            self.at += len;
            stripe
        })
    }

    fn len(&self) -> usize {
        usize::try_from((self.end - self.at).div_ceil(self.per)).unwrap_or(usize::MAX)
    }
}

/// Asks the computer for the ticket's file size (and validates the ticket) with an empty read.
async fn probe(inner: &Arc<Inner>, fetch: &Fetch, slots: usize) -> Result<u64, String> {
    let mut last = String::new();
    for _ in 0..STRIPE_ATTEMPTS {
        let conn = match connection(inner, &fetch.computer, 0, slots).await {
            Ok(c) => c,
            Err(StripeError::Fatal(e)) => return Err(e),
            Err(StripeError::Retry(e)) => {
                last = e;
                continue;
            }
        };
        match open_stripe(&conn, &fetch.ticket, 0, 0).await {
            Ok((_, size, _)) if fetch.size.is_some_and(|s| s != size) => return Err("That file changed on the computer while it was being read.".into()),
            Ok((_, size, _)) => return Ok(size),
            Err(StripeError::Fatal(e)) => return Err(e),
            Err(StripeError::Retry(e)) => last = e,
        }
    }
    Err(last)
}

/// Batches on their way to the copy: (offset in the copy, bytes).
type WriteQueue = mpsc::Sender<(u64, Vec<u8>)>;

/// One writer per fetch: the stripes never wait on the disk while there is room in the queue, and
/// one thread writing in turn beats several contending for the same file's lock.
fn writer(file: File, mut rx: mpsc::Receiver<(u64, Vec<u8>)>) -> std::io::Result<()> {
    while let Some((pos, batch)) = rx.blocking_recv() {
        write_all_at(&file, &batch, pos)?;
    }
    Ok(())
}

/// Fills `buf` from the stream (QUIC hands data over about a packet at a time: gathering it here
/// costs one copy and saves thousands of small writes). Returns how much came; less than the
/// buffer only at the stream's end.
async fn fill(recv: &mut RecvStream, buf: &mut [u8]) -> Result<usize, StripeError> {
    let mut filled = 0;
    while filled < buf.len() {
        let read = tokio::time::timeout(STALL, recv.read(&mut buf[filled..])).await.map_err(|_| StripeError::Retry("the transfer stalled".into()))?;
        match read.map_err(read_error)? {
            Some(n) => filled += n,
            None => break,
        }
    }
    Ok(filled)
}

/// The stripe's clean end (FIN) after its last byte: a reset there is the computer's refusal, and
/// bytes past the range are a broken peer. Either way the stripe didn't come whole.
async fn finished(recv: &mut RecvStream) -> Result<(), StripeError> {
    let mut extra = [0u8; 1];
    let read = tokio::time::timeout(STALL, recv.read(&mut extra)).await.map_err(|_| StripeError::Retry("the transfer stalled".into()))?;
    match read.map_err(read_error)? {
        None => Ok(()),
        Some(0) => Ok(()),
        Some(_) => Err(StripeError::Fatal("The computer sent more than the file.".into())),
    }
}

/// One stripe into the writer's queue at `base`-relative offsets, resuming after what was queued
/// when the network breaks. Returns the bytes queued.
#[allow(clippy::too_many_arguments)]
async fn stripe_to_file(inner: &Arc<Inner>, fetch: &Fetch, out: &WriteQueue, base: u64, (start, len): (u64, u64), slot: usize, slots: usize, size: u64) -> Result<u64, String> {
    // Bytes from `start` handed to the writer.
    let mut done = 0u64;
    let mut attempts = 0;
    let closed = || "can't write the copy".to_owned();
    while done < len {
        let outcome: Result<(), StripeError> = async {
            let conn = connection(inner, &fetch.computer, slot, slots).await?;
            let (mut recv, now_size, coming) = open_stripe(&conn, &fetch.ticket, start + done, len - done).await?;
            if now_size != size {
                return Err(StripeError::Fatal("That file changed on the computer while it was being read.".into()));
            }
            if coming != len - done {
                return Err(StripeError::Fatal("That file stopped coming before its end.".into()));
            }
            while done < len {
                let mut batch = vec![0u8; (len - done).min(WRITE_BATCH as u64) as usize];
                let n = fill(&mut recv, &mut batch).await?;
                if n == 0 {
                    break;
                }
                batch.truncate(n);
                out.send((start + done - base, batch)).await.map_err(|_| StripeError::Fatal(closed()))?;
                done += n as u64;
                FETCHED_BYTES.fetch_add(n as u64, Ordering::Relaxed);
            }
            if done != len {
                return Err(StripeError::Retry("the stripe ended early".into()));
            }
            // Only a stripe the computer finished counts (the fetch fails, and nothing is published, otherwise).
            finished(&mut recv).await
        }
        .await;
        match outcome {
            Ok(()) => {}
            Err(StripeError::Fatal(e)) => return Err(e),
            Err(StripeError::Retry(e)) => {
                attempts += 1;
                if attempts >= STRIPE_ATTEMPTS {
                    return Err(format!("the transfer broke off: {e}"));
                }
                drop_slot(inner, &fetch.computer, slot);
            }
        }
    }
    Ok(len)
}

fn drop_slot(inner: &Inner, computer: &str, slot: usize) {
    if let Some(conn) = lock(&inner.bulk).pools.get_mut(computer).and_then(|p| p.conns.get_mut(slot)).and_then(Option::take) {
        conn.close(0u32.into(), b"retry");
    }
}

/// `bulk.fetch {id, ticket, offset?, length?, dest}`: the range into the file at `dest` (created
/// owner-only, sized to the range, byte `offset` of the source at byte 0). Answers
/// `{bytes, size, ms}`.
pub(crate) async fn fetch_to_file(inner: Arc<Inner>, args: Value) -> Result<Value, String> {
    let fetch = Fetch::from_json(&args)?;
    let dest = args.get("dest").and_then(|d| d.as_str()).filter(|d| !d.is_empty()).ok_or("dest is required")?.to_owned();
    let began = Instant::now();
    let slots = conns_per_fetch();
    FETCHES.fetch_add(1, Ordering::Relaxed);
    begin(&inner, &fetch.computer);
    let result = async {
        let size = probe(&inner, &fetch, slots).await?;
        let start = fetch.offset.min(size);
        let length = fetch.length.min(size - start);
        let file = {
            let dest = dest.clone();
            tokio::task::spawn_blocking(move || -> std::io::Result<File> {
                let mut options = std::fs::OpenOptions::new();
                options.write(true).create(true).truncate(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                let file = options.open(&dest)?;
                file.set_len(length)?;
                Ok(file)
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("can't write the copy: {e}"))?
        };
        // 8 batches of 4 MiB at most wait for the disk.
        let (out, rx) = mpsc::channel(8);
        let written = tokio::task::spawn_blocking(move || writer(file, rx));
        let queue = Arc::new(std::sync::Mutex::new(Stripes::new(start, length, 16 * 1024 * 1024)));
        let workers = stripes_in_flight().min(queue.lock().map(|q| q.len()).unwrap_or(1)).max(1);
        let mut tasks = tokio::task::JoinSet::new();
        for w in 0..workers {
            let inner = inner.clone();
            let fetch = fetch.clone();
            let out = out.clone();
            let queue = queue.clone();
            tasks.spawn(async move {
                let mut total = 0u64;
                loop {
                    let next = queue.lock().ok().and_then(|mut q| q.pop_front());
                    let Some(stripe) = next else { return Ok(total) };
                    total += stripe_to_file(&inner, &fetch, &out, start, stripe, w % slots, slots, size).await?;
                }
            });
        }
        drop(out);
        let mut bytes = 0u64;
        let mut failed = None;
        while let Some(joined) = tasks.join_next().await {
            match joined {
                Ok(Ok(n)) => bytes += n,
                Ok(Err(e)) => {
                    failed.get_or_insert(e);
                    tasks.abort_all();
                }
                Err(e) if !e.is_cancelled() => {
                    failed.get_or_insert(e.to_string());
                    tasks.abort_all();
                }
                Err(_) => {}
            }
        }
        // Every queued batch is on disk (or the write failed) before the answer.
        let wrote = written.await.map_err(|e| e.to_string())?.map_err(|e| format!("can't write the copy: {e}"));
        if let Some(e) = failed {
            return Err(e);
        }
        wrote?;
        if bytes != length {
            return Err("That file stopped coming before its end.".into());
        }
        Ok(json!({ "bytes": bytes, "size": size, "ms": began.elapsed().as_secs_f64() * 1000.0 }))
    }
    .await;
    finish(&inner, &fetch.computer);
    result
}

/// What [`Node::bulk_stream`](crate::Node::bulk_stream) hands its reader, in order.
pub enum Piece {
    /// First, once: the file's size and how many bytes of the range will come.
    Head { size: u64, length: u64 },
    Data(Bytes),
    /// Last: the range came whole (`Ok`) or not.
    End(Result<(), String>),
}

/// The range's bytes in order into `out`: stripes are fetched in parallel, each into its own
/// queue, and handed on in order as they arrive (the stripe at the head streams through at once).
pub(crate) async fn fetch_to_stream(inner: Arc<Inner>, fetch: Fetch, out: mpsc::Sender<Piece>) {
    let slots = conns_per_fetch();
    FETCHES.fetch_add(1, Ordering::Relaxed);
    begin(&inner, &fetch.computer);
    let result = stream_inner(&inner, &fetch, &out, slots).await;
    finish(&inner, &fetch.computer);
    let _ = out.send(Piece::End(result)).await;
}

async fn stream_inner(inner: &Arc<Inner>, fetch: &Fetch, out: &mpsc::Sender<Piece>, slots: usize) -> Result<(), String> {
    let size = probe(inner, fetch, slots).await?;
    let start = fetch.offset.min(size);
    let length = fetch.length.min(size - start);
    if out.send(Piece::Head { size, length }).await.is_err() {
        return Ok(());
    }
    // 4 MiB stripes at most here: each one in flight may sit whole in memory while an earlier one
    // is still being read out.
    let mut queue = Stripes::new(start, length, 4 * 1024 * 1024);
    let in_flight = stripes_in_flight();
    let mut running: VecDeque<(mpsc::UnboundedReceiver<Result<Bytes, String>>, tokio::task::JoinHandle<()>)> = VecDeque::new();
    let next_slot = AtomicU64::new(0);
    let launch = |stripe: (u64, u64)| {
        let (tx, rx) = mpsc::unbounded_channel();
        let inner = inner.clone();
        let fetch = fetch.clone();
        let slot = next_slot.fetch_add(1, Ordering::Relaxed) as usize % slots;
        let task = tokio::spawn(async move { stripe_to_channel(&inner, &fetch, stripe, slot, slots, size, tx).await });
        (rx, task)
    };
    while running.len() < in_flight
        && let Some(stripe) = queue.pop_front()
    {
        running.push_back(launch(stripe));
    }
    let mut sent = 0u64;
    let result = async {
        while let Some((mut rx, _task)) = running.pop_front() {
            loop {
                match rx.recv().await {
                    Some(Ok(chunk)) => {
                        sent += chunk.len() as u64;
                        if out.send(Piece::Data(chunk)).await.is_err() {
                            return Ok(());
                        }
                    }
                    Some(Err(e)) => return Err(e),
                    None => break,
                }
            }
            if let Some(stripe) = queue.pop_front() {
                running.push_back(launch(stripe));
            }
        }
        if sent != length {
            return Err("That file stopped coming before its end.".into());
        }
        Ok(())
    }
    .await;
    for (_, task) in running {
        task.abort();
    }
    result
}

/// One stripe into its queue, resuming after the bytes already queued when the network breaks.
async fn stripe_to_channel(inner: &Arc<Inner>, fetch: &Fetch, (start, len): (u64, u64), slot: usize, slots: usize, size: u64, tx: mpsc::UnboundedSender<Result<Bytes, String>>) {
    let mut done = 0u64;
    let mut attempts = 0;
    while done < len {
        let result: Result<(), StripeError> = async {
            let conn = connection(inner, &fetch.computer, slot, slots).await?;
            let (mut recv, now_size, coming) = open_stripe(&conn, &fetch.ticket, start + done, len - done).await?;
            if now_size != size {
                return Err(StripeError::Fatal("That file changed on the computer while it was being read.".into()));
            }
            if coming != len - done {
                return Err(StripeError::Fatal("That file stopped coming before its end.".into()));
            }
            while done < len {
                let mut piece = vec![0u8; (len - done).min(STREAM_PIECE as u64) as usize];
                let n = fill(&mut recv, &mut piece).await?;
                if n == 0 {
                    break;
                }
                piece.truncate(n);
                if done + n as u64 == len {
                    // The last bytes go on only after the computer finished the stripe cleanly.
                    finished(&mut recv).await?;
                }
                done += n as u64;
                FETCHED_BYTES.fetch_add(n as u64, Ordering::Relaxed);
                if tx.send(Ok(Bytes::from(piece))).is_err() {
                    // The reader went away.
                    done = len;
                    return Ok(());
                }
            }
            if done != len {
                return Err(StripeError::Retry("the stripe ended early".into()));
            }
            Ok(())
        }
        .await;
        match result {
            Ok(()) => {}
            Err(StripeError::Fatal(e)) => {
                let _ = tx.send(Err(e));
                return;
            }
            Err(StripeError::Retry(e)) => {
                attempts += 1;
                if attempts >= STRIPE_ATTEMPTS {
                    let _ = tx.send(Err(format!("the transfer broke off: {e}")));
                    return;
                }
                drop_slot(inner, &fetch.computer, slot);
            }
        }
    }
}
