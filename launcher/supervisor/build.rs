//! Builds the launcher's shared C (launcher/common: the 380x460 window's layout and drawing logic, app release
//! signatures, the git-side source keeper, hybrid post-quantum signatures) and the thin native window for the
//! target OS, and bakes the build-time configuration the release scripts pass in (the same variables
//! launcher/{linux,windows,macos}/build.sh always took).
use std::env;
use std::path::PathBuf;
use std::process::Command;

const CONFIG: &[&str] = &[
    "STELLA_LAUNCHER_VERSION",
    "STELLA_LAUNCHER_PUBLISHED",
    "STELLA_BACKEND_URL",
    "STELLA_RELEASES_URL",
    "STELLA_LINUX_UPDATE_PUBLIC_KEY",
    "STELLA_LAUNCHER_RELEASE_PUBLIC_KEY",
    "STELLA_APP_RELEASE_PUBLIC_KEY",
    "STELLA_UPDATE_SIGNER",
    "STELLA_APPLE_TEAM_ID",
];

fn pkg_config(args: &[&str]) -> Option<String> {
    let out = Command::new("pkg-config").args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let common = manifest.join("../common");
    let native = manifest.join("native");
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let host = env::var("HOST").unwrap_or_default();
    let target = env::var("TARGET").unwrap_or_default();

    for name in CONFIG {
        println!("cargo:rerun-if-env-changed={name}");
        let mut value = env::var(name).unwrap_or_default().trim().to_string();
        if *name == "STELLA_RELEASES_URL" {
            while value.ends_with('/') {
                value.pop();
            }
        }
        println!("cargo:rustc-env=SUP_{}={}", name.trim_start_matches("STELLA_"), value);
    }
    println!("cargo:rustc-env=SUP_FONTS_DIR={}", common.join("fonts").display());
    println!("cargo:rerun-if-env-changed=STELLA_SUPERVISOR_CHECK_ONLY");
    println!("cargo:rerun-if-changed=../common");
    println!("cargo:rerun-if-changed=native");

    // A cross-OS type check (cargo check --target aarch64-apple-darwin on Linux) has no SDK for the target's C;
    // the Rust side and every FFI declaration are still checked.
    let cross_apple = target_os == "macos" && !host.contains("apple");
    if env::var("STELLA_SUPERVISOR_CHECK_ONLY").map(|v| v == "1").unwrap_or(false) || cross_apple {
        println!("cargo:rustc-cfg=sup_no_native");
        println!("cargo:rustc-check-cfg=cfg(sup_no_native)");
        return;
    }
    println!("cargo:rustc-check-cfg=cfg(sup_no_native)");

    let mut b = cc::Build::new();
    b.include(&common)
        .file(common.join("launcher_ui.c"))
        .file(common.join("source_keeper.c"))
        .file(common.join("app_release.c"))
        .file(common.join("pq/stella_pq.c"))
        .file(common.join("pq/monocypher/monocypher.c"))
        .file(common.join("pq/monocypher/monocypher-ed25519.c"))
        .file(native.join("setup_shim.c"))
        .flag_if_supported("-Wno-unused-parameter")
        .flag_if_supported("-Wno-sign-compare")
        .flag_if_supported("-Wno-unused-function")
        .warnings(false)
        .opt_level(2);
    if target_os == "windows" {
        b.define("_WIN32_WINNT", "0x0A00").flag("-std=c99");
    } else {
        b.define("_GNU_SOURCE", None);
    }
    b.compile("stella_common");

    match target_os.as_str() {
        "linux" => {
            let cflags = pkg_config(&["--cflags", "gtk+-3.0", "pangocairo", "pangoft2", "fontconfig"])
                .expect("pkg-config gtk+-3.0 pangocairo pangoft2 fontconfig (install libgtk-3-dev)");
            let libs = pkg_config(&["--libs", "gtk+-3.0", "pangocairo", "pangoft2", "fontconfig"]).unwrap();
            let mut w = cc::Build::new();
            w.include(&common).file(native.join("linux_window.c")).warnings(false).opt_level(2);
            for f in cflags.split_whitespace() {
                w.flag(f);
            }
            w.define("LAUNCHER_FONTS", Some(format!("\"{}\"", common.join("fonts").display()).as_str()));
            w.compile("stella_window");
            for f in libs.split_whitespace() {
                if let Some(l) = f.strip_prefix("-l") {
                    println!("cargo:rustc-link-lib={l}");
                } else if let Some(p) = f.strip_prefix("-L") {
                    println!("cargo:rustc-link-search=native={p}");
                }
            }
            println!("cargo:rustc-link-lib=dl");
            println!("cargo:rustc-link-lib=m");
        }
        "windows" => {
            // The version resource, manifest (common controls 6, per-monitor DPI, long paths) and icon.
            let rc = manifest.join("../windows/stella-launcher.rc");
            let out = PathBuf::from(env::var("OUT_DIR").unwrap());
            let windres = env::var("WINDRES").unwrap_or_else(|_| {
                if target.contains("gnu") { "x86_64-w64-mingw32-windres".into() } else { "windres".into() }
            });
            let version = env::var("STELLA_LAUNCHER_VERSION").unwrap_or_else(|_| "0".into());
            let res = out.join("stella-launcher.res.o");
            let status = Command::new(&windres)
                .current_dir(manifest.join("../windows"))
                .arg(format!("-DSTELLA_LAUNCHER_VERSION={}", if version.is_empty() { "0" } else { &version }))
                .arg(&rc)
                .args(["-O", "coff", "-o"])
                .arg(&res)
                .status();
            match status {
                Ok(s) if s.success() => {
                    println!("cargo:rustc-link-arg-bins={}", res.display());
                }
                other => panic!("{windres} failed on {}: {other:?}", rc.display()),
            }
            println!("cargo:rerun-if-env-changed=WINDRES");
            for lib in ["gdiplus", "gdi32", "user32", "shell32", "ole32", "advapi32", "crypt32", "dwmapi", "uxtheme"] {
                println!("cargo:rustc-link-lib={lib}");
            }
        }
        "macos" => {
            let mut w = cc::Build::new();
            w.include(&common).file(native.join("macos_window.m")).flag("-fobjc-arc").warnings(false).opt_level(2);
            w.compile("stella_window");
            for fw in ["AppKit", "CoreText", "CoreGraphics", "CoreFoundation", "Security", "Foundation"] {
                println!("cargo:rustc-link-lib=framework={fw}");
            }
        }
        _ => {}
    }
}