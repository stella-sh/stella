use std::path::{Path, PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=STELLA_HERMES_DIR");
    println!("cargo:rerun-if-env-changed=STELLA_HERMES_CACHE");
    if std::env::var_os("CARGO_FEATURE_HERMES").is_none() {
        return;
    }
    let here = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("hermes");
    for f in ["pin.json", "shim.cpp", "cmake/CMakeLists.txt", "build-hermes.ts"] {
        println!("cargo:rerun-if-changed={}", here.join(f).display());
    }
    let target = std::env::var("TARGET").unwrap();
    let dir = match std::env::var_os("STELLA_HERMES_DIR") {
        Some(d) => PathBuf::from(d),
        None => {
            let cache = std::env::var_os("STELLA_HERMES_CACHE").map(PathBuf::from).unwrap_or_else(|| {
                let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).expect("a home directory");
                PathBuf::from(home).join(".cache").join("stella-hermes")
            });
            cache.join(format!("{target}-{}", key(&here, &target)))
        }
    };
    if !dir.join("manifest.json").is_file() {
        panic!(
            "Hermes static libraries for {target} are not built at {}. Run `bun packages/desktop-rune/engine/jsvm/hermes/build-hermes.ts --target {target}` once (or set STELLA_HERMES_DIR).",
            dir.display()
        );
    }
    let manifest: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("manifest.json")).unwrap()).unwrap();
    println!("cargo:rustc-link-search=native={}", dir.join("lib").display());
    for lib in manifest["libs"].as_array().unwrap() {
        println!("cargo:rustc-link-lib=static={}", lib["name"].as_str().unwrap());
    }
    if target.contains("apple") {
        println!("cargo:rustc-link-lib=dylib=c++");
        println!("cargo:rustc-link-lib=framework=CoreFoundation");
    } else if target.contains("linux") {
        println!("cargo:rustc-link-lib=dylib=stdc++");
    }
    println!("cargo:rustc-env=STELLA_HERMES_REV={}", manifest["srcHead"].as_str().unwrap_or("unknown"));
}

fn key(here: &Path, target: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    for f in ["pin.json", "shim.cpp", "cmake/CMakeLists.txt"] {
        h.update(std::fs::read(here.join(f)).unwrap());
    }
    let script = std::fs::read_to_string(here.join("build-hermes.ts")).unwrap();
    let version = script.lines().find_map(|l| l.strip_prefix("const SCRIPT_VERSION = ")).and_then(|v| v.trim_end_matches(';').parse::<u32>().ok()).expect("SCRIPT_VERSION");
    h.update(format!("{version}\0{target}"));
    h.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect()
}