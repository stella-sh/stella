use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src/page.js");
    if env::var_os("CARGO_FEATURE_JS").is_none() {
        return;
    }
    let compiler = PathBuf::from(env::var_os("DEP_STELLA_JSVM_HERMESC").expect("the Hermes build must provide hermesc"));
    println!("cargo:rerun-if-changed={}", compiler.display());
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("page.hbc");
    let status = Command::new(&compiler)
        .args(["-O", "-emit-binary", "-fno-static-builtins", "-Xenable-tdz", "-out"])
        .arg(out)
        .arg("src/page.js")
        .status()
        .unwrap_or_else(|e| panic!("cannot run {}: {e}", compiler.display()));
    assert!(status.success(), "hermesc failed to compile the HTML page shim: {status}");
}
