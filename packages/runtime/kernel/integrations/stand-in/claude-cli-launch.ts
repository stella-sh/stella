import fs from "node:fs";
import { isStandInActive } from "@stella/contracts/stand-in";
import { bunExecutable } from "../../shared/bun-executable.js";
import { resolveRuntimeSourceAsset } from "../../shared/runtime-paths.js";
import type { CliCheck, CliInstall, CliLaunch } from "../cli-keeper.js";

export const STAND_IN_CLAUDE_CLI_VERSION = "2.1.337";

export const standInClaudeCliScript = (): string => resolveRuntimeSourceAsset("kernel", "integrations", "stand-in", "claude-cli.ts");

export const claudeCliCommand = (
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } =>
  isStandInActive(env) && executable === standInClaudeCliScript()
    ? { command: bunExecutable(), args: [executable, ...args] }
    : { command: executable, args: [...args] };

const identity = (file: string): string => {
  try {
    const stat = fs.statSync(file);
    return `stand-in:${file}:${stat.mtimeMs}:${stat.size}:${STAND_IN_CLAUDE_CLI_VERSION}`;
  } catch {
    return `stand-in:${file}:${STAND_IN_CLAUDE_CLI_VERSION}`;
  }
};

export const standInClaudeCliLaunch = async (): Promise<CliLaunch> => {
  const executable = standInClaudeCliScript();
  return { executable, version: STAND_IN_CLAUDE_CLI_VERSION, identity: identity(executable) };
};

export const standInClaudeCliInspect = async <Method extends string>(
  method: Method,
): Promise<{ install: CliInstall<Method>; check: CliCheck }> => {
  const executable = standInClaudeCliScript();
  return { install: { launcher: executable, method, executable }, check: { ok: true, version: STAND_IN_CLAUDE_CLI_VERSION } };
};