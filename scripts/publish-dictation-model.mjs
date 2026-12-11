#!/usr/bin/env node
// Puts the Phonon-2.5 dictation model that Linux and Windows download in the background
// (packages/desktop-rune/main/services/local-dictation-model.ts, PHONON_MODEL) on dl.stella.sh:
//
//   R2 stella-files: models/dictation/<name>/<sha256>/<name>.sphn   (immutable, named by content)
//
//   node scripts/publish-dictation-model.mjs <phonon-2.5.sphn> [--upload]
//
// The file is checked against PHONON_MODEL's size and SHA-256 first (it comes from Stella Drive
// `Bench/phonon-dictation/phonon-2.5.sphn`, or `stella-phonon-cli pack`, see
// packages/desktop-rune/engine/phonon/README.md). Without --upload it only checks and prints the
// key and whether dl.stella.sh already serves it. --upload puts it in R2 with the R2 S3 credentials
// if set (R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_ENDPOINT), else wrangler, then
// reads it back from dl.stella.sh and checks it again. Publishing it again is harmless.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const BUCKET = "stella-files";
const PUBLIC_BASE = (process.env.STELLA_RELEASES_URL?.trim() || "https://dl.stella.sh").replace(/\/+$/, "");
const log = (message) => console.log(`[dictation-model] ${message}`);
const fail = (message) => {
  console.error(`[dictation-model] ${message}`);
  process.exit(1);
};

const source = readFileSync(path.join(root, "packages/desktop-rune/main/services/local-dictation-model.ts"), "utf8");
const pin = (field, pattern) => source.match(new RegExp(`${field}: ${pattern}`))?.[1] ?? fail(`no ${field} in PHONON_MODEL`);
const model = {
  name: pin("name", `"([^"]+)"`),
  bytes: Number(pin("bytes", "([0-9_]+)").replaceAll("_", "")),
  sha256: pin("sha256", `"([0-9a-f]{64})"`),
};
const key = `models/dictation/${model.name}/${model.sha256}/${model.name}.sphn`;
const url = `${PUBLIC_BASE}/${key}`;

const sha256Of = (file) =>
  new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file).on("data", (chunk) => hash.update(chunk)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
  });

const served = async () => {
  const response = await fetch(url, { method: "HEAD" }).catch(() => null);
  return response?.ok === true && Number(response.headers.get("content-length")) === model.bytes;
};

const file = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
if (!file) fail("usage: node scripts/publish-dictation-model.mjs <phonon-2.5.sphn> [--upload]");
const size = statSync(file).size;
if (size !== model.bytes) fail(`${file} is ${size} bytes, PHONON_MODEL says ${model.bytes}`);
const actual = await sha256Of(file);
if (actual !== model.sha256) fail(`${file} has sha256 ${actual}, PHONON_MODEL says ${model.sha256}`);
log(`${file}: ${size} bytes, sha256 ${actual} (matches PHONON_MODEL)`);
log(`key ${key}`);

if (!process.argv.includes("--upload")) {
  log(`${url} ${(await served()) ? "is already served" : "is not served yet (run with --upload)"}`);
  process.exit(0);
}

const contentType = "application/octet-stream";
const cacheControl = "public, max-age=31536000, immutable";
const run = (command, args) => {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: root });
  if (result.status !== 0) fail(`${command} ${args.slice(0, 4).join(" ")} … exited ${result.status}`);
};
if (process.env.R2_ENDPOINT && process.env.R2_BUCKET) {
  run("aws", ["s3", "cp", file, `s3://${process.env.R2_BUCKET}/${key}`, "--endpoint-url", process.env.R2_ENDPOINT, "--content-type", contentType, "--cache-control", cacheControl, "--only-show-errors"]);
} else {
  run("bunx", ["wrangler", "r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--remote", "--content-type", contentType, "--cache-control", cacheControl]);
}
log(`uploaded ${key}`);

const response = await fetch(url);
if (!response.ok) fail(`${url}: HTTP ${response.status}`);
const hash = createHash("sha256");
let received = 0;
for await (const chunk of response.body) {
  hash.update(chunk);
  received += chunk.byteLength;
}
const servedSha = hash.digest("hex");
if (received !== model.bytes || servedSha !== model.sha256) fail(`${url} serves ${received} bytes, sha256 ${servedSha}`);
log(`${url} serves the model (${received} bytes, sha256 verified)`);
