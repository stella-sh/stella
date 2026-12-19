import { memo } from "react";
import { Icon, Icons } from "@/kit";
import { useTokens } from "@/theme";
import type { DriveKeepState } from "@stella/contracts/drive-keep";
import { useT } from "@/shared/i18n";
import { formatDriveFileLimit } from "@stella/contracts/drive-local-only";
import type { DriveLocalOnlyEntry } from "./drive-local-only";

/** Beside a Drive file or folder kept on this computer (fainter while it is still coming down). */
export const KeptMark = memo(function KeptMark({ size = 13, pending = false }: { size?: number; pending?: boolean }) {
  const tk = useTokens();
  const t = useT();
  const label = pending ? t("cloudDrive.keep.downloading") : t("cloudDrive.keep.kept");
  return (
    <box shrink={false} title={label} label={label} opacity={pending ? 0.45 : 1}>
      <Icon icon={Icons.stella.CheckCircle2} size={size} strokeWidth={2} color={tk.c.textWeak} />
    </box>
  );
});

/** Beside a Drive file that is only in the cloud here: it downloads when opened. */
export const OnlineMark = memo(function OnlineMark({ size = 13 }: { size?: number }) {
  const tk = useTokens();
  const t = useT();
  return (
    <box shrink={false} title={t("cloudDrive.keep.onlineHint")} label={t("cloudDrive.keep.online")}>
      <Icon icon={Icons.stella.CloudIcon} size={size} strokeWidth={2} color={tk.c.textWeak} />
    </box>
  );
});

/** Beside a Drive file too large for the plan: it is only on one computer (label says which and why). */
export const LocalOnlyMark = memo(function LocalOnlyMark({ label, size = 13 }: { label: string; size?: number }) {
  const tk = useTokens();
  return (
    <box shrink={false} title={label} label={label}>
      <Icon icon={Icons.stella.Monitor} size={size} strokeWidth={2} color={tk.c.textWeak} />
    </box>
  );
});

/** The mark a Drive file or folder gets from its keep state: kept, only in the cloud (files), or none. */
export const KeepStateMark = memo(function KeepStateMark({ state, folder = false, size }: { state: DriveKeepState | undefined; folder?: boolean; size?: number }) {
  if (state?.kept) return <KeptMark size={size} pending={state.local === false} />;
  if (!folder && state?.local === false) return <OnlineMark size={size} />;
  return null;
});
/** Why a Drive file too large for the plan is only on one computer (hover text). */
export const localOnlyTitle = (t: ReturnType<typeof useT>, held: DriveLocalOnlyEntry): string => {
  const device = held.deviceName || t("shell.files.localOnlyDevice");
  const limit = held.limitBytes ? formatDriveFileLimit(held.limitBytes) : null;
  if (held.here) return limit ? t("shell.files.localOnlyHereTitle", { limit }) : t("shell.files.localOnlyHereTitleNoLimit");
  return limit ? t("shell.files.localOnlyTitle", { limit, device }) : t("shell.files.localOnlyTitleNoLimit", { device });
};
