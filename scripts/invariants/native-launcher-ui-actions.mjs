import { readFileSync } from "node:fs";
import path from "node:path";

// The launcher window's actions (launcher/common/launcher_ui.h) are answered once, by the Rust supervisor all
// three OSes share (launcher/supervisor/src/ui.rs): every LUI_ACT_* needs its match arm.
export async function check(root) {
  const header = readFileSync(path.join(root, "launcher/common/launcher_ui.h"), "utf8");
  const enumBody = header.match(/typedef enum \{([^}]*)\} LuiActionKind;/)?.[1] ?? "";
  const actions = [...enumBody.matchAll(/\b(LUI_ACT_[A-Z_]+)\b/g)].map((m) => m[1]).filter((a) => a !== "LUI_ACT_NONE");
  if (actions.length === 0) return ["launcher_ui.h declares no LUI_ACT_* actions the check can find"];

  const ffi = readFileSync(path.join(root, "launcher/supervisor/src/ffi.rs"), "utf8");
  const ui = readFileSync(path.join(root, "launcher/supervisor/src/ui.rs"), "utf8");
  const problems = [];
  for (const action of new Set(actions)) {
    const value = header.match(new RegExp(`\\b${action}\\s*=\\s*(\\d+)`))?.[1];
    const mirrored = ffi.match(new RegExp(`pub const ${action}: c_int = (\\d+);`))?.[1];
    if (mirrored === undefined) problems.push(`launcher/supervisor/src/ffi.rs: no ${action}, an action of the launcher window`);
    else if (value !== undefined && value !== mirrored) problems.push(`launcher/supervisor/src/ffi.rs: ${action} is ${mirrored}, launcher_ui.h says ${value}`);
    if (!new RegExp(`\\b${action}\\s*=>`).test(ui)) problems.push(`the supervisor does not handle the launcher window's ${action} action (launcher/supervisor/src/ui.rs)`);
  }
  return problems;
}