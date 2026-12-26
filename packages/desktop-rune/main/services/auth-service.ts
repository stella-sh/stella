import { BackendRequestError, noteFreshTokenTime } from "@stella/contracts/backend/client";
import { serverNow } from "@stella/contracts/server-clock";
import { registerHibernateHold } from "@stella/node-shared/shared/hibernate-holds";
import {
  DESKTOP_AUTH_STORAGE_SCOPE as AUTH_STORAGE_SCOPE,
  DESKTOP_AUTH_STORAGE_FILE as AUTH_STORAGE_FILE,
  DESKTOP_AUTH_TOKEN_KEY as BETTER_AUTH_TOKEN_STORAGE_KEY,
  DESKTOP_AUTH_BACKEND_URL_KEY as BACKEND_URL_STORAGE_KEY,
  DESKTOP_AUTH_ORIGIN,
  DESKTOP_SERVER_ID_PATTERN as SERVER_ID_PATTERN,
} from "@stella/contracts/desktop/auth-storage";
import { app, powerMonitor, safeStorage, shell } from "../../host/platform/index.ts";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { DRAFT_COPY_SIGN_IN_REFUSED, isDevHarness, isDraftCopy } from "../app-identity.js";
import type { PiRunnerTarget } from "@stella/node-shared/lifecycle-targets";
import { readConfiguredBackendUrl } from "@stella/contracts/stella-api";
import { parsePairingLink } from "@stella/contracts/self-host";
import { parseConnectClaimLink } from "@stella/contracts/backend/integrations";
import { askLinkText } from "@stella/contracts/install-source";
import { sharedViewFromLink } from "@stella/contracts/view-share";
import { catalogAppFromLink, type CatalogApp } from "@stella/contracts/catalog-apps";
import type { BrowserSignInResult } from "@stella/contracts/desktop/browser-sign-in";
import { BrowserSignIn } from "./browser-sign-in.js";
import {
  getAuthSessionIdentityIntent,
  getAuthSnapshotSession,
  isRecognizedAuthRejection,
  resolveAuthSessionObservation,
  resolveMissingCredentialSnapshot,
  type AccountHint,
  type AuthIdentityIntent,
  type SignOutOptions,
  type AuthSessionError,
  type AuthSessionObservation,
  type AuthSessionSnapshot,
} from "@stella/contracts/auth-session";
import {
  deleteProtectedValue,
  protectValue,
  readProtectedValue,
  unprotectValue,
} from "@stella/node-shared/shared/protected-storage";
import type { HostRuntimeAuthRefreshResult } from "@stella/contracts/protocol";
import { AUTH_CHALLENGE_DEEP_LINK_HOST, AUTH_CHALLENGE_PAGE_PATH, AUTH_CHALLENGE_STATE_PARAM, AUTH_CHALLENGE_TOKEN_PARAM } from "@stella/contracts/auth-challenge";
import { resolveDevHarnessSessionToken } from "../bootstrap/dev-harness-options.js";
import {
  fetchWithDeadline,
  REQUEST_BUDGET_MS,
  withDeadline,
} from "@stella/contracts/request-deadline";
import { t } from "./i18n-service.js";
export type RestoreOutcome = "focused" | "declined" | "pending" | "none";

export type SecondInstanceActivation = {
  activationToken?: string;
  onRestored?: (outcome: RestoreOutcome) => void;
};

const readSecondInstanceActivation = (data: unknown): SecondInstanceActivation => {
  if (!data || typeof data !== "object") return {};
  const { activationToken, onRestored } = data as Record<string, unknown>;
  return {
    activationToken: typeof activationToken === "string" && activationToken ? activationToken : undefined,
    onRestored: typeof onRestored === "function" ? (onRestored as SecondInstanceActivation["onRestored"]) : undefined,
  };
};

const HOST_AUTH_TOKEN_REFRESH_MARGIN_MS = 3 * 60_000;
const HOST_AUTH_TOKEN_SCHEDULE_MARGIN_MS = 4 * 60_000;
const HOST_AUTH_TOKEN_SCHEDULE_MIN_DELAY_MS = 15_000;
const HOST_AUTH_TOKEN_SCHEDULE_FALLBACK_MS = 3 * 60 * 1000;
const HOST_AUTH_TOKEN_RETRY_BASE_MS = 5_000;
const HOST_AUTH_TOKEN_RETRY_MAX_MS = 5 * 60 * 1000;
const HOST_AUTH_TOKEN_RETRY_JITTER = 0.2;
const SESSION_REFRESH_RETRY_BASE_MS = 2_000;
const SESSION_REFRESH_RETRY_MAX_MS = 60_000;
const SESSION_REFRESH_RETRY_JITTER = 0.2;
const RUNTIME_AUTH_REFRESH_BUDGET_MS = REQUEST_BUDGET_MS.call - 5_000;
const ACCOUNT_HINT_FILE = "account-hint.json";
const BETTER_AUTH_SESSION_DATA_STORAGE_KEY = "better-auth_session_data";
const AUTH_IDENTITY_INTENT_STORAGE_KEY = "auth_identity_intent";
const AUTH_BASE_PATH = "/api/auth";
const SESSION_BINDING_STORAGE_KEY = "session_binding";
const SESSION_STORAGE_KEYS = new Set([BETTER_AUTH_TOKEN_STORAGE_KEY, BETTER_AUTH_SESSION_DATA_STORAGE_KEY, SESSION_BINDING_STORAGE_KEY]);
const EXPIRED_CREDENTIAL = "expired";

type SessionBinding = { userId: string; credential: string };

const credentialKey = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 32);

const sessionUserId = (session: unknown): string | null => {
  const id = (session as { user?: { id?: unknown } } | null)?.user?.id;
  return typeof id === "string" && id.trim() ? id.trim() : null;
};

export const launcherServerId = (): string | null => {
  const id = process.env.STELLA_LAUNCHER_SERVER_ID?.trim() ?? "";
  return SERVER_ID_PATTERN.test(id) ? id : null;
};

export const authStoragePathForServer = (serverId: string | null): string => {
  const userData = app.getPath("userData");
  return serverId && SERVER_ID_PATTERN.test(serverId)
    ? path.join(userData, "servers", serverId, AUTH_STORAGE_FILE)
    : path.join(userData, AUTH_STORAGE_FILE);
};

export const serverDataDir = (serverId: string): string | null =>
  SERVER_ID_PATTERN.test(serverId)
    ? path.join(app.getPath("userData"), "servers", serverId)
    : null;

const readServerAuthFile = (serverId: string): Record<string, string> => {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(authStoragePathForServer(serverId), "utf8"),
    ) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
};

export const hasServerSession = (serverId: string): boolean => {
  const encoded = readServerAuthFile(serverId)[BETTER_AUTH_TOKEN_STORAGE_KEY];
  return Boolean(encoded && unprotectValue(AUTH_STORAGE_SCOPE, encoded)?.trim());
};

export type ServerSessionCheck = "valid" | "expired" | "unreachable";

export const checkServerSession = async (
  serverId: string,
  backendUrl: string,
): Promise<ServerSessionCheck> => {
  const stored = readServerAuthFile(serverId);
  const encoded = stored[BETTER_AUTH_TOKEN_STORAGE_KEY];
  const token = encoded ? unprotectValue(AUTH_STORAGE_SCOPE, encoded)?.trim() : "";
  if (!token) return "expired";
  let response: Response;
  try {
    response = await fetchWithDeadline(
      fetch,
      `${backendUrl}${AUTH_BASE_PATH}/get-session`,
      {
        headers: {
          accept: "application/json",
          origin: DESKTOP_AUTH_ORIGIN,
          authorization: `Bearer ${token}`,
        },
      },
      { label: "sign-in check", timeoutMs: REQUEST_BUDGET_MS.lookup },
    );
  } catch {
    return "unreachable";
  }
  if (response.status === 401) return "expired";
  if (!response.ok) return "unreachable";
  const data = (await response.json().catch(() => undefined)) as unknown;
  if (data === undefined) return "unreachable";
  if (!data || typeof data !== "object") return "expired";
  const rotated = response.headers.get("set-auth-token")?.trim();
  if (rotated && rotated !== token) {
    const file = authStoragePathForServer(serverId);
    const staging = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(
      staging,
      JSON.stringify(
        {
          ...stored,
          [BETTER_AUTH_TOKEN_STORAGE_KEY]: protectValue(AUTH_STORAGE_SCOPE, rotated),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    fs.renameSync(staging, file);
  }
  return "valid";
};

export const forgetServerData = (serverId: string) => {
  const dir = serverDataDir(serverId);
  if (!dir) throw new Error("Invalid server id.");
  for (const value of Object.values(readServerAuthFile(serverId))) {
    deleteProtectedValue(AUTH_STORAGE_SCOPE, value);
  }
  fs.rmSync(dir, { recursive: true, force: true });
};

export const writeServerSession = (
  serverId: string,
  backendUrl: string,
  sessionToken: string,
) => {
  if (!SERVER_ID_PATTERN.test(serverId)) throw new Error("Invalid server id.");
  const values: Record<string, string> = {
    [BETTER_AUTH_TOKEN_STORAGE_KEY]: sessionToken,
    [AUTH_IDENTITY_INTENT_STORAGE_KEY]: "connected",
    [BACKEND_URL_STORAGE_KEY]: backendUrl,
  };
  const encoded = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      protectValue(AUTH_STORAGE_SCOPE, value),
    ]),
  );
  const file = authStoragePathForServer(serverId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const staging = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(staging, JSON.stringify(encoded, null, 2), { mode: 0o600 });
  fs.renameSync(staging, file);
};
class ProtectedStorageUnavailableError extends Error {
  constructor() {
    super("Protected storage is unavailable.");
  }
}

const linuxKeyringUnavailable = () => process.platform === "linux" && !safeStorage.isEncryptionAvailable();

const DEFAULT_STELLA_WEB_URL = "https://stella.sh";
const CHALLENGE_TIMEOUT_MS = 3 * 60_000;
const TURNSTILE_TOKEN_MAX_LENGTH = 4096;

type PendingChallenge = {
  resolve: (token: string) => void;
  timeoutTimer: ReturnType<typeof setTimeout>;
};

const boundedString = (
  value: unknown,
  maxLength: number,
): string | undefined =>
  typeof value === "string" && value.trim()
    ? value.trim().slice(0, maxLength)
    : undefined;

const readAuthFailure = async (
  response: Response,
): Promise<{ error: AuthSessionError; isRecognizedRejection: boolean }> => {
  const requestId = boundedString(
    response.headers.get("x-request-id"),
    128,
  );
  let code: string | undefined;
  let message: string | undefined;
  if (response.headers.get("content-type")?.includes("application/json")) {
    const body = (await response.json().catch(() => null)) as {
      code?: unknown;
      message?: unknown;
      error?: { code?: unknown };
    } | null;
    code = boundedString(body?.code ?? body?.error?.code, 80)?.toUpperCase();
    message = boundedString(body?.message, 160);
  }
  return {
    isRecognizedRejection: isRecognizedAuthRejection({
      status: response.status,
      code,
    }),
    error: {
      kind: "http",
      status: response.status,
      ...(code ? { code } : {}),
      ...(requestId ? { requestId } : {}),
      message: message ?? `Auth request failed with HTTP ${response.status}.`,
    },
  };
};

const withAppHeaders = (init?: HeadersInit): Headers => {
  const headers = new Headers(init);
  if (!headers.has("origin")) {
    headers.set("origin", DESKTOP_AUTH_ORIGIN);
  }
  if (!headers.has("user-agent")) {
    const platform =
      process.platform === "darwin"
        ? "Macintosh"
        : process.platform === "win32"
          ? "Windows"
          : "Linux";
    headers.set("user-agent", `Stella Desktop (${platform})`);
  }
  return headers;
};

const decodeBase64UrlJson = (value: string): unknown => {
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return null;
  }
};

type AuthServiceOptions = {
  authProtocol: string;
  projectDir: string;
  sessionPartition: string;
  runnerTarget: PiRunnerTarget;
  onAuthCallback: (url: string) => void;
  onPairingLink?: (url: string) => void;
  onConnectClaim?: (code: string) => void;
  onAskLink?: (text: string) => void;
  /** A `stella://app?id=<id>` link to one of Stella's own catalog Apps (contracts/catalog-apps.ts). */
  onAppLink?: (app: CatalogApp) => void;
  /** `stella://ask?text=<request>&share=<slug>`: a shared View or App to take in, with the request older Stellas use instead. */
  onShareLink?: (share: string, askText: string | null) => void;
  onSecondInstanceFocus: (activation: SecondInstanceActivation) => void;
  onSessionInvalidated?: () => void;
  /** An account signed in here, or its name changed. */
  onAccountRemembered?: (userId: string) => void;
  onAccountSignedOut?: (userId: string) => void;
  onBrowserSignInResult?: (result: BrowserSignInResult) => void;
};

export class AuthService {
  private pendingBackendUrl: string | null = null;
  private hostAuthAuthenticated = false;
  private hostHasConnectedAccount = false;
  private hostAuthToken: string | null = null;
  private hostAuthTokenEpoch = -1;
  private hostAuthTokenBackendUrl: string | null = null;
  private authStorageCache: Record<string, string | null> | null = null;
  private hostAuthTokenMintPromise: Promise<string | null> | null = null;
  private hostAuthTokenRefreshTimer: ReturnType<typeof setTimeout> | null =
    null;
  private sessionRefreshRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionRefreshPromise: Promise<AuthSessionSnapshot> | null = null;
  private sessionRefreshRetryAttempt = 0;
  private lastSessionSnapshot: AuthSessionSnapshot | null = null;
  private pendingCredentialResync = false;
  private credentialResyncPromise: Promise<void> | null = null;
  private trailingResyncPromise: Promise<void> | null = null;
  private credentialEpoch = 0;
  private exited = false;
  private refreshRetryAttempt = 0;
  private sessionStateDerived = false;
  private powerResumeBound = false;
  private readonly pendingChallenges = new Map<string, PendingChallenge>();
  readonly browserSignIn: BrowserSignIn;

  constructor(private readonly options: AuthServiceOptions) {
    this.browserSignIn = new BrowserSignIn({
      protocol: options.authProtocol.toLowerCase(),
      refused: isDraftCopy(),
      request: (url, init) => this.appFetch(url, init),
      backendUrl: () => this.getBackendUrl(),
      openExternal: (url) => shell.openExternal(url),
      applySessionToken: (token) => this.applySessionToken(token),
      onResult: (result) => this.options.onBrowserSignInResult?.(result),
    });
    // Services are constructed before Electron is ready. Only the isolated
    // harness has a storage provider available at that point. Do not evaluate
    // getBearerToken() for normal runs: reading an encrypted session here
    // poisons the OS storage cache and caches the saved bearer as missing.
    if (!isDevHarness({ isPackaged: app.isPackaged })) {
      return;
    }
    if (isDraftCopy()) {
      delete process.env.STELLA_DEV_HARNESS_SESSION_TOKEN;
      return;
    }
    const harnessSessionToken = resolveDevHarnessSessionToken({
      isPackaged: app.isPackaged,
      hasStoredBearer: Boolean(this.getBearerToken()),
    });
    delete process.env.STELLA_DEV_HARNESS_SESSION_TOKEN;
    if (harnessSessionToken) {
      void this.applySessionToken(harnessSessionToken).catch((error) => {
        console.warn(
          "[auth] Failed to adopt the development harness session:",
          (error as Error).message,
        );
      });
    }
  }

  private getAuthStoragePath() {
    return authStoragePathForServer(launcherServerId());
  }

  private encodeAuthStorageValue(value: string): string {
    return protectValue(AUTH_STORAGE_SCOPE, value);
  }

  private decodeAuthStorageValue(value: string): string | null {
    return unprotectValue(AUTH_STORAGE_SCOPE, value);
  }

  private readAuthStorage(): Record<string, string | null> {
    if (this.authStorageCache) {
      return this.authStorageCache;
    }
    if (isDraftCopy()) {
      this.authStorageCache = {};
      return this.authStorageCache;
    }
    try {
      const raw = fs.readFileSync(this.getAuthStoragePath(), "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const next: Record<string, string | null> = {};
      let unavailable = false;
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value !== "string") {
          continue;
        }
        const read = readProtectedValue(AUTH_STORAGE_SCOPE, value);
        if (!read.ok && read.reason === "unavailable") unavailable = true;
        next[key] = read.ok ? read.value : null;
      }
      if (unavailable) {
        throw new ProtectedStorageUnavailableError();
      }
      this.authStorageCache = next;
      return next;
    } catch (error) {
      if (error instanceof ProtectedStorageUnavailableError) throw error;
      this.authStorageCache = {};
      return this.authStorageCache;
    }
  }

  private readEncodedAuthStorage(): Record<string, string> {
    if (isDraftCopy()) return {};
    try {
      const raw = fs.readFileSync(this.getAuthStoragePath(), "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const encoded: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string") {
          encoded[key] = value;
        }
      }
      return encoded;
    } catch {
      return {};
    }
  }

  private writeAuthStorage(values: Record<string, string | null>) {
    if (isDraftCopy()) {
      this.authStorageCache = Object.fromEntries(
        Object.entries(values).filter(([key]) => !SESSION_STORAGE_KEYS.has(key)),
      );
      return;
    }
    const previousEncoded = this.readEncodedAuthStorage();
    const encoded: Record<string, string> = {};
    for (const [key, value] of Object.entries(values)) {
      if (typeof value === "string") {
        const previousValue = previousEncoded[key];
        encoded[key] =
          previousValue && this.decodeAuthStorageValue(previousValue) === value
            ? previousValue
            : this.encodeAuthStorageValue(value);
      }
    }
    fs.mkdirSync(path.dirname(this.getAuthStoragePath()), { recursive: true });
    fs.writeFileSync(
      this.getAuthStoragePath(),
      JSON.stringify(encoded, null, 2),
      { mode: 0o600 },
    );
    const retained = new Set(Object.values(encoded));
    for (const previousValue of Object.values(previousEncoded)) {
      if (!retained.has(previousValue)) {
        deleteProtectedValue(AUTH_STORAGE_SCOPE, previousValue);
      }
    }
    this.authStorageCache = { ...values };
  }

  private getAuthStorageItem(key: string): string | null {
    const normalizedKey = typeof key === "string" ? key.trim() : "";
    if (!normalizedKey) {
      return null;
    }
    try {
      return this.readAuthStorage()[normalizedKey] ?? null;
    } catch (error) {
      if (error instanceof ProtectedStorageUnavailableError) return null;
      throw error;
    }
  }

  setAuthStorageItem(key: string, value: string | null) {
    const normalizedKey = typeof key === "string" ? key.trim() : "";
    if (!normalizedKey) {
      return;
    }
    const storage = { ...this.readAuthStorage() };
    if (typeof value === "string") {
      storage[normalizedKey] = value;
    } else {
      delete storage[normalizedKey];
    }
    this.writeAuthStorage(storage);
  }

  private clearStoredCredentials() {
    this.invalidateCredentialEpoch();
    this.setAuthStorageItem(BETTER_AUTH_TOKEN_STORAGE_KEY, null);
    this.setAuthStorageItem(BETTER_AUTH_SESSION_DATA_STORAGE_KEY, null);
    this.setAuthStorageItem(SESSION_BINDING_STORAGE_KEY, null);
    this.hostAuthToken = null;
  }

  private clearBearerPreservingCachedIdentity() {
    this.invalidateCredentialEpoch();
    const bound = this.readSessionBinding();
    const boundToBearer = bound?.credential === this.currentCredential();
    this.setAuthStorageItem(BETTER_AUTH_TOKEN_STORAGE_KEY, null);
    this.writeSessionBinding(boundToBearer && bound ? { userId: bound.userId, credential: EXPIRED_CREDENTIAL } : null);
    this.hostAuthToken = null;
  }

  private currentCredential(): string {
    const bearer = this.getBearerToken();
    return bearer ? credentialKey(bearer) : EXPIRED_CREDENTIAL;
  }

  private readSessionBinding(): SessionBinding | null {
    try {
      const parsed = JSON.parse(this.getAuthStorageItem(SESSION_BINDING_STORAGE_KEY) ?? "null") as Partial<SessionBinding> | null;
      return typeof parsed?.userId === "string" && typeof parsed.credential === "string"
        ? { userId: parsed.userId, credential: parsed.credential }
        : null;
    } catch {
      return null;
    }
  }

  private writeSessionBinding(binding: SessionBinding | null) {
    this.setAuthStorageItem(SESSION_BINDING_STORAGE_KEY, binding ? JSON.stringify(binding) : null);
  }

  /** The stored identity, only while it is bound to the credential the host holds now (verified under this bearer, or expired from it). */
  private getBoundStoredSession(): unknown | null {
    const session = this.getStoredSession();
    const userId = sessionUserId(session);
    const binding = this.readSessionBinding();
    return userId && binding?.userId === userId && binding.credential === this.currentCredential() ? session : null;
  }

  private invalidateCredentialEpoch() {
    this.credentialEpoch += 1;
    this.notifyAccountChange();
  }

  private readonly accountListeners = new Set<() => void>();
  private accountNotify: ReturnType<typeof setTimeout> | null = null;

  onAccountChange(listener: () => void): () => void {
    this.accountListeners.add(listener);
    return () => this.accountListeners.delete(listener);
  }

  private notifyAccountChange() {
    if (this.accountNotify || this.accountListeners.size === 0) return;
    this.accountNotify = setTimeout(() => {
      this.accountNotify = null;
      for (const listener of [...this.accountListeners]) listener();
    }, 0);
  }

  private getBearerToken(): string {
    return this.getAuthStorageItem(BETTER_AUTH_TOKEN_STORAGE_KEY)?.trim() ?? "";
  }

  private getStoredSession(): unknown | null {
    const stored = this.getAuthStorageItem(
      BETTER_AUTH_SESSION_DATA_STORAGE_KEY,
    );
    if (stored) {
      try {
        const parsed = JSON.parse(stored) as unknown;
        if (getAuthSessionIdentityIntent(parsed)) return parsed;
      } catch {}
    }
    const hint = this.readAccountHint();
    if (!hint || hint.signedOut || this.storedIntent() === "anonymous") {
      return null;
    }
    return {
      user: {
        id: hint.userId,
        email: hint.email,
        name: hint.name,
        isAnonymous: false,
      },
      session: null,
    };
  }

  private storedIntent(): AuthIdentityIntent | null {
    const stored = this.getAuthStorageItem(AUTH_IDENTITY_INTENT_STORAGE_KEY);
    return stored === "anonymous" || stored === "connected" ? stored : null;
  }

  private getIdentityIntent(): AuthIdentityIntent | null {
    const stored = this.storedIntent();
    if (stored) return stored;
    const fromSession = getAuthSessionIdentityIntent(this.getBoundStoredSession());
    if (fromSession) return fromSession;
    const encoded = this.readEncodedAuthStorage();
    if (
      encoded[BETTER_AUTH_TOKEN_STORAGE_KEY] ||
      encoded[BETTER_AUTH_SESSION_DATA_STORAGE_KEY]
    ) {
      return "connected";
    }
    return null;
  }

  keepLastFrame() {
    try {
      app.keepLastFrame({ hash: [this.getAccountHintPath(), this.getAuthStoragePath()], exists: [this.getAuthStoragePath()] });
    } catch (error) {
      console.warn("[auth] Couldn't name the account record for the last frame.", (error as Error).message);
    }
  }

  private forgetLastFrame() {
    try {
      app.forgetLastFrame();
    } catch (error) {
      console.warn("[auth] Couldn't drop the last frame.", (error as Error).message);
    }
  }

  private getAccountHintPath() {
    return path.join(path.dirname(this.getAuthStoragePath()), ACCOUNT_HINT_FILE);
  }

  readAccountHint(): AccountHint | null {
    if (isDraftCopy()) return null;
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.getAccountHintPath(), "utf8"),
      ) as Record<string, unknown>;
      const userId = typeof parsed.userId === "string" ? parsed.userId.trim() : "";
      if (!userId || userId.length > 256) return null;
      const optional = (value: unknown) =>
        typeof value === "string" && value.trim() ? value.trim().slice(0, 320) : null;
      return {
        userId,
        email: optional(parsed.email),
        name: optional(parsed.name),
        signedOut: parsed.signedOut === true,
      };
    } catch {
      return null;
    }
  }

  private writeAccountHint(hint: AccountHint | null) {
    if (isDraftCopy()) return;
    this.forgetLastFrame();
    const target = this.getAccountHintPath();
    if (!hint) {
      fs.rmSync(target, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(hint), { mode: 0o600 });
  }

  private rememberAccount(session: unknown) {
    const user = (session as { user?: Record<string, unknown> } | null)?.user;
    const userId = typeof user?.id === "string" ? user.id.trim() : "";
    if (!userId || user?.isAnonymous === true) return;
    const text = (value: unknown) =>
      typeof value === "string" && value.trim() ? value.trim() : null;
    const next: AccountHint = {
      userId,
      email: text(user?.email),
      name: text(user?.name),
      signedOut: false,
    };
    const current = this.readAccountHint();
    if (current && !current.signedOut && current.userId !== userId) {
      this.options.runnerTarget.getRunner()?.forgetEnteredValues();
    }
    if (
      current &&
      current.userId === next.userId &&
      current.email === next.email &&
      current.name === next.name &&
      !current.signedOut
    ) {
      return;
    }
    this.options.onAccountRemembered?.(userId);
    try {
      this.writeAccountHint(next);
      this.keepLastFrame();
    } catch (error) {
      console.warn("[auth] Couldn't record the signed-in account.", (error as Error).message);
    }
  }

  forgetAccountHint() {
    this.writeAccountHint(null);
    return { ok: true as const };
  }

  private setIdentityIntent(intent: AuthIdentityIntent) {
    this.setAuthStorageItem(AUTH_IDENTITY_INTENT_STORAGE_KEY, intent);
  }

  /**
   * Better Auth's `bearer` plugin returns a rotated token in `set-auth-token`
   * whenever it refreshes the session, so persisting it keeps this device
   * signed in across the session's sliding renewal.
   */
  private applyAuthResponseToken(response: Response, sentToken: string | null) {
    const token = response.headers.get("set-auth-token");
    if (!token || this.exited) {
      return;
    }
    const trimmed = token.trim();
    if (trimmed && sentToken && trimmed !== this.getBearerToken() && this.getBearerToken() === sentToken) {
      const bound = this.readSessionBinding();
      this.setAuthStorageItem(BETTER_AUTH_TOKEN_STORAGE_KEY, trimmed);
      if (bound?.credential === credentialKey(sentToken)) this.writeSessionBinding({ userId: bound.userId, credential: credentialKey(trimmed) });
    }
  }

  private async authFetch(pathname: string, init: RequestInit = {}) {
    const backendUrl = this.getBackendUrl();
    if (!backendUrl) {
      throw new Error("Stella backend URL is not configured.");
    }
    const headers = withAppHeaders(init.headers);
    const token = this.getBearerToken();
    if (token) {
      headers.set("authorization", `Bearer ${token}`);
    }
    const response = await fetchWithDeadline(
      fetch,
      `${backendUrl}${AUTH_BASE_PATH}${pathname}`,
      { ...init, headers },
      {
        label: "sign-in",
        timeoutMs: REQUEST_BUDGET_MS.lookup,
        signal: init.signal,
      },
    );
    this.applyAuthResponseToken(response, token ?? null);
    return response;
  }

  private async appFetch(
    url: string,
    init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string },
  ): Promise<Response> {
    return await fetchWithDeadline(
      fetch,
      url,
      { ...init, headers: withAppHeaders(init.headers) },
      { label: "sign-in", timeoutMs: REQUEST_BUDGET_MS.call },
    );
  }

  private getChallengeSiteUrl(): string {
    const configured =
      process.env.STELLA_WEB_URL?.trim() ||
      process.env.VITE_STELLA_WEB_URL?.trim() ||
      DEFAULT_STELLA_WEB_URL;
    try {
      return new URL(configured).origin;
    } catch {
      return DEFAULT_STELLA_WEB_URL;
    }
  }

  private resolveChallengeCallback(value: string): boolean {
    let callback: URL;
    try {
      callback = new URL(value);
    } catch {
      return false;
    }
    if (
      callback.protocol.toLowerCase() !==
        `${this.options.authProtocol.toLowerCase()}:` ||
      callback.hostname.toLowerCase() !== AUTH_CHALLENGE_DEEP_LINK_HOST
    ) {
      return false;
    }
    const state = callback.searchParams.get(AUTH_CHALLENGE_STATE_PARAM) ?? "";
    const token =
      callback.searchParams.get(AUTH_CHALLENGE_TOKEN_PARAM)?.trim() ?? "";
    const pending = this.pendingChallenges.get(state);
    if (!pending || !token || token.length > TURNSTILE_TOKEN_MAX_LENGTH) {
      return true;
    }
    this.pendingChallenges.delete(state);
    clearTimeout(pending.timeoutTimer);
    pending.resolve(token);
    return true;
  }

  async getChallengeToken(): Promise<string | undefined> {
    if (!process.env.VITE_TURNSTILE_SITE_KEY?.trim()) return undefined;

    const state = randomUUID();
    const challengeUrl = new URL(
      AUTH_CHALLENGE_PAGE_PATH,
      this.getChallengeSiteUrl(),
    );
    challengeUrl.searchParams.set("client", "desktop");
    challengeUrl.searchParams.set(
      "protocol",
      this.options.authProtocol.toLowerCase(),
    );
    challengeUrl.searchParams.set(AUTH_CHALLENGE_STATE_PARAM, state);

    const token = new Promise<string>((resolve, reject) => {
      const timeoutTimer = setTimeout(() => {
        this.pendingChallenges.delete(state);
        reject(new Error(t("desktop.auth.verificationTimeout")));
      }, CHALLENGE_TIMEOUT_MS);
      timeoutTimer.unref?.();
      this.pendingChallenges.set(state, { resolve, timeoutTimer });
    });
    try {
      await shell.openExternal(challengeUrl.toString());
    } catch (cause) {
      const pending = this.pendingChallenges.get(state);
      if (pending) clearTimeout(pending.timeoutTimer);
      this.pendingChallenges.delete(state);
      throw new Error(t("desktop.auth.verificationBrowser"), { cause });
    }
    return await token;
  }

  private applySessionDerivedState(session: unknown | null) {
    const isAnonymous =
      (session as { user?: { isAnonymous?: boolean | null } } | null)?.user
        ?.isAnonymous === true;
    this.sessionStateDerived = true;
    this.hostAuthAuthenticated = Boolean(session);
    this.setHostHasConnectedAccount(Boolean(session) && !isAnonymous);
  }

  private setHostHasConnectedAccount(hasConnectedAccount: boolean) {
    if (this.hostHasConnectedAccount === hasConnectedAccount) {
      return;
    }
    this.hostHasConnectedAccount = hasConnectedAccount;
    this.notifyAccountChange();
    this.options.runnerTarget
      .getRunner()
      ?.setHasConnectedAccount(hasConnectedAccount);
  }

  private hydrateSessionStateFromDisk() {
    if (this.sessionStateDerived || !this.getBearerToken()) {
      return;
    }
    const stored = this.getAuthStorageItem(
      BETTER_AUTH_SESSION_DATA_STORAGE_KEY,
    );
    if (!stored) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stored);
    } catch {
      this.setAuthStorageItem(BETTER_AUTH_SESSION_DATA_STORAGE_KEY, null);
      return;
    }
    if (!parsed || typeof parsed !== "object") {
      return;
    }
    const isAnonymous =
      (parsed as { user?: { isAnonymous?: boolean | null } }).user
        ?.isAnonymous === true;
    this.hostAuthAuthenticated = true;
    this.setHostHasConnectedAccount(!isAnonymous);
  }

  private async fetchBetterAuthSessionFromNetwork(): Promise<AuthSessionObservation> {
    let response: Response;
    try {
      response = await this.authFetch("/get-session", {
        method: "GET",
        headers: { accept: "application/json" },
      });
    } catch (error) {
      return {
        kind: "unknown",
        error: {
          kind: "network",
          message:
            error instanceof Error
              ? error.message.slice(0, 160)
              : t("desktop.auth.unreachable"),
        },
      };
    }
    if (!response.ok) {
      const failure = await readAuthFailure(response);
      if (failure.isRecognizedRejection) return { kind: "rejected" };
      console.warn("[auth] Session verification did not return a verdict.", {
        status: failure.error.status,
        code: failure.error.code,
        requestId: failure.error.requestId,
      });
      return { kind: "unknown", error: failure.error };
    }
    if (response.status === 204) return { kind: "no_session" };
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return {
        kind: "unknown",
        error: {
          kind: "malformed",
          message: t("desktop.auth.malformedSession"),
        },
      };
    }
    return data === null
      ? { kind: "no_session" }
      : { kind: "authenticated", session: data };
  }

  private clearSessionRetryTimer() {
    if (!this.sessionRefreshRetryTimer) return;
    clearTimeout(this.sessionRefreshRetryTimer);
    this.sessionRefreshRetryTimer = null;
  }

  private scheduleSessionRetry() {
    if (this.exited || this.sessionRefreshRetryTimer || !this.getBearerToken()) return;
    const ceiling = Math.min(
      SESSION_REFRESH_RETRY_MAX_MS,
      SESSION_REFRESH_RETRY_BASE_MS *
        2 ** Math.min(this.sessionRefreshRetryAttempt, 5),
    );
    this.sessionRefreshRetryAttempt += 1;
    const jitter = 1 + (Math.random() * 2 - 1) * SESSION_REFRESH_RETRY_JITTER;
    const timer = setTimeout(
      () => {
        this.sessionRefreshRetryTimer = null;
        void this.revalidateAuthSession().then((snapshot) => {
          if (snapshot.status !== "unknown") this.notifySessionInvalidated();
        });
      },
      Math.round(ceiling * jitter),
    );
    timer.unref?.();
    this.sessionRefreshRetryTimer = timer;
  }

  private commitSessionSnapshot(snapshot: AuthSessionSnapshot) {
    this.lastSessionSnapshot = snapshot;
    if (snapshot.status === "authenticated") {
      this.setIdentityIntent(snapshot.identityIntent);
      this.setAuthStorageItem(
        BETTER_AUTH_SESSION_DATA_STORAGE_KEY,
        JSON.stringify(snapshot.session),
      );
      const userId = sessionUserId(snapshot.session);
      this.writeSessionBinding(userId ? { userId, credential: this.currentCredential() } : null);
      this.applySessionDerivedState(snapshot.session);
      this.rememberAccount(snapshot.session);
      this.sessionRefreshRetryAttempt = 0;
      this.clearSessionRetryTimer();
    } else if (snapshot.status === "unknown") {
      this.scheduleSessionRetry();
    } else if (snapshot.status === "reauth_required") {
      this.clearBearerPreservingCachedIdentity();
      try {
        this.setIdentityIntent("connected");
      } catch (error) {
        console.warn("[auth] Couldn't keep the expired account's identity.", (error as Error).message);
      }
      this.stopAuthRefreshLoop();
    } else {
      this.setIdentityIntent("anonymous");
      this.clearStoredCredentials();
      this.stopAuthRefreshLoop();
    }
    return snapshot;
  }

  private async revalidateAuthSession(): Promise<AuthSessionSnapshot> {
    if (this.sessionRefreshPromise) return await this.sessionRefreshPromise;
    const epoch = this.credentialEpoch;
    const identityIntent = this.getIdentityIntent();
    const staleSession = this.getBoundStoredSession();
    const pending = (async () => {
      if (!this.getBearerToken()) {
        return this.commitSessionSnapshot(
          resolveMissingCredentialSnapshot({ identityIntent, staleSession }),
        );
      }
      const observation = await this.fetchBetterAuthSessionFromNetwork();
      if (epoch !== this.credentialEpoch) {
        return (
          this.lastSessionSnapshot ??
          resolveMissingCredentialSnapshot({
            identityIntent: this.getIdentityIntent(),
            staleSession: this.getBoundStoredSession(),
          })
        );
      }
      return this.commitSessionSnapshot(
        resolveAuthSessionObservation({
          observation,
          identityIntent,
          staleSession,
        }),
      );
    })().finally(() => {
      if (this.sessionRefreshPromise === pending) {
        this.sessionRefreshPromise = null;
      }
    });
    this.sessionRefreshPromise = pending;
    return await pending;
  }

  peekAuthSessionSnapshot(): AuthSessionSnapshot | null {
    if (this.lastSessionSnapshot) return this.lastSessionSnapshot;
    const identityIntent = this.getIdentityIntent();
    const staleSession = this.getBoundStoredSession();
    if (!this.getBearerToken()) {
      if (identityIntent === "connected" && linuxKeyringUnavailable()) return null;
      return resolveMissingCredentialSnapshot({ identityIntent, staleSession });
    }
    if (!staleSession) return null;
    return {
      status: "unknown",
      identityIntent,
      staleSession,
      error: { kind: "network", message: t("desktop.auth.verificationPending") },
    };
  }

  async getAuthSessionSnapshot(options: { allowCached?: boolean } = {}) {
    const identityIntent = this.getIdentityIntent();
    const staleSession = this.getBoundStoredSession();
    if (!this.getBearerToken()) {
      // There is nothing to write on a first start without a keyring. If an existing account
      // is locked, let the interface retry instead of treating its token as missing or expired.
      if (linuxKeyringUnavailable()) {
        if (identityIntent === "connected") throw new ProtectedStorageUnavailableError();
        return resolveMissingCredentialSnapshot({ identityIntent, staleSession });
      }
      return this.commitSessionSnapshot(
        resolveMissingCredentialSnapshot({ identityIntent, staleSession }),
      );
    }
    if (options.allowCached && staleSession) {
      const optimistic: AuthSessionSnapshot = {
        status: "unknown",
        identityIntent,
        staleSession,
        error: {
          kind: "network",
          message: t("desktop.auth.verificationPending"),
        },
      };
      this.lastSessionSnapshot = optimistic;
      void this.revalidateAuthSession();
      return optimistic;
    }
    return await this.revalidateAuthSession();
  }

  async getBetterAuthSession(): Promise<unknown | null> {
    return getAuthSnapshotSession(await this.getAuthSessionSnapshot());
  }

  async signOut(options: SignOutOptions = {}) {
    this.forgetLastFrame();
    const response = await this.authFetch("/sign-out", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    }).catch((error) => {
      console.debug(
        "[auth] sign-out request failed:",
        (error as Error).message,
      );
      return null;
    });
    this.setIdentityIntent("anonymous");
    this.clearStoredCredentials();
    this.stopAuthRefreshLoop();
    this.options.runnerTarget.getRunner()?.forgetEnteredValues();
    const hint = this.readAccountHint();
    if (hint && !hint.signedOut) this.options.onAccountSignedOut?.(hint.userId);
    try {
      this.writeAccountHint(
        options.forgetAccount || !hint ? null : { ...hint, signedOut: true },
      );
    } catch (error) {
      console.warn("[auth] Couldn't update the signed-out account.", (error as Error).message);
    }
    this.lastSessionSnapshot = resolveMissingCredentialSnapshot({
      identityIntent: "anonymous",
      staleSession: null,
    });
    return { ok: response?.ok !== false };
  }

  async revokeSessions() {
    const response = await this.authFetch("/revoke-sessions", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    if (!response.ok) {
      throw new Error(`Session revocation failed with HTTP ${response.status}.`);
    }
    return { ok: true };
  }

  async canCopyLinkedFiles(): Promise<boolean> {
    if (this.exited || !this.hostHasConnectedAccount) return false;
    const epoch = this.credentialEpoch;
    try {
      const sessions = await this.listSessions();
      if (this.exited || epoch !== this.credentialEpoch || !this.hostHasConnectedAccount) return false;
      const now = serverNow();
      const active = sessions.filter((row) => row.expiresAt > now);
      if (!active.some((row) => row.current)) return false;
      // Two auth sessions aren't enough: browser sign-in creates a handoff session too.
      // Only a server that has seen two active chat installs may authorize copies.
      return active.length >= 2 && active.every((row) => row.linkedFileCopiesAllowed === true);
    } catch {
      return false;
    }
  }

  // `/devices` answers any valid session; Better Auth's `/list-sessions` only a
  // session under a day old (403 after that). Servers that predate `/devices`
  // answer 404 there, so fall back to the old route for them.
  async listSessions() {
    let list = await this.authFetch("/devices", {
      method: "GET",
      headers: { accept: "application/json" },
    });
    let legacy = false;
    if (list.status === 404) {
      legacy = true;
      list = await this.authFetch("/list-sessions", {
        method: "GET",
        headers: { accept: "application/json" },
      });
    }
    if (!list.ok) {
      throw new Error(`Session list failed with HTTP ${list.status}.`);
    }
    const parsed: unknown = await list.json().catch(() => null);
    if (!Array.isArray(parsed)) {
      throw new Error(t("desktop.auth.sessionListUnreadable"));
    }
    const rows = parsed as Array<{
      id?: unknown;
      createdAt?: unknown;
      updatedAt?: unknown;
      expiresAt?: unknown;
      ipAddress?: unknown;
      userAgent?: unknown;
      current?: unknown;
      linkedFileCopiesAllowed?: unknown;
    }>;
    let currentId: string | null = null;
    if (legacy) {
      const current = await this.authFetch("/get-session", {
        method: "GET",
        headers: { accept: "application/json" },
      }).catch(() => null);
      if (current?.ok) {
        const body = (await current.json().catch(() => null)) as {
          session?: { id?: unknown };
        } | null;
        currentId =
          typeof body?.session?.id === "string" ? body.session.id : null;
      }
    }
    const time = (value: unknown): number => {
      const parsed =
        typeof value === "number"
          ? value
          : typeof value === "string"
            ? Date.parse(value)
            : Number.NaN;
      return Number.isFinite(parsed) ? parsed : 0;
    };
    return rows
      .filter((row) => typeof row.id === "string" && row.id.length > 0)
      .map((row) => ({
        id: row.id as string,
        createdAt: time(row.createdAt),
        updatedAt: time(row.updatedAt),
        expiresAt: time(row.expiresAt),
        ipAddress: typeof row.ipAddress === "string" ? row.ipAddress : null,
        userAgent: typeof row.userAgent === "string" ? row.userAgent : null,
        current: legacy ? row.id === currentId : row.current === true,
        linkedFileCopiesAllowed: row.linkedFileCopiesAllowed === undefined
          ? undefined
          : row.linkedFileCopiesAllowed === true,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async revokeSessionById(sessionId: string) {
    const response = await this.authFetch("/devices/revoke", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ sessionId }),
    });
    if (response.status === 404 && !(await this.isKnownSessionMissing(response))) {
      return await this.revokeSessionByIdLegacy(sessionId);
    }
    if (response.status === 404) {
      throw new Error(t("desktop.auth.sessionInactive"));
    }
    if (!response.ok) {
      throw new Error(`Session revocation failed with HTTP ${response.status}.`);
    }
    return { ok: true };
  }

  // A 404 from `/devices/revoke` is either "no such session" (the route
  // exists) or a server without the route; only the second falls back.
  private async isKnownSessionMissing(response: Response) {
    const body = (await response.clone().json().catch(() => null)) as {
      message?: unknown;
    } | null;
    return typeof body?.message === "string" && body.message.length > 0;
  }

  private async revokeSessionByIdLegacy(sessionId: string) {
    const list = await this.authFetch("/list-sessions", {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (!list.ok) {
      throw new Error(`Session list failed with HTTP ${list.status}.`);
    }
    const rows = (await list.json().catch(() => [])) as Array<{
      id?: unknown;
      token?: unknown;
    }>;
    const target = rows.find((row) => row.id === sessionId);
    if (!target || typeof target.token !== "string" || !target.token) {
      throw new Error(t("desktop.auth.sessionInactive"));
    }
    const response = await this.authFetch("/revoke-session", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ token: target.token }),
    });
    if (!response.ok) {
      throw new Error(`Session revocation failed with HTTP ${response.status}.`);
    }
    return { ok: true };
  }

  async deleteUser() {
    const response = await this.authFetch("/delete-user", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({ callbackURL: "/" }),
    });
    const body = (await response.json().catch(() => null)) as {
      success?: unknown;
      message?: unknown;
    } | null;
    if (!response.ok || body?.success !== true) {
      const detail = typeof body?.message === "string" && body.message ? ` ${body.message}` : "";
      throw new Error(`Account deletion was not recorded (HTTP ${response.status}).${detail}`);
    }
    this.setIdentityIntent("anonymous");
    this.clearStoredCredentials();
    this.stopAuthRefreshLoop();
    this.options.runnerTarget.getRunner()?.forgetEnteredValues();
    this.writeAccountHint(null);
    this.lastSessionSnapshot = resolveMissingCredentialSnapshot({
      identityIntent: "anonymous",
      staleSession: null,
    });
    return { ok: true, scheduled: body.message !== "User deleted" };
  }

  async applySessionToken(sessionToken: string) {
    const normalized =
      typeof sessionToken === "string" ? sessionToken.trim() : "";
    if (!normalized) {
      throw new Error("Missing session token.");
    }
    if (isDraftCopy()) {
      throw new Error(DRAFT_COPY_SIGN_IN_REFUSED);
    }
    this.forgetLastFrame();
    this.setIdentityIntent("connected");
    this.setAuthStorageItem(BETTER_AUTH_TOKEN_STORAGE_KEY, normalized);
    this.lastSessionSnapshot = {
      status: "unknown",
      identityIntent: "connected",
      staleSession: this.getBoundStoredSession(),
      error: { kind: "network", message: t("desktop.auth.verificationPending") },
    };
    await this.resyncAfterCredentialChange();
    return { ok: true };
  }

  async getAuthTokenResult(): Promise<
    | { ok: true; token: string }
    | { ok: false; reason: "unauthorized" | "http" | "network" }
  > {
    let response: Response;
    try {
      response = await this.authFetch("/token", {
        method: "GET",
        headers: { accept: "application/json" },
      });
    } catch {
      return { ok: false, reason: "network" };
    }
    if (!response.ok) {
      const failure = await readAuthFailure(response);
      if (failure.isRecognizedRejection) {
        return { ok: false, reason: "unauthorized" };
      }
      console.warn("[auth] Token mint did not return a verdict.", {
        status: failure.error.status,
        code: failure.error.code,
        requestId: failure.error.requestId,
      });
      return { ok: false, reason: "http" };
    }
    const data = (await response.json().catch(() => null)) as {
      token?: string;
    } | null;
    const token =
      typeof data?.token === "string" && data.token.trim()
        ? data.token.trim()
        : "";
    noteFreshTokenTime(token);
    return token ? { ok: true, token } : { ok: false, reason: "http" };
  }

  private getRuntimeAuthState(): HostRuntimeAuthRefreshResult {
    const token = this.hostAuthToken?.trim() || null;
    const hasConnectedAccount = this.hostHasConnectedAccount;
    if (token) return { authenticated: true, token, hasConnectedAccount };
    return {
      authenticated: false,
      token: null,
      hasConnectedAccount,
      reason: this.getBearerToken() ? "unavailable" : "signed_out",
    };
  }

  private getDeepLinkUrl(argv: string[]) {
    const protocol = this.options.authProtocol.toLowerCase();
    return (
      argv.find((arg) => arg.toLowerCase().startsWith(`${protocol}://`)) || null
    );
  }

  private isTrustedAuthCallbackUrl(value: string) {
    try {
      const parsed = new URL(value);
      if (
        parsed.protocol.toLowerCase() !==
        `${this.options.authProtocol.toLowerCase()}:`
      ) {
        return false;
      }
      if (parsed.hostname.trim().toLowerCase() !== "oauth") {
        return false;
      }
      const normalizedPath = parsed.pathname.replace(/\/+$/g, "") || "/";
      if (!normalizedPath.startsWith("/callback/")) {
        return false;
      }
      const state = parsed.searchParams.get("state");
      const code = parsed.searchParams.get("code");
      const error = parsed.searchParams.get("error");
      return Boolean(state && (code || error));
    } catch {
      return false;
    }
  }

  stopAuthRefreshLoop() {
    const runner = this.options.runnerTarget.getRunner();
    this.invalidateCredentialEpoch();
    this.clearHostAuthTokenRefreshTimer();
    this.clearSessionRetryTimer();
    this.pendingCredentialResync = false;
    this.refreshRetryAttempt = 0;
    this.sessionStateDerived = false;
    this.hostAuthAuthenticated = false;
    this.hostHasConnectedAccount = false;
    runner?.setHasConnectedAccount(false);
    this.hostAuthToken = null;
    runner?.setAuthToken(null);
  }

  stopForExit() {
    this.exited = true;
    this.credentialEpoch += 1;
    this.clearHostAuthTokenRefreshTimer();
    this.clearSessionRetryTimer();
    this.pendingCredentialResync = false;
    this.refreshRetryAttempt = 0;
    if (this.accountNotify) {
      clearTimeout(this.accountNotify);
      this.accountNotify = null;
    }
  }

  adoptStoredSession() {
    this.hydrateSessionStateFromDisk();
    this.bindPowerResumeRefresh();
    this.ensureHostAuthTokenRefreshArmed();
  }

  bindSingleInstanceHandler() {
    app.on("second-instance", (_event, argv, _cwd, data) => {
      const activation = readSecondInstanceActivation(data);
      const url = this.getDeepLinkUrl(argv);
      const result = url ? this.handleAuthCallback(url) : "rejected";
      if (result === "challenge") {
        activation.onRestored?.("none");
        return;
      }
      this.options.onSecondInstanceFocus(activation);
    });
  }

  bindOpenUrlHandler() {
    app.on("open-url", (event, url) => {
      event.preventDefault();
      this.handleAuthCallback(url);
    });
  }

  captureInitialAuthUrl(argv: string[]) {
    const initialAuthUrl = this.getDeepLinkUrl(argv);
    if (!initialAuthUrl) {
      return;
    }
    this.handleAuthCallback(initialAuthUrl);
  }

  handleAuthCallback(url: string): "challenge" | "auth" | "rejected" {
    if (!url) {
      return "rejected";
    }
    if (this.resolveChallengeCallback(url)) {
      return "challenge";
    }
    if (this.browserSignIn.handleLink(url)) {
      return "auth";
    }
    if (isDraftCopy() && (parsePairingLink(url) || parseConnectClaimLink(url))) {
      console.warn(`[auth] ${DRAFT_COPY_SIGN_IN_REFUSED}`);
      return "rejected";
    }
    if (this.options.onPairingLink && parsePairingLink(url)) {
      this.options.onPairingLink(url);
      return "auth";
    }
    const share = this.options.onShareLink ? sharedViewFromLink(url, this.options.authProtocol) : null;
    if (share) {
      this.options.onShareLink?.(share, askLinkText(url, this.options.authProtocol));
      return "auth";
    }
    const askText = this.options.onAskLink ? askLinkText(url, this.options.authProtocol) : null;
    if (askText) {
      this.options.onAskLink?.(askText);
      return "auth";
    }
    // Opens an App that comes with Stella, on this computer only: no account, so a draft copy takes it too.
    const catalogApp = this.options.onAppLink ? catalogAppFromLink(url, this.options.authProtocol) : null;
    if (catalogApp) {
      this.options.onAppLink?.(catalogApp);
      return "auth";
    }
    const connectCode = this.options.onConnectClaim ? parseConnectClaimLink(url) : null;
    if (connectCode) {
      this.options.onConnectClaim?.(connectCode);
      return "auth";
    }
    if (!this.isTrustedAuthCallbackUrl(url)) {
      console.warn("[security] Rejected untrusted auth callback URL.");
      return "rejected";
    }
    this.options.onAuthCallback(url);
    return "auth";
  }

  getHostAuthAuthenticated() {
    return this.hostAuthAuthenticated;
  }

  getHostHasConnectedAccount() {
    return this.hostHasConnectedAccount;
  }

  hasStoredAccount(): boolean {
    return this.getIdentityIntent() === "connected";
  }

  getBackendUrl(): string | null {
    return (
      readConfiguredBackendUrl(this.pendingBackendUrl) ??
      readConfiguredBackendUrl(
        this.getAuthStorageItem(BACKEND_URL_STORAGE_KEY) ?? undefined,
      )
    );
  }

  configurePiRuntime(config: { backendUrl: string }) {
    const backendBefore = this.getBackendUrl();
    this.pendingBackendUrl = readConfiguredBackendUrl(config.backendUrl);
    // A Linux desktop without Secret Service can use the configured URL for this session.
    // Don't let an optional cache write block the runner or touch existing sealed credentials.
    if (this.pendingBackendUrl && !linuxKeyringUnavailable()) {
      this.setAuthStorageItem(BACKEND_URL_STORAGE_KEY, this.pendingBackendUrl);
    }
    const runner = this.options.runnerTarget.getRunner();
    runner?.setBackendUrl(this.getBackendUrl());
    if (this.getBackendUrl() !== backendBefore) this.notifyAccountChange();
    this.hydrateSessionStateFromDisk();
    if (this.hostAuthToken) {
      runner?.setAuthToken(this.hostAuthToken);
    }
    runner?.setHasConnectedAccount(this.hostHasConnectedAccount);
    this.bindPowerResumeRefresh();
    this.ensureHostAuthTokenRefreshArmed();
  }

  private bindPowerResumeRefresh() {
    if (this.powerResumeBound || !powerMonitor?.on) {
      return;
    }
    this.powerResumeBound = true;
    powerMonitor.on("resume", () => {
      void this.refreshHostAuthTokenIfStale();
    });
  }

  private isHostAuthTokenExpired(token: string): boolean {
    const payload = decodeBase64UrlJson(token.split(".")[1] ?? "");
    const exp = (payload as { exp?: unknown } | null)?.exp;
    return typeof exp === "number" && serverNow() >= exp * 1000;
  }

  private isHostAuthTokenFresh(token: string): boolean {
    const payload = decodeBase64UrlJson(token.split(".")[1] ?? "");
    const exp = (payload as { exp?: unknown } | null)?.exp;
    if (typeof exp !== "number") {
      return true;
    }
    return serverNow() < exp * 1000 - HOST_AUTH_TOKEN_REFRESH_MARGIN_MS;
  }

  private async mintHostAuthToken(): Promise<string | null> {
    if (this.hostAuthTokenMintPromise) {
      return await this.hostAuthTokenMintPromise;
    }
    const mintEpoch = this.credentialEpoch;
    const mintBackendUrl = this.getBackendUrl();
    this.hostAuthTokenMintPromise = (async () => {
      try {
        const result = await this.getAuthTokenResult();
        if (
          this.credentialEpoch !== mintEpoch ||
          this.getBackendUrl() !== mintBackendUrl
        ) {
          return null;
        }
        if (result.ok) {
          if (result.token !== this.hostAuthToken) {
            this.hostAuthToken = result.token;
            this.options.runnerTarget.getRunner()?.setAuthToken(result.token);
          }
          this.hostAuthTokenEpoch = mintEpoch;
          this.hostAuthTokenBackendUrl = mintBackendUrl;
          this.hostAuthAuthenticated = true;
          this.refreshRetryAttempt = 0;
          this.scheduleHostAuthTokenRefresh(result.token);
          return result.token;
        }
        if (result.reason === "unauthorized") {
          const snapshot = resolveAuthSessionObservation({
            observation: { kind: "rejected" },
            identityIntent: this.getIdentityIntent(),
            staleSession: this.getBoundStoredSession(),
          });
          console.info("[auth] Stored session was affirmatively rejected.", {
            nextStatus: snapshot.status,
          });
          this.commitSessionSnapshot(snapshot);
          this.notifySessionInvalidated();
        }
        return null;
      } catch (error) {
        console.warn(
          "[auth] Failed to mint a fresh host auth token:",
          (error as Error).message,
        );
        return null;
      } finally {
        this.hostAuthTokenMintPromise = null;
      }
    })();
    return await this.hostAuthTokenMintPromise;
  }

  private async refreshHostAuthTokenIfStale(): Promise<void> {
    const cached = this.hostAuthToken?.trim() || null;
    if (cached && this.isHostAuthTokenFresh(cached)) {
      return;
    }
    if (!this.getBearerToken()) {
      return;
    }
    await this.mintHostAuthToken();
  }

  getCachedAuthToken(): string | null {
    const cached = this.currentScopeAuthToken();
    return cached && this.isHostAuthTokenFresh(cached) ? cached : null;
  }

  private currentScopeAuthToken(): string | null {
    const cached = this.hostAuthToken?.trim() || null;
    if (
      !cached ||
      this.hostAuthTokenEpoch !== this.credentialEpoch ||
      this.hostAuthTokenBackendUrl !== this.getBackendUrl()
    ) {
      return null;
    }
    return cached;
  }

  prefetchAuthToken(): void {
    if (this.getCachedAuthToken() || !this.getBearerToken()) {
      return;
    }
    void this.getAuthToken().catch(() => undefined);
  }

  /** Null only when nobody is signed in. Signed in with no token that still works throws, so it never reads as signed out. */
  async getAuthToken(options: { forceRefresh?: boolean } = {}): Promise<string | null> {
    const forceRefresh = options.forceRefresh === true;
    const cached = this.getCachedAuthToken();
    if (!forceRefresh && cached) {
      return cached;
    }
    if (this.exited || !this.getBearerToken()) {
      return null;
    }
    const startEpoch = this.credentialEpoch;
    let fresh = (await this.mintHostAuthToken())?.trim() || null;
    if (!fresh && !this.exited && this.credentialEpoch !== startEpoch && this.getBearerToken()) {
      fresh = (await this.mintHostAuthToken())?.trim() || null;
    }
    if (fresh) {
      return fresh;
    }
    if (!this.getBearerToken()) {
      return null;
    }
    const last = this.currentScopeAuthToken();
    if (last && !this.isHostAuthTokenExpired(last)) return last;
    throw this.signInUnconfirmed();
  }

  private signInUnconfirmed(): BackendRequestError {
    return new BackendRequestError({
      code: "UNAVAILABLE",
      message: t("desktop.auth.confirmingSignIn"),
      retryable: true,
      reason: "sign_in_unconfirmed",
    });
  }

  async getBackendToken(request?: { force?: boolean }): Promise<string | null> {
    if (!request?.force) return await this.getAuthToken();
    const { token } = await this.refreshRuntimeAuth();
    if (token || !this.getBearerToken()) return token;
    throw this.signInUnconfirmed();
  }

  async getScheduleScriptAuth(): Promise<{
    baseUrl: string;
    authToken: string;
  } | null> {
    const baseUrl = this.getBackendUrl();
    if (!baseUrl) {
      return null;
    }
    const authToken = (await this.getAuthToken().catch(() => null))?.trim() || null;
    return authToken && this.isHostAuthTokenFresh(authToken)
      ? { baseUrl, authToken }
      : null;
  }

  async refreshRuntimeAuth(): Promise<HostRuntimeAuthRefreshResult> {
    try {
      await withDeadline(
        {
          label: "runtime sign-in refresh",
          timeoutMs: RUNTIME_AUTH_REFRESH_BUDGET_MS,
        },
        () => this.refreshRuntimeAuthState(),
      );
    } catch (error) {
      console.warn(
        "[auth] Runtime auth refresh failed:",
        (error as Error).message,
      );
    }
    return this.getRuntimeAuthState();
  }

  private async refreshRuntimeAuthState(): Promise<void> {
    await this.awaitPendingResync();
    const epoch = this.credentialEpoch;
    if (this.getBackendUrl() && this.getBearerToken()) {
      if (!this.sessionStateDerived) {
        await this.getBetterAuthSession().catch(() => null);
      }
      if (this.getBearerToken()) {
        await this.mintHostAuthToken();
      }
    }
    if (this.credentialEpoch !== epoch) {
      await this.awaitPendingResync();
    }
  }

  private notifySessionInvalidated() {
    try {
      this.options.onSessionInvalidated?.();
    } catch (error) {
      console.warn(
        "[auth] Failed to broadcast auth session invalidation.",
        error,
      );
    }
  }

  private hostAuthRefreshDueAt = 0;
  private dropHibernateHold: (() => void) | null = null;

  private clearHostAuthTokenRefreshTimer() {
    if (!this.hostAuthTokenRefreshTimer) {
      return;
    }
    clearTimeout(this.hostAuthTokenRefreshTimer);
    this.hostAuthTokenRefreshTimer = null;
  }

  private armHostAuthTokenRefresh(delayMs: number) {
    this.clearHostAuthTokenRefreshTimer();
    if (this.exited) return;
    this.hostAuthRefreshDueAt = Date.now() + Math.max(0, delayMs);
    this.dropHibernateHold ??= registerHibernateHold({
      key: "auth-refresh",
      blocker: () => null,
      wakeAt: () => (this.hostAuthTokenRefreshTimer ? this.hostAuthRefreshDueAt : null),
    });
    const timer = setTimeout(
      () => {
        this.hostAuthTokenRefreshTimer = null;
        void this.runScheduledHostAuthRefresh();
      },
      Math.max(0, delayMs),
    );
    timer.unref?.();
    this.hostAuthTokenRefreshTimer = timer;
  }

  private armHostAuthTokenRetry() {
    const ceiling = Math.min(
      HOST_AUTH_TOKEN_RETRY_MAX_MS,
      HOST_AUTH_TOKEN_RETRY_BASE_MS *
        2 ** Math.min(this.refreshRetryAttempt, 8),
    );
    this.refreshRetryAttempt += 1;
    const jitter = 1 + (Math.random() * 2 - 1) * HOST_AUTH_TOKEN_RETRY_JITTER;
    this.armHostAuthTokenRefresh(Math.round(ceiling * jitter));
  }

  private scheduleHostAuthTokenRefresh(token: string) {
    const payload = decodeBase64UrlJson(token.split(".")[1] ?? "");
    const exp = (payload as { exp?: unknown } | null)?.exp;
    this.armHostAuthTokenRefresh(
      typeof exp === "number"
        ? Math.max(
            HOST_AUTH_TOKEN_SCHEDULE_MIN_DELAY_MS,
            exp * 1000 - serverNow() - HOST_AUTH_TOKEN_SCHEDULE_MARGIN_MS,
          )
        : HOST_AUTH_TOKEN_SCHEDULE_FALLBACK_MS,
    );
  }

  private ensureHostAuthTokenRefreshArmed() {
    if (this.hostAuthTokenRefreshTimer) {
      return;
    }
    if (!this.getBackendUrl() || !this.getBearerToken()) {
      return;
    }
    const cached = this.hostAuthToken?.trim();
    if (cached) {
      this.scheduleHostAuthTokenRefresh(cached);
      return;
    }
    const inflight = this.hostAuthTokenMintPromise;
    if (inflight) {
      void inflight
        .catch(() => null)
        .then(() => this.ensureHostAuthTokenRefreshArmed());
      return;
    }
    this.armHostAuthTokenRefresh(0);
  }

  private async runScheduledHostAuthRefresh(): Promise<void> {
    if (this.exited || !this.getBackendUrl() || !this.getBearerToken()) {
      return;
    }
    if (this.pendingCredentialResync) {
      if (this.credentialResyncPromise || this.trailingResyncPromise) {
        await this.awaitPendingResync();
        return;
      }
      await this.resyncAfterCredentialChange();
      return;
    }
    if (!this.sessionStateDerived) {
      await this.getBetterAuthSession().catch(() => null);
      if (!this.getBearerToken()) {
        return;
      }
    }
    const token = await this.mintHostAuthToken();
    if (!token && this.getBearerToken()) {
      this.armHostAuthTokenRetry();
    }
  }

  private async resyncAfterCredentialChange(): Promise<void> {
    this.pendingCredentialResync = true;
    const inflight = this.credentialResyncPromise;
    if (!inflight) {
      return await this.startCredentialResync();
    }
    this.invalidateCredentialEpoch();
    if (this.trailingResyncPromise) {
      return await this.trailingResyncPromise;
    }
    const trailing = (async () => {
      await inflight.catch(() => {});
      await this.startCredentialResync();
    })().catch((error) => {
      console.warn(
        "[auth] Chained credential resync failed:",
        (error as Error).message,
      );
    });
    this.trailingResyncPromise = trailing;
    try {
      await trailing;
    } finally {
      if (this.trailingResyncPromise === trailing) {
        this.trailingResyncPromise = null;
      }
    }
  }

  private startCredentialResync(): Promise<void> {
    const resync = this.runCredentialResync().finally(() => {
      if (this.credentialResyncPromise === resync) {
        this.credentialResyncPromise = null;
      }
    });
    this.credentialResyncPromise = resync;
    return resync;
  }

  private async awaitPendingResync(): Promise<void> {
    for (let depth = 0; depth < 4; depth += 1) {
      const pending =
        this.trailingResyncPromise ?? this.credentialResyncPromise;
      if (!pending) {
        return;
      }
      await pending.catch(() => {});
    }
  }

  private async runCredentialResync(): Promise<void> {
    this.pendingCredentialResync = true;
    this.invalidateCredentialEpoch();
    const inflightMint = this.hostAuthTokenMintPromise;
    if (inflightMint) {
      await inflightMint.catch(() => null);
    }
    this.hostAuthToken = null;
    if (!this.getBackendUrl() || !this.getBearerToken()) {
      return;
    }
    const token = await this.mintHostAuthToken();
    const session = await this.getBetterAuthSession().catch((error) => {
      console.warn(
        "[auth] Failed to re-read the session after a credential change:",
        (error as Error).message,
      );
      return undefined;
    });
    if (token && session !== undefined) {
      this.pendingCredentialResync = false;
      return;
    }
    if (this.getBearerToken()) {
      this.armHostAuthTokenRetry();
    }
  }
}
