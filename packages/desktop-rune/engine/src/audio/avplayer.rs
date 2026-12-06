use dispatch2::DispatchQueue;
use objc2::rc::{Retained, autoreleasepool};
use objc2::{MainThreadMarker, MainThreadOnly};
use objc2_av_foundation::{AVPlayer, AVPlayerItemStatus};
use objc2_core_media::CMTime;
use objc2_foundation::{NSString, NSURL};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(30);
const START_TIMEOUT: Duration = Duration::from_secs(10);

struct Player {
    player: Retained<AVPlayer>,
    rid: Option<u64>,
    opened: Instant,
    started: bool,
    paused: bool,
    device: Option<String>,
}

thread_local! {
    static PLAYERS: RefCell<HashMap<String, Player>> = RefCell::new(HashMap::new());
}
static LIVE: AtomicUsize = AtomicUsize::new(0);
static TICKING: AtomicBool = AtomicBool::new(false);

pub fn active() -> bool {
    LIVE.load(Ordering::Acquire) > 0
}

fn on_main(f: fn(MainThreadMarker)) {
    match MainThreadMarker::new() {
        Some(mtm) => f(mtm),
        None => DispatchQueue::main().exec_async(move || f(MainThreadMarker::new().expect("the main queue runs on the main thread"))),
    }
}

fn update(f: impl FnOnce(&mut HashMap<String, Player>)) {
    PLAYERS.with_borrow_mut(|players| {
        f(players);
        LIVE.store(players.len(), Ordering::Release);
    });
}

pub fn revoke() {
    on_main(|_| update(|players| players.drain().for_each(|(_, p)| release(p))));
}

pub fn command(cmd: &str, rid: Option<u64>, v: &Value) {
    let Some(mtm) = MainThreadMarker::new() else {
        return crate::engine::reply(rid, Err(format!("{cmd}: not on the main thread")));
    };
    match cmd {
        "audio.play" => play(mtm, rid, v),
        "audio.control" => control(rid, v),
        "audio.devices" => crate::engine::reply(rid, Ok(devices())),
        "audio.feed" => crate::engine::reply(rid, Err("audio.feed: macOS plays audio files, not streams".into())),
        _ => crate::engine::reply(rid, Err(format!("{cmd}: unknown audio command"))),
    }
}

fn release(p: Player) {
    autoreleasepool(|_| {
        // SAFETY: a main-thread AVPlayer stopped before its last reference is dropped.
        unsafe { p.player.pause() };
        drop(p);
    });
}

fn set_output(player: &AVPlayer, uid: Option<&str>) {
    // SAFETY: audioOutputDeviceUniqueID takes a CoreAudio device UID, or nil for the system default output.
    unsafe { player.setAudioOutputDeviceUniqueID(uid.map(NSString::from_str).as_deref()) };
}

fn play(mtm: MainThreadMarker, rid: Option<u64>, v: &Value) {
    let Some(id) = v["id"].as_str() else {
        return crate::engine::reply(rid, Err("audio.play needs id".into()));
    };
    let Some(path) = v["path"].as_str() else {
        return crate::engine::reply(rid, Err("audio.play needs a path (macOS plays audio files, not streams)".into()));
    };
    let device = super::requested_device(&v["device"]);
    if let Some(uid) = &device
        && !has_output(uid)
    {
        return crate::engine::reply(rid, Err(format!("Requested device not found: {uid}")));
    }
    let volume = v["volume"].as_f64().unwrap_or(1.0).clamp(0.0, 1.0) as f32;
    let player = autoreleasepool(|_| {
        let url = NSURL::fileURLWithPath(&NSString::from_str(path));
        // SAFETY: a main-thread AVPlayer for a file URL; volume is clamped to AVPlayer's 0...1.
        unsafe {
            let player = AVPlayer::initWithURL(AVPlayer::alloc(mtm), &url);
            set_output(&player, device.as_deref());
            player.setVolume(volume);
            player.play();
            player
        }
    });
    let next = Player { player, rid, opened: Instant::now(), started: false, paused: false, device };
    update(|players| {
        if let Some(previous) = players.insert(id.to_owned(), next) {
            release(previous);
        }
    });
    if !TICKING.swap(true, Ordering::AcqRel) {
        std::thread::Builder::new()
            .name("audio-poll".into())
            .spawn(tick)
            .map_err(|_| TICKING.store(false, Ordering::Release))
            .ok();
    }
}

fn tick() {
    loop {
        std::thread::sleep(POLL);
        if active() {
            DispatchQueue::main().exec_async(|| poll(MainThreadMarker::new().expect("the main queue runs on the main thread")));
            continue;
        }
        TICKING.store(false, Ordering::Release);
        if !active() || TICKING.swap(true, Ordering::AcqRel) {
            return;
        }
    }
}

fn control(rid: Option<u64>, v: &Value) {
    let Some(id) = v["id"].as_str() else {
        return crate::engine::reply(rid, Err("audio.control needs id".into()));
    };
    let op = v["op"].as_str().unwrap_or("");
    let output = match op {
        "pause" | "resume" | "stop" | "volume" => None,
        "output" => {
            let device = super::requested_device(&v["value"]);
            if let Some(uid) = &device
                && !has_output(uid)
            {
                return crate::engine::reply(rid, Err(format!("Requested device not found: {uid}")));
            }
            Some(device)
        }
        op => return crate::engine::reply(rid, Err(format!("audio.control: unknown op {op}"))),
    };
    let mut found = false;
    update(|players| {
        if op == "stop" {
            if let Some(p) = players.remove(id) {
                found = true;
                release(p);
            }
            return;
        }
        let Some(p) = players.get_mut(id) else { return };
        found = true;
        autoreleasepool(|_| {
            // SAFETY: transport and property setters on a main-thread AVPlayer.
            unsafe {
                match op {
                    "pause" => {
                        p.paused = true;
                        p.player.pause();
                    }
                    "resume" => {
                        p.paused = false;
                        p.player.play();
                    }
                    "volume" => p.player.setVolume(v["value"].as_f64().unwrap_or(1.0).clamp(0.0, 1.0) as f32),
                    _ => {
                        let device = output.flatten();
                        set_output(&p.player, device.as_deref());
                        p.device = device;
                    }
                }
            }
        });
    });
    crate::engine::reply(rid, Ok(json!({ "playing": found })));
}

fn seconds(time: CMTime) -> Option<f64> {
    // SAFETY: CMTimeGetSeconds is a pure conversion of a CMTime value.
    let s = unsafe { time.seconds() };
    s.is_finite().then_some(s)
}

enum Outcome {
    Started(Option<f64>),
    Failed(String),
    Ended,
}

fn poll(_: MainThreadMarker) {
    let mut events = Vec::new();
    update(|players| {
        players.retain(|id, p| {
            let outcome = autoreleasepool(|_| {
                // SAFETY: read-only AVPlayer / AVPlayerItem queries on the main thread.
                unsafe {
                    let item = p.player.currentItem();
                    let status = item.as_ref().map(|i| i.status()).unwrap_or(AVPlayerItemStatus::Unknown);
                    if status == AVPlayerItemStatus::Failed {
                        let message = item.and_then(|i| i.error()).map(|e| e.localizedDescription().to_string());
                        return Some(Outcome::Failed(message.unwrap_or_else(|| "the audio could not be played".into())));
                    }
                    let rate = p.player.rate();
                    if !p.started {
                        if status == AVPlayerItemStatus::ReadyToPlay && (rate > 0.0 || p.paused) {
                            return Some(Outcome::Started(item.and_then(|i| seconds(i.duration()))));
                        }
                        return (p.opened.elapsed() > START_TIMEOUT).then(|| Outcome::Failed("the audio did not start within 10 s".into()));
                    }
                    (rate == 0.0 && !p.paused).then_some(Outcome::Ended)
                }
            });
            match outcome {
                None => true,
                Some(Outcome::Started(duration)) => {
                    p.started = true;
                    crate::engine::reply(p.rid, Ok(json!({ "device": p.device, "duration": duration })));
                    true
                }
                Some(Outcome::Failed(message)) if !p.started => {
                    crate::engine::reply(p.rid, Err(message));
                    false
                }
                Some(Outcome::Failed(message)) => {
                    events.push((id.clone(), "error", Some(message)));
                    false
                }
                Some(Outcome::Ended) => {
                    events.push((id.clone(), "ended", None));
                    false
                }
            }
        });
    });
    for (id, kind, message) in events {
        super::emit(&id, kind, message);
    }
}
#[repr(C)]
struct PropertyAddress {
    selector: u32,
    scope: u32,
    element: u32,
}

#[link(name = "CoreAudio", kind = "framework")]
unsafe extern "C" {
    fn AudioObjectGetPropertyDataSize(object: u32, address: *const PropertyAddress, qualifier_size: u32, qualifier: *const c_void, size: *mut u32) -> i32;
    fn AudioObjectGetPropertyData(object: u32, address: *const PropertyAddress, qualifier_size: u32, qualifier: *const c_void, size: *mut u32, data: *mut c_void) -> i32;
}

const SYSTEM_OBJECT: u32 = 1;

fn fourcc(s: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*s)
}

fn property(object: u32, selector: &[u8; 4], scope: &[u8; 4]) -> Option<Vec<u8>> {
    let address = PropertyAddress { selector: fourcc(selector), scope: fourcc(scope), element: 0 };
    let mut size = 0u32;
    // SAFETY: CoreAudio fills at most `size` bytes of the buffer sized by the matching size query.
    unsafe {
        if AudioObjectGetPropertyDataSize(object, &address, 0, std::ptr::null(), &mut size) != 0 || size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        if AudioObjectGetPropertyData(object, &address, 0, std::ptr::null(), &mut size, data.as_mut_ptr().cast()) != 0 {
            return None;
        }
        data.truncate(size as usize);
        Some(data)
    }
}

fn string_property(object: u32, selector: &[u8; 4]) -> Option<String> {
    let address = PropertyAddress { selector: fourcc(selector), scope: fourcc(b"glob"), element: 0 };
    let mut cf: *const c_void = std::ptr::null();
    let mut size = std::mem::size_of::<*const c_void>() as u32;
    // SAFETY: the property is a +1 CFStringRef, toll-free bridged to NSString; Retained releases it.
    unsafe {
        if AudioObjectGetPropertyData(object, &address, 0, std::ptr::null(), &mut size, (&mut cf as *mut *const c_void).cast()) != 0 || cf.is_null() {
            return None;
        }
        Retained::from_raw(cf as *mut NSString).map(|s| s.to_string())
    }
}

fn u32_at(data: &[u8], at: usize) -> Option<u32> {
    data.get(at..at + 4).map(|b| u32::from_ne_bytes([b[0], b[1], b[2], b[3]]))
}

fn channels(device: u32, scope: &[u8; 4]) -> u32 {
    let Some(data) = property(device, b"slay", scope) else { return 0 };
    let count = u32_at(&data, 0).unwrap_or(0) as usize;
    (0..count).filter_map(|i| u32_at(&data, 8 + 16 * i)).sum()
}

struct Device {
    id: u32,
    uid: String,
    name: String,
    inputs: u32,
    outputs: u32,
}

fn all_devices() -> Vec<Device> {
    let Some(list) = property(SYSTEM_OBJECT, b"dev#", b"glob") else { return Vec::new() };
    list.chunks_exact(4)
        .map(|b| u32::from_ne_bytes([b[0], b[1], b[2], b[3]]))
        .filter_map(|id| {
            let uid = string_property(id, b"uid ").filter(|u| !u.is_empty())?;
            Some(Device { id, uid, name: string_property(id, b"lnam").unwrap_or_default(), inputs: channels(id, b"inpt"), outputs: channels(id, b"outp") })
        })
        .collect()
}

fn has_output(uid: &str) -> bool {
    all_devices().iter().any(|d| d.outputs > 0 && d.uid == uid)
}

fn group_of(uid: &str) -> String {
    Sha256::digest(format!("stella-audio-group:{uid}").as_bytes()).iter().take(16).map(|b| format!("{b:02x}")).collect()
}

fn devices() -> Value {
    let all = all_devices();
    let mut out = Vec::new();
    for (kind, default_selector, inputs) in [("audioinput", b"dIn ", true), ("audiooutput", b"dOut", false)] {
        let usable: Vec<&Device> = all.iter().filter(|d| if inputs { d.inputs > 0 } else { d.outputs > 0 }).collect();
        let fallback = property(SYSTEM_OBJECT, default_selector, b"glob").and_then(|d| u32_at(&d, 0)).unwrap_or(0);
        if let Some(preferred) = usable.iter().find(|d| d.id == fallback) {
            out.push(json!({ "deviceId": "default", "kind": kind, "label": format!("Default - {}", preferred.name), "groupId": group_of(&preferred.uid) }));
        }
        for d in usable {
            out.push(json!({ "deviceId": d.uid, "kind": kind, "label": d.name, "groupId": group_of(&d.uid) }));
        }
    }
    Value::Array(out)
}