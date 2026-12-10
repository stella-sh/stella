// Windows downloads' carries (contracts/install-carry.ts), kept by stella.sh under the token their file is named for,
// in the Worker's DOWNLOAD_CARRY KV namespace. Without that binding (next dev, a preview without it) nothing is kept,
// and Windows downloads go back to riding on the launcher's address alone.
import { getCloudflareContext } from "@opennextjs/cloudflare";

type KvNamespace = {
  getWithMetadata(key: string): Promise<{ value: string | null; metadata: unknown }>;
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number; metadata?: unknown }): Promise<void>;
};

/** Kept for 30 days, and written again when a download finds it older than 14 (the app looks back 14 days). */
const KEEP_SECONDS = 30 * 24 * 60 * 60;
const REFRESH_MS = 14 * 24 * 60 * 60_000;

const KEY = (token: string) => `carry:${token}`;

const store = async (): Promise<KvNamespace | null> => {
  try {
    const { env } = await getCloudflareContext({ async: true });
    const kv = (env as Record<string, unknown>).DOWNLOAD_CARRY as KvNamespace | undefined;
    return kv && typeof kv.get === "function" ? kv : null;
  } catch {
    return null;
  }
};

/** Keeps a carry under its token; false when it can't be kept (then the download mustn't be named for it). */
export const keepDownloadCarry = async (token: string, carry: string): Promise<boolean> => {
  const kv = await store();
  if (!kv) return false;
  try {
    const { value, metadata } = await kv.getWithMetadata(KEY(token));
    const at = (metadata as { at?: unknown } | null)?.at;
    if (value === carry && typeof at === "number" && Date.now() - at < REFRESH_MS) return true;
    await kv.put(KEY(token), carry, { expirationTtl: KEEP_SECONDS, metadata: { at: Date.now() } });
    return true;
  } catch {
    // A popular carry's key can refuse a second write in the same second; one already kept still answers.
    return (await kv.get(KEY(token)).catch(() => null)) === carry;
  }
};

export const readDownloadCarry = async (token: string): Promise<string | null> => {
  const kv = await store();
  if (!kv) return null;
  return kv.get(KEY(token)).catch(() => null);
};