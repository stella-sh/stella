import { readFileSync } from "node:fs";
import path from "node:path";
import { missingLibc } from "../lock-libc.mjs";

export async function check(root) {
  return missingLibc(readFileSync(path.join(root, "bun.lock"), "utf8")).map(
    (spec) => `bun.lock: ${spec} has no "libc", so it installs on glibc Linux too; run node scripts/lock-libc.mjs`,
  );
}
