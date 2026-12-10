import { useMemo, useSyncExternalStore } from "react";
import { fixed } from "../../theme";
import {
  CHAT_ATTACHMENT_FOLDERS,
  chatAttachmentDrivePath,
} from "@stella/contracts/chat-attachments";
import { attachmentContentType } from "@stella/contracts/attachment-content-type";
import {
  CHAT_IMAGE_MAX_BYTES,
  CHAT_IMAGE_MAX_EDGE,
  CHAT_IMAGE_PASSTHROUGH_TYPES,
} from "@stella/contracts/chat-image-limits";
import { backendClient } from "@/platform/backend/backend-client";
import { numberedDrivePath, uploadDriveFile } from "@stella/contracts/backend/drive-upload";
import type { CloudAttachment } from "./cloud-composer-store";
import { sentPreviewHolds } from "./drive-attachment-previews";
import {
  RequestTimeoutError,
  retryIdempotent,
  transferBudgetMs,
} from "@stella/contracts/request-deadline";
import { translateNow } from "@/shared/i18n";

export const BROWSER_ATTACHMENT_MAX_FILES = 10;
const BROWSER_IMAGE_SOURCE_MAX_BYTES = 100 * 1024 * 1024;

export type BrowserAttachmentUpload = {
  id: string;
  /** `attachmentOwnerKey` of the chat it was picked in: only that chat shows and sends it. */
  owner: string;
  /** Null after a restart when its bytes can't be read again (an upload that had already finished needs none). */
  file: File | null;
  /** Where the picked file sits on this device, so a restart can upload it again. */
  localPath: string | null;
  contentType: string;
  name: string;
  sizeBytes: number;
  path: string | null;
  previewUrl: string | null;
  progress: number;
  status: "pending" | "uploading" | "finalizing" | "ready" | "error";
  error: string | null;
  sentWith: string | null;
  retryable: boolean;
  poster?: true;
};

export const attachmentOwnerKey = (
  accountScope: string,
  conversationId: string | null,
): string => `${accountScope}\u0000${conversationId ?? ""}`;

const ownerAccountScope = (owner: string): string => owner.split("\u0000")[0] ?? "";

/**
 * How a build reads a picked file again after a restart, and lets go of its staged copy once the
 * send carrying it is accepted. Only builds whose picks are files on disk provide one.
 */
export type AttachmentFileSource = {
  open(localPath: string): File | null;
  discard(localPath: string): void;
};

let fileSource: AttachmentFileSource | null = null;
let restored = false;
let currentOwner = "";
/**
 * The account whose confirmed session the backend client is using now, or null while none is (signed
 * out, reauthenticating, switching). An upload talks to the Drive only under its own account: one
 * picked under another waits, untouched, until that account is back.
 */
let liveAccount: string | null = null;
const running = new Set<string>();
let uploads: readonly BrowserAttachmentUpload[] = [];
const listeners = new Set<() => void>();
const ownerListeners = new Set<() => void>();
const activeRequests = new Map<string, XMLHttpRequest>();

const STORAGE_KEY = "stella-chat-attachments.v1";
/** Sent uploads kept for a send still settling; every unsent one is kept whatever the count. */
const MAX_STORED_SENT = 64;

type StoredUpload = {
  id: string;
  owner: string;
  name: string;
  sizeBytes: number;
  contentType: string;
  localPath: string | null;
  path: string | null;
  sentWith: string | null;
};

const storage = (): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

const isStoredUpload = (value: unknown): value is StoredUpload => {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const optionalString = (x: unknown) => x === null || typeof x === "string";
  return (
    typeof v.id === "string" &&
    typeof v.owner === "string" &&
    typeof v.name === "string" &&
    typeof v.sizeBytes === "number" &&
    typeof v.contentType === "string" &&
    optionalString(v.localPath) &&
    optionalString(v.path) &&
    optionalString(v.sentWith)
  );
};

let lastStored = "";
const persist = (): void => {
  const kept = uploads.filter((entry) => entry.localPath !== null || entry.status === "ready");
  const sent = kept.filter((entry) => entry.sentWith !== null);
  const droppedSent = new Set(sent.slice(0, Math.max(0, sent.length - MAX_STORED_SENT)).map((entry) => entry.id));
  const records: StoredUpload[] = kept
    .filter((entry) => !droppedSent.has(entry.id))
    .map((entry) => ({
      id: entry.id,
      owner: entry.owner,
      name: entry.name,
      sizeBytes: entry.sizeBytes,
      contentType: entry.contentType,
      localPath: entry.localPath,
      path: entry.status === "ready" ? entry.path : null,
      sentWith: entry.sentWith,
    }));
  const raw = JSON.stringify(records);
  if (raw === lastStored) return;
  const store = storage();
  if (!store) return;
  try {
    if (records.length) store.setItem(STORAGE_KEY, raw);
    else store.removeItem(STORAGE_KEY);
    lastStored = raw;
  } catch {}
};

const notify = () => {
  persist();
  listeners.forEach((listener) => listener());
};
const replace = (id: string, patch: Partial<BrowserAttachmentUpload>) => {
  uploads = uploads.map((entry) =>
    entry.id === id ? { ...entry, ...patch } : entry,
  );
  notify();
};

/** A sent message still showing the preview keeps it (`rememberSentAttachmentPreviews`) and revokes it itself. */
const revokePreview = (entry: BrowserAttachmentUpload): void => {
  if (entry.previewUrl && !sentPreviewHolds(entry.previewUrl)) URL.revokeObjectURL(entry.previewUrl);
};

const discardStaged = (entry: BrowserAttachmentUpload): void => {
  if (entry.localPath) fileSource?.discard(entry.localPath);
};

const videoPosterUrl = (file: File): Promise<string | null> =>
  new Promise((resolve) => {
    const source = URL.createObjectURL(file);
    const video = document.createElement("video");
    const finish = (url: string | null) => {
      URL.revokeObjectURL(source);
      video.removeAttribute("src");
      video.load();
      resolve(url);
    };
    video.muted = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.onerror = () => finish(null);
    video.onloadeddata = () => {
      video.currentTime = Math.min(0.1, video.duration || 0);
    };
    video.onseeked = () => {
      const scale = Math.min(1, 320 / Math.max(video.videoWidth, video.videoHeight, 1));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const context = canvas.getContext("2d");
      if (!context) return finish(null);
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(
        (blob) => finish(blob ? URL.createObjectURL(blob) : null),
        "image/jpeg",
        0.8,
      );
    };
    video.src = source;
  });

const waitForUploadChange = (): Promise<void> =>
  new Promise((resolve) => {
    const listener = () => {
      listeners.delete(listener);
      resolve();
    };
    listeners.add(listener);
  });

export class AttachmentUploadFailedError extends Error {
  constructor(name: string, detail: string | null) {
    super(detail || translateNow("cloudDrive.upload.failedNamed", { name }));
    this.name = "AttachmentUploadFailedError";
  }
}

export const waitForAttachmentUploads = async (
  ids: readonly string[],
): Promise<CloudAttachment[]> => {
  restore();
  for (;;) {
    const entries = ids.map((id) => uploads.find((entry) => entry.id === id));
    const missing = ids.findIndex((_, index) => !entries[index]);
    if (missing >= 0) {
      throw new AttachmentUploadFailedError(
        translateNow("cloudDrive.upload.anAttachment"),
        translateNow("cloudDrive.upload.gone"),
      );
    }
    const failed = entries.find((entry) => entry!.status === "error");
    if (failed) throw new AttachmentUploadFailedError(failed.name, failed.error);
    if (entries.every((entry) => entry!.status === "ready")) {
      return entries.map((entry) => ({
        path: entry!.path!,
        name: entry!.name,
        sizeBytes: entry!.sizeBytes,
        contentType: entry!.contentType,
      }));
    }
    await waitForUploadChange();
  }
};

const rejectReason = (file: File): string | null =>
  file.size <= 0 ? translateNow("cloudDrive.upload.empty") : null;

export const browserAttachmentDrivePath = (
  file: Pick<File, "name">,
  id: string,
  now = new Date(),
): string =>
  chatAttachmentDrivePath({
    folder: CHAT_ATTACHMENT_FOLDERS.web,
    name: file.name,
    now,
    prefix: id.slice(-8),
  });

const UPLOAD_LABEL = "Uploading the attachment";

const uploadFailure = (message: string, retryable: boolean): Error =>
  Object.assign(new Error(message), { retryable });

const uploadCanceled = (): Error =>
  Object.assign(new Error(translateNow("cloudDrive.upload.canceled")), { name: "AbortError" });

type UploadingFile = BrowserAttachmentUpload & { file: File };

const putOnceWithProgress = (
  upload: UploadingFile,
  url: string,
  contentType: string,
): Promise<void> =>
  new Promise((resolve, reject) => {
    if (!uploads.some((entry) => entry.id === upload.id)) {
      reject(uploadCanceled());
      return;
    }
    if (!stillMine(upload.id)) {
      reject(new AccountChangedError());
      return;
    }
    const request = new XMLHttpRequest();
    const timeoutMs = transferBudgetMs(upload.file.size);
    activeRequests.set(upload.id, request);
    request.open("PUT", url);
    request.timeout = timeoutMs;
    request.setRequestHeader("content-type", contentType);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        replace(upload.id, {
          progress: Math.max(0, Math.min(0.99, event.loaded / event.total)),
        });
      }
    };
    request.onerror = () =>
      reject(uploadFailure(translateNow("cloudDrive.upload.connectionFailed"), true));
    request.ontimeout = () =>
      reject(Object.assign(new RequestTimeoutError(UPLOAD_LABEL, timeoutMs), { message: translateNow("cloudDrive.upload.timedOut", { seconds: Math.round(timeoutMs / 1000) }) }));
    request.onabort = () => reject(uploadCanceled());
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) resolve();
      else
        reject(
          uploadFailure(
            translateNow("cloudDrive.uploadFailedStatus", { status: request.status }),
            request.status >= 500,
          ),
        );
    };
    request.onloadend = () => activeRequests.delete(upload.id);
    request.send(upload.file);
  });

const putWithProgress = (
  upload: UploadingFile,
  url: string,
  contentType: string,
): Promise<void> =>
  retryIdempotent(() => putOnceWithProgress(upload, url, contentType), {
    attempts: 3,
  });

const canvasBlob = (
  canvas: HTMLCanvasElement,
  type: string,
  quality: number,
): Promise<Blob> =>
  new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) =>
        blob ? resolve(blob) : reject(new Error(translateNow("cloudDrive.upload.resizeFailed"))),
      type,
      quality,
    );
  });

const imageFile = (blob: Blob, source: File): File => {
  const extension = blob.type === "image/webp" ? "webp" : "jpg";
  const stem = source.name.replace(/\.[^.]+$/, "") || "image";
  return new File([blob], `${stem}.${extension}`, {
    type: blob.type,
    lastModified: source.lastModified,
  });
};

export const fitBrowserChatImage = async (file: File): Promise<File> => {
  const type = attachmentContentType({ declared: file.type, name: file.name });
  if (
    !type.startsWith("image/") ||
    type === "image/svg+xml" ||
    file.size > BROWSER_IMAGE_SOURCE_MAX_BYTES
  ) {
    return file;
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file;
  }
  try {
    const longEdge = Math.max(bitmap.width, bitmap.height, 1);
    if (
      CHAT_IMAGE_PASSTHROUGH_TYPES.has(type) &&
      file.size <= CHAT_IMAGE_MAX_BYTES &&
      longEdge <= CHAT_IMAGE_MAX_EDGE
    ) {
      return file;
    }
    let output = type === "image/jpeg" ? "image/jpeg" : "image/webp";
    let scale = Math.min(1, CHAT_IMAGE_MAX_EDGE / longEdge);
    let quality = 0.86;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error(translateNow("cloudDrive.upload.resizeUnavailable"));
      if (output === "image/jpeg") {
        context.fillStyle = fixed.white;
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await canvasBlob(canvas, output, quality);
      if (blob.type !== output) {
        output = "image/jpeg";
        continue;
      }
      if (blob.size <= CHAT_IMAGE_MAX_BYTES) return imageFile(blob, file);
      quality = Math.max(0.6, quality - 0.08);
      if (attempt >= 2) scale *= 0.85;
    }
    throw Object.assign(new Error(translateNow("cloudDrive.upload.tooLargeImage")), { retryable: false });
  } finally {
    bitmap.close();
  }
};

/**
 * Uploads that send at once. A phone streams each file from disk, and picking several large
 * videos would otherwise read and send all of them together.
 */
const UPLOADS_AT_ONCE = 2;
let uploadsSending = 0;
const waitingToSend: (() => void)[] = [];

const withUploadSlot = async (run: () => Promise<void>): Promise<void> => {
  if (uploadsSending < UPLOADS_AT_ONCE) uploadsSending++;
  else await new Promise<void>((resolve) => waitingToSend.push(resolve));
  try {
    await run();
  } finally {
    const next = waitingToSend.shift();
    if (next) next();
    else uploadsSending--;
  }
};

const ownedByLiveAccount = (upload: Pick<BrowserAttachmentUpload, "owner">): boolean =>
  liveAccount !== null && ownerAccountScope(upload.owner) === liveAccount;

/** Whether this upload may still talk to the Drive: it's still wanted and its account is the live one. */
const stillMine = (id: string): boolean => {
  const entry = uploads.find((upload) => upload.id === id);
  return Boolean(entry && ownedByLiveAccount(entry));
};

class AccountChangedError extends Error {
  constructor() {
    super("The account changed during the upload.");
    this.name = "AccountChangedError";
  }
}

/** Puts an upload back to waiting for its own account, as if it hadn't started. */
const park = (id: string): void => {
  if (!uploads.some((entry) => entry.id === id)) return;
  replace(id, { status: "pending", progress: 0, error: null, path: null });
};

const uploadOne = (upload: BrowserAttachmentUpload): Promise<void> => {
  if (running.has(upload.id)) return Promise.resolve();
  if (!ownedByLiveAccount(upload)) return Promise.resolve();
  running.add(upload.id);
  return withUploadSlot(() =>
    stillMine(upload.id) ? uploadAttempt(upload) : Promise.resolve(),
  ).finally(() => running.delete(upload.id));
};

/** Starts every waiting upload that belongs to the live account (after a restart or an account switch). */
const resumeWaiting = (): void => {
  for (const entry of uploads) {
    if (entry.status === "pending" && entry.file && ownedByLiveAccount(entry)) void uploadOne(entry);
  }
};

const uploadAttempt = async (
  upload: BrowserAttachmentUpload,
  attempt = 0,
): Promise<void> => {
  if (!upload.file) return;
  const mine = () => {
    if (!stillMine(upload.id)) throw new AccountChangedError();
  };
  try {
    const file = await fitBrowserChatImage(upload.file);
    mine();
    const path = browserAttachmentDrivePath(file, upload.id);
    const contentType = attachmentContentType({
      declared: file.type,
      name: file.name,
    });
    const preparedUpload = { ...upload, file };
    replace(upload.id, {
      file,
      contentType,
      name: file.name,
      sizeBytes: file.size,
      status: "uploading",
      progress: 0,
      error: null,
      path,
    });
    // The attachment is a new file: a path taken meanwhile means the next name, never that file.
    const finalized = await uploadDriveFile(
      backendClient,
      { path, sizeBytes: file.size, contentType, finalizeContentType: contentType, sendWithoutSavingIfFull: true, source: "web-chat" },
      async (prepared) => {
        await putWithProgress(
          preparedUpload,
          prepared.uploadUrl,
          prepared.contentType,
        );
        replace(upload.id, { status: "finalizing", progress: 0.99 });
      },
      { nextPath: (attempt) => numberedDrivePath(path, attempt + 1) },
    );
    replace(upload.id, {
      status: "ready",
      path: finalized.path,
      progress: 1,
      error: null,
    });
  } catch (error) {
    if (!uploads.some((entry) => entry.id === upload.id)) return;
    if (error instanceof AccountChangedError || !stillMine(upload.id)) {
      park(upload.id);
      return;
    }
    const retryable = isRetryableUploadError(error);
    if (retryable && attempt + 1 < AUTOMATIC_UPLOAD_ATTEMPTS) {
      await untilOnline();
      await new Promise((resolve) =>
        setTimeout(resolve, 1_000 * 2 ** attempt),
      );
      if (!uploads.some((entry) => entry.id === upload.id)) return;
      if (!stillMine(upload.id)) {
        park(upload.id);
        return;
      }
      return uploadAttempt(upload, attempt + 1);
    }
    replace(upload.id, {
      status: "error",
      retryable,
      error: error instanceof Error ? error.message : translateNow("cloudDrive.upload.failed"),
    });
  }
};

const AUTOMATIC_UPLOAD_ATTEMPTS = 5;

const isRetryableUploadError = (error: unknown): boolean => {
  if (error instanceof Error && error.name === "AbortError") return false;
  const flagged =
    error && typeof error === "object" ? Reflect.get(error, "retryable") : undefined;
  if (typeof flagged === "boolean") return flagged;
  return !(error instanceof Error && /too large|larger than|empty|couldn’t be made small/i.test(error.message));
};

export const untilOnline = (): Promise<void> =>
  typeof navigator === "undefined" || navigator.onLine
    ? Promise.resolve()
    : new Promise((resolve) =>
        window.addEventListener("online", () => resolve(), { once: true }),
      );

if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    for (const entry of uploads) {
      if (entry.status === "error" && entry.retryable && ownedByLiveAccount(entry)) {
        replace(entry.id, { status: "pending", error: null });
        void uploadOne(entry);
      }
    }
  });
}

const posterFor = (id: string, file: File): void => {
  if (
    !attachmentContentType({ declared: file.type, name: file.name }).startsWith(
      "video/",
    )
  ) {
    return;
  }
  void videoPosterUrl(file).then((previewUrl) => {
    if (!previewUrl) return;
    if (!uploads.some((upload) => upload.id === id)) {
      URL.revokeObjectURL(previewUrl);
      return;
    }
    replace(id, { previewUrl, poster: true });
  });
};

const imagePreviewUrl = (file: File): string | null =>
  attachmentContentType({ declared: file.type, name: file.name }).startsWith(
    "image/",
  )
    ? URL.createObjectURL(file)
    : null;

const openLocal = (localPath: string | null): File | null => {
  if (!localPath || !fileSource) return null;
  try {
    return fileSource.open(localPath);
  } catch {
    return null;
  }
};

/**
 * Uploads that were picked, or already in the Drive, when the app last stopped: a finished one
 * keeps its Drive path, an unfinished one uploads again from its staged copy.
 */
const restore = (): void => {
  if (restored) return;
  restored = true;
  let records: unknown;
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    if (!raw) return;
    lastStored = raw;
    records = JSON.parse(raw);
  } catch {
    return;
  }
  if (!Array.isArray(records)) return;
  const revived: BrowserAttachmentUpload[] = [];
  for (const record of records) {
    if (!isStoredUpload(record)) continue;
    if (uploads.some((entry) => entry.id === record.id)) continue;
    const file = openLocal(record.localPath);
    const ready = record.path !== null;
    revived.push({
      id: record.id,
      owner: record.owner,
      file,
      localPath: record.localPath,
      contentType: record.contentType,
      name: record.name,
      sizeBytes: record.sizeBytes,
      path: record.path,
      previewUrl: file ? imagePreviewUrl(file) : null,
      progress: ready ? 1 : 0,
      status: ready ? "ready" : file ? "pending" : "error",
      error:
        ready || file
          ? null
          : "This attachment is no longer available. Attach it again.",
      sentWith: record.sentWith,
      retryable: false,
    });
  }
  if (!revived.length) return;
  uploads = [...revived, ...uploads];
  // Restoring can happen while a component reads the store, so whoever is listening hears of it,
  // and the uploads start, just after.
  queueMicrotask(() => {
    notify();
    for (const entry of revived) {
      if (entry.file) posterFor(entry.id, entry.file);
    }
    // Each waits for its own account's session: started now it would go up under whoever is signed in.
    resumeWaiting();
  });
};

/** Called once at startup, before the composer first renders. */
export const provideAttachmentFileSource = (source: AttachmentFileSource): void => {
  fileSource = source;
};

/** The chat the composer is in now: what's picked from here on belongs to it. */
export const setBrowserAttachmentOwner = (owner: string | null): void => {
  if ((owner ?? "") === currentOwner) return;
  currentOwner = owner ?? "";
  ownerListeners.forEach((listener) => listener());
};

/** The chat that owns what's picked now: a picker captures it when it opens, before the person can switch chats. */
export const currentBrowserAttachmentOwner = (): string => currentOwner;

/**
 * The account the backend client's confirmed session belongs to now (null while none is). Uploads
 * from another account stop and wait; this account's waiting ones start.
 */
export const setBrowserAttachmentAccount = (accountScope: string | null): void => {
  if (accountScope === liveAccount) return;
  liveAccount = accountScope;
  restore();
  for (const [id, request] of activeRequests) {
    if (!stillMine(id)) request.abort();
  }
  resumeWaiting();
};

const subscribeOwner = (listener: () => void) => {
  ownerListeners.add(listener);
  return () => ownerListeners.delete(listener);
};
const getOwner = () => currentOwner;

export const useBrowserAttachmentOwner = (): string =>
  useSyncExternalStore(subscribeOwner, getOwner, () => "");

const unsentFor = (owner: string) =>
  uploads.filter((entry) => entry.sentWith === null && entry.owner === owner);

export const browserAttachmentUploads = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot: () => {
    restore();
    return uploads;
  },
  add(files: readonly File[], owner: string = currentOwner) {
    restore();
    const room = Math.max(
      0,
      BROWSER_ATTACHMENT_MAX_FILES - unsentFor(owner).length,
    );
    for (const file of files.slice(0, room)) {
      const id = `upload-${crypto.randomUUID()}`;
      const error = rejectReason(file);
      const localPath = Reflect.get(file, "path");
      const entry: BrowserAttachmentUpload = {
        id,
        owner,
        file,
        localPath: typeof localPath === "string" && localPath ? localPath : null,
        contentType: attachmentContentType({
          declared: file.type,
          name: file.name,
        }),
        name: file.name,
        sizeBytes: file.size,
        path: null,
        previewUrl: imagePreviewUrl(file),
        progress: 0,
        status: error ? "error" : "pending",
        error,
        sentWith: null,
        retryable: false,
      };
      uploads = [...uploads, entry];
      notify();
      if (entry.status === "pending") void uploadOne(entry);
      posterFor(id, file);
    }
  },
  /**
   * Adds files picked as one batch (a share from another app) whole or not at all, keyed by each
   * file's local path: a file already here (in this draft or any other, or sent) isn't added again,
   * so adding the same batch twice adds only what's missing. Adds nothing when the chat's tray has
   * no room for all that's missing. `already` says how many were here before.
   */
  addBatch(
    files: readonly File[],
    owner: string = currentOwner,
  ): { ok: true; already: number } | { ok: false; needed: number; room: number } {
    restore();
    const pathOf = (file: File) => {
      const localPath = Reflect.get(file, "path");
      return typeof localPath === "string" && localPath ? localPath : null;
    };
    const here = () => new Set(uploads.flatMap((entry) => (entry.localPath ? [entry.localPath] : [])));
    const before = here();
    const missing = files.filter((file) => {
      const localPath = pathOf(file);
      return !localPath || !before.has(localPath);
    });
    const room = Math.max(0, BROWSER_ATTACHMENT_MAX_FILES - unsentFor(owner).length);
    if (missing.length > room) return { ok: false, needed: missing.length, room };
    browserAttachmentUploads.add(missing, owner);
    const after = here();
    const added = missing.every((file) => {
      const localPath = pathOf(file);
      return !localPath || after.has(localPath);
    });
    if (!added) return { ok: false, needed: missing.length, room };
    return { ok: true, already: files.length - missing.length };
  },
  retry(id: string) {
    const entry = uploads.find((upload) => upload.id === id);
    if (entry?.status !== "error" || !entry.file || rejectReason(entry.file)) return;
    replace(id, { status: "pending", error: null });
    void uploadOne(entry);
  },
  /** The uploads a message written now in this chat would carry. */
  unsentIds(owner: string): string[] {
    restore();
    return unsentFor(owner).map((entry) => entry.id);
  },
  /**
   * Ties uploads to a message that is already in the outbox: claimed any earlier, `releaseSent`
   * would see a message it isn't waiting on and let them go before the send reads them.
   */
  claimForMessage(clientMsgId: string, ids: readonly string[]) {
    const claimed = new Set(ids);
    const taken = uploads.filter((entry) => claimed.has(entry.id) && entry.sentWith === null);
    if (taken.length === 0) return;
    const takenIds = new Set(taken.map((entry) => entry.id));
    uploads = uploads.map((entry) =>
      takenIds.has(entry.id) ? { ...entry, sentWith: clientMsgId } : entry,
    );
    notify();
    for (const entry of taken) {
      if (entry.status === "error" && entry.file && !rejectReason(entry.file)) {
        replace(entry.id, { status: "pending", error: null });
        void uploadOne(entry);
      }
    }
  },
  find: (id: string) => {
    restore();
    return uploads.find((entry) => entry.id === id) ?? null;
  },
  remove(id: string) {
    const entry = uploads.find((upload) => upload.id === id);
    activeRequests.get(id)?.abort();
    if (entry) {
      revokePreview(entry);
      discardStaged(entry);
    }
    uploads = uploads.filter((upload) => upload.id !== id);
    notify();
  },
  release(ids: readonly string[]) {
    const released = new Set(ids);
    const gone = uploads.filter((entry) => released.has(entry.id));
    if (gone.length === 0) return;
    uploads = uploads.filter((entry) => !released.has(entry.id));
    notify();
    setTimeout(() => {
      gone.forEach(revokePreview);
      gone.forEach(discardStaged);
    }, PREVIEW_RELEASE_DELAY_MS);
  },
  /**
   * Forgets every other account's uploads (an account removed from this device), letting go of
   * their staged copies; `keep` null forgets every account's.
   */
  retainAccount(keep: string | null) {
    restore();
    const gone = uploads.filter((entry) => {
      const scope = ownerAccountScope(entry.owner);
      return scope !== keep && scope.startsWith("account:");
    });
    for (const entry of gone) browserAttachmentUploads.remove(entry.id);
  },
  /** Lets go of this account's uploads whose send is no longer waiting (accepted or dismissed). */
  releaseSent(accountScope: string, waitingClientMsgIds: ReadonlySet<string>) {
    restore();
    const finished = uploads.filter(
      (entry) =>
        entry.sentWith !== null &&
        !waitingClientMsgIds.has(entry.sentWith) &&
        ownerAccountScope(entry.owner) === accountScope,
    );
    if (finished.length) {
      browserAttachmentUploads.release(finished.map((entry) => entry.id));
    }
  },
};

const PREVIEW_RELEASE_DELAY_MS = 60_000;

export const hasUnsentBrowserAttachments = (
  owner: string = currentOwner,
): boolean => {
  restore();
  return unsentFor(owner).length > 0;
};

const subscribeUnsent = (listener: () => void) => {
  const offUploads = browserAttachmentUploads.subscribe(listener);
  const offOwner = subscribeOwner(listener);
  return () => {
    offUploads();
    offOwner();
  };
};

export const useHasUnsentBrowserAttachments = (): boolean =>
  useSyncExternalStore(subscribeUnsent, () => hasUnsentBrowserAttachments(), () => false);

/** What the composer's tray shows: the current chat's picks not yet sent. */
export const useUnsentBrowserAttachments = (): readonly BrowserAttachmentUpload[] => {
  const all = useBrowserAttachmentUploads();
  const owner = useBrowserAttachmentOwner();
  return useMemo(
    () => all.filter((entry) => entry.sentWith === null && entry.owner === owner),
    [all, owner],
  );
};

const EMPTY: readonly BrowserAttachmentUpload[] = [];
export const useBrowserAttachmentUploads = () =>
  useSyncExternalStore(
    browserAttachmentUploads.subscribe,
    browserAttachmentUploads.getSnapshot,
    () => EMPTY,
  );

