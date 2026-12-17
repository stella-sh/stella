import { useContext, useMemo } from "react";
import type { DisplayTabPayload } from "@stella/contracts/desktop/display-payload";
import { ChatRuntimeContext } from "@/context/chat-runtime-context";
import { isRemoteConversation } from "@stella/contracts/remote-conversations";
import { ChatMessagesContext } from "@/context/chat-messages-context";
import type { EventRecord } from "@/features/chat/lib/event-transforms";
import { deriveConversationFiles } from "@/features/workspace-display/derive-conversation-files";
import { openReplyFile } from "@/features/chat/lib/open-reply-file";
import { deriveTurnViewPayloads } from "@/features/chat/lib/derive-turn-resource";
import { minimizedTray } from "@/shell/dock/minimized-tray-store";
import { displayTabKindForPayload } from "@/features/workspace-display/payload-kind";
import { canvasDisplayTabId } from "@/shell/display/canvas-tab/canvas-items";
import { idForMediaPayload } from "@/shell/display/payload-to-tab-spec";
import {
  useFileEntries,
  type FileEntry,
} from "@/features/workspace-display/files-index";
import { DOCKED, fileViewer } from "@/features/workspace-display/file-viewer-store";
import {
  openDisplayPayloadTab,
  prefetchDisplayPayload,
} from "@/features/workspace-display/open-payload";
import type { DisplayTabKind } from "@/features/workspace-display/types";
import type { IndexedView } from "@stella/contracts/backend/view-index";
import { useIndexedViews, viewKindOf } from "@/apps/view-kind";
import { followIndexedView, noteIndexedViewOpened } from "@/apps/open-indexed-view";
import { isViewFile } from "@/views/view-file";
import { showToast } from "@/kit";
import { translateNow } from "@/shared/i18n";

const STRIP_KINDS: ReadonlySet<DisplayTabKind> = new Set([
  "image",
  "video",
  "audio",
  "canvas",
  "pdf",
  "markdown",
  "office-document",
  "office-spreadsheet",
  "office-slides",
  "model3d",
  "download",
  "text",
]);

const stripIdFor = (payload: DisplayTabPayload): string | null => {
  switch (payload.kind) {
    case "media":
      return idForMediaPayload(payload);
    case "canvas-html":
      return canvasDisplayTabId(payload.filePath);
    case "pdf":
      return `pdf:${payload.filePath}`;
    case "markdown":
      return `markdown:${payload.filePath}`;
    case "office":
      return `office:${payload.previewRef.sourcePath}`;
    case "file-artifact":
      return `file-artifact:${payload.filePath}`;
    default:
      return null;
  }
};

const EMPTY_MESSAGES: ReadonlyArray<EventRecord> = [];

export type StripGroup = "file" | "view" | "app";

export type StripEntry = FileEntry & {
  setKey: string;
  setOrder: number;
  from?: "stella" | "user";
  group: StripGroup;
  icon?: string | null;
  indexed?: IndexedView;
};

const isViewPayload = (payload: DisplayTabPayload): payload is Extract<DisplayTabPayload, { kind: "canvas-html" }> =>
  payload.kind === "canvas-html" && !payload.driveBacked && isViewFile(payload.filePath);

const viewTitleFromPath = (filePath: string): string => {
  const name = (filePath.split(/[\\/]/).pop() ?? filePath).replace(/\.view\.(tsx|ts|jsx|js)$/iu, "").replace(/[-_]+/g, " ").trim();
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : filePath;
};

type IndexedByPath = { views: Map<string, IndexedView>; apps: IndexedView[] };

const EMPTY_INDEX: IndexedByPath = { views: new Map(), apps: [] };

const useIndexedByPath = (): IndexedByPath => {
  const indexed = useIndexedViews().value;
  return useMemo(() => {
    if (!indexed?.length) return EMPTY_INDEX;
    const views = new Map<string, IndexedView>();
    const apps: IndexedView[] = [];
    for (const view of indexed) {
      views.set(view.filePath, view);
      if (viewKindOf(view) === "app") apps.push(view);
    }
    return { views, apps };
  }, [indexed]);
};

const grouped = (entry: Omit<StripEntry, "group">, index: IndexedByPath): StripEntry => {
  if (!isViewPayload(entry.payload)) return { ...entry, group: "file" };
  const view = index.views.get(entry.payload.filePath);
  if (!view) return { ...entry, group: "view", title: entry.payload.title || viewTitleFromPath(entry.payload.filePath) };
  return { ...entry, group: viewKindOf(view) === "app" ? "app" : "view", title: view.title || entry.title, icon: view.icon, indexed: view };
};

const appEntry = (view: IndexedView, order: number): StripEntry => ({
  source: "canvas",
  id: canvasDisplayTabId(view.filePath),
  kind: "canvas",
  title: view.title || viewTitleFromPath(view.filePath),
  filePath: view.filePath,
  createdAt: view.createdAt,
  payload: { kind: "canvas-html", filePath: view.filePath, title: view.title, createdAt: view.createdAt },
  setKey: "apps",
  setOrder: order,
  group: "app",
  icon: view.icon,
  indexed: view,
});

export type StripSet = {
  key: string;
  start: number;
  end: number;
  from?: "stella" | "user";
  at: number;
};

const useConversationStripEntries = (): Omit<StripEntry, "group">[] => {
  const messages = useContext(
    ChatMessagesContext,
  ) as ReadonlyArray<EventRecord> | null;
  const events = messages ?? EMPTY_MESSAGES;
  const conversationId = useContext(ChatRuntimeContext)?.conversation.conversationId ?? null;
  const driveOwner = isRemoteConversation(conversationId) ? conversationId : null;
  return useMemo(() => {
    const entries: Omit<StripEntry, "group">[] = [];
    for (const file of deriveConversationFiles(events)) {
      const drive = file.cloudDriveFile;
      if (drive?.stored === false) continue;
      const payload: DisplayTabPayload = drive
        ? { ...file.payload, cloudDrivePath: drive.path }
        : driveOwner ? { ...file.payload, cloudDriveOwner: driveOwner } : file.payload;
      const localId = stripIdFor(payload);
      if (!localId) continue;
      const id = drive ? `drive:${localId}` : localId;
      entries.push({
        source: "artifact",
        id,
        kind: displayTabKindForPayload(payload),
        title: file.path.split(/[\\/]/).pop() || file.path,
        filePath: file.path,
        createdAt: file.timestamp,
        payload,
        setKey: file.set?.key ?? id,
        setOrder: file.set?.order ?? 0,
        ...(file.set ? { from: file.set.from } : {}),
      });
    }
    for (const message of events as ReadonlyArray<{ _id?: string; toolEvents?: EventRecord[] }>) {
      if (!message.toolEvents?.length) continue;
      deriveTurnViewPayloads(message.toolEvents).forEach((payload, order) => {
        const id = canvasDisplayTabId(payload.filePath);
        entries.push({
          source: "canvas",
          id,
          kind: "canvas",
          title: payload.title || viewTitleFromPath(payload.filePath),
          filePath: payload.filePath,
          createdAt: payload.createdAt,
          payload,
          setKey: message._id ? `views:${message._id}` : id,
          setOrder: order,
          from: "stella",
        });
      });
    }
    return entries;
  }, [events, driveOwner]);
};

const NO_SETS: StripSet[] = [];

const setsOf = (items: readonly StripEntry[]): StripSet[] => {
  const sets: StripSet[] = [];
  items.forEach((entry, index) => {
    const last = sets[sets.length - 1];
    if (last && last.key === entry.setKey) {
      last.end = index + 1;
      return;
    }
    sets.push({
      key: entry.setKey,
      start: index,
      end: index + 1,
      ...(entry.from ? { from: entry.from } : {}),
      at: entry.createdAt,
    });
  });
  return sets;
};

export type ViewerSiblingsState = {
  group: StripGroup;
  items: StripEntry[];
  index: number;
  sets: StripSet[];
  set: StripSet | null;
};

export const useViewerSiblings = (
  itemId: string,
  kind: DisplayTabKind,
): ViewerSiblingsState => {
  const opened = useFileEntries();
  const linked = useConversationStripEntries();
  const index = useIndexedByPath();
  const isStripKind = STRIP_KINDS.has(kind);
  const all = useMemo(() => {
    const byId = new Map<string, StripEntry>();
    if (!isStripKind) return byId;
    for (const entry of linked) {
      if (STRIP_KINDS.has(entry.kind)) byId.set(entry.id, grouped(entry, index));
    }
    for (const entry of opened) {
      if (STRIP_KINDS.has(entry.kind) && !byId.has(entry.id)) {
        byId.set(entry.id, grouped({ ...entry, setKey: entry.id, setOrder: 0 }, index));
      }
    }
    return byId;
  }, [isStripKind, linked, opened, index]);
  const group = all.get(itemId)?.group ?? (index.apps.some((view) => canvasDisplayTabId(view.filePath) === itemId) ? "app" : "file");
  const ordered = useMemo(() => {
    if (!isStripKind) return { items: [], sets: NO_SETS };
    if (group === "app") {
      const items = index.apps.map(appEntry);
      const listed = new Set(items.map((entry) => entry.id));
      for (const entry of all.values()) {
        if (entry.group === "app" && !listed.has(entry.id)) items.push({ ...entry, setKey: "apps", setOrder: items.length });
      }
      return { items, sets: setsOf(items) };
    }
    const items = [...all.values()]
      .filter((entry) => entry.group === group)
      .sort(
        (a, b) =>
          a.createdAt - b.createdAt ||
          a.setKey.localeCompare(b.setKey) ||
          a.setOrder - b.setOrder ||
          a.id.localeCompare(b.id),
      );
    return { items, sets: setsOf(items) };
  }, [isStripKind, group, all, index.apps]);
  return useMemo(() => {
    const index = ordered.items.findIndex((entry) => entry.id === itemId);
    const set =
      index === -1
        ? null
        : (ordered.sets.find((run) => index >= run.start && index < run.end) ??
          null);
    return { group, items: ordered.items, sets: ordered.sets, index, set };
  }, [group, itemId, ordered]);
};

export const showSibling = (fromId: string, entry: FileEntry): void => {
  const indexed = (entry as Partial<StripEntry>).indexed;
  if (indexed) {
    followIndexedView(indexed).catch(() => showToast(translateNow("app.apps.viewOpenFailed")));
    noteIndexedViewOpened(indexed);
  }
  if ((entry as Partial<StripEntry>).from === "stella" && entry.filePath && !entry.payload.cloudDrivePath && !isViewPayload(entry.payload) && fileViewer.surfaceOf(fromId) === DOCKED) {
    void openReplyFile(entry.filePath, entry.payload.cloudDriveOwner);
    return;
  }
  prefetchDisplayPayload(entry.payload);
  openDisplayPayloadTab(entry.payload, { activate: false });
  const surface = fileViewer.surfaceOf(fromId);
  if (surface === DOCKED) minimizedTray.stepViewer(fromId, entry.id);
  else if (surface) fileViewer.show(surface, entry.id);
};
