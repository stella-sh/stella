// The `view` tool's `helper`: a desktop App's local companion script, saved beside the App's file as
// `<slug>.helper.py` (Python 3) or `<slug>.helper.ts` (Bun). The Rune desktop's views host runs it on
// 127.0.0.1 while the App is open (packages/desktop-rune/host/views/view-helpers.ts).
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { trustViewHelper } from "@stella/views/helper-trust";
import { VIEW_FILE_RE } from "@stella/views/paths";
import { bunExecutable } from "../../shared/bun-executable.js";
import { sleepWithAbort } from "../effect-runtime.js";

export type ViewHelperArgs = { language: "python" | "bun"; source: string };

const EXTENSIONS = ["py", "ts", "js", "mjs"] as const;
const SYNTAX_MARK = "@@stella-helper-check@@ ";
const extensionOf = (language: ViewHelperArgs["language"]) => (language === "python" ? "py" : "ts");
const helperPath = (viewFile: string, ext: string) => `${viewFile.replace(VIEW_FILE_RE, "")}.helper.${ext}`;

export const viewHelperOf = (value: unknown): ViewHelperArgs | { error: string } => {
  const v = (value ?? {}) as { language?: unknown; source?: unknown };
  if (v.language !== "python" && v.language !== "bun") return { error: 'helper.language is "python" or "bun".' };
  if (typeof v.source !== "string" || !v.source.trim()) return { error: "helper.source is the whole script." };
  if (Buffer.byteLength(v.source, "utf8") > 512 * 1024) return { error: "helper.source is over 512 KB." };
  return { language: v.language, source: v.source };
};

export const viewHelperExists = async (viewFile: string): Promise<boolean> => {
  for (const ext of EXTENSIONS) if (await fs.access(helperPath(viewFile, ext)).then(() => true, () => false)) return true;
  return false;
};

const run = (command: string, args: string[], input: string): Promise<{ ok: boolean; output: string; missing: boolean }> =>
  new Promise((resolve) => {
    const child = execFile(command, args, { timeout: 15_000, windowsHide: true, maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
      const missing = (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
      resolve({ ok: !error, output: `${stdout}${stderr}`.trim(), missing });
    });
    child.stdin?.end(input);
  });

/** What stops the helper being saved, or null: a syntax problem in the script, or (setup) this computer can't run its language.
 * Python is parsed by the computer's Python 3; TypeScript by Bun's transpiler. */
export async function checkViewHelper(helper: ViewHelperArgs): Promise<{ setup: boolean; message: string } | null> {
  if (helper.language === "python") {
    const [command, ...pre] = process.platform === "win32" ? ["py", "-3"] : ["python3"];
    const check = [
      "import ast, sys",
      "try:",
      "    ast.parse(sys.stdin.read(), '<helper>')",
      "except SyntaxError as e:",
      "    print(f'{MARK}line {e.lineno}: {e.msg}' + (f'\\n    {e.text.rstrip()}' if e.text else ''))",
      "    sys.exit(1)",
      "print(MARK + 'ok')",
    ].join("\n").replaceAll("MARK", JSON.stringify(SYNTAX_MARK));
    const parsed = await run(command!, [...pre, "-c", check], helper.source);
    if (parsed.missing) return { setup: true, message: "Python 3 isn't installed on this computer: write the helper for bun instead." };
    const at = parsed.output.indexOf(SYNTAX_MARK);
    if (at < 0) {
      // Python itself didn't run (a broken shim or install): the script was never read.
      const tail = parsed.output.split("\n").slice(-4).join("\n");
      return { setup: true, message: `python3 couldn't run on this computer${tail ? `:\n${tail}` : "."}` };
    }
    const verdict = parsed.output.slice(at + SYNTAX_MARK.length);
    return parsed.ok && verdict.startsWith("ok") ? null : { setup: false, message: verdict.split("\n").slice(0, 6).join("\n") };
  }
  const bun = (globalThis as { Bun?: { Transpiler: new (o: { loader: string }) => { transformSync(s: string): string } } }).Bun;
  if (!bun) return null;
  try {
    new bun.Transpiler({ loader: "ts" }).transformSync(helper.source);
    return null;
  } catch (error) {
    return { setup: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** The helper saved beside a view's file, as the `view` tool's `helper` takes it, or null. */
export async function readViewHelper(viewFile: string): Promise<ViewHelperArgs | null> {
  for (const ext of EXTENSIONS) {
    const source = await fs.readFile(helperPath(viewFile, ext), "utf8").catch(() => null);
    if (source !== null) return { language: ext === "py" ? "python" : "bun", source };
  }
  return null;
}

/**
 * Writes the helper beside the App's file (replacing one in another language) and authorizes it: the
 * desktop runs a helper only while it matches what this recorded (@stella/views/helper-trust), so a
 * helper file that arrived any other way never runs. The record goes first, so the open App's reload of
 * the new file finds it trusted. `putBack` undoes both, unless a newer helper has been written since.
 */
export async function writeViewHelper(viewFile: string, helper: ViewHelperArgs, stellaDataDir: string): Promise<{ name: string; putBack: () => Promise<void> }> {
  const target = helperPath(viewFile, extensionOf(helper.language));
  const untrust = await trustViewHelper(stellaDataDir, viewFile, target, helper.source);
  const before = new Map<string, string>();
  for (const ext of EXTENSIONS) {
    const file = helperPath(viewFile, ext);
    const text = await fs.readFile(file, "utf8").catch(() => null);
    if (text !== null) before.set(file, text);
    if (file !== target && text !== null) await fs.rm(file, { force: true });
  }
  await fs.writeFile(`${target}.tmp`, helper.source, "utf8");
  await fs.rename(`${target}.tmp`, target);
  return {
    name: path.basename(target),
    // Only while the helper there is still this one: a newer save's stays.
    putBack: async () => {
      if ((await fs.readFile(target, "utf8").catch(() => null)) !== helper.source) return;
      await fs.rm(target, { force: true });
      for (const [file, text] of before) await fs.writeFile(file, text, "utf8");
      await untrust();
    },
  };
}

/** How long a helper may take to listen on its port when it is tried at save, as when the App opens. */
const TRY_START_MS = 20_000;
/** How long it may take to answer its first HTTP request. */
const TRY_ANSWER_MS = 5_000;
/** How long it must stay up after answering. */
const TRY_SETTLE_MS = 300;
/** How long its process group has after SIGTERM before SIGKILL. */
const TRY_TERM_MS = 2_000;

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });

const accepts = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port, timeout: 500 });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("timeout", () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

/** One HTTP GET to the helper's root; any status is an answer. */
const answers = (port: number, token: string): Promise<{ status: number } | { error: string }> =>
  new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port, path: "/", headers: { "X-Stella-Helper-Token": token }, timeout: TRY_ANSWER_MS }, (response) => {
      response.resume();
      resolve({ status: response.statusCode ?? 0 });
    });
    request.once("timeout", () => request.destroy(new Error(`no answer within ${TRY_ANSWER_MS / 1000} s`)));
    request.once("error", (error) => resolve({ error: error.message }));
  });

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
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5_000 });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
};

const pause = (ms: number): Promise<void> => sleepWithAbort(ms, undefined, () => new Error("aborted"));

const until = async (done: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await pause(50);
  return done();
};

const startTimeOf = (pid: number): string | null => {
  if (process.platform === "win32") return null;
  const out = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
  return (out.status === 0 && out.stdout.trim()) || null;
};

/** Whether the App's own helper is running now (the App is open), by the desktop host's records. */
const appHelperRunning = async (pidDir: string, viewFile: string): Promise<boolean> => {
  const base = `${viewFile.replace(VIEW_FILE_RE, "")}.helper.`;
  for (const name of await fs.readdir(pidDir).catch(() => [] as string[])) {
    const record = await fs.readFile(path.join(pidDir, name), "utf8").then((t) => JSON.parse(t) as { pid?: number; file?: string }, () => null);
    if (record?.file?.startsWith(base) && Number.isInteger(record.pid) && groupAlive(record.pid!)) return true;
  }
  return false;
};

/**
 * Starts the helper once, as the App will when it opens (same command and env), checks it listens on its
 * PORT and answers an HTTP request there, then stops it with everything it started. It runs from a copy
 * beside the App's file, so an open App's helper isn't restarted by it, and with a fresh, empty data
 * folder of its own (deleted after), never the App's: a version that is refused can't have migrated or
 * written the App's data, and it can't race the running helper over it.
 * Returns why it didn't work, with the helper's own output, or how long it took to answer.
 */
export async function tryViewHelper(viewFile: string, helper: ViewHelperArgs, stellaDataDir: string): Promise<{ ok: true; ms: number } | { ok: false; message: string }> {
  const ext = extensionOf(helper.language);
  const tryFile = `${viewFile.replace(VIEW_FILE_RE, "")}.helper-check.${ext}`;
  const name = path.basename(helperPath(viewFile, ext));
  const pidDir = path.join(stellaDataDir, "views", "helper-pids");
  await fs.mkdir(path.dirname(viewFile), { recursive: true });
  const checks = path.join(stellaDataDir, "views", "helper-check");
  await fs.mkdir(checks, { recursive: true });
  // A check whose process died mid-run left its folder: clear those an hour old.
  for (const name of await fs.readdir(checks).catch(() => [] as string[])) {
    const dir = path.join(checks, name);
    const stat = await fs.stat(dir).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > 3_600_000) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  const data = await fs.mkdtemp(path.join(checks, "run-"));
  await fs.writeFile(tryFile, helper.source, "utf8");
  const port = await freePort();
  const token = randomUUID().replace(/-/gu, "");
  const run =
    helper.language === "python"
      ? process.platform === "win32"
        ? { command: "py", args: ["-3", "-u", tryFile], env: {} }
        : { command: "python3", args: ["-u", tryFile], env: {} }
      : { command: bunExecutable(), args: ["run", tryFile], env: { BUN_BE_BUN: "1" } };
  const log: string[] = [];
  const note = (text: string) => {
    for (const line of text.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      log.push(line.length > 400 ? `${line.slice(0, 400)}…` : line);
      if (log.length > 40) log.shift();
    }
  };
  const started = Date.now();
  const child = spawn(run.command, run.args, {
    cwd: data,
    env: {
      ...process.env,
      ...run.env,
      PORT: String(port),
      STELLA_HELPER_PORT: String(port),
      STELLA_HELPER_TOKEN: token,
      STELLA_HELPER_DATA: data,
      PYTHONUNBUFFERED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", note);
  child.stderr?.on("data", note);
  let exit: string | null = null;
  child.once("error", (error) => {
    note(error.message);
    exit ??= "couldn't start";
  });
  child.once("exit", (code, signal) => {
    exit ??= signal ? `stopped (${signal})` : `exited with code ${code}`;
  });
  const pid = child.pid;
  const record = pid ? path.join(pidDir, `${pid}.json`) : null;
  // Stella's desktop host stops it at its next start if this process dies before it does.
  if (record && pid) {
    await fs.mkdir(pidDir, { recursive: true });
    await fs.writeFile(record, JSON.stringify({ pid, started: startTimeOf(pid), host: process.pid, file: tryFile })).catch(() => undefined);
  }
  const stopOnExit = () => pid && signalGroup(pid, "SIGKILL");
  process.once("exit", stopOnExit);

  const failed = async (why: string) => {
    const open = (await appHelperRunning(pidDir, viewFile))
      ? "\nThe App is open with its running helper, which may hold what this one needs (a fixed port, a lock): close the App's tab and call view again."
      : "";
    const tail = log.slice(-12).join("\n");
    return { ok: false as const, message: `${name} ${why}${tail ? `. Its output:\n${tail}` : " (it printed nothing)."}${open}` };
  };
  try {
    const deadline = Date.now() + TRY_START_MS;
    for (;;) {
      if (exit) return await failed(`${exit} before it listened on its PORT (${port})`);
      if (await accepts(port)) break;
      if (Date.now() > deadline) return await failed(`didn't listen on its PORT (${port}) within ${TRY_START_MS / 1000} s; it must serve HTTP on 127.0.0.1 at the port in env PORT`);
      await pause(100);
    }
    const answer = await answers(port, token);
    if ("error" in answer) return await failed(`listened on its PORT (${port}) but didn't answer an HTTP GET / (${answer.error})`);
    const ms = Date.now() - started;
    await pause(TRY_SETTLE_MS);
    if (exit) return await failed(`answered once, then ${exit}`);
    return { ok: true, ms };
  } finally {
    process.off("exit", stopOnExit);
    if (pid) {
      signalGroup(pid, "SIGTERM");
      if (!(await until(() => !groupAlive(pid), TRY_TERM_MS))) {
        signalGroup(pid, "SIGKILL");
        await until(() => !groupAlive(pid), 1_000);
      }
    }
    if (record) await fs.rm(record, { force: true });
    await fs.rm(tryFile, { force: true });
    await fs.rm(data, { recursive: true, force: true }).catch(() => undefined);
  }
}
