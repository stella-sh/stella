import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { Attachment, MessageRecord } from "@stella/contracts/local-chat";
import {
  attachmentContentType,
  isGenericContentType,
} from "@stella/contracts/attachment-content-type";
import { chatAttachmentDisplayName } from "@stella/contracts/chat-attachments";
import {
  backendClient,
  readBackendAccountEpoch,
  subscribeBackendAccount,
} from "@/platform/backend/backend-client";
import {
  fetchWithInactivity,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";

const DRIVE_ATTACHMENT_ID_PREFIX = "drive:";
/** Previews kept beyond what an open conversation shows; those it shows are never evicted. */
const MAX_RESOLVED = 48;
const MAX_SENT = 32;
const MAX_CONCURRENT = 4;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 10 * 60_000;
const MAX_FILE_PREVIEW_BYTES = 8 * 1024 * 1024;

type Resolved =
  | { status: "pending" }
  | { status: "ready"; url: string; mimeType: string; name: string; size: number }
  | { status: "failed"; retryMs: number };

const resolved = new Map<string, Resolved>();
/** Paths an open conversation shows, by how many conversations show each. */
const wanted = new Map<string, number>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Retry delays by path, carried from a failure to the attempt after it. */
const lastRetryMs = new Map<string, number>();
const sentPreviews = new Map<string, Attachment[]>();
/** Preview URLs taken over from the upload tray with a sent message: revoked when the message lets them go. */
const ownedPreviewUrls = new Set<string>();
const listeners = new Set<() => void>();
const queue: string[] = [];
let active = 0;
let epoch = readBackendAccountEpoch();

type Snapshot = {
  epoch: number;
  resolved: ReadonlyMap<string, Resolved>;
  sent: ReadonlyMap<string, Attachment[]>;
};

let snapshot: Snapshot = { epoch, resolved: new Map(), sent: new Map() };

const notify = (changed: { resolved?: boolean; sent?: boolean } = { resolved: true, sent: true }) => {
  snapshot = {
    epoch,
    resolved: changed.resolved ? new Map(resolved) : snapshot.resolved,
    sent: changed.sent ? new Map(sentPreviews) : snapshot.sent,
  };
  for (const listener of listeners) listener();
};

const forget = (entry: Resolved | undefined) => {
  if (entry?.status === "ready" && entry.url) {
    URL.revokeObjectURL(entry.url);
  }
};

const letGoOfSent = (attachments: readonly Attachment[] | undefined, keep?: readonly Attachment[]) => {
  for (const attachment of attachments ?? []) {
    const url = attachment.url;
    if (!url || keep?.some((kept) => kept.url === url)) continue;
    if (ownedPreviewUrls.delete(url)) URL.revokeObjectURL(url);
  }
};

const clearAll = () => {
  for (const entry of resolved.values()) forget(entry);
  resolved.clear();
  for (const timer of retryTimers.values()) clearTimeout(timer);
  retryTimers.clear();
  lastRetryMs.clear();
  for (const attachments of sentPreviews.values()) letGoOfSent(attachments);
  sentPreviews.clear();
  queue.length = 0;
  notify({ resolved: true, sent: true });
};

subscribeBackendAccount(() => {
  epoch = readBackendAccountEpoch();
  clearAll();
});

/**
 * Drops the oldest previews no open conversation shows once there are more than MAX_RESOLVED.
 * Evicting one a conversation still shows would have it asked for again at once, and with more
 * than MAX_RESOLVED shown that never settles: each download evicts another shown preview.
 */
const trim = (): boolean => {
  let dropped = false;
  for (const [path, entry] of resolved) {
    if (resolved.size <= MAX_RESOLVED) break;
    if (wanted.has(path) || entry.status === "pending") continue;
    forget(entry);
    resolved.delete(path);
    dropped = true;
  }
  return dropped;
};

const remember = (path: string, entry: Resolved) => {
  resolved.delete(path);
  resolved.set(path, entry);
  trim();
};

const want = (paths: readonly string[]): (() => void) => {
  for (const path of paths) wanted.set(path, (wanted.get(path) ?? 0) + 1);
  return () => {
    for (const path of paths) {
      const count = (wanted.get(path) ?? 0) - 1;
      if (count > 0) wanted.set(path, count);
      else wanted.delete(path);
    }
    // After the effect that replaces this one has said what it shows.
    queueMicrotask(() => {
      if (trim()) notify({ resolved: true });
    });
  };
};

/** A preview that failed is asked for again while it is shown, waiting longer each time. */
const scheduleRetry = (path: string, entry: Extract<Resolved, { status: "failed" }>) => {
  clearTimeout(retryTimers.get(path));
  retryTimers.set(
    path,
    setTimeout(() => {
      retryTimers.delete(path);
      if (resolved.get(path) !== entry || !wanted.has(path)) return;
      enqueue(path, entry.retryMs);
    }, entry.retryMs),
  );
};

const fetchPreview = async (path: string): Promise<Resolved> => {
  const file = await backendClient.call("drive.fileUrl", { path });
  const declared = attachmentContentType({
    declared: file.contentType,
    name: file.name || path,
  });
  if (
    !declared.toLowerCase().startsWith("image/") &&
    file.sizeBytes > MAX_FILE_PREVIEW_BYTES
  ) {
    return {
      status: "ready",
      url: "",
      mimeType: declared,
      name: file.name,
      size: file.sizeBytes,
    };
  }
  const response = await fetchWithInactivity(fetch, file.url, {}, {
    label: "Drive preview",
    idleMs: REQUEST_BUDGET_MS.transferIdle,
  });
  if (!response.ok) throw new Error(`drive file ${response.status}`);
  const blob = await response.blob();
  const mimeType = attachmentContentType({
    declared: isGenericContentType(file.contentType) ? blob.type : file.contentType,
    name: file.name || path,
  });
  const typed = blob.type === mimeType ? blob : new Blob([blob], { type: mimeType });
  return {
    status: "ready",
    url: URL.createObjectURL(typed),
    mimeType,
    name: file.name,
    size: file.sizeBytes,
  };
};

const pump = () => {
  while (active < MAX_CONCURRENT && queue.length > 0) {
    const path = queue.shift()!;
    const startedEpoch = epoch;
    const previousRetryMs = lastRetryMs.get(path);
    lastRetryMs.delete(path);
    active += 1;
    void fetchPreview(path)
      .catch((): Resolved => ({
        status: "failed",
        retryMs: previousRetryMs === undefined ? RETRY_MS : Math.min(previousRetryMs * 2, MAX_RETRY_MS),
      }))
      .then((entry) => {
        active -= 1;
        if (startedEpoch !== epoch) {
          forget(entry);
        } else {
          remember(path, entry);
          if (entry.status === "failed") scheduleRetry(path, entry);
          notify({ resolved: true });
        }
        pump();
      });
  }
};

const enqueue = (path: string, retryMs?: number) => {
  if (retryMs !== undefined) lastRetryMs.set(path, retryMs);
  resolved.set(path, { status: "pending" });
  queue.push(path);
  pump();
};

const request = (path: string) => {
  const current = resolved.get(path);
  if (current?.status === "ready" || current?.status === "pending") return;
  // While shown, a failed preview is asked for again by its retry timer, never by a render; shown
  // again after its timer lapsed unseen (the conversation reopened), it is asked for now.
  if (current?.status === "failed") {
    if (!retryTimers.has(path)) enqueue(path, current.retryMs);
    return;
  }
  enqueue(path);
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const readSnapshot = () => snapshot;

export const driveAttachmentRef = (path: string): Attachment => ({
  id: `${DRIVE_ATTACHMENT_ID_PREFIX}${path}`,
  providerMeta: { drivePath: path },
});

const drivePathOf = (attachment: Attachment): string | null => {
  const meta = attachment.providerMeta as { drivePath?: unknown } | undefined;
  return typeof meta?.drivePath === "string" &&
    attachment.id === `${DRIVE_ATTACHMENT_ID_PREFIX}${meta.drivePath}`
    ? meta.drivePath
    : null;
};

/**
 * What a sent message's bubble showed for its attachments, kept so the stored message (with its
 * Drive refs) shows the same tiles: the same ids and picture URLs, so nothing reloads, resizes or
 * blinks out while Drive is asked. `ownsUrls`: the URLs came from the upload tray, which leaves
 * them to this store (`sentPreviewHolds`) and they are revoked once the message lets them go.
 */
export const rememberSentAttachmentPreviews = (
  userMessageId: string,
  attachments: readonly Attachment[],
  options?: { ownsUrls?: boolean },
) => {
  if (!userMessageId || attachments.length === 0) return;
  const current = sentPreviews.get(userMessageId);
  if (current && signatureOf(current) === signatureOf(attachments)) return;
  letGoOfSent(current, attachments);
  if (options?.ownsUrls) {
    for (const attachment of attachments) {
      if (attachment.url?.startsWith("blob:")) ownedPreviewUrls.add(attachment.url);
    }
  }
  sentPreviews.delete(userMessageId);
  sentPreviews.set(userMessageId, [...attachments]);
  while (sentPreviews.size > MAX_SENT) {
    const oldest = sentPreviews.keys().next().value as string;
    letGoOfSent(sentPreviews.get(oldest));
    sentPreviews.delete(oldest);
  }
  notify({ sent: true });
};

/** Whether a sent message still shows this preview URL, so the upload tray must not revoke it. */
export const sentPreviewHolds = (url: string): boolean => ownedPreviewUrls.has(url);

const attachmentsOf = (message: MessageRecord): Attachment[] | null => {
  if (message.type !== "user_message") return null;
  const attachments = (message.payload as { attachments?: unknown } | undefined)
    ?.attachments;
  if (!Array.isArray(attachments)) return null;
  return (attachments as Attachment[]).some((entry) => drivePathOf(entry))
    ? (attachments as Attachment[])
    : null;
};

const sentFor = (state: Snapshot, message: MessageRecord) => {
  const origin = (message.payload as { originUserMessageId?: unknown } | undefined)
    ?.originUserMessageId;
  return (
    state.sent.get(message._id) ??
    (typeof origin === "string" ? state.sent.get(origin) : undefined)
  );
};

const presentDrive = (state: Snapshot, attachment: Attachment): Attachment | null => {
  const path = drivePathOf(attachment);
  if (!path) return attachment;
  const entry = state.resolved.get(path);
  if (entry?.status === "ready") {
    return {
      id: attachment.id,
      ...(entry.url ? { url: entry.url } : {}),
      mimeType: entry.mimeType,
      name: chatAttachmentDisplayName(path, entry.name),
      size: entry.size,
      ...(entry.mimeType.toLowerCase().startsWith("image/") ? {} : { kind: "file" }),
    };
  }
  if (entry?.status === "failed") {
    return { id: attachment.id, kind: "file", name: chatAttachmentDisplayName(path) };
  }
  return null;
};

const fileNameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * Whether a stored Drive ref is the file a sent preview showed: the same path, the browser upload
 * whose id ends the stored name's prefix (`browserAttachmentDrivePath`), or the same file name.
 */
const sentMatches = (preview: Attachment, path: string): boolean => {
  if (preview.id === path || preview.path === path || drivePathOf(preview) === path) return true;
  const name = fileNameOf(path);
  if (preview.id?.startsWith("upload-") && name.startsWith(`${preview.id.slice(-8)}-`)) return true;
  return Boolean(preview.name) && (name === preview.name || name.endsWith(`-${preview.name}`));
};

/** Each stored Drive ref's sent preview: by identity first, then in order. */
const pairSent = (sent: readonly Attachment[], attachments: readonly Attachment[]) => {
  const pairs = new Map<Attachment, Attachment>();
  const used = new Set<Attachment>();
  const refs = attachments.filter((entry) => drivePathOf(entry));
  for (const ref of refs) {
    const path = drivePathOf(ref)!;
    const preview = sent.find((entry) => !used.has(entry) && sentMatches(entry, path));
    if (!preview) continue;
    used.add(preview);
    pairs.set(ref, preview);
  }
  const rest = sent.filter((entry) => !used.has(entry));
  for (const ref of refs) {
    if (pairs.has(ref)) continue;
    const preview = rest.shift();
    if (!preview) break;
    used.add(preview);
    pairs.set(ref, preview);
  }
  return { pairs, unpaired: sent.filter((entry) => !used.has(entry)) };
};

const presentAttachments = (
  state: Snapshot,
  message: MessageRecord,
  attachments: Attachment[],
) => {
  const sent = sentFor(state, message);
  if (sent) {
    // The tile the bubble drew from its first frame stays: its id keys it and its picture is
    // already decoded, so the stored message changes nothing on screen while Drive is asked.
    const { pairs, unpaired } = pairSent(sent, attachments);
    return [
      ...attachments.flatMap((entry) => {
        const preview = pairs.get(entry);
        if (preview) return [preview];
        if (!drivePathOf(entry)) return [entry];
        const shown = presentDrive(state, entry);
        return shown ? [shown] : [];
      }),
      ...unpaired,
    ];
  }
  return attachments.flatMap((entry) => {
    const shown = presentDrive(state, entry);
    return shown ? [shown] : [];
  });
};

const signatureOf = (attachments: readonly Attachment[]) =>
  attachments.map((entry) => `${entry.id ?? ""}\u001f${entry.url ?? ""}`).join("\u001e");

const presented = new WeakMap<MessageRecord, { epoch: number; signature: string; message: MessageRecord }>();

const NOOP_SUBSCRIBE = () => () => {};

export const useDriveAttachmentPreviews = (
  messages: MessageRecord[],
): MessageRecord[] => {
  const hasDriveRefs = useMemo(
    () => messages.some((message) => attachmentsOf(message) !== null),
    [messages],
  );
  const state = useSyncExternalStore(
    hasDriveRefs ? subscribe : NOOP_SUBSCRIBE,
    readSnapshot,
  );
  const previousRef = useRef<{ epoch: number; messages: MessageRecord[] } | null>(null);

  const pathsKey = useMemo(() => {
    if (!hasDriveRefs) return "";
    const paths = new Set<string>();
    for (const message of messages) {
      const attachments = attachmentsOf(message);
      if (!attachments) continue;
      const sent = sentFor(state, message);
      const paired = sent ? pairSent(sent, attachments).pairs : null;
      for (const attachment of attachments) {
        if (paired?.has(attachment)) continue;
        const path = drivePathOf(attachment);
        if (path) paths.add(path);
      }
    }
    return [...paths].sort().join("\n");
  }, [hasDriveRefs, messages, state]);

  // Once per set of shown paths (and re-run on account epoch switch so current-account paths refetch cleanly).
  useEffect(() => {
    if (!pathsKey) return;
    const paths = pathsKey.split("\n");
    const release = want(paths);
    for (const path of paths) request(path);
    return release;
  }, [pathsKey, state.epoch]);

  return useMemo(() => {
    if (!hasDriveRefs) {
      previousRef.current = { epoch: state.epoch, messages };
      return messages;
    }
    const next = messages.map((message) => {
      const attachments = attachmentsOf(message);
      if (!attachments) return message;
      const shown = presentAttachments(state, message, attachments);
      const signature = signatureOf(shown);
      const cached = presented.get(message);
      if (cached && cached.epoch === state.epoch && cached.signature === signature) {
        return cached.message;
      }
      const replaced: MessageRecord = {
        ...message,
        payload: { ...message.payload, attachments: shown },
      };
      presented.set(message, { epoch: state.epoch, signature, message: replaced });
      return replaced;
    });
    const prev = previousRef.current;
    if (
      prev &&
      prev.epoch === state.epoch &&
      prev.messages.length === next.length &&
      next.every((item, index) => item === prev.messages[index])
    ) {
      return prev.messages;
    }
    previousRef.current = { epoch: state.epoch, messages: next };
    return next;
  }, [hasDriveRefs, messages, state]);
};
