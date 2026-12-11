#!/usr/bin/env node
// Puts the "Hey Stella" wake word's two models, which Stella downloads once someone turns the
// wake word on (packages/desktop-rune/main/services/wake-word-model.ts, WAKE_STAGE1 and
// WAKE_STAGE2), on dl.stella.sh:
//
//   R2 stella-files: models/wake/<name>/<sha256>/<name>.stwk   (immutable, named by content)
//
//   node scripts/publish-wake-word-model.mjs <stage1.stwk> <stage2.stwk> [--upload]
//
// Each file is checked against its spec's size and SHA-256 first (they come from Stella Drive
// `Bench/hey-stella-wake/`). Without --upload it only checks and prints the keys and whether
// dl.stella.sh already serves them. --upload puts them in R2 with the R2 S3 credentials if set
// (R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_ENDPOINT), else wrangler, then reads
// each back from dl.stella.sh and checks it again. Publishing again is harmless.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const BUCKET = "stella-files";
const PUBLIC_BASE = (process.env.STELLA_RELEASES_URL?.trim() || "https://dl.stella.sh").replace(/\/+$/, "");
const log = (message) => console.log(`[wake-word-model] ${message}`);
const fail = (message) => {
  console.error(`[wake-word-model] ${message}`);
  process.exit(1);
};

const source = readFileSync(path.join(root, "packages/desktop-rune/main/services/wake-word-model.ts"), "utf8");
const spec = (constant) => {
  const body = source.match(new RegExp(`export const ${constant}: WakeModelFile = \\{([^}]+)\\}`))?.[1] ?? fail(`no ${constant}`);
  const pin = (field, pattern) => body.match(new RegExp(`${field}: ${pattern}`))?.[1] ?? fail(`no ${field} in ${constant}`);
  return { name: pin("name", `"([^"]+)"`), bytes: Number(pin("bytes", "([0-9_]+)").replaceAll("_", "")), sha256: pin("sha256", `"([0-9a-f]{64})"`) };
};
const models = [spec("WAKE_STAGE1"), spec("WAKE_STAGE2")];

const sha256Of = (file) =>
  new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file).on("data", (chunk) => hash.update(chunk)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
  });

const files = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
if (files.length !== 2) fail("usage: node scripts/publish-wake-word-model.mjs <stage1.stwk> <stage2.stwk> [--upload]");
const upload = process.argv.includes("--upload");
const contentType = "application/octet-stream";
const cacheControl = "public, max-age=31536000, immutable";
const run = (command, args) => {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: root });
  if (result.status !== 0) fail(`${command} ${args.slice(0, 4).join(" ")} … exited ${result.status}`);
};

for (const [index, model] of models.entries()) {
  const file = files[index];
  const key = `models/wake/${model.name}/${model.sha256}/${model.name}.stwk`;
  const url = `${PUBLIC_BASE}/${key}`;
  const size = statSync(file).size;
  if (size !== model.bytes) fail(`${file} is ${size} bytes, ${model.name} says ${model.bytes}`);
  const actual = await sha256Of(file);
  if (actual !== model.sha256) fail(`${file} has sha256 ${actual}, ${model.name} says ${model.sha256}`);
  log(`${file}: ${size} bytes, sha256 matches ${model.name}; key ${key}`);
  if (!upload) {
    const head = await fetch(url, { method: "HEAD" }).catch(() => null);
    log(`${url} ${head?.ok && Number(head.headers.get("content-length")) === model.bytes ? "is already served" : "is not served yet (run with --upload)"}`);
    continue;
  }
  if (process.env.R2_ENDPOINT && process.env.R2_BUCKET) {
    run("aws", ["s3", "cp", file, `s3://${process.env.R2_BUCKET}/${key}`, "--endpoint-url", process.env.R2_ENDPOINT, "--content-type", contentType, "--cache-control", cacheControl, "--only-show-errors"]);
  } else {
    run("bunx", ["wrangler", "r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--remote", "--content-type", contentType, "--cache-control", cacheControl]);
  }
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
  log(`${url} serves ${model.name} (${received} bytes, sha256 verified)`);
}