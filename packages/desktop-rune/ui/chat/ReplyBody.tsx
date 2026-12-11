// A reply's text in its bubble: Markdown, with any inline ```view blocks (inline-views.ts) drawn
// live between its paragraphs.
import { memo, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { InlineView, InlineViewStreaming } from "../views/InlineView";
import { Markdown } from "./Markdown";
import { NextStepButton } from "./NextStepButton";
import { ChatRowLastContext } from "./row-visibility";
import { splitInlineViews } from "./inline-views";

/** Space between a reply's prose and the widgets inside it. */
const SEGMENT_GAP = 8;

type ReplyBodyProps = {
  text: string;
  conversationId: string | null;
  /** Names the reply's inline views' runs: the same reply keeps the same runs while it streams and after. */
  messageKey: string;
  cacheKey: string;
  hiddenFilePaths?: readonly string[];
  onContextMenu?: (at: { x: number; y: number }) => void;
  /** The most the bubble's text may take (a reply with a table): see Markdown. */
  textWidth?: number;
  driveOwner?: string | null;
  /** Called with the text when every part of it is a block that couldn't draw, so the bubble has nothing to show. */
  onBlank?: (text: string) => void;
  /** Whether every block drew as something small (a couple of buttons, one figure). */
  onSmallOnly?: (small: boolean) => void;
};

export const ReplyBody = memo(function ReplyBody({ text, conversationId, messageKey, cacheKey, hiddenFilePaths, onContextMenu, textWidth, driveOwner, onBlank, onSmallOnly }: ReplyBodyProps) {
  const segments = useMemo(() => splitInlineViews(text), [text]);
  const last = useContext(ChatRowLastContext);
  // Blocks that never drew are left out; a reply that is only such blocks has nothing to show.
  const [dropped, setDropped] = useState<{ text: string; views: ReadonlySet<number> }>({ text, views: new Set() });
  const drop = useCallback(
    (index: number) => setDropped((prev) => (prev.text === text ? (prev.views.has(index) ? prev : { text, views: new Set(prev.views).add(index) }) : { text, views: new Set([index]) })),
    [text],
  );
  const blank = dropped.text === text && dropped.views.size > 0 && segments.every((segment) => segment.kind === "view" && segment.closed && dropped.views.has(segment.index));
  useEffect(() => {
    if (blank) onBlank?.(text);
  }, [blank, onBlank, text]);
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
          // A ```next block (the first answers of a welcome chat): a button on the latest reply that sends it.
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
