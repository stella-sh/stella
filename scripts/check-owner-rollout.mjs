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
  // Emergency forward rollback for the parked reader only. No binding or schema downgrade.
  if (!has(base, "driveCatalog.1-epochs") || !has(base, "archive.1-reader") || has(base, "history.2-transfer")) {
    throw new Error("Use this rollback only from the parked v17/v18 floor-five reader, before activation.");
  }
  // Reader-only rollback is a forward deploy. It must accept every floor
  // activated by this family, but cannot know a later content format.
  if (!has(candidate, "content.1-reader") && has(base, "content.1-reader")) {
    throw new Error("Use the complete content rollback reader, never a pre-content image.");
  }
  const requireReader = (migration) => {
    const signature = candidate.split("\n").find(line => has(line, migration))?.trim();
    if (!signature || !base.includes(signature)) {
      throw new Error(`Deploy the preceding reader first; the deployed schema lacks a compatible ${migration}.`);
    }
  };
  for (const id of ["history.1-routes", "history.1-upload-drain", "history.1-ownership", "event-shelf.1-read"]) requireReader(id);
  if (!/^\s*(?:async\s+)?download\(/m.test(show("workers/cloud-builder/src/world-store.ts"))) {
    throw new Error("The serving Worker does not implement the sandbox's batched restore API.");
  }
  if (has(candidate, "history.2-transfer")) {
    for (const id of ["driveCatalog.1-epochs", "archive.1-reader", "dormant.1-read", "history.1-paged-purge"]) requireReader(id);
    const parser = "workers/cloud-builder/src/claude-session-key.ts";
    if (!show("workers/cloud-builder/src/owner-store/history-owner.ts").includes("sessionOwnership(") ||
        !show("workers/cloud-builder/src/admin/history-storage.ts").includes("sessionKeys") ||
        show(parser) !== fs.readFileSync(path.join(root, parser), "utf8")) {
      throw new Error("Deploy the matching desktop session-key reader and run its ownership audit before transfer.");
    }
    const bridge = show("workers/cloud-builder/src/build-session/agent-log-bridge.ts");
    if (!bridge.includes("AGENT_LOG_OWNERSHIP_CONFLICT_REASON")) {
      throw new Error("Deploy the v17/v18 reader that retains disputed sandbox mirrors first.");
    }
  }
  if (has(candidate, "driveCatalog.2-transfer")) {
    for (const id of ["history.2-transfer", "event-shelf.2-enable"]) requireReader(id);
  }
  if (!has(candidate, "content.1-reader")) return;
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
