/**
 * Whether an update that merges cleanly onto a person's own changes still has an interface that starts: its modules
 * load and its first frame draws, with no engine, no window, no account and no network. The runtime's start check runs it
 * on the merged tree (packages/runtime/headless/start-check.ts); a build says nothing about a module that throws when it
 * is evaluated, and that keeps Stella from starting.
 *
 * It refuses only what it can lay on the two together: the merged interface throws, twice the same way, while the clean
 * release's own interface and the one this Stella runs now both draw here. Anything else (no git, a tree that isn't an
 * update, a timeout, too little memory, an interface that can't be drawn this way even now) lets the update through and
 * says why. The last stdout line is the verdict: {"kind":"interface-check","ok":…,"note":…,"detail"?:…}.
 *
 * Usage: bun packages/desktop-rune/host/services/interface-check.ts --work <dir> --until <epoch ms>
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import path from "node:path";

const TREE = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const DRAW = "--draw";
const DRAW_MS = 60_000;
/** Less than this left and a draw isn't begun: the update check has a limit of its own, and running into it refuses. */
const LEAST_MS = 10_000;
const DETAIL_LIMIT = 2_000;
const SAMPLE = 200;
const UPSTREAM_REF = "refs/remotes/stella-upstream/main";
const NOT_THE_INTERFACE = /out of memory|allocation failed|cannot allocate|enomem|emfile|enospc|interface-check: no network/i;

type Drawn = { drawn: "yes" } | { drawn: "threw"; error: string } | { drawn: "unknown"; why: string };
type Verdict = { ok: true; note: string } | { ok: false; note: string; detail: string };

const errorText = (error: unknown) => (error instanceof Error ? error.stack || error.message : String(error));
const firstLine = (text: string) => text.split("\n", 1)[0]!;

/** In a process of its own: `tree`'s interface, loaded and drawn the way its host does (host/app.tsx), into nowhere. */
const draw = async (tree: string): Promise<Drawn> => {
  // A class: the interface's DOM extends some of these.
  class NoNetwork extends EventTarget {
    constructor() {
      super();
      throw new Error("interface-check: no network");
    }
  }
  Object.assign(globalThis, { fetch: () => Promise.reject(new Error("interface-check: no network")), WebSocket: NoNetwork, EventSource: NoNetwork });
  process.env.STELLA_RUNE_BRIDGE_OUT_FD = String(openSync(process.platform === "win32" ? "\\\\.\\NUL" : "/dev/null", "w"));
  const host = (file: string) => import(path.join(tree, "packages", "desktop-rune", "host", file));
  let loading = false;
  try {
    (await host("services/ui-env.ts")).applyUiEnv();
    const [{ createAppUiLoader }, { appUiSpec }, { installDom }, bridge, reconciler, { createStore, makeUseStore }] = await Promise.all([
      host("services/ui-loader.ts"),
      host("services/app-ui-spec.ts"),
      host("dom/index.ts"),
      host("bridge.ts"),
      host("reconciler.ts"),
      host("store.ts"),
    ]);
    const { createElement } = await import(Bun.resolveSync("react", path.join(tree, "packages", "desktop-rune")));
    const ui = createAppUiLoader({ ...appUiSpec(), modules: "swap", bootCache: false });
    installDom({
      url: "stella-app://desktop/index.html?window=full",
      appearance: { dark: true, reducedMotion: false },
      viewport: { width: 1400, height: 940, devicePixelRatio: 1 },
    });
    loading = true;
    const app = await ui.load();
    loading = false;
    const store = createStore(app.initialState?.() ?? {});
    const { windowPortal, pressedByKeys, modalOpen, setPressOnDown, setElementStyler } = reconciler;
    const stella: Record<string, unknown> = {
      store,
      useStore: makeUseStore(store),
      command: bridge.command,
      now: bridge.now,
      engine: bridge.engineApi(bridge.request, bridge.command),
      on: bridge.onEngineEvent,
      windowPortal,
      pressedByKeys,
      modalOpen,
      setPressOnDown,
      setElementStyler,
    };
    (globalThis as Record<string, unknown>).stella = stella;
    stella.views = (await host("views/views-host.ts")).createViewsHost(bridge.engine, bridge.onEngineEvent);
    const failed = reconciler.renderChecked(ui.wrap(app.Root ? createElement(app.Root) : createElement("window", { id: "main" }, createElement(app.App))), { t0: 0 });
    return failed ? { drawn: "threw", error: errorText(failed.error) } : { drawn: "yes" };
  } catch (error) {
    // A module of the interface that threw is named in the stack by its evaluated source; a failed build isn't.
    return loading && error instanceof Error && /\?swap=/.test(error.stack ?? "")
      ? { drawn: "threw", error: errorText(error) }
      : { drawn: "unknown", why: firstLine(errorText(error)) };
  }
};

/** What a drawing process gets: how to run, and folders of its own. Nothing of the running Stella or the person's. */
const drawEnv = (home: string): NodeJS.ProcessEnv => {
  const kept = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "ComSpec", "LANG", "LC_ALL", "LD_LIBRARY_PATH", "NUMBER_OF_PROCESSORS"];
  const env: NodeJS.ProcessEnv = Object.fromEntries(kept.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
  const nowhere = "http://127.0.0.1:9";
  return {
    ...env,
    BUN_BE_BUN: "1",
    NO_COLOR: "1",
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home,
    XDG_RUNTIME_DIR: home,
    TMPDIR: home,
    TEMP: home,
    TMP: home,
    STELLA_DATA_DIR: path.join(home, "stella"),
    HTTP_PROXY: nowhere,
    HTTPS_PROXY: nowhere,
    ALL_PROXY: nowhere,
  };
};

/** Stops the drawing process that runs now, with the interface's builder, its child. */
let stopDrawing = () => {};

const drawInOwnProcess = async (tree: string, work: string, until: number): Promise<Drawn> => {
  const left = Math.min(DRAW_MS, until - Date.now());
  if (left < LEAST_MS) return { drawn: "unknown", why: "no time left" };
  const home = path.join(work, "home");
  mkdirSync(home, { recursive: true });
  return await new Promise<Drawn>((resolve) => {
    const child = spawn(process.execPath, [import.meta.filename, DRAW, tree], {
      cwd: path.join(tree, "packages", "desktop-rune"),
      stdio: ["ignore", "pipe", "ignore"],
      env: drawEnv(home),
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const stop = () => {
      if (!child.pid) return;
      try {
        if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else if (child.exitCode === null) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
      } catch {
        // Already gone.
      }
    };
    stopDrawing = stop;
    let out = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, left);
    child.stdout.on("data", (chunk: Buffer) => {
      out = (out + chunk.toString()).slice(-64_000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ drawn: "unknown", why: error.message });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      stop();
      if (timedOut) return resolve({ drawn: "unknown", why: `not drawn within ${Math.round(left / 1000)} s` });
      let said: Drawn | null = null;
      for (const line of out.split("\n")) {
        try {
          const read = JSON.parse(line) as Drawn;
          if (typeof read?.drawn === "string") said = read;
        } catch {
          // Something the interface printed.
        }
      }
      if (!said) return resolve({ drawn: "unknown", why: `the check ended with ${signal ?? code}` });
      resolve(said.drawn === "threw" && NOT_THE_INTERFACE.test(said.error) ? { drawn: "unknown", why: firstLine(said.error) } : said);
    });
  });
};

const same = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

/** The checkout this tree was merged in, with the release it takes and the version that works there now. */
const findUpdate = async (): Promise<{ checkout: string; release: string; own: string } | string> => {
  const { gitRaw } = await import("@stella/node-shared/app-source/git.js");
  const env = { GIT_OPTIONAL_LOCKS: "0" };
  const read = async (cwd: string, args: string[]) => {
    const result = await gitRaw(cwd, args, { env, timeoutMs: 20_000 }).catch(() => null);
    return result?.code === 0 ? result.stdout : null;
  };
  const roots = [process.env.STELLA_LAUNCHER_DATA_DIR, process.env.STELLA_LAUNCHER_ROOT].flatMap((root) => (root ? [path.join(root, "app")] : []));
  let checkout = "";
  for (const dir of [...roots, process.env.STELLA_APP_DIR ?? ""].filter(Boolean)) {
    const top = (await read(dir, ["rev-parse", "--show-toplevel"]))?.trim();
    if (!top || !same(top, dir)) continue;
    checkout = dir;
    break;
  }
  if (!checkout) return "no checkout to compare with";
  if (same(checkout, TREE)) return "not an update";
  const commit = async (ref: string) => (await read(checkout, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]))?.trim() || null;
  const [head, release, left, good] = await Promise.all([commit("HEAD"), commit(UPSTREAM_REF), commit("refs/stella/returned-from"), commit("refs/stella/known-good")]);
  if (!head || !release) return "no release to compare with";
  const base = (await read(checkout, ["merge-base", head, release]))?.trim();
  if (!base || base === release) return "not an update";
  // A draft or another computer's change is checked by the same script while an update waits: this tree is the update
  // only when it holds what the release changed.
  const diff = await read(checkout, ["diff", "--raw", "--no-abbrev", "--no-renames", "-z", "--diff-filter=M", base, release]);
  if (diff === null) return "not checked: git couldn't compare the release";
  const changed = diff.split("\0");
  const files: { before: string; after: string; file: string }[] = [];
  for (let at = 0; at + 1 < changed.length; at += 2) {
    const [, , before = "", after = ""] = changed[at]!.split(" ");
    files.push({ before, after, file: changed[at + 1]! });
  }
  let taken = 0;
  let older = 0;
  const step = Math.max(1, Math.floor(files.length / SAMPLE));
  for (let at = 0; at < files.length; at += step) {
    const { before, after, file } = files[at]!;
    let bytes: Buffer;
    try {
      bytes = readFileSync(path.join(TREE, file));
    } catch {
      continue;
    }
    const blob = (data: Buffer) => createHash(after.length === 64 ? "sha256" : "sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
    const ids = [blob(bytes), blob(Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1"))];
    if (ids.includes(after)) taken += 1;
    else if (ids.includes(before)) older += 1;
  }
  if (taken === 0 || taken <= older) return "not an update";
  // What the checkout holds may be the very version that didn't start here: then the last one that did.
  const own = head === left ? good : head;
  return own ? { checkout, release, own } : "no working version to compare with";
};

/** `commit`'s files in `into`, with the packages `modules` has. */
const writeVersion = async (checkout: string, commit: string, into: string, modules: string) => {
  const { copyEnvFiles, linkNodeModules, writeTree } = await import("../../main/services/app-source/update-gate.js");
  await writeTree(checkout, commit, into, {});
  await linkNodeModules(modules, into);
  await copyEnvFiles(checkout, into);
};

const check = async (work: string, until: number): Promise<Verdict> => {
  const update = await findUpdate();
  if (typeof update === "string") return { ok: true, note: update };
  const merged = await drawInOwnProcess(TREE, work, until);
  if (merged.drawn === "yes") return { ok: true, note: "drawn" };
  if (merged.drawn === "unknown") return { ok: true, note: `not checked: ${merged.why}` };
  const threw = firstLine(merged.error);
  for (const [name, commit, modules] of [
    ["the clean release", update.release, TREE],
    ["this Stella's own version", update.own, update.checkout],
  ] as const) {
    const tree = path.join(work, commit.slice(0, 12));
    if (until - Date.now() < LEAST_MS) return { ok: true, note: `threw (${threw}), and no time left to compare` };
    await writeVersion(update.checkout, commit, tree, modules);
    const drawn = await drawInOwnProcess(tree, work, until);
    if (drawn.drawn !== "yes") {
      return { ok: true, note: `threw (${threw}), but ${name} isn't drawn here either: ${firstLine(drawn.drawn === "threw" ? drawn.error : drawn.why)}` };
    }
  }
  const again = await drawInOwnProcess(TREE, work, until);
  if (again.drawn !== "threw" || firstLine(again.error) !== threw) return { ok: true, note: `threw once only: ${threw}` };
  return {
    ok: false,
    note: threw,
    // A Stella from before this check hands this to the task that merges the update (app-source-briefs.ts): all it is told.
    detail: `This update doesn't fit this Stella's own changes as they are: with the two merged, the interface throws before its first frame. The clean release draws here, and so does the version running now, which stays in use with its changes until this is merged. The report to the user says that plainly, and what had to change.\n${merged.error.slice(0, DETAIL_LIMIT)}`,
  };
};

const say = (value: unknown) => {
  writeSync(1, `\n${JSON.stringify(value)}\n`);
};

if (import.meta.main) {
  const value = (name: string) => process.argv[process.argv.indexOf(name) + 1] ?? "";
  if (process.argv[2] === DRAW) {
    process.on("uncaughtException", () => undefined);
    process.on("unhandledRejection", () => undefined);
    say(await draw(process.argv[3]!));
  } else {
    // The start check that asked is gone: nobody reads the verdict, and nothing is left running.
    process.stdin.on("error", () => undefined).on("close", () => {
      stopDrawing();
      process.exit(0);
    });
    process.stdin.resume();
    // Git in a checkout that holds only some files would fetch the rest.
    process.env.GIT_NO_LAZY_FETCH = "1";
    const verdict = await check(path.resolve(value("--work")), Number(value("--until"))).catch(
      (error: unknown): Verdict => ({ ok: true, note: `not checked: ${firstLine(errorText(error))}` }),
    );
    say({ kind: "interface-check", ...verdict });
  }
  process.exit(0);
}