// Release task adapter: the agent runtime supplies its own spawn_agent and local
// command runner. A worker never receives publication credentials or authority.
// Each call starts one wave, never a loop waiting on another OS. See DEPLOY.md.
import fs from "node:fs";
import path from "node:path";
import { read } from "../lib/desktop-release.mjs";

export async function dispatch({ phase, dir, line, commit, machines, spawn, start, launcher = {}, missing = [] }) {
  if (!["build", "gate"].includes(phase) || !/^[0-9a-f]{40}$/.test(commit)) throw new Error("Expected build|gate and an exact staged SHA.");
  if (missing.some((p) => !["linux-x64", "win-x64", "darwin-x64"].includes(p))) throw new Error("Unknown missing target.");
  if (!/^release-only\/stella-[a-z0-9.-]+$/.test(line)) throw new Error("Pass the pushed release-only/stella-* line.");
  const plan = read(path.join(dir, "plan.json"));
  if (!/^[0-9a-f]{40}$/.test(plan.source)) throw new Error("Prepare the exact release line first.");
  const gates = phase === "gate" ? plan.gates : ["linux", "win"].filter((os) => !missing.includes(`${os}-x64`)).map((os) => ({ os }));
  if (phase === "gate" && gates.length) {
    const url = `https://dl.stella.sh/app-bundles/stella-app-prod/${commit}/app-bundle.json?check=${Date.now()}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    const m = response.ok && await response.json();
    if (!m?.release || m.commit !== commit || gates.some(({ os }) => !m.platforms[os === "darwin" ? "darwin-arm64" : `${os}-x64`])) {
      throw new Error("Assemble the signed staged catalog before launching rehearsals.");
    }
  }
  for (const g of gates) {
    if (!machines[g.os] || (g.launcher && !launcher[g.os])) throw new Error(`Missing ${g.os} machine or candidate launcher artifact.`);
  }
  const transfer = `.transfers/desktop-release-${commit}`;
  const prefix = `Release line ${line} at ${plan.source}, app-source ${commit}. In a private checkout of the exact release line, never the installed app or a shared worktree. Do not publish, deploy, push or use a signing key. Read scripts/release-verify/README.md. Clean up your checkout and temporary files after returning evidence. No unit tests.`;
  const tasks = gates.map(({ os, legs, launcher: needsLauncher }) => {
    const build = `Build ONLY ${os}-x64: node scripts/publish-app-bundle.mjs build --namespace stella-app-prod --branch rune --staged --commit ${commit} --out <empty local dir>. Send the resulting ${commit}/ directory (one entry JSON and archive, preserve names) through hidden Stella Drive ${transfer}/${os}/ and report path + SHA256. No CI. If it fails report immediately, don't duplicate the build.`;
    const verify = `Run only the requested rehearsal, with desktop deps. ${os === "darwin" ? "Use swarm-bench run -- before bun." : ""} ${os === "win" ? "Use a short C:/stella-scratch path and keep the machine idle." : ""} bun scripts/release-verify/verify.ts --candidate staged --legs ${legs?.join(",")}${plan.engineChange ? " --idle-chat" : ""}${needsLauncher ? ` --launcher <extracted candidate from ${launcher[os]}>` : ""}. Confirm summary candidate ${commit}. Return its summary.json as ${transfer}/${os}.json, even on failure. Never treat a skip as a pass. If a check fails report at once including the first failure, not after retrying.`;
    return [os, () => spawn({ description: `Desktop ${phase} · ${os} · ${commit.slice(0, 8)}`, destination: machines[os], prompt: `${prefix}\n${phase === "build" ? build : verify}` })];
  });
  if (phase === "build") {
    if (typeof start !== "function") throw new Error("Supply start(argv) for Mac + missing-target builds.");
    const common = ["--namespace", "stella-app-prod", "--branch", "rune", "--commit", commit];
    const publish = (mode, ...args) => ["node", "scripts/publish-app-bundle.mjs", mode, ...common, ...args];
    tasks.push(["history", () => start(publish("history"))],
      ["darwin-arm64", () => start(publish("build", "--staged", "--upload"))],
      ["unavailable", () => start(["gh", "workflow", "run", "publish-app-bundles.yml", "--ref", line, "-f", `commit=${commit}`, "-f", `platforms=${["linux-arm64", "win-arm64", ...missing].join(",")}`, "-f", "publish=true", "-f", "uploadOnly=true"]) ]);
    if (!missing.includes("darwin-x64")) tasks.push(["darwin-x64", () => start(publish("build", "--staged", "--intel", "--upload", "--fallback-line", line))]);
  }
  // Persist ownership *before* starting. A restarted agent must collect the
  // original work, never assume a lost callback means a build was stopped.
  const journal = path.join(dir, `${commit}-${phase}.jsonl`);
  if (!tasks.length) return [];
  fs.writeFileSync(journal, `${JSON.stringify({ at: new Date(), lanes: tasks.map(([name]) => name) })}\n`, { flag: "wx" });
  return Promise.allSettled(tasks.map(async ([lane, go]) => {
    const result = await go();
    fs.appendFileSync(journal, `${JSON.stringify({ lane, at: new Date(), started: true, ...(typeof result === "string" && result.startsWith("Started ") ? { worker: result } : {}) })}\n`);
    return { lane, result };
  }));
}