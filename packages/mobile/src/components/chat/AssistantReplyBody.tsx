// A reply's text in its bubble: Markdown, with any inline ```view blocks
// (@stella/contracts/inline-views) drawn live between its paragraphs (views/ViewSurface
// InlineViewBody), or named in a pill where they can't be drawn. Never their source.
import { memo, useMemo } from "react";
import { View } from "react-native";
import { inlineViewPath, splitInlineViews } from "@stella/contracts/inline-views";
import type { Colors } from "../../theme/colors";
import { InlineViewBody, InlineViewHold } from "../../views/ViewSurface";
import { AssistantMarkdown } from "../AssistantMarkdown";
import { NextStepButton } from "./NextStepButton";

export const AssistantReplyBody = memo(function AssistantReplyBody({
  text,
  messageKey,
  colors,
  fill,
  live = true,
  onStellaFileLink,
}: {
  text: string;
  /** Names the reply's inline views' runs: the same reply keeps the same runs while it streams and after. */
  messageKey: string;
  colors: Colors;
  fill: boolean;
  /** False for a copy of the bubble (the long-press menu's): its views show as their names. */
  live?: boolean;
  onStellaFileLink?: (path: string) => void;
}) {
  const segments = useMemo(() => splitInlineViews(text), [text]);
  if (segments.length === 1 && segments[0]!.kind === "markdown") {
    return <AssistantMarkdown text={text} colors={colors} fill={fill} onStellaFileLink={onStellaFileLink} />;
  }
  let prose = 0;
  return (
    <View style={{ alignSelf: "stretch", gap: 8 }}>
      {segments.map((segment) => {
        if (segment.kind === "markdown") {
          const part = prose++;
          return <AssistantMarkdown key={`md:${part}`} text={segment.text} colors={colors} fill onStellaFileLink={onStellaFileLink} />;
        }
        if (segment.kind === "next") return segment.closed && live ? <NextStepButton key={`next:${segment.text}`} text={segment.text} colors={colors} messageKey={messageKey} /> : null;
        if (!segment.closed) return live ? <InlineViewHold key={`view:${segment.index}`} /> : null;
        return <InlineViewBody key={`view:${segment.index}`} filePath={inlineViewPath(null, messageKey, segment.index, segment.title)} title={segment.title} source={segment.source} live={live} />;
      })}
    </View>
  );
});
