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
