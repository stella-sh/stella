// A view's `useStorage` on the phone, in place of the web's IndexedDB (web/views/storage.ts): one
// JSON file per view in the app's documents (`stella-views/`), written once its changes pause (or
// at least every WRITE_MAX_WAIT_MS while they don't, and at once when the app goes out of sight), as
// the desktop writes its storage.json. Not the app's key-value store: the UI reads all of that at
// launch, and a view may keep up to 256 KB.
import type { ViewStorage } from "@stella/views/session";
import { normalizeViewStorageRecord, type ViewStorageDisk } from "@stella/views/storage-sync";

const LOCAL = "local:";
const SYNCED = "synced:v2:";
const WRITE_DELAY_MS = 250;
const WRITE_MAX_WAIT_MS = 1_000;

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const fileOf = (key: string) => `${__native.env.documents}/stella-views/${encodeURIComponent(key)}.json`;

function readKey(key: string): unknown {
  try {
    const text = __native.readText(fileOf(key));
    return text === null ? null : (JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/**
 * Off the JS thread where the app can (`writeFileAsync`: the bytes are taken now, written in order
 * on the app's file queue, and `readText` sees them at once), else written here and now.
 */
function writeKey(key: string, value: unknown) {
  const path = fileOf(key);
  const text = JSON.stringify(value);
  if (__native.writeFileAsync) __native.writeFileAsync(path, text);
  else if (!__native.writeFile(path, text)) console.warn("[views] couldn't save a view's storage");
}

const read = (viewKey: string): Record<string, unknown> => {
  const value = readKey(LOCAL + viewKey);
  return isMap(value) ? value : {};
};

/** Pending local saves, written at once when the app goes out of sight. */
const waiting = new Set<() => void>();
if (typeof document !== "undefined")
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") for (const write of [...waiting]) write();
  });

/** The saved storage of the view `viewKey` (its file path's key, as on the desktop and the web). */
export function browserStorage(viewKey: string): ViewStorage {
  let values: Record<string, unknown> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let since = 0;
  const load = () => (values ??= read(viewKey));
  const write = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    waiting.delete(write);
    if (values) writeKey(LOCAL + viewKey, values);
  };
  const flush = () => {
    const now = Date.now();
    if (timer) clearTimeout(timer);
    else since = now;
    waiting.add(write);
    timer = setTimeout(write, Math.max(0, Math.min(now + WRITE_DELAY_MS, since + WRITE_MAX_WAIT_MS) - now));
  };
  return {
    load: async () => ({ ...load() }),
    set: async (key, value) => {
      load()[key] = value;
      flush();
    },
    remove: async (key) => {
      delete load()[key];
      flush();
    },
    clear: async () => {
      values = {};
      flush();
    },
    // One app, one process: nothing else here writes a view's storage.
    subscribe: () => () => undefined,
  };
}

/** What the view kept here before it synced (by its file's key), for its first sync. */
export const legacyBrowserStorage = async (viewKey: string): Promise<Record<string, unknown> | null> => {
  const values = read(viewKey);
  return Object.keys(values).length > 0 ? values : null;
};

/** Synced views' storage on this phone, per account (`synced:v2:<account>:<viewId>`). */
const syncedKey = (viewId: string, account: string | null) => `${SYNCED}${account ?? ""}:${viewId}`;
export const browserSyncedDisk = (): ViewStorageDisk => ({
  read: async (viewId, account) => normalizeViewStorageRecord(readKey(syncedKey(viewId, account))),
  write: async (viewId, record, account) => writeKey(syncedKey(viewId, account), record),
});