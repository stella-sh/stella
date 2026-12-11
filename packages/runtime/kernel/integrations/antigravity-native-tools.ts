/**
 * Stella's agents on Google Antigravity (`agy` 1.5) keep every tool Antigravity ships, as any Antigravity client
 * does; Stella only adds its own through MCP. The few of Antigravity's tools named here are shown under their own
 * names in Stella's history (`agy_<name>`); any other one shows as `agy_tool`.
 */
export type AntigravityRole = "orchestrator" | "worker";

export const ANTIGRAVITY_NATIVE_TOOLS = ["read_file", "write_file", "edit_file", "search_web"] as const;

/** Stella's own tools that do what one of Antigravity's does, left out so the model doesn't get two of each. */
const STELLA_TOOLS_REPLACED: Readonly<Record<string, readonly string[]>> = {
  read_file: ["Read"],
  write_file: ["Write"],
  edit_file: ["Edit", "apply_patch"],
  search_web: ["web"],
};

const ORCHESTRATOR_WITHHELD = ["Write", "Edit", "apply_patch", "Bash", "exec_command", "write_stdin", "Grep", "Glob"];

/**
 * Antigravity's tools can't be turned off (Stella doesn't change Antigravity's agent), so `builtinsOff` doesn't apply
 * here: its read, write, edit and web search tools are always there, and Stella's own versions of them are left out.
 */
export const resolveAntigravityToolSet = <T extends { name: string }>(args: {
  role: AntigravityRole;
  catalog: readonly T[];
  builtinsOff: boolean;
}): { nativeTools: readonly string[]; tools: T[] } => {
  const replaced = new Set<string>(args.role === "orchestrator" ? ORCHESTRATOR_WITHHELD : []);
  for (const name of ANTIGRAVITY_NATIVE_TOOLS) for (const stellaName of STELLA_TOOLS_REPLACED[name] ?? []) replaced.add(stellaName);
  return { nativeTools: ANTIGRAVITY_NATIVE_TOOLS, tools: args.catalog.filter((tool) => !replaced.has(tool.name)) };
};
