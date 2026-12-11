import { steadyNow } from "@stella/contracts/server-clock";
import {
  DisplayFileSourceContext,
  type DisplayFileSource,
} from "./display-file-source";
import { useContext, useEffect, useRef, useState } from "react";
import { useOptionalUiState } from "@/context/ui-state";
import { readDeviceFileCopy } from "@/features/cloud/device-file-copy";
import {
  deviceFileMissingText,
  type DeviceFileMissingReason,
} from "@stella/contracts/device-files";
import { translateNow } from "@/shared/i18n";

export type DisplayFileBlob = {
  url: string;
  mimeType: string;
  blob: Blob;
};

type DisplayFileRead =
  | {
      bytes: Uint8Array;
      mimeType: string;
      truncated?: boolean;
      missing?: false;
    }
  | {
      missing: true;
      mimeType: string;
      path: string;
      reason?: DeviceFileMissingReason;
    };

type FileStamp = { sizeBytes: number; modifiedAt: number | null };

type CacheEntry = {
  promise: Promise<DisplayFileRead>;
  resolved: DisplayFileRead | null;
  blob: Blob | null;
  url: string | null;
  refCount: number;
  idleSince: number;
  evictTimer: ReturnType<typeof setTimeout> | null;
  stamp: Promise<FileStamp | null> | null;
  checkedAt: number;
  stale: Set<() => void>;
};
const isDisplayFileApiAvailable = () =>
  typeof window !== "undefined" &&
  typeof window.desktop?.display?.readFile === "function";
const readDisplayFileRaw = async (
  filePath: string,
  unavailableMessage: string | undefined,
  conversationId: string | null,
  maxBytes: number | undefined,
): Promise<DisplayFileRead> => {
  if (!isDisplayFileApiAvailable()) {
    const copy = await readDeviceFileCopy(filePath, maxBytes);
    if (copy) return copy;
    throw new Error(
      unavailableMessage ?? "File preview requires the Electron host runtime.",
    );
  }
  try {
    return await window.desktop!.display.readFile(filePath, {
      conversationId,
      maxBytes,
    });
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    throw new Error(
      message.replace(
        /^Error invoking remote method '[^']*': (?:\w*Error: )?/u,
        "",
      ),
    );
  }
};
const cache = new Map<string, CacheEntry>();
let lastConversationId: string | null = null;

export const readDisplayFileOnce = (
  filePath: string,
  conversationId: string | null,
): Promise<DisplayFileRead> =>
  readDisplayFileRaw(filePath, undefined, conversationId, undefined);
const IDLE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const IDLE_CACHE_MAX_ENTRIES = 32;
const IDLE_LARGE_ENTRY_BYTES = 1 * 1024 * 1024;
const IDLE_LARGE_EVICT_MS = 2_500;
const RECHECK_MS = 1500;
const displayFileCacheKey = (
  filePath: string,
  conversationId: string | null,
  version?: string | number,
  maxBytes?: number,
) =>
  `${conversationId ?? ""}\0${filePath}\0${version ?? ""}\0${maxBytes ?? ""}`;
const touchLru = (cacheKey: string, entry: CacheEntry) => {
  if (cache.get(cacheKey) !== entry) return;
  cache.delete(cacheKey);
  cache.set(cacheKey, entry);
};
const clearEvictTimer = (entry: CacheEntry) => {
  if (entry.evictTimer !== null) {
    clearTimeout(entry.evictTimer);
    entry.evictTimer = null;
  }
};
const blobFromBytes = (entry: CacheEntry): Blob | null => {
  if (entry.blob) return entry.blob;
  const resolved = entry.resolved;
  if (!resolved || resolved.missing) return null;
  // `Blob` snapshots its parts, so an ArrayBuffer-backed view goes in as-is
  // (no extra full-buffer copy); only a shared buffer, which is not a valid
  // BlobPart, is copied first.
  const bytes = resolved.bytes;
  const part =
    bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : new Uint8Array(bytes);
  const blob = new Blob([part], {
    type: resolved.mimeType || "application/octet-stream",
  });
  entry.blob = blob;
  return blob;
};
const objectUrlFor = (entry: CacheEntry): string | null => {
  if (entry.url) return entry.url;
  const blob = blobFromBytes(entry);
  if (!blob) return null;
  entry.url = URL.createObjectURL(blob);
  return entry.url;
};
const finalizeEvict = (cacheKey: string, entry: CacheEntry) => {
  clearEvictTimer(entry);
  if (entry.url) {
    URL.revokeObjectURL(entry.url);
    entry.url = null;
  }
  entry.blob = null;
  entry.resolved = null;
  if (cache.get(cacheKey) === entry) cache.delete(cacheKey);
};

const entryBytes = (entry: CacheEntry): number => {
  if (!entry.resolved || entry.resolved.missing) return 0;
  const raw = entry.resolved.bytes.byteLength;
  return entry.blob ? raw * 2 : raw;
};

const trimIdle = () => {
  let bytes = 0;
  let count = 0;
  for (const entry of cache.values()) {
    if (entry.refCount === 0 && entry.resolved) {
      bytes += entryBytes(entry);
      count += 1;
    }
  }
  if (bytes <= IDLE_CACHE_MAX_BYTES && count <= IDLE_CACHE_MAX_ENTRIES) return;
  for (const [key, entry] of cache) {
    if (bytes <= IDLE_CACHE_MAX_BYTES && count <= IDLE_CACHE_MAX_ENTRIES) break;
    if (entry.refCount !== 0 || !entry.resolved) continue;
    bytes -= entryBytes(entry);
    count -= 1;
    finalizeEvict(key, entry);
  }
};

const scheduleLargeIdleEvict = (cacheKey: string, entry: CacheEntry) => {
  clearEvictTimer(entry);
  if (entry.refCount !== 0 || entryBytes(entry) < IDLE_LARGE_ENTRY_BYTES) return;
  entry.evictTimer = setTimeout(() => {
    entry.evictTimer = null;
    if (entry.refCount === 0 && cache.get(cacheKey) === entry) {
      finalizeEvict(cacheKey, entry);
    }
  }, IDLE_LARGE_EVICT_MS);
};

const statFile = (
  filePath: string,
  conversationId: string | null,
): Promise<FileStamp | null> => {
  const stat = window.desktop?.display?.statPath;
  if (!stat) return Promise.resolve(null);
  return stat(filePath, { conversationId }).then(
    (result) =>
      result && result.kind === "file"
        ? {
            sizeBytes: result.sizeBytes,
            modifiedAt:
              typeof result.modifiedAt === "number" ? result.modifiedAt : null,
          }
        : null,
    () => null,
  );
};

// A file that isn't there yet (a Drive file another computer is still
// uploading, or one a task is about to write) is looked for again while it is
// on screen, a little less often each time, so its view fills in by itself.
const MISSING_RETRY_FIRST_MS = 1_000;
const MISSING_RETRY_MAX_MS = 30_000;
const missingRetryDelay = (attempt: number) =>
  Math.min(MISSING_RETRY_MAX_MS, MISSING_RETRY_FIRST_MS * 2 ** attempt);

const sameStamp = (a: FileStamp | null, b: FileStamp | null): boolean =>
  !a || !b || (a.sizeBytes === b.sizeBytes && a.modifiedAt === b.modifiedAt);

const recheck = (
  cacheKey: string,
  entry: CacheEntry,
  filePath: string,
  conversationId: string | null,
) => {
  const read = entry.stamp;
  if (!read || steadyNow() - entry.checkedAt < RECHECK_MS) return;
  entry.checkedAt = steadyNow();
  void Promise.all([read, statFile(filePath, conversationId)]).then(
    ([before, now]) => {
      if (cache.get(cacheKey) !== entry || sameStamp(before, now)) return;
      cache.delete(cacheKey);
      for (const notify of [...entry.stale]) notify();
      if (entry.refCount === 0) finalizeEvict(cacheKey, entry);
    },
  );
};
const acquire = (
  filePath: string,
  unavailableMessage: string | undefined,
  conversationId: string | null,
  version: string | number | undefined,
  maxBytes: number | undefined,
  source: DisplayFileSource | null,
): CacheEntry => {
  const cacheKey = displayFileCacheKey(
    filePath,
    conversationId,
    version,
    maxBytes,
  );
  let entry = cache.get(cacheKey);
  if (!entry) {
    const promise: Promise<DisplayFileRead> = source
      ? source.read(filePath, maxBytes)
      : readDisplayFileRaw(
          filePath,
          unavailableMessage,
          conversationId,
          maxBytes,
        );
    const created: CacheEntry = {
      promise,
      resolved: null,
      blob: null,
      url: null,
      refCount: 0,
      idleSince: 0,
      evictTimer: null,
      stamp: source ? null : statFile(filePath, conversationId),
      checkedAt: steadyNow(),
      stale: new Set(),
    };
    entry = created;
    cache.set(cacheKey, created);
    void promise
      .then((result) => {
        if (cache.get(cacheKey) !== created) return;
        if (result.missing) {
          cache.delete(cacheKey);
          return;
        }
        created.resolved = result;
        if (created.refCount === 0) {
          created.idleSince = performance.now();
          trimIdle();
          if (cache.get(cacheKey) === created) {
            scheduleLargeIdleEvict(cacheKey, created);
          }
        }
      })
      .catch(() => {
        if (cache.get(cacheKey) === created) cache.delete(cacheKey);
      });
  } else {
    clearEvictTimer(entry);
    touchLru(cacheKey, entry);
    if (entry.resolved) {
      recheck(cacheKey, entry, filePath, conversationId);
    }
  }
  entry.refCount += 1;
  return entry;
};
const release = (cacheKey: string, entry: CacheEntry) => {
  entry.refCount = Math.max(0, entry.refCount - 1);
  if (entry.refCount > 0) return;
  entry.idleSince = performance.now();
  if (cache.get(cacheKey) !== entry) {
    finalizeEvict(cacheKey, entry);
    return;
  }
  touchLru(cacheKey, entry);
  trimIdle();
  if (cache.get(cacheKey) === entry) {
    scheduleLargeIdleEvict(cacheKey, entry);
  }
};

export const prefetchDisplayFile = (
  filePath: string,
  conversationId: string | null,
  onReady?: (url: string) => void,
): (() => void) => {
  const cacheKey = displayFileCacheKey(filePath, conversationId);
  const entry = acquire(filePath, undefined, conversationId, undefined, undefined, null);
  let released = false;
  void entry.promise.then(
    () => {
      const url = released ? null : objectUrlFor(entry);
      if (url) onReady?.(url);
    },
    () => undefined,
  );
  return () => {
    if (released) return;
    released = true;
    release(cacheKey, entry);
  };
};

export const prefetchDisplayFileBytes = (
  filePath: string,
  conversationId?: string | null,
  maxBytes?: number,
): void => {
  if (!isDisplayFileApiAvailable()) return;
  const targetConversationId =
    conversationId !== undefined ? conversationId : lastConversationId;
  const cacheKey = displayFileCacheKey(
    filePath,
    targetConversationId,
    undefined,
    maxBytes,
  );
  const entry = acquire(
    filePath,
    undefined,
    targetConversationId,
    undefined,
    maxBytes,
    null,
  );
  void entry.promise.finally(() => {
    release(cacheKey, entry);
  });
};

type BytesState = {
  key: string;
  bytes: Uint8Array | null;
  error: string | null;
  missing: boolean;
  truncated: boolean;
  loading: boolean;
};

const cachedBytesState = (cacheKey: string): BytesState => {
  const entry = cache.get(cacheKey);
  const resolved = entry?.resolved;
  if (entry && resolved && !resolved.missing) {
    if (entry.refCount === 0) entry.idleSince = performance.now();
    return {
      key: cacheKey,
      bytes: resolved.bytes,
      error: null,
      missing: false,
      truncated: resolved.truncated === true,
      loading: false,
    };
  }
  return {
    key: cacheKey,
    bytes: null,
    error: null,
    missing: false,
    truncated: false,
    loading: true,
  };
};

export function useDisplayFileBytes(
  filePath: string,
  unavailableMessage?: string,
  conversationIdOverride?: string | null,
  version?: string | number,
  maxBytes?: number,
): {
  bytes: Uint8Array | null;
  error: string | null;
  loading: boolean;
  missing: boolean;
  truncated: boolean;
} {
  const source = useContext(DisplayFileSourceContext);
  const uiState = useOptionalUiState();
  if (uiState?.state.conversationId) {
    lastConversationId = uiState.state.conversationId;
  }
  const conversationId = source
    ? source.key
    : conversationIdOverride !== undefined
      ? conversationIdOverride
      : (uiState?.state.conversationId ?? null);
  const cacheKey = displayFileCacheKey(
    filePath,
    conversationId,
    version,
    maxBytes,
  );
  const [reread, setReread] = useState(0);
  const missingRetry = useRef({ key: cacheKey, attempt: 0 });
  if (missingRetry.current.key !== cacheKey) {
    missingRetry.current = { key: cacheKey, attempt: 0 };
  }
  const [stored, setStored] = useState<BytesState>(() =>
    cachedBytesState(cacheKey),
  );
  let state = stored;
  if (state.key !== cacheKey) {
    state = cachedBytesState(cacheKey);
    setStored(state);
  }
  useEffect(() => {
    let cancelled = false;
    const entry = acquire(
      filePath,
      unavailableMessage,
      conversationId,
      version,
      maxBytes,
      source,
    );
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const onStale = () => {
      if (!cancelled) setReread((count) => count + 1);
    };
    entry.stale.add(onStale);
    const update = (next: Omit<BytesState, "key">) => {
      if (cancelled) return;
      setStored((previous) =>
        // While a missing file is looked for again, keep showing it as
        // missing rather than flashing back to loading.
        (next.loading && previous.key === cacheKey && previous.missing) ||
        (previous.key === cacheKey &&
        previous.loading === next.loading &&
        previous.error === next.error &&
        previous.missing === next.missing &&
        previous.truncated === next.truncated &&
        previous.bytes === next.bytes)
          ? previous
          : { key: cacheKey, ...next },
      );
    };
    if (entry.resolved && !entry.resolved.missing) {
      update({
        bytes: entry.resolved.bytes,
        error: null,
        missing: false,
        truncated: entry.resolved.truncated === true,
        loading: false,
      });
    } else {
      update({
        bytes: null,
        error: null,
        missing: false,
        truncated: false,
        loading: true,
      });
    }
    void entry.promise
      .then((result) => {
        if (cancelled) return;
        if (result.missing) {
          update({
            bytes: null,
            error: deviceFileMissingText(result.reason, filePath, translateNow),
            missing: true,
            truncated: false,
            loading: false,
          });
          if (!source) {
            const retry = missingRetry.current;
            retryTimer = setTimeout(() => {
              retry.attempt += 1;
              if (!cancelled) setReread((count) => count + 1);
            }, missingRetryDelay(retry.attempt));
          }
          return;
        }
        missingRetry.current.attempt = 0;
        update({
          bytes: result.bytes,
          error: null,
          missing: false,
          truncated: result.truncated === true,
          loading: false,
        });
      })
      .catch((caught) => {
        if (cancelled) return;
        update({
          bytes: null,
          error: caught instanceof Error ? caught.message : String(caught),
          missing: false,
          truncated: false,
          loading: false,
        });
      });
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      entry.stale.delete(onStale);
      release(cacheKey, entry);
    };
  }, [cacheKey, conversationId, filePath, maxBytes, unavailableMessage, version, source, reread]);
  return {
    bytes: state.bytes,
    error: state.error,
    loading: state.loading,
    missing: state.missing,
    truncated: state.truncated,
  };
}

type BlobResult = {
  blob: DisplayFileBlob | null;
  missing: boolean;
  message?: string;
};

type BlobState = {
  key: string;
  files: Array<DisplayFileBlob | null>;
  error: string | null;
  loading: boolean;
  missing: boolean[];
  missingMessages: Array<string | null>;
};

const blobOf = (entry: CacheEntry): DisplayFileBlob | null => {
  const url = objectUrlFor(entry);
  const blob = entry.blob;
  if (!url || !blob || !entry.resolved || entry.resolved.missing) return null;
  return {
    url,
    mimeType: entry.resolved.mimeType || "application/octet-stream",
    blob,
  };
};

const cachedState = (
  key: string,
  filePaths: string[],
  conversationId: string | null,
): BlobState => {
  const empty = filePaths.map(() => null);
  const files: Array<DisplayFileBlob | null> = [];
  for (const filePath of filePaths) {
    const entry = cache.get(displayFileCacheKey(filePath, conversationId));
    const blob = entry?.resolved ? blobOf(entry) : null;
    if (!entry || !blob) {
      return {
        key,
        files: empty,
        error: null,
        loading: true,
        missing: filePaths.map(() => false),
        missingMessages: empty,
      };
    }
    if (entry.refCount === 0) entry.idleSince = performance.now();
    files.push(blob);
  }
  return {
    key,
    files,
    error: null,
    loading: false,
    missing: filePaths.map(() => false),
    missingMessages: empty,
  };
};

export function useDisplayFileBlobs(
  filePaths: string[],
  unavailableMessage?: string,
  conversationIdOverride?: string | null,
): {
  files: Array<DisplayFileBlob | null>;
  error: string | null;
  loading: boolean;
  missing: boolean[];
  missingMessages: Array<string | null>;
} {
  const source = useContext(DisplayFileSourceContext);
  const uiState = useOptionalUiState();
  if (uiState?.state.conversationId) {
    lastConversationId = uiState.state.conversationId;
  }
  const conversationId = source
    ? source.key
    : conversationIdOverride !== undefined
      ? conversationIdOverride
      : (uiState?.state.conversationId ?? null);
  const pathsKey = filePaths.join("|");
  const key = `${conversationId ?? ""}\0${pathsKey}`;
  const [reread, setReread] = useState(0);
  const missingRetry = useRef({ key, attempt: 0 });
  if (missingRetry.current.key !== key) {
    missingRetry.current = { key, attempt: 0 };
  }
  const [stored, setStored] = useState<BlobState>(() =>
    cachedState(key, filePaths, conversationId),
  );
  let state = stored;
  if (state.key !== key) {
    state = cachedState(key, filePaths, conversationId);
    setStored(state);
  }
  useEffect(() => {
    let cancelled = false;
    const paths = pathsKey ? pathsKey.split("|") : [];
    const acquired = paths.map((filePath) => ({
      cacheKey: displayFileCacheKey(filePath, conversationId),
      entry: acquire(
        filePath,
        unavailableMessage,
        conversationId,
        undefined,
        undefined,
        source,
      ),
    }));
    const onStale = () => {
      if (!cancelled) setReread((count) => count + 1);
    };
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    for (const { entry } of acquired) entry.stale.add(onStale);
    const update = (next: Omit<BlobState, "key">) => {
      if (cancelled) return;
      setStored((previous) =>
        (next.loading && previous.key === key && previous.missing.some(Boolean)) ||
        (previous.key === key &&
        previous.loading === next.loading &&
        previous.error === next.error &&
        previous.files.every((file, index) => file?.url === next.files[index]?.url) &&
        previous.missing.every((value, index) => value === next.missing[index]))
          ? previous
          : { key, ...next },
      );
    };
    const seeded = acquired.map(({ entry }) =>
      entry.resolved ? blobOf(entry) : undefined,
    );
    if (!seeded.every((blob) => blob)) {
      update({
        files: paths.map(() => null),
        error: null,
        loading: true,
        missing: paths.map(() => false),
        missingMessages: paths.map(() => null),
      });
    }
    let failure: string | null = null;
    void Promise.all(
      acquired.map(async ({ entry }, index): Promise<BlobResult> => {
        let result: DisplayFileRead | undefined;
        try {
          result = await entry.promise;
        } catch (caught) {
          failure = caught instanceof Error ? caught.message : String(caught);
          return { blob: null, missing: false };
        }
        if (result?.missing || entry.resolved?.missing) {
          return {
            blob: null,
            missing: true,
            message: deviceFileMissingText(
              result?.missing ? result.reason : undefined,
              paths[index],
              translateNow,
            ),
          };
        }
        const blob = blobOf(entry);
        return blob ? { blob, missing: false } : { blob: null, missing: true };
      }),
    ).then((results) => {
      update({
        files: results.map((r) => r.blob),
        error: failure,
        loading: false,
        missing: results.map((r) => r.missing),
        missingMessages: results.map((r) => r.message ?? null),
      });
      if (cancelled) return;
      if (!source && results.some((r) => r.missing)) {
        const retry = missingRetry.current;
        retryTimer = setTimeout(() => {
          retry.attempt += 1;
          if (!cancelled) setReread((count) => count + 1);
        }, missingRetryDelay(retry.attempt));
      } else {
        missingRetry.current.attempt = 0;
      }
    });
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      for (const { cacheKey, entry } of acquired) {
        entry.stale.delete(onStale);
        release(cacheKey, entry);
      }
    };
  }, [key, pathsKey, conversationId, unavailableMessage, source, reread]);
  return {
    files: state.files,
    error: state.error,
    loading: state.loading,
    missing: state.missing,
    missingMessages: state.missingMessages,
  };
}
