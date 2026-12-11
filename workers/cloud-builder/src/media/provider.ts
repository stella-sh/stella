/** What every media provider's calls throw: `definitive` when the request was refused and nothing runs. */
export class MediaProviderError extends Error {
  readonly definitive: boolean;
  readonly code?: string;
  constructor(message: string, definitive: boolean, code?: string) {
    super(message);
    this.name = "MediaProviderError";
    this.definitive = definitive;
    if (code) this.code = code;
  }
}

export type ProviderOutcome =
  | { state: "pending"; running: boolean }
  | { state: "succeeded"; payload: unknown }
  | { state: "failed"; message: string; code?: string };

/** A job's webhook: the owner, the job and its one-time token ride in the query. */
export const mediaWebhookUrl = (
  path: string,
  args: { baseUrl: string; ownerId: string; jobId: string; token: string },
): string => {
  const url = new URL(path, args.baseUrl);
  url.searchParams.set("o", args.ownerId);
  url.searchParams.set("j", args.jobId);
  url.searchParams.set("t", args.token);
  return url.toString();
};

export const readMediaWebhookUrl = (url: URL): { ownerId: string; jobId: string; token: string } | null => {
  const ownerId = url.searchParams.get("o") ?? "";
  const jobId = url.searchParams.get("j") ?? "";
  const token = url.searchParams.get("t") ?? "";
  return ownerId && jobId && /^[0-9a-f]{64}$/.test(token) ? { ownerId, jobId, token } : null;
};
