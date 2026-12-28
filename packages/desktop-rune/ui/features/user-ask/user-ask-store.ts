import { serverNow } from "@stella/contracts/server-clock";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { translateNow } from "@/shared/i18n";
import type {
  UserAsk,
  UserAskAnswer,
  UserAskAnswerFieldValue,
} from "@stella/contracts/user-ask";
import type { UserAskRecord } from "@stella/contracts/user-ask-deck";
import { USER_ASK_CLOUD_ORIGIN_DEVICE_ID, userAskAwaitsAnswer } from "@stella/contracts/user-ask";
import { getDesktopApi } from "@/platform/desktop/api";
import { isMobileRuneHost, isWebsiteHost } from "@/platform/capabilities";
import { backendClient, backendUrl, readBackendAccountEpoch } from "@/platform/backend/backend-client";
import { getAuthHeaders, getAuthToken } from "@/global/auth/services/auth-token";
import { hybridPinKey, hybridPinServer, sealUserAskValue, type UserAskHybridPeers } from "@stella/contracts/user-ask-seal";
import {
  fetchWithDeadline,
  withDeadline,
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
// In-flight isn't answered. Filtering these from live snapshots loses the
// form on a failed POST and makes the revision-conflict refresh drop itself.
const sending = new Set<string>();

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

const relayedRows = (rows: unknown): readonly UserAsk[] =>
  (Array.isArray(rows) ? rows : [])
    .filter(isUsableAsk)
    .map((ask) => ({ ...ask, relayed: true }));

const webAsksRequest = async (
  path: string,
  init?: { method: string; body?: unknown },
  signal?: AbortSignal,
): Promise<Response | null> => {
  if (!backendUrl) return null;
  try {
    const method = init?.method ?? "GET";
    const epoch = readBackendAccountEpoch();
    const headers = await getAuthHeaders({ "Content-Type": "application/json" });
    if (!headers.Authorization || signal?.aborted || epoch !== readBackendAccountEpoch()) return null;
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
        signal,
        timeoutMs: method === "GET" ? REQUEST_BUDGET_MS.lookup : REQUEST_BUDGET_MS.call,
      },
    );
  } catch {
    return null;
  }
};

const refreshWebAsks = async (signal?: AbortSignal): Promise<void> => {
  const response = await webAsksRequest("", undefined, signal);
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

const sealWebFields =  (
  ask: UserAsk,
  fields: readonly UserAskAnswerFieldValue[],
): readonly UserAskAnswerFieldValue[] => {
  const detail = ask.detail;
  if (detail.kind !== "secure_input") return fields;
  return fields.map( (entry): UserAskAnswerFieldValue => {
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

/** What became of an answer: sent, or why not. `reason` is a sentence the person can act on, when there is one. */
export type UserAskSendResult = { ok: true } | { ok: false; reason?: string };

// A failed send says why in the device's log: the card shows a short line, and without this a
// failure that never left the device (say, sealing) looked the same as one the server refused.
const notSent = (askId: string, why: string, reason?: string): UserAskSendResult => {
  console.warn(`[user-ask] ${askId}: answer not sent: ${why}`);
  return reason ? { ok: false, reason } : { ok: false };
};

const refusal = async (response: Response): Promise<string | undefined> => {
  if (response.status < 400 || response.status >= 500) return undefined;
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  return typeof body?.error === "string" && body.error.trim() ? body.error.trim() : undefined;
};

// The server accepts only one answer per ask id. Replay only the same sealed
// POST, never the preparation (saving a login or encrypting a field). A hung
// auth lookup cannot dispatch a late write after its deadline or account change.
const postDecision = async (path: string, body: unknown, ask: UserAsk): Promise<Response | null> => {
  const init = { method: "POST", body };
  if (!isMobileRuneHost()) return webAsksRequest(path, init);
  const epoch = readBackendAccountEpoch();
  const current = () => epoch === readBackendAccountEpoch() && openAsks.some((row) => row.askId === ask.askId && row.revision === ask.revision);
  const attempt = (refresh: boolean) => withDeadline({ label: "user ask", timeoutMs: 4_000 }, async (signal) => {
    if (refresh) await getAuthToken({ forceRefresh: true });
    if (!current() || signal.aborted) return null;
    return webAsksRequest(path, init, signal);
  }).catch(() => null);
  const first = await attempt(false);
  if (first && first.status !== 401 && first.status !== 408 && first.status < 500) return first;
  if (first?.status !== 401) await new Promise<void>((resolve) => setTimeout(resolve, 250));
  return current() ? attempt(first?.status === 401) : null;
};

const answerWebAsk = async (answer: UserAskAnswer): Promise<UserAskSendResult> => {
  const ask = openAsks.find((candidate) => candidate.askId === answer.askId);
  if (!ask || (isMobileRuneHost() && ask.revision !== answer.revision)) return notSent(answer.askId, "the ask is no longer current here");
  const epoch = readBackendAccountEpoch();
  let sealed: UserAskAnswer;
  try {
    sealed =
      answer.kind === "fields"
        ? { ...answer, fields: sealWebFields(ask, answer.fields) }
        : answer;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return notSent(answer.askId, `sealing failed: ${message}`, message);
  }
  const post = (row: UserAsk) => postDecision(`/${encodeURIComponent(answer.askId)}/answer`, { ...sealed, revision: row.revision }, row);
  let response = await post(ask);
  if (response?.status === 409) {
    if (epoch !== readBackendAccountEpoch()) return { ok: false };
    if (isMobileRuneHost()) await withDeadline({ label: "refresh user ask", timeoutMs: 4_000 }, refreshWebAsks);
    else await refreshWebAsks();
    if (epoch !== readBackendAccountEpoch()) return { ok: false };
    const current = openAsks.find((candidate) => candidate.askId === answer.askId);
    if (!current) return notSent(answer.askId, "the ask closed while it was being answered");
    if (current.revision === ask.revision || JSON.stringify(current.detail) !== JSON.stringify(ask.detail) ||
        JSON.stringify(current.recipientKey) !== JSON.stringify(ask.recipientKey)) {
      return notSent(answer.askId, "the ask changed while it was being answered");
    }
    response = await post(current);
  }
  if (!response) return notSent(answer.askId, "no response (offline, signed out or timed out)");
  if (!response.ok) {
    const reason = await refusal(response);
    return notSent(answer.askId, `the server answered ${response.status}${reason ? `: ${reason}` : ""}`, reason);
  }
  return { ok: true };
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
  ].filter((off): off is () => void => typeof off === "function");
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

/** Sends an answer and says why when it didn't go (`answerUserAsk` for a yes or no). */
export const sendUserAskAnswer = async (answer: UserAskAnswer): Promise<UserAskSendResult> => {
  if (answered.has(answer.askId)) return { ok: true };
  if (sending.has(answer.askId)) return { ok: false };
  if (isWebsiteHost()) {
    sending.add(answer.askId);
    try {
      const result = await answerWebAsk(answer);
      if (result.ok) {
        answered.add(answer.askId);
        dropAsk(answer.askId);
      }
      return result;
    } catch {
      return notSent(answer.askId, "answer failed or timed out");
    } finally {
      sending.delete(answer.askId);
    }
  }
  const bridge = userAskBridge();
  if (!bridge?.answer) return notSent(answer.askId, "this window has no way to answer");
  answered.add(answer.askId);
  try {
    const result = (await bridge.answer(answer)) as { ok?: boolean; error?: unknown } | undefined;
    if (result?.ok === false) {
      answered.delete(answer.askId);
      return notSent(answer.askId, typeof result.error === "string" ? result.error : "refused");
    }
    dropAsk(answer.askId);
    return { ok: true };
  } catch (error) {
    answered.delete(answer.askId);
    return notSent(answer.askId, error instanceof Error ? error.message : String(error));
  }
};

export const answerUserAsk = async (answer: UserAskAnswer): Promise<boolean> =>
  (await sendUserAskAnswer(answer)).ok;

export const declineUserAsk = async (
  askId: string,
  reason: string,
): Promise<boolean> => {
  if (answered.has(askId)) return true;
  if (sending.has(askId)) return false;
  sending.add(askId);
  try {
    let ok = false;
    if (isWebsiteHost()) {
      const ask = openAsks.find((row) => row.askId === askId);
      if (!ask) return false;
      const response = await postDecision(`/${encodeURIComponent(askId)}/cancel`, reason ? { reason } : {}, ask);
      ok = response?.ok === true;
    } else {
      const bridge = userAskBridge();
      const result = bridge?.cancel
        ? await bridge.cancel({ askId, ...(reason ? { reason } : {}) })
        : null;
      ok = result?.ok === true;
    }
    if (!ok) return false;
    answered.add(askId);
    dropAsk(askId);
    return true;
  } catch {
    return false;
  } finally {
    sending.delete(askId);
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
    [...current.filter((entry) => entry.id !== record.id), record]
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
