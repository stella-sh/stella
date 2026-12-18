import { CONVERSATION_ID_PATTERN, PI_AGENT_THREAD_ID_PATTERN } from "@stella/contracts/turn-plane/turn-start";

// Runs a schedule started on a computer keep the id they were started under, which has a colon of its own:
// a cloud schedule's dispatch (`dsp:`, runtime/host/index.ts), or a local watch or task and the time it was
// due (`watch-cron:`, `task-cron:`, local-scheduler-service.ts). Exactly these, not "anything after a colon".
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const SCHEDULED_RUN = new RegExp(`^(?:dsp:${UUID}|(?:watch|task)-cron:${UUID}-[0-9]{1,16})$`);

type SessionKey = { conversation: string; helper?: string; scheduled?: true };

// Desktop Claude sync uses the engine's sessionKey, NOT the helper's ID.
// Keep the wire key intact for storage. Never infer a scope by stripping a
// caller-supplied tag: parse exactly one conversation and at most one helper.
export const parseSessionKey = (key: string): SessionKey | undefined => {
  const at = key.indexOf(":");
  const conversation = at < 0 ? key : key.slice(0, at);
  if (!CONVERSATION_ID_PATTERN.test(conversation)) return;
  if (at < 0) return { conversation };
  const helper = key.slice(at + 1);
  if (SCHEDULED_RUN.test(helper)) return { conversation, helper, scheduled: true };
  return PI_AGENT_THREAD_ID_PATTERN.test(helper) ? { conversation, helper } : undefined;
};

export const sessionOwnership = (
  key: SessionKey | undefined,
  tag: string,
  thread?: string | null,
  holder?: string | null,
) => {
  if (!key) return "unreadable";
  if (key.conversation !== tag) return "mismatch";
  if (!key.helper) return "mainChat";
  if ((thread != null && thread !== tag) || (holder != null && holder !== tag)) return "mismatch";
  // The conversation owns a scheduled run. A directory row may contradict that, but is not needed to prove it.
  if (key.scheduled) return "scheduledRun";
  return thread != null || holder != null ? "helperMatched" : "helperMissing";
};

/** The shape of a key the parser refuses, for the audit: known words stay, every id is masked, nothing else is
 * shown. `<tag>` is the conversation the row is filed under. */
const WORDS = new Set([
  "dsp", "compact", "handoff", "placement-agent", "placement-chat", "thread", "subagent", "run", "general",
  "orchestrator", "stella-cloud", "claude", "orch", "one-shot", "cron", "heartbeat", "schedule", "upkeep", "cleanup", "pi",
]);
const MASKS: ReadonlyArray<[RegExp, string]> = [
  [new RegExp(`^${UUID}$`), "<uuid>"],
  [new RegExp(`^(watch|task)-(cron|heartbeat)$`), "$&"],
  [new RegExp(`^${UUID}-[0-9]{1,16}$`), "<uuid>-<number>"],
  [new RegExp(`^${UUID}-[0-9a-f]+$`), "<uuid>-<hex>"],
  [/^[0-9]+$/, "<number>"],
  [/^[0-9a-f]{16,}$/, "<hex>"],
  [/^[A-Za-z0-9._-]{1,128}$/, "<id>"],
  [/^$/, ""],
];
export const sessionKeyForm = (key: string, tag: string): string => {
  const parts = key.split(":", 9);
  const masked = parts.slice(0, 8).map((part) => {
    if (part === tag) return "<tag>";
    if (WORDS.has(part)) return part;
    const mask = MASKS.find(([shape]) => shape.test(part));
    return mask ? part.replace(mask[0], mask[1]) : "<other>";
  });
  return masked.join(":") + (parts.length > 8 ? ":<more>" : "");
};
