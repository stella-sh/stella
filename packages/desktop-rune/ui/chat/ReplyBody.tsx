import { memo, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { InlineView, InlineViewStreaming } from "../views/InlineView";
import { ResultCards } from "./cards/ResultCards";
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
  /** Whether every block drew as something small (a couple of buttons, one figure). */
  onSmallOnly?: (small: boolean) => void;
};

export const ReplyBody = memo(function ReplyBody({ text, conversationId, messageKey, cacheKey, hiddenFilePaths, onContextMenu, textWidth, driveOwner, onBlank, onBlockFailed, onSmallOnly }: ReplyBodyProps) {
  const segments = useMemo(() => splitInlineViews(text), [text]);
  const last = useContext(ChatRowLastContext);
  const [dropped, setDropped] = useState<{ text: string; views: ReadonlySet<number> }>({ text, views: new Set() });
  const drop = useCallback(
    (index: number, problem: { phase: string; message: string }) => {
      const segment = segments.find((s) => s.kind === "view" && s.index === index);
      if (segment?.kind === "view") onBlockFailed?.({ index, title: segment.title, source: segment.source, problem });
      setDropped((prev) => (prev.text === text ? (prev.views.has(index) ? prev : { text, views: new Set(prev.views).add(index) }) : { text, views: new Set([index]) }));
    },
    [text, segments, onBlockFailed],
  );
  const [compact, setCompact] = useState<{ text: string; views: ReadonlyMap<number, boolean> }>({ text, views: new Map() });
  const noteCompact = useCallback(
    (index: number, small: boolean) =>
      setCompact((prev) => (prev.text === text ? (prev.views.get(index) === small ? prev : { text, views: new Map(prev.views).set(index, small) }) : { text, views: new Map([[index, small]]) })),
    [text],
  );
  const views = segments.filter((segment) => segment.kind === "view");
  const smallOnly = compact.text === text && views.length > 0 && views.every((segment) => segment.kind === "view" && segment.closed && compact.views.get(segment.index) === true);
  useEffect(() => {
    onSmallOnly?.(smallOnly);
  }, [smallOnly, onSmallOnly]);
  const unreadable = (segment: (typeof segments)[number]) => segment.kind === "results" && segment.closed && !segment.card;
  const blank =
    segments.every((segment) => (segment.kind === "view" && segment.closed && dropped.text === text && dropped.views.has(segment.index)) || unreadable(segment)) &&
    segments.some((segment) => segment.kind === "view" || unreadable(segment));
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
        if (segment.kind === "results") {
          return segment.card ? <ResultCards key={`results:${segment.index}`} card={segment.card} /> : null;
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
