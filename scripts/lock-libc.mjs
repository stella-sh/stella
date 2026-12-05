#!/usr/bin/env node
// Gives bun.lock's Linux native packages the libc their registry entry declares.
//
//   node scripts/lock-libc.mjs          (adds what is missing, from the npm registry)
//   node scripts/lock-libc.mjs --check  (offline: lists musl builds without one)
//
// bun installs a native package only for the libc it was built for, but it reads that from
// the lockfile, and entries written by bun before it recorded `libc` have none. bun keeps
// existing entries as they are, so such a lock installs every musl build next to its glibc
// twin on a glibc machine (and the reverse), ~70 MB of them. A fresh resolution records it,
// so this is needed once per such entry; the check keeps it that way.

import fs from "node:fs";
import path from "node:path";
import { isEntryPoint } from "./lib/entry-point.mjs";

const ENTRY = /^( {4}"[^"]+": \["((?:@[^@"/]+\/)?[^@"]+)@([^"]+)", "[^"]*", \{)([^\n]*?)(\}(?:, "[^"]*")?\],?)$/gm;
// A musl build for a platform Stella ships on (napi-rs's "-x64-musl", sharp's "linuxmusl-x64"):
// the twin that installs beside the glibc build when its entry has no libc. (Some registry
// entries have none at all, e.g. 32-bit ARM "-musleabihf" builds; those platforms aren't shipped.)
const MUSL_BUILD = /-(?:x64|arm64)-musl\b|linuxmusl-(?:x64|arm64)\b/;

const linuxEntries = (text) =>
  [...text.matchAll(ENTRY)]
    .map(([line, head, name, version, meta, tail]) => ({ line, head, name, version, meta, tail }))
    .filter((entry) => /"os": (?:"linux"|\[[^\]]*"linux")/.test(entry.meta));

export const missingLibc = (lockText) =>
  linuxEntries(lockText)
    .filter((entry) => !/"libc":/.test(entry.meta) && MUSL_BUILD.test(entry.name))
    .map((entry) => `${entry.name}@${entry.version}`);

const registryLibc = async (name, version) => {
  const url = `https://registry.npmjs.org/${name.replace("/", "%2F")}/${encodeURIComponent(version)}`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { libc } = await response.json();
      return Array.isArray(libc) ? libc : typeof libc === "string" ? [libc] : [];
    } catch (error) {
      if (attempt >= 3) throw new Error(`${name}@${version}: ${error instanceof Error ? error.message : error}`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 1_000));
    }
  }
};

const addLibc = async (file) => {
  let text = fs.readFileSync(file, "utf8");
  const pending = linuxEntries(text).filter((entry) => !/"libc":/.test(entry.meta));
  const found = new Map();
  for (let index = 0; index < pending.length; index += 16) {
    await Promise.all(
      pending.slice(index, index + 16).map(async (entry) => {
        const libc = await registryLibc(entry.name, entry.version);
        if (libc.length > 0) found.set(entry.line, { entry, libc });
      }),
    );
  }
  for (const { entry, libc } of found.values()) {
    const value = libc.length === 1 ? JSON.stringify(libc[0]) : JSON.stringify(libc).replaceAll(",", ", ");
    const meta = `${entry.meta.replace(/ $/, "")}, "libc": ${value} `;
    text = text.replace(entry.line, `${entry.head}${meta}${entry.tail}`);
  }
  fs.writeFileSync(file, text);
  return { checked: pending.length, added: found.size };
};

if (isEntryPoint(import.meta.url)) {
  const file = path.resolve(import.meta.dirname, "..", "bun.lock");
  if (process.argv.includes("--check")) {
    const missing = missingLibc(fs.readFileSync(file, "utf8"));
    if (missing.length > 0) {
      console.error(`bun.lock has Linux builds without a libc (run node scripts/lock-libc.mjs):\n${missing.join("\n")}`);
      process.exit(1);
    }
  } else {
    const { checked, added } = await addLibc(file);
    console.log(`[lock-libc] ${added} of ${checked} Linux entries without a libc now have their registry's`);
  }
}
