import { WORLD_SAVES_DIR, isWorldCorePath } from "@stella/contracts/cloud-tool-home";

/**
 * What one container sees of the world: Stella's core (memory, personality) where it is stored, and the task's own
 * save, `.saves/<key>/`, as if it were the world's root. The empty key is the core alone (a spare that no task has
 * claimed yet). Every other path in the world (other tasks' saves, the workspace from before saves existed) is
 * outside the view: a container neither receives it nor can write it.
 */
export type WorldView = Readonly<{ key: string }>;

export const savePrefix = (key: string): string => `${WORLD_SAVES_DIR}/${key}`;

/** Where a path the container wrote is stored, or null when the view can't hold it. */
export const storedViewPath = (view: WorldView, local: string): string | null => {
  if (isWorldCorePath(local)) return local;
  if (!view.key) return null;
  return `${savePrefix(view.key)}/${local}`;
};

/** The container's path for a stored path, or null when it is outside the view. */
export const localViewPath = (view: WorldView, stored: string): string | null => {
  if (isWorldCorePath(stored)) return stored;
  if (!view.key) return null;
  const prefix = `${savePrefix(view.key)}/`;
  if (!stored.startsWith(prefix)) return null;
  const local = stored.slice(prefix.length);
  return isWorldCorePath(local) ? null : local;
};

/** Days a save is kept after it was last saved or read. */
export const DEFAULT_SAVE_EXPIRY_DAYS = 30;

export const saveExpiryMs = (setting: string | undefined): number => {
  const days = Number(setting);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_SAVE_EXPIRY_DAYS) * 86_400_000;
};

/**
 * Small files of the whole world (core and every save) live in its Durable Object database, which the platform caps at
 * 10 GB; uploads stop short of that with room to spare. Larger files go to R2 and don't count.
 */
export const WORLD_DATABASE_BUDGET_BYTES = 8 * 1024 * 1024 * 1024;

/** One task's save may be as large as the container disk it came from. */
export const WORLD_SAVE_QUOTA_BYTES = 20 * 1024 * 1024 * 1024;
