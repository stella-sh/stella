import { useCallback, useSyncExternalStore } from "react";
import {
  createComposerNoticeStore,
  selectComposerNotice,
  type ComposerNoticeBase,
  type ComposerNoticeInputOf,
} from "@stella/contracts/composer-notice";
import {
  STELLA_USAGE_LIMIT_DESCRIPTIONS,
  STELLA_USAGE_LIMIT_CODE,
  STELLA_USAGE_LIMIT_TITLES,
  stellaRefusalText,
  stellaUsageLimitOf,
} from "@stella/contracts/stella-usage-limit";
import {
  CONNECT_PLAN_COPY,
  CONNECT_PLAN_OFFER_MOBILE_ENABLED,
} from "@stella/contracts/connect-plan-offer";
import {
  detectLlmRouteFailure,
  type LlmRouteFailureKind,
} from "@stella/contracts/llm-route-failure";
import { CHATGPT_PLAN_ERROR_MARK } from "@stella/contracts/chatgpt-siwc";
import { openDrawer } from "./drawer";

export type ComposerNoticeKind =
  | "sign-in"
  | "upgrade"
  | "limit"
  | "provider"
  | "server"
  | "send-failed";

export type ComposerNotice = ComposerNoticeBase & {
  kind: ComposerNoticeKind;
  title: string;
  description?: string;
  action?: { label: string; onPress: () => void };
  connectPlan?: boolean;
};

export type ComposerNoticeInput = ComposerNoticeInputOf<ComposerNotice>;

const store = createComposerNoticeStore<ComposerNotice>();

export const showComposerNotice = store.show;
export const dismissComposerNotice = store.dismiss;
export const clearComposerNotices = store.clear;

export function useComposerNotice(
  conversationId: string | null | undefined,
): ComposerNotice | null {
  const getScopedSnapshot = useCallback(
    () => selectComposerNotice(store.snapshot(), conversationId),
    [conversationId],
  );
  return useSyncExternalStore(store.subscribe, getScopedSnapshot, getScopedSnapshot);
}

type NoticeCopy = Omit<ComposerNoticeInput, "conversationId">;

const includesAny = (value: string, matchers: readonly string[]) =>
  matchers.some((matcher) => value.includes(matcher));

const SIGN_IN_MATCHERS = [
  "sign in required",
  "sign-in required",
  "authentication required",
  "unauthorized",
  "unauthenticated",
  "invalid token",
  "token expired",
  "expired token",
  "session expired",
  "session revoked",
] as const;

// Stella's own paid-feature refusal (packages/contracts/capabilities.ts): only
// its marker says so, never a provider's wording.
const STELLA_CAPABILITY_MARK = "[capability/";

const MODEL_RESTRICTION_MATCHERS = [
  "unsupported stella model selection",
  "invalid stella model selection",
  "model not available",
  "model is not available",
  "model not found",
  "unknown model",
  "model_not_found",
  "does not exist or you do not have access",
] as const;

// A ChatGPT plan's own refusals (Sign in with ChatGPT); the ChatGPT provider
// marks its errors with CHATGPT_PLAN_ERROR_MARK.
const CHATGPT_USAGE_LIMIT_CODES = [
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
] as const;

const CHATGPT_PLAN_UNAVAILABLE_CODES = [
  "subscription_sharing_user_not_eligible",
  "subscription_sharing_route_not_supported",
  "chatpass_v2_scope_not_authorized",
  "chatpass_v2_invalid_authorization_context",
] as const;

const CHATGPT_SIGN_IN_REFUSED_MATCHERS = [
  "subscription_sharing_invalid_user",
  "no api key for provider",
  "incorrect api key",
  "invalid_api_key",
  "token_expired",
] as const;

const RATE_LIMIT_MATCHERS = [
  "rate limit exceeded",
  "too many requests",
] as const;

// Another provider's limit (a Claude, ChatGPT or Gemini plan, an own key's
// quota or credits): named as that provider's, with "Choose model".
const PROVIDER_LIMIT_MATCHERS = [
  "usage limit reached",
  "usage_limit_reached",
  "hit your usage limit",
  "exhausted your quota",
  "insufficient_quota",
  "exceeded your current quota",
  "quota exceeded",
  "resource_exhausted",
  "credit balance is too low",
  "insufficient credits",
] as const;

const PROVIDER_MATCHERS = [
  "authentication failed",
  "api key",
  "forbidden",
  "permission denied",
] as const;

const CHOOSE_MODEL_ACTION = {
  label: "Choose model",
  onPress: () => openDrawer("end"),
};

const ROUTE_FAILURE_NOTICES: Record<LlmRouteFailureKind, NoticeCopy> = {
  "missing-credential": {
    kind: "provider",
    title: "Provider key needed",
    description:
      "Your selected model's API key is missing or unreadable. Add or re-check it in the chat settings, or pick another model.",
    action: CHOOSE_MODEL_ACTION,
  },
  "unknown-model": {
    kind: "provider",
    title: "Model unavailable",
    description:
      "Stella could not use your selected model. Choose a different model in the chat settings to continue.",
    action: CHOOSE_MODEL_ACTION,
  },
  "unsupported-provider": {
    kind: "provider",
    title: "Model unavailable",
    description:
      "Stella could not use your selected model. Choose a different model in the chat settings to continue.",
    action: CHOOSE_MODEL_ACTION,
  },
  "no-stella-route": {
    kind: "sign-in",
    title: "No model available",
    description:
      "Sign in to use Stella, or add your own provider key in the chat settings to keep going.",
  },
};

const statusCodeOf = (normalized: string): number | null => {
  const match =
    normalized.match(/\bapi error \(([45]\d{2})\)/) ??
    normalized.match(
      /\b(?:http(?: status)?|status(?: code)?|error(?: code)?|code)\s*[:=]?\s*([45]\d{2})\b/i,
    );
  if (!match?.[1]) return null;
  const status = Number(match[1]);
  return Number.isFinite(status) ? status : null;
};

export function classifyComposerNotice(
  message: string | null | undefined,
): NoticeCopy | null {
  const normalized = (message ?? "").trim().toLowerCase();
  if (!normalized) return null;
  const routeFailure = detectLlmRouteFailure(message);
  if (routeFailure) return ROUTE_FAILURE_NOTICES[routeFailure.kind];
  const status = statusCodeOf(normalized);

  if (normalized.includes("sign in to stella to use cloud tasks")) {
    return {
      kind: "sign-in",
      title: "Sign in to run tasks",
      description: "Sign in to Stella before running cloud tasks.",
    };
  }

  if (normalized.includes("running in the cloud needs a stella subscription")) {
    return {
      kind: "upgrade",
      title: "Cloud runs need a subscription",
      description:
        "Running in the cloud needs a Stella subscription. Upgrade, or run it on your own computer for free.",
    };
  }

  // The one rule for every Stella plan offer below: it is made only for a turn
  // Stella's own hosted model ran and Stella's own plan refused, known by the
  // `[stella/…]` mark Stella's own path adds (or `[capability/…]` for a paid
  // feature), never by a provider's "usage limit", "quota", 402 or 429.
  const usageLimit = stellaUsageLimitOf(normalized);
  if (usageLimit === "free_allowance" && CONNECT_PLAN_OFFER_MOBILE_ENABLED) {
    return {
      kind: "upgrade",
      title: CONNECT_PLAN_COPY.outTitle,
      description: CONNECT_PLAN_COPY.outBodyChatGpt,
      connectPlan: true,
    };
  }
  if (usageLimit === "free_allowance") {
    // The phone has no connect button, so the card doesn't offer connecting; its title and
    // "Choose a plan" button say the rest.
    return { kind: "upgrade", title: STELLA_USAGE_LIMIT_TITLES.free_allowance, description: "" };
  }
  if (usageLimit) {
    return {
      kind: "upgrade",
      title: STELLA_USAGE_LIMIT_TITLES[usageLimit],
      description: STELLA_USAGE_LIMIT_DESCRIPTIONS[usageLimit],
    };
  }
  if (normalized.includes(STELLA_CAPABILITY_MARK)) {
    return {
      kind: "upgrade",
      title: "That's on a higher plan",
      description: "Upgrade to unlock this feature.",
    };
  }
  if (normalized.includes("[claude-code/usage-limit]")) {
    return {
      kind: "limit",
      title: "Claude usage limit reached",
      description:
        "Your Claude plan has reached its usage limit. Choose another model or wait for it to reset.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  if (normalized.includes("[antigravity/usage-limit]")) {
    return {
      kind: "limit",
      title: "Gemini usage limit reached",
      description:
        "Your Gemini plan has reached its usage limit. Choose another model or wait for it to reset.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  if (normalized.includes("[antigravity/login-required]")) {
    return {
      kind: "provider",
      title: "Gemini sign-in needed",
      description: "Sign in to Gemini again on your computer, or choose another model.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  if (
    normalized.includes("chatgpt usage limit") ||
    includesAny(normalized, CHATGPT_USAGE_LIMIT_CODES) ||
    (/(?:^|\s)codex\s+error\b/.test(normalized) && normalized.includes("usage_limit_reached"))
  ) {
    return {
      kind: "limit",
      title: "ChatGPT usage limit reached",
      description:
        "Your ChatGPT plan has reached its usage limit. Choose another model or wait for it to reset.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  const onChatGptPlan = normalized.includes(CHATGPT_PLAN_ERROR_MARK);
  if (
    includesAny(normalized, CHATGPT_PLAN_UNAVAILABLE_CODES) ||
    (onChatGptPlan && status === 403)
  ) {
    return {
      kind: "provider",
      title: "ChatGPT won't run Stella on this account",
      description:
        "ChatGPT says this account or workspace can't use its plan in other apps. Connect a ChatGPT account whose plan includes Codex, or choose another model.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  if (onChatGptPlan && includesAny(normalized, ["model_not_found", "does not exist or you do not have access"])) {
    return {
      kind: "provider",
      title: "This model isn't on your ChatGPT plan",
      description: "ChatGPT doesn't offer the selected model to this account. Choose one of your plan's models.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  if (onChatGptPlan && (status === 401 || includesAny(normalized, CHATGPT_SIGN_IN_REFUSED_MATCHERS))) {
    return {
      kind: "provider",
      title: "Reconnect ChatGPT",
      description: "The ChatGPT sign-in on that computer stopped working. Sign in to ChatGPT there again, or choose another model.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  if (includesAny(normalized, ["claude usage limit reached", "claude ai usage limit reached"])) {
    return {
      kind: "limit",
      title: "Claude usage limit reached",
      description:
        "Your Claude plan has reached its usage limit. Choose another model or wait for it to reset.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  if (includesAny(normalized, PROVIDER_LIMIT_MATCHERS)) {
    return {
      kind: "limit",
      title: "Your model provider's limit was reached",
      description:
        "The selected model's provider says your plan, quota or credits ran out. Choose another model to continue.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  if (includesAny(normalized, MODEL_RESTRICTION_MATCHERS)) {
    return {
      kind: "provider",
      title: "Model unavailable",
      description:
        "Stella couldn't use the selected model with its provider. Choose another model to continue.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  if (includesAny(normalized, RATE_LIMIT_MATCHERS) || status === 429) {
    return {
      kind: "limit",
      title: "Model usage limit reached",
      description:
        "This model has reached a temporary usage limit. Choose another model or try again shortly.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  if (includesAny(normalized, SIGN_IN_MATCHERS) || status === 401) {
    return {
      kind: "sign-in",
      title: "Sign in to keep using Stella",
      description: "Stella needs you to sign in again before continuing.",
    };
  }
  if (includesAny(normalized, PROVIDER_MATCHERS) || status === 403) {
    return {
      kind: "provider",
      title: "Provider access needed",
      description:
        "Reconnect the selected provider or choose another model to continue.",
      action: CHOOSE_MODEL_ACTION,
    };
  }
  return null;
}

/** An error's text, marked when Stella's own backend refused it with its `usage_limit` code. */
export const composerNoticeTextOf = (error: unknown): string => {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : null;
  return code === STELLA_USAGE_LIMIT_CODE ? (stellaRefusalText(code, message) ?? message) : message;
};

export function showComposerNoticeForError(
  error: unknown,
  conversationId: string | null | undefined,
): boolean {
  const message = composerNoticeTextOf(error);
  const copy = classifyComposerNotice(message);
  if (!copy) return false;
  showComposerNotice({ ...copy, conversationId: conversationId ?? null });
  return true;
}
