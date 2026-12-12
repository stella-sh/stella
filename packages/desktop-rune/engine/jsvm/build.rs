use std::path::{Path, PathBuf};

fn main() {
    if std::env::var_os("CARGO_FEATURE_HERMES").is_some() {
        hermes();
    }
    if std::env::var_os("CARGO_FEATURE_JSC").is_some() {
        jsc();
    }
}

fn cache_root(env: &str, name: &str) -> PathBuf {
    std::env::var_os(env).map(PathBuf::from).unwrap_or_else(|| {
        let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).expect("a home directory");
        PathBuf::from(home).join(".cache").join(name)
    })
}

fn jsc() {
    println!("cargo:rerun-if-env-changed=STELLA_JSC_DIR");
    println!("cargo:rerun-if-env-changed=STELLA_JSC_CACHE");
    let here = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("jsc");
    for f in ["pin.json", "shim.cpp", "config.h", "fetch-jsc.ts"] {
        println!("cargo:rerun-if-changed={}", here.join(f).display());
    }
    let target = std::env::var("TARGET").unwrap();
    let dir = match std::env::var_os("STELLA_JSC_DIR") {
        Some(d) => PathBuf::from(d),
        None => cache_root("STELLA_JSC_CACHE", "stella-jsc").join(format!("{target}-{}", jsc_key(&here, &target))),
    };
    if !dir.join("manifest.json").is_file() {
        panic!(
            "JavaScriptCore for {target} is not fetched at {}. Run `bun packages/desktop-rune/engine/jsvm/jsc/fetch-jsc.ts --target {target}` once (or set STELLA_JSC_DIR).",
            dir.display()
        );
    }
    let manifest: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("manifest.json")).unwrap()).unwrap();
    for s in manifest["link"]["search"].as_array().unwrap() {
        println!("cargo:rustc-link-search=native={}", s.as_str().unwrap());
    }
    let mut archives = Vec::new();
    for l in manifest["link"]["libs"].as_array().unwrap() {
        println!("cargo:rustc-link-lib=static:-bundle={}", l.as_str().unwrap());
        archives.push(format!("lib{}.a", l.as_str().unwrap()));
    }
    println!("cargo:archives={}", archives.join(":"));
    for l in manifest["system"].as_array().unwrap() {
        println!("cargo:rustc-link-lib={}", l.as_str().unwrap());
    }
    println!("cargo:rustc-env=STELLA_JSC_REV={}", manifest["webkitRev"].as_str().unwrap_or("unknown"));
}

fn jsc_key(here: &Path, target: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    for f in ["pin.json", "shim.cpp", "config.h"] {
        h.update(std::fs::read(here.join(f)).unwrap());
    }
    let script = std::fs::read_to_string(here.join("fetch-jsc.ts")).unwrap();
    let version = script.lines().find_map(|l| l.strip_prefix("const SCRIPT_VERSION = ")).and_then(|v| v.trim_end_matches(';').parse::<u32>().ok()).expect("SCRIPT_VERSION");
    h.update(format!("{version}\0{target}"));
    h.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect()
}

fn hermes() {
    println!("cargo:rerun-if-env-changed=STELLA_HERMES_DIR");
    println!("cargo:rerun-if-env-changed=STELLA_HERMES_CACHE");
    let here = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("hermes");
    for f in ["pin.json", "shim.cpp", "cmake/CMakeLists.txt", "build-hermes.ts", "../jsc/pin.json"] {
        println!("cargo:rerun-if-changed={}", here.join(f).display());
    }
    let target = std::env::var("TARGET").unwrap();
    let dir = match std::env::var_os("STELLA_HERMES_DIR") {
        Some(d) => PathBuf::from(d),
        None => {
            let cache = cache_root("STELLA_HERMES_CACHE", "stella-hermes");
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
    let host = std::env::var("HOST").unwrap();
    let tools = if host == target { dir.clone() } else { cache_root("STELLA_HERMES_CACHE", "stella-hermes").join(format!("{host}-{}", key(&here, &host))) };
    println!("cargo:hermesc={}", tools.join("bin").join(format!("hermesc{}", std::env::consts::EXE_SUFFIX)).display());
    println!("cargo:rustc-link-search=native={}", dir.join("lib").display());
    let jsc = std::env::var_os("CARGO_FEATURE_JSC").is_some();
    for lib in manifest["libs"].as_array().unwrap() {
        if jsc && lib["unlessJsc"].as_bool().unwrap_or(false) {
            continue;
        }
        println!("cargo:rustc-link-lib=static={}", lib["name"].as_str().unwrap());
    }
    if target.contains("apple") {
        println!("cargo:rustc-link-lib=dylib=c++");
        println!("cargo:rustc-link-lib=framework=CoreFoundation");
    } else if target.contains("linux") {
        println!("cargo:rustc-link-lib=dylib=stdc++");
    } else if target.contains("windows") {
        println!("cargo:rustc-link-lib=dylib=winmm");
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
    let jsc_pin: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(here.join("..").join("jsc").join("pin.json")).unwrap()).unwrap();
    let mimalloc = &jsc_pin["mimalloc"];
    h.update(format!("{version}\0{target}"));
    if target.contains("linux") {
        h.update(format!("\0{}\0{}", mimalloc["url"].as_str().unwrap(), mimalloc["sha256"].as_str().unwrap()));
    }
    h.finalize().iter().take(8).map(|b| format!("{b:02x}")).collect()
}