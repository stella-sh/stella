import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ViewChild } from "@stella/views/protocol";
import { fitReplyView, isCompactView } from "@stella/views/layout";
import type { ViewRelease, ViewSnapshot } from "@stella/views/session";
import { useT } from "@/shared/i18n";
import { Icon, IconButton, Icons, showToast, useRetainedSurfaceActive, useSurfaceCovered } from "../kit";
import { assistantBubbleSurface, fontSize, look, mix, radius, SurfaceScope, useTokens } from "../theme";
import { useChatRowNear, useChatRowVisible } from "../chat/row-visibility";
import { BUBBLE_FEATURES, useChatSurfaceLook, useChatTextColor } from "../chat/chat-text";
import { inlineViewPath } from "../chat/inline-views";
import { ViewRoot, type ViewBodyText } from "./ViewRenderer";
import { HtmlViewFrame } from "./HtmlViewFrame";
import { viewStopped } from "./ViewProblemNote";
import { useViewFront } from "./view-front";
import { viewDriveOpener } from "./view-drive-links";
import { isRemoteConversation } from "@stella/contracts/remote-conversations";

const INLINE_MAX_H = 480;
const UNCAPPED_H = 100_000;
const PENDING_H = 96;
const STALLED_MS = 15_000;
const NOTE = look(fontSize.sm, 400, { lh: 1.45 });
const LAST_TREES_MAX = 64;
const SEALED = { sealed: true } as const;

const lastTrees = new Map<string, ViewChild>();
/** Inline HTML pages' document heights (CSS px) by path, so a page opened again (scrolled back, the chat reopened) takes its height at once. */
const HTML_HEIGHTS_MAX = 512;
const htmlHeights = new Map<string, number>();
function rememberHeight(filePath: string, h: number): void {
  htmlHeights.delete(filePath);
  htmlHeights.set(filePath, h);
  if (htmlHeights.size > HTML_HEIGHTS_MAX) htmlHeights.delete(htmlHeights.keys().next().value!);
}
const HTML_MIN_H = 24;
/** STELLA_INLINE_HTML_SLEEP=0 keeps every inline page running wherever it is (to compare against). */
const htmlSleepOff = (): boolean => typeof process !== "undefined" && process.env?.STELLA_INLINE_HTML_SLEEP === "0";
function rememberTree(filePath: string, tree: ViewChild): void {
  lastTrees.delete(filePath);
  lastTrees.set(filePath, tree);
  if (lastTrees.size > LAST_TREES_MAX) lastTrees.delete(lastTrees.keys().next().value!);
}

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

function InlineViewRun({ filePath, title, source, driveOwner, maxHeight = INLINE_MAX_H, onDropped, onCompact }: { filePath: string; title: string; source: string; driveOwner: string | null; maxHeight?: number; onDropped?: (problem: { phase: string; message: string }) => void; onCompact?: (compact: boolean) => void }) {
  const t = useT();
  const tk = useTokens();
  const views = globalThis.stella.views!;
  useEffect(() => {
    const at = Date.now();
    views.offerMessages(
      [{ toolEvents: [{ type: "tool_result", timestamp: at, payload: { toolName: "view", details: { filePath, title: title || undefined, source, createdAt: at } } }] }],
      null,
    );
  }, [views, filePath, title, source]);
  const theme = useMemo(() => ({ dark: tk.dark, accent: tk.c.interactive, platform: "desktop" as const }), [tk]);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [snapshot, setSnapshot] = useState<ViewSnapshot | null>(() => views.snapshot(filePath));
  const surface = useChatSurfaceLook();
  const bubbleText = useChatTextColor(tk.c.chatAssistantBubbleText);
  const bodyText = useMemo<ViewBodyText>(() => ({ ...surface.text, features: BUBBLE_FEATURES, color: bubbleText }), [surface.text, bubbleText]);

  const inViewport = useChatRowVisible();
  const near = useChatRowNear();
  const shown = useRetainedSurfaceActive() && !useSurfaceCovered() && inViewport;
  const [activated, setActivated] = useState(() => shown || views.snapshot(filePath) !== null);
  useEffect(() => {
    if (shown && !activated) setActivated(true);
  }, [shown, activated]);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const hold = useRef<ViewRelease | null>(null);
  useEffect(() => {
    if (!activated) return;
    const release = views.subscribe(filePath, themeRef.current, (next) => {
      if (next.tree) rememberTree(filePath, next.tree);
      setSnapshot(next);
    }, { shown: shownRef.current || htmlSleepOff() });
    if (!shownRef.current && !htmlSleepOff()) release.setShown?.(false);
    hold.current = release;
    return () => {
      hold.current = null;
      release();
    };
  }, [views, filePath, activated]);
  useEffect(() => {
    hold.current?.setShown?.(shown || htmlSleepOff());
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
  const live = Boolean(snapshot?.tree);
  const dispatch = useCallback((handler: number, value?: unknown) => (live ? views.dispatch(filePath, handler, value) : undefined), [views, filePath, live]);
  const onSize = useCallback((w: number, h: number) => views.viewport(filePath, Math.round(w), Math.round(h)), [views, filePath]);
  const subscribeCanvas = useCallback((canvasId: number, listener: (commands: unknown) => boolean) => views.subscribeCanvas?.(filePath, canvasId, listener) ?? (() => undefined), [views, filePath]);
  const bindCanvas = useCallback(
    (canvasId: number, binding: { nodeId: number; w: number; h: number; palette: Record<string, string>; textColor: string; hasBg: boolean } | null) =>
      views.bindCanvas?.(filePath, canvasId, binding) ?? (() => undefined),
    [views, filePath],
  );
  const restart = useCallback(() => views.restart(filePath), [views, filePath]);
  const openDrive = useMemo(() => viewDriveOpener(driveOwner), [driveOwner]);
  const scope = useMemo(() => `inline-view-${filePath.replace(/[^\w-]/gu, "_").slice(-48)}`, [filePath]);

  const problem = snapshot?.problem ?? null;
  const tree = snapshot?.tree ?? (problem ? null : (lastTrees.get(filePath) ?? null));
  const dropped = problem && !tree ? problem : null;
  useEffect(() => {
    if (dropped) onDropped?.(dropped);
  }, [dropped, onDropped]);
  const balancedTree = useMemo(() => fitReplyView(tree), [tree]);
  const small = useMemo(() => isCompactView(tree), [tree]);
  useEffect(() => {
    if (tree) onCompact?.(small);
  }, [tree, small, onCompact]);
  if (snapshot?.html && !snapshot.tree) {
    return (
      <InlineHtmlView
        filePath={filePath}
        snapshot={snapshot as ViewSnapshot & { html: string }}
        theme={theme}
        textColor={bubbleText}
        sleep={htmlSleepOff() || shown ? 0 : near ? 1 : 2}
        maxHeight={maxHeight}
        scope={scope}
        onCompact={onCompact}
      />
    );
  }
  if (!tree) {
    // A block that never drew is left out of the reply, never shown broken; its error goes back to Stella (the reply guard or the row's report), who sends it fixed.
    if (problem) return null;
    return <InlineViewPending />;
  }
  const keys = live && snapshot!.keys.length ? { focusable: true, keys: [...snapshot!.keys], onKey: (e: { chord: string }) => views.key(filePath, e.chord) } : {};
  return (
    <col id={scope} w="full" py={4} gap={6} onHover={onHover} {...keys}>
      <SurfaceScope fill={assistantBubbleSurface(tk)}>
        <ViewRoot tree={balancedTree} dispatch={dispatch} scope={scope} onSize={onSize} front={front} subscribeCanvas={subscribeCanvas} bindCanvas={bindCanvas} maxHeight={maxHeight} bodyText={bodyText} mode={SEALED} openDrive={openDrive} />
      </SurfaceScope>
      {viewStopped(snapshot) ? <InlineViewNote text={t("app.apps.viewStopped")} onRetry={restart} scope={scope} /> : null}
    </col>
  );
}

/**
 * An inline view that is a whole HTML document, drawn natively on the bubble and sized to its content (up to
 * `maxHeight`; taller pages scroll inside). Off screen it sleeps: frozen with its picture kept near the screen (a scroll
 * back slides that picture), its picture let go farther away (and, untouched, the page closed until it's near again).
 * Until its first frame at its own height it shows the pending skeleton, so the bubble never flashes a page at the
 * wrong size.
 */
function InlineHtmlView({ filePath, snapshot, theme, textColor, sleep, maxHeight, scope, onCompact }: { filePath: string; snapshot: ViewSnapshot & { html: string }; theme: { dark: boolean; accent: string; platform: "desktop" }; textColor: string; sleep: 0 | 1 | 2; maxHeight: number; scope: string; onCompact?: (compact: boolean) => void }) {
  const tk = useTokens();
  const fit = useCallback((c: number) => Math.max(HTML_MIN_H, Math.min(maxHeight, Math.ceil(c))), [maxHeight]);
  const [contentH, setContentH] = useState<number | null>(() => htmlHeights.get(filePath) ?? null);
  const [ready, setReady] = useState(false);
  const h = contentH === null ? maxHeight : fit(contentH);
  const live = useRef({ h, contentH, framed: false });
  live.current.h = h;
  live.current.contentH = contentH;
  useEffect(() => {
    onCompact?.(false);
  }, [onCompact]);
  const onContent = useCallback(
    (c: number) => {
      rememberHeight(filePath, c);
      live.current.contentH = c;
      setContentH(c);
      // Already painted at this height: nothing more is coming to wait for.
      if (live.current.framed && fit(c) === live.current.h) setReady(true);
    },
    [filePath, fit],
  );
  const onFramed = useCallback(() => {
    live.current.framed = true;
    const c = live.current.contentH;
    if (c !== null && fit(c) === live.current.h) setReady(true);
  }, [fit]);
  const inline = useMemo(() => ({ textColor, h, sleep, onContent, onFramed }), [textColor, h, sleep, onContent, onFramed]);
  return (
    <col id={scope} w="full" py={4}>
      <box w="full" h={ready ? h : (contentH === null ? PENDING_H : h)} clip={radius.md}>
        <HtmlViewFrame id={`${scope}-html`} filePath={filePath} snapshot={snapshot} theme={theme} inline={inline} />
        {ready ? null : (
          <col absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={assistantBubbleSurface(tk)}>
            <InlineViewPending />
          </col>
        )}
      </box>
    </col>
  );
}

export function InlineViewPending() {
  const tk = useTokens();
  const bar = mix(tk.c.chatAssistantBubbleText, 7, tk.c.chatAssistantBubbleFillTop);
  const pulse = { kind: "opacity" as const, period: 1.6, low: 0.55, high: 1 };
  return (
    <col w="full" h={PENDING_H} py={6} gap={10} justify="center" loop={pulse} role="status" title="Loading">
      <box w="38%" h={10} radius={radius.xs} fill={bar} />
      <box w="full" h={28} radius={radius.md} fill={bar} />
      <box w="62%" h={10} radius={radius.xs} fill={bar} />
    </col>
  );
}

export function InlineViewStreaming({ source }: { source: string }) {
  const t = useT();
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    setStalled(false);
    const timer = setTimeout(() => setStalled(true), STALLED_MS);
    return () => clearTimeout(timer);
  }, [source.length]);
  return stalled ? <InlineViewNote text={t("app.chat.inlineView.unfinished")} /> : <InlineViewPending />;
}

function InlineViewNote({ text, onRetry, scope }: { text: string; onRetry?: () => void; scope?: string }) {
  const t = useT();
  const tk = useTokens();
  return (
    <row w="full" align="center" gap={8} py={4} role="note">
      <Icon icon={Icons.stella.AlertCircle} size={14} color={tk.c.textMuted} />
      <text {...NOTE} color={tk.c.textWeak} grow={1} minW={0} maxLines={2} truncate>
        {text}
      </text>
      {onRetry ? <IconButton id={`${scope ?? "inline-view"}-retry`} icon={Icons.stella.RotateCcw} label={t("common.tryAgain")} size="sm" onPress={onRetry} /> : null}
    </row>
  );
}
