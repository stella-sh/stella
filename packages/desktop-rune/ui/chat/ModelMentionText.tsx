import { findDelegatedModelMentions } from "@stella/contracts/model-mentions";
import type { Run } from "../rune";
import { radius } from "@/theme";

export const MENTION_BOX: Run["box"] = { radius: radius.xs };
export const USER_MENTION_BOX: Run["box"] = { pad: 4, margin: 1, radius: radius.xs };

export function modelMentionRuns(text: string, mention: { color: string; bg: string }, box: Run["box"] = MENTION_BOX): Run[] {
  const mentions = findDelegatedModelMentions(text);
  if (mentions.length === 0) return [{ t: text }];
  const runs: Run[] = [];
  let cursor = 0;
  for (const m of mentions) {
    if (m.start > cursor) runs.push({ t: text.slice(cursor, m.start) });
    runs.push({ t: text.slice(m.start, m.end), c: mention.color, bg: mention.bg, box });
    cursor = m.end;
  }
  if (cursor < text.length) runs.push({ t: text.slice(cursor) });
  return runs;
}
