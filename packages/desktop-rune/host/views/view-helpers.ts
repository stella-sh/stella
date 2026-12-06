import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { basename, dirname, extname, join } from "node:path";
import { verifyViewHelper } from "@stella/views/helper-trust";
import { VIEW_FILE_RE, viewKey } from "@stella/views/paths";
import { watchDir } from "./dir-watch";
import { bunExecutable } from "@stella/node-shared/shared/bun-executable";

export const HELPER_EXTENSIONS = ["py", "ts", "js", "mjs"] as const;
export const HELPER_TOKEN_HEADER = "x-stella-helper-token";

const START_MS = 20_000;
const READY_POLL_MS = [10, 15, 25, 40, 60, 100] as const;
const REAPER_IDLE_MS = 250;
const GRACE_MS = 5_000;
const TERM_MS = 2_000;
const LOG_LINES = 40;
const MAX_RESTARTS = 3;

export const helperFileFor = (viewFile: string): string | null => {
  if (!VIEW_FILE_RE.test(viewFile)) return null;
  const base = viewFile.replace(VIEW_FILE_RE, "");
  for (const ext of HELPER_EXTENSIONS) {
    const file = `${base}.helper.${ext}`;
    if (existsSync(file)) return file;
  }
  return null;
};

const stampOf = (file: string | null): string | null => {
  if (!file) return null;
  try {
    const stat = statSync(file);
    return `${file}:${stat.ino}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
};

const commandFor = (file: string): { command: string; args: string[]; env: Record<string, string> } => {
  if (extname(file) === ".py") return process.platform === "win32" ? { command: "py", args: ["-3", "-u", file], env: {} } : { command: "python3", args: ["-u", file], env: {} };
  // A compiled (AOT) host is a Bun too, with BUN_BE_BUN.
  return { command: bunExecutable(), args: ["run", file], env: { BUN_BE_BUN: "1" } };
};

const freePort = (preferred = 0): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (error) => (preferred ? freePort(0).then(resolve, reject) : reject(error)));
    server.listen({ host: "127.0.0.1", port: preferred, exclusive: true }, () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });

const accepts = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

const LINUX_BOOT_ID: string | null = (() => {
  if (process.platform !== "linux") return null;
  try {
    const id = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return id || null;
  } catch {
    return null;
  }
})();

/** Linux `/proc/<pid>/stat` field 22 (process start ticks since boot): instant read, zero subprocess fork. */
const linuxStartTicksOf = (pid: number): string | null => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const fields = stat.slice(close + 2).split(" ");
    const startTicks = fields[19];
    return startTicks || null;
  } catch {
    return null;
  }
};

const linuxStartTimeOf = (pid: number): string | null => {
  if (!LINUX_BOOT_ID) return null;
  const ticks = linuxStartTicksOf(pid);
  return ticks ? `linux:${LINUX_BOOT_ID}:${ticks}` : null;
};

const psStartTimeOf = (pid: number): string | null => {
  if (process.platform === "win32") return null;
  const out = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
  const text = out.status === 0 ? out.stdout.trim() : "";
  return text || null;
};

const startTimeOf = (pid: number): string | null => {
  if (process.platform === "win32") return null;
  if (process.platform === "linux") return linuxStartTimeOf(pid) ?? psStartTimeOf(pid);
  return psStartTimeOf(pid);
};

/**
 * Whether `pid` is still the exact process whose start time was recorded.
 * Fails closed on cross-boot or ambiguous legacy `linux:<ticks>` stamps lacking a boot ID.
 */
const sameStartTime = (pid: number, expected: string): boolean => {
  if (expected.startsWith("linux:")) {
    if (process.platform !== "linux" || !LINUX_BOOT_ID) return false;
    const rest = expected.slice(6);
    const sep = rest.indexOf(":");
    if (sep <= 0) return false;
    const bootId = rest.slice(0, sep);
    const ticks = rest.slice(sep + 1);
    if (!ticks || bootId !== LINUX_BOOT_ID) return false;
    return linuxStartTicksOf(pid) === ticks;
  }
  return psStartTimeOf(pid) === expected;
};

const groupAlive = (pid: number): boolean => {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0);
    return true;
  } catch {
    return false;
  }
};

const signalGroup = (pid: number, signal: NodeJS.Signals) => {
  if (process.platform === "win32") {
    if (signal === "SIGKILL" || signal === "SIGTERM") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5_000 });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
};

const REAPER = `
const groups = new Map();
const win = process.platform === "win32";
const { spawnSync } = require("node:child_process");
const { rmSync } = require("node:fs");
const sig = (pid, s) => { if (win) { spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); return; } try { process.kill(-pid, s); } catch {} };
const alive = (pid) => { try { process.kill(win ? pid : -pid, 0); return true; } catch { return false; } };
const forget = () => { for (const [pid, record] of groups) if (!alive(pid)) { if (record) rmSync(record, { force: true }); groups.delete(pid); } };
let reaping = false;
const reap = () => {
  if (reaping) return; reaping = true;
  for (const pid of groups.keys()) sig(pid, "SIGTERM");
  const started = Date.now();
  let killed = false;
  const tick = () => {
    forget();
    if (groups.size === 0) process.exit(0);
    const waited = Date.now() - started;
    if (!killed && waited >= ${TERM_MS}) { killed = true; for (const pid of groups.keys()) sig(pid, "SIGKILL"); }
    // A group that outlives SIGKILL this long (stuck in the kernel) keeps its record for the next host's sweep.
    if (waited >= ${TERM_MS + 5_000}) process.exit(0);
    setTimeout(tick, 100);
  };
  tick();
};
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    const space = line.indexOf(" ");
    const pid = Number(line.slice(1, space < 0 ? undefined : space));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (line[0] === "+") groups.set(pid, space < 0 ? "" : line.slice(space + 1)); else if (line[0] === "-") groups.delete(pid);
  }
});
process.stdin.on("end", reap);
process.stdin.on("close", reap);
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, reap);
`;

type Helper = {
  viewFile: string;
  file: string;
  port: number;
  token: string;
  holds: number;
  child: ChildProcess | null;
  state: "idle" | "starting" | "ready" | "failed";
  error: string | null;
  log: string[];
  ready: { promise: Promise<string>; resolve: (url: string) => void; reject: (error: Error) => void };
  stopTimer: ReturnType<typeof setTimeout> | null;
  forgotten: boolean;
  unwatch: (() => void) | null;
  stamp: string | null;
  restarts: number[];
  generation: number;
};

const deferred = () => {
  let resolve!: (url: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
};

export function createViewHelpers(dataDir: () => string) {
  const helpers = new Map<string, Helper>();
  const pidDir = () => join(dataDir(), "views", "helper-pids");
  const childStamps = new Map<number, string | null>();
  const retiringTimers = new Map<number, ReturnType<typeof setTimeout>>();
  let reaper: ChildProcess | null = null;
  const reaperPids = new Set<number>();
  let reaperIdleTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearRetiringTimer = (pid: number) => {
    const timer = retiringTimers.get(pid);
    if (timer) {
      clearTimeout(timer);
      retiringTimers.delete(pid);
    }
  };

  const scheduleReaperIdle = () => {
    if (reaperIdleTimer || !reaper || reaperPids.size > 0 || disposed) return;
    reaperIdleTimer = setTimeout(() => {
      reaperIdleTimer = null;
      if (reaperPids.size > 0 || disposed || !reaper) return;
      const closing = reaper;
      reaper = null;
      try {
        closing.stdin?.end();
      } catch {}
    }, REAPER_IDLE_MS);
    reaperIdleTimer.unref?.();
  };

  const tellReaper = (line: string) => {
    if (disposed) return;
    const op = line[0];
    const space = line.indexOf(" ");
    const pid = Number(line.slice(1, space < 0 ? undefined : space));
    if (op === "-") {
      if (Number.isInteger(pid) && pid > 0) reaperPids.delete(pid);
      if (reaper) {
        try {
          reaper.stdin?.write(`${line}\n`);
        } catch {}
        scheduleReaperIdle();
      }
      return;
    }
    if (reaperIdleTimer) {
      clearTimeout(reaperIdleTimer);
      reaperIdleTimer = null;
    }
    if (op === "+" && Number.isInteger(pid) && pid > 0) reaperPids.add(pid);
    if (!reaper) {
      const proc = spawn(bunExecutable(), ["-e", REAPER], { stdio: ["pipe", "ignore", "ignore"], env: { ...process.env, BUN_BE_BUN: "1" }, windowsHide: true });
      reaper = proc;
      proc.unref();
      proc.on("exit", () => {
        if (reaper === proc) reaper = null;
      });
      (proc.stdin as unknown as { unref?: () => void } | null)?.unref?.();
    }
    reaper.stdin?.write(`${line}\n`);
  };

  const sweep = () => {
    let names: string[] = [];
    try {
      names = readdirSync(pidDir());
    } catch {
      return;
    }
    for (const name of names) {
      const file = join(pidDir(), name);
      try {
        const record = JSON.parse(readFileSync(file, "utf8")) as { pid?: number; started?: string | null; host?: number };
        if (record.host === process.pid) continue;
        const pid = Number(record.pid);
        const alive = Number.isInteger(pid) && pid > 0 && groupAlive(pid);
        if (alive && record.started && sameStartTime(pid, record.started)) {
          const expected = record.started;
          console.error(`[views] stopping a helper an earlier Stella left running (pid ${pid})`);
          signalGroup(pid, "SIGTERM");
          setTimeout(() => {
            if (groupAlive(pid) && sameStartTime(pid, expected)) signalGroup(pid, "SIGKILL");
          }, TERM_MS).unref?.();
        }
      } catch {
        // A half-written record.
      }
      rmSync(file, { force: true });
    }
  };
  sweep();

  const record = (pid: number, helper: Helper) => {
    const started = startTimeOf(pid);
    childStamps.set(pid, started);
    try {
      mkdirSync(pidDir(), { recursive: true });
      writeFileSync(join(pidDir(), `${pid}.json`), JSON.stringify({ pid, started, host: process.pid, file: helper.file }));
    } catch (error) {
      console.error("[views] couldn't record a helper:", error);
    }
  };
  const unrecord = (pid: number) => {
    clearRetiringTimer(pid);
    childStamps.delete(pid);
    rmSync(join(pidDir(), `${pid}.json`), { force: true });
  };

  const note = (helper: Helper, text: string) => {
    for (const line of text.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      helper.log.push(line.length > 400 ? `${line.slice(0, 400)}…` : line);
      if (helper.log.length > LOG_LINES) helper.log.shift();
      if (process.env.STELLA_VIEWS_LOG === "1") console.error(`[helper ${basename(helper.file)}] ${line}`);
    }
  };

  const failure = (helper: Helper, why: string) => {
    const tail = helper.log.slice(-12).join("\n");
    return `${basename(helper.file)} ${why}${tail ? `:\n${tail}` : ""}`;
  };

  const refusal = (viewFile: string, file: string | null = helperFileFor(viewFile)): string | null => {
    if (!file) return null;
    const verdict = verifyViewHelper(dataDir(), viewFile, file);
    if (verdict.ok) return null;
    return verdict.reason === "untrusted"
      ? `${basename(file)} doesn't run: Stella didn't save this App on this computer, and a helper is code with your permissions. To use it, have Stella save the App with the view tool (its helper).`
      : `${basename(file)} changed since Stella saved it, so it doesn't run: save the App again with the view tool (its helper) to approve this version.`;
  };

  const kill = (helper: Helper): Promise<void> => {
    const child = helper.child;
    helper.child = null;
    if (!child?.pid) return Promise.resolve();
    const pid = child.pid;
    const expectedStamp = childStamps.get(pid) ?? null;
    const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>((resolve) => child.once("exit", () => resolve()));
    signalGroup(pid, "SIGTERM");
    const settle = (killed: boolean) => {
      retiringTimers.delete(pid);
      if (!groupAlive(pid)) {
        tellReaper(`-${pid}`);
        unrecord(pid);
        return;
      }
      if (killed) return;
      const stillLeader = expectedStamp ? sameStartTime(pid, expectedStamp) : true;
      const leaderGone = !expectedStamp ? false : (() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      })();
      if (stillLeader || leaderGone) {
        signalGroup(pid, "SIGKILL");
      } else {
        // PID was recycled by an unrelated process: do not signal it.
        tellReaper(`-${pid}`);
        unrecord(pid);
        return;
      }
      const next = setTimeout(() => settle(true), 500);
      next.unref?.();
      retiringTimers.set(pid, next);
    };
    clearRetiringTimer(pid);
    const timer = setTimeout(() => settle(false), TERM_MS);
    timer.unref?.();
    retiringTimers.set(pid, timer);
    return exited;
  };

  const start = async (helper: Helper, fresh = true) => {
    if (helper.child || disposed) return;
    if (fresh) helper.log = [];
    const generation = ++helper.generation;
    helper.state = "starting";
    helper.error = null;
    helper.port = await freePort(helper.port);
    if (generation !== helper.generation || helper.holds === 0 || disposed) return;
    const data = join(dataDir(), "views", "helper-data", viewKey(helper.viewFile));
    mkdirSync(data, { recursive: true });
    const refused = refusal(helper.viewFile, helper.file);
    if (refused) {
      helper.state = "failed";
      helper.error = refused;
      helper.ready.reject(new Error(refused));
      return;
    }
    const { command, args, env } = commandFor(helper.file);
    helper.stamp = stampOf(helper.file);
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: data,
        env: {
          ...process.env,
          ...env,
          PORT: String(helper.port),
          STELLA_HELPER_PORT: String(helper.port),
          STELLA_HELPER_TOKEN: helper.token,
          STELLA_HELPER_DATA: data,
          PYTHONUNBUFFERED: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      helper.state = "failed";
      helper.error = `${basename(helper.file)} couldn't start: ${error instanceof Error ? error.message : String(error)}`;
      helper.ready.reject(new Error(helper.error));
      return;
    }
    helper.child = child;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => note(helper, d));
    child.stderr?.on("data", (d: string) => note(helper, d));
    const pid = child.pid;
    if (pid) {
      record(pid, helper);
      tellReaper(`+${pid} ${join(pidDir(), `${pid}.json`)}`);
    }
    child.once("error", (error) => {
      note(helper, String(error.message));
    });
    child.once("exit", (code, signal) => {
      if (pid) {
        if (!groupAlive(pid)) {
          tellReaper(`-${pid}`);
          unrecord(pid);
        } else if (helper.child !== child) {
          // Stopped by us: kill() finishes it with its own per-PID timer.
        } else {
          signalGroup(pid, "SIGKILL");
          tellReaper(`-${pid}`);
          unrecord(pid);
        }
      }
      if (helper.child !== child) return;
      helper.child = null;
      const why = signal ? `stopped (${signal})` : `exited with code ${code}`;
      if (helper.state === "starting") {
        helper.state = "failed";
        helper.error = failure(helper, `${why} before it listened on port ${helper.port}`);
        helper.ready.reject(new Error(helper.error));
        return;
      }
      const now = Date.now();
      helper.restarts = helper.restarts.filter((t) => now - t < 60_000);
      if (helper.holds > 0 && helper.restarts.length < MAX_RESTARTS) {
        helper.restarts.push(now);
        note(helper, `[stella] the helper ${why}; starting it again`);
        helper.ready = deferred();
        setTimeout(() => void start(helper, false), 500).unref?.();
        return;
      }
      helper.state = "failed";
      helper.error = failure(helper, why);
      helper.ready = deferred();
      helper.ready.reject(new Error(helper.error));
    });
    const until = Date.now() + START_MS;
    let pollStep = 0;
    while (helper.child === child && helper.state === "starting") {
      if (await accepts(helper.port)) {
        if (helper.child !== child) return;
        helper.state = "ready";
        helper.ready.resolve(`http://127.0.0.1:${helper.port}`);
        return;
      }
      if (Date.now() > until) {
        helper.state = "failed";
        helper.error = failure(helper, `didn't listen on port ${helper.port} (its PORT) within ${START_MS / 1000} s`);
        helper.ready.reject(new Error(helper.error));
        void kill(helper);
        return;
      }
      const waitMs = READY_POLL_MS[Math.min(pollStep++, READY_POLL_MS.length - 1)]!;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  };

  const stop = (helper: Helper): Promise<void> => {
    helper.generation += 1;
    const exited = kill(helper);
    if (helper.state === "starting") helper.ready.reject(new Error(`${basename(helper.file)} stopped: the App closed`));
    helper.state = "idle";
    helper.ready = deferred();
    return exited;
  };

  const restart = async (helper: Helper) => {
    const generation = helper.generation + 1;
    await stop(helper);
    if (helper.generation !== generation) return;
    helper.restarts = [];
    const file = helperFileFor(helper.viewFile);
    if (!file) return;
    helper.file = file;
    if (helper.holds > 0) void start(helper);
  };

  const watchFiles = (helper: Helper) => {
    if (helper.unwatch) return;
    const stem = basename(helper.viewFile).replace(VIEW_FILE_RE, "");
    const names = new Set(HELPER_EXTENSIONS.map((ext) => `${stem}.helper.${ext}`));
    let pending: ReturnType<typeof setTimeout> | null = null;
    helper.unwatch = watchDir(dirname(helper.viewFile), (_event, name) => {
      if (name !== null && !names.has(name)) return;
      if (name === null) {
        const file = helperFileFor(helper.viewFile);
        if (!file ? !helper.child : stampOf(file) === helper.stamp && (helper.child !== null || helper.holds === 0)) return;
      }
      if (pending) clearTimeout(pending);
      pending = setTimeout(() => {
        pending = null;
        void restart(helper);
      }, 150);
    });
  };

  const helperFor = (viewFile: string): Helper | null => {
    const existing = helpers.get(viewFile);
    if (existing) return existing;
    const file = helperFileFor(viewFile);
    if (!file) return null;
    const helper: Helper = {
      viewFile,
      file,
      port: 0,
      token: crypto.randomUUID().replace(/-/gu, ""),
      holds: 0,
      child: null,
      state: "idle",
      error: null,
      log: [],
      ready: deferred(),
      stopTimer: null,
      forgotten: false,
      unwatch: null,
      stamp: null,
      restarts: [],
      generation: 0,
    };
    helpers.set(viewFile, helper);
    watchFiles(helper);
    return helper;
  };

  const cleanupForgotten = (helper: Helper) => {
    if (!helper.forgotten || helper.holds > 0 || helper.child || helper.stopTimer || helper.state === "starting") return;
    helper.unwatch?.();
    helper.unwatch = null;
    helper.generation += 1;
    helpers.delete(helper.viewFile);
  };

  const stopAll = () => {
    if (disposed) return;
    disposed = true;
    if (reaperIdleTimer) {
      clearTimeout(reaperIdleTimer);
      reaperIdleTimer = null;
    }
    for (const timer of retiringTimers.values()) clearTimeout(timer);
    retiringTimers.clear();
    childStamps.clear();
    for (const helper of helpers.values()) {
      helper.unwatch?.();
      helper.unwatch = null;
      helper.generation += 1;
      if (helper.stopTimer) clearTimeout(helper.stopTimer);
      helper.stopTimer = null;
      if (helper.state === "starting") helper.ready.reject(new Error(`${basename(helper.file)} stopped: Stella's views host stopped`));
      helper.state = "idle";
      const pid = helper.child?.pid;
      helper.child = null;
      if (pid) signalGroup(pid, "SIGTERM");
    }
    reaperPids.clear();
    reaper?.stdin?.end();
    reaper = null;
  };
  process.once("exit", stopAll);

  return {
    has: (viewFile: string): boolean => {
      const file = helperFileFor(viewFile);
      return file !== null && refusal(viewFile, file) === null;
    },
    refusal: (viewFile: string): string | null => refusal(viewFile),
    hold(viewFile: string): () => void {
      const helper = helperFor(viewFile);
      if (!helper) return () => undefined;
      helper.forgotten = false;
      helper.holds += 1;
      if (helper.stopTimer) clearTimeout(helper.stopTimer);
      helper.stopTimer = null;
      if (!helper.child && helper.state !== "starting") {
        if (helper.state === "failed") {
          helper.restarts = [];
          helper.ready = deferred();
        }
        void start(helper);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        helper.holds -= 1;
        if (helper.holds > 0) return;
        helper.stopTimer = setTimeout(() => {
          helper.stopTimer = null;
          if (helper.holds === 0) void stop(helper).then(() => cleanupForgotten(helper));
        }, GRACE_MS);
        helper.stopTimer.unref?.();
      };
    },
    url(viewFile: string): Promise<string> {
      const helper = helperFor(viewFile);
      if (!helper) return Promise.reject(new Error("This App has no helper: give the view tool a helper"));
      if (helper.state === "failed" && helper.holds > 0) {
        helper.restarts = [];
        helper.ready = deferred();
        void start(helper);
      }
      return helper.ready.promise;
    },
    forget(viewFile: string) {
      const helper = helpers.get(viewFile);
      if (!helper) return;
      helper.forgotten = true;
      cleanupForgotten(helper);
    },
    endpoint(viewFile: string): { port: number; token: string } | null {
      const helper = helpers.get(viewFile);
      return helper && helper.port ? { port: helper.port, token: helper.token } : null;
    },
    status(viewFile: string): { state: string; error: string | null; pid: number | null; port: number; log: string[] } | null {
      const helper = helpers.get(viewFile);
      return helper ? { state: helper.state, error: helper.error, pid: helper.child?.pid ?? null, port: helper.port, log: helper.log.slice() } : null;
    },
    stopAll,
  };
}

export type ViewHelpers = ReturnType<typeof createViewHelpers>;
