import { readdirSync, readFileSync } from "node:fs";
import { CODE_RUNTIME_PROCESS_ARG } from "../kernel/shared/sleep-holds.js";

const isCodeRuntime = (pid: string): boolean => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(CODE_RUNTIME_PROCESS_ARG);
  } catch {
    return false;
  }
};

export const hasLiveChildProcesses = (): boolean => {
  if (process.platform !== "linux") return false;
  let tasks: string[];
  try {
    tasks = readdirSync("/proc/self/task");
  } catch {
    return false;
  }
  for (const task of tasks) {
    let children: string[];
    try {
      children = readFileSync(`/proc/self/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
    } catch {
      continue;
    }
    if (children.some((pid) => !isCodeRuntime(pid))) return true;
  }
  return false;
};