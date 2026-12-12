import { useEffect, useSyncExternalStore } from "react";
import { messagesOwner } from "./messages-owner";
import { onMessagesAccountChange } from "./outbox";
import { signedAttachment, useSocialAvailable } from "./social-source";
import { openMediaDisk } from "./media-disk";

const THUMB_MAX_BYTES = 4 * 1024 * 1024;
const pictures = new Map<string, string | null>();
const loads = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let revision = 0;

onMessagesAccountChange(() => {
  pictures.clear();
  loads.clear();
  revision += 1;
  for (const listener of listeners) listener();
});

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The picture a tile draws: the server's small copy, kept on disk by attachment id so a new signed URL never downloads it again. */
async function tileSource(conversationId: string, attachmentId: string): Promise<string | null> {
  const owner = messagesOwner();
  if (!owner) return null;
  const disk = await openMediaDisk("messages-attachments");
  const path = disk?.key(`${attachmentId}:thumb`);
  if (disk && path && (await disk.has(path))) return path;
  if (owner !== messagesOwner()) return null;
  const signed = await signedAttachment(conversationId, attachmentId, "thumb");
  if (!signed) return null;
  if (!disk || !path || signed.variant !== "thumb") return signed.url;
  const response = await fetch(signed.url);
  if (!response.ok) return signed.url;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > THUMB_MAX_BYTES) return signed.url;
  await disk.write(path, bytes);
  return path;
}

function load(conversationId: string, attachmentId: string): Promise<void> {
  const inflight = loads.get(attachmentId);
  if (inflight) return inflight;
  const request = tileSource(conversationId, attachmentId)
    .catch(() => null)
    .then((source) => {
      if (loads.get(attachmentId) === request && source) pictures.set(attachmentId, source);
    })
    .finally(() => {
      if (loads.get(attachmentId) !== request) return;
      loads.delete(attachmentId);
      revision += 1;
      for (const listener of listeners) listener();
    });
  loads.set(attachmentId, request);
  return request;
}

/** What an image tile or link-card picture draws: a file on this computer once its small copy is here, else a URL; undefined while loading. */
export function useTileSource(conversationId: string, attachmentId: string | null): string | undefined {
  const available = useSocialAvailable();
  useSyncExternalStore(subscribe, () => revision);
  useEffect(() => {
    if (available && attachmentId && !pictures.has(attachmentId)) void load(conversationId, attachmentId);
  }, [available, conversationId, attachmentId]);
  return available && attachmentId ? (pictures.get(attachmentId) ?? undefined) : undefined;
}