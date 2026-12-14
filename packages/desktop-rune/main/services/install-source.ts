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
  isPageSourceId,
  parseInstallGuide,
  type InstallGuide,
} from "@stella/contracts/install-source";
import { catalogApp, CATALOG_GUIDE_PREFIX, isCatalogGuideId, type CatalogLaunchState } from "@stella/contracts/catalog-apps";
import { forkGuideId, isForkGuideId, sharedViewFromUrl, sharedViewRefFromUrl } from "@stella/contracts/view-share";
import type { SharedViewOpening } from "./shared-view-take.js";

const STATE_FILE = "install-source.json";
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
  /** stella.sh has no guide by this id (404/410), so it isn't asked again at every launch. */
  missing?: true;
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
export const downloadsFolders = async (fallback: string | null): Promise<string[]> => {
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

export const recentLauncherDownloads = async (folders: readonly string[]): Promise<string[]> => {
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

type FoundSource = { guideId: string | null; ask: string | null; share: string | null; shareRef?: string | null };

export const findInstallSource = async (downloadsFolder: string | null, recovered: readonly string[] = []): Promise<FoundSource> => {
  const found: FoundSource = { guideId: null, ask: null, share: null };
  const consider = (url: string) => {
    found.ask ??= installAskFromUrl(url);
    found.guideId ??= installGuideFromUrl(url);
    if (!found.share && sharedViewFromUrl(url)) {
      found.share = sharedViewFromUrl(url);
      found.shareRef = sharedViewRefFromUrl(url);
    }
  };
  for (const url of new Set([...(await launcherHandoffUrls()), ...recovered])) consider(url);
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

/** Guide ids that have a start.json on stella.sh: not a catalog App, a shared View or App, or a non-guide page. */
const isFetchableGuideId = (id: string): boolean => !isCatalogGuideId(id) && !isForkGuideId(id) && !isPageSourceId(id);

/** The guide, "missing" when stella.sh answers it has none (removed or never a guide), or null when it couldn't be asked. */
const fetchInstallGuide = async (id: string): Promise<InstallGuide | "missing" | null> => {
  try {
    const response = await fetch(installGuideUrl(id), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.status === 404 || response.status === 410) return "missing";
    if (!response.ok) return null;
    const guide = parseInstallGuide(await response.json());
    return guide?.id === id ? guide : null;
  } catch {
    return null;
  }
};

type InstallSourceOptions = {
  stellaDataDirPath: string;
  isNewInstall: () => boolean;
  downloadsFolder: () => string | null;
  onGuideFound?: (guideId: string) => void;
  /** The catalog App this new install was downloaded for (main's catalog launch), which its welcome is about. */
  catalogApp?: () => CatalogLaunchState | null;
  /** Windows: what the download carried, recovered from its name (download-carry.ts); settles before the source is looked for. */
  recoveredDownload?: () => Promise<string[]>;
  /** Offers the shared View or App a download was made for beside the welcome (it runs once the person presses Run). */
  takeShared?: (share: string, ref: string | null) => Promise<SharedViewOpening | null>;
};

const sharedInstallGuide = (opening: SharedViewOpening): InstallGuide => {
  const shared = opening.state === "ready" ? opening.view : opening.offer;
  return {
    id: forkGuideId(shared.kind),
    title: shared.title.trim().slice(0, 160) || (shared.kind === "app" ? "Shared app" : "Shared view"),
    prompt: shared.title.trim().slice(0, 600) || shared.slug,
    needsTopModel: false,
    shared: { slug: shared.slug, file: shared.filePath, kind: shared.kind },
  };
};

/** A catalog App's welcome: no guide to fetch, the App is already open beside the chat. */
const catalogInstallGuide = (state: CatalogLaunchState): InstallGuide | null => {
  const app = catalogApp(state.id);
  if (!app) return null;
  return {
    id: `${CATALOG_GUIDE_PREFIX}${app.id}`,
    title: app.title,
    prompt: app.starters[0]?.prompt ?? app.title,
    needsTopModel: false,
    app: { id: app.id, file: state.filePath },
  };
};

const pageStarter = (id: string | null): InstallGuide | null => {
  switch (id) {
    case "ai/ai-for-game-mods":
    case "ai/claude-for-game-modding":
      return { id, title: "game mods", prompt: "Help me pick mods for a game. Ask me which game and what I want to change before installing anything.", needsTopModel: false };
    case "ai/ai-for-emulation":
    case "ai/claude-for-emulation":
    case "ai/gemini-for-emulation":
      return { id, title: "emulation", prompt: "Help me choose an emulator for this computer. Ask me what I want to play first.", needsTopModel: false };
    default:
      return null;
  }
};

export class InstallSource {
  private readonly statePath: string;
  private pending: Promise<InstallGuide | null> | null = null;

  constructor(private readonly options: InstallSourceOptions) {
    this.statePath = path.join(options.stellaDataDirPath, "state", STATE_FILE);
  }

  guide(): Promise<InstallGuide | null> {
    this.pending ??= this.resolve().catch(() => null);
    return this.pending;
  }

  private async resolve(): Promise<InstallGuide | null> {
    const saved = await this.load();
    if (saved) {
      // A catalog App's download (`apps/<id>`) is no /how guide: main's catalog launch opens the App.
      if (saved.guide || saved.missing || !saved.guideId || !isFetchableGuideId(saved.guideId)) return saved.guide;
      const fetched = await fetchInstallGuide(saved.guideId);
      if (fetched === "missing") {
        await this.save({ ...saved, missing: true });
        return null;
      }
      if (fetched) await this.save({ ...saved, guide: fetched });
      return fetched;
    }
    if (!this.options.isNewInstall()) {
      await this.save({ checkedAtMs: Date.now(), guideId: null, guide: null });
      return null;
    }
    const recovered = (await this.options.recoveredDownload?.().catch(() => [])) ?? [];
    const found = await findInstallSource(this.options.downloadsFolder(), recovered).catch(
      (): FoundSource => ({ guideId: null, ask: null, share: null }),
    );
    const taken = found.share && this.options.catalogApp?.()?.mode !== "first" ? await this.options.takeShared?.(found.share, found.shareRef ?? null).catch(() => null) : null;
    if (taken) {
      const guide = sharedInstallGuide(taken);
      await this.save({ checkedAtMs: Date.now(), guideId: guide.id, guide });
      this.options.onGuideFound?.(guide.id);
      return guide;
    }
    if (found.ask && this.options.catalogApp?.()?.mode !== "first") {
      const guide = askInstallGuide(found.ask);
      await this.save({ checkedAtMs: Date.now(), guideId: null, guide });
      this.options.onGuideFound?.(ASK_GUIDE_ID);
      return guide;
    }
    const launched = this.options.catalogApp?.();
    const appGuide = launched?.mode === "first" ? catalogInstallGuide(launched) : null;
    // The page the download came from stays this install's source; the App, when there is one, is what the welcome is about.
    const guideId = found.guideId ?? appGuide?.id ?? null;
    const fetched = !appGuide && guideId && isFetchableGuideId(guideId) ? await fetchInstallGuide(guideId) : null;
    const guide = appGuide ?? pageStarter(guideId) ?? (fetched === "missing" ? null : fetched);
    await this.save({ checkedAtMs: Date.now(), guideId, guide, ...(fetched === "missing" ? { missing: true as const } : {}) });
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
        ...(raw.missing === true ? { missing: true as const } : {}),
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
