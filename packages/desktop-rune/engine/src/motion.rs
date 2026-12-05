use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Pref {
    System = 0,
    On = 1,
    Off = 2,
}

static PREF: AtomicU8 = AtomicU8::new(Pref::System as u8);

pub fn pref() -> Pref {
    match PREF.load(Ordering::Relaxed) {
        1 => Pref::On,
        2 => Pref::Off,
        _ => Pref::System,
    }
}

pub fn set(name: &str) -> bool {
    let next = match name {
        "on" => Pref::On,
        "off" => Pref::Off,
        "system" => Pref::System,
        _ => return false,
    };
    PREF.swap(next as u8, Ordering::Relaxed) != next as u8
}

pub fn reduced(system: bool) -> bool {
    match pref() {
        Pref::On => true,
        Pref::Off => false,
        Pref::System => system,
    }
}

pub fn essential_loops() -> bool {
    pref() != Pref::On
}

pub fn memo_bits() -> u64 {
    (PREF.load(Ordering::Relaxed) as u64) << 60
}
