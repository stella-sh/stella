//! Stella's own Reduce motion setting (Settings > General: System, On or Off), which the UI sends
//! with `motion.reduce`. Rune reads the system's preference by itself (on Windows, Settings >
//! Accessibility > Visual effects > Animation effects); this decides what the windows do with it:
//! - System: Rune follows the system, but status indicators (loops marked `essential`: the Stella
//!   mark, working dots, shimmers, progress) keep playing, as the system's own spinners do.
//! - On: every window reduces motion, status indicators included.
//! - Off: no window reduces motion, whatever the system says.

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

/// Sets the preference from the UI's name for it; false when it didn't change (or isn't one).
pub fn set(name: &str) -> bool {
    let next = match name {
        "on" => Pref::On,
        "off" => Pref::Off,
        "system" => Pref::System,
        _ => return false,
    };
    PREF.swap(next as u8, Ordering::Relaxed) != next as u8
}

/// Whether a window reduces motion, given the system's preference.
pub fn reduced(system: bool) -> bool {
    match pref() {
        Pref::On => true,
        Pref::Off => false,
        Pref::System => system,
    }
}

/// Whether loops marked `essential` keep playing when the window reduces motion: everywhere but
/// under an explicit On.
pub fn essential_loops() -> bool {
    pref() != Pref::On
}

/// Mixed into each memoized element's version, so a change rebuilds the loops it decides.
pub fn memo_bits() -> u64 {
    (PREF.load(Ordering::Relaxed) as u64) << 60
}
