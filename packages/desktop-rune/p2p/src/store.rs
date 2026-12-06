use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use iroh::SecretKey;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub paired_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pq_key: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pq_kx: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Computer {
    pub id: String,
    pub name: String,
    pub platform: String,
    pub paired_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
    #[serde(default)]
    pub addrs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_seen_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pq_key: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pq_kx: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Peers {
    #[serde(default)]
    pub devices: Vec<Device>,
    #[serde(default)]
    pub computers: Vec<Computer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "NearbyGuard::is_clear")]
    pub nearby_guard: NearbyGuard,
    /// Pairing mailboxes that have carried a short code's X-Wing key: one that stops is refused.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rendezvous_pq: Vec<String>,
    /// Written by every build that keeps the post-quantum pins in this file as well as in
    /// `pq-ratchet.json`. An older build that rewrites the file drops it along with the pins, so
    /// only a file that still has it may stand in for a damaged `pq-ratchet.json`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pins_listed: bool,
}

/// Failed nearby pairings (wrong digits, requests denied or left unanswered), kept across restarts
/// and reconnects so the six digits never get a fresh budget (crate::nearby).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NearbyGuard {
    #[serde(default)]
    pub failures: u32,
    #[serde(default)]
    pub last_failure_at: u64,
    #[serde(default)]
    pub locked_until: u64,
}

impl NearbyGuard {
    pub fn is_clear(&self) -> bool {
        *self == NearbyGuard::default()
    }
}

/// The one-way post-quantum ratchets (crate::pq), also kept apart from `peers.json` in
/// `pq-ratchet.json`: an older build that rewrites `peers.json` drops fields it doesn't know, and
/// a ratchet must outlive that. On start the two are merged, never lowered.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ratchets {
    #[serde(default)]
    devices: BTreeMap<String, Pin>,
    #[serde(default)]
    computers: BTreeMap<String, Pin>,
    #[serde(default)]
    rendezvous: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pin {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key: Option<String>,
    #[serde(default)]
    kx: bool,
}

impl Ratchets {
    fn of(peers: &Peers) -> Ratchets {
        let pin = |key: &Option<String>, kx: bool| (key.is_some() || kx).then(|| Pin { key: key.clone(), kx });
        Ratchets {
            devices: peers.devices.iter().filter_map(|d| Some((d.id.clone(), pin(&d.pq_key, d.pq_kx)?))).collect(),
            computers: peers.computers.iter().filter_map(|c| Some((c.id.clone(), pin(&c.pq_key, c.pq_kx)?))).collect(),
            rendezvous: peers.rendezvous_pq.clone(),
        }
    }

    fn raise(&self, peers: &mut Peers) {
        for device in &mut peers.devices {
            if let Some(pin) = self.devices.get(&device.id) {
                device.pq_key = pin.key.clone().or(device.pq_key.take());
                device.pq_kx |= pin.kx;
            }
        }
        for computer in &mut peers.computers {
            if let Some(pin) = self.computers.get(&computer.id) {
                computer.pq_key = pin.key.clone().or(computer.pq_key.take());
                computer.pq_kx |= pin.kx;
            }
        }
        for base in &self.rendezvous {
            if !peers.rendezvous_pq.contains(base) {
                peers.rendezvous_pq.push(base.clone());
            }
        }
    }
}

pub struct Store {
    dir: PathBuf,
    pub peers: Peers,
    ratchets: RefCell<Ratchets>,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    {
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    // The rename itself is only durable once the directory holding it is on disk.
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        match fs::File::open(parent).and_then(|dir| dir.sync_all()) {
            Err(e) if !matches!(e.kind(), std::io::ErrorKind::InvalidInput | std::io::ErrorKind::Unsupported) => return Err(e),
            _ => {}
        }
    }
    Ok(())
}

impl Store {
    pub fn open(dir: &Path) -> Result<(Store, SecretKey), String> {
        fs::create_dir_all(dir).map_err(|e| format!("can't create {}: {e}", dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
        }
        let key_path = dir.join("identity.key");
        let key = match fs::read(&key_path) {
            Ok(bytes) if bytes.len() == 32 => {
                let mut raw = [0u8; 32];
                raw.copy_from_slice(&bytes);
                SecretKey::from_bytes(&raw)
            }
            Ok(_) => return Err(format!("{} is damaged; remove it to give this device a new identity", key_path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let key = SecretKey::generate();
                write_private(&key_path, &key.to_bytes()).map_err(|e| format!("can't save the device key: {e}"))?;
                key
            }
            Err(e) => return Err(format!("can't read the device key: {e}")),
        };
        let peers_path = dir.join("peers.json");
        let mut peers = match fs::read(&peers_path) {
            Ok(bytes) => match serde_json::from_slice::<Peers>(&bytes) {
                Ok(peers) => peers,
                Err(e) => {
                    let damaged = dir.join(format!("peers.json.damaged-{}", now_ms()));
                    let _ = fs::rename(&peers_path, &damaged);
                    eprintln!("stella-p2p: peers.json was unreadable ({e}); kept as {}", damaged.display());
                    Peers::default()
                }
            },
            // Only a missing file is a first run. Any other failure to read it (a locked or
            // unreadable file, an I/O error) must not look like an empty list: the next save
            // would replace every pairing on disk with it. Starting fails instead, to be retried.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Peers::default(),
            Err(e) => return Err(format!("can't read paired devices ({}): {e}", peers_path.display())),
        };
        let ratchet_path = dir.join("pq-ratchet.json");
        let ratchets = match fs::read(&ratchet_path) {
            Ok(bytes) => match serde_json::from_slice::<Ratchets>(&bytes) {
                Ok(ratchets) => ratchets,
                // peers.json was last written by a build that lists every pin in it too, and every
                // open brings it up to the sidecar before anything relies on a pin, so it holds every
                // pin this node has acted on: rebuild the sidecar from it. The damaged file is
                // copied aside and stays in place until the rebuilt one atomically replaces it.
                Err(e) if peers.pins_listed => {
                    let damaged = dir.join(format!("pq-ratchet.json.damaged-{}", now_ms()));
                    let _ = fs::copy(&ratchet_path, &damaged);
                    let rebuilt = Ratchets::of(&peers);
                    let bytes = serde_json::to_vec_pretty(&rebuilt).map_err(|e| e.to_string())?;
                    write_private(&ratchet_path, &bytes).map_err(|e| format!("can't repair post-quantum pins: {e}"))?;
                    eprintln!("stella-p2p: pq-ratchet.json was unreadable ({e}); rebuilt from peers.json, kept as {}", damaged.display());
                    rebuilt
                }
                // Otherwise this file may be the only record of which peers must keep post-quantum
                // keys (an older build rewrote peers.json without them). Starting without it would
                // let any of them fall back to classical keys unnoticed, so starting fails, and
                // the file stays where it is so the next start fails the same way.
                Err(e) => {
                    return Err(format!(
                        "{} is damaged ({e}), and peers.json can't stand in for it. Restore the file, or remove it to keep the pairings without their post-quantum pins.",
                        ratchet_path.display()
                    ));
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ratchets::default(),
            Err(e) => return Err(format!("can't read post-quantum pins ({}): {e}", ratchet_path.display())),
        };
        // peers.json on disk must list every pin before this node acts on one: it is what stands
        // in for a damaged sidecar. It can lag the sidecar after an older build rewrote it or a
        // save stopped between the two files, so it is brought up to date here, before start.
        let on_disk = (peers.pins_listed, Ratchets::of(&peers));
        peers.pins_listed = true;
        ratchets.raise(&mut peers);
        let store = Store { dir: dir.to_owned(), peers, ratchets: RefCell::new(ratchets) };
        let raised = Ratchets::of(&store.peers);
        if on_disk != (true, raised.clone()) || raised != *store.ratchets.borrow() {
            store.save()?;
        }
        Ok((store, key))
    }

    pub fn save(&self) -> Result<(), String> {
        self.write(&self.peers)
    }

    fn write(&self, peers: &Peers) -> Result<(), String> {
        let ratchets = Ratchets::of(peers);
        if ratchets != *self.ratchets.borrow() {
            let bytes = serde_json::to_vec_pretty(&ratchets).map_err(|e| e.to_string())?;
            write_private(&self.dir.join("pq-ratchet.json"), &bytes).map_err(|e| format!("can't save post-quantum pins: {e}"))?;
            *self.ratchets.borrow_mut() = ratchets;
        }
        let bytes = serde_json::to_vec_pretty(peers).map_err(|e| e.to_string())?;
        write_private(&self.dir.join("peers.json"), &bytes).map_err(|e| format!("can't save paired devices: {e}"))
    }

    /// Changes who is trusted durably first: the change is made to a copy, the copy replaces
    /// `peers.json`, and only then does it become what this node goes by. A failed write leaves
    /// memory and disk agreeing on the old list, so retrying the same change does it again
    /// (rather than finding it already done in memory and never writing it).
    pub fn commit<T>(&mut self, change: impl FnOnce(&mut Peers) -> T) -> Result<T, String> {
        let mut next = self.peers.clone();
        let out = change(&mut next);
        self.write(&next)?;
        self.peers = next;
        Ok(out)
    }

    pub fn device(&self, id: &str) -> Option<&Device> {
        self.peers.devices.iter().find(|d| d.id == id)
    }

    pub fn computer(&self, id: &str) -> Option<&Computer> {
        self.peers.computers.iter().find(|c| c.id == id)
    }

    pub fn put_device(&mut self, device: Device) {
        self.peers.devices.retain(|d| d.id != device.id);
        self.peers.devices.push(device);
    }

    pub fn put_computer(&mut self, computer: Computer) {
        self.peers.computers.retain(|c| c.id != computer.id);
        self.peers.computers.push(computer);
    }
}
