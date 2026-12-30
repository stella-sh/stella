import { steadyNow } from "@stella/contracts/server-clock";
import { translateNow } from "@/shared/i18n";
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

export const resolveDictationRoute = async (): Promise<DictationRoute> => {
  const generation = routeGeneration;
  const audience = readBillingAudience();
  const paid = audience !== null && audience !== "free";
  const token = await getAuthToken().catch(() => null);
  // Keep the existing signed-in cloud preference, including on macOS.
  const preferCloud = token && (paid || process.platform === "darwin");
  const localModel = !preferCloud && (await localModelDictation());
  const cloud = token !== null && !localModel;
  const managed = cloud ? await loadManagedAvailability() : null;
  const route: DictationRoute =
    cloud && managed?.streaming
      ? "streaming"
      : cloud && managed?.available !== false
        ? "managed"
        : (await hasOpenRouterKey())
          ? "openrouter"
          : localModel || (await localModelDictation())
            ? "on-device"
            : "needs-key";
  const ready = route === "on-device" ? await onDeviceDictationAvailable() : route !== "needs-key";
  if (generation === routeGeneration) {
    lastRoute = route;
    lastRouteAudience = audience;
    void reportDictationReady(ready);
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

const transcribeManaged = async (wav: ArrayBuffer, signal?: AbortSignal, recording?: string): Promise<string> => {
  const token = await getAuthToken();
  if (!token) throw new DictationRequestError(translateNow("features.dictation.errors.signInRequired"), 401);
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
      typeof body.error === "string" ? body.error : translateNow("features.dictation.errors.failedStatus", { status: response.status }),
      response.status,
      typeof body.code === "string" ? body.code : undefined,
    );
  }
  return typeof body.text === "string" ? body.text.trim() : "";
};

const transcribeWithOwnKey = async (wav: ArrayBuffer, signal?: AbortSignal): Promise<string> => {
  const api = window.desktop?.dictation;
  if (!api?.transcribeWithOpenRouter) {
    throw new DictationRequestError(translateNow("features.dictation.errors.unavailableHere"), 503);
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
  console.warn("[dictation] transcribing on this computer instead:", (error as Error)?.message);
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
