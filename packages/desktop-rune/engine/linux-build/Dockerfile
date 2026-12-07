# The oldest Linux Stella's launcher and engine are built on: whatever they link (glibc, GTK,
# WebKitGTK 4.1, GStreamer) is Ubuntu 22.04's, so they start on 22.04, Debian 12 (most
# Chromebooks' Linux) and everything newer. build.sh beside it builds in it.
FROM docker.io/library/ubuntu:22.04@sha256:b8b6ee6aa931ecd9d0d952abc34dc0e5f7c6a30c6bb71b079fe399fde0329c02
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential pkg-config git curl ca-certificates openssh-client \
      libgtk-3-dev libssl-dev libsecret-1-dev \
      libwebkit2gtk-4.1-dev libsoup-3.0-dev libjavascriptcoregtk-4.1-dev \
      libfontconfig-dev libxkbcommon-dev libwayland-dev libasound2-dev \
      libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev \
 && rm -rf /var/lib/apt/lists/*
# Engines with the Hermes VM (ENGINE_FEATURES=hermes): jsvm/hermes/build-hermes.ts builds it with CMake, Ninja and
# clang; 22.04's clang 14 can't compile the mimalloc it links (C++23), so clang 19 comes from apt.llvm.org.
RUN apt-get update \
 && apt-get install -y --no-install-recommends cmake ninja-build python3 gnupg \
 && curl -fsSL https://apt.llvm.org/llvm-snapshot.gpg.key -o /etc/apt/trusted.gpg.d/apt.llvm.org.asc \
 && echo "deb http://apt.llvm.org/jammy/ llvm-toolchain-jammy-19 main" > /etc/apt/sources.list.d/llvm.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends clang-19 lld-19 \
 && ln -s /usr/bin/clang-19 /usr/local/bin/clang \
 && ln -s /usr/bin/clang++-19 /usr/local/bin/clang++ \
 && rm -rf /var/lib/apt/lists/*
