import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  askInstallGuide,
  ASK_GUIDE_ID,
  installAskFromUrl,
  installGuideFromUrl,
  installGuideUrl,
  isInstallGuideId,
  parseInstallGuide,
  type InstallGuide,
} from "@stella/contracts/install-source";

// Which stella.sh guide this install was downloaded from. The site puts the
// guide on the launcher's download URL (`?from=<niche>/<slug>`) and the
// browser records that URL on the file it saved; this reads it back once, on
// a new install's first run, and keeps the answer in the data dir. The
// launcher reads it off its own file as it starts and leaves the stella.sh
// addresses in <launcher root>/download-source, which is read first; failing
// that, the launcher's download in the Downloads folder. Only the download URL
// of Stella's own launcher is read, nothing else on the computer.

const STATE_FILE = "install-source.json";
/** Written by the launchers (handOverDownloadSource): the stella.sh addresses on their own download, one per line. */
const LAUNCHER_HANDOFF_FILE = "download-source";
const MAX_HANDOFF_URLS = 8;
const RECENT_MS = 14 * 24 * 60 * 60_000;
const COMMAND_TIMEOUT_MS = 4_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_CANDIDATES = 4;

type SavedSource = {
  checkedAtMs: number;
  guideId: string | null;
  guide: InstallGuide | null;
};

const LAUNCHER_FILE: Record<string, RegExp> = {
  win32: /^stella.*\.exe$/i,
  darwin: /^stella.*\.dmg$/i,
  linux: /^stella-launcher-linux.*$/i,
};

const run = (command: string, args: string[], input?: Buffer): Promise<string | null> =>
  new Promise((resolve) => {
    if (input === undefined) {
      execFile(command, args, { timeout: COMMAND_TIMEOUT_MS, windowsHide: true, encoding: "utf8" }, (error, stdout) =>
        resolve(error ? null : stdout),
      );
      return;
    }
    const child = spawn(command, args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => child.kill(), COMMAND_TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? out : null);
    });
    child.stdin.end(input);
  });

/** The Downloads folder, including one the user moved (Windows keeps that in the registry). */
const downloadsFolders = async (fallback: string | null): Promise<string[]> => {
  const folders = new Set<string>();
  if (fallback) folders.add(fallback);
  folders.add(path.join(os.homedir(), "Downloads"));
  if (process.platform === "win32") {
    const out = await run("reg", [
      "query",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders",
      "/v",
      "{374DE290-123F-4565-9164-39C4925E467B}",
    ]);
    const value = out?.match(/REG_(?:EXPAND_)?SZ\s+(.+)\s*$/m)?.[1]?.trim();
    if (value) folders.add(value.replace(/%([^%]+)%/g, (whole, name: string) => process.env[name] ?? whole));
  }
  return [...folders];
};

const runStatus = (command: string, args: string[]): Promise<{ stdout: string | null; missing: boolean }> =>
  new Promise((resolve) => {
    execFile(command, args, { timeout: COMMAND_TIMEOUT_MS, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
      if (!error) return resolve({ stdout, missing: false });
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      resolve({ stdout: null, missing });
    });
  });

/** Stella launcher downloads in these folders, newest first, from the last two weeks. */
const recentLauncherDownloads = async (folders: readonly string[]): Promise<string[]> => {
  const pattern = LAUNCHER_FILE[process.platform];
  if (!pattern) return [];
  const found: { file: string; at: number }[] = [];
  const now = Date.now();
  await Promise.all(
    folders.map(async (folder) => {
      const names = await readdir(folder).catch(() => [] as string[]);
      const matching = names.filter((name) => pattern.test(name));
      await Promise.all(
        matching.map(async (name) => {
          const file = path.join(folder, name);
          const info = await stat(file).catch(() => null);
          if (!info?.isFile()) return;
          const at = Math.max(info.mtimeMs, info.birthtimeMs || 0);
          if (now - at <= RECENT_MS) found.push({ file, at });
        }),
      );
    }),
  );
  return found.sort((a, b) => b.at - a.at).slice(0, MAX_CANDIDATES).map((entry) => entry.file);
};

/** Windows: the Mark-of-the-Web stream Chrome, Edge and Firefox write (HostUrl, ReferrerUrl). */
const windowsDownloadUrls = async (file: string): Promise<string[]> => {
  const text = await readFile(`${file}:Zone.Identifier`, "utf8").catch(() => "");
  return [...text.matchAll(/^(?:HostUrl|ReferrerUrl)=(.+)$/gm)].map((match) => match[1]!.trim());
};

/** Linux: the `user.xdg.origin.url` (and referrer) xattrs Chrome and Firefox write. */
const linuxDownloadUrls = async (file: string): Promise<string[]> => {
  const urls: string[] = [];
  let getfattrMissing = false;
  for (const name of ["user.xdg.origin.url", "user.xdg.referrer.url"]) {
    let value: string | null = null;
    if (!getfattrMissing) {
      const res = await runStatus("getfattr", ["--only-values", "-n", name, "--", file]);
      value = res.stdout;
      getfattrMissing = res.missing;
    }
    if (value === null && getfattrMissing) {
      value = await run("python3", [
        "-I",
        "-c",
        "import os,sys;sys.stdout.write(os.getxattr(sys.argv[1],sys.argv[2]).decode('utf-8','replace'))",
        file,
        name,
      ]);
    }
    if (value?.trim()) urls.push(value.trim());
  }
  return urls;
};

/** macOS: the file's Where From list, then the quarantine event its `com.apple.quarantine` points at. */
const macDownloadUrls = async (file: string): Promise<string[]> => {
  const urls: string[] = [];
  const hex = await run("/usr/bin/xattr", ["-px", "com.apple.metadata:kMDItemWhereFroms", file]);
  if (hex) {
    const json = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], Buffer.from(hex.replace(/\s+/g, ""), "hex"));
    try {
      const list = JSON.parse(json ?? "null") as unknown;
      if (Array.isArray(list)) urls.push(...list.filter((entry): entry is string => typeof entry === "string"));
    } catch {}
  }
  const quarantine = await run("/usr/bin/xattr", ["-p", "com.apple.quarantine", file]);
  const eventId = quarantine?.trim().split(";")[3];
  if (eventId && /^[0-9A-F-]{36}$/i.test(eventId)) {
    const db = path.join(os.homedir(), "Library", "Preferences", "com.apple.LaunchServices.QuarantineEventsV2");
    const rows = await run("/usr/bin/sqlite3", [
      "-readonly",
      db,
      `SELECT LSQuarantineDataURLString, LSQuarantineOriginURLString FROM LSQuarantineEvent WHERE LSQuarantineEventIdentifier = '${eventId.toUpperCase()}'`,
    ]);
    if (rows) urls.push(...rows.split(/[|\n]/).map((value) => value.trim()).filter(Boolean));
  }
  return urls;
};

const downloadUrls = (file: string): Promise<string[]> =>
  process.platform === "win32"
    ? windowsDownloadUrls(file)
    : process.platform === "darwin"
      ? macDownloadUrls(file)
      : linuxDownloadUrls(file);

const macAppBundles = (): string[] =>
  process.platform === "darwin"
    ? ["/Applications/Stella.app", path.join(os.homedir(), "Applications", "Stella.app")]
    : [];

/** The addresses the launcher found on its own download, when it was started by one that hands them over. */
const launcherHandoffUrls = async (): Promise<string[]> => {
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim();
  if (!root) return [];
  const text = await readFile(path.join(root, LAUNCHER_HANDOFF_FILE), "utf8").catch(() => "");
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_HANDOFF_URLS);
};

type FoundSource = { guideId: string | null; ask: string | null };

/**
 * What the launcher this install was downloaded as carried: an Ask Stella request (`ask`), which
 * wins, or the guide it was downloaded from. The launcher's handoff first, then the download itself.
 */
export const findInstallSource = async (downloadsFolder: string | null): Promise<FoundSource> => {
  const found: FoundSource = { guideId: null, ask: null };
  const consider = (url: string) => {
    found.ask ??= installAskFromUrl(url);
    found.guideId ??= installGuideFromUrl(url);
  };
  for (const url of await launcherHandoffUrls()) consider(url);
  if (found.ask || found.guideId) return found;
  const files = [
    ...(await recentLauncherDownloads(await downloadsFolders(downloadsFolder))),
    ...macAppBundles(),
  ];
  for (const file of files) {
    for (const url of await downloadUrls(file).catch(() => [])) consider(url);
    if (found.ask || found.guideId) return found;
  }
  return found;
};

const fetchInstallGuide = async (id: string): Promise<InstallGuide | null> => {
  try {
    const response = await fetch(installGuideUrl(id), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const guide = parseInstallGuide(await response.json());
    return guide?.id === id ? guide : null;
  } catch {
    return null;
  }
};

type InstallSourceOptions = {
  stellaDataDirPath: string;
  /** A new install's first run: only then is the download looked at. */
  isNewInstall: () => boolean;
  downloadsFolder: () => string | null;
  /** Told the guide id once, when it's first found (the anonymous counts). */
  onGuideFound?: (guideId: string) => void;
};

export class InstallSource {
  private readonly statePath: string;
  private pending: Promise<InstallGuide | null> | null = null;

  constructor(private readonly options: InstallSourceOptions) {
    this.statePath = path.join(options.stellaDataDirPath, "state", STATE_FILE);
  }

  /** The guide this install came from, worked out on the first call and remembered. */
  guide(): Promise<InstallGuide | null> {
    this.pending ??= this.resolve().catch(() => null);
    return this.pending;
  }

  private async resolve(): Promise<InstallGuide | null> {
    const saved = await this.load();
    if (saved) {
      if (saved.guide || !saved.guideId) return saved.guide;
      const guide = await fetchInstallGuide(saved.guideId);
      if (guide) await this.save({ ...saved, guide });
      return guide;
    }
    if (!this.options.isNewInstall()) {
      await this.save({ checkedAtMs: Date.now(), guideId: null, guide: null });
      return null;
    }
    const found = await findInstallSource(this.options.downloadsFolder()).catch(
      (): FoundSource => ({ guideId: null, ask: null }),
    );
    if (found.ask) {
      // The request itself is the welcome's starter: nothing to fetch.
      const guide = askInstallGuide(found.ask);
      await this.save({ checkedAtMs: Date.now(), guideId: null, guide });
      this.options.onGuideFound?.(ASK_GUIDE_ID);
      return guide;
    }
    const guideId = found.guideId;
    const guide = guideId ? await fetchInstallGuide(guideId) : null;
    await this.save({ checkedAtMs: Date.now(), guideId, guide });
    if (guideId) this.options.onGuideFound?.(guideId);
    return guide;
  }

  private async load(): Promise<SavedSource | null> {
    try {
      const raw = JSON.parse(await readFile(this.statePath, "utf8")) as Partial<SavedSource>;
      if (typeof raw.checkedAtMs !== "number") return null;
      return {
        checkedAtMs: raw.checkedAtMs,
        guideId: isInstallGuideId(raw.guideId) ? raw.guideId : null,
        guide: parseInstallGuide(raw.guide),
      };
    } catch {
      return null;
    }
  }

  private async save(source: SavedSource): Promise<void> {
    await mkdir(path.dirname(this.statePath), { recursive: true });
    const temporary = `${this.statePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(source), { mode: 0o600 });
    await rename(temporary, this.statePath);
  }
}
