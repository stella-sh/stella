import { useLook } from "../looks/seams";
import { memo } from "react";
import { useViewport } from "../kit/viewport";
import { AssistantReplyPeek, type AssistantReplyPeekProps } from "./AssistantReplyPeek";
import { COMPOSER_CAPPED_PAD_X, COMPOSER_MAX_W, COMPOSER_NARROW_W } from "./Composer";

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

/**
 * The reply peek for the main chat, floating above everything stacked on the composer (notices and
 * the activity/places pill row), as wide as the composer. Takes no height: put it first in the stack.
 */
export const ComposerStackPeek = memo(function ComposerStackPeek({ replyPeek }: { replyPeek: AssistantReplyPeekProps | null }) {
  const narrow = useViewport((w) => w < COMPOSER_NARROW_W);
  const chat = useLook()?.layout?.chat;
  const maxW = chat?.composerMaxW ?? COMPOSER_MAX_W;
  if (!replyPeek) return null;
  return (
    <row w="full" h={0} px={narrow ? 8 : (chat?.composerPadX ?? COMPOSER_CAPPED_PAD_X)} justify="center">
      <ComposerLeadRow replyPeek={replyPeek} maxW={narrow ? undefined : maxW} />
    </row>
  );
});
