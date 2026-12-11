import { useSyncExternalStore } from "react";
import { chatHead } from "@stella/contracts/chat-head";
import { serverNow } from "@stella/contracts/server-clock";
import type { EventRecord } from "@stella/contracts/local-chat";
import type { ChatContext } from "@/shared/types/desktop";
import { resolveComposerContextState } from "@/features/chat/composer-context";
import { recordMessageArrival } from "@/features/chat/lib/message-entry-animation-state";
import { sentPlaces } from "@/features/chat/lib/sent-places";
import { piChatSnapshot } from "@/features/chat/pi/pi-chat-store";
import {
  prepareSentContext,
  type SendPreview,
  type SentMessageShown,
} from "@/features/chat/lib/sent-message-content";
import { spokenLayoutText, type SpokenEstimate } from "@stella/contracts/dictation-estimate";

/**
 * Dictations sent before their transcript is in. Pressing Send on a dictation shows the sent
 * bubble at once (a waveform while speech-to-text finishes) and hands the composer back empty;
 * the transcript then turns that bubble into the message, sent under the bubble's own id so the
 * same row grows from the waveform into the text. Silence takes the bubble away; a failed
 * transcription keeps the recording behind a Retry, so what was said is never lost.
 *
 * - `transcribing`: the waveform, while the recording is transcribed.
 * - `failed`: the transcription failed; `retry` transcribes the kept recording again.
 * - `ready`: the text is in and waits for its conversation's chat to send it.
 * - `sending`: handed to the chat's send; shown until the real message (same id) takes its place.
 * - `leaving`: nothing was said; the bubble fades and its row closes before it goes.
 * - `unsent`: its send failed once the message showed, with a newer draft in the composer (or in
 *   another chat): it stays in its place as not sent, with Retry, rather than being lost.
 */
/**
 * The bubble is laid out a little larger than the message is expected to be, so a miss shrinks it
 * into the text rather than growing it (growing looks worse). The words still to come count this
 * much more, and every estimate gets a few characters more for what the final transcript adds.
 */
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
  /** What was typed before the dictation: the transcript joins onto it. */
  text: string;
  selectedText: string | null;
  chatContext: ChatContext | null;
};

export type VoiceSend = {
  id: string;
  conversationId: string | null;
  status: VoiceSendStatus;
  draft: VoiceSendDraft;
  /** The message to send, once the transcript is in. */
  text: string;
  /**
   * Text as long as the message is expected to be (what was typed, the words heard so far, stand-ins
   * for the rest): the bubble is laid out with it before the transcript is in, so it already has
   * the message's size (`estimateSpoken`).
   */
  shape: string;
  /** The context it is sent with, prepared once at Send (`prepareSentContext`). */
  sentContext: ChatContext | null;
  /** Its attachments and context chips as its chat's bubble shows them, from the frame it appears. */
  shown: SentMessageShown;
  timestamp: number;
  error?: string;
};

/** Where a dictation's outcome goes once its composer has let go of it. */
export type VoiceSendTarget = {
  deliver: (transcript: string) => void;
  /** Transcription failed. `retry` transcribes the kept recording again; without one nothing was kept. */
  fail: (message: string, retry: (() => Promise<string>) | null) => void;
};

/** How long a bubble with nothing to send takes to fade out and close its row. */
export const VOICE_LEAVE_MS = 360;

export const joinTranscriptOntoBase = (base: string, transcript: string): string => {
  if (!transcript) return base;
  if (!base) return transcript;
  return `${base.replace(/\s+$/, "")} ${transcript}`;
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
  // Silence with nothing typed or attached has nothing to send: the bubble goes.
  if (!transcript.trim() && !hasSomethingBesidesVoice(entry.draft)) {
    leave(id);
    return;
  }
  update(id, { status: "ready", text, error: undefined });
};

export const voiceSends = {
  /** A dictation was sent: its bubble shows from this frame, as a sent message's does. */
  begin(
    conversationId: string | null,
    draft: VoiceSendDraft,
    spoken: SpokenEstimate | null,
    preview: SendPreview,
  ): { id: string; target: VoiceSendTarget } {
    const id = crypto.randomUUID();
    recordMessageArrival(id);
    // Its place in the chat is where it was sent, not where it is once the transcript lets it go.
    if (conversationId) {
      const runtimeEntries = piChatSnapshot(conversationId).entries;
      sentPlaces.keep(conversationId, id, {
        sequence: chatHead(conversationId),
        entry: runtimeEntries.length > 0 ? Math.max(...runtimeEntries.map((item) => item.id)) : undefined,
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
            // Nothing was recorded to try again with: what was typed still goes, or the bubble.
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

  /** Handed to the chat's send under this id: it stays until that message shows in its place. */
  sending(id: string) {
    update(id, { status: "sending" });
  },

  /** The send didn't take: back to ready, so the chat can hand it on again. */
  unsent(id: string) {
    if (entries.get(id)?.status === "sending") update(id, { status: "ready" });
  },

  /**
   * Its send failed after the message showed: it shows again, in its place, as not sent. Takes the
   * entry itself, since the message showing had already let the entry go.
   */
  unsend(entry: VoiceSend, reason: string) {
    retries.delete(entry.id);
    entries.set(entry.id, { ...entry, status: "unsent", error: reason });
    publish();
  },

  /** Retry on a message that wasn't sent: it goes again, from its own chat. */
  resend(id: string) {
    if (entries.get(id)?.status === "unsent") update(id, { status: "ready", error: undefined });
  },

  /** Gone from the chat: sent and shown as its own message, removed, or put back in the composer. */
  remove(id: string) {
    retries.delete(id);
    if (!entries.delete(id)) return;
    publish();
  },

  dismiss(id: string) {
    leave(id);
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

/**
 * The bubble's stand-in message: a user message with no text yet, marked with its voice state,
 * with the attachments and context it is sent with; once not sent, its text marked not sent.
 */
export const voiceSendEvent = (entry: VoiceSend): EventRecord => ({
  _id: entry.id,
  type: "user_message",
  timestamp: entry.timestamp,
  payload: {
    ...(entry.status === "unsent"
      ? { text: entry.text, sendFailed: entry.error || "Not sent" }
      : {
          text: "",
          voice: entry.status === "failed" ? "failed" : entry.status === "leaving" ? "leaving" : "transcribing",
          voiceShape: entry.shape,
        }),
    ...(entry.shown.attachments.length > 0 ? { attachments: entry.shown.attachments } : {}),
    ...(entry.shown.metadata ? { metadata: entry.shown.metadata } : {}),
  },
});
