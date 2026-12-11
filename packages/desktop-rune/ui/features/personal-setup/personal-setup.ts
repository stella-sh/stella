// "Have Claude / ChatGPT / Gemini set up Stella for you" in the interface: when to offer it (right after an AI is
// connected, while Stella's memory is still empty, on a computer, not beside a catalog App), its place in the chat, and
// the suggestions that wait as starter chips above an empty chat until used.
import { useEffect, useSyncExternalStore } from "react";
import type { MessageRecord } from "@stella/contracts/local-chat";
import type {
  PersonalSetupDeckItem,
  PersonalSetupEngine,
  PersonalSetupResult,
  PersonalSetupStatus,
} from "@stella/contracts/personal-setup";
import {
  PERSONAL_SETUP_ENGINE_LABEL,
  personalSetupDeck,
} from "@stella/contracts/personal-setup";
import { recordAnonymousCount } from "@/features/anonymous-counts/record-anonymous-count";
import { platformCapabilities } from "@/platform/capabilities";
import { uiState } from "@/platform/ui-state";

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
  recordAnonymousCount({ type: "personal_setup", step: "shown", ai: engine });
  status = status ? { ...status, eligible: false } : status;
  writeThread({ conversationId, engine, offerAt: Date.now(), phase: "offer" });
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

// The setup's place in the chat: the offer (a Stella message right after the connect, or after the reply to the
// message that was waiting), then, once the person's AI has looked in the background, the result as a new message
// that walks through one thing at a time. Kept in uiState so a reload or another chat picks it up where it was.
export type PersonalSetupStepKind = "knows" | "look" | "voice" | "app";

export type PersonalSetupThread = {
  conversationId: string | null;
  engine: PersonalSetupEngine;
  /** When the offer joined the chat: it sits among the messages by this time. */
  offerAt: number;
  phase: "offer" | "looking" | "failed" | "result" | "finished";
  resultAt?: number;
  result?: PersonalSetupResult;
  /** What is still in memory of what the setup saved (the person can drop lines). */
  saved?: string[];
  /** Which step of the result is showing. */
  step?: number;
};

const THREAD_KEY = "stella.personalSetup.thread";
const threadListeners = new Set<() => void>();
let threadCache: {
  raw: string | null;
  thread: PersonalSetupThread | null;
} | null = null;

const readThread = (): PersonalSetupThread | null => {
  const raw = uiState.getItem(THREAD_KEY);
  if (threadCache && threadCache.raw === raw) return threadCache.thread;
  let thread: PersonalSetupThread | null = null;
  try {
    const parsed = raw ? (JSON.parse(raw) as PersonalSetupThread) : null;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.offerAt === "number" &&
      typeof parsed.engine === "string"
    )
      thread = parsed;
  } catch {
    thread = null;
  }
  threadCache = { raw, thread };
  return thread;
};

const writeThread = (thread: PersonalSetupThread | null): void => {
  if (thread) uiState.setItem(THREAD_KEY, JSON.stringify(thread));
  else uiState.removeItem(THREAD_KEY);
  for (const listener of [...threadListeners]) listener();
};

export const updatePersonalSetupThread = (
  patch: Partial<PersonalSetupThread>,
): void => {
  const thread = readThread();
  if (thread) writeThread({ ...thread, ...patch });
};

/** The offer is turned down: it leaves the chat. */
export const declinePersonalSetup = (): void => writeThread(null);

export const usePersonalSetupThread = (): PersonalSetupThread | null =>
  useSyncExternalStore(
    (listener) => {
      threadListeners.add(listener);
      return () => threadListeners.delete(listener);
    },
    readThread,
    readThread,
  );

/** The steps of a result, in order, leaving out what the AI had nothing for. */
export const personalSetupSteps = (
  thread: PersonalSetupThread,
): PersonalSetupStepKind[] => {
  const result = thread.result;
  if (!result) return [];
  return [
    ...(result.saved.length ? (["knows"] as const) : []),
    ...(result.look ? (["look"] as const) : []),
    ...(result.voice ? (["voice"] as const) : []),
    ...(result.apps.length ? (["app"] as const) : []),
  ];
};

/** The setup's messages in a chat's timeline, each with the time it sits at among the messages. */
export const personalSetupTimelineParts = (
  thread: PersonalSetupThread | null,
  conversationId: string | null | undefined,
): { id: string; part: "offer" | "result"; at: number }[] => {
  if (
    !thread ||
    (thread.conversationId !== null &&
      conversationId != null &&
      thread.conversationId !== conversationId)
  )
    return [];
  if (thread.phase === "result" || thread.phase === "finished")
    return [
      {
        id: "chat-timeline:personal-setup:result",
        part: "result",
        at: thread.resultAt ?? thread.offerAt,
      },
    ];
  return [
    {
      id: "chat-timeline:personal-setup:offer",
      part: "offer",
      at: thread.offerAt,
    },
  ];
};

let running = false;

const finishPass = (
  thread: PersonalSetupThread,
  result: PersonalSetupResult,
): void => {
  setPersonalSetupDeck(personalSetupDeck(result));
  recordAnonymousCount({
    type: "personal_setup",
    step: "done",
    ai: thread.engine,
  });
  const next: PersonalSetupThread = {
    ...thread,
    phase: "result",
    result,
    saved: result.saved,
    resultAt: Date.now(),
    step: 0,
  };
  writeThread(
    personalSetupSteps(next).length ? next : { ...next, phase: "finished" },
  );
};

/**
 * "Set up with {AI}": the look and the AI's answer run in Stella's main process while the person keeps chatting; the
 * answer joins the chat as a new message when it lands.
 */
export const startPersonalSetup = async (input: {
  language: string;
  lookIds: string[];
}): Promise<void> => {
  const api = window.desktop?.personalSetup;
  const thread = readThread();
  if (!api || !thread || running) return;
  running = true;
  recordAnonymousCount({
    type: "personal_setup",
    step: "started",
    ai: thread.engine,
  });
  writeThread({ ...thread, phase: "looking" });
  const started = performance.now();
  try {
    const found = await api.look();
    const result = await api.suggest({
      engine: thread.engine,
      language: input.language,
      lookIds: input.lookIds,
    });
    console.info(
      `[personal-setup] ${thread.engine}: look ${found.ms} ms, ${PERSONAL_SETUP_ENGINE_LABEL[thread.engine]} ${result.modelMs} ms, total ${Math.round(performance.now() - started)} ms`,
    );
    finishPass(readThread() ?? thread, result);
  } catch (error) {
    console.warn("[personal-setup] failed", error);
    recordAnonymousCount({
      type: "personal_setup",
      step: "failed",
      ai: thread.engine,
    });
    updatePersonalSetupThread({ phase: "failed" });
  } finally {
    running = false;
  }
};

/** A window that opens while a pass is "looking" picks up its answer from Stella's main process, or offers a retry. */
export const resumePersonalSetup = async (): Promise<void> => {
  const api = window.desktop?.personalSetup;
  const thread = readThread();
  if (!api || !thread || thread.phase !== "looking" || running) return;
  running = true;
  try {
    const result = await api.resume();
    const now = readThread();
    if (!now || now.phase !== "looking") return;
    if (result) finishPass(now, result);
    else updatePersonalSetupThread({ phase: "failed" });
  } catch {
    updatePersonalSetupThread({ phase: "failed" });
  } finally {
    running = false;
  }
};
