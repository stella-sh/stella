import {
  CLOUD_TURN_ATTEMPT_DIRECTORY_FLAG,
  parseCloudTurnAttemptDirectory,
} from "@stella/contracts/cloud-turn-attempt";
import "@stella/node-shared/shared/http-proxy.js";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { markTurnStep, turnTimings } from "./turn-timing.js";
import type { AgentTurnInput, AgentTurnResult } from "./turn-state-helpers.js";

if (process.argv.includes("--attached-tool-client")) {
  const { attachedToolClientPaths, runAttachedToolClientAsync } = await import(
    "./attached-tool-client-core.js"
  );
  await runAttachedToolClientAsync(attachedToolClientPaths(process.argv));
  process.exit(0);
}

if (process.argv.includes("--claude-cli-refresh")) {
  const { CLAUDE_CLI_LOCK_HELD_FLAG, refreshCloudClaudeCli } = await import(
    "./claude-cli.js"
  );
  await refreshCloudClaudeCli({
    lockHeld: process.argv.includes(CLAUDE_CLI_LOCK_HELD_FLAG),
  }).catch(() => undefined);
  process.exit(0);
}

if (process.argv.includes("--warm")) {
  const { warmCloudClaudeCli } = await import("./claude-cli.js");
  await warmCloudClaudeCli();
  process.exit(0);
}

if (process.argv.includes("--warm-spare")) {
  const { runWarmSpareCli } = await import("./prewarm-claude-keeper.js");
  await runWarmSpareCli(process.argv);
  process.exit(0);
}

if (process.argv.includes("--attached-tool-host")) {
  const { runAttachedToolHostCli } = await import("./cli-attached-tool-host.js");
  await runAttachedToolHostCli(process.argv);
  process.exit(0);
}

const keeperControl = process.argv.indexOf("--code-keeper-control");
if (keeperControl >= 0) {
  const [action, threadId] = process.argv.slice(keeperControl + 1);
  if (!threadId || (action !== "stop" && action !== "status")) {
    console.error("usage: --code-keeper-control stop|status <threadId>");
    process.exit(2);
  }
  const { codeKeeperBackground, stopCodeKeeperWork } = await import("./code-keeper-client.js");
  const answer =
    action === "stop" ? await stopCodeKeeperWork(threadId) : { background: await codeKeeperBackground(threadId) };
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  process.exit(0);
}

if (process.argv.includes("--background-drive-save")) {
  try {
    const { runBackgroundDriveSaveCli } = await import("./cli-background-drive-save.js");
    await runBackgroundDriveSaveCli();
    process.exit(0);
  } catch {
    process.exit(1);
  }
}

if (process.argv.includes("--world-save")) {
  const access = {
    origin: process.env.STELLA_WORLD_ORIGIN ?? "",
    name: process.env.STELLA_WORLD_NAME ?? "",
    capability: process.env.STELLA_WORLD_CAPABILITY ?? "",
  };
  if (!access.origin || !access.name || !access.capability) {
    console.error("usage: STELLA_WORLD_ORIGIN, STELLA_WORLD_NAME and STELLA_WORLD_CAPABILITY must be set");
    process.exit(2);
  }
  const [{ saveWholeWorldProjection }, { WORLD_ROOT }] = await Promise.all([
    import("./world-sync.js"),
    import("./workspace-paths.js"),
  ]);
  const saved = await saveWholeWorldProjection({ root: WORLD_ROOT, access, backgroundSave: process.env.STELLA_BACKGROUND_SAVE === "1" }).then(
    (pushed) => ({ saved: true as const, ...(pushed.notSaved?.length ? { notSaved: pushed.notSaved.slice(0, 20) } : {}) }),
    (error: unknown) => ({ saved: false as const, error: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) }),
  );
  process.stdout.write(`${JSON.stringify(saved)}\n`);
  process.exit(saved.saved ? 0 : 1);
}

if (!process.argv.includes("--agent-turn")) {
  throw new Error("executor-cloud requires a supported command.");
}
const attemptFlag = process.argv.indexOf(CLOUD_TURN_ATTEMPT_DIRECTORY_FLAG);
const attempt = parseCloudTurnAttemptDirectory(
  attemptFlag >= 0 ? process.argv[attemptFlag + 1] : undefined,
);
if (!attempt) {
  throw new Error(
    `Agent turn requires ${CLOUD_TURN_ATTEMPT_DIRECTORY_FLAG} <attempt directory>.`,
  );
}

const rawInput = await readFile(attempt.input, "utf8");
await rm(attempt.input, { force: true });
markTurnStep("inputRead");
const parsedInput = JSON.parse(rawInput) as AgentTurnInput;

let result: AgentTurnResult;
if (parsedInput.role === "orchestrator") {
  const { runOrchestratorCliTurn } = await import("./cli-orchestrator-entry.js");
  markTurnStep("modulesLoaded");
  result = await runOrchestratorCliTurn(attempt, parsedInput);
} else {
  const [Effect, { runAgentTurn }] = await Promise.all([
    import("effect/Effect"),
    import("./agent-turn.js"),
  ]);
  markTurnStep("modulesLoaded");
  result = await Effect.runPromise(runAgentTurn(attempt, parsedInput));
}

markTurnStep("turnFinished");
const serialized = JSON.stringify({ ...result, timings: turnTimings() });
await writeFile(attempt.resultStaging, `${serialized}\n`, {
  encoding: "utf8",
  mode: 0o600,
});
await rename(attempt.resultStaging, attempt.result);
const Effect = await import("effect/Effect");
const stdoutFlushed = Effect.callback<void>((resume) => {
  process.stdout.write(`${serialized}\n`, () => resume(Effect.void));
});
await Effect.runPromise(
  Effect.raceFirst(stdoutFlushed, Effect.sleep(1_000)),
);
process.exit(0);
