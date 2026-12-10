// The phone's reply-row text for a Stella limit: an account with no Stella models is told to connect
// its own AI (the desktop's copy offers plans for the old free allowance).
import { stellaOwnAiNeeded } from "@stella/contracts/stella-usage-limit";
import { freeAllowanceNoticeText as desktopFreeAllowanceNoticeText } from "@/features/chat/connect-plan/free-allowance-notice-text";
import { translateNow } from "@/shared/i18n/active-translator";

export const freeAllowanceNoticeText = (notice: string): string =>
  stellaOwnAiNeeded(notice) ? translateNow("mobile.connectAi.bubble") : desktopFreeAllowanceNoticeText(notice);
