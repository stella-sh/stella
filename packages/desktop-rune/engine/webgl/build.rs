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
    println!("cargo:rerun-if-env-changed=STELLA_ANGLE_CACHE");
    // The Linux compatibility image mounts Bun for Hermes, not Node. Keep
    // Node support for standalone local and Windows builds.
    let provision = |runtime| {
        std::process::Command::new(runtime)
            .arg("angle/fetch.mjs")
            .arg(std::env::var_os("OUT_DIR").unwrap())
            .arg(&platform)
            .status()
    };
    let status = match provision("node") {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => provision("bun"),
        other => other,
    }
    .expect("provision ANGLE with Node or Bun");
    assert!(status.success(), "could not provision ANGLE for {platform}");
}
