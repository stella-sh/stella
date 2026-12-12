/**
 * "Repeated asks": a routine pass that finds what the user keeps asking Stella for and makes the worthwhile ones
 * automatic. Nothing rides along with their messages: a pass reads only what they wrote since the last one, once,
 * into a short ledger in memory (`areas/repeated-asks.md`), so each message is read by a model once, however long
 * the history gets. The owner store starts a pass as the user's messages build up (see `repeatedAsksDue`): about
 * twice a day for someone who talks to Stella all day, about weekly for someone who drops in now and then.
 */

export const REPEATED_ASKS_LEDGER = "areas/repeated-asks.md";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** [new messages since the last pass, time since it] pairs; any one met makes a pass due. */
export const REPEATED_ASKS_CADENCE: readonly (readonly [messages: number, sinceMs: number])[] = [
  [30, 12 * HOUR_MS],
  [8, 3 * DAY_MS],
  [1, 7 * DAY_MS],
];

export const repeatedAsksDue = (messages: number, sinceMs: number): boolean =>
  REPEATED_ASKS_CADENCE.some(([count, wait]) => messages >= count && sinceMs >= wait);

/** How far back a first pass reads, in journal records (the user's messages are a fraction of them). */
export const REPEATED_ASKS_FIRST_READ = 6_000;

export type RepeatedAsksBriefInput = {
  alwaysOn: boolean;
  now?: number;
  timeZone?: string;
  /** How this pass reads the new messages; replaces the default `history.read` step (benchmarks feed a file). */
  reading?: string;
};

const today = (now: number, timeZone: string | undefined) =>
  new Date(now).toLocaleDateString("en-CA", timeZone ? { timeZone } : { timeZone: "UTC" });

export const repeatedAsksBrief = (input: RepeatedAsksBriefInput): string => {
  const now = input.now ?? Date.now();
  const reading =
    input.reading ??
    `Read their messages since then in one \`code\` cell (FROM = N + 1, or on a first pass the newest seq minus ${REPEATED_ASKS_FIRST_READ}):
\`\`\`js
const day = (at) => new Date(at).toLocaleDateString("en-CA", { timeZone: ${JSON.stringify(input.timeZone ?? "UTC")} }).slice(5);
const newest = (await history.read(-1, -1, { thread: "stella" })).records[0]?.seq ?? 0;
for (let from = FROM; from <= newest; ) {
  const page = await history.read(from, newest, { thread: "stella", kinds: ["user"], maxChars: 300 });
  for (const r of page.records) console.log(r.seq, day(r.at), r.text.replace(/\\s+/g, " "));
  if (!page.nextSeq) break;
  from = page.nextSeq;
}
\`\`\``;
  const act = input.alwaysOn
    ? `Always-on is on, so set it up yourself when it is cheap and reversible: an AI-free watch on the event when its source can push (\`on\` for Gmail or a webhook), else a watch with a check script on a schedule, or a task (an AI run per fire) when doing it takes judgment; deliverTo "orchestrator", named for the ask, at the time of day it usually comes up. Mark the line "automated: <its name>". Anything that would spend, send, post, book, delete or change their files as them is offered instead.`
    : `Always-on is off, so don't set anything up: offer it. Put the offer in your report and mark the line "offered <date>".`;
  return `Routine upkeep, started by Stella on her own: find what the user keeps asking Stella for and make the worthwhile asks automatic. Nobody is waiting on it and the user isn't watching. Today is ${today(now, input.timeZone)}.

The ledger is ~/.stella/memories/${REPEATED_ASKS_LEDGER}: one line per ask that could come back, with the days it was made and what came of it, and a "Read through seq N" line. Everything before N is already in it, so read only what's newer. If it's missing, create it with the header \`# Repeated asks\`, a one-line description, and add it to main.md's Areas list.

1. ${reading}
2. For each message that asks for something that could come back (a check, a catch-up, a report, a chore, "any news on…", a status they want each time, an order they repeat), add the day to the ledger line for that ask, matching by meaning, not wording, or add a line. Not: one-off work (build this, fix that bug, explain this link), chit-chat, answers to Stella's questions, corrections.
3. An ask made on 3 or more different days, the latest within 3 weeks, that a schedule, watch or task could do without being asked is worth automating. First check it isn't already done: \`schedule\` list, Stella's own upkeep (Memory upkeep, disk and computer cleanup, Reflection) and her built-in notices (a computer going offline). Mark one already done "covered by <name>". One that needs their go each time (shipping a release, a payment) is marked "needs their go" and never automated.
4. ${act} Never offer or set up the same ask twice; a declined or removed one comes back only if they ask for it on 3 more days.
5. Keep the ledger short: line format \`- <the ask in a few plain words> | <days, newest last, as MM-DD> | <status>\`, at most the last 8 days on a line, and drop lines whose latest day is over 60 days ago and that never reached 3 days. Set "Read through seq N" to the newest seq you read. Read the ledger just before you write it and write it in one go.

Finish with send_message to "stella" and done: true. If you set up or offered nothing, the message is exactly \`<no-reply/>\`. Otherwise one line per ask: "Set up <name>: you asked for <ask> on N days." or "Offer: <what it would do and when>, since you asked for <ask> on N days."`;
};