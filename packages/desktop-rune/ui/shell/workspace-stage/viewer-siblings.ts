import { useContext, useMemo, useSyncExternalStore } from "react";
import type { DisplayTabPayload } from "@stella/contracts/desktop/display-payload";
import { ChatMessagesContext } from "@/context/chat-messages-context";
import { ChatRuntimeContext } from "@/context/chat-runtime-context";
import { isRemoteConversation } from "@stella/contracts/remote-conversations";
import type { EventRecord } from "@/features/chat/lib/event-transforms";
import { deriveConversationFiles } from "@/features/workspace-display/derive-conversation-files";
import { openReplyFile } from "@/features/chat/lib/open-reply-file";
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

/** The id the viewer gives a payload when it opens (`payloadToTabSpec`'s), worked out without opening it. */
const viewerIdFor = (payload: DisplayTabPayload): string | null => {
  const local =
    payload.kind === "media" && payload.asset.kind === "image" && payload.asset.filePaths.length > 1
      ? `image:${payload.asset.filePaths[0] ?? ""}`
      : stripIdFor(payload);
  if (!local || !payload.cloudDrivePath) return local;
  return payload.cloudDriveOwner ? `drive:${payload.cloudDriveOwner}:${local}` : `drive:${local}`;
};

/**
 * The list a file was opened from (the phone's Files tab, as it showed: its folder, filter and
 * order): the viewer's neighbours are the files around it there, rather than the files opened
 * before, until the viewer closes or shows something not in it.
 */
let browse: { items: StripEntry[]; ids: ReadonlySet<string> } | null = null;
const browseListeners = new Set<() => void>();
let unwatchViewer: (() => void) | null = null;

const setBrowse = (next: typeof browse) => {
  browse = next;
  unwatchViewer?.();
  unwatchViewer = null;
  if (next) {
    unwatchViewer = fileViewer.subscribe(() => {
      const shown = fileViewer.getSnapshot().fileId;
      if (!shown || !browse?.ids.has(shown)) setBrowse(null);
    });
  }
  for (const listener of browseListeners) listener();
};

const subscribeBrowse = (listener: () => void) => {
  browseListeners.add(listener);
  return () => {
    browseListeners.delete(listener);
  };
};

export type ListedFile = { payload: DisplayTabPayload; title: string; createdAt: number };

/** Opens `files[index]` in the viewer with the rest of `files` (in this order) as its neighbours. */
export const openInList = (files: readonly ListedFile[], index: number): void => {
  const opening = files[index];
  if (!opening) return;
  const items: StripEntry[] = [];
  const ids = new Set<string>();
  for (const file of files) {
    const id = viewerIdFor(file.payload);
    const kind = displayTabKindForPayload(file.payload);
    if (!id || ids.has(id) || !STRIP_KINDS.has(kind)) continue;
    ids.add(id);
    const filePath = "filePath" in file.payload && typeof file.payload.filePath === "string" ? file.payload.filePath : undefined;
    items.push({ source: "artifact", id, kind, title: file.title, ...(filePath ? { filePath } : {}), createdAt: file.createdAt, payload: file.payload, setKey: id, setOrder: 0 });
  }
  // Set before it opens, so the viewer's first frame already has its neighbours.
  const expected = viewerIdFor(opening.payload);
  // A list of one (a search that found one file) is kept too: it gives the viewer no neighbours.
  setBrowse(expected && ids.has(expected) ? { items, ids } : null);
  const opened = openDisplayPayloadTab(opening.payload);
  // The ids are worked out the way the viewer makes them; should one ever differ, the viewer keeps its own neighbours.
  if (browse && opened !== expected) setBrowse(null);
};

const EMPTY_MESSAGES: ReadonlyArray<EventRecord> = [];

export type StripEntry = FileEntry & {
  setKey: string;
  setOrder: number;
  from?: "stella" | "user";
};

export type StripSet = {
  key: string;
  start: number;
  end: number;
  from?: "stella" | "user";
  at: number;
};

const useConversationStripEntries = (): StripEntry[] => {
  const messages = useContext(
    ChatMessagesContext,
  ) as ReadonlyArray<EventRecord> | null;
  const events = messages ?? EMPTY_MESSAGES;
  // A paired computer's chat links files in that computer's own Drive: its neighbours are read from
  // there (and shown as such), never from the account Drive's file at the same path.
  const conversationId = useContext(ChatRuntimeContext)?.conversation.conversationId ?? null;
  const driveOwner = isRemoteConversation(conversationId) ? conversationId : null;
  return useMemo(() => {
    const entries: StripEntry[] = [];
    for (const file of deriveConversationFiles(events)) {
      const drive = file.cloudDriveFile;
      if (drive?.stored === false) continue;
      const payload: DisplayTabPayload = drive
        ? { ...file.payload, cloudDrivePath: drive.path, ...(driveOwner ? { cloudDriveOwner: driveOwner } : {}) }
        : driveOwner ? { ...file.payload, cloudDriveOwner: driveOwner } : file.payload;
      const localId = stripIdFor(payload);
      if (!localId) continue;
      const id = drive ? (driveOwner ? `drive:${driveOwner}:${localId}` : `drive:${localId}`) : localId;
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
    return entries;
  }, [driveOwner, events]);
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
  const listed = useSyncExternalStore(subscribeBrowse, () => browse);
  const isStripKind = STRIP_KINDS.has(kind);
  const ordered = useMemo(() => {
    if (!isStripKind) return { items: [], sets: NO_SETS };
    if (listed?.ids.has(itemId)) return { items: listed.items, sets: setsOf(listed.items) };
    const byId = new Map<string, StripEntry>();
    for (const entry of linked) {
      if (STRIP_KINDS.has(entry.kind)) byId.set(entry.id, entry);
    }
    for (const entry of opened) {
      if (STRIP_KINDS.has(entry.kind) && !byId.has(entry.id)) {
        byId.set(entry.id, { ...entry, setKey: entry.id, setOrder: 0 });
      }
    }
    const items = [...byId.values()].sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        a.setKey.localeCompare(b.setKey) ||
        a.setOrder - b.setOrder ||
        a.id.localeCompare(b.id),
    );
    return { items, sets: setsOf(items) };
  }, [isStripKind, linked, opened, listed, itemId]);
  return useMemo(() => {
    const index = ordered.items.findIndex((entry) => entry.id === itemId);
    const set =
      index === -1
        ? null
        : (ordered.sets.find((run) => index >= run.start && index < run.end) ??
          null);
    return { items: ordered.items, sets: ordered.sets, index, set };
  }, [itemId, ordered]);
};

export const showSibling = (fromId: string, entry: FileEntry): void => {
  if ((entry as Partial<StripEntry>).from === "stella" && entry.filePath && !entry.payload.cloudDrivePath && fileViewer.surfaceOf(fromId) === DOCKED) {
    void openReplyFile(entry.filePath, entry.payload.cloudDriveOwner);
    return;
  }
  prefetchDisplayPayload(entry.payload);
  openDisplayPayloadTab(entry.payload, { activate: false });
  const surface = fileViewer.surfaceOf(fromId);
  // Stepping in the docked viewer swaps its tray slot, so the item left behind doesn't stay minimized.
  if (surface === DOCKED) minimizedTray.stepViewer(fromId, entry.id);
  else if (surface) fileViewer.show(surface, entry.id);
};
