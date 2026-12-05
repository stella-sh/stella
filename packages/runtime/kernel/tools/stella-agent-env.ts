import path from "path";
import { LENT_AI_FILE_ENV, LENT_AI_FILE_PARTS } from "@stella/contracts/lent-ai";
import { taskProcessEnvironment } from "../shared/task-processes.js";
import { hostRendersViews } from "./views-env.js";

export const stellaAgentShellEnvironment = (context: {
  stellaAppDir?: string;
  stellaDataDir?: string;
  agentId?: string;
}): Record<string, string> => {
  const env: Record<string, string> = {};
  if (context.stellaAppDir) {
    env.STELLA_APP_DIR = path.resolve(context.stellaAppDir);
  }
  if (context.stellaDataDir && process.env.STELLA_DRAFT_COPY !== "1") {
    env.STELLA_DRAFTS_DIR = path.join(
      path.resolve(context.stellaDataDir),
      "drafts",
    );
    env[LENT_AI_FILE_ENV] = path.join(path.resolve(context.stellaDataDir), ...LENT_AI_FILE_PARTS);
  }
  if (hostRendersViews()) env.STELLA_VIEWS = "1";
  if (context.agentId) {
    env.STELLA_AGENT_ID = context.agentId;
    if (context.stellaDataDir) {
      Object.assign(env, taskProcessEnvironment(context.stellaDataDir, context.agentId));
    }
  }
  return env;
};
