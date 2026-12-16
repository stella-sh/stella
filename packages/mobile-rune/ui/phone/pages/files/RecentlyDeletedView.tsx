import { memo, useCallback, useEffect, useState } from "react";
import { DRIVE_TRASH_RETENTION_DAYS, type DriveTrashEntry, type DriveTrashListing } from "@stella/contracts/backend/drive";
import { translateNow, useT, useTPlural } from "@/shared/i18n";
import { readBackendAccountEpoch, readBackendAccountSubject } from "@/platform/backend/backend-client";
import type { BackendViewState } from "@/platform/backend/use-backend-view";
import { useBackendAccountEpoch } from "@/platform/backend/use-backend-view";
import { copyDisplayName, copyDisplayPath } from "@/features/cloud/copy-display-path";
import { kindForPath } from "@/features/workspace-display/path-to-viewer";
import { deleteFromDriveForever, restoreToDrive } from "@/features/cloud/drive-trash";
import { DisplayTabIcon } from "../../../../../desktop-rune/ui/features/workspace-display/icons";
import { Icon, Icons } from "../../../../../desktop-rune/ui/kit";
import { alpha, radius } from "../../../../../desktop-rune/ui/theme";
import { phoneSheet } from "../../ask";
import { glyph } from "../../icons";
import { Button, DISABLED, GUTTER, PRESS, rt, TEXT, useRn } from "../../kit";
import { EmptyState } from "../EmptyState";

const SPINNER = `<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-opacity="0.22" stroke-width="2.4"/><path d="M12 3a9 9 0 0 1 9 9" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>`;
const META_LOOK = rt(13, 400, 0, 18);

export const formatTrashSize = (bytes: number): string => {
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

const agoLabel = (ms: number): string => {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return translateNow("mobile.activityHub.files.trashJustNow");
  if (minutes < 60) return translateNow("mobile.activityHub.files.trashMinutesAgo", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return translateNow("mobile.activityHub.files.trashHoursAgo", { count: hours });
  const days = Math.round(hours / 24);
  return days === 1
    ? translateNow("mobile.activityHub.time.yesterday")
    : translateNow("mobile.activityHub.files.trashDaysAgo", { count: days });
};

const daysLeftLabel = (ms: number): string => {
  const days = Math.max(0, Math.ceil(ms / 86_400_000));
  return days <= 1
    ? translateNow("mobile.activityHub.files.trashGoesToday")
    : translateNow("mobile.activityHub.files.trashDaysLeft", { count: days });
};

const folderOf = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : "";
};

const TrashRow = memo(function TrashRow({
  entry,
  now,
  last,
  disabled,
  onRestore,
  onDeleteForever,
}: {
  entry: DriveTrashEntry;
  now: number;
  last: boolean;
  disabled: boolean;
  onRestore: (entry: DriveTrashEntry) => Promise<void>;
  onDeleteForever: (entry: DriveTrashEntry) => Promise<void>;
}) {
  const c = useRn();
  const t = useT();
  const tPlural = useTPlural();
  const displayPath = copyDisplayPath(entry.path);
  const displayName = copyDisplayName(entry);
  const [busy, setBusy] = useState(false);

  const runRestore = useCallback(() => {
    if (busy || disabled) return;
    setBusy(true);
    void onRestore(entry).finally(() => setBusy(false));
  }, [busy, disabled, entry, onRestore]);

  const runDeleteForever = useCallback(() => {
    if (busy || disabled) return;
    setBusy(true);
    void onDeleteForever(entry).finally(() => setBusy(false));
  }, [busy, disabled, entry, onDeleteForever]);

  const openActions = useCallback(() => {
    if (busy || disabled) return;
    const countPart = entry.kind === "folder" ? tPlural("shell.appSource.files", entry.files) : null;
    const message = [countPart, formatTrashSize(entry.sizeBytes), daysLeftLabel(entry.purgeAt - now)].filter(Boolean).join(" · ");
    void phoneSheet({
      title: displayName,
      message,
      actions: [
        { id: "restore", label: t("mobile.activityHub.files.restore") },
        { id: "delete-forever", label: t("mobile.activityHub.files.deleteForever") },
      ],
      destructive: "delete-forever",
      cancel: t("mobile.common.cancel"),
    }).then((picked) => {
      if (picked === "restore") runRestore();
      else if (picked === "delete-forever") runDeleteForever();
    });
  }, [busy, disabled, displayName, entry, now, runDeleteForever, runRestore, t, tPlural]);

  const folder = folderOf(displayPath);
  const meta = [
    folder || null,
    entry.kind === "folder" ? tPlural("shell.appSource.files", entry.files) : null,
    formatTrashSize(entry.sizeBytes),
    t("mobile.activityHub.files.trashDeletedWhen", { when: agoLabel(now - entry.deletedAt) }),
    daysLeftLabel(entry.purgeAt - now),
  ]
    .filter(Boolean)
    .join(" · ");

  const rowDisabled = busy || disabled;

  return (
    <row
      id={`phone-trash-row-${entry.id}`}
      role="listitem"
      w="full"
      minH={68}
      py={12}
      gap={12}
      align="center"
      border={last ? undefined : c.border}
      borderSides={[0, 0, 1, 0]}
    >
      <row
        role="button"
        label={`${displayName}, ${meta}`}
        focusable={!rowDisabled}
        grow={1}
        minW={0}
        gap={12}
        align="center"
        {...PRESS}
        onPress={openActions}
      >
        <box w={40} h={40} radius={10} fill={alpha(c.text, c.dark ? 0.09 : 0.05)} center shrink={false}>
          {entry.kind === "folder" ? (
            <Icon icon={Icons.stella.Folder} size={20} color={c.textMuted} />
          ) : (
            <DisplayTabIcon kind={kindForPath(entry.path) ?? "download"} size={20} color={c.textMuted} />
          )}
        </box>
        <col grow={1} minW={0} gap={3}>
          <text {...TEXT.listTitle} color={c.text} maxLines={1}>
            {displayName}
          </text>
          <text {...META_LOOK} color={c.textMuted} maxLines={2}>
            {meta}
          </text>
        </col>
      </row>

      <row shrink={false} gap={8} align="center">
        <Button
          id={`phone-trash-restore-${entry.id}`}
          size="sm"
          label={t("mobile.activityHub.files.restore")}
          accessibilityLabel={t("mobile.activityHub.files.restoreItemLabel", { name: displayName })}
          disabled={rowDisabled}
          onPress={runRestore}
        />
        <box
          id={`phone-trash-forget-${entry.id}`}
          role="button"
          label={t("mobile.activityHub.files.deleteForeverItemLabel", { name: displayName })}
          focusable={!rowDisabled}
          w={34}
          h={34}
          radius={radius.full}
          fill={c.pill}
          center
          opacity={rowDisabled ? DISABLED : 1}
          {...PRESS}
          onPress={runDeleteForever}
        >
          <Icon icon={glyph("trash")} size={16} color={c.textMuted} />
        </box>
      </row>
    </row>
  );
});

export function RecentlyDeletedView({
  state,
  active,
  bottom,
}: {
  state: BackendViewState<DriveTrashListing>;
  active: boolean;
  bottom: number;
}) {
  const c = useRn();
  const t = useT();
  const tPlural = useTPlural();
  const accountEpoch = useBackendAccountEpoch();
  const [now, setNow] = useState(() => Date.now());
  const [emptying, setEmptying] = useState(false);
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(tick);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const listing = state.value;
  const entries = listing?.entries ?? [];
  // Destructive & restore actions require a live, online view; stale/offline/error state is read-only.
  const trashWritable = state.status === "ready" && online;

  const handleRestore = useCallback(
    async (entry: DriveTrashEntry) => {
      if (!trashWritable) return;
      await restoreToDrive([entry.id], { owner: null, epoch: accountEpoch, subject: readBackendAccountSubject() });
    },
    [accountEpoch, trashWritable],
  );

  const handleDeleteForever = useCallback(
    async (entry: DriveTrashEntry) => {
      if (!trashWritable) return;
      const expectedEpoch = accountEpoch;
      const expectedSubject = readBackendAccountSubject();
      const message =
        entry.kind === "folder"
          ? t("mobile.activityHub.files.deleteForeverFolderConfirm", {
              count: tPlural("shell.appSource.files", entry.files),
            })
          : t("mobile.activityHub.files.deleteForeverFileConfirm");
      const picked = await phoneSheet({
        alert: true,
        title: t("mobile.activityHub.files.deleteForeverConfirmTitle", { name: copyDisplayName(entry) }),
        message,
        actions: [{ id: "delete-forever", label: t("mobile.activityHub.files.deleteForever") }],
        destructive: "delete-forever",
        cancel: t("mobile.common.cancel"),
      });
      if (picked !== "delete-forever") return;
      if (readBackendAccountEpoch() !== expectedEpoch || readBackendAccountSubject() !== expectedSubject) return;
      await deleteFromDriveForever([entry.id], { owner: null, epoch: expectedEpoch, subject: expectedSubject });
    },
    [accountEpoch, t, tPlural, trashWritable],
  );

  const handleEmpty = useCallback(async () => {
    if (emptying || !trashWritable || entries.length === 0) return;
    // Capture the exact confirmed entries & authority at click time so receipts created after confirm are never erased.
    const confirmedEntries = entries.slice();
    const confirmedIds = confirmedEntries.map((entry) => entry.id);
    const confirmedFiles = confirmedEntries.reduce((sum, entry) => sum + entry.files, 0);
    const confirmedBytes = confirmedEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
    const expectedEpoch = accountEpoch;
    const expectedSubject = readBackendAccountSubject();
    const picked = await phoneSheet({
      alert: true,
      title: t("mobile.activityHub.files.emptyTrashConfirmTitle"),
      message: t("mobile.activityHub.files.emptyTrashConfirmMessage", {
        count: tPlural("shell.appSource.files", confirmedFiles),
        size: formatTrashSize(confirmedBytes),
      }),
      actions: [{ id: "empty", label: t("mobile.activityHub.files.emptyTrash") }],
      destructive: "empty",
      cancel: t("mobile.common.cancel"),
    });
    if (picked !== "empty") return;
    if (readBackendAccountEpoch() !== expectedEpoch || readBackendAccountSubject() !== expectedSubject) return;
    setEmptying(true);
    try {
      await deleteFromDriveForever(confirmedIds, { owner: null, epoch: expectedEpoch, subject: expectedSubject });
    } finally {
      setEmptying(false);
    }
  }, [accountEpoch, emptying, entries, t, tPlural, trashWritable]);

  if (state.status === "loading" && !listing) {
    return (
      <col id="phone-trash-loading" grow={1} minH={0} center pb={bottom}>
        <icon svg={SPINNER} name="phone/trash-spinner" view={24} size={22} color={c.textMuted} spin={0.8} />
      </col>
    );
  }

  if (state.error && !listing) {
    return (
      <EmptyState
        id="phone-trash-error"
        motif="files"
        message={t("mobile.activityHub.files.trashLoadFailed")}
        bottom={bottom}
        live={active}
      />
    );
  }

  const retentionNote =
    listing && listing.files > 0
      ? t("mobile.activityHub.files.trashRetentionSummary", {
          count: tPlural("shell.appSource.files", listing.files),
          size: formatTrashSize(listing.sizeBytes),
          days: DRIVE_TRASH_RETENTION_DAYS,
        })
      : t("mobile.activityHub.files.trashRetentionEmpty", { days: DRIVE_TRASH_RETENTION_DAYS });

  return (
    <col id="phone-trash" grow={1} minH={0} w="full">
      <col id="phone-trash-scroll" scrollY grow={1} minH={0} px={GUTTER} pb={bottom + 28}>
        <row id="phone-trash-header" shrink={false} align="center" justify="between" gap={12} pt={10} pb={14} border={entries.length > 0 ? c.border : undefined} borderSides={[0, 0, 1, 0]}>
          <text id="phone-trash-retention" grow={1} minW={0} {...META_LOOK} color={c.textMuted}>
            {retentionNote}
          </text>
          {entries.length > 0 ? (
            <Button
              id="phone-trash-empty"
              size="sm"
              label={emptying ? t("mobile.activityHub.files.emptyingTrash") : t("mobile.activityHub.files.emptyTrash")}
              accessibilityLabel={t("mobile.activityHub.files.emptyTrashLabel")}
              disabled={emptying || !trashWritable}
              onPress={() => void handleEmpty()}
            />
          ) : null}
        </row>
        {!trashWritable && listing ? (
          <text id="phone-trash-stale" {...META_LOOK} color={c.textMuted} pt={10} pb={4}>
            {t("mobile.activityHub.files.trashStale")}
          </text>
        ) : null}

        {entries.length === 0 ? (
          <col grow={1} minH={260} center py={36}>
            <EmptyState
              id="phone-trash-empty-state"
              motif="files"
              message={t("mobile.activityHub.files.trashEmpty")}
              bottom={0}
              live={active}
            />
          </col>
        ) : (
          <col id="phone-trash-list" role="list" w="full" shrink={false}>
            {entries.map((entry, index) => (
              <TrashRow
                key={entry.id}
                entry={entry}
                now={now}
                last={index === entries.length - 1}
                disabled={emptying || !trashWritable}
                onRestore={handleRestore}
                onDeleteForever={handleDeleteForever}
              />
            ))}
          </col>
        )}
      </col>
    </col>
  );
}
