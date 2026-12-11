import { useCallback, useEffect, useRef } from "react";
import {
  ACCOUNT_PROMPTS_VIEW_ID,
  accountPromptRecordOf,
  type AccountPromptId,
  type AccountPromptRecord,
} from "@stella/contracts/account-prompts";
import { backendClient } from "@/platform/backend/backend-client";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";

const ARGS = { viewId: ACCOUNT_PROMPTS_VIEW_ID };

export type AccountPromptWrite = {
  /** Keeps an answer another device already gave. */
  ifUnanswered?: boolean;
  /** The account the answer belongs to: the server refuses it once another account is signed in. */
  owner?: string | null;
};

/** Keeps an answer to an account-wide prompt on the account, where every device of the account sees it at once. */
export const writeAccountPromptAnswer = async (id: AccountPromptId, answer: string, options: AccountPromptWrite = {}): Promise<void> => {
  const entry = { key: id, value: { answer, at: Date.now() } satisfies AccountPromptRecord };
  await backendClient.call("viewStorage.write", {
    viewId: ACCOUNT_PROMPTS_VIEW_ID,
    ...(options.ifUnanswered ? { changes: [], seed: [entry] } : { changes: [entry] }),
    ...(options.owner ? { owner: options.owner } : {}),
  });
};

/** The account's answer read once, for a prompt raised by an action rather than kept on screen; null when unanswered or unreadable. */
export const readAccountPromptAnswer = async (id: AccountPromptId): Promise<AccountPromptRecord | null> => {
  const state = await backendClient.read("viewStorage.get", ARGS, { timeoutMs: 5_000 }).catch(() => null);
  return state ? accountPromptRecordOf(state.values[id]) : null;
};

/**
 * Raises a one-time account notice on one device only: claims it with an answer of its own (kept only while the account
 * has none) and reports whether the claim held. False when another device claimed it first or the account can't be read.
 */
export const claimAccountPrompt = async (id: AccountPromptId, owner: string | null): Promise<boolean> => {
  const claim = `shown:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 10)}`;
  try {
    await writeAccountPromptAnswer(id, claim, { ifUnanswered: true, owner });
  } catch {
    return false;
  }
  return (await readAccountPromptAnswer(id))?.answer === claim;
};

export type AccountPrompt = {
  /**
   * The account's answer, live from every device: null when the account hasn't answered (or its server keeps no
   * answers), undefined while signed out, loading, or out of reach.
   */
  record: AccountPromptRecord | null | undefined;
  /** The signed-in account these answers belong to. */
  owner: string | null;
  answer: (answer: string, options?: { ifUnanswered?: boolean }) => Promise<void>;
};

const isUnsupported = (error: { code?: string } | undefined) => error?.code === "NOT_FOUND";

/**
 * An account-wide prompt's answer. `carried` is the answer this device kept on its own before answers lived on the
 * account: it moves to the account once, unless another device answered first.
 */
export function useAccountPrompt(id: AccountPromptId, carried?: string | null): AccountPrompt {
  const { isCloudConversationReady, ownerSubject } = useCloudConversationSession();
  const owner = isCloudConversationReady ? (ownerSubject ?? null) : null;
  const view = useBackendView("viewStorage.get", isCloudConversationReady ? ARGS : "skip");
  const record = !isCloudConversationReady
    ? undefined
    : view.status === "ready"
      ? accountPromptRecordOf(view.value.values[id])
      : view.status === "error" && isUnsupported(view.error)
        ? null
        : undefined;
  const carriedFor = useRef<string | null>(null);
  const unanswered = record === null && view.status === "ready";

  useEffect(() => {
    if (!unanswered || !carried || !owner) return;
    const key = `${owner}\u0000${id}`;
    if (carriedFor.current === key) return;
    carriedFor.current = key;
    void writeAccountPromptAnswer(id, carried, { ifUnanswered: true, owner }).catch(() => {
      carriedFor.current = null;
    });
  }, [unanswered, carried, owner, id]);

  const answer = useCallback(
    (next: string, options?: { ifUnanswered?: boolean }) => writeAccountPromptAnswer(id, next, { ...options, owner }),
    [id, owner],
  );
  return { record, owner, answer };
}