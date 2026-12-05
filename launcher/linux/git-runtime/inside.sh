#!/bin/bash
set -euo pipefail
arch="$1"
out="$2"
case "$arch" in
  x64) host=x86_64-linux-gnu ssl_target=linux-x86_64 cross="" ;;
  arm64) host=aarch64-linux-gnu ssl_target=linux-aarch64 cross=aarch64-linux-gnu- ;;
  *) echo "bad arch: $arch" >&2; exit 64 ;;
esac
. "$SRC/versions"
jobs="$(nproc)"
work="$(mktemp -d)"
deps="$work/deps"
export CC="${cross}gcc" AR="${cross}ar" RANLIB="${cross}ranlib" STRIP="${cross}strip"
export CFLAGS="-O2 -fPIC -fstack-protector-strong -D_FORTIFY_SOURCE=2"

tar -xzf "$SRC/zlib-$ZLIB_VERSION.tar.gz" -C "$work"
(cd "$work/zlib-$ZLIB_VERSION" && ./configure --static --prefix="$deps" >/dev/null && make -s -j"$jobs" >/dev/null && make -s install >/dev/null)

# OPENSSLDIR /etc/ssl: curl falls back to OpenSSL's defaults there, /etc/ssl/cert.pem and the hashed
# /etc/ssl/certs, which Debian, Ubuntu, Arch, Fedora and openSUSE all have.
tar -xzf "$SRC/openssl-$OPENSSL_VERSION.tar.gz" -C "$work"
(cd "$work/openssl-$OPENSSL_VERSION" \
  && CC=gcc AR=ar RANLIB=ranlib ./Configure "$ssl_target" ${cross:+--cross-compile-prefix=$cross} \
       no-shared no-tests no-docs no-apps no-module no-dso no-engine no-legacy \
       --prefix="$deps" --libdir=lib --openssldir=/etc/ssl -fPIC >/dev/null \
  && make -s -j"$jobs" build_libs >/dev/null && make -s install_dev >/dev/null)

tar -xJf "$SRC/curl-$CURL_VERSION.tar.xz" -C "$work"
(cd "$work/curl-$CURL_VERSION" \
  && PKG_CONFIG_PATH="$deps/lib/pkgconfig" CPPFLAGS="-I$deps/include" LDFLAGS="-L$deps/lib" \
     ./configure --host="$host" --prefix="$deps" --disable-shared --enable-static \
       --with-openssl="$deps" --with-zlib="$deps" --without-ca-bundle --without-ca-path --with-ca-fallback \
       --without-libpsl --without-brotli --without-zstd --without-nghttp2 --without-nghttp3 --without-libidn2 \
       --without-libssh2 --disable-ldap --disable-ldaps --disable-rtsp --disable-dict \
       --disable-telnet --disable-tftp --disable-pop3 --disable-imap --disable-smtp --disable-gopher \
       --disable-mqtt --disable-manual --disable-docs >/dev/null \
  && make -s -j"$jobs" >/dev/null && make -s install >/dev/null)

tar -xJf "$SRC/git-$GIT_VERSION.tar.xz" -C "$work"
stage="$work/stage"
git_make=(
  prefix=/stella-git sysconfdir=/etc RUNTIME_PREFIX=YesPlease
  CC="$CC" AR="$AR" uname_S=Linux uname_M="${host%%-*}" HOST_CPU="${host%%-*}"
  CFLAGS="$CFLAGS" LDFLAGS="-L$deps/lib"
  ZLIB_PATH="$deps" CURLDIR="$deps" CURL_CONFIG="$deps/bin/curl-config"
  CURL_LDFLAGS="$("$deps/bin/curl-config" --static-libs)"
  NO_OPENSSL=YesPlease NO_EXPAT=YesPlease NO_GETTEXT=YesPlease NO_TCLTK=YesPlease NO_PERL=YesPlease
  NO_PYTHON=YesPlease NO_INSTALL_HARDLINKS=YesPlease SKIP_DASHED_BUILT_INS=YesPlease
  INSTALL_SYMLINKS=YesPlease
)
(cd "$work/git-$GIT_VERSION" && make -s -j"$jobs" "${git_make[@]}" all >/dev/null \
  && make -s "${git_make[@]}" DESTDIR="$stage" install >/dev/null)
root="$stage/stella-git"
rm -rf "$root/share/perl5" "$root/share/gitweb" "$root/share/gitk" "$root/share/git-gui" "$root/bin/scalar" \
  "$root/bin/git-cvsserver" "$root/libexec/git-core/git-cvsserver"
find "$root" -type f -perm -u+x -exec sh -c 'file -b "$1" | grep -q ELF && "$STRIP" "$1"' _ {} \;
mkdir -p "$root/share/licenses/stella-git"
cp "$work/git-$GIT_VERSION/COPYING" "$root/share/licenses/stella-git/Git-COPYING"
cp "$work/curl-$CURL_VERSION/COPYING" "$root/share/licenses/stella-git/curl-COPYING"
cp "$work/openssl-$OPENSSL_VERSION/LICENSE.txt" "$root/share/licenses/stella-git/OpenSSL-LICENSE.txt"
cp "$work/zlib-$ZLIB_VERSION/LICENSE" "$root/share/licenses/stella-git/zlib-LICENSE" 2>/dev/null \
  || sed -n '/Copyright/,$p' "$work/zlib-$ZLIB_VERSION/README" >"$root/share/licenses/stella-git/zlib-LICENSE"
cat >"$root/share/licenses/stella-git/SOURCE" <<EOF
Git $GIT_VERSION built from https://www.kernel.org/pub/software/scm/git/git-$GIT_VERSION.tar.xz
Source SHA-256: $GIT_SHA256
Linked statically: zlib $ZLIB_VERSION, OpenSSL $OPENSSL_VERSION, curl $CURL_VERSION (launcher/linux/git-runtime)
EOF
mkdir -p "$out"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime='2000-01-01 00:00Z' -C "$root" -cf - . \
  | gzip -n -9 >"$out/git-$GIT_VERSION-linux-$arch.tar.gz"
rm -rf "$work"