export const SIGN_IN_ATTEMPT_ID_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;

export const SIGN_IN_HANDOFF_DEFAULT_TTL_MS = 10 * 60_000;

export const MAX_TRACKED_SIGN_IN_ATTEMPTS = 6;

export const MAX_STATUS_ATTEMPT_IDS = 8;

export const SIGN_IN_POLL_INTERVAL_MS = 2_500;

export const SIGN_IN_CLAIM_TRIES = 4;

export type SignInHandoffStatus = "pending" | "completed" | "expired" | "missing";

export type SignInHandoffStart = {
  requestId: string;
  expiresAt?: number;
  expiresInMs?: number;
};

export type SignInHandoffStatusEntry = { status: SignInHandoffStatus; expiresInMs?: number };

export type SignInHandoffStatusResponse = SignInHandoffStatusEntry & {
  attempts?: Record<string, SignInHandoffStatusEntry>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const newSignInAttemptId = (randomBytes: (count: number) => Uint8Array): string =>
  toBase64Url(randomBytes(32));

const readStatus = (value: unknown): SignInHandoffStatus | null =>
  value === "pending" || value === "completed" || value === "expired" || value === "missing" ? value : null;

const readLeft = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const readEntry = (value: unknown): SignInHandoffStatusEntry | null => {
  if (!isRecord(value)) return null;
  const status = readStatus(value.status);
  if (!status) return null;
  const expiresInMs = readLeft(value.expiresInMs);
  return expiresInMs === undefined ? { status } : { status, expiresInMs };
};

export const readSignInHandoffStart = (value: unknown): SignInHandoffStart | null => {
  if (!isRecord(value) || typeof value.requestId !== "string" || !value.requestId.trim()) return null;
  const expiresAt = typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt) ? value.expiresAt : undefined;
  const expiresInMs = readLeft(value.expiresInMs);
  return {
    requestId: value.requestId.trim(),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(expiresInMs !== undefined ? { expiresInMs } : {}),
  };
};

export const readSignInHandoffStatus = (value: unknown): SignInHandoffStatusResponse | null => {
  const entry = readEntry(value);
  if (!entry || !isRecord(value)) return null;
  if (!isRecord(value.attempts)) return entry;
  const attempts: Record<string, SignInHandoffStatusEntry> = {};
  for (const [id, raw] of Object.entries(value.attempts)) {
    const parsed = readEntry(raw);
    if (parsed) attempts[id] = parsed;
  }
  return { ...entry, attempts };
};

export type SignInAttempt = { requestId: string; claimSecret: string; deadline: number; unconfirmed?: boolean };

export type SignInHandoffIo = {
  request: (url: string, init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string }) => Promise<Response>;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

export type SignInClaimResult =
  | { kind: "token"; token: string }
  | { kind: "refused" }
  | { kind: "unreachable" };

export const claimSignInAttempt = async (
  io: SignInHandoffIo,
  backendUrl: string,
  attempt: Pick<SignInAttempt, "requestId" | "claimSecret"> & {
    code?: string;
  },
  signal: AbortSignal,
): Promise<SignInClaimResult> => {
  for (let index = 0; index < SIGN_IN_CLAIM_TRIES; index += 1) {
    if (signal.aborted) return { kind: "unreachable" };
    if (index > 0) await io.sleep(Math.min(8_000, 1_000 * 2 ** (index - 1)), signal);
    let response: Response;
    try {
      response = await io.request(`${backendUrl}/api/auth/link/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: attempt.requestId,
          claimSecret: attempt.claimSecret,
          ...(attempt.code ? { code: attempt.code } : {}),
        }),
      });
    } catch {
      continue;
    }
    if (response.status === 429 || response.status >= 500) continue;
    if (!response.ok) return { kind: "refused" };
    const body = (await response.json().catch(() => null)) as { token?: unknown } | null;
    const token = typeof body?.token === "string" ? body.token.trim() : "";
    if (token) return { kind: "token", token };
    return { kind: "refused" };
  }
  return { kind: "unreachable" };
};

const statusUrl = (backendUrl: string, attempts: readonly SignInAttempt[]): string => {
  const newest = attempts[attempts.length - 1]!;
  const params = new URLSearchParams({ requestId: newest.requestId });
  if (attempts.length > 1) {
    params.set("requestIds", attempts.slice(-MAX_STATUS_ATTEMPT_IDS).map((attempt) => attempt.requestId).join(","));
  }
  return `${backendUrl}/api/auth/link/status?${params.toString()}`;
};

export type SignInWatchOutcome =
  | { kind: "token"; token: string; requestId: string }
  | { kind: "expired" }
  | { kind: "claim_refused" }
  | { kind: "claim_unreachable" }
  | { kind: "canceled" };

export const watchSignInAttempts = async (args: {
  io: SignInHandoffIo;
  backendUrl: string;
  attempts: () => readonly SignInAttempt[];
  dropAttempt: (requestId: string) => void;
  signal: AbortSignal;
  intervalMs?: number;
}): Promise<SignInWatchOutcome> => {
  const { io, backendUrl, signal } = args;
  const intervalMs = args.intervalMs ?? SIGN_IN_POLL_INTERVAL_MS;
  const finalChecked = new Set<string>();
  let first = true;
  while (!signal.aborted) {
    const live = args.attempts();
    if (live.length === 0) return { kind: "expired" };
    const now = io.now();
    const soonest = Math.min(...live.map((attempt) => attempt.deadline));
    if (!first) await io.sleep(soonest > now ? Math.min(intervalMs, soonest - now) : intervalMs, signal);
    first = false;
    if (signal.aborted) break;
    const current = args.attempts();
    if (current.length === 0) return { kind: "expired" };
    let body: SignInHandoffStatusResponse | null = null;
    try {
      const response = await io.request(statusUrl(backendUrl, current), { method: "GET" });
      if (response.ok) body = readSignInHandoffStatus(await response.json().catch(() => null));
    } catch {
      body = null;
    }
    if (signal.aborted) break;
    const newest = current[current.length - 1]!;
    const statuses = new Map<string, SignInHandoffStatusEntry>();
    if (body?.attempts) for (const [id, entry] of Object.entries(body.attempts)) statuses.set(id, entry);
    if (body && !statuses.has(newest.requestId)) statuses.set(newest.requestId, body);
    const done = current.find((attempt) => statuses.get(attempt.requestId)?.status === "completed");
    if (done) {
      const claimed = await claimSignInAttempt(io, backendUrl, done, signal);
      if (signal.aborted) break;
      if (claimed.kind === "token") return { kind: "token", token: claimed.token, requestId: done.requestId };
      return claimed.kind === "refused" ? { kind: "claim_refused" } : { kind: "claim_unreachable" };
    }
    const after = io.now();
    for (const attempt of current) {
      const status = statuses.get(attempt.requestId)?.status;
      if (status === "expired" || (status === "missing" && !attempt.unconfirmed)) {
        args.dropAttempt(attempt.requestId);
        continue;
      }
      if (after < attempt.deadline) continue;
      if (status === "pending" || finalChecked.has(attempt.requestId)) args.dropAttempt(attempt.requestId);
      else finalChecked.add(attempt.requestId);
    }
  }
  return { kind: "canceled" };
};

export const wakeableSleep = (): { sleep: SignInHandoffIo["sleep"]; wake: () => void } => {
  const waiting = new Set<() => void>();
  return {
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        const finish = () => {
          clearTimeout(timer);
          waiting.delete(finish);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, Math.max(0, ms));
        waiting.add(finish);
        signal.addEventListener("abort", finish, { once: true });
      }),
    wake: () => {
      for (const finish of [...waiting]) finish();
    },
  };
};

export const signInAttemptDeadline = (start: Pick<SignInHandoffStart, "expiresInMs">, now: number): number =>
  now + (start.expiresInMs ?? SIGN_IN_HANDOFF_DEFAULT_TTL_MS);
