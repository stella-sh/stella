import { X_FINISH_CONNECT_PATH } from "@stella/contracts/backend/integrations";
import { fetchWithDeadline, REQUEST_BUDGET_MS } from "@stella/contracts/request-deadline";
import type { XApiOperation } from "@stella/contracts/native-api-tools";

export type { XApiOperation };

export type XApiAuth = { baseUrl: string; authToken: string };

export type XApiHttpResult = { status: number; body: unknown };

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const stellaUrl = (baseUrl: string, pathname: string): string =>
  new URL(pathname, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString();

const readBody = async (response: Response): Promise<unknown> => {
  const text = await response.text().catch(() => "");
  if (text.length > MAX_RESPONSE_BYTES) {
    return { error: "The Stella X response was too large." };
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { error: text };
  }
};

export const sendXApiRequest = async (
  auth: XApiAuth,
  operation: XApiOperation,
  signal?: AbortSignal,
): Promise<XApiHttpResult> => {
  const headers = {
    Authorization: `Bearer ${auth.authToken}`,
    "Content-Type": "application/json",
  };
  const init: RequestInit =
    operation.op === "request"
      ? {
          method: "POST",
          headers,
          body: JSON.stringify({
            path: operation.path,
            method: operation.method ?? "GET",
            query: operation.query ?? {},
            ...(operation.body !== undefined ? { body: operation.body } : {}),
          }),
        }
      : operation.op === "finishConnect"
        ? { method: "POST", headers, body: JSON.stringify({ connectCode: operation.connectCode }) }
        : { method: "GET", headers };
  const pathname =
    operation.op === "request"
      ? "/api/x/request"
      : operation.op === "connectUrl"
        ? "/api/x/connect-url"
        : operation.op === "finishConnect"
          ? X_FINISH_CONNECT_PATH
          : "/api/x/connections";
  const response = await fetchWithDeadline(fetch, stellaUrl(auth.baseUrl, pathname).toString(), init, {
    label: "X request",
    timeoutMs: operation.op === "request" ? REQUEST_BUDGET_MS.slow : REQUEST_BUDGET_MS.lookup,
    signal,
  });
  return { status: response.status, body: await readBody(response) };
};
