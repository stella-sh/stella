import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { DisplayFolderListing } from "@stella/contracts/desktop/desktop-types";
import { translateNow, useT } from "@/shared/i18n";
import { contextMenu } from "../../chat/context-menu";
import { deleteFromDrive, onDriveTrashChange } from "@/features/cloud/drive-trash";
import { kindForPath } from "@/features/workspace-display/path-to-viewer";
import { openLocalPathOrExplain } from "@/features/chat/lib/open-local-path";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { EmptyState, Icon, Icons } from "../../kit";
import { derive, look, mixOklch, useTokens, type Tokens, fontSize, radius } from "../../theme";
import { PreviewProblem } from "./preview-states";
import { listDriveFolder } from "@/features/cloud/drive-folder";
import { cloudDriveEntry } from "@/features/workspace-display/derive-conversation-files";
import { openConversationFile } from "@/features/cloud/use-cloud-drive-open";

const FOLDER_ROW_H = 36;
const FOLDER_OVERSCAN = 20;
const FOLDER_HYSTERESIS = 6;
const FOLDER_VIRTUALIZE_THRESHOLD = 100;
const FOLDER_NAME_LOOK = look(fontSize.sm, 400);
const FOLDER_SIZE_LOOK = look(fontSize.xs, 400);

const folderLook = (t: Tokens) =>
  derive(t, "folder-tab", (k) => ({
    rowHover: mixOklch(k.c.foreground, 5, "transparent"),
    backHover: mixOklch(k.c.foreground, 6, "transparent"),
  }));

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
};

const nameOf = (folderPath: string): string => folderPath.split(/[\\/]/).filter(Boolean).pop() ?? folderPath;

type LoadState = { status: "loading" } | { status: "ready"; listing: DisplayFolderListing } | { status: "failed"; error: string };

type FolderEntry = DisplayFolderListing["entries"][number];

function Subtitle({ children }: { children: string }) {
  const t = useTokens();
  return (
    <text {...look(fontSize.sm, 400, { lh: 1.4 })} pt={2} color={t.c.textWeak} nowrap truncate>
      {children}
    </text>
  );
}

const FolderRow = memo(function FolderRow({ entry, onOpen, onDelete }: { entry: FolderEntry; onOpen: (entry: FolderEntry) => void; onDelete?: (entry: FolderEntry) => void }) {
  const t = useTokens();
  const l = folderLook(t);
  const onPress = useCallback(() => onOpen(entry), [entry, onOpen]);
  const remove = useCallback(() => onDelete?.(entry), [entry, onDelete]);
  const onContextMenu = useMemo(
    () => (onDelete ? contextMenu(() => [[{ label: translateNow("contextMenu.open"), run: onPress }], [{ label: "Delete", run: remove }]]) : undefined),
    [onDelete, onPress, remove],
  );
  return (
    <row align="center" w="full" h={FOLDER_ROW_H} shrink={false} radius={radius.md} hover={l.rowHover} hoverGroup onContextMenu={onContextMenu}>
      <row role="button" label={entry.name} title={entry.path} focusable align="center" gap={10} grow={1} minW={0} h="full" px={8} radius={radius.md} focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: radius.md }} onPress={onPress}>
        <row shrink={false}>
          {entry.kind === "directory" ? <Icon icon={Icons.stella.Folder} size={18} color={t.c.textMuted} /> : <DisplayTabIcon kind={kindForPath(entry.path) ?? "download"} size={18} color={t.c.textMuted} />}
        </row>
        <text {...FOLDER_NAME_LOOK} grow={1} minW={0} color={t.c.textStrong} nowrap truncate>
          {entry.name}
        </text>
        <text {...FOLDER_SIZE_LOOK} shrink={false} features="'tnum' 1" color={t.c.textWeak}>
          {entry.kind === "directory" ? "" : formatSize(entry.sizeBytes)}
        </text>
      </row>
      {onDelete ? (
        <box role="button" label={`Delete ${entry.name}`} title="Delete" focusable w={24} h={24} mr={6} shrink={false} center radius={radius.sm} hoverOpacity={[0, 1]} hover={l.backHover} focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: radius.sm }} onPress={remove}>
          <Icon icon={Icons.stella.Trash2} size={14} strokeWidth={1.8} color={t.c.textMuted} />
        </box>
      ) : null}
    </row>
  );
});

/**
 * desktop-ui's `.folder-tab`: a folder's listing, opening subfolders in place and files in their
 * viewer. With `drive`, `folderPath` is a folder in Stella Drive (a reply's folder link), read from
 * there: from the paired computer's own Drive when `owner` names its chat.
 */
export const FolderTabContent = ({ folderPath, drive }: { folderPath: string; drive?: { owner: string | null } }) => {
  const t = useT();
  const tk = useTokens();
  const l = folderLook(tk);
  const [trail, setTrail] = useState<string[]>([folderPath]);
  const current = trail[trail.length - 1] ?? folderPath;
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [range, setRange] = useState(() => ({ start: 0, end: 64 }));

  useEffect(() => {
    setTrail([folderPath]);
  }, [folderPath]);
  const inDrive = drive !== undefined;
  const owner = drive?.owner ?? null;
  // The account's own Drive (or this computer's, signed out) can delete; a paired computer's Drive is read here.
  const canDelete = inDrive && owner === null;

  useEffect(() => (inDrive ? onDriveTrashChange(() => setAttempt((value) => value + 1)) : undefined), [inDrive]);

  const deleteEntry = useCallback((entry: FolderEntry) => {
    void deleteFromDrive([entry.kind === "directory" ? `${entry.path}/` : entry.path]);
  }, []);
  const onDelete = canDelete ? deleteEntry : undefined;

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    setRange({ start: 0, end: 64 });
    const list = inDrive ? (path: string) => listDriveFolder(path, owner) : window.desktop?.display?.listFolder;
    if (!list) {
      setState({ status: "failed", error: t("shell.display.folder.failedBody") });
      return;
    }
    list(current)
      .then((listing) => {
        if (!cancelled) setState({ status: "ready", listing });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : String(error);
        setState({ status: "failed", error: message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "") });
      });
    return () => {
      cancelled = true;
    };
  }, [current, attempt, t, inDrive, owner]);

  const openEntry = useCallback((entry: FolderEntry) => {
    if (entry.kind === "directory") {
      setTrail((previous) => [...previous, entry.path]);
      return;
    }
    if (inDrive) {
      void openConversationFile(cloudDriveEntry({ path: entry.path, name: entry.name, sizeBytes: entry.sizeBytes, contentType: "application/octet-stream" }, entry.modifiedAt, owner));
      return;
    }
    openLocalPathOrExplain(entry.path);
  }, [inDrive, owner]);

  const goUp = useCallback(() => {
    setTrail((previous) => (previous.length > 1 ? previous.slice(0, -1) : previous));
  }, []);

  const entryCount = state.status === "ready" ? state.listing.entries.length : 0;
  const virtualized = entryCount > FOLDER_VIRTUALIZE_THRESHOLD;

  const onScroll = useCallback(
    (pos: { y: number; viewport: [number, number] }) => {
      if (!virtualized) return;
      const viewH = pos.viewport[1] > 0 ? pos.viewport[1] : 640;
      const listY = Math.max(0, pos.y - 72);
      const visStart = Math.max(0, Math.floor(listY / FOLDER_ROW_H));
      const visEnd = Math.min(entryCount, visStart + Math.ceil(viewH / FOLDER_ROW_H) + 1);
      setRange((prev) => {
        const curEnd = Math.min(Math.max(prev.end, Math.min(entryCount, 64)), entryCount);
        const ok =
          (prev.start === 0 || visStart >= prev.start + FOLDER_HYSTERESIS) &&
          (curEnd >= entryCount || visEnd <= curEnd - FOLDER_HYSTERESIS);
        if (ok) return prev;
        return {
          start: Math.max(0, visStart - FOLDER_OVERSCAN),
          end: Math.min(entryCount, visEnd + FOLDER_OVERSCAN),
        };
      });
    },
    [entryCount, virtualized],
  );

  const header = (
    <row id="folder-tab-header" shrink={false} align="center" gap={10} minW={0}>
      {trail.length > 1 ? (
        <box id="folder-tab-back" role="button" label={t("shell.display.folder.back")} title={t("shell.display.folder.back")} focusable w={28} h={28} shrink={false} radius={radius.md} align="center" justify="center" hover={l.backHover} hoverColor={tk.c.textStrong} focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.md }} onPress={goUp}>
          <Icon icon={Icons.stella.ChevronLeft} size={16} color={tk.c.textMuted} />
        </box>
      ) : (
        <row shrink={false}>
          <Icon icon={Icons.stella.Folder} size={18} color={tk.c.textMuted} />
        </row>
      )}
      <col minW={0}>
        <text role="heading" {...look(fontSize.lg, 600, { em: -0.01 })} color={tk.c.textStrong} nowrap truncate title={current}>
          {nameOf(current)}
        </text>
        <Subtitle>{state.status === "ready" && state.listing.deviceName ? t("shell.display.folder.onDevice", { device: state.listing.deviceName }) : inDrive ? `Stella Drive / ${current}` : current}</Subtitle>
      </col>
    </row>
  );

  const renderRows = (entries: readonly FolderEntry[]) => {
    if (!virtualized) {
      return entries.map((entry) => <FolderRow key={entry.path} entry={entry} onOpen={openEntry} onDelete={onDelete} />);
    }
    const start = Math.min(range.start, entries.length);
    const end = Math.min(Math.max(range.end, Math.min(entries.length, 64)), entries.length);
    const visible = [];
    for (let i = start; i < end; i += 1) {
      const entry = entries[i]!;
      visible.push(<FolderRow key={entry.path} entry={entry} onOpen={openEntry} onDelete={onDelete} />);
    }
    return (
      <>
        {start > 0 ? <box h={start * FOLDER_ROW_H} shrink={false} /> : null}
        {visible}
        {end < entries.length ? <box h={(entries.length - end) * FOLDER_ROW_H} shrink={false} /> : null}
      </>
    );
  };

  const body =
    state.status === "failed" ? (
      <PreviewProblem title={t("shell.display.folder.failedTitle")} error={state.error} onRetry={() => setAttempt((value) => value + 1)} />
    ) : state.status === "loading" ? (
      <Subtitle>{t("common.loading")}</Subtitle>
    ) : (
      <>
        {state.listing.entries.length === 0 ? (
          <EmptyState id="folder-empty" motif="files" size="compact" title={t("shell.display.folder.emptyTitle")} />
        ) : (
          <col role="list" shrink={false}>
            {renderRows(state.listing.entries)}
          </col>
        )}
        {state.listing.truncated ? <Subtitle>{t("shell.display.folder.truncated", { count: state.listing.entries.length })}</Subtitle> : null}
      </>
    );

  return (
    <col id="folder-tab" h="full" gap={14} pt={22} px={18} pb={28} scrollY onScroll={virtualized ? onScroll : undefined}>
      {header}
      {body}
    </col>
  );
};
