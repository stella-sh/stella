import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, statfsSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { forkDelayed } from "./effect-timers.js";

// A supervisor without a user manager (including a jailed desktop copy) can
// supply an already delegated, separate cgroup v2 subtree instead.
export const TASK_CGROUP_ENV = "STELLA_TASK_CGROUP";
const CGROUP_FS = "/sys/fs/cgroup";
const read = (file: string) => readFileSync(file, "utf8").trim();

export const linuxProcessGroup = (pid: number | "self"): string | undefined => {
  try {
    const entry = read(`/proc/${pid}/cgroup`).split("\n").find((line) => line.startsWith("0::/"));
    if (entry && !entry.split("/").includes("..")) return path.join(CGROUP_FS, entry.slice(3));
  } catch {}
  return undefined;
};

export const linuxTaskBudget = () => {
  const swapKiB = Number(read("/proc/meminfo").match(/^SwapTotal:\s+(\d+) kB$/m)?.[1]);
  return {
    memory: Math.floor(os.totalmem() * 0.8),
    swap: swapKiB > 0 ? Math.floor(swapKiB * 1024 * 0.5) : undefined,
  };
};

export const validateTaskRoot = (dir: string) => {
  const root = realpathSync(dir);
  const current = linuxProcessGroup("self");
  const app = current?.match(/^.*\.(?:scope|service)(?=\/|$)/)?.[0] ?? current;
  if (!app || !current || !root.startsWith(`${CGROUP_FS}/`) || root === app || root.startsWith(`${app}/`) || app.startsWith(`${root}/`)) {
    throw new Error("The task cgroup must be separate from Stella's unit.");
  }
  // A move also requires write access at the nearest common ancestor.
  let common = root;
  while (common !== CGROUP_FS && !current.startsWith(`${common}/`)) common = path.dirname(common);
  accessSync(path.join(common, "cgroup.procs"), constants.W_OK);
  const CGROUP2_SUPER_MAGIC = 0x63677270;
  if (statfsSync(root).type !== CGROUP2_SUPER_MAGIC) throw new Error("A cgroup v2 filesystem is required.");
  if (!read(`${root}/cgroup.subtree_control`).split(/\s+/).includes("memory") || read(`${root}/memory.oom.group`) !== "0") {
    throw new Error("The task cgroup needs the memory controller and individual OOM handling.");
  }
  accessSync(root, constants.W_OK);
  return root;
};

// A delegated cgroup must have no processes of its own to enable +memory.
// Keep the scope alive in a separate leaf until the worker's pipe closes.
const KEEP_SCOPE = "echo ready; read -r _ || :";

export type LinuxTaskScope = { root: string; pid: number; alive: () => boolean };

/** One request per runtime, never one per command. OOMPolicy=continue is
 * essential: systemd must not stop every job when one leaf hits its limit. */
export const openLinuxTaskScope = async (budget = linuxTaskBudget()): Promise<LinuxTaskScope> => {
  const unit = `stella-tasks-${randomUUID()}.scope`;
  const { memory, swap } = budget;
  const manager = ["/usr/bin/systemd-run", "/bin/systemd-run", "/run/current-system/sw/bin/systemd-run"].find((file) => {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (!manager) throw new Error("systemd-run is unavailable.");
  const child = spawn(manager, [
    "--user", "--scope", "--collect", "--quiet", `--unit=${unit}`,
    "-p", "Delegate=yes", "-p", "OOMPolicy=continue", "-p", `MemoryMax=${memory}`,
    ...(swap !== undefined ? ["-p", `MemorySwapMax=${swap}`] : []),
    "--", "/bin/sh", "-ec", KEEP_SCOPE, "stella-task-keeper",
  ], {
    cwd: "/",
    env: {
      PATH: "/usr/bin:/bin", HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin?.on("error", () => {});
  let error = "";
  child.stderr?.on("data", (data) => { error = (error + data).slice(-512); });
  const alive = () => child.exitCode === null && child.signalCode === null;
  await new Promise<void>((resolve, reject) => {
    const cancel = forkDelayed(10_000, () => {
      reject(new Error("Timed out waiting for the systemd user manager."));
      child.stdin?.end();
      if (alive()) child.kill("SIGKILL");
    });
    child.once("error", (err) => { cancel(); reject(err); });
    child.once("close", () => { cancel(); reject(new Error(error.trim() || "Task scope exited before delegation.")); });
    child.stdout?.once("data", () => {
      cancel();
      resolve();
    });
  });
  try {
    const root = child.pid && linuxProcessGroup(child.pid);
    if (!child.pid || !alive() || !root || path.basename(root) !== unit) throw new Error("Invalid task scope.");
    mkdirSync(`${root}/keeper`);
    writeFileSync(`${root}/keeper/cgroup.procs`, String(child.pid));
    writeFileSync(`${root}/cgroup.subtree_control`, "+memory");
    validateTaskRoot(root);
    child.unref();
    for (const pipe of [child.stdin, child.stdout, child.stderr]) (pipe as { unref?: () => void }).unref?.();
    return { root, pid: child.pid, alive };
  } catch (error) {
    child.stdin.end();
    throw error;
  }
};
