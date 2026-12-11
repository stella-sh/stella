import type { EventRecord } from "@/features/chat/lib/event-transforms";
import { extractFileLinkTargets } from "@stella/contracts/local-file-links";
import {
  cloudWorldDriveName,
  driveLinkNamesFolder,
  driveLinkPath,
  driveNameHasExtension,
  isCloudWorldAppPath,
} from "@stella/contracts/cloud-world-paths";
import {
  isDisplayTabPayload,
  type DisplayTabPayload,
} from "@stella/contracts/desktop/display-payload";
import { buildPayloadFromBarePath } from "@/features/chat/lib/derive-turn-resource";
import { displayPayloadForStellaFile } from "@/features/chat/lib/stella-file-links";

export type ConversationFileEntry = {
  path: string;
  timestamp: number;
  payload: DisplayTabPayload;
  cloudDriveFile?: CloudDriveConversationFile;
  set?: ConversationFileSet;
};

export type ConversationFileSet = {
  key: string;
  from: "stella" | "user";
  order: number;
};

export type CloudDriveConversationFile = {
  path: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  stored?: boolean;
  /**
   * A Drive object is a file unless it says otherwise: a reply's saved files, a folder listing's rows
   * and Work Files are records of stored files. `folder`: known to be one (a link written with a
   * trailing slash, or the Drive said so). `link`: a path a message linked to, which may name either;
   * it reads as its name suggests (no extension, a folder) until the Drive says which
   * (`resolveDrivePathKind`, on open and for its pill).
   */
  kind?: "folder" | "link";
};

const cloudDriveFilesFrom = (value: unknown): CloudDriveConversationFile[] => {
  if (!Array.isArray(value)) return [];
  const files: CloudDriveConversationFile[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const file = entry as {
      path?: unknown;
      name?: unknown;
      sizeBytes?: unknown;
      contentType?: unknown;
      stored?: unknown;
    };
    if (typeof file.path !== "string" || !file.path) continue;
    files.push({
      path: file.path,
      name:
        typeof file.name === "string" && file.name
          ? file.name
          : (file.path.split("/").pop() ?? file.path),
      sizeBytes:
        typeof file.sizeBytes === "number" && Number.isFinite(file.sizeBytes)
          ? file.sizeBytes
          : 0,
      contentType:
        typeof file.contentType === "string" && file.contentType
          ? file.contentType
          : "application/octet-stream",
      ...(file.stored === false ? { stored: false } : {}),
    });
  }
  return files;
};

export const responseTextForFileLinks = (event: EventRecord): string => {
  if (!event.payload || typeof event.payload !== "object") return "";
  if (event.type === "assistant_message") {
    return typeof event.payload.text === "string" ? event.payload.text : "";
  }
  if (event.type === "agent-completed") {
    return typeof event.payload.result === "string" ? event.payload.result : "";
  }
  return "";
};

/** `owner`: the paired computer's chat a file of that computer's own Drive came from. */
export const cloudDriveEntry = (
  file: CloudDriveConversationFile,
  timestamp: number,
  owner?: string | null,
): ConversationFileEntry => {
  const iconPath = file.path.startsWith("/") ? file.path : `/${file.path}`;
  const folder = file.kind === "folder" || (file.kind === "link" && !driveNameHasExtension(file.path));
  const typed = folder
    ? ({ kind: "folder", filePath: iconPath, title: file.name, createdAt: timestamp } as const)
    : displayPayloadForStellaFile(iconPath, timestamp);
  const payload: DisplayTabPayload =
    typed && isDisplayTabPayload(typed) && typed.kind !== "source-diff"
      ? typed
      : {
          kind: "media",
          asset: { kind: "download", filePath: iconPath, label: file.name },
          createdAt: timestamp,
        };
  return {
    path: file.path,
    timestamp,
    payload: owner ? { ...payload, cloudDriveOwner: owner } : payload,
    cloudDriveFile: file,
  };
};

/** A `stella://drive/…` link's entry: a folder when written with a trailing slash, else a `link`. */
export const driveLinkEntry = (
  target: string,
  timestamp: number,
  owner?: string | null,
): ConversationFileEntry | null => {
  const drivePath = driveLinkPath(target);
  if (!drivePath) return null;
  return cloudDriveEntry(
    {
      path: drivePath,
      name: cloudWorldDriveName(drivePath),
      sizeBytes: 0,
      contentType: "application/octet-stream",
      kind: driveLinkNamesFolder(target) ? "folder" : "link",
    },
    timestamp,
    owner,
  );
};

/** A linked path's entry once the Drive said what it is (one it has nothing at stays as it was). */
export const confirmedDriveEntry = (
  entry: ConversationFileEntry,
  kind: "file" | "folder" | "missing",
): ConversationFileEntry => {
  const file = entry.cloudDriveFile;
  if (file?.kind !== "link" || kind === "missing") return entry;
  const { kind: _link, ...rest } = file;
  return {
    ...cloudDriveEntry(kind === "folder" ? { ...rest, kind } : rest, entry.timestamp, entry.payload.cloudDriveOwner),
    ...(entry.set ? { set: entry.set } : {}),
  };
};

/** A paired computer's chat (`owner`) links to that computer's own Drive: its Drive files open from there. */
export const withDriveOwner = (entries: readonly ConversationFileEntry[], owner: string | null | undefined): readonly ConversationFileEntry[] =>
  owner
    ? entries.map((entry) => (entry.cloudDriveFile ? { ...entry, payload: { ...entry.payload, cloudDriveOwner: owner } } : entry))
    : entries;

type ParsedLinkItem =
  | {
      kind: "drive-link";
      key: string;
      entry: ConversationFileEntry;
    }
  | {
      kind: "bare";
      key: string;
      entry: ConversationFileEntry;
    };

type CloudDriveItemSnapshot = {
  ref: unknown;
  path: unknown;
  name: unknown;
  sizeBytes: unknown;
  contentType: unknown;
  stored: unknown;
};

type CachedEventExtraction = {
  id: string;
  type: EventRecord["type"];
  timestamp: number;
  payload: EventRecord["payload"];
  text: string;
  cloudDriveFilesRef: unknown;
  cloudDriveFilesLen: number;
  cloudDriveSnapshot: readonly CloudDriveItemSnapshot[];
  cloudFiles: readonly { key: string; entry: ConversationFileEntry }[];
  links: readonly ParsedLinkItem[];
  linkTargetCount: number;
  version: number;
};

const EMPTY_CLOUD_SNAPSHOT: readonly CloudDriveItemSnapshot[] = [];
const EMPTY_CLOUD_FILES: readonly { key: string; entry: ConversationFileEntry }[] = [];
const EMPTY_LINKS: readonly ParsedLinkItem[] = [];

const cloudDriveSnapshotMatches = (
  rawCloud: unknown,
  rawCloudLen: number,
  snapshot: readonly CloudDriveItemSnapshot[],
): boolean => {
  if (rawCloudLen !== snapshot.length) return false;
  if (rawCloudLen === 0) return true;
  if (!Array.isArray(rawCloud)) return false;
  for (let i = 0; i < rawCloudLen; i += 1) {
    const item = rawCloud[i];
    const snap = snapshot[i]!;
    if (item !== snap.ref) return false;
    if (item && typeof item === "object") {
      const rec = item as {
        path?: unknown;
        name?: unknown;
        sizeBytes?: unknown;
        contentType?: unknown;
        stored?: unknown;
      };
      if (
        rec.path !== snap.path ||
        rec.name !== snap.name ||
        rec.sizeBytes !== snap.sizeBytes ||
        rec.contentType !== snap.contentType ||
        rec.stored !== snap.stored
      ) {
        return false;
      }
    }
  }
  return true;
};

const snapshotCloudDriveItems = (
  rawCloud: unknown,
  rawCloudLen: number,
): readonly CloudDriveItemSnapshot[] => {
  if (rawCloudLen === 0 || !Array.isArray(rawCloud)) return EMPTY_CLOUD_SNAPSHOT;
  const out = new Array<CloudDriveItemSnapshot>(rawCloudLen);
  for (let i = 0; i < rawCloudLen; i += 1) {
    const item = rawCloud[i];
    if (item && typeof item === "object") {
      const rec = item as {
        path?: unknown;
        name?: unknown;
        sizeBytes?: unknown;
        contentType?: unknown;
        stored?: unknown;
      };
      out[i] = {
        ref: item,
        path: rec.path,
        name: rec.name,
        sizeBytes: rec.sizeBytes,
        contentType: rec.contentType,
        stored: rec.stored,
      };
    } else {
      out[i] = {
        ref: item,
        path: undefined,
        name: undefined,
        sizeBytes: undefined,
        contentType: undefined,
        stored: undefined,
      };
    }
  }
  return out;
};

const eventExtractionCache = new WeakMap<EventRecord, CachedEventExtraction>();
let nextExtractionVersion = 1;

const computeEventFiles = (
  event: EventRecord,
  text: string,
  rawCloud: unknown,
  rawCloudLen: number,
): CachedEventExtraction => {
  let cloudFiles: readonly { key: string; entry: ConversationFileEntry }[] = EMPTY_CLOUD_FILES;
  if (rawCloudLen > 0) {
    const parsedCloud = cloudDriveFilesFrom(rawCloud);
    if (parsedCloud.length > 0) {
      const list: { key: string; entry: ConversationFileEntry }[] = [];
      for (const file of parsedCloud) {
        list.push({
          key: `cloud:${file.path}`,
          entry: cloudDriveEntry(file, event.timestamp),
        });
      }
      cloudFiles = list;
    }
  }

  let links: readonly ParsedLinkItem[] = EMPTY_LINKS;
  let linkTargetCount = 0;
  if (text.length > 0) {
    const targets = extractFileLinkTargets(text);
    linkTargetCount = targets.length;
    if (linkTargetCount > 0) {
      const list: ParsedLinkItem[] = [];
      for (const filePath of targets) {
        if (isCloudWorldAppPath(filePath)) continue;
        const linked = driveLinkEntry(filePath, event.timestamp);
        if (linked) {
          list.push({
            kind: "drive-link",
            key: `cloud:${linked.path}`,
            entry: linked,
          });
          continue;
        }
        const payload = buildPayloadFromBarePath(filePath, event.timestamp, {
          developerResourcesEnabled: true,
        });
        if (!payload || !isDisplayTabPayload(payload)) continue;
        list.push({
          kind: "bare",
          key: filePath,
          entry: {
            path: filePath,
            timestamp: event.timestamp,
            payload,
          },
        });
      }
      if (list.length > 0) links = list;
    }
  }

  const extracted: CachedEventExtraction = {
    id: event._id,
    type: event.type,
    timestamp: event.timestamp,
    payload: event.payload,
    text,
    cloudDriveFilesRef: rawCloud,
    cloudDriveFilesLen: rawCloudLen,
    cloudDriveSnapshot: snapshotCloudDriveItems(rawCloud, rawCloudLen),
    cloudFiles,
    links,
    linkTargetCount,
    version: nextExtractionVersion++,
  };
  eventExtractionCache.set(event, extracted);
  return extracted;
};

const extractEventFiles = (event: EventRecord): CachedEventExtraction => {
  const text = responseTextForFileLinks(event);
  const eventPayload = event.payload as { cloudDriveFiles?: unknown } | undefined;
  const rawCloud = eventPayload?.cloudDriveFiles;
  const rawCloudLen = Array.isArray(rawCloud) ? rawCloud.length : 0;

  const cached = eventExtractionCache.get(event);
  if (
    cached &&
    cached.id === event._id &&
    cached.type === event.type &&
    cached.timestamp === event.timestamp &&
    cached.payload === event.payload &&
    cached.text === text &&
    cached.cloudDriveFilesRef === rawCloud &&
    cached.cloudDriveFilesLen === rawCloudLen &&
    (rawCloudLen === 0 || cloudDriveSnapshotMatches(rawCloud, rawCloudLen, cached.cloudDriveSnapshot))
  ) {
    return cached;
  }
  return computeEventFiles(event, text, rawCloud, rawCloudLen);
};

/** Zero-allocation view of cached event file extraction metadata (shared with agent-files). */
export const eventFileExtractionSummary = (
  event: EventRecord,
): {
  readonly version: number;
  readonly linkTargetCount: number;
  readonly cloudDriveFilesLen: number;
} => extractEventFiles(event);

/** Cached file-contribution counts for an event (shared with agent-files to avoid duplicate link regex scans). */
export const eventFileContributionCounts = (
  event: EventRecord,
): { linkTargets: number; cloudDriveFiles: number } => {
  const extracted = extractEventFiles(event);
  return {
    linkTargets: extracted.linkTargetCount,
    cloudDriveFiles: extracted.cloudDriveFilesLen,
  };
};

const applyEventExtraction = (
  seen: Map<string, ConversationFileEntry>,
  event: EventRecord,
  extracted: CachedEventExtraction,
): void => {
  if (extracted.cloudFiles.length === 0 && extracted.links.length === 0) return;
  let order = 0;
  const from = event.type === "user_message" ? "user" : "stella";
  const nextSet = (): ConversationFileSet => ({
    key: event._id,
    from,
    order: order++,
  });

  for (const item of extracted.cloudFiles) {
    seen.set(item.key, {
      ...item.entry,
      set: nextSet(),
    });
  }

  for (const item of extracted.links) {
    if (item.kind === "drive-link") {
      const earlier = seen.get(item.key);
      // The same path linked with and without its slash: the slash says folder.
      if (
        !earlier ||
        (earlier.cloudDriveFile?.kind === "link" &&
          item.entry.cloudDriveFile?.kind === "folder")
      ) {
        seen.set(item.key, {
          ...item.entry,
          set: earlier?.set ?? nextSet(),
        });
      }
      continue;
    }
    seen.set(item.key, {
      ...item.entry,
      set: nextSet(),
    });
  }
};

type DeriveCacheSnapshot = {
  events: EventRecord[];
  versions: number[];
  seen: Map<string, ConversationFileEntry>;
  sorted: ConversationFileEntry[];
};

const MAX_DERIVE_SNAPSHOTS = 2;
const deriveSnapshots: DeriveCacheSnapshot[] = [];

const findMatchingPrefixSnapshot = (
  events: ReadonlyArray<EventRecord>,
): DeriveCacheSnapshot | null => {
  // Check most recent snapshots first; require strict element identity + extraction version match.
  for (let s = deriveSnapshots.length - 1; s >= 0; s -= 1) {
    const snap = deriveSnapshots[s]!;
    const len = snap.events.length;
    if (len === 0 || events.length < len) continue;
    // Fast boundary check before scanning prefix
    if (events[0] !== snap.events[0] || events[len - 1] !== snap.events[len - 1]) {
      continue;
    }
    let matched = true;
    for (let i = 0; i < len; i += 1) {
      const ev = events[i]!;
      if (ev !== snap.events[i] || extractEventFiles(ev).version !== snap.versions[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return snap;
  }
  return null;
};

const recordDeriveSnapshot = (snap: DeriveCacheSnapshot): void => {
  const first = snap.events[0];
  const existingIdx = first
    ? deriveSnapshots.findIndex((entry) => entry.events[0] === first)
    : -1;
  if (existingIdx !== -1) {
    deriveSnapshots.splice(existingIdx, 1);
  } else if (deriveSnapshots.length >= MAX_DERIVE_SNAPSHOTS) {
    deriveSnapshots.shift();
  }
  deriveSnapshots.push(snap);
};

export function deriveConversationFiles(
  events: ReadonlyArray<EventRecord>,
  options?: { cap?: number },
): ConversationFileEntry[] {
  if (events.length === 0) return [];

  const matched = findMatchingPrefixSnapshot(events);
  if (matched && matched.events.length === events.length) {
    return options?.cap === undefined
      ? matched.sorted.slice()
      : matched.sorted.slice(0, options.cap);
  }

  let seen: Map<string, ConversationFileEntry>;
  let startIndex = 0;
  let versions: number[];

  if (matched) {
    seen = new Map(matched.seen);
    startIndex = matched.events.length;
    versions = matched.versions.slice();
  } else {
    seen = new Map<string, ConversationFileEntry>();
    versions = new Array<number>(events.length);
  }

  for (let i = startIndex; i < events.length; i += 1) {
    const event = events[i]!;
    const extracted = extractEventFiles(event);
    versions[i] = extracted.version;
    applyEventExtraction(seen, event, extracted);
  }

  const all = Array.from(seen.values()).sort(
    (a, b) => b.timestamp - a.timestamp,
  );

  // Only keep prefix snapshots for meaningful event lists (avoid churn from 1-event row lookups)
  if (events.length >= 16) {
    recordDeriveSnapshot({
      events: events.slice(),
      versions,
      seen,
      sorted: all,
    });
  }

  return options?.cap === undefined ? all.slice() : all.slice(0, options.cap);
}
