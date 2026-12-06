import { STELLA_MESSAGE_TARGET } from "./agent-directory.js";

export const WAITING_FOR_MAX_CHARS = 200;

export const WAKERS_MAX = 20;

export const WAKER_MAX_CHARS = 512;

const clipLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
};

export const validWakers = (wakers: unknown): string[] | undefined =>
  Array.isArray(wakers) &&
  wakers.length <= WAKERS_MAX &&
  wakers.every((waker) => typeof waker === "string" && waker.trim() !== "" && waker.length <= WAKER_MAX_CHARS)
    ? (wakers as string[])
    : undefined;

const SCHEDULE_GONE_MARK = "[wake: the schedule \"";

export const isScheduleGoneText = (text: string): boolean => text.trimStart().startsWith(SCHEDULE_GONE_MARK);

export const scheduleGoneText = (name: string, change: "removed" | "paused"): string =>
  [
    `${SCHEDULE_GONE_MARK}${name.replace(/\s+/g, " ").trim().slice(0, 120)}" aimed at you was ${change}, so it will not wake you.]`,
    "",
    "You were resumed for this. If you were waiting on it, check directly whether what it was for has happened; if you still need to wait, set up another way to be woken (a background command or monitor that ends when it happens, or a scheduled check aimed at you), or report.",
  ].join("\n");

export const UNLISTED_SCHEDULES_WAKER = "schedules aimed at you (they could not be listed just now)";
export const UNLISTED_WORK_WAKER = "work of yours on this computer that could not be listed just now";
export const isUnlistedWaker = (waker: string): boolean => waker === UNLISTED_SCHEDULES_WAKER || waker === UNLISTED_WORK_WAKER;

export const waitingResultJson = (finalText: string, waitingFor: string, reply?: string, wakers?: readonly string[]): string =>
  JSON.stringify({ finalText, waitingFor, ...(reply ? { reply } : {}), ...(wakers ? { wakers: wakers.slice(0, WAKERS_MAX) } : {}) });


export const resultWakers = (resultJson: string | null | undefined): string[] | undefined => {
  if (!resultJson?.trim()) return undefined;
  try {
    const parsed = JSON.parse(resultJson) as { wakers?: unknown } | null;
    return parsed && typeof parsed === "object" && Array.isArray(parsed.wakers)
      ? parsed.wakers.filter((waker): waker is string => typeof waker === "string" && waker.trim() !== "").slice(0, WAKERS_MAX)
      : undefined;
  } catch {
    return undefined;
  }
};

export const resultWaitingFor = (resultJson: string | null | undefined): string | undefined => {
  if (!resultJson?.trim()) return undefined;
  try {
    const parsed = JSON.parse(resultJson) as { waitingFor?: unknown } | null;
    return parsed && typeof parsed === "object" && typeof parsed.waitingFor === "string" && parsed.waitingFor.trim()
      ? parsed.waitingFor.trim()
      : undefined;
  } catch {
    return undefined;
  }
};

export const helperStoppedText = (helper: { threadId: string; description: string }): string =>
  [
    `Your helper "${helper.description.replace(/\s+/g, " ").trim().slice(0, 120)}" (thread_id: ${helper.threadId}) was stopped, so no report will come from it, and none of your helpers is still at work.`,
    "Carry on without it: do that part yourself, start another helper, or report what you have. End your turn waiting again only if you are waiting for something else.",
  ].join(" ");

const STARTER_MESSAGE_RE = /<agent-message from="([^"\n]*)" thread_id="([^"\n]*)" relation="started you">/gu;

export const starterMessageSender = (texts: readonly string[]): { label: string; threadId: string } | undefined => {
  let found: { label: string; threadId: string } | undefined;
  for (const text of texts) {
    for (const match of text.matchAll(STARTER_MESSAGE_RE)) found = { label: match[1]!, threadId: match[2]! };
  }
  return found;
};


const PEER_MESSAGE_RE = /<agent-message from="([^"\n]*)" thread_id="([^"\n]+)"(?: relation="([^"\n]*)")?>/gu;

export const transcriptMessageText = (message: { content?: unknown } | undefined): string =>
  typeof message?.content === "string"
    ? message.content
    : Array.isArray(message?.content)
      ? (message.content as Array<{ type?: string; text?: string }>).map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("")
      : "";

export const transcriptPeers = (newestFirst: Iterable<unknown>, starterThreadId?: string): string[] => {
  const peers = new Set<string>();
  const add = (threadId: string) => {
    const id = threadId.trim();
    if (id && id.toLowerCase() !== STELLA_MESSAGE_TARGET && id !== starterThreadId) peers.add(id);
  };
  for (const raw of newestFirst) {
    const message = raw as { role?: string; content?: unknown } | undefined;
    if (message?.role === "user") {
      for (const match of transcriptMessageText(message).matchAll(PEER_MESSAGE_RE)) {
        if (match[1] !== "Stella" && match[3] !== "started you") add(match[2]!);
      }
      continue;
    }
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content as Array<{ type?: string; name?: string; arguments?: unknown }>) {
      if (part.type !== "toolCall" || part.name !== "send_message") continue;
      const args = part.arguments as { thread_id?: unknown; done?: unknown } | undefined;
      if (typeof args?.thread_id === "string" && args.done !== true) add(args.thread_id);
    }
  }
  return [...peers];
};

const wakerClip = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 100 ? `${line.slice(0, 100)}…` : line;
};

export const scheduleWaker = (name: string, nextRunAtMs: number): string =>
  `the schedule "${wakerClip(name)}" (next ${new Date(nextRunAtMs).toISOString()})`;

export const helperWaker = (description: string, waitingFor?: string): string => {
  const name = `"${description.replace(/\s+/g, " ").trim().slice(0, 80)}"`;
  return waitingFor === undefined
    ? `your helper ${name} at work`
    : `your helper ${name}, itself waiting for ${clipLine(waitingFor, WAITING_FOR_MAX_CHARS)}`;
};

const TEAMMATE_WAKER_RE = /^a (?:reply|message) from ".*" \(thread_id: ([^\s()]+)\), which (?:you messaged and )?is still at work$/su;

export const teammateWaker = (description: string, threadId: string): string =>
  `a message from "${description.replace(/\s+/g, " ").trim().slice(0, 80)}" (thread_id: ${threadId}), which is still at work`;

export const teammateWakerThreadId = (waker: string): string | undefined => TEAMMATE_WAKER_RE.exec(waker.trim())?.[1];

export const isTeammateWaker = (waker: string): boolean => teammateWakerThreadId(waker) !== undefined;

export const TEAMMATE_GONE_MARK = "[wake: no reply is coming]";

export const teammatesGoneText = (teammates: ReadonlyArray<{ threadId: string; description: string }>): string => {
  const one = teammates.length === 1;
  const names = teammates
    .map((teammate) => `"${teammate.description.replace(/\s+/g, " ").trim().slice(0, 80)}" (thread_id: ${teammate.threadId})`)
    .join(", ");
  return [
    `${TEAMMATE_GONE_MARK} You ended your turn waiting on ${names}. ${one ? "It has" : "They have"} stopped with nothing left that would make ${one ? "it" : "them"} message you, so nothing is going to wake you.`,
    `If you still need ${one ? "its" : "their"} answer, message ${one ? "it" : "them"} again (that starts ${one ? "its" : "their"} next run). Otherwise carry on without it, or send what you have with send_message (done: true for a finished report).`,
  ].join(" ");
};

export type QuietEndFacts = {
  quiet: boolean;
  owesStarter: boolean;
  nudged: boolean;
  backstop: boolean;
  finished: boolean;
  wakers: readonly string[] | undefined;
  owedHelpers: boolean;
  scheduled: boolean;
};

export type QuietEndVerdict = { kind: "remind"; backstop: boolean } | { kind: "silent-end" } | { kind: "finished"; newly: boolean } | { kind: "wait" };

/**
 * Whether a run that stays quiet after a backstop reminder (one sent when nothing was left to wake
 * it: at the end of its turn, or when the last waker it waited on settled later) is reported as a
 * silent end. A scheduled run owes nobody a report unless its starter messaged it and it has not
 * answered (`owesStarter`, kept on its record until it replies, reports or is stopped), so it rests
 * quietly instead. Decided when the run settles, from what it owes then, never from the reminder.
 */
export const quietEndAlarms = (run: { scheduled: boolean; owesStarter: boolean }): boolean => !run.scheduled || run.owesStarter;

export const quietEndVerdict = (facts: QuietEndFacts): QuietEndVerdict => {
  const live = facts.wakers === undefined ? undefined : facts.wakers.length > 0;
  if (facts.quiet && !facts.nudged && !facts.finished && (live === false || (facts.owesStarter && live === undefined))) {
    return { kind: "remind", backstop: live === false };
  }
  if (facts.owedHelpers) return { kind: "wait" };
  if (facts.quiet && facts.nudged && live === false) {
    return facts.backstop && !facts.finished && quietEndAlarms(facts) ? { kind: "silent-end" } : { kind: "finished", newly: !facts.finished };
  }
  return facts.finished ? { kind: "finished", newly: false } : { kind: "wait" };
};
