import { memo, useCallback, useState } from "react";
import { useLook } from "../looks/seams";
import { useViewport } from "../kit/viewport";
import { onPhone, usePhoneViewerRowTop } from "../shell/phone";
import { AssistantReplyPeek, type AssistantReplyPeekProps } from "./AssistantReplyPeek";
import { COMPOSER_CAPPED_PAD_X, COMPOSER_MAX_W, COMPOSER_NARROW_W } from "./Composer";

export const ComposerLeadRow = memo(function ComposerLeadRow({
  replyPeek,
  maxW = 800,
  lift = 0,
}: {
  replyPeek?: AssistantReplyPeekProps | null;
  maxW?: number;
  lift?: number;
}) {
  return (
    <col w="full" maxW={maxW}>
      {replyPeek ? (
        <box w="full" h={0}>
          <AssistantReplyPeek {...replyPeek} lift={lift} />
        </box>
      ) : null}
    </col>
  );
});

/** The pill's resting gap over the stack (AssistantReplyPeek), and its gap over the viewer's row. */
const PEEK_REST = 6;
const VIEWER_ROW_GAP = 8;

export const ComposerStackPeek = memo(function ComposerStackPeek({ replyPeek }: { replyPeek: AssistantReplyPeekProps | null }) {
  const narrow = useViewport((w) => w < COMPOSER_NARROW_W);
  const chat = useLook()?.layout?.chat;
  const maxW = chat?.composerMaxW ?? COMPOSER_MAX_W;
  // Over the phone's full-bleed viewer its bottom row (close, title, turn) sits between the
  // composer and where the pill floats: the pill goes above that row, VIEWER_ROW_GAP clear of it,
  // instead of covering its controls.
  const viewerRowTop = usePhoneViewerRowTop();
  const [anchorY, setAnchorY] = useState<number | null>(null);
  const onAnchor = useCallback((r: { y: number }) => setAnchorY((y) => (y !== null && Math.abs(y - r.y) < 0.5 ? y : r.y)), []);
  const lift = onPhone() && viewerRowTop !== null && anchorY !== null ? Math.max(0, anchorY - PEEK_REST - viewerRowTop + VIEWER_ROW_GAP) : 0;
  if (!replyPeek) return null;
  return (
    <row w="full" h={0} px={narrow ? 8 : (chat?.composerPadX ?? COMPOSER_CAPPED_PAD_X)} justify="center" onLayout={onPhone() ? onAnchor : undefined}>
      <ComposerLeadRow replyPeek={replyPeek} maxW={narrow ? undefined : maxW} lift={lift} />
    </row>
  );
});
