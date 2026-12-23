#!/bin/bash
# Inside the container: Hermes, then the engine, for one platform. build-engines.sh sets the environment and the mounts.
set -euo pipefail
export PATH="$CARGO_HOME/bin:$PATH"
engine="$PWD"
host=x86_64-unknown-linux-gnu
hermes_build() { bun jsvm/hermes/build-hermes.ts --cache "$STELLA_HERMES_CACHE" --jobs "$JOBS" "$@"; }

if [ "$STEP" = hermes ]; then
  case "$PLATFORM" in
    linux-arm64)
      # The x64 Hermes (its hermesc) lives in the x64 cache; build.rs and build-hermes.ts look for it in this one.
      for dir in "$X64_HERMES"/$host-* "$X64_HERMES"/build-$host-*; do
        [ -e "$dir" ] && ln -sfn "$dir" "$STELLA_HERMES_CACHE/$(basename "$dir")"
      done
      key="$(basename "$(hermes_build --target $host --print-dir)")"
      export HERMES_HOST_COMPILERS="$X64_HERMES/build-$key/ImportHostCompilers.cmake"
      [ -f "$HERMES_HOST_COMPILERS" ] || { echo "no x64 Hermes build at $HERMES_HOST_COMPILERS" >&2; exit 1; }
      PATH="/opt/cross/hermes-arm64:$PATH" CMAKE_TOOLCHAIN_FILE=/opt/cross/hermes-arm64.cmake hermes_build --target "$TARGET"
      ;;
    win-*)
      PATH="/opt/cross/hermes-win:/opt/cmake/bin:$PATH" hermes_build --target "$TARGET"
      ;;
    *) hermes_build --target "$TARGET" ;;
  esac
  exit 0
fi

triple_env="$(echo "$TARGET" | tr 'a-z-' 'A-Z_')"
under="${TARGET//-/_}"
case "$PLATFORM" in
  linux-arm64)
    export "CC_$under=/opt/cross/bin/arm64-gcc" "CXX_$under=/opt/cross/bin/arm64-g++" "AR_$under=aarch64-linux-gnu-ar"
    export "CARGO_TARGET_${triple_env}_LINKER=/opt/cross/bin/arm64-gcc"
    export PKG_CONFIG_ALLOW_CROSS=1 "PKG_CONFIG_SYSROOT_DIR_$under=/opt/arm64"
    export "PKG_CONFIG_LIBDIR_$under=/opt/arm64/usr/lib/aarch64-linux-gnu/pkgconfig:/opt/arm64/usr/share/pkgconfig"
    ;;
  win-*)
    arch="${TARGET%%-*}"
    export PATH="/opt/cross/win-bin:$PATH"
    export "CC_$under=/opt/cross/bin/clang-cl" "CXX_$under=/opt/cross/bin/clang-cl" "AR_$under=llvm-lib"
    export "CFLAGS_$under=--target=$TARGET" "CXXFLAGS_$under=--target=$TARGET /EHsc -D_ALLOW_COMPILER_AND_STL_VERSION_MISMATCH"
    export "CARGO_TARGET_${triple_env}_LINKER=$(rustc --print sysroot)/lib/rustlib/$host/bin/rust-lld"
    # Joined to engine/.cargo/config.toml's static C runtime. /Brepro: no clock in the file, so a build can be repeated.
    export "CARGO_TARGET_${triple_env}_RUSTFLAGS=-Lnative=$STELLA_XWIN/crt/lib/$arch -Lnative=$STELLA_XWIN/sdk/lib/um/$arch -Lnative=$STELLA_XWIN/sdk/lib/ucrt/$arch -Clink-arg=/Brepro${EXTRA_RUSTFLAGS:+ $EXTRA_RUSTFLAGS}"
    ;;
esac
exec mbx build --locked --offline --profile "$PROFILE" --target "$TARGET" --features "$FEATURES" -j "$JOBS" ${CARGO_ARGS:-}