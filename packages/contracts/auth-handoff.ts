// Sign-in handoffs: the app starts a request (email link or Google in the browser), the browser
// finishes it, and the app claims the session with a secret only it holds. Shared by desktop and
// mobile so every client keeps the same attempt, deadline and claim rules.

/** Client-made request id for one sign-in attempt; the server takes it as the request id. */
export const SIGN_IN_ATTEMPT_ID_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;

/** A request the server didn't say how long it lives (older servers) lives this long. */
export const SIGN_IN_HANDOFF_DEFAULT_TTL_MS = 10 * 60_000;

/** Attempts one dialog keeps polling (each resend adds one; the oldest beyond this drop). */
export const MAX_TRACKED_SIGN_IN_ATTEMPTS = 6;

/** Status ids one status request may ask about. */
export const MAX_STATUS_ATTEMPT_IDS = 8;

export const SIGN_IN_POLL_INTERVAL_MS = 2_500;

/** Claim tries for one completed attempt when the reply doesn't arrive or the server is briefly down. */
export const SIGN_IN_CLAIM_TRIES = 4;

export type SignInHandoffStatus = "pending" | "completed" | "expired" | "missing";

export type SignInHandoffStart = {
  requestId: string;
  /** Server clock. */
  expiresAt?: number;
  /** Time left when the server answered; clients use this, not their own clock against expiresAt. */
  expiresInMs?: number;
};

export type SignInHandoffStatusEntry = { status: SignInHandoffStatus; expiresInMs?: number };

export type SignInHandoffStatusResponse = SignInHandoffStatusEntry & {
  /** Present when the request named several attempts with `requestIds`. */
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

/**
 * One attempt the app is waiting on. `deadline` is on the caller's steady clock. `unconfirmed` is
 * set until the start reply arrives: the server may not have the request yet, so "missing" doesn't
 * end it (its deadline does).
 */
export type SignInAttempt = { requestId: string; claimSecret: string; deadline: number; unconfirmed?: boolean };

export type SignInHandoffIo = {
  /** Answers like fetch; throws on network failure or timeout. */
  request: (url: string, init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string }) => Promise<Response>;
  /** Steady milliseconds (keeps counting through sleep). */
  now: () => number;
  /** Waits ms, or less when `wake` is called or the signal aborts. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

export type SignInClaimResult =
  | { kind: "token"; token: string }
  | { kind: "refused" }
  | { kind: "unreachable" };

/**
 * Claims a completed attempt. A claim whose reply was lost is safe to repeat: the server answers the
 * same proven client with the same session for a short window, so transient failures are retried.
 */
export const claimSignInAttempt = async (
  io: SignInHandoffIo,
  backendUrl: string,
  attempt: Pick<SignInAttempt, "requestId" | "claimSecret"> & {
    /** The code the browser showed, for requests finished in the person's own browser. */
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

/**
 * Polls every outstanding attempt until one completes (then claims it), all have expired, or the
 * signal aborts. `attempts` is read on every round, so a resend adds to what is watched instead of
 * replacing it. An attempt ends at its own deadline after one last status check; the server's
 * deadline is never extended. `wake` (resume, focus) checks at once without moving any deadline.
 */
export const watchSignInAttempts = async (args: {
  io: SignInHandoffIo;
  backendUrl: string;
  attempts: () => readonly SignInAttempt[];
  /** Drops an attempt the server says is over (expired or gone). */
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
    // Never sleep past the soonest deadline, so that attempt gets its last check on time.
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
      // Past the deadline: one status check after it decides; if that check didn't answer, one more.
      if (status === "pending" || finalChecked.has(attempt.requestId)) args.dropAttempt(attempt.requestId);
      else finalChecked.add(attempt.requestId);
    }
  }
  return { kind: "canceled" };
};

/** A sleep that `wake()` cuts short, for resume and focus. */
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

/** The local deadline for a request: the server's time left, else the old fixed lifetime. */
export const signInAttemptDeadline = (start: Pick<SignInHandoffStart, "expiresInMs">, now: number): number =>
  now + (start.expiresInMs ?? SIGN_IN_HANDOFF_DEFAULT_TTL_MS);
