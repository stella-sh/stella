import { SEND_OUTBOX_PREFIX as PREFIX } from "@stella/contracts/unsent-messages";
import { PI_CHAT_UNCONFIRMED_SEND, type PiChatSend, type PiChatSendStatus } from "@stella/contracts/pi-chat";

export type SendHolder = { dispatchId?: string; userMessageId?: string };

export type QueuedSend = {
  conversationId: string;
  requestId: string;
  text: string;
  send?: PiChatSend;
  createdAtMs: number;
  order?: number;
  sentAfterSequence?: number;
  failed?: string;
  offered?: boolean;
  lateFailure?: boolean;
  unconfirmed?: boolean;
  predecessors?: string[];
  taken?: SendHolder & { at: number };
};

type Deliver = (entry: QueuedSend) => Promise<SendHolder>;
type Recheck = (entry: QueuedSend) => Promise<boolean>;
type Status = (entry: QueuedSend, wake: boolean) => Promise<PiChatSendStatus>;
type Fence = (entry: QueuedSend) => Promise<PiChatSendStatus>;

const MAX_ENTRY_CHARS = 1_000_000;
const MAX_QUEUED = 64;
const RETRY_MS = [1_000, 2_000, 4_000, 8_000];
const RECONCILE_MS = [1_000, 3_000, 10_000, 30_000, 60_000, 300_000];
const GIVE_UP_MS = 30_000;
const UNCONFIRMED_MS = 24 * 60 * 60 * 1000;
export const SEND_NOT_TAKEN = "Stella's runtime on this computer isn't responding.";
export const SEND_NOT_SENT = "Not sent.";

// The first one: right after a start, the main process doesn't know the open chat yet. Tried again like the others.
const RUNTIME_GONE =
  /Select a conversation before continuing|Stella runtime not available|runtime client is not connected|Stella's runtime is (?:not available|restarting)|The Stella runtime is shutting down|Stella runtime is restarting|The Stella runtime is not running|Runtime worker is not running|RPC peer is closed|read ECONNRESET|write EPIPE/i;

export const runtimeUnavailable = (error: unknown): boolean =>
  RUNTIME_GONE.test(error instanceof Error ? error.message : String(error));

const storage = (): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

const parse = (raw: string | null): QueuedSend | null => {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<QueuedSend>;
    return typeof value.conversationId === "string" &&
      typeof value.requestId === "string" &&
      typeof value.text === "string" &&
      typeof value.createdAtMs === "number"
      ? (value as QueuedSend)
      : null;
  } catch {
    return null;
  }
};

let entries: readonly QueuedSend[] = [];
let loaded = false;
const listeners = new Set<() => void>();
const delivering = new Set<string>();
let deliver: Deliver | null = null;
let recheck: Recheck | null = null;
let status: Status | null = null;
let fence: Fence | null = null;
const fencing = new Set<string>();
let wakeNext = false;
let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
let reconcileRound = 0;
let reconcilingNow = false;
let reconcileAgain = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let attempt = 0;
let active: string | null = null;
const removed = new Set<string>();
const deadlines = new Map<string, ReturnType<typeof setTimeout>>();
const overdue = new Set<string>();
const draining = new Set<string>();
const rerun = new Set<string>();
const successor = new Map<string, string>();

const currentId = (requestId: string): string => {
  let id = requestId;
  for (let hops = 0; hops < 64; hops += 1) {
    const next = successor.get(id);
    if (!next) break;
    id = next;
  }
  return id;
};

const idsOf = (requestId: string): string[] => {
  const latest = currentId(requestId);
  const entry = entries.find((queued) => queued.requestId === latest);
  const ids = new Set<string>([...(entry?.predecessors ?? []), requestId, latest]);
  if (entry?.taken?.userMessageId) ids.add(entry.taken.userMessageId);
  for (let id = requestId; successor.has(id); ) {
    id = successor.get(id)!;
    ids.add(id);
  }
  return [...ids];
};

const emit = (next: readonly QueuedSend[]) => {
  entries = next;
  for (const listener of listeners) listener();
};

const load = () => {
  if (loaded) return;
  loaded = true;
  const store = storage();
  if (!store) return;
  const found: QueuedSend[] = [];
  for (let index = 0; index < store.length; index += 1) {
    const key = store.key(index);
    if (!key?.startsWith(PREFIX)) continue;
    const entry = parse(store.getItem(key));
    if (entry && key === PREFIX + entry.requestId) found.push(entry);
  }
  entries = found.sort(inSendOrder);
  for (const entry of entries) {
    const chain = [...(entry.predecessors ?? []), entry.requestId];
    for (let index = 1; index < chain.length; index += 1) successor.set(chain[index - 1]!, chain[index]!);
  }
};

const inSendOrder = (a: QueuedSend, b: QueuedSend): number =>
  (a.order ?? 0) - (b.order ?? 0) || a.createdAtMs - b.createdAtMs;

const nextOrder = (): number =>
  entries.reduce((latest, entry) => Math.max(latest, entry.order ?? 0), 0) + 1;

const write = (entry: QueuedSend): boolean => {
  const store = storage();
  if (!store) return false;
  const raw = JSON.stringify(entry);
  if (raw.length > MAX_ENTRY_CHARS) return false;
  try {
    store.setItem(PREFIX + entry.requestId, raw);
    return true;
  } catch {
    return false;
  }
};

const disarmDeadline = (requestId: string) => {
  clearTimeout(deadlines.get(requestId));
  deadlines.delete(requestId);
};

const armDeadline = (requestId: string) => {
  disarmDeadline(requestId);
  deadlines.set(
    requestId,
    setTimeout(() => {
      deadlines.delete(requestId);
      if (!isWaiting(requestId)) return;
      if (delivering.has(requestId)) overdue.add(requestId);
      else markFailed(requestId, SEND_NOT_TAKEN);
    }, GIVE_UP_MS),
  );
};

const attempting = (requestId: string) => {
  if (!deadlines.has(requestId) && isWaiting(requestId)) armDeadline(requestId);
};

const unsent = (entry: QueuedSend) => !entry.failed && !entry.taken;

const isWaiting = (requestId: string) => entries.some((entry) => entry.requestId === requestId && unsent(entry));

const markFailed = (requestId: string, reason: string, late = false, unconfirmed = false) => {
  disarmDeadline(requestId);
  overdue.delete(requestId);
  const entry = entries.find((queued) => queued.requestId === requestId);
  if (!entry) return;
  const { lateFailure: _late, unconfirmed: _unconfirmed, ...rest } = entry;
  const failed: QueuedSend = {
    ...rest,
    failed: reason.slice(0, 500) || SEND_NOT_SENT,
    ...(late ? { lateFailure: true } : {}),
    ...(unconfirmed ? { unconfirmed: true } : {}),
  };
  write(failed);
  emit(entries.map((queued) => (queued.requestId === requestId ? failed : queued)));
};

const erase = (requestId: string) => {
  disarmDeadline(requestId);
  overdue.delete(requestId);
  try {
    storage()?.removeItem(PREFIX + requestId);
  } catch {}
  emit(entries.filter((entry) => entry.requestId !== requestId));
};

const waiting = (conversationId: string) =>
  entries.filter((entry) => entry.conversationId === conversationId && unsent(entry));

const update = (requestId: string, change: (entry: QueuedSend) => QueuedSend) => {
  const entry = entries.find((queued) => queued.requestId === requestId);
  if (!entry) return;
  const next = change(entry);
  write(next);
  emit(entries.map((queued) => (queued.requestId === requestId ? next : queued)));
};

const offering = (requestId: string) => {
  delivering.add(requestId);
  attempting(requestId);
  if (entries.some((entry) => entry.requestId === requestId && !entry.offered)) {
    update(requestId, (entry) => ({ ...entry, offered: true }));
  }
};

const settled = (requestId: string) => {
  delivering.delete(requestId);
  if (!overdue.delete(requestId)) return;
  if (isWaiting(requestId)) markFailed(requestId, SEND_NOT_TAKEN);
};

const acknowledged = (requestId: string, holder: SendHolder) => {
  const entry = entries.find((queued) => queued.requestId === requestId);
  if (!entry || entry.lateFailure || entry.taken) return;
  disarmDeadline(requestId);
  overdue.delete(requestId);
  const { failed: _failed, ...rest } = entry;
  const taken: QueuedSend = {
    ...rest,
    offered: true,
    taken: {
      at: Date.now(),
      ...(holder.dispatchId ? { dispatchId: holder.dispatchId } : {}),
      ...(holder.userMessageId && holder.userMessageId !== requestId ? { userMessageId: holder.userMessageId } : {}),
    },
  };
  write(taken);
  emit(entries.map((queued) => (queued.requestId === requestId ? taken : queued)));
  reconcileSoon();
};

// A send cut off long ago never goes out again by itself. One the runtime may have taken is asked about without
// submitting (reconcile: known → cleared, unknown once caught up → "couldn't confirm" with a fenced Retry, no answer
// → asked again later); one that never reached the runtime shows as not sent.
const retriedByUser = new Set<string>();
const interruptedLongAgo = (entry: QueuedSend): boolean =>
  !retriedByUser.has(entry.requestId) && Date.now() - entry.createdAtMs > UNCONFIRMED_MS;

const holdForAnswer = (requestId: string) => {
  const entry = entries.find((queued) => queued.requestId === requestId);
  if (!entry || entry.taken) return;
  disarmDeadline(requestId);
  overdue.delete(requestId);
  const { failed: _failed, ...rest } = entry;
  const held: QueuedSend = { ...rest, offered: true, taken: { at: entry.createdAtMs } };
  write(held);
  emit(entries.map((queued) => (queued.requestId === requestId ? held : queued)));
  reconcileSoon();
};

const awaitingAnswer = () => entries.filter((entry) => entry.taken && (!entry.failed || entry.unconfirmed));

const unfail = (requestId: string) =>
  update(requestId, ({ failed: _failed, lateFailure: _late, unconfirmed: _unconfirmed, ...rest }) => rest);

const settle = (requestId: string, answer: PiChatSendStatus) => {
  const entry = entries.find((queued) => queued.requestId === requestId);
  if (!entry?.taken || fencing.has(requestId)) return;
  if (answer.status === "journaled" || answer.status === "gone") erase(requestId);
  else if (answer.status === "unplaced" && (!entry.failed || entry.unconfirmed)) markFailed(requestId, answer.message, true);
  else if (answer.status === "pending" && entry.unconfirmed) unfail(requestId);
  else if (answer.status === "unknown" && answer.settled === true && !entry.failed && Date.now() - entry.taken.at > UNCONFIRMED_MS) {
    markFailed(requestId, PI_CHAT_UNCONFIRMED_SEND, true, true);
  }
};

const fenceThenRetry = async (requestId: string): Promise<void> => {
  const entry = entries.find((queued) => queued.requestId === requestId);
  if (!entry?.unconfirmed || fencing.has(requestId)) return;
  fencing.add(requestId);
  let answer: PiChatSendStatus = { status: "unknown" };
  try {
    if (fence) answer = await fence(entry).catch((): PiChatSendStatus => ({ status: "unknown" }));
  } finally {
    fencing.delete(requestId);
  }
  const now = entries.find((queued) => queued.requestId === requestId);
  if (!now) return;
  if (answer.status === "journaled" || answer.status === "gone") erase(requestId);
  else if (answer.status === "pending" && now.unconfirmed) {
    unfail(requestId);
    reconcileSoon();
  } else if (answer.status === "unplaced") {
    if (now.unconfirmed || !now.lateFailure) markFailed(requestId, answer.message, true);
    desktopSendOutbox.retry(requestId);
  }
};

const scheduleReconcile = (delay: number) => {
  clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(() => {
    reconcileTimer = undefined;
    void reconcile();
  }, delay);
};

const reconcileSoon = () => {
  reconcileRound = 0;
  wakeNext = true;
  scheduleReconcile(RECONCILE_MS[0]!);
};

const reconcile = async (): Promise<void> => {
  const ask = status;
  if (!ask) return;
  if (reconcilingNow) {
    reconcileAgain = true;
    return;
  }
  reconcilingNow = true;
  try {
    do {
      reconcileAgain = false;
      const wake = wakeNext;
      wakeNext = false;
      for (const entry of awaitingAnswer()) {
        const answer = await ask(entry, wake).catch((): PiChatSendStatus => ({ status: "unknown" }));
        settle(entry.requestId, answer);
      }
    } while (reconcileAgain);
  } finally {
    reconcilingNow = false;
  }
  if (awaitingAnswer().length === 0) return;
  reconcileRound = Math.min(reconcileRound + 1, RECONCILE_MS.length - 1);
  scheduleReconcile(RECONCILE_MS[reconcileRound]!);
};

const scheduleRetry = () => {
  clearTimeout(retryTimer);
  const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)];
  attempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    if (active) flushAll();
  }, delay);
};

const flushAll = () => {
  const chats = new Set(entries.filter(unsent).map((entry) => entry.conversationId));
  for (const conversationId of chats) void desktopSendOutbox.flush(conversationId);
};

export const desktopSendOutbox = {
  subscribe(listener: () => void): () => void {
    load();
    if (awaitingAnswer().length > 0 && reconcileTimer === undefined) reconcileSoon();
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot(): readonly QueuedSend[] {
    load();
    return entries;
  },
  setDeliver(next: Deliver): void {
    deliver = next;
  },
  setActive(conversationId: string | null): void {
    load();
    active = conversationId;
    if (conversationId) flushAll();
  },
  setRecheck(next: Recheck): void {
    recheck = next;
  },
  setStatus(next: Status): void {
    status = next;
  },
  setFence(next: Fence): void {
    fence = next;
  },
  wake(): void {
    load();
    attempt = 0;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    flushAll();
    if (awaitingAnswer().length > 0) reconcileSoon();
  },
  observed(conversationId: string): void {
    if (awaitingAnswer().some((entry) => entry.conversationId === conversationId)) reconcileSoon();
  },
  claim(requestId: string): void {
    offering(requestId);
  },
  release(requestId: string): void {
    settled(requestId);
  },
  wasRemoved(requestId: string): boolean {
    return removed.has(requestId);
  },
  keep(send: Omit<QueuedSend, "order">): boolean {
    load();
    if (entries.some((queued) => queued.requestId === send.requestId)) return true;
    const entry = { ...send, order: nextOrder() };
    if (entries.filter((queued) => !queued.taken).length >= MAX_QUEUED || !write(entry)) return false;
    emit([...entries, entry]);
    return true;
  },
  taken(requestId: string, holder: SendHolder): void {
    acknowledged(requestId, holder);
  },
  fail(requestId: string, reason: string): void {
    markFailed(requestId, reason);
  },
  failedLater(requestId: string, reason: string): boolean {
    load();
    if (successor.has(requestId)) return true;
    const queued = entries.find((entry) => entry.requestId === requestId);
    if (!queued) return false;
    if (!queued.failed || !queued.lateFailure) markFailed(requestId, reason, true);
    return true;
  },
  discard(requestId: string): void {
    if (entries.some((entry) => entry.requestId === requestId)) erase(requestId);
  },
  behind(conversationId: string, requestId: string): boolean {
    load();
    const queue = waiting(conversationId);
    const index = queue.findIndex((entry) => entry.requestId === requestId);
    return index > 0 || (index === -1 && queue.length > 0);
  },
  shownNotSent(requestId: string): boolean {
    if (successor.has(requestId)) return entries.some((entry) => entry.requestId === currentId(requestId));
    return entries.some((entry) => entry.requestId === requestId && entry.failed !== undefined);
  },
  currentId(requestId: string): string {
    return currentId(requestId);
  },
  idsOf(requestId: string): string[] {
    load();
    return idsOf(requestId);
  },
  isQueued(requestId: string): boolean {
    return isWaiting(requestId);
  },
  remove(requestId: string): void {
    const id = currentId(requestId);
    for (const known of idsOf(id)) removed.add(known);
    erase(id);
  },
  retry(requestId: string): void {
    const id = currentId(requestId);
    const entry = entries.find((queued) => queued.requestId === id);
    if (!entry) return;
    if (entry.unconfirmed) {
      void fenceThenRetry(id);
      return;
    }
    const { failed: _failed, lateFailure, taken: _taken, ...rest } = entry;
    disarmDeadline(id);
    if (!lateFailure) {
      retriedByUser.add(id);
      write(rest);
      emit(entries.map((queued) => (queued.requestId === id ? rest : queued)));
    } else {
      const fresh: QueuedSend = {
        ...rest,
        requestId: crypto.randomUUID(),
        predecessors: [...(entry.predecessors ?? []), id].slice(-16),
        offered: true,
      };
      if (!write(fresh)) return;
      retriedByUser.add(fresh.requestId);
      try {
        storage()?.removeItem(PREFIX + id);
      } catch {}
      successor.set(id, fresh.requestId);
      emit(entries.map((queued) => (queued.requestId === id ? fresh : queued)));
    }
    attempt = 0;
    void this.flush(entry.conversationId);
  },
  async flush(conversationId: string): Promise<void> {
    load();
    const send = deliver;
    if (!send) return;
    if (draining.has(conversationId)) {
      rerun.add(conversationId);
      return;
    }
    draining.add(conversationId);
    let parked = false;
    try {
      for (;;) {
        rerun.delete(conversationId);
        const entry = waiting(conversationId)[0];
        if (!entry || delivering.has(entry.requestId)) break;
        if (interruptedLongAgo(entry)) {
          if (entry.offered) holdForAnswer(entry.requestId);
          else markFailed(entry.requestId, SEND_NOT_SENT);
          continue;
        }
        offering(entry.requestId);
        try {
          if (entry.offered && recheck && (await recheck(entry))) {
            attempt = 0;
            erase(entry.requestId);
            continue;
          }
          const holder = await send(entry);
          attempt = 0;
          acknowledged(entry.requestId, holder);
        } catch (error) {
          if (runtimeUnavailable(error)) {
            parked = true;
            scheduleRetry();
            return;
          }
          markFailed(entry.requestId, error instanceof Error ? error.message : String(error));
        } finally {
          settled(entry.requestId);
        }
      }
    } finally {
      draining.delete(conversationId);
      if (parked) rerun.delete(conversationId);
      else if (rerun.delete(conversationId)) queueMicrotask(() => void desktopSendOutbox.flush(conversationId));
    }
  },
  later(): void {
    scheduleRetry();
  },
};
