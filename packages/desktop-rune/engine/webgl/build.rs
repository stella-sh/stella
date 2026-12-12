//! Existing Windows and Linux launchers verify and install a single executable, not sibling
//! files. Carry the pinned ANGLE libraries in it; never fetch them at runtime.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=angle/fetch.mjs");
    let os = match std::env::var("CARGO_CFG_TARGET_OS").as_deref() {
        Ok("linux") => "linux",
        Ok("windows") => "win32",
        _ => return,
    };
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => panic!("no ANGLE build for {os} {other}"),
    };
    let platform = format!("{os}-{arch}");
    let status = std::process::Command::new("node")
        .arg("angle/fetch.mjs")
        .arg(std::env::var_os("OUT_DIR").unwrap())
        .arg(&platform)
        .status()
        .expect("provision ANGLE with node");
    assert!(status.success(), "could not provision ANGLE for {platform}");
}
