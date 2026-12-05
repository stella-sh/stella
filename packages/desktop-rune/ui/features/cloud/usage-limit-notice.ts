import { serverNow } from "@stella/contracts/server-clock";
import { stellaLimitNoticeOfTurn, stellaUsageLimitOf } from "@stella/contracts/stella-usage-limit";
import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import { presentStellaProviderError } from "@/features/chat/streaming/stella-provider-error-toast";
import { presentAllowanceConnectPlan } from "@/features/chat/connect-plan/connect-plan";
import { USAGE_LIMIT_PAUSE_STALE_MS, usageLimitPauseStateOf } from "@stella/contracts/claude-usage-limit";
import { backendClient } from "@/platform/backend/backend-client";
import {
  applySafeguardEvent,
  emptySafeguardFold,
  safeguardEventOfRecord,
  safeguardNotice,
} from "@stella/contracts/safeguard-block";
import { presentSafeguardBlock } from "@/features/chat/safeguard-card";
import {
  dismissUsageLimitCard,
  presentUsageLimitPaused,
  presentUsageLimitResumed,
} from "@/features/chat/usage-limit-card";

export const presentCloudUsageLimit = (
  text: string | null | undefined,
  conversationId: string | null,
): boolean => {
  if (!stellaUsageLimitOf(text)) return false;
  if (presentAllowanceConnectPlan(text, conversationId)) return true;
  presentStellaProviderError(text ?? null, { conversationId });
  return true;
};

const presented = new Set<string>();
const RECENT_MS = 6 * 60 * 60 * 1000;

export const presentLatestTurnUsageLimit = (
  conversationId: string,
  records: readonly JournalRecord[],
): void => {
  let latest: JournalRecord | undefined;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i]!;
    if (record.kind === "turn") {
      latest = record;
      break;
    }
  }
  if (!latest || latest.kind !== "turn" || latest.phase !== "failed") return;
  if (latest.createdAtMs < serverNow() - RECENT_MS) return;
  const key = `${conversationId}:${latest.seq}`;
  if (presented.has(key)) return;
  if (presentCloudUsageLimit(stellaLimitNoticeOfTurn(latest), conversationId)) presented.add(key);
};

const shownPauses = new Map<string, string>();

export const presentUsageLimitPauses = (
  conversationId: string,
  records: readonly JournalRecord[],
): void => {
  const state = usageLimitPauseStateOf(records);
  if (!state) return;
  const { key, summary } = state;
  if (shownPauses.get(conversationId) === key) return;
  shownPauses.set(conversationId, key);
  if (summary) {
    presentUsageLimitPaused(conversationId, summary, (choice) =>
      backendClient.call("usageLimits.resume", {
        conversationId,
        requestId: crypto.randomUUID(),
        ...(choice === "switch" ? { switch: true as const } : {}),
      }),
    );
    return;
  }
  if (state.resumed && serverNow() - state.latestAt < USAGE_LIMIT_PAUSE_STALE_MS) {
    presentUsageLimitResumed(conversationId);
    return;
  }
  dismissUsageLimitCard(conversationId);
};

const shownSafeguards = new Map<string, string>();

export const presentSafeguardBlocks = (
  conversationId: string,
  records: readonly JournalRecord[],
): void => {
  let fold = emptySafeguardFold();
  for (const record of records) {
    const event = safeguardEventOfRecord(record);
    if (event) fold = applySafeguardEvent(fold, event);
  }
  const notice = safeguardNotice(fold);
  const key = JSON.stringify(notice);
  if (shownSafeguards.get(conversationId) === key) return;
  shownSafeguards.set(conversationId, key);
  presentSafeguardBlock(conversationId, notice, (action) =>
    backendClient.call("safeguards.resolve", { conversationId, action, requestId: crypto.randomUUID() }),
  );
};
