import { parseActionCardJournalCard } from "@stella/contracts/action-card-journal";
import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import { serverNow } from "@stella/contracts/server-clock";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { translateNow } from "@/shared/i18n";
import type {
  UserAsk,
  UserAskAnswer,
  UserAskAnswerFieldValue,
} from "@stella/contracts/user-ask";
import type { UserAskRecord } from "@stella/contracts/user-ask-deck";
import { actionCardResultOf, isActionCardRecord } from "@stella/contracts/action-cards";
import { noteActionCardResults } from "./card-results-store";
import { USER_ASK_CLOUD_ORIGIN_DEVICE_ID, userAskAwaitsAnswer, userAskShowsOn } from "@stella/contracts/user-ask";
import { getDesktopApi } from "@/platform/desktop/api";
import { isWebsiteHost } from "@/platform/capabilities";
import { backendClient, backendUrl } from "@/platform/backend/backend-client";
import { getAuthHeaders } from "@/global/auth/services/auth-token";
import { hybridPinKey, hybridPinServer, sealUserAskValue, type UserAskHybridPeers } from "@stella/contracts/user-ask-seal";
import {
  fetchWithDeadline,
  REQUEST_BUDGET_MS,
} from "@stella/contracts/request-deadline";

const EMPTY_ASKS: readonly UserAsk[] = [];
const EMPTY_RECORDS: readonly UserAskRecord[] = [];
const MAX_RECORDS_PER_CONVERSATION = 50;

let recordsByConversation: ReadonlyMap<string, readonly UserAskRecord[]> = new Map();
const recordListeners = new Set<() => void>();

let openAsks: readonly UserAsk[] = EMPTY_ASKS;
let detachBridge: (() => void) | null = null;
let refreshInFlight: Promise<void> | null = null;

const listeners = new Set<() => void>();
const answered = new Set<string>();

const sameAsk = (a: UserAsk, b: UserAsk): boolean =>
  a === b ||
  (a.askId === b.askId &&
    a.revision === b.revision &&
    a.state === b.state &&
    a.updatedAt === b.updatedAt &&
    a.relayed === b.relayed &&
    a.deadlineAt === b.deadlineAt);

const sameAskList = (a: readonly UserAsk[], b: readonly UserAsk[]): boolean => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameAsk(a[i]!, b[i]!)) return false;
  }
  return true;
};

const userAskBridge = () => getDesktopApi()?.userAsk;

const noteCardRecordEvent = (value: unknown) => {
  const entry = value as { conversationId?: unknown; record?: unknown } | null;
  if (typeof entry?.conversationId !== "string" || !isActionCardRecord(entry.record)) return;
  const record = entry.record;
  recordUserAskAnswer(entry.conversationId, { id: record.id, toolCallId: record.cardId, createdAt: record.createdAt, defaulted: false, answers: [], card: record });
};

const noteCardResultEvent = (value: unknown) => {
  const entry = value as { cardId?: unknown; result?: unknown } | null;
  const result = actionCardResultOf(entry?.result);
  if (typeof entry?.cardId === "string" && result) noteActionCardResults([[entry.cardId, result]]);
};

const journaledCards = new Set<string>();

/** Answered cards the conversation keeps (any device or task) join this computer's records, so the chat shows them everywhere. */
export const presentActionCardRecords = (conversationId: string, records: readonly JournalRecord[]): void => {
  for (const entry of records) {
    if (entry.kind !== "card") continue;
    const card = parseActionCardJournalCard(entry.card);
    if (!card) continue;
    const key = `${conversationId}:${entry.seq}`;
    if (journaledCards.has(key)) continue;
    journaledCards.add(key);
    const record = card.record;
    const known = (recordsByConversation.get(conversationId) ?? EMPTY_RECORDS).find((item) => item.card?.cardId === record.cardId)?.card;
    // Each later state of a card (answered, then paid or sent) is a later entry; an earlier one never undoes it.
    const later = !known || (known.outcome !== record.outcome && !known.result) || (!!record.result && known.result?.status !== record.result.status);
    if (later) recordUserAskAnswer(conversationId, { id: record.id, toolCallId: record.cardId, createdAt: record.createdAt, defaulted: false, answers: [], card: record });
    if (record.result) noteActionCardResults([[record.cardId, record.result]]);
  }
};

const emit = () => {
  for (const listener of listeners) listener();
};

const byCreation = (rows: readonly UserAsk[]): readonly UserAsk[] =>
  [...rows].sort((left, right) => left.createdAt - right.createdAt);

const isUsableAsk = (value: unknown): value is UserAsk => {
  if (!value || typeof value !== "object") return false;
  const ask = value as Partial<UserAsk>;
  return (
    typeof ask.askId === "string" &&
    typeof ask.revision === "number" &&
    typeof ask.state === "string" &&
    Boolean(ask.detail)
  );
};

const upsertAsk = (incoming: unknown) => {
  if (!isUsableAsk(incoming)) return;
  const current = openAsks.find((ask) => ask.askId === incoming.askId);
  if (current && current.revision > incoming.revision) return;
  if (!userAskAwaitsAnswer(incoming.state) || answered.has(incoming.askId)) {
    dropAsk(incoming.askId);
    return;
  }
  if (current && sameAsk(current, incoming)) return;
  openAsks = byCreation([
    ...openAsks.filter((ask) => ask.askId !== incoming.askId),
    incoming,
  ]);
  emit();
};

const hasAskId = (value: unknown): value is { askId: string } =>
  Boolean(value) &&
  typeof value === "object" &&
  typeof (value as { askId?: unknown }).askId === "string";

const firstAsk = (args: readonly unknown[]): unknown => args.find(isUsableAsk);

const firstAskId = (args: readonly unknown[]): unknown =>
  args.find(hasAskId)?.askId;

const dropAsk = (askId: unknown) => {
  if (typeof askId !== "string") return;
  if (!openAsks.some((ask) => ask.askId === askId)) return;
  openAsks = openAsks.filter((ask) => ask.askId !== askId);
  emit();
};

const replaceAsks = (rows: unknown) => {
  const usable = (Array.isArray(rows) ? rows : [])
    .filter(isUsableAsk)
    .filter(
      (ask) => userAskAwaitsAnswer(ask.state) && !answered.has(ask.askId),
    );
  const next = usable.length === 0 ? EMPTY_ASKS : byCreation(usable);
  if (sameAskList(openAsks, next)) return;
  openAsks = next;
  emit();
};

// Relayed asks come from another device; a computer-bound one stays on the screen of the computer that asked.
const relayedRows = (rows: unknown): readonly UserAsk[] =>
  (Array.isArray(rows) ? rows : [])
    .filter(isUsableAsk)
    .filter((ask) => userAskShowsOn(ask, undefined))
    .map((ask) => ({ ...ask, relayed: true }));

const webAsksRequest = async (
  path: string,
  init?: { method: string; body?: unknown },
): Promise<Response | null> => {
  if (!backendUrl) return null;
  try {
    const method = init?.method ?? "GET";
    const headers = await getAuthHeaders({ "Content-Type": "application/json" });
    if (!headers.Authorization) return null;
    return await fetchWithDeadline(
      fetch,
      `${backendUrl.replace(/\/$/u, "")}/api/user-asks${path}`,
      {
        method,
        headers,
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      },
      {
        label: "user asks",
        timeoutMs: method === "GET" ? REQUEST_BUDGET_MS.lookup : REQUEST_BUDGET_MS.call,
      },
    );
  } catch {
    return null;
  }
};

const refreshWebAsks = async (): Promise<void> => {
  const response = await webAsksRequest("");
  if (!response?.ok) return;
  const body = (await response.json().catch(() => null)) as {
    open?: unknown;
  } | null;
  if (body && Array.isArray(body.open)) replaceAsks(relayedRows(body.open));
};

const LEGACY_HYBRID_PEERS_KEY = "stella.userAsk.hybridPeers.v1";

const legacyHybridPeer = (peer: string): boolean => {
  const stored = window.localStorage.getItem(LEGACY_HYBRID_PEERS_KEY);
  if (stored === null) return false;
  try {
    const parsed = JSON.parse(stored) as unknown;
    return !Array.isArray(parsed) || parsed.includes(peer);
  } catch {
    return true;
  }
};

const webHybridPeers = (server: string): UserAskHybridPeers => ({
  has: (peer) =>
    window.localStorage.getItem(hybridPinKey({ server, peer, purpose: "user-ask" })) === "1" || legacyHybridPeer(peer),
  add: (peer) => {
    const key = hybridPinKey({ server, peer, purpose: "user-ask" });
    if (window.localStorage.getItem(key) === "1") return;
    window.localStorage.setItem(key, "1");
    if (window.localStorage.getItem(key) !== "1") {
      throw new Error(translateNow("userAsk.errors.pinNotSaved"));
    }
  },
});

const sealWebFields = (
  ask: UserAsk,
  fields: readonly UserAskAnswerFieldValue[],
): readonly UserAskAnswerFieldValue[] => {
  const detail = ask.detail;
  if (detail.kind !== "secure_input") return fields;
  return fields.map((entry): UserAskAnswerFieldValue => {
    const field = detail.fields.find((candidate) => candidate.id === entry.fieldId);
    if (entry.kind !== "plain" || !field?.sensitive) return entry;
    return {
      fieldId: entry.fieldId,
      kind: "sealed",
      sealed: sealUserAskValue({
        askId: ask.askId,
        fieldId: entry.fieldId,
        value: entry.value,
        recipientKey: ask.recipientKey,
        ...(ask.originDeviceId === USER_ASK_CLOUD_ORIGIN_DEVICE_ID
          ? {}
          : { ratchet: { peer: ask.originDeviceId, peers: webHybridPeers(hybridPinServer(backendUrl ?? "")) } }),
      }),
    };
  });
};

const answerWebAsk = async (answer: UserAskAnswer): Promise<boolean> => {
  const ask = openAsks.find((candidate) => candidate.askId === answer.askId);
  if (!ask) return false;
  let sealed: UserAskAnswer;
  try {
    sealed =
      answer.kind === "fields"
        ? { ...answer, fields: sealWebFields(ask, answer.fields) }
        : answer;
  } catch {
    return false;
  }
  const post = async (revision: number) =>
    await webAsksRequest(`/${encodeURIComponent(answer.askId)}/answer`, {
      method: "POST",
      body: { ...sealed, revision },
    });
  let response = await post(ask.revision);
  if (response?.status === 409) {
    await refreshWebAsks();
    const current = openAsks.find((candidate) => candidate.askId === answer.askId);
    if (!current) return false;
    response = await post(current.revision);
  }
  return response?.ok === true;
};

const attachBridge = () => {
  if (detachBridge) return;
  if (isWebsiteHost()) {
    detachBridge = backendClient.watch(
      "userAsks.open",
      {},
      (rows) => replaceAsks(relayedRows(rows)),
      () => undefined,
    );
    return;
  }
  const bridge = userAskBridge();
  if (!bridge) return;
  const offs = [
    bridge.onOpened?.((...args: unknown[]) => upsertAsk(firstAsk(args))),
    bridge.onUpdated?.((...args: unknown[]) => upsertAsk(firstAsk(args))),
    bridge.onClosed?.((...args: unknown[]) => dropAsk(firstAskId(args))),
    bridge.onCardResult?.((...args: unknown[]) => noteCardResultEvent(args[0])),
    bridge.onCardRecord?.((...args: unknown[]) => noteCardRecordEvent(args[0])),
  ].filter((off): off is () => void => typeof off === "function");
  void Promise.resolve(bridge.cardRecords?.())
    .then((list) => {
      for (const entry of list ?? []) noteCardRecordEvent(entry);
    })
    .catch(() => undefined);
  void Promise.resolve(bridge.cardResults?.())
    .then((list) => {
      for (const entry of list ?? []) noteCardResultEvent(entry);
    })
    .catch(() => undefined);
  if (offs.length === 0) return;
  detachBridge = () => {
    for (const off of offs) off();
  };
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  attachBridge();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && detachBridge) {
      detachBridge();
      detachBridge = null;
    }
  };
};

const snapshot = () => openAsks;

export const refreshUserAsks = async (): Promise<void> => {
  if (refreshInFlight) return await refreshInFlight;
  refreshInFlight = (async () => {
    if (isWebsiteHost()) {
      await refreshWebAsks();
      return;
    }
    const bridge = userAskBridge();
    if (!bridge?.list) return;
    try {
      replaceAsks(await bridge.list());
    } catch {
      replaceAsks([]);
    }
  })().finally(() => {
    refreshInFlight = null;
  });
  return await refreshInFlight;
};

export const answerUserAsk = async (answer: UserAskAnswer): Promise<boolean> => {
  if (answered.has(answer.askId)) return true;
  if (isWebsiteHost()) {
    answered.add(answer.askId);
    if (!(await answerWebAsk(answer))) {
      answered.delete(answer.askId);
      return false;
    }
    dropAsk(answer.askId);
    return true;
  }
  const bridge = userAskBridge();
  if (!bridge?.answer) return false;
  answered.add(answer.askId);
  try {
    const result = await bridge.answer(answer);
    if (result?.ok === false) {
      answered.delete(answer.askId);
      return false;
    }
    dropAsk(answer.askId);
    return true;
  } catch {
    answered.delete(answer.askId);
    return false;
  }
};

export const declineUserAsk = async (
  askId: string,
  reason: string,
): Promise<boolean> => {
  if (answered.has(askId)) return true;
  answered.add(askId);
  try {
    let ok = false;
    if (isWebsiteHost()) {
      const response = await webAsksRequest(
        `/${encodeURIComponent(askId)}/cancel`,
        { method: "POST", body: reason ? { reason } : {} },
      );
      ok = response?.ok === true;
    } else {
      const bridge = userAskBridge();
      const result = bridge?.cancel
        ? await bridge.cancel({ askId, ...(reason ? { reason } : {}) })
        : null;
      ok = result?.ok === true;
    }
    if (!ok) {
      answered.delete(askId);
      return false;
    }
    dropAsk(askId);
    return true;
  } catch {
    answered.delete(askId);
    return false;
  }
};

export const recordUserAskAnswer = (
  conversationId: string,
  record: UserAskRecord,
): void => {
  if (!conversationId) return;
  const current = recordsByConversation.get(conversationId) ?? EMPTY_RECORDS;
  const next = new Map(recordsByConversation);
  next.set(
    conversationId,
    [...current.filter((entry) => entry.id !== record.id && !(record.card && entry.card?.cardId === record.card.cardId)), record]
      .sort((left, right) => left.createdAt - right.createdAt)
      .slice(-MAX_RECORDS_PER_CONVERSATION),
  );
  recordsByConversation = next;
  for (const listener of recordListeners) listener();
};

const subscribeRecords = (listener: () => void) => {
  recordListeners.add(listener);
  return () => {
    recordListeners.delete(listener);
  };
};

const recordsSnapshot = () => recordsByConversation;

export const useConversationUserAskRecords = (
  conversationId: string | null | undefined,
): readonly UserAskRecord[] => {
  const records = useSyncExternalStore(
    subscribeRecords,
    recordsSnapshot,
    recordsSnapshot,
  );
  return conversationId
    ? (records.get(conversationId) ?? EMPTY_RECORDS)
    : EMPTY_RECORDS;
};

export const useUserAsks = (): readonly UserAsk[] =>
  useSyncExternalStore(subscribe, snapshot, snapshot);

export const useConversationUserAsks = (
  conversationId: string | null | undefined,
): readonly UserAsk[] => {
  const asks = useUserAsks();
  return useMemo(
    () =>
      conversationId
        ? asks.filter((ask) => ask.conversationId === conversationId)
        : EMPTY_ASKS,
    [asks, conversationId],
  );
};

const deadlineSubscribers = new Map<(now: number) => void, number>();
let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
let deadlineClockNow = serverNow();
let deadlineVisBound = false;

const isDocumentVisible = (): boolean =>
  typeof document === "undefined" || document.visibilityState === "visible";

const stopDeadlineTimer = () => {
  if (deadlineTimer !== null) {
    clearTimeout(deadlineTimer);
    deadlineTimer = null;
  }
};

const nextDisplayBoundaryDelayMs = (remainingMs: number): number | null => {
  if (remainingMs <= 0) return null;
  const totalSeconds = Math.round(remainingMs / 1000);
  if (totalSeconds === 0) {
    return Math.max(25, remainingMs + 20);
  }
  if (totalSeconds >= 3600) {
    const nextThresholdMs = (Math.floor(totalSeconds / 60) * 60 - 0.5) * 1000;
    return Math.max(25, remainingMs - nextThresholdMs + 20);
  }
  const nextThresholdMs = (totalSeconds - 0.5) * 1000;
  return Math.max(25, remainingMs - nextThresholdMs + 20);
};

const computeNextDeadlineDelay = (now: number): number | null => {
  let minDelay = Number.POSITIVE_INFINITY;
  for (const deadlineAt of deadlineSubscribers.values()) {
    const delay = nextDisplayBoundaryDelayMs(deadlineAt - now);
    if (delay !== null && delay < minDelay) minDelay = delay;
  }
  return Number.isFinite(minDelay) ? minDelay : null;
};

const tickDeadlineClock = () => {
  deadlineTimer = null;
  if (deadlineSubscribers.size === 0 || !isDocumentVisible()) return;
  deadlineClockNow = serverNow();
  for (const listener of [...deadlineSubscribers.keys()]) listener(deadlineClockNow);
  rescheduleDeadlineClock();
};

const rescheduleDeadlineClock = () => {
  stopDeadlineTimer();
  if (deadlineSubscribers.size === 0 || !isDocumentVisible()) return;
  const delay = computeNextDeadlineDelay(deadlineClockNow);
  if (delay === null) return;
  deadlineTimer = setTimeout(tickDeadlineClock, delay);
};

const onDeadlineVisibilityChange = () => {
  if (!isDocumentVisible()) {
    stopDeadlineTimer();
    return;
  }
  if (deadlineSubscribers.size === 0) return;
  deadlineClockNow = serverNow();
  for (const listener of [...deadlineSubscribers.keys()]) listener(deadlineClockNow);
  rescheduleDeadlineClock();
};

const ensureDeadlineVisibilityListener = () => {
  if (deadlineVisBound || typeof document === "undefined") return;
  deadlineVisBound = true;
  document.addEventListener("visibilitychange", onDeadlineVisibilityChange);
};

const releaseDeadlineVisibilityListener = () => {
  if (!deadlineVisBound || deadlineSubscribers.size > 0 || typeof document === "undefined") return;
  deadlineVisBound = false;
  document.removeEventListener("visibilitychange", onDeadlineVisibilityChange);
};

export const useUserAskRemainingMs = (
  deadlineAt: number | undefined,
): number | null => {
  const [now, setNow] = useState<number>(() => serverNow());

  useEffect(() => {
    if (deadlineAt === undefined) return undefined;
    const freshNow = serverNow();
    deadlineClockNow = freshNow;
    setNow(freshNow);
    const notify = (tickNow: number) => setNow(tickNow);
    deadlineSubscribers.set(notify, deadlineAt);
    ensureDeadlineVisibilityListener();
    rescheduleDeadlineClock();
    return () => {
      deadlineSubscribers.delete(notify);
      if (deadlineSubscribers.size === 0) {
        stopDeadlineTimer();
        releaseDeadlineVisibilityListener();
      } else {
        deadlineClockNow = serverNow();
        rescheduleDeadlineClock();
      }
    };
  }, [deadlineAt]);

  if (deadlineAt === undefined) return null;
  return Math.max(0, deadlineAt - now);
};
