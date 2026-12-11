import {
  CLOUD_SKILL_RUNTIME_MAX_BYTES,
  CLOUD_SKILL_RUNTIME_MAX_FILES,
  type CloudHomeStore,
  type CloudSkillCatalogSnapshot,
} from "./cloud-home-store.js";
import { sha256Hex } from "./hash.js";
import { CLOUD_SKILL_RUNTIME_MAX_SKILLS } from "@stella/executor-cloud/general-agent-prompt";
import type { ExecutionSession } from "./sandbox-client.js";
import { strictSessionExec } from "./strict-session-process.js";
import { WORLD_ROOT } from "./workspace.js";

export const CLOUD_SKILL_SANDBOX_ROOT = "/tmp/stella-cloud-skills";

export const CLOUD_SKILL_HOME_ROOT = `${WORLD_ROOT}/.stella/skills`;

const SKILL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/u;

// Everything in the skills folder that isn't in the catalog is cleared out, so the folder must be
// the real one under the world: a task could have made .stella or skills a link to its own files.
const MIRROR_SKILLS_SCRIPT = `set -eu
umask 022
skills=$1
shift
world=\${skills%/.stella/skills}
for path in "$world/.stella" "$skills"; do
  if [ -L "$path" ] || { [ -e "$path" ] && [ ! -d "$path" ]; }; then
    echo "refusing to sync skills: $path is not a plain folder" >&2
    exit 1
  fi
done
if [ "$#" -eq 0 ] && [ ! -d "$skills" ]; then exit 0; fi
mkdir -p -- "$skills"
if [ "$(realpath -- "$skills")" != "$(realpath -- "$world")/.stella/skills" ]; then
  echo "refusing to sync skills: $skills resolves elsewhere" >&2
  exit 1
fi
find "$skills" -mindepth 1 -maxdepth 1 \\( -name '.stage-*' -o -name '.old-*' \\) -mmin +10 -exec rm -rf -- {} +
declare -A keep=()
stage=""
old=""
cleanup() {
  if [ -n "$stage" ]; then rm -rf -- "$stage"; fi
  if [ -n "$old" ]; then rm -rf -- "$old"; fi
}
trap cleanup EXIT
while [ "$#" -gt 1 ]; do
  slug=$1
  src=$2
  shift 2
  keep["$slug"]=1
  if [ -d "$skills/$slug" ] && [ ! -L "$skills/$slug" ] && diff -rq --no-dereference "$src" "$skills/$slug" >/dev/null 2>&1; then
    continue
  fi
  if [ -z "$stage" ]; then stage=$(mktemp -d "$skills/.stage-XXXXXX"); fi
  cp -R -- "$src" "$stage/$slug"
done
for entry in "$skills"/*; do
  if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi
  name=\${entry##*/}
  if [ -z "\${keep[$name]:-}" ] || { [ -n "$stage" ] && [ -e "$stage/$name" ]; }; then
    if [ -z "$old" ]; then old=$(mktemp -d "$skills/.old-XXXXXX"); fi
    mv -T -- "$entry" "$old/$name"
  fi
done
if [ -n "$stage" ]; then
  for entry in "$stage"/*; do
    if [ -e "$entry" ]; then mv -T -- "$entry" "$skills/\${entry##*/}"; fi
  done
fi`;

export const mirrorCloudSkillsIntoHome = async (args: {
  session: Pick<ExecutionSession, "exec">;
  catalog: MaterializedCloudSkillCatalog;
}): Promise<void> => {
  const pairs = args.catalog.entries
    .filter((entry) => SKILL_SLUG.test(entry.slug))
    .flatMap((entry) => [entry.slug, entry.root]);
  const result = await strictSessionExec(
    args.session,
    [
      "/bin/bash",
      "-c",
      MIRROR_SKILLS_SCRIPT,
      "mirror-skills",
      CLOUD_SKILL_HOME_ROOT,
      ...pairs,
    ],
  );
  if (!result.success) {
    throw new Error(
      result.stderr.trim().slice(-500) || `exit code ${result.exitCode}`,
    );
  }
};

const SAFE_SKILL_PATH =
  /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?!.*\\)(?!.*(?:^|\/)\.)[^\u0000-\u001f\u007f]+$/u;

type SandboxFileWriter = {
  exec?(command: string): Promise<{ success: boolean; stdout: string }>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  writeFile(
    path: string,
    content: string,
    options?: { encoding?: string },
  ): Promise<{ success?: boolean } | unknown>;
};

export type MaterializedCloudSkill = {
  skillId: string;
  slug: string;
  name: string;
  description: string;
  versionId: string;
  revision: number;
  root: string;
};

export type MaterializedCloudSkillCatalog = {
  loadedAt: number;
  root: typeof CLOUD_SKILL_SANDBOX_ROOT;
  entries: MaterializedCloudSkill[];
};

export const skillsCatalogDigest = (
  snapshot: Pick<CloudSkillCatalogSnapshot, "entries">,
): string =>
  snapshot.entries
    .map((entry) => `${entry.skillId}\0${entry.versionId}\0${entry.slug}`)
    .sort()
    .join("\n");

export const materializedCloudSkillCatalogFor = async (
  snapshot: CloudSkillCatalogSnapshot,
): Promise<MaterializedCloudSkillCatalog> => {
  const entries: MaterializedCloudSkill[] = [];
  for (const entry of snapshot.entries) {
    const skillSegment = `skill-${(await sha256Hex(entry.skillId)).slice(0, 32)}`;
    const versionSegment = `version-${(await sha256Hex(entry.versionId)).slice(0, 32)}`;
    entries.push({
      skillId: entry.skillId,
      slug: entry.slug,
      name: entry.name,
      description: entry.description,
      versionId: entry.versionId,
      revision: entry.revision,
      root: `${CLOUD_SKILL_SANDBOX_ROOT}/${skillSegment}/${versionSegment}`,
    });
  }
  return {
    loadedAt: snapshot.loadedAt,
    root: CLOUD_SKILL_SANDBOX_ROOT,
    entries,
  };
};

const safeRelativePath = (value: string): string => {
  const normalized = value.normalize("NFC");
  if (
    normalized.length < 1 ||
    normalized.length > 240 ||
    normalized.endsWith("/") ||
    !SAFE_SKILL_PATH.test(normalized) ||
    normalized.split("/").some((segment) => !segment || segment.length > 96)
  ) {
    throw new Error("Mirrored cloud skill contained an unsafe file path.");
  }
  return normalized;
};

const base64Bytes = (bytes: Uint8Array): string => {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
};

const SKILL_WRITE_CONCURRENCY = 8;

const presentSkillFiles = async (
  session: SandboxFileWriter,
  roots: readonly string[],
): Promise<Map<string, string>> => {
  const present = new Map<string, string>();
  if (!session.exec || roots.length === 0) return present;
  const targets = roots.join(" ");
  const listed = await session
    .exec(
      `existing=""; for d in ${targets}; do if [ -d "$d" ]; then existing="$existing $d"; fi; done; if [ -n "$existing" ]; then find $existing -xdev \\( -type d ! -user root -prune \\) -o \\( -type d -perm /022 -prune \\) -o \\( -type f -user root ! -perm /022 -links 1 -print0 \\) 2>/dev/null | xargs -0 -r sha256sum 2>/dev/null; fi; true`,
    )
    .catch(() => null);
  if (!listed?.success) return present;
  for (const line of listed.stdout.split("\n")) {
    const match = /^([0-9a-f]{64})  (\/.+)$/u.exec(line);
    if (match) present.set(match[2]!, match[1]!);
  }
  return present;
};

const directoryOf = (filePath: string): string =>
  filePath.slice(0, Math.max(0, filePath.lastIndexOf("/"))) ||
  CLOUD_SKILL_SANDBOX_ROOT;

export const materializeCloudSkillSnapshot = async (args: {
  home: Pick<CloudHomeStore, "readSkillFile">;
  snapshot: CloudSkillCatalogSnapshot;
  session: SandboxFileWriter;
  assertActive: () => void;
}): Promise<MaterializedCloudSkillCatalog> => {
  args.assertActive();
  if (args.snapshot.agentType !== "general") {
    throw new Error("Only a general-agent skill snapshot may be materialized.");
  }
  if (args.snapshot.entries.length > CLOUD_SKILL_RUNTIME_MAX_SKILLS) {
    throw new Error("Cloud skill snapshot exceeded its runtime skill bound.");
  }
  const fileCount = args.snapshot.entries.reduce(
    (total, entry) => total + entry.fileCount,
    0,
  );
  const totalSizeBytes = args.snapshot.entries.reduce(
    (total, entry) => total + entry.totalSizeBytes,
    0,
  );
  if (
    fileCount > CLOUD_SKILL_RUNTIME_MAX_FILES ||
    totalSizeBytes > CLOUD_SKILL_RUNTIME_MAX_BYTES
  ) {
    throw new Error("Cloud skill snapshot exceeded its runtime byte bound.");
  }

  args.assertActive();
  if (args.snapshot.entries.length === 0) {
    return {
      loadedAt: args.snapshot.loadedAt,
      root: CLOUD_SKILL_SANDBOX_ROOT,
      entries: [],
    };
  }
  await args.session.mkdir(CLOUD_SKILL_SANDBOX_ROOT, { recursive: true });
  args.assertActive();
  const planned = await Promise.all(
    args.snapshot.entries.map(async (entry) => {
      const [skillHash, versionHash] = await Promise.all([
        sha256Hex(entry.skillId),
        sha256Hex(entry.versionId),
      ]);
      const root = `${CLOUD_SKILL_SANDBOX_ROOT}/skill-${skillHash.slice(0, 32)}/version-${versionHash.slice(0, 32)}`;
      return { entry, root };
    }),
  );
  const present = await presentSkillFiles(
    args.session,
    planned.map((item) => item.root),
  );
  args.assertActive();
  const materialized: MaterializedCloudSkill[] = [];
  const writes: Array<() => Promise<void>> = [];
  const directories = new Map<string, Promise<unknown>>();
  const directory = (path: string) => {
    let made = directories.get(path);
    if (!made) {
      made = args.session.mkdir(path, { recursive: true });
      directories.set(path, made);
    }
    return made;
  };
  for (const { entry, root } of planned) {
    for (const file of entry.files) {
      const relative = safeRelativePath(file.path);
      const target = `${root}/${relative}`;
      if (present.get(target) === file.sha256) continue;
      writes.push(async () => {
        args.assertActive();
        await directory(directoryOf(target));
        args.assertActive();
        const bytes = await args.home.readSkillFile(
          args.snapshot,
          entry.skillId,
          relative,
        );
        args.assertActive();
        if (bytes.byteLength !== file.sizeBytes) {
          throw new Error("Cloud skill bytes changed after catalog pinning.");
        }
        const result = await args.session.writeFile(
          target,
          base64Bytes(bytes),
          { encoding: "base64" },
        );
        args.assertActive();
        if (
          result &&
          typeof result === "object" &&
          "success" in result &&
          result.success === false
        ) {
          throw new Error("Cloud skill file could not be materialized.");
        }
      });
    }
    materialized.push({
      skillId: entry.skillId,
      slug: entry.slug,
      name: entry.name,
      description: entry.description,
      versionId: entry.versionId,
      revision: entry.revision,
      root,
    });
  }
  for (let next = 0; next < writes.length; next += SKILL_WRITE_CONCURRENCY) {
    await Promise.all(
      writes.slice(next, next + SKILL_WRITE_CONCURRENCY).map((write) => write()),
    );
  }
  args.assertActive();
  return {
    loadedAt: args.snapshot.loadedAt,
    root: CLOUD_SKILL_SANDBOX_ROOT,
    entries: materialized,
  };
};
