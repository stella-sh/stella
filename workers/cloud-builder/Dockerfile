FROM docker.io/oven/bun:1.4.4-debian@sha256:93d5032fe06d163427822dc1598f420363759bb18155c9cc90eb1be05a64a19e AS bun-runtime
FROM docker.io/library/node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6 AS node-runtime
FROM docker.io/cloudflare/sandbox:1.0.0@sha256:5bc187515bad0d9d486a4f1476f7d8ad39fe97c57965f044e4b0a0dcc93eac06 AS sandbox-tools
FROM docker.io/library/golang:1.27-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS saves-fs
WORKDIR /src
COPY saves-fs/go.mod saves-fs/go.sum ./
RUN go mod download
COPY saves-fs/*.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /stella-saves-fs .

FROM docker.io/library/ubuntu:22.04@sha256:b8b6ee6aa931ecd9d0d952abc34dc0e5f7c6a30c6bb71b079fe399fde0329c02

COPY --from=bun-runtime /usr/local/bin/bun /usr/local/bin/bun
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
# `Files` in @cloudflare/sandbox runs this helper for every file operation.
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
COPY --from=saves-fs /stella-saves-fs /usr/local/bin/stella-saves-fs
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

USER root
WORKDIR /opt/stella

# The userland the 0.12 base image shipped, which agents rely on:
#   ca-certificates curl wget procps git unzip zip jq file inotify-tools and
#   the shared libraries its toolchain linked against.
# Document and media capability stack on top of it:
#   poppler-utils      pdftotext / pdfinfo / pdftoppm / pdfimages / pdfseparate
#                      / pdfunite — every PDF text and page operation (+12.8 MB)
#   mediainfo          codec, duration and dimension probing for audio and video
#                      at 1/40th the size of ffmpeg (+7.2 MB)
#   libicu70           the OfficeCLI binary is a self-contained .NET build and
#                      refuses to start without ICU
#   fonts-dejavu-core  pdftoppm renders blank glyphs for PDFs that do not embed
#                      their fonts
#   squashfs-tools     deterministic Stella-addressed native state archives
#   tini               PID 1: reaps the daemons that `setsid --fork` orphans
#   fuse3              stella-saves-fs (saves-fs/) mounts earlier tasks' saves read-only at /workspace/saves
# Deliberately excluded: LibreOffice (+501 MB) so there is no Office-to-PDF
# conversion, ffmpeg (+294 MB) so there is no transcoding or frame extraction,
# ghostscript (+53 MB) and tesseract OCR (+25 MB) so scanned PDFs stay opaque.
RUN DEBIAN_FRONTEND=noninteractive apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl wget procps git unzip zip jq file inotify-tools openssh-client rsync \
    libssl3 zlib1g libbz2-1.0 libreadline8 libsqlite3-0 libncursesw6 \
    libtinfo6 libxml2 libffi8 liblzma5 \
    poppler-utils \
    mediainfo \
    libicu70 \
    fonts-dejavu-core \
    util-linux \
    squashfs-tools \
    tini \
    fuse3 \
  && update-ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY .image/package.json ./
COPY .image/bun.lock ./bun.lock
COPY .image/image-build.json ./image-build.json
RUN node --input-type=commonjs -e \
      'const fs = require("node:fs"); const crypto = require("node:crypto"); const childProcess = require("node:child_process"); const metadata = JSON.parse(fs.readFileSync("image-build.json", "utf8")); const digest = `sha256:${crypto.createHash("sha256").update(fs.readFileSync("bun.lock")).digest("hex")}`; const bunVersion = childProcess.execFileSync("bun", ["--version"], { encoding: "utf8" }).trim(); if (metadata.dependencyLockSha256 !== digest) throw new Error("Sandbox image lock digest mismatch"); if (metadata.sandboxSdkVersion !== "1.0.0") throw new Error("Sandbox SDK and sandbox-tools image versions differ"); if (bunVersion !== "1.4.4") throw new Error("Sandbox image Bun version differs from the pinned lock runtime");' \
  && bun install --production --frozen-lockfile --linker isolated \
  && rm -rf node_modules/.bun/@anthropic-ai+claude-code-linux-x64-musl@* \
  && rm -rf /root/.bun/install/cache

COPY .image/packages ./packages
# On PATH by name, as agents call it: the cloud's tool shells don't get the desktop's command shims.
RUN node packages/stella-office/scripts/download-native.js \
  && chmod 0755 packages/stella-office/bin/stella-office.js \
  && ln -s /opt/stella/packages/stella-office/bin/stella-office.js /usr/local/bin/stella-office

COPY --chmod=0755 .image/bin ./bin

# Native CLI resume authority is root-only. Model-authored shell commands run
# as stella-tools and cannot traverse its fixed directory. The tool identity
# still owns the intended workspace root. It may traverse `/workspace`, but
# cannot rename that root entry and replace the boundary anchor with a symlink.
RUN groupadd --system --gid 42424 stella-tools \
  && useradd --system --uid 42424 --gid stella-tools --no-create-home \
    --home-dir /nonexistent --shell /usr/sbin/nologin stella-tools \
  && test ! -L /home \
  && if [ -e /home/stella-native-state ] || [ -L /home/stella-native-state ]; then \
       test -d /home/stella-native-state && test ! -L /home/stella-native-state; \
     else mkdir /home/stella-native-state; fi \
  && chown root:root /home/stella-native-state \
  && chmod 0700 /home/stella-native-state \
  && if [ -e /home/stella-host-state ] || [ -L /home/stella-host-state ]; then \
       test -d /home/stella-host-state && test ! -L /home/stella-host-state; \
     else mkdir /home/stella-host-state; fi \
  && chown root:root /home/stella-host-state \
  && chmod 0700 /home/stella-host-state \
  && if [ -e /workspace ] || [ -L /workspace ]; then \
       test -d /workspace && test ! -L /workspace; \
     else mkdir /workspace; fi \
  && chown root:stella-tools /workspace \
  && chmod 0750 /workspace \
  && test "$(readlink -f /home/stella-native-state)" = /home/stella-native-state \
  && test "$(stat -c '%u:%g:%a' /home/stella-native-state)" = 0:0:700 \
  && test "$(readlink -f /home/stella-host-state)" = /home/stella-host-state \
  && test "$(stat -c '%u:%g:%a' /home/stella-host-state)" = 0:0:700 \
  && test "$(readlink -f /workspace)" = /workspace \
  && test "$(stat -c '%u:%g:%a' /workspace)" = 0:42424:750 \
  && test "$(readlink -f /usr/bin/setpriv)" = /usr/bin/setpriv \
  && test "$(stat -c '%u:%g:%a:%h' /usr/bin/setpriv)" = 0:0:755:1 \
  && test ! -e /opt/stella/node_modules/@stella \
  && test "$(stat -c '%u:%g:%a' /opt/stella/bin/stella-code-install)" = 0:0:755 \
  && test "$(stat -c '%u:%g:%a' /opt/stella/bin/stella-executor)" = 0:0:755 \
  && ln -s /opt/stella/node_modules/.bin/claude /usr/local/bin/claude

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]
