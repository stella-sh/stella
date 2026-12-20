import { markStellaGatewayRefusal } from "@stella/contracts/stella-usage-limit";
import { steadyNow } from "@stella/contracts/server-clock";
import {
  GATEWAY_RELAY_CANCEL_PATH,
  GATEWAY_RELAY_PREFIX,
  GATEWAY_REQUEST_ID_HEADER,
  GATEWAY_RESOLVE_PATH,
  GATEWAY_VALIDATED_RELAY_PREFIX,
  gatewayRelayBaseUrl,
  type GatewayModelResolution,
  budgetRequiredMicroCents,
} from "@stella/contracts/gateway/api";
import {
  CAPABILITY_RETRY_DELAYS_MS,
  capabilityRefusalRetryable,
  createGatewaySessionClient,
  dpopHeadersForSessionCapability,
  gatewayDeviceVerificationError,
  gatewayNow,
  GatewaySessionExchangeError,
  isTrialSessionCapability,
  noteGatewayClock,
  trialSignInRequiredResponse,
} from "@stella/runtime/kernel/gateway-session";
import {
  GATEWAY_RELAY_KEEPALIVE_HEADER,
  isKeepaliveRelayPath,
  unwrapRelayKeepalive,
} from "@stella/contracts/gateway/relay-keepalive";
import type { DeviceSigner } from "@stella/node-shared/home/device";
import { fetchWithDeadline, fetchWithInactivity, REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import type { StellaAgentType, StellaGatewayAccess, StellaModelSpec } from "../provider/stella.ts";
import { standInActive, standInStellaSpecs } from "../provider/stand-in.ts";

export type DesktopGatewayOptions = {
  gatewayOrigin: string;
  getAuthToken(): Promise<string | undefined> | string | undefined;
  refreshAuthToken?(): Promise<string | undefined> | string | undefined;
  getDeviceSigner(): Promise<DeviceSigner> | DeviceSigner;
  trialBackendUrl?(): string | null | undefined;
};

const errorCode = async (response: Response): Promise<unknown> => {
  try {
    const payload = (await response.clone().json()) as { error?: { code?: unknown } };
    return payload?.error?.code;
  } catch {
    return undefined;
  }
};

const capabilityExhausted = async (response: Response): Promise<boolean> => {
  if (response.status !== 402 && response.status !== 429) return false;
  const code = await errorCode(response);
  return (
    (response.status === 402 && (code === "budget_exhausted" || code === "usage_limit")) ||
    (response.status === 429 && code === "request_limit")
  );
};

const dpopInvalid = async (response: Response): Promise<boolean> =>
  (response.status === 400 || response.status === 401) && (await errorCode(response)) === "dpop_invalid";

const KEEPALIVE_FAST_SCAN_THRESHOLD_BYTES = 16_384;
// A `"stream": true` member right after `{` or `,`. Inside a JSON string every `"` is escaped, so this
// only matches object members, never prompt text; a nested match only costs a keepalive (the safe side).
const STREAM_TRUE_MEMBER = /[{,]\s*"stream"\s*:\s*true\b/u;

const wantsKeepalive = (request: Request, body: ArrayBuffer | undefined): boolean => {
  if (!body || request.method !== "POST" || !isKeepaliveRelayPath(new URL(request.url).pathname)) return false;
  if (body.byteLength > KEEPALIVE_FAST_SCAN_THRESHOLD_BYTES) {
    // Scan the whole body without JSON.parse: SDKs put `stream` after `messages`, so it sits mid-body,
    // and a streamed reply wrapped in a keepalive envelope arrives only when the model has finished.
    return !STREAM_TRUE_MEMBER.test(new TextDecoder().decode(body));
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { stream?: unknown } | null;
    return parsed?.stream !== true;
  } catch {
    return false;
  }
};

const abortError = (signal: AbortSignal): Error => {
  if (signal.reason instanceof Error) return signal.reason;
  return new DOMException(
    typeof signal.reason === "string" && signal.reason ? signal.reason : "Aborted",
    "AbortError",
  );
};

const raceAbort = <T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> => {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};

export function desktopGatewayAccess(options: DesktopGatewayOptions): StellaGatewayAccess {
  const session = createGatewaySessionClient({
    gatewayOrigin: () => options.gatewayOrigin,
    getAuthToken: options.getAuthToken,
    ...(options.refreshAuthToken ? { refreshAuthToken: options.refreshAuthToken } : {}),
    getDeviceSigner: options.getDeviceSigner,
    ...(options.trialBackendUrl ? { trialBackendUrl: options.trialBackendUrl } : {}),
  });

  const send = async (
    request: Request,
    body: ArrayBuffer | undefined,
    capability: string,
    clockRetried = false,
  ): Promise<Response> => {
    const headers = new Headers(request.headers);
    const requestId = headers.get(GATEWAY_REQUEST_ID_HEADER)?.trim() || crypto.randomUUID();
    headers.set("authorization", `Bearer ${capability}`);
    headers.set(GATEWAY_REQUEST_ID_HEADER, requestId);
    const proof = await raceAbort(
      (async () =>
        await dpopHeadersForSessionCapability({
          signer: await session.getDeviceSigner(),
          capability,
          method: request.method,
          pathname: new URL(request.url).pathname,
          requestId,
          now: gatewayNow(request.url),
        }))(),
      request.signal,
    );
    for (const [name, value] of Object.entries(proof)) headers.set(name, value);
    if (wantsKeepalive(request, body)) headers.set(GATEWAY_RELAY_KEEPALIVE_HEADER, "1");
    const sentAt = steadyNow();
    const response = await fetchWithInactivity(
      fetch,
      request.url,
      { method: request.method, headers, body },
      { label: "Stella model gateway", idleMs: REQUEST_BUDGET_MS.streamIdle, signal: request.signal },
    );
    const clockMoved = noteGatewayClock(request.url, response, sentAt, steadyNow());
    const unwrapped = await unwrapRelayKeepalive(response);
    if (await dpopInvalid(unwrapped)) {
      if (clockMoved && !clockRetried) return send(request, body, capability, true);
      throw gatewayDeviceVerificationError(request.url);
    }
    return unwrapped;
  };

  /**
   * The app gave up on a model call it still had in flight (the user stopped the reply, a helper was stopped
   * with the chat, a run was replaced): tell the gateway, so the call stops and is charged only for what it
   * used. Request ids are made fresh for every call and never reused once the caller has gone, so nothing can
   * collect that reply any more. A dropped connection aborts nothing and sends no cancel: the call runs on.
   */
  const sendCancel = async (url: string, requestId: string): Promise<void> => {
    const target = new URL(GATEWAY_RELAY_CANCEL_PATH, url).toString();
    for (const delayMs of [0, 500, 2_000]) {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      try {
        const capability = await session.getCapability();
        if (!capability) return;
        const headers = new Headers({ authorization: `Bearer ${capability}` });
        headers.set(GATEWAY_REQUEST_ID_HEADER, requestId);
        const proof = await dpopHeadersForSessionCapability({
          signer: await session.getDeviceSigner(),
          capability,
          method: "POST",
          pathname: GATEWAY_RELAY_CANCEL_PATH,
          requestId,
          now: gatewayNow(target),
        });
        for (const [name, value] of Object.entries(proof)) headers.set(name, value);
        const response = await fetchWithDeadline(fetch, target, { method: "POST", headers }, {
          label: "Stella model gateway cancel",
          timeoutMs: REQUEST_BUDGET_MS.lookup,
        });
        void response.body?.cancel().catch(() => undefined);
        // Done, or a gateway without the route (older) or a capability that can't cancel: nothing to retry.
        if (response.status < 500 && response.status !== 429) return;
      } catch {
        // Try again below.
      }
    }
  };

  const isRelayCall = (request: Request): boolean => {
    const { pathname } = new URL(request.url);
    return (
      request.method === "POST" &&
      (pathname.startsWith(`${GATEWAY_RELAY_PREFIX}/`) || pathname.startsWith(`${GATEWAY_VALIDATED_RELAY_PREFIX}/`))
    );
  };

  /** Sends a cancel if the caller aborts before the reply has fully arrived. */
  const cancelOnAbort = async (request: Request, call: () => Promise<Response>): Promise<Response> => {
    const signal = request.signal;
    const requestId = request.headers.get(GATEWAY_REQUEST_ID_HEADER)?.trim();
    if (!requestId || !isRelayCall(request)) return call();
    let finished = false;
    const onAbort = (): void => {
      if (!finished) void sendCancel(request.url, requestId);
    };
    const done = (): void => {
      finished = true;
      signal.removeEventListener("abort", onAbort);
    };
    if (signal.aborted) return call();
    signal.addEventListener("abort", onAbort, { once: true });
    let response: Response;
    try {
      response = await call();
    } catch (error) {
      // An abort already sent its cancel; any other failure (a dropped connection) leaves the call running.
      done();
      throw error;
    }
    if (!response.body) {
      done();
      return response;
    }
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({ flush: done }),
    );
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };

  const relayFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const given = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    // One request id for every send of this call (capability refreshes included), so a cancel names them all.
    const idHeaders = new Headers(given.headers);
    if (!idHeaders.get(GATEWAY_REQUEST_ID_HEADER)?.trim()) idHeaders.set(GATEWAY_REQUEST_ID_HEADER, crypto.randomUUID());
    const request = new Request(given, { headers: idHeaders });
    return cancelOnAbort(request, () => relayCall(request));
  };

  const relayCall = async (request: Request): Promise<Response> => {
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    const bearer = request.headers.get("authorization")?.replace(/^bearer\s+/i, "").trim();
    const capability = bearer || (await raceAbort(session.getCapability(), request.signal));
    if (!capability) throw new Error("Stella is not signed in.");
    const response = await send(request, body, capability);
    if (!(await capabilityExhausted(response)) && response.status !== 401) return response;
    const trial = isTrialSessionCapability(capability);
    let fresh: string | undefined;
    try {
      let required: number | undefined;
      if (response.status === 402) {
        required = budgetRequiredMicroCents(await response.clone().json().catch(() => null));
      }
      fresh = (
        await raceAbort(
          session.refreshCapability(capability, required === undefined ? {} : { minimumMicroCents: required }),
          request.signal,
        )
      )?.trim();
    } catch (error) {
      if (trial && error instanceof GatewaySessionExchangeError && error.code === "sign_in_required") {
        return trialSignInRequiredResponse();
      }
      throw error;
    }
    if (!fresh) return response;
    let current = fresh;
    let retried = await send(request, body, current);
    if (trial) return (await capabilityExhausted(retried)) ? trialSignInRequiredResponse() : retried;
    for (const delayMs of CAPABILITY_RETRY_DELAYS_MS) {
      if (!(await capabilityRefusalRetryable(retried))) break;
      await raceAbort(new Promise<void>((resolve) => setTimeout(resolve, delayMs)), request.signal);
      const required =
        retried.status === 402 ? budgetRequiredMicroCents(await retried.clone().json().catch(() => null)) : undefined;
      const next = (
        await raceAbort(
          session.refreshCapability(current, required === undefined ? {} : { minimumMicroCents: required }),
          request.signal,
        )
      )?.trim();
      if (!next) break;
      current = next;
      retried = await send(request, body, current);
    }
    return retried;
  };

  return {
    relayBaseUrl: gatewayRelayBaseUrl(options.gatewayOrigin),
    capability: async (signal) => {
      const capability = await raceAbort(session.getCapability(), signal);
      if (!capability) throw new Error("Stella is not signed in.");
      return capability;
    },
    fetch: async (input, init) =>
      markStellaGatewayRefusal(
        await relayFetch(input, init),
        typeof input === "string" || input instanceof URL ? input.toString() : input.url,
      ),
  };
}

const MODEL_RESOLVE_CACHE_TTL_MS = 5 * 60_000;
const modelResolveCache = new Map<string, { spec: StellaModelSpec; expiresAt: number }>();

export async function resolveStellaModels(
  access: StellaGatewayAccess,
  gatewayOrigin: string,
  alias: string,
  agentTypes: readonly StellaAgentType[],
): Promise<StellaModelSpec[]> {
  if (standInActive()) return standInStellaSpecs(alias, agentTypes);
  const origin = gatewayOrigin.replace(/\/+$/, "");
  const now = Date.now();
  return Promise.all(
    agentTypes.map(async (agentType) => {
      const cacheKey = `${origin}\0${alias}\0${agentType}`;
      const cached = modelResolveCache.get(cacheKey);
      if (cached && cached.expiresAt > now) return cached.spec;
      // The session comes first, outside the lookup's own deadline: through a short outage it waits out its own
      // window, which the 15 s lookup budget would otherwise cut short on a new install's first message.
      await access.capability(new AbortController().signal);
      const response = await fetchWithDeadline(
        (url, init) => access.fetch(url, init),
        `${origin}${GATEWAY_RESOLVE_PATH}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ model: alias, agentType }),
        },
        { label: `Resolving ${alias}`, timeoutMs: REQUEST_BUDGET_MS.lookup },
      );
      if (!response.ok) {
        throw new Error(`Stella gateway could not resolve ${alias} for ${agentType}: ${response.status} ${await response.text()}`);
      }
      const resolution = (await response.json()) as GatewayModelResolution;
      const spec: StellaModelSpec = {
        agentType,
        alias,
        protocol: resolution.protocol,
        reasoning: resolution.reasoning,
        supportsImages: resolution.supportsImages,
        ...(resolution.contextWindow !== undefined ? { contextWindow: resolution.contextWindow } : {}),
        ...(resolution.maxOutputTokens !== undefined ? { maxOutputTokens: resolution.maxOutputTokens } : {}),
      };
      modelResolveCache.set(cacheKey, { spec, expiresAt: Date.now() + MODEL_RESOLVE_CACHE_TTL_MS });
      return spec;
    }),
  );
}
