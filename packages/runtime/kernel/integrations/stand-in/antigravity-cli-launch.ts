import { statSync } from "node:fs";
import { isStandInActive } from "@stella/contracts/stand-in";
import { bunExecutable } from "../../shared/bun-executable.js";
import { resolveRuntimeSourceAsset } from "../../shared/runtime-paths.js";
import type { CliLaunch } from "../cli-keeper.js";

export const STAND_IN_AGY_VERSION = "1.5.24";

export const isAntigravityStandIn = (): boolean => isStandInActive(process.env);

export const standInAntigravityScript = (): string => resolveRuntimeSourceAsset("kernel", "integrations", "stand-in", "antigravity-cli.ts");

export const standInAntigravityLaunch = (): CliLaunch => {
  const script = standInAntigravityScript();
  let stamp = "missing";
  try {
    const stat = statSync(script);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {}
  return { executable: script, version: STAND_IN_AGY_VERSION, identity: `stand-in:${script}:${stamp}:${STAND_IN_AGY_VERSION}` };
};

export const antigravityCommand = (executable: string, args: readonly string[]): { command: string; args: string[] } =>
  isAntigravityStandIn() && executable === standInAntigravityScript()
    ? { command: bunExecutable(), args: [executable, ...args] }
    : { command: executable, args: [...args] };