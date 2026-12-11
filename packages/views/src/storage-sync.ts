import { VIEW_STORAGE_LIMITS, type ViewStorageState, type ViewStorageWrite } from "@stella/contracts/backend/view-storage";
import type { ViewStorage } from "./session";

export { VIEW_STORAGE_LIMITS, type ViewStorageState, type ViewStorageWrite };

export type ViewStorageRemote = {
  write(args: ViewStorageWrite): Promise<{ seq: number }>;
  watch(viewId: string, onValue: (state: ViewStorageState) => void, onError?: (error: unknown) => void): () => void;
};

export type ViewStorageBackend = {
  call(name: "viewStorage.write", args: ViewStorageWrite): Promise<{ seq: number }>;
  watch(view: "viewStorage.get", args: { viewId: string }, onValue: (state: ViewStorageState) => void, onError?: (error: unknown) => void): () => void;
};

export const backendViewStorageRemote = (client: ViewStorageBackend): ViewStorageRemote => ({
  write: (args) => client.call("viewStorage.write", args),
  watch: (viewId, onValue, onError) => client.watch("viewStorage.get", { viewId }, onValue, onError),
});

export type ViewStorageRecord = {
  v: 1;
  values: Record<string, unknown>;
  pending: Record<string, unknown>;
  clear?: boolean;
  seed?: Record<string, unknown>;
  seq: number;
};

export type ViewStorageDisk = {
  read(viewId: string, account: string | null): Promise<ViewStorageRecord | null>;
  write(viewId: string, record: ViewStorageRecord, account: string | null): Promise<void>;
};

export const syncedViewId = (conversationId: string, slug: string): string | null => {
  const s = slug.trim();
  const c = conversationId.trim();
  if (!c || !s || !/^[\w.:-]{1,160}$/u.test(c) || !/^[\w.-]{1,128}$/u.test(s)) return null;
  return `${c}/${s}`;
};

export const viewSlugFromPath = (filePath: string): string =>
  (filePath.split(/[\\/]/u).pop() ?? filePath).replace(/\.view\.(tsx|ts|jsx|js)$/iu, "");

/** A view's storage reaches the disk once its changes pause this long (typing saves its last text, not every key)… */
const SAVE_DELAY_MS = 250;
/** …or at least this often while they don't. */
const SAVE_MAX_WAIT_MS = 1_000;
/** Shortest gap between two writes to the server. */
const SEND_GAP_MS = 40;
/** Changes go to the server once they pause this long (a slider drag or typing sends its latest value, not every step)… */
const SEND_QUIET_MS = 250;
/** …or at least this often while they don't. */
const SEND_MAX_WAIT_MS = 1_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const json = (v: unknown): string => JSON.stringify(v ?? null) ?? "null";
const encoder = typeof TextEncoder === "undefined" ? null : new TextEncoder();
const utf8Bytes = (text: string): number => {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 128) return encoder ? encoder.encode(text).length : text.length;
  }
  return text.length;
};
const sizeOf = (key: string, value: unknown): number => utf8Bytes(key) + utf8Bytes(json(value));
const hasOwn = Object.prototype.hasOwnProperty;
const isJsonOmitted = (v: unknown): boolean => v === undefined || typeof v === "function" || typeof v === "symbol";
const isPlainJsonObject = (v: object): boolean => {
  const proto = Object.getPrototypeOf(v);
  return (proto === Object.prototype || proto === null) && typeof (v as { toJSON?: unknown }).toJSON !== "function";
};
const sameJsonValue = (a: unknown, b: unknown, depth: number): boolean => {
  if (a === b) return true;
  if (depth > 64) return json(a) === json(b);
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    if ((typeof a === "number" && !Number.isFinite(a)) || (typeof b === "number" && !Number.isFinite(b))) return json(a) === json(b);
    if (typeof a === "function" || typeof b === "function" || typeof a === "symbol" || typeof b === "symbol" || typeof a === "bigint" || typeof b === "bigint") {
      return json(a) === json(b);
    }
    return false;
  }
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) {
    if (typeof (a as { toJSON?: unknown }).toJSON === "function" || typeof (b as { toJSON?: unknown }).toJSON === "function") return json(a) === json(b);
    return false;
  }
  if (aArr) {
    if (typeof (a as { toJSON?: unknown }).toJSON === "function" || typeof (b as { toJSON?: unknown }).toJSON === "function") return json(a) === json(b);
    const aa = a as unknown[];
    const ba = b as unknown[];
    if (aa.length !== ba.length) return false;
    for (let i = 0; i < aa.length; i++) {
      const av = isJsonOmitted(aa[i]) ? null : aa[i];
      const bv = isJsonOmitted(ba[i]) ? null : ba[i];
      if (!sameJsonValue(av, bv, depth + 1)) return false;
    }
    return true;
  }
  if (!isPlainJsonObject(a) || !isPlainJsonObject(b)) return json(a) === json(b);
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  const bk = Object.keys(bo);
  let ia = 0;
  let ib = 0;
  for (;;) {
    while (ia < ak.length && isJsonOmitted(ao[ak[ia]!])) ia++;
    while (ib < bk.length && isJsonOmitted(bo[bk[ib]!])) ib++;
    if (ia === ak.length || ib === bk.length) return ia === ak.length && ib === bk.length;
    const k = ak[ia]!;
    if (k !== bk[ib]!) return false;
    if (!sameJsonValue(ao[k], bo[k], depth + 1)) return false;
    ia++;
    ib++;
  }
};
const sameJson = (a: unknown, b: unknown): boolean => sameJsonValue(a ?? null, b ?? null, 0);
const isFatal = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "BAD_REQUEST" || code === "FORBIDDEN" || code === "NOT_FOUND";
};

export const normalizeViewStorageRecord = (raw: unknown): ViewStorageRecord | null => {
  if (!isMap(raw) || raw.v !== 1 || !isMap(raw.values)) return null;
  return {
    v: 1,
    values: raw.values,
    pending: isMap(raw.pending) ? raw.pending : {},
    ...(raw.clear === true ? { clear: true } : {}),
    ...(isMap(raw.seed) && Object.keys(raw.seed).length > 0 ? { seed: raw.seed } : {}),
    seq: typeof raw.seq === "number" && Number.isFinite(raw.seq) ? raw.seq : 0,
  };
};

type Listener = (key: string, value: unknown) => void;
type Log = (message: string, detail?: unknown) => void;

export class SyncedViewStorage implements ViewStorage {
  private values: Record<string, unknown> = {};
  private sizes = new Map<string, number>();
  private bytes = 0;
  private pending = new Map<string, unknown>();
  private clearing = false;
  private clears = 0;
  private seed: Record<string, unknown> | null = null;
  private seq = 0;
  private confirmed = 0;
  private ready: Promise<void>;
  private loaded = false;
  private listeners = new Set<Listener>();
  private remote: ViewStorageRemote | null = null;
  private unwatch: (() => void) | null = null;
  private sending = false;
  private sendTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSentAt = 0;
  private retryMs = RETRY_MIN_MS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the changes waiting for the disk began, and when the last of them came (`save`). */
  private saveSince = 0;
  private saveLast = 0;
  /** When the changes waiting for the server began (0: none since the last write), and the last of them. */
  private sendSince = 0;
  private sendLast = 0;
  /** When the newest change was made here, for measuring how long it takes to reach the server. */
  private onSynced: ((seq: number) => void) | null = null;
  private reconciling = false;
  private problemListeners = new Set<(message: string) => void>();

  constructor(
    readonly viewId: string,
    readonly account: string | null,
    private readonly disk: ViewStorageDisk,
    legacy: () => Promise<Record<string, unknown> | null>,
    private readonly log: Log = () => {},
  ) {
    this.ready = this.open(legacy);
  }

  private async open(legacy: () => Promise<Record<string, unknown> | null>) {
    let record: ViewStorageRecord | null = null;
    try {
      record = await this.disk.read(this.viewId, this.account);
      if (!record && this.account !== null) record = await this.disk.read(this.viewId, null);
    } catch (error) {
      this.log("couldn't read a view's saved storage", error);
    }
    if (record) {
      this.values = { ...record.values };
      this.pending = new Map(Object.entries(record.pending));
      this.clearing = record.clear === true;
      if (this.clearing) this.clears = 1;
      this.seed = record.seed ?? null;
      this.seq = record.seq;
    } else {
      const old = await legacy().catch(() => null);
      if (old && Object.keys(old).length > 0) {
        this.values = { ...old };
        this.seed = { ...old };
        this.save();
      }
    }
    for (const [key, value] of Object.entries(this.values)) this.sized(key, value);
    this.loaded = true;
    this.kick();
  }

  async load(): Promise<Record<string, unknown>> {
    await this.ready;
    return { ...this.values };
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.ready;
    if (value === undefined || value === null) return this.remove(key);
    if (key.length > VIEW_STORAGE_LIMITS.maxKeyLength) throw new Error(`Storage keys are at most ${VIEW_STORAGE_LIMITS.maxKeyLength} characters.`);
    const size = sizeOf(key, value);
    const bytes = this.bytes - (this.sizes.get(key) ?? 0) + size;
    if (bytes > VIEW_STORAGE_LIMITS.maxViewBytes) throw new Error(`This view's storage is full: a view keeps at most ${VIEW_STORAGE_LIMITS.maxViewBytes / 1024} KB.`);
    if (!hasOwn.call(this.values, key) && this.sizes.size >= VIEW_STORAGE_LIMITS.maxKeys) throw new Error(`A view keeps at most ${VIEW_STORAGE_LIMITS.maxKeys} storage keys.`);
    this.values[key] = value;
    this.sized(key, value, size);
    this.pending.set(key, value);
    this.changedHere();
  }

  async remove(key: string): Promise<void> {
    await this.ready;
    delete this.values[key];
    this.sized(key, undefined);
    this.pending.set(key, null);
    this.changedHere();
  }

  async clear(): Promise<void> {
    await this.ready;
    this.values = {};
    this.sizes.clear();
    this.bytes = 0;
    this.pending.clear();
    this.seed = null;
    this.clearing = true;
    this.clears += 1;
    this.changedHere();
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    this.watch();
    return () => {
      this.listeners.delete(listener);
      this.maybeUnwatch();
    };
  }

  onProblem(listener: (message: string) => void): () => void {
    this.problemListeners.add(listener);
    return () => {
      this.problemListeners.delete(listener);
    };
  }

  setRemote(remote: ViewStorageRemote | null): void {
    if (remote === this.remote) return;
    this.unwatch?.();
    this.unwatch = null;
    this.remote = remote;
    this.retryMs = RETRY_MIN_MS;
    this.watch();
    this.kick();
  }

  retryNow(): void {
    if (!this.retryTimer) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryMs = RETRY_MIN_MS;
    this.kick();
  }

  get synced(): boolean {
    return this.pending.size === 0 && !this.clearing && !this.seed && !this.sending;
  }

  whenSynced(fn: (seq: number) => void): void {
    this.onSynced = fn;
    if (this.synced) {
      this.onSynced = null;
      fn(this.confirmed);
    }
  }

  private watch() {
    if (this.unwatch || !this.remote || (this.listeners.size === 0 && this.synced && !this.reconciling)) return;
    const remote = this.remote;
    this.unwatch = remote.watch(
      this.viewId,
      (state) => {
        if (this.remote === remote) void this.ready.then(() => this.heard(state));
      },
      (error) => this.log("view storage sync failed", error),
    );
  }

  private maybeUnwatch() {
    if (this.listeners.size > 0 || !this.synced || this.reconciling) return;
    this.unwatch?.();
    this.unwatch = null;
  }

  private get owner(): string | undefined {
    const at = this.account?.indexOf(":") ?? -1;
    return at > 0 ? this.account!.slice(at + 1) || undefined : undefined;
  }

  private foreign(owner: string | undefined): boolean {
    return owner !== undefined && this.owner !== undefined && owner !== this.owner;
  }

  private heard(state: ViewStorageState) {
    if (!isMap(state?.values) || typeof state.seq !== "number") return;
    if (this.foreign(state.owner)) {
      this.log("ignored another account's values for a view", { viewId: this.viewId });
      return;
    }
    if (state.seq < this.seq) {
      this.log("a view's synced storage was reset on the server; taking its values", { viewId: this.viewId, seq: state.seq, had: this.seq });
      this.confirmed = 0;
    } else if (state.seq < this.confirmed) return;
    const next: Record<string, unknown> = this.clearing ? {} : { ...state.values };
    if (this.seed) for (const [key, value] of Object.entries(this.seed)) if (!hasOwn.call(next, key)) next[key] = value;
    for (const [key, value] of this.pending) {
      if (value === null) delete next[key];
      else next[key] = value;
    }
    const changed: string[] = [];
    for (const key of Object.keys(this.values)) {
      const nextVal = hasOwn.call(next, key) ? next[key] : undefined;
      if (!sameJson(this.values[key], nextVal)) changed.push(key);
    }
    for (const key of Object.keys(next)) {
      if (!hasOwn.call(this.values, key) && !sameJson(undefined, next[key])) changed.push(key);
    }
    const seqMoved = state.seq !== this.seq;
    this.seq = state.seq;
    this.values = next;
    this.reconciling = false;
    if (changed.length > 0) {
      for (const key of changed) this.sized(key, hasOwn.call(next, key) ? next[key] : undefined);
      for (const key of changed) for (const listener of this.listeners) listener(key, hasOwn.call(next, key) ? next[key] : null);
    }
    if (changed.length > 0 || seqMoved) this.save();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.kick();
    this.maybeUnwatch();
  }

  private changedHere() {
    this.save();
    this.watch();
    const now = Date.now();
    if (this.sendSince === 0) this.sendSince = now;
    this.sendLast = now;
    // A change waiting to go waits again for the quiet (up to SEND_MAX_WAIT_MS since the first).
    if (this.sendTimer) {
      clearTimeout(this.sendTimer);
      this.sendTimer = null;
    }
    this.kick();
  }

  private kick(now = false) {
    if (!this.loaded || !this.remote || this.sending || this.sendTimer || this.retryTimer || this.synced) return;
    const at = Date.now();
    const quiet = now || this.sendSince === 0 ? 0 : Math.min(this.sendLast + SEND_QUIET_MS, this.sendSince + SEND_MAX_WAIT_MS);
    const wait = Math.max(0, this.lastSentAt + SEND_GAP_MS - at, quiet - at);
    this.sendTimer = setTimeout(() => {
      this.sendTimer = null;
      void this.send();
    }, wait);
  }

  private async send() {
    const remote = this.remote;
    if (!remote || this.sending || this.synced) return;
    const sent = new Map(this.pending);
    const sentClear = this.clearing ? this.clears : 0;
    const sentSeed = this.seed;
    const args: ViewStorageWrite = {
      viewId: this.viewId,
      ...(sentClear ? { clear: true } : {}),
      changes: [...sent].map(([key, value]) => ({ key, value })),
      ...(sentSeed ? { seed: Object.entries(sentSeed).map(([key, value]) => ({ key, value })) } : {}),
      ...(this.owner ? { owner: this.owner } : {}),
    };
    this.sending = true;
    this.lastSentAt = Date.now();
    this.sendSince = 0;
    try {
      const { seq } = await remote.write(args);
      this.confirm(sent, sentClear, sentSeed, seq);
      this.retryMs = RETRY_MIN_MS;
    } catch (error) {
      if (isFatal(error)) {
        this.log("the server refused a view storage write", error);
        this.confirm(sent, sentClear, sentSeed, null);
        this.reconcile();
        const reason = error instanceof Error && error.message ? error.message : "the server refused it";
        for (const listener of this.problemListeners) listener(`A change to this view's saved data wasn't kept (${reason}); it's back to what was saved.`);
      } else {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.kick();
        }, this.retryMs);
        this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
      }
    } finally {
      this.sending = false;
    }
    if (this.synced) {
      const fn = this.onSynced;
      this.onSynced = null;
      fn?.(this.confirmed);
      this.maybeUnwatch();
    } else this.kick();
  }

  private reconcile() {
    this.reconciling = true;
    this.unwatch?.();
    this.unwatch = null;
    this.watch();
  }

  private confirm(sent: Map<string, unknown>, sentClear: number, sentSeed: Record<string, unknown> | null, seq: number | null) {
    for (const [key, value] of sent) if (this.pending.has(key) && Object.is(this.pending.get(key), value)) this.pending.delete(key);
    if (sentClear && this.clearing && this.clears === sentClear) this.clearing = false;
    if (sentSeed && this.seed === sentSeed) this.seed = null;
    if (seq === null) {
      // Refused: nothing about the server's order.
    } else if (seq < Math.max(this.seq, this.confirmed)) {
      this.log("a view's synced storage was reset on the server", { viewId: this.viewId, seq, had: Math.max(this.seq, this.confirmed) });
      this.seq = 0;
      this.confirmed = seq;
    } else this.confirmed = Math.max(this.confirmed, seq);
    this.save();
  }

  private sized(key: string, value: unknown, precomputedSize?: number) {
    this.bytes -= this.sizes.get(key) ?? 0;
    if (value === undefined || value === null) this.sizes.delete(key);
    else {
      const size = precomputedSize ?? sizeOf(key, value);
      this.sizes.set(key, size);
      this.bytes += size;
    }
  }

  /** Saves to disk once changes pause SAVE_DELAY_MS, and at least every SAVE_MAX_WAIT_MS while they don't. */
  private save() {
    const now = Date.now();
    if (!this.saveTimer) this.saveSince = now;
    else clearTimeout(this.saveTimer);
    this.saveLast = now;
    const due = Math.min(this.saveLast + SAVE_DELAY_MS, this.saveSince + SAVE_MAX_WAIT_MS);
    this.saveTimer = setTimeout(() => void this.flushToDisk(), Math.max(0, due - now));
  }

  private record(): ViewStorageRecord {
    return {
      v: 1,
      values: this.values,
      pending: Object.fromEntries(this.pending),
      ...(this.clearing ? { clear: true } : {}),
      ...(this.seed ? { seed: this.seed } : {}),
      seq: this.seq,
    };
  }

  /** Writes what's waiting to be saved now (the app is closing, or going out of sight). */
  flushToDisk(): Promise<void> {
    if (!this.saveTimer) return Promise.resolve();
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    return this.disk.write(this.viewId, this.record(), this.account).catch((error: unknown) => this.log("couldn't save a view's storage", error));
  }

  /** Saves and sends what's waiting now, without waiting for the changes to pause (the app or the view is going out of sight). */
  flush(): Promise<void> {
    if (this.sendTimer && !this.sending && !this.retryTimer) {
      clearTimeout(this.sendTimer);
      this.sendTimer = null;
      this.kick(true);
    }
    return this.flushToDisk();
  }
}

export class ViewStorageSync {
  private remote: ViewStorageRemote | null = null;
  private account: string | null = null;
  private stores = new Map<string, SyncedViewStorage>();

  constructor(
    private readonly disk: ViewStorageDisk,
    private readonly log: Log = () => {},
  ) {}

  private key = (account: string | null, viewId: string) => `${account ?? ""}\n${viewId}`;

  connect(account: string | null, remote: ViewStorageRemote | null): boolean {
    const next = account ?? this.account;
    const switched = next !== this.account;
    const live = account === null ? null : remote;
    if (!switched && live === this.remote) return false;
    for (const store of this.stores.values()) store.setRemote(store.account === next ? live : null);
    this.account = next;
    this.remote = live;
    return switched;
  }

  setRemote(remote: ViewStorageRemote | null): void {
    if (remote === this.remote) return;
    this.remote = remote;
    for (const store of this.stores.values()) if (store.account === this.account) store.setRemote(remote);
  }

  retryNow(): void {
    for (const store of this.stores.values()) if (store.account === this.account) store.retryNow();
  }

  get connected(): boolean {
    return this.remote !== null;
  }

  get currentAccount(): string | null {
    return this.account;
  }

  storage(viewId: string, legacy: () => Promise<Record<string, unknown> | null> = async () => null): SyncedViewStorage {
    const key = this.key(this.account, viewId);
    let store = this.stores.get(key);
    if (!store) {
      store = new SyncedViewStorage(viewId, this.account, this.disk, legacy, this.log);
      store.setRemote(this.remote);
      this.stores.set(key, store);
    }
    return store;
  }

  flushToDisk(): Promise<void> {
    return Promise.all([...this.stores.values()].map((store) => store.flushToDisk())).then(() => undefined);
  }

  /** Saves and sends every view's waiting changes now (the app is going out of sight). */
  flush(): Promise<void> {
    return Promise.all([...this.stores.values()].map((store) => store.flush())).then(() => undefined);
  }
}

export class MovableViewStorage implements ViewStorage {
  private listeners = new Set<Listener>();
  private off: (() => void) | null = null;
  private problemListeners = new Set<(message: string) => void>();
  private offProblem: (() => void) | null = null;
  private moving: Promise<void> = Promise.resolve();

  constructor(private current: ViewStorage) {
    this.follow();
  }

  get target(): ViewStorage {
    return this.current;
  }

  private follow() {
    this.off?.();
    this.off = null;
    this.offProblem?.();
    this.offProblem = null;
    if (this.problemListeners.size > 0) {
      this.offProblem =
        this.current.onProblem?.((message) => {
          for (const listener of this.problemListeners) listener(message);
        }) ?? null;
    }
    if (this.listeners.size === 0) return;
    this.off =
      this.current.subscribe?.((key, value) => {
        for (const listener of this.listeners) listener(key, value);
      }) ?? null;
  }

  onProblem = (listener: (message: string) => void) => {
    this.problemListeners.add(listener);
    if (this.problemListeners.size === 1) this.follow();
    return () => {
      this.problemListeners.delete(listener);
      if (this.problemListeners.size === 0) {
        this.offProblem?.();
        this.offProblem = null;
      }
    };
  };

  move(next: ViewStorage): Promise<void> {
    if (next === this.current) return this.moving;
    this.moving = this.moving.then(async () => {
      const before = await this.current.load().catch(() => ({}) as Record<string, unknown>);
      const after = await next.load().catch(() => ({}) as Record<string, unknown>);
      this.current = next;
      this.follow();
      for (const key of Object.keys(before)) {
        const afterVal = hasOwn.call(after, key) ? after[key] : undefined;
        if (sameJson(before[key], afterVal)) continue;
        const value = hasOwn.call(after, key) ? after[key] : null;
        for (const listener of this.listeners) listener(key, value);
      }
      for (const key of Object.keys(after)) {
        if (hasOwn.call(before, key) || sameJson(undefined, after[key])) continue;
        for (const listener of this.listeners) listener(key, after[key]);
      }
    });
    return this.moving;
  }

  load = async () => {
    await this.moving;
    return this.current.load();
  };
  set = async (key: string, value: unknown) => {
    await this.moving;
    return this.current.set(key, value);
  };
  remove = async (key: string) => {
    await this.moving;
    return this.current.remove(key);
  };
  clear = async () => {
    await this.moving;
    return this.current.clear();
  };
  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.follow();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.off?.();
        this.off = null;
      }
    };
  };
}
