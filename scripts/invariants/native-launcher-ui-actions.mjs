import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const skip = { windows: new Set(["LUI_ACT_DRAG"]) };

export async function check(root) {
  const header = readFileSync(path.join(root, "launcher/common/launcher_ui.h"), "utf8");
  const enumBody = header.match(/typedef enum \{([^}]*)\} LuiActionKind;/)?.[1] ?? "";
  const actions = [...enumBody.matchAll(/\b(LUI_ACT_[A-Z_]+)\b/g)].map((m) => m[1]).filter((a) => a !== "LUI_ACT_NONE");
  if (actions.length === 0) return ["launcher_ui.h declares no LUI_ACT_* actions the check can find"];

  const macosDir = path.join(root, "launcher/macos/Sources/StellaLauncher");
  const launchers = {
    linux: readFileSync(path.join(root, "launcher/linux/stella-launcher.c"), "utf8"),
    macos: readdirSync(macosDir)
      .filter((name) => name.endsWith(".swift"))
      .map((name) => readFileSync(path.join(macosDir, name), "utf8"))
      .join("\n"),
    windows: readFileSync(path.join(root, "launcher/windows/stella-launcher.cpp"), "utf8"),
  };

  const problems = [];
  for (const action of new Set(actions)) {
    for (const [platform, source] of Object.entries(launchers)) {
      if (skip[platform]?.has(action)) continue;
      if (!new RegExp(`case ${action}\\b`).test(source)) {
        problems.push(`the ${platform} launcher does not handle the launcher window's ${action} action`);
      }
    }
  }
  return problems;
}
