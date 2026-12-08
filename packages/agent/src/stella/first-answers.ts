import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { GenerationTask, hook } from "@earendil-works/pi-durable";
import { piUserHidden, type PiUserMessage } from "@stella/contracts/pi-chat";
import { wrapSystemReminder } from "@stella/contracts/system-reminders";
import { isWelcomeAssistantMessage } from "@stella/contracts/welcome-message";
import { NEXT_STEP_FENCE } from "@stella/contracts/inline-views";
import { StellaAgentDoc } from "./agent-doc.ts";

export const FIRST_ANSWERS = 5;

export const NEXT_STEP_REMINDER = wrapSystemReminder(
  [
    "This is one of the user's first messages with Stella.",
    "When your reply answers it or reports finished work, end with one concrete next step they can tap: the natural follow-up that carries this same task further,",
    "written the way the user would ask for it, in their language, under 12 words, alone in a fenced block:",
    "```" + NEXT_STEP_FENCE,
    "Move the old installers into a folder called Installers",
    "```",
    "It shows as a button that sends it as their next message.",
    "Put an offer there instead of ending on a question: rather than \"Want me to clear the cache?\", end with the block \"Clear the cache\".",
    "Leave it out only while a task you started is still running, or when you need an answer you can't guess. When you leave it out, just stop: never mention the next step or this note.",
  ].join("\n"),
);

const withReminder = (message: UserMessage): UserMessage =>
  typeof message.content === "string"
    ? { ...message, content: `${message.content}\n\n${NEXT_STEP_REMINDER}` }
    : { ...message, content: [...message.content, { type: "text", text: NEXT_STEP_REMINDER }] };

const visibleUser = (message: Message): message is UserMessage =>
  message.role === "user" && !piUserHidden(message as PiUserMessage);

export const firstAnswersHook = hook(GenerationTask, {
  beforeRequest: async (request, api, context) => {
    if (!request.messages.some(isWelcomeAssistantMessage)) return undefined;
    const role = await api.snapshot(StellaAgentDoc, api.conversationId, context);
    if (role && role.agentType !== "orchestrator") return undefined;
    let seen = 0;
    let changed = false;
    const messages = request.messages.map((message) => {
      if (!visibleUser(message)) return message;
      seen += 1;
      if (seen > FIRST_ANSWERS) return message;
      changed = true;
      return withReminder(message);
    });
    return changed ? { messages } : undefined;
  },
});
