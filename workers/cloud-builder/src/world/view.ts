import { WORLD_SAVES_DIR, isWorldCorePath } from "@stella/contracts/cloud-tool-home";

export type WorldView = Readonly<{ key: string }>;

export const savePrefix = (key: string): string => `${WORLD_SAVES_DIR}/${key}`;

export const storedViewPath = (view: WorldView, local: string): string | null => {
  if (isWorldCorePath(local)) return local;
  if (!view.key) return null;
  return `${savePrefix(view.key)}/${local}`;
};

export const localViewPath = (view: WorldView, stored: string): string | null => {
  if (isWorldCorePath(stored)) return stored;
  if (!view.key) return null;
  const prefix = `${savePrefix(view.key)}/`;
  if (!stored.startsWith(prefix)) return null;
  const local = stored.slice(prefix.length);
  return isWorldCorePath(local) ? null : local;
};

export const DEFAULT_SAVE_EXPIRY_DAYS = 30;

export const saveExpiryMs = (setting: string | undefined): number => {
  const days = Number(setting);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_SAVE_EXPIRY_DAYS) * 86_400_000;
};

/**
 * Bypass even the bounded durable buffer while an old database is being evacuated.
 * The remaining space is for the live index, deletion and migration transactions.
 */
export const WORLD_DATABASE_BUDGET_BYTES = 8 * 1024 * 1024 * 1024;

/** Pieces of a large file wait in the database until the last one is in, so they may go past the budget for a while. */
export const WORLD_DATABASE_STAGING_LIMIT_BYTES = 9 * 1024 * 1024 * 1024;

export const WORLD_SAVE_QUOTA_BYTES = 20 * 1024 * 1024 * 1024;
