import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseSharedViewPayload, sharedViewJsonUrl, type SharedViewPayload } from "@stella/contracts/view-share";
import type { ViewKind } from "@stella/contracts/backend/view-index";

const STATE_FILE = "shared-views.json";
const FETCH_TIMEOUT_MS = 15_000;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_SLUG_CHARS = 60;
/** The view index's conversation for Views and Apps taken from links: they belong to no chat. */
export const SHARED_VIEWS_CONVERSATION = "shared";

export type TakenSharedView = {
  share: string;
  slug: string;
  filePath: string;
  title: string;
  kind: ViewKind;
  source: string;
  data?: unknown;
  createdAt: number;
  /** Already in this Stella from an earlier take: opened again as it is, never overwritten. */
  existing: boolean;
};

type TakenEntry = { slug: string; title: string; kind: ViewKind };
type Saved = { taken: Record<string, TakenEntry>; pending: string | null };

const slugOf = (title: string, share: string): string => {
  const base = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, MAX_SLUG_CHARS)
    .replace(/-+$/u, "");
  return base || `shared-${share.slice(0, 8).toLowerCase().replace(/[^a-z0-9]/gu, "")}`;
};

const exists = (file: string) => stat(file).then(() => true, () => false);

const writeWhole = async (file: string, text: string) => {
  await writeFile(`${file}.tmp`, text, { encoding: "utf8", mode: 0o600 });
  await rename(`${file}.tmp`, file);
};

/**
 * Views and Apps a person takes into Stella from a shared link (stellashare.app "Open in Stella", the
 * download made from it, a link pressed in a chat). Only the shared payload comes in (source, title,
 * kind and the data the link shows): never the sharer's saved values, and never a helper, so the copy
 * starts empty and runs like any other View. Each lands as `outputs/views/<slug>.view.tsx` on a name no
 * other View or helper uses, so it never inherits another App's trusted helper.
 */
export class SharedViewTake {
  private readonly statePath: string;
  private readonly viewsDir: string;
  private inFlight = new Map<string, Promise<TakenSharedView | null>>();

  constructor(
    private readonly options: {
      stellaDataDirPath: string;
      shareBaseUrl: () => string | null;
      onPending?: () => void;
      log?: (message: string) => void;
    },
  ) {
    this.statePath = path.join(options.stellaDataDirPath, "state", STATE_FILE);
    this.viewsDir = path.join(options.stellaDataDirPath, "outputs", "views");
  }

  /** Takes the share in now and leaves it for the window to open (`takeOpen`). */
  async openLink(share: string, ref?: string | null): Promise<TakenSharedView | null> {
    const taken = await this.take(share, ref);
    if (!taken) return null;
    const saved = await this.load();
    await this.save({ ...saved, pending: share });
    this.options.onPending?.();
    return taken;
  }

  async takeOpen(): Promise<TakenSharedView | null> {
    const saved = await this.load();
    if (!saved.pending) return null;
    await this.save({ ...saved, pending: null });
    return await this.take(saved.pending);
  }

  take(share: string, ref?: string | null): Promise<TakenSharedView | null> {
    let running = this.inFlight.get(share);
    if (!running) {
      running = this.takeOnce(share, ref ?? null).finally(() => this.inFlight.delete(share));
      this.inFlight.set(share, running);
    }
    return running;
  }

  private async takeOnce(share: string, ref: string | null): Promise<TakenSharedView | null> {
    const saved = await this.load();
    const known = saved.taken[share];
    if (known) {
      const filePath = path.join(this.viewsDir, `${known.slug}.view.tsx`);
      const local = await this.readLocal(filePath);
      if (local) return { share, slug: known.slug, filePath, title: known.title, kind: known.kind, ...local, existing: true };
    }
    const payload = await this.fetchPayload(share, ref);
    if (!payload) return null;
    await mkdir(this.viewsDir, { recursive: true });
    const base = slugOf(payload.title, share);
    let slug = base;
    for (let n = 2; (await exists(path.join(this.viewsDir, `${slug}.view.tsx`))) || (await exists(path.join(this.viewsDir, `${slug}.helper.ts`))); n++) {
      slug = `${base}-${n}`;
    }
    const filePath = path.join(this.viewsDir, `${slug}.view.tsx`);
    if (payload.data !== undefined) await writeWhole(path.join(this.viewsDir, `${slug}.data.json`), JSON.stringify(payload.data, null, 2));
    await writeWhole(filePath, payload.source);
    const kind: ViewKind = payload.kind === "app" ? "app" : "view";
    const latest = await this.load();
    await this.save({ ...latest, taken: { ...latest.taken, [share]: { slug, title: payload.title, kind } } });
    this.options.log?.(`took shared ${kind} ${share} as ${slug}`);
    return {
      share,
      slug,
      filePath,
      title: payload.title,
      kind,
      source: payload.source,
      ...(payload.data !== undefined ? { data: payload.data } : {}),
      createdAt: Date.now(),
      existing: false,
    };
  }

  private async readLocal(filePath: string): Promise<Pick<TakenSharedView, "source" | "data" | "createdAt"> | null> {
    const source = await readFile(filePath, "utf8").catch(() => null);
    if (source === null) return null;
    const dataText = await readFile(filePath.replace(/\.view\.tsx$/u, ".data.json"), "utf8").catch(() => null);
    let data: unknown;
    try {
      data = dataText === null ? undefined : JSON.parse(dataText);
    } catch {
      data = undefined;
    }
    const info = await stat(filePath);
    return { source, ...(data !== undefined ? { data } : {}), createdAt: info.mtimeMs };
  }

  private async fetchPayload(share: string, ref: string | null): Promise<SharedViewPayload | null> {
    const base = this.options.shareBaseUrl();
    if (!base) return null;
    try {
      const response = await fetch(sharedViewJsonUrl(base, share, ref), {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        this.options.log?.(`shared view ${share}: HTTP ${response.status}`);
        return null;
      }
      const text = await response.text();
      if (text.length > MAX_PAYLOAD_BYTES) return null;
      return parseSharedViewPayload(JSON.parse(text));
    } catch (error) {
      this.options.log?.(`shared view ${share}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private async load(): Promise<Saved> {
    try {
      const raw = JSON.parse(await readFile(this.statePath, "utf8")) as Partial<Saved>;
      const taken: Record<string, TakenEntry> = {};
      for (const [share, entry] of Object.entries(raw.taken ?? {})) {
        const e = entry as Partial<TakenEntry> | null;
        if (typeof e?.slug === "string" && /^[a-z0-9-]{1,80}$/u.test(e.slug) && typeof e.title === "string") taken[share] = { slug: e.slug, title: e.title, kind: e.kind === "app" ? "app" : "view" };
      }
      return { taken, pending: typeof raw.pending === "string" ? raw.pending : null };
    } catch {
      return { taken: {}, pending: null };
    }
  }

  private async save(saved: Saved): Promise<void> {
    await mkdir(path.dirname(this.statePath), { recursive: true });
    await writeWhole(this.statePath, JSON.stringify(saved));
  }
}