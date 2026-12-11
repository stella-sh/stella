import { memo } from "react";
import { useT } from "@/shared/i18n";
import { browserAttachmentUploads, useBrowserAttachmentUploads, type BrowserAttachmentUpload } from "@/features/cloud/browser-chat-attachments";
import { platformCapabilities } from "@/platform/capabilities";
import { Icon, Icons } from "../kit";
import { AttachmentTileRow, type AttachmentTileItem } from "./AttachmentTiles";
import { FileAttachmentChip, ImageAttachmentChip } from "./ComposerContextChips";
import { UploadFailedMark } from "./SendFailureMarks";
import { radius, fixed } from "@/theme";

const PLAY_FILL = fixed.shade(0.45);

/** Round play mark over a video's poster frame. */
function PlayBadge() {
  return (
    <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} center inert>
      <box w={22} h={22} radius={radius.full} fill={PLAY_FILL} center>
        <Icon icon={Icons.stella.Play} size={11} color={fixed.white} />
      </box>
    </box>
  );
}

function UploadTile({ upload }: { upload: BrowserAttachmentUpload }) {
  const t = useT();
  const removeLabel = t("app.chat.contextChips.removeFile", { name: upload.name });
  const remove = () => browserAttachmentUploads.remove(upload.id);
  if (upload.previewUrl) {
    return (
      <ImageAttachmentChip thumbnailUrl={upload.previewUrl} fullImageUrl={upload.previewUrl} alt={upload.name} removeLabel={removeLabel} onRemove={remove}>
        {upload.poster ? <PlayBadge /> : null}
        <UploadFailedMark uploadId={upload.id} />
      </ImageAttachmentChip>
    );
  }
  return (
    <box>
      <FileAttachmentChip name={upload.name} mimeType={upload.file.type} removeLabel={removeLabel} onRemove={remove} />
      <UploadFailedMark uploadId={upload.id} />
    </box>
  );
}

/**
 * Files picked on the web and phone builds, uploading to the Drive before the message is sent: the
 * same tiles as the desktop composer's attachments, so a photo is just its rounded thumbnail with
 * the × in its corner (no name, no size) and any other file a tile with its icon and name.
 */
export const BrowserAttachmentTray = memo(function BrowserAttachmentTray() {
  const uploads = useBrowserAttachmentUploads().filter((upload) => upload.sentWith === null);
  if (!platformCapabilities.browserUploads || uploads.length === 0) return null;
  const items: AttachmentTileItem[] = uploads.map((upload) => ({ key: upload.id, node: <UploadTile upload={upload} /> }));
  return (
    <row w="full" pt={8} px={14} label="Attachments">
      <AttachmentTileRow items={items} align="start" />
    </row>
  );
});
