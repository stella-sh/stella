export const VIEW_KIT_TOOL_NAME = "view_kit";

export const VIEW_KIT_TOOL_DESCRIPTION =
  "Checks a ```view block in your reply before you send it, or looks up the older TSX kit's components.\n\n" +
  "With `check` (a block's source, as it goes between the fences): for a block that is an HTML document (what you write now), says what would keep the page from drawing (not a whole document, too large, external or module scripts, iframes, WebSocket, Worker or WebGL); for an older bare-JSX block, checks it the way the chat compiles it (syntax, names the kit doesn't have, imports, icons) and which props the kit would ignore. " +
  "With `name` (a component, hook or `stella`): its props from the TSX kit's types and an example, only to change an older block. " +
  "With neither: every name the TSX kit has, by kind.";

export const VIEW_KIT_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    name: { type: "string", description: 'A kit name: "Table", "Slider", "useStorage", "stella".' },
    check: { type: "string", description: "A ```view block's source, without the fences." },
  },
};

export const VIEW_KIT_TOOL_SEARCH_TERMS = ["view kit", "inline view", "view block", "component props", "chart table slider"] as const;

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
    if (problems.length > 0) return { ok: true, text: `It wouldn't draw:\n${problems.map((p) => `- ${p}`).join("\n")}${warnings.length ? `\nAlso, the kit would ignore:\n${warnings.map((w) => `- ${w}`).join("\n")}` : ""}` };
    if (warnings.length > 0) return { ok: true, text: `It compiles, but the kit ignores what doesn't fit its types, so it won't look as written:\n${warnings.map((w) => `- ${w}`).join("\n")}\n${CHECK_ONLY}` };
    return { ok: true, text: `It compiles, and every component and prop is the kit's. ${CHECK_ONLY}` };
  }
  if (!name) return { ok: true, text: viewKitIndex() };
  const entry = viewKitEntry(name);
  return entry.ok ? { ok: true, text: entry.text } : { ok: false, error: entry.error };
}
/** What would keep a reply's ```view block from drawing, as the chat compiles it (no props check). */
export async function replyViewBlockProblems(source: string): Promise<string[]> {
  const { checkInlineView } = await import("@stella/views/kit-lookup");
  return (await checkInlineView(source)).problems;
}
