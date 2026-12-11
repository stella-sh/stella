# Vendored post-quantum code

Shared by the Linux, Windows and macOS launchers through `stella_pq.c` (the format `packages/contracts/pq-hybrid.ts` defines).

| Directory | Upstream | Version | Commit | Licence |
| --- | --- | --- | --- | --- |
| `mldsa-native/` | https://github.com/pq-code-package/mldsa-native | v2.1.0 | `c9999d77599a9f0f0281ad745ad59a83f177b22c` | Apache-2.0 OR ISC OR MIT (`mldsa-native/LICENSE`) |
| `monocypher/` | https://github.com/LoupVaillant/Monocypher | 4.0.3 | `ab2b16dd619ad5f6979a4fbe69cfa324a6fcc35f` | BSD-2-Clause OR CC0-1.0 (`monocypher/LICENCE.md`) |

mldsa-native is the portable C backend only: the `native/` assembly backends are removed, and `mldsa-native/mldsa_native_config.h` is Stella's own configuration (`stella_mldsa` namespace, ML-DSA-44 and ML-DSA-65 in one translation unit, static API, no randomized signing). `src/mldsa_native_config.h` includes it. Monocypher's `monocypher.c`, `monocypher.h`, `monocypher-ed25519.c` and `monocypher-ed25519.h` are unmodified.

To update, replace the files from the upstream tag, remove `mldsa-native/src/native`, keep both config files, and run the cross-language check against `pq-hybrid.ts` before landing.