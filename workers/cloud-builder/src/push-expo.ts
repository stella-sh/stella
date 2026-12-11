import { ownerModeEnabled } from "./selfhost/owner-mode.js";

export const EXPO_PUSH_ENDPOINT = "https://exp.host/--/api/v2/push/send";

export const expoPushEnabled = (env: unknown): boolean => !ownerModeEnabled(env);

const BASE_PUSH_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  accept: "application/json",
};

let cachedToken = "";
let cachedAuthHeaders: Record<string, string> | null = null;

export const expoPushHeaders = (env: unknown): Record<string, string> => {
  const raw = (env as Record<string, unknown>).EXPO_ACCESS_TOKEN;
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!token) return BASE_PUSH_HEADERS;
  if (token === cachedToken && cachedAuthHeaders) return cachedAuthHeaders;
  cachedToken = token;
  cachedAuthHeaders = {
    ...BASE_PUSH_HEADERS,
    authorization: `Bearer ${token}`,
  };
  return cachedAuthHeaders;
};
