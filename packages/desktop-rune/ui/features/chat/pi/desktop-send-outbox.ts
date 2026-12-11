import type { PiChatSend } from "@stella/contracts/pi-chat";

export type QueuedSend = {
  conversationId: string;
  requestId: string;
  text: string;
  send?: PiChatSend;
  createdAtMs: number;
  order?: number;
  sentAfterSequence?: number;
  failed?: string;
  /** Offered to the runtime at least once without a definite answer (its reply was lost, say): before
   *  offering it again, the runtime is asked whether it already has it. */
  offered?: boolean;
  /** Set when the runtime took it and later reported it couldn't run (`send_failed`): its request id is
   *  spent on a dispatch that has ended, which answers the same id again with that same ending. An
   *  explicit Retry sends it under a fresh id instead; a send turned down outright keeps its id. */
  lateFailure?: boolean;
  /** Earlier request ids this message went out under, oldest first: before it goes again, and when the
   *  transcript is read, any of them showing up means the message already arrived. */
  predecessors?: string[];
};

type Deliver = (entry: QueuedSend) => Promise<unknown>;
/** Whether the runtime already took this send (by its request id). */
type Recheck = (entry: QueuedSend) => Promise<boolean>;

const PREFIX = "stella:desktop-send-outbox:v1:";
const MAX_ENTRY_CHARS = 1_000_000;
const MAX_QUEUED = 64;
const RETRY_MS = [1_000, 2_000, 4_000, 8_000];
// A send the runtime hasn't taken this long after it was first offered to it (unreachable, restarting
// or not answering) shows as not sent. The clock starts at the first attempt, never before: a send
// still waiting its turn hasn't failed. A send whose offer is still in flight is never called not sent:
// the runtime can still take it (it waits for a stopping turn first, say), and dismissing it wouldn't
// withdraw it. It waits for the answer, and only a send with no offer outstanding can fail on time.
const GIVE_UP_MS = 30_000;
const NOT_TAKEN = "Stella's runtime on this computer isn't responding.";

const RUNTIME_GONE =
  /Stella runtime not available|runtime client is not connected|Stella's runtime is (?:not available|restarting)|Stella runtime is restarting|The Stella runtime is not running|Runtime worker is not running|RPC peer is closed|read ECONNRESET|write EPIPE/i;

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
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let attempt = 0;
let active: string | null = null;
const removed = new Set<string>();
const deadlines = new Map<string, ReturnType<typeof setTimeout>>();
/** In flight past its deadline: settles as not sent if the runtime's answer isn't a yes. */
const overdue = new Set<string>();
/** Chats with a drain running: each chat has one, which sends its queue in order. */
const draining = new Set<string>();
/** Chats whose queue changed while their drain was busy: it looks again before it stops. */
const rerun = new Set<string>();
/**
 * Sends the runtime took lately, kept in memory for a while: one it later reports it couldn't run
 * (`send_failed`, a placement that wasn't taken) comes back as not sent, with Retry, instead of vanishing.
 */
const recentlyTaken = new Map<string, QueuedSend>();
const RECENTLY_TAKEN = 32;
/** A request id a Retry replaced, and the id that replaced it (in memory: what shows the old id, an
 *  optimistic row, lives only as long as this window does). */
const successor = new Map<string, string>();

/** The id this send goes by now, following every Retry that gave it a fresh one. */
const currentId = (requestId: string): string => {
  let id = requestId;
  for (let hops = 0; hops < 64; hops += 1) {
    const next = successor.get(id);
    if (!next) break;
    id = next;
  }
  return id;
};

/** Every id one message went out under: this one, the ones it replaced and the ones that replaced it. */
const idsOf = (requestId: string): string[] => {
  const latest = currentId(requestId);
  const entry =
    entries.find((queued) => queued.requestId === latest) ?? recentlyTaken.get(latest);
  const ids = new Set<string>([...(entry?.predecessors ?? []), requestId, latest]);
  for (let id = requestId; successor.has(id); ) {
    id = successor.get(id)!;
    ids.add(id);
  }
  return [...ids];
};

const rememberTaken = (requestId: string) => {
  const entry = entries.find((queued) => queued.requestId === requestId);
  if (!entry) return;
  recentlyTaken.delete(requestId);
  recentlyTaken.set(requestId, entry);
  if (recentlyTaken.size > RECENTLY_TAKEN) recentlyTaken.delete(recentlyTaken.keys().next().value!);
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
      else markFailed(requestId, NOT_TAKEN);
    }, GIVE_UP_MS),
  );
};

/** A send is being offered to the runtime: its deadline starts now, unless an earlier attempt started it. */
const attempting = (requestId: string) => {
  if (!deadlines.has(requestId) && isWaiting(requestId)) armDeadline(requestId);
};

const isWaiting = (requestId: string) =>
  entries.some((entry) => entry.requestId === requestId && !entry.failed);

const markFailed = (requestId: string, reason: string, late = false) => {
  disarmDeadline(requestId);
  overdue.delete(requestId);
  const entry = entries.find((queued) => queued.requestId === requestId);
  if (!entry) return;
  const { lateFailure: _late, ...rest } = entry;
  const failed: QueuedSend = {
    ...rest,
    failed: reason.slice(0, 500) || "Not sent.",
    ...(late ? { lateFailure: true } : {}),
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
  entries.filter((entry) => entry.conversationId === conversationId && !entry.failed);

const update = (requestId: string, change: (entry: QueuedSend) => QueuedSend) => {
  const entry = entries.find((queued) => queued.requestId === requestId);
  if (!entry) return;
  const next = change(entry);
  write(next);
  emit(entries.map((queued) => (queued.requestId === requestId ? next : queued)));
};

/** An offer is leaving for the runtime: from here its outcome is unknown until the runtime answers. */
const offering = (requestId: string) => {
  delivering.add(requestId);
  attempting(requestId);
  if (entries.some((entry) => entry.requestId === requestId && !entry.offered)) {
    update(requestId, (entry) => ({ ...entry, offered: true }));
  }
};

/** An offer came back. One that passed its deadline on the way and isn't taken is not sent now. */
const settled = (requestId: string) => {
  delivering.delete(requestId);
  if (!overdue.delete(requestId)) return;
  if (isWaiting(requestId)) markFailed(requestId, NOT_TAKEN);
};

/** The runtime answered yes to this offer. A send it already reported as failed while that answer was on
 *  its way (its dispatch ended before the reply came back) stays shown as not sent, with Retry. */
const acknowledged = (requestId: string) => {
  const entry = entries.find((queued) => queued.requestId === requestId);
  if (!entry || entry.lateFailure) return;
  rememberTaken(requestId);
  erase(requestId);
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

/** Every chat's waiting sends, each chat's in order: a send queued in a chat that isn't open goes too (after a restart, say). */
const flushAll = () => {
  const chats = new Set(entries.filter((entry) => !entry.failed).map((entry) => entry.conversationId));
  for (const conversationId of chats) void desktopSendOutbox.flush(conversationId);
};

export const desktopSendOutbox = {
  subscribe(listener: () => void): () => void {
    load();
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
  /** The runtime is back: whatever waits for it goes now, from a fresh backoff. */
  wake(): void {
    load();
    attempt = 0;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    flushAll();
  },
  /** The caller is offering this send to the runtime itself. */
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
    if (entries.length >= MAX_QUEUED || !write(entry)) return false;
    emit([...entries, entry]);
    return true;
  },
  taken(requestId: string): void {
    acknowledged(requestId);
  },
  /** The runtime turned this send down for good: it stays in the chat as not sent, with Retry. */
  fail(requestId: string, reason: string): void {
    markFailed(requestId, reason);
  },
  /**
   * The runtime says a send it took earlier couldn't run. It comes back as not sent if it is still
   * queued or was taken lately; false when there is nothing of it left to show.
   */
  failedLater(requestId: string, reason: string): boolean {
    load();
    // An id a Retry already replaced: the message goes on under its new id, so there is nothing to revive.
    if (successor.has(requestId)) return true;
    const queued = entries.find((entry) => entry.requestId === requestId);
    if (queued) {
      // Marked even while its offer is still on its way: the answer that follows doesn't erase it.
      if (!queued.failed || !queued.lateFailure) markFailed(requestId, reason, true);
      return true;
    }
    const taken = recentlyTaken.get(requestId);
    if (!taken || removed.has(requestId)) return false;
    recentlyTaken.delete(requestId);
    const failed: QueuedSend = {
      ...taken,
      offered: true,
      lateFailure: true,
      failed: reason.slice(0, 500) || "Not sent.",
    };
    write(failed);
    emit([...entries, failed].sort(inSendOrder));
    return true;
  },
  /** Forgets this send without marking it removed: its sender has taken it back to send another way. */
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
    // Replaced by a Retry under a fresh id: the outbox has it, so its old offer's outcome is handled.
    if (successor.has(requestId)) return entries.some((entry) => entry.requestId === currentId(requestId));
    return entries.some((entry) => entry.requestId === requestId && entry.failed !== undefined);
  },
  /** The id this send goes by now (a Retry may have given it a fresh one). */
  currentId(requestId: string): string {
    return currentId(requestId);
  },
  /** Every id this message went out under, so an answer to any of them counts as it arriving. */
  idsOf(requestId: string): string[] {
    load();
    return idsOf(requestId);
  },
  isQueued(requestId: string): boolean {
    return entries.some((entry) => entry.requestId === requestId && !entry.failed);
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
    const { failed: _failed, lateFailure, ...rest } = entry;
    // A fresh deadline once it is offered again.
    disarmDeadline(id);
    if (!lateFailure) {
      write(rest);
      emit(entries.map((queued) => (queued.requestId === id ? rest : queued)));
    } else {
      // Its id belongs to a dispatch that has ended: offered again under it, the runtime would only be
      // told that ending once more. It goes under a fresh id, kept from here on (automatic retries
      // included), and the ids before it are asked about first so a message that arrived after all
      // isn't sent twice. Its place in the chat and its content stay as they were.
      const fresh: QueuedSend = {
        ...rest,
        requestId: crypto.randomUUID(),
        predecessors: [...(entry.predecessors ?? []), id].slice(-16),
        offered: true,
      };
      if (!write(fresh)) return;
      try {
        storage()?.removeItem(PREFIX + id);
      } catch {}
      successor.set(id, fresh.requestId);
      recentlyTaken.delete(id);
      emit(entries.map((queued) => (queued.requestId === id ? fresh : queued)));
    }
    attempt = 0;
    void this.flush(entry.conversationId);
  },
  /**
   * Sends this chat's waiting messages in order. One drain per chat: a flush that finds one running
   * leaves it a note to look again, and the drain re-reads the queue after every send, so a message
   * queued while an earlier one was on its way always goes next.
   */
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
        // The oldest waiting send is the caller's own offer (submitPiChat): it drains again when that settles.
        if (!entry || delivering.has(entry.requestId)) break;
        offering(entry.requestId);
        try {
          if (entry.offered && recheck && (await recheck(entry))) {
            attempt = 0;
            erase(entry.requestId);
            continue;
          }
          await send(entry);
          attempt = 0;
          acknowledged(entry.requestId);
        } catch (error) {
          if (runtimeUnavailable(error)) {
            // The retry owns this chat's queue now; it comes back through flush.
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
