import { REMOTE_ACCOUNT_SCOPE, REMOTE_OWNER_GENERATION } from "@stella/contracts/remote-conversations";
import { chatHead } from "@stella/contracts/chat-head";
import { serverNow } from "@stella/contracts/server-clock";
import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import {
  parseCloudTurnContext,
  type CloudTurnContext,
} from "@stella/contracts/turn-plane/turn-start";
import { isAccountProviderId } from "@stella/contracts/backend/providers";
import { REASONING_EFFORT_LEVELS } from "@stella/contracts/reasoning-effort";
import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import type { CloudAttachment } from "./cloud-composer-store";
import type { DesktopExecutionTarget } from "../execution-placement/execution-target-store";
import {
  stopPendingIn,
  transitionSend,
  type NotSentReason,
  type SendEvent,
  type SendState,
} from "@stella/contracts/send-state";
import { isWebShell } from "./cloud-composer-store";
import { journalUserMessageId, rememberSentMessageId } from "./sent-message-ids";
import { sentPlaces } from "@/features/chat/lib/sent-places";
import { pendingStops } from "./pending-stops";

export type CloudConversationOutboxAuthority = {
  accountScope: string;
  ownerGeneration: string;
};

export type PendingCloudTurnSubmission = {
  requestedConversationId: string | null;
  prompt: string;
  imagePaths: readonly string[];
  context?: CloudTurnContext;
  attachments: readonly CloudAttachment[];
  uploadIds?: readonly string[];
  locale: string | null;
  execution: CloudExecutionSelection | null;
  executionTarget?: DesktopExecutionTarget;
};

export type PendingPrompt = {
  accountScope: string;
  ownerGeneration: string;
  clientMsgId: string;
  text: string;
  createdAtMs: number;
  order?: number;
  sentAfterSequence?: number;
  conversationId: string | null;
  turnId: string | null;
  dispatchId: string | null;
  /**
   * The id Stella knows this send by, when it isn't `clientMsgId`: a Retry of a send whose
   * dispatch already ended (failed, or refused) goes out under a fresh one, since its old id
   * would only be answered with that same ending again. The message keeps `clientMsgId` here,
   * so its bubble, files and place in the chat stay as they were.
   */
  sendKey?: string;
  send: SendState;
  durable: boolean;
  submission: PendingCloudTurnSubmission;
};

/** The id this send goes to Stella under (its idempotency key and the message id in its payload). */
export const sendKeyOf = (entry: Pick<PendingPrompt, "clientMsgId" | "sendKey">): string =>
  entry.sendKey ?? entry.clientMsgId;

export type CloudConversationOutboxStorage = Pick<
  Storage,
  "length" | "key" | "getItem" | "setItem" | "removeItem"
>;

const STORAGE_PREFIX = "stella:cloud-conversation-outbox:v1:";
const MAX_CONVERSATION_ENTRIES = 32;
const FAILED_ENTRY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRY_BYTES = 256_000;
const MAX_SCOPE_CHARS = 512;
const MAX_GENERATION_CHARS = 512;
const MAX_CONVERSATION_ID_CHARS = 512;
const MAX_CLIENT_MSG_ID_CHARS = 64;
const MAX_PROMPT_CHARS = 8_000;
const MAX_ERROR_CHARS = 2_000;
const CLIENT_MSG_ID_PATTERN = /^[A-Za-z0-9._:-]{8,64}$/;

type PersistedPendingPrompt = Omit<PendingPrompt, "durable">;

type PersistedEnvelope = {
  version: 2;
  entry: PersistedPendingPrompt;
};

const NOT_SENT_REASONS = new Set<string>([
  "storage",
  "network",
  "rejected",
  "attachment",
  "turn_failed",
]);

const parsePersistedSend = (value: unknown): SendState | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  switch (candidate.kind) {
    case "queued":
    case "admitting":
      return typeof candidate.cancelRequested === "boolean"
        ? {
            kind: candidate.kind,
            cancelRequested: candidate.cancelRequested,
            ...(candidate.offered === true ? { offered: true as const } : {}),
          }
        : null;
    case "dispatched":
      return typeof candidate.cancelRequested === "boolean"
        ? { kind: candidate.kind, cancelRequested: candidate.cancelRequested }
        : null;
    case "not_sent":
      return typeof candidate.reason === "string" &&
        NOT_SENT_REASONS.has(candidate.reason) &&
        isBoundedString(candidate.message, MAX_ERROR_CHARS)
        ? {
            kind: "not_sent",
            reason: candidate.reason as NotSentReason,
            message: candidate.message,
            ...(candidate.offered === true ? { offered: true as const } : {}),
          }
        : null;
    default:
      return null;
  }
};

const sendFromV1 = (candidate: Record<string, unknown>): SendState | null => {
  if (
    typeof candidate.cancelRequested !== "boolean" ||
    typeof candidate.retryOnNextActivation !== "boolean" ||
    !isNullableBoundedString(candidate.error, MAX_ERROR_CHARS)
  ) {
    return null;
  }
  if (candidate.error) {
    return {
      kind: "not_sent",
      reason: candidate.retryOnNextActivation ? "network" : "rejected",
      message: candidate.error,
    };
  }
  return candidate.dispatchId
    ? { kind: "dispatched", cancelRequested: candidate.cancelRequested }
    : { kind: "queued", cancelRequested: candidate.cancelRequested };
};

const isBoundedString = (
  value: unknown,
  maximum: number,
  allowEmpty = false,
): value is string =>
  typeof value === "string" &&
  (allowEmpty || value.length > 0) &&
  value.length <= maximum;

const isNullableBoundedString = (
  value: unknown,
  maximum: number,
): value is string | null => value === null || isBoundedString(value, maximum);

const EXECUTION_ENGINES = new Set(["stella", "anthropic", "chatgpt"]);
const REASONING_EFFORTS = new Set<string>([
  "none",
  ...REASONING_EFFORT_LEVELS,
  "default",
  "minimal",
]);

const isExecution = (value: unknown): value is CloudExecutionSelection => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isBoundedString(candidate.engine, 32) &&
    (EXECUTION_ENGINES.has(candidate.engine)
      ? candidate.provider === candidate.engine
      : candidate.engine === "provider" &&
        isAccountProviderId(candidate.provider)) &&
    isBoundedString(candidate.model, 192) &&
    (candidate.fastMode === undefined || typeof candidate.fastMode === "boolean") &&
    isBoundedString(candidate.reasoningEffort, 32) &&
    REASONING_EFFORTS.has(candidate.reasoningEffort)
  );
};

const isAttachment = (value: unknown): value is CloudAttachment => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isBoundedString(candidate.path, 512) &&
    isBoundedString(candidate.name, 512) &&
    typeof candidate.sizeBytes === "number" &&
    Number.isSafeInteger(candidate.sizeBytes) &&
    candidate.sizeBytes >= 0 &&
    (candidate.contentType === undefined ||
      isBoundedString(candidate.contentType, 128))
  );
};

const isExecutionTarget = (value: unknown): value is DesktopExecutionTarget => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.mode === "automatic" ||
    candidate.mode === "cloud" ||
    (candidate.mode === "device" && isBoundedString(candidate.deviceId, 256))
  );
};

const isSubmission = (value: unknown): value is PendingCloudTurnSubmission => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isNullableBoundedString(
      candidate.requestedConversationId,
      MAX_CONVERSATION_ID_CHARS,
    ) &&
    isBoundedString(candidate.prompt, MAX_PROMPT_CHARS, true) &&
    Array.isArray(candidate.imagePaths) &&
    candidate.imagePaths.length <= 4 &&
    candidate.imagePaths.every((path) => isBoundedString(path, 512)) &&
    Array.isArray(candidate.attachments) &&
    candidate.attachments.length <= 32 &&
    candidate.attachments.every(isAttachment) &&
    (candidate.context === undefined ||
      parseCloudTurnContext(candidate.context) !== null) &&
    (candidate.uploadIds === undefined ||
      (Array.isArray(candidate.uploadIds) &&
        candidate.uploadIds.length <= 32 &&
        candidate.uploadIds.every((id) => isBoundedString(id, 128)))) &&
    isNullableBoundedString(candidate.locale, 64) &&
    (candidate.execution === null || isExecution(candidate.execution)) &&
    (candidate.executionTarget === undefined ||
      isExecutionTarget(candidate.executionTarget))
  );
};

const parseEnvelope = (raw: string): PendingPrompt | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const envelope = parsed as Record<string, unknown>;
  if ((envelope.version !== 1 && envelope.version !== 2) || !envelope.entry) {
    return null;
  }
  const candidate = envelope.entry as Record<string, unknown>;
  const send =
    envelope.version === 1
      ? candidate.deliveryAcknowledged === false
        ? sendFromV1(candidate)
        : null
      : parsePersistedSend(candidate.send);
  if (
    !send ||
    !isBoundedString(candidate.accountScope, MAX_SCOPE_CHARS) ||
    !isBoundedString(candidate.ownerGeneration, MAX_GENERATION_CHARS) ||
    !isBoundedString(candidate.clientMsgId, MAX_CLIENT_MSG_ID_CHARS) ||
    !CLIENT_MSG_ID_PATTERN.test(candidate.clientMsgId) ||
    !isBoundedString(candidate.text, MAX_PROMPT_CHARS, true) ||
    typeof candidate.createdAtMs !== "number" ||
    !Number.isSafeInteger(candidate.createdAtMs) ||
    candidate.createdAtMs < 0 ||
    !isNullableBoundedString(
      candidate.conversationId,
      MAX_CONVERSATION_ID_CHARS,
    ) ||
    !isNullableBoundedString(candidate.turnId, 512) ||
    !isNullableBoundedString(candidate.dispatchId, 512) ||
    !isSubmission(candidate.submission)
  ) {
    return null;
  }
  const sendKey =
    typeof candidate.sendKey === "string" && CLIENT_MSG_ID_PATTERN.test(candidate.sendKey)
      ? candidate.sendKey
      : undefined;
  return {
    accountScope: candidate.accountScope,
    ownerGeneration: candidate.ownerGeneration,
    clientMsgId: candidate.clientMsgId,
    text: candidate.text,
    createdAtMs: candidate.createdAtMs,
    ...optionalSequences(candidate),
    conversationId: candidate.conversationId,
    turnId: candidate.turnId,
    dispatchId: candidate.dispatchId,
    ...(sendKey ? { sendKey } : {}),
    send,
    durable: true,
    submission: candidate.submission,
  };
};

const optionalSequences = (entry: {
  order?: unknown;
  sentAfterSequence?: unknown;
}): Pick<PendingPrompt, "order" | "sentAfterSequence"> => ({
  ...(Number.isSafeInteger(entry.order) ? { order: entry.order as number } : {}),
  ...(Number.isSafeInteger(entry.sentAfterSequence)
    ? { sentAfterSequence: entry.sentAfterSequence as number }
    : {}),
});

const inSendOrder = (a: PendingPrompt, b: PendingPrompt): number =>
  (a.order ?? 0) - (b.order ?? 0) || a.createdAtMs - b.createdAtMs;

const persistedEntry = (entry: PendingPrompt): PersistedPendingPrompt => ({
  accountScope: entry.accountScope,
  ownerGeneration: entry.ownerGeneration,
  clientMsgId: entry.clientMsgId,
  text: entry.text,
  createdAtMs: entry.createdAtMs,
  ...optionalSequences(entry),
  conversationId: entry.conversationId,
  turnId: entry.turnId,
  dispatchId: entry.dispatchId,
  ...(entry.sendKey ? { sendKey: entry.sendKey } : {}),
  send: entry.send,
  submission: entry.submission,
});

const encodedKeyPart = (value: string): string => encodeURIComponent(value);

export const cloudConversationOutboxStorageKey = (
  entry: Pick<
    PendingPrompt,
    "accountScope" | "ownerGeneration" | "clientMsgId" | "submission"
  >,
): string =>
  `${STORAGE_PREFIX}${encodedKeyPart(entry.accountScope)}/${encodedKeyPart(
    entry.ownerGeneration,
  )}/${
    entry.submission.requestedConversationId === null
      ? "new"
      : `id-${encodedKeyPart(entry.submission.requestedConversationId)}`
  }/${entry.clientMsgId}`;

const authorityMatches = (
  entry: PendingPrompt,
  authority: CloudConversationOutboxAuthority,
): boolean =>
  entry.accountScope === authority.accountScope &&
  entry.ownerGeneration === authority.ownerGeneration;

const frozenIntentJson = (entry: PendingPrompt): string =>
  JSON.stringify({
    accountScope: entry.accountScope,
    ownerGeneration: entry.ownerGeneration,
    clientMsgId: entry.clientMsgId,
    text: entry.text,
    submission: entry.submission,
  });

const LIST_PREFIXED_KEYS = Symbol("listPrefixedKeys");

type FastOutboxStorage = CloudConversationOutboxStorage & {
  [LIST_PREFIXED_KEYS]?: (prefix: string) => string[];
};

const storageKeys = (
  storage: FastOutboxStorage,
  prefix = STORAGE_PREFIX,
): string[] => {
  if (storage[LIST_PREFIXED_KEYS]) {
    return storage[LIST_PREFIXED_KEYS](prefix);
  }
  const keys: string[] = [];
  const total = storage.length;
  for (let index = 0; index < total; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
};

const authorityKeyPrefix = (authority: CloudConversationOutboxAuthority): string =>
  `${STORAGE_PREFIX}${encodedKeyPart(authority.accountScope)}/${encodedKeyPart(
    authority.ownerGeneration,
  )}/`;

const isValidEntryFields = (candidate: PendingPrompt): boolean =>
  parsePersistedSend(candidate.send) !== null &&
  isBoundedString(candidate.accountScope, MAX_SCOPE_CHARS) &&
  isBoundedString(candidate.ownerGeneration, MAX_GENERATION_CHARS) &&
  isBoundedString(candidate.clientMsgId, MAX_CLIENT_MSG_ID_CHARS) &&
  CLIENT_MSG_ID_PATTERN.test(candidate.clientMsgId) &&
  isBoundedString(candidate.text, MAX_PROMPT_CHARS, true) &&
  typeof candidate.createdAtMs === "number" &&
  Number.isSafeInteger(candidate.createdAtMs) &&
  candidate.createdAtMs >= 0 &&
  isNullableBoundedString(candidate.conversationId, MAX_CONVERSATION_ID_CHARS) &&
  isNullableBoundedString(candidate.turnId, 512) &&
  isNullableBoundedString(candidate.dispatchId, 512) &&
  isSubmission(candidate.submission);

const serialize = (entry: PendingPrompt): string => {
  if (!isValidEntryFields(entry)) {
    throw new Error("That message cannot be saved for reliable delivery.");
  }
  const raw = JSON.stringify({
    version: 2,
    entry: persistedEntry(entry),
  } satisfies PersistedEnvelope);
  if (raw.length > MAX_ENTRY_BYTES) {
    throw new Error("That message is too large to save for reliable delivery.");
  }
  return raw;
};

const browserStorage = (): CloudConversationOutboxStorage | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

export const createCloudConversationOutbox = (
  getStorage: () => CloudConversationOutboxStorage | null,
  now: () => number = Date.now,
) => {
  // Immutable persisted row metadata keyed by storage key + exact serialized raw bytes.
  // Never aliases caller objects: `raw === storage.getItem(key)` guarantees exact byte coherence,
  // and `intentJson` is always derived from the persisted snapshot (never caller references).
  type CachedRowMeta = {
    raw: string;
    intentJson: string;
    accountScope: string;
    ownerGeneration: string;
    clientMsgId: string;
    requestedConversationId: string | null;
    sendKind: SendState["kind"];
    createdAtMs: number;
    order: number | undefined;
  };
  const metaByStorage = new WeakMap<
    CloudConversationOutboxStorage,
    Map<string, CachedRowMeta>
  >();

  const metaFor = (
    storage: CloudConversationOutboxStorage,
  ): Map<string, CachedRowMeta> => {
    let map = metaByStorage.get(storage);
    if (!map) {
      map = new Map();
      metaByStorage.set(storage, map);
    }
    return map;
  };

  const buildMeta = (
    raw: string,
    entry: PendingPrompt,
    intentJson: string,
  ): CachedRowMeta => ({
    raw,
    intentJson,
    accountScope: entry.accountScope,
    ownerGeneration: entry.ownerGeneration,
    clientMsgId: entry.clientMsgId,
    requestedConversationId: entry.submission.requestedConversationId,
    sendKind: entry.send.kind,
    createdAtMs: entry.createdAtMs,
    order: entry.order,
  });

  const requireStorage = (): FastOutboxStorage => {
    const storage = getStorage();
    if (!storage) {
      throw new Error(
        "Reliable message storage is unavailable. This message was not sent.",
      );
    }
    return storage as FastOutboxStorage;
  };

  const readMetaForKey = (
    storage: FastOutboxStorage,
    key: string,
  ): CachedRowMeta | null => {
    const raw = storage.getItem(key);
    const cache = metaFor(storage);
    if (raw === null) {
      cache.delete(key);
      return null;
    }
    const cached = cache.get(key);
    if (cached && cached.raw === raw) return cached;
    const entry = parseEnvelope(raw);
    if (!entry || cloudConversationOutboxStorageKey(entry) !== key) {
      cache.delete(key);
      return null;
    }
    const meta = buildMeta(raw, entry, frozenIntentJson(entry));
    cache.set(key, meta);
    return meta;
  };

  const readAll = (prefix = STORAGE_PREFIX): PendingPrompt[] => {
    const storage = requireStorage();
    const cache = metaFor(storage);
    const entries: PendingPrompt[] = [];
    for (const key of storageKeys(storage, prefix)) {
      const raw = storage.getItem(key);
      if (raw === null) {
        cache.delete(key);
        continue;
      }
      const entry = parseEnvelope(raw);
      if (!entry || cloudConversationOutboxStorageKey(entry) !== key) {
        cache.delete(key);
        storage.removeItem(key);
        continue;
      }
      cache.set(key, buildMeta(raw, entry, frozenIntentJson(entry)));
      entries.push(entry);
    }
    return entries;
  };

  const writeKey = (
    storage: FastOutboxStorage,
    key: string,
    durable: PendingPrompt,
    raw: string,
    intentJson: string,
  ): void => {
    storage.setItem(key, raw);
    metaFor(storage).set(key, buildMeta(raw, durable, intentJson));
  };

  const removeKey = (storage: FastOutboxStorage, key: string): void => {
    storage.removeItem(key);
    metaFor(storage).delete(key);
  };

  return {
    activate(authority: CloudConversationOutboxAuthority): PendingPrompt[] {
      const storage = requireStorage();
      const current: PendingPrompt[] = [];
      const byClientMsgId = new Map<string, PendingPrompt>();
      const expiredBefore = now() - FAILED_ENTRY_TTL_MS;
      for (const entry of readAll(STORAGE_PREFIX)) {
        if (entry.send.kind === "not_sent" && entry.createdAtMs < expiredBefore) {
          removeKey(storage, cloudConversationOutboxStorageKey(entry));
        } else if (authorityMatches(entry, authority)) {
          if (byClientMsgId.has(entry.clientMsgId)) {
            throw new Error(
              "Reliable message storage contains conflicting prior deliveries.",
            );
          }
          byClientMsgId.set(entry.clientMsgId, entry);
          current.push(entry);
        } else {
          removeKey(storage, cloudConversationOutboxStorageKey(entry));
        }
      }
      return current.sort(inSendOrder);
    },

    clear(): void {
      const storage = requireStorage();
      for (const key of storageKeys(storage, STORAGE_PREFIX)) {
        removeKey(storage, key);
      }
    },

    purgeOtherAccounts(accountScope: string): void {
      const storage = requireStorage();
      for (const entry of readAll(STORAGE_PREFIX)) {
        if (entry.accountScope !== accountScope) {
          removeKey(storage, cloudConversationOutboxStorageKey(entry));
        }
      }
    },

    enqueue(entry: PendingPrompt): { entry: PendingPrompt; pruned: PendingPrompt[] } {
      const storage = requireStorage();
      const cache = metaFor(storage);
      const scopePrefix = authorityKeyPrefix(entry);
      const entryIntentJson = frozenIntentJson(entry);
      const conversationRows: Array<{ key: string; meta: CachedRowMeta }> = [];
      let collisionRow: { key: string; meta: CachedRowMeta } | null = null;

      // Authoritative single-pass prefix scan over storage (immune to same-tab remove+insert).
      for (const key of storageKeys(storage, scopePrefix)) {
        const raw = storage.getItem(key);
        if (raw === null) {
          cache.delete(key);
          continue;
        }
        let meta = cache.get(key);
        if (!meta || meta.raw !== raw) {
          const parsed = parseEnvelope(raw);
          if (!parsed || cloudConversationOutboxStorageKey(parsed) !== key) {
            cache.delete(key);
            storage.removeItem(key);
            continue;
          }
          meta = buildMeta(raw, parsed, frozenIntentJson(parsed));
          cache.set(key, meta);
        }
        if (
          meta.accountScope === entry.accountScope &&
          meta.ownerGeneration === entry.ownerGeneration
        ) {
          if (meta.clientMsgId === entry.clientMsgId && !collisionRow) {
            collisionRow = { key, meta };
          }
          if (
            meta.requestedConversationId ===
            entry.submission.requestedConversationId
          ) {
            conversationRows.push({ key, meta });
          }
        }
      }

      if (collisionRow) {
        if (collisionRow.meta.intentJson !== entryIntentJson) {
          throw new Error(
            "That reliable message id is already bound to a different request.",
          );
        }
        const parsedCollision = parseEnvelope(collisionRow.meta.raw);
        if (!parsedCollision) {
          throw new Error(
            "That reliable message id is already bound to a different request.",
          );
        }
        return { entry: parsedCollision, pruned: [] };
      }

      conversationRows.sort(
        (a, b) =>
          (a.meta.order ?? 0) - (b.meta.order ?? 0) ||
          a.meta.createdAtMs - b.meta.createdAtMs,
      );
      const failedRows = conversationRows.filter(
        (candidate) => candidate.meta.sendKind === "not_sent",
      );
      const overflow = conversationRows.length + 1 - MAX_CONVERSATION_ENTRIES;
      if (overflow > failedRows.length) {
        throw new Error(
          "Too many messages are waiting for reliable delivery. Retry after they finish.",
        );
      }
      const prunedRows = overflow > 0 ? failedRows.slice(0, overflow) : [];
      const pruned: PendingPrompt[] = [];
      for (const stale of prunedRows) {
        const parsed = parseEnvelope(stale.meta.raw);
        if (parsed) pruned.push(parsed);
      }
      const durable = { ...entry, durable: true };
      const raw = serialize(durable);
      const persisted = parseEnvelope(raw);
      if (!persisted) {
        throw new Error("That message cannot be saved for reliable delivery.");
      }
      for (const stale of prunedRows) {
        removeKey(storage, stale.key);
      }
      writeKey(
        storage,
        cloudConversationOutboxStorageKey(persisted),
        persisted,
        raw,
        frozenIntentJson(persisted),
      );
      return { entry: persisted, pruned };
    },

    update(entry: PendingPrompt): PendingPrompt | null {
      const storage = requireStorage();
      const key = cloudConversationOutboxStorageKey(entry);
      const existing = readMetaForKey(storage, key);
      if (!existing) return null;
      const entryIntentJson = frozenIntentJson(entry);
      if (
        existing.accountScope !== entry.accountScope ||
        existing.ownerGeneration !== entry.ownerGeneration ||
        existing.clientMsgId !== entry.clientMsgId ||
        existing.intentJson !== entryIntentJson
      ) {
        return null;
      }
      const durable = { ...entry, durable: true };
      const raw = serialize(durable);
      writeKey(storage, key, durable, raw, entryIntentJson);
      return durable;
    },

    /** Whether storage still holds this very entry (the same message, as it was sent). */
    holds(entry: PendingPrompt): boolean {
      const existing = readMetaForKey(requireStorage(), cloudConversationOutboxStorageKey(entry));
      return Boolean(
        existing &&
          existing.accountScope === entry.accountScope &&
          existing.ownerGeneration === entry.ownerGeneration &&
          existing.clientMsgId === entry.clientMsgId &&
          existing.intentJson === frozenIntentJson(entry),
      );
    },

    remove(entry: PendingPrompt): boolean {
      const storage = requireStorage();
      const key = cloudConversationOutboxStorageKey(entry);
      const existing = readMetaForKey(storage, key);
      if (
        !existing ||
        existing.accountScope !== entry.accountScope ||
        existing.ownerGeneration !== entry.ownerGeneration ||
        existing.clientMsgId !== entry.clientMsgId ||
        existing.intentJson !== frozenIntentJson(entry)
      ) {
        return false;
      }
      removeKey(storage, key);
      return true;
    },

    list(): PendingPrompt[] {
      return readAll(STORAGE_PREFIX).sort(inSendOrder);
    },
  };
};

export const cloudConversationOutbox =
  createCloudConversationOutbox(browserStorage);

const createPendingPrompts = (
  outbox: ReturnType<typeof createCloudConversationOutbox>,
  durableHere: () => boolean,
  /**
   * Called before a send with a Stop the server hasn't confirmed is retired, to keep that Stop; when it
   * can't (false), the send stays, Stop and all, for its own withdraw to carry out.
   */
  keepUnconfirmedStop?: (entry: PendingPrompt) => boolean,
) => {
  const pendingListeners = new Set<() => void>();
  let pending: readonly PendingPrompt[] = [];
  const EMPTY_PENDING: readonly PendingPrompt[] = [];
  const inFlightPending = new Set<string>();
  let activePendingAuthorityKey: string | null = null;
  let activePendingAuthorityReady = false;

  const authorityKey = (authority: CloudConversationOutboxAuthority): string =>
    `${authority.accountScope}\u0000${authority.ownerGeneration}`;

  /**
   * The journal can echo a sent message before its send learns the id the echo carries (the
   * dispatch id from the submit response, or the cloud turn id once the dispatch settles). Such an
   * echo matches no pending prompt when it lands, so it's kept here, and the prompt is resolved by it
   * as soon as the send learns that id, instead of showing twice until a later record of the turn.
   */
  const earlyEchoes: { authority: string; record: JournalRecord }[] = [];
  const EARLY_ECHO_LIMIT = 16;

  const pendingKey = (
    authority: CloudConversationOutboxAuthority,
    clientMsgId: string,
  ): string => `${authorityKey(authority)}\u0000${clientMsgId}`;

  const ownsPending = (
    entry: PendingPrompt,
    authority: CloudConversationOutboxAuthority,
  ): boolean =>
    entry.accountScope === authority.accountScope &&
    entry.ownerGeneration === authority.ownerGeneration;

  const reliableStorageError = (error: unknown): string =>
    error instanceof Error && error.message
      ? error.message
      : "Reliable message storage is unavailable. This message was not sent.";

  const frozenSubmission = (
    submission: PendingCloudTurnSubmission,
  ): PendingCloudTurnSubmission =>
    Object.freeze({
      requestedConversationId: submission.requestedConversationId,
      prompt: submission.prompt,
      imagePaths: Object.freeze([...submission.imagePaths]),
      attachments: Object.freeze(
        submission.attachments.map((attachment) =>
          Object.freeze({ ...attachment }),
        ),
      ),
      ...(submission.uploadIds?.length
        ? { uploadIds: Object.freeze([...submission.uploadIds]) }
        : {}),
      locale: submission.locale,
      execution: submission.execution
        ? Object.freeze({ ...submission.execution })
        : null,
      ...(submission.context ? { context: submission.context } : {}),
      ...(submission.executionTarget
        ? { executionTarget: Object.freeze({ ...submission.executionTarget }) }
        : {}),
    });

  const withoutEntries = (
    entries: readonly PendingPrompt[],
    removed: readonly PendingPrompt[],
  ): readonly PendingPrompt[] =>
    removed.length === 0
      ? entries
      : entries.filter(
          (entry) =>
            !removed.some(
              (gone) =>
                authorityMatches(entry, gone) && entry.clientMsgId === gone.clientMsgId,
            ),
        );

  const emitPending = (next: readonly PendingPrompt[]): void => {
    pending = next;
    for (const listener of pendingListeners) listener();
  };

  const prompts = {
    subscribe(listener: () => void): () => void {
      pendingListeners.add(listener);
      return () => pendingListeners.delete(listener);
    },
    getSnapshot(): readonly PendingPrompt[] {
      return pending;
    },
    getServerSnapshot(): readonly PendingPrompt[] {
      return EMPTY_PENDING;
    },
    add(
      authority: CloudConversationOutboxAuthority,
      clientMsgId: string,
      text: string,
      conversationId: string | null,
      submission: PendingCloudTurnSubmission,
      /** When Send was pressed, if that was before now. */
      sentAt?: number,
    ): PendingPrompt {
      const sentAfterSequence = chatHead(conversationId);
      const base: PendingPrompt = {
        ...authority,
        clientMsgId,
        text,
        createdAtMs: sentAt ?? serverNow(),
        order: pending.reduce((latest, queued) => Math.max(latest, queued.order ?? 0), 0) + 1,
        ...(sentAfterSequence !== undefined ? { sentAfterSequence } : {}),
        conversationId,
        turnId: null,
        dispatchId: null,
        send: { kind: "persisting" },
        durable: false,
        submission: frozenSubmission(submission),
      };
      // Its place is where Send was pressed: the record may come in after a reply that finished while
      // it went (its files uploading, or waiting behind an earlier message), and that reply showed
      // below it. The place follows it to the id it is recorded under (`recordedAs`).
      // One already kept (a dictation's, from when its recording started) stays.
      if (conversationId && sentAfterSequence !== undefined && !sentPlaces.of(conversationId)?.has(clientMsgId)) {
        sentPlaces.keep(conversationId, clientMsgId, { sequence: sentAfterSequence });
      }
      const { entry, current } = persistNew(
        base,
        activePendingAuthorityReady &&
          activePendingAuthorityKey === authorityKey(authority)
          ? null
          : "Stella is still verifying reliable delivery for this account. This message was not sent.",
      );
      emitPending([...current, entry]);
      return entry;
    },
    find(
      authority: CloudConversationOutboxAuthority,
      clientMsgId: string,
    ): PendingPrompt | null {
      return (
        pending.find(
          (entry) =>
            ownsPending(entry, authority) && entry.clientMsgId === clientMsgId,
        ) ?? null
      );
    },
    transition(
      authority: CloudConversationOutboxAuthority,
      clientMsgId: string,
      event: SendEvent,
      bindings: Partial<Pick<PendingPrompt, "conversationId" | "turnId" | "dispatchId">> = {},
    ): PendingPrompt | null {
      const found = this.find(authority, clientMsgId);
      if (!found) return null;
      const send = transitionSend(found.send, event);
      if (!send) return null;
      // Its record comes back under the dispatch id, maybe before the send is matched to it.
      if (bindings.dispatchId) {
        sentPlaces.recordedAs(bindings.conversationId ?? found.conversationId, clientMsgId, bindings.dispatchId);
      }
      const settled = send.kind === "settled";
      let next: PendingPrompt = { ...found, ...bindings, send };
      if (settled && stopPendingIn(found.send) && keepUnconfirmedStop && !keepUnconfirmedStop(next)) {
        return null;
      }
      if (found.durable) {
        try {
          if (settled) {
            if (!outbox.remove(found)) return null;
            next = { ...next, durable: false };
          } else {
            const persisted = outbox.update(next);
            if (!persisted) return null;
            next = persisted;
          }
        } catch (error) {
          if (settled) return null;
          // A Stop the server hasn't confirmed outlives a full disk: the step happens here only, the saved
          // copy keeps its last stopped state, and withdrawing goes on needing no larger write.
          if (!stopPendingIn(send)) {
            next = {
              ...next,
              send: { kind: "not_sent", reason: "storage", message: reliableStorageError(error) },
            };
          }
        }
      }
      replacePending(authority, clientMsgId, next);
      if (bindings.dispatchId || bindings.turnId) this.claimEarlyEcho(authority, next);
      return next;
    },
    /** Resolves `entry` by an echo of it that arrived before it knew its dispatch or turn id. */
    claimEarlyEcho(authority: CloudConversationOutboxAuthority, entry: PendingPrompt): void {
      const key = authorityKey(authority);
      const at = earlyEchoes.findIndex(
        ({ authority: owner, record }) =>
          owner === key &&
          record.kind === "message" &&
          ((entry.dispatchId != null && record.clientMsgId === entry.dispatchId) ||
            (entry.turnId != null && record.turnId === entry.turnId)),
      );
      if (at < 0) return;
      const [echo] = earlyEchoes.splice(at, 1);
      this.resolve(authority, echo!.record);
    },
    bind(
      authority: CloudConversationOutboxAuthority,
      clientMsgId: string,
      conversationId: string,
      turnId: string,
    ): void {
      const found = this.find(authority, clientMsgId);
      if (!found) return;
      let next: PendingPrompt = { ...found, conversationId, turnId };
      if (found.durable) {
        try {
          next = outbox.update(next) ?? found;
        } catch {
          next = { ...found, conversationId, turnId };
        }
      }
      replacePending(authority, clientMsgId, next);
      this.claimEarlyEcho(authority, next);
    },
    drop(authority: CloudConversationOutboxAuthority, clientMsgId: string): void {
      const found = this.find(authority, clientMsgId);
      if (!found) return;
      if (found.durable) {
        try {
          outbox.remove(found);
        } catch (error) {
          this.transition(authority, clientMsgId, {
            type: "failed",
            reason: "storage",
            message: reliableStorageError(error),
          });
          return;
        }
      }
      const next = pending.filter(
        (entry) =>
          !ownsPending(entry, authority) || entry.clientMsgId !== clientMsgId,
      );
      if (next.length !== pending.length) emitPending(next);
      inFlightPending.delete(pendingKey(authority, clientMsgId));
    },
    prepareRetry(
      authority: CloudConversationOutboxAuthority,
      clientMsgId: string,
    ): PendingPrompt | null {
      const found = this.find(authority, clientMsgId);
      const send = found && transitionSend(found.send, { type: "retry" });
      if (!found || !send) return null;
      // A send whose dispatch ended (it failed, or Stella turned it away) has spent its id: offered
      // again under it, Stella only answers with that same ending. It goes under a fresh one, never
      // offered before; the message itself (its bubble, files and place) is unchanged.
      const spent = found.send.kind === "not_sent" && found.send.reason === "turn_failed";
      const candidate: PendingPrompt = spent
        ? { ...found, sendKey: crypto.randomUUID(), dispatchId: null, turnId: null, send: { kind: "persisting" } }
        : { ...found, send };
      if (!found.durable) {
        const { entry, current } = persistNew(candidate, null);
        emitPending(current);
        replacePending(authority, clientMsgId, entry);
        return entry.send.kind === "queued" ? entry : null;
      }
      const queued = transitionSend(candidate.send, { type: "persisted" })!;
      try {
        const durable = outbox.update({ ...candidate, send: queued });
        if (!durable) return null;
        replacePending(authority, clientMsgId, durable);
        return durable;
      } catch (error) {
        replacePending(authority, clientMsgId, {
          ...found,
          send: { kind: "not_sent", reason: "storage", message: reliableStorageError(error) },
        });
        return null;
      }
    },
    resolve(
      authority: CloudConversationOutboxAuthority,
      record: JournalRecord,
    ): void {
      if (!pending.length) return;
      const clientMsgId =
        record.kind === "message" ? record.clientMsgId : undefined;
      const acknowledged = pending.filter(
        (entry) =>
          ownsPending(entry, authority) &&
          // By the key it went under now: a record of an earlier attempt (before a Retry under a fresh
          // key) isn't this send's.
          ((clientMsgId !== undefined && sendKeyOf(entry) === clientMsgId) ||
            (clientMsgId !== undefined && entry.dispatchId === clientMsgId) ||
            (entry.turnId !== null && entry.turnId === record.turnId)),
      );
      if (!acknowledged.length) {
        if (record.kind === "message" && record.role === "user") {
          earlyEchoes.push({ authority: authorityKey(authority), record });
          if (earlyEchoes.length > EARLY_ECHO_LIMIT) earlyEchoes.shift();
        }
        return;
      }
      const removed = new Set<string>();
      for (const entry of acknowledged) {
        if (stopPendingIn(entry.send) && keepUnconfirmedStop && !keepUnconfirmedStop(entry)) continue;
        if (record.kind === "message" && record.role === "user") {
          rememberSentMessageId(record, entry.clientMsgId);
          sentPlaces.recordedAs(entry.conversationId, entry.clientMsgId, journalUserMessageId(record));
        }
        try {
          if (!entry.durable || outbox.remove(entry)) {
            removed.add(entry.clientMsgId);
            inFlightPending.delete(pendingKey(authority, entry.clientMsgId));
          }
        } catch {}
      }
      const next = pending.filter(
        (entry) =>
          !ownsPending(entry, authority) || !removed.has(entry.clientMsgId),
      );
      if (next.length !== pending.length) emitPending(next);
    },
    retainAccountScope(accountScope: string): void {
      earlyEchoes.length = 0;
      activePendingAuthorityKey = null;
      activePendingAuthorityReady = false;
      inFlightPending.clear();
      try {
        outbox.purgeOtherAccounts(accountScope);
      } catch {}
      const next = pending.filter((entry) => entry.accountScope === accountScope);
      if (next.length !== pending.length) emitPending(next);
    },
    activateAuthority(authority: CloudConversationOutboxAuthority): boolean {
      const nextAuthorityKey = authorityKey(authority);
      if (
        activePendingAuthorityReady &&
        activePendingAuthorityKey === nextAuthorityKey
      ) {
        return true;
      }
      activePendingAuthorityKey = nextAuthorityKey;
      activePendingAuthorityReady = false;
      inFlightPending.clear();
      if (!durableHere()) {
        try {
          outbox.clear();
        } catch {}
        activePendingAuthorityReady = true;
        emitPending(EMPTY_PENDING);
        return true;
      }
      try {
        // This factory's own outbox: the computer chats' outbox is a separate one, and activating
        // the cloud account's under their authority would delete the account's pending sends.
        const hydrated = outbox
          .activate(authority)
          .map((entry) => {
            const resumed = resumedOnActivation(entry.send);
            if (!resumed) return entry;
            return outbox.update({ ...entry, send: resumed }) ?? entry;
          });
        activePendingAuthorityReady = true;
        const stored = new Set(hydrated.map((entry) => entry.clientMsgId));
        const inMemoryOnly = pending.filter(
          (entry) =>
            !entry.durable &&
            ownsPending(entry, authority) &&
            !stored.has(entry.clientMsgId),
        );
        emitPending(
          [...hydrated, ...inMemoryOnly].sort(inSendOrder),
        );
        return true;
      } catch {
        emitPending(EMPTY_PENDING);
        return false;
      }
    },
    isAuthorityReady(authority: CloudConversationOutboxAuthority): boolean {
      return (
        activePendingAuthorityReady &&
        activePendingAuthorityKey === authorityKey(authority)
      );
    },
    claimDispatch(
      authority: CloudConversationOutboxAuthority,
      clientMsgId: string,
    ): boolean {
      const entry = this.find(authority, clientMsgId);
      const key = pendingKey(authority, clientMsgId);
      if (
        !entry?.durable ||
        (entry.send.kind !== "queued" && entry.send.kind !== "dispatched") ||
        !this.isAuthorityReady(authority) ||
        inFlightPending.has(key)
      ) {
        return false;
      }
      if (
        entry.send.kind === "queued" &&
        this.transition(authority, clientMsgId, { type: "claimed" })?.send.kind !== "admitting"
      ) {
        return false;
      }
      inFlightPending.add(key);
      return true;
    },
    releaseDispatch(
      authority: CloudConversationOutboxAuthority,
      clientMsgId: string,
    ): void {
      inFlightPending.delete(pendingKey(authority, clientMsgId));
      if (this.find(authority, clientMsgId)?.send.kind === "admitting") {
        this.transition(authority, clientMsgId, { type: "released" });
      }
    },
    /**
     * Puts back in line every send that should be on its way but that nothing is sending (one left
     * admitting with no dispatch running, as when its release couldn't be saved), and saves again
     * every waiting send whose saved copy is gone: only a saved send is dispatched, and only a saved
     * one outlives a restart. A send the person sees as sent must go, or show that it didn't. True
     * when anything changed.
     */
    recover(authority: CloudConversationOutboxAuthority): boolean {
      if (!this.isAuthorityReady(authority)) return false;
      let changed = false;
      for (const entry of pending) {
        if (!ownsPending(entry, authority)) continue;
        if (entry.send.kind !== "queued" && entry.send.kind !== "admitting") continue;
        const inFlight = inFlightPending.has(pendingKey(authority, entry.clientMsgId));
        let saved = false;
        try {
          saved = entry.durable && outbox.holds(entry);
        } catch {}
        // Admitting with its dispatch running is on its way: only a lost saved copy is put back.
        const stranded = entry.send.kind === "admitting" && !inFlight;
        if (saved && !stranded) continue;
        const send = stranded ? transitionSend(entry.send, { type: "released" }) : entry.send;
        if (!send) continue;
        let next: PendingPrompt = { ...entry, send };
        try {
          if (saved) {
            next = outbox.update(next) ?? next;
          } else {
            const queued = outbox.enqueue({ ...next, durable: false });
            next = queued.entry;
            if (queued.pruned.length) emitPending(withoutEntries(pending, queued.pruned));
          }
        } catch (error) {
          // One whose dispatch is running goes on regardless: it isn't marked Not sent under it.
          if (inFlight) continue;
          // No saved copy: Retry saves it anew (`prepareRetry` on an unsaved entry).
          next = {
            ...entry,
            durable: false,
            send: { kind: "not_sent", reason: "storage", message: reliableStorageError(error) },
          };
        }
        replacePending(authority, entry.clientMsgId, next);
        changed = true;
      }
      return changed;
    },
  };

  const resumedOnActivation = (send: SendState): SendState | null => {
    if (send.kind === "admitting") return transitionSend(send, { type: "released" });
    if (send.kind === "not_sent" && send.reason === "network") {
      const retry = transitionSend(send, { type: "retry" });
      return retry && transitionSend(retry, { type: "persisted" });
    }
    return null;
  };

  const replacePending = (
    authority: CloudConversationOutboxAuthority,
    clientMsgId: string,
    next: PendingPrompt,
  ): void => {
    emitPending(
      pending.map((entry) =>
        ownsPending(entry, authority) && entry.clientMsgId === clientMsgId
          ? next
          : entry,
      ),
    );
  };

  const persistNew = (
    entry: PendingPrompt,
    refusal: string | null,
  ): { entry: PendingPrompt; current: readonly PendingPrompt[] } => {
    const notSent = (message: string): PendingPrompt => ({
      ...entry,
      send: { kind: "not_sent", reason: "storage", message },
    });
    if (refusal) return { entry: notSent(refusal), current: pending };
    const send = transitionSend(entry.send, { type: "persisted" });
    if (!send) return { entry, current: pending };
    try {
      const queued = outbox.enqueue({ ...entry, send });
      return { entry: queued.entry, current: withoutEntries(pending, queued.pruned) };
    } catch (error) {
      return { entry: notSent(reliableStorageError(error)), current: pending };
    }
  };

  return prompts;
};

export type PendingPrompts = ReturnType<typeof createPendingPrompts>;

export const pendingPrompts = createPendingPrompts(cloudConversationOutbox, isWebShell, (entry) =>
  pendingStops.add({
    accountScope: entry.accountScope,
    ownerGeneration: entry.ownerGeneration,
    // Withdrawn by the id Stella knows it by.
    clientMsgId: sendKeyOf(entry),
    conversationId: entry.conversationId ?? entry.submission.requestedConversationId,
    dispatchId: entry.dispatchId,
  }),
);

const REMOTE_STORAGE_PREFIX = "stella:p2p:";

const remoteStorageCache = new WeakMap<
  CloudConversationOutboxStorage,
  FastOutboxStorage
>();

/** The browser's storage seen through a prefix, so the cloud's outbox never sees (or clears) these entries. */
const remoteStorage = (): FastOutboxStorage | null => {
  const storage = browserStorage();
  if (!storage) return null;
  const cached = remoteStorageCache.get(storage);
  if (cached) return cached;
  const listPrefixed = (prefix: string): string[] => {
    const fullPrefix = REMOTE_STORAGE_PREFIX + prefix;
    const found: string[] = [];
    const total = storage.length;
    for (let index = 0; index < total; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(fullPrefix)) {
        found.push(key.slice(REMOTE_STORAGE_PREFIX.length));
      }
    }
    return found;
  };
  const wrapper: FastOutboxStorage = {
    [LIST_PREFIXED_KEYS]: listPrefixed,
    get length() {
      return listPrefixed("").length;
    },
    key: (index) => listPrefixed("")[index] ?? null,
    getItem: (key) => storage.getItem(REMOTE_STORAGE_PREFIX + key),
    setItem: (key, value) => storage.setItem(REMOTE_STORAGE_PREFIX + key, value),
    removeItem: (key) => storage.removeItem(REMOTE_STORAGE_PREFIX + key),
  };
  remoteStorageCache.set(storage, wrapper);
  return wrapper;
};

/**
 * Sends to a computer's chats over the device link: the same outbox under one authority of their
 * own, kept apart from the cloud account's so signing in or out never drops them.
 */
export const REMOTE_OUTBOX_AUTHORITY: CloudConversationOutboxAuthority = Object.freeze({
  accountScope: REMOTE_ACCOUNT_SCOPE,
  ownerGeneration: REMOTE_OWNER_GENERATION,
});

// A stopped send the computer may hold is retired only by the computer's own answer to withdrawing it
// (use-conversation's withdrawFromComputer): never by its record arriving or its turn ending.
export const remotePendingPrompts = createPendingPrompts(
  createCloudConversationOutbox(remoteStorage),
  () => true,
  () => false,
);

/** Sends to a paired computer still waiting for it to come back, by clientMsgId: aborting one withdraws it. */
export const remoteSendStops = new Map<string, AbortController>();

/**
 * Stops a send to a paired computer: one never offered goes at once; one on its way or offered is
 * marked stopped, and the computer is asked to withdraw it (stopping it if it took it already). It
 * stays until the computer answers: an unknown outcome is not "never sent".
 */
export const withdrawRemoteSend = (clientMsgId: string): boolean => {
  const entry = remotePendingPrompts.find(REMOTE_OUTBOX_AUTHORITY, clientMsgId);
  if (!entry) return false;
  if (entry.send.kind === "queued" && !entry.send.offered) {
    remotePendingPrompts.drop(REMOTE_OUTBOX_AUTHORITY, clientMsgId);
    return true;
  }
  remotePendingPrompts.transition(REMOTE_OUTBOX_AUTHORITY, clientMsgId, { type: "cancel_requested" });
  remoteSendStops.get(clientMsgId)?.abort();
  return true;
};

/** Withdraws every message held for this chat's computer. */
export const withdrawHeldRemoteSends = (conversationId: string): void => {
  for (const entry of remotePendingPrompts.getSnapshot()) {
    if (entry.conversationId !== conversationId) continue;
    if (entry.send.kind === "queued" || entry.send.kind === "admitting") withdrawRemoteSend(entry.clientMsgId);
  }
};
