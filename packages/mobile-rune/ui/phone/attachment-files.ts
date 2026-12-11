import { provideAttachmentFileSource } from "@/features/cloud/browser-chat-attachments";
import { fileFromPath } from "../../../desktop-rune/ui/chat/attach-paths";

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

/** The pickers stage each item in a folder of its own under one of these (Pickers.swift, Pickers.kt). */
const isStagedPick = (path: string) => /\/(Picked|picked)\/[0-9A-Fa-f-]{36}\/[^/]+$/.test(path);
/**
 * A file shared from another app, staged by its share's take (ios/StellaRune/ShareInbox.swift) as
 * Picked/share-<id>/<n>/<name>. The share itself waits in the App Group until it's acknowledged:
 * this copy is only the draft's.
 */
const isStagedShare = (path: string) => /\/Picked\/share-[^/.][^/]*\/\d+\/[^/]+$/.test(path);

provideAttachmentFileSource({
  open(localPath) {
    const size = __native.fileSize?.(localPath);
    if (size !== undefined && size <= 0) return null;
    return fileFromPath(localPath);
  },
  discard(localPath) {
    if (isStagedPick(localPath)) {
      __native.removeFile(localPath);
      __native.removeFile(parentOf(localPath));
      return;
    }
    if (isStagedShare(localPath)) {
      __native.removeFile(localPath);
      __native.removeFile(parentOf(localPath));
      // The share's folder once its last file has gone.
      const share = parentOf(parentOf(localPath));
      if (__native.listFiles?.(share).length === 0) __native.removeFile(share);
    }
  },
});
