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
import { AI_PAGE_TOPICS, aiPageJob, parseAiPageSource, type AiJobTopic } from "@stella/contracts/ai-page-jobs";
import { catalogApp, CATALOG_GUIDE_PREFIX, isCatalogGuideId, type CatalogLaunchState } from "@stella/contracts/catalog-apps";
import { forkGuideId, isForkGuideId, sharedViewFromUrl, sharedViewRefFromUrl } from "@stella/contracts/view-share";
import type { RecoveredDownload } from "./download-carry.js";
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

export const launcherHandoffUrls = async (): Promise<string[]> => {
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim();
  if (!root) return [];
  const text = await readFile(path.join(root, LAUNCHER_HANDOFF_FILE), "utf8").catch(() => "");
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_HANDOFF_URLS);
};

/** A bare referrer origin can stand for any page, not necessarily home. */
const pageFromReferrer = (raw: string): string | null => {
  try {
    const url = new URL(raw);
    if (url.origin !== "https://stella.sh" && url.origin !== "https://www.stella.sh") return null;
    const path = url.pathname.replace(/^\/[a-z]{2}(?:-[a-zA-Z]{2,4})?(?=\/(?:ai|how|apps|download|pricing|learn-more)(?:\/|$))/, "");
    const source = /^\/(ai|apps)\/([a-z0-9-]{1,100})\/?$/.exec(path);
    if (source) return `${source[1]}/${source[2]}`;
    const guide = /^\/how\/([a-z0-9-]{1,40}\/[a-z0-9-]{1,100})\/?$/.exec(path)?.[1];
    if (guide) return guide;
    const section = /^\/(download|pricing|learn-more|how|apps|ai)\/?$/.exec(path)?.[1];
    return section ? `site/${section}` : null;
  } catch {
    return null;
  }
};

type FoundSource = { guideId: string | null; ask: string | null; share: string | null; shareRef?: string | null };

export const findInstallSource = async (downloadsFolder: string | null, recovered: readonly string[] = []): Promise<FoundSource> => {
  const found: FoundSource = { guideId: null, ask: null, share: null };
  const consider = (urls: readonly string[]) => {
    for (const url of urls) {
      found.ask ??= installAskFromUrl(url);
      found.guideId ??= installGuideFromUrl(url);
      if (!found.share && sharedViewFromUrl(url)) {
        found.share = sharedViewFromUrl(url);
        found.shareRef = sharedViewRefFromUrl(url);
      }
    }
    for (const url of urls) found.guideId ??= pageFromReferrer(url);
    return Boolean(found.ask || found.guideId || found.share);
  };
  if (consider(recovered) || consider(await launcherHandoffUrls())) return found;
  const recent = await recentLauncherDownloads(await downloadsFolders(downloadsFolder));
  const files = process.platform === "win32" ? recent.slice(0, 1) : [...recent, ...macAppBundles()];
  for (const file of files) {
    if (consider(await downloadUrls(file).catch(() => []))) return found;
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
  recoveredDownload?: () => Promise<RecoveredDownload>;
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

/** What an /ai topic page's welcome names (“Here for **game mods**?”) and the request it offers when no job was picked. */
const AI_TOPIC_STARTERS: Record<AiJobTopic, { title: string; prompt: string }> = {
  "game-mods": { title: "game mods", prompt: "Help me pick mods for a game. Ask me which game and what I want to change before installing anything." },
  emulation: { title: "emulation", prompt: "Help me choose an emulator for this computer. Ask me what I want to play first." },
  "pc-fixes": { title: "a computer problem", prompt: "Help me troubleshoot my computer. Ask me what went wrong, then walk me through one safe check at a time." },
  comfyui: { title: "ComfyUI", prompt: "Help me plan a ComfyUI workflow. Ask me what I want to make and what hardware I have first." },
  torrenting: { title: "BitTorrent", prompt: "Explain how to download a Linux distribution via BitTorrent and check its integrity. Don't install anything." },
  "reverse-engineering": { title: "understanding software", prompt: "Help me understand how a program I wrote works. Ask what I'm trying to learn before looking at any files." },
};

/** An /ai topic page's welcome (contracts/ai-page-jobs.ts): the job picked on the page (`ai/<page>--<job>`), else the page's own request. */
const aiTopicStarter = (id: string | null): InstallGuide | null => {
  const source = parseAiPageSource(id);
  const topic = source ? AI_PAGE_TOPICS[source.page] : undefined;
  if (!id || !source || !topic) return null;
  const job = aiPageJob(source.page, source.job);
  return { id, title: AI_TOPIC_STARTERS[topic].title, prompt: job?.prompt ?? AI_TOPIC_STARTERS[topic].prompt, needsTopModel: false };
};

const pageStarter = (id: string | null): InstallGuide | null => {
  const topic = aiTopicStarter(id);
  if (topic) return topic;
  switch (id) {
    case "ai/chatgpt-and-claude-in-one-app":
    case "ai/use-your-chatgpt-plan-on-your-computer":
    case "ai/use-your-claude-plan-on-your-computer":
    case "ai/use-your-gemini-plan-on-your-computer":
    case "site/pricing":
      return { id, title: "AI plans", prompt: "What can I do for free with Stella right now, and when would I want to connect my own AI plan?", needsTopModel: false };
    case "ai/assistant-that-uses-your-computer":
    case "ai/ai-assistant-for-windows":
    case "ai/ai-assistant-for-linux":
    case "ai/ai-assistant-for-mac":
      return { id, title: "help on this computer", prompt: "Show me three everyday tasks you could do on this computer, with an example request for each. Don't open any files yet.", needsTopModel: false };
    default:
      return null;
  }
};

export class InstallSource {
  private readonly statePath: string;
  private pending: Promise<InstallGuide | null> | null = null;
  private source: string | null = null;

  constructor(private readonly options: InstallSourceOptions) {
    this.statePath = path.join(options.stellaDataDirPath, "state", STATE_FILE);
  }

  firstRunPage(): string | null {
    return this.options.isNewInstall() ? this.source : null;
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
    const recovered = await this.options.recoveredDownload?.();
    if (recovered?.pending) return null;
    if (!this.options.isNewInstall() && !recovered?.urls.length) {
      await this.save({ checkedAtMs: Date.now(), guideId: null, guide: null });
      return null;
    }
    const found = await findInstallSource(this.options.downloadsFolder(), recovered?.urls);
    const launched = this.options.catalogApp?.();
    const appGuide = launched?.mode === "first" ? catalogInstallGuide(launched) : null;
    // An ask from an /ai topic page keeps that page's id, so the starters beside it can offer the page's other jobs.
    const askGuide = !appGuide && found.ask ? askInstallGuide(found.ask) : null;
    const ask = askGuide && aiTopicStarter(found.guideId) ? { ...askGuide, id: found.guideId! } : askGuide;
    const source = found.guideId ?? appGuide?.id ?? (ask ? ASK_GUIDE_ID : null);
    this.source = source;
    if (source) this.options.onGuideFound?.(source);
    const taken = found.share && !appGuide ? await this.options.takeShared?.(found.share, found.shareRef ?? null).catch(() => null) : null;
    const shared = taken ? sharedInstallGuide(taken) : null;
    const guideId = source ?? shared?.id ?? null;
    if (!source && shared) {
      this.source = shared.id;
      this.options.onGuideFound?.(shared.id);
    }
    const first = shared ?? appGuide ?? ask ?? pageStarter(guideId);
    const fetched = !first && guideId && isFetchableGuideId(guideId) ? await fetchInstallGuide(guideId) : null;
    const guide = first ?? (fetched === "missing" ? null : fetched);
    await this.save({ checkedAtMs: Date.now(), guideId, guide, ...(fetched === "missing" ? { missing: true as const } : {}) });
    await recovered?.finish?.();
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
