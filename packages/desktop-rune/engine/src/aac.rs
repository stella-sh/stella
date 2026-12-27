//! Rune plays video in the engine; WebKit plays it in a separate WebKitWebProcess.
//! Both need a discoverable shared object, not a statically registered decoder.
use std::{env, fs, io, os::unix::fs::DirBuilderExt, path::PathBuf};

pub fn configure() -> io::Result<()> {
    static PLUGIN: &[u8] = include_bytes!(env!("STELLA_GST_AAC"));
    let cache = env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| env::home_dir().map(|home| home.join(".cache")))
        .ok_or_else(|| io::Error::other("missing cache directory"))?;
    let id = xxhash_rust::xxh3::xxh3_64(PLUGIN);
    let dir = cache.join(format!("stella/gstreamer/{id:016x}"));
    let path = dir.join("libgststellaaac.so");
    if fs::read(&path).as_deref().ok() != Some(PLUGIN) {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
        // Never truncate a library mapped in another process or expose a partial
        // file to the registry scanner. Different engine versions can coexist.
        let tmp = dir.join(format!(".aac-{}", std::process::id()));
        fs::write(&tmp, PLUGIN)?;
        fs::rename(tmp, path)?;
    }
    let previous = env::var_os("GST_PLUGIN_PATH_1_0").or_else(|| env::var_os("GST_PLUGIN_PATH"));
    let paths = std::iter::once(dir).chain(previous.iter().flat_map(env::split_paths));
    let value = env::join_paths(paths).map_err(io::Error::other)?;
    // SAFETY: called by main before threads start. The web host inherits it.
    unsafe { env::set_var("GST_PLUGIN_PATH_1_0", value) };
    Ok(())
}
