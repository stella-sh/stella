export const CLOUD_TOOL_HOME = "/workspace/.stella-tool-home";

export const toolStateEnvironment = (root: string): Record<string, string> => ({
  XDG_CONFIG_HOME: `${root}/.config`,
  XDG_CACHE_HOME: `${root}/.cache`,
  XDG_STATE_HOME: `${root}/.local/state`,
  XDG_DATA_HOME: `${root}/.local/share`,
  npm_config_cache: `${root}/.npm`,
  BUN_INSTALL_CACHE_DIR: `${root}/.bun/install/cache`,
  PLAYWRIGHT_BROWSERS_PATH: `${root}/.cache/ms-playwright`,
  PUPPETEER_CACHE_DIR: `${root}/.cache/puppeteer`,
});

export const WORLD_UNSYNCED_PATHS: readonly string[] = [
  ".cache",
  ".npm",
  ".bun",
  ".local/share/pnpm",
  ".stella/skills",
  ".saves",
];

export const isWorldUnsyncedPath = (relative: string): boolean =>
  WORLD_UNSYNCED_PATHS.some(
    (prefix) => relative === prefix || relative.startsWith(`${prefix}/`),
  );

export const worldSyncMarkerPath = (worldRoot: string): string =>
  `${worldRoot.slice(0, worldRoot.lastIndexOf("/"))}/.stella-world-manifest`;

/**
 * A cloud container starts with only Stella's own core from the user's world (memory and personality); everything
 * else a task writes is saved to that task alone, under `.saves/<task>/` in the world, and comes back only to that
 * task. Earlier tasks' saves stay readable at `CLOUD_SAVES_ROOT` until they expire.
 */
export const WORLD_SAVES_DIR = ".saves";

export const CLOUD_SAVES_ROOT = "/workspace/saves";

/** The save every task container of the orchestrator itself shares. */
export const ORCHESTRATOR_SAVE_KEY = "stella";

/**
 * Folders every container shares only as folders: the core inside them is shared, but the folder itself can't be
 * replaced or removed from one task's container.
 */
export const WORLD_CORE_DIRS: ReadonlySet<string> = new Set([".stella", ".stella/memories", "apps"]);

const CORE_FILES = new Set([...WORLD_CORE_DIRS, ".stella/PERSONALITY.md", ".stella/core-memory.md"]);

/** Memory and personality, and the user's hosted apps (`apps/<slug>/`), which stay published and editable from any task. */
export const isWorldCorePath = (relative: string): boolean =>
  CORE_FILES.has(relative) || relative.startsWith(".stella/memories/") || relative.startsWith("apps/");

const fnv32 = (value: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
};

const RESERVED_SAVE_KEY = /^(?:stella|task|before-.*)$/u;

/**
 * The save a thread's workspace goes to: its thread id when that is already a path-safe name, otherwise a readable
 * form of it with a short hash of the whole id, so two threads never share a save and none takes a reserved name.
 */
export const taskSaveKey = (threadId: string): string => {
  const slug = threadId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^[.-]+/u, "")
    .slice(0, 90);
  if (slug && slug === threadId && !RESERVED_SAVE_KEY.test(slug)) return slug;
  return `${slug || "task"}-${fnv32(threadId)}`;
};

export const isTaskSaveKey = (value: string): boolean =>
  value === "" || /^[a-z0-9_][a-z0-9._-]{0,99}$/u.test(value);

/**
 * What a task's turn answers when its container has no whole-Drive view at `/workspace/world/drive` (the mount failed,
 * or the VM booted before it had one). The turn never runs without the user's Drive, and the backend moves the task's
 * thread to a fresh sandbox (container-turn.ts) so the next try boots there.
 */
export const CLOUD_DRIVE_VIEW_MISSING_ERROR =
  "This task's cloud sandbox could not open your Drive, so the task did not run. Try again: it starts in a fresh sandbox.";
