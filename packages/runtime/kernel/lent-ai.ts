import { readFileSync } from "node:fs";
import {
  LENT_AI_CAPABILITY,
  LENT_AI_CREDENTIALS_PATH,
  LENT_AI_FILE_ENV,
  LENT_AI_GATEWAY_PATH,
  LENT_AI_PROVIDER_PATH,
  LENT_AI_PROVIDER_SOCKET_PATH,
  LENT_AI_TARGET_HEADER,
  LENT_AI_TOKEN_HEADER,
  lentAiStandIns,
  parseLentAiEndpoint,
  type LentAiEndpoint,
} from "@stella/contracts/lent-ai";
import {
  GATEWAY_DPOP_ALG_HEADER,
  GATEWAY_DPOP_HEADER,
  GATEWAY_DPOP_KEY_HEADER,
  GATEWAY_DPOP_TS_HEADER,
} from "@stella/contracts/gateway/dpop";
import type { HostLlmCredentialsRequest, HostLlmCredentialsResult } from "@stella/contracts/protocol";

const lentFile = (): string | null => process.env[LENT_AI_FILE_ENV]?.trim() || null;

export const isLentAi = (): boolean => lentFile() !== null;

const endpoint = (): LentAiEndpoint => {
  const file = lentFile();
  let found: LentAiEndpoint | null = null;
  try {
    found = file ? parseLentAiEndpoint(readFileSync(file, "utf8")) : null;
  } catch {}
  if (!found) {
    throw new Error("This copy's AI comes from the Stella that started it, and that Stella isn't running.");
  }
  return found;
};

let unwrapped: typeof fetch | null = null;
const plainFetch = (): typeof fetch => unwrapped ?? globalThis.fetch;

const DROPPED = ["authorization", GATEWAY_DPOP_HEADER, GATEWAY_DPOP_KEY_HEADER, GATEWAY_DPOP_TS_HEADER, GATEWAY_DPOP_ALG_HEADER, "host", "content-length"];

const relay = async (
  path: string,
  url: string,
  method: string,
  source: Headers,
  body: RequestInit["body"] | undefined,
  signal: AbortSignal | null | undefined,
) => {
  const lender = endpoint();
  const headers = new Headers(source);
  for (const name of path === LENT_AI_GATEWAY_PATH ? DROPPED : ["host", "content-length"]) headers.delete(name);
  headers.set(LENT_AI_TOKEN_HEADER, lender.token);
  headers.set(LENT_AI_TARGET_HEADER, url);
  return await plainFetch()(`${lender.url}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
    ...(signal ? { signal } : {}),
  });
};

const bodyOf = async (method: string, init: RequestInit | undefined, request: Request | null): Promise<RequestInit["body"] | undefined> => {
  if (method === "GET" || method === "HEAD") return undefined;
  const body = init?.body ?? (request ? await request.arrayBuffer() : undefined);
  return body instanceof ReadableStream ? await new Response(body).arrayBuffer() : (body ?? undefined);
};

const carriesStandIn = (url: string, headers: Headers): boolean => {
  if (lentAiStandIns(url).length > 0) return true;
  for (const [, value] of headers) if (lentAiStandIns(value).length > 0) return true;
  return false;
};

export const installLentAiFetch = (): void => {
  if (!isLentAi() || unwrapped) return;
  const original = globalThis.fetch;
  unwrapped = original;
  const lent = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : null;
    const headers = new Headers(init?.headers ?? request?.headers);
    const url = request?.url ?? String(input);
    const path =
      headers.get("authorization")?.trim() === `Bearer ${LENT_AI_CAPABILITY}`
        ? LENT_AI_GATEWAY_PATH
        : carriesStandIn(url, headers)
          ? LENT_AI_PROVIDER_PATH
          : null;
    if (!path) return await original(input, init);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    return await relay(path, url, method, headers, await bodyOf(method, init, request), init?.signal ?? request?.signal);
  };
  globalThis.fetch = Object.assign(lent, original) as typeof fetch;

  const OriginalSocket = globalThis.WebSocket;
  if (typeof OriginalSocket !== "function") return;
  class LentWebSocket extends OriginalSocket {
    constructor(url: string | URL, options?: unknown) {
      const given = options && typeof options === "object" && !Array.isArray(options) ? (options as { headers?: ConstructorParameters<typeof Headers>[0] }) : null;
      const headers = given?.headers ? new Headers(given.headers) : null;
      if (!headers || !carriesStandIn(String(url), headers)) {
        super(url, options as ConstructorParameters<typeof WebSocket>[1]);
        return;
      }
      const lender = endpoint();
      headers.set(LENT_AI_TOKEN_HEADER, lender.token);
      headers.set(LENT_AI_TARGET_HEADER, String(url));
      super(`${lender.url.replace(/^http/, "ws")}${LENT_AI_PROVIDER_SOCKET_PATH}`, {
        ...given,
        headers: Object.fromEntries(headers),
      } as unknown as ConstructorParameters<typeof WebSocket>[1]);
    }
  }
  globalThis.WebSocket = LentWebSocket as typeof WebSocket;
};

export const lentLlmCredentials = async (request: HostLlmCredentialsRequest): Promise<HostLlmCredentialsResult> => {
  const lender = endpoint();
  const response = await plainFetch()(`${lender.url}${LENT_AI_CREDENTIALS_PATH}`, {
    method: "POST",
    headers: { [LENT_AI_TOKEN_HEADER]: lender.token, "content-type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) return { ok: false, reason: `lent_ai_${response.status}` };
  return (await response.json()) as HostLlmCredentialsResult;
};

export { LENT_AI_CAPABILITY };