import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import path from "node:path";
import { hostname } from "node:os";
import { BackendClient, BackendRequestError, backendTokenSubject, type TokenProvider } from "@stella/contracts/backend/client";
import { leaseBackendClient, type BackendClientLease } from "@stella/contracts/backend/shared-client";
import {
  SAVED_VALUES_FENCE_CAPABILITY,
  SAVED_VALUES_HYBRID_CAPABILITY,
  SAVED_VALUES_STALE_RECIPIENTS,
  type SavedValuesState,
} from "@stella/contracts/backend/saved-values";
import { hybridPinServer } from "@stella/contracts/user-ask-seal";
import {
  SAVED_VALUES_DEVICE_REFRESH_MS,
  SAVED_VALUE_MAX_ENVELOPE_BYTES,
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
  SAVED_VALUES_HYBRID_SEED_BYTES,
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
  rosterEntryHash,
  rosterLacksHybridKeys,
  savedValueRecipients,
  savedValueSealBasis,
  signDeletion,
  signPairedAppChange,
  verifyPairedAppChange,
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
import { protectValue, readProtectedValue } from "@stella/node-shared/shared/protected-storage";
import { readPrivateJsonFileSync, writePrivateFileSync } from "@stella/node-shared/shared/private-fs";
import type { SavedValuesElsewhere } from "@stella/contracts/user-ask";
import type { SavedSecureValues, SavedValuesChange } from "./saved-secure-values.js";

const STATE_FILE = "saved-values-sync.json";
const PQ_KEYS_FILE = "saved-values-pq-keys.json";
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
const STALE_RETRY_MS = 2_000;

/** A write was sealed for devices the cloud no longer holds that way: read the list again and reseal. */
class StaleRecipients extends Error {
  constructor() {
    super("Your devices changed while saving; sealing again.");
    this.name = "StaleRecipients";
  }
}

const isStaleRecipients = (error: unknown): boolean =>
  !!error &&
  typeof error === "object" &&
  (error as { code?: string }).code === "CONFLICT" &&
  (error as { reason?: string }).reason === SAVED_VALUES_STALE_RECIPIENTS;

const resealIfStale = (error: unknown): never => {
  throw isStaleRecipients(error) ? new StaleRecipients() : error;
};

/** What proves an earlier list is the real one, should something sealed on it come back. */
type EarlierList = SavedValuesRosterPin & { readonly until: number };

const EARLIER_LIST_KEEP_MS = 180 * 24 * 60 * 60_000;
const MAX_EARLIER_LISTS = 10;

const earlierListsAt = (stored: SyncState["earlierLists"], now: number): SyncState["earlierLists"] => {
  const kept = Object.entries(stored ?? {}).flatMap(([scope, lists]) => {
    const current = Array.isArray(lists) ? lists.filter((list) => list?.until > now) : [];
    return current.length > 0 ? [[scope, current] as const] : [];
  });
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
};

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
  /** When this computer offered to use the account's saved values here. */
  offeredAt?: number;
  signSecretProtected?: string;
  pin?: SavedValuesRosterPin;
  joinPaused?: "declined" | "removed" | "skipped";
  ownJoin?: OwnJoin;
  signers?: Record<string, string>;
  hybridPublicKey?: string;
  hybridSignPublicKey?: string;
  hybridSealSecretProtected?: string;
  hybridSignSeedProtected?: string;
  classicalTo?: Record<string, string[]>;
  pins?: Record<string, SavedValuesRosterPin>;
  /** Per account, the lists this computer was on before the current one, as it last saw them. */
  earlierLists?: Record<string, EarlierList[]>;
  founding?: string;
  /** The list (its founding entry's hash) the person asked to be let in to, until this computer is on it. */
  joining?: string;
  hsigned?: Record<string, number>;
  hybridBackends?: string[];
};

type PqKeys = {
  v: 1;
  deviceId: string;
  hybridSealSecretProtected: string;
  hybridSignSeedProtected: string;
};

type LoadedKeys = {
  ok: true;
  state: SyncState;
  privateKey: Uint8Array;
  hybridSecretKey: Uint8Array;
  fullSigning: SavedValuesSigningKey;
  pq: PqKeys;
  pqFile: string;
  writePq: boolean;
  replaced: string[];
};

/** "unavailable": can't be read right now (retry). "lost": this device's keys are there but don't open; only Start over replaces them. */
type KeysUnavailable = { ok: false; kind: "unavailable" | "lost"; reason: string };


export type SavedValuesSyncOptions = {
  saved: SavedSecureValues;
  getDataDir: () => string | null;
  getDeviceId: () => string | null | undefined;
  getBackendUrl: () => string | null | undefined;
  getAuthToken: TokenProvider;
  log?: (event: string, detail?: Record<string, unknown>) => void;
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
  private fullSigning: SavedValuesSigningKey | null = null;

  private get signing(): SavedValuesSigningKey | null {
    const key = this.fullSigning;
    if (!key?.hybrid || this.backendSealsHybrid()) return key;
    return { secretKey: key.secretKey, publicKey: key.publicKey };
  }

  backendSealsHybrid(): boolean {
    if (this.latest?.hybrid === SAVED_VALUES_HYBRID_CAPABILITY) return true;
    const backend = this.options.getBackendUrl();
    return !!backend && !!this.state?.hybridBackends?.includes(hybridPinServer(backend));
  }

  private scope(ownerId: string): string {
    return `${hybridPinServer(this.options.getBackendUrl() ?? "")}|${ownerId}`;
  }

  private setPin(state: SyncState, pin: SavedValuesRosterPin | null) {
    const pins = (state.pins ??= {});
    if (state.ownerId) this.rememberList(state, this.scope(state.ownerId), pin);
    if (pin) {
      state.pin = pin;
      if (state.ownerId) pins[this.scope(state.ownerId)] = pin;
    } else {
      delete state.pin;
      if (state.ownerId) delete pins[this.scope(state.ownerId)];
    }
  }

  private rememberList(state: SyncState, scope: string, next: SavedValuesRosterPin | null) {
    const last = state.pins?.[scope];
    const others = (state.earlierLists?.[scope] ?? []).filter(
      (list) => list.genesis !== next?.genesis && list.genesis !== last?.genesis,
    );
    if (last && last.genesis !== next?.genesis) others.push({ ...last, until: serverNow() + EARLIER_LIST_KEEP_MS });
    state.earlierLists = earlierListsAt({ ...state.earlierLists, [scope]: others.slice(-MAX_EARLIER_LISTS) }, serverNow());
  }

  private lease: { baseUrl: string; value: BackendClientLease } | null = null;
  private stopWatch: (() => void) | null = null;
  private latest: SavedValuesState | null = null;
  private roster: SavedValuesRoster | null = null;
  private posted: SavedValuesJoin | null = null;
  private answered = new Map<string, Answered>();
  private decided = new Set<string>();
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
  private staleStreak = 0;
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

  private loadFailure: string | null = null;
  private keysLost = false;
  private replaceLostKeys = false;

  /**
   * This device's keys and sync state, read once and kept. Nothing is kept (and nothing is written)
   * unless every key was read or deliberately made: when the OS's protected storage or a key file
   * can't be read right now this returns null and a later call tries again, so a locked keyring
   * never costs the device the identity it is listed under.
   */
  private loadState(): SyncState | null {
    if (this.state) return this.state;
    const file = this.statePath();
    const deviceId = this.options.getDeviceId();
    if (!file || !deviceId) return null;
    let loaded: LoadedKeys | KeysUnavailable;
    try {
      loaded = this.readKeys(file, deviceId, this.replaceLostKeys);
    } catch (error) {
      loaded = { ok: false, kind: "unavailable", reason: error instanceof Error ? error.message : String(error) };
    }
    if (!loaded.ok) {
      if (this.loadFailure !== loaded.reason) {
        this.loadFailure = loaded.reason;
        this.options.log?.(loaded.kind === "lost" ? "saved_values_keys_lost" : "saved_values_keys_unavailable", {
          reason: loaded.reason,
        });
      }
      this.keysLost = loaded.kind === "lost";
      if (this.keysLost && this.status.problem !== "keys") {
        this.setStatus({ standing: "problem", problem: "keys", devices: [], requests: [] });
      }
      return null;
    }
    try {
      // The main file first: it names the hybrid key, so a sidecar left behind by a failed second
      // write fails that check on the next start and the main file's own copy is used instead.
      writePrivateFileSync(file, JSON.stringify(loaded.state, null, 2));
      if (loaded.writePq) writePrivateFileSync(loaded.pqFile, JSON.stringify(loaded.pq, null, 2));
    } catch (error) {
      const reason = `write: ${error instanceof Error ? error.message : String(error)}`;
      this.keysLost = false;
      if (this.loadFailure !== reason) {
        this.loadFailure = reason;
        this.options.log?.("saved_values_keys_unavailable", { reason });
      }
      return null;
    }
    if (loaded.replaced.length > 0) this.options.log?.("saved_values_keys_replaced", { keys: loaded.replaced });
    this.loadFailure = null;
    this.keysLost = false;
    this.replaceLostKeys = false;
    if (this.status.problem === "keys") this.setStatus({ standing: "off", problem: undefined });
    this.privateKey = loaded.privateKey;
    this.hybridSecretKey = loaded.hybridSecretKey;
    this.fullSigning = loaded.fullSigning;
    this.state = loaded.state;
    return this.state;
  }

  /**
   * Reads this device's keys. A key this device already has is never made again on its own: if it
   * can't be read now (protected storage or a key file unavailable) this stops and is tried again;
   * if it is there but doesn't open (or isn't the key this device published) this stops as a
   * problem the user clears with Start over (`replaceLost`), which replaces only the keys that
   * don't open and keeps every field that does. Each key is recovered from any copy that proves
   * itself, independently of the others.
   */
  private readKeys(file: string, deviceId: string, replaceLost: boolean): LoadedKeys | KeysUnavailable {
    const unavailable = (reason: string): KeysUnavailable => ({ ok: false, kind: "unavailable", reason });
    const lost = (reason: string): KeysUnavailable => ({ ok: false, kind: "lost", reason });
    const readJson = (target: string): { ok: true; value: unknown; unreadable: boolean } | KeysUnavailable => {
      try {
        const read = readPrivateJsonFileSync(target);
        if (read.kind === "missing") return { ok: true, value: undefined, unreadable: false };
        if (read.kind === "ok") return { ok: true, value: read.value, unreadable: false };
        return { ok: true, value: read.recovered, unreadable: read.recovered === undefined };
      } catch (error) {
        return unavailable(`read ${path.basename(target)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const open = (scope: string, value: unknown): { ok: true; text: string } | { ok: false; unavailable: boolean } => {
      if (typeof value !== "string" || !value) return { ok: false, unavailable: false };
      const read = readProtectedValue(scope, value);
      return read.ok ? { ok: true, text: read.value } : { ok: false, unavailable: read.reason === "unavailable" };
    };
    const replaced: string[] = [];

    const main = readJson(file);
    if (!main.ok) return main;
    if (main.unreadable && !replaceLost) return lost("the saved-values state file is damaged");
    if (main.unreadable) replaced.push("state");
    const raw = main.value as Partial<SyncState> | undefined;
    // This device's own record (even with a field missing or damaged) is an identity to keep.
    const established = raw?.v === 1 && raw.deviceId === deviceId;
    const stored: Partial<SyncState> = established ? raw! : {};
    const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);
    const state: SyncState = {
      v: 1,
      enabled: raw?.enabled !== false,
      deviceId,
      publicKey: "",
      privateKeyProtected: "",
      ...(str(stored.ownerId) ? { ownerId: stored.ownerId } : {}),
      synced: { ...(stored.synced ?? {}) },
      removed: { ...(stored.removed ?? {}) },
      owners: { ...(raw?.owners ?? {}) },
      ...(typeof stored.cardAt === "number" ? { cardAt: stored.cardAt } : {}),
      ...(typeof stored.offeredAt === "number" ? { offeredAt: stored.offeredAt } : {}),
      ...(str(stored.signSecretProtected) ? { signSecretProtected: stored.signSecretProtected } : {}),
      ...(stored.pin ? { pin: stored.pin } : {}),
      ...(stored.joinPaused ? { joinPaused: stored.joinPaused } : {}),
      ...(stored.ownJoin ? { ownJoin: stored.ownJoin } : {}),
      signers: { ...(stored.signers ?? {}) },
      ...(str(stored.hybridPublicKey) ? { hybridPublicKey: stored.hybridPublicKey } : {}),
      ...(str(stored.hybridSignPublicKey) ? { hybridSignPublicKey: stored.hybridSignPublicKey } : {}),
      ...(str(stored.hybridSealSecretProtected) ? { hybridSealSecretProtected: stored.hybridSealSecretProtected } : {}),
      ...(str(stored.hybridSignSeedProtected) ? { hybridSignSeedProtected: stored.hybridSignSeedProtected } : {}),
      ...(stored.classicalTo ? { classicalTo: { ...stored.classicalTo } } : {}),
      ...(stored.pins ? { pins: { ...stored.pins } } : {}),
      ...(stored.earlierLists ? { earlierLists: earlierListsAt(stored.earlierLists, serverNow()) } : {}),
      ...(str(stored.founding) ? { founding: stored.founding } : {}),
      ...(str(stored.joining) ? { joining: stored.joining } : {}),
      ...(stored.hsigned ? { hsigned: { ...stored.hsigned } } : {}),
      ...(Array.isArray(stored.hybridBackends) ? { hybridBackends: [...stored.hybridBackends] } : {}),
    };
    const enrolled =
      !!state.pin || Object.keys(state.pins ?? {}).length > 0 || !!state.founding || !!state.ownJoin || !!state.hybridPublicKey;
    const mayReplace = (what: string): KeysUnavailable | null => {
      if (established && !replaceLost) return lost(what);
      replaced.push(what);
      return null;
    };

    // X25519.
    let privateKey: Uint8Array | null = null;
    const pkcs8 = open(PKCS8_SCOPE, stored.privateKeyProtected);
    if (!pkcs8.ok && pkcs8.unavailable) return unavailable("protected storage is unavailable");
    if (pkcs8.ok) {
      try {
        const key = createPrivateKey({ key: Buffer.from(pkcs8.text, "base64"), format: "der", type: "pkcs8" });
        const publicKey = rawPublicKey(createPublicKey(key));
        if (!str(stored.publicKey) || stored.publicKey === publicKey) {
          privateKey = rawPrivateKey(key);
          state.publicKey = publicKey;
          state.privateKeyProtected = stored.privateKeyProtected!;
        }
      } catch {
        privateKey = null;
      }
    }
    if (!privateKey) {
      if (established) {
        const stop = mayReplace("device");
        if (stop) return stop;
      }
      const pair = generateKeyPairSync("x25519");
      privateKey = rawPrivateKey(pair.privateKey);
      state.publicKey = rawPublicKey(pair.publicKey);
      state.privateKeyProtected = protectValue(PKCS8_SCOPE, pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"));
    }

    // Ed25519.
    let signSecret: Uint8Array | null = null;
    const sign = open(SIGN_SCOPE, state.signSecretProtected);
    if (!sign.ok && sign.unavailable) return unavailable("protected storage is unavailable");
    if (sign.ok) {
      const bytes = new Uint8Array(Buffer.from(sign.text, "base64"));
      if (bytes.length === 32) signSecret = bytes;
    }
    // No signing key on a device that never had one (a first start, or a record from before the
    // list) is made here; one that was enrolled and lost it is a problem to clear.
    if (!signSecret && (state.signSecretProtected || enrolled)) {
      const stop = mayReplace("signing");
      if (stop) return stop;
    }

    // The hybrid pair: from its own file and from the copy in the main file (an older app may have
    // rewritten that one without it). The seal key counts only if it opens and, when this device
    // published a hybrid key, is that key. The seed counts if it proves the published signing key,
    // or (with none recorded) if it comes with that same seal key.
    const pqFile = path.join(path.dirname(file), PQ_KEYS_FILE);
    const side = readJson(pqFile);
    if (!side.ok) return side;
    const sidecar = side.value as Partial<PqKeys> | undefined;
    const copies: { from: "sidecar" | "main"; seal?: string; seed?: string }[] = [];
    if (sidecar?.v === 1 && sidecar.deviceId === deviceId) {
      copies.push({ from: "sidecar", seal: str(sidecar.hybridSealSecretProtected), seed: str(sidecar.hybridSignSeedProtected) });
    }
    if (state.hybridSealSecretProtected || state.hybridSignSeedProtected) {
      copies.push({ from: "main", seal: state.hybridSealSecretProtected, seed: state.hybridSignSeedProtected });
    }
    type Half = { protectedValue: string; bytes: Uint8Array; from: "sidecar" | "main" };
    const sameBytes = (left: Uint8Array, right: Uint8Array) =>
      left.length === right.length && left.every((byte, index) => byte === right[index]);
    let unavailableHalf = false;
    const sealsOpened: Half[] = [];
    for (const copy of copies) {
      const read = open(HYBRID_SEAL_SCOPE, copy.seal);
      if (!read.ok) {
        unavailableHalf ||= read.unavailable;
        continue;
      }
      const bytes = new Uint8Array(Buffer.from(read.text, "base64"));
      if (bytes.length === XWING_SECRET_KEY_BYTES) sealsOpened.push({ protectedValue: copy.seal!, bytes, from: copy.from });
    }
    let seal =
      sealsOpened.find((half) => !state.hybridPublicKey || toBase64Url(xwingPublicKey(half.bytes)) === state.hybridPublicKey) ?? null;
    const seedsOpened: Half[] = [];
    for (const copy of copies) {
      const read = open(HYBRID_SIGN_SCOPE, copy.seed);
      if (!read.ok) {
        unavailableHalf ||= read.unavailable;
        continue;
      }
      const bytes = new Uint8Array(Buffer.from(read.text, "base64"));
      if (bytes.length === SAVED_VALUES_HYBRID_SEED_BYTES) seedsOpened.push({ protectedValue: copy.seed!, bytes, from: copy.from });
    }
    const provesSigning = (bytes: Uint8Array) =>
      !!signSecret &&
      !!state.hybridSignPublicKey &&
      signingKeyFromSecret(signSecret, bytes).hybrid?.publicKey === state.hybridSignPublicKey;
    const pairedWithSeal = (half: Half) =>
      !!seal &&
      (half.from === seal.from ||
        sealsOpened.some((opened) => opened.from === half.from && sameBytes(opened.bytes, seal!.bytes)));
    let seed =
      seedsOpened.find((half) => provesSigning(half.bytes)) ??
      (state.hybridSignPublicKey && signSecret ? undefined : seedsOpened.find(pairedWithSeal)) ??
      null;
    if ((!seal || !seed) && unavailableHalf) return unavailable("protected storage is unavailable");

    // This device had published a hybrid key, so a missing copy is a lost key, not a first one.
    const hadHybrid = !!state.hybridPublicKey || side.unreadable;
    if (!seal && (hadHybrid || copies.some((copy) => copy.seal))) {
      const stop = mayReplace("hybrid-seal");
      if (stop) return stop;
    }
    if (!seed && (hadHybrid || !!state.hybridSignPublicKey || copies.some((copy) => copy.seed))) {
      const stop = mayReplace("hybrid-signing");
      if (stop) return stop;
    }
    if (!seal) {
      const fresh = generateXWingKey();
      seal = {
        protectedValue: protectValue(HYBRID_SEAL_SCOPE, Buffer.from(fresh.secretKey).toString("base64")),
        bytes: fresh.secretKey,
        from: "main",
      };
    }
    if (!seed) {
      const bytes = newHybridSigningSeed();
      seed = { protectedValue: protectValue(HYBRID_SIGN_SCOPE, Buffer.from(bytes).toString("base64")), bytes, from: "main" };
    }

    if (!signSecret) {
      const bytes = randomBytes(32);
      signSecret = new Uint8Array(bytes);
      state.signSecretProtected = protectValue(SIGN_SCOPE, bytes.toString("base64"));
      delete state.pin;
      delete state.pins;
      delete state.earlierLists;
      delete state.ownJoin;
    }
    const fullSigning = signingKeyFromSecret(signSecret, seed.bytes);
    const pq: PqKeys = {
      v: 1,
      deviceId,
      hybridSealSecretProtected: seal.protectedValue,
      hybridSignSeedProtected: seed.protectedValue,
    };
    state.hybridPublicKey = toBase64Url(xwingPublicKey(seal.bytes));
    if (fullSigning.hybrid) state.hybridSignPublicKey = fullSigning.hybrid.publicKey;
    state.hybridSealSecretProtected = pq.hybridSealSecretProtected;
    state.hybridSignSeedProtected = pq.hybridSignSeedProtected;
    const writePq =
      sidecar?.v !== 1 ||
      sidecar.deviceId !== deviceId ||
      sidecar.hybridSealSecretProtected !== pq.hybridSealSecretProtected ||
      sidecar.hybridSignSeedProtected !== pq.hybridSignSeedProtected;
    return { ok: true, state, privateKey, hybridSecretKey: seal.bytes, fullSigning, pq, pqFile, writePq, replaced };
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

  // Only reuse an already unlocked, paired identity. App changes must never create
  // keys, request a join, reopen protected storage or trust a cloud-provided root.
  private appChangeIdentity() {
    const { state, roster, fullSigning: key } = this;
    const owner = state?.ownerId;
    if (!state?.enabled || !owner || !roster || !key?.hybrid || !this.options.getBackendUrl()) return null;
    const scope = this.scope(owner);
    const self = roster.members.get(state.deviceId);
    if (
      state.pin?.hash !== roster.head.hash || state.pins?.[scope]?.hash !== roster.head.hash ||
      this.options.getDeviceId() !== state.deviceId || self?.kind !== "computer" || !memberIsHybrid(self) ||
      self.hybridSignKey !== key.hybrid.publicKey || self.hybridSealKey !== state.hybridPublicKey
    ) return null;
    return { state, roster, key, owner, scope, self };
  }

  async signAppChange(digest: () => Promise<string>): Promise<string | null> {
    try {
      const identity = this.appChangeIdentity();
      if (!identity) return null;
      const { roster, owner, key, scope, self } = identity;
      if (![...roster.members.values()].some((peer) =>
        peer.deviceId !== self.deviceId && peer.kind === "computer" && memberIsHybrid(peer))) return null;
      const hash = await digest();
      if (backendTokenSubject(await this.options.getAuthToken()) !== owner) return null;
      const current = this.appChangeIdentity();
      if (current?.scope !== scope || current.roster.head.hash !== roster.head.hash) return null;
      return signPairedAppChange(key, scope, roster.head.genesis, self.deviceId, hash);
    } catch {
      return null;
    }
  }

  async verifyAppChange(digest: string, proof: string): Promise<boolean> {
    try {
      if (typeof proof !== "string" || !proof || proof.length > 4096 || !/^[a-f0-9]{128}$/.test(digest)) return false;
      const identity = this.appChangeIdentity();
      if (!identity) return false;
      const { state, roster, owner, scope, self } = identity;
      // A shared client's read may return its watch cache. Subscribe afresh, with
      // the account/pin fence, so removal doesn't wait for local reconciliation.
      const client = this.clientFor(state, roster, owner);
      let remote: SavedValuesState;
      try {
        remote = await client.read("savedValues.state", {}, { timeoutMs: 8_000 });
      } finally {
        client.dispose();
      }
      if (backendTokenSubject(await this.options.getAuthToken()) !== owner) return false;
      const current = this.appChangeIdentity();
      if (current?.scope !== scope || current.state !== state) return false;
      const fresh = checkRoster(remote.roster, current.roster.head);
      if (!fresh.ok) return false;
      if (fresh.roster.head.hash !== current.roster.head.hash) {
        // Remember newly observed revocations even if the proof is rejected.
        this.setPin(state, fresh.roster.head);
        this.saveState();
        this.roster = onRoster(fresh.roster, self) ? fresh.roster : null;
      }
      return onRoster(fresh.roster, self) && verifyPairedAppChange(fresh.roster, scope, self.deviceId, digest, proof);
    } catch {
      return false;
    }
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
          // A record sealed to no one (after Start over) can't be opened on any device, so it isn't one to offer.
          this.setStatus({ active: true, records: value.records.filter((head) => !head.deleted && head.recipients.length > 0).length });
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

  canUnlock(): boolean {
    const status = this.status;
    if (!status.active || status.standing !== "waiting") return false;
    const waiting = status.waiting;
    if (waiting?.idle) return (status.records ?? 0) > 0;
    return this.wanted !== null && !waiting?.declined && !waiting?.skipped && !waiting?.removed;
  }

  /** What the account has saved that this computer can't open, because it isn't on the list of devices that get it. */
  elsewhere(): SavedValuesElsewhere | null {
    const { active, standing, records, waiting } = this.status;
    if (!active || records === 0 || (standing !== "waiting" && standing !== "problem")) return null;
    const state =
      standing === "problem" ? "problem"
      : waiting?.removed ? "removed"
      : waiting?.declined ? "declined"
      : waiting?.skipped ? "not_now"
      : waiting?.idle ? "not_let_in"
      : "asked";
    return { count: records, devices: waiting?.approvers ?? [], state };
  }

  /**
   * A lookup here came up empty while the value may be among those: worth offering to let this computer in, once per
   * account. After that the row in Settings is enough.
   */
  noteMissed(service: string): void {
    const state = this.loadState();
    if (!state || state.offeredAt || !this.status.waiting?.idle || !this.canUnlock()) return;
    state.offeredAt = Date.now();
    this.saveState();
    this.setStatus({ missed: { service, at: Date.now() } });
  }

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
    const listed = this.latest ? checkRoster(this.latest.roster, state.pin) : null;
    if (state.pin && !listed?.ok) this.setPin(state, null);
    if (listed?.ok) state.joining = listed.roster.head.genesis;
    else delete state.joining;
    delete state.joinPaused;
    delete state.ownJoin;
    this.posted = null;
    this.wanted = { ...this.wanted, kept: true };
    this.saveState();
    await this.reconcile();
    if (state.ownJoin || this.status.standing === "member") return { ok: true };
    return { ok: false, error: this.status.error ?? "Stella isn't connected." };
  }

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
    if (!this.state && this.keysLost) this.replaceLostKeys = true;
    const state = this.loadState();
    this.replaceLostKeys = false;
    const client = this.client();
    const self = this.self();
    if (!state || !client || !self || !this.signing) return { ok: false, error: "Saved values aren't syncing here." };
    // Settle whose list this is before replacing it, so the founding below isn't dropped by the
    // first pass taking the account over (it would then not accept its own new list).
    const { ownerId } = await client.call("owner.identity", {});
    if (state.ownerId !== ownerId) this.adoptOwner(state, ownerId);
    await this.cancelOwnJoin();
    const entry = foundRoster({ self, key: this.signing, at: serverNow() });
    state.founding = rosterEntryHash(entry);
    this.setPin(state, null);
    this.saveState();
    await client.call("savedValues.rosterReset", { entry });
    delete state.joinPaused;
    state.synced = {};
    this.saveState();
    // After a recovery the watch never started (keys couldn't load): start it now.
    if (!this.stopWatch) this.start();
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
          this.staleStreak = 0;
          this.setStatus({ lastSyncedAt: Date.now(), error: undefined });
        } catch (error) {
          if (error instanceof StaleRecipients) {
            this.staleStreak = Math.min(this.staleStreak + 1, 5);
            this.options.log?.("saved_values_sync_resealing", { streak: this.staleStreak });
            this.schedule(STALE_RETRY_MS * 2 ** (this.staleStreak - 1));
            continue;
          }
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

  /** This state now belongs to `ownerId`: keep the previous account's pin, take this one's. */
  private adoptOwner(state: SyncState, ownerId: string) {
    if (state.ownerId && state.pin) (state.pins ??= {})[this.scope(state.ownerId)] = state.pin;
    state.ownerId = ownerId;
    state.synced = {};
    state.cardAt = undefined;
    delete state.offeredAt;
    const kept = state.pins?.[this.scope(ownerId)];
    if (kept) state.pin = kept;
    else delete state.pin;
    delete state.founding;
    delete state.joining;
    delete state.joinPaused;
    delete state.ownJoin;
    this.answered.clear();
    this.decided.clear();
    this.saveState();
  }

  private async reconcileOnce(): Promise<void> {
    const state = this.loadState();
    const client = this.client();
    const remote = this.latest;
    const self = this.self();
    if (!state?.enabled || !client || !remote || !this.privateKey || !this.signing || !self) return;
    const { ownerId } = await client.call("owner.identity", {});
    const backend = this.options.getBackendUrl();
    if (remote.hybrid === SAVED_VALUES_HYBRID_CAPABILITY && backend) {
      const origin = hybridPinServer(backend);
      if (!state.hybridBackends?.includes(origin)) {
        state.hybridBackends = [...(state.hybridBackends ?? []), origin];
        this.saveState();
      }
    }
    if (state.ownerId !== ownerId) this.adoptOwner(state, ownerId);
    const now = serverNow();
    const card = remote.devices.find((device) => device.deviceId === state.deviceId);
    const cardCurrent = !!card && card.publicKey === state.publicKey && card.hybridPublicKey === self.hybridSealKey;
    if (!cardCurrent || !state.cardAt || state.cardAt > now || now - state.cardAt > SAVED_VALUES_DEVICE_REFRESH_MS) {
      await client.call("savedValues.putDevice", {
        deviceId: state.deviceId,
        kind: "computer",
        publicKey: state.publicKey,
        ...(self.hybridSealKey ? { hybridPublicKey: self.hybridSealKey } : {}),
        name: self.name,
      });
      state.cardAt = now;
      this.saveState();
      if (!cardCurrent) return;
    }

    this.waitForExpiry(remote.joins, now, state.deviceId);
    const check = checkRoster(remote.roster, state.pin);
    if (!check.ok && check.reason === "reset") {
      this.roster = null;
      this.wanted = null;
      if (state.joinPaused !== "removed") {
        state.joinPaused = "removed";
        delete state.ownJoin;
        this.saveState();
        this.options.log?.("saved_values_list_replaced", { pinned: state.pin?.seq });
      }
      this.setStatus({ standing: "waiting", waiting: { code: null, removed: true }, devices: [], requests: [] });
      return;
    }
    if (!check.ok && check.reason === "empty") {
      const entry = foundRoster({ self, key: this.signing, at: now });
      state.founding = rosterEntryHash(entry);
      this.saveState();
      await client
        .call("savedValues.rosterAppend", { entry })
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
      const entry = foundRoster({ self, key: this.signing, at: now });
      state.founding = rosterEntryHash(entry);
      this.setPin(state, null);
      this.saveState();
      await client.call("savedValues.rosterReset", { entry });
      return;
    }
    const roster = check.roster;
    if (!this.accepted(state, roster, remote, self)) {
      this.roster = null;
      await this.notListed(state, roster, remote, self, now);
      return;
    }

    this.setPin(state, roster.head);
    delete state.founding;
    delete state.joining;
    delete state.joinPaused;
    this.wanted = null;
    if (state.ownJoin) {
      const finished = state.ownJoin.joinId;
      delete state.ownJoin;
      void client.call("savedValues.joinCancel", { joinId: finished }).catch(() => undefined);
    }
    this.roster = roster;
    this.saveState();
    this.showListed(state, roster, remote, now);
    await this.releaseLostAnswers(state, remote);
    await this.syncRecords(state, roster, remote, ownerId, now);
    if (rosterLacksHybridKeys(roster, self) && (await this.hybridSignOwnHeads(state, roster, remote, ownerId, now))) {
      await client
        .call("savedValues.rosterAppend", {
          entry: addToRoster({ roster, device: self, by: self.deviceId, key: this.signing, at: now }),
        })
        .catch((error: { code?: string }) => {
          if (error?.code !== "CONFLICT") throw error;
        });
    }
  }

  private accepted(state: SyncState, roster: SavedValuesRoster, remote: SavedValuesState, self: SavedValuesMember): boolean {
    if (!onRoster(roster, self)) return false;
    if (state.pin) return true;
    const first = [...remote.roster].sort((left, right) => left.seq - right.seq)[0];
    if (
      first?.op === "found" &&
      state.founding !== undefined &&
      rosterEntryHash(first) === state.founding &&
      first.device.deviceId === self.deviceId &&
      first.device.signKey === self.signKey
    ) {
      return true;
    }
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
    // Not once the person asked again: then it waits to be let in like any other.
    if (state.pin && roster.removed.has(state.deviceId) && state.joinPaused !== "removed" && state.joining !== roster.head.genesis) {
      await this.forgetSynced(state);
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
    this.setStatus({ standing: "member", waiting: undefined, problem: undefined, missed: undefined, devices, requests });
  }

  private async forgetSynced(state: SyncState) {
    for (const id of Object.keys(state.synced)) {
      if (state.owners[id] === undefined || state.owners[id] === state.ownerId) {
        await this.options.saved.removeSynced(id);
      }
    }
    state.synced = {};
    state.removed = {};
  }

  private async putSigned(
    state: SyncState,
    payload: SavedValuePayload,
    recipients: readonly SavedValuesMember[],
    ownerId: string,
    client: BackendClient = this.client()!,
  ): Promise<"accepted" | "refused" | "skipped"> {
    const plaintext = JSON.stringify(payload);
    if (Buffer.byteLength(plaintext, "utf8") > SAVED_VALUE_MAX_PAYLOAD_BYTES) {
      this.options.log?.("saved_values_sync_too_large", { id: payload.id });
      return "skipped";
    }
    const key = this.signing!;
    const envelope = signedEnvelope({ payload: plaintext, by: state.deviceId, key });
    if (Buffer.byteLength(envelope, "utf8") > SAVED_VALUE_MAX_ENVELOPE_BYTES) {
      this.options.log?.("saved_values_sync_too_large", { id: payload.id, signed: true });
      return "skipped";
    }
    const sealed: Record<string, SavedValueSeal> = {};
    for (const device of recipients) {
      try {
        sealed[device.deviceId] = sealSavedValueFor(envelope, device, {
          recordId: payload.id,
          recipientId: device.deviceId,
          updatedAt: payload.updatedAt,
        });
      } catch {}
    }
    if (Object.keys(sealed).length === 0) return "skipped";
    const fenced = this.latest?.fence === SAVED_VALUES_FENCE_CAPABILITY;
    const basis = fenced
      ? savedValueSealBasis(recipients.filter((device) => sealed[device.deviceId] !== undefined))
      : undefined;
    const result = await client
      .call("savedValues.put", {
        id: payload.id,
        updatedAt: payload.updatedAt,
        updatedBy: state.deviceId,
        sealed,
        ...(basis ? { basis } : {}),
      })
      .catch((error: unknown) => {
        if (isStaleRecipients(error)) throw new StaleRecipients();
        throw error;
      });
    if (!result.accepted) return "refused";
    state.synced[payload.id] = payload.updatedAt;
    state.owners[payload.id] = ownerId;
    (state.signers ??= {})[payload.id] = state.deviceId;
    if (key.hybrid) (state.hsigned ??= {})[payload.id] = payload.updatedAt;
    const classical = Object.keys(sealed).filter((recipient) => !("encapsulation" in sealed[recipient]!));
    const classicalTo = (state.classicalTo ??= {});
    if (classical.length > 0) classicalTo[payload.id] = classical;
    else delete classicalTo[payload.id];
    return "accepted";
  }

  private async hybridSignOwnHeads(
    state: SyncState,
    roster: SavedValuesRoster,
    remote: SavedValuesState,
    ownerId: string,
    now: number,
  ): Promise<boolean> {
    const self = this.self();
    const listed = roster.members.get(state.deviceId);
    const client = this.client();
    if (!self?.hybridSignKey || !self.hybridSealKey || !listed || !client || !this.signing?.hybrid) return false;
    const hsigned = (state.hsigned ??= {});
    const members = new Map(roster.members);
    members.set(state.deviceId, { ...listed, hybridSignKey: self.hybridSignKey, hybridSealKey: self.hybridSealKey });
    const asHybrid: SavedValuesRoster = { ...roster, members };
    const recipients = savedValueRecipients({ roster, devices: remote.devices, selfId: state.deviceId, now });
    let complete = true;
    let unverifiable = 0;
    const toOpen: SavedValueHead[] = [];
    for (const head of remote.records) {
      if (head.updatedBy !== state.deviceId || hsigned[head.id] === head.updatedAt) continue;
      if (!head.deleted) {
        if (head.recipients.includes(state.deviceId)) toOpen.push(head);
        else unverifiable += 1;
        continue;
      }
      const base = { id: head.id, updatedAt: head.updatedAt, by: state.deviceId, sig: head.deleteSig };
      if (deletionValid({ ...base, hsig: head.deleteHsig, roster: asHybrid })) {
        hsigned[head.id] = head.updatedAt;
        continue;
      }
      if (!deletionValid({ ...base, hsig: undefined, roster })) {
        unverifiable += 1;
        continue;
      }
      const updatedAt = head.updatedAt + 1;
      const result = await client.call("savedValues.put", {
        id: head.id,
        updatedAt,
        updatedBy: state.deviceId,
        deleted: true,
        ...signDeletion({ id: head.id, updatedAt, key: this.signing }),
      });
      if (!result.accepted) {
        complete = false;
        continue;
      }
      hsigned[head.id] = updatedAt;
      state.synced[head.id] = result.head.updatedAt;
    }
    for (let start = 0; start < toOpen.length; start += GET_BATCH) {
      const { records } = await client.call("savedValues.get", {
        ids: toOpen.slice(start, start + GET_BATCH).map((head) => head.id),
      });
      for (const record of records) {
        const seal = record.sealed?.[state.deviceId];
        const text = seal && !record.deleted
          ? openSavedValueWith(seal, { privateKey: this.privateKey!, hybridSecretKey: this.hybridSecretKey }, {
              recordId: record.id,
              recipientId: state.deviceId,
              updatedAt: record.updatedAt,
            })
          : null;
        if (!text) {
          unverifiable += 1;
          continue;
        }
        if (openEnvelope(text, asHybrid) !== null) {
          hsigned[record.id] = record.updatedAt;
          continue;
        }
        const inner = (JSON.parse(text) as { by?: string }).by === state.deviceId ? openEnvelope(text, roster) : null;
        const payload = inner ? parseSavedValuePayload(inner) : null;
        if (!payload || payload.id !== record.id || payload.updatedAt !== record.updatedAt) {
          unverifiable += 1;
          continue;
        }
        if ((await this.putSigned(state, { ...payload, updatedAt: record.updatedAt + 1 }, recipients, ownerId)) !== "accepted") {
          complete = false;
        }
      }
    }
    this.saveState();
    if (unverifiable > 0) this.options.log?.("saved_values_upgrade_unverifiable", { count: unverifiable });
    return complete;
  }

  /**
   * Calls that only go out for this account, server and list. They are checked against the very token the call
   * carries: when the person has signed in to another account since, or the list was replaced, the pass ends and
   * the next one starts from what holds then.
   */
  private clientFor(state: SyncState, roster: SavedValuesRoster, ownerId: string): BackendClient {
    const baseUrl = this.options.getBackendUrl() ?? "";
    return new BackendClient({
      baseUrl,
      getToken: async (request) => {
        const token = await this.options.getAuthToken(request);
        if (
          backendTokenSubject(token) !== ownerId ||
          state.ownerId !== ownerId ||
          state.pin?.hash !== roster.head.hash ||
          this.options.getBackendUrl() !== baseUrl
        ) {
          throw new BackendRequestError({
            code: "CONFLICT",
            reason: SAVED_VALUES_STALE_RECIPIENTS,
            message: "The account or its list of devices changed.",
            retryable: false,
          });
        }
        return token;
      },
    });
  }

  /**
   * Seals logins another device signed for the devices still lacking them, with that signature, so
   * they stay readable for whoever trusts that device. One whose signature can't be checked here is
   * signed by this computer instead.
   */
  private async passOnSigned(
    state: SyncState,
    logins: ReadonlyMap<string, SavedValuePayload>,
    roster: SavedValuesRoster,
    remote: SavedValuesState,
    recipients: readonly SavedValuesMember[],
    ownerId: string,
  ) {
    const client = this.clientFor(state, roster, ownerId);
    const cards = new Map(remote.devices.map((device) => [device.deviceId, device]));
    const ids = [...logins.keys()];
    for (let start = 0; start < ids.length; start += GET_BATCH) {
      const { records } = await client.call("savedValues.get", { ids: ids.slice(start, start + GET_BATCH) }).catch(resealIfStale);
      for (const record of records) {
        const payload = logins.get(record.id)!;
        const seal = record.sealed?.[state.deviceId];
        if (!seal || record.deleted || record.updatedAt !== payload.updatedAt) continue;
        const text = openSavedValueWith(seal, { privateKey: this.privateKey!, hybridSecretKey: this.hybridSecretKey }, {
          recordId: record.id,
          recipientId: state.deviceId,
          updatedAt: record.updatedAt,
        });
        const inner = text ? openEnvelope(text, roster) : null;
        const signed = inner ? parseSavedValuePayload(inner) : null;
        if (!signed || signed.id !== record.id || signed.updatedAt !== record.updatedAt || (JSON.parse(text!) as { by: string }).by !== record.updatedBy) {
          await this.putSigned(state, payload, recipients, ownerId, client);
          continue;
        }
        // Also for those who have it and haven't been seen for a while: a write that leaves one out isn't taken.
        const to = new Map(recipients.map((device) => [device.deviceId, device]));
        for (const id of record.recipients) {
          const member = roster.members.get(id);
          const card = cards.get(id);
          if (member && card?.publicKey === member.sealKey && (!memberIsHybrid(member) || card.hybridPublicKey === member.hybridSealKey)) {
            to.set(id, member);
          }
        }
        const sealed: Record<string, SavedValueSeal> = {};
        for (const device of to.values()) {
          try {
            sealed[device.deviceId] = sealSavedValueFor(text!, device, {
              recordId: record.id,
              recipientId: device.deviceId,
              updatedAt: record.updatedAt,
            });
          } catch {}
        }
        const sealedTo = [...to.values()].filter((device) => sealed[device.deviceId] !== undefined);
        await client
          .call("savedValues.put", {
            id: record.id,
            updatedAt: record.updatedAt,
            updatedBy: record.updatedBy,
            sealed,
            ...(this.latest?.fence === SAVED_VALUES_FENCE_CAPABILITY ? { basis: savedValueSealBasis(sealedTo) } : {}),
          })
          .catch(resealIfStale);
      }
    }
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
          await this.options.saved.removeSynced(head.id, head.updatedAt);
          local.delete(head.id);
          delete signers[head.id];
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

    const stale = new Set(
      Object.entries(classicalTo)
        .filter(([, to]) => to.some((recipient) => {
          const member = roster.members.get(recipient);
          return !!member && memberIsHybrid(member);
        }))
        .map(([id]) => id),
    );
    for (const id of stale) {
      const head = heads.get(id);
      delete classicalTo[id];
      if (!head || head.updatedBy !== state.deviceId || head.deleted) continue;
      if (state.owners[id] !== undefined && state.owners[id] !== ownerId) continue;
      if (local.get(id) !== head.updatedAt) continue;
      const payload = await this.options.saved.payloadOf(id);
      if (!payload) continue;
      const bumped = head.updatedAt + 1;
      await this.options.saved.applySynced({ ...payload, updatedAt: bumped });
      local.set(id, bumped);
      signers[id] = state.deviceId;
    }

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
      const signed = signDeletion({ id, updatedAt, key: this.signing! });
      const result = await client.call("savedValues.put", {
        id,
        updatedAt,
        updatedBy: state.deviceId,
        deleted: true,
        ...signed,
      });
      delete state.removed[id];
      state.synced[id] = result.head.updatedAt;
      if (signed.deleteHsig && result.accepted) (state.hsigned ??= {})[id] = updatedAt;
    }
    const passOn = new Map<string, SavedValuePayload>();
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
      if (!behind && head.updatedBy !== state.deviceId && head.recipients.includes(state.deviceId)) passOn.set(id, payload);
      else await this.putSigned(state, payload, recipients, ownerId);
    }
    await this.passOnSigned(state, passOn, roster, remote, recipients, ownerId);
    this.caughtUp = [...heads.values()].every(
      (head) => head.deleted || head.recipients.length === 0 || state.removed[head.id] !== undefined || (head.recipients.includes(state.deviceId) && local.has(head.id)),
    );
    this.saveState();
  }
}

export type { SavedValuePayload };
