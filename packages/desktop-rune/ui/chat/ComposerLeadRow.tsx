import { useLook } from "../looks/seams";
import { memo, useState } from "react";
import { AssistantReplyPeek, type AssistantReplyPeekProps } from "./AssistantReplyPeek";
import { COMPOSER_MAX_W, composerPadX } from "./Composer";

export const ComposerLeadRow = memo(function ComposerLeadRow({
  replyPeek,
  maxW = 800,
}: {
  replyPeek?: AssistantReplyPeekProps | null;
  maxW?: number;
}) {
  return (
    <col w="full" maxW={maxW}>
      {replyPeek ? (
        <box w="full" h={0}>
          <AssistantReplyPeek {...replyPeek} />
        </box>
      ) : null}
    </col>
  );
});

export const ComposerStackPeek = memo(function ComposerStackPeek({ replyPeek }: { replyPeek: AssistantReplyPeekProps | null }) {
  const [chatW, setChatW] = useState(0);
  const chat = useLook()?.layout?.chat;
  const maxW = chat?.composerMaxW ?? COMPOSER_MAX_W;
  if (!replyPeek) return null;
  return (
    <row w="full" h={0} px={composerPadX(chatW, chat?.composerPadX)} justify="center" onSize={(r) => setChatW(r.w)}>
      <ComposerLeadRow replyPeek={replyPeek} maxW={maxW} />
    </row>
  );
});
