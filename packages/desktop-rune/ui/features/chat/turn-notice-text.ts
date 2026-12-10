import { modelUnavailableModelName, STELLA_COULDNT_ANSWER_MESSAGE } from "@stella/contracts/gateway/model-unavailable";
import { OUTPUT_LIMIT_NOTICE } from "@stella/contracts/pi-chat";
import { parseSafeguardCard, SAFEGUARD_TERMINAL_NOTICE } from "@stella/contracts/safeguard-block";
import { freeAllowanceNoticeText } from "@/features/chat/connect-plan/free-allowance-notice-text";
import { translateNow } from "@/shared/i18n";

const COULDNT_ANSWER_PREFIX = "Stella couldn't answer: ";
const GEMINI_LIMIT = /^Stella couldn't answer: your Google account reached its Gemini usage limit \((.*)\)\.$/su;

const FIXED_NOTICES: Readonly<Record<string, string>> = {
  [OUTPUT_LIMIT_NOTICE]: "app.chat.notice.outputLimit",
  [SAFEGUARD_TERMINAL_NOTICE]: "chat.safeguard.stoppedReply",
  [STELLA_COULDNT_ANSWER_MESSAGE]: "app.chat.notice.couldntAnswer",
  "Stella couldn't answer: Claude Code isn't installed on this computer.": "app.chat.notice.claudeCodeMissing",
  "Stopped.": "app.chat.notice.stopped",
};

export const modelUnavailableDetailText = (detail: string): string => {
  if (detail === STELLA_COULDNT_ANSWER_MESSAGE) return translateNow("app.chat.notice.couldntAnswer");
  const model = modelUnavailableModelName(detail);
  return model ? translateNow("app.chat.notice.modelUnavailable", { model }) : detail;
};

export const turnNoticeText = (notice: string): string => {
  const allowance = freeAllowanceNoticeText(notice);
  if (allowance !== notice) return allowance;
  const text = notice.trim();
  const fixed = Object.hasOwn(FIXED_NOTICES, text) ? FIXED_NOTICES[text] : undefined;
  if (fixed) return translateNow(fixed);
  const gemini = GEMINI_LIMIT.exec(text);
  if (gemini) return translateNow("app.chat.notice.geminiLimit", { detail: gemini[1]! });
  if (!text.startsWith(COULDNT_ANSWER_PREFIX)) return notice;
  const detail = text.slice(COULDNT_ANSWER_PREFIX.length);
  const model = modelUnavailableModelName(detail);
  return model
    ? translateNow("app.chat.notice.couldntAnswerModelUnavailable", { model })
    : translateNow("app.chat.notice.couldntAnswerDetail", { detail });
};

export const safeguardCardText = (card: unknown, label: string): string => {
  const parsed = parseSafeguardCard(card);
  if (!parsed) return label;
  if (parsed.state === "cleared") return translateNow("chat.safeguard.cleared");
  if (parsed.state === "switched") return translateNow("chat.safeguard.continuing", { label: parsed.label });
  return label;
};
