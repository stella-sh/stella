import type { PublishViewArgs } from "@stella/contracts/backend/conversations";
import { VIEW_RESTORE_AUTHOR } from "@stella/contracts/view-card";
import { viewAuthorOf, viewFromToolEvent, viewOwnedBy, viewResultHasProblems, viewToolCall, type ViewAuthor, type ViewToolCall, type ViewToolEvent } from "./conversation";
import { viewLiveKey, viewSourceHash } from "./paths";
import type { ViewStorage } from "./session";

export type { ViewAuthor } from "./conversation";
export { viewResultHasProblems } from "./conversation";

export type ViewVersion = {
  id: string;
  filePath: string;
  slug: string;
  title: string;
  source: string;
  createdAt: number;
  by: ViewAuthor;
};

const viewVersionId = (createdAt: number, source: string): string => `${Math.max(0, Math.round(createdAt)).toString(36)}-${viewSourceHash(source)}`;

const slugOf = (filePath: string) => (filePath.split(/[\\/]/u).pop() ?? filePath).replace(/\.view\.(tsx|ts|jsx|js)$/iu, "");

function scanHistoryEvents(events: readonly ViewToolEvent[]): { versions: ViewVersion[]; paths: { filePath: string; slug?: string }[] } {
  const calls = new Map<string, ViewToolCall>();
  const versions: ViewVersion[] = [];
  const paths: { filePath: string; slug?: string }[] = [];
  for (const event of events) {
    const call = viewToolCall(event);
    if (call) {
      if (event.requestId) calls.set(event.requestId, call);
      continue;
    }
    const view = viewFromToolEvent(event, event.requestId ? calls.get(event.requestId) : null);
    if (!view) continue;
    paths.push({ filePath: view.filePath, ...(view.slug !== undefined ? { slug: view.slug } : {}) });
    if (view.cut || viewResultHasProblems(event.payload)) continue;
    versions.push({
      id: viewVersionId(view.createdAt, view.source),
      filePath: view.filePath,
      slug: view.slug ?? slugOf(view.filePath),
      title: view.title ?? slugOf(view.filePath),
      source: view.source,
      createdAt: view.createdAt,
      by: view.by ?? viewAuthorOf({}),
    });
  }
  return { versions, paths };
}

export function viewVersionsOf(events: readonly ViewToolEvent[]): ViewVersion[] {
  return scanHistoryEvents(events).versions;
}


type Message = { toolEvents?: readonly ViewToolEvent[] };

export class ViewHistory {
  private byFile = new Map<string, ViewVersion[]>();
  private conversations = new Map<string, string>();
  private pending = new Map<string, ViewVersion[]>();
  private scanned = new WeakMap<readonly ViewToolEvent[], { versions: ViewVersion[]; paths: { filePath: string; slug?: string }[] }>();
  private listeners = new Set<(filePath: string) => void>();
  private previews = new Map<string, string>();

  offerMessages(messages: readonly Message[], conversationId?: string | null) {
    const versions: ViewVersion[] = [];
    for (const message of messages) {
      const events = message.toolEvents;
      if (!events?.length) continue;
      let found = this.scanned.get(events);
      if (!found) {
        found = scanHistoryEvents(events);
        this.scanned.set(events, found);
      }
      versions.push(...found.versions);
      if (conversationId) {
        for (const p of found.paths) {
          if (viewOwnedBy(p, conversationId)) {
            this.conversations.set(viewLiveKey(p.filePath), conversationId);
          }
        }
      }
    }
    this.offerVersions(versions, conversationId);
  }

  offerVersions(versions: readonly ViewVersion[], conversationId?: string | null) {
    const grouped = new Map<string, ViewVersion[]>();
    for (const version of versions) {
      if (!viewOwnedBy(version, conversationId)) continue;
      const key = viewLiveKey(version.filePath);
      const list = grouped.get(key) ?? [];
      list.push(version);
      grouped.set(key, list);
    }
    for (const [filePath, list] of grouped) {
      if (conversationId) this.conversations.set(filePath, conversationId);
      const pending = this.pending.get(filePath);
      if (pending) {
        const seen = new Set(list.map((v) => v.id));
        const still = pending.filter((v) => !seen.has(v.id));
        if (still.length) this.pending.set(filePath, still);
        else this.pending.delete(filePath);
      }
      this.set(filePath, [...(this.byFile.get(filePath) ?? []), ...list]);
    }
  }

  addPending(version: ViewVersion) {
    const key = viewLiveKey(version.filePath);
    this.pending.set(key, [...(this.pending.get(key) ?? []), version]);
    this.set(key, this.byFile.get(key) ?? []);
  }

  private set(filePath: string, list: readonly ViewVersion[]) {
    const merged = new Map<string, ViewVersion>();
    for (const version of [...list, ...(this.pending.get(filePath) ?? [])]) merged.set(version.id, version);
    const sorted = [...merged.values()].sort((a, b) => a.createdAt - b.createdAt);
    const before = this.byFile.get(filePath);
    if (before && before.length === sorted.length && before.every((v, i) => v.id === sorted[i]!.id)) return;
    this.byFile.set(filePath, sorted);
    for (const listener of this.listeners) listener(filePath);
  }

  versions(filePath: string): readonly ViewVersion[] {
    return this.byFile.get(viewLiveKey(filePath)) ?? [];
  }

  latest(filePath: string): ViewVersion | null {
    return this.byFile.get(viewLiveKey(filePath))?.at(-1) ?? null;
  }

  find(filePath: string, id: string): ViewVersion | null {
    return this.byFile.get(viewLiveKey(filePath))?.find((v) => v.id === id) ?? null;
  }

  conversationOf(filePath: string): string | null {
    return this.conversations.get(viewLiveKey(filePath)) ?? null;
  }

  preview(filePath: string): ViewVersion | null {
    const id = this.previews.get(viewLiveKey(filePath));
    return id ? this.find(filePath, id) : null;
  }

  setPreview(filePath: string, id: string | null) {
    const key = viewLiveKey(filePath);
    if ((this.previews.get(key) ?? null) === id) return;
    if (id) this.previews.set(key, id);
    else this.previews.delete(key);
    for (const listener of this.listeners) listener(key);
  }

  subscribe(listener: (filePath: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export function undoTarget(versions: readonly ViewVersion[]): ViewVersion | null {
  const latest = versions.at(-1);
  if (!latest || latest.by.kind === "restore") return null;
  for (let i = versions.length - 2; i >= 0; i -= 1) {
    if (versions[i]!.source !== latest.source) return versions[i]!;
  }
  return null;
}

export function restoreCardArgs(target: ViewVersion, latest: ViewVersion | null, conversationId: string, createdAt: number): PublishViewArgs {
  return {
    conversationId,
    agentId: VIEW_RESTORE_AUTHOR,
    filePath: latest?.filePath ?? target.filePath,
    slug: latest?.slug ?? target.slug,
    title: target.title,
    source: target.source,
    createdAt,
    restoredFrom: target.createdAt,
  };
}

export const restoredVersion = (args: PublishViewArgs): ViewVersion => ({
  id: viewVersionId(args.createdAt, args.source),
  filePath: args.filePath,
  slug: args.slug,
  title: args.title,
  source: args.source,
  createdAt: args.createdAt,
  by: { kind: "restore", from: args.restoredFrom ?? args.createdAt },
});

export type ViewPublishBackend = { call(name: "conversations.publishView", args: PublishViewArgs): Promise<{ posted: boolean }> };

export function previewStorage(live: ViewStorage | null): ViewStorage {
  let values: Record<string, unknown> | null = null;
  const read = async () => (values ??= { ...((await live?.load().catch(() => ({}))) ?? {}) });
  return {
    load: async () => ({ ...(await read()) }),
    set: async (key, value) => {
      (await read())[key] = value;
    },
    remove: async (key) => {
      delete (await read())[key];
    },
    clear: async () => {
      values = {};
    },
    guests: () => live?.guests?.(),
  };
}

export const viewPreviewKey = (filePath: string, versionId: string): string => `${filePath}#version=${versionId}`;
