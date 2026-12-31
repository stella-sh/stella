import { markStellaGatewayRefusal } from "@stella/contracts/stella-usage-limit";
import { steadyNow } from "@stella/contracts/server-clock";
import {
  GATEWAY_CALL_ALIVE_HEADER,
  GATEWAY_RELAY_CANCEL_PATH,
  GATEWAY_RELAY_PREFIX,
  GATEWAY_REQUEST_ID_HEADER,
  GATEWAY_RESOLVE_PATH,
  GATEWAY_UPSTREAM_MAX_DURATION_MS,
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
  /** The account is known, but the server ended its session. What runs for it waits until it is signed in again. */
  signInMissing?(): boolean;
};

const SIGN_IN_AGAIN_POLL_MS = 1_000;

class NotSignedInError extends Error {
  constructor() {
    super("Stella is not signed in.");
  }
}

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
// only matches object members, never prompt text. Check nested matches before opting out of recovery.
const STREAM_TRUE_MEMBER = /[{,]\s*"stream"\s*:\s*true\b/u;

const wantsKeepalive = (request: Request, body: ArrayBuffer | undefined): boolean => {
  if (!body || request.method !== "POST" || !isKeepaliveRelayPath(new URL(request.url).pathname)) return false;
  const text = new TextDecoder().decode(body);
  if (body.byteLength > KEEPALIVE_FAST_SCAN_THRESHOLD_BYTES && !STREAM_TRUE_MEMBER.test(text)) return true;
  try {
    const parsed = JSON.parse(text) as { stream?: unknown } | null;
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

/** How long a call whose connection broke is remembered for the agent's retry of it. */
const DROPPED_CALL_MEMORY_MS = 5 * 60_000;
const DROPPED_CALLS_MAX = 16;
const RECONNECT_WINDOW_MS = 3 * 60_000;
/** Waits between sends while a dropped call is still running at the gateway. */
const DROPPED_CALL_WAITS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

export function desktopGatewayAccess(options: DesktopGatewayOptions): StellaGatewayAccess {
  const session = createGatewaySessionClient({
    gatewayOrigin: () => options.gatewayOrigin,
    getAuthToken: options.getAuthToken,
    ...(options.refreshAuthToken ? { refreshAuthToken: options.refreshAuthToken } : {}),
    getDeviceSigner: options.getDeviceSigner,
    ...(options.trialBackendUrl ? { trialBackendUrl: options.trialBackendUrl } : {}),
  });

  const sendOnce = async (
    request: Request,
    body: ArrayBuffer | undefined,
    capability: string,
    buffered: boolean,
    reconnect: boolean,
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
    if (buffered) headers.set(GATEWAY_RELAY_KEEPALIVE_HEADER, "1");
    const sentAt = steadyNow();
    let response: Response | undefined;
    let unwrapped: Response;
    try {
      response = await fetchWithInactivity(
        fetch,
        request.url,
        { method: request.method, headers, body, ...(reconnect ? { keepalive: false } : {}) },
        { label: "Stella model gateway", idleMs: REQUEST_BUDGET_MS.streamIdle, signal: request.signal },
      );
      unwrapped = await unwrapRelayKeepalive(response);
      if (buffered && unwrapped === response && response.body) {
        unwrapped = new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
      }
    } catch (error) {
      // No answer came back (or it broke off): the call may still be running at the gateway.
      if (!request.signal.aborted && typeof error === "object" && error !== null) brokenConnections.set(error, response ? "body" : "headers");
      throw error;
    }
    const clockMoved = noteGatewayClock(request.url, response, sentAt, steadyNow());
    if (await dpopInvalid(unwrapped)) {
      if (clockMoved && !clockRetried) return sendOnce(request, body, capability, buffered, reconnect, true);
      throw gatewayDeviceVerificationError(request.url);
    }
    return unwrapped;
  };

  // A relay reservation belongs to (capability, request id). Never refresh either
  // while collecting: even the same transcript can be a different paid call.
  const send = async (request: Request, body: ArrayBuffer | undefined, capability: string): Promise<Response> => {
    if (!bufferedCalls.has(request)) return sendOnce(request, body, capability, false, false);
    let interruptedAt: number | undefined;
    let partial = false;
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await sendOnce(request, body, capability, true, attempt > 0);
        if (attempt === 0 || response.ok || response.status === 410) return response;
        void response.body?.cancel().catch(() => undefined);
        if (response.status !== 409 && response.status !== 429 && response.status < 500) break;
      } catch (error) {
        if (request.signal.aborted) throw abortError(request.signal);
        const phase = typeof error === "object" && error !== null ? brokenConnections.get(error) : undefined;
        if (!phase || (error instanceof Error && /certificate|self.signed|invalid url/i.test(error.message))) {
          if (attempt === 0) throw error;
          break;
        }
        partial ||= phase === "body";
      }
      interruptedAt ??= steadyNow();
      const delay = DROPPED_CALL_WAITS_MS[Math.min(attempt, DROPPED_CALL_WAITS_MS.length - 1)]!;
      if (steadyNow() - interruptedAt + delay > RECONNECT_WINDOW_MS) break;
      await raceAbort(new Promise<void>((resolve) => setTimeout(resolve, delay)), request.signal);
    }
    // A transport exception here would make the SDK start a fresh generation.
    const message = partial
      ? "The Stella model gateway reply was interrupted (unexpected EOF). Stella couldn't retrieve it."
      : "The Stella model gateway didn't answer before the premature close of the connection. Stella couldn't retrieve this reply.";
    return Response.json({ error: { message } }, { status: 410 });
  };

  /**
   * The app gave up on a model call it still had in flight (the user stopped the reply, a helper was stopped
   * with the chat, a run was replaced): tell the gateway, so the call stops and is charged only for what it
   * used. A stopped call's id is never sent again, so nothing could collect that reply any more. A dropped
   * connection aborts nothing and sends no cancel: the call runs on, and the agent's retry collects it.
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
  const cancelOnAbort = async (
    request: Request,
    call: () => Promise<Response>,
    laterIds: () => readonly string[] = () => [],
  ): Promise<Response> => {
    const signal = request.signal;
    const requestId = request.headers.get(GATEWAY_REQUEST_ID_HEADER)?.trim();
    if (!requestId || !isRelayCall(request)) return call();
    let finished = false;
    const cancelled = new Set<string>();
    // Runs for the abort event and for the failure it causes: each id is cancelled once.
    const onAbort = (): void => {
      if (finished) return;
      for (const id of [requestId, ...laterIds()]) {
        if (cancelled.has(id)) continue;
        cancelled.add(id);
        void sendCancel(request.url, id);
      }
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
      // A Stop cancels (here too, in case the failure came before its abort event); any other failure (a
      // dropped connection) leaves the call running.
      if (signal.aborted) onAbort();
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

  /**
   * A model call whose connection broke before its reply arrived runs on at the gateway, which keeps the reply
   * under the call's request id. The agent then retries the same request: sent under the same id, it collects
   * that reply (waiting while the gateway says the call is running) instead of starting a second call that is
   * paid for too.
   * Only a broken connection is remembered. Any answer from the gateway, a refusal or error included, forgets
   * it, so such a retry gets a new id; a Stop cancels the call instead.
   */
  const dropped = new Map<string, { requestId: string; at: number }>();
  const bufferedCalls = new WeakSet<Request>();
  const brokenConnections = new WeakMap<object, "headers" | "body">();

  const droppedKey = async (url: string, body: ArrayBuffer): Promise<string> => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
    return `${new URL(url).pathname} ${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  };

  const watchReply = (response: Response, signal: AbortSignal, arrived: () => void, broke: () => void): Response => {
    if (!response.body) {
      arrived();
      return response;
    }
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            arrived();
            controller.close();
          } else {
            controller.enqueue(chunk.value);
          }
        } catch (error) {
          if (!signal.aborted) broke();
          controller.error(error);
        }
      },
      cancel: async (reason) => {
        await reader.cancel(reason);
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };

  /**
   * Sends a dropped call again under its id until the gateway has its reply, waiting only while the gateway
   * says the call is running now. A gateway that can't say so (an older one), or a call that died with its
   * gateway object, gets the request again under a new id, as a new call.
   */
  const collectDropped = async (fresh: (requestId?: string) => Request): Promise<Response> => {
    const startedAt = steadyNow();
    for (let wait = 0; ; wait++) {
      const request = fresh();
      const response = await relayCall(request);
      if (response.status !== 409) return response;
      void response.body?.cancel().catch(() => undefined);
      if (response.headers.get(GATEWAY_CALL_ALIVE_HEADER) !== "1") return relayCall(fresh(crypto.randomUUID()));
      if (steadyNow() - startedAt > GATEWAY_UPSTREAM_MAX_DURATION_MS) return relayCall(fresh(crypto.randomUUID()));
      const delayMs = DROPPED_CALL_WAITS_MS[Math.min(wait, DROPPED_CALL_WAITS_MS.length - 1)]!;
      await raceAbort(new Promise<void>((resolve) => setTimeout(resolve, delayMs)), request.signal);
    }
  };

  const signedInAgain = async (signal?: AbortSignal | null): Promise<void> => {
    while (options.signInMissing?.()) await raceAbort(new Promise<void>((resolve) => setTimeout(resolve, SIGN_IN_AGAIN_POLL_MS)), signal);
  };

  const relayFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const given = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    // One request id for every send of this call (capability refreshes included), so a cancel names them all.
    const idHeaders = new Headers(given.headers);
    if (!idHeaders.get(GATEWAY_REQUEST_ID_HEADER)?.trim()) idHeaders.set(GATEWAY_REQUEST_ID_HEADER, crypto.randomUUID());
    if (!isRelayCall(given)) {
      const request = new Request(given, { headers: idHeaders });
      return cancelOnAbort(request, () => relayCall(request));
    }
    const body = await given.arrayBuffer();
    if (wantsKeepalive(given, body)) {
      const request = new Request(given.url, { method: given.method, headers: idHeaders, body, signal: given.signal });
      bufferedCalls.add(request);
      return cancelOnAbort(request, () => relayCall(request));
    }
    const key = await droppedKey(given.url, body);
    const now = steadyNow();
    for (const [entry, call] of dropped) if (now - call.at > DROPPED_CALL_MEMORY_MS) dropped.delete(entry);
    const resumed = dropped.get(key);
    if (resumed) idHeaders.set(GATEWAY_REQUEST_ID_HEADER, resumed.requestId);
    let requestId = idHeaders.get(GATEWAY_REQUEST_ID_HEADER)!.trim();
    const replacementIds: string[] = [];
    const fresh = (newId?: string): Request => {
      if (newId !== undefined) {
        // The dropped call is gone: this is a new call under a new id, which this call's Stop cancels too.
        forget();
        requestId = newId;
        replacementIds.push(newId);
        idHeaders.set(GATEWAY_REQUEST_ID_HEADER, newId);
      }
      return new Request(given.url, { method: given.method, headers: idHeaders, body, signal: given.signal });
    };
    const forget = (): void => {
      if (dropped.get(key)?.requestId === requestId) dropped.delete(key);
    };
    const remember = (): void => {
      if (given.signal.aborted) return;
      dropped.delete(key);
      dropped.set(key, { requestId, at: steadyNow() });
      while (dropped.size > DROPPED_CALLS_MAX) dropped.delete(dropped.keys().next().value!);
    };
    let response: Response;
    try {
      const first = fresh();
      response = await cancelOnAbort(first, () => (resumed ? collectDropped(fresh) : relayCall(first)), () => replacementIds);
    } catch (error) {
      if (typeof error === "object" && error !== null && brokenConnections.has(error)) remember();
      else forget();
      throw error;
    }
    return watchReply(response, given.signal, forget, remember);
  };

  const relayCall = async (request: Request): Promise<Response> => {
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    for (;;) {
      await signedInAgain(request.signal);
      const answer = await relayOnce(request, body).then(
        (response) => ({ response }),
        (error: unknown) => ({ error }),
      );
      const refused =
        "error" in answer
          ? answer.error instanceof NotSignedInError || (answer.error instanceof GatewaySessionExchangeError && answer.error.status === 401)
          : answer.response.status === 401;
      if (refused && options.signInMissing) {
        // The app hears of an ended session at about the same moment.
        if (!options.signInMissing()) await raceAbort(new Promise<void>((resolve) => setTimeout(resolve, SIGN_IN_AGAIN_POLL_MS)), request.signal);
        if (options.signInMissing()) continue;
      }
      if ("error" in answer) throw answer.error;
      return answer.response;
    }
  };

  const relayOnce = async (request: Request, body: ArrayBuffer | undefined): Promise<Response> => {
    const bearer = request.headers.get("authorization")?.replace(/^bearer\s+/i, "").trim();
    const capability = bearer || (await raceAbort(session.getCapability(), request.signal));
    if (!capability) throw new NotSignedInError();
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
      await signedInAgain(signal);
      const capability = await raceAbort(session.getCapability(), signal);
      if (!capability) throw new NotSignedInError();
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
