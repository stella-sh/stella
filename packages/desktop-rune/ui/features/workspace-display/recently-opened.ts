import { useMemo, useSyncExternalStore } from "react";
import {
  RECENTLY_OPENED_KEEP,
  RECENTLY_OPENED_PAYLOAD_MAX_BYTES,
  RECENTLY_OPENED_VIEW_ID,
  recentlyOpenedRecordOf,
  type RecentlyOpenedRecord,
} from "@stella/contracts/recently-opened";
import type { DisplayTabPayload } from "@stella/contracts/desktop/display-payload";
import { viewIndexId } from "@stella/contracts/backend/view-index";
import { isViewPath, viewIdentityFromPath, viewSourceHash } from "@stella/views/paths";
import { backendClient, readBackendAccountEpoch, subscribeBackendAccount } from "@/platform/backend/backend-client";
import { useBackendView, useLocalOwnerMode } from "@/platform/backend/use-backend-view";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { getDeviceIdOrNull } from "@/platform/desktop/device-id";
import { displayTabs } from "./tab-store";
import { fileViewer } from "./file-viewer-store";

/**
 * What was opened most recently, on every device of the account: each item the viewer shows (a file, a Drive file, a
 * View or an App) is written to the account's view storage as it opens. Signed out, the computer's own store keeps it.
 */

const ARGS = { viewId: RECENTLY_OPENED_VIEW_ID };

export type RecentlyOpenedItem = RecentlyOpenedRecord & { key: string };

/** Opened here but not yet back from the server (or never going there): shown at once, newest wins. */
const pending = new Map<string, RecentlyOpenedRecord>();
/** The account's records as last read, for clearing the oldest as new ones arrive. */
let known: Record<string, unknown> | null = null;
/** View files opened from the Apps index, by path: their index id, for paths that don't name it. */
const viewIdByPath = new Map<string, string>();
let generation = 0;
const listeners = new Set<() => void>();
const emit = () => {
  generation += 1;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const readGeneration = () => generation;

subscribeBackendAccount(() => {
  pending.clear();
  known = null;
  emit();
});

let deviceId: string | null | undefined;
let deviceIdLoad: Promise<string | null> | null = null;
const loadDeviceId = (): Promise<string | null> => {
  deviceIdLoad ??= getDeviceIdOrNull().then((id) => {
    deviceId = id;
    emit();
    return id;
  });
  return deviceIdLoad;
};

/** This computer's device id once known (undefined while loading). */
export const useThisDeviceId = (): string | null | undefined => {
  useSyncExternalStore(subscribe, readGeneration, readGeneration);
  if (deviceId === undefined) void loadDeviceId();
  return deviceId;
};

/** The index id of a View or App file, when the path names one (or it was opened from the index). */
export const viewIdOfPath = (filePath: string): string | null => {
  const known = viewIdByPath.get(filePath);
  if (known) return known;
  if (!isViewPath(filePath)) return null;
  const named = viewIdentityFromPath(filePath);
  return named ? viewIndexId(named.conversationId, named.slug) : null;
};

/** Remembers which index entry a View file opened from, so the record names it for other devices. */
export const noteIndexedViewPath = (filePath: string, id: string): void => {
  if (filePath) viewIdByPath.set(filePath, id);
};

/** What makes two opens the same item: one record per item, the newest open kept. */
const identityOf = (payload: DisplayTabPayload): string | null => {
  if (payload.kind === "trash" || payload.kind === "source-diff") return null;
  if (payload.kind === "canvas-html") {
    const view = viewIdOfPath(payload.filePath);
    if (view) return `view:${view}`;
  }
  if (payload.cloudDrivePath) return `drive:${payload.cloudDriveOwner ?? ""}:${payload.cloudDrivePath}`;
  switch (payload.kind) {
    case "url":
      return `url:${payload.url}`;
    case "office":
      return `office:${payload.previewRef.sourcePath}`;
    case "media": {
      const asset = payload.asset;
      return `media:${asset.kind}:${asset.kind === "image" ? asset.filePaths.join("|") : asset.kind === "text" ? asset.text : asset.filePath}`;
    }
    default:
      return `${payload.kind}:${payload.filePath}`;
  }
};

const keyOf = (identity: string) => `r-${viewSourceHash(identity)}`;

/** The record key an item's payload is kept under (null for what isn't kept: Trash, change views). */
export const recentlyOpenedKeyOf = (payload: DisplayTabPayload): string | null => {
  const identity = identityOf(payload);
  return identity ? keyOf(identity) : null;
};

/** The payload as kept: without a running generation's bookkeeping, and nothing too large to keep. */
const keptPayload = (payload: DisplayTabPayload): DisplayTabPayload | null => {
  let kept: DisplayTabPayload = payload;
  if (payload.kind === "media") {
    const { toolCallId: _toolCallId, textOffset: _textOffset, generationState: _generationState, jobId: _jobId, ...rest } = payload;
    kept = rest;
  }
  return JSON.stringify(kept).length <= RECENTLY_OPENED_PAYLOAD_MAX_BYTES ? kept : null;
};

const recordsOf = (values: Record<string, unknown> | null | undefined): Map<string, RecentlyOpenedRecord> => {
  const out = new Map<string, RecentlyOpenedRecord>();
  if (!values) return out;
  for (const [key, value] of Object.entries(values)) {
    const record = recentlyOpenedRecordOf(value);
    if (record) out.set(key, record);
  }
  return out;
};

/** Keys to clear so the account keeps at most RECENTLY_OPENED_KEEP items once `adding` is in. */
const keysToClear = (adding: string): string[] => {
  const all = recordsOf(known);
  for (const [key, record] of pending) {
    const had = all.get(key);
    if (!had || had.at < record.at) all.set(key, record);
  }
  all.delete(adding);
  const over = all.size + 1 - RECENTLY_OPENED_KEEP;
  if (over <= 0) return [];
  return [...all.entries()]
    .sort((a, b) => a[1].at - b[1].at)
    .slice(0, over)
    .map(([key]) => key);
};

/** Records an item as just opened (on the account, or on this computer while signed out). */
export const recordOpened = (payload: DisplayTabPayload, title: string): void => {
  const identity = identityOf(payload);
  const kept = identity ? keptPayload(payload) : null;
  if (!identity || !kept) return;
  const key = keyOf(identity);
  const view = payload.kind === "canvas-html" ? viewIdOfPath(payload.filePath) : null;
  const epoch = readBackendAccountEpoch();
  const at = Date.now();
  void loadDeviceId().then((device) => {
    if (epoch !== readBackendAccountEpoch()) return;
    const record: RecentlyOpenedRecord = { at, title, payload: kept, ...(device ? { device } : {}), ...(view ? { view } : {}) };
    pending.set(key, record);
    emit();
    const cleared = keysToClear(key);
    for (const old of cleared) pending.delete(old);
    backendClient
      .call("viewStorage.write", {
        viewId: RECENTLY_OPENED_VIEW_ID,
        changes: [{ key, value: record }, ...cleared.map((old) => ({ key: old, value: null }))],
      })
      .catch(() => undefined);
  });
};

let watching = false;

/**
 * Records every item the viewer opens from now on: chat chips, the Files popover and list, Apps, links, a minimized
 * item brought back. Called once the open items of the last session are back, so restoring them isn't an open.
 */
export const recordViewerOpens = (): void => {
  if (watching) return;
  watching = true;
  let shown = fileViewer.getSnapshot().fileId;
  fileViewer.subscribe(() => {
    const next = fileViewer.getSnapshot().fileId;
    if (next === shown) return;
    shown = next;
    if (!next) return;
    const tab = displayTabs.getTabListSnapshot().tabs.find((item) => item.id === next);
    if (tab?.payload) recordOpened(tab.payload, tab.title);
  });
};

/** Every item the account opened, newest first (this computer's opens included at once). */
export function useRecentlyOpened(): readonly RecentlyOpenedItem[] {
  const { isCloudConversationReady } = useCloudConversationSession();
  const local = useLocalOwnerMode();
  const view = useBackendView("viewStorage.get", isCloudConversationReady || local ? ARGS : "skip", { keepPreviousValue: true });
  const seen = useSyncExternalStore(subscribe, readGeneration, readGeneration);
  const values = view.status === "ready" ? view.value.values : undefined;
  return useMemo(() => {
    void seen;
    if (values) known = values;
    const all = recordsOf(values);
    for (const [key, record] of pending) {
      const had = all.get(key);
      if (!had || had.at < record.at) all.set(key, record);
    }
    return [...all.entries()].map(([key, record]) => ({ ...record, key })).sort((a, b) => b.at - a.at);
  }, [values, seen]);
}