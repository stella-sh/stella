import {
  showUsageLimitPaused,
  usageLimitNoticeId,
  USAGE_LIMIT_RESUMED_TITLE,
  USAGE_LIMIT_RESUMED_VISIBLE_MS,
  type UsageLimitChoice,
  type UsageLimitSummary,
} from "@stella/contracts/claude-usage-limit";
import {
  dismissComposerNotice,
  showComposerNotice,
  type ComposerNoticeAction,
} from "@/features/chat/composer-notice-store";

const resumedTimers = new Map<string, ReturnType<typeof setTimeout>>();

const clearResumedTimer = (conversationId: string) => {
  const timer = resumedTimers.get(conversationId);
  if (timer) {
    clearTimeout(timer);
    resumedTimers.delete(conversationId);
  }
};

export const presentUsageLimitPaused = (
  conversationId: string,
  summary: UsageLimitSummary,
  resume: (choice?: UsageLimitChoice) => Promise<unknown>,
) => {
  clearResumedTimer(conversationId);
  showUsageLimitPaused<ComposerNoticeAction>({
    conversationId,
    summary,
    resume,
    show: (notice) => showComposerNotice({ ...notice, sticky: true }),
    action: (label, onClick) => ({ label, onClick }),
  });
};

export const presentUsageLimitResumed = (conversationId: string) => {
  clearResumedTimer(conversationId);
  const id = usageLimitNoticeId(conversationId);
  showComposerNotice({
    id,
    conversationId,
    kind: "limit",
    sticky: true,
    title: USAGE_LIMIT_RESUMED_TITLE,
  });
  resumedTimers.set(
    conversationId,
    setTimeout(() => {
      resumedTimers.delete(conversationId);
      dismissComposerNotice(id);
    }, USAGE_LIMIT_RESUMED_VISIBLE_MS),
  );
};

export const dismissUsageLimitCard = (conversationId: string) => {
  clearResumedTimer(conversationId);
  dismissComposerNotice(usageLimitNoticeId(conversationId));
};