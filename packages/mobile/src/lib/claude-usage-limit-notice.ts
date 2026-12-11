import { serverNow } from "@stella/contracts/server-clock";
import { useEffect, useMemo, useRef } from "react";
import * as Crypto from "expo-crypto";
import type { JournalRecord } from "@stella/contracts/conversation-protocol";
import {
  showUsageLimitPaused,
  usageLimitNoticeId,
  usageLimitPauseStateOf,
  USAGE_LIMIT_PAUSE_STALE_MS,
  USAGE_LIMIT_RESUMED_TITLE,
  USAGE_LIMIT_RESUMED_VISIBLE_MS,
} from "@stella/contracts/claude-usage-limit";
import { getBackendClient } from "./backend";
import { dismissComposerNotice, showComposerNotice } from "./composer-notice";
import type { JournalView } from "@stella/contracts/journal-index";

export const USAGE_LIMIT_CARDS: JournalView = {
  id: "usage-limit-cards",
  test: (record) => record.kind === "card" && record.card.type === "usage-limit",
};

export const dismissUsageLimitCard = (conversationId: string) =>
  dismissComposerNotice(usageLimitNoticeId(conversationId));

export function useClaudeUsageLimitNotice(
  conversationId: string | null | undefined,
  records: readonly JournalRecord[],
): void {
  const shown = useRef<string | null>(null);
  const state = useMemo(() => usageLimitPauseStateOf(records), [records]);
  useEffect(() => {
    if (!conversationId || !state) return;
    if (shown.current === state.key) return;
    shown.current = state.key;
    if (state.summary) {
      showUsageLimitPaused({
        conversationId,
        summary: state.summary,
        resume: () =>
          getBackendClient().call("usageLimits.resume", { conversationId, requestId: Crypto.randomUUID() }),
        show: showComposerNotice,
        action: (label, onPress) => ({ label, onPress }),
      });
      return;
    }
    dismissUsageLimitCard(conversationId);
    if (!state.resumed || serverNow() - state.latestAt > USAGE_LIMIT_PAUSE_STALE_MS) return;
    showComposerNotice({
      id: usageLimitNoticeId(conversationId),
      conversationId,
      kind: "limit",
      title: USAGE_LIMIT_RESUMED_TITLE,
    });
    const timer = setTimeout(() => dismissUsageLimitCard(conversationId), USAGE_LIMIT_RESUMED_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [conversationId, state]);
}
