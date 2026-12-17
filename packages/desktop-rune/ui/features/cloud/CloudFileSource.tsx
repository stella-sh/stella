import { isPublishedDocument } from "./document-assets";
import { translateNow } from "@/shared/i18n";
import { isLinkedFilePath } from "@stella/contracts/device-files";
import { serverNow, steadyNow } from "@stella/contracts/server-clock";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { isDocumentFolderAsset } from "@stella/contracts/html-relative-assets";
import type { DriveFileUrl } from "@stella/contracts/backend/drive";
import {
  onRemoteConversationsProvided,
  remoteConversations,
  subscribeRemoteConversations,
} from "@stella/contracts/remote-conversations";
import { DisplayFileSourceContext } from "@/shared/hooks/display-file-source";
import {
  backendClient,
  subscribeBackendAccount,
} from "@/platform/backend/backend-client";
import { driveFileVersions, useDriveFileRevision } from "./drive-file-versions";
import {
  fetchWithInactivity,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";

const drivePathFor = (documentPath: string, filePath: string): string => {
  const document = `/${documentPath}`;
  const requested = filePath.startsWith("/") ? filePath : `/${filePath}`;
  if (requested === document) return documentPath;
  if (!isPublishedDocument(documentPath) && isDocumentFolderAsset(document, requested)) return requested.slice(1);
  throw new Error("This file isn’t beside the Drive document.");
};

type DriveRead = { bytes: Uint8Array; truncated: boolean; mimeType: string };

const LINK_MARGIN_MS = 60_000;
const KEPT_READS = 16;
const KEPT_READ_BYTES = 128 * 1024 * 1024;

const JUST_FETCHED_MS = 10_000;

type CachedLink = {
  at: number;
  value: Promise<DriveFileUrl>;
  resolved: DriveFileUrl | null;
};

// @reloadable signed links and downloads; a newer copy asks again
const links = new Map<string, CachedLink>();
// @reloadable see above
const reads = new Map<string, { value: Promise<DriveRead>; bytes: number }>();

subscribeBackendAccount(() => {
  links.clear();
  reads.clear();
});

/**
 * Whose Drive a file is in: this device's backend's, or, for a file a paired computer's chat links
 * to (`owner`: that chat), that computer's own.
 */
export type DriveOwner = string | null | undefined;

export class PeerDriveUnavailableError extends Error {
  constructor() {
    super("The computer this file is on isn’t connected right now.");
    this.name = "PeerDriveUnavailableError";
  }
}

/**
 * The store a Drive file is read from: the account's, or for a paired computer's file only that
 * computer's own. While that computer can't be reached the read fails, never falling back to the
 * account Drive, which may hold a different file at the same path.
 */
const driveBackend = (owner: DriveOwner) => {
  if (!owner) return backendClient;
  const peer = remoteConversations()?.drive?.(owner);
  if (!peer) throw new PeerDriveUnavailableError();
  return peer;
};
// Every cached link and read is keyed by whose Drive it is and the file's full path.
const linkKey = (path: string, owner: DriveOwner) => (owner ? `peer\0${owner}\0${path}` : `account\0${path}`);

const isLinkFresh = (path: string, entry: CachedLink, link: DriveFileUrl, owner?: DriveOwner): boolean => {
  // Another computer's Drive versions aren't watched here: its links hold until they expire.
  if (owner) return link.expiresAt - LINK_MARGIN_MS > serverNow();
  const known = isLinkedFilePath(path) ? undefined : driveFileVersions.version(path);
  return (
    link.expiresAt - LINK_MARGIN_MS > serverNow() &&
    (known === link.version ||
      (known === undefined && steadyNow() - entry.at < JUST_FETCHED_MS))
  );
};

export const peekDriveFileLink = (path: string, owner?: DriveOwner): DriveFileUrl | null => {
  const entry = links.get(linkKey(path, owner));
  if (!entry?.resolved) return null;
  return isLinkFresh(path, entry, entry.resolved, owner) ? entry.resolved : null;
};

export const driveFileLink = async (path: string, owner?: DriveOwner, options?: { fresh?: boolean }): Promise<DriveFileUrl> => {
  const key = linkKey(path, owner);
  const pending = options?.fresh ? null : links.get(key);
  if (pending) {
    const link = await pending.value.catch(() => null);
    if (link && isLinkFresh(path, pending, link, owner)) {
      return link;
    }
  }
  const value = (async () => await driveBackend(owner).call("drive.fileUrl", { path }))();
  const entry: CachedLink = { at: steadyNow(), value, resolved: null };
  links.set(key, entry);
  value.then(
    (link) => {
      entry.resolved = link;
    },
    () => {
      if (links.get(key) === entry) links.delete(key);
    },
  );
  return await value;
};

/**
 * Where a player opens a Drive file: its link, or, where a paired computer's links are answered only
 * by this device's own fetch (the phone), a copy on this device of that version.
 */
const playableCopy = (owner: DriveOwner) => (owner ? remoteConversations()?.driveFileCopy : undefined);

export const driveMediaUrl = async (path: string, owner?: DriveOwner): Promise<string> => {
  const link = await driveFileLink(path, owner);
  const copy = playableCopy(owner);
  return owner && copy ? await copy(owner, link) : link.url;
};

const download = async (url: string, maxBytes: number, linked: boolean): Promise<DriveRead> => {
  const response = await fetchWithInactivity(
    fetch,
    url,
    { headers: { Range: `bytes=0-${maxBytes}` } },
    { label: "Drive file", idleMs: REQUEST_BUDGET_MS.transferIdle },
  );
  if (!response.ok) throw new Error(linked && response.status === 503 ? translateNow("cloudDrive.file.peerOffline") : "Couldn’t load this Drive file.");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("This Drive file has no readable content.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - size;
      chunks.push(value.subarray(0, remaining));
      size += Math.min(value.length, remaining);
      if (value.length > remaining) { truncated = true; break; }
    }
  } finally { await reader.cancel(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return { bytes, truncated, mimeType: response.headers.get("content-type") ?? "application/octet-stream" };
};

const keepRead = (key: string, value: Promise<DriveRead>) => {
  const entry = { value, bytes: 0 };
  reads.set(key, entry);
  value.then(
    (read) => {
      entry.bytes = read.bytes.byteLength;
      let total = 0;
      for (const kept of reads.values()) total += kept.bytes;
      for (const [oldKey, kept] of reads) {
        if (reads.size <= KEPT_READS && total <= KEPT_READ_BYTES) break;
        if (kept === entry) continue;
        total -= kept.bytes;
        reads.delete(oldKey);
      }
    },
    () => {
      if (reads.get(key) === entry) reads.delete(key);
    },
  );
};

export const readDriveFile = async (path: string, maxBytes: number, owner?: DriveOwner): Promise<DriveRead> => {
  const link = await driveFileLink(path, owner);
  const key = `${linkKey(path, owner)}\0${link.version}\0${maxBytes}`;
  const kept = reads.get(key);
  if (kept) {
    reads.delete(key);
    reads.set(key, kept);
    return await kept.value;
  }
  const value = download(link.url, maxBytes, isLinkedFilePath(path));
  keepRead(key, value);
  return await value;
};

export const prefetchDriveFile = (
  path: string,
  options?: { readMaxBytes?: number; owner?: DriveOwner },
): void => {
  const owner = options?.owner;
  if (!owner && !isLinkedFilePath(path)) driveFileVersions.track(path);
  if (options?.readMaxBytes) {
    void readDriveFile(path, options.readMaxBytes, owner).catch(() => undefined);
  } else {
    void driveFileLink(path, owner).catch(() => undefined);
  }
};

const initialDriveTag = (path: string, owner: DriveOwner): string | null =>
  (owner || isLinkedFilePath(path) ? undefined : driveFileVersions.version(path)) ?? peekDriveFileLink(path, owner)?.version ?? null;

/** Counts paired computers coming and going, so a paired computer's file is asked for again once it's back. */
const usePeerDriveGeneration = (owner: DriveOwner): number => {
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    if (!owner) return;
    const bump = () => setGeneration((value) => value + 1);
    let unsubscribe = subscribeRemoteConversations(bump);
    const stopProvided = onRemoteConversationsProvided(() => {
      unsubscribe();
      unsubscribe = subscribeRemoteConversations(bump);
      bump();
    });
    return () => {
      stopProvided();
      unsubscribe();
    };
  }, [owner]);
  return generation;
};

/** `fallback`: drawn while the file's version is still being asked for (its children need it to read the file). */
export function CloudFileSource({ path, owner, children, fallback }: { path: string; owner?: DriveOwner; children: ReactNode; fallback?: ReactNode }) {
  const id = useId();
  const peerGeneration = usePeerDriveGeneration(owner);
  const revision = useDriveFileRevision(owner || isLinkedFilePath(path) ? null : path);
  const [base, setBase] = useState<{ path: string; tag: string | null }>(() => ({
    path,
    tag: initialDriveTag(path, owner),
  }));
  const current = base.path === path ? base : { path, tag: initialDriveTag(path, owner) };
  if (current !== base) setBase(current);
  useEffect(() => {
    if (current.tag !== null) return;
    let live = true;
    void driveFileLink(path, owner).then(
      (link) => {
        if (live) setBase({ path, tag: link.version });
      },
      () => {
        if (live) setBase({ path, tag: `mount:${id}` });
      },
    );
    return () => {
      live = false;
    };
  }, [current.tag, id, owner, path]);
  // A paired computer's file that couldn't be reached is asked for again when computers change.
  useEffect(() => {
    if (owner && peerGeneration > 0) setBase((value) => (value.tag?.startsWith("mount:") ? { path: value.path, tag: null } : value));
  }, [owner, peerGeneration]);
  useEffect(() => {
    if (!owner && !isLinkedFilePath(path)) driveFileVersions.track(path);
  }, [owner, path]);
  const tag = revision || current.tag;
  const source = useMemo(() => tag === null ? null : ({
    key: owner ? `drive:${owner}:${path}:${tag}` : `drive:${path}:${tag}`,
    drivePath: path,
    ...(!owner && isPublishedDocument(path) ? { publishedDocument: path } : {}),
    ...(tag.startsWith("mount:") || tag === "missing" ? {} : { driveVersion: tag }),
    ...(owner ? { driveOwner: owner } : {}),
    async mediaUrl() {
      return await driveMediaUrl(path, owner);
    },
    peekMediaUrl() {
      // A copy is made only when asked for.
      if (playableCopy(owner)) return null;
      return peekDriveFileLink(path, owner)?.url ?? null;
    },
    async read(filePath: string, maxBytes = 32 * 1024 * 1024) {
      return await readDriveFile(drivePathFor(path, filePath), maxBytes, owner);
    },
  }), [owner, path, tag]);
  if (!source) return fallback ?? null;
  return <DisplayFileSourceContext.Provider value={source}>{children}</DisplayFileSourceContext.Provider>;
}
