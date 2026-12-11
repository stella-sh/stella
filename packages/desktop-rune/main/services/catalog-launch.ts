// The catalog App this computer opens with (contracts/catalog-apps.ts). Someone who downloaded Stella
// from an App's page on stella.sh lands in that App at the first launch, working, beside the chat,
// with no setup, sign-in or plan picker in the way.
//
// Which App is kept in the data dir (`state/catalog-launch.json`). A new install learns it once, at its
// first boot: the download's `app=<id>` (or `from=apps/<id>`) the launcher (or install.sh) left in
// `<launcher root>/download-source` (on Windows, possibly recovered a moment later from the download's name,
// download-carry.ts, and taken by adoptDownload). After that check the file is never read for this again. An
// installed Stella learns it from a `stella://app?id=<id>` link. Only listed Apps open, from this
// install's own source.
//
// An installed Stella opens them from one folder in its data dir (`<data>/catalog`), never from the folder it runs
// from: a release slot (`releases/<commit>`) is read-only and goes away once pruned, while an App's path is what its
// tab, Recently opened entry, view data (`<slug>.data.json` beside it), helper state and helper trust are kept by. Each
// boot brings the listed Apps' files there from the running build (only those, never the data beside them) and
// trusts their helpers as they are now. A developer's own checkout opens its catalog in place.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { CATALOG_APPS, catalogApp, catalogAppFromUrl, type CatalogApp, type CatalogLaunchState } from "@stella/contracts/catalog-apps";
import { trustViewHelper } from "@stella/views/helper-trust";
import { CATALOG_DATA_DIR_NAME, viewDataPath, viewKey } from "@stella/views/paths";

const STATE_FILE = "catalog-launch.json";
/** Written by the launchers and install.sh: the stella.sh addresses on the download, one per line. */
const LAUNCHER_HANDOFF_FILE = "download-source";
const MAX_HANDOFF_BYTES = 8 * 1024;
const MAX_HANDOFF_URLS = 8;

type Saved = {
  checkedAtMs: number;
  /** The listed App's id, or null when this install has none. */
  app: string | null;
  mode: CatalogLaunchState["mode"];
  /** The App waits to open in the panel (a new install's first launch, or a link). */
  openPending: boolean;
};

type Options = {
  stellaDataDirPath: string;
  /** The running build's catalog folder (packages/desktop-rune/catalog). */
  runningCatalogDir: string;
  /** An installed Stella: its Apps open from `<data>/catalog`. Otherwise from the running folder, in place. */
  installed: boolean;
  /** Catalog folders an earlier version opened its Apps from (the install's `app` checkout): their view data moves over once. */
  legacyCatalogDirs?: readonly string[];
  /** A new install's first boot: only then is the download's handoff read. */
  isNewInstall: boolean;
  /** Told when the App to open changes (a link). */
  onChange?: () => void;
  log?: (message: string) => void;
};

/** The catalog App the download named, from the launcher's handoff file; read synchronously, it is a few lines. */
const appFromHandoff = (): CatalogApp | null => {
  const root = process.env.STELLA_LAUNCHER_DATA_DIR?.trim();
  if (!root) return null;
  let text = "";
  try {
    text = readFileSync(path.join(root, LAUNCHER_HANDOFF_FILE), "utf8").slice(0, MAX_HANDOFF_BYTES);
  } catch {
    return null;
  }
  for (const line of text.split(/\r?\n/).slice(0, MAX_HANDOFF_URLS)) {
    const app = catalogAppFromUrl(line.trim());
    if (app) return app;
  }
  return null;
};

/** Copies `from` over `to` when they differ, through a temporary file (a half-written view never opens). */
const copyIfChanged = (from: string, to: string): boolean => {
  const next = readFileSync(from);
  let current: Buffer | null = null;
  try {
    current = readFileSync(to);
  } catch {}
  if (current?.equals(next)) return false;
  const temporary = `${to}.${process.pid}.tmp`;
  writeFileSync(temporary, next);
  renameSync(temporary, to);
  return true;
};

export class CatalogLaunch {
  private readonly statePath: string;
  /** Where the listed Apps open from. */
  private readonly catalogDir: string;
  private saved: Saved;
  /** This boot made the new install's one check (a state saved by an earlier boot is never changed by a download). */
  private readonly checkedThisBoot: boolean;

  constructor(private readonly options: Options) {
    this.statePath = path.join(options.stellaDataDirPath, "state", STATE_FILE);
    this.catalogDir = options.installed ? path.join(options.stellaDataDirPath, CATALOG_DATA_DIR_NAME) : options.runningCatalogDir;
    this.syncCatalog();
    const loaded = this.load();
    this.checkedThisBoot = !loaded && options.isNewInstall;
    if (loaded) {
      this.saved = loaded;
    } else {
      const app = options.isNewInstall ? appFromHandoff() : null;
      this.saved = { checkedAtMs: Date.now(), app: app?.id ?? null, mode: "first", openPending: !!app };
      this.save();
      if (app) options.log?.(`catalog launch: new install from ${app.id}`);
    }
    void Promise.all(CATALOG_APPS.map((app) => this.trust(app)));
  }

  /** The App the window opens with, when this computer has one and this install carries its file. */
  current(): CatalogLaunchState | null {
    const app = catalogApp(this.saved.app);
    if (!app) return null;
    const filePath = path.join(this.catalogDir, app.view);
    if (!existsSync(filePath)) return null;
    return { id: app.id, title: app.title, filePath, mode: this.saved.mode };
  }

  /**
   * Windows: the download's carry, recovered after the window was up (download-carry.ts). A new install with no App yet
   * takes the App it names as it would have from the launcher's handoff: first-launch mode, waiting for the panel.
   */
  adoptDownload(urls: readonly string[]): void {
    if (!this.checkedThisBoot || this.saved.app || this.saved.mode !== "first") return;
    const app = urls.map((url) => catalogAppFromUrl(url)).find((found) => found !== null);
    if (!app) return;
    this.saved = { ...this.saved, app: app.id, mode: "first", openPending: true };
    this.save();
    this.options.log?.(`catalog launch: new install from ${app.id} (recovered from the download's name)`);
    void this.trust(app).finally(() => this.options.onChange?.());
  }

  /** `stella://app?id=<id>`: this App, now, in the panel. */
  openLink(app: CatalogApp): void {
    this.saved = { ...this.saved, app: app.id, mode: "link", openPending: true };
    this.save();
    void this.trust(app).finally(() => this.options.onChange?.());
  }

  /** The App waiting to open in the panel, once (the window takes it when the chat is up). */
  takeOpen(): CatalogLaunchState | null {
    if (!this.saved.openPending) return null;
    this.saved = { ...this.saved, openPending: false };
    this.save();
    return this.current();
  }

  /**
   * Lets the App's helper run: the App and its helper are this install's own source (listed in
   * contracts/catalog-apps.ts, never anything a link or a download brought), recorded as the `view`
   * tool records a helper it saved, for the files as they are in this version.
   */
  private async trust(app: CatalogApp): Promise<void> {
    if (!app.helper) return;
    const viewFile = path.join(this.catalogDir, app.view);
    const helperFile = path.join(this.catalogDir, app.helper);
    try {
      const source = await readFile(helperFile, "utf8");
      await trustViewHelper(this.options.stellaDataDirPath, viewFile, helperFile, source);
    } catch (error) {
      this.options.log?.(`catalog launch: ${app.id}'s helper isn't available: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Brings every listed App's view and helper from the running build into `<data>/catalog` (when they differ), and once
   * moves over what an earlier version kept at the install folder's path: the view data file beside the view, and the
   * helper's own data folder (keyed by the view's path).
   */
  private syncCatalog(): void {
    if (!this.options.installed) return;
    const helperData = (viewFile: string) => path.join(this.options.stellaDataDirPath, "views", "helper-data", viewKey(viewFile));
    const legacy = [...new Set(this.options.legacyCatalogDirs ?? [])].filter((dir) => dir !== this.catalogDir);
    let updated = 0;
    try {
      mkdirSync(this.catalogDir, { recursive: true });
    } catch (error) {
      this.options.log?.(`catalog: couldn't make ${this.catalogDir}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const app of CATALOG_APPS) {
      try {
        for (const file of [app.view, app.helper]) {
          if (!file) continue;
          const from = path.join(this.options.runningCatalogDir, file);
          if (existsSync(from) && copyIfChanged(from, path.join(this.catalogDir, file))) updated += 1;
        }
        const view = path.join(this.catalogDir, app.view);
        for (const dir of legacy) {
          const oldView = path.join(dir, app.view);
          const data = viewDataPath(view);
          const oldData = viewDataPath(oldView);
          if (!existsSync(data) && existsSync(oldData)) {
            copyFileSync(oldData, data);
            this.options.log?.(`catalog: ${app.id}'s data moved from ${dir}`);
          }
          const oldHelperData = helperData(oldView);
          if (app.helper && !existsSync(helperData(view)) && existsSync(oldHelperData)) {
            cpSync(oldHelperData, helperData(view), { recursive: true });
          }
        }
      } catch (error) {
        this.options.log?.(`catalog: couldn't bring ${app.id} up to date: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (updated) this.options.log?.(`catalog: ${updated} App file(s) updated in ${this.catalogDir}`);
  }

  private load(): Saved | null {
    try {
      const raw = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<Saved>;
      if (typeof raw.checkedAtMs !== "number") return null;
      return {
        checkedAtMs: raw.checkedAtMs,
        app: catalogApp(raw.app)?.id ?? null,
        mode: raw.mode === "link" ? "link" : "first",
        openPending: raw.openPending === true,
      };
    } catch {
      return null;
    }
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.statePath), { recursive: true });
      const temporary = `${this.statePath}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(this.saved), { mode: 0o600 });
      renameSync(temporary, this.statePath);
    } catch (error) {
      this.options.log?.(`catalog launch: couldn't save ${this.statePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}