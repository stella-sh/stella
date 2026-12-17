import { classifyStellaProviderError } from "@/features/chat/streaming/stella-provider-error-classifier";
import { dismissComposerNotice, presentComposerNotice } from "@/features/chat/composer-notice-store";
import { openConnectPlan } from "@/features/chat/connect-plan/connect-plan";
import { translateNow } from "@/shared/i18n/active-translator";
import { detectLlmRouteFailureKind } from "@stella/contracts/llm-route-failure";
import { openSignInDialogFrom } from "@/global/auth/sign-in-from";

const HELD_SEND_NOTICE_ID = "held-send";

type HeldSend = {
  conversationId: string | null;
  retry: () => Promise<boolean>;
  draft?: string;
  message?: StagedSend["message"];
};

type StagedSend = {
  v: 1;
  at: number;
  message: { text: string; selectedText: string | null };
};
const STAGED_KEY = "stella.heldSend.staged";
const STAGED_TTL_MS = 15 * 60_000;

let held: HeldSend | null = null;
let generation = 0;
let retrying = false;
let quietMisses = false;
let tries = 0;
// Right after a start or a sign-in the runtime can still be learning of the account: the first retries say nothing.
const SETTLING_TRIES = 3;

export const needsEngineToSend = (reason: string | null | undefined): boolean => {
  const classification = classifyStellaProviderError(reason);
  return (
    classification.kind === "sign-in-required" ||
    detectLlmRouteFailureKind(classification.message) === "no-stella-route"
  );
};

export const holdSend = (send: HeldSend): void => {
  held = send;
  dropStagedSend();
};

export const clearHeldSend = (conversationId?: string | null): void => {
  if (!held) return;
  if (conversationId !== undefined && held.conversationId !== conversationId) return;
  held = null;
};

const sessionStore = (): Storage | null => {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
};

const dropStagedSend = (): void => {
  try {
    sessionStore()?.removeItem(STAGED_KEY);
  } catch {
    // Storage refused: nothing was staged there.
  }
};

export const cancelHeldSend = (): void => {
  held = null;
  generation += 1;
  dropStagedSend();
  dismissComposerNotice(HELD_SEND_NOTICE_ID);
};

export const heldSendDraftChanged = (conversationId: string | null, text: string): boolean => {
  if (!held || held.draft === undefined) return false;
  if (held.conversationId !== null && held.conversationId !== conversationId) return false;
  return text.trim() !== held.draft.trim();
};

export const stageHeldSendForRedirect = (): void => {
  if (!held?.message) return;
  const staged: StagedSend = { v: 1, at: Date.now(), message: held.message };
  try {
    sessionStore()?.setItem(STAGED_KEY, JSON.stringify(staged));
  } catch {
    // Storage full or refused: the message stays in the composer for the person to send again.
  }
};

export const takeStagedSend = (): StagedSend["message"] | null => {
  const store = sessionStore();
  let raw: string | null = null;
  try {
    raw = store?.getItem(STAGED_KEY) ?? null;
  } catch {
    return null;
  }
  if (!raw) return null;
  dropStagedSend();
  try {
    const staged = JSON.parse(raw) as Partial<StagedSend>;
    const message = staged.message;
    if (
      staged.v !== 1 ||
      typeof staged.at !== "number" ||
      Date.now() - staged.at > STAGED_TTL_MS ||
      staged.at > Date.now() + 60_000 ||
      !message ||
      typeof message.text !== "string" ||
      !message.text.trim() ||
      (message.selectedText !== null && typeof message.selectedText !== "string")
    ) {
      return null;
    }
    return { text: message.text, selectedText: message.selectedText };
  } catch {
    return null;
  }
};

export const isRetryingHeldSend = (): boolean => quietMisses;

export const hasHeldSend = (): boolean => held !== null || retrying;

export const heldSendSettling = (): boolean => !retrying || (quietMisses && tries <= SETTLING_TRIES);

export const retryHeldSend = async ({ attempts = 1, spacingMs = 1500 } = {}): Promise<void> => {
  if (!held || retrying) return;
  retrying = true;
  try {
    for (let attempt = 0; attempt < attempts && held; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, spacingMs));
      const current: HeldSend | null = held;
      if (!current) return;
      const heldGeneration = generation;
      held = null;
      quietMisses = attempt < attempts - 1;
      tries = attempt + 1;
      if (await current.retry()) {
        dropStagedSend();
        return;
      }
      if (!held && generation === heldGeneration) held = current;
    }
  } finally {
    retrying = false;
    quietMisses = false;
  }
};

export const openSignInDialog = (): void => openSignInDialogFrom("trial_used");

const openEnginePicker = (conversationId: string | null) => {
  openConnectPlan({
    conversationId,
    reason: "no-engine",
    description: translateNow("chat.connectPlan.chooseBody"),
    resend: () => void retryHeldSend({ attempts: 3 }),
  });
};

export const presentHeldSendNotice = (conversationId: string | null, { signedOutWebsite = false } = {}): void => {
  presentComposerNotice({
    id: HELD_SEND_NOTICE_ID,
    conversationId,
    kind: "sign-in",
    onClose: cancelHeldSend,
    title: translateNow(signedOutWebsite ? "chat.signedOutWeb.lead" : "chat.heldSend.title"),
    description: translateNow("chat.heldSend.description"),
    action: { label: translateNow("chat.heldSend.signIn"), onClick: openSignInDialog },
    ...(signedOutWebsite
      ? {}
      : {
          secondaryAction: {
            label: translateNow("chat.connectPlan.pillAction"),
            onClick: () => openEnginePicker(conversationId),
          },
        }),
  });
};

export const dismissHeldSendNotice = (): void => dismissComposerNotice(HELD_SEND_NOTICE_ID);
