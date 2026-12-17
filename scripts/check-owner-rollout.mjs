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

// Rollback readers advertise the highest *readable* generation, which can be
// greater than the installed writer floor. A larger number alone must not
// bypass a reader. Match immutable schema-snapshot signatures, not activation
// migrations (a parked reader deliberately has none of the latter).
const assertCandidateReaders = () => {
  const floor = fs.readFileSync(path.join(root, "workers/cloud-builder/src/owner-store/writer-floor.ts"), "utf8");
  const generation = Number(/^export const OWNER_WRITER_GENERATION = (\d+);$/m.exec(floor)?.[1]);
  const readers = [
    [6, "history.1-routes", "0f7c729ac4e20918"],
    [6, "history.1-upload-drain", "8f64125f3d129022"],
    [6, "history.1-ownership", "5b0fa95bbd2f2909"],
    [7, "event-shelf.1-read", "3f393e55ee30ea19"],
    [8, "history.1-paged-purge", "26e185092795073e"],
    [8, "driveCatalog.1-routes", "eb6a4c1fc5f99aa8"],
    [8, "driveCatalog.1-upload-drain", "38919de3f3b6cc31"],
    [8, "driveCatalog.1-epochs", "080524be7ce3718a"],
    [9, "archive.1-reader", "fec7e9bd26bdfaac"],
    [10, "dormant.1-read", "22f6a8ac77ec87af"],
    [11, "content.1-reader", "aee45b3002929844"],
    [11, "content.4-fenced-reader", "2156558624242cde"],
    [11, "content.5-live-recovery", "42f056bd7529a112"],
  ];
  for (const [level, migration, signature] of readers) {
    if (generation >= level && !candidate.includes(JSON.stringify([migration, signature]))) {
      throw new Error(`Writer ${generation} lacks generation ${level} reader ${migration} (${signature}).`);
    }
  }
  if (!Number.isSafeInteger(generation) || generation < 5 || generation > readers.at(-1)[0]) {
    throw new Error(`Unregistered owner writer generation ${generation}. Register its required readers first.`);
  }
};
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
  assertCandidateReaders();
  requireBase();
} catch (error) {
  console.error("[owner-rollout] Refusing deployment:", error.message);
  process.exit(1);
}
