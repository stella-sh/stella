import { memo } from "react";
import { TURN_ATTACHMENTS_MAX } from "@stella/contracts/turn-plane/turn-start";
import { tooManyFiles, useDraftFiles, useMayMissPictures } from "@/features/chat/draft-files";
import { useT } from "@/shared/i18n";
import type { ChatContext } from "@/shared/types/desktop";
import { APP_TRACKING, fontSize, look, useTokens } from "../theme";
import { NOTICE_RADIUS, noticeSurface } from "./composer-notice-frame";

const LINE = look(fontSize.sm, 400, { lh: 1.4 });

function FilesText({ text }: { text: string }) {
  return (
    <text id="composer-files-line" role="status" {...LINE} tracking={APP_TRACKING} color={useTokens().c.textBase} align="center" shrink minW={0}>
      {text}
    </text>
  );
}

const useTooManyFilesText = () => useT()("app.chat.composer.tooManyFiles", { count: TURN_ATTACHMENTS_MAX });

export const TooManyFilesText = () => <FilesText text={useTooManyFilesText()} />;

/** One line above the composer about the files picked for the message: too many to send, or pictures the cloud may miss. */
export const ComposerFilesLine = memo(function ComposerFilesLine({ chatContext, conversationId }: { chatContext: ChatContext | null; conversationId?: string | null }) {
  const t = useT();
  const tokens = useTokens();
  const files = useDraftFiles(chatContext);
  const tooManyText = useTooManyFilesText();
  const mayMiss = useMayMissPictures(files, conversationId);
  const text = tooManyFiles(files) ? tooManyText : mayMiss ? t("app.chat.composer.driveFullPictures") : null;
  if (!text) return null;
  const surface = noticeSurface(tokens);
  return (
    <row w="full" justify="center" minW={0}>
      <row w="fit" minW={0} minH={32} align="center" py={6} px={12} radius={NOTICE_RADIUS} fill={surface.fill} border={surface.border} shadows={surface.shadows}>
        <FilesText text={text} />
      </row>
    </row>
  );
});
