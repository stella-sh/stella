//! Linux: the engine exports its `gtk_clipboard_request_targets` (`webhost::host`), so WebKit's
//! calls in the web host reach it before GTK's.
//! Linux with JavaScriptCore: its archives' symbols stay local to the engine. WebKitGTK's own
//! JavaScriptCore would otherwise bind to the engine's copies of the JSC, WTF, libpas and ICU symbols
//! it references (the linker exports those for interposition) and crash in the web host.
//! Windows: the engine must carry its own C runtime (`.cargo/config.toml`); a clean Windows has no
//! Visual C++ redistributable, and a missing import stops the app in the loader.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    let target_feature = std::env::var("CARGO_CFG_TARGET_FEATURE").unwrap_or_default();
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") && !target_feature.split(',').any(|f| f == "crt-static") {
        panic!(
            "stella-engine for Windows must link the C runtime statically (-C target-feature=+crt-static, set in \
             engine/.cargo/config.toml). A RUSTFLAGS environment variable replaces that setting: add the flag to it."
        );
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
