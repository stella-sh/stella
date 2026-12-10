import {
  MAIN_MEMORY_DISPLAY_PATH,
  MAIN_MEMORY_INJECTED_MAX_CHARS,
  RULES_MEMORY_DISPLAY_PATH,
  RULES_MEMORY_MAX_CHARS,
  rulesMemoryCapNote,
} from "@stella/node-shared/memory/memory-layout";
import { isRulesCompatCopy, memoryGeneralPart } from "@stella/node-shared/memory/memory-layout-2";
import { shapeResidentMemoryDoc } from "@stella/node-shared/memory/resident-doc-shape";

export type TaskMemory = { main?: string; rules?: string };

export const startupDoc = (path: string, content: string | undefined): string | undefined =>
  content === undefined || content.trim() === ""
    ? undefined
    : `<startup_doc path="${path}">\n${content.trim()}\n</startup_doc>`;

/** rules.md while it still holds the user's own rules: a memory not yet on layout 2. The generated copy older
 *  versions read is left out, since main.md already carries its lines. */
export const legacyRules = (raw: string | null | undefined): string | undefined =>
  raw && raw.trim() && !isRulesCompatCopy(raw) ? raw : undefined;

export const rulesDoc = (raw: string | null | undefined): string | undefined => {
  const rules = legacyRules(raw);
  return startupDoc(
    RULES_MEMORY_DISPLAY_PATH,
    rules ? shapeResidentMemoryDoc(rules, RULES_MEMORY_MAX_CHARS, rulesMemoryCapNote) : undefined,
  );
};

const USER_CONTEXT_LEAD =
  "About the user and how they want things done, kept by Stella from what they have told her. Their boundaries hold for all your work; use judgment in applying the rest to your brief.";

/** What every task starts with: main.md above `## Areas` (and rules.md while it still holds the user's own rules). */
export const standingRulesSection = (memory: TaskMemory | null | undefined): string | undefined => {
  const general = memoryGeneralPart(memory?.main);
  const docs = [
    startupDoc(
      MAIN_MEMORY_DISPLAY_PATH,
      general ? shapeResidentMemoryDoc(general, MAIN_MEMORY_INJECTED_MAX_CHARS) : undefined,
    ),
    rulesDoc(memory?.rules),
  ].filter((doc): doc is string => doc !== undefined);
  return docs.length ? `${USER_CONTEXT_LEAD}\n${docs.join("\n")}` : undefined;
};