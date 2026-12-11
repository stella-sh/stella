import { createHash, randomBytes } from "node:crypto";
import {
  APP_SIGN_IN_LAUNCH_PARAM,
  APP_SIGN_IN_REQUEST_ID_PATTERN,
  parseAppSignInLink,
  readAppSignInInput,
} from "@stella/contracts/app-sign-in";
import {
  claimSignInAttempt,
  newSignInAttemptId,
  readSignInHandoffStart,
  SIGN_IN_HANDOFF_DEFAULT_TTL_MS,
  wakeableSleep,
  type SignInHandoffIo,
} from "@stella/contracts/auth-handoff";
import type { BrowserSignInResult } from "@stella/contracts/desktop/browser-sign-in";

/** Requests kept at once: each "Sign in" press starts one; a code typed by hand finishes the newest. */
const MAX_PENDING = 3;

type Pending = { requestId: string; claimSecret: string; expiresAt: number };

export type BrowserSignInDeps = {
  protocol: string;
  /** Fetches from the backend as this app, without the stored session; throws on network failure or timeout. */
  request: SignInHandoffIo["request"];
  backendUrl: () => string | null;
  openExternal: (url: string) => Promise<void>;
  applySessionToken: (token: string) => Promise<unknown>;
  /** Every sign-in that finished or failed here, wherever it was started from (a link, a typed code). */
  onResult: (result: BrowserSignInResult) => void;
};

const base64Url = (bytes: Buffer) => bytes.toString("base64url");

const isWebUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1"))
    );
  } catch {
    return false;
  }
};

/**
 * Sign-in through the person's own browser: start a request, open the website on it, and claim the
 * session when the browser hands the code back (`stella://sign-in`, or the code typed in the app).
 * The claim secret never leaves this process.
 */
export class BrowserSignIn {
  private pending: Pending[] = [];
  /** Requests already claimed here: the browser's "Open Stella" pressed again is not an error. */
  private readonly claimed = new Set<string>();
  private finishing: Promise<BrowserSignInResult> | null = null;

  constructor(private readonly deps: BrowserSignInDeps) {}

  async start(): Promise<BrowserSignInResult> {
    const claimSecret = base64Url(randomBytes(32));
    // Only the browser opened here learns it (the address's fragment), so only that browser can approve.
    const launch = base64Url(randomBytes(32));
    const attemptId = newSignInAttemptId((count) => new Uint8Array(randomBytes(count)));
    const backendUrl = this.deps.backendUrl();
    if (!backendUrl) return { ok: false, reason: "start_failed" };
    let response: Response;
    try {
      response = await this.deps.request(`${backendUrl}/api/auth/app-sign-in/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          claimHash: base64Url(createHash("sha256").update(claimSecret).digest()),
          launchHash: base64Url(createHash("sha256").update(launch).digest()),
          attemptId,
        }),
      });
    } catch {
      return { ok: false, reason: "unreachable" };
    }
    const body = (await response.json().catch(() => null)) as { signInURL?: unknown } | null;
    const started = readSignInHandoffStart(body);
    const signInURL = typeof body?.signInURL === "string" ? body.signInURL : "";
    if (!response.ok || !started || !isWebUrl(signInURL)) {
      return { ok: false, reason: "start_failed" };
    }
    const expiresAt = Date.now() + (started.expiresInMs ?? SIGN_IN_HANDOFF_DEFAULT_TTL_MS);
    this.pending = [...this.pending.filter((attempt) => attempt.expiresAt > Date.now()), {
      requestId: started.requestId,
      claimSecret,
      expiresAt,
    }].slice(-MAX_PENDING);
    try {
      const url = new URL(signInURL);
      url.hash = `${APP_SIGN_IN_LAUNCH_PARAM}=${launch}`;
      await this.deps.openExternal(url.toString());
    } catch {
      return { ok: false, reason: "open_failed" };
    }
    return { ok: true };
  }

  /** A `stella://sign-in` link the system opened Stella with; false for any other link. */
  handleLink(url: string): boolean {
    const handback = parseAppSignInLink(url, this.deps.protocol);
    if (!handback) return false;
    void this.finish(handback);
    return true;
  }

  /** What the person typed or pasted: the code from the browser, or the whole link. */
  async finishWithInput(input: string): Promise<BrowserSignInResult> {
    const read = readAppSignInInput(input, this.deps.protocol);
    if (!read) return { ok: false, reason: "bad_code" };
    return await this.finish(read);
  }

  private async finish(handback: { requestId: string | null; code: string }): Promise<BrowserSignInResult> {
    if (this.finishing) return await this.finishing;
    this.finishing = this.claim(handback).finally(() => {
      this.finishing = null;
    });
    const result = await this.finishing;
    this.deps.onResult(result);
    return result;
  }

  private async claim(handback: { requestId: string | null; code: string }): Promise<BrowserSignInResult> {
    if (handback.requestId && this.claimed.has(handback.requestId)) return { ok: true };
    const now = Date.now();
    this.pending = this.pending.filter((attempt) => attempt.expiresAt > now);
    const attempt = handback.requestId
      ? this.pending.find((candidate) => candidate.requestId === handback.requestId)
      : this.pending.at(-1);
    if (!attempt || (handback.requestId && !APP_SIGN_IN_REQUEST_ID_PATTERN.test(handback.requestId))) {
      return {
        ok: false,
        reason: "unknown_request",
      };
    }
    const backendUrl = this.deps.backendUrl();
    if (!backendUrl) return { ok: false, reason: "start_failed" };
    const { sleep } = wakeableSleep();
    const io: SignInHandoffIo = { request: this.deps.request, now: () => performance.now(), sleep };
    const claimed = await claimSignInAttempt(
      io,
      backendUrl,
      { ...attempt, code: handback.code },
      new AbortController().signal,
    );
    if (claimed.kind === "unreachable") {
      return { ok: false, reason: "unreachable" };
    }
    if (claimed.kind === "refused") {
      return { ok: false, reason: "bad_code" };
    }
    this.pending = this.pending.filter((candidate) => candidate.requestId !== attempt.requestId);
    this.claimed.add(attempt.requestId);
    try {
      await this.deps.applySessionToken(claimed.token);
    } catch {
      return { ok: false, reason: "save_failed" };
    }
    return { ok: true };
  }
}
