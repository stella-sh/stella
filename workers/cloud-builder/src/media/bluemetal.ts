import { MediaProviderError, type ProviderOutcome } from "./provider.js";

/**
 * BlueMetal (bluemetal.ai), Stella's music source. Stella calls it under one
 * service account (`BLUEMETAL_API_KEY`); every request carries the job id as
 * its Idempotency-Key, so a submit whose answer was lost can be sent again and
 * returns the same song instead of a second one.
 */
const API_BASE = "https://api.bluemetal.ai";
const TIMEOUT_MS = 30_000;
const MAX_SKEW_SECONDS = 300;
export const BLUEMETAL_WEBHOOK_PATH = "/api/media/v1/webhooks/bluemetal";
const PROMPT_MAX = 2_000;

type BlueMetalGeneration = {
  id?: unknown;
  status?: unknown;
  audio?: { url?: unknown; format?: unknown; duration?: unknown; bytes?: unknown; sample_rate?: unknown } | null;
  usage?: { audio_seconds?: unknown; amount_usd?: unknown } | null;
  error?: { code?: unknown; message?: unknown } | null;
};

const headers = (apiKey: string, idempotencyKey?: string) => ({
  authorization: `Bearer ${apiKey}`,
  "content-type": "application/json",
  accept: "application/json",
  ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
});

const readJson = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
};

const errorOf = (data: unknown): { message?: string; code?: string; type?: string } => {
  const error = data && typeof data === "object" ? (data as { error?: unknown }).error : undefined;
  if (!error || typeof error !== "object") return {};
  const record = error as Record<string, unknown>;
  return {
    ...(typeof record.message === "string" ? { message: record.message } : {}),
    ...(typeof record.code === "string" ? { code: record.code } : {}),
    ...(typeof record.type === "string" ? { type: record.type } : {}),
  };
};

const MIME: Record<string, string> = { mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac" };

/** A finished generation as a media result: the song under `audio`, as Stella saves and charges by. */
export const bluemetalPayload = (generation: BlueMetalGeneration): Record<string, unknown> | null => {
  const audio = generation.audio;
  if (!audio || typeof audio.url !== "string" || !audio.url) return null;
  const format = typeof audio.format === "string" ? audio.format : "mp3";
  const id = typeof generation.id === "string" ? generation.id : "song";
  return {
    audio: {
      url: audio.url,
      content_type: MIME[format] ?? "audio/mpeg",
      file_name: `${id}.${format}`,
      ...(typeof audio.duration === "number" ? { duration: audio.duration } : {}),
      ...(typeof audio.bytes === "number" ? { file_size: audio.bytes } : {}),
      ...(typeof audio.sample_rate === "number" ? { sample_rate: audio.sample_rate } : {}),
    },
    ...(typeof generation.id === "string" ? { generation_id: generation.id } : {}),
  };
};

/** Where a generation stands, in the shape every media provider reports. */
export const bluemetalOutcome = (generation: BlueMetalGeneration): ProviderOutcome => {
  const status = typeof generation.status === "string" ? generation.status : "";
  if (status === "succeeded") {
    const payload = bluemetalPayload(generation);
    return payload
      ? { state: "succeeded", payload }
      : { state: "failed", message: "BlueMetal finished without a song.", code: "artifact_missing" };
  }
  if (status === "failed" || status === "canceled") {
    const error = generation.error ?? {};
    return {
      state: "failed",
      message:
        typeof error.message === "string" && error.message
          ? error.message
          : status === "canceled"
            ? "The song was canceled."
            : "The song could not be made.",
      ...(typeof error.code === "string" ? { code: error.code } : status === "canceled" ? { code: "canceled" } : {}),
    };
  }
  return { state: "pending", running: status === "running" };
};

/** BlueMetal reads one prompt (genre, mood, instruments, any exact lyrics); everything else is its own. */
const bluemetalBody = (input: Record<string, unknown>, webhookUrl: string | null) => {
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw new MediaProviderError("prompt: describe the song.", true, "invalid_request");
  if (prompt.length > PROMPT_MAX) {
    throw new MediaProviderError(`prompt: at most ${PROMPT_MAX} characters.`, true, "invalid_request");
  }
  const seed = typeof input.seed === "number" && Number.isSafeInteger(input.seed) && input.seed >= 0 ? input.seed : undefined;
  return {
    prompt,
    format: "mp3",
    mode: "async",
    ...(seed !== undefined ? { seed } : {}),
    ...(webhookUrl ? { webhook_url: webhookUrl } : {}),
  };
};

export const submitBlueMetal = async (args: {
  apiKey: string;
  jobId: string;
  input: Record<string, unknown>;
  webhookUrl: string | null;
}): Promise<{ requestId: string; status: string }> => {
  const response = await fetch(`${API_BASE}/v1/music/generations`, {
    method: "POST",
    headers: headers(args.apiKey, args.jobId),
    body: JSON.stringify(bluemetalBody(args.input, args.webhookUrl)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await readJson(response);
  if (!response.ok) {
    const error = errorOf(data);
    // 429 (too many in flight) and 503 (no GPU free) were refused outright: nothing runs, so the job
    // ends now and the caller tries again. A 5xx may have been accepted; the idempotent resubmit settles it.
    const busy = response.status === 429 || response.status === 503;
    const definitive = busy || (response.status >= 400 && response.status < 500);
    throw new MediaProviderError(
      busy
        ? "Music is busy right now. Try again in a moment."
        : response.status === 401 || response.status === 402
          ? "Music generation is unavailable right now."
          : error.message || `BlueMetal refused the request (${response.status}).`,
      definitive,
      busy ? "busy" : error.code || error.type,
    );
  }
  const generation = (data ?? {}) as BlueMetalGeneration;
  if (typeof generation.id !== "string" || !generation.id) {
    throw new MediaProviderError("BlueMetal accepted the request without an id.", false);
  }
  return {
    requestId: generation.id,
    status: generation.status === "running" ? "IN_PROGRESS" : generation.status === "succeeded" ? "COMPLETED" : "IN_QUEUE",
  };
};

export const pollBlueMetal = async (apiKey: string, requestId: string): Promise<ProviderOutcome> => {
  const response = await fetch(`${API_BASE}/v1/music/generations/${encodeURIComponent(requestId)}`, {
    headers: headers(apiKey),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await readJson(response);
  if (response.status === 404) return { state: "failed", message: "BlueMetal has no record of this song.", code: "not_found" };
  if (!response.ok) throw new Error(`BlueMetal status returned ${response.status}.`);
  return bluemetalOutcome((data ?? {}) as BlueMetalGeneration);
};

// A running song can't be stopped (409); it finishes, and like any late result it settles at its real cost.
export const cancelBlueMetal = async (apiKey: string, requestId: string): Promise<void> => {
  const response = await fetch(`${API_BASE}/v1/music/generations/${encodeURIComponent(requestId)}/cancel`, {
    method: "POST",
    headers: headers(apiKey),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok && response.status !== 404 && response.status !== 409) {
    throw new Error(`BlueMetal cancel returned ${response.status}.`);
  }
};

const encoder = new TextEncoder();

const hmacHex = async (secret: string, message: string): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** `bluemetal-signature: t=<unix>,v1=<hex hmac_sha256(t + "." + body)>` under the account's webhook secret. */
export const verifyBlueMetalSignature = async (
  headerValue: string | null,
  rawBody: string,
  secret: string,
  now: number,
): Promise<boolean> => {
  if (!headerValue) return false;
  const parts = new Map<string, string[]>();
  for (const part of headerValue.split(",")) {
    const at = part.indexOf("=");
    if (at <= 0) continue;
    const name = part.slice(0, at).trim();
    parts.set(name, [...(parts.get(name) ?? []), part.slice(at + 1).trim()]);
  }
  const timestamp = Number.parseInt(parts.get("t")?.[0] ?? "", 10);
  if (!Number.isFinite(timestamp) || Math.abs(Math.floor(now / 1000) - timestamp) > MAX_SKEW_SECONDS) return false;
  const expected = await hmacHex(secret, `${timestamp}.${rawBody}`);
  let matched = false;
  for (const candidate of parts.get("v1") ?? []) {
    if (candidate.length !== expected.length) continue;
    let diff = 0;
    for (let index = 0; index < expected.length; index += 1) diff |= candidate.charCodeAt(index) ^ expected.charCodeAt(index);
    if (diff === 0) matched = true;
  }
  return matched;
};
