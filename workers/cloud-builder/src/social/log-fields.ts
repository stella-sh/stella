// An upstream exception can contain an entire URL, access token, prompt or transcript.
// Only carry a known classification and a valid HTTP failure status into Messages diagnostics.
const CODES = new Set(["BAD_REQUEST", "UNAUTHENTICATED", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "RATE_LIMITED", "UNAVAILABLE", "INTERNAL"]);

export const messageFailure = (error: unknown): { code: string; status?: number } => {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  return {
    code: typeof code === "string" && CODES.has(code) ? code : "INTERNAL",
    ...(typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? { status } : {}),
  };
};
