
import { memo, useCallback, useEffect, useContext, useMemo, useState } from "react";
import { drewSmall, type ReplyAhead } from "../views/drawn-ahead";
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
  /** Called with the text when every part of it is a block that couldn't draw, so the bubble has nothing to show. */
  onBlank?: (text: string) => void;
  /** A closed block that never drew, with what went wrong. */
  onBlockFailed?: (block: { index: number; title: string; source: string; problem: { phase: string; message: string } }) => void;
  /** What is already known of its drawings as it mounts (drawn-ahead.ts). */
  ahead?: ReplyAhead;
  /** Whether every block drew as something small (a couple of buttons, one figure). */
  onSmallOnly?: (small: boolean) => void;
};

export const ReplyBody = memo(function ReplyBody({ text, conversationId, messageKey, cacheKey, hiddenFilePaths, onContextMenu, textWidth, driveOwner, onBlank, onBlockFailed, ahead, onSmallOnly }: ReplyBodyProps) {
  const segments = useMemo(() => splitInlineViews(text), [text]);
  const last = useContext(ChatRowLastContext);
  const [dropped, setDropped] = useState<{ text: string; views: ReadonlySet<number> }>(() => ({ text, views: ahead?.dropped ?? new Set() }));
  const drop = useCallback(
    (index: number, problem: { phase: string; message: string }) => {
      const segment = segments.find((s) => s.kind === "view" && s.index === index);
      if (segment?.kind === "view") onBlockFailed?.({ index, title: segment.title, source: segment.source, problem });
      setDropped((prev) => (prev.text === text ? (prev.views.has(index) ? prev : { text, views: new Set(prev.views).add(index) }) : { text, views: new Set([index]) }));
    },
    [text, segments, onBlockFailed],
  );
  const [compact, setCompact] = useState<{ text: string; views: ReadonlyMap<number, boolean> }>(() => ({ text, views: ahead?.compact ?? new Map() }));
  const noteCompact = useCallback(
    (index: number, small: boolean) =>
      setCompact((prev) => (prev.text === text ? (prev.views.get(index) === small ? prev : { text, views: new Map(prev.views).set(index, small) }) : { text, views: new Map([[index, small]]) })),
    [text],
  );
  const smallOnly = compact.text === text && drewSmall(segments, compact.views);
  useEffect(() => {
    onSmallOnly?.(smallOnly);
  }, [smallOnly, onSmallOnly]);
  const blank = dropped.text === text && dropped.views.size > 0 && segments.every((segment) => segment.kind === "view" && segment.closed && dropped.views.has(segment.index));
  useEffect(() => {
    if (blank) onBlank?.(text);
  }, [blank, onBlank, text]);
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
          <InlineView key={`view:${segment.index}`} conversationId={conversationId} messageKey={messageKey} index={segment.index} title={segment.title} source={segment.source} onDropped={drop} onCompact={noteCompact} />
        ) : (
          <InlineViewStreaming key={`view:${segment.index}`} source={segment.source} />
        );
      })}
    </col>
  );
});
