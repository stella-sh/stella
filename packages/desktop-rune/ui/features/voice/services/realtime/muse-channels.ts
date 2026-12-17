import { estimateVoiceTokens, MUSE_ITEM_MAX_TOKENS } from "@stella/contracts/backend/voice";
import type { DelegationChannel } from "./delegation-controller";
import { splitAppendContent, type SessionAppendKind, type VoiceAppends } from "./session-append-channel";

type SendEvent = (event: Record<string, unknown>) => void;

const splitForMuse = (text: string): string[] => {
  const tokens = estimateVoiceTokens(text);
  return splitAppendContent(
    text,
    tokens <= MUSE_ITEM_MAX_TOKENS ? text.length : Math.floor((text.length * MUSE_ITEM_MAX_TOKENS) / tokens),
  );
};

const addItem = (send: SendEvent, item: Record<string, unknown>, text: string): void =>
  send({ type: "conversation.item.create", item: { ...item, content: [{ type: "input_text", text }] } });

/**
 * Muse takes side notes as developer instructions. It only speaks when asked to
 * with `response.create`, so background notes stay quiet. The prefixes are
 * explained to it in the server's delegation instructions.
 */
export class MuseAppendChannel implements VoiceAppends {
  constructor(private readonly send: SendEvent) {}

  append(kind: SessionAppendKind, content: string): void {
    const prefix = kind === "commentary" ? "Tell the user: " : kind === "thinking" ? "Background: " : "";
    const parts = splitForMuse(`${prefix}${content}`);
    for (const part of parts) addItem(this.send, { type: "instruction", role: "developer" }, part);
    if (kind === "commentary" && parts.length > 0) this.send({ type: "response.create" });
  }

  handleEvent(): boolean {
    return false;
  }

  dispose(): void {}
}

/** Every hand-off gets an answer, even a superseded one, but only a live one is spoken. */
export const createMuseDelegationChannel = (send: SendEvent, notes: VoiceAppends): DelegationChannel => ({
  reportProgress: (_taskId, text) => notes.append("thinking", text, null),
  complete: (taskId, outcome) => {
    for (const part of splitForMuse(outcome.text)) {
      addItem(send, { type: "commentary", role: "delegation_output", delegation_id: taskId }, part);
    }
    if (outcome.kind !== "superseded") send({ type: "response.create" });
  },
});