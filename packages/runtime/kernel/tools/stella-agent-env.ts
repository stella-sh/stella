import path from "path";
import { LENT_AI_FILE_ENV, LENT_AI_FILE_PARTS } from "@stella/contracts/lent-ai";
import { resolveSourceAppDir, RUNNING_APP_DIR_ENV } from "@stella/node-shared/shared/prebuilt-release.js";
import { taskProcessEnvironment } from "../shared/task-processes.js";
import { hostRendersViews } from "./views-env.js";
import { agentGitConfigEnvironment } from "./shell/git-config-env.js";
import { ensureGitGuard, GIT_GUARD_ENV } from "./shell/git-guard.js";

export const stellaAgentShellEnvironment = (context: {
  stellaAppDir?: string;
  stellaDataDir?: string;
  agentId?: string;
}): Record<string, string> => {
  const env: Record<string, string> = {};
  if (context.stellaAppDir) {
    // Agent shells work on the editable checkout (modify-stella drafts, git, bun): when Stella runs from an immutable
    // release slot that is the source checkout beside it, not the slot.
    const running = path.resolve(context.stellaAppDir);
    env.STELLA_APP_DIR = process.env.STELLA_SOURCE_DIR?.trim() || resolveSourceAppDir(running);
    env[RUNNING_APP_DIR_ENV] = running;
  }
  if (context.stellaDataDir && process.env.STELLA_DRAFT_COPY !== "1") {
    env.STELLA_DRAFTS_DIR = path.join(
      path.resolve(context.stellaDataDir),
      "drafts",
    );
    env[LENT_AI_FILE_ENV] = path.join(path.resolve(context.stellaDataDir), ...LENT_AI_FILE_PARTS);
  }
  if (hostRendersViews()) env.STELLA_VIEWS = "1";
  if (context.stellaDataDir) {
    const guard = ensureGitGuard(context.stellaDataDir);
    if (guard) env[GIT_GUARD_ENV] = guard;
  }
  if (context.agentId) {
    env.STELLA_AGENT_ID = context.agentId;
    if (context.stellaDataDir) {
      Object.assign(env, taskProcessEnvironment(context.stellaDataDir, context.agentId));
    }
  }
  Object.assign(env, agentGitConfigEnvironment({ ...process.env, ...env }));
  return env;
};
