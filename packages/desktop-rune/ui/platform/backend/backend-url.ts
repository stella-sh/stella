const trimUrl = (value: unknown): string =>
  (typeof value === "string" ? value : "").trim().replace(/\/+$/, "");

export const backendUrl = trimUrl(import.meta.env.VITE_STELLA_BACKEND_URL);

/** The backend's sign-in domain (auth.stella.sh in production), when it serves auth on its own origin. */
export const authUrl = trimUrl(import.meta.env.VITE_STELLA_AUTH_URL) || backendUrl;

const originOf = (value: string): string | null => {
  try {
    return value ? new URL(value).origin : null;
  } catch {
    return null;
  }
};

/** Origins the backend may send the browser to for its own sign-in callbacks. */
export const trustedAuthOrigins: ReadonlySet<string> = new Set(
  [originOf(backendUrl), originOf(authUrl)].filter(
    (origin): origin is string => origin !== null,
  ),
);

export const requireBackendUrl = (): string => {
  if (!backendUrl) throw new Error("VITE_STELLA_BACKEND_URL is not set.");
  return backendUrl;
};
