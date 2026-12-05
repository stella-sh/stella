import { readdirSync, readFileSync } from "node:fs";

export const hasLiveChildProcesses = (): boolean => {
  if (process.platform !== "linux") return false;
  let tasks: string[];
  try {
    tasks = readdirSync("/proc/self/task");
  } catch {
    return false;
  }
  for (const task of tasks) {
    try {
      if (readFileSync(`/proc/self/task/${task}/children`, "utf8").trim()) return true;
    } catch {
    }
  }
  return false;
};
