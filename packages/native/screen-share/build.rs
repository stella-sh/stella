fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("linux") {
        return;
    }
    // Headers only. None of these DSOs may be required to launch the helper.
    let mut build = cc::Build::new();
    for pkg in ["libpipewire-0.3", "libdrm", "egl", "gl", "libva-drm", "ffnvcodec"] {
        let headers = pkg_config::Config::new().cargo_metadata(false).probe(pkg).unwrap();
        build.includes(headers.include_paths);
    }
    println!("cargo:rerun-if-changed=src/linux/frame.h");
    for file in [
        "src/linux/capture.c",
        "src/linux/gl.c",
        "src/linux/va.c",
        "src/linux/nv.c",
    ] {
        println!("cargo:rerun-if-changed={file}");
        build.file(file);
    }
    build.flag("-std=gnu11").compile("share");
}
