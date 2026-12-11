import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_CODEX_MODEL } from "@stella/contracts/agent-engine";
import { isEngineConnectionUsable } from "@stella/contracts/backend/engines";
import { isPaidBillingPlan, PAID_BILLING_PLANS, PLAN_CATALOG, type PaidBillingPlan } from "@stella/contracts/billing-plans";
import { DEFAULT_REASONING_EFFORT } from "@stella/contracts/reasoning-effort";
import type { MessageRecord } from "@stella/contracts/local-chat";
import { showToast } from "@/kit";
import { useLocale, useT } from "@/shared/i18n";
import { ChatMessagesContext } from "@/context/chat-messages-context";
import { useAuthState } from "@/global/auth/BackendAuthProvider";
import { getBillingReturnUrl } from "@/global/billing/billing-return-url";
import { backendClient } from "@/platform/backend/backend-client";
import { isSelfHostedServer } from "@/platform/backend/server-discovery";
import { useBackendValue } from "@/platform/backend/use-backend-view";
import { openExternalUrl } from "@/platform/desktop/open-external";
import type { ComposerNotice } from "@/features/chat/composer-notice-store";
import { useAntigravity } from "@/features/antigravity/use-antigravity";
import { announceChatGptPlanUse, announceChatGptPlanUseOff } from "@/global/chatgpt/ChatGptBrand";
import { useChatGptProfiles } from "@/features/chatgpt/use-chatgpt-profiles";
import { useClaudeInstallThenSignIn } from "@/features/claude/use-claude-cli-install";
import { useClaudeLocalAccounts } from "@/features/claude/use-claude-local-accounts";
import { useClaudeLogin } from "@/features/claude/use-claude-login";
import { cloudEnginesApi, useCloudEngines } from "@/features/cloud/cloud-engines-api";
import { publishCloudExecutionSelection } from "@/features/cloud/cloud-execution-store";
import { cloudSendRecovery } from "@/features/cloud/cloud-send-recovery";
import { useEngineConnect } from "@/features/cloud/use-engine-connect";
import { switchEngine } from "@/global/settings/lib/switch-engine";
import { STELLA_SEND_MESSAGE_EVENT } from "@/shared/lib/stella-send-message";
import { connectPlanChatGptOnly, openOtherModels, openPlans } from "./connect-plan";
import { geminiAssistantModel, routeAssistantToModel } from "./route-assistant";
import { recordAnonymousCount } from "@/features/anonymous-counts/record-anonymous-count";
import type { ConnectPlanOptionId } from "./connect-plan-types";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";
import { hostedModelsNow } from "@/global/billing/hosted-models";
import { offerPersonalSetup, prefetchPersonalSetupStatus } from "@/features/personal-setup/personal-setup";

const K = "chat.connectPlan";

export type { ConnectPlanOptionId } from "./connect-plan-types";

export type ConnectPlanOption = {
  id: ConnectPlanOptionId;
  label: string;
  brand: "openai" | "anthropic" | "antigravity";
  pending: boolean;
  disabled: boolean;
};

export type PaidPlanOffer = {
  id: PaidBillingPlan;
  label: string;
  price: string;
  tagline: string;
  recommended: boolean;
  pending: boolean;
  disabled: boolean;
  start: () => void;
};

export type ConnectPlanFlow =
  | "claude-install"
  | "claude-login"
  | "chatgpt-connect"
  | "gemini"
  | "waiting"
  | null;

type KeptMessage =
  | { kind: "unsent"; clientMsgId: string; text: string }
  | { kind: "text"; text: string };

const lastOwnMessage = (messages: readonly MessageRecord[] | null): KeptMessage | null => {
  if (!messages) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "user_message") continue;
    const text = message.payload?.text;
    if (typeof text !== "string" || !text.trim()) return null;
    return message.payload?.sendFailed
      ? { kind: "unsent", clientMsgId: message._id, text }
      : { kind: "text", text };
  }
  return null;
};

const OPTION_LABELS: Record<ConnectPlanOptionId, string> = { claude: "Claude", chatgpt: "ChatGPT", gemini: "Gemini" };

const sendKept = (kept: KeptMessage, goAhead: string | null): void => {
  if (kept.kind === "unsent") cloudSendRecovery()?.dismiss(kept.clientMsgId);
  const text = kept.kind === "text" && goAhead ? goAhead : kept.text;
  window.dispatchEvent(new CustomEvent(STELLA_SEND_MESSAGE_EVENT, { detail: { text } }));
};

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

export function useConnectPlan({
  notice,
  onDismiss,
}: {
  notice: ComposerNotice;
  onDismiss: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const state = notice.connectPlan!;
  const chatGptOnly = connectPlanChatGptOnly();
  const messages = useContext(ChatMessagesContext);
  const { isAuthenticated } = useAuthState();
  const engines = useCloudEngines(isAuthenticated && chatGptOnly);
  const chatgpt = useChatGptProfiles();
  const claudeLocal = useClaudeLocalAccounts();
  const antigravity = useAntigravity();
  const connect = useEngineConnect();
  const [pending, setPending] = useState<ConnectPlanOptionId | PaidBillingPlan | null>(null);
  const [selectedPaidPlan, setSelectedPaidPlan] = useState<PaidBillingPlan>("plus");
  const [geminiStarted, setGeminiStarted] = useState(false);
  const [checkoutOpened, setCheckoutOpened] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const finished = useRef(false);
  const chosen = useRef<ConnectPlanOptionId | null>(null);

  const billing = useBackendValue("billing.status", checkoutOpened ? {} : "skip");
  const upgraded = Boolean(billing && isPaidBillingPlan(billing.plan));
  const upgradedPlan: PaidBillingPlan = billing && isPaidBillingPlan(billing.plan) ? billing.plan : selectedPaidPlan;

  const kept = useRef<KeptMessage | null | undefined>(undefined);
  if (kept.current === undefined) {
    kept.current =
      state.resend || !(state.reason === "allowance" || (state.reason === "own-ai" && state.entry === "refused"))
        ? null
        : lastOwnMessage(messages);
  }

  const finish = useCallback(
    (doneTitleKey: "connected" | "plusReady", label?: string) => {
      if (finished.current) return;
      finished.current = true;
      if (doneTitleKey === "connected" && chosen.current) {
        recordAnonymousCount({ type: "plan_connected", plan: chosen.current });
      }
      onDismiss();
      const message = kept.current;
      const planLabel = PLAN_CATALOG[upgradedPlan].label;
      const goAhead =
        doneTitleKey === "plusReady"
          ? t(`${K}.continueUpgraded`, { plan: `Stella ${planLabel}` })
          : chosen.current || label
            ? t(`${K}.continue`, { plan: label ?? OPTION_LABELS[chosen.current!] })
            : null;
      if (state.resend) state.resend();
      else if (message) sendKept(message, goAhead);
      const resending = Boolean(state.resend || message);
      // Right after Claude, ChatGPT or Gemini is connected, the card turns into "Have {AI} set up Stella for you" (or
      // offers it once the message being sent has its answer).
      const offered =
        doneTitleKey === "connected" && chosen.current
          ? offerPersonalSetup({ engine: chosen.current, conversationId: notice.conversationId ?? null, sending: resending })
          : false;
      if (offered) return;
      showToast({
        title:
          doneTitleKey === "plusReady"
            ? t(resending ? `${K}.planSending` : `${K}.planReady`, { plan: planLabel })
            : t(resending ? `${K}.sending` : `${K}.connected`),
        variant: "success",
        duration: 4000,
      });
    },
    [notice.conversationId, onDismiss, state, t, upgradedPlan],
  );

  useEffect(() => prefetchPersonalSetupStatus(), []);
  const done = useCallback(() => finish("connected"), [finish]);

  useEffect(() => {
    if (checkoutOpened && upgraded) finish("plusReady");
  }, [checkoutOpened, finish, upgraded]);

  const selectCloudChatGpt = useCallback(async () => {
    const execution = {
      engine: "chatgpt" as const,
      provider: "chatgpt" as const,
      model: DEFAULT_CODEX_MODEL,
      reasoningEffort: engines?.execution.reasoningEffort ?? DEFAULT_REASONING_EFFORT,
    };
    await cloudEnginesApi.setExecution(execution);
    publishCloudExecutionSelection(execution);
  }, [engines?.execution.reasoningEffort]);

  const { reload: reloadClaudeLocal } = claudeLocal;
  const claudeLogin = useClaudeLogin({
    onSignedIn: () => {
      void reloadClaudeLocal();
      void switchEngine("claude_code_local").then((switched) => {
        if (switched) done();
        else setError(t(`${K}.failed`));
      });
    },
  });

  const claudeInstall = useClaudeInstallThenSignIn({
    reload: reloadClaudeLocal,
    signIn: () => void claudeLogin.start({ place: "local", configId: "default" }),
  });
  const { run: installClaude, reset: resetClaudeInstall } = claudeInstall;

  const cloudChatGptConnected = (engines?.connections ?? []).some(
    (row) => row.provider === "chatgpt" && isEngineConnectionUsable(row),
  );

  const geminiModel = geminiAssistantModel(antigravity.status);
  const geminiRunning = antigravity.signIn.state === "running";
  const claudeBusy = claudeLogin.open || claudeInstall.installing;
  const busy =
    pending !== null || claudeBusy || connect.flow !== null || (geminiStarted && geminiRunning);

  const startGemini = useCallback(async () => {
    setGeminiStarted(true);
    // The model follows the plan of the account just signed in (Google's free plan and AI Plus: Hydrogen only).
    const signedIn = await antigravity.start();
    if (signedIn) {
      if (await routeAssistantToModel(geminiAssistantModel(signedIn))) done();
      else setError(t(`${K}.failed`));
    }
  }, [antigravity, done, t]);

  const run = useCallback(
    async (option: ConnectPlanOptionId) => {
      if (busy) return;
      chosen.current = option;
      setError(null);
      resetClaudeInstall();
      if (option === "gemini") {
        if (antigravity.status?.signedIn) {
          if (await routeAssistantToModel(geminiModel)) done();
          else setError(t(`${K}.failed`));
          return;
        }
        await startGemini();
        return;
      }
      if (option === "claude") {
        if (claudeLocal.signedIn) {
          if (await switchEngine("claude_code_local")) done();
          else setError(t(`${K}.failed`));
          return;
        }
        if (claudeLocal.loaded && !claudeLocal.cliInstalled) {
          if (claudeInstall.available) void installClaude();
          else setError(t(`${K}.claudeCliMissing`));
          return;
        }
        void claudeLogin.start({
          place: "local",
          ...(claudeLocal.defaultSignedOut ? { configId: "default" } : {}),
        });
        return;
      }
      setPending("chatgpt");
      try {
        if (chatgpt.available) {
          const profile = chatgpt.usable ? null : await chatgpt.signIn();
          if (!chatgpt.usable && !profile?.planUsage) {
            if (profile) announceChatGptPlanUseOff();
            return;
          }
          if (!chatgpt.usable) announceChatGptPlanUse();
          if (await switchEngine("codex_cli")) done();
          else setError(t(`${K}.failed`));
          return;
        }
        const ready = cloudChatGptConnected || (await connect.start());
        if (!ready) return;
        if (!cloudChatGptConnected) announceChatGptPlanUse();
        await selectCloudChatGpt();
        done();
      } catch (caught) {
        console.warn("[connect-plan] ChatGPT connect failed", caught);
        setError(t(`${K}.failed`));
      } finally {
        setPending(null);
      }
    },
    [
      antigravity.status?.signedIn,
      busy,
      chatgpt,
      claudeInstall.available,
      claudeLocal.cliInstalled,
      claudeLocal.defaultSignedOut,
      claudeLocal.loaded,
      claudeLocal.signedIn,
      claudeLogin,
      cloudChatGptConnected,
      connect,
      done,
      geminiModel,
      installClaude,
      resetClaudeInstall,
      selectCloudChatGpt,
      startGemini,
      t,
    ],
  );

  const autoRan = useRef(false);
  const autoRun = state.autoRun;
  const autoReady =
    autoRun === "claude"
      ? claudeLocal.loaded
      : autoRun === "chatgpt"
        ? !chatgpt.available || chatgpt.loaded
        : antigravity.status !== null;
  useEffect(() => {
    if (!autoRun || autoRan.current || !autoReady) return;
    autoRan.current = true;
    void run(autoRun);
  }, [autoReady, autoRun, run]);

  const cancel = useCallback(() => {
    claudeLogin.cancel();
    if (geminiStarted && geminiRunning) antigravity.cancel();
    if (pending === "chatgpt") {
      if (chatgpt.available) chatgpt.cancelSignIn();
      else connect.cancel();
    }
  }, [antigravity, chatgpt, claudeLogin, connect, geminiRunning, geminiStarted, pending]);

  const close = useCallback(() => {
    cancel();
    onDismiss();
  }, [cancel, onDismiss]);

  const options = useMemo<ConnectPlanOption[]>(() => {
    const entry = (
      id: ConnectPlanOptionId,
      label: string,
      brand: ConnectPlanOption["brand"],
      isPending: boolean,
    ): ConnectPlanOption => ({ id, label, brand, pending: isPending, disabled: busy && !isPending });
    if (chatGptOnly) {
      return [entry("chatgpt", t(`${K}.connectChatGpt`), "openai", pending === "chatgpt" || connect.flow !== null)];
    }
    return [
      entry("chatgpt", "ChatGPT", "openai", pending === "chatgpt"),
      entry("claude", "Claude", "anthropic", claudeBusy),
      ...(antigravity.available
        ? [entry("gemini", "Gemini", "antigravity", geminiStarted && geminiRunning)]
        : []),
    ];
  }, [antigravity.available, busy, chatGptOnly, claudeBusy, connect.flow, geminiRunning, geminiStarted, pending, t]);

  const flow: ConnectPlanFlow =
    claudeInstall.state.status === "installing" || claudeInstall.state.status === "error"
      ? "claude-install"
      : claudeLogin.open
        ? "claude-login"
        : connect.flow
          ? "chatgpt-connect"
          : geminiStarted && antigravity.signIn.state !== "idle"
            ? "gemini"
            : pending === "chatgpt"
              ? "waiting"
              : null;

  const formatMonthlyPrice = useCallback(
    (id: PaidBillingPlan) =>
      new Intl.NumberFormat(locale, {
        style: "currency",
        currency: PLAN_CATALOG[id].currency.toUpperCase(),
        maximumFractionDigits: 0,
      }).format(PLAN_CATALOG[id].monthlyPriceCents / 100),
    [locale],
  );

  const startPaidPlan = useCallback(
    async (planId: PaidBillingPlan) => {
      if (busy) return;
      setError(null);
      setPending(planId);
      setSelectedPaidPlan(planId);
      try {
        const session = await backendClient.call("billing.checkout", {
          plan: planId,
          returnUrl: await getBillingReturnUrl(),
        });
        openExternalUrl(session.url);
        setCheckoutOpened(true);
      } catch (caught) {
        setError(errorText(caught, t("billing.v3.notice.checkoutFailed")));
      } finally {
        setPending(null);
      }
    },
    [busy, t],
  );

  // Stella's models aren't sold any more: a model allowance that ran out is answered with the person's own AI, never
  // a plan. (Stella Cloud is for what runs on Stella's servers, not models.)
  const leadWithPaidPlans = false;

  const paidPlans = useMemo<PaidPlanOffer[]>(() => {
    if (!leadWithPaidPlans) return [];
    return PAID_BILLING_PLANS.map((id) => ({
      id,
      label: PLAN_CATALOG[id].label,
      price: t("billing.v3.plan.perMonth", { price: formatMonthlyPrice(id) }),
      tagline: t(`billing.v3.tagline.${id}`),
      recommended: id === "pro",
      pending: pending === id,
      disabled: busy && pending !== id,
      start: () => void startPaidPlan(id),
    }));
  }, [busy, formatMonthlyPrice, leadWithPaidPlans, pending, startPaidPlan, t]);

  const stella =
    !leadWithPaidPlans && !isSelfHostedServer() && hostedModelsNow() === true
      ? {
          label: "Stella",
          open: () => {
            close();
            if (isAuthenticated) {
              openPlans();
              return;
            }
            openSignInDialogFrom("connect_plan");
          },
        }
      : null;

  const connectLead = leadWithPaidPlans
    ? t(chatGptOnly ? `${K}.orConnectChatGpt` : `${K}.orConnect`)
    : null;

  const other = chatGptOnly
    ? null
    : {
        label: t(`${K}.otherWays`),
        open: () => {
          close();
          openOtherModels();
        },
      };

  return {
    t,
    connectedWith: (label: string) => finish("connected", label),
    reason: state.reason,
    entry: state.entry ?? null,
    title: notice.title,
    description: notice.description,
    leadWithPaidPlans,
    paidPlans,
    connectLead,
    options,
    run: (id: ConnectPlanOptionId) => void run(id),
    flow,
    claudeInstall,
    installClaude: () => void installClaude(),
    claudeLogin,
    connect,
    antigravity,
    retryGemini: () => void startGemini(),
    cancel,
    close,
    stella,
    other,
    fine: checkoutOpened ? t("billing.v3.notice.checkoutOpened") : null,
    waiting: t(`${K}.waiting`),
    error,
  };
}

