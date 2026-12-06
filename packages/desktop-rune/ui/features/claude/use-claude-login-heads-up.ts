import { useEffect, useState } from "react";
import { CLAUDE_LOGIN_WARN_BEFORE_MS } from "@stella/contracts/claude-local-accounts";
import type { EngineSettings } from "@stella/contracts/backend/engines";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { useCloudEngines } from "@/features/cloud/cloud-engines-api";
import {
  dismissComposerNotice,
  presentComposerNotice,
  type ComposerNoticeInput,
} from "@/features/chat/composer-notice-store";
import { withdrawNotification } from "@/features/notifications/notification-store";
import { getCachedDateTimeFormat } from "@/app/usage/format";
import { useLocale, useT } from "@/shared/i18n";
import { uiState } from "@/platform/ui-state";
import { useAccountPrompt, writeAccountPromptAnswer } from "@/platform/account-prompts/account-prompts";
import { useClaudeLocalAccounts } from "./use-claude-local-accounts";

const NOTICE_ID = "claude-login-heads-up";
let shownInBell: string | null = null;

const withdrawHeadsUp = () => {
  if (shownInBell) withdrawNotification(shownInBell);
  shownInBell = null;
};
const DISMISSED_KEY = "stella.claudeLogin.headsUpDismissed";

type Attention = {
  state: "ending" | "ended" | "unreachable";
  place: "local" | "cloud";
  id: string;
  email?: string;
  expiresAt?: number;
};

const cloudAttention = (settings: EngineSettings | undefined, now: number): Attention | undefined => {
  if (settings?.selection?.engine !== "anthropic") return undefined;
  const inUse = settings.claude?.places.find((place) => place.kind === "cloud")?.inUse;
  if (!inUse) return undefined;
  const connection = settings.connections.find(
    (entry) => entry.provider === "anthropic" && entry.accountId === inUse.accountId,
  );
  const place = connection?.places?.find((entry) => entry.kind === "cloud");
  if (!place || place.kind !== "cloud") return undefined;
  const email = inUse.email ?? connection?.email;
  const base = { place: "cloud" as const, id: inUse.accountId, ...(email ? { email } : {}) };
  if (place.loginEnded || (place.loginEndsAt !== undefined && place.loginEndsAt <= now)) {
    return { ...base, state: "ended", ...(place.loginEndsAt ? { expiresAt: place.loginEndsAt } : {}) };
  }
  if (place.loginEndsAt !== undefined && place.loginEndsAt - now <= CLAUDE_LOGIN_WARN_BEFORE_MS) {
    return { ...base, state: "ending", expiresAt: place.loginEndsAt };
  }
  return undefined;
};

const CLAUDE_EXPIRY_DATE_OPTS: Intl.DateTimeFormatOptions = {
  weekday: "long",
  month: "long",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
};

const hasUnexpiredCloudClaudeEnd = (settings: EngineSettings | undefined): boolean => {
  if (settings?.selection?.engine !== "anthropic") return false;
  const inUse = settings.claude?.places.find((place) => place.kind === "cloud")?.inUse;
  if (!inUse) return false;
  const connection = settings.connections.find(
    (entry) => entry.provider === "anthropic" && entry.accountId === inUse.accountId,
  );
  const place = connection?.places?.find((entry) => entry.kind === "cloud");
  if (!place || place.kind !== "cloud") return false;
  return !place.loginEnded && place.loginEndsAt !== undefined;
};

export function useClaudeLoginHeadsUp(): void {
  const t = useT();
  const locale = useLocale();
  const local = useClaudeLocalAccounts();
  const usesClaude = useEngineUsesClaude();
  const { isAuthenticated } = useAuthState();
  const cloud = useCloudEngines(isAuthenticated);
  const needsClock = isAuthenticated && hasUnexpiredCloudClaudeEnd(cloud);
  const now = useMinuteClock(needsClock);
  const localAttention: Attention | undefined =
    local.attention && (usesClaude || Boolean(local.chosenEmail))
      ? {
          state: local.attention.state,
          place: "local",
          id: local.attention.configId,
          ...(local.attention.email ? { email: local.attention.email } : {}),
          ...(local.attention.expiresAt !== undefined ? { expiresAt: local.attention.expiresAt } : {}),
        }
      : undefined;
  const current = localAttention ?? cloudAttention(cloud, now);
  const attentionJson = current ? JSON.stringify(current) : "";
  // A cloud login's heads-up is about the account, so dismissing it on one device dismisses it on all of them.
  const keptHere = uiState.getItem(DISMISSED_KEY);
  const cloudPrompt = useAccountPrompt("claude-cloud-login-heads-up", keptHere?.startsWith("cloud:") ? keptHere : null);
  const cloudDismissed = cloudPrompt.record === undefined ? undefined : (cloudPrompt.record?.answer ?? null);

  useEffect(() => {
    const attention = attentionJson ? (JSON.parse(attentionJson) as Attention) : undefined;
    const key = attention
      ? `${attention.place === "cloud" ? "cloud:" : ""}${attention.state}:${attention.id}:${attention.expiresAt ?? ""}`
      : "";
    if (!attention || uiState.getItem(DISMISSED_KEY) === key || (attention.place === "cloud" && cloudDismissed === key)) {
      withdrawHeadsUp();
      dismissComposerNotice(NOTICE_ID);
      return;
    }
    if (attention.place === "cloud" && cloudDismissed === undefined) return;
    const email = attention.email;
    const date =
      attention.expiresAt !== undefined
        ? getCachedDateTimeFormat(locale, "claude:expiry", CLAUDE_EXPIRY_DATE_OPTS).format(attention.expiresAt)
        : "";
    const cloudPlace = attention.place === "cloud";
    const bellId = `${NOTICE_ID}:${key}`;
    if (shownInBell !== bellId) withdrawHeadsUp();
    if (attention.state === "unreachable") {
      const title = t("claudeLogin.keychainTitle");
      const description = t("claudeLogin.keychainDescription");
      presentComposerNotice({
        id: NOTICE_ID,
        conversationId: null,
        kind: "sign-in",
        title,
        description,
        claudeSignIn: { dismissKey: key },
      });
      return;
    }
    const notice = {
      id: NOTICE_ID,
      conversationId: null,
      kind: "sign-in",
      title: cloudPlace
        ? attention.state === "ending"
          ? t("claudeLogin.cloudEndingTitle")
          : t("claudeLogin.cloudEndedTitle")
        : attention.state === "ending"
          ? t("claudeLogin.endingTitle")
          : t("claudeLogin.endedTitle"),
      description:
        attention.state === "ending"
          ? t("claudeLogin.endingDescription", { date })
          : email
            ? t("claudeLogin.endedDescriptionEmail", { email })
            : t("claudeLogin.endedDescription"),
      claudeSignIn: {
        ...(email ? { email } : {}),
        ...(cloudPlace ? { place: "cloud" as const } : {}),
        dismissKey: key,
      },
    } satisfies ComposerNoticeInput;
    presentComposerNotice(notice);
  }, [attentionJson, locale, t, cloudDismissed]);
}

export const rememberClaudeHeadsUpDismissed = (key: string): void => {
  uiState.setItem(DISMISSED_KEY, key);
  if (key.startsWith("cloud:")) void writeAccountPromptAnswer("claude-cloud-login-heads-up", key).catch(() => undefined);
};

function useMinuteClock(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [enabled]);
  return now;
}

function useEngineUsesClaude(): boolean {
  const [value, setValue] = useState(false);
  useEffect(() => {
    let live = true;
    const read = () =>
      void window.desktop?.system
        ?.getLocalModelPreferences?.()
        .then((preferences) => {
          if (live) setValue(preferences?.agentRuntimeEngine === "claude_code_local");
        })
        .catch(() => undefined);
    read();
    window.addEventListener("stella:local-model-preferences-changed", read);
    return () => {
      live = false;
      window.removeEventListener("stella:local-model-preferences-changed", read);
    };
  }, []);
  return value;
}
