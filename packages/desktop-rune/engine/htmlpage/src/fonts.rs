use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use objc2_core_foundation::{CFDictionary, CFNotificationCenter, CFNotificationName, CFNotificationSuspensionBehavior};
use objc2_core_text::kCTFontManagerRegisteredFontsChangedNotification;
use parley::FontContext;
use parley::fontique::{Blob, Collection, CollectionOptions, SourceCache};

static STALE: AtomicBool = AtomicBool::new(true);

unsafe extern "C-unwind" fn fonts_changed(_: *mut CFNotificationCenter, _: *mut c_void, _: *const CFNotificationName, _: *const c_void, _: *const CFDictionary) {
    STALE.store(true, Ordering::Release);
}

fn watch_fonts() -> bool {
    // CoreText uses the local center for process registrations and the distributed center for installed fonts.
    let (Some(local), Some(distributed)) = (CFNotificationCenter::local_center(), CFNotificationCenter::distributed_center()) else { return false };
    for center in [local, distributed] {
        // SAFETY: The identifier and callback live for the process; a null object accepts any sender.
        unsafe {
            center.add_observer(
                std::ptr::addr_of!(STALE).cast(),
                Some(fonts_changed),
                Some(kCTFontManagerRegisteredFontsChangedNotification),
                std::ptr::null(),
                CFNotificationSuspensionBehavior::DeliverImmediately,
            );
        }
    }
    true
}

pub(crate) fn page_fonts() -> Option<FontContext> {
    static WATCHING: OnceLock<bool> = OnceLock::new();
    static SYSTEM: Mutex<Option<Collection>> = Mutex::new(None);
    if !WATCHING.get_or_init(watch_fonts) {
        return None;
    }
    let mut seed = SYSTEM.lock().unwrap_or_else(|e| e.into_inner());
    if STALE.swap(false, Ordering::AcqRel) {
        *seed = None;
    }
    // An unshared Fontique collection clones the registration table, retaining only the system index by Arc.
    let collection = seed.get_or_insert_with(|| {
        let mut collection = Collection::new(CollectionOptions { shared: false, system_fonts: true });
        collection.register_fonts(Blob::new(std::sync::Arc::new(blitz_dom::BULLET_FONT) as _), None);
        collection
    });
    // Only threads within this page share font sources (including downloaded @font-face data).
    Some(FontContext { collection: collection.clone(), source_cache: SourceCache::new_shared() })
}
