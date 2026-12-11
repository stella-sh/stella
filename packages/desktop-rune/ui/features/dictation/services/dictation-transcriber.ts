import { steadyNow } from "@stella/contracts/server-clock";
import { getAuthToken } from "@/global/auth/services/auth-token";
import { backendUrl } from "@/platform/backend/backend-url";
import {
  fetchWithDeadline,
  transferBudgetMs,
} from "@stella/contracts/request-deadline";
import {
  invalidateOnDeviceDictation,
  localModelDictation,
  onDeviceDictationAvailable,
  transcribeOnDevice,
} from "./on-device-dictation";
import { readBillingAudience } from "@/global/billing/capabilities";

import { reportDictationReady } from "./native-microphone";

export type DictationRoute =
  | "streaming"
  | "managed"
  | "openrouter"
  | "on-device"
  | "needs-key";

type ManagedAvailability = { available: boolean; streaming: boolean };

const TRANSCRIBE_PATH = "/api/dictation/transcribe";
const AVAILABILITY_TTL_MS = 10 * 60_000;
const AVAILABILITY_TIMEOUT_MS = 5_000;

export class DictationRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

let managedAvailability: { value: Promise<ManagedAvailability | null>; at: number } | null = null;
let routeGeneration = 0;
let lastRoute: DictationRoute | null = null;
/** The plan `lastRoute` was chosen for: a free account dictates on this computer, a paid one through Stella. */
let lastRouteAudience: ReturnType<typeof readBillingAudience> = null;

const loadManagedAvailability = (): Promise<ManagedAvailability | null> => {
  if (managedAvailability && steadyNow() - managedAvailability.at < AVAILABILITY_TTL_MS) {
    return managedAvailability.value;
  }
  const entry = {
    value: backendUrl
      ? fetch(`${backendUrl}${TRANSCRIBE_PATH}`, { signal: AbortSignal.timeout(AVAILABILITY_TIMEOUT_MS) })
          .then((response) => (response.ok ? response.json() : null))
          .then((body: { available?: unknown; streaming?: unknown } | null) =>
            typeof body?.available === "boolean"
              ? { available: body.available, streaming: body.streaming === true }
              : null,
          )
          .catch(() => null)
      : Promise.resolve({ available: false, streaming: false }),
    at: steadyNow(),
  };
  managedAvailability = entry;
  void entry.value.then((value) => {
    if (value === null && managedAvailability === entry) managedAvailability = null;
  });
  return entry.value;
};

const hasOpenRouterKey = async (): Promise<boolean> =>
  (await window.desktop?.dictation?.hasOpenRouterKey?.().catch(() => false)) ?? false;

export const cachedDictationRoute = (): DictationRoute | null =>
  lastRoute !== null && lastRouteAudience !== readBillingAudience() ? null : lastRoute;

/**
 * Linux and Windows dictate with Stella's own model on this computer (free, no key; its download may
 * still be under way) unless the account is on a paid plan, which dictates through Stella. Until the
 * plan is known it stays on this computer, so a Free account's speech never goes to the cloud. A key
 * someone added still wins over it. macOS is unchanged: Stella when signed in, then a key, then
 * Apple's speech.
 */
export const resolveDictationRoute = async (): Promise<DictationRoute> => {
  const generation = routeGeneration;
  const audience = readBillingAudience();
  const paid = audience !== null && audience !== "free";
  const token = await getAuthToken().catch(() => null);
  const localModel = process.platform !== "darwin" && !(token && paid) && (await localModelDictation());
  const cloud = token !== null && !localModel;
  const managed = cloud ? await loadManagedAvailability() : null;
  const route: DictationRoute =
    cloud && managed?.streaming
      ? "streaming"
      : cloud && managed?.available !== false
        ? "managed"
        : (await hasOpenRouterKey())
          ? "openrouter"
          : localModel || (await onDeviceDictationAvailable())
            ? "on-device"
            : "needs-key";
  if (generation === routeGeneration) {
    lastRoute = route;
    lastRouteAudience = audience;
    void reportDictationReady(route !== "needs-key");
  }
  return route;
};

export const prewarmDictation = (): void => {
  void resolveDictationRoute().catch(() => undefined);
};

export const invalidateDictationRoute = (): void => {
  routeGeneration += 1;
  lastRoute = null;
  invalidateOnDeviceDictation();
};

/**
 * `recording`: the press's recording id, which its live stream also started with, so a backup transcription of
 * the same audio is paid for once.
 */
const transcribeManaged = async (wav: ArrayBuffer, signal?: AbortSignal, recording?: string): Promise<string> => {
  const token = await getAuthToken();
  if (!token) throw new DictationRequestError("Sign in to Stella to use dictation.", 401);
  const response = await fetchWithDeadline(
    fetch,
    `${backendUrl}${TRANSCRIBE_PATH}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "audio/wav",
        ...(recording ? { "X-Stella-Dictation-Recording": recording } : {}),
      },
      body: wav,
    },
    { label: "dictation", timeoutMs: transferBudgetMs(wav.byteLength), signal },
  );
  const body = (await response.json().catch(() => ({}))) as {
    text?: unknown;
    error?: unknown;
    code?: unknown;
  };
  if (!response.ok) {
    throw new DictationRequestError(
      typeof body.error === "string" ? body.error : `Dictation failed (${response.status}).`,
      response.status,
      typeof body.code === "string" ? body.code : undefined,
    );
  }
  return typeof body.text === "string" ? body.text.trim() : "";
};

const transcribeWithOwnKey = async (wav: ArrayBuffer, signal?: AbortSignal): Promise<string> => {
  const api = window.desktop?.dictation;
  if (!api?.transcribeWithOpenRouter) {
    throw new DictationRequestError("Dictation isn't available in this window.", 503);
  }
  signal?.throwIfAborted();
  const requestId = crypto.randomUUID();
  let rejectAborted: ((reason?: unknown) => void) | null = null;
  const onAbort = () => {
    api.cancelOpenRouter?.({ requestId });
    rejectAborted?.(signal?.reason);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const aborted = new Promise<never>((_, reject) => {
      rejectAborted = reject;
    });
    const { text } = await Promise.race([api.transcribeWithOpenRouter({ requestId, wav }), aborted]);
    return text.trim();
  } finally {
    rejectAborted = null;
    signal?.removeEventListener("abort", onAbort);
  }
};

const transcribeWithFallback = async (
  wav: ArrayBuffer,
  error: unknown,
  signal?: AbortSignal,
): Promise<string> => {
  if (signal?.aborted || !(await onDeviceDictationAvailable())) throw error;
  console.warn("[dictation] transcribing on this Mac instead:", (error as Error)?.message);
  return (await transcribeOnDevice(wav)).text;
};

const spokenWords = (text: string): string =>
  /^\s*(?:[[(][^\])]*[\])][\s.]*)+$/.test(text) ? "" : text;

export const transcribeDictation = async (
  wav: ArrayBuffer,
  signal?: AbortSignal,
  recording?: string,
): Promise<string> => {
  try {
    return spokenWords(await transcribeWithRoute(wav, signal, recording));
  } catch (error) {
    if (cachedDictationRoute() === "on-device") throw error;
    return await transcribeWithFallback(wav, error, signal);
  }
};

const transcribeWithRoute = async (
  wav: ArrayBuffer,
  signal?: AbortSignal,
  recording?: string,
): Promise<string> => {
  const route = cachedDictationRoute() ?? (await resolveDictationRoute());
  if (route === "on-device") return (await transcribeOnDevice(wav)).text;
  if (route === "managed" || route === "streaming") {
    try {
      return await transcribeManaged(wav, signal, recording);
    } catch (error) {
      const unavailable =
        error instanceof DictationRequestError && error.code === "dictation_unavailable";
      if (!unavailable || !(await hasOpenRouterKey())) throw error;
      managedAvailability = null;
      lastRoute = "openrouter";
    }
  }
  return await transcribeWithOwnKey(wav, signal);
};
