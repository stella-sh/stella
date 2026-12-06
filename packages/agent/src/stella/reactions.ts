import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ConversationId, type EntryId, type EntryRecord, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { int, obj, str } from "@earendil-works/pi-schema";
import { piUserHidden, type PiPartMarks, type PiUserMessage } from "@stella/contracts/pi-chat";
import {
  messageRefTagSeq,
  normalizeReactionEmoji,
  REACTION_ENTRY_KIND,
  type ReactionEntryData,
} from "@stella/contracts/reply-refs";
import { REACT_TOOL_SPEC } from "@stella/contracts/worker-code-mode";
import { NO_MESSAGE_ID, StellaMessageIdsDoc } from "./message-ids.ts";

const SCAN_PAGE = 500;
const SCAN_LIMIT = 5_000;

const shownSeq = (entry: EntryRecord): number | undefined => {
  const message = entry.model?.[0];
  if (entry.kind !== "pi.user" || message?.role !== "user" || piUserHidden(message as PiUserMessage)) return undefined;
  if (typeof message.content === "string") return messageRefTagSeq(message.content);
  for (const part of message.content) {
    const seq = (part as { stella?: PiPartMarks }).stella?.seq;
    if (typeof seq === "number") return seq;
    if (part.type === "text") {
      const tagged = messageRefTagSeq(part.text);
      if (tagged !== undefined) return tagged;
    }
  }
  return undefined;
};

const shownInChat = async (
  api: ToolExecutionApi,
  sequence: number,
  context: Context,
): Promise<{ clientMsgId?: string } | undefined> => {
  const ids = (await api.snapshot(StellaMessageIdsDoc, api.conversationId, context))?.ids ?? {};
  const clientMsgId = Object.entries(ids).findLast(([, seq]) => seq === sequence && seq !== NO_MESSAGE_ID)?.[0];
  if (clientMsgId) return { clientMsgId };
  let maxEntryId: EntryId | undefined;
  for (let scanned = 0; scanned < SCAN_LIMIT; scanned += SCAN_PAGE) {
    const page = await api.commit(
      async (tx) =>
        (
          await tx.scanEntries(
            { conversationId: api.conversationId, ...(maxEntryId !== undefined ? { maxEntryId } : {}), order: "descending" },
            SCAN_PAGE,
          )
        ).items,
      context,
    );
    if (page.some((entry) => shownSeq(entry) === sequence)) return {};
    if (page.length < SCAN_PAGE) return undefined;
    maxEntryId = (page[page.length - 1]!.id - 1) as EntryId;
  }
  return undefined;
};

const { seq: seqField, emoji: emojiField } = REACT_TOOL_SPEC.parameters.properties;

export const reactTool = defineTool({
  name: REACT_TOOL_SPEC.name,
  description: REACT_TOOL_SPEC.description,
  parameters: obj({
    seq: int({ description: seqField.description }),
    emoji: str({ description: emojiField.description }),
  }),
  callers: ["tools"],
  replay: "safe",
  execute: async (args, api, context) => {
    const given = args.emoji.trim();
    const emoji = /\s/.test(given) || (/[A-Za-z]/.test(given) && !/^:\w+:$/.test(given)) ? null : normalizeReactionEmoji(given);
    if (!emoji) throw new Error(`${JSON.stringify(args.emoji)} isn't a reaction: give one emoji, like 👍, or an emote as :name:.`);
    const target = Number.isSafeInteger(args.seq) && args.seq >= 0 ? await shownInChat(api, args.seq, context) : undefined;
    if (!target) {
      throw new Error(`message #${args.seq} isn't one of the user's messages in this chat: react with the N of a user message's \`message #N\` id.`);
    }
    const conversation = await api.conversation(api.conversationId as ConversationId, context);
    if (!conversation) throw new Error("This chat is closed, so nothing was reacted to.");
    await conversation.submit(
      {
        type: "write",
        requestId: `reaction:${api.taskId}`,
        entry: {
          kind: REACTION_ENTRY_KIND,
          data: { sequence: args.seq, emoji, at: api.now(), ...target } satisfies ReactionEntryData,
        },
      },
      context,
    );
    return { output: [{ type: "text", text: `Reacted ${emoji} to message #${args.seq}.` }] };
  },
});
