import { memo, useContext, useMemo } from "react";
import { InlineView, InlineViewStreaming } from "../views/InlineView";
import { Markdown } from "./Markdown";
import { NextStepButton } from "./NextStepButton";
import { ChatRowLastContext } from "./row-visibility";
import { splitInlineViews } from "./inline-views";

const SEGMENT_GAP = 8;

type ReplyBodyProps = {
  text: string;
  conversationId: string | null;
  messageKey: string;
  cacheKey: string;
  hiddenFilePaths?: readonly string[];
  onContextMenu?: (at: { x: number; y: number }) => void;
  textWidth?: number;
  driveOwner?: string | null;
};

export const ReplyBody = memo(function ReplyBody({ text, conversationId, messageKey, cacheKey, hiddenFilePaths, onContextMenu, textWidth, driveOwner }: ReplyBodyProps) {
  const segments = useMemo(() => splitInlineViews(text), [text]);
  const last = useContext(ChatRowLastContext);
  if (segments.length === 1 && segments[0]!.kind === "markdown") {
    return <Markdown text={text} cacheKey={cacheKey} hideHorizontalRules hiddenFilePaths={hiddenFilePaths} onContextMenu={onContextMenu} joinSelection textWidth={textWidth} driveOwner={driveOwner} />;
  }
  let prose = 0;
  return (
    <col w="full" gap={SEGMENT_GAP}>
      {segments.map((segment, index) => {
        if (segment.kind === "markdown") {
          const part = prose++;
          return <Markdown key={`md:${part}`} text={segment.text} cacheKey={`${cacheKey}:part${part}`} hideHorizontalRules hiddenFilePaths={hiddenFilePaths} onContextMenu={onContextMenu} joinSelection textWidth={textWidth} driveOwner={driveOwner} />;
        }
        if (segment.kind === "next") {
          return segment.closed && last ? <NextStepButton key={`next:${index}`} text={segment.text} /> : null;
        }
        return segment.closed ? (
          <InlineView key={`view:${segment.index}`} conversationId={conversationId} messageKey={messageKey} index={segment.index} title={segment.title} source={segment.source} />
        ) : (
          <InlineViewStreaming key={`view:${segment.index}`} source={segment.source} />
        );
      })}
    </col>
  );
});
