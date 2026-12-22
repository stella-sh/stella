import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { fitReplyView, isCompactView, isRuneViewSource } from "@stella/views/layout";
import type { ViewRelease, ViewSnapshot } from "@stella/views/session";
import { useT } from "@/shared/i18n";
import { Icon, IconButton, Icons, showToast, useRetainedSurfaceActive, useSurfaceCovered } from "../kit";
import { assistantBubbleSurface, fontSize, look, SurfaceScope, useTokens } from "../theme";
import { ChatRowLastContext, useChatColumnWidth, useChatRowVisible } from "../chat/row-visibility";
import { BUBBLE_FEATURES, useChatSurfaceLook, useChatTextColor } from "../chat/chat-text";
import { inlineViewPath } from "../chat/inline-views";
import { ViewRoot, type ViewBodyText } from "./ViewRenderer";
import { viewStopped } from "./ViewProblemNote";
import { useViewFront } from "./view-front";
import { INLINE_MAX_H, offerRun, UNCAPPED_H } from "./drawn-ahead";
import { rememberedHeight, rememberedTree, rememberHeight, rememberProblem, rememberTree, type InlineProblem } from "./inline-view-memory";
import { viewDriveOpener } from "./view-drive-links";
import { isRemoteConversation } from "@stella/contracts/remote-conversations";

const PENDING_H = 96;
const STALLED_MS = 15_000;
/** How long a started block may go without drawing before it says so (with Try again) instead of holding blank space. */
const UNDRAWN_MS = 10_000;
const NOTE = look(fontSize.sm, 400, { lh: 1.45 });
const SEALED = { sealed: true } as const;

export const InlineView = memo(function InlineView({ conversationId, messageKey, index, title, source, onDropped, onCompact }: { conversationId: string | null; messageKey: string; index: number; title: string; source: string; onDropped?: (index: number, problem: { phase: string; message: string }) => void; onCompact?: (index: number, compact: boolean) => void }) {
  const t = useT();
  const filePath = useMemo(() => inlineViewPath(conversationId, messageKey, index, title), [conversationId, messageKey, index, title]);
  const dropped = useCallback((problem: { phase: string; message: string }) => onDropped?.(index, problem), [onDropped, index]);
  const compact = useCallback((small: boolean) => onCompact?.(index, small), [onCompact, index]);
  if (!globalThis.stella.views) return <InlineViewNote text={t("app.chat.inlineView.unavailable")} />;
  return <InlineViewRun filePath={filePath} title={title} source={source} driveOwner={isRemoteConversation(conversationId) ? conversationId : null} onDropped={dropped} onCompact={compact} />;
});

/** A built-in view drawn at full height inside a message, at its own path. */
export function InlineFixedView({ filePath, title, source }: { filePath: string; title: string; source: string }) {
  if (!globalThis.stella.views) return null;
  return <InlineViewRun filePath={filePath} title={title} source={source} driveOwner={null} maxHeight={UNCAPPED_H} />;
}

/** Starts a reply's view when its row is seen, measures it, and keeps what it last drew until it draws again. */
export function useInlineRun({ filePath, title, source, maxHeight }: { filePath: string; title: string; source: string; maxHeight: number }) {
  const t = useT();
  const tk = useTokens();
  const views = globalThis.stella.views!;
  useEffect(() => {
    offerRun(views, { filePath, title, source });
  }, [views, filePath, title, source]);
  const theme = useMemo(() => ({ dark: tk.dark, accent: tk.c.interactive, platform: "desktop" as const }), [tk]);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [snapshot, setSnapshot] = useState<ViewSnapshot | null>(() => views.snapshot(filePath));
  const surface = useChatSurfaceLook();
  const bubbleText = useChatTextColor(tk.c.chatAssistantBubbleText);
  const bodyText = useMemo<ViewBodyText>(() => ({ ...surface.text, features: BUBBLE_FEATURES, color: bubbleText }), [surface.text, bubbleText]);

  const inViewport = useChatRowVisible();
  const surfaceShown = useRetainedSurfaceActive() && !useSurfaceCovered();
  const shown = surfaceShown && inViewport;
  // The newest reply starts at once: it is where the person is looking, and its row counts as on screen only after the list reports it.
  const newest = useContext(ChatRowLastContext) && surfaceShown;
  const [activated, setActivated] = useState(() => shown || newest || views.snapshot(filePath) !== null);
  useEffect(() => {
    if ((shown || newest) && !activated) setActivated(true);
  }, [shown, newest, activated]);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  // Measure the waiting bubble while the VM starts. Rune needs positive room to
  // run at all; its viewport height is the cap, not the height it draws into it.
  const rune = isRuneViewSource(source);
  // In the chat that is the bubble's width, known before it is laid out and whatever the bubble then hugs, so the first
  // frame is already fitted to it. Anywhere else it is measured.
  const column = useChatColumnWidth();
  const available = rune && column > 0 ? Math.round(column - 2 * surface.assistant.px) : 0;
  const width = useRef(available);
  if (available > 0) width.current = available;
  // A Rune block draws nothing until it has room. Its wait for a first tree only counts from when the chat laid it out
  // (a reply landing while the window is away or the row is off screen gets no size yet, and that isn't a failure).
  const [room, setRoom] = useState(available > 0);
  const onSize = useCallback((w: number, h: number) => {
    if (!rune) return views.viewport(filePath, Math.round(w), Math.round(h));
    if (Math.round(w) <= 0) return;
    width.current = available || Math.round(w);
    setRoom(true);
    views.viewport(filePath, width.current, maxHeight);
  }, [views, filePath, rune, maxHeight, available]);
  const measure = useCallback((r: { w: number; h: number }) => onSize(r.w, r.h), [onSize]);
  const hold = useRef<ViewRelease | null>(null);
  useEffect(() => {
    if (!activated) return;
    const release = views.subscribe(filePath, themeRef.current, (next) => {
      // Subscription can finish after layout (in particular on the web). Replay
      // that width, and never overwrite a useful cached tree with a measuring pass.
      if (rune && width.current > 0 && (!next.tree || next.measuring)) views.viewport(filePath, width.current, maxHeight);
      if (next.tree && !next.measuring) rememberTree(filePath, next.tree, themeRef.current.dark, width.current, source);
      else if (next.problem) rememberProblem(filePath, next.problem, source);
      setSnapshot(next);
    }, { shown: shownRef.current });
    if (!shownRef.current) release.setShown?.(false);
    if (rune && width.current > 0) views.viewport(filePath, width.current, maxHeight);
    hold.current = release;
    return () => {
      hold.current = null;
      release();
    };
  }, [views, filePath, source, activated, rune, maxHeight]);
  useEffect(() => {
    if (available > 0) views.viewport(filePath, available, maxHeight);
  }, [views, filePath, available, maxHeight]);
  useEffect(() => {
    hold.current?.setShown?.(shown);
  }, [shown]);
  useEffect(() => {
    views.theme(filePath, theme);
  }, [views, filePath, theme]);
  useEffect(
    () =>
      views.onNotice?.((notice) => {
        if (notice.filePath === filePath && notice.kind === "copied") showToast({ title: t("app.chat.messageActions.copied"), variant: "success" });
      }),
    [views, filePath, t],
  );
  const { front, point } = useViewFront(filePath, false, shown);
  const onHover = useCallback(
    (inside: boolean) => {
      if (inside) point();
    },
    [point],
  );
  const live = Boolean(snapshot?.tree && !snapshot.measuring);
  const dispatch = useCallback((handler: number, value?: unknown) => (live ? views.dispatch(filePath, handler, value) : undefined), [views, filePath, live]);
  const subscribeCanvas = useCallback((canvasId: number, listener: (commands: unknown) => boolean) => views.subscribeCanvas?.(filePath, canvasId, listener) ?? (() => undefined), [views, filePath]);
  const bindCanvas = useCallback(
    (canvasId: number, binding: { nodeId: number; w: number; h: number; palette: Record<string, string>; textColor: string; hasBg: boolean } | null) =>
      views.bindCanvas?.(filePath, canvasId, binding) ?? (() => undefined),
    [views, filePath],
  );
  const restart = useCallback(() => views.restart(filePath), [views, filePath]);
  const waiting = activated && !live && !snapshot?.problem && (!rune || room);
  const [undrawn, setUndrawn] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    setUndrawn(false);
    if (!waiting) return;
    const timer = setTimeout(() => setUndrawn(true), UNDRAWN_MS);
    return () => clearTimeout(timer);
  }, [waiting, filePath, tries]);
  const retry = useCallback(() => {
    setTries((n) => n + 1);
    restart();
  }, [restart]);
  const scope = useMemo(() => `inline-view-${filePath.replace(/[^\w-]/gu, "_").slice(-48)}`, [filePath]);
  const problem = snapshot?.problem ?? null;
  // Until its run draws (the chat just opened, the row was let go), the tree it last drew stands in, still (inline-view-memory.ts).
  const tree = live ? snapshot!.tree : problem ? null : rememberedTree(filePath, tk.dark);
  const keys = live && snapshot!.keys.length ? { focusable: true, keys: [...snapshot!.keys], onKey: (e: { chord: string }) => views.key(filePath, e.chord) } : {};
  return { snapshot, live, problem, tree, room: width.current, keys, undrawn, retry, restart, rune, measure, onSize, dispatch, subscribeCanvas, bindCanvas, front, onHover, bodyText, scope };
}

function InlineViewRun({ filePath, title, source, driveOwner, maxHeight = INLINE_MAX_H, onDropped, onCompact }: { filePath: string; title: string; source: string; driveOwner: string | null; maxHeight?: number; onDropped?: (problem: InlineProblem) => void; onCompact?: (compact: boolean) => void }) {
  const t = useT();
  const tk = useTokens();
  const { snapshot, problem, tree, room, keys, undrawn, retry, restart, rune, measure, onSize, dispatch, subscribeCanvas, bindCanvas, front, onHover, bodyText, scope } = useInlineRun({ filePath, title, source, maxHeight });
  const openDrive = useMemo(() => viewDriveOpener(driveOwner), [driveOwner]);
  const onDrawn = useCallback((r: { h: number }) => rememberHeight(filePath, r.h), [filePath]);
  const dropped = problem && !tree ? problem : null;
  useEffect(() => {
    if (dropped) onDropped?.(dropped);
  }, [dropped, onDropped]);
  const balancedTree = useMemo(() => fitReplyView(tree, room), [tree, room]);
  const small = useMemo(() => isCompactView(tree), [tree]);
  useEffect(() => {
    if (tree) onCompact?.(small);
  }, [tree, small, onCompact]);
  if (!tree) {
    // A block that never drew is left out of the reply, never shown broken; its error goes back to Stella (the reply guard or the row's report), who sends it fixed.
    if (problem) return null;
    // The note keeps measuring too: the width it reports is what a Rune block that is only waiting for room needs to draw.
    if (undrawn) return <InlineViewNote text={t("app.chat.inlineView.didNotLoad")} onRetry={retry} scope={scope} onSize={rune ? measure : undefined} />;
    return <InlineViewHold h={rememberedHeight(filePath) ?? PENDING_H} onSize={rune ? measure : undefined} />;
  }
  return (
    <col id={scope} w="full" py={4} gap={6} onHover={onHover} onSize={onDrawn} {...keys}>
      <SurfaceScope fill={assistantBubbleSurface(tk)}>
        <ViewRoot tree={balancedTree} dispatch={dispatch} scope={scope} onSize={onSize} front={front} subscribeCanvas={subscribeCanvas} bindCanvas={bindCanvas} maxHeight={maxHeight} bodyText={bodyText} mode={SEALED} openDrive={openDrive} />
      </SurfaceScope>
      {viewStopped(snapshot) ? <InlineViewNote text={t("app.apps.viewStopped")} onRetry={restart} scope={scope} /> : null}
    </col>
  );
}

/** Holds an inline view's place while it streams in or starts: empty space at its size, nothing drawn. */
export function InlineViewHold({ h, onSize }: { h: number; onSize?: (r: { w: number; h: number }) => void }) {
  return <box w="full" h={h} onSize={onSize} inert />;
}

export function InlineViewStreaming({ source }: { source: string }) {
  const t = useT();
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    setStalled(false);
    const timer = setTimeout(() => setStalled(true), STALLED_MS);
    return () => clearTimeout(timer);
  }, [source.length]);
  return stalled ? <InlineViewNote text={t("app.chat.inlineView.unfinished")} /> : <InlineViewHold h={PENDING_H} />;
}

export function InlineViewNote({ text, onRetry, scope, onSize }: { text: string; onRetry?: () => void; scope?: string; onSize?: (r: { w: number; h: number }) => void }) {
  const t = useT();
  const tk = useTokens();
  return (
    <row w="full" align="center" gap={8} py={4} role="note" onSize={onSize}>
      <Icon icon={Icons.stella.AlertCircle} size={14} color={tk.c.textMuted} />
      <text {...NOTE} color={tk.c.textWeak} grow={1} minW={0} maxLines={2} truncate>
        {text}
      </text>
      {onRetry ? <IconButton id={`${scope ?? "inline-view"}-retry`} icon={Icons.stella.RotateCcw} label={t("common.tryAgain")} size="sm" onPress={onRetry} /> : null}
    </row>
  );
}
