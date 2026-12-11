import { STELLA_MESSAGE_TARGET } from "./agent-directory.js";

export const WAITING_FOR_MAX_CHARS = 200;

export const WAKERS_MAX = 20;

/**
 * Longest waker every producer here stays within and every reader accepts: display text is clipped to fit, and the
 * thread id a teammate waker names (up to 256 characters) never is.
 */
export const WAKER_MAX_CHARS = 512;

const clipLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
};

/**
 * Wakers as a reader accepts them: at most WAKERS_MAX non-empty strings within WAKER_MAX_CHARS. Any other list is
 * none, since part of one could misstate what can wake the task.
 */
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


// What can wake a task, worded and found the same way wherever it runs (its computer's runtime and the cloud).

const AGENT_MESSAGE_SENDER_RE = /<agent-message from="[^"\n]*" thread_id="([^"\n]+)"/gu;

export const transcriptMessageText = (message: { content?: unknown } | undefined): string =>
  typeof message?.content === "string"
    ? message.content
    : Array.isArray(message?.content)
      ? (message.content as Array<{ type?: string; text?: string }>).map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("")
      : "";

/**
 * From a task's transcript, newest message first: the agents it messaged without done (other than
 * Stella and `starterThreadId`) that haven't sent it anything since.
 */
export const unansweredTeammates = (newestFirst: Iterable<unknown>, starterThreadId?: string): string[] => {
  const heardFrom = new Set<string>();
  const unanswered = new Set<string>();
  for (const raw of newestFirst) {
    const message = raw as { role?: string; content?: unknown } | undefined;
    if (message?.role === "user") {
      for (const match of transcriptMessageText(message).matchAll(AGENT_MESSAGE_SENDER_RE)) heardFrom.add(match[1]!);
      continue;
    }
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content as Array<{ type?: string; name?: string; arguments?: unknown }>) {
      if (part.type !== "toolCall" || part.name !== "send_message") continue;
      const args = part.arguments as { thread_id?: unknown; done?: unknown } | undefined;
      const to = typeof args?.thread_id === "string" ? args.thread_id.trim() : "";
      if (!to || args?.done === true || to.toLowerCase() === STELLA_MESSAGE_TARGET || to === starterThreadId) continue;
      if (!heardFrom.has(to)) unanswered.add(to);
    }
  }
  return [...unanswered];
};

const wakerClip = (text: string): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 100 ? `${line.slice(0, 100)}…` : line;
};

/** An enabled task or watch schedule aimed at the task, as one of its wakers. */
export const scheduleWaker = (name: string, nextRunAtMs: number): string =>
  `the schedule "${wakerClip(name)}" (next ${new Date(nextRunAtMs).toISOString()})`;

/** A helper of the task's own, as one of its wakers: at work, or itself waiting on something live. */
export const helperWaker = (description: string, waitingFor?: string): string => {
  const name = `"${description.replace(/\s+/g, " ").trim().slice(0, 80)}"`;
  return waitingFor === undefined
    ? `your helper ${name} at work`
    : `your helper ${name}, itself waiting for ${clipLine(waitingFor, WAITING_FOR_MAX_CHARS)}`;
};

const TEAMMATE_WAKER_PREFIX = "a reply from \"";
const TEAMMATE_WAKER_SUFFIX = ", which you messaged and is still at work";
const TEAMMATE_WAKER_RE = /^a reply from ".*" \(thread_id: ([^\s()]+)\), which you messaged and is still at work$/su;

/**
 * A teammate the task messaged that hasn't answered and is still at work, as one of its wakers. It names the
 * teammate's thread, so Stella's account can wake the task when that teammate stops being at work without replying.
 */
export const teammateWaker = (description: string, threadId: string): string =>
  `${TEAMMATE_WAKER_PREFIX}${description.replace(/\s+/g, " ").trim().slice(0, 80)}" (thread_id: ${threadId})${TEAMMATE_WAKER_SUFFIX}`;

/**
 * A teammate's possible reply: it can wake the task, but nothing is owed (a message without done is a note the
 * teammate may or may not answer), so it never stands in for the reminder a quiet end gets.
 */
export const isTeammateWaker = (waker: string): boolean => {
  const text = waker.trim();
  return text.startsWith(TEAMMATE_WAKER_PREFIX) && text.endsWith(TEAMMATE_WAKER_SUFFIX);
};

/** The teammate's thread named by a teammate waker. */
export const teammateWakerThreadId = (waker: string): string | undefined => TEAMMATE_WAKER_RE.exec(waker.trim())?.[1];

export const TEAMMATE_GONE_MARK = "[wake: no reply is coming]";

/** To a task whose wait was only for these teammates' replies, once none of them is at work any more. */
export const teammatesGoneText = (teammates: ReadonlyArray<{ threadId: string; description: string }>): string => {
  const one = teammates.length === 1;
  const names = teammates
    .map((teammate) => `"${teammate.description.replace(/\s+/g, " ").trim().slice(0, 80)}" (thread_id: ${teammate.threadId})`)
    .join(", ");
  return [
    `${TEAMMATE_GONE_MARK} You ended your turn waiting for a reply from ${names}. ${one ? "It is" : "They are"} no longer at work and sent you nothing, so nothing is going to wake you.`,
    `If you still need ${one ? "its" : "their"} answer, message ${one ? "it" : "them"} again (that starts ${one ? "its" : "their"} next run). Otherwise carry on without it, or send what you have with send_message (done: true for a finished report).`,
  ].join(" ");
};

/** What a task's run knows when a turn of it ends: everything `quietEndVerdict` decides from. */
export type QuietEndFacts = {
  /** The turn sent its starter nothing, nothing more is on its way to it, and the user didn't write to it directly. */
  quiet: boolean;
  /** Its starter's message reached it and is still unanswered: a reply is owed. */
  owesStarter: boolean;
  /** It was already reminded once in this run. */
  nudged: boolean;
  /** That reminder was the backstop one: it owed its starter nothing when it got it. */
  backstop: boolean;
  /** Its report is already in and nothing since asks for another (a follow-up it started clears this first). */
  finished: boolean;
  /** What can still wake it; undefined when that could not be read. */
  wakers: readonly string[] | undefined;
  /** A helper it started waits on its reply. */
  owedHelpers: boolean;
};

/**
 * - remind: one reminder (`backstop` when it owed its starter nothing);
 * - silent-end: reminded as a backstop, it still sent nothing and nothing can wake it: report that it ended without one;
 * - finished: it stays finished, or is done now (reminded after its starter's message, nothing to send, nothing live);
 * - wait: it waits for its wakers.
 */
export type QuietEndVerdict = { kind: "remind"; backstop: boolean } | { kind: "silent-end" } | { kind: "finished"; newly: boolean } | { kind: "wait" };

/**
 * What a turn that ended leads to, decided once for a task on its own computer, a task placed on another and a task in
 * the cloud; each only gathers the facts and carries the verdict out.
 * - A finished task stays finished: never waiting, never reminded.
 * - A teammate it messaged may answer but owes it nothing, so that possible reply never stands in for the one reminder.
 * - A helper waiting on its reply keeps it open.
 */
export const quietEndVerdict = (facts: QuietEndFacts): QuietEndVerdict => {
  const live = facts.wakers === undefined ? undefined : facts.wakers.length > 0;
  const ownLive = facts.wakers === undefined ? undefined : facts.wakers.some((waker) => !isTeammateWaker(waker));
  if (facts.quiet && !facts.nudged && !facts.finished && (facts.owesStarter || ownLive === false)) {
    return { kind: "remind", backstop: !facts.owesStarter };
  }
  if (facts.owedHelpers) return { kind: "wait" };
  if (facts.quiet && facts.nudged && live === false) {
    return facts.backstop && !facts.finished ? { kind: "silent-end" } : { kind: "finished", newly: !facts.finished };
  }
  return facts.finished ? { kind: "finished", newly: false } : { kind: "wait" };
};