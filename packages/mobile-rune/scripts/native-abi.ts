// A JS bundle's native ABI and contents, shared by js/build.ts (which records them in the bundle's
// bundle.json as it builds) and scripts/ota.ts (which checks that record before signing an OTA).
//
// The native ABI is a fingerprint of everything native a JS bundle runs on (the engine and the
// Rune fork pin, the platform shell, its build script, the bundled fonts). Any change to those gives
// a new ABI, and a phone only takes an OTA built for its own.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type Platform = "ios" | "android";
export const PLATFORMS: Platform[] = ["ios", "android"];

export const REPO = path.resolve(import.meta.dir, "../../..");

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** Repo-relative paths whose contents make up a platform's native side. */
export const nativeInputs = (platform: Platform) => [
  "packages/mobile-rune/engine/Cargo.toml",
  "packages/mobile-rune/engine/Cargo.lock",
  "packages/mobile-rune/engine/rust-toolchain.toml",
  "packages/mobile-rune/engine/src",
  "packages/mobile-rune/engine/include",
  // The desktop engine's modules the phone engine includes by path, and its device-link crate.
  "packages/desktop-rune/engine/src",
  "packages/desktop-rune/engine/htmlpage",
  "packages/desktop-rune/engine/jsvm",
  "packages/desktop-rune/engine/vendor/blitz-dom",
  "packages/desktop-rune/engine/vendor/blitz-paint",
  "packages/desktop-rune/engine/vendor/parley_engine-0.13",
  "packages/desktop-rune/engine/vendor/anyrender_vello_cpu",
  "packages/desktop-rune/p2p",
  // The fonts the binary registers and the JS names by path.
  "packages/desktop-rune/ui/theme/fonts",
  ...(platform === "ios"
    ? ["packages/mobile-rune/ios", "packages/mobile-rune/scripts/build-ios.sh"]
    : ["packages/mobile-rune/android", "packages/mobile-rune/scripts/build-android.sh", "packages/mobile-rune/scripts/android-env.sh"]),
];

/** The files of those inputs, tracked or not (ignored ones aside), sorted: the same list on any machine. */
const nativeFiles = (platform: Platform) => {
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...nativeInputs(platform)], { cwd: REPO, encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`git ls-files exited ${r.status ?? r.error?.message}: ${(r.stderr || "").slice(-400)}`);
  return r.stdout
    .split("\0")
    .filter((f) => f && fs.existsSync(path.join(REPO, f)) && fs.statSync(path.join(REPO, f)).isFile())
    .filter((f, i, all) => all.indexOf(f) === i)
    .sort();
};

/** This checkout's native ABI for a platform, as its binary has it (`ios-<20 hex>`). */
export const nativeAbi = (platform: Platform) => {
  const files = nativeFiles(platform);
  if (files.length < 50) throw new Error(`only ${files.length} native files found for ${platform}: is this the repo?`);
  const h = createHash("sha256");
  for (const f of files) h.update(`${f}\0${sha256(fs.readFileSync(path.join(REPO, f)))}\n`);
  return `${platform}-${h.digest("hex").slice(0, 20)}`;
};

/** app.js and the assets it names, relative to the built js dir (bundle.json and stray files stay out). */
export const bundleFiles = (jsDir: string) => {
  const files = ["app.js"];
  const assets = path.join(jsDir, "assets");
  if (fs.existsSync(assets)) {
    for (const name of fs.readdirSync(assets, { recursive: true }).map(String).sort()) {
      if (fs.statSync(path.join(assets, name)).isFile()) files.push(`assets/${name.replace(/\\/g, "/")}`);
    }
  }
  return files.map((p) => {
    const data = fs.readFileSync(path.join(jsDir, p));
    return { path: p, sha256: sha256(data), size: data.length };
  });
};

/** One digest over a bundle's files: an OTA manifest's `bundleId`, and what bundle.json records at build. */
export const bundleDigest = (files: { path: string; sha256: string }[]) => sha256(files.map((f) => `${f.path}\0${f.sha256}\n`).join(""));

/** What js/build.ts records about a bundle in its bundle.json. */
export type BundleInfo = {
  jsVersion: number;
  commit: string;
  /** `--backend` as given (dev, prod or a URL), or null when the build had none. */
  backend?: string | null;
  /** The native ABI per platform of the checkout it was built in. */
  abi?: Partial<Record<Platform, string>>;
  /** `bundleDigest` of its files as written. */
  bundleId?: string;
};
