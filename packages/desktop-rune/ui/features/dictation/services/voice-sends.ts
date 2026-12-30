import { useSyncExternalStore } from "react";
import { chatHead } from "@stella/contracts/chat-head";
import { serverNow } from "@stella/contracts/server-clock";
import type { EventRecord } from "@stella/contracts/local-chat";
import type { ChatContext } from "@/shared/types/desktop";
import { resolveComposerContextState } from "@/features/chat/composer-context";
import { recordMessageArrival } from "@/features/chat/lib/message-entry-animation-state";
import { sentPlaces } from "@/features/chat/lib/sent-places";
import { piChatLatestEntryId } from "@/features/chat/pi/pi-chat-store";
import { SEND_NOT_SENT } from "@/features/chat/pi/desktop-send-outbox";
import {
  prepareSentContext,
  type SendPreview,
  type SentMessageShown,
} from "@/features/chat/lib/sent-message-content";
import { spokenLayoutText, type SpokenEstimate } from "@stella/contracts/dictation-estimate";

const LAYOUT_OVERESTIMATE = { guessed: 1.2, extraChars: 8 };

const overestimated = (spoken: SpokenEstimate): SpokenEstimate => {
  if (spoken.chars <= 0) return spoken;
  const guessed = Math.max(0, spoken.chars - spoken.heard.length);
  return {
    ...spoken,
    chars: spoken.heard.length + Math.round(guessed * LAYOUT_OVERESTIMATE.guessed) + LAYOUT_OVERESTIMATE.extraChars,
  };
};

export type VoiceSendStatus = "transcribing" | "failed" | "ready" | "sending" | "leaving" | "unsent";

export type VoiceSendDraft = {
  text: string;
  selectedText: string | null;
  chatContext: ChatContext | null;
};

export type VoiceSend = {
  id: string;
  conversationId: string | null;
  status: VoiceSendStatus;
  draft: VoiceSendDraft;
  text: string;
  shape: string;
  sentContext: ChatContext | null;
  shown: SentMessageShown;
  timestamp: number;
  error?: string;
};

export type VoiceSendTarget = {
  deliver: (transcript: string) => void;
  fail: (message: string, retry: (() => Promise<string>) | null) => void;
};

export const VOICE_LEAVE_MS = 360;

export const joinTranscriptOntoBase = (base: string, transcript: string): string => {
  if (!transcript) return base;
  if (!base) return transcript;
  return /\s$/.test(base) ? base + transcript : `${base} ${transcript}`;
};

const entries = new Map<string, VoiceSend>();
const retries = new Map<string, () => Promise<string>>();
const listeners = new Set<() => void>();
let snapshot: readonly VoiceSend[] = [];

const publish = () => {
  snapshot = [...entries.values()];
  for (const listener of listeners) listener();
};

const update = (id: string, patch: Partial<VoiceSend>) => {
  const entry = entries.get(id);
  if (!entry) return;
  entries.set(id, { ...entry, ...patch });
  publish();
};

const hasSomethingBesidesVoice = (draft: VoiceSendDraft) =>
  Boolean(draft.text.trim()) || resolveComposerContextState(draft.chatContext, draft.selectedText).hasSubmittableContext;

const leave = (id: string) => {
  retries.delete(id);
  update(id, { status: "leaving" });
  setTimeout(() => {
    if (entries.get(id)?.status !== "leaving") return;
    entries.delete(id);
    publish();
  }, VOICE_LEAVE_MS);
};

const settle = (id: string, transcript: string) => {
  const entry = entries.get(id);
  if (!entry || (entry.status !== "transcribing" && entry.status !== "failed")) return;
  retries.delete(id);
  const text = joinTranscriptOntoBase(entry.draft.text, transcript.trim());
  if (!transcript.trim() && !hasSomethingBesidesVoice(entry.draft)) {
    leave(id);
    return;
  }
  update(id, { status: "ready", text, error: undefined });
};

export const voiceSends = {
  begin(
    conversationId: string | null,
    draft: VoiceSendDraft,
    spoken: SpokenEstimate | null,
    preview: SendPreview,
  ): { id: string; target: VoiceSendTarget } {
    const id = crypto.randomUUID();
    recordMessageArrival(id);
    if (conversationId) {
      sentPlaces.keep(conversationId, id, {
        sequence: chatHead(conversationId),
        entry: piChatLatestEntryId(conversationId),
      });
    }
    const shape = joinTranscriptOntoBase(draft.text, spoken ? spokenLayoutText(overestimated(spoken)) : "");
    const sentContext = prepareSentContext(draft.chatContext);
    const shown = preview({ text: draft.text, selectedText: draft.selectedText, chatContext: sentContext });
    entries.set(id, {
      id,
      conversationId,
      status: "transcribing",
      draft,
      text: "",
      shape,
      sentContext,
      shown,
      timestamp: serverNow(),
    });
    publish();
    return {
      id,
      target: {
        deliver: (transcript) => settle(id, transcript),
        fail: (message, retry) => {
          const entry = entries.get(id);
          if (!entry || entry.status !== "transcribing") return;
          if (!retry) {
            settle(id, "");
            return;
          }
          retries.set(id, retry);
          update(id, { status: "failed", error: message });
        },
      },
    };
  },

  retry(id: string) {
    const retry = retries.get(id);
    const entry = entries.get(id);
    if (!retry || entry?.status !== "failed") return;
    update(id, { status: "transcribing", error: undefined });
    retry().then(
      (transcript) => settle(id, transcript),
      (error: unknown) => {
        if (entries.get(id)?.status !== "transcribing") return;
        update(id, { status: "failed", error: error instanceof Error ? error.message : String(error) });
      },
    );
  },

  sending(id: string) {
    update(id, { status: "sending" });
  },

  unsent(id: string) {
    if (entries.get(id)?.status === "sending") update(id, { status: "ready" });
  },

  unsend(entry: VoiceSend, reason: string) {
    retries.delete(entry.id);
    entries.set(entry.id, { ...entry, status: "unsent", error: reason });
    publish();
  },

  resend(id: string) {
    if (entries.get(id)?.status === "unsent") update(id, { status: "ready", error: undefined });
  },

  remove(id: string) {
    retries.delete(id);
    if (!entries.delete(id)) return;
    publish();
  },

  dismiss(id: string) {
    leave(id);
  },

  /** The bubbles of these chats go, and a transcript or a retry still under way finds nothing to arrive in. */
  forgetIn(chat: (conversationId: string | null) => boolean) {
    for (const [id, entry] of entries) if (chat(entry.conversationId)) voiceSends.remove(id);
  },

  get(id: string): VoiceSend | undefined {
    return entries.get(id);
  },

  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  getSnapshot(): readonly VoiceSend[] {
    return snapshot;
  },
};

export const useVoiceSends = (): readonly VoiceSend[] =>
  useSyncExternalStore(voiceSends.subscribe, voiceSends.getSnapshot, voiceSends.getSnapshot);

export const voiceSendEvent = (entry: VoiceSend): EventRecord => ({
  _id: entry.id,
  type: "user_message",
  timestamp: entry.timestamp,
  payload: {
    ...(entry.status === "unsent"
      ? { text: entry.text, sendFailed: entry.error || SEND_NOT_SENT }
      : {
          text: "",
          voice: entry.status === "failed" ? "failed" : entry.status === "leaving" ? "leaving" : "transcribing",
          voiceShape: entry.shape,
        }),
    ...(entry.shown.attachments.length > 0 ? { attachments: entry.shown.attachments } : {}),
    ...(entry.shown.metadata ? { metadata: entry.shown.metadata } : {}),
  },
});
