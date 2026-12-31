import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gitRaw } from "@stella/node-shared/app-source/git.js";
import { APP_CHECKOUT_PATH, readReleaseSlots, releaseSlotDir, RELEASES_DIR } from "./release-slots.js";

/**
 * <installRoot>/runtimes holds one folder per engine and Bun build (stella-engine-<version>, bun-<version>, and the
 * bun-aot-<version> of older versions), put there by the launcher and by app-source as versions pin new ones
 * (packages/desktop/launcher.json). This removes those no version that can still start, or come back, pins. A version
 * that pins a removed one (an Undo further back than the last change of pins) still starts: the launcher downloads
 * what is missing.
 */

const LAUNCHER_JSON = "packages/desktop/launcher.json";
const RUNTIME_DIR = /^(?:stella-engine|bun)-[A-Za-z0-9._+-]+$/;
/** A folder put in this recently may be for a version nothing names yet (an update being prepared). */
const FRESH_MS = 24 * 60 * 60_000;
/** Archives the launcher downloads beside the folders (".bun-<v>.zip", ".stella-engine-<v>.download.zip"). */
const LAUNCHER_ARCHIVE = /^\.(?:stella-engine|bun)-.+\.zip$/;
const ARCHIVE_KEEP_MS = 7 * 24 * 60 * 60_000;
/** How many changes of launcher.json to look through for the pins before the current ones. */
const HISTORY_STEPS = 40;
/** What the checkout has been at, came back from, or takes next. */
const CHECKOUT_REFS = ["refs/remotes/", "refs/stella/known-good", "refs/stella/runtime-started", "refs/stella/returned-from", "refs/stella/update-result"];

const execFileAsync = promisify(execFile);

export type RuntimesPruneResult = { removed: string[]; kept: string[]; failed: Array<{ name: string; error: string }>; skipped?: string };

/** The runtimes folders a launcher.json's pins name, or null when it can't be read as one. */
const pinnedDirs = (text: string | null): string[] | null => {
  if (text === null) return null;
  try {
    const pins = JSON.parse(text) as Record<"stellaEngine" | "bun" | "bunAot", { version?: unknown } | undefined>;
    const named = ([["stella-engine-", pins.stellaEngine], ["bun-", pins.bun], ["bun-aot-", pins.bunAot]] as const)
      .flatMap(([prefix, pin]) => (typeof pin?.version === "string" && pin.version ? [`${prefix}${pin.version}`] : []));
    return named.length > 0 ? named : null;
  } catch {
    return null;
  }
};

const pinsInDir = async (dir: string) => pinnedDirs(await fs.readFile(path.join(dir, LAUNCHER_JSON), "utf8").catch(() => null));

const gitOut = async (cwd: string, args: string[]): Promise<string | null> => {
  const result = await gitRaw(cwd, args, { timeoutMs: 15_000 }).catch(() => null);
  return result?.code === 0 ? result.stdout : null;
};

const pinsAt = async (cwd: string, commit: string) => pinnedDirs(await gitOut(cwd, ["show", `${commit}:${LAUNCHER_JSON}`]));

/** The programs running on this computer, by path (macOS, Linux); null when they can't be listed. */
const runningPrograms = async (): Promise<string[] | null> => {
  try {
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("/bin/ps", ["-axo", "comm="], { maxBuffer: 16 * 1024 * 1024, timeout: 15_000 });
      return stdout.split("\n").filter(Boolean);
    }
    if (process.platform === "linux") {
      const pids = (await fs.readdir("/proc")).filter((name) => /^\d+$/.test(name));
      return (await Promise.all(pids.map((pid) => fs.readlink(`/proc/${pid}/exe`).catch(() => "")))).filter(Boolean);
    }
    // Windows moves no folder a program runs from, so the rename below refuses those.
    return [];
  } catch {
    return null;
  }
};

/** The runtimes folder a program runs from, whatever the case its path was started with ("Stella" or "stella"). */
const runtimeDirOf = (program: string | undefined) => /[\\/]runtimes[\\/]((?:stella-engine|bun)-[^\\/]+)[\\/]/i.exec(program ?? "")?.[1]?.toLowerCase();

/** Keep in Dock records the running engine bundle's URL. Never change a Dock
 * preference. When an old engine retires, leave its pin pointing to the stable
 * launcher instead. This also repairs pins whose engine was already pruned. */
const dockEngines = async (runtimes: string): Promise<Set<string> | null> => {
  const names = new Set<string>();
  if (process.platform !== "darwin") return names;
  const pins = await execFileAsync("/usr/bin/defaults", ["read", "com.apple.dock", "persistent-apps"], { timeout: 5_000 }).catch(() => null);
  if (!pins) return null;
  for (const match of pins.stdout.matchAll(/"_CFURLString"\s*=\s*"(file:\/\/[^"\n]+\/Stella\.app\/?)"/gi)) {
    try {
      const dir = path.dirname(fileURLToPath(match[1]!));
      const name = path.basename(dir);
      if (/^stella-engine-[a-f0-9]{12}$/.test(name) && (await fs.realpath(path.dirname(dir))) === runtimes) names.add(name);
    } catch { /* not a local app URL */ }
  }
  return names;
};

const hasLegacyWebviewData = async (dir: string) =>
  process.platform === "win32" && (await fs.readdir(dir).catch(() => [] as string[])).some((name) => name.endsWith(".WebView2"));

/**
 * Removes the runtimes folders nothing needs any more. Kept: what the active, pending and last-known-good versions
 * pin, every unpacked release (the one a customized install falls back to is one), the checkout (its files and HEAD),
 * the version an Undo of the last change of pins goes back to, the updates that wait (upstream, the person's other
 * computers, merged results), whatever a program runs from, and folders put in within a day. Without a readable
 * slots.json, or the pins of a version it starts, nothing is removed. A folder is renamed out of the way before it's
 * deleted, so a half-deleted one is never started.
 */
export const pruneUnusedRuntimes = async (options: {
  installRoot: string;
  sourceAppDir: string;
  runningAppDir: string;
  /** Where web pages keep their data now; until it exists, Windows takes it over from a folder of an older engine. */
  webviewDataDir?: string;
}): Promise<RuntimesPruneResult> => {
  const { installRoot, sourceAppDir } = options;
  const skip = (skipped: string): RuntimesPruneResult => ({ removed: [], kept: [], failed: [], skipped });
  const runtimes = path.join(installRoot, "runtimes");
  // A runtimes folder linked from elsewhere is another install's.
  const [real, realRoot] = await Promise.all([fs.realpath(runtimes).catch(() => null), fs.realpath(installRoot).catch(() => null)]);
  if (!real || !realRoot) return skip("no runtimes");
  if (path.dirname(real) !== realRoot) return skip("runtimes is a link");
  const read = await readReleaseSlots(installRoot);
  if (read.kind !== "ok") return skip(read.kind === "absent" ? "no slots.json" : `slots.json: ${read.detail}`);

  const needed = new Set<string>();
  const need = (names: readonly string[] | null) => {
    for (const name of names ?? []) needed.add(name.toLowerCase());
    return names !== null;
  };

  const head = (await gitOut(sourceAppDir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]))?.trim() || null;
  const slots = [read.state, ...(read.state.pendingHost ? [read.state.pendingHost] : [])];
  for (const slot of slots) {
    for (const [commit, where] of [[slot.active, slot.activePath], [slot.knownGood, slot.knownGoodPath]] as const) {
      if (!commit || !where) continue;
      // The checkout's files are what starts as "app"; its commit counts too, since a way back moves the files to it.
      const found = where === APP_CHECKOUT_PATH
        ? (await pinsAt(sourceAppDir, commit)) ?? (head === null || head === commit ? await pinsInDir(sourceAppDir) : null)
        : (await pinsInDir(releaseSlotDir(installRoot, commit))) ?? (await pinsAt(sourceAppDir, commit));
      if (!need(found)) return skip(`the pins of ${commit.slice(0, 12)} can't be read`);
    }
  }
  need(await pinsInDir(sourceAppDir));
  need(await pinsInDir(options.runningAppDir));
  const releases = path.join(installRoot, RELEASES_DIR);
  for (const name of await fs.readdir(releases).catch(() => [] as string[])) need(await pinsInDir(path.join(releases, name)));

  if (head) {
    const now = await pinsAt(sourceAppDir, head);
    if (!need(now)) return skip("the checkout's pins can't be read");
    const refs = await gitOut(sourceAppDir, ["for-each-ref", "--format=%(objectname)", ...CHECKOUT_REFS]);
    // A draft that builds on this version goes in as it is; an older one is merged onto it first.
    const drafts = await gitOut(sourceAppDir, ["for-each-ref", "--format=%(objectname)", "--contains", head, "refs/heads/"]);
    if (refs === null || drafts === null) return skip("the checkout's versions can't be listed");
    for (const commit of new Set(`${refs}\n${drafts}`.split("\n").filter(Boolean))) need(await pinsAt(sourceAppDir, commit));
    const changes = await gitOut(sourceAppDir, ["log", "--first-parent", `--max-count=${HISTORY_STEPS}`, "--format=%H", head, "--", LAUNCHER_JSON]);
    if (changes === null) return skip("the checkout's history can't be read");
    for (const commit of changes.split("\n").filter(Boolean)) {
      const before = await pinsAt(sourceAppDir, `${commit}^1`);
      if (!before || before.join() === now!.join()) continue;
      need(before);
      break;
    }
  }

  const running = await runningPrograms();
  if (running === null) return skip("the running programs can't be listed");
  for (const program of [...running, process.execPath, process.env.STELLA_BUN_PATH, process.env.STELLA_RUNE_BUN]) {
    const name = runtimeDirOf(program);
    if (name) needed.add(name);
  }

  const dock = await dockEngines(real);
  if (!dock) return skip("the Dock's pinned apps can't be read");
  const pid = /^(\d+)-\d+$/.exec(process.env.STELLA_LAUNCHER_INSTANCE ?? "")?.[1];
  const launcher = dock.size && pid ? await execFileAsync("/bin/ps", ["-p", pid, "-o", "comm="], { timeout: 5_000 })
    .then(({ stdout }) => stdout.trim()).catch(() => null) : null;
  const bundle = launcher?.endsWith("/Stella.app/Contents/MacOS/StellaLauncher") ? path.resolve(launcher, "../../..") : null;
  for (const name of dock) {
    // Never replace an active/rollback engine. If the launcher can't be found,
    // or the pin is already a redirect, don't remove the pin's target either.
    if (!bundle || (await fs.readlink(path.join(runtimes, name, "Stella.app")).catch(() => null)) === bundle) needed.add(name);
  }

  const webviewSettled = options.webviewDataDir ? await fs.stat(options.webviewDataDir).then(() => true, () => false) : false;
  const result: RuntimesPruneResult = { removed: [], kept: [], failed: [] };
  const remove = (name: string, full: string) =>
    fs.rm(full, { recursive: true, force: true }).then(
      () => void result.removed.push(name),
      (error: unknown) => void result.failed.push({ name, error: (error as NodeJS.ErrnoException).code ?? String(error) }),
    );
  for (const name of await fs.readdir(runtimes)) {
    const full = path.join(runtimes, name);
    const stat = await fs.lstat(full).catch(() => null);
    if (!stat) continue;
    if (name.startsWith(".trash-")) {
      await remove(name, full);
      continue;
    }
    if (LAUNCHER_ARCHIVE.test(name)) {
      if (stat.isFile() && Date.now() - stat.mtimeMs > ARCHIVE_KEEP_MS) await remove(name, full);
      continue;
    }
    if (!stat.isDirectory() || !RUNTIME_DIR.test(name)) continue;
    if (needed.has(name.toLowerCase()) || Date.now() - stat.mtimeMs < FRESH_MS || (!webviewSettled && (await hasLegacyWebviewData(full)))) {
      result.kept.push(name);
      continue;
    }
    const trash = path.join(runtimes, `.trash-${name}-${process.pid}`);
    try {
      await fs.rename(full, trash);
    } catch {
      result.kept.push(name);
      continue;
    }
    await remove(name, trash);
  }
  if (bundle) {
    for (const name of dock) {
      if (needed.has(name)) continue;
      const dir = path.join(runtimes, name);
      // Exclusive mkdir: never write through an existing link or into a staged
      // engine. A future reinstall replaces this link like any other bundle.
      try {
        await fs.mkdir(dir);
        await fs.symlink(bundle, path.join(dir, "Stella.app"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") result.failed.push({ name, error: (error as NodeJS.ErrnoException).code ?? String(error) });
      }
    }
  }
  return result;
};