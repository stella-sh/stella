export const VIEW_KIT_TOOL_NAME = "view_kit";

export const VIEW_KIT_TOOL_DESCRIPTION =
  "Rune for a ```view block inside a reply. Start with // @stella/rune 1 on its own line, then consts and one JSX root. ui (@rune/ui), stella and view are in scope. Games and 3D need a saved Rune file via view, not a reply block. " +
  "Pass name for props and an example, check for the block's source without fences, or neither for the index. Checking does not send the block.";
export const VIEW_KIT_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    name: { type: "string", description: 'A Rune name: "row", "ui.Slider", "value", "stella".' },
    check: { type: "string", description: "A ```view block's source, without the fences." },
  },
};

export const VIEW_KIT_TOOL_SEARCH_TERMS = ["view kit", "inline view", "view block", "Rune", "@rune/ui", "component props", "chart checklist slider"] as const;

export const VIEW_KIT_TOOL_REPLAY = "safe" as const;

/** The tool's answer as text: the index, one entry, or a block's check. */
// A checked block isn't shown anywhere yet: it draws once it is in the reply.
const CHECK_ONLY = "Nothing is shown yet: put the block in your reply inside ```view fences.";

export async function viewKitAnswer(args: Record<string, unknown>): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const { viewKitEntry, viewKitIndex, checkInlineView } = await import("@stella/views/kit-lookup");
  const check = typeof args.check === "string" ? args.check : null;
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (check !== null) {
    if (!check.trim()) return { ok: false, error: "check is empty: pass the block's source, without the fences." };
    const { problems, warnings } = await checkInlineView(check, { props: true });
    if (problems.length > 0) return { ok: true, text: `It wouldn't draw:\n${problems.map((p) => `- ${p}`).join("\n")}${warnings.length ? `\nAlso check:\n${warnings.map((w) => `- ${w}`).join("\n")}` : ""}` };
    if (warnings.length > 0) return { ok: true, text: `It compiles, but check these Rune types:\n${warnings.map((w) => `- ${w}`).join("\n")}\n${CHECK_ONLY}` };
    return { ok: true, text: `It compiles as an inline Rune block. ${CHECK_ONLY}` };
  }
  if (!name) return { ok: true, text: viewKitIndex() };
  const entry = viewKitEntry(name);
  return entry.ok ? { ok: true, text: entry.text } : { ok: false, error: entry.error };
}
/** The same for one part drawn straight in a reply's prose; a tag Rune doesn't have fails only when it draws, so it is named here. */
export async function drawnPartProblems(source: string): Promise<string[]> {
  const [{ RUNE_TAGS }, problems] = await Promise.all([import("@stella/views/rune-contract"), replyViewBlockProblems(source)]);
  const tags = new Set([...source.matchAll(/<\/([a-z]\w*)\s*>|<([a-z]\w*)(?=[\s/])[^<>]*\/>/gu)].map((match) => match[1] ?? match[2]!));
  return [...problems, ...[...tags].filter((tag) => !RUNE_TAGS.includes(tag)).map((tag) => `<${tag}> is not a Rune tag. Rune has ${RUNE_TAGS.join(", ")}.`)];
}
/** What would keep a reply's ```view block from drawing, as the chat compiles it (no props check). */
export async function replyViewBlockProblems(source: string): Promise<string[]> {
  const { checkInlineView } = await import("@stella/views/kit-lookup");
  return (await checkInlineView(source)).problems;
}
