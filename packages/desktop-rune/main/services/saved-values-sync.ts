import { createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import path from "node:path";
import { hostname } from "node:os";
import type { TokenProvider } from "@stella/contracts/backend/client";
import { leaseBackendClient, type BackendClientLease } from "@stella/contracts/backend/shared-client";
import type { SavedValuesState } from "@stella/contracts/backend/saved-values";
import {
  SAVED_VALUES_DEVICE_REFRESH_MS,
  SAVED_VALUE_MAX_PAYLOAD_BYTES,
  SAVED_VALUE_PUBLIC_KEY_BYTES,
  parseSavedValuePayload,
  type SavedValueHead,
  type SavedValuePayload,
  type SavedValueSeal,
  type SavedValueReleaseLogEntry,
  type SavedValuesJoinRequest,
  type SavedValuesListedDevice,
  type SavedValuesSyncStatus,
} from "@stella/contracts/saved-values";
import {
  SAVED_VALUES_QUIET_MS,
  addToRoster,
  checkRoster,
  deletionValid,
  foundRoster,
  joinCode,
  joinCommit,
  memberIsHybrid,
  newHybridSigningSeed,
  onRoster,
  openEnvelope,
  removeFromRoster,
  rosterLacksHybridKeys,
  savedValueRecipients,
  signDeletion,
  signedEnvelope,
  signingKeyFromSecret,
  type SavedValuesMember,
  type SavedValuesRoster,
  type SavedValuesRosterPin,
  type SavedValuesSigningKey,
  type SavedValuesJoin,
} from "@stella/contracts/saved-values-trust";
import { openSavedValueWith, sealSavedValueFor } from "@stella/contracts/saved-values-seal";
import { XWING_SECRET_KEY_BYTES, generateXWingKey, xwingPublicKey } from "@stella/contracts/pq-hybrid";
import { serverNow, toDeviceTime } from "@stella/contracts/server-clock";
import { protectValue, unprotectValue } from "@stella/node-shared/shared/protected-storage";
import { readPrivateJsonValueSync, writePrivateFileSync } from "@stella/node-shared/shared/private-fs";
import type { SavedSecureValues, SavedValuesChange } from "./saved-secure-values.js";

const STATE_FILE = "saved-values-sync.json";
const PROTECT_SCOPE = "saved-values-sync";
const PKCS8_SCOPE = `${PROTECT_SCOPE}:device-key`;
const SIGN_SCOPE = `${PROTECT_SCOPE}:sign-key`;
const HYBRID_SEAL_SCOPE = `${PROTECT_SCOPE}:hybrid-seal-key`;
const HYBRID_SIGN_SCOPE = `${PROTECT_SCOPE}:hybrid-sign-seed`;
const RECONCILE_DEBOUNCE_MS = 1_500;
const RETRY_MS = 60_000;
const UNLOCK_WAIT_MS = 30 * 60_000;
const CATCH_UP_MS = 45_000;
const NOT_READY_RETRY_MS = 3_000;
const MAX_APPROVER_NAMES = 3;
const GET_BATCH = 50;

type SyncState = {
  v: 1;
  enabled: boolean;
  deviceId: string;
  publicKey: string;
  privateKeyProtected: string;
  ownerId?: string;
  synced: Record<string, number>;
  removed: Record<string, number>;
  owners: Record<string, string>;
  cardAt?: number;
  signSecretProtected?: string;
  pin?: SavedValuesRosterPin;
  joinPaused?: "declined" | "removed" | "skipped";
  ownJoin?: OwnJoin;
  signers?: Record<string, string>;
  hybridPublicKey?: string;
  hybridSealSecretProtected?: string;
  hybridSignSeedProtected?: string;
  republish?: true;
  classicalTo?: Record<string, string[]>;
};


export type SavedValuesSyncOptions = {
  saved: SavedSecureValues;
  getDataDir: () => string | null;
  getDeviceId: () => string | null | undefined;
  getBackendUrl: () => string | null | undefined;
  getAuthToken: TokenProvider;
  log?: (event: string, detail?: Record<string, unknown>) => void;
  onSyncedChange?: () => void;
  onStatus?: (status: SavedValuesSyncStatus) => void;
  getReleaseLog?: () => readonly SavedValueReleaseLogEntry[];
};

type OwnJoin = {
  joinId: string;
  nonce: string;
  commit: string;
  device: SavedValuesMember;
  startedAt: number;
  answer?: { by: string; name: string; listedNonce: string; pin: SavedValuesRosterPin };
  revealed?: boolean;
  confirmed?: boolean;
};

type Answered = Pick<SavedValuesJoin, "joinId" | "device" | "commit"> & {
  listedNonce: string;
  pin: SavedValuesRosterPin;
};

const POSTED_VISIBLE_MS = 30_000;
const EXPIRY_SLACK_MS = 250;
// A request nobody has answered is renewed this long before it ends, so the
// Allow card on the other devices changes requests in place instead of
// closing and opening again.
const JOIN_RENEW_AHEAD_MS = 60_000;

const computerName = () =>
  hostname().trim().replace(/\.(local|localdomain|lan|home)$/i, "").slice(0, 120) || "Computer";

const toBase64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

const rawPublicKey = (key: KeyObject): string =>
  toBase64Url(key.export({ type: "spki", format: "der" }).subarray(-SAVED_VALUE_PUBLIC_KEY_BYTES));

const rawPrivateKey = (key: KeyObject): Uint8Array =>
  new Uint8Array(key.export({ type: "pkcs8", format: "der" }).subarray(-SAVED_VALUE_PUBLIC_KEY_BYTES));


const randomNonce = () => toBase64Url(randomBytes(32));

export class SavedValuesSync {
  private state: SyncState | null = null;
  private privateKey: Uint8Array | null = null;
  private hybridSecretKey: Uint8Array | null = null;
  private signing: SavedValuesSigningKey | null = null;
  private lease: { baseUrl: string; value: BackendClientLease } | null = null;
  private stopWatch: (() => void) | null = null;
  private latest: SavedValuesState | null = null;
  private roster: SavedValuesRoster | null = null;
  private posted: SavedValuesJoin | null = null;
  private answered = new Map<string, Answered>();
  private decided = new Set<string>();
  // Set while something on this device is waiting for the saved values on the
  // user's other devices; only then does it ask to join the list.
  private wanted: { service?: string; kept?: boolean } | null = null;
  private unlockWaiters = 0;
  private caughtUp = false;
  private waiters = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private expiry: ReturnType<typeof setTimeout> | null = null;
  private retry: ReturnType<typeof setInterval> | null = null;
  private notReady: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private status: SavedValuesSyncStatus = {
    enabled: true,
    active: false,
    standing: "off",
    devices: [],
    requests: [],
    records: 0,
    releases: [],
  };
  private readonly unsubscribe: () => void;

  constructor(private readonly options: SavedValuesSyncOptions) {
    this.unsubscribe = options.saved.onChange((change) => this.noteLocalChange(change));
  }

  private statePath(): string | null {
    const dir = this.options.getDataDir();
    return dir ? path.join(dir, STATE_FILE) : null;
  }

  private loadState(): SyncState | null {
    if (this.state) return this.state;
    const file = this.statePath();
    const deviceId = this.options.getDeviceId();
    if (!file || !deviceId) return null;
    let stored: Partial<SyncState> | undefined;
    try {
      stored = readPrivateJsonValueSync(file) as Partial<SyncState> | undefined;
    } catch {
      stored = undefined;
    }
    const privatePkcs8 =
      stored?.v === 1 && typeof stored.privateKeyProtected === "string"
        ? unprotectValue(PKCS8_SCOPE, stored.privateKeyProtected)
        : null;
    if (stored?.v === 1 && privatePkcs8 && stored.deviceId === deviceId && typeof stored.publicKey === "string") {
      this.privateKey = rawPrivateKey(
        createPrivateKey({ key: Buffer.from(privatePkcs8, "base64"), format: "der", type: "pkcs8" }),
      );
      this.state = {
        v: 1,
        enabled: stored.enabled !== false,
        deviceId,
        publicKey: stored.publicKey,
        privateKeyProtected: stored.privateKeyProtected!,
        ...(typeof stored.ownerId === "string" ? { ownerId: stored.ownerId } : {}),
        synced: { ...(stored.synced ?? {}) },
        removed: { ...(stored.removed ?? {}) },
        owners: { ...(stored.owners ?? {}) },
        ...(typeof stored.cardAt === "number" ? { cardAt: stored.cardAt } : {}),
        ...(typeof stored.signSecretProtected === "string" ? { signSecretProtected: stored.signSecretProtected } : {}),
        ...(stored.pin ? { pin: stored.pin } : {}),
        ...(stored.joinPaused ? { joinPaused: stored.joinPaused } : {}),
        ...(stored.ownJoin ? { ownJoin: stored.ownJoin } : {}),
        signers: { ...(stored.signers ?? {}) },
        ...(typeof stored.hybridPublicKey === "string" ? { hybridPublicKey: stored.hybridPublicKey } : {}),
        ...(typeof stored.hybridSealSecretProtected === "string"
          ? { hybridSealSecretProtected: stored.hybridSealSecretProtected }
          : {}),
        ...(typeof stored.hybridSignSeedProtected === "string"
          ? { hybridSignSeedProtected: stored.hybridSignSeedProtected }
          : {}),
        ...(stored.republish ? { republish: true as const } : {}),
        ...(stored.classicalTo ? { classicalTo: { ...stored.classicalTo } } : {}),
      };
    } else {
      const pair = generateKeyPairSync("x25519");
      this.privateKey = rawPrivateKey(pair.privateKey);
      this.state = {
        v: 1,
        enabled: stored?.enabled !== false,
        deviceId,
        publicKey: rawPublicKey(pair.publicKey),
        privateKeyProtected: protectValue(
          PKCS8_SCOPE,
          pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
        ),
        synced: {},
        removed: {},
        owners: { ...(stored?.owners ?? {}) },
        signers: {},
      };
    }
    const hybridSeal = this.state.hybridSealSecretProtected
      ? unprotectValue(HYBRID_SEAL_SCOPE, this.state.hybridSealSecretProtected)
      : null;
    const hybridSealSecret = hybridSeal ? new Uint8Array(Buffer.from(hybridSeal, "base64")) : null;
    if (hybridSealSecret?.length === XWING_SECRET_KEY_BYTES) {
      this.hybridSecretKey = hybridSealSecret;
      this.state.hybridPublicKey = toBase64Url(xwingPublicKey(hybridSealSecret));
    } else {
      const fresh = generateXWingKey();
      this.hybridSecretKey = fresh.secretKey;
      this.state.hybridPublicKey = toBase64Url(fresh.publicKey);
      this.state.hybridSealSecretProtected = protectValue(
        HYBRID_SEAL_SCOPE,
        Buffer.from(fresh.secretKey).toString("base64"),
      );
      if (Object.keys(this.state.synced).length > 0) this.state.republish = true;
    }
    const secret = this.state.signSecretProtected ? unprotectValue(SIGN_SCOPE, this.state.signSecretProtected) : null;
    const hybridSign = this.state.hybridSignSeedProtected
      ? unprotectValue(HYBRID_SIGN_SCOPE, this.state.hybridSignSeedProtected)
      : null;
    const storedSeed = hybridSign ? new Uint8Array(Buffer.from(hybridSign, "base64")) : null;
    let hybridSeed: Uint8Array;
    if (secret && storedSeed?.length === 32) {
      hybridSeed = storedSeed;
    } else {
      hybridSeed = newHybridSigningSeed();
      this.state.hybridSignSeedProtected = protectValue(HYBRID_SIGN_SCOPE, Buffer.from(hybridSeed).toString("base64"));
    }
    if (secret) {
      this.signing = signingKeyFromSecret(new Uint8Array(Buffer.from(secret, "base64")), hybridSeed);
    } else {
      const bytes = randomBytes(32);
      this.signing = signingKeyFromSecret(new Uint8Array(bytes), hybridSeed);
      this.state.signSecretProtected = protectValue(SIGN_SCOPE, bytes.toString("base64"));
      delete this.state.pin;
      delete this.state.ownJoin;
    }
    this.saveState();
    return this.state;
  }

  private saveState() {
    const file = this.statePath();
    if (file && this.state) writePrivateFileSync(file, JSON.stringify(this.state, null, 2));
  }

  private self(): SavedValuesMember | null {
    const state = this.loadState();
    if (!state || !this.signing) return null;
    return {
      deviceId: state.deviceId,
      kind: "computer",
      name: computerName(),
      signKey: this.signing.publicKey,
      sealKey: state.publicKey,
      ...(this.signing.hybrid && state.hybridPublicKey
        ? { hybridSignKey: this.signing.hybrid.publicKey, hybridSealKey: state.hybridPublicKey }
        : {}),
    };
  }

  private client() {
    const baseUrl = this.options.getBackendUrl();
    if (!baseUrl) return null;
    if (this.lease?.baseUrl !== baseUrl) {
      this.stopWatch?.();
      this.stopWatch = null;
      this.lease?.value.release();
      this.lease = {
        baseUrl,
        value: leaseBackendClient({ baseUrl, getToken: (request) => this.options.getAuthToken(request) }),
      };
    }
    return this.lease.value.client;
  }

  start(): void {
    const state = this.loadState();
    this.setStatus({ enabled: state?.enabled !== false });
    if (state && !state.enabled) return;
    const client = state ? this.client() : null;
    if (!state || !client) {
      // Early in startup the device id or backend may not be known yet; look
      // again shortly instead of waiting for the next sign-in.
      if (!this.notReady) {
        this.notReady = setTimeout(() => {
          this.notReady = null;
          if (!this.stopWatch) this.start();
        }, NOT_READY_RETRY_MS);
        this.notReady.unref?.();
      }
      return;
    }
    if (!this.stopWatch) {
      this.stopWatch = client.watch(
        "savedValues.state",
        {},
        (value) => {
          this.latest = value;
          this.setStatus({ active: true, records: value.records.filter((head) => !head.deleted).length });
          this.schedule(0);
        },
        (error) => {
          this.stopWatch?.();
          this.stopWatch = null;
          this.setStatus({ active: false, error: error instanceof Error ? error.message : String(error) });
        },
      );
    }
    if (!this.retry) {
      this.retry = setInterval(() => {
        if (!this.stopWatch) this.start();
        else this.schedule(0);
      }, RETRY_MS);
      this.retry.unref?.();
    }
  }

  stop(): void {
    this.stopWatch?.();
    this.stopWatch = null;
    if (this.retry) clearInterval(this.retry);
    this.retry = null;
    if (this.notReady) clearTimeout(this.notReady);
    this.notReady = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.stopWaitingForExpiry();
    this.setStatus({ active: false });
  }

  private waitForExpiry(joins: readonly SavedValuesJoin[], now: number, selfId: string): void {
    this.stopWaitingForExpiry();
    const ends = joins.flatMap((join) => {
      if (join.state !== "open" || join.expiresAt <= now) return [];
      const renewAt = join.expiresAt - JOIN_RENEW_AHEAD_MS;
      const ownUnanswered = join.device.deviceId === selfId && !join.listedNonce;
      return [ownUnanswered && renewAt > now ? renewAt - now : join.expiresAt - now];
    });
    if (ends.length === 0) return;
    this.expiry = setTimeout(() => {
      this.expiry = null;
      this.schedule(0);
    }, Math.min(...ends) + EXPIRY_SLACK_MS);
    this.expiry.unref?.();
  }

  private stopWaitingForExpiry(): void {
    if (this.expiry) clearTimeout(this.expiry);
    this.expiry = null;
  }

  noteAuthToken(token: string | null | undefined): void {
    this.lease?.value.noteAuthToken(token ?? null);
    if (token) this.start();
    else this.stop();
  }

  getStatus(): SavedValuesSyncStatus {
    const state = this.loadState();
    return {
      ...this.status,
      enabled: state?.enabled !== false,
      ...(state?.enabled === false ? { standing: "off" as const } : {}),
      releases: this.options.getReleaseLog?.() ?? [],
    };
  }

  private setStatus(patch: Partial<SavedValuesSyncStatus>) {
    this.status = { ...this.status, ...patch };
    this.options.onStatus?.(this.getStatus());
    for (const waiter of [...this.waiters]) waiter();
  }

  private waitFor<T>(check: () => T | null, ms: number, signal?: AbortSignal): Promise<T | null> {
    return new Promise((resolve) => {
      const first = signal?.aborted ? null : check();
      if (first !== null || signal?.aborted) {
        resolve(first);
        return;
      }
      const done = (value: T | null) => {
        clearTimeout(timer);
        this.waiters.delete(listener);
        signal?.removeEventListener("abort", aborted);
        resolve(value);
      };
      const listener = () => {
        const value = check();
        if (value !== null) done(value);
      };
      const aborted = () => done(null);
      const timer = setTimeout(() => done(null), ms);
      timer.unref?.();
      this.waiters.add(listener);
      signal?.addEventListener("abort", aborted, { once: true });
    });
  }

  /**
   * True when this device isn't on the list, hasn't been told no, and either
   * its request to join is already out or the user's other devices hold saved
   * values it could get by joining.
   */
  canUnlock(): boolean {
    const status = this.status;
    if (!status.active || status.standing !== "waiting") return false;
    const waiting = status.waiting;
    if (waiting?.idle) return (status.records ?? 0) > 0;
    return this.wanted !== null && !waiting?.declined && !waiting?.skipped && !waiting?.removed;
  }

  /**
   * Something here needs a saved value this device doesn't have. Ask to join
   * the list now (the code check on both screens), and once allowed, wait for
   * the other devices' saved values to arrive. Joining gives this device every
   * saved value, so it is asked once, not per value: lookups that arrive while
   * the request is out wait on that same request.
   */
  async unlockFor(service: string, signal?: AbortSignal): Promise<"unlocked" | "declined" | "unavailable" | "canceled"> {
    if (signal?.aborted) return "canceled";
    if (this.status.standing === "member") return "unlocked";
    if (!this.canUnlock()) return "unavailable";
    this.wanted = this.wanted?.service ? this.wanted : { ...this.wanted, service };
    this.unlockWaiters += 1;
    this.schedule(0);
    let outcome: "member" | "declined" | "unavailable" | null;
    try {
      outcome = await this.waitFor<"member" | "declined" | "unavailable">(() => {
        const status = this.status;
        if (status.standing === "member") return "member";
        if (!this.wanted) return "declined";
        if (status.standing !== "waiting" || !status.active) return "unavailable";
        const waiting = status.waiting;
        if (waiting?.declined || waiting?.skipped || waiting?.removed) return "declined";
        if (waiting?.askFailed) return "unavailable";
        return null;
      }, UNLOCK_WAIT_MS, signal);
    } finally {
      this.unlockWaiters -= 1;
    }
    if (outcome !== "member") {
      if (this.wanted && this.unlockWaiters === 0 && !this.wanted.kept) {
        this.wanted = null;
        this.schedule(0);
      }
      if (signal?.aborted) return "canceled";
      return outcome === "declined" ? "declined" : "unavailable";
    }
    await this.waitFor(() => (this.caughtUp ? true : null), CATCH_UP_MS, signal);
    return signal?.aborted ? "canceled" : "unlocked";
  }

  private wantedFields(): { forService?: string } {
    return this.wanted?.service ? { forService: this.wanted.service } : {};
  }

  noteReleaseLogChanged(): void {
    this.options.onStatus?.(this.getStatus());
  }

  async setEnabled(enabled: boolean): Promise<SavedValuesSyncStatus> {
    const state = this.loadState();
    if (!state) return this.getStatus();
    state.enabled = enabled;
    if (!enabled) {
      state.cardAt = undefined;
      this.saveState();
      this.stop();
      await this.cancelOwnJoin();
      await this.client()?.call("savedValues.removeDevice", { deviceId: state.deviceId }).catch(() => undefined);
      this.latest = null;
      this.roster = null;
      this.setStatus({ enabled: false, active: false, standing: "off", devices: [], requests: [], records: 0 });
      return this.getStatus();
    }
    state.synced = {};
    this.saveState();
    this.start();
    return this.getStatus();
  }

  async answerJoin(joinId: string): Promise<{ ok: boolean; error?: string }> {
    const state = this.loadState();
    const client = this.client();
    const roster = this.roster;
    const join = this.latest?.joins.find((candidate) => candidate.joinId === joinId);
    if (!state || !client || !roster || !join) return { ok: false, error: "That request isn't there any more." };
    if (this.answered.has(joinId)) return { ok: true };
    const listedNonce = randomNonce();
    const { device, commit } = join;
    this.answered.set(joinId, { joinId, device, commit, listedNonce, pin: roster.head });
    try {
      const result = await client.call("savedValues.joinAnswer", {
        joinId,
        by: state.deviceId,
        listedNonce,
        pin: roster.head,
      });
      if (result.listedNonce !== listedNonce) this.answered.delete(joinId);
    } catch (error) {
      this.answered.delete(joinId);
      throw error;
    } finally {
      this.schedule(0);
    }
    return { ok: true };
  }

  async decideJoin(joinId: string, allow: boolean): Promise<{ ok: boolean; error?: string }> {
    const state = this.loadState();
    const client = this.client();
    const join = this.latest?.joins.find((candidate) => candidate.joinId === joinId);
    if (!state || !client || !this.signing || !this.roster || !join) {
      return { ok: false, error: "That request isn't there any more." };
    }
    if (!allow) {
      await client.call("savedValues.joinDecide", { joinId, by: state.deviceId, state: "declined" });
      this.decided.add(joinId);
      this.schedule(0);
      return { ok: true };
    }
    const answered = this.answered.get(joinId);
    if (!answered) return { ok: false, error: "That request isn't there any more." };
    if (!joinCode({ ...answered, joinerNonce: join.joinerNonce })) return { ok: false, error: "That request isn't ready yet." };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const fresh = this.latest ? checkRoster(this.latest.roster, state.pin) : null;
      if (!fresh?.ok) return { ok: false, error: "Stella couldn't check your devices." };
      try {
        if (!onRoster(fresh.roster, answered.device)) {
          await client.call("savedValues.rosterAppend", {
            entry: addToRoster({ roster: fresh.roster, device: answered.device, by: state.deviceId, key: this.signing, at: serverNow() }),
          });
        }
        await client.call("savedValues.joinDecide", { joinId, by: state.deviceId, state: "allowed" });
        this.decided.add(joinId);
        this.schedule(0);
        return { ok: true };
      } catch (error) {
        if ((error as { code?: string })?.code !== "CONFLICT") throw error;
        await this.waitForListChange(fresh.roster.head.seq);
      }
    }
    return { ok: false, error: "Your devices kept changing. Try again." };
  }

  confirmJoin(): void {
    const state = this.loadState();
    if (!state?.ownJoin?.answer) return;
    state.ownJoin.confirmed = true;
    this.saveState();
    this.schedule(0);
  }

  async removeListedDevice(deviceId: string): Promise<{ ok: boolean; error?: string }> {
    const state = this.loadState();
    const client = this.client();
    if (!state || !client || !this.signing || !this.roster) return { ok: false, error: "Saved values aren't syncing here." };
    if (deviceId === state.deviceId) return { ok: false, error: "Turn sync off to stop this computer syncing." };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const fresh = this.latest ? checkRoster(this.latest.roster, state.pin) : null;
      if (!fresh?.ok) return { ok: false, error: "Stella couldn't check your devices' list." };
      if (!fresh.roster.members.has(deviceId)) return { ok: true };
      try {
        await client.call("savedValues.rosterAppend", {
          entry: removeFromRoster({ roster: fresh.roster, target: deviceId, by: state.deviceId, key: this.signing, at: serverNow() }),
        });
        this.schedule(0);
        return { ok: true };
      } catch (error) {
        if ((error as { code?: string })?.code !== "CONFLICT") throw error;
        await this.waitForListChange(fresh.roster.head.seq);
      }
    }
    return { ok: false, error: "Your devices' list kept changing. Try again." };
  }

  async askAgain(): Promise<{ ok: boolean; error?: string }> {
    const state = this.loadState();
    if (!state) return { ok: false, error: "Saved values aren't syncing here." };
    delete state.joinPaused;
    delete state.ownJoin;
    this.posted = null;
    this.wanted = { ...this.wanted, kept: true };
    this.saveState();
    await this.reconcile();
    if (state.ownJoin || this.status.standing === "member") return { ok: true };
    return { ok: false, error: this.status.error ?? "Stella isn't connected." };
  }

  /**
   * The user chose not to bring their saved logins to this device. Its request
   * ends on every other device and it stays off the list (no saved logins, and
   * it can't add devices) until it asks again from Saved logins.
   */
  async skipJoin(): Promise<{ ok: boolean; error?: string }> {
    const state = this.loadState();
    if (!state) return { ok: false, error: "Saved values aren't syncing here." };
    if (this.status.standing === "member") return { ok: true };
    await this.cancelOwnJoin();
    this.posted = null;
    this.wanted = null;
    state.joinPaused = "skipped";
    this.saveState();
    this.setStatus({ standing: "waiting", waiting: { code: null, skipped: true }, devices: [], requests: [] });
    return { ok: true };
  }

  async startOver(): Promise<{ ok: boolean; error?: string }> {
    const state = this.loadState();
    const client = this.client();
    const self = this.self();
    if (!state || !client || !self || !this.signing) return { ok: false, error: "Saved values aren't syncing here." };
    await this.cancelOwnJoin();
    await client.call("savedValues.rosterReset", {
      entry: foundRoster({ self, key: this.signing, at: serverNow() }),
    });
    delete state.pin;
    delete state.joinPaused;
    state.synced = {};
    this.saveState();
    this.schedule(0);
    return { ok: true };
  }

  dispose(): void {
    this.stop();
    this.unsubscribe();
    this.lease?.value.release();
    this.lease = null;
  }

  private async waitForListChange(seq: number) {
    for (let index = 0; index < 20; index += 1) {
      if ((this.latest?.roster.length ?? 0) - 1 > seq) return;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }

  private async cancelOwnJoin() {
    const state = this.loadState();
    const join = state?.ownJoin;
    if (!state || !join) return;
    delete state.ownJoin;
    this.saveState();
    await this.client()?.call("savedValues.joinCancel", { joinId: join.joinId }).catch(() => undefined);
  }

  private noteLocalChange(change: SavedValuesChange) {
    const state = this.loadState();
    if (!state?.enabled) return;
    if (change.kind === "removed") {
      for (const id of change.ids) state.removed[id] = change.at;
      this.saveState();
    }
    if (change.kind === "saved" && this.status.active && this.status.standing === "waiting" && this.status.waiting?.idle) {
      this.wanted = { ...this.wanted, kept: true };
    }
    this.schedule(RECONCILE_DEBOUNCE_MS);
  }

  private schedule(delayMs: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.reconcile();
    }, delayMs);
    this.timer.unref?.();
  }

  private async reconcile(): Promise<void> {
    if (this.running) {
      this.again = true;
      return await this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          await this.reconcileOnce();
          this.setStatus({ lastSyncedAt: Date.now(), error: undefined });
        } catch (error) {
          this.setStatus({ error: error instanceof Error ? error.message : String(error) });
          this.options.log?.("saved_values_sync_failed", { error: this.status.error });
        }
      } while (this.again);
    })();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  private async reconcileOnce(): Promise<void> {
    const state = this.loadState();
    const client = this.client();
    const remote = this.latest;
    const self = this.self();
    if (!state?.enabled || !client || !remote || !this.privateKey || !this.signing || !self) return;
    const { ownerId } = await client.call("owner.identity", {});
    if (state.ownerId !== ownerId) {
      state.ownerId = ownerId;
      state.synced = {};
      state.cardAt = undefined;
      delete state.pin;
      delete state.joinPaused;
      delete state.ownJoin;
      this.answered.clear();
      this.decided.clear();
      this.saveState();
    }
    const now = serverNow();
    const card = remote.devices.find((device) => device.deviceId === state.deviceId);
    const cardCurrent = !!card && card.publicKey === state.publicKey && card.hybridPublicKey === state.hybridPublicKey;
    if (!cardCurrent || !state.cardAt || state.cardAt > now || now - state.cardAt > SAVED_VALUES_DEVICE_REFRESH_MS) {
      await client.call("savedValues.putDevice", {
        deviceId: state.deviceId,
        kind: "computer",
        publicKey: state.publicKey,
        ...(state.hybridPublicKey ? { hybridPublicKey: state.hybridPublicKey } : {}),
        name: self.name,
      });
      state.cardAt = now;
      this.saveState();
      if (!cardCurrent) return;
    }

    this.waitForExpiry(remote.joins, now, state.deviceId);
    let check = checkRoster(remote.roster, state.pin);
    if (!check.ok && check.reason === "reset") {
      delete state.pin;
      this.saveState();
      this.roster = null;
      check = checkRoster(remote.roster);
    }
    if (!check.ok && check.reason === "empty") {
      await client
        .call("savedValues.rosterAppend", { entry: foundRoster({ self, key: this.signing, at: now }) })
        .catch((error: { code?: string }) => {
          if (error?.code !== "CONFLICT") throw error;
        });
      return;
    }
    if (!check.ok) {
      this.roster = null;
      this.setStatus({ standing: "problem", problem: check.reason as "rollback" | "fork" | "invalid", requests: [] });
      this.options.log?.("saved_values_list_refused", { reason: check.reason, detail: check.detail });
      return;
    }
    if (check.roster.members.size === 0) {
      await client.call("savedValues.rosterReset", { entry: foundRoster({ self, key: this.signing, at: now }) });
      delete state.pin;
      this.saveState();
      return;
    }
    const roster = check.roster;
    if (!this.accepted(state, roster, remote, self)) {
      this.roster = null;
      await this.notListed(state, roster, remote, self, now);
      return;
    }

    state.pin = roster.head;
    delete state.joinPaused;
    this.wanted = null;
    if (state.ownJoin) {
      const finished = state.ownJoin.joinId;
      delete state.ownJoin;
      void client.call("savedValues.joinCancel", { joinId: finished }).catch(() => undefined);
    }
    this.roster = roster;
    this.saveState();
    if (rosterLacksHybridKeys(roster, self)) {
      await client
        .call("savedValues.rosterAppend", {
          entry: addToRoster({ roster, device: self, by: self.deviceId, key: this.signing, at: now }),
        })
        .catch((error: { code?: string }) => {
          if (error?.code !== "CONFLICT") throw error;
        });
      return;
    }
    this.showListed(state, roster, remote, now);
    await this.releaseLostAnswers(state, remote);
    await this.syncRecords(state, roster, remote, ownerId, now);
  }

  private accepted(state: SyncState, roster: SavedValuesRoster, remote: SavedValuesState, self: SavedValuesMember): boolean {
    if (!onRoster(roster, self)) return false;
    if (state.pin) return true;
    const first = [...remote.roster].sort((left, right) => left.seq - right.seq)[0];
    if (first?.op === "found" && first.device.deviceId === self.deviceId && first.device.signKey === self.signKey) return true;
    const own = state.ownJoin;
    if (!own?.answer || !own.confirmed) return false;
    const join = remote.joins.find((candidate) => candidate.joinId === own.joinId);
    if (join && join.state !== "allowed") return false;
    return checkRoster(remote.roster, own.answer.pin).ok;
  }

  private async notListed(
    state: SyncState,
    roster: SavedValuesRoster,
    remote: SavedValuesState,
    self: SavedValuesMember,
    now: number,
  ) {
    const client = this.client()!;
    if (state.pin && roster.removed.has(state.deviceId)) {
      await this.forgetSynced(state);
      delete state.pin;
      delete state.ownJoin;
      state.joinPaused = "removed";
      this.saveState();
    }
    if (state.joinPaused) {
      this.wanted = null;
      this.setStatus({
        standing: "waiting",
        waiting: {
          code: null,
          ...(state.joinPaused === "removed"
            ? { removed: true }
            : state.joinPaused === "skipped"
              ? { skipped: true, approvers: this.approverNames(state, roster, remote, now) }
              : { declined: true }),
        },
        devices: [],
        requests: [],
      });
      return;
    }
    const own = state.ownJoin;
    const live = own ? this.ownLiveJoin(own, remote, now) : undefined;
    if (own && live?.state === "declined") {
      state.joinPaused = "declined";
      delete state.ownJoin;
      this.wanted = null;
      this.saveState();
      this.setStatus({ standing: "waiting", waiting: { code: null, declined: true }, devices: [], requests: [] });
      return;
    }
    const approvers = this.approverNames(state, roster, remote, now);
    if (!this.wanted && !own?.confirmed) {
      // Nothing here needs the saved values yet: don't ask at sign-in or at
      // launch. A request left from before (nobody waiting for it) ends.
      if (own) {
        delete state.ownJoin;
        this.saveState();
        this.posted = null;
        void client.call("savedValues.joinCancel", { joinId: own.joinId }).catch(() => undefined);
      }
      this.setStatus({ standing: "waiting", waiting: { code: null, idle: true, approvers }, devices: [], requests: [] });
      return;
    }
    const lapsing =
      live?.state === "open" && (live.expiresAt <= now || (!live.listedNonce && !own?.answer && live.expiresAt - now <= JOIN_RENEW_AHEAD_MS));
    if (!own || !live || lapsing) {
      // Renewing early keeps the current request (and its nonce) until the new
      // one is posted, in case the other device answers it meanwhile.
      const renewingEarly = !!own && !!live && live.expiresAt > now;
      if (own && !renewingEarly) {
        delete state.ownJoin;
        this.saveState();
      }
      const nonce = randomNonce();
      const joinId = `join-${randomBytes(12).toString("hex")}`;
      const commit = joinCommit(nonce);
      try {
        this.posted = await client.call("savedValues.joinStart", { joinId, device: self, commit });
      } catch (error) {
        if (renewingEarly) throw error;
        this.setStatus({
          standing: "waiting",
          waiting: { code: null, approvers, askFailed: true, ...this.wantedFields() },
          devices: [],
          requests: [],
        });
        throw error;
      }
      state.ownJoin = { joinId, nonce, commit, device: self, startedAt: this.posted.createdAt };
      this.saveState();
      this.setStatus({
        standing: "waiting",
        waiting: { code: null, approvers, askedAt: toDeviceTime(this.posted.createdAt), ...this.wantedFields() },
        devices: [],
        requests: [],
      });
      return;
    }
    if (!own.answer && live.answeredBy && live.listedNonce && live.pin) {
      own.answer = {
        by: live.answeredBy,
        name: live.answeredByName ?? roster.members.get(live.answeredBy)?.name ?? "",
        listedNonce: live.listedNonce,
        pin: live.pin,
      };
      this.saveState();
    }
    if (own.answer && !own.revealed) {
      await client.call("savedValues.joinReveal", { joinId: own.joinId, joinerNonce: own.nonce });
      own.revealed = true;
      this.saveState();
    }
    const code = own.answer
      ? joinCode({
          joinId: own.joinId,
          device: own.device,
          commit: own.commit,
          listedNonce: own.answer.listedNonce,
          joinerNonce: own.nonce,
          pin: own.answer.pin,
        })
      : null;
    this.setStatus({
      standing: "waiting",
      waiting: {
        code,
        approvers,
        askedAt: toDeviceTime(live.createdAt),
        ...(own.answer ? { approver: own.answer.name } : {}),
        ...(own.confirmed ? { confirmed: true } : {}),
        ...this.wantedFields(),
      },
      devices: [],
      requests: [],
    });
  }

  private ownLiveJoin(own: OwnJoin, remote: SavedValuesState, now: number): SavedValuesJoin | undefined {
    const shown = remote.joins.find((join) => join.joinId === own.joinId);
    if (shown) {
      this.posted = null;
      return shown;
    }
    if (this.posted?.joinId !== own.joinId || now - this.posted.createdAt >= POSTED_VISIBLE_MS) return undefined;
    return this.posted;
  }

  private approverNames(state: SyncState, roster: SavedValuesRoster, remote: SavedValuesState, now: number) {
    const others = [...roster.members.values()].filter((member) => member.deviceId !== state.deviceId);
    const seen = others.filter((member) => !this.isQuiet(member, remote, now));
    const names = new Set((seen.length > 0 ? seen : others).map((member) => member.name));
    return [...names].slice(0, MAX_APPROVER_NAMES);
  }

  private isQuiet(member: SavedValuesMember, remote: SavedValuesState, now: number): boolean {
    const card = remote.devices.find((device) => device.deviceId === member.deviceId);
    return (
      !card ||
      card.publicKey !== member.sealKey ||
      (memberIsHybrid(member) && card.hybridPublicKey !== member.hybridSealKey) ||
      now - card.updatedAt >= SAVED_VALUES_QUIET_MS
    );
  }

  private async releaseLostAnswers(state: SyncState, remote: SavedValuesState) {
    const open = remote.joins.filter((join) => join.state === "open");
    for (const joinId of this.answered.keys()) {
      if (!open.some((join) => join.joinId === joinId)) this.answered.delete(joinId);
    }
    for (const join of open) {
      if (join.answeredBy !== state.deviceId || this.answered.has(join.joinId) || this.decided.has(join.joinId)) continue;
      await this.client()!.call("savedValues.joinCancel", { joinId: join.joinId });
    }
  }

  private showListed(state: SyncState, roster: SavedValuesRoster, remote: SavedValuesState, now: number) {
    const cards = new Map(remote.devices.map((device) => [device.deviceId, device]));
    const devices: SavedValuesListedDevice[] = [...roster.members.values()]
      .map((member) => {
        const card = cards.get(member.deviceId);
        const thisDevice = member.deviceId === state.deviceId;
        return {
          deviceId: member.deviceId,
          name: member.name,
          kind: member.kind,
          thisDevice,
          addedAt: member.addedAt,
          ...(card ? { lastSeenAt: card.updatedAt } : {}),
          quiet: !thisDevice && this.isQuiet(member, remote, now),
        };
      })
      .sort((left, right) => Number(right.thisDevice) - Number(left.thisDevice) || left.name.localeCompare(right.name) || left.addedAt - right.addedAt);
    const requests: SavedValuesJoinRequest[] = remote.joins
      .flatMap((join) => {
        const answered = this.answered.get(join.joinId);
        if (join.state !== "open" || this.decided.has(join.joinId)) return [];
        if (join.expiresAt <= now || join.device.deviceId === state.deviceId) return [];
        if (!answered && join.listedNonce) return [];
        const { name, kind } = answered?.device ?? join.device;
        return [{
          joinId: join.joinId,
          name,
          kind,
          answered: answered !== undefined,
          code: answered ? joinCode({ ...answered, joinerNonce: join.joinerNonce }) : null,
          createdAt: join.createdAt,
        }];
      })
      .sort((left, right) => Number(right.answered) - Number(left.answered) || left.createdAt - right.createdAt);
    this.setStatus({ standing: "member", waiting: undefined, problem: undefined, devices, requests });
  }

  private async forgetSynced(state: SyncState) {
    for (const id of Object.keys(state.synced)) {
      if (state.owners[id] === undefined || state.owners[id] === state.ownerId) {
        await this.options.saved.removeSynced(id);
      }
    }
    state.synced = {};
    state.removed = {};
    this.options.onSyncedChange?.();
  }

  private async syncRecords(
    state: SyncState,
    roster: SavedValuesRoster,
    remote: SavedValuesState,
    ownerId: string,
    now: number,
  ) {
    const client = this.client()!;
    const recipients = savedValueRecipients({ roster, devices: remote.devices, selfId: state.deviceId, now });
    const recipientIds = recipients.map((device) => device.deviceId);
    const heads = new Map(remote.records.map((head) => [head.id, head]));
    const local = new Map((await this.options.saved.heads()).map((head) => [head.id, head.updatedAt]));
    const signers = (state.signers ??= {});
    const classicalTo = (state.classicalTo ??= {});
    let changedHere = false;

    const toFetch: SavedValueHead[] = [];
    for (const head of heads.values()) {
      const mine = local.get(head.id);
      if (head.deleted) {
        const signed = deletionValid({
          id: head.id,
          updatedAt: head.updatedAt,
          by: head.updatedBy,
          sig: head.deleteSig,
          hsig: head.deleteHsig,
          roster,
        });
        if (signed && mine !== undefined && mine <= head.updatedAt) {
          await this.options.saved.removeSynced(head.id);
          local.delete(head.id);
          delete signers[head.id];
          changedHere = true;
        }
        if (signed) {
          delete state.removed[head.id];
          state.synced[head.id] = head.updatedAt;
        }
        continue;
      }
      if ((mine === undefined || mine < head.updatedAt) && state.removed[head.id] === undefined) {
        if (head.recipients.includes(state.deviceId)) toFetch.push(head);
      }
    }
    for (let start = 0; start < toFetch.length; start += GET_BATCH) {
      const ids = toFetch.slice(start, start + GET_BATCH).map((head) => head.id);
      const { records } = await client.call("savedValues.get", { ids });
      for (const record of records) {
        const seal = record.sealed?.[state.deviceId];
        if (!seal || record.deleted) continue;
        const text = openSavedValueWith(seal, { privateKey: this.privateKey!, hybridSecretKey: this.hybridSecretKey }, {
          recordId: record.id,
          recipientId: state.deviceId,
          updatedAt: record.updatedAt,
        });
        const inner = text ? openEnvelope(text, roster) : null;
        const payload = inner ? parseSavedValuePayload(inner) : null;
        if (!payload || payload.id !== record.id || payload.updatedAt !== record.updatedAt) {
          this.options.log?.("saved_values_sync_unreadable", { id: record.id });
          continue;
        }
        await this.options.saved.applySynced(payload);
        signers[record.id] = (JSON.parse(text!) as { by: string }).by;
        local.set(record.id, record.updatedAt);
        state.synced[record.id] = record.updatedAt;
        state.owners[record.id] = ownerId;
        changedHere = true;
      }
    }

    for (const [id, updatedAt] of local) {
      const signer = signers[id];
      if (!signer || signer === state.deviceId || roster.members.has(signer)) continue;
      if (state.owners[id] !== undefined && state.owners[id] !== ownerId) continue;
      const payload = await this.options.saved.payloadOf(id);
      if (!payload) continue;
      const bumped = Math.max(updatedAt, heads.get(id)?.updatedAt ?? 0) + 1;
      await this.options.saved.applySynced({ ...payload, updatedAt: bumped });
      local.set(id, bumped);
      signers[id] = state.deviceId;
    }

    const self = roster.members.get(state.deviceId);
    const republish = !!state.republish && !!self && memberIsHybrid(self);
    const stale = new Set(
      Object.entries(classicalTo)
        .filter(([, to]) => to.some((recipient) => {
          const member = roster.members.get(recipient);
          return !!member && memberIsHybrid(member);
        }))
        .map(([id]) => id),
    );
    if (republish) {
      for (const head of heads.values()) if (head.updatedBy === state.deviceId) stale.add(head.id);
    }
    for (const id of stale) {
      const head = heads.get(id);
      delete classicalTo[id];
      if (!head || head.updatedBy !== state.deviceId) continue;
      if (state.owners[id] !== undefined && state.owners[id] !== ownerId) continue;
      if (head.deleted) {
        if (!republish) continue;
        const updatedAt = head.updatedAt + 1;
        const result = await client.call("savedValues.put", {
          id,
          updatedAt,
          updatedBy: state.deviceId,
          deleted: true,
          ...signDeletion({ id, updatedAt, key: this.signing! }),
        });
        state.synced[id] = result.head.updatedAt;
        continue;
      }
      if (local.get(id) !== head.updatedAt) continue;
      const payload = await this.options.saved.payloadOf(id);
      if (!payload) continue;
      const bumped = head.updatedAt + 1;
      await this.options.saved.applySynced({ ...payload, updatedAt: bumped });
      local.set(id, bumped);
      signers[id] = state.deviceId;
    }
    if (republish) delete state.republish;

    for (const [id, at] of Object.entries(state.removed)) {
      const head = heads.get(id);
      if (head && (head.deleted || head.updatedAt > at)) {
        delete state.removed[id];
        continue;
      }
      if (!head && state.synced[id] === undefined) {
        delete state.removed[id];
        continue;
      }
      const updatedAt = Math.max(at, (head?.updatedAt ?? 0) + 1);
      const result = await client.call("savedValues.put", {
        id,
        updatedAt,
        updatedBy: state.deviceId,
        deleted: true,
        ...signDeletion({ id, updatedAt, key: this.signing! }),
      });
      delete state.removed[id];
      state.synced[id] = result.head.updatedAt;
    }
    for (const [id, updatedAt] of local) {
      const head = heads.get(id);
      const behind = !head || updatedAt > head.updatedAt;
      const narrow =
        head !== undefined &&
        !head.deleted &&
        head.updatedAt === updatedAt &&
        recipientIds.some((recipient) => !head.recipients.includes(recipient));
      if (!behind && !narrow) continue;
      if (head?.deleted && updatedAt <= head.updatedAt) continue;
      if (state.owners[id] !== undefined && state.owners[id] !== ownerId) continue;
      const payload = await this.options.saved.payloadOf(id);
      if (!payload) continue;
      const plaintext = JSON.stringify(payload);
      if (Buffer.byteLength(plaintext, "utf8") > SAVED_VALUE_MAX_PAYLOAD_BYTES) {
        this.options.log?.("saved_values_sync_too_large", { id });
        continue;
      }
      const envelope = signedEnvelope({ payload: plaintext, by: state.deviceId, key: this.signing! });
      const sealed: Record<string, SavedValueSeal> = {};
      for (const device of recipients) {
        try {
          sealed[device.deviceId] = sealSavedValueFor(envelope, device, {
            recordId: id,
            recipientId: device.deviceId,
            updatedAt: payload.updatedAt,
          });
        } catch {}
      }
      if (Object.keys(sealed).length === 0) continue;
      const result = await client.call("savedValues.put", {
        id,
        updatedAt: payload.updatedAt,
        updatedBy: state.deviceId,
        sealed,
      });
      if (result.accepted) {
        state.synced[id] = payload.updatedAt;
        state.owners[id] = ownerId;
        signers[id] = state.deviceId;
        const classical = Object.keys(sealed).filter((recipient) => !("encapsulation" in sealed[recipient]!));
        if (classical.length > 0) classicalTo[id] = classical;
        else delete classicalTo[id];
      }
    }
    this.caughtUp = [...heads.values()].every(
      (head) => head.deleted || state.removed[head.id] !== undefined || (head.recipients.includes(state.deviceId) && local.has(head.id)),
    );
    this.saveState();
    if (changedHere) this.options.onSyncedChange?.();
  }
}

export type { SavedValuePayload };
