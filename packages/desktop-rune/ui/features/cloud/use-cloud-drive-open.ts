import { isLinkedFilePath } from "@stella/contracts/device-files";
import { openReplyFile } from "@/features/chat/lib/open-reply-file";
import { useCallback } from "react";
import { confirmedDriveEntry, type ConversationFileEntry } from "@/features/workspace-display/derive-conversation-files";
import { resolveDrivePathKind } from "./drive-folder";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { showToast } from "@/kit";
import { deviceFilesCurrent, deviceFilesGeneration } from "@/features/workspace-display/device-files-generation";
import { translateNow } from "@/shared/i18n";

export type ConversationFileOpenKind =
  | "local"
  | "cloud-signed-url"
  | "cloud-not-stored";

export const conversationFileOpenKind = (
  entry: ConversationFileEntry,
): ConversationFileOpenKind => {
  if (!entry.cloudDriveFile) return "local";
  return entry.cloudDriveFile.stored === false
    ? "cloud-not-stored"
    : "cloud-signed-url";
};

export const openConversationFile = async (
  entry: ConversationFileEntry,
  onOpened?: () => void,
): Promise<boolean> => {
  const kind = conversationFileOpenKind(entry);
  if (kind === "local") {
    openDisplayPayloadTab(entry.payload);
    onOpened?.();
    return true;
  }
  if (kind === "cloud-not-stored") {
    showToast({
      title: translateNow("cloudDrive.open.notStored"),
      description: translateNow("cloudDrive.open.notStoredBody"),
      variant: "error",
    });
    return false;
  }
  // Taken before the lookup: a link of an account that has left this device while it was looked up
  // (a phone's sign-out or account switch) opens nothing and goes into no one's Files.
  const generation = deviceFilesGeneration();
  try {
    const file = entry.cloudDriveFile!;
    if (!entry.payload.cloudDriveOwner && isLinkedFilePath(file.path)) {
      await openReplyFile(file.path);
      onOpened?.();
      return true;
    }
    const opened = file.kind === "link"
      ? confirmedDriveEntry(entry, await resolveDrivePathKind(file.path, entry.payload.cloudDriveOwner).catch(() => "missing" as const))
      : entry;
    if (!deviceFilesCurrent(generation)) return false;
    openDisplayPayloadTab({ ...opened.payload, cloudDrivePath: file.path });
    onOpened?.();
    return true;
  } catch (error) {
    showToast({
      title: translateNow("cloudDrive.open.failed"),
      description:
        error instanceof Error && error.message.trim()
          ? error.message
          : translateNow("cloudDrive.tryAgainSoon"),
      variant: "error",
    });
    return false;
  }
};

export const useOpenConversationFile = (
  onOpened?: () => void,
): ((entry: ConversationFileEntry) => Promise<boolean>) =>
  useCallback(
    (entry: ConversationFileEntry) => openConversationFile(entry, onOpened),
    [onOpened],
  );
