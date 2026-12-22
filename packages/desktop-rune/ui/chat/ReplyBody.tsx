import { memo, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { splitMarkdownDocument, type MarkdownBlockKind } from "@/shell/display/markdown-document";
import { useTokens } from "../theme";
import { DrawnPart, DrawnReply } from "../views/DrawnReply";
import { InlineView, InlineViewStreaming } from "../views/InlineView";
import { ResultCards } from "./cards/ResultCards";
import { useChatSurfaceLook } from "./chat-text";
import { Markdown, markdownBlockGap } from "./Markdown";
import { NextStepButton } from "./NextStepButton";
import { ChatRowLastContext } from "./row-visibility";
import { splitReply, type ReplySegment } from "./inline-views";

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
  /** A closed block that never drew, with what went wrong. `jsx` when it was drawn straight in the prose. */
  onBlockFailed?: (block: { index: number; title: string; source: string; jsx?: string; problem: { phase: string; message: string } }) => void;
  /** Whether every block drew as something small (a couple of buttons, one figure). */
  onSmallOnly?: (small: boolean) => void;
};

export const ReplyBody = memo(function ReplyBody({ text, conversationId, messageKey, cacheKey, hiddenFilePaths, onContextMenu, textWidth, driveOwner, onBlank, onBlockFailed, onSmallOnly }: ReplyBodyProps) {
  const segments = useMemo(() => splitReply(text), [text]);
  const last = useContext(ChatRowLastContext);
  const [dropped, setDropped] = useState<{ text: string; views: ReadonlySet<number> }>({ text, views: new Set() });
  const drop = useCallback(
    (index: number, problem: { phase: string; message: string }) => {
      const segment = segments.find((s) => (s.kind === "view" || s.kind === "part") && s.index === index);
      if (segment?.kind === "view") onBlockFailed?.({ index, title: segment.title, source: segment.source, problem });
      if (segment?.kind === "part") onBlockFailed?.({ index, title: "", source: segment.jsx, jsx: segment.jsx, problem });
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
  const parts = useMemo(() => segments.flatMap((segment) => (segment.kind === "part" ? [segment] : [])), [segments]);
  const views = segments.filter((segment) => segment.kind === "view" || segment.kind === "part");
  const smallOnly = compact.text === text && views.length > 0 && views.every((segment) => (segment.kind === "part" || (segment.kind === "view" && segment.closed)) && compact.views.get(segment.index) === true);
  useEffect(() => {
    onSmallOnly?.(smallOnly);
  }, [smallOnly, onSmallOnly]);
  const unreadable = (segment: (typeof segments)[number]) => segment.kind === "results" && segment.closed && !segment.card;
  const isDropped = (segment: (typeof segments)[number]) => ((segment.kind === "view" && segment.closed) || segment.kind === "part") && dropped.text === text && dropped.views.has(segment.index);
  const blank =
    segments.every((segment) => isDropped(segment) || unreadable(segment)) &&
    segments.some((segment) => segment.kind === "view" || segment.kind === "part" || unreadable(segment));
  useEffect(() => {
    if (blank) onBlank?.(text);
  }, [blank, onBlank, text]);
  if (segments.length === 1 && segments[0]!.kind === "markdown") {
    return <Markdown text={text} cacheKey={cacheKey} hideHorizontalRules hiddenFilePaths={hiddenFilePaths} onContextMenu={onContextMenu} joinSelection textWidth={textWidth} driveOwner={driveOwner} />;
  }
  let prose = 0;
  const drawSegment = (segment: (typeof segments)[number], index: number) => {
    if (segment.kind === "markdown") {
      const part = prose++;
      return <Markdown key={`md:${part}`} text={segment.text} cacheKey={`${cacheKey}:part${part}`} hideHorizontalRules hiddenFilePaths={hiddenFilePaths} onContextMenu={onContextMenu} joinSelection textWidth={textWidth} driveOwner={driveOwner} />;
    }
    if (segment.kind === "part") return <DrawnPart key={`part:${segment.index}`} at={parts.indexOf(segment)} index={segment.index} end={index === segments.length - 1} />;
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
  };
  const drawn = segments.map(drawSegment);
  if (parts.length === 0) return <col w="full" gap={SEGMENT_GAP}>{drawn}</col>;
  return (
    <DrawnReply conversationId={conversationId} messageKey={messageKey} parts={parts} onDropped={drop} onCompact={noteCompact}>
      <FlowingSegments segments={segments} drawn={drawn} shown={(i) => drawn[i] !== null && !isDropped(segments[i]!)} />
    </DrawnReply>
  );
});

/** The blocks a segment starts and ends with, for the space around it; a drawn part stands as a paragraph. */
const edgesOf = (segment: ReplySegment): [MarkdownBlockKind, MarkdownBlockKind] => {
  if (segment.kind !== "markdown") return ["para", "para"];
  const { chunks } = splitMarkdownDocument(segment.text);
  return [chunks[0]?.first ?? "para", chunks.at(-1)?.last ?? "para"];
};

/** A reply with parts drawn in its prose, spaced as one text: between any two of its pieces, what Markdown puts between such blocks. */
function FlowingSegments({ segments, drawn, shown }: { segments: readonly ReplySegment[]; drawn: readonly ReactNode[]; shown: (index: number) => boolean }) {
  const tk = useTokens();
  const { markdown } = useChatSurfaceLook();
  const edges = useMemo(() => segments.map(edgesOf), [segments]);
  let above: MarkdownBlockKind | null = null;
  return drawn.map((node, i) => {
    if (!shown(i)) return null;
    const pt = above ? markdownBlockGap(tk, markdown, above, edges[i]![0]) : 0;
    above = edges[i]![1];
    return (
      <col key={i} w="full" pt={pt}>
        {node}
      </col>
    );
  });
}
