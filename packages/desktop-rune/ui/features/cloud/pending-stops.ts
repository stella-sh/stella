import type { CloudConversationOutboxAuthority } from "./conversation-outbox";

/**
 * A Stop on a cloud send that the server hasn't confirmed yet. It is kept apart from the send: the send
 * is done once its turn starts or its message shows up, but the Stop only once the server reports the
 * dispatch canceled or ended.
 */
export type PendingStop = {
  accountScope: string;
  ownerGeneration: string;
  clientMsgId: string;
  conversationId: string | null;
  dispatchId: string | null;
};

const KEY_PREFIX = "stella:pending-stop:v1:";
const MAX_FIELD_CHARS = 512;

const field = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_CHARS;

const parse = (value: unknown): PendingStop | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (!field(candidate.accountScope) || !field(candidate.ownerGeneration) || !field(candidate.clientMsgId)) {
    return null;
  }
  const conversationId = field(candidate.conversationId) ? candidate.conversationId : null;
  const dispatchId = field(candidate.dispatchId) ? candidate.dispatchId : null;
  if (!conversationId && !dispatchId) return null;
  return {
    accountScope: candidate.accountScope,
    ownerGeneration: candidate.ownerGeneration,
    clientMsgId: candidate.clientMsgId,
    conversationId,
    dispatchId,
  };
};

const storage = (): Storage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

// One key per Stop, so tabs never write over each other's and none is ever pushed out to make room.
const keyOf = (stop: Pick<PendingStop, "accountScope" | "ownerGeneration" | "clientMsgId">): string =>
  KEY_PREFIX + [stop.accountScope, stop.ownerGeneration, stop.clientMsgId].map(encodeURIComponent).join(":");

const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

export const pendingStops = {
  /** Whether the Stop is now saved: only then may the send carrying it be let go. */
  add(stop: PendingStop): boolean {
    const store = storage();
    if (!store || !parse(stop)) return false;
    try {
      store.setItem(keyOf(stop), JSON.stringify(stop));
    } catch {
      return false;
    }
    notify();
    return true;
  },
  remove(authority: CloudConversationOutboxAuthority, clientMsgId: string): void {
    try {
      storage()?.removeItem(keyOf({ ...authority, clientMsgId }));
    } catch {}
  },
  list(authority: CloudConversationOutboxAuthority): PendingStop[] {
    const store = storage();
    if (!store) return [];
    const stops: PendingStop[] = [];
    try {
      for (let index = 0; index < store.length; index += 1) {
        const key = store.key(index);
        if (!key?.startsWith(KEY_PREFIX)) continue;
        let stop: PendingStop | null = null;
        try {
          stop = parse(JSON.parse(store.getItem(key) ?? "null"));
        } catch {}
        if (
          stop &&
          keyOf(stop) === key &&
          stop.accountScope === authority.accountScope &&
          stop.ownerGeneration === authority.ownerGeneration
        ) {
          stops.push(stop);
        }
      }
    } catch {}
    return stops;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    const fromOtherTab = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(KEY_PREFIX)) listener();
    };
    if (typeof window !== "undefined") window.addEventListener("storage", fromOtherTab);
    return () => {
      listeners.delete(listener);
      if (typeof window !== "undefined") window.removeEventListener("storage", fromOtherTab);
    };
  },
};
