import { AGENT_IDS } from "@stella/contracts/agent-runtime";
import { parseReasoningEffortLevel, type ReasoningEffortLevel } from "@stella/contracts/reasoning-effort";

/** Where a conversation's thinking level changed: the update goes in before the message at `at`. */
type EffortMark = { at: number; effort: ReasoningEffortLevel };

export type EffortTrail = { base: ReasoningEffortLevel; marks: EffortMark[] };

const MAX_MARKS = 64;

/**
 * Measured 2026-12-17 on GPT-6.1 Terra: an update up to xhigh or max reasons as long as a request
 * made at that level only when the conversation began at high or above (from low, about 35% less),
 * so a conversation that began lower starts over at the new level.
 */
const reachesFullDepth = (base: ReasoningEffortLevel, effort: ReasoningEffortLevel): boolean =>
  (effort !== "xhigh" && effort !== "max") || (base !== "low" && base !== "medium");

/**
 * OpenAI bills a cached prefix at 5% of a fresh one, and its shortest lifetime is 30 minutes. The
 * instructions and tools are the same for everyone, so they are kept for 12 hours: the first call
 * of a new chat, or of one picked up after a break, pays only for what is the user's own.
 */
const SHARED_PREFIX_LIFETIME = "12h";
const SHARED_PREFIX_MIN_CHARS = 8_000;
const AGENTS_WITH_SHARED_PROMPT: ReadonlySet<string> = new Set([AGENT_IDS.ORCHESTRATOR, AGENT_IDS.GENERAL]);

type Json = Record<string, unknown>;

const messagesOf = (body: Json): Json[] =>
  Array.isArray(body.messages) ? (body.messages as Json[]).filter((message) => message && typeof message === "object") : [];

const isInstruction = (message: Json | undefined): boolean =>
  message?.role === "system" || message?.role === "developer";

/** Identifies a conversation by everything said before the model's first reply, which later calls repeat. */
export const effortTrailKey = async (
  body: Json,
  agentType: string,
  conversationId: string | undefined,
): Promise<string> => {
  const messages = messagesOf(body);
  const reply = messages.findIndex((message) => message.role === "assistant");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([agentType, conversationId ?? null, body.model ?? null, reply < 0 ? messages : messages.slice(0, reply)]),
    ),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** The first place after the model's last reply where a message may go: tool results must follow their call directly. */
const appendPosition = (messages: readonly Json[]): number => {
  const openers = messages.findIndex((message) => !isInstruction(message));
  return Math.max(
    openers < 0 ? messages.length : openers,
    messages.findLastIndex((message) => message.role === "assistant") + 1,
    messages.findLastIndex((message) => message.role === "tool") + 1,
  );
};

const nextTrail = (
  known: EffortTrail | null,
  messages: readonly Json[],
  effort: ReasoningEffortLevel,
): EffortTrail => {
  if (!known || known.marks.length >= MAX_MARKS || !reachesFullDepth(known.base, effort)) return { base: effort, marks: [] };
  const at = appendPosition(messages);
  const misplaced = known.marks.findIndex((mark) => mark.at > at || messages[mark.at]?.role === "tool");
  const kept = misplaced < 0 ? known.marks : known.marks.slice(0, misplaced);
  if ((kept.at(-1)?.effort ?? known.base) === effort) return misplaced < 0 ? known : { base: known.base, marks: kept };
  const earlier = kept.filter((mark) => mark.at < at);
  return {
    base: known.base,
    marks: (earlier.at(-1)?.effort ?? known.base) === effort ? earlier : [...earlier, { at, effort }],
  };
};

const withSharedPrefixKept = (messages: Json[], agentType: string): Json[] => {
  const [first, ...rest] = messages;
  if (
    !AGENTS_WITH_SHARED_PROMPT.has(agentType) ||
    !isInstruction(first) ||
    typeof first!.content !== "string" ||
    first!.content.length < SHARED_PREFIX_MIN_CHARS
  ) {
    return messages;
  }
  return [
    {
      ...first,
      content: [
        {
          type: "text",
          text: first!.content,
          prompt_cache_breakpoint: { mode: "explicit", ttl: SHARED_PREFIX_LIFETIME },
        },
      ],
    },
    ...rest,
  ];
};

/**
 * OpenAI renders `reasoning.effort` at the top of the prompt, so a new value makes it read and bill
 * the whole conversation again. The request keeps the level its conversation began with, and each
 * change goes in as an update where it happened, at the same place in every later call.
 */
export const keepPrefixStable = async (args: {
  body: Json;
  agentType: string;
  conversationId: string | undefined;
  read(key: string): Promise<EffortTrail | null>;
  write(key: string, trail: EffortTrail): Promise<void>;
}): Promise<Json> => {
  const { body } = args;
  const messages = messagesOf(body);
  const reasoning = body.reasoning as Json | undefined;
  const effort = parseReasoningEffortLevel(reasoning?.effort);
  let base = effort;
  let updated = messages;
  if (effort && messages.length > 0) {
    const key = await effortTrailKey(body, args.agentType, args.conversationId);
    const known = await args.read(key);
    const trail = nextTrail(known, messages, effort);
    if (trail !== known) await args.write(key, trail);
    base = trail.base;
    updated = [...messages];
    for (const mark of trail.marks.toReversed()) {
      updated.splice(mark.at, 0, {
        role: "developer",
        content: "",
        configuration_update: { reasoning: { effort: mark.effort } },
      });
    }
  }
  return {
    messages: withSharedPrefixKept(updated, args.agentType),
    ...(base ? { reasoning: { ...reasoning, effort: base } } : {}),
  };
};