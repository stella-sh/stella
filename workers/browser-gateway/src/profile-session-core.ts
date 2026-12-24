import {
  DEVICE_CODE_TTL_MS,
  type DeviceCodeFixtureBinding,
} from "@stella/device-code-fixture/protocol";
import {
  isBrowserStorageSnapshot,
  type BrowserBackend,
  type BrowserCookie,
  type BrowserHandoff,
  type BrowserStorageCookie,
  type BrowserStorageCapture,
  type BrowserStorageSnapshot,
  type SafeObservation,
  type SignInState,
  type TrustedVerification,
} from "./browser-provider.js";
import type {
  DeviceCodeFixtureClient,
  DeviceCodeGrant,
} from "./device-code-fixture-client.js";
import type { BrowserSessionMeter } from "./browser-meter.js";
import { MIN_KNOWN_LENGTH } from "@stella/node-shared/browser/secret-masking.js";
import {
  SecureFillWatch,
  ThreadBrowserSecrets,
  ThreadSecretCache,
  type SecretPage,
} from "./browser-secrets.js";
import { GatewayError, safeErrorCode } from "./errors.js";
import { browserNetworkPolicy } from "./network-policy.js";
import { parseAgentSelector } from "./selectors.js";
import { splitBySignInSite } from "./sign-in-site.js";
import {
  MAX_STORAGE_STATE_BYTES,
  PROFILE_KEY_VERSION,
  decodeKekV1,
  decryptStorageState,
  encryptStorageState,
  snapshotContentMac,
  storageStateBytes,
  type ProfileAad,
} from "./profile-crypto.js";
import {
  PROFILE_ID,
  generationDigest,
  ownerDigest,
  profileDigest,
  sha256Hex,
  stableJson,
  type InteractionEnvelope,
  type OwnerPurgeEnvelope,
  type ProfileResetEnvelope,
  type TurnAuthority,
  type TurnCommandEnvelope,
} from "./protocol.js";
import {
  SESSION_TRANSFER_ALGORITHM,
  createSessionTransferKeyPair,
  decryptSessionTransfer,
  type EncryptedSessionTransfer,
} from "./session-transfer-crypto.js";
import {
  THREAD_SECRETS_TTL_MS,
  type InteractionRecord,
  type ProfileState,
  type ProfileStore,
  type SnapshotPointer,
} from "./profile-store.js";

type GeneratedBrowserGatewayEnv = Readonly<Env>;

export type BrowserGatewayEnv = Omit<
  GeneratedBrowserGatewayEnv,
  "DEVICE_CODE_FIXTURE"
> & {
  readonly DEVICE_CODE_FIXTURE?: NonNullable<
    GeneratedBrowserGatewayEnv["DEVICE_CODE_FIXTURE"]
  > &
    DeviceCodeFixtureBinding;
};

type Clock = () => number;

export type ProfileCoreDependencies = Readonly<{
  store: ProfileStore;
  browser: BrowserBackend;
  bucket: R2Bucket;
  kekV1: string;
  now?: Clock;
  randomUuid?: () => string;
  liveViewTtlMs?: number;
  handoffTimeoutMs?: number;
  keepAliveMs?: number;
  agentIdleTimeoutMs?: number;
  deviceCodeFixture?: DeviceCodeFixtureClient;
  meter?: BrowserSessionMeter;
}>;

type InteractionDetail = Readonly<{
  schemaVersion: 1;
  interactionId: string;
  conversationId: string;
  threadId: string;
  turnId: string;
  kind: "login_takeover" | "device_code";
  state:
    | "pending"
    | "human_control"
    | "resuming"
    | "completed"
    | "canceled"
    | "expired"
    | "failed";
  displayOrigin: string;
  displayTitle?: string;
  revision: number;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
  verificationUri?: string;
  verificationUriComplete?: string;
  userCode?: string;
  loginUrl?: string;
}>;

const boundedString = (
  value: unknown,
  maximum: number,
  minimum = 1,
): string => {
  if (
    typeof value !== "string" ||
    value.length < minimum ||
    value.length > maximum ||
    value.trim() !== value ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new GatewayError("bad_request", 400);
  }
  return value;
};

const exactObject = (
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new GatewayError("bad_request", 400);
  }
  const result = value as Record<string, unknown>;
  const allowed = new Set([...required, ...optional]);
  if (
    required.some((key) => !(key in result)) ||
    Object.keys(result).some((key) => !allowed.has(key))
  ) {
    throw new GatewayError("bad_request", 400);
  }
  return result;
};

const boundedInteger = (
  value: unknown,
  minimum: number,
  maximum: number,
): number => {
  if (
    !Number.isSafeInteger(value) ||
    Number(value) < minimum ||
    Number(value) > maximum
  ) {
    throw new GatewayError("bad_request", 400);
  }
  return Number(value);
};

const safeLocatorSelector = (value: unknown): string =>
  parseAgentSelector(value, { allowRef: true });

const safeVerificationSelector = (value: unknown): string =>
  parseAgentSelector(value, { allowRef: false });

const forbiddenHostname = (hostname: string): boolean => {
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "metadata.google.internal" ||
    lower === "metadata.internal"
  ) {
    return true;
  }
  if (/^(?:127|0|10|169\.254|192\.168)\./u.test(lower)) return true;
  const match172 = /^172\.(\d{1,3})\./u.exec(lower);
  if (match172 && Number(match172[1]) >= 16 && Number(match172[1]) <= 31) {
    return true;
  }
  return (
    lower === "::1" ||
    lower.startsWith("fe80:") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd")
  );
};

const parseOrigin = (value: unknown): string => {
  const raw = boundedString(value, 512);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new GatewayError("navigation_denied", 403);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.origin !== raw ||
    forbiddenHostname(url.hostname)
  ) {
    throw new GatewayError("navigation_denied", 403);
  }
  return url.origin;
};

const parseAllowedOrigins = (value: unknown): readonly string[] => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 24) {
    throw new GatewayError("bad_request", 400);
  }
  const origins = value.map(parseOrigin);
  if (new Set(origins).size !== origins.length) {
    throw new GatewayError("bad_request", 400);
  }
  return origins.sort();
};

const allowedUrl = (
  value: unknown,
  allowedOrigins: readonly string[],
): string => {
  const raw = boundedString(value, 4_096);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new GatewayError("navigation_denied", 403);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    forbiddenHostname(url.hostname) ||
    !allowedOrigins.includes(url.origin)
  ) {
    throw new GatewayError("navigation_denied", 403);
  }
  return url.toString();
};

const sessionCookieDigests = (cookies: readonly BrowserCookie[]): Promise<string[]> =>
  Promise.all(
    cookies
      .filter((cookie) => cookie.httpOnly)
      .map(({ name, domain = "", value }) => sha256Hex(stableJson([name, domain, value]))),
  );

const digestAuthority = async (authority: TurnAuthority) => ({
  conversationDigest: await sha256Hex(
    `conversation\u0000${authority.conversationId}`,
  ),
  threadDigest: await sha256Hex(`thread\u0000${authority.threadId}`),
  turnDigest: await sha256Hex(`turn\u0000${authority.turnId}`),
});

const parseVerification = (
  value: unknown,
  allowedOrigins: readonly string[],
): TrustedVerification => {
  const verification = exactObject(value, [
    "expectedOrigin",
    "authenticatedSelector",
    "loggedOutSelector",
    "resumeUrl",
  ]);
  const result: TrustedVerification = {
    expectedOrigin: parseOrigin(verification.expectedOrigin),
    authenticatedSelector: safeVerificationSelector(
      verification.authenticatedSelector,
    ),
    loggedOutSelector: safeVerificationSelector(
      verification.loggedOutSelector,
    ),
    resumeUrl: allowedUrl(verification.resumeUrl, allowedOrigins),
  };
  if (!allowedOrigins.includes(result.expectedOrigin)) {
    throw new GatewayError("navigation_denied", 403);
  }
  if (new URL(result.resumeUrl).origin !== result.expectedOrigin) {
    throw new GatewayError("navigation_denied", 403);
  }
  if (result.authenticatedSelector === result.loggedOutSelector) {
    throw new GatewayError("bad_request", 400);
  }
  return result;
};

const UNRECEIPTED_ACTIONS: ReadonlySet<string> = new Set([
  "browser.screenshot",
  "browser.evaluate",
  "browser.cookies",
  "browser.set_cookies",
  "browser.requests",
  "browser.response_body",
  "browser.text",
  "browser.observe",
  "browser.tabs",
]);

/** What a page showed is not kept: a repeated command is not run again and answers without the page. */
const withoutObservation = (response: unknown): unknown => {
  const { data, ...rest } = response as { data?: { observation?: SafeObservation } };
  return data?.observation ? { ...rest, data: { ...data, observation: null } } : response;
};

const MAX_SAVED_SECRET_CHARS = 512 * 1024;
// sha256 of "browser-account-secure-values"; a thread's key hashes "browser-secrets\0<thread>".
const SECURE_VALUES_KEY = "624840f5699ae49f636e89dd5086b126833e2e477cce42c81cd29a810c50a26a";
const MAX_SECURE_VALUES = 100;
const DEFAULT_KEEP_ALIVE_MS = 600_000;
const DEFAULT_AGENT_IDLE_TIMEOUT_MS = 90_000;
const IDLE_CHECKPOINT_RETRY_MS = 15_000;
const MAX_IDLE_CHECKPOINT_RETRIES = 3;
const DEFAULT_PROFILE_DIGEST = profileDigest(PROFILE_ID);

type SecureValue = Readonly<{ value: string; at: number }>;

const interactionTerminal = (state: InteractionRecord["state"]): boolean =>
  ["completed", "canceled", "expired", "failed"].includes(state);

const cookieDomainMatches = (hostname: string, domain: string): boolean => {
  const normalized = domain.startsWith(".") ? domain.slice(1) : domain;
  return hostname === normalized || hostname.endsWith(`.${normalized}`);
};

const parseBrowserStorageSnapshot = (
  value: unknown,
  displayOrigin: string,
): BrowserStorageSnapshot => {
  const state = exactObject(value, ["cookies", "origins"]);
  if (
    !Array.isArray(state.cookies) ||
    state.cookies.length > 128 ||
    !Array.isArray(state.origins) ||
    state.origins.length !== 0
  ) {
    throw new GatewayError("verification_failed", 409);
  }
  const hostname = new URL(displayOrigin).hostname;
  const cookies = state.cookies.map((entry) => {
    const cookie = exactObject(entry, [
      "name",
      "value",
      "domain",
      "path",
      "expires",
      "httpOnly",
      "secure",
      "sameSite",
    ]);
    const name = boundedString(cookie.name, 256);
    const cookieValue = boundedString(cookie.value, 8_192, 0);
    const domain = boundedString(cookie.domain, 512);
    const path = boundedString(cookie.path, 2_048);
    const expires = Number(cookie.expires);
    if (
      !cookieDomainMatches(hostname, domain.toLowerCase()) ||
      !path.startsWith("/") ||
      !Number.isFinite(expires) ||
      expires < -1 ||
      typeof cookie.httpOnly !== "boolean" ||
      typeof cookie.secure !== "boolean" ||
      !["Strict", "Lax", "None"].includes(String(cookie.sameSite))
    ) {
      throw new GatewayError("verification_failed", 409);
    }
    return {
      name,
      value: cookieValue,
      domain,
      path,
      expires,
      httpOnly: cookie.httpOnly,
      secure: cookie.secure,
      sameSite: cookie.sameSite as BrowserStorageCookie["sameSite"],
    };
  });
  if (cookies.length === 0) {
    throw new GatewayError("verification_failed", 409);
  }
  return { cookies, origins: [] };
};

export class BrowserProfileSessionCore {
  private readonly store: ProfileStore;
  private readonly browser: BrowserBackend;
  private readonly bucket: R2Bucket;
  private readonly kekV1: string;
  private readonly now: Clock;
  private readonly randomUuid: () => string;
  private readonly liveViewTtlMs: number;
  private readonly handoffTimeoutMs: number;
  private readonly keepAliveMs: number;
  private readonly agentIdleTimeoutMs: number;
  private readonly deviceCodeFixture: DeviceCodeFixtureClient | undefined;
  private readonly meter: BrowserSessionMeter | undefined;
  private readonly secrets = new ThreadSecretCache();
  private readonly secureFills = new SecureFillWatch();
  private secureValues: readonly SecureValue[] | undefined;
  private secureValuesAt: number | null | undefined;
  private purgedOwnerDigest: string | undefined;
  private signedInPage?: Readonly<{ url: string; participantKey: string }>;
  private idleCheckpointFailures = 0;
  private idleCheckpointRetryAt: number | undefined;
  private activeParticipantKey: string | undefined;
  private cachedParticipant:
    | Readonly<{
        threadId: string;
        turnId: string;
        attemptGeneration: number;
        key: string;
      }>
    | undefined;
  private lastKnownSnapshotMac:
    | Readonly<{ key: string; objectSha256: string; mac: string }>
    | undefined;
  private cachedIdentity:
    | Readonly<{
        ownerId: string;
        ownerGeneration: string;
        ownerDigest: string;
        ownerGenerationDigest: string;
        profileDigest: string;
      }>
    | undefined;

  constructor(dependencies: ProfileCoreDependencies) {
    this.store = dependencies.store;
    this.browser = dependencies.browser;
    this.bucket = dependencies.bucket;
    this.kekV1 = dependencies.kekV1;
    this.now = dependencies.now ?? Date.now;
    this.randomUuid = dependencies.randomUuid ?? (() => crypto.randomUUID());
    this.liveViewTtlMs = dependencies.liveViewTtlMs ?? 300_000;
    this.handoffTimeoutMs = dependencies.handoffTimeoutMs ?? 600_000;
    this.keepAliveMs = dependencies.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
    this.agentIdleTimeoutMs =
      dependencies.agentIdleTimeoutMs ?? DEFAULT_AGENT_IDLE_TIMEOUT_MS;
    this.deviceCodeFixture = dependencies.deviceCodeFixture;
    this.meter = dependencies.meter;
    this.store.bootstrap();
  }

  private async participantKey(authority: TurnAuthority): Promise<string> {
    if (
      this.cachedParticipant &&
      this.cachedParticipant.threadId === authority.threadId &&
      this.cachedParticipant.turnId === authority.turnId &&
      this.cachedParticipant.attemptGeneration === authority.attemptGeneration
    ) {
      return this.cachedParticipant.key;
    }
    const key = await sha256Hex(
      `participant\u0000${authority.threadId}\u0000${authority.turnId}\u0000${authority.attemptGeneration}`,
    );
    this.cachedParticipant = {
      threadId: authority.threadId,
      turnId: authority.turnId,
      attemptGeneration: authority.attemptGeneration,
      key,
    };
    return key;
  }

  currentSessionId(): string | undefined {
    return this.store.getState()?.browserSessionId;
  }

  async closeForBudget(sessionId: string): Promise<void> {
    const state = this.store.getState();
    if (state?.browserSessionId === sessionId) await this.closeBrowser(state);
    else await this.closeRemoteSession(sessionId);
  }

  private async identity(authority: {
    ownerId: string;
    ownerGeneration: string;
  }): Promise<{
    ownerDigest: string;
    ownerGenerationDigest: string;
    profileDigest: string;
  }> {
    if (
      this.cachedIdentity &&
      this.cachedIdentity.ownerId === authority.ownerId &&
      this.cachedIdentity.ownerGeneration === authority.ownerGeneration
    ) {
      return {
        ownerDigest: this.cachedIdentity.ownerDigest,
        ownerGenerationDigest: this.cachedIdentity.ownerGenerationDigest,
        profileDigest: this.cachedIdentity.profileDigest,
      };
    }
    const [owner, generation, profile] = await Promise.all([
      ownerDigest(authority.ownerId),
      generationDigest(authority.ownerGeneration),
      DEFAULT_PROFILE_DIGEST,
    ]);
    this.cachedIdentity = {
      ownerId: authority.ownerId,
      ownerGeneration: authority.ownerGeneration,
      ownerDigest: owner,
      ownerGenerationDigest: generation,
      profileDigest: profile,
    };
    return {
      ownerDigest: owner,
      ownerGenerationDigest: generation,
      profileDigest: profile,
    };
  }

  private deviceCodeAad(state: ProfileState): ProfileAad {
    return {
      schemaVersion: 1,
      keyVersion: PROFILE_KEY_VERSION,
      ownerDigest: state.ownerDigest,
      profileDigest: state.profileDigest,
      profileEpoch: state.profileEpoch,
      snapshotRevision: 1,
    };
  }

  private async encryptDeviceCode(
    state: ProfileState,
    interactionId: string,
    deviceCode: string,
  ): Promise<Readonly<Record<string, unknown>>> {
    const encrypted = await encryptStorageState({
      storageState: { interactionId, deviceCode },
      aad: this.deviceCodeAad(state),
      kekV1: this.kekV1,
    });
    try {
      const envelope = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(encrypted.bytes),
      ) as unknown;
      if (
        typeof envelope !== "object" ||
        envelope === null ||
        Array.isArray(envelope)
      ) {
        throw new Error("invalid encrypted device code");
      }
      return envelope as Readonly<Record<string, unknown>>;
    } catch {
      throw new GatewayError("internal_error", 500);
    }
  }

  private secretsAad(state: ProfileState, threadDigest: string): ProfileAad {
    return {
      schemaVersion: 1,
      keyVersion: PROFILE_KEY_VERSION,
      ownerDigest: state.ownerDigest,
      profileDigest: threadDigest,
      profileEpoch: state.profileEpoch,
      snapshotRevision: 1,
    };
  }

  private secretsDigest(authority: TurnAuthority): Promise<string> {
    return sha256Hex(`browser-secrets\u0000${authority.threadId}`);
  }

  private async threadSecrets(
    state: ProfileState,
    threadDigest: string,
  ): Promise<ThreadBrowserSecrets> {
    const cached = this.secrets.get(threadDigest);
    if (cached) return cached;
    const sealed = this.store.getSecrets(threadDigest);
    const saved = sealed
      ? await decryptStorageState({
          bytes: sealed,
          aad: this.secretsAad(state, threadDigest),
          kekV1: this.kekV1,
        }).catch(() => undefined)
      : undefined;
    const secrets = ThreadBrowserSecrets.from(
      saved as Parameters<typeof ThreadBrowserSecrets.from>[0],
    );
    this.secrets.put(threadDigest, secrets);
    return secrets;
  }

  private async saveThreadSecrets(
    state: ProfileState,
    threadDigest: string,
    secrets: ThreadBrowserSecrets,
    before: string,
  ): Promise<void> {
    const saved = secrets.save(MAX_SAVED_SECRET_CHARS);
    if (saved.secrets.length === 0 || stableJson(saved) === before) return;
    const { bytes } = await encryptStorageState({
      storageState: saved,
      aad: this.secretsAad(state, threadDigest),
      kekV1: this.kekV1,
    });
    this.store.putSecrets(threadDigest, bytes, this.now());
  }

  /** Values any of the account's agents typed with use_secure_value in the last day; hidden from all of them. */
  private async knownSecureValues(state: ProfileState): Promise<readonly SecureValue[]> {
    if (!this.secureValues) {
      const sealed = this.store.getSecrets(SECURE_VALUES_KEY);
      this.secureValues = sealed
        ? ((await decryptStorageState({
            bytes: sealed,
            aad: this.secretsAad(state, SECURE_VALUES_KEY),
            kekV1: this.kekV1,
          }).catch((error: unknown) => {
            console.error(
              JSON.stringify({
                service: "browser-gateway",
                event: "secure_values_unreadable",
                code: safeErrorCode(error),
              }),
            );
            return [];
          })) as readonly SecureValue[])
        : [];
    }
    const oldest = this.now() - THREAD_SECRETS_TTL_MS;
    return this.secureValues.filter((entry) => entry.at > oldest);
  }

  private async rememberSecureValue(state: ProfileState, value: string): Promise<void> {
    if (value.length < MIN_KNOWN_LENGTH) return;
    const at = this.now();
    const known = await this.knownSecureValues(state);
    const next = [...known.filter((entry) => entry.value !== value), { value, at }].slice(
      -MAX_SECURE_VALUES,
    );
    const { bytes } = await encryptStorageState({
      storageState: next,
      aad: this.secretsAad(state, SECURE_VALUES_KEY),
      kekV1: this.kekV1,
    });
    this.store.putSecrets(SECURE_VALUES_KEY, bytes, at);
    this.secureValues = next;
    this.secureValuesAt = at;
  }

  private secureValuesExpireAt(): number | null {
    if (this.secureValuesAt === undefined) {
      this.secureValuesAt = this.store.secretsUpdatedAt(SECURE_VALUES_KEY);
    }
    return this.secureValuesAt === null ? null : this.secureValuesAt + THREAD_SECRETS_TTL_MS;
  }

  private forgetSecureValues(): void {
    this.secureFills.clear();
    this.secureValues = [];
    this.secureValuesAt = null;
  }

  private async decryptDeviceGrant(
    state: ProfileState,
    interaction: InteractionRecord,
  ): Promise<DeviceCodeGrant> {
    const encrypted = interaction.verification?.deviceCodeCiphertext;
    const userCode = interaction.publicDetails?.userCode;
    if (
      typeof encrypted !== "object" ||
      encrypted === null ||
      Array.isArray(encrypted) ||
      typeof userCode !== "string" ||
      !/^[BCDFGHJKLMNPQRSTVWXYZ23456789]{4}-[BCDFGHJKLMNPQRSTVWXYZ23456789]{4}$/u.test(
        userCode,
      )
    ) {
      throw new GatewayError("verification_failed", 409);
    }
    let plaintext: unknown;
    try {
      plaintext = await decryptStorageState({
        bytes: new TextEncoder().encode(stableJson(encrypted)),
        aad: this.deviceCodeAad(state),
        kekV1: this.kekV1,
      });
    } catch {
      throw new GatewayError("verification_failed", 409);
    }
    if (
      typeof plaintext !== "object" ||
      plaintext === null ||
      Array.isArray(plaintext)
    ) {
      throw new GatewayError("verification_failed", 409);
    }
    const value = plaintext as Record<string, unknown>;
    if (
      Object.keys(value).length !== 2 ||
      value.interactionId !== interaction.interactionId ||
      typeof value.deviceCode !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/u.test(value.deviceCode)
    ) {
      throw new GatewayError("verification_failed", 409);
    }
    return { userCode, deviceCode: value.deviceCode };
  }

  private async stateFor(
    authority: { ownerId: string; ownerGeneration: string },
    options: Readonly<{ destructive?: boolean }> = {},
  ): Promise<ProfileState> {
    const identity = await this.identity(authority);
    if (this.purgedOwnerDigest === identity.ownerDigest) {
      throw new GatewayError("profile_conflict", 409);
    }
    const existing = this.store.getState();
    if (!existing) {
      const state: ProfileState = {
        ...identity,
        profileEpoch: 1,
        phase: "AGENT_CONTROL",
        allowedOrigins: [],
        updatedAt: this.now(),
      };
      this.store.putState(state);
      return state;
    }
    if (
      existing.ownerDigest !== identity.ownerDigest ||
      existing.profileDigest !== identity.profileDigest
    ) {
      throw new GatewayError("profile_conflict", 409);
    }
    if (
      existing.ownerGenerationDigest !== identity.ownerGenerationDigest &&
      !options.destructive
    ) {
      throw new GatewayError("profile_conflict", 409);
    }
    return existing;
  }

  private aad(state: ProfileState, revision: number): ProfileAad {
    return {
      schemaVersion: 1,
      keyVersion: PROFILE_KEY_VERSION,
      ownerDigest: state.ownerDigest,
      profileDigest: state.profileDigest,
      profileEpoch: state.profileEpoch,
      snapshotRevision: revision,
    };
  }

  private profilePrefix(state: ProfileState): string {
    return `browser-profiles/${state.ownerDigest}/${state.profileDigest}/`;
  }

  private async deletePrefix(prefix: string): Promise<void> {
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, cursor, limit: 1_000 });
      if (page.objects.length > 0) {
        await this.bucket.delete(page.objects.map((object) => object.key));
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }

  private async loadSnapshot(
    state: ProfileState,
  ): Promise<BrowserStorageSnapshot | undefined> {
    if (!state.snapshot) return undefined;
    const object = await this.bucket.get(state.snapshot.key);
    if (!object) throw new GatewayError("snapshot_unavailable", 409);
    const bytes = new Uint8Array(await object.arrayBuffer());
    const snapshot = await decryptStorageState({
      bytes,
      aad: this.aad(state, state.snapshot.revision),
      kekV1: this.kekV1,
      expectedObjectSha256: state.snapshot.objectSha256,
    });
    if (!isBrowserStorageSnapshot(snapshot)) {
      throw new GatewayError("snapshot_unavailable", 409);
    }
    if (state.snapshot.contentMac) {
      this.lastKnownSnapshotMac = {
        key: state.snapshot.key,
        objectSha256: state.snapshot.objectSha256,
        mac: state.snapshot.contentMac,
      };
    } else {
      const { mac } = await snapshotContentMac({
        storageState: snapshot,
        ownerDigest: state.ownerDigest,
        profileDigest: state.profileDigest,
        profileEpoch: state.profileEpoch,
        kekV1: this.kekV1,
      });
      this.lastKnownSnapshotMac = {
        key: state.snapshot.key,
        objectSha256: state.snapshot.objectSha256,
        mac,
      };
    }
    return snapshot;
  }

  private async ensureBrowser(
    state: ProfileState,
    signingIn = state.phase === "HUMAN_CONTROL",
  ): Promise<ProfileState> {
    if (state.allowedOrigins.length < 1) {
      throw new GatewayError("bad_request", 400);
    }
    const signInOrigin = signingIn ? state.allowedOrigins[0] : undefined;
    let current = state;
    if (state.browserSessionId) {
      const { digest } = await browserNetworkPolicy(state.allowedOrigins, signInOrigin);
      if (state.browserPolicyDigest !== digest) current = await this.closeBrowser(state);
    }
    let acquiredNewSessionId: string | undefined;
    const meter = this.meter;
    try {
      await this.browser.ensure({
        sessionId: current.browserSessionId,
        loadStorageState: async () => {
          const saved = await this.loadSnapshot(current);
          return saved && signInOrigin ? splitBySignInSite(saved, signInOrigin).site : saved;
        },
        allowedOrigins: state.allowedOrigins,
        ...(signInOrigin ? { signInOrigin } : {}),
        ...(meter ? { beforeAcquire: () => meter.admit() } : {}),
        onSessionAcquired: (sessionId, policyDigest) => {
          acquiredNewSessionId = sessionId;
          meter?.acquired(sessionId);
          const at = this.now();
          this.store.clearSessionParticipants(sessionId);
          current = {
            ...current,
            browserSessionId: sessionId,
            browserPolicyDigest: policyDigest,
            lastActivityAt: at,
            updatedAt: at,
          };
          this.store.putState(current);
        },
      });
    } catch (error) {
      if (acquiredNewSessionId && current.browserSessionId === acquiredNewSessionId) {
        await this.closeBrowser(current).catch(() => undefined);
      }
      throw error;
    } finally {
      await meter?.releasePending();
    }
    const at = this.now();
    this.idleCheckpointFailures = 0;
    this.idleCheckpointRetryAt = undefined;
    const sessionId = this.browser.sessionId();
    const policyDigest = this.browser.policyDigest();
    if (
      sessionId &&
      (current.browserSessionId !== sessionId ||
        current.browserPolicyDigest !== policyDigest)
    ) {
      this.store.clearSessionParticipants(sessionId);
      current = {
        ...current,
        browserSessionId: sessionId,
        ...(policyDigest ? { browserPolicyDigest: policyDigest } : {}),
        lastActivityAt: at,
        updatedAt: at,
      };
      this.store.putState(current);
    } else {
      this.store.touchActivity(at);
      current = { ...current, lastActivityAt: at };
    }
    if (current.browserSessionId && this.activeParticipantKey) {
      this.store.recordSessionParticipant(
        current.browserSessionId,
        this.activeParticipantKey,
        at,
      );
    }
    return current;
  }

  private async checkpointStorageState(
    state: ProfileState,
    storageState: BrowserStorageSnapshot,
  ): Promise<ProfileState> {
    if (
      !state.snapshot &&
      storageState.cookies.length === 0 &&
      storageState.origins.length === 0
    ) {
      return state;
    }
    const { mac, canonicalJson } = await snapshotContentMac({
      storageState,
      ownerDigest: state.ownerDigest,
      profileDigest: state.profileDigest,
      profileEpoch: state.profileEpoch,
      kekV1: this.kekV1,
    });
    if (
      state.snapshot &&
      (state.snapshot.contentMac === mac ||
        (this.lastKnownSnapshotMac?.key === state.snapshot.key &&
          this.lastKnownSnapshotMac.objectSha256 ===
            state.snapshot.objectSha256 &&
          this.lastKnownSnapshotMac.mac === mac))
    ) {
      return state;
    }
    const revision = (state.snapshot?.revision ?? 0) + 1;
    const encrypted = await encryptStorageState({
      storageState,
      canonicalJson,
      aad: this.aad(state, revision),
      kekV1: this.kekV1,
    });
    const key = `${this.profilePrefix(state)}epochs/${state.profileEpoch}/snapshots/${revision}-${encrypted.objectSha256}.json.enc`;
    const putResult = await this.bucket.put(key, encrypted.bytes, {
      sha256: encrypted.objectSha256,
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: {
        schema: "1",
        keyVersion: PROFILE_KEY_VERSION,
        objectSha256: encrypted.objectSha256,
      },
    });
    const putSha256 = putResult?.checksums?.toJSON?.().sha256?.toLowerCase();
    const verifiedByPut =
      putResult !== null &&
      putResult !== undefined &&
      putResult.size === encrypted.bytes.byteLength &&
      putSha256 === encrypted.objectSha256;
    if (!verifiedByPut) {
      const written = await this.bucket.get(key);
      if (!written) throw new GatewayError("snapshot_unavailable", 409);
      const writtenBytes = new Uint8Array(await written.arrayBuffer());
      if ((await sha256Hex(writtenBytes)) !== encrypted.objectSha256) {
        await this.bucket.delete(key).catch(() => undefined);
        throw new GatewayError("snapshot_unavailable", 409);
      }
    }
    const pointer: SnapshotPointer = {
      key,
      revision,
      objectSha256: encrypted.objectSha256,
      contentMac: mac,
    };
    const previous = state.snapshot;
    const updated: ProfileState = {
      ...state,
      snapshot: pointer,
      updatedAt: this.now(),
    };
    this.store.putState(updated);
    this.lastKnownSnapshotMac = {
      key,
      objectSha256: encrypted.objectSha256,
      mac,
    };
    if (previous && previous.key !== key) {
      await this.bucket.delete(previous.key).catch(() => undefined);
    }
    return updated;
  }

  private withSavedOrigins(
    saved: BrowserStorageSnapshot | undefined,
    { storageState, captured }: BrowserStorageCapture,
  ): BrowserStorageSnapshot {
    if (!saved) return storageState;
    if (this.browser.restoredPartly) return this.withUnrestored(saved, storageState);
    if (captured === "everything") return storageState;
    if (captured === "cookies") {
      return { cookies: storageState.cookies, origins: saved.origins };
    }
    const current = new Map(storageState.origins.map((entry) => [entry.origin, entry]));
    const origins = saved.origins.flatMap((entry) => {
      const localStorage = current.get(entry.origin)?.localStorage ?? [];
      current.delete(entry.origin);
      return localStorage.length > 0 || entry.indexedDB?.length
        ? [{ ...entry, localStorage }]
        : [];
    });
    return { cookies: storageState.cookies, origins: [...origins, ...current.values()] };
  }

  private withUnrestored(
    saved: BrowserStorageSnapshot,
    live: BrowserStorageSnapshot,
  ): BrowserStorageSnapshot {
    const nameOf = (database: unknown) => (database as { name?: unknown } | null)?.name;
    const origins = new Map(live.origins.map((entry) => [entry.origin, entry]));
    for (const entry of saved.origins) {
      const now = origins.get(entry.origin);
      const databases = now?.indexedDB ?? [];
      const names = new Set(databases.map(nameOf));
      const missing = (entry.indexedDB ?? []).filter((database) => !names.has(nameOf(database)));
      origins.set(entry.origin, {
        origin: entry.origin,
        localStorage: now?.localStorage.length ? now.localStorage : entry.localStorage,
        ...(databases.length + missing.length > 0 ? { indexedDB: [...databases, ...missing] } : {}),
      });
    }
    return { cookies: live.cookies, origins: [...origins.values()] };
  }

  private fitSnapshot(
    storageState: BrowserStorageSnapshot,
    others: BrowserStorageSnapshot = { cookies: [], origins: [] },
  ): BrowserStorageSnapshot {
    const trims = ({ cookies, origins }: BrowserStorageSnapshot) => [
      { kept: "everything", cookies, origins },
      {
        kept: "cookies_and_local_storage",
        cookies,
        origins: origins.map(({ origin, localStorage }) => ({ origin, localStorage })),
      },
      { kept: "cookies", cookies, origins: [] },
    ];
    const join = (own: BrowserStorageSnapshot): BrowserStorageSnapshot => ({
      cookies: [...others.cookies, ...own.cookies],
      origins: [...others.origins, ...own.origins],
    });
    const candidates = [
      ...trims(storageState).map((trim) => ({ kept: trim.kept, value: join(trim) })),
      ...trims(join(storageState)).map(({ kept, ...value }) => ({ kept, value })),
    ];
    for (const { kept, value } of candidates) {
      if (storageStateBytes(value) > MAX_STORAGE_STATE_BYTES) continue;
      if (kept !== "everything") {
        console.warn(
          JSON.stringify({ service: "browser-gateway", event: "snapshot_trimmed", kept }),
        );
      }
      return value;
    }
    throw new GatewayError("snapshot_unavailable", 409);
  }

  private async checkpoint(state: ProfileState): Promise<ProfileState> {
    const capture = await this.browser.storageState();
    const [signInOrigin] = state.allowedOrigins;
    if (
      signInOrigin &&
      state.browserPolicyDigest ===
        (await browserNetworkPolicy([signInOrigin], signInOrigin)).digest
    ) {
      return await this.saveSignInSite(state, signInOrigin, capture);
    }
    const saved =
      capture.captured === "everything" && !this.browser.restoredPartly
        ? undefined
        : await this.loadSnapshot(state);
    return await this.checkpointStorageState(
      state,
      this.fitSnapshot(this.withSavedOrigins(saved, capture)),
    );
  }

  private async saveSignInSite(
    state: ProfileState,
    signInOrigin: string,
    capture: BrowserStorageCapture,
  ): Promise<ProfileState> {
    const saved = splitBySignInSite(
      (await this.loadSnapshot(state)) ?? { cookies: [], origins: [] },
      signInOrigin,
    );
    const { site } = splitBySignInSite(
      this.withSavedOrigins(saved.site, capture),
      signInOrigin,
    );
    return await this.checkpointStorageState(
      state,
      this.fitSnapshot(site, saved.others),
    );
  }

  private async closeRemoteSession(sessionId: string | undefined): Promise<void> {
    const outcome = await this.browser.closeRemote(sessionId);
    if (!sessionId) return;
    if (outcome === "closed") {
      this.meter?.closed(sessionId);
    } else if (outcome === "already_closed") {
      await this.meter?.closedAbsent(sessionId);
    }
    if (outcome === "pending") {
      this.store.putPendingRemoteClose(sessionId, this.now());
    } else {
      this.store.deletePendingRemoteClose(sessionId);
    }
  }

  private async closeBrowser(state: ProfileState): Promise<ProfileState> {
    await this.closeRemoteSession(state.browserSessionId);
    this.store.clearSessionParticipants();
    this.idleCheckpointFailures = 0;
    this.idleCheckpointRetryAt = undefined;
    const updated: ProfileState = {
      ...state,
      browserSessionId: undefined,
      browserPolicyDigest: undefined,
      lastActivityAt: undefined,
      updatedAt: this.now(),
    };
    this.store.putState(updated);
    return updated;
  }

  private assertAgentControl(state: ProfileState): void {
    if (state.phase === "HUMAN_CONTROL") {
      throw new GatewayError("human_control_active", 409);
    }
  }

  private async configure(
    state: ProfileState,
    allowedOrigins: readonly string[],
  ): Promise<ProfileState> {
    if (stableJson(state.allowedOrigins) === stableJson(allowedOrigins)) {
      return state;
    }
    let updated = state;
    if (state.browserSessionId) updated = await this.closeBrowser(state);
    updated = {
      ...updated,
      allowedOrigins,
      browserPolicyDigest: undefined,
      updatedAt: this.now(),
    };
    this.store.putState(updated);
    return updated;
  }

  private validateObservation(
    observation: SafeObservation,
    allowedOrigins: readonly string[],
  ): SafeObservation {
    if (!observation.url) return observation;
    const { origin, protocol } = new URL(observation.url);
    // The browser's own error page and the like: no site to check.
    if (protocol !== "https:" && protocol !== "about:") return observation;
    if (!allowedOrigins.includes(origin)) {
      throw new GatewayError("navigation_denied", 403);
    }
    return observation;
  }

  async turn(envelope: TurnCommandEnvelope): Promise<unknown> {
    const now = this.now();
    let state = await this.stateFor(envelope.authority);
    if (state.activeInteractionId) {
      const active = this.store.getInteraction(state.activeInteractionId);
      if (active) {
        ({ state } = await this.expireIfNeeded(state, active));
      }
    }
    const requestDigest = await sha256Hex(stableJson(envelope.command));
    const existing = this.store.getReceipt(envelope.command.requestId);
    if (existing) {
      if (existing.requestDigest !== requestDigest) {
        throw new GatewayError("profile_conflict", 409);
      }
      return existing.response;
    }
    this.assertAgentControl(state);
    const completed = (data?: unknown) => ({
      schemaVersion: 1 as const,
      outcome: "completed" as const,
      requestId: envelope.command.requestId,
      ...(data === undefined ? {} : { data }),
    });

    const threadDigest = await this.secretsDigest(envelope.authority);
    const callerParticipantKey = await this.participantKey(envelope.authority);
    const secrets = await this.threadSecrets(state, threadDigest);
    const secretsBefore = stableJson(secrets.save(MAX_SAVED_SECRET_CHARS));
    const page: SecretPage = {
      url: async () => {
        state = await this.ensureBrowser(state);
        return this.browser.pageUrl();
      },
    };
    const { params, inserted } = await secrets.substitute(
      envelope.command.action,
      envelope.command.params,
      page,
    );

    const typedSecurely = this.secureFills.secureValue(
      threadDigest,
      envelope.command.action,
      params,
    );
    if (typedSecurely) await this.rememberSecureValue(state, typedSecurely);

    this.activeParticipantKey = callerParticipantKey;
    let response: unknown;
    try {
      switch (envelope.command.action) {
      case "browser.open": {
        const value = exactObject(params, ["allowedOrigins"], ["startUrl"]);
        state = await this.configure(
          state,
          parseAllowedOrigins(value.allowedOrigins),
        );
        state = await this.ensureBrowser(state);
        let observation: SafeObservation | undefined;
        if (value.startUrl !== undefined) {
          const url = allowedUrl(value.startUrl, state.allowedOrigins);
          observation = this.validateObservation(
            await this.browser.navigate(url),
            state.allowedOrigins,
          );
        }
        response = completed({
          profileId: PROFILE_ID,
          profileEpoch: state.profileEpoch,
          restored: Boolean(state.snapshot),
          ...(observation ? { observation } : {}),
        });
        break;
      }
      case "browser.navigate": {
        const value = exactObject(params, ["url"]);
        state = await this.ensureBrowser(state);
        const url = allowedUrl(value.url, state.allowedOrigins);
        try {
          response = completed({
            observation: this.validateObservation(
              await this.browser.navigate(url),
              state.allowedOrigins,
            ),
          });
        } catch (error) {
          if (
            error instanceof GatewayError &&
            error.code === "navigation_denied"
          ) {
            await this.closeBrowser(state);
          }
          throw error;
        }
        break;
      }
      case "browser.observe": {
        exactObject(params, []);
        state = await this.ensureBrowser(state);
        response = completed({
          observation: this.validateObservation(
            await this.browser.observe(),
            state.allowedOrigins,
          ),
        });
        break;
      }
      case "browser.click": {
        const value = exactObject(params, ["selector"]);
        state = await this.ensureBrowser(state);
        await this.browser.click(safeLocatorSelector(value.selector));
        response = completed({ clicked: true });
        break;
      }
      case "browser.fill": {
        const value = exactObject(params, ["selector", "value"]);
        if (typeof value.value !== "string" || value.value.length > 65_536) {
          throw new GatewayError("bad_request", 400);
        }
        state = await this.ensureBrowser(state);
        await this.browser.fill(
          safeLocatorSelector(value.selector),
          value.value,
        );
        response = completed({ filled: true });
        break;
      }
      case "browser.press": {
        const value = exactObject(params, ["selector", "key"]);
        state = await this.ensureBrowser(state);
        await this.browser.press(
          safeLocatorSelector(value.selector),
          boundedString(value.key, 64),
        );
        response = completed({ pressed: true });
        break;
      }
      case "browser.select": {
        const value = exactObject(params, ["selector", "value"]);
        state = await this.ensureBrowser(state);
        await this.browser.select(
          safeLocatorSelector(value.selector),
          boundedString(value.value, 1_024),
        );
        response = completed({ selected: true });
        break;
      }
      case "browser.wait": {
        const value = exactObject(params, ["selector"], ["timeoutMs"]);
        state = await this.ensureBrowser(state);
        await this.browser.wait(
          safeLocatorSelector(value.selector),
          value.timeoutMs === undefined
            ? 10_000
            : boundedInteger(value.timeoutMs, 100, 30_000),
        );
        response = completed({ ready: true });
        break;
      }
      case "browser.tabs": {
        exactObject(params, []);
        state = await this.ensureBrowser(state);
        response = completed({ tabs: await this.browser.tabs() });
        break;
      }
      case "browser.focus_tab": {
        const value = exactObject(params, ["tabId"]);
        state = await this.ensureBrowser(state);
        await this.browser.focusTab(boundedString(value.tabId, 32));
        response = completed({ focused: true });
        break;
      }
      case "browser.back":
      case "browser.forward":
      case "browser.reload": {
        exactObject(params, []);
        state = await this.ensureBrowser(state);
        const direction =
          envelope.command.action === "browser.back"
            ? "back"
            : envelope.command.action === "browser.forward"
              ? "forward"
              : "reload";
        try {
          response = completed({
            observation: this.validateObservation(
              await this.browser.history(direction),
              state.allowedOrigins,
            ),
          });
        } catch (error) {
          if (
            error instanceof GatewayError &&
            error.code === "navigation_denied"
          ) {
            await this.closeBrowser(state);
          }
          throw error;
        }
        break;
      }
      case "browser.hover": {
        const value = exactObject(params, ["selector"]);
        state = await this.ensureBrowser(state);
        await this.browser.hover(safeLocatorSelector(value.selector));
        response = completed({ hovered: true });
        break;
      }
      case "browser.scroll": {
        const value = exactObject(params, ["direction"], ["amount", "selector"]);
        if (
          value.direction !== "up" &&
          value.direction !== "down" &&
          value.direction !== "left" &&
          value.direction !== "right"
        ) {
          throw new GatewayError("bad_request", 400);
        }
        state = await this.ensureBrowser(state);
        await this.browser.scroll({
          direction: value.direction,
          amount:
            value.amount === undefined
              ? 600
              : boundedInteger(value.amount, 1, 20_000),
          ...(value.selector === undefined
            ? {}
            : { selector: safeLocatorSelector(value.selector) }),
        });
        response = completed({ scrolled: true });
        break;
      }
      case "browser.check":
      case "browser.uncheck": {
        const value = exactObject(params, ["selector"]);
        state = await this.ensureBrowser(state);
        const checked = envelope.command.action === "browser.check";
        await this.browser.setChecked(
          safeLocatorSelector(value.selector),
          checked,
        );
        response = completed({ checked });
        break;
      }
      case "browser.text": {
        const value = exactObject(params, ["selector"]);
        state = await this.ensureBrowser(state);
        response = completed({
          text: await this.browser.text(safeLocatorSelector(value.selector)),
        });
        break;
      }
      case "browser.screenshot": {
        const value = exactObject(params, [], ["fullPage"]);
        if (value.fullPage !== undefined && typeof value.fullPage !== "boolean") {
          throw new GatewayError("bad_request", 400);
        }
        state = await this.ensureBrowser(state);
        response = completed({
          screenshot: await this.browser.screenshot({
            fullPage: value.fullPage === true,
          }),
        });
        break;
      }
      case "browser.evaluate": {
        const value = exactObject(params, ["script"], ["arg"]);
        if (
          typeof value.script !== "string" ||
          !value.script.trim() ||
          value.script.length > 512 * 1024
        ) {
          throw new GatewayError("bad_request", 400);
        }
        state = await this.ensureBrowser(state);
        response = completed({
          result: await this.browser.evaluate(value.script, value.arg),
        });
        break;
      }
      case "browser.cookies": {
        const value = exactObject(params, [], ["urls"]);
        if (
          value.urls !== undefined &&
          (!Array.isArray(value.urls) ||
            value.urls.length > 64 ||
            value.urls.some((url) => typeof url !== "string"))
        ) {
          throw new GatewayError("bad_request", 400);
        }
        state = await this.ensureBrowser(state);
        response = completed({
          cookies: await this.browser.cookies(
            value.urls as readonly string[] | undefined,
          ),
        });
        break;
      }
      case "browser.set_cookies": {
        const value = exactObject(params, ["cookies"]);
        if (
          !Array.isArray(value.cookies) ||
          value.cookies.length > 512 ||
          value.cookies.some(
            (cookie) =>
              typeof cookie !== "object" ||
              cookie === null ||
              typeof (cookie as { name?: unknown }).name !== "string" ||
              typeof (cookie as { value?: unknown }).value !== "string",
          )
        ) {
          throw new GatewayError("bad_request", 400);
        }
        state = await this.ensureBrowser(state);
        await this.browser.setCookies(
          value.cookies as Parameters<typeof this.browser.setCookies>[0],
        );
        response = completed({ set: value.cookies.length });
        break;
      }
      case "browser.clear_cookies": {
        exactObject(params, []);
        state = await this.ensureBrowser(state);
        await this.browser.clearCookies();
        response = completed({ cleared: true });
        break;
      }
      case "browser.requests": {
        const value = exactObject(params, [], ["limit"]);
        state = await this.ensureBrowser(state);
        response = completed({
          requests: await this.browser.requests(
            value.limit === undefined ? 100 : boundedInteger(value.limit, 1, 500),
          ),
        });
        break;
      }
      case "browser.response_body": {
        const value = exactObject(params, ["url"]);
        state = await this.ensureBrowser(state);
        response = completed(
          await this.browser.responseBody(boundedString(value.url, 8_192)),
        );
        break;
      }
      case "browser.checkpoint": {
        exactObject(params, []);
        if (!state.browserSessionId) {
          response = completed({
            snapshotRevision: state.snapshot?.revision ?? 0,
          });
          break;
        }
        const participants = this.store.sessionParticipants(
          state.browserSessionId,
        );
        if (!participants.includes(callerParticipantKey)) {
          response = completed({
            snapshotRevision: state.snapshot?.revision ?? 0,
          });
          break;
        }
        if (this.browser.sessionId() !== state.browserSessionId) {
          const status = await this.browser.reattach(
            state.browserSessionId,
            state.browserPolicyDigest,
          );
          if (status === "unavailable") {
            throw new GatewayError("browser_unavailable", 503);
          }
          if (status === "absent") {
            state = await this.closeBrowser(state);
            response = completed({
              snapshotRevision: state.snapshot?.revision ?? 0,
            });
            break;
          }
        }
        state = await this.checkpoint(state);
        const remaining = this.store.removeSessionParticipant(
          state.browserSessionId!,
          callerParticipantKey,
        );
        if (remaining.length === 0) {
          state = await this.closeBrowser(state);
        }
        response = completed({
          snapshotRevision: state.snapshot?.revision ?? 0,
        });
        break;
      }
      case "browser.close": {
        exactObject(params, []);
        if (state.browserSessionId) state = await this.closeBrowser(state);
        response = completed({ closed: true });
        break;
      }
      case "browser.login_takeover": {
        const value = exactObject(
          params,
          ["allowedOrigins", "displayOrigin", "verification"],
          ["displayTitle", "startUrl", "expiresInMs"],
        );
        const allowedOrigins = parseAllowedOrigins(value.allowedOrigins);
        const displayOrigin = parseOrigin(value.displayOrigin);
        if (
          allowedOrigins.length !== 1 ||
          allowedOrigins[0] !== displayOrigin
        ) {
          throw new GatewayError("navigation_denied", 403);
        }
        const verification = parseVerification(
          value.verification,
          allowedOrigins,
        );
        // Nobody should type a password into a sign-in that can't be kept.
        decodeKekV1(this.kekV1);
        if (verification.expectedOrigin !== displayOrigin) {
          throw new GatewayError("navigation_denied", 403);
        }
        const loginUrl =
          value.startUrl === undefined
            ? displayOrigin
            : allowedUrl(value.startUrl, allowedOrigins);
        const agentPage = this.browser.pageUrl();
        const startUrl =
          value.startUrl === undefined &&
          agentPage &&
          new URL(agentPage).origin === displayOrigin
            ? agentPage
            : loginUrl;
        if (state.browserSessionId) {
          const unsaved = state;
          state = await this.checkpoint(unsaved).catch(() => unsaved);
          state = await this.closeBrowser(state);
        }
        state = await this.configure(state, allowedOrigins);
        state = await this.ensureBrowser(state, true);
        let handoff: BrowserHandoff;
        let signedOutCookies: string[];
        try {
          const observation = this.validateObservation(
            await this.browser.navigate(startUrl),
            allowedOrigins,
          );
          if (new URL(observation.url).origin !== displayOrigin) {
            throw new GatewayError("navigation_denied", 403);
          }
          if (!(await this.browser.trustedVerify(verification, "logged_out"))) {
            const seen = await this.browser.signInState(verification, 0);
            throw new GatewayError(
              "verification_failed",
              409,
              seen === "signed_in"
                ? "The page is already signed in, so no private sign-in is needed. Open the site and carry on; sign out first only if another account is wanted"
                : "The sign-in page didn't show loggedOutSelector, or showed both markers. Look at the page: if it is already signed in, carry on without a private sign-in; if it shows a sign-in form, ask again with something visible there, such as input[type=password], and an authenticatedSelector that is not",
            );
          }
          signedOutCookies = await sessionCookieDigests(await this.browser.cookies([startUrl]));
          handoff = await this.browser.startHandoff({
            expectedOrigin: displayOrigin,
            resumeUrl: verification.resumeUrl,
          });
        } catch (error) {
          state = await this.closeBrowser(state);
          throw error;
        }
        const expiresInMs =
          value.expiresInMs === undefined
            ? this.handoffTimeoutMs
            : boundedInteger(value.expiresInMs, 60_000, 30 * 60_000);
        const interactionId = this.randomUuid();
        const authorityDigests = await digestAuthority(envelope.authority);
        const interaction: InteractionRecord = {
          interactionId,
          revision: 1,
          kind: "login_takeover",
          state: "human_control",
          ...authorityDigests,
          attemptGeneration: envelope.authority.attemptGeneration,
          brokerRequestId: envelope.command.requestId,
          requestDigest,
          displayOrigin,
          ...(value.displayTitle === undefined
            ? {}
            : { displayTitle: boundedString(value.displayTitle, 256) }),
          expiresAt: now + expiresInMs,
          createdAt: now,
          updatedAt: now,
          verification: { ...verification, signInPage: startUrl, signedOutCookies },
          publicDetails: { loginUrl },
          handoffId: handoff.handoffId,
          targetId: handoff.targetId,
        };
        this.store.putInteraction(interaction);
        state = {
          ...state,
          phase: "HUMAN_CONTROL",
          activeInteractionId: interactionId,
          updatedAt: now,
        };
        this.store.putState(state);
        response = {
          schemaVersion: 1,
          outcome: "suspended",
          suspension: {
            schemaVersion: 1,
            outcome: "waiting_for_user",
            interactionId,
            interactionRevision: 1,
            interactionKind: "login_takeover",
            toolCallId: interaction.brokerRequestId,
            requestDigest,
            profileId: PROFILE_ID,
            profileEpoch: state.profileEpoch,
            displayOrigin,
            ...(interaction.displayTitle
              ? { displayTitle: interaction.displayTitle }
              : {}),
            expiresAt: interaction.expiresAt,
          },
        };
        break;
      }
      case "device_code.fixture_start": {
        const value = exactObject(params, [], ["expiresInMs"]);
        if (
          value.expiresInMs !== undefined &&
          value.expiresInMs !== DEVICE_CODE_TTL_MS
        ) {
          throw new GatewayError("bad_request", 400);
        }
        if (!this.deviceCodeFixture) {
          throw new GatewayError("browser_unavailable", 503);
        }
        const interactionId = this.randomUuid();
        const authorization = await this.deviceCodeFixture.authorize(
          envelope.command.requestId,
        );
        const deviceCodeCiphertext = await this.encryptDeviceCode(
          state,
          interactionId,
          authorization.deviceCode,
        );
        const displayOrigin = new URL(authorization.verificationUri).origin;
        const authorityDigests = await digestAuthority(envelope.authority);
        const interaction: InteractionRecord = {
          interactionId,
          revision: 1,
          kind: "device_code",
          state: "pending",
          ...authorityDigests,
          attemptGeneration: envelope.authority.attemptGeneration,
          brokerRequestId: envelope.command.requestId,
          requestDigest,
          displayOrigin,
          displayTitle: "Device authorization",
          expiresAt: authorization.expiresAt,
          createdAt: now,
          updatedAt: now,
          publicDetails: {
            verificationUri: authorization.verificationUri,
            verificationUriComplete: authorization.verificationUriComplete,
            userCode: authorization.userCode,
          },
          verification: { deviceCodeCiphertext },
        };
        this.store.putInteraction(interaction);
        state = {
          ...state,
          phase: "HUMAN_CONTROL",
          activeInteractionId: interactionId,
          updatedAt: now,
        };
        this.store.putState(state);
        response = {
          schemaVersion: 1,
          outcome: "suspended",
          suspension: {
            schemaVersion: 1,
            outcome: "waiting_for_user",
            interactionId,
            interactionRevision: 1,
            interactionKind: "device_code",
            toolCallId: interaction.brokerRequestId,
            requestDigest,
            profileId: PROFILE_ID,
            profileEpoch: state.profileEpoch,
            displayOrigin,
            displayTitle: interaction.displayTitle,
            expiresAt: interaction.expiresAt,
          },
        };
        break;
      }
    }
    } finally {
      this.activeParticipantKey = undefined;
    }

    const outcome = response as { outcome: string; data?: unknown };
    if (outcome.outcome === "completed") {
      secrets.hide((await this.knownSecureValues(state)).map((entry) => entry.value));
      response = completed(
        await secrets.mask(
          envelope.command.action,
          params,
          outcome.data,
          page,
          inserted,
        ),
      );
      await this.saveThreadSecrets(state, threadDigest, secrets, secretsBefore);
    }

    if (!UNRECEIPTED_ACTIONS.has(envelope.command.action)) {
      this.store.putReceipt({
        requestId: envelope.command.requestId,
        requestDigest,
        response: withoutObservation(response),
        createdAt: now,
      });
    }
    return response;
  }

  private async exactInteraction(
    envelope: InteractionEnvelope,
  ): Promise<{ state: ProfileState; interaction: InteractionRecord }> {
    const exact = await this.ownedInteraction(envelope);
    if (exact.interaction.revision !== envelope.interactionRevision) {
      throw new GatewayError("stale_interaction", 409);
    }
    return exact;
  }

  private async ownedInteraction(
    envelope: InteractionEnvelope,
  ): Promise<{ state: ProfileState; interaction: InteractionRecord }> {
    const state = await this.stateFor(envelope.authority);
    if (
      envelope.profileId !== PROFILE_ID ||
      envelope.profileEpoch !== state.profileEpoch
    ) {
      throw new GatewayError("stale_interaction", 409);
    }
    const interaction = this.store.getInteraction(envelope.interactionId);
    if (!interaction) {
      throw new GatewayError("stale_interaction", 409);
    }
    const digests = await digestAuthority(envelope.authority);
    if (
      interaction.conversationDigest !== digests.conversationDigest ||
      interaction.threadDigest !== digests.threadDigest ||
      interaction.turnDigest !== digests.turnDigest ||
      interaction.attemptGeneration !== envelope.authority.attemptGeneration
    ) {
      throw new GatewayError("stale_interaction", 409);
    }
    return { state, interaction };
  }

  private detail(
    authority: TurnAuthority,
    interaction: InteractionRecord,
  ): InteractionDetail {
    return {
      schemaVersion: 1,
      interactionId: interaction.interactionId,
      conversationId: authority.conversationId,
      threadId: authority.threadId,
      turnId: authority.turnId,
      kind: interaction.kind,
      state: interaction.state,
      displayOrigin: interaction.displayOrigin,
      ...(interaction.displayTitle
        ? { displayTitle: interaction.displayTitle }
        : {}),
      revision: interaction.revision,
      expiresAt: interaction.expiresAt,
      createdAt: interaction.createdAt,
      updatedAt: interaction.updatedAt,
      ...(interaction.kind === "device_code"
        ? {
            verificationUri: String(
              interaction.publicDetails?.verificationUri ?? "",
            ),
            ...(typeof interaction.publicDetails?.verificationUriComplete ===
            "string"
              ? {
                  verificationUriComplete:
                    interaction.publicDetails.verificationUriComplete,
                }
              : {}),
            userCode: String(interaction.publicDetails?.userCode ?? ""),
          }
        : {
            loginUrl: allowedUrl(
              interaction.publicDetails?.loginUrl ?? interaction.displayOrigin,
              [interaction.displayOrigin],
            ),
          }),
    };
  }

  async sessionTransferCapability(
    envelope: InteractionEnvelope,
  ): Promise<unknown> {
    let { state, interaction } = await this.exactInteraction(envelope);
    ({ state, interaction } = await this.expireIfNeeded(state, interaction));
    if (
      interaction.kind !== "login_takeover" ||
      interaction.state !== "human_control" ||
      state.phase !== "HUMAN_CONTROL" ||
      state.activeInteractionId !== interaction.interactionId
    ) {
      throw new GatewayError("stale_interaction", 409);
    }
    const capabilityId = this.randomUuid();
    const expiresAt = Math.min(this.now() + 2 * 60_000, interaction.expiresAt);
    const keys = await createSessionTransferKeyPair();
    const encrypted = await encryptStorageState({
      storageState: {
        capabilityId,
        interactionId: interaction.interactionId,
        interactionRevision: interaction.revision,
        displayOrigin: interaction.displayOrigin,
        expiresAt,
        privateKeyPkcs8: keys.privateKeyPkcs8,
        hybridSecretKey: keys.hybridSecretKey,
      },
      aad: this.aad(state, interaction.revision),
      kekV1: this.kekV1,
    });
    const encryptedPrivateKey = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(encrypted.bytes),
    ) as Readonly<Record<string, unknown>>;
    interaction = {
      ...interaction,
      verification: {
        ...interaction.verification,
        sessionTransferCapability: encryptedPrivateKey,
      },
      updatedAt: this.now(),
    };
    this.store.putInteraction(interaction);
    return {
      schemaVersion: 1,
      algorithm: SESSION_TRANSFER_ALGORITHM,
      capabilityId,
      interactionId: interaction.interactionId,
      revision: interaction.revision,
      publicKey: keys.publicKey,
      hybridPublicKey: keys.hybridPublicKey,
      expiresAt,
    };
  }

  private async importedStorageState(
    state: ProfileState,
    interaction: InteractionRecord,
    transfer: EncryptedSessionTransfer,
  ): Promise<BrowserStorageSnapshot> {
    const encryptedPrivateKey =
      interaction.verification?.sessionTransferCapability;
    if (
      typeof encryptedPrivateKey !== "object" ||
      encryptedPrivateKey === null ||
      Array.isArray(encryptedPrivateKey)
    ) {
      throw new GatewayError("verification_failed", 409);
    }
    const capability = await decryptStorageState({
      bytes: new TextEncoder().encode(stableJson(encryptedPrivateKey)),
      aad: this.aad(state, interaction.revision),
      kekV1: this.kekV1,
    });
    const record = exactObject(
      capability,
      [
        "capabilityId",
        "interactionId",
        "interactionRevision",
        "displayOrigin",
        "expiresAt",
        "privateKeyPkcs8",
      ],
      ["hybridSecretKey"],
    );
    const capabilityId = boundedString(record.capabilityId, 128);
    if (
      capabilityId !== transfer.capabilityId ||
      record.interactionId !== interaction.interactionId ||
      record.interactionRevision !== interaction.revision ||
      record.displayOrigin !== interaction.displayOrigin ||
      !Number.isSafeInteger(record.expiresAt) ||
      Number(record.expiresAt) <= this.now()
    ) {
      throw new GatewayError("verification_failed", 409);
    }
    const storageState = await decryptSessionTransfer({
      transfer,
      privateKeyPkcs8: boundedString(record.privateKeyPkcs8, 256),
      ...(record.hybridSecretKey === undefined
        ? {}
        : { hybridSecretKey: boundedString(record.hybridSecretKey, 64) }),
      binding: {
        capabilityId,
        interactionId: interaction.interactionId,
        interactionRevision: interaction.revision,
        displayOrigin: interaction.displayOrigin,
      },
    });
    return parseBrowserStorageSnapshot(storageState, interaction.displayOrigin);
  }

  async importSessionTransfer(envelope: InteractionEnvelope): Promise<unknown> {
    if (!envelope.sessionTransfer) {
      throw new GatewayError("bad_request", 400);
    }
    let { state, interaction } = await this.exactInteraction(envelope);
    ({ state, interaction } = await this.expireIfNeeded(state, interaction));
    if (
      interaction.kind !== "login_takeover" ||
      interaction.state !== "human_control" ||
      state.phase !== "HUMAN_CONTROL" ||
      state.activeInteractionId !== interaction.interactionId
    ) {
      throw new GatewayError("stale_interaction", 409);
    }
    if (interaction.verification?.localImportVerified === true) {
      return {
        schemaVersion: 1,
        interactionId: interaction.interactionId,
        revision: interaction.revision,
        verified: true,
      };
    }
    let storageState: BrowserStorageSnapshot;
    try {
      storageState = await this.importedStorageState(
        state,
        interaction,
        envelope.sessionTransfer,
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          service: "browser-profile-session",
          event: "session_transfer_failed",
          stage: "decrypt_and_validate",
          code:
            error instanceof GatewayError ? error.code : "internal_error",
        }),
      );
      throw error;
    }
    const { signInPage, signedOutCookies } = interaction.verification ?? {};
    const verification = {
      signInPage,
      signedOutCookies,
      expectedOrigin: String(interaction.verification?.expectedOrigin ?? ""),
      authenticatedSelector: String(
        interaction.verification?.authenticatedSelector ?? "",
      ),
      loggedOutSelector: String(
        interaction.verification?.loggedOutSelector ?? "",
      ),
      resumeUrl: String(interaction.verification?.resumeUrl ?? ""),
    };
    interaction = {
      ...interaction,
      verification: {
        ...verification,
        sessionTransferConsumedAt: this.now(),
      },
      updatedAt: this.now(),
    };
    this.store.putInteraction(interaction);
    try {
      await this.browser.verifyImportedStorageState({
        storageState,
        verification,
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          service: "browser-profile-session",
          event: "session_transfer_failed",
          stage: "independent_browser_verification",
          code:
            error instanceof GatewayError ? error.code : "internal_error",
        }),
      );
      throw error;
    }
    state = await this.saveSignInSite(state, interaction.displayOrigin, {
      storageState,
      captured: "everything",
    });
    interaction = {
      ...interaction,
      verification: { ...verification, localImportVerified: true },
      updatedAt: this.now(),
    };
    this.store.putInteraction(interaction);
    return {
      schemaVersion: 1,
      interactionId: interaction.interactionId,
      revision: interaction.revision,
      verified: true,
    };
  }

  private async expireIfNeeded(
    state: ProfileState,
    interaction: InteractionRecord,
  ): Promise<{ state: ProfileState; interaction: InteractionRecord }> {
    const ownsHumanControl =
      state.activeInteractionId === interaction.interactionId;
    if (
      !ownsHumanControl &&
      (interactionTerminal(interaction.state) ||
        interaction.expiresAt > this.now())
    ) {
      return { state, interaction };
    }
    if (
      !interactionTerminal(interaction.state) &&
      interaction.expiresAt > this.now()
    ) {
      return { state, interaction };
    }
    const expired: InteractionRecord = interactionTerminal(interaction.state)
      ? interaction
      : {
          ...interaction,
          revision: interaction.revision + 1,
          state: "expired",
          updatedAt: this.now(),
          ...(interaction.kind === "device_code"
            ? { verification: undefined }
            : {}),
        };
    if (expired !== interaction) this.store.putInteraction(expired);
    let updated = state;
    if (ownsHumanControl) {
      if (state.browserSessionId) updated = await this.closeBrowser(state);
      updated = {
        ...updated,
        phase: "AGENT_CONTROL",
        activeInteractionId: undefined,
        updatedAt: this.now(),
      };
      this.store.putState(updated);
    }
    return { state: updated, interaction: expired };
  }

  async interactionStatus(envelope: InteractionEnvelope): Promise<unknown> {
    let exact = await this.exactInteraction(envelope);
    exact = await this.expireIfNeeded(exact.state, exact.interaction);
    return {
      schemaVersion: 1,
      interaction: this.detail(envelope.authority, exact.interaction),
    };
  }

  async expireActive(): Promise<void> {
    const forgetAt = this.secureValuesExpireAt();
    if (forgetAt !== null && this.now() >= forgetAt) {
      this.store.deleteSecrets(SECURE_VALUES_KEY);
      this.forgetSecureValues();
    }
    const state = this.store.getState();
    const interaction = state?.activeInteractionId
      ? this.store.getInteraction(state.activeInteractionId)
      : null;
    if (state && interaction) await this.expireIfNeeded(state, interaction);
    const currentState = this.store.getState();
    if (
      currentState &&
      currentState.phase === "AGENT_CONTROL" &&
      !currentState.activeInteractionId &&
      currentState.browserSessionId
    ) {
      const lastActive = currentState.lastActivityAt ?? currentState.updatedAt;
      const now = this.now();
      if (now >= lastActive + this.agentIdleTimeoutMs) {
        let next = currentState;
        const reattachStatus = await this.browser.reattach(
          currentState.browserSessionId,
          currentState.browserPolicyDigest,
        );
        if (reattachStatus === "absent") {
          this.idleCheckpointFailures = 0;
          this.idleCheckpointRetryAt = undefined;
          await this.closeBrowser(next);
        } else {
          let checkpointFailed = reattachStatus === "unavailable";
          let cause = "reconnect";
          if (!checkpointFailed) {
            try {
              next = await this.checkpoint(next);
            } catch (error) {
              checkpointFailed = true;
              cause = safeErrorCode(error);
            }
          }
          if (checkpointFailed) {
            this.idleCheckpointFailures += 1;
            const retryAt = now + IDLE_CHECKPOINT_RETRY_MS;
            if (
              this.idleCheckpointFailures <= MAX_IDLE_CHECKPOINT_RETRIES &&
              retryAt < lastActive + this.keepAliveMs
            ) {
              this.idleCheckpointRetryAt = retryAt;
              console.error(
                JSON.stringify({
                  service: "browser-gateway",
                  event: "idle_checkpoint_retry_scheduled",
                  attempt: this.idleCheckpointFailures,
                  cause,
                }),
              );
            } else {
              console.error(
                JSON.stringify({
                  service: "browser-gateway",
                  event: "idle_checkpoint_abandoned",
                  attempt: this.idleCheckpointFailures,
                  cause,
                }),
              );
              this.idleCheckpointFailures = 0;
              this.idleCheckpointRetryAt = undefined;
              await this.closeBrowser(next);
            }
          } else {
            this.idleCheckpointFailures = 0;
            this.idleCheckpointRetryAt = undefined;
            await this.closeBrowser(next);
          }
        }
      }
    }
    for (const sessionId of this.store.pendingRemoteCloses()) {
      await this.closeRemoteSession(sessionId);
    }
    if (this.store.pendingRemoteCloses().length > 0) {
      throw new GatewayError("browser_unavailable", 503);
    }
  }

  nextAlarmAt(): number | null {
    const state = this.store.getState();
    let earliest: number | null = null;
    const consider = (ts: number): void => {
      if (earliest === null || ts < earliest) earliest = ts;
    };
    if (state?.activeInteractionId) {
      const interaction = this.store.getInteraction(state.activeInteractionId);
      consider(interaction ? interaction.expiresAt : this.now() + 30_000);
    } else if (
      state &&
      state.phase === "AGENT_CONTROL" &&
      state.browserSessionId
    ) {
      if (this.idleCheckpointRetryAt !== undefined) {
        consider(this.idleCheckpointRetryAt);
      } else {
        const lastActive = state.lastActivityAt ?? state.updatedAt;
        consider(lastActive + this.agentIdleTimeoutMs);
      }
    }
    if (this.store.pendingRemoteCloses().length > 0) {
      consider(this.now() + 30_000);
    }
    const forgetAt = this.secureValuesExpireAt();
    if (forgetAt !== null) consider(forgetAt);
    return earliest;
  }

  hasActiveCleanupDebt(): boolean {
    return (
      this.store.getState()?.activeInteractionId !== undefined ||
      this.store.pendingRemoteCloses().length > 0
    );
  }

  async liveView(envelope: InteractionEnvelope): Promise<unknown> {
    let { state, interaction } = await this.exactInteraction(envelope);
    ({ state, interaction } = await this.expireIfNeeded(state, interaction));
    if (
      interaction.kind !== "login_takeover" ||
      interaction.state !== "human_control" ||
      state.phase !== "HUMAN_CONTROL" ||
      state.activeInteractionId !== interaction.interactionId
    ) {
      throw new GatewayError("stale_interaction", 409);
    }
    state = await this.ensureBrowser(state);
    const handoffState = await this.browser.handoffState();
    if (
      !handoffState.active ||
      handoffState.handoffId !== interaction.handoffId
    ) {
      throw new GatewayError("stale_interaction", 409);
    }
    const url = await this.browser.renewLiveView(
      this.liveViewTtlMs,
      interaction.targetId,
      envelope.viewport,
    );
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new GatewayError("browser_unavailable", 503);
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "live.browser.run" ||
      parsed.username ||
      parsed.password
    ) {
      throw new GatewayError("browser_unavailable", 503);
    }
    return {
      schemaVersion: 1,
      interactionId: interaction.interactionId,
      revision: interaction.revision,
      url,
      expiresAt: Math.min(
        this.now() + this.liveViewTtlMs,
        interaction.expiresAt,
      ),
    };
  }

  private resumeReceipt(
    interaction: InteractionRecord,
    result: "approved" | "canceled" | "expired" | "failed",
    claimedRevision: number,
  ) {
    const safeMessage =
      result === "approved"
        ? "Browser access is ready."
        : result === "canceled"
          ? "Browser access was canceled."
          : result === "expired"
            ? "Browser access expired."
            : "Browser access could not be verified.";
    const state = this.store.getState();
    if (!state) throw new GatewayError("profile_conflict", 409);
    return {
      schemaVersion: 1 as const,
      interactionId: interaction.interactionId,
      interactionRevision: claimedRevision,
      profileId: PROFILE_ID,
      profileEpoch: state.profileEpoch,
      toolCallId: interaction.brokerRequestId,
      requestDigest: interaction.requestDigest,
      result,
      safeMessage,
    };
  }

  async decide(envelope: InteractionEnvelope): Promise<unknown> {
    if (!envelope.decision) throw new GatewayError("bad_request", 400);
    let { state, interaction } = await this.ownedInteraction(envelope);
    if (interaction.revision < envelope.interactionRevision) {
      throw new GatewayError("stale_interaction", 409);
    }
    if (interaction.revision > envelope.interactionRevision) {
      const compatibleReplay =
        (interaction.state === "completed" && envelope.decision === "done") ||
        (interaction.state === "canceled" && envelope.decision === "cancel") ||
        (interaction.state === "failed" && envelope.decision === "done") ||
        interaction.state === "expired";
      if (compatibleReplay) {
        const result =
          interaction.state === "completed"
            ? "approved"
            : interaction.state === "canceled"
              ? "canceled"
              : interaction.state === "expired"
                ? envelope.decision === "cancel"
                  ? "canceled"
                  : "expired"
                : "failed";
        return {
          schemaVersion: 1,
          receipt: this.resumeReceipt(
            interaction,
            result,
            envelope.interactionRevision,
          ),
        };
      }
      if (interaction.state !== "resuming" || envelope.decision !== "done") {
        throw new GatewayError("stale_interaction", 409);
      }
    } else {
      ({ state, interaction } = await this.expireIfNeeded(state, interaction));
    }
    if (
      !interactionTerminal(interaction.state) &&
      (state.phase !== "HUMAN_CONTROL" ||
        state.activeInteractionId !== interaction.interactionId)
    ) {
      throw new GatewayError("stale_interaction", 409);
    }
    if (interaction.state === "expired") {
      return {
        schemaVersion: 1,
        receipt: this.resumeReceipt(
          interaction,
          envelope.decision === "cancel" ? "canceled" : "expired",
          envelope.interactionRevision,
        ),
      };
    }
    if (interactionTerminal(interaction.state)) {
      const result =
        interaction.state === "completed"
          ? "approved"
          : interaction.state === "canceled"
            ? "canceled"
            : "failed";
      return {
        schemaVersion: 1,
        receipt: this.resumeReceipt(
          interaction,
          result,
          envelope.interactionRevision,
        ),
      };
    }

    if (envelope.decision === "cancel") {
      if (interaction.kind === "login_takeover") {
        if (this.browser.sessionId()) {
          await this.browser.completeHandoff().catch(() => undefined);
        }
        if (state.browserSessionId) {
          state = await this.closeBrowser(state);
        }
      }
      interaction = {
        ...interaction,
        revision: interaction.revision + 1,
        state: "canceled",
        updatedAt: this.now(),
        ...(interaction.kind === "device_code"
          ? { verification: undefined }
          : {}),
      };
      this.store.putInteraction(interaction);
      state = {
        ...state,
        phase: "AGENT_CONTROL",
        activeInteractionId: undefined,
        updatedAt: this.now(),
      };
      this.store.putState(state);
      return {
        schemaVersion: 1,
        receipt: this.resumeReceipt(
          interaction,
          "canceled",
          envelope.interactionRevision,
        ),
      };
    }

    if (interaction.kind === "device_code") {
      if (!this.deviceCodeFixture) {
        throw new GatewayError("browser_unavailable", 503);
      }
      const grant = await this.decryptDeviceGrant(state, interaction);
      const providerStatus = await this.deviceCodeFixture.status(grant);
      if (providerStatus.status === "authorization_pending") {
        throw new GatewayError("verification_failed", 409);
      }
      let terminalState: InteractionRecord["state"];
      let receiptResult: "approved" | "canceled" | "expired" | "failed";
      if (
        providerStatus.status === "approved" ||
        providerStatus.status === "already_consumed"
      ) {
        const consumed = await this.deviceCodeFixture.consume(
          grant,
          interaction.interactionId,
        );
        if (consumed.outcome === "approved") {
          terminalState = "completed";
          receiptResult = "approved";
        } else if (consumed.outcome === "access_denied") {
          terminalState = "canceled";
          receiptResult = "canceled";
        } else if (consumed.outcome === "expired_token") {
          terminalState = "expired";
          receiptResult = "expired";
        } else {
          terminalState = "failed";
          receiptResult = "failed";
        }
      } else if (providerStatus.status === "access_denied") {
        terminalState = "canceled";
        receiptResult = "canceled";
      } else if (providerStatus.status === "expired_token") {
        terminalState = "expired";
        receiptResult = "expired";
      } else {
        terminalState = "failed";
        receiptResult = "failed";
      }
      interaction = {
        ...interaction,
        revision: interaction.revision + 1,
        state: terminalState,
        updatedAt: this.now(),
        verification: undefined,
      };
      this.store.putInteraction(interaction);
      state = {
        ...state,
        phase: "AGENT_CONTROL",
        activeInteractionId: undefined,
        updatedAt: this.now(),
      };
      this.store.putState(state);
      return {
        schemaVersion: 1,
        receipt: this.resumeReceipt(
          interaction,
          receiptResult,
          envelope.interactionRevision,
        ),
      };
    }

    if (interaction.verification?.localImportVerified === true) {
      if (this.browser.sessionId()) {
        await this.browser.completeHandoff().catch(() => undefined);
      }
      if (state.browserSessionId) {
        state = await this.closeBrowser(state);
      }
      state = await this.ensureBrowser(state);
      const verification = interaction.verification as TrustedVerification;
      this.validateObservation(
        await this.browser.navigate(
          allowedUrl(verification.resumeUrl, state.allowedOrigins),
        ),
        state.allowedOrigins,
      );
    } else {
      state = await this.ensureBrowser(state);
      await this.browser.completeHandoff();
    }
    interaction = {
      ...interaction,
      revision: interaction.revision + 1,
      state: "resuming",
      updatedAt: this.now(),
      verification: {
        expectedOrigin: interaction.verification?.expectedOrigin,
        authenticatedSelector: interaction.verification?.authenticatedSelector,
        loggedOutSelector: interaction.verification?.loggedOutSelector,
        resumeUrl: interaction.verification?.resumeUrl,
        signInPage: interaction.verification?.signInPage,
        signedOutCookies: interaction.verification?.signedOutCookies,
      },
    };
    this.store.putInteraction(interaction);
    const verification = interaction.verification as TrustedVerification;
    const { signInPage, signedOutCookies } = interaction.verification ?? {};
    // The assistant names the signed-in marker without having seen a signed-in page, so it is often wrong.
    // Then the evidence is the page that showed the sign-in form no longer showing it, with a new session.
    let markerSeen = false;
    const signedIn = async (stage: "done" | "restored"): Promise<boolean> => {
      const seen: string[] = [];
      const look = async (url: string | undefined, timeoutMs: number): Promise<SignInState> => {
        const state = await (url ? this.browser.navigate(url) : Promise.resolve())
          .then(() => this.browser.signInState(verification, timeoutMs))
          .catch((): SignInState => "no_page");
        seen.push(state);
        if (state === "signed_in") markerSeen = true;
        return state;
      };
      const check = async (): Promise<boolean> => {
        if (stage === "done" && (await look(undefined, 1_000)) === "signed_in") return true;
        // Some sign-in pages end the session when opened again, so they come last.
        if (stage === "done" || markerSeen) {
          const resumed = await look(verification.resumeUrl, markerSeen ? 5_000 : 3_000);
          if (resumed === "signed_in" || resumed === "signed_out") return resumed === "signed_in";
        }
        if (typeof signInPage !== "string" || !Array.isArray(signedOutCookies)) return false;
        const there = await look(signInPage, stage === "done" ? 3_000 : 2_000);
        if (there !== "unclear") return there === "signed_in";
        const digests = await sessionCookieDigests(await this.browser.cookies([signInPage]));
        return digests.some((digest) => !signedOutCookies.includes(digest));
      };
      const result = await check();
      console.log(
        JSON.stringify({ service: "browser-gateway", event: "sign_in_checked", stage, result, seen }),
      );
      return result;
    };
    const verified = await signedIn("done");
    if (!verified) {
      state = await this.closeBrowser(state);
      interaction = {
        ...interaction,
        revision: interaction.revision + 1,
        state: "failed",
        updatedAt: this.now(),
      };
      this.store.putInteraction(interaction);
      this.store.putState({
        ...state,
        phase: "AGENT_CONTROL",
        activeInteractionId: undefined,
        updatedAt: this.now(),
      });
      return {
        schemaVersion: 1,
        receipt: this.resumeReceipt(
          interaction,
          "failed",
          envelope.interactionRevision,
        ),
      };
    }

    state = await this.checkpoint(state);
    await this.browser.closeContext();
    state = await this.ensureBrowser(state);
    const restoredVerified = await signedIn("restored");
    state = await this.closeBrowser(state);
    if (!restoredVerified) {
      const saved = await this.loadSnapshot(state);
      if (saved) {
        state = await this.checkpointStorageState(
          state,
          splitBySignInSite(saved, interaction.displayOrigin).others,
        );
      }
      state = {
        ...state,
        phase: "AGENT_CONTROL",
        activeInteractionId: undefined,
        updatedAt: this.now(),
      };
      this.store.putState(state);
      interaction = {
        ...interaction,
        revision: interaction.revision + 1,
        state: "failed",
        updatedAt: this.now(),
      };
      this.store.putInteraction(interaction);
      return {
        schemaVersion: 1,
        receipt: this.resumeReceipt(
          interaction,
          "failed",
          envelope.interactionRevision,
        ),
      };
    }
    interaction = {
      ...interaction,
      revision: interaction.revision + 1,
      state: "completed",
      updatedAt: this.now(),
    };
    this.store.putInteraction(interaction);
    const resumedAt = this.now();
    state = {
      ...state,
      phase: "AGENT_CONTROL",
      activeInteractionId: undefined,
      lastActivityAt: resumedAt,
      updatedAt: resumedAt,
    };
    this.store.putState(state);
    this.signedInPage = {
      url: verification.resumeUrl,
      participantKey: await this.participantKey(envelope.authority),
    };
    return {
      schemaVersion: 1,
      receipt: this.resumeReceipt(
        interaction,
        "approved",
        envelope.interactionRevision,
      ),
    };
  }

  signedInPagePending(): boolean {
    return this.signedInPage !== undefined;
  }

  async openSignedInPage(): Promise<void> {
    const page = this.signedInPage;
    this.signedInPage = undefined;
    let state = this.store.getState();
    if (!page || !state || state.phase !== "AGENT_CONTROL" || state.browserSessionId) return;
    try {
      state = await this.ensureBrowser(state);
      this.validateObservation(
        await this.browser.navigate(page.url),
        state.allowedOrigins,
      );
    } catch {
      state = await this.closeBrowser(this.store.getState() ?? state);
    }
    if (state.browserSessionId) {
      this.store.recordSessionParticipant(
        state.browserSessionId,
        page.participantKey,
        this.now(),
      );
    }
  }

  async reset(envelope: ProfileResetEnvelope): Promise<unknown> {
    const resetDigest = await sha256Hex(stableJson(envelope));
    const existingReceipt = this.store.getReceipt(envelope.requestId);
    if (existingReceipt) {
      if (existingReceipt.requestDigest !== resetDigest) {
        throw new GatewayError("profile_conflict", 409);
      }
      return existingReceipt.response;
    }
    const identity = await this.identity(envelope.authority);
    const state = await this.stateFor(envelope.authority, {
      destructive: true,
    });
    const epoch = state.profileEpoch + 1;
    if (!Number.isSafeInteger(epoch)) {
      throw new GatewayError("internal_error", 500);
    }
    const updated: ProfileState = {
      ...identity,
      profileEpoch: epoch,
      phase: "AGENT_CONTROL",
      allowedOrigins: [],
      updatedAt: this.now(),
    };
    this.store.putState(updated);
    this.store.deleteReceipts();
    this.store.deleteInteractions();
    this.store.deleteSecrets();
    this.store.clearSessionParticipants();
    this.secrets.clear();
    this.forgetSecureValues();
    this.idleCheckpointFailures = 0;
    this.idleCheckpointRetryAt = undefined;
    this.lastKnownSnapshotMac = undefined;
    if (state.browserSessionId) {
      await this.closeRemoteSession(state.browserSessionId);
    }
    await this.deletePrefix(this.profilePrefix(state));
    const response = {
      schemaVersion: 1,
      requestId: envelope.requestId,
      profileId: PROFILE_ID,
      profileEpoch: epoch,
      reset: true,
    };
    this.store.putReceipt({
      requestId: envelope.requestId,
      requestDigest: resetDigest,
      response,
      createdAt: this.now(),
    });
    return response;
  }

  async purge(envelope: OwnerPurgeEnvelope): Promise<unknown> {
    const [owner, profile] = await Promise.all([
      ownerDigest(envelope.ownerId),
      profileDigest(PROFILE_ID),
    ]);
    if (this.purgedOwnerDigest === owner) {
      return {
        schemaVersion: 1,
        requestId: envelope.requestId,
        profileId: PROFILE_ID,
        purged: true,
      };
    }
    const state = this.store.getState();
    if (state && state.ownerDigest !== owner) {
      throw new GatewayError("profile_conflict", 409);
    }
    const unclosed = [
      ...(state?.browserSessionId ? [state.browserSessionId] : []),
      ...this.store.pendingRemoteCloses(),
    ];
    for (const sessionId of unclosed) {
      if ((await this.browser.closeRemote(sessionId)) === "pending") {
        console.warn(
          JSON.stringify({
            service: "browser-gateway",
            event: "purge_left_remote_session_to_expire",
          }),
        );
      }
    }
    await this.deletePrefix(`browser-profiles/${owner}/${profile}/`);
    await this.store.destroy();
    this.secrets.clear();
    this.forgetSecureValues();
    this.idleCheckpointFailures = 0;
    this.idleCheckpointRetryAt = undefined;
    this.lastKnownSnapshotMac = undefined;
    this.cachedIdentity = undefined;
    this.cachedParticipant = undefined;
    this.purgedOwnerDigest = owner;
    return {
      schemaVersion: 1,
      requestId: envelope.requestId,
      profileId: PROFILE_ID,
      purged: true,
    };
  }
}
