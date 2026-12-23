# Cross-builds of the engine on an x64 Linux machine: linux-arm64, win-x64 and win-arm64 (build-engines.sh beside this).
# BASE is engine/linux-build/Dockerfile's image, which builds linux-x64 as it is. SYSROOT is the same Dockerfile built
# for arm64 (only apt runs under emulation), so linux-arm64 compiles and links against exactly the libraries it does on
# an ARM machine. The Windows SDK and C runtime are not in the image: build-engines.sh fetches them with xwin.
ARG BASE
ARG SYSROOT
FROM --platform=linux/arm64 ${SYSROOT} AS sysroot
FROM ${BASE}
ENV DEBIAN_FRONTEND=noninteractive
# gcc-11 and binutils 2.38 for arm64, as the ARM machine's own; clang-cl, llvm-lib and lld-link 20 for Windows, the
# clang-cl version of GitHub's Windows runners.
RUN echo "deb http://apt.llvm.org/jammy/ llvm-toolchain-jammy-20 main" > /etc/apt/sources.list.d/llvm-20.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends gcc-aarch64-linux-gnu g++-aarch64-linux-gnu clang-20 clang-tools-20 lld-20 llvm-20 \
 && for tool in clang-cl lld-link llvm-lib llvm-rc llvm-mt llvm-ml llvm-ar; do ln -s /usr/lib/llvm-20/bin/$tool /usr/bin/$tool; done \
 && rm -rf /var/lib/apt/lists/*
# Hermes for Windows: 22.04's CMake 3.22 refuses the static C runtime setting for clang-cl's assembler.
RUN curl -fsSL -o /tmp/cmake.tar.gz https://github.com/Kitware/CMake/releases/download/v3.31.10/cmake-3.31.10-linux-x86_64.tar.gz \
 && echo "3cb3dd247b6a1de2d0f4b20c6fd4326c9024e894cebc9dc8699758887e566ca7  /tmp/cmake.tar.gz" | sha256sum -c - \
 && mkdir /opt/cmake && tar -xzf /tmp/cmake.tar.gz -C /opt/cmake --strip-components=1 && rm /tmp/cmake.tar.gz
COPY --from=sysroot /usr/include /opt/arm64/usr/include
COPY --from=sysroot /usr/lib /opt/arm64/usr/lib
COPY --from=sysroot /usr/share/pkgconfig /opt/arm64/usr/share/pkgconfig
# Absolute links (libm.so -> /lib/...) would leave the sysroot, and the linker then takes the static library beside them.
RUN ln -s usr/lib /opt/arm64/lib \
 && find /opt/arm64 -type l -lname '/*' | while read -r l; do ln -sfn "/opt/arm64$(readlink "$l")" "$l"; done
COPY cross/ /opt/cross/
RUN chmod -R a+rX /opt/cross && chmod a+x /opt/cross/bin/* /opt/cross/hermes-arm64/* /opt/cross/hermes-win/* /opt/cross/win-bin/*