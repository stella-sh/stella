import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The writer generation advertised by a reader is NOT the floor it installs.
// Check the activated migrations of the exact currently serving source revision.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = "workers/cloud-builder/src/owner-store/schema-snapshot.generated.ts";
const has = (source, migration) => source.includes(`["${migration}",`);
const candidate = fs.readFileSync(path.join(root, manifest), "utf8");
const previous = process.env.STELLA_DEPLOYED_BUILDER_SHA ?? "";

const requireBase = () => {
  if (!has(candidate, "content.1-reader")) return;
  if (!/^[a-f0-9]{40}$/i.test(previous)) {
    throw new Error("Set STELLA_DEPLOYED_BUILDER_SHA to the full commit verified serving 100% of this environment.");
  }
  const base = execFileSync("git", ["show", `${previous}:${manifest}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const floors = ["history.2-transfer", "event-shelf.2-enable", "driveCatalog.2-transfer", "archive.3-enable", "dormant.2-enable"];
  for (const migration of floors) {
    if (!has(base, migration)) throw new Error(`Owner content requires floor 10 first; deployed base lacks ${migration}.`);
  }
  if (has(candidate, "content.2-enable") && !has(base, "content.4-fenced-reader")) {
    throw new Error("Deploy the complete generation-11 reader first; the base cannot safely read activated content.");
  }
};

try {
  requireBase();
} catch (error) {
  console.error("[owner-rollout] Refusing deployment:", error.message);
  process.exit(1);
}