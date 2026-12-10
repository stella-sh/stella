import {
  VIEW_ASK_IMAGE_LIMITS,
  VIEW_ASK_LIMITS,
  VIEW_ASK_MAX_BODY_BYTES,
  VIEW_ASK_OWN_AI_REASON,
  VIEW_ASK_PATH,
  viewDrivePath,
  type ViewAskEvent,
} from "@stella/contracts/backend/views";
import { DRIVE_LINK_SCHEME, driveLinkPath } from "@stella/contracts/cloud-world-paths";
import { readJsonObject } from "./body.js";
import { requireCaller } from "./caller.js";
import { fail, failRpcError } from "./response.js";
import { relayViewFetchBytes } from "./view-fetch.js";
import { RpcError, toBackendError } from "../owner-store/errors.js";
import { runViewAskModel, type ViewAskGrant } from "../owner-store/domains/views.js";
import { ownerGeneration, voiceInternal } from "../voice/routes.js";

type AskEnv = Cloudflare.Env & Partial<Record<"CLOUD_BUILDER_PUBLIC_URL" | "MODEL_GATEWAY_URL" | "STELLA_AUTH_URL", string>>;

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const hostOf = (value: string | undefined): string | null => {
  try {
    return value ? new URL(value).hostname.toLowerCase() : null;
  } catch {
    return null;
  }
};

const sniff = (bytes: Uint8Array): string | null => {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
};

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
};

const base64Bytes = (base64: string): number => {
  const clean = base64.replace(/\s+/gu, "");
  return Math.floor((clean.length * 3) / 4) - (clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0);
};

type AskImage = { data: string; mimeType: string };

async function readImages(
  raw: unknown,
  env: AskEnv,
  call: <T>(name: string, args: unknown) => Promise<T>,
): Promise<AskImage[]> {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new RpcError("BAD_REQUEST", "images must be a list.");
  if (raw.length > VIEW_ASK_IMAGE_LIMITS.maxImages) throw new RpcError("BAD_REQUEST", `ask looks at up to ${VIEW_ASK_IMAGE_LIMITS.maxImages} images at once.`);
  const ownHosts = [env.CLOUD_BUILDER_PUBLIC_URL, env.MODEL_GATEWAY_URL, env.STELLA_AUTH_URL].map(hostOf).filter((host): host is string => Boolean(host));
  const tooBig = () => new RpcError("BAD_REQUEST", `ask takes images up to ${VIEW_ASK_IMAGE_LIMITS.maxImageBytes / 1024 / 1024} MB.`);
  const fromBytes = (bytes: Uint8Array, declared: string | undefined, where: string): AskImage => {
    if (bytes.byteLength > VIEW_ASK_IMAGE_LIMITS.maxImageBytes) throw tooBig();
    const type = sniff(bytes) ?? (declared && IMAGE_TYPES.has(declared) ? declared : null);
    if (!type) throw new RpcError("BAD_REQUEST", `${where} isn't a PNG, JPEG, GIF or WebP image.`);
    return { data: toBase64(bytes), mimeType: type };
  };
  const images = await Promise.all(
    raw.map(async (entry, index): Promise<AskImage> => {
      const where = `Image ${index + 1}`;
      if (!entry || typeof entry !== "object") throw new RpcError("BAD_REQUEST", `${where} must be { data, mimeType } or { url }.`);
      const image = entry as Record<string, unknown>;
      if (typeof image.data === "string") {
        const type = typeof image.mimeType === "string" ? image.mimeType.toLowerCase() : "";
        if (!IMAGE_TYPES.has(type)) throw new RpcError("BAD_REQUEST", `${where} isn't a PNG, JPEG, GIF or WebP image.`);
        if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(image.data)) throw new RpcError("BAD_REQUEST", `${where} isn't base64.`);
        if (base64Bytes(image.data) > VIEW_ASK_IMAGE_LIMITS.maxImageBytes) throw tooBig();
        return { data: image.data, mimeType: type };
      }
      if (typeof image.url !== "string") throw new RpcError("BAD_REQUEST", `${where} must be { data, mimeType } or { url }.`);
      const url = image.url.trim();
      if (url.toLowerCase().startsWith(DRIVE_LINK_SCHEME)) {
        const linked = driveLinkPath(url);
        const path = linked ? viewDrivePath(linked) : null;
        if (!path) throw new RpcError("BAD_REQUEST", `${where} isn't a file a view kept: ask reads Drive images in Views/ only.`);
        const file = await call<{ sizeBytes?: number; contentType?: string; bytes: Uint8Array }>("drive.turnRead", { path, length: VIEW_ASK_IMAGE_LIMITS.maxImageBytes });
        if (typeof file.sizeBytes === "number" && file.sizeBytes > VIEW_ASK_IMAGE_LIMITS.maxImageBytes) throw tooBig();
        return fromBytes(new Uint8Array(file.bytes), file.contentType?.split(";")[0]?.trim().toLowerCase(), where);
      }
      await call("views.reserveAskFetch", {});
      const fetched = await relayViewFetchBytes({ url }, { ownHosts }, VIEW_ASK_IMAGE_LIMITS.maxImageBytes);
      if (fetched.status < 200 || fetched.status >= 300) throw new RpcError("BAD_REQUEST", `${where} couldn't be read (${new URL(fetched.url).host} answered ${fetched.status}).`);
      return fromBytes(fetched.bytes, fetched.headers["content-type"]?.split(";")[0]?.trim().toLowerCase(), where);
    }),
  );
  const total = images.reduce((sum, image) => sum + base64Bytes(image.data), 0);
  if (total > VIEW_ASK_IMAGE_LIMITS.maxTotalBytes) throw new RpcError("BAD_REQUEST", `ask takes up to ${VIEW_ASK_IMAGE_LIMITS.maxTotalBytes / 1024 / 1024} MB of images at once.`);
  return images;
}

export const handleViewAskRoute = async (request: Request, env: AskEnv): Promise<Response | null> => {
  if (new URL(request.url).pathname !== VIEW_ASK_PATH) return null;
  if (request.method !== "POST") return fail(405, "Method not allowed.");
  const verified = await requireCaller(request, env);
  if (!verified.ok) return failRpcError(verified.error);
  const body = await readJsonObject(request, VIEW_ASK_MAX_BODY_BYTES);
  if (!body.ok) return fail(body.status, body.status === 413 ? "That ask is too big: send smaller images." : body.error);
  const prompt = typeof body.value.prompt === "string" ? body.value.prompt.trim() : "";
  const system = typeof body.value.system === "string" ? body.value.system.trim() : "";
  if (!prompt) return fail(400, "ask needs a prompt.");
  if (prompt.length > VIEW_ASK_LIMITS.maxPromptChars) return fail(400, `ask takes up to ${VIEW_ASK_LIMITS.maxPromptChars / 1000}k characters of prompt.`);
  if (system.length > VIEW_ASK_LIMITS.maxSystemChars) return fail(400, `ask takes up to ${VIEW_ASK_LIMITS.maxSystemChars / 1000}k characters of system prompt.`);

  const ownerId = verified.caller.ownerId;
  let grant: ViewAskGrant;
  let images: AskImage[];
  try {
    const generation = await ownerGeneration(env, ownerId);
    const call = <T>(name: string, args: unknown) => voiceInternal<T>(env, ownerId, generation, name, args);
    images = await readImages(body.value.images, env, call);
    grant = await call<ViewAskGrant>("views.askGrant", {});
  } catch (error) {
    const failure = toBackendError(error);
    // Nothing connected that can answer: the usage-limit shape (402, code/reason/cause) with a message an App shows as is.
    if (failure.reason === VIEW_ASK_OWN_AI_REASON) {
      return fail(402, failure.message, { code: "usage_limit", reason: "free_allowance", cause: VIEW_ASK_OWN_AI_REASON });
    }
    return failure.code === "NOT_FOUND" ? fail(400, failure.message, { code: failure.code }) : failRpcError(failure);
  }

  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const send = (event: ViewAskEvent) => writer.write(encoder.encode(`${JSON.stringify(event)}\n`)).catch(() => undefined);
  const started = Date.now();
  const run = (async () => {
    try {
      const answer = await runViewAskModel(env, grant, { prompt, ...(system ? { system } : {}), ...(images.length ? { images } : {}) }, (delta) => void send({ t: "delta", d: delta }));
      await send({ t: "done", text: answer.text, model: answer.model });
      console.log(JSON.stringify({ event: "view_ask", owner: ownerId, images: images.length, chars: answer.text.length, ms: Date.now() - started }));
    } catch (error) {
      const failure = toBackendError(error);
      await send({ t: "error", code: failure.code, message: failure.message, ...(failure.reason ? { reason: failure.reason } : {}) });
      console.log(JSON.stringify({ event: "view_ask_failed", owner: ownerId, code: failure.code, message: failure.message.slice(0, 200), ms: Date.now() - started }));
    } finally {
      await writer.close().catch(() => undefined);
    }
  })();
  void run;
  return new Response(readable, {
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
};
