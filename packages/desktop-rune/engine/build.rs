//! Linux: the engine exports its `gtk_clipboard_request_targets` (`webhost::host`), so WebKit's
//! calls in the web host reach it before GTK's.
//! Linux with JavaScriptCore: its archives' symbols stay local to the engine. WebKitGTK's own
//! JavaScriptCore would otherwise bind to the engine's copies of the JSC, WTF, libpas and ICU symbols
//! it references (the linker exports those for interposition) and crash in the web host.
//! Windows: the engine must carry its own C runtime (`.cargo/config.toml`); a clean Windows has no
//! Visual C++ redistributable, and a missing import stops the app in the loader.
//! Windows also gives the main thread 1 MiB of stack unless the exe asks for more (macOS and Linux: 8 MiB).
//! Rune's window, layout and commit run on it, so the engine reserves the same 8 MiB; pages are committed as used.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("linux") {
        build_aac();
    }
    let target_feature = std::env::var("CARGO_CFG_TARGET_FEATURE").unwrap_or_default();
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") && !target_feature.split(',').any(|f| f == "crt-static") {
        panic!(
            "stella-engine for Windows must link the C runtime statically (-C target-feature=+crt-static, set in \
             engine/.cargo/config.toml). A RUSTFLAGS environment variable replaces that setting: add the flag to it."
        );
    }
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg-bins=/STACK:8388608");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("linux") && std::env::var_os("CARGO_FEATURE_WEBVIEW").is_some() {
        println!("cargo:rustc-link-arg-bins=-Wl,--export-dynamic-symbol=gtk_clipboard_request_targets");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("linux")
        && let Ok(archives) = std::env::var("DEP_STELLA_JSVM_ARCHIVES")
    {
        println!("cargo:rustc-link-arg-bins=-Wl,--exclude-libs,{archives}");
    }
}

// Linux launchers, release archives and updates all install a single executable.
// Build the loadable plugin separately (its own size profile and GStreamer/GLib
// bindings) and carry it inside that executable, including for local builds.
fn build_aac() {
    use std::{env, path::PathBuf, process::Command};
    for input in ["Cargo.toml", "Cargo.lock", "src"] {
        println!("cargo:rerun-if-changed=gst-aac/{input}");
    }
    let target = env::var("TARGET").unwrap();
    let dir = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("gst-aac");
    let status = Command::new(env::var_os("CARGO").unwrap())
        .current_dir("gst-aac")
        .args(["build", "--locked", "--release", "--target", &target, "--target-dir"])
        .arg(&dir)
        .status()
        .expect("start AAC plugin build");
    assert!(status.success(), "building Stella's GStreamer AAC plugin failed");
    let plugin = dir.join(target).join("release/libgststellaaac.so");
    println!("cargo:rustc-env=STELLA_GST_AAC={}", plugin.display());
}