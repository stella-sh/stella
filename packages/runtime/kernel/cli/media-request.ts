import { fetchWithDeadline, REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import { isStandInActive, standInRefusedMessage } from "@stella/contracts/stand-in";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { MediaOperation } from "@stella/contracts/native-api-tools";

export type { MediaOperation };

export type MediaAuth = {
  baseUrl: string;
  authToken: string;
  deviceId?: string;
};

export type MediaHttpResult = { status: number; body: unknown };

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
};

export type LocalFileReader = (filePath: string) => Promise<Uint8Array>;

export const inlineLocalFiles = async (
  value: unknown,
  read: LocalFileReader = readFile,
  cache = new Map<string, Promise<string>>(),
): Promise<unknown> => {
  if (typeof value === "string" && value.startsWith("file://")) {
    let pending = cache.get(value);
    if (!pending) {
      pending = (async () => {
        const filePath = fileURLToPath(value);
        const extension = path.extname(filePath).slice(1).toLowerCase();
        const mimeType = MIME_TYPES[extension] ?? "application/octet-stream";
        return `data:${mimeType};base64,${Buffer.from(await read(filePath)).toString("base64")}`;
      })();
      cache.set(value, pending);
    }
    return await pending;
  }
  if (Array.isArray(value)) {
    return await Promise.all(value.map((entry) => inlineLocalFiles(entry, read, cache)));
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    const resolved = await Promise.all(
      entries.map(async ([key, entry]) => [key, await inlineLocalFiles(entry, read, cache)] as const),
    );
    return Object.fromEntries(resolved);
  }
  return value;
};

const mediaUrl = (baseUrl: string, pathname: string): URL =>
  new URL(pathname, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);

const readBody = async (response: Response): Promise<unknown> => {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    return { error: "The Stella media response was too large." };
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        return { error: "The Stella media response was too large." };
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  const text = Buffer.concat(chunks, total).toString("utf8");
  if (text.length > MAX_RESPONSE_BYTES) {
    return { error: "The Stella media response was too large." };
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { error: text };
  }
};

export const standInMediaRefusal = (operation: MediaOperation): MediaHttpResult | null =>
  operation.op === "generate" && isStandInActive(process.env)
    ? { status: 403, body: { error: standInRefusedMessage("media generation") } }
    : null;

export const sendMediaRequest = async (
  auth: MediaAuth,
  operation: MediaOperation,
  signal?: AbortSignal,
): Promise<MediaHttpResult> => {
  const refused = standInMediaRefusal(operation);
  if (refused) return refused;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.authToken}`,
    ...(auth.deviceId ? { "X-Device-ID": auth.deviceId } : {}),
  };
  let url: URL;
  let init: RequestInit;
  switch (operation.op) {
    case "models":
      url = mediaUrl(auth.baseUrl, "/api/media/v1/models");
      init = { method: "GET", headers };
      break;
    case "job":
      url = mediaUrl(auth.baseUrl, "/api/media/v1/job");
      url.searchParams.set("jobId", operation.jobId);
      init = { method: "GET", headers };
      break;
    case "generate": {
      const body = await inlineLocalFiles(JSON.parse(operation.request) as unknown);
      url = mediaUrl(auth.baseUrl, "/api/media/v1/generate");
      init = {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          ...(operation.idempotencyKey
            ? { "Idempotency-Key": operation.idempotencyKey }
            : {}),
        },
        body: JSON.stringify(body),
      };
      break;
    }
  }
  const response = await fetchWithDeadline(fetch, url.toString(), init, {
    label: `Stella media ${operation.op}`,
    timeoutMs: operation.op === "generate" ? REQUEST_BUDGET_MS.slow : REQUEST_BUDGET_MS.lookup,
    signal,
  });
  return { status: response.status, body: await readBody(response) };
};
