import type {
  RuntimeAttachmentRef,
  RuntimeChatPayload,
} from "@stella/contracts/protocol";
import type { PiUserDisplay, PiUserPart } from "@stella/contracts/pi-chat";
import type { PreparedChatInput } from "./chat-input.js";
import { contentTypeFromName } from "@stella/contracts/attachment-content-type";

import { audioFile, audioPart } from "../../kernel/shared/audio.js";

const DATA_URL = /^data:([^;,]+);base64,(.+)$/s;

const imagePart = (url: string): PiUserPart | null => {
  const match = DATA_URL.exec(url.trim());
  return match
    ? { type: "image", mimeType: match[1]!, data: match[2]!, stella: { hidden: true } }
    : null;
};

const originNote = (attachment: RuntimeAttachmentRef): string =>
  attachment.originalPath && attachment.originalPath !== attachment.sourcePath
    ? ` It is a copy Stella took when the user attached it from ${JSON.stringify(attachment.originalPath)}; if they want that file itself changed, moved or renamed, work on the original path.`
    : "";

const attachmentNotice = (
  attachments: readonly RuntimeAttachmentRef[],
): string | undefined => {
  const lines = attachments.flatMap((attachment) => {
    if (!attachment.sourcePath) return [];
    if (attachment.kind === "file") {
      return [
        `The user attached a file: ${JSON.stringify(attachment.name || "attachment")} (${attachment.mimeType || "application/octet-stream"}). The file is available locally at ${JSON.stringify(attachment.sourcePath)}. Use Read or delegate to an agent to inspect it. Pass this absolute path to any agent that needs its contents.${originNote(attachment)}`,
      ];
    }
    if (attachment.kind === "image") {
      return [
        `The user attached an image: ${JSON.stringify(attachment.name || "image")} (${attachment.mimeType || "image/png"}). It is already attached to this message, and the same bytes are saved locally at ${JSON.stringify(attachment.sourcePath)}. Use Read with that path to look at it again, and pass this absolute path to any agent that needs to see it.${originNote(attachment)}`,
      ];
    }
    return [];
  });
  return lines.length > 0 ? lines.join("\n") : undefined;
};

const displayOf = (
  payload: RuntimeChatPayload,
  prepared: PreparedChatInput,
): PiUserDisplay | undefined => {
  const savedFiles = [...prepared.modelFileAttachments];
  const attachments = (payload.attachments ?? []).flatMap(
    (attachment, index): NonNullable<PiUserDisplay["attachments"]> => {
      const typeFromLocation =
        attachment.kind === "file" ? undefined : contentTypeFromName(attachment.path ?? attachment.url);
      const image =
        attachment.kind === "image" ||
        // A picture sent as a file (HEIC, or one without a preview) travels as a file: its bytes aren't in the message.
        (attachment.kind !== "file" &&
          ((attachment.mimeType ?? "").startsWith("image/") ||
            /^data:image\//i.test(attachment.previewUrl ?? attachment.url ?? "") ||
            Boolean(typeFromLocation?.startsWith("image/"))));
      const drivePath = attachment.drivePath?.trim() || undefined;
      const preview = attachment.previewUrl ?? (image && !drivePath ? attachment.url : undefined);
      const savedIndex = image || attachment.path
        ? -1
        : savedFiles.findIndex((saved) => saved.name === attachment.name);
      const saved = savedIndex >= 0 ? savedFiles.splice(savedIndex, 1)[0] : undefined;
      const spilled = image ? prepared.spilledImagePaths.get(index) : undefined;
      const localPath = spilled?.filePath ?? attachment.path ?? saved?.sourcePath;
      const mimeType =
        spilled?.mimeType ||
        attachment.mimeType ||
        (image && typeFromLocation?.startsWith("image/") ? typeFromLocation : undefined);
      return [
        {
          kind: image ? "image" : "file",
          ...(attachment.name ? { name: attachment.name } : {}),
          ...(mimeType ? { mimeType } : {}),
          ...(typeof attachment.size === "number" ? { size: attachment.size } : {}),
          ...(preview ? { url: preview } : {}),
          ...(localPath ? { path: localPath } : {}),
          ...(drivePath ? { drivePath } : {}),
          ...(spilled ? { spilled: true as const } : {}),
        },
      ];
    },
  );
  const context = {
    ...prepared.journalDisplayContext,
    ...(prepared.windowContextLabel ? { windowLabel: prepared.windowContextLabel } : {}),
    ...(prepared.browserUrl ? { browserUrl: prepared.browserUrl } : {}),
  };
  const display: PiUserDisplay = {
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(Object.keys(context).length > 0 ? { context } : {}),
  };
  return Object.keys(display).length > 0 ? display : undefined;
};

export const piUserContent = (
  payload: RuntimeChatPayload,
  prepared: PreparedChatInput,
): PiUserPart[] => {
  const parts: PiUserPart[] = [];
  // A send the UI marks hidden (a note from the chat itself, like a drawn block that failed) reaches Stella but never shows as the user's message.
  const hidden = (payload.messageMetadata as { ui?: { visibility?: unknown } } | undefined)?.ui?.visibility === "hidden";
  if (prepared.visibleUserPrompt.trim()) {
    parts.push({ type: "text", text: prepared.visibleUserPrompt, ...(hidden ? { stella: { hidden: true } } : {}) });
  }
  for (const message of prepared.runPromptMessages) {
    if (message.text.trim()) parts.push({ type: "text", text: message.text, stella: { hidden: true } });
  }
  const notice = attachmentNotice([
    ...prepared.modelImageAttachments,
    ...prepared.modelFileAttachments,
  ]);
  for (const file of prepared.modelFileAttachments) {
    if (file.sourcePath && audioFile(file.sourcePath)) parts.push(audioPart({ type: "audio", path: file.sourcePath }));
  }
  if (notice) parts.push({ type: "text", text: notice, stella: { hidden: true } });
  for (const attachment of prepared.modelImageAttachments) {
    const part = imagePart(attachment.url);
    if (part) parts.push(part);
  }
  if (prepared.modelWindowScreenshotAttachment) {
    const part = imagePart(prepared.modelWindowScreenshotAttachment.url);
    if (part) parts.push(part);
  }
  if (parts.length === 0) parts.push({ type: "text", text: "(empty message)", stella: { hidden: true } });
  const display = displayOf(payload, prepared);
  if (display) {
    const [first] = parts;
    parts[0] = { ...first!, stella: { ...(first as { stella?: object }).stella, display } } as PiUserPart;
  }
  return parts;
};
