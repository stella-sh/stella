// A Stella View drawn inside a reply's bubble (a ```view block, chat/inline-views.ts): no card, no
// header, no toolbar, just the view at its content's height, on the bubble's own background, its
// text matching the bubble's. The views host runs it like any view (host/views/views-host.ts, and
// web/views on the web): the reply's source is offered to it the way the Apps list offers an
// indexed view, under a path no file is at, so it runs that source.
// While the block is still streaming in or its run starts, empty space holds its place (at the size it last drew,
// inline-view-memory.ts, with what it last drew when that is known); a block that never drew is left out of the reply
// (never shown broken), and the rest of the reply stays as it is.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fitReplyView, isCompactView } from "@stella/views/layout";
import type { ViewDispatchOptions, ViewRelease, ViewSnapshot } from "@stella/views/session";
import { useT } from "@/shared/i18n";
import { Icon, Icons, showToast, useRetainedSurfaceActive, useSurfaceCovered } from "../kit";
import { assistantBubbleSurface, fontSize, look, SurfaceScope, useTokens } from "../theme";
import { useChatRowVisible } from "../chat/row-visibility";
import { BUBBLE_FEATURES, useChatSurfaceLook, useChatTextColor } from "../chat/chat-text";
import { inlineViewPath } from "../chat/inline-views";
import { ViewRoot, type ViewBodyText } from "./ViewRenderer";
import { useViewFront } from "./view-front";
import { rememberedHeight, rememberedTree, rememberHeight, rememberTree } from "./inline-view-memory";
import { viewDriveOpener } from "./view-drive-links";
import { isRemoteConversation } from "@stella/contracts/remote-conversations";

/** How tall an inline view grows before it scrolls inside the bubble. */
const INLINE_MAX_H = 480;
/** The space a block that never drew yet takes: about a compact widget's, so the bubble barely moves when it lands. */
const PENDING_H = 96;
/** An open fence that stops growing for this long isn't streaming any more: the reply ended inside it. */
const STALLED_MS = 15_000;
const NOTE = look(fontSize.sm, 400, { lh: 1.45 });
/** An inline view loads nothing from outside its own tree (@stella/views/call-policy). */
const SEALED = { sealed: true } as const;


/**
 * One inline view of a reply, live. `messageKey` and `index` name its run. `onDropped` hears when it never drew (it is
 * left out), `onCompact` whether what it drew is small (a couple of buttons, one figure).
 */
export const InlineView = memo(function InlineView({ conversationId, messageKey, index, title, source, onDropped, onCompact }: { conversationId: string | null; messageKey: string; index: number; title: string; source: string; onDropped?: (index: number) => void; onCompact?: (index: number, compact: boolean) => void }) {
  const t = useT();
  const filePath = useMemo(() => inlineViewPath(conversationId, messageKey, index, title), [conversationId, messageKey, index, title]);
  const dropped = useCallback(() => onDropped?.(index), [onDropped, index]);
  const compact = useCallback((small: boolean) => onCompact?.(index, small), [onCompact, index]);
  if (!globalThis.stella.views) return <InlineViewNote text={t("app.chat.inlineView.unavailable")} />;
  return <InlineViewRun filePath={filePath} title={title} source={source} driveOwner={isRemoteConversation(conversationId) ? conversationId : null} onDropped={dropped} onCompact={compact} />;
});

function InlineViewRun({ filePath, title, source, driveOwner, onDropped, onCompact }: { filePath: string; title: string; source: string; driveOwner: string | null; onDropped?: () => void; onCompact?: (compact: boolean) => void }) {
  const t = useT();
  const tk = useTokens();
  const views = globalThis.stella.views!;
  // The source goes to the host before the run starts (this effect runs before the subscribe below;
  // a parent's would run after it, and the web host then finds no source), and again only when it changes.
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

  // Out of sight (scrolled away, under the expanded viewer, in a hidden tab), its frames wait.
  // An inline view that mounts already offscreen defers starting its VM until it enters view once.
  const inViewport = useChatRowVisible();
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
      if (next.tree) rememberTree(filePath, next.tree, themeRef.current.dark);
      setSnapshot(next);
    }, { shown: shownRef.current });
    if (!shownRef.current) release.setShown?.(false);
    hold.current = release;
    return () => {
      hold.current = null;
      release();
    };
  }, [views, filePath, activated]);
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
  const live = Boolean(snapshot?.tree);
  const dispatch = useCallback((handler: number, value?: unknown, opts?: ViewDispatchOptions) => (live ? views.dispatch(filePath, handler, value, opts) : undefined), [views, filePath, live]);
  const onSize = useCallback((w: number, h: number) => views.viewport(filePath, Math.round(w), Math.round(h)), [views, filePath]);
  const subscribeCanvas = useCallback((canvasId: number, listener: (commands: unknown) => boolean) => views.subscribeCanvas?.(filePath, canvasId, listener) ?? (() => undefined), [views, filePath]);
  const openDrive = useMemo(() => viewDriveOpener(driveOwner), [driveOwner]);
  const scope = useMemo(() => `inline-view-${filePath.replace(/[^\w-]/gu, "_").slice(-48)}`, [filePath]);

  const problem = snapshot?.problem ?? null;
  const onDrawn = useCallback((r: { h: number }) => rememberHeight(filePath, r.h), [filePath]);
  // Until its run draws (the chat just opened, the row was let go), the tree it last drew stands in, still.
  const tree = snapshot?.tree ?? (problem ? null : rememberedTree(filePath, tk.dark));
  const dropped = Boolean(problem) && !tree;
  useEffect(() => {
    if (dropped) onDropped?.();
  }, [dropped, onDropped]);
  // In a reply the bubble bounds the view: a page's width limits go, and something small sits centred.
  const fitted = useMemo(() => fitReplyView(tree), [tree]);
  const small = useMemo(() => isCompactView(tree), [tree]);
  useEffect(() => {
    if (tree) onCompact?.(small);
  }, [tree, small, onCompact]);
  if (!tree) {
    // A block that never drew is left out of the reply, never shown broken.
    if (problem) return null;
    return <InlineViewHold h={rememberedHeight(filePath) ?? PENDING_H} />;
  }
  const keys = live && snapshot!.keys.length ? { focusable: true, keys: [...snapshot!.keys], onKey: (e: { chord: string }) => views.key(filePath, e.chord) } : {};
  return (
    <col id={scope} w="full" py={4} gap={6} onHover={onHover} onSize={onDrawn} {...keys}>
      <SurfaceScope fill={assistantBubbleSurface(tk)}>
        <ViewRoot tree={fitted} dispatch={dispatch} scope={scope} onSize={onSize} front={front} subscribeCanvas={subscribeCanvas} maxHeight={INLINE_MAX_H} bodyText={bodyText} mode={SEALED} openDrive={openDrive} />
      </SurfaceScope>
    </col>
  );
}

/** Holds an inline view's place while it streams in or starts: empty space at its size, nothing drawn. */
function InlineViewHold({ h }: { h: number }) {
  return <box w="full" h={h} inert />;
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

function InlineViewNote({ text }: { text: string }) {
  const tk = useTokens();
  return (
    <row w="full" align="center" gap={8} py={4} role="note">
      <Icon icon={Icons.stella.AlertCircle} size={14} color={tk.c.textWeak} />
      <text {...NOTE} color={tk.c.textWeak} grow={1} minW={0} maxLines={2} truncate>
        {text}
      </text>
    </row>
  );
}
