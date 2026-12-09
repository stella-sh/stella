use std::hash::Hasher;
use std::path::{Path, PathBuf};

/// `STELLA_TRANSPILE_FINGERPRINT`: a digest of this crate's sources and the lockfile that pins its dependencies, so
/// anything cached from its output is tied to the code that produced it rather than to a binary's size or date.
fn main() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir.join("src")).map(|d| d.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    files.push(dir.join("Cargo.toml"));
    files.push(dir.join("build.rs"));
    files.push(dir.join("../Cargo.lock"));
    files.push(dir.join("Cargo.lock"));
    files.sort();
    println!("cargo:rerun-if-changed={}", dir.join("src").display());
    let mut h = std::collections::hash_map::DefaultHasher::new();
    for f in &files {
        println!("cargo:rerun-if-changed={}", f.display());
        h.write(f.strip_prefix(dir).unwrap_or(f).to_string_lossy().as_bytes());
        h.write_u8(0);
        h.write(&std::fs::read(f).unwrap_or_default());
        h.write_u8(0);
    }
    println!("cargo:rustc-env=STELLA_TRANSPILE_FINGERPRINT={:016x}", h.finish());
}