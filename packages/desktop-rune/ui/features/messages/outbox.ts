import { useSyncExternalStore } from "react";
import { stat, readFile } from "node:fs/promises";
import type { ChatContext } from "@/shared/types/desktop";
import type { SocialAttachment, SocialMessage } from "@stella/contracts/backend/social";
import { SOCIAL_LIMITS } from "@stella/contracts/backend/social";
import { attachmentContentType } from "@stella/contracts/attachment-content-type";
import { viewAtom } from "@/platform/view-state/view-state";
import { readBackendAccountOwner, subscribeBackendAccount, LOCAL_OWNER } from "@/platform/backend/backend-client";
import { getAuthSessionSnapshot, subscribeAuthSession } from "@/global/auth/services/auth-session";
import { getDeviceIdOrNull } from "@/platform/desktop/device-id";
import { keptPathFor } from "../../chat/attachment-snapshot";
import { forgetAttachmentUrls, forgetFocus, newClientId, socialCall } from "./social-source";

/** Who a reply quotes; the same shape the conversation's Reply action makes. */
export type ReplyTarget = { conversationId: string; seq: number; authorName?: string; text?: string };

export type UploadFailure = "driveFull" | "tooBig" | "unreadable" | "changed" | "network" | "rejected" | "canceled";

/** One file on its way to a conversation: attached in the composer, then carried by the message that sends it. */
export type OutboxUpload = {
  readonly key: string;
  readonly conversationId: string;
  readonly name: string;
  readonly contentType: string;
  readonly bytes: number;
  readonly path: string | null;
  readonly width?: number;
  readonly height?: number;
  /** A small picture of an image, kept in memory on this computer while it sends. */
  readonly thumb?: string;
  readonly state: "preparing" | "uploading" | "done" | "failed";
  readonly sent: number;
  readonly failure?: UploadFailure;
  readonly attachmentId?: string;
};

/** A message this computer is sending or couldn't send; `message` is how it draws in the timeline until the server's copy takes its row. */
export type OutboxEntry = {
  readonly clientId: string;
  readonly conversationId: string;
  readonly text: string;
  readonly replyTo: ReplyTarget | null;
  readonly createdAt: number;
  readonly files: readonly OutboxUpload[];
  readonly state: "sending" | "failed" | "sent";
  readonly landed?: { id: string; seq: number };
  readonly message: SocialMessage;
};

type Draft = { text: string; replyTo: ReplyTarget | null };
type SavedUpload = Pick<OutboxUpload, "key" | "name" | "contentType" | "bytes" | "path" | "width" | "height" | "attachmentId">;
type SavedEntry = { clientId: string; conversationId: string; text: string; replyTo: ReplyTarget | null; createdAt: number; files: SavedUpload[] };
type Saved = { owner: string | null; drafts: Record<string, Draft>; entries: SavedEntry[] };

const EMPTY_SAVED: Saved = { owner: null, drafts: {}, entries: [] };
const saved = viewAtom<Saved>("messages.outbox", EMPTY_SAVED, (v) => Boolean(v && typeof v === "object" && "drafts" in v && "entries" in v));
const MAX_DRAFTS = 200;
const UPLOADS_AT_ONCE = 3;
const PENDING_SEQ_BASE = 2 ** 40;
const SENT_FORGET_MS = 60_000;

const contexts = new Map<string, ChatContext | null>();
const composerUploads = new Map<string, readonly OutboxUpload[]>();
const entriesByConversation = new Map<string, readonly OutboxEntry[]>();
const uploadWork = new Map<string, { promise: Promise<string>; cancel: () => void; token: object }>();
const keyOfItem = new WeakMap<object, string>();
const thumbs = new Map<string, string>();
const rowKeys = new Map<string, string>();
/** `<conversationId>:<seq>` → row key, so a jump to a message sent from here finds its row. */
const seqRowKeys = new Map<string, string>();
const driving = new Set<string>();
const listeners = new Map<string, Set<() => void>>();
const anyListeners = new Set<() => void>();
let keySeq = 0;
let uploadsRunning = 0;
const uploadQueue: Array<() => void> = [];
let generation = 0;

const notify = (conversationId: string) => {
  for (const l of listeners.get(conversationId) ?? []) l();
  for (const l of anyListeners) l();
};
const subscribeTo = (conversationId: string) => (listener: () => void) => {
  let set = listeners.get(conversationId);
  if (!set) listeners.set(conversationId, (set = new Set()));
  set.add(listener);
  return () => set.delete(listener);
};

const currentOwner = (): string | null => {
  const owner = readBackendAccountOwner();
  return owner && owner !== LOCAL_OWNER ? owner : null;
};

/* ---------- drafts ---------- */

const writeSaved = (change: (s: Saved) => Saved) => {
  const owner = currentOwner();
  if (!owner) return;
  saved.set((s) => change(s.owner === owner ? s : { ...EMPTY_SAVED, owner }));
};

const ownSaved = (): Saved => {
  const s = saved.get();
  const owner = currentOwner();
  return owner && s.owner === owner ? s : EMPTY_SAVED;
};

const setDraft = (conversationId: string, patch: Partial<Draft>) =>
  writeSaved((s) => {
    const held = s.drafts[conversationId] ?? { text: "", replyTo: null };
    const next = { ...held, ...patch };
    const drafts = { ...s.drafts };
    delete drafts[conversationId];
    if (next.text || next.replyTo) drafts[conversationId] = next;
    const keys = Object.keys(drafts);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_DRAFTS))) delete drafts[key];
    return { ...s, drafts };
  });

/* ---------- uploads ---------- */

const patchUpload = (key: string, conversationId: string, patch: Partial<OutboxUpload>) => {
  let touched = false;
  const swap = (list: readonly OutboxUpload[]) =>
    list.map((u) => {
      if (u.key !== key) return u;
      touched = true;
      return { ...u, ...patch };
    });
  const composer = composerUploads.get(conversationId);
  if (composer?.some((u) => u.key === key)) composerUploads.set(conversationId, swap(composer));
  const entries = entriesByConversation.get(conversationId);
  if (entries?.some((e) => e.files.some((u) => u.key === key)))
    entriesByConversation.set(
      conversationId,
      entries.map((e) => (e.files.some((u) => u.key === key) ? withMessage({ ...e, files: swap(e.files) }) : e)),
    );
  if (touched) notify(conversationId);
};

const findUpload = (key: string, conversationId: string): OutboxUpload | undefined =>
  composerUploads.get(conversationId)?.find((u) => u.key === key) ?? entriesByConversation.get(conversationId)?.flatMap((e) => e.files).find((u) => u.key === key);

const slot = async (): Promise<() => void> => {
  if (uploadsRunning >= UPLOADS_AT_ONCE) await new Promise<void>((resolve) => uploadQueue.push(resolve));
  else uploadsRunning += 1;
  let freed = false;
  return () => {
    if (freed) return;
    freed = true;
    const next = uploadQueue.shift();
    if (next) next();
    else uploadsRunning -= 1;
  };
};

class UploadStop extends Error {
  constructor(readonly failure: UploadFailure) {
    super(failure);
  }
}

const failureOf = (error: unknown): UploadFailure => {
  if (error instanceof UploadStop) return error.failure;
  if ((error as { reason?: string })?.reason === "social_drive_full") return "driveFull";
  const failure = (error as { failure?: unknown } | null)?.failure;
  return failure === "canceled" || failure === "changed" || failure === "unreadable" || failure === "rejected" ? failure : "network";
};

async function putWithoutHost(path: string, url: string, headers: Record<string, string>, signal: AbortSignal): Promise<void> {
  const bytes = await readFile(path);
  const response = await fetch(url, { method: "PUT", headers, body: bytes, signal });
  if (!response.ok) throw new UploadStop("rejected");
}

/** Starts (or restarts) one file: puts clipboard data on disk, asks for a signed URL and sends the original from disk with progress. */
function startUpload(key: string, conversationId: string, source: { dataUrl?: string; text?: string }): Promise<string> {
  const known = uploadWork.get(key);
  if (known) return known.promise;
  const gen = generation;
  let canceled = false;
  let stopHost: (() => void) | null = null;
  const abort = new AbortController();
  const token = {};
  const live = () => gen === generation && !canceled;
  const promise = (async () => {
    const release = await slot();
    try {
      if (!live()) throw new UploadStop("canceled");
      let upload = findUpload(key, conversationId);
      if (!upload) throw new UploadStop("canceled");
      patchUpload(key, conversationId, { state: "preparing", sent: 0, failure: undefined });
      let path = upload.path;
      if (!path) {
        const target = keptPathFor(upload.name);
        const dataUrl = source.dataUrl ?? `data:text/plain;base64,${Buffer.from(source.text ?? "", "utf8").toString("base64")}`;
        const host = globalThis.stella.host?.uploads;
        if (host) await host.spool(dataUrl, target);
        else {
          const { mkdir, writeFile } = await import("node:fs/promises");
          const { dirname } = await import("node:path");
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
        }
        path = target;
        patchUpload(key, conversationId, { path });
      }
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) throw new UploadStop("unreadable");
      if (info.size > SOCIAL_LIMITS.attachmentMaxBytes) throw new UploadStop("tooBig");
      if (!live()) throw new UploadStop("canceled");
      upload = findUpload(key, conversationId) ?? upload;
      patchUpload(key, conversationId, { bytes: info.size });
      const draftBytes = composerUploads.get(conversationId)?.reduce((total, file) => total + file.bytes, 0);
      const ticket = await socialCall("social.attach", {
        ...(draftBytes && draftBytes > info.size ? { draftBytes } : {}),
        conversationId,
        name: upload.name,
        contentType: upload.contentType,
        bytes: info.size,
        ...(upload.width && upload.height ? { width: upload.width, height: upload.height } : {}),
      });
      if (!live()) throw new UploadStop("canceled");
      patchUpload(key, conversationId, { state: "uploading", bytes: info.size, sent: 0 });
      const host = globalThis.stella.host?.uploads;
      if (host) {
        const run = host.file({ path, url: ticket.uploadUrl, headers: ticket.headers, bytes: info.size }, (sent) => {
          if (live()) patchUpload(key, conversationId, { sent });
        });
        stopHost = run.cancel;
        await run.done;
      } else await putWithoutHost(path, ticket.uploadUrl, ticket.headers, abort.signal);
      if (!live()) throw new UploadStop("canceled");
      patchUpload(key, conversationId, { state: "done", sent: info.size, attachmentId: ticket.attachmentId });
      const thumb = findUpload(key, conversationId)?.thumb;
      if (thumb) thumbs.set(ticket.attachmentId, thumb);
      return ticket.attachmentId;
    } catch (error) {
      const failure = canceled ? "canceled" : failureOf(error);
      if (gen === generation) patchUpload(key, conversationId, { state: "failed", failure });
      throw new UploadStop(failure);
    } finally {
      release();
      if (uploadWork.get(key)?.token === token) uploadWork.delete(key);
    }
  })();
  promise.catch(() => undefined);
  uploadWork.set(key, {
    promise,
    token,
    cancel: () => {
      canceled = true;
      abort.abort();
      stopHost?.();
    },
  });
  return promise;
}

const cancelUpload = (key: string) => {
  uploadWork.get(key)?.cancel();
  uploadWork.delete(key);
};

/* ---------- composer attachments ---------- */

type Attached = { key: string; upload: OutboxUpload; source: { dataUrl?: string; text?: string } };

const itemKey = (item: object): string => {
  let key = keyOfItem.get(item);
  if (!key) keyOfItem.set(item, (key = `u${(keySeq += 1)}-${Date.now().toString(36)}`));
  return key;
};

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:]/gu, "").replace("T", "-");
const typeOfName = (name: string, declared = "") => attachmentContentType({ declared, name }) || "application/octet-stream";

function attachedItems(conversationId: string, context: ChatContext | null): Attached[] {
  if (!context) return [];
  const out: Attached[] = [];
  const add = (key: string, upload: Omit<OutboxUpload, "key" | "conversationId" | "state" | "sent">, source: Attached["source"] = {}) =>
    out.push({ key, upload: { key, conversationId, state: "preparing", sent: 0, ...upload }, source });
  for (const s of context.regionScreenshots ?? []) {
    const key = itemKey(s);
    const thumb = s.previewUrl ?? s.dataUrl;
    if (s.filePath) {
      const name = baseName(s.originalPath ?? s.filePath);
      add(key, { name, contentType: typeOfName(name), bytes: 0, path: s.filePath, width: s.width, height: s.height, thumb });
    } else {
      const type = s.dataUrl.slice(5, s.dataUrl.indexOf(";")) || "image/png";
      const name = `image-${stamp()}.${type === "image/jpeg" ? "jpg" : type.split("/")[1] || "png"}`;
      add(key, { name, contentType: type, bytes: 0, path: null, width: s.width, height: s.height, thumb }, { dataUrl: s.dataUrl });
    }
  }
  for (const f of context.files ?? []) {
    const key = itemKey(f);
    const name = f.name || baseName(f.originalPath ?? f.path ?? "file");
    add(key, { name, contentType: typeOfName(name, f.mimeType), bytes: f.size, path: f.path ?? null }, f.path ? {} : { dataUrl: f.dataUrl });
  }
  (context.pastedTexts ?? []).forEach((text, i) => {
    const key = `${conversationId}:pasted:${i}:${text.length}:${text.slice(0, 32)}`;
    add(key, { name: `pasted-text-${i + 1}.txt`, contentType: "text/plain", bytes: 0, path: null }, { text });
  });
  return out.slice(0, SOCIAL_LIMITS.attachmentsPerMessage);
}

/** Keeps the conversation's uploads in step with what its composer shows: new attachments start uploading at once, removed ones stop. */
function syncComposer(conversationId: string) {
  const items = attachedItems(conversationId, contexts.get(conversationId) ?? null);
  const before = composerUploads.get(conversationId) ?? [];
  const held = new Map(before.map((u) => [u.key, u]));
  const next = items.map((item) => held.get(item.key) ?? item.upload);
  const kept = new Set(next.map((u) => u.key));
  for (const u of before) if (!kept.has(u.key)) cancelUpload(u.key);
  composerUploads.set(conversationId, next);
  notify(conversationId);
  for (const item of items) {
    if (held.has(item.key)) continue;
    void startUpload(item.key, conversationId, item.source).catch((error: UploadStop) => {
      if (error.failure === "tooBig") onTooBig?.(item.upload.name);
    });
  }
  const known = sources.get(conversationId) ?? new Map<string, Attached["source"]>();
  for (const item of items) if (item.source.dataUrl || item.source.text) known.set(item.key, item.source);
  sources.set(conversationId, known);
}
const sources = new Map<string, Map<string, Attached["source"]>>();
let onTooBig: ((name: string) => void) | null = null;

/* ---------- entries ---------- */

function withMessage(entry: Omit<OutboxEntry, "message"> & { message?: SocialMessage }): OutboxEntry {
  const attachments: SocialAttachment[] = entry.files.map((f) => ({
    id: f.attachmentId ?? `local:${f.key}`,
    name: f.name,
    contentType: f.contentType,
    bytes: f.bytes,
    ...(f.width && f.height ? { width: f.width, height: f.height } : {}),
  }));
  const prev = entry.message;
  const same =
    prev &&
    prev.authorId === currentPersonId &&
    prev.text === entry.text &&
    prev.attachments.length === attachments.length &&
    prev.attachments.every((a, i) => a.id === attachments[i]!.id && a.bytes === attachments[i]!.bytes);
  const message: SocialMessage = same
    ? prev
    : {
        id: `outbox:${entry.clientId}`,
        seq: PENDING_SEQ_BASE + entry.createdAt,
        authorId: currentPersonId,
        text: entry.text,
        attachments,
        replyTo: entry.replyTo ? { seq: entry.replyTo.seq, at: entry.createdAt, authorId: null, authorName: entry.replyTo.authorName ?? "", authorHandle: null, text: entry.replyTo.text ?? "" } : null,
        reactions: [],
        mentionsMe: false,
        pinned: false,
        linkPreview: null,
        system: null,
        createdAt: entry.createdAt,
        editedAt: null,
        deleted: false,
      };
  return { ...entry, message } as OutboxEntry;
}
let currentPersonId: string | null = null;

const setEntries = (conversationId: string, change: (list: readonly OutboxEntry[]) => readonly OutboxEntry[]) => {
  const next = change(entriesByConversation.get(conversationId) ?? []);
  if (next.length) entriesByConversation.set(conversationId, next);
  else entriesByConversation.delete(conversationId);
  notify(conversationId);
  saveEntries();
};

const patchEntry = (conversationId: string, clientId: string, patch: Partial<OutboxEntry>) =>
  setEntries(conversationId, (list) => list.map((e) => (e.clientId === clientId ? withMessage({ ...e, ...patch }) : e)));

const findEntry = (conversationId: string, clientId: string) => entriesByConversation.get(conversationId)?.find((e) => e.clientId === clientId);

function saveEntries() {
  const all: SavedEntry[] = [];
  for (const list of entriesByConversation.values())
    for (const e of list)
      if (e.state !== "sent")
        all.push({
          clientId: e.clientId,
          conversationId: e.conversationId,
          text: e.text,
          replyTo: e.replyTo,
          createdAt: e.createdAt,
          files: e.files.map((f) => ({ key: f.key, name: f.name, contentType: f.contentType, bytes: f.bytes, path: f.path, width: f.width, height: f.height, attachmentId: f.attachmentId })),
        });
  writeSaved((s) => ({ ...s, entries: all }));
}

const NOT_READY = /isn't ready|Attach it again|already sent|hasn't finished/u;

async function drive(conversationId: string, clientId: string) {
  if (driving.has(clientId)) return;
  driving.add(clientId);
  const gen = generation;
  try {
    const entry = findEntry(conversationId, clientId);
    if (!entry) return;
    let attachmentIds: string[];
    try {
      attachmentIds = await Promise.all(
        entry.files.map((f) => (f.state === "done" && f.attachmentId ? Promise.resolve(f.attachmentId) : startUpload(f.key, conversationId, sources.get(conversationId)?.get(f.key) ?? {}))),
      );
    } catch {
      if (gen === generation) patchEntry(conversationId, clientId, { state: "failed" });
      return;
    }
    if (gen !== generation || !findEntry(conversationId, clientId)) return;
    try {
      const deviceId = await getDeviceIdOrNull();
      const sent = await socialCall("social.send", {
        conversationId,
        clientId,
        text: entry.text,
        ...(deviceId ? { deviceId } : {}),
        ...(attachmentIds.length ? { attachmentIds } : {}),
        ...(entry.replyTo ? { replyToSeq: entry.replyTo.seq } : {}),
      });
      if (gen !== generation) return;
      rowKeys.set(sent.id, rowKeyOf(clientId));
      seqRowKeys.set(`${conversationId}:${sent.seq}`, rowKeyOf(clientId));
      patchEntry(conversationId, clientId, { state: "sent", landed: { id: sent.id, seq: sent.seq } });
      setTimeout(() => forgetSent(conversationId, clientId), SENT_FORGET_MS);
    } catch (error) {
      if (gen !== generation) return;
      const message = (error as Error | null)?.message ?? "";
      const stale = NOT_READY.test(message);
      const current = findEntry(conversationId, clientId);
      if (failureOf(error) === "driveFull" && current) {
        patchEntry(conversationId, clientId, { state: "failed", files: current.files.map((file) => ({ ...file, failure: "driveFull" as const })) });
      } else if (stale && current) patchEntry(conversationId, clientId, { state: "failed", files: current.files.map((f) => ({ ...f, state: "failed" as const, attachmentId: undefined, failure: "network" as const })) });
      else patchEntry(conversationId, clientId, { state: "failed" });
    }
  } finally {
    driving.delete(clientId);
  }
}

function forgetSent(conversationId: string, clientId: string) {
  const entry = findEntry(conversationId, clientId);
  if (entry?.state === "sent") setEntries(conversationId, (list) => list.filter((e) => e.clientId !== clientId));
}

const rowKeyOf = (clientId: string) => `o-${clientId}`;

/* ---------- account scope ---------- */

function resetAll() {
  generation += 1;
  for (const work of uploadWork.values()) work.cancel();
  uploadWork.clear();
  const touched = new Set([...contexts.keys(), ...composerUploads.keys(), ...entriesByConversation.keys()]);
  contexts.clear();
  composerUploads.clear();
  entriesByConversation.clear();
  sources.clear();
  thumbs.clear();
  rowKeys.clear();
  seqRowKeys.clear();
  for (const id of touched) notify(id);
  for (const l of anyListeners) l();
}

let restoredFor: string | null = null;
function restore(owner: string) {
  if (restoredFor === owner) return;
  restoredFor = owner;
  const s = saved.get();
  if (s.owner !== owner) return;
  for (const e of s.entries) {
    const files: OutboxUpload[] = e.files.map((f) => ({ ...f, conversationId: e.conversationId, state: f.attachmentId ? "done" : "failed", sent: f.attachmentId ? f.bytes : 0, ...(f.attachmentId ? {} : { failure: "network" as const }) }));
    const entry = withMessage({ clientId: e.clientId, conversationId: e.conversationId, text: e.text, replyTo: e.replyTo, createdAt: e.createdAt, files, state: "failed" });
    entriesByConversation.set(e.conversationId, [...(entriesByConversation.get(e.conversationId) ?? []), entry]);
    notify(e.conversationId);
  }
}

const resetHooks = new Set<() => void>();
/** Runs `reset` whenever the signed-in account changes or signs out, so nothing of one account stays for the next. */
export const onMessagesAccountChange = (reset: () => void): (() => void) => {
  resetHooks.add(reset);
  return () => resetHooks.delete(reset);
};

let seenOwner: string | null | undefined;
function accountChanged() {
  const owner = currentOwner();
  const session = getAuthSessionSnapshot();
  const signedOut = !session.isPending && !session.data;
  if (owner === null && !signedOut) return;
  if (owner === seenOwner) return;
  const first = seenOwner === undefined;
  seenOwner = owner;
  const s = saved.get();
  if (s.owner !== null && s.owner !== owner) saved.set(EMPTY_SAVED);
  if (!first) {
    resetAll();
    forgetAttachmentUrls();
    forgetFocus();
    restoredFor = null;
    for (const reset of resetHooks) reset();
  }
  if (owner) restore(owner);
}
subscribeBackendAccount(accountChanged);
subscribeAuthSession(accountChanged);
queueMicrotask(accountChanged);

/* ---------- public ---------- */

export const messagesOutbox = {
  draft: (conversationId: string): string => ownSaved().drafts[conversationId]?.text ?? "",
  setDraft: (conversationId: string, text: string) => {
    if ((ownSaved().drafts[conversationId]?.text ?? "") !== text) setDraft(conversationId, { text });
  },
  replyTarget: (conversationId: string): ReplyTarget | null => ownSaved().drafts[conversationId]?.replyTo ?? null,
  setReplyTarget: (conversationId: string, replyTo: ReplyTarget | null) => setDraft(conversationId, { replyTo }),

  context: (conversationId: string): ChatContext | null => contexts.get(conversationId) ?? null,
  setContext(conversationId: string, next: ChatContext | null | ((prev: ChatContext | null) => ChatContext | null)) {
    const prev = contexts.get(conversationId) ?? null;
    const value = typeof next === "function" ? next(prev) : next;
    if (value === prev) return;
    contexts.set(conversationId, value);
    syncComposer(conversationId);
  },
  uploads: (conversationId: string): readonly OutboxUpload[] => composerUploads.get(conversationId) ?? NO_UPLOADS,
  /** The upload for one composer chip (the screenshot or file object it draws). */
  uploadFor: (conversationId: string, item: object): OutboxUpload | undefined => {
    const key = keyOfItem.get(item);
    return key ? composerUploads.get(conversationId)?.find((u) => u.key === key) : undefined;
  },
  retryStorage(conversationId: string) {
    for (const upload of composerUploads.get(conversationId) ?? []) {
      if (upload.failure === "driveFull") void startUpload(upload.key, conversationId, sources.get(conversationId)?.get(upload.key) ?? {});
    }
  },
  onTooBig(listener: (name: string) => void) {
    onTooBig = listener;
  },
  setPersonId(personId: string | null) {
    currentPersonId = personId;
  },

  /** Puts the message in the conversation's outbox in this frame (drawn as pending) and sends it: uploads finish first, then one send with this clientId. */
  send(conversationId: string, text: string, replyTo: ReplyTarget | null): string {
    const clientId = newClientId();
    const files = composerUploads.get(conversationId) ?? [];
    const entry = withMessage({ clientId, conversationId, text, replyTo, createdAt: Date.now(), files, state: "sending" });
    composerUploads.delete(conversationId);
    contexts.delete(conversationId);
    setDraft(conversationId, { text: "", replyTo: null });
    setEntries(conversationId, (list) => [...list, entry]);
    void drive(conversationId, clientId);
    return clientId;
  },
  /** Sends again with the same clientId, so a send that did land isn't posted twice; only files that didn't finish upload again. */
  retry(conversationId: string, clientId: string) {
    const entry = findEntry(conversationId, clientId);
    if (!entry || entry.state !== "failed") return;
    patchEntry(conversationId, clientId, { state: "sending" });
    void drive(conversationId, clientId);
  },
  /** Stops a send that's still uploading; the message stays as "Not sent" with its text. */
  cancel(conversationId: string, clientId: string) {
    const entry = findEntry(conversationId, clientId);
    if (!entry || entry.state !== "sending") return;
    for (const f of entry.files) if (f.state !== "done") cancelUpload(f.key);
  },
  discard(conversationId: string, clientId: string) {
    const entry = findEntry(conversationId, clientId);
    if (!entry) return;
    for (const f of entry.files) {
      cancelUpload(f.key);
      sources.get(conversationId)?.delete(f.key);
    }
    setEntries(conversationId, (list) => list.filter((e) => e.clientId !== clientId));
  },
  /** The timeline saw the server's copy: the entry is done. */
  landed(conversationId: string, clientIds: readonly string[]) {
    if (clientIds.length === 0) return;
    const gone = new Set(clientIds);
    setEntries(conversationId, (list) => list.filter((e) => !gone.has(e.clientId)));
  },
  entries: (conversationId: string): readonly OutboxEntry[] => entriesByConversation.get(conversationId) ?? NO_ENTRIES,
  /** The row key a message keeps from its pending copy, so the server's copy draws in the same row. */
  rowKey: (messageId: string): string | undefined => rowKeys.get(messageId),
  pendingRowKey: rowKeyOf,
  rowKeyOfSeq: (conversationId: string, seq: number): string | undefined => seqRowKeys.get(`${conversationId}:${seq}`),
  /** A picture of an image this computer sent, so its tile draws at once instead of downloading it back. */
  thumb: (attachmentId: string): string | undefined => thumbs.get(attachmentId) ?? (attachmentId.startsWith("local:") ? findThumb(attachmentId.slice(6)) : undefined),
  upload: (conversationId: string, attachmentId: string): OutboxUpload | undefined => {
    const key = attachmentId.startsWith("local:") ? attachmentId.slice(6) : null;
    for (const e of entriesByConversation.get(conversationId) ?? []) for (const f of e.files) if (key ? f.key === key : f.attachmentId === attachmentId) return f;
    return undefined;
  },
  subscribe: (conversationId: string) => subscribeTo(conversationId),
  subscribeAll(listener: () => void) {
    anyListeners.add(listener);
    return () => anyListeners.delete(listener);
  },
};

function findThumb(key: string): string | undefined {
  for (const list of [...composerUploads.values(), ...[...entriesByConversation.values()].map((l) => l.flatMap((e) => e.files))]) for (const f of list) if (f.key === key) return f.thumb;
  return undefined;
}

const NO_UPLOADS: readonly OutboxUpload[] = [];
const NO_ENTRIES: readonly OutboxEntry[] = [];

export function useOutboxEntries(conversationId: string): readonly OutboxEntry[] {
  return useSyncExternalStore(subscribeTo(conversationId), () => messagesOutbox.entries(conversationId));
}

export function useComposerUploads(conversationId: string): readonly OutboxUpload[] {
  return useSyncExternalStore(subscribeTo(conversationId), () => messagesOutbox.uploads(conversationId));
}

export function useComposerContext(conversationId: string): ChatContext | null {
  return useSyncExternalStore(subscribeTo(conversationId), () => messagesOutbox.context(conversationId));
}

/** The pending upload behind an attachment drawn in a pending (or just landed) message, while it's on its way. */
export function useAttachmentUpload(conversationId: string, attachmentId: string): OutboxUpload | undefined {
  return useSyncExternalStore(subscribeTo(conversationId), () => messagesOutbox.upload(conversationId, attachmentId));
}

/** The clientId the server returns on the viewer's own messages. */
const clientIdOf = (m: SocialMessage): string | undefined => (m as SocialMessage & { clientId?: string }).clientId;

const sameAuthorCopy = (m: SocialMessage, e: OutboxEntry, meId: string | undefined) =>
  m.authorId === meId && !m.system && m.text === e.text && m.attachments.length === e.files.length && m.createdAt >= e.createdAt - 30_000;

/**
 * The timeline's messages with this conversation's outbox at the end. A message whose server copy has arrived draws in its
 * pending row (same key), matched by the id the send returned or, before that reply, by being the next own copy of it.
 */
export function withOutbox(messages: readonly SocialMessage[], entries: readonly OutboxEntry[], meId: string | undefined): { messages: SocialMessage[]; arrived: string[] } {
  if (entries.length === 0) return { messages: messages as SocialMessage[], arrived: [] };
  if (meId && currentPersonId !== meId) {
    currentPersonId = meId;
    for (const [id, list] of entriesByConversation) entriesByConversation.set(id, list.map((e) => withMessage(e)));
    entries = entriesByConversation.get(entries[0]!.conversationId) ?? entries;
  }
  const present = new Set<string>();
  const arrived: string[] = [];
  const pending: SocialMessage[] = [];
  const tail = messages.slice(-40);
  for (const e of entries) {
    let found = tail.find((m) => clientIdOf(m) === e.clientId);
    if (!found && e.landed) found = tail.find((m) => m.id === e.landed!.id) ?? messages.find((m) => m.id === e.landed!.id);
    if (!found && e.state === "sending") found = tail.find((m) => !present.has(m.id) && !rowKeys.has(m.id) && clientIdOf(m) === undefined && sameAuthorCopy(m, e, meId));
    if (found) {
      if (!rowKeys.has(found.id)) rowKeys.set(found.id, rowKeyOf(e.clientId));
      seqRowKeys.set(`${e.conversationId}:${found.seq}`, rowKeyOf(e.clientId));
      present.add(found.id);
      if (e.state !== "sending" || clientIdOf(found) === e.clientId) arrived.push(e.clientId);
      for (const f of e.files) if (f.thumb && f.attachmentId) thumbs.set(f.attachmentId, f.thumb);
      continue;
    }
    pending.push(e.message);
  }
  return { messages: pending.length ? [...messages, ...pending] : (messages as SocialMessage[]), arrived };
}

/** Status of a pending row: the entry its message belongs to. */
export const outboxEntryOf = (conversationId: string, message: SocialMessage): OutboxEntry | undefined =>
  message.id.startsWith("outbox:") ? findEntry(conversationId, message.id.slice(7)) : undefined;