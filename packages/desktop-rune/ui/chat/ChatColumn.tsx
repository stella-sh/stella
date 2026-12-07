import { Surface, useLook } from "../looks/seams";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { onPhone } from "../shell/phone";
import { PhoneChatColumn } from "./PhoneChatColumn";
import { ConnectorConnectCard } from "@/app/chat/ConnectorConnectCard";
import { SafeguardChatCard } from "@/features/chat/SafeguardChatCard";
import { ComposerNotice } from "@/app/chat/ComposerNotice";
import { ComputerLinkNotice } from "./ComputerLinkNotice";
import { CloudBrowserInterventionCard } from "@/features/cloud/CloudBrowserInterventionCard";
import { CloudConnectorConnectCard } from "@/features/cloud/CloudConnectorConnectCard";
import { UserAskList } from "@/features/user-ask/UserAskList";
import { ConversationEvents } from "@/app/chat/ConversationEvents";
import { MessageReplyContext } from "@/app/chat/message-reply-context";
import { ConversationFocusOverlay } from "@/app/chat/ConversationFocusOverlay";
import { useConversationFocus } from "@/features/chat/services/conversation-focus-store";
import { useChatMessages } from "@/context/use-chat-messages";
import { Composer } from "@/app/chat/Composer";
import { buildInlineWorkingIndicatorProps } from "@/features/chat/working-indicator-state";
import { useReadAloud } from "@/features/voice/services/read-aloud/use-read-aloud";
import { canSubmitDraft, type ChatColumnProps, type ComposerSubmittable } from "@/features/chat/chat-column-types";
import { useOverdueStop } from "@/features/chat/hooks/use-overdue-stop";
import { useAssistantReplyPeek } from "@/features/chat/hooks/use-assistant-reply-peek";
import { useDeferredChatMessages } from "@/features/chat/hooks/use-deferred-chat-messages";
import { useChatScrollFlag, type ChatScrollFlagStore } from "@/features/chat/chat-scroll-flags";
import { useComposerMessage, type ComposerMessageStore } from "@/features/chat/hooks/use-composer-message-state";
import { useT } from "@/shared/i18n";
import { SessionPausedBanner } from "@/global/local-mode/SessionPausedBanner";
import { WaitingMessages } from "@/global/local-mode/WaitingMessages";
import { STARTER_CHIPS_AVAILABLE, StarterChips } from "@/features/welcome/StarterChips";
import { useLookState } from "../looks/store";
import { TryOnRow } from "../looks/TryOnPill";
import { Icon, Icons, withStroke } from "../kit";
import { derive, mix, useTokens } from "../theme";
import { TimelineEndClearanceContext, UnderGlassContext, type LegendContentStyle } from "./ChatTimeline";
import { CHAT_GLIDE } from "./glide";
import { SHELL_TOPBAR_HEIGHT } from "../shell/metrics";
import { chromeGlass, composerGroupGlass, GlassSheen } from "../shell/glass";
import { useFileDrop } from "./use-file-drop";
import { COMPOSER_GAP, COMPOSER_NARROW_W, COMPOSER_PAD_TOP, composerShellMaxW } from "./Composer";
import { reportComposerArea } from "../shell/workspace-stage/viewer-geometry";
import { reportChatColumnEdges } from "../shell/chat-column-edges";
import type { Layout } from "../../host/rune-jsx/props";
import type { HostElement } from "../../host/reconciler";
import type { ChatScrollThumb, ChatScrollThumbHandle } from "./use-chat-scroll-management";
import { useStaticHomeLook } from "./static-home";
import { ComposerStackPeek } from "./ComposerLeadRow";
import { LeftGlassRail } from "../shell/dock/BottomDock";

export type { ChatColumnProps };

const CONTENT_PAD_BOTTOM = 28;
const CHAT_COLUMN_MAX_W = 16 * 50;

// Declared before the content style that reads it: read earlier, it is undefined and the column
// loses its right padding (bubbles touch the window's right edge).
const CHAT_PAD_X = 24;
// The floating left glass rail (16 pt margin + 44 pt collapsed) plus a breathing gap: on narrow
// windows the column's left padding grows so its content never slides under the rail.
const LEFT_RAIL_CLEARANCE = 16 + 44 + 16;

const FULL_CHAT_CONTENT_STYLE: LegendContentStyle = {
  maxWidth: "min(50rem, 100%)",
  marginLeft: "auto",
  marginRight: "auto",
  paddingLeft: CHAT_PAD_X,
  paddingRight: CHAT_PAD_X,
  paddingTop: SHELL_TOPBAR_HEIGHT + 112,
  paddingBottom: CONTENT_PAD_BOTTOM,
};

const reportColumn = (r: Layout) => {
  const w = Math.min(CHAT_COLUMN_MAX_W, r.w);
  const left = r.x + (r.w - w) / 2;
  reportChatColumnEdges({ left, right: left + w });
};

/** Left padding that keeps the column's content clear of the left rail; the plain 24 pt once
 *  the centered column's own margin already clears it. */
const railSafePadLeft = (r: Layout) => {
  const w = Math.min(CHAT_COLUMN_MAX_W, r.w);
  const left = r.x + (r.w - w) / 2;
  return Math.max(CHAT_PAD_X, Math.ceil(LEFT_RAIL_CLEARANCE - left));
};
const COMPOSER_OVERLAP = 12;
const COMPOSER_GROUND_RISE = 8;
const COMPOSER_BOTTOM = 10;
const SCROLL_BUTTON_SIZE = 32;
const SCROLL_BUTTON_BOTTOM = 28;
const SCROLLBAR_W = 10;

type StoreBackedComposerProps = Omit<ComponentProps<typeof Composer>, "message" | "canSubmit"> & { messageStore: ComposerMessageStore; submittable: ComposerSubmittable };

const StoreBackedComposer = memo(function StoreBackedComposer({ messageStore, submittable, ...props }: StoreBackedComposerProps) {
  const message = useComposerMessage(messageStore);
  return <Composer {...props} message={message} canSubmit={canSubmitDraft(submittable, message)} />;
});

const AboveComposerCards = memo(function AboveComposerCards({ conversationId, starters }: { conversationId: string | null; starters: boolean }) {
  const { tryOn, keptAt } = useLookState();
  // Trying looks on takes the starters' place: the pill is what the "Change how Stella looks" chip became.
  const tryingOn = tryOn !== null || keptAt !== null;
  const [lookMenuOpen, setLookMenuOpen] = useState(false);
  // A try-on that ends elsewhere (another window) unmounts the menu without closing it: the next one starts closed.
  useEffect(() => {
    if (!tryOn) setLookMenuOpen(false);
  }, [tryOn]);
  return (
    <col w="full">
      <ComputerLinkNotice conversationId={conversationId} />
      <ConnectorConnectCard conversationId={conversationId} />
      <CloudConnectorConnectCard conversationId={conversationId} />
      <CloudBrowserInterventionCard conversationId={conversationId} />
      <UserAskList conversationId={conversationId} />
      <ComposerNotice conversationId={conversationId} spacious={starters || tryingOn} quietHidden={tryingOn && lookMenuOpen} />
      {tryingOn ? <TryOnRow menuOpen={lookMenuOpen} setMenuOpen={setLookMenuOpen} /> : starters ? <StarterChips conversationId={conversationId} /> : null}
    </col>
  );
});

type ComposerAreaParts = { above: Layout | null; composer: Layout | null };

function useComposerAreaReport() {
  const parts = useRef<ComposerAreaParts>({ above: null, composer: null });
  const lookChat = useRef<{ composerMaxW?: number; composerPadX?: number } | undefined>(undefined);
  lookChat.current = useLook()?.layout?.chat;
  const report = useCallback(() => {
    const area = parts.current;
    const composer = area.composer;
    if (!composer || composer.w <= 0) return reportComposerArea(null);
    const narrow = composer.w < COMPOSER_NARROW_W;
    const width = narrow ? composer.w - 16 : composerShellMaxW(composer.w, lookChat.current?.composerMaxW, lookChat.current?.composerPadX);
    const shellTop = composer.y + COMPOSER_PAD_TOP + COMPOSER_GAP;
    const top = area.above && area.above.h > 0 ? Math.min(area.above.y, shellTop) : shellTop;
    reportComposerArea({ top, left: composer.x + (composer.w - width) / 2, width });
  }, []);
  useEffect(() => () => reportComposerArea(null), []);
  return useMemo(() => {
    const on = (part: keyof ComposerAreaParts) => (r: Layout) => {
      parts.current[part] = r;
      report();
    };
    return { chatAbove: on("above"), chatComposer: on("composer") };
  }, [report]);
}

/** The jump button while the list is away from its end: only this renders as that flips during a scroll. */
const ScrollToBottomSlot = memo(function ScrollToBottomSlot({ flags, hidden, bottom, measure, onPress }: { flags: ChatScrollFlagStore; hidden: boolean; bottom: number; measure?: number; onPress: () => void }) {
  const show = useChatScrollFlag(flags, "showScrollButton");
  return <ScrollToBottomButton shown={show && !hidden} bottom={bottom} measure={measure} onPress={onPress} />;
});

/**
 * The glass button that scrolls to the latest message. It rises out of the composer's glass, pinching
 * off it, and sinks back into it (one glass group, `composerGroupGlass`); under Reduce Transparency
 * it's a solid button that fades. Its holder stays mounted so the button can morph back as it goes.
 */
function ScrollToBottomButton({ shown, onPress, bottom, measure }: { shown: boolean; onPress: () => void; bottom: number; measure?: number }) {
  const t = useT();
  const tokens = useTokens();
  const glass = composerGroupGlass(tokens, true);
  const solid = chromeGlass(tokens).controls;
  return (
    <box absolute={{ bottom: bottom + SCROLL_BUTTON_BOTTOM - COMPOSER_OVERLAP, left: 0, right: measure === undefined ? 0 : undefined }} w={measure === undefined ? undefined : "full"} maxW={measure} raise={2} h={SCROLL_BUTTON_SIZE} center inert={!shown}>
      {shown ? (
        <Surface slot="composer.control" as="box" variant="scroll"
          role="button"
          focusable
          label={t("app.chat.column.scrollToBottom")}
          w={SCROLL_BUTTON_SIZE}
          h={SCROLL_BUTTON_SIZE}
          center
          radius={SCROLL_BUTTON_SIZE / 2}
          fx={glass}
          fill={glass ? undefined : solid.fill}
          border={glass ? undefined : solid.border}
          pressScale={0.95}
          hoverGroup
          focusRing={{ color: tokens.c.ring, width: 2, offset: 0 }}
          onPress={onPress}
          enter={glass ? undefined : "fade"}
          exit={glass ? undefined : "fade"}
        >
          <GlassSheen radius={SCROLL_BUTTON_SIZE / 2} />
          <box hoverColor={tokens.c.textStrong}>
            <Icon icon={withStroke(Icons.stella.ChevronDown, 2.5)} size={16} color={tokens.c.textWeak} />
          </box>
        </Surface>
      ) : null}
    </box>
  );
}

const PAUSED_BANNER_ABS = { left: 0, top: SHELL_TOPBAR_HEIGHT, right: 0 } as const;
const COMPOSER_STACK_ABS_FULL = { left: 0, right: 0, bottom: COMPOSER_BOTTOM } as const;
const COMPOSER_STACK_ABS_START = { left: 0, right: undefined, bottom: COMPOSER_BOTTOM } as const;
const SCROLLBAR_TRACK_ABS = { top: 0, right: 0, bottom: 0 } as const;
const SCROLLBAR_MOTION = { dur: 0.2, bounce: 0 } as const;

/** `.chat-scrollbar`: the overlay thumb the scroll hook drives, draggable, at the layer's right edge.
 *  The thumb follows the scroll through direct updates (`ref.set`), so scrolling costs no commits;
 *  React renders only when it first appears and when hover or drag changes its look. */
const ChatScrollbar = memo(function ChatScrollbar({ bind, onDrag }: { bind: (handle: ChatScrollThumbHandle | null) => void; onDrag: (dy: number, phase: "start" | "move" | "end") => void }) {
  const tokens = useTokens();
  const [shown, setShown] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const thumbEl = useRef<HostElement | null>(null);
  const thumb = useRef<ChatScrollThumb>({ top: 0, height: 0, visible: false });
  const shownRef = useRef(false);
  const wideRef = useRef(false);
  const place = useCallback(() => {
    const t = thumb.current;
    const wide = wideRef.current;
    thumbEl.current?.set({ absolute: { top: t.top, right: wide ? 1 : 2 }, h: t.height, opacity: t.visible || wide ? 1 : 0 });
  }, []);
  useEffect(() => {
    bind((next) => {
      const prev = thumb.current;
      if (prev.top === next.top && prev.height === next.height && prev.visible === next.visible) return;
      thumb.current = next;
      if (next.height > 0 && !shownRef.current) {
        shownRef.current = true;
        setShown(true);
        return;
      }
      place();
    });
    return () => bind(null);
  }, [bind, place]);
  const look = derive(tokens, "chat-scrollbar", (k) => ({ rest: mix(k.c.foreground, 28, "transparent"), active: mix(k.c.foreground, 35, "transparent") }));
  const wide = hovered || dragging;
  wideRef.current = wide;
  useLayoutEffect(place, [place, wide, shown]);
  const t = thumb.current;
  return (
    <box absolute={SCROLLBAR_TRACK_ABS} w={SCROLLBAR_W} raise={15} onHover={setHovered}>
      {shown ? (
        <box
          ref={thumbEl}
          absolute={{ top: t.top, right: wide ? 1 : 2 }}
          w={wide ? 8 : 6}
          h={t.height}
          radius={999}
          fill={dragging ? look.active : look.rest}
          opacity={t.visible || wide ? 1 : 0}
          motion={SCROLLBAR_MOTION}
          cursor={dragging ? "grabbing" : "grab"}
          onDrag={(d) => {
            if (d.phase === "start") setDragging(true);
            if (d.phase === "end") setDragging(false);
            onDrag(d.dy, d.phase);
          }}
        />
      ) : null}
    </box>
  );
});

const DesktopChatColumn = memo(function DesktopChatColumn({ conversation, composer, scroll, composerEntering, conversationId }: ChatColumnProps) {
  useStaticHomeLook(useTokens());
  const focus = useConversationFocus(conversationId);
  // The scroll flags (`scroll.flags`) are read only where they draw something, so scrolling doesn't render this column.
  const { noteManualScroll, scrollToBottom, list, flags } = scroll;
  const bindThumb = scroll.thumbRef as unknown as (handle: ChatScrollThumbHandle | null) => void;

  const dragStartRef = useRef<number | null>(null);
  const handleThumbDrag = useCallback(
    (dy: number, phase: "start" | "move" | "end") => {
      const ref = list.ref.current;
      if (!ref) return;
      const state = ref.getState();
      if (phase === "start") dragStartRef.current = state.scroll;
      if (phase === "end") {
        dragStartRef.current = null;
        return;
      }
      if (dragStartRef.current === null) return;
      noteManualScroll();
      const range = Math.max(1, state.contentLength - state.scrollLength);
      const next = Math.max(0, Math.min(range, dragStartRef.current + (dy / Math.max(1, state.scrollLength)) * range));
      void ref.scrollToOffset({ offset: next, animated: false });
    },
    [list.ref, noteManualScroll],
  );

  // Back at the latest message, the chat lets go of what it read back past its usual window (the
  // store keeps what an open focus view still holds). Read imperatively, so scrolling doesn't render
  // this column.
  // A release the store refused while an older page was loading is asked again whenever that can
  // have changed with the reader still at the end: when this column opens there, when the load ends
  // (its page landing, or timing out), and when new messages arrive; not only on a scroll flag's edge.
  const releaseOlder = conversation.history.releaseOlder;
  useEffect(() => {
    if (!releaseOlder) return;
    if (flags.get().isAtBottom) releaseOlder();
    return flags.subscribe(() => {
      if (flags.get().isAtBottom) releaseOlder();
    });
  }, [flags, releaseOlder]);

  const liveMessages = useChatMessages();
  const loadingOlder = conversation.history.isLoadingOlder;
  useEffect(() => {
    if (!releaseOlder || loadingOlder) return;
    if (flags.get().isAtBottom) releaseOlder();
  }, [flags, releaseOlder, loadingOlder, liveMessages]);
  // The conversation names its views (their storage syncs as `<conversationId>/<slug>`), and where a
  // view's file isn't on this device (the web, a view made in the cloud or elsewhere) it carries its source.
  useEffect(() => {
    globalThis.stella.views?.offerMessages?.(liveMessages, conversationId);
  }, [liveMessages, conversationId]);
  const messages = useDeferredChatMessages(liveMessages, flags, conversationId);
  const assistantReplyPeek = useAssistantReplyPeek({ messages, flags });

  useReadAloud(messages);

  const overdueStop = useOverdueStop({ working: Boolean(conversation.streaming.isStreaming), messageId: conversation.streaming.pendingUserMessageId, stop: composer.onStop });
  const indicatorProps = useMemo(
    () =>
      buildInlineWorkingIndicatorProps({
        isStreaming: Boolean(conversation.streaming.isStreaming),
        isToolActive: Boolean(conversation.streaming.isToolActive),
        answerLanded: Boolean(conversation.streaming.answerLanded),
        turnAfterReply: Boolean(conversation.streaming.turnAfterReply),
        activeToolName: conversation.streaming.activeToolName,
        activeToolCallId: conversation.streaming.activeToolCallId,
        runtimeStatusText: conversation.streaming.runtimeStatusText,
        heldStatusText: conversation.streaming.heldStatusText,
        isCompacting: Boolean(conversation.streaming.isCompacting),
        onStop: overdueStop,
      }),
    [
      conversation.streaming.isStreaming,
      conversation.streaming.isToolActive,
      conversation.streaming.answerLanded,
      conversation.streaming.turnAfterReply,
      conversation.streaming.activeToolName,
      conversation.streaming.activeToolCallId,
      conversation.streaming.runtimeStatusText,
      conversation.streaming.heldStatusText,
      conversation.streaming.isCompacting,
      overdueStop,
    ],
  );
  const composerArea = useComposerAreaReport();
  const [padLeft, setPadLeft] = useState(CHAT_PAD_X);
  const lookLayout = useLook()?.layout;
  const lookChat = lookLayout?.chat;
  const lookChatMaxW = lookChat?.maxW;
  const atStart = lookChat?.align === "start";
  const composerGround = lookChat?.composerGround;
  const railCleared = atStart || lookChat?.railClearance === false;
  const onColumnLayout = useCallback(
    (r: Layout) => {
      reportColumn(r);
      const next = railCleared ? CHAT_PAD_X : railSafePadLeft(r);
      setPadLeft((p) => (p === next ? p : next));
    },
    [railCleared],
  );
  // The rail's clearance is for the floating rail: a look that hides it or draws the places itself has none to clear.
  const startPad = lookLayout?.places || lookLayout?.rail === "hidden" ? CHAT_PAD_X : padLeft;
  const contentStyle = useMemo<LegendContentStyle>(
    () =>
      startPad === CHAT_PAD_X && lookChatMaxW === undefined && !atStart
        ? FULL_CHAT_CONTENT_STYLE
        : { ...FULL_CHAT_CONTENT_STYLE, paddingLeft: startPad, ...(lookChatMaxW === undefined ? null : { maxWidth: lookChatMaxW }), ...(atStart ? { marginLeft: 0 } : null) },
    [atStart, lookChatMaxW, startPad],
  );
  const startMeasure = atStart ? (lookChatMaxW ?? CHAT_COLUMN_MAX_W) : undefined;
  const [composerStackH, setComposerStackH] = useState(64);
  const onComposerStackLayout = useCallback((r: Layout) => {
    setComposerStackH((h) => (Math.abs(h - r.h) < 0.5 ? h : r.h));
  }, []);
  // The composer stack's room at the list's end glides with it (see TimelineEndClearanceContext);
  // only the fixed part stays as viewport padding.
  const endClearance = composerStackH + COMPOSER_BOTTOM + (composerGround ? COMPOSER_GROUND_RISE : -COMPOSER_OVERLAP);
  const { isDragOver, dropHandlers } = useFileDrop({ setChatContext: composer.setChatContext });

  const replyComposerRef = useRef(composer);
  replyComposerRef.current = composer;
  const handleReplyToMessage = useCallback((text: string) => {
    const quoted = text.trim();
    if (!quoted) return;
    const current = replyComposerRef.current;
    current.setSelectedText(quoted);
    current.requestFocus?.();
  }, []);

  const renderComposer = (replyPeek: ComponentProps<typeof Composer>["replyPeek"]) => {
    return (
      <StoreBackedComposer
        messageStore={composer.messageStore}
        setMessage={composer.setMessage}
        chatContext={composer.chatContext}
        setChatContext={composer.setChatContext}
        selectedText={composer.selectedText}
        setSelectedText={composer.setSelectedText}
        isStreaming={conversation.streaming.isStreaming}
        submittable={composer.submittable}
        focusRequestId={composer.focusRequestId}
        conversationId={conversationId}
        onSend={composer.onSend}
        onSendVoice={composer.onSendVoice}
        onStop={composer.onStop}
        isDragOver={isDragOver}
        replyPeek={replyPeek}
      />
    );
  };

  const jumpToBottom = useCallback(() => scrollToBottom("smooth"), [scrollToBottom]);
  // A look that docks the places beside the chat takes the floating rail away.
  const railHidden = useLook()?.layout?.rail === "hidden";
  const { visible: replyPeekVisible, previewText: replyPeekText, dismiss: dismissReplyPeek } = assistantReplyPeek;
  const chatReplyPeek = useMemo(
    () => (replyPeekVisible ? { text: replyPeekText, onJumpToBottom: jumpToBottom, onDismiss: dismissReplyPeek } : null),
    [dismissReplyPeek, jumpToBottom, replyPeekText, replyPeekVisible],
  );

  const extraTail = conversation.extraTail;
  const replying = Boolean(conversation.streaming.isStreaming);
  // The starters stay until the user has said something: history fully read, nothing of theirs in it, nothing on its way.
  const userHasWritten = useMemo(() => liveMessages.some((message) => message.type === "user_message"), [liveMessages]);
  const showStarters =
    STARTER_CHIPS_AVAILABLE &&
    !conversation.history.isInitialLoading &&
    !conversation.history.hasOlderMessages &&
    !userHasWritten &&
    !replying &&
    !conversation.streaming.pendingUserMessageId;
  const chatTail = useMemo(
    () => (
      <>
        {extraTail}
        <SafeguardChatCard conversationId={conversationId} replying={replying} />
        <WaitingMessages conversationId={conversationId} />
      </>
    ),
    [conversationId, extraTail, replying],
  );

  return (
    <row w="full" h="full" grow={1} minW={0} minH={0} align="stretch">
      <row grow={1} minW={0} minH={0} align="stretch">
        <col grow={1} minW={0} minH={0} {...dropHandlers}>
          <col absolute={PAUSED_BANNER_ABS} raise={2}>
            <SessionPausedBanner />
          </col>
          <box grow={1} minH={0} w="full" clip={0} onLayout={onColumnLayout}>
            <box w="full" h="full" hidden={scroll.isOpeningScroll} inert={Boolean(focus)}>
              <MessageReplyContext.Provider value={handleReplyToMessage}>
                <UnderGlassContext.Provider value>
                  <TimelineEndClearanceContext.Provider value={endClearance}>
                    <ConversationEvents
                      messages={messages}
                      conversationId={conversationId}
                      pendingUserMessageId={conversation.streaming.pendingUserMessageId}
                      indicator={indicatorProps}
                      hasOlderMessages={conversation.history.hasOlderMessages}
                      hasNewerMessages={conversation.history.hasNewerMessages}
                      isLoadingOlder={conversation.history.isLoadingOlder}
                      isLoadingHistory={conversation.history.isInitialLoading}
                      onLoadOlder={conversation.history.loadOlder}
                      historyNotice={conversation.history.notice}
                      list={list}
                      className="session-content"
                      contentContainerStyle={contentStyle}
                      estimatedItemSize={140}
                      extraTail={chatTail}
                    />
                  </TimelineEndClearanceContext.Provider>
                </UnderGlassContext.Provider>
              </MessageReplyContext.Provider>
            </box>
            <ConversationFocusOverlay conversationId={conversationId} bottomClearance={composerStackH + COMPOSER_BOTTOM} />
          </box>
          {/* The composer stack (cards, peek, composer) resizes on the timeline's growth spring, so what sits above the composer and the end-clearance row move with its glass in lockstep. */}
          {composerGround ? <box inert absolute={{ left: 0, right: 0, bottom: 0 }} h={composerStackH + COMPOSER_BOTTOM + COMPOSER_GROUND_RISE} raise={2} {...composerGround} /> : null}
          <col absolute={atStart ? COMPOSER_STACK_ABS_START : COMPOSER_STACK_ABS_FULL} w={atStart ? "full" : undefined} maxW={startMeasure} raise={2} motion={CHAT_GLIDE} onLayout={onComposerStackLayout}>
            <col w="full" onLayout={composerArea.chatAbove}>
              <ComposerStackPeek replyPeek={chatReplyPeek} />
              <AboveComposerCards conversationId={conversationId} starters={showStarters} />
            </col>
            <col w="full" onLayout={composerArea.chatComposer} enter={composerEntering ? { opacity: 0, y: 12, dur: 0.6, bounce: 0 } : undefined}>
              {renderComposer(null)}
            </col>
          </col>
          <ScrollToBottomSlot
            flags={flags}
            hidden={assistantReplyPeek.visible || scroll.isOpeningScroll || Boolean(focus)}
            bottom={composerStackH + COMPOSER_BOTTOM}
            measure={startMeasure}
            onPress={jumpToBottom}
          />
        </col>
        <ChatScrollbar bind={bindThumb} onDrag={handleThumbDrag} />
      </row>
      {railHidden ? null : <LeftGlassRail />}
    </row>
  );
});

/** The chat column: master's on the desktop, the phone's own (`PhoneChatColumn`) on a phone. */
export const ChatColumn = memo(function ChatColumn(props: ChatColumnProps) {
  return onPhone() ? <PhoneChatColumn {...props} /> : <DesktopChatColumn {...props} />;
});
