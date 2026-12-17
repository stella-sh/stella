import { memo, useCallback, useEffect, useState } from "react";
import { DRIVE_TRASH_RETENTION_DAYS, type DriveTrashEntry } from "@stella/contracts/backend/drive";
import type { RemovedView } from "@stella/contracts/backend/view-index";
import { deleteIndexedViewsForever, restoreIndexedViews } from "@/apps/view-kind";
import { iconNamed } from "@/views/ViewRenderer";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useBackendView, useLocalOwnerMode } from "@/platform/backend/use-backend-view";
import { copyDisplayName, copyDisplayPath } from "@/features/cloud/copy-display-path";
import { kindForPath } from "@/features/workspace-display/path-to-viewer";
import { deleteFromDriveForever, restoreToDrive } from "@/features/cloud/drive-trash";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { Button, ConfirmDialog, EmptyState, Icon, IconButton, Icons } from "../../kit";
import { useT, useTPlural } from "@/shared/i18n";
import { derive, look, mixOklch, useTokens, type Tokens, fontSize } from "../../theme";
import { PreviewProblem } from "./preview-states";

const TRASH_ARGS = { limit: 500 };
const VIEW_TRASH_ARGS = {};
const ROW_NAME = look(fontSize.base, 500, { em: -0.005 });
const ROW_META = look(fontSize.sm, 400);

const trashLook = (t: Tokens) =>
  derive(t, "drive-trash-tab", (k) => ({
    rule: mixOklch(k.c.foreground, 6, "transparent"),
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

type Translate = ReturnType<typeof useT>;
type TranslatePlural = ReturnType<typeof useTPlural>;

const deletedAgo = (ms: number, t: Translate, tPlural: TranslatePlural): string => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return t("shell.display.driveTrash.deletedJustNow");
  if (minutes < 60) return tPlural("shell.display.driveTrash.deletedMinutesAgo", minutes);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return tPlural("shell.display.driveTrash.deletedHoursAgo", hours);
  const days = Math.round(hours / 24);
  return days === 1 ? t("shell.display.driveTrash.deletedYesterday") : tPlural("shell.display.driveTrash.deletedDaysAgo", days);
};

const daysLeft = (ms: number, t: Translate, tPlural: TranslatePlural): string => {
  const days = Math.max(0, Math.ceil(ms / 86_400_000));
  return days <= 1 ? t("shell.display.driveTrash.goesToday") : tPlural("shell.display.driveTrash.daysLeft", days);
};

const folderOf = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : "";
};

const TrashRow = memo(function TrashRow({ entry, now, last }: { entry: DriveTrashEntry; now: number; last: boolean }) {
  const tk = useTokens();
  const t = useT();
  const tPlural = useTPlural();
  const displayPath = copyDisplayPath(entry.path);
  const displayName = copyDisplayName(entry);
  const l = trashLook(tk);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const restore = useCallback(() => {
    setBusy(true);
    void restoreToDrive([entry.id]).finally(() => setBusy(false));
  }, [entry.id]);
  const forget = useCallback(async () => {
    setBusy(true);
    try {
      await deleteFromDriveForever([entry.id]);
    } finally {
      setBusy(false);
    }
  }, [entry.id]);
  const folder = folderOf(displayPath);
  const meta = [
    entry.kind === "folder" ? tPlural("shell.display.driveTrash.folderFiles", entry.files) : null,
    formatSize(entry.sizeBytes),
    deletedAgo(now - entry.deletedAt, t, tPlural),
    daysLeft(entry.purgeAt - now, t, tPlural),
  ].filter(Boolean).join(" · ");
  return (
    <row id={`drive-trash-row-${entry.id}`} role="listitem" align="center" gap={12} py={11} border={last ? undefined : l.rule} borderSides={[0, 0, 1, 0]} hoverGroup>
      <row shrink={false}>
        {entry.kind === "folder" ? <Icon icon={Icons.stella.Folder} size={18} color={tk.c.textMuted} /> : <DisplayTabIcon kind={kindForPath(entry.path) ?? "download"} size={18} color={tk.c.textMuted} />}
      </row>
      <col grow={1} minW={0} gap={2}>
        <text {...ROW_NAME} color={tk.c.textStrong} nowrap truncate title={displayPath}>
          {displayName}
        </text>
        <text {...ROW_META} color={tk.c.textWeak} nowrap truncate title={displayPath}>
          {folder ? `${folder} · ${meta}` : meta}
        </text>
      </col>
      <row shrink={false} gap={4} align="center">
        <Button id={`drive-trash-restore-${entry.id}`} size="sm" disabled={busy} onPress={restore}>
          {t("shell.display.driveTrash.restore")}
        </Button>
        <IconButton id={`drive-trash-forget-${entry.id}`} icon={Icons.stella.Trash2} label={t("shell.display.driveTrash.deleteForeverFor", { name: displayName })} title={t("shell.display.driveTrash.deleteForever")} size="sm" disabled={busy} onPress={() => setConfirming(true)} />
      </row>
      <ConfirmDialog id={`drive-trash-confirm-${entry.id}`} open={confirming} onOpenChange={setConfirming} title={t("shell.display.driveTrash.deleteConfirmTitle", { name: displayName })} body={t("shell.display.driveTrash.deleteConfirmBody")} confirmLabel={t("shell.display.driveTrash.deleteForever")} onConfirm={forget} />
    </row>
  );
});

/** A view or App in Recently deleted: kept until the user restores it or deletes it for good. */
const ViewTrashRow = memo(function ViewTrashRow({ view, now, last }: { view: RemovedView; now: number; last: boolean }) {
  const tk = useTokens();
  const t = useT();
  const tPlural = useTPlural();
  const l = trashLook(tk);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const key = view.id.replace(/[^\w-]/gu, "_").slice(-60);
  const restore = useCallback(() => {
    setBusy(true);
    void restoreIndexedViews([view.id]).finally(() => setBusy(false));
  }, [view.id]);
  const forget = useCallback(async () => {
    setBusy(true);
    try {
      await deleteIndexedViewsForever([view.id]);
    } finally {
      setBusy(false);
    }
  }, [view.id]);
  const icon = (view.icon ? iconNamed(view.icon) : null) ?? Icons.stella.AppWindowMac;
  const meta = [view.kind === "app" ? t("shell.display.driveTrash.kindApp") : t("shell.display.driveTrash.kindView"), deletedAgo(now - view.removedAt, t, tPlural)].join(" · ");
  return (
    <row id={`view-trash-row-${key}`} role="listitem" align="center" gap={12} py={11} border={last ? undefined : l.rule} borderSides={[0, 0, 1, 0]} hoverGroup>
      <row shrink={false}>
        <Icon icon={icon} size={18} strokeWidth={1.7} color={tk.c.textMuted} />
      </row>
      <col grow={1} minW={0} gap={2}>
        <text {...ROW_NAME} color={tk.c.textStrong} nowrap truncate title={view.conversationTitle ?? undefined}>
          {view.title}
        </text>
        <text {...ROW_META} color={tk.c.textWeak} nowrap truncate>
          {meta}
        </text>
      </col>
      <row shrink={false} gap={4} align="center">
        <Button id={`view-trash-restore-${key}`} size="sm" disabled={busy} onPress={restore}>
          {t("shell.display.driveTrash.restore")}
        </Button>
        <IconButton id={`view-trash-forget-${key}`} icon={Icons.stella.Trash2} label={t("shell.display.driveTrash.deleteForeverFor", { name: view.title })} title={t("shell.display.driveTrash.deleteForever")} size="sm" disabled={busy} onPress={() => setConfirming(true)} />
      </row>
      <ConfirmDialog id={`view-trash-confirm-${key}`} open={confirming} onOpenChange={setConfirming} title={t("shell.display.driveTrash.deleteConfirmTitle", { name: view.title })} body={t("shell.display.driveTrash.viewDeleteConfirmBody")} confirmLabel={t("shell.display.driveTrash.deleteForever")} onConfirm={forget} />
    </row>
  );
});

export const DriveTrashTabContent = () => {
  const tk = useTokens();
  const t = useT();
  const tPlural = useTPlural();
  const { isCloudConversationReady } = useCloudConversationSession();
  const localOwner = useLocalOwnerMode();
  const view = useBackendView("drive.trash", isCloudConversationReady || localOwner ? TRASH_ARGS : "skip");
  const listing = view.value;
  const removedViews = useBackendView("viewIndex.trash", isCloudConversationReady || localOwner ? VIEW_TRASH_ARGS : "skip").value ?? [];
  const [now, setNow] = useState(() => Date.now());
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const [emptying, setEmptying] = useState(false);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(tick);
  }, []);
  const hasViews = removedViews.length > 0;
  const emptyAll = useCallback(async () => {
    setEmptying(true);
    try {
      await Promise.all([deleteFromDriveForever("all"), hasViews ? deleteIndexedViewsForever("all") : Promise.resolve(true)]);
    } finally {
      setEmptying(false);
    }
  }, [hasViews]);

  const entries = listing?.entries ?? [];
  const header = (
    <row id="drive-trash-header" shrink={false} align="center" justify="between" gap={12}>
      <col minW={0}>
        <text role="heading" {...look(fontSize.lg, 600, { em: -0.01 })} color={tk.c.textStrong}>
          {t("shell.display.driveTrash.title")}
        </text>
        <text {...look(fontSize.sm, 400, { lh: 1.4 })} pt={2} color={tk.c.textWeak}>
          {listing && listing.files > 0
            ? tPlural("shell.display.driveTrash.summary", listing.files, { size: formatSize(listing.sizeBytes), days: DRIVE_TRASH_RETENTION_DAYS })
            : hasViews
              ? null
              : t("shell.display.driveTrash.retention", { days: DRIVE_TRASH_RETENTION_DAYS })}
        </text>
      </col>
      {entries.length > 0 || hasViews ? (
        <Button id="drive-trash-empty" size="sm" variant="ghost" disabled={emptying} onPress={() => setConfirmEmpty(true)}>
          {emptying ? t("shell.display.driveTrash.emptying") : t("shell.display.driveTrash.empty")}
        </Button>
      ) : null}
      <ConfirmDialog id="drive-trash-empty-confirm" open={confirmEmpty} onOpenChange={setConfirmEmpty} title={t("shell.display.driveTrash.emptyConfirmTitle")} body={t(hasViews ? "shell.display.driveTrash.emptyConfirmBodyAll" : "shell.display.driveTrash.emptyConfirmBody")} confirmLabel={t("shell.display.driveTrash.emptyConfirm")} onConfirm={emptyAll} />
    </row>
  );

  const body =
    view.error && !listing ? (
      <PreviewProblem title={t("shell.display.driveTrash.loadFailed")} error={view.error.message} />
    ) : !listing ? (
      <text {...look(fontSize.sm, 400)} color={tk.c.textWeak}>
        {t("common.loading")}
      </text>
    ) : entries.length === 0 ? (
      hasViews ? null : <EmptyState id="drive-trash-empty-state" motif="trash" size="compact" title={t("shell.display.driveTrash.emptyStateTitle")} body={t("shell.display.driveTrash.emptyStateBody")} />
    ) : (
      <col role="list" shrink={false}>
        {entries.map((entry, index) => (
          <TrashRow key={entry.id} entry={entry} now={now} last={index === entries.length - 1} />
        ))}
      </col>
    );

  const viewsSection = hasViews ? (
    <col id="view-trash-section" shrink={false} gap={4}>
      <row align="end" justify="between" gap={12}>
        <text role="heading" {...look(fontSize.base, 600, { em: -0.005 })} color={tk.c.textStrong}>
          {t("shell.display.driveTrash.viewsHeading")}
        </text>
        <text {...look(fontSize.sm, 400)} color={tk.c.textWeak} nowrap truncate>
          {t("shell.display.driveTrash.viewsKept")}
        </text>
      </row>
      <col role="list" shrink={false}>
        {removedViews.map((removed, index) => (
          <ViewTrashRow key={removed.id} view={removed} now={now} last={index === removedViews.length - 1} />
        ))}
      </col>
    </col>
  ) : null;

  return (
    <col id="drive-trash-tab" h="full" gap={16} pt={22} px={18} pb={28} scrollY>
      {header}
      {body}
      {viewsSection}
    </col>
  );
};
