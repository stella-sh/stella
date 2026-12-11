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
type Saved = { taken: Record<string, TakenEntry>; pending: string | null; pendingRef?: string | null };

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

/** A View or App from a link that hasn't run here yet: what the person is asked about before anything of it runs. */
export type SharedViewOffer = {
  share: string;
  title: string;
  kind: ViewKind;
  /** The site the link's View or App comes from (its host). */
  from: string;
  /** Where it will be kept once the person runs it. */
  slug: string;
  filePath: string;
};

/** What a link opens: the copy taken before (it opens as it is), or an offer the person has to run first. */
export type SharedViewOpening = { state: "ready"; view: TakenSharedView } | { state: "confirm"; offer: SharedViewOffer };

/**
 * Views and Apps a person takes into Stella from a shared link (stellashare.app "Open in Stella", the
 * download made from it, a link pressed in a chat). A link only fetches the shared payload and offers it:
 * nothing of it is written or run until the person presses Run on the card that names where it came from
 * (`confirm`). Only the shared payload comes in (source, title, kind and the data the link shows): never
 * the sharer's saved values, and never a helper, so the copy starts empty and runs like any other View.
 * Each lands as `outputs/views/<slug>.view.tsx` on a name no other View or helper uses, so it never
 * inherits another App's trusted helper.
 */
export class SharedViewTake {
  private readonly statePath: string;
  private readonly viewsDir: string;
  private inFlight = new Map<string, Promise<SharedViewOpening | null>>();
  private offers = new Map<string, { payload: SharedViewPayload; offer: SharedViewOffer }>();
  private confirming = new Map<string, Promise<TakenSharedView | null>>();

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

  /** A link was opened: leaves it for the window (`takeOpen`), which opens a copy taken before or asks before a new one runs. */
  async openLink(share: string, ref?: string | null): Promise<SharedViewOpening | null> {
    const opening = await this.prepare(share, ref ?? null);
    if (!opening) return null;
    const saved = await this.load();
    await this.save({ ...saved, pending: share, pendingRef: ref ?? null });
    this.options.onPending?.();
    return opening;
  }

  async takeOpen(): Promise<SharedViewOpening | null> {
    const saved = await this.load();
    if (!saved.pending) return null;
    await this.save({ ...saved, pending: null, pendingRef: null });
    return await this.prepare(saved.pending, saved.pendingRef ?? null);
  }

  /** The person pressed Run on the card: only now is the View or App written as their own copy. */
  confirm(share: string): Promise<TakenSharedView | null> {
    let running = this.confirming.get(share);
    if (!running) {
      running = this.confirmOnce(share).finally(() => this.confirming.delete(share));
      this.confirming.set(share, running);
    }
    return running;
  }

  /** The files of every View and App taken from a link here: they never reach the person's Drive. */
  async takenFiles(): Promise<string[]> {
    const saved = await this.load();
    return Object.values(saved.taken).map((entry) => path.join(this.viewsDir, `${entry.slug}.view.tsx`));
  }

  /** The person said no: nothing of it is kept. */
  decline(share: string): void {
    this.offers.delete(share);
  }

  private prepare(share: string, ref: string | null): Promise<SharedViewOpening | null> {
    let running = this.inFlight.get(share);
    if (!running) {
      running = this.prepareOnce(share, ref).finally(() => this.inFlight.delete(share));
      this.inFlight.set(share, running);
    }
    return running;
  }

  private async existing(share: string): Promise<TakenSharedView | null> {
    const known = (await this.load()).taken[share];
    if (!known) return null;
    const filePath = path.join(this.viewsDir, `${known.slug}.view.tsx`);
    const local = await this.readLocal(filePath);
    return local ? { share, slug: known.slug, filePath, title: known.title, kind: known.kind, ...local, existing: true } : null;
  }

  private async freeSlug(title: string, share: string): Promise<string> {
    const base = slugOf(title, share);
    let slug = base;
    for (let n = 2; (await exists(path.join(this.viewsDir, `${slug}.view.tsx`))) || (await exists(path.join(this.viewsDir, `${slug}.helper.ts`))); n++) {
      slug = `${base}-${n}`;
    }
    return slug;
  }

  private async prepareOnce(share: string, ref: string | null): Promise<SharedViewOpening | null> {
    const view = await this.existing(share);
    if (view) return { state: "ready", view };
    // Offered moments ago (the link, then the window taking it): the same offer, not a second fetch.
    const held = this.offers.get(share);
    if (held) return { state: "confirm", offer: held.offer };
    const payload = await this.fetchPayload(share, ref);
    if (!payload) return null;
    const slug = await this.freeSlug(payload.title, share);
    const base = this.options.shareBaseUrl();
    let from = "";
    try {
      from = base ? new URL(base).host : "";
    } catch {
      from = "";
    }
    const offer: SharedViewOffer = {
      share,
      title: payload.title,
      kind: payload.kind === "app" ? "app" : "view",
      from,
      slug,
      filePath: path.join(this.viewsDir, `${slug}.view.tsx`),
    };
    this.offers.set(share, { payload, offer });
    return { state: "confirm", offer };
  }

  private async confirmOnce(share: string): Promise<TakenSharedView | null> {
    const view = await this.existing(share);
    if (view) return view;
    const held = this.offers.get(share);
    // Run is pressed only on a card this Stella showed for an offer it fetched; anything else takes nothing in.
    if (!held) return null;
    this.offers.delete(share);
    const { payload } = held;
    await mkdir(this.viewsDir, { recursive: true });
    const planned = held.offer.slug;
    const taken = (await exists(path.join(this.viewsDir, `${planned}.view.tsx`))) || (await exists(path.join(this.viewsDir, `${planned}.helper.ts`)));
    const slug = taken ? await this.freeSlug(payload.title, share) : planned;
    const filePath = path.join(this.viewsDir, `${slug}.view.tsx`);
    if (payload.data !== undefined) await writeWhole(path.join(this.viewsDir, `${slug}.data.json`), JSON.stringify(payload.data, null, 2));
    await writeWhole(filePath, payload.source);
    const kind: ViewKind = payload.kind === "app" ? "app" : "view";
    const latest = await this.load();
    await this.save({ ...latest, taken: { ...latest.taken, [share]: { slug, title: payload.title, kind } } });
    this.options.log?.(`took shared ${kind} ${share} as ${slug} after the person ran it`);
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
      return {
        taken,
        pending: typeof raw.pending === "string" ? raw.pending : null,
        pendingRef: typeof raw.pendingRef === "string" ? raw.pendingRef : null,
      };
    } catch {
      return { taken: {}, pending: null };
    }
  }

  private async save(saved: Saved): Promise<void> {
    await mkdir(path.dirname(this.statePath), { recursive: true });
    await writeWhole(this.statePath, JSON.stringify(saved));
  }
}