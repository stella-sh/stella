import { memoryFileMaxChars } from "@stella/node-shared/memory/memory-client.js";

export type MemoryMerge = { path: string; copy: string; evidence?: string[] };

const OPEN = "<merged_file>";
const CLOSE = "</merged_file>";

const block = (tag: string, text: string): string => `<${tag}>\n${text}\n</${tag}>`;

/**
 * The model call that merges one memory file. Everything it needs is inline: nothing is read or written by the
 * model, and nothing about the call is kept anywhere (no conversation, agent or report).
 */
export const memoryMergePrompt = (merge: {
  path: string;
  account: string;
  mine: string;
  earlier: readonly string[];
  tooLong?: { text: string; chars: number };
}): { systemPrompt: string; userText: string } => {
  const limit = memoryFileMaxChars(merge.path);
  const systemPrompt = `You merge two versions of one of Stella's memory files: the notes Stella keeps about its user. The file changed on this computer and in the user's account at the same time. Nobody is waiting on a question: merge them.

- Write one file that holds everything true from both versions: keep what either side added, drop duplicates, and where they contradict keep the one that reads as newer.
- Keep the file's layout (headings, list style, order where it still fits).
- Keep the merged file within ${limit.toLocaleString("en-US")} characters: tighten wording rather than drop facts.
- Where earlier versions from this computer are given, this computer couldn't confirm whether its last upload reached the account. A line that is in one of those earlier versions but not in this computer's version was removed on this computer on purpose: leave it out.
- Never bring back anything neither version holds.

Reply with the whole merged file between ${OPEN} and ${CLOSE}, and nothing else.`;
  const parts = [
    `File: ${merge.path}`,
    block("account_version", merge.account),
    block("this_computer_version", merge.mine),
    ...merge.earlier.map((text, index) => block(`earlier_version_${index + 1}_from_this_computer`, text)),
  ];
  if (merge.tooLong) {
    parts.push(
      block("your_previous_answer", merge.tooLong.text),
      `Your previous answer was ${merge.tooLong.chars.toLocaleString("en-US")} characters, over the ${limit.toLocaleString("en-US")}-character limit. Merge again within the limit, tightening wording rather than dropping facts.`,
    );
  }
  return { systemPrompt, userText: parts.join("\n\n") };
};

/** The merged file out of the model's answer, or null when the answer holds none. */
export const readMergedFile = (answer: string, endsWithNewline: boolean): string | null => {
  const start = answer.indexOf(OPEN);
  const end = answer.lastIndexOf(CLOSE);
  if (start === -1 || end === -1 || end < start + OPEN.length) return null;
  const body = answer
    .slice(start + OPEN.length, end)
    .replace(/^\r?\n/u, "")
    .replace(/\s+$/u, "");
  if (!body.trim()) return null;
  return endsWithNewline ? `${body}\n` : body;
};