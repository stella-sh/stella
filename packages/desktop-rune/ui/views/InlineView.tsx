// A Stella View drawn inside a reply's bubble (a ```view block, chat/inline-views.ts): no card, no
// header, no toolbar, just the view at its content's height, on the bubble's own background, its
// text matching the bubble's. The views host runs it like any view (host/views/views-host.ts, and
// web/views on the web): the reply's source is offered to it the way the Apps list offers an
// indexed view, under a path no file is at, so it runs that source.
// While the block is still streaming in or its run starts, empty space holds its place (at the size it last drew,
// inline-view-memory.ts, with what it last drew when that is known); a block that never drew is left out of the reply
// (never shown broken), and the rest of the reply stays as it is.
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { fitReplyView, isCompactView, isRuneViewSource } from "@stella/views/layout";
import type { ViewDispatchOptions, ViewRelease, ViewSnapshot } from "@stella/views/session";
import { useT } from "@/shared/i18n";
import { Icon, IconButton, Icons, showToast, useRetainedSurfaceActive, useSurfaceCovered } from "../kit";
import { assistantBubbleSurface, fontSize, look, radius, SurfaceScope, useTokens } from "../theme";
import { ChatRowLastContext, useChatColumnWidth, useChatRowNear, useChatRowVisible } from "../chat/row-visibility";
import { BUBBLE_FEATURES, useChatSurfaceLook, useChatTextColor } from "../chat/chat-text";
import { inlineViewPath } from "../chat/inline-views";
import { ViewRoot, type ViewBodyText } from "./ViewRenderer";
import { HtmlViewFrame } from "./HtmlViewFrame";
import { viewStopped } from "./ViewProblemNote";
import { useViewFront } from "./view-front";
import { rememberContent, rememberedContent, rememberedHeight, rememberedTree, rememberHeight, rememberProblem, rememberTree } from "./inline-view-memory";
import { INLINE_MAX_H, offerRun } from "./drawn-ahead";
import { viewDriveOpener } from "./view-drive-links";
import { isRemoteConversation } from "@stella/contracts/remote-conversations";

/** The space a block that never drew yet takes: about a compact widget's, so the bubble barely moves when it lands. */
const PENDING_H = 96;
/** How long a started block may go without drawing before it says so (with Try again) instead of holding blank space. */
const UNDRAWN_MS = 10_000;
/** An open fence that stops growing for this long isn't streaming any more: the reply ended inside it. */
const STALLED_MS = 15_000;
const NOTE = look(fontSize.sm, 400, { lh: 1.45 });
/** An inline view loads nothing from outside its own tree (@stella/views/call-policy) and stands at its full height. */
const IN_TEXT = { sealed: true, flowing: true } as const;

const HTML_MIN_H = 24;
const UNCAPPED_H = 100_000;
/** STELLA_INLINE_HTML_SLEEP=0 keeps every inline page running wherever it is (to compare against). */
const htmlSleepOff = (): boolean => typeof process !== "undefined" && process.env?.STELLA_INLINE_HTML_SLEEP === "0";

/**
 * One inline view of a reply, live. `messageKey` and `index` name its run. `onDropped` hears when it never drew (it is
 * left out), `onCompact` whether what it drew is small (a couple of buttons, one figure).
 */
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
  // The source goes to the host before the run starts (this effect runs before the subscribe below;
  // a parent's would run after it, and the web host then finds no source), and again only when it changes.
  useEffect(() => offerRun(views, { filePath, title, source }), [views, filePath, title, source]);
  const theme = useMemo(() => ({ dark: tk.dark, accent: tk.c.interactive, platform: "desktop" as const }), [tk]);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [snapshot, setSnapshot] = useState<ViewSnapshot | null>(() => views.snapshot(filePath));
  const surface = useChatSurfaceLook();
  const bubbleText = useChatTextColor(tk.c.chatAssistantBubbleText);
  const bodyText = useMemo<ViewBodyText>(() => ({ ...surface.text, features: BUBBLE_FEATURES, color: bubbleText }), [surface.text, bubbleText]);

  // Out of sight (scrolled away, under the expanded viewer, in a hidden tab), its frames wait.
  // An inline view that mounts already offscreen defers starting its VM until it enters view once.
  const inViewport = useChatRowVisible();
  const near = useChatRowNear();
  const retainedActive = useRetainedSurfaceActive();
  const covered = useSurfaceCovered();
  const surfaceShown = retainedActive && !covered;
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
  // run at all; its viewport height is only what it is told, not the height it draws at.
  const rune = isRuneViewSource(source);
  // In the chat that is the bubble's width, known before it is laid out and whatever the bubble then hugs, so the first
  // frame is already fitted to it. Anywhere else it is measured.
  const column = useChatColumnWidth();
  const available = rune && column > 0 ? Math.round(column - 2 * surface.assistant.px) : 0;
  const width = useRef(available);
  if (available > 0) width.current = available;
  // A Rune block draws nothing until it has room. Its wait for a first tree only counts from when the chat laid it out
  // (a reply landing while the app is away or the row is off screen gets no size yet, and that isn't a failure).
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
    }, { shown: shownRef.current || htmlSleepOff() });
    if (!shownRef.current && !htmlSleepOff()) release.setShown?.(false);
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
  const live = Boolean(snapshot?.tree && !snapshot.measuring);
  const dispatch = useCallback((handler: number, value?: unknown, opts?: ViewDispatchOptions) => (live ? views.dispatch(filePath, handler, value, opts) : undefined), [views, filePath, live]);
  const restart = useCallback(() => views.restart(filePath), [views, filePath]);
  const waiting = activated && !live && !snapshot?.html && !snapshot?.problem && (!rune || room);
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
  const subscribeCanvas = useCallback((canvasId: number, listener: (commands: unknown) => boolean) => views.subscribeCanvas?.(filePath, canvasId, listener) ?? (() => undefined), [views, filePath]);
  const openDrive = useMemo(() => viewDriveOpener(driveOwner), [driveOwner]);
  const scope = useMemo(() => `inline-view-${filePath.replace(/[^\w-]/gu, "_").slice(-48)}`, [filePath]);
  const onDrawn = useCallback((r: { h: number }) => rememberHeight(filePath, r.h), [filePath]);

  const problem = snapshot?.problem ?? null;
  // Until its run draws (the chat just opened, the row was let go), the tree it last drew stands in, still.
  const tree = live ? snapshot!.tree : problem ? null : rememberedTree(filePath, tk.dark);
  const dropped = problem && !tree ? problem : null;
  useEffect(() => {
    if (dropped) onDropped?.(dropped);
  }, [dropped, onDropped]);
  // In a reply the bubble bounds the view: a page's width limits go, and something small sits centred.
  const fitted = useMemo(() => fitReplyView(tree, available), [tree, available]);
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
        maxHeight={INLINE_MAX_H}
        scope={scope}
        onCompact={onCompact}
      />
    );
  }
  if (!tree) {
    // A block that never drew is left out of the reply, never shown broken.
    if (problem) return null;
    // The note keeps measuring too: the width it reports is what a Rune block that is only waiting for room needs to draw.
    if (undrawn) return <InlineViewNote text={t("app.chat.inlineView.didNotLoad")} onRetry={retry} scope={scope} onSize={rune ? measure : undefined} />;
    return <InlineViewHold h={rememberedHeight(filePath) ?? PENDING_H} onSize={rune ? measure : undefined} />;
  }
  const keys = live && snapshot!.keys.length ? { focusable: true, keys: [...snapshot!.keys], onKey: (e: { chord: string }) => views.key(filePath, e.chord) } : {};
  return (
    <col id={scope} w="full" py={4} gap={6} onHover={onHover} onSize={onDrawn} {...keys}>
      <SurfaceScope fill={assistantBubbleSurface(tk)}>
        <ViewRoot tree={fitted} dispatch={dispatch} scope={scope} onSize={onSize} front={front} subscribeCanvas={subscribeCanvas} bodyText={bodyText} mode={IN_TEXT} openDrive={openDrive} />
      </SurfaceScope>
      {viewStopped(snapshot) ? <InlineViewNote text={t("app.apps.viewStopped")} onRetry={restart} scope={scope} /> : null}
    </col>
  );
}

/**
 * An inline view that is a whole HTML document, drawn natively on the bubble and sized to its content (up to
 * `maxHeight`; taller pages scroll inside). Off screen it sleeps: frozen with its picture kept near the screen (a scroll
 * back slides that picture), its picture let go farther away (and, untouched, the page closed until it's near again).
 * A page whose height is known (it drew before, this launch or an earlier one) takes it at once and shows as soon as it
 * paints. A page never drawn yet is covered by the bubble's own fill until its first frame at its own height, so the
 * bubble never flashes it at the wrong size.
 */
function InlineHtmlView({ filePath, snapshot, theme, textColor, sleep, maxHeight, scope, onCompact }: { filePath: string; snapshot: ViewSnapshot & { html: string }; theme: { dark: boolean; accent: string; platform: "desktop" }; textColor: string; sleep: 0 | 1 | 2; maxHeight: number; scope: string; onCompact?: (compact: boolean) => void }) {
  const tk = useTokens();
  const fit = useCallback((c: number) => Math.max(HTML_MIN_H, Math.min(maxHeight, Math.ceil(c))), [maxHeight]);
  const [contentH, setContentH] = useState<number | null>(() => rememberedContent(filePath));
  const [ready, setReady] = useState(() => contentH !== null);
  const h = contentH === null ? maxHeight : fit(contentH);
  const live = useRef({ h, contentH, framed: false });
  live.current.h = h;
  live.current.contentH = contentH;
  useEffect(() => {
    onCompact?.(false);
  }, [onCompact]);
  const onContent = useCallback(
    (c: number) => {
      rememberContent(filePath, c);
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
      <box w="full" h={ready ? h : contentH === null ? PENDING_H : h} clip={radius.md}>
        <HtmlViewFrame id={`${scope}-html`} filePath={filePath} snapshot={snapshot} theme={theme} inline={inline} />
        {ready ? null : <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={assistantBubbleSurface(tk)} inert />}
      </box>
    </col>
  );
}

/** Holds an inline view's place while it streams in or starts: empty space at its size, nothing drawn. */
function InlineViewHold({ h, onSize }: { h: number; onSize?: (r: { w: number; h: number }) => void }) {
  return <box w="full" h={h} onSize={onSize} inert />;
}

/** A block the reply opened and never closed: its space while it grows, a note once it has stopped. */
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

function InlineViewNote({ text, onRetry, scope, onSize }: { text: string; onRetry?: () => void; scope?: string; onSize?: (r: { w: number; h: number }) => void }) {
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
