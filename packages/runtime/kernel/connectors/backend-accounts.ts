import { FINISH_CONNECT_PATH } from "@stella/contracts/backend/integrations";

export const finishBackendConnect = async (
  auth: { baseUrl: string; authToken: string },
  connectCode: string,
): Promise<{ email: string }> => {
  const response = await fetch(`${auth.baseUrl.replace(/\/+$/u, "")}${FINISH_CONNECT_PATH}`, {
    method: "POST",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${auth.authToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ connectCode }),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = (await response.json().catch(() => null)) as { email?: unknown; error?: unknown } | null;
  if (!response.ok) {
    throw new Error(typeof payload?.error === "string" && payload.error
      ? payload.error
      : `Stella's backend answered ${response.status}.`);
  }
  if (typeof payload?.email !== "string" || !payload.email) {
    throw new Error("Stella's backend didn't confirm the connection.");
  }
  return { email: payload.email };
};
