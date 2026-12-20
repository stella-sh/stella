import type { AgentMessage } from "@stella/runtime/kernel/agent-core/types.js";
import { withoutThinking } from "@stella/contracts/erased-quotes";
import { utf8Length } from "../conversation-types.js";

type Part = Record<string, unknown> & { type?: string };
type Stored = Record<string, unknown> & { role?: string; content?: unknown };

const MARK = "\n[truncated]";
/** What names a part, or ties a tool call to its result. Never shortened. */
const NAMES = new Set(["role", "type", "id", "name", "toolCallId", "toolName", "api", "provider", "model", "stopReason", "mimeType"]);
const SHORTEST = 48;
/** A cloud turn reads 48,000 tokens of the chat. One message that takes them all leaves the model without the chat. */
const SHORTENED_BYTES = 96 * 1024;

const partsOf = (content: unknown[]): Part[] => content.filter((part): part is Part => Boolean(part) && typeof part === "object");

const jsonLength = (value: unknown): number => utf8Length(JSON.stringify(value) ?? "");

const cut = (text: string, longest: number): string => {
  if (text.length <= longest) return text;
  // Half of a two-part character is not valid text.
  const end = /[\uD800-\uDBFF]/u.test(text[longest - 1]!) ? longest - 1 : longest;
  return text.slice(0, end) + MARK;
};

const shortened = (value: unknown, longest: number): unknown => {
  if (typeof value === "string") return cut(value, longest);
  if (Array.isArray(value)) return value.map((entry) => shortened(entry, longest));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, shortened(entry, longest)]));
};

/** A tool call's arguments stay an object. One that is big in number rather than length becomes its own beginning. */
const shortenedArguments = (args: unknown, longest: number): unknown => {
  const kept = shortened(args, longest);
  return jsonLength(kept) <= longest * 4 ? kept : { truncated: cut(JSON.stringify(args), longest) };
};

const shortenedPart = (part: Part, longest: number): Part => {
  if (part.type === "toolCall") return { ...part, arguments: shortenedArguments(part.arguments, longest) };
  if (part.type === "image") return jsonLength(part) <= longest ? part : { type: "text", text: "[An image too large to keep here]" };
  return Object.fromEntries(Object.entries(part).map(([key, value]) => [key, NAMES.has(key) ? value : shortened(value, longest)]));
};

/**
 * A message over `limit` bytes of JSON, made much smaller than that: its long parts shortened and marked. Never refuses: whoever
 * sent it keeps the whole one, and a refusal would lose the rest of the turn as well. Tool calls keep their id, name and valid
 * arguments, so that their results still belong to them. Signed thinking goes whole, with everything else that is only
 * good for the reply as it was.
 */
export const fitMessage = (message: AgentMessage, limit: number): AgentMessage => {
  if (jsonLength(message) <= limit) return message;
  const whole = message as unknown as Stored;
  const stored: Stored =
    whole.role === "assistant" && Array.isArray(whole.content) ? (withoutThinking(whole, partsOf(whole.content)) as Stored) : whole;
  const parts = Array.isArray(stored.content) ? partsOf(stored.content) : [{ type: "text", text: String(stored.content ?? "") }];
  const usable = parts.some((part) => part.type !== "text" || String(part.text ?? "").trim() !== "");
  const content = usable ? parts : [{ type: "text", text: "[Thinking too long to keep here]" }];
  const { content: _, ...around } = stored;
  const fitted = (longest: number, kept: Part[]) =>
    ({
      ...Object.fromEntries(Object.entries(around).map(([key, value]) => [key, NAMES.has(key) ? value : shortened(value, longest)])),
      content: kept.map((part) => shortenedPart(part, longest)),
    }) as unknown as AgentMessage;
  let shortest = message;
  for (let longest = SHORTENED_BYTES / 2; longest >= SHORTEST; longest /= 2) {
    shortest = fitted(longest, content);
    if (jsonLength(shortest) <= SHORTENED_BYTES) return shortest;
  }
  if (jsonLength(shortest) <= limit) return shortest;
  // Big only in how many parts it has: the calls stay, without their arguments, and one line for the rest.
  const calls = content.flatMap(({ type, id, name }) => (type === "toolCall" ? [{ type, id, name, arguments: {} }] : []));
  const bare = fitted(SHORTEST, [{ type: "text", text: "[A message too large to keep here]" }, ...calls]);
  if (jsonLength(bare) <= limit) return bare;
  const named = Object.entries(around).filter(([key]) => NAMES.has(key) || key === "timestamp" || key === "isError" || key === "usage");
  return { ...Object.fromEntries(named), content: [{ type: "text", text: "[A message too large to keep here]" }] } as unknown as AgentMessage;
};