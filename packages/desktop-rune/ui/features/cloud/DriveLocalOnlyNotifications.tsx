import { useMemo } from "react";
import { formatDriveFileLimit } from "@stella/contracts/drive-local-only";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { useLocalOwnerMode } from "@/platform/backend/use-backend-view";
import {
  useNotificationSource,
  type NotificationInput,
} from "@/features/notifications/notification-store";
import { useT } from "@/shared/i18n";
import { useDriveLocalOnlyFiles } from "./drive-local-only";

/** Tells once, on the computer holding it, that a Drive file is too large for the plan and stays there. */
export function DriveLocalOnlyNotifications() {
  const t = useT();
  const { isCloudConversationReady } = useCloudConversationSession();
  const localOwner = useLocalOwnerMode();
  const held = useDriveLocalOnlyFiles(isCloudConversationReady && !localOwner);
  const items = useMemo((): NotificationInput[] =>
    held
      .filter((file) => file.here)
      .map((file) => ({
        id: `drive-local-only:${file.path}:${file.sizeBytes}:${file.modifiedAt}`,
        kind: "problem" as const,
        title: t("cloudDrive.localOnly.noticeTitle"),
        detail: file.limitBytes
          ? t("cloudDrive.localOnly.notice", { name: file.name, limit: formatDriveFileLimit(file.limitBytes) })
          : t("cloudDrive.localOnly.noticeNoLimit", { name: file.name }),
        createdAt: file.modifiedAt,
        toast: true,
      })),
  [held, t]);
  useNotificationSource("drive-local-only", items);
  return null;
}