use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use data_encoding::BASE64URL_NOPAD;
use iroh::endpoint::{Connection, SendStream};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::pairing::{self, Code, Offer};
use crate::store::{Device, now_ms};
use crate::{ALPN, CLOSE_BEHIND, CLOSE_INSECURE, CLOSE_NOT_PAIRED, CLOSE_REPLACED, CLOSE_REVOKED, DeviceLink, Inner, PAIR_ALPN, lock, pq, wire};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const MAX_BEHIND: usize = 64 * 1024 * 1024;

/// Events waiting for one device's link. Past `MAX_BEHIND` bytes the device is cut off and
/// catches up from the journal when it reconnects.
pub(crate) struct Outbox {
    frames: mpsc::UnboundedSender<Arc<[u8]>>,
    queued: Arc<AtomicUsize>,
    cut: AtomicBool,
}

struct Outgoing {
    frames: mpsc::UnboundedReceiver<Arc<[u8]>>,
    queued: Arc<AtomicUsize>,
}

enum Push {
    Queued,
    Behind(usize),
    Gone,
}

fn outbox() -> (Outbox, Outgoing) {
    let (frames, receiver) = mpsc::unbounded_channel();
    let queued = Arc::new(AtomicUsize::new(0));
    (Outbox { frames, queued: queued.clone(), cut: AtomicBool::new(false) }, Outgoing { frames: receiver, queued })
}

impl Outbox {
    fn push(&self, frame: &Arc<[u8]>) -> Push {
        if self.cut.load(Ordering::Acquire) {
            return Push::Gone;
        }
        let before = self.queued.fetch_add(frame.len(), Ordering::AcqRel);
        if before + frame.len() > MAX_BEHIND {
            self.queued.fetch_sub(frame.len(), Ordering::AcqRel);
            return Push::Behind(before);
        }
        if self.frames.send(frame.clone()).is_err() {
            self.queued.fetch_sub(frame.len(), Ordering::AcqRel);
            return Push::Gone;
        }
        Push::Queued
    }
}

impl Outgoing {
    async fn drain(mut self, send: &mut SendStream) {
        while let Some(frame) = self.frames.recv().await {
            let written = wire::write_encoded(send, &frame).await;
            self.queued.fetch_sub(frame.len(), Ordering::AcqRel);
            if written.is_err() {
                break;
            }
        }
    }
}

pub async fn accept_loop(inner: Arc<Inner>) {
    while let Some(incoming) = inner.endpoint.accept().await {
        let inner = inner.clone();
        tokio::spawn(async move {
            let Ok(conn) = incoming.await else { return };
            if conn.alpn() == PAIR_ALPN {
                pair_incoming(inner, conn).await;
            } else if conn.alpn() == ALPN {
                device_incoming(inner, conn).await;
            } else if conn.alpn() == crate::BULK_ALPN {
                crate::bulk::incoming(inner, conn).await;
            } else {
                conn.close(400u32.into(), b"unknown protocol");
            }
        });
    }
}

pub async fn create_offer(inner: &Inner, ttl_ms: Option<u64>, owner: Option<u64>) -> Result<Value, String> {
    let ttl = ttl_ms.map(Duration::from_millis).unwrap_or(pairing::DEFAULT_TTL).clamp(Duration::from_secs(30), Duration::from_secs(60 * 60));
    crate::wait_relay_if_enabled(inner).await;
    let (relay, mut addrs) = crate::reachable(inner);
    addrs.truncate(4);
    let secret = pairing::random_secret();
    let expires_at_ms = now_ms() + ttl.as_millis() as u64;
    let code = Code { host: inner.endpoint.id(), secret, relay, addrs, pq: Some(inner.identity.pin().to_owned()), short_pq: false }.encode();
    {
        let owners = lock(&inner.offer_owner);
        if !owners.holds(owner) {
            return Err(crate::OFFER_CLOSED.into());
        }
        crate::short::withdraw(inner);
        let mut offers = lock(&inner.offers);
        offers.clear();
        offers.push(Offer { code: code.clone(), secret, expires: Instant::now() + ttl, expires_at_ms, failed: 0, spent_short: 0 });
    }
    Ok(offer_json(&code, expires_at_ms))
}

fn offer_json(code: &str, expires_at_ms: u64) -> Value {
    json!({ "code": code, "url": format!("{}{code}", pairing::URL_PREFIX), "expiresAt": expires_at_ms })
}

pub fn live_offer(inner: &Inner) -> Option<Value> {
    let mut offers = lock(&inner.offers);
    offers.retain(|o| o.expires > Instant::now());
    offers.last().map(|o| offer_json(&o.code, o.expires_at_ms))
}

pub fn spent_short(inner: &Inner, code: &str) -> u32 {
    lock(&inner.offers).iter().find(|o| o.code == code).map_or(0, |o| o.spent_short)
}

pub fn spend_short(inner: &Inner, code: &str) {
    if let Some(offer) = lock(&inner.offers).iter_mut().find(|o| o.code == code) {
        offer.spent_short += 1;
    }
}

pub fn offer_is_live(inner: &Inner, code: &str) -> bool {
    lock(&inner.offers).iter().any(|o| o.code == code && o.expires > Instant::now())
}

/// The computer proves its hybrid identity first, on a stream of its own, so a device holding a
/// code with the computer's pin checks it before sending the code's secret. Older devices never read it.
pub(crate) async fn announce(inner: &Inner, conn: &Connection, role: &str) {
    let proof = pq::prove(&inner.identity, conn, role);
    if let Ok(mut send) = conn.open_uni().await
        && wire::write(&mut send, &json!({ "t": "identity", "pq": proof })).await.is_ok()
    {
        let _ = send.finish();
    }
}

pub(crate) async fn announced(conn: &Connection, role: &str) -> Option<String> {
    let read = async {
        let mut recv = wire::Reader::new(conn.accept_uni().await.map_err(|e| e.to_string())?);
        wire::read(&mut recv).await?.ok_or_else(|| "closed".to_owned())
    };
    match tokio::time::timeout(Duration::from_secs(15), read).await {
        Ok(Ok(frame)) => proof_of(conn, role, &frame).and_then(Result::ok),
        _ => None,
    }
}

pub(crate) fn proof_of(conn: &Connection, role: &str, frame: &Value) -> Option<Result<String, String>> {
    frame.get("pq").filter(|p| !p.is_null()).map(|p| pq::check(conn, role, p))
}

/// A new pairing never lowers what this computer already holds for that device: re-pairing a
/// device that proved a hybrid identity takes the same proof again.
pub(crate) fn admit_pairing(inner: &Inner, conn: &Connection, checked: Option<Result<String, String>>) -> Result<pq::Admitted, String> {
    let known = lock(&inner.store).device(&conn.remote_id().to_string()).map(|d| (d.pq_key.clone(), d.pq_kx));
    let (pinned, kx) = known.unwrap_or_default();
    pq::admit(pinned.as_deref(), kx, conn, checked)
}

async fn pair_incoming(inner: Arc<Inner>, conn: Connection) {
    let device_id = conn.remote_id().to_string();
    announce(&inner, &conn, "computer").await;
    let Ok(Ok((mut send, recv))) = tokio::time::timeout(Duration::from_secs(15), conn.accept_bi()).await else {
        conn.close(400u32.into(), b"no pairing request");
        return;
    };
    let mut recv = wire::Reader::new(recv);
    let Ok(Ok(Some(hello))) = tokio::time::timeout(Duration::from_secs(15), wire::read(&mut recv)).await else {
        conn.close(400u32.into(), b"no pairing request");
        return;
    };
    match hello.get("mode").and_then(|m| m.as_str()) {
        Some("info") => return crate::nearby::answer_info(&inner, conn, send).await,
        Some("nearby") => return crate::nearby::host_confirm(inner, conn, send, recv, hello).await,
        _ => {}
    }
    let admitted = match admit_pairing(&inner, &conn, proof_of(&conn, "device", &hello)) {
        Ok(admitted) => admitted,
        Err(e) => {
            let _ = wire::write(&mut send, &json!({ "ok": false, "error": e })).await;
            let _ = send.finish();
            tokio::time::sleep(Duration::from_millis(200)).await;
            conn.close(CLOSE_INSECURE.into(), b"insecure");
            return;
        }
    };
    let secret = hello.get("secret").and_then(|s| s.as_str()).and_then(|s| BASE64URL_NOPAD.decode(s.as_bytes()).ok()).unwrap_or_default();
    let accepted = {
        let mut offers = lock(&inner.offers);
        offers.retain(|o| o.expires > Instant::now());
        match offers.iter().position(|o| pairing::same(&o.secret, &secret)) {
            Some(i) => {
                offers.remove(i);
                true
            }
            None => {
                for offer in offers.iter_mut() {
                    offer.failed += 1;
                }
                let before = offers.len();
                offers.retain(|o| o.failed < pairing::MAX_FAILED_ATTEMPTS);
                if offers.len() < before {
                    (inner.emit)(json!({ "kind": "pairing", "state": "withdrawn", "reason": "too_many_attempts" }));
                }
                false
            }
        }
    };
    if !accepted {
        let _ = wire::write(&mut send, &json!({ "ok": false, "error": "expired" })).await;
        let _ = send.finish();
        tokio::time::sleep(Duration::from_millis(200)).await;
        conn.close(CLOSE_NOT_PAIRED.into(), b"pairing code expired");
        return;
    }
    let device = match keep_device(&inner, &device_id, &hello, &admitted) {
        Ok(device) => device,
        Err(e) => {
            let _ = wire::write(&mut send, &json!({ "ok": false, "error": e })).await;
            let _ = send.finish();
            return;
        }
    };
    let name = lock(&inner.name).clone();
    let _ = wire::write(&mut send, &json!({ "ok": true, "name": name, "platform": inner.platform })).await;
    let _ = send.finish();
    (inner.emit)(json!({ "kind": "pairing", "state": "used", "device": device }));
    let _ = tokio::time::timeout(Duration::from_secs(5), conn.closed()).await;
}

pub(crate) fn keep_device(inner: &Inner, device_id: &str, hello: &Value, admitted: &pq::Admitted) -> Result<Device, String> {
    let text = |k: &str, fallback: &str| hello.get(k).and_then(|x| x.as_str()).map(|x| x.chars().take(80).collect::<String>()).filter(|x| !x.is_empty()).unwrap_or_else(|| fallback.to_owned());
    let device = Device { id: device_id.to_owned(), name: text("name", "Device"), platform: text("platform", "unknown"), paired_at: now_ms(), last_seen_at: Some(now_ms()), pq_key: admitted.pin.clone(), pq_kx: admitted.hybrid };
    let rev = {
        let mut store = lock(&inner.store);
        if let Some(known) = store.device(device_id)
            && ((known.pq_key.is_some() && known.pq_key != device.pq_key) || (known.pq_kx && !device.pq_kx))
        {
            return Err(pq::INSECURE.to_owned());
        }
        store.commit(|peers| {
            peers.devices.retain(|d| d.id != device.id);
            peers.devices.push(device.clone());
        })?;
        lock(&inner.enrolling).insert(device_id.to_owned(), Instant::now());
        crate::next_rev(inner)
    };
    (inner.emit)(json!({ "kind": "device", "id": device_id, "state": "accepted", "device": device, "rev": rev }));
    Ok(device)
}

async fn device_incoming(inner: Arc<Inner>, conn: Connection) {
    let arrived = Instant::now();
    let device_id = conn.remote_id().to_string();
    if lock(&inner.store).device(&device_id).is_none() {
        (inner.emit)(json!({ "kind": "device", "id": device_id, "state": "rejected", "reason": "not_paired" }));
        conn.close(CLOSE_NOT_PAIRED.into(), b"not paired");
        return;
    }
    let Ok(Ok((mut send, recv))) = tokio::time::timeout(Duration::from_secs(15), conn.accept_bi()).await else {
        conn.close(400u32.into(), b"no hello");
        return;
    };
    let mut recv = wire::Reader::new(recv);
    let Ok(Ok(Some(hello))) = tokio::time::timeout(Duration::from_secs(15), wire::read(&mut recv)).await else {
        conn.close(400u32.into(), b"no hello");
        return;
    };
    let checked = proof_of(&conn, "device", &hello);
    let (events, outgoing) = outbox();
    // The pairing is checked again and the link goes live under the store's lock, which `revoke`
    // holds while it closes live links: a device revoked during the handshake is never served.
    let (previous, rev, needs_save) = {
        let mut store = lock(&inner.store);
        let Some(mut device) = store.device(&device_id).cloned() else {
            drop(store);
            (inner.emit)(json!({ "kind": "device", "id": device_id, "state": "rejected", "reason": "not_paired" }));
            conn.close(CLOSE_REVOKED.into(), b"unpaired");
            return;
        };
        let admitted = match pq::admit(device.pq_key.as_deref(), device.pq_kx, &conn, checked) {
            Ok(admitted) => admitted,
            Err(e) => {
                drop(store);
                (inner.emit)(json!({ "kind": "device", "id": device_id, "state": "rejected", "reason": e }));
                conn.close(CLOSE_INSECURE.into(), b"insecure");
                return;
            }
        };
        let ratcheted = (admitted.pin.is_some() && device.pq_key != admitted.pin) || (admitted.hybrid && !device.pq_kx);
        if ratcheted {
            device.pq_key = admitted.pin.or(device.pq_key);
            device.pq_kx |= admitted.hybrid;
        }
        let mut changed = false;
        if let Some(name) = hello.get("name").and_then(|n| n.as_str()).filter(|n| !n.is_empty()) {
            let trimmed: String = name.chars().take(80).collect();
            if device.name != trimmed {
                device.name = trimmed;
                changed = true;
            }
        }
        let now = now_ms();
        if device.last_seen_at.is_none_or(|t| now.saturating_sub(t) >= 60_000) {
            changed = true;
        }
        device.last_seen_at = Some(now);
        if ratcheted {
            let kept = device.clone();
            if let Err(e) = store.commit(|peers| {
                peers.devices.retain(|d| d.id != kept.id);
                peers.devices.push(kept);
            }) {
                drop(store);
                eprintln!("stella-p2p: {e}");
                (inner.emit)(json!({ "kind": "device", "id": device_id, "state": "rejected", "reason": "storage" }));
                conn.close(500u32.into(), b"can't save");
                return;
            }
        }
        store.put_device(device);
        let mut devices = lock(&inner.devices);
        let previous = devices.insert(device_id.clone(), DeviceLink { conn: conn.clone(), outbox: events });
        (previous, crate::next_rev(&inner), changed)
    };
    if let Some(previous) = previous {
        previous.conn.close(CLOSE_REPLACED.into(), b"replaced by a newer connection");
        crate::bulk::forget_device(&inner, &device_id);
    }
    let (relay, addrs) = crate::reachable(&inner);
    let name = lock(&inner.name).clone();
    if wire::write(&mut send, &json!({ "t": "hello", "v": 1, "name": name, "platform": inner.platform, "relay": relay, "addrs": addrs, "pq": pq::prove(&inner.identity, &conn, "computer") })).await.is_err() {
        drop_link(&inner, &device_id, conn.stable_id());
        return;
    }
    if needs_save {
        let save_inner = inner.clone();
        tokio::task::spawn_blocking(move || {
            let store = lock(&save_inner.store);
            if save_inner.stopped.load(Ordering::Acquire) {
                return;
            }
            let _ = store.save();
        });
    }
    let stable = conn.stable_id();
    (inner.emit)(json!({ "kind": "device", "id": device_id, "state": "connected", "path": path_of(&conn), "kx": pq::group_name(&conn), "pq": lock(&inner.store).device(&device_id).is_some_and(|d| d.pq_key.is_some()), "rev": rev }));
    let enrolled = {
        let mut enrolling = lock(&inner.enrolling);
        let ours = enrolling.get(&device_id).is_some_and(|at| arrived >= *at);
        if ours {
            enrolling.remove(&device_id);
        }
        ours
    };
    if enrolled {
        let device = lock(&inner.store).device(&device_id).cloned();
        if let Some(device) = device {
            (inner.emit)(json!({ "kind": "device", "id": device_id, "state": "paired", "device": device, "rev": crate::next_rev(&inner) }));
        }
    }

    let writer = tokio::spawn(async move { outgoing.drain(&mut send).await });
    loop {
        tokio::select! {
            accepted = conn.accept_bi() => match accepted {
                Ok((send, recv)) => {
                    tokio::spawn(answer(inner.clone(), device_id.clone(), stable, send, wire::Reader::new(recv)));
                }
                Err(_) => break,
            },
            _ = conn.closed() => break,
        }
    }
    writer.abort();
    drop_link(&inner, &device_id, stable);
}

fn drop_link(inner: &Inner, device_id: &str, stable: usize) {
    let mut devices = lock(&inner.devices);
    if devices.get(device_id).is_some_and(|l| l.conn.stable_id() == stable) {
        devices.remove(device_id);
        let rev = crate::next_rev(inner);
        drop(devices);
        crate::bulk::forget_device(inner, device_id);
        (inner.emit)(json!({ "kind": "device", "id": device_id, "state": "disconnected", "rev": rev }));
    }
}

fn still_serving(inner: &Inner, device_id: &str, stable: usize) -> bool {
    let store = lock(&inner.store);
    store.device(device_id).is_some() && lock(&inner.devices).get(device_id).is_some_and(|l| l.conn.stable_id() == stable)
}

async fn answer(inner: Arc<Inner>, device_id: String, stable: usize, mut send: SendStream, mut recv: wire::Reader) {
    let Ok(Some(body)) = wire::read(&mut recv).await else { return };
    if !still_serving(&inner, &device_id, stable) {
        let _ = wire::write(&mut send, &json!({ "ok": false, "error": "not paired" })).await;
        let _ = send.finish();
        return;
    }
    let rid = inner.next_rid.fetch_add(1, Ordering::Relaxed);
    let (reply, result) = oneshot::channel();
    lock(&inner.pending).insert(rid, reply);
    (inner.emit)(json!({ "kind": "request", "req": rid, "from": device_id, "body": body }));
    let result = match tokio::time::timeout(REQUEST_TIMEOUT, result).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("the computer stopped answering".to_owned()),
        Err(_) => {
            lock(&inner.pending).remove(&rid);
            Err("the computer took too long to answer".to_owned())
        }
    };
    let frame = match result {
        Ok(body) => json!({ "ok": true, "body": body }),
        Err(error) => json!({ "ok": false, "error": error }),
    };
    if wire::write(&mut send, &frame).await.is_ok() {
        let _ = send.finish();
        let _ = send.stopped().await;
    }
}

pub fn revoke(inner: &Inner, id: &str) -> Result<Value, String> {
    let rev = {
        let mut store = lock(&inner.store);
        if store.device(id).is_none() {
            None
        } else {
            store.commit(|peers| peers.devices.retain(|d| d.id != id))?;
            lock(&inner.enrolling).remove(id);
            if let Some(link) = lock(&inner.devices).remove(id) {
                link.conn.close(CLOSE_REVOKED.into(), b"unpaired");
            }
            Some(crate::next_rev(inner))
        }
    };
    crate::bulk::forget_device(inner, id);
    if let Some(rev) = rev {
        (inner.emit)(json!({ "kind": "device", "id": id, "state": "revoked", "rev": rev }));
    }
    Ok(json!(rev.is_some()))
}

pub fn emit(inner: &Inner, id: Option<&str>, body: Value) -> usize {
    let frame: Arc<[u8]> = match wire::encode(&json!({ "t": "event", "body": body })) {
        Ok(frame) => frame.into(),
        Err(e) => {
            eprintln!("stella-p2p: an event wasn't sent: {e}");
            return 0;
        }
    };
    let devices = lock(&inner.devices);
    let deliver = |(device_id, link): (&String, &DeviceLink)| match link.outbox.push(&frame) {
        Push::Queued => true,
        Push::Behind(queued) => {
            if !link.outbox.cut.swap(true, Ordering::AcqRel) {
                eprintln!("stella-p2p: device {device_id} is {queued} bytes behind; it catches up from the journal when it reconnects");
                link.conn.close(CLOSE_BEHIND.into(), b"too far behind");
            }
            false
        }
        Push::Gone => false,
    };
    match id {
        Some(id) => devices.get_key_value(id).map_or(0, |entry| usize::from(deliver(entry))),
        None => devices.iter().filter(|&entry| deliver(entry)).count(),
    }
}

pub fn path_is_relay(conn: &Connection) -> Option<bool> {
    let paths = conn.paths();
    paths.iter().find(|p| p.is_selected()).map(|p| p.is_relay())
}

pub fn path_value(is_relay: Option<bool>) -> Value {
    match is_relay {
        Some(true) => json!({ "kind": "relay" }),
        Some(false) => json!({ "kind": "direct" }),
        None => Value::Null,
    }
}

pub fn path_of(conn: &Connection) -> Value {
    path_value(path_is_relay(conn))
}
