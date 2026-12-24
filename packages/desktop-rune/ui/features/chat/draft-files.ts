import { useEffect, useMemo, useState } from "react";
import { isUnsavedAttachmentPath } from "@stella/contracts/chat-attachments";
import { TURN_ATTACHMENTS_MAX } from "@stella/contracts/turn-plane/turn-start";
import { buildAllLocalAttachments } from "@/features/chat/streaming/message-context";
import { useBrowserAttachmentUploads } from "@/features/cloud/browser-chat-attachments";
import { conversationBrainAvailable, useConversationBrain } from "@/features/execution-placement/conversation-brain";
import { useExecutionTarget } from "@/features/execution-placement/execution-target-store";
import { expandShowCaptures } from "@/features/show-stella/use-show-stella";
import { backendClient } from "@/platform/backend/backend-client";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import type { ChatContext } from "@/shared/types/desktop";

/** Pictures the model sees at once in a cloud chat (its image budget); it opens the others from the Drive. */
const PICTURES_SEEN_AT_ONCE = 10;
const FULL_DRIVE_RECHECK_MS = 5_000;

type DraftFiles = { count: number; pictures: number; unsaved: boolean; bytesToSave: number };

const isPicture = (type: string | undefined): boolean => Boolean(type?.toLowerCase().startsWith("image/"));

/** Every file the message being written would take along. */
export const useDraftFiles = (chatContext: ChatContext | null | undefined): DraftFiles => {
  const uploads = useBrowserAttachmentUploads();
  return useMemo(() => {
    const context = expandShowCaptures(chatContext);
    const local = buildAllLocalAttachments(context);
    const draft = uploads.filter((upload) => upload.sentWith === null);
    return {
      count: local.length + draft.length,
      pictures: local.filter((file) => isPicture(file.mimeType)).length + draft.filter((upload) => isPicture(upload.file.type)).length,
      unsaved: draft.some((upload) => upload.path !== null && isUnsavedAttachmentPath(upload.path)),
      bytesToSave:
        local.reduce((sum, file) => sum + (file.size ?? 0), 0) +
        (context?.regionScreenshots ?? []).reduce((sum, picture) => sum + (picture.size ?? 0), 0) +
        draft.reduce((sum, upload) => sum + (upload.status === "ready" ? 0 : upload.sizeBytes), 0),
    };
  }, [chatContext, uploads]);
};

export const tooManyFiles = (files: Pick<DraftFiles, "count">): boolean => files.count > TURN_ATTACHMENTS_MAX;

/**
 * Whether a cloud chat's Stella may miss pictures of this message: past the ones it sees at once it opens them from the
 * Drive, and a full Drive keeps none of them.
 */
export const useMayMissPictures = (files: DraftFiles, conversationId: string | null | undefined): boolean => {
  const { hasConnectedAccount } = useAuthSessionState();
  const many = hasConnectedAccount && files.pictures > PICTURES_SEEN_AT_ONCE;
  const hasBrain = conversationBrainAvailable();
  const { brain } = useConversationBrain(many && hasBrain ? (conversationId ?? null) : null);
  const target = useExecutionTarget();
  const inCloud = many && (hasBrain ? brain?.here === false && brain.target.mode === "cloud" : target.mode !== "device");
  const [room, setRoom] = useState<number | null>(null);
  const full = inCloud && room !== null && files.bytesToSave > room;
  useEffect(() => {
    if (!inCloud) return;
    let live = true;
    const read = () => {
      // An older server doesn't answer this; then there is nothing to warn about.
      backendClient.call("drive.usage", {}).then(
        (usage) => live && setRoom(usage.quota.totalBytes - usage.totalBytes),
        () => live && setRoom(null),
      );
    };
    read();
    // Room made in the Drive meanwhile takes the line away.
    const again = full ? setInterval(read, FULL_DRIVE_RECHECK_MS) : undefined;
    return () => {
      live = false;
      clearInterval(again);
    };
  }, [inCloud, files.count, full]);
  return inCloud && (files.unsaved || full);
};
