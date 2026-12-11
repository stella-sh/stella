import { readFileSync } from "node:fs";
import path from "node:path";

export async function check(root) {
  const problems = [];
  const workflow = (name) => readFileSync(path.join(root, ".github", "workflows", name), "utf8");

  const launcherFiles = /^\s*files="([^"]+)"/m.exec(workflow("build-launchers.yml"))?.[1].split(" ") ?? [];
  if (launcherFiles.at(-1) !== "VERSION") {
    problems.push("build-launchers.yml: VERSION must upload last, so a launcher that sees it finds the binaries and sums");
  }

  return problems;
}
