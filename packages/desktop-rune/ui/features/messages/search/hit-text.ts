import type { SocialMessage } from "@stella/contracts/backend/social";
import type { Run } from "../../../../host/rune-jsx/props";
import { messagesNav } from "../messages-nav";
import { clockTime } from "../time";
import { radius } from "../../../theme";

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** The words of a search, longest first so a longer word wins where two overlap. */
export function searchTerms(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/\s+/u)
    .map((w) => w.replace(/^["'“”]+|["'“”]+$/gu, ""))
    .filter((w) => w.length > 0);
  return [...new Set(words)].sort((a, b) => b.length - a.length);
}

const termPattern = (terms: string[]) => (terms.length ? new RegExp(terms.map(escapeRegex).join("|"), "giu") : null);

/** Shortens a long message so its first match shows, with an ellipsis where text was cut. */
export function snippetAround(text: string, terms: string[], room = 220): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  if (flat.length <= room) return flat;
  const pattern = termPattern(terms);
  const at = pattern ? flat.search(pattern) : -1;
  if (at < room * 0.4) return flat;
  const wordStart = flat.lastIndexOf(" ", Math.max(0, at - Math.round(room * 0.3)));
  return `…${flat.slice(wordStart + 1)}`;
}

/** Text runs with every match of the search marked. */
export function markedRuns(text: string, terms: string[], color: string, mark: { color: string; bg: string }): Run[] {
  const pattern = termPattern(terms);
  if (!pattern) return [{ t: text, c: color }];
  const runs: Run[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (match[0].length === 0) continue;
    if (start > last) runs.push({ t: text.slice(last, start), c: color });
    runs.push({ t: match[0], c: mark.color, bg: mark.bg, box: { pad: 1, radius: radius.xs } });
    last = start + match[0].length;
  }
  if (last < text.length) runs.push({ t: text.slice(last), c: color });
  return runs.length ? runs : [{ t: text, c: color }];
}

/** Characters of `title` matched by a quick-switcher query, as runs with the matched part strong. */
export function titleRuns(title: string, query: string, color: string, strong: string): Run[] {
  const q = query.trim().replace(/^[@#]/u, "").toLowerCase();
  if (!q) return [{ t: title, c: color }];
  const at = title.toLowerCase().indexOf(q);
  if (at < 0) return [{ t: title, c: color }];
  return [
    ...(at > 0 ? [{ t: title.slice(0, at), c: color }] : []),
    { t: title.slice(at, at + q.length), c: strong, w: 700 },
    ...(at + q.length < title.length ? [{ t: title.slice(at + q.length), c: color }] : []),
  ];
}

let dayFormatter: Intl.DateTimeFormat | null = null;
let yearFormatter: Intl.DateTimeFormat | null = null;

/** When a found message was sent: the clock today, else the date (with the year when it isn't this one). */
export function hitTime(at: number, todayLabel: (time: string) => string, now = Date.now()): string {
  const then = new Date(at);
  const today = new Date(now);
  if (then.toDateString() === today.toDateString()) return todayLabel(clockTime(at));
  if (then.getFullYear() === today.getFullYear()) return (dayFormatter ??= new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })).format(at);
  return (yearFormatter ??= new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" })).format(at);
}

/** What stands in for a message without text: its picture or file. */
export function attachmentLine(m: Pick<SocialMessage, "attachments">, words: { photo: string; files: (count: number) => string }): string {
  const count = m.attachments.length;
  if (count === 0) return "";
  const first = m.attachments[0]!;
  if (count === 1) return first.contentType.startsWith("image/") ? words.photo : first.name;
  return words.files(count);
}

/** Opens the conversation at that message (the timeline loads around it and marks it). */
export function jumpToMessage(conversationId: string, seq: number): void {
  const nav = messagesNav as typeof messagesNav & { jumpTo?: (conversationId: string, seq: number) => void };
  if (nav.jumpTo) nav.jumpTo(conversationId, seq);
  else nav.select(conversationId);
}