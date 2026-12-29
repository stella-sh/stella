import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ViewAction } from "@stella/contracts/backend/views";
import { Icon, Icons } from "../kit";
import { useT } from "@/shared/i18n";
import { isUserMessageOverflowing, shouldShowUserMessageToggle } from "@/app/chat/user-message-clamp";
import { derive, fontSize, mix, radius, useTokens } from "../theme";
import { modelMentionRuns, USER_MENTION_BOX } from "./ModelMentionText";
import { normalizedHttpUrl } from "@/features/chat/lib/stella-web-links";
import { openChatWebLink } from "./Markdown";
import { bubbleLinkLook, linkHref, withLinkRuns } from "./text-links";
import { addContextMenu } from "./context-menu";
import { linkMenu } from "@/platform/context-menu";
import { BUBBLE_FEATURES, useChatSurfaceLook } from "./chat-text";
import { ChatColumnWidthContext } from "./row-visibility";
import { onPhone } from "../shell/phone";

export const CLAMP_LINES = 4;
const SHADOW_ABSOLUTE = { left: 0, top: 0, right: -1 } as const;
const NOOP_SUBSCRIBE = () => () => {};

export const classifyClampLines = (
  rawText: string,
  columnW: number,
  fontSizePx: number,
  maxFraction: number,
  padX: number,
): "never" | "always" | "maybe" => {
  const text = rawText.trimEnd();
  if (text.length === 0) return "never";
  let newlines = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      newlines += 1;
      if (newlines >= CLAMP_LINES) return "always";
    }
  }
  if (columnW <= 0 || text.includes("@")) return "maybe";
  const bubbleTextW = Math.min(columnW * maxFraction, columnW - 28) - padX * 2;
  const safeLineW = bubbleTextW * 0.85;
  if (safeLineW <= fontSizePx * 4) return "maybe";
  const asciiW = fontSizePx * 1.1;
  const wideW = fontSizePx * 1.5;
  let lines = 1;
  let lineW = 0;
  let wordW = 0;
  const flushWord = () => {
    if (wordW <= 0) return;
    if (lineW === 0) {
      if (wordW <= safeLineW) {
        lineW = wordW;
      } else {
        const extra = Math.ceil(wordW / safeLineW) - 1;
        lines += extra;
        lineW = wordW - extra * safeLineW;
      }
    } else if (lineW + wordW <= safeLineW) {
      lineW += wordW;
    } else {
      lines += 1;
      if (wordW <= safeLineW) {
        lineW = wordW;
      } else {
        const extra = Math.ceil(wordW / safeLineW) - 1;
        lines += extra;
        lineW = wordW - extra * safeLineW;
      }
    }
    wordW = 0;
  };
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      flushWord();
      lines += 1;
      lineW = 0;
      if (lines > CLAMP_LINES) return "maybe";
      continue;
    }
    if (code === 32 || code === 9) {
      flushWord();
      if (lines > CLAMP_LINES) return "maybe";
      lineW += asciiW;
      continue;
    }
    wordW += code > 0x7f ? wideW : asciiW;
  }
  flushWord();
  return lines > CLAMP_LINES ? "maybe" : "never";
};

const bodyLook = (tokens: ReturnType<typeof useTokens>) =>
  derive(tokens, "user-body", (k) => ({
    mention: { color: k.c.chatUserBubbleText, bg: mix(k.c.chatUserBubbleText, 18, "transparent") },
    toggle: mix(k.c.chatUserBubbleText, 68, "transparent"),
    toggleHover: mix(k.c.chatUserBubbleText, 10, "transparent"),
    link: bubbleLinkLook(k.c.textInteractive, k.c.chatUserBubbleFill, k.c.chatUserBubbleText),
  }));

const openUserMessageLink = (href: string | undefined) => {
  const url = href ? normalizedHttpUrl(href) : null;
  if (url) openChatWebLink(url);
};

export const USER_MESSAGE_TOGGLE_H = 6 + 2 * 2 + fontSize.sm;

/**
 * desktop-ui's `UserMessageBody`: the user's text clamped to four lines, with Show more / Show less when it overflows.
 * `ghost` lays it out without drawing it (its clamp and Show more included): a sent dictation's
 * bubble takes the size its message will have before the transcript is in. `standIn` draws it but
 * as a picture: nothing in it selects or presses (a sent dictation's blurred stand-in words). `overflows`, when
 * already known (`UserMessageMeasure`), shows Show more from the first frame rather than once the
 * text has been measured.
 */
// A phone draws chat text at the reader's system text size (up to twice the base size), which the
// classifier's base-size estimate can't see: a message it thinks fits is measured there instead.
const fitsUnmeasured = <C extends string>(clamp: C): C | "maybe" => (clamp === "never" && onPhone() ? "maybe" : clamp);

export const UserMessageBody = memo(function UserMessageBody({ text, viewAction, ghost = false, standIn = false, overflows }: { text: string; viewAction?: ViewAction; ghost?: boolean; standIn?: boolean; overflows?: boolean }) {
  const t = useT();
  const tokens = useTokens();
  const c = bodyLook(tokens);
  const surface = useChatSurfaceLook();
  const surfaceText = surface.text;
  const maxFraction = Number.parseFloat(surface.user.maxW) / 100 || 0.85;
  const columnWidthStore = useContext(ChatColumnWidthContext);
  const clampClass = useSyncExternalStore(
    overflows !== undefined ? NOOP_SUBSCRIBE : columnWidthStore.subscribe,
    () =>
      overflows !== undefined
        ? overflows
          ? "always"
          : "never"
        : fitsUnmeasured(classifyClampLines(text, columnWidthStore.get(), surfaceText.size, maxFraction, surface.user.px)),
  );
  const [expanded, setExpanded] = useState(false);
  const [measuredOverflow, setMeasuredOverflow] = useState<boolean | null>(null);
  const clampedHRef = useRef(0);
  const fullHRef = useRef(0);
  const prevTextRef = useRef(text);
  useLayoutEffect(() => {
    if (prevTextRef.current === text) return;
    prevTextRef.current = text;
    setExpanded(false);
  }, [text]);
  const needsMeasure = !viewAction && !expanded && clampClass === "maybe";
  useLayoutEffect(() => {
    if (!needsMeasure) {
      fullHRef.current = 0;
      setMeasuredOverflow(null);
    }
  }, [needsMeasure]);
  const syncOverflow = useCallback(() => {
    const ch = clampedHRef.current;
    const fh = fullHRef.current;
    if (ch <= 0 || fh <= 0) return;
    const next = isUserMessageOverflowing({ scrollHeight: fh, clientHeight: ch });
    setMeasuredOverflow((prev) => (prev === next ? prev : next));
  }, []);
  const handleClampedSize = useCallback(
    (r: { h: number }) => {
      if (clampedHRef.current === r.h) return;
      clampedHRef.current = r.h;
      syncOverflow();
    },
    [syncOverflow],
  );
  const handleFullSize = useCallback(
    (r: { h: number }) => {
      if (fullHRef.current === r.h) return;
      fullHRef.current = r.h;
      syncOverflow();
    },
    [syncOverflow],
  );
  const [wasOverflowing, setWasOverflowing] = useState(() => clampClass === "always");
  const overflowing =
    !expanded &&
    (clampClass === "always" ? true : clampClass === "never" ? false : (measuredOverflow ?? wasOverflowing));
  if (!expanded && overflowing !== wasOverflowing && (clampClass !== "maybe" || measuredOverflow !== null)) {
    setWasOverflowing(overflowing);
  }
  const showToggle = shouldShowUserMessageToggle({ overflowing: expanded ? wasOverflowing : overflowing, expanded });
  const shownText = viewAction && !expanded ? "" : text;
  const runs = useMemo(() => withLinkRuns(modelMentionRuns(shownText, c.mention, USER_MENTION_BOX), c.link), [c.mention, c.link, shownText]);
  const onLink = useCallback((link: string) => openUserMessageLink(linkHref(runs, link)), [runs]);
  const onLinkContextMenu = useCallback(
    ({ href, x, y }: { href: string; x: number; y: number }) => {
      const link = linkHref(runs, href);
      const url = link ? normalizedHttpUrl(link) : null;
      if (url) addContextMenu({ x, y }, () => [linkMenu(url)], { claims: ["link"] });
    },
    [runs],
  );
  const look = useMemo(
    () => ({ ...surfaceText, color: tokens.c.chatUserBubbleText, features: BUBBLE_FEATURES, wrapAnywhere: true }),
    [surfaceText, tokens.c.chatUserBubbleText],
  );
  return (
    <col w="full" minW={0}>
      {viewAction ? (
        <row align="center" gap={6} minW={0} role="button" focusable expanded={expanded}
          label={`${viewAction.title} ${viewAction.label ?? ""} · ${t(expanded ? "app.chat.userMessage.showLess" : "app.chat.userMessage.showMore")}`}
          onPress={() => setExpanded((v) => !v)} mb={expanded ? 8 : 0}>
          <text {...look} maxLines={2} truncate="end" minW={0} spans={[
            { t: viewAction.title, c: viewAction.label ? c.toggle : look.color },
            ...(viewAction.label ? [{ t: "  ·  ", c: c.toggle }, { t: viewAction.label, w: 600 }] : []),
          ]} />
          <Icon icon={expanded ? Icons.stella.ChevronDown : Icons.stella.ChevronRight} size={14} color={c.toggle} />
        </row>
      ) : null}
      {!viewAction || expanded ? <col w="full" minW={0} align="stretch">
        <text
          {...look}
          spans={runs}
          selectable={!ghost && !standIn}
          hidden={ghost || undefined}
          inert={ghost || standIn || undefined}
          maxLines={expanded ? undefined : CLAMP_LINES}
          truncate={expanded ? undefined : "end"}
          onSize={needsMeasure ? handleClampedSize : undefined}
          onLink={ghost || standIn ? undefined : onLink}
          onLinkContextMenu={ghost || standIn ? undefined : onLinkContextMenu}
        />
        {needsMeasure ? <text {...look} spans={runs} absolute={SHADOW_ABSOLUTE} hidden inert onSize={handleFullSize} /> : null}
      </col> : null}
      {viewAction ? null : showToggle && (ghost || standIn) ? (
        <box selfAlign="end" mt={6} py={2} hidden={ghost || undefined} inert>
          <text size={fontSize.sm} weight={500} lineHeight={fontSize.sm} color={c.toggle}>
            {t("app.chat.userMessage.showMore")}
          </text>
        </box>
      ) : showToggle ? (
        <box selfAlign="end" mt={6} py={2} radius={radius.sm} hoverFill={c.toggleHover} hoverGroup role="button" focusable label={expanded ? t("app.chat.userMessage.showLess") : t("app.chat.userMessage.showMore")} expanded={expanded} onPress={() => setExpanded((v) => !v)}>
          <text size={fontSize.sm} weight={500} lineHeight={fontSize.sm} color={c.toggle} hoverColor={tokens.c.chatUserBubbleText} selectable>
            {expanded ? t("app.chat.userMessage.showLess") : t("app.chat.userMessage.showMore")}
          </text>
        </box>
      ) : null}
    </col>
  );
});

export type UserMessageSize = { w: number; h: number; overflows: boolean };

export function UserMessageMeasure({ text, onMeasure }: { text: string; onMeasure: (size: UserMessageSize) => void }) {
  const tokens = useTokens();
  const c = bodyLook(tokens);
  const [clamped, setClamped] = useState<{ w: number; h: number } | null>(null);
  const [fullH, setFullH] = useState(0);
  const report = useRef(onMeasure);
  report.current = onMeasure;
  useLayoutEffect(() => {
    if (clamped && fullH > 0) report.current({ w: clamped.w, h: clamped.h, overflows: isUserMessageOverflowing({ scrollHeight: fullH, clientHeight: clamped.h }) });
  }, [clamped, fullH]);
  const runs = modelMentionRuns(text, c.mention, USER_MENTION_BOX);
  const look = { ...useChatSurfaceLook().text, features: BUBBLE_FEATURES, wrapAnywhere: true };
  return (
    <col w="fit" minW={0} hidden inert>
      <text {...look} spans={runs} maxLines={CLAMP_LINES} truncate="end" onSize={(r) => setClamped({ w: r.w, h: r.h })} />
      <text {...look} spans={runs} absolute={{ left: 0, top: 0, right: -1 }} onSize={(r) => setFullH(r.h)} />
    </col>
  );
}
