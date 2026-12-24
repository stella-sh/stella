import type { ChatContext } from "@/shared/types/desktop";
import { flushViewState, viewAtom } from "@/platform/view-state/view-state";
import { setDraftHold } from "@/platform/view-state/write-sent";
import { registerHibernateHold, takeHibernateCarry } from "@stella/node-shared/shared/hibernate-holds";

export type TabComposerMemory = {
  message: string;
  chatContext: ChatContext | null;
  selectedText: string | null;
};

type TabComposerText = Pick<TabComposerMemory, "message" | "selectedText">;

const MAX_RETAINED_TABS = 20;
const DRAFT_PERSIST_DEBOUNCE_MS = 450;
const DRAFT_PERSIST_MAX_WAIT_MS = 1_500;

const texts = viewAtom<Record<string, TabComposerText>>("composer.tabs", {});
const pendingEdits = new Map<string, TabComposerText | null>();
/** By chat, the texts sent from it that aren't saved as messages yet, by message id. Until they are, that chat's edits
 *  wait and its saved draft is the oldest of these texts. */
const held = new Map<string, Map<string, TabComposerText | null>>();

const HIBERNATE_KEY = "composer-tabs";
const SHARED = Symbol.for("stella.ui.composer-tab-contexts");
type Shared = { contexts: Map<string, ChatContext | null>; dropHold?: () => void };
const shared = (() => {
  const scope = globalThis as unknown as Record<symbol, Shared | undefined>;
  const known = scope[SHARED];
  if (known) return known;
  const fresh: Shared = { contexts: new Map() };
  const carried = takeHibernateCarry(HIBERNATE_KEY);
  if (carried && typeof carried === "object") {
    for (const [id, context] of Object.entries(carried as Record<string, ChatContext>)) fresh.contexts.set(id, context);
  }
  scope[SHARED] = fresh;
  return fresh;
})();
const contexts = shared.contexts;
shared.dropHold?.();
shared.dropHold = registerHibernateHold({
  key: HIBERNATE_KEY,
  blocker: () => (pendingEdits.size > 0 ? "draft not saved yet" : null),
  carry: () => {
    const kept = Object.fromEntries([...contexts].filter(([, context]) => context !== null));
    return Object.keys(kept).length ? kept : undefined;
  },
});
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let takeCleanupQueued = false;
let dirtySince = 0;
let writingAtom = false;

const cancelPendingTimer = () => {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  dirtySince = 0;
};

const discardPending = () => {
  cancelPendingTimer();
  pendingEdits.clear();
  held.clear();
  takeCleanupQueued = false;
};

texts.subscribe(() => {
  if (writingAtom) return;
  if (Object.keys(texts.get()).length === 0) {
    discardPending();
    contexts.clear();
  }
});

const getEffectiveText = (conversationId: string): TabComposerText | undefined => {
  if (pendingEdits.has(conversationId)) {
    return pendingEdits.get(conversationId) ?? undefined;
  }
  return texts.get()[conversationId];
};

const flushPending = (flushDisk = false) => {
  cancelPendingTimer();
  takeCleanupQueued = false;
  const edits = Array.from(pendingEdits.entries()).filter(([id]) => !held.has(id));
  for (const [id] of edits) pendingEdits.delete(id);
  for (const [id, sent] of held) edits.push([id, sent.values().next().value ?? null]);
  if (edits.length > 0) {
    writingAtom = true;
    try {
      texts.set((known) => {
        const merged = new Map<string, TabComposerText>(Object.entries(known));
        for (const [id, entry] of edits) {
          merged.delete(id);
          if (entry !== null) {
            merged.set(id, entry);
          }
        }
        while (merged.size > MAX_RETAINED_TABS) {
          const oldest = merged.keys().next().value;
          if (oldest === undefined) break;
          merged.delete(oldest);
          contexts.delete(oldest);
        }
        return Object.fromEntries(merged);
      });
    } finally {
      writingAtom = false;
    }
    const kept = texts.get();
    for (const id of contexts.keys()) {
      if (!(id in kept) && !held.has(id)) contexts.delete(id);
    }
  }
  if (flushDisk) flushViewState();
};

const scheduleDraftCommit = () => {
  const now = Date.now();
  if (dirtySince === 0) dirtySince = now;
  if (persistTimer !== null) clearTimeout(persistTimer);
  const remainingMaxWait = Math.max(0, DRAFT_PERSIST_MAX_WAIT_MS - (now - dirtySince));
  const delay = Math.min(DRAFT_PERSIST_DEBOUNCE_MS, remainingMaxWait);
  persistTimer = setTimeout(() => flushPending(true), delay);
};

const scheduleTakeCleanup = () => {
  if (takeCleanupQueued) return;
  takeCleanupQueued = true;
  queueMicrotask(() => {
    takeCleanupQueued = false;
    let hasTombstone = false;
    for (const value of pendingEdits.values()) {
      if (value === null) {
        hasTombstone = true;
        break;
      }
    }
    if (hasTombstone) flushPending(false);
  });
};

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => flushPending(true), { capture: true });
  window.addEventListener("beforeunload", () => flushPending(true));
  window.addEventListener("blur", () => flushPending(true));
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushPending(true);
    });
  }
}

setDraftHold({
  hold: (conversationId, messageId) => {
    const sent = held.get(conversationId) ?? new Map<string, TabComposerText | null>();
    held.set(conversationId, sent.set(messageId, getEffectiveText(conversationId) ?? null));
    flushPending(false);
  },
  release: (conversationId, messageId) => {
    const sent = held.get(conversationId);
    if (!sent?.delete(messageId)) return;
    if (sent.size === 0) held.delete(conversationId);
    flushPending(false);
  },
  flush: () => flushPending(true),
});

export const composerTabMemory = {
  get(conversationId: string): TabComposerMemory | undefined {
    const text = getEffectiveText(conversationId);
    return text
      ? { ...text, chatContext: contexts.get(conversationId) ?? null }
      : undefined;
  },
  set(conversationId: string, memory: TabComposerMemory) {
    const { chatContext, ...text } = memory;
    pendingEdits.set(conversationId, text);
    contexts.set(conversationId, chatContext);
    flushPending(false);
  },
  keepText(conversationId: string, message: string) {
    const effective = getEffectiveText(conversationId);
    const persisted = texts.get()[conversationId];
    if (!message) {
      if (effective && !effective.selectedText) {
        pendingEdits.set(conversationId, null);
        contexts.delete(conversationId);
        flushPending(false);
      } else if (effective?.message) {
        pendingEdits.set(conversationId, { ...effective, message: "" });
        flushPending(false);
      } else if (pendingEdits.get(conversationId) === null) {
        flushPending(false);
      }
      return;
    }
    const next: TabComposerText = {
      message,
      selectedText: effective?.selectedText ?? null,
    };
    if (
      persisted &&
      persisted.message === next.message &&
      persisted.selectedText === next.selectedText
    ) {
      pendingEdits.delete(conversationId);
      if (pendingEdits.size === 0) cancelPendingTimer();
      return;
    }
    if (pendingEdits.get(conversationId) === null && persisted?.message === next.message) {
      pendingEdits.set(conversationId, next);
      flushPending(false);
      return;
    }
    if (
      effective &&
      effective.message === next.message &&
      effective.selectedText === next.selectedText
    ) {
      return;
    }
    pendingEdits.set(conversationId, next);
    scheduleDraftCommit();
  },
  entries(): Array<[string, TabComposerMemory]> {
    const ids = new Set([...Object.keys(texts.get()), ...pendingEdits.keys()]);
    const kept: Array<[string, TabComposerMemory]> = [];
    for (const id of ids) {
      const memory = composerTabMemory.get(id);
      if (memory) kept.push([id, memory]);
    }
    return kept;
  },
  take(conversationId: string): TabComposerMemory | undefined {
    const text = getEffectiveText(conversationId);
    if (!text) return undefined;
    const memory: TabComposerMemory = {
      ...text,
      chatContext: contexts.get(conversationId) ?? null,
    };
    contexts.delete(conversationId);
    // Defer tombstone flush to a microtask so the synchronous `take()` + `keepText()` sequence on
    // tab activation never creates a transient window where a previously persisted draft is erased.
    pendingEdits.set(conversationId, null);
    scheduleTakeCleanup();
    return memory;
  },
  flush() {
    flushPending(true);
  },
  clear() {
    discardPending();
    contexts.clear();
    writingAtom = true;
    try {
      texts.set({});
    } finally {
      writingAtom = false;
    }
  },
};
