import type { ChatContext } from "@/shared/types/desktop";
import { flushViewState, viewAtom } from "@/platform/view-state/view-state";

export type TabComposerMemory = {
  message: string;
  chatContext: ChatContext | null;
  selectedText: string | null;
};

type TabComposerText = Pick<TabComposerMemory, "message" | "selectedText">;

const MAX_RETAINED_TABS = 20;
/** Trailing debounce for typing drafts so rapid keystrokes don't serialize and rewrite `ui-state.json` every 200 ms. */
const DRAFT_PERSIST_DEBOUNCE_MS = 450;
/** Upper bound on deferring persistence during continuous non-stop typing so crash loss stays bounded. */
const DRAFT_PERSIST_MAX_WAIT_MS = 1_500;

const texts = viewAtom<Record<string, TabComposerText>>("composer.tabs", {});
const contexts = new Map<string, ChatContext | null>();

/**
 * Per-tab un-flushed mutations (`null` = tombstone) merged onto the live `texts` atom when flushed.
 * Keeping only per-tab deltas (never a stale whole-map snapshot) guarantees:
 * 1. `take()` never deletes a previously saved draft before `keepText()` re-binds it in the same tick.
 * 2. External writes to other tabs are preserved on merge rather than overwritten.
 * 3. External scope resets (`discardViewState()`) immediately drop old-account pending edits.
 */
const pendingEdits = new Map<string, TabComposerText | null>();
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
  takeCleanupQueued = false;
};

texts.subscribe(() => {
  if (writingAtom) return;
  // External `discardViewState()` resets `composer.tabs` to `{}` on account-scope switch: drop any
  // old-account pending mutations immediately so they can never flush into the new scope.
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
  if (pendingEdits.size > 0) {
    const edits = Array.from(pendingEdits.entries());
    pendingEdits.clear();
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
      if (!(id in kept)) contexts.delete(id);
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
    // Flush only pending tombstones left by a standalone `take()` that wasn't followed by `keepText()`/`set()` in the same turn.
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
  // Runs in capture phase and flushes `view-state` explicitly so pending debounced drafts always
  // reach `ui-state.json` before page unload/blur regardless of listener registration order.
  window.addEventListener("pagehide", () => flushPending(true), { capture: true });
  window.addEventListener("beforeunload", () => flushPending(true));
  window.addEventListener("blur", () => flushPending(true));
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushPending(true);
    });
  }
}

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
  /** Keeps the open chat's unsent text, so a draft (or a message held back unsent) survives a restart. */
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
    // If the durable atom already stores this exact draft (e.g. immediately after `take()` restored
    // it on tab open/launch), cancel any pending tombstone without erasing or rewriting disk state.
    if (
      persisted &&
      persisted.message === next.message &&
      persisted.selectedText === next.selectedText
    ) {
      pendingEdits.delete(conversationId);
      if (pendingEdits.size === 0) cancelPendingTimer();
      return;
    }
    // If `take()` consumed `selectedText` while preserving the persisted `message`, replace atomically
    // so the previously persisted message is never transiently removed from durable storage.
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
