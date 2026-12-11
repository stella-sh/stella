import { randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import {
  LENT_AI_CREDENTIALS_PATH,
  LENT_AI_FILE_PARTS,
  LENT_AI_GATEWAY_PATH,
  LENT_AI_PROVIDER_PATH,
  LENT_AI_PROVIDER_SOCKET_PATH,
  LENT_AI_STAND_IN_PREFIX,
  LENT_AI_TARGET_HEADER,
  LENT_AI_TOKEN_HEADER,
  lentAiStandInMark,
  lentAiStandIns,
  replaceLentAiStandIns,
} from "@stella/contracts/lent-ai";
import { registerLentAi, unregisterLentAi } from "../../kernel/shared/lent-ai-endpoint.js";
import { registerSleepHold, takeSleepCarry } from "../../kernel/shared/sleep-holds.js";
import {
  GATEWAY_DPOP_ALG_HEADER,
  GATEWAY_DPOP_HEADER,
  GATEWAY_DPOP_KEY_HEADER,
  GATEWAY_DPOP_TS_HEADER,
} from "@stella/contracts/gateway/dpop";
import { METHOD_NAMES, type HostLlmCredentialsRequest, type HostLlmCredentialsResult } from "@stella/contracts/protocol";
import type { ServerWebSocket } from "bun";
import type * as HostBus from "./host-bus.js";

export type LentGateway = { gatewayOrigin: string; fetch: (input: string, init?: RequestInit) => Promise<Response> };

const DROPPED = [LENT_AI_TOKEN_HEADER, LENT_AI_TARGET_HEADER, "authorization", GATEWAY_DPOP_HEADER, GATEWAY_DPOP_KEY_HEADER, GATEWAY_DPOP_TS_HEADER, GATEWAY_DPOP_ALG_HEADER, "host", "content-length", "connection"];
const MAX_CREDENTIALS_BODY = 4_096;
const SOCKET_DROPPED = [...DROPPED, "upgrade", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol"];

type StandIn = { kind: "api-key" | "oauth-api-key"; provider: string };
type Socket = { upstream: WebSocket; early: Array<string | ArrayBuffer>; hold: (event: MessageEvent) => void };
/** Bun's WebSocket takes headers; the shared lib types only know protocols. */
type SocketWithHeaders = new (url: string, options: { headers: Record<string, string> }) => WebSocket;

const httpOrigin = (address: string): string | null => {
  try {
    const url = new URL(address);
    if (url.protocol === "wss:") url.protocol = "https:";
    else if (url.protocol === "ws:") url.protocol = "http:";
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
};

const providerOrigins = new Map<string, Promise<Set<string>>>();
const originsOf = (provider: string): Promise<Set<string>> => {
  let found = providerOrigins.get(provider);
  if (!found) {
    found = import("@stella/agent/provider/lazy-upstream")
      .then(({ loadUpstreamProvider }) => loadUpstreamProvider(provider))
      .then((loaded) => {
        const origins = new Set<string>();
        for (const model of loaded?.getAllModels?.() ?? loaded?.getModels() ?? []) {
          const origin = httpOrigin(model.baseUrl);
          if (origin) origins.add(origin);
        }
        return origins;
      });
    providerOrigins.set(provider, found);
  }
  return found;
};

const sameToken = (expected: Buffer, given: string | null): boolean => {
  if (!given) return false;
  const value = Buffer.from(given);
  return value.length === expected.length && timingSafeEqual(value, expected);
};

const credentialsRequest = (value: unknown): HostLlmCredentialsRequest | null => {
  if (!value || typeof value !== "object") return null;
  const request = value as Record<string, unknown>;
  if (request.operation === "list") return { operation: "list" };
  if (request.operation === "get" && (request.kind === "api-key" || request.kind === "oauth-api-key") && typeof request.provider === "string") {
    return { operation: "get", kind: request.kind, provider: request.provider, ...(request.forceRefresh === true ? { forceRefresh: true } : {}) };
  }
  if (request.operation === "claude-config") {
    return {
      operation: "claude-config",
      ...(request.recheck === true ? { recheck: true } : {}),
      ...(request.cached === true ? { cached: true } : {}),
      ...(typeof request.rejectedConfigDir === "string" || request.rejectedConfigDir === null ? { rejectedConfigDir: request.rejectedConfigDir as string | null } : {}),
      ...(request.retryRefused === true ? { retryRefused: true } : {}),
    };
  }
  return null;
};

const SLEEP_CARRY_KEY = "lent-ai";

type LentCarry = { token: string; standIns: Array<[mark: string, kind: StandIn["kind"], provider: string]> };

const carriedLending = (): LentCarry | null => {
  const value = takeSleepCarry(SLEEP_CARRY_KEY) as Partial<LentCarry> | undefined;
  if (!value || typeof value.token !== "string" || value.token.length < 32 || !Array.isArray(value.standIns)) return null;
  const standIns = value.standIns.filter(
    (entry): entry is LentCarry["standIns"][number] =>
      Array.isArray(entry) &&
      typeof entry[0] === "string" &&
      entry[0].startsWith(LENT_AI_STAND_IN_PREFIX) &&
      (entry[1] === "api-key" || entry[1] === "oauth-api-key") &&
      typeof entry[2] === "string",
  );
  return { token: value.token, standIns };
};

const trackedBody = (response: Response, settled: () => void): Response => {
  const body = response.body;
  if (!body) {
    settled();
    return response;
  }
  const reader = body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          settled();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        settled();
        controller.error(error);
      }
    },
    cancel(reason) {
      settled();
      return reader.cancel(reason);
    },
  });
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
};

export const startLentAi = (args: {
  dataDir: string;
  hostBus: HostBus.Interface;
  gateway: () => Promise<LentGateway>;
  addFinalizer: (finalizer: () => void | Promise<void>) => void;
}): void => {
  const carried = carriedLending();
  const token = carried?.token ?? randomBytes(32).toString("base64url");
  const expected = Buffer.from(token);
  const file = path.join(args.dataDir, ...LENT_AI_FILE_PARTS);

  const standIns = new Map<string, StandIn>();
  const marks = new Map<string, string>();
  for (const [mark, kind, provider] of carried?.standIns ?? []) {
    standIns.set(mark, { kind, provider });
    marks.set(`${kind}:${provider}`, mark);
  }
  let inFlight = 0;
  let openSockets = 0;
  const releaseSleepHold = registerSleepHold({
    key: SLEEP_CARRY_KEY,
    blocker: () => (inFlight > 0 || openSockets > 0 ? "lent-ai" : null),
    carry: () => ({
      token,
      standIns: [...standIns].map(([mark, entry]) => [mark, entry.kind, entry.provider]),
    }),
  });
  const standInFor = (entry: StandIn, real: string): string => {
    const key = `${entry.kind}:${entry.provider}`;
    let mark = marks.get(key);
    if (!mark) {
      mark = LENT_AI_STAND_IN_PREFIX + randomBytes(24).toString("base64url");
      marks.set(key, mark);
      standIns.set(mark, entry);
    }
    const [header, claims, signature] = real.split(".");
    return header && claims && signature && real.split(".").length === 3 ? `${header}.${claims}.${mark}` : mark;
  };
  const realValue = async (entry: StandIn): Promise<string | null> => {
    const result = (await args.hostBus.request(METHOD_NAMES.HOST_LLM_CREDENTIALS_REQUEST, { operation: "get", ...entry }, {
      retryOnDisconnect: true,
    })) as HostLlmCredentialsResult;
    return result.ok && "value" in result ? result.value : null;
  };

  const unstand = async (request: Request, dropped: readonly string[]): Promise<Response | { target: string; headers: Headers; entry: StandIn }> => {
    const asked = request.headers.get(LENT_AI_TARGET_HEADER)?.trim() ?? "";
    const found = [...lentAiStandIns(asked)];
    for (const [, value] of request.headers) found.push(...lentAiStandIns(value));
    const entries = new Set(found.map((standIn) => standIns.get(lentAiStandInMark(standIn))));
    const [entry] = entries;
    if (entries.size !== 1 || !entry) return new Response("not one of this Stella's stand-ins", { status: 403 });
    const origin = httpOrigin(asked);
    if (!origin || !(await originsOf(entry.provider)).has(origin)) {
      return new Response(`not an address of ${entry.provider}`, { status: 403 });
    }
    const real = await realValue(entry);
    if (!real) return new Response(`no ${entry.provider} key or login in this Stella`, { status: 401 });
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      if (!dropped.includes(name.toLowerCase())) headers.set(name, replaceLentAiStandIns(value, () => real));
    }
    return { target: replaceLentAiStandIns(asked, () => real), headers, entry };
  };

  const gatewayCall = async (request: Request): Promise<Response> => {
    const target = request.headers.get(LENT_AI_TARGET_HEADER)?.trim() ?? "";
    const gateway = await args.gateway();
    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return new Response("not a gateway address", { status: 400 });
    }
    if (url.origin !== new URL(gateway.gatewayOrigin).origin) return new Response("not this Stella's gateway", { status: 403 });
    const headers = new Headers(request.headers);
    for (const name of DROPPED) headers.delete(name);
    const method = request.method.toUpperCase();
    const body = method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();
    const answer = await gateway.fetch(url.href, { method, headers, ...(body ? { body } : {}), signal: request.signal });
    console.info("[lent-ai] gateway", method, url.pathname, answer.status);
    // fetch already decoded the body; its length and encoding no longer describe what is sent on.
    const sent = new Headers(answer.headers);
    sent.delete("content-encoding");
    sent.delete("content-length");
    return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: sent });
  };

  const credentialsCall = async (request: Request): Promise<Response> => {
    const text = await request.text();
    if (text.length > MAX_CREDENTIALS_BODY) return new Response("too large", { status: 413 });
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return new Response("not JSON", { status: 400 });
    }
    const asked = credentialsRequest(parsed);
    if (!asked) return new Response("unknown request", { status: 400 });
    const result = (await args.hostBus.request(METHOD_NAMES.HOST_LLM_CREDENTIALS_REQUEST, asked, {
      retryOnDisconnect: true,
    })) as HostLlmCredentialsResult;
    if (asked.operation === "get" && result.ok && "value" in result && result.value) {
      return Response.json({ ok: true, value: standInFor({ kind: asked.kind, provider: asked.provider }, result.value) });
    }
    return Response.json(result);
  };

  const providerCall = async (request: Request): Promise<Response> => {
    const sent = await unstand(request, DROPPED.filter((name) => name !== "authorization"));
    if (sent instanceof Response) return sent;
    const method = request.method.toUpperCase();
    const body = method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();
    const answer = await fetch(sent.target, {
      method,
      headers: sent.headers,
      ...(body ? { body } : {}),
      signal: request.signal,
      redirect: "manual",
    });
    console.info("[lent-ai] provider", sent.entry.provider, method, new URL(sent.target).pathname, answer.status);
    const headers = new Headers(answer.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers });
  };

  const providerSocket = async (request: Request, upgrade: (data: Socket) => boolean): Promise<Response | undefined> => {
    const sent = await unstand(request, SOCKET_DROPPED.filter((name) => name !== "authorization"));
    if (sent instanceof Response) return sent;
    const upstream = new (WebSocket as unknown as SocketWithHeaders)(sent.target, { headers: Object.fromEntries(sent.headers) });
    upstream.binaryType = "arraybuffer";
    const early: Socket["early"] = [];
    const hold = (event: MessageEvent) => early.push(event.data as string | ArrayBuffer);
    upstream.addEventListener("message", hold);
    const opened = await new Promise<boolean>((resolve) => {
      upstream.addEventListener("open", () => resolve(true), { once: true });
      upstream.addEventListener("error", () => resolve(false), { once: true });
      upstream.addEventListener("close", () => resolve(false), { once: true });
    });
    console.info("[lent-ai] provider socket", sent.entry.provider, new URL(sent.target).pathname, opened ? "open" : "refused");
    if (!opened) return new Response("the provider refused the connection", { status: 502 });
    if (upgrade({ upstream, early, hold })) return undefined;
    upstream.close();
    return new Response("not a socket request", { status: 400 });
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (request, server) => {
      inFlight += 1;
      let open = true;
      const settled = () => {
        if (!open) return;
        open = false;
        inFlight -= 1;
      };
      request.signal.addEventListener("abort", settled, { once: true });
      try {
        const response = await answer(request, (data) => server.upgrade(request, { data }));
        if (!response) {
          settled();
          return undefined;
        }
        return trackedBody(response, settled);
      } catch (error) {
        settled();
        throw error;
      }
    },
    websocket: {
      idleTimeout: 0,
      open(socket: ServerWebSocket<Socket>) {
        openSockets += 1;
        const { upstream, early, hold } = socket.data;
        upstream.removeEventListener("message", hold);
        upstream.addEventListener("message", (event) => socket.send(event.data as string | ArrayBuffer));
        upstream.addEventListener("close", (event) => socket.close(event.code === 1005 ? 1000 : event.code, event.reason));
        upstream.addEventListener("error", () => socket.close(1011, "provider socket error"));
        for (const data of early.splice(0)) socket.send(data);
        if (upstream.readyState !== WebSocket.OPEN) socket.close(1011, "provider socket closed");
      },
      message(socket: ServerWebSocket<Socket>, message) {
        if (socket.data.upstream.readyState === WebSocket.OPEN) socket.data.upstream.send(message);
      },
      close(socket: ServerWebSocket<Socket>, code, reason) {
        openSockets -= 1;
        socket.data.upstream.close(code === 1005 || code === 1006 ? 1000 : code, reason);
      },
    },
  });

  async function answer(request: Request, upgrade: (data: Socket) => boolean): Promise<Response | undefined> {
    if (!sameToken(expected, request.headers.get(LENT_AI_TOKEN_HEADER))) return new Response("forbidden", { status: 403 });
    const { pathname } = new URL(request.url);
    try {
      if (pathname === LENT_AI_GATEWAY_PATH) return await gatewayCall(request);
      if (pathname === LENT_AI_PROVIDER_PATH) return await providerCall(request);
      if (pathname === LENT_AI_PROVIDER_SOCKET_PATH) {
        return await providerSocket(request, upgrade);
      }
      if (pathname === LENT_AI_CREDENTIALS_PATH && request.method === "POST") return await credentialsCall(request);
    } catch (error) {
      return new Response(error instanceof Error ? error.message : String(error), { status: 502 });
    }
    return new Response("not found", { status: 404 });
  }
  const registration = { port: server.port ?? 0, token, file };
  registerLentAi(registration);
  args.addFinalizer(() => {
    server.stop(true);
    unregisterLentAi(registration);
    releaseSleepHold();
  });
};