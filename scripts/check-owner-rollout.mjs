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
  if (!/^[a-f0-9]{40}$/i.test(previous)) {
    throw new Error("Set STELLA_DEPLOYED_BUILDER_SHA to the full commit verified serving 100% of this environment.");
  }
  const show = file => execFileSync("git", ["show", `${previous}:${file}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const base = show(manifest);
  if (!has(candidate, "driveCatalog.1-epochs") && has(base, "driveCatalog.1-epochs")) {
    throw new Error("Keep the v17/v18 classes and their rollback reader once registered.");
  }
  const requireReader = (migration) => {
    const signature = candidate.split("\n").find(line => has(line, migration))?.trim();
    if (!signature || !base.includes(signature)) {
      throw new Error(`Deploy the Worker with the previous sandbox image first; the serving schema lacks ${migration}.`);
    }
  };
  for (const id of ["history.1-routes", "history.1-upload-drain", "history.1-ownership", "event-shelf.1-read"]) requireReader(id);
  if (!/^\s*(?:async\s+)?download\(/m.test(show("workers/cloud-builder/src/world-store.ts"))) {
    throw new Error("The serving Worker does not implement the sandbox's batched restore API.");
  }
};

try {
  requireBase();
} catch (error) {
  console.error("[owner-rollout] Refusing deployment:", error.message);
  process.exit(1);
}
