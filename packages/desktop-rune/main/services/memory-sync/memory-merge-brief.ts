import { memoryFileMaxChars } from "@stella/node-shared/memory/memory-client.js";
import {
  MAIN_MEMORY_RELATIVE_PATH,
  RULES_MEMORY_RELATIVE_PATH,
} from "@stella/node-shared/memory/memory-layout.js";

export type MemoryMerge = { path: string; copy: string; evidence?: string[] };

const limitNote = (relative: string): string =>
  relative === MAIN_MEMORY_RELATIVE_PATH || relative === RULES_MEMORY_RELATIVE_PATH
    ? ` (at most ${memoryFileMaxChars(relative).toLocaleString("en-US")} characters)`
    : "";

export const memoryMergeBrief = (
  merges: ReadonlyArray<MemoryMerge & { base: string; output: string }>,
): { description: string; prompt: string } => {
  const files = merges
    .map(
      (merge) =>
        `- ${merge.path}${limitNote(merge.path)}
  - The account's version: \`${merge.base}\`
  - This computer's version: \`${merge.copy}\`
  - Write the merged file to: \`${merge.output}\`${
    merge.evidence?.length
      ? `\n  - Earlier versions on this computer: ${merge.evidence.map((file) => `\`${file}\``).join(", ")}`
      : ""
  }`,
    )
    .join("\n");
  return {
    description:
      merges.length === 1
        ? `Merge memory edits to ${merges[0]!.path}`
        : `Merge memory edits to ${merges.length} files`,
    prompt: `Stella's memory changed on this computer and in the cloud at the same time, and the two versions below differ. Nobody is waiting on a question: merge them.

${files}

For each file:
- If this computer's version no longer exists, skip it: it was erased or already merged. Never bring back what it held anywhere.
- Write one file at its "merged file" path that holds everything true from both versions: keep what either side added, drop duplicates, and where they contradict keep the one that reads as newer. Keep the layout, and keep a file with a character limit under it; tighten wording rather than drop facts.
- Where earlier versions on this computer are listed, this computer couldn't confirm whether its last upload reached the account. A line that is in one of those earlier versions but not in this computer's version was removed on this computer on purpose: leave it out.
- Once the merged file is written in full, delete this computer's version.

Don't change Stella's memory files themselves or any other file: the app puts each merged file in place and copies it to the cloud and your other computers. Report in one or two lines what you merged.`,
  };
};
