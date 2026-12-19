import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  DRIVE_LOCAL_ONLY_MAX_BYTES,
  DRIVE_LOCAL_ONLY_ROOT,
  isDriveLocalOnlyRecordPath,
  parseDriveLocalOnlyRecord,
  type DriveLocalOnlyRecord,
} from "@stella/contracts/drive-local-only";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { getDeviceIdOrNull } from "@/platform/desktop/device-id";
import { readDriveFile } from "./CloudFileSource";

/**
 * Drive files too large for the plan (contracts/drive-local-only.ts): each computer lists the ones it holds back, so
 * every device shows them where they are and why. Opening one goes through drive.fileUrl like any Drive file: the server
 * streams it from that computer while it is online, and otherwise says why it can't open.
 */
export type DriveLocalOnlyEntry = {
  path: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  modifiedAt: number;
  deviceId: string;
  deviceName: string;
  limitBytes?: number;
  /** Held on the computer this is. */
  here: boolean;
};

const RECORDS_ARGS = { prefix: `${DRIVE_LOCAL_ONLY_ROOT}/`, limit: 16 };
const NO_ENTRIES: readonly DriveLocalOnlyEntry[] = [];
const records = new Map<string, Promise<DriveLocalOnlyRecord | null>>();

const readRecord = (path: string, version: string): Promise<DriveLocalOnlyRecord | null> => {
  const key = `${path}\0${version}`;
  let pending = records.get(key);
  if (!pending) {
    pending = readDriveFile(path, DRIVE_LOCAL_ONLY_MAX_BYTES)
      .then((read) => (read.truncated ? null : parseDriveLocalOnlyRecord(new TextDecoder().decode(read.bytes))))
      .catch(() => {
        records.delete(key);
        return null;
      });
    records.set(key, pending);
    while (records.size > 64) records.delete(records.keys().next().value!);
  }
  return pending;
};

type RecordFile = { path: string; version?: string; updatedAt: number; sizeBytes: number };

const keyOf = (listed: readonly RecordFile[] | undefined): string =>
  (listed ?? [])
    .filter((file) => isDriveLocalOnlyRecordPath(file.path) && file.sizeBytes <= DRIVE_LOCAL_ONLY_MAX_BYTES)
    .map((file) => `${file.path}\u0001${file.version ?? file.updatedAt}`)
    .sort()
    .join("\0");

const entriesFor = async (key: string): Promise<readonly DriveLocalOnlyEntry[]> => {
  if (!key) return NO_ENTRIES;
  const [deviceId, read] = await Promise.all([
    getDeviceIdOrNull().catch(() => null),
    Promise.all(key.split("\0").map((item) => {
      const [path, version] = item.split("\u0001") as [string, string];
      return readRecord(path, version);
    })),
  ]);
  const next: DriveLocalOnlyEntry[] = [];
  const seen = new Set<string>();
  for (const record of read) {
    if (!record) continue;
    for (const file of record.files) {
      if (seen.has(file.path)) continue;
      seen.add(file.path);
      next.push({
        path: file.path,
        name: file.path.slice(file.path.lastIndexOf("/") + 1),
        sizeBytes: file.sizeBytes,
        contentType: file.contentType,
        modifiedAt: file.modifiedAt,
        deviceId: record.deviceId,
        deviceName: record.deviceName,
        ...(record.limitBytes ? { limitBytes: record.limitBytes } : {}),
        here: Boolean(deviceId) && record.deviceId === deviceId,
      });
    }
  }
  return next.length > 0 ? next : NO_ENTRIES;
};

// The latest known list, for rows that only need to know whether their file is one of these.
let latest: readonly DriveLocalOnlyEntry[] = NO_ENTRIES;
const listeners = new Set<() => void>();
const publish = (entries: readonly DriveLocalOnlyEntry[]) => {
  if (entries === latest) return;
  latest = entries;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The account's files too large for the plan, read now (for a folder listing or a link that isn't in the cloud). */
export const readDriveLocalOnlyFiles = async (): Promise<readonly DriveLocalOnlyEntry[]> => {
  const listed = (await backendClient.read("drive.files", RECORDS_ARGS, { timeoutMs: 10_000 }).catch(() => null)) as RecordFile[] | null;
  if (!listed) return latest;
  const entries = await entriesFor(keyOf(listed));
  publish(entries);
  return entries;
};

/** This Drive file, if it is one too large for the plan (from the latest list read). */
export const useDriveLocalOnlyFile = (path: string | null): DriveLocalOnlyEntry | undefined =>
  useSyncExternalStore(subscribe, () => (path ? latest.find((entry) => entry.path === path) : undefined));

export function useDriveLocalOnlyFiles(enabled: boolean): readonly DriveLocalOnlyEntry[] {
  const listed = useBackendValue("drive.files", enabled ? RECORDS_ARGS : "skip") as RecordFile[] | undefined;
  const key = useMemo(() => keyOf(listed), [listed]);
  const [entries, setEntries] = useState<{ key: string; entries: readonly DriveLocalOnlyEntry[] }>({ key: "", entries: NO_ENTRIES });
  useEffect(() => {
    let live = true;
    void entriesFor(key).then((next) => {
      if (enabled && listed) publish(next);
      if (live) setEntries((value) => (value.key === key && value.entries === next ? value : { key, entries: next }));
    });
    return () => {
      live = false;
    };
  }, [enabled, key, listed]);
  return entries.key === key ? entries.entries : NO_ENTRIES;
}
