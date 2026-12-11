export const LOCAL_OWNER_DIR = "local-owner";
export const LOCAL_OWNER_ENDPOINT_FILE = "endpoint.json";

export type LocalOwnerEndpoint = {
  baseUrl: string;
  token: string;
  pid: number;
};

export const parseLocalOwnerEndpoint = (value: unknown): LocalOwnerEndpoint | null => {
  if (!value || typeof value !== "object") return null;
  const { baseUrl, token, pid } = value as Record<string, unknown>;
  if (typeof baseUrl !== "string" || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) return null;
  if (typeof token !== "string" || token.length < 32) return null;
  return { baseUrl, token, pid: typeof pid === "number" ? pid : 0 };
};
