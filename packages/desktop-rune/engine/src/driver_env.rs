//! NVIDIA's Vulkan driver opens an EGL display through libglvnd, and libglvnd then loads every
//! installed EGL vendor: on a machine whose only GPU is NVIDIA that maps Mesa's gallium driver and
//! LLVM into a process that never draws with them. Mesa's implicit Vulkan layers (device select,
//! anti-lag) load for the same instance and do nothing for a single-GPU direct-driver instance.
//! Both are narrowed before the first GPU call, only when every render node is NVIDIA's and the
//! user set none of these variables.

use std::path::Path;

const VENDOR_DIRS: [&str; 2] = ["/etc/glvnd/egl_vendor.d", "/usr/share/glvnd/egl_vendor.d"];

pub fn narrow() {
    if std::env::var_os("STELLA_DRIVER_ENV").is_some_and(|v| v == "0") || !nvidia_only() {
        return;
    }
    let mut set: Vec<(&str, String)> = Vec::new();
    if std::env::var_os("__EGL_VENDOR_LIBRARY_FILENAMES").is_none() && std::env::var_os("__EGL_VENDOR_LIBRARY_DIRS").is_none()
        && let Some(json) = nvidia_vendor_json()
    {
        set.push(("__EGL_VENDOR_LIBRARY_FILENAMES", json));
    }
    for name in ["NODEVICE_SELECT", "DISABLE_LAYER_MESA_ANTI_LAG"] {
        if std::env::var_os(name).is_none() {
            set.push((name, "1".into()));
        }
    }
    for (name, value) in set {
        // SAFETY: called from main before any other thread is started.
        unsafe { std::env::set_var(name, value) };
    }
}

fn nvidia_only() -> bool {
    let Ok(nodes) = std::fs::read_dir("/sys/class/drm") else { return false };
    let mut any = false;
    for node in nodes.flatten() {
        if !node.file_name().to_string_lossy().starts_with("renderD") {
            continue;
        }
        let driver = std::fs::read_link(node.path().join("device/driver")).ok();
        if !driver.as_deref().and_then(Path::file_name).is_some_and(|d| d == "nvidia") {
            return false;
        }
        any = true;
    }
    any
}

fn nvidia_vendor_json() -> Option<String> {
    VENDOR_DIRS.iter().filter_map(|dir| std::fs::read_dir(dir).ok()).flatten().flatten().find_map(|entry| {
        let path = entry.path();
        let text = std::fs::read_to_string(&path).ok()?;
        text.contains("libEGL_nvidia").then(|| path.to_string_lossy().into_owned())
    })
}