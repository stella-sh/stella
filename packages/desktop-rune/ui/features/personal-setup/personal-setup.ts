// "Have Claude / ChatGPT / Gemini set up Stella for you" in the interface: when to offer it (right after an AI is
// connected, while Stella's memory is still empty, on a computer, not beside a catalog App), the card's notice, and the
// suggestions that wait as starter chips above an empty chat until used.
import { useEffect, useSyncExternalStore } from "react";
import type { MessageRecord } from "@stella/contracts/local-chat";
import type {
  PersonalSetupDeckItem,
  PersonalSetupEngine,
  PersonalSetupFound,
  PersonalSetupResult,
  PersonalSetupStatus,
} from "@stella/contracts/personal-setup";
import { PERSONAL_SETUP_ENGINE_LABEL } from "@stella/contracts/personal-setup";
import {
  dismissComposerNotice,
  presentComposerNotice,
} from "@/features/chat/composer-notice-store";
import { platformCapabilities } from "@/platform/capabilities";
import { uiState } from "@/platform/ui-state";
import { translateNow } from "@/shared/i18n/active-translator";

export const PERSONAL_SETUP_NOTICE_ID = "personal-setup";
const OFFERED_KEY = "stella.personalSetup.offered";
const DECK_KEY = "stella.personalSetup.deck";

let status: PersonalSetupStatus | null = null;
let statusLoading: Promise<void> | null = null;

/** Reads whether the setup can be offered on this computer, ahead of the connect finishing (so the card changes in place). */
export const prefetchPersonalSetupStatus = (): void => {
  if (!platformCapabilities.localFiles || statusLoading) return;
  const api = window.desktop?.personalSetup;
  if (!api) return;
  statusLoading = api
    .status()
    .then((value) => {
      status = value;
    })
    .catch(() => {
      status = null;
    })
    .finally(() => {
      statusLoading = null;
    });
};

export const personalSetupAiHistory = (): boolean => status?.aiHistory ?? false;

const besideCatalogApp = (): boolean => {
  try {
    return Boolean(window.desktop?.catalog?.current?.());
  } catch {
    return false;
  }
};

const offerable = (): boolean =>
  platformCapabilities.localFiles &&
  status?.eligible === true &&
  !uiState.getItem(OFFERED_KEY) &&
  !besideCatalogApp();

const present = (
  engine: PersonalSetupEngine,
  conversationId: string | null,
): void => {
  uiState.setItem(OFFERED_KEY, "1");
  updatePersonalSetupCard(INITIAL_CARD);
  status = status ? { ...status, eligible: false } : status;
  const ai = PERSONAL_SETUP_ENGINE_LABEL[engine];
  presentComposerNotice({
    id: PERSONAL_SETUP_NOTICE_ID,
    conversationId,
    kind: "setup",
    title: translateNow("chat.personalSetup.title", { ai }),
    personalSetup: { engine },
  });
};

let afterReply: {
  engine: PersonalSetupEngine;
  conversationId: string | null;
} | null = null;
const afterReplyListeners = new Set<() => void>();
const afterReplySnapshot = () => afterReply;
const subscribeAfterReply = (listener: () => void) => {
  afterReplyListeners.add(listener);
  return () => afterReplyListeners.delete(listener);
};

/**
 * Called as a connect finishes. With nothing waiting to send, the card turns into the setup offer right away (true:
 * no "Connected" toast needed); with the person's own message being sent, the offer waits until Stella has answered it.
 */
export const offerPersonalSetup = (input: {
  engine: PersonalSetupEngine;
  conversationId: string | null;
  sending: boolean;
}): boolean => {
  if (!offerable()) return false;
  if (input.sending) {
    afterReply = { engine: input.engine, conversationId: input.conversationId };
    for (const listener of [...afterReplyListeners]) listener();
    return false;
  }
  present(input.engine, input.conversationId);
  return true;
};

/** Offers a waiting setup once the reply to the message that was being sent has landed. */
export function usePersonalSetupAfterReply({
  messages,
  replying,
}: {
  messages: readonly MessageRecord[];
  replying: boolean;
}) {
  const waiting = useSyncExternalStore(
    subscribeAfterReply,
    afterReplySnapshot,
    afterReplySnapshot,
  );
  const last = messages[messages.length - 1];
  const answered =
    !replying &&
    last?.type === "assistant_message" &&
    messages.some((message) => message.type === "user_message");
  useEffect(() => {
    if (!waiting || !answered) return;
    const timer = setTimeout(() => {
      if (afterReply !== waiting) return;
      afterReply = null;
      present(waiting.engine, waiting.conversationId);
    }, 1_200);
    return () => clearTimeout(timer);
  }, [answered, waiting]);
}

export const dismissPersonalSetup = (): void =>
  dismissComposerNotice(PERSONAL_SETUP_NOTICE_ID);

// The deck: Apps and the change to Stella the person didn't use yet, shown as starter chips over an empty chat.
const deckListeners = new Set<() => void>();
let deckCache: { raw: string | null; items: PersonalSetupDeckItem[] } | null =
  null;

const readDeck = (): PersonalSetupDeckItem[] => {
  const raw = uiState.getItem(DECK_KEY);
  if (deckCache && deckCache.raw === raw) return deckCache.items;
  let items: PersonalSetupDeckItem[] = [];
  try {
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (Array.isArray(parsed)) {
      items = parsed.filter(
        (item): item is PersonalSetupDeckItem =>
          !!item &&
          typeof item === "object" &&
          typeof (item as PersonalSetupDeckItem).id === "string" &&
          typeof (item as PersonalSetupDeckItem).title === "string" &&
          typeof (item as PersonalSetupDeckItem).prompt === "string",
      );
    }
  } catch {
    items = [];
  }
  deckCache = { raw, items };
  return items;
};

const writeDeck = (items: PersonalSetupDeckItem[]): void => {
  if (items.length) uiState.setItem(DECK_KEY, JSON.stringify(items));
  else uiState.removeItem(DECK_KEY);
  for (const listener of [...deckListeners]) listener();
};

export const setPersonalSetupDeck = (items: PersonalSetupDeckItem[]): void =>
  writeDeck(items);

export const takePersonalSetupItem = (id: string): void =>
  writeDeck(readDeck().filter((item) => item.id !== id));

export const usePersonalSetupDeck = (): PersonalSetupDeckItem[] =>
  useSyncExternalStore(
    (listener) => {
      deckListeners.add(listener);
      return () => deckListeners.delete(listener);
    },
    readDeck,
    readDeck,
  );

/** Starts what a deck item asks for: a catalog App opens at once, anything else goes to Stella as a message. */
export const runPersonalSetupItem = (
  item: Pick<PersonalSetupDeckItem, "prompt" | "catalogId">,
  send: (text: string) => void,
): void => {
  if (item.catalogId && window.desktop?.catalog?.open) {
    void Promise.resolve(
      window.desktop.catalog.open({ id: item.catalogId }),
    ).then((opened) => {
      if (!opened) send(item.prompt);
    });
    return;
  }
  send(item.prompt);
};

// The card's own state, outside the card: a card that is drawn again (another chat, a reload of the chat column) picks
// up where it was, and a setup still running finishes into it.
export type PersonalSetupPhase =
  | { kind: "invite" }
  | { kind: "looking" }
  | { kind: "asking"; found: PersonalSetupFound }
  | { kind: "done"; result: PersonalSetupResult; saved: string[] }
  | { kind: "failed" };

export type PersonalSetupCardState = {
  phase: PersonalSetupPhase;
  used: readonly string[];
  voice: "default" | "tailored";
};

const INITIAL_CARD: PersonalSetupCardState = {
  phase: { kind: "invite" },
  used: [],
  voice: "default",
};
let card: PersonalSetupCardState = INITIAL_CARD;
const cardListeners = new Set<() => void>();

export const updatePersonalSetupCard = (
  patch: Partial<PersonalSetupCardState>,
): void => {
  card = { ...card, ...patch };
  for (const listener of [...cardListeners]) listener();
};

export const usePersonalSetupCard = (): PersonalSetupCardState =>
  useSyncExternalStore(
    (listener) => {
      cardListeners.add(listener);
      return () => cardListeners.delete(listener);
    },
    () => card,
    () => card,
  );
