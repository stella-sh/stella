import { Surface, useLook } from "../looks/seams";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type SetStateAction } from "react";
import { ConnectorConnectCard } from "@/chat/ConnectorConnectCard";
import { SafeguardChatCard } from "@/chat/cards/LimitCards";
import { ComposerNotice } from "@/chat/ComposerNotice";
import { ComputerLinkNotice } from "./ComputerLinkNotice";
import { CloudBrowserInterventionCard } from "@/chat/CloudBrowserInterventionCard";
import { CloudConnectorConnectCard } from "@/chat/ConnectorConnectCard";
import { UserAskList } from "@/features/user-ask/UserAskList";
import { ConversationEvents } from "@/app/chat/ConversationEvents";
import { MessageReplyContext } from "@/app/chat/message-reply-context";
import { ConversationFocusOverlay } from "@/chat/ConversationFocusOverlay";
import { useConversationFocus } from "@/features/chat/services/conversation-focus-store";
import { useChatMessages } from "@/context/use-chat-messages";
import { Composer } from "@/chat/Composer";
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
import { parseWelcomeMark } from "@stella/contracts/welcome-message";
import { WelcomeLayoutContext } from "@/features/welcome/welcome-room";
import { chromeGlass, composerGroupGlass, GlassSheen } from "../shell/glass";
import { useFileDrop } from "./use-file-drop";
import { COMPOSER_GAP, COMPOSER_NARROW_W, COMPOSER_PAD_TOP, composerShellMaxW } from "./Composer";
import { reportComposerArea } from "../shell/workspace-stage/viewer-geometry";
import { reportChatColumnEdges } from "../shell/chat-column-edges";
import type { Layout } from "../../host/rune-jsx/props";
import { rune as engine } from "./engine";
import { useStaticHomeLook } from "./static-home";
import { ComposerStackPeek } from "./ComposerLeadRow";
import { ComposerDock, LookPlaces } from "../shell/dock/BottomDock";
import { useMessagesNavValue } from "../features/messages/messages-nav";
import { lastStellaLine, NO_STELLA_LINE, stellaRow } from "../features/messages/stella-row";
import { MessagesMain, MessagesOverlays, MessagesSidebar, useSidePanelOverlays } from "../features/messages/MessagesSurface";
import { MessagesComposer } from "../features/messages/MessagesComposer";
import { messagesOutbox } from "../features/messages/outbox";
import type { ChatContext } from "@/shared/types/desktop";
import { useNeedsProfile } from "../features/messages/profile";
import { SIDE_PANEL_W, useMessagesPanelKind } from "../features/messages/search/panel-store";
import { useSocialAvailable } from "../features/messages/social-source";
import { CallBar } from "../features/calls/CallBar";
import { COMPOSER_STACK_BOTTOM as COMPOSER_BOTTOM } from "../shell/dock/composer-dock-metrics";

export type { ChatColumnProps };

const CONTENT_PAD_BOTTOM = 28;
const CHAT_COLUMN_MAX_W = 16 * 50;

const CHAT_PAD_X = 24;

const FULL_CHAT_CONTENT_STYLE: LegendContentStyle = {
  maxWidth: "min(50rem, 100%)",
  marginLeft: "auto",
  marginRight: "auto",
  paddingLeft: CHAT_PAD_X,
  paddingRight: CHAT_PAD_X,
  paddingTop: SHELL_TOPBAR_HEIGHT + 112,
  paddingBottom: CONTENT_PAD_BOTTOM,
};

// A chat that opens with Stella's welcome starts it right under the top bar, with no empty band above.
const WELCOME_TOP_PAD = SHELL_TOPBAR_HEIGHT + 12;
// The starter chips' row with its margin (before it has been measured), and the room they keep below the welcome.
const STARTERS_MIN_H = 44;
const STARTERS_GAP = 8;

const reportColumn = (r: Layout) => {
  const w = Math.min(CHAT_COLUMN_MAX_W, r.w);
  const left = r.x + (r.w - w) / 2;
  reportChatColumnEdges({ left, right: left + w });
};

const COMPOSER_OVERLAP = 12;
const COMPOSER_GROUND_RISE = 8;
const SCROLL_BUTTON_SIZE = 32;
const SCROLL_BUTTON_BOTTOM = 28;
const SCROLLBAR_W = 10;

type StoreBackedComposerProps = Omit<ComponentProps<typeof Composer>, "message" | "canSubmit"> & { messageStore: ComposerMessageStore; submittable: ComposerSubmittable };

const StoreBackedComposer = memo(function StoreBackedComposer({ messageStore, submittable, ...props }: StoreBackedComposerProps) {
  const message = useComposerMessage(messageStore);
  return <Composer {...props} message={message} canSubmit={canSubmitDraft(submittable, message)} />;
});

const AboveComposerCards = memo(function AboveComposerCards({ conversationId, starters, onStartersHeight }: { conversationId: string | null; starters: boolean; onStartersHeight: (height: number) => void }) {
  const { tryOn, keptAt } = useLookState();
  const tryingOn = tryOn !== null || keptAt !== null;
  const [lookMenuOpen, setLookMenuOpen] = useState(false);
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
      <ComposerNotice conversationId={conversationId} spacious={starters || tryingOn} quietHidden={(tryingOn || starters) && lookMenuOpen} />
      {tryingOn ? <TryOnRow menuOpen={lookMenuOpen} setMenuOpen={setLookMenuOpen} /> : starters ? <StarterChips conversationId={conversationId} menuOpen={lookMenuOpen} setMenuOpen={setLookMenuOpen} onHeight={onStartersHeight} /> : null}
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

const ScrollToBottomSlot = memo(function ScrollToBottomSlot({ flags, hidden, bottom, measure, onPress }: { flags: ChatScrollFlagStore; hidden: boolean; bottom: number; measure?: number; onPress: () => void }) {
  const show = useChatScrollFlag(flags, "showScrollButton");
  return <ScrollToBottomButton shown={show && !hidden} bottom={bottom} measure={measure} onPress={onPress} />;
});

function ScrollToBottomButton({ shown, onPress, bottom, measure }: { shown: boolean; onPress: () => void; bottom: number; measure?: number }) {
  const t = useT();
  const tokens = useTokens();
  const glass = composerGroupGlass(tokens, { grows: true });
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
          shadows={tokens.dark ? undefined : solid.shadows}
          pressScale={0.95}
          hoverGroup
          focusRing={{ color: tokens.c.ring, width: 2, offset: 0 }}
          onPress={onPress}
          enter={glass ? undefined : "fade"}
          exit={glass ? undefined : "fade"}
        >
          <GlassSheen radius={SCROLL_BUTTON_SIZE / 2} />
          <box hoverColor={tokens.c.textStrong}>
            <Icon icon={withStroke(Icons.stella.ChevronDown, 2.5)} size={16} color={tokens.c.textMuted} />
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
const SCROLLBAR_INDICATOR_ABS = { top: 0, right: 2, bottom: 0 } as const;
const SCROLLBAR_MOTION = { dur: 0.2, bounce: 0 } as const;

const ChatScrollbar = memo(function ChatScrollbar({ scrollId, onDrag }: { scrollId: string; onDrag: (dy: number, phase: "start" | "move" | "end") => void }) {
  const tokens = useTokens();
  const [dragging, setDragging] = useState(false);
  const look = derive(tokens, "chat-scrollbar", (k) => ({ rest: mix(k.c.foreground, 28, "transparent"), active: mix(k.c.foreground, 35, "transparent") }));
  const indicator = useMemo(
    () => ({
      of: scrollId,
      top: 0,
      bottom: 0,
      width: 6,
      min: 24,
      squeezed: 10,
      hold: 1.2,
      fade: SCROLLBAR_MOTION,
      fill: dragging ? look.active : look.rest,
    }),
    [scrollId, dragging, look.active, look.rest],
  );
  return (
    <>
      <box absolute={SCROLLBAR_INDICATOR_ABS} w={6} raise={15} inert scrollIndicator={indicator} />
      <box
        absolute={SCROLLBAR_TRACK_ABS}
        w={SCROLLBAR_W}
        raise={16}
        cursor={dragging ? "grabbing" : undefined}
        onDrag={(d) => {
          if (d.phase === "start") setDragging(true);
          if (d.phase === "end") setDragging(false);
          onDrag(d.dy, d.phase);
        }}
      />
    </>
  );
});

export const ChatColumn = memo(function ChatColumn({ conversation, composer, scroll, composerEntering, conversationId }: ChatColumnProps) {
  useStaticHomeLook(useTokens());
  const focus = useConversationFocus(conversationId);
  const { noteManualScroll, scrollToBottom, list, flags } = scroll;

  const dragStartRef = useRef<{ scroll: number; range: number; viewport: number } | null>(null);
  const handleThumbDrag = useCallback(
    (dy: number, phase: "start" | "move" | "end") => {
      const ref = list.ref.current;
      if (!ref) return;
      if (phase === "start") {
        const state = ref.getState();
        dragStartRef.current = {
          scroll: state.scroll,
          range: Math.max(1, state.contentLength - state.scrollLength),
          viewport: Math.max(1, state.scrollLength),
        };
        void engine().scroll.state(list.scrollId).then((live) => {
          if (!live || !dragStartRef.current) return;
          dragStartRef.current = { scroll: live.y, range: Math.max(1, live.maxY), viewport: Math.max(1, live.viewport) };
        }).catch(() => {});
        return;
      }
      if (phase === "end") {
        dragStartRef.current = null;
        return;
      }
      const start = dragStartRef.current;
      if (!start) return;
      noteManualScroll();
      const next = Math.max(0, Math.min(start.range, start.scroll + (dy / start.viewport) * start.range));
      void ref.scrollToOffset({ offset: next, animated: false });
    },
    [list.ref, list.scrollId, noteManualScroll],
  );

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
        lastStep: conversation.streaming.latestCompletedTool,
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
      conversation.streaming.latestCompletedTool,
      conversation.streaming.runtimeStatusText,
      conversation.streaming.heldStatusText,
      conversation.streaming.isCompacting,
      overdueStop,
    ],
  );
  const composerArea = useComposerAreaReport();
  const messagesAvailable = useSocialAvailable();
  const messagesOpen = useMessagesNavValue((nav) => nav.open);
  const messagesConversationId = useMessagesNavValue((nav) => nav.conversationId);
  const peopleShown = messagesAvailable && messagesOpen && !useLook()?.layout?.places;
  const needsProfile = useNeedsProfile();
  const peopleConversationId = peopleShown && !needsProfile ? messagesConversationId : null;
  const messagesPanelKind = useMessagesPanelKind();
  const sidePanelOverlays = useSidePanelOverlays();
  const sidePanelInset = peopleConversationId && messagesPanelKind && !sidePanelOverlays ? SIDE_PANEL_W : 0;
  const lookLayout = useLook()?.layout;
  const lookChat = lookLayout?.chat;
  const lookChatMaxW = lookChat?.maxW;
  const atStart = lookChat?.align === "start";
  const composerGround = lookChat?.composerGround;
  const contentStyle = useMemo<LegendContentStyle>(
    () =>
      lookChatMaxW === undefined && !atStart
        ? FULL_CHAT_CONTENT_STYLE
        : { ...FULL_CHAT_CONTENT_STYLE, ...(lookChatMaxW === undefined ? null : { maxWidth: lookChatMaxW }), ...(atStart ? { marginLeft: 0 } : null) },
    [atStart, lookChatMaxW],
  );
  const startMeasure = atStart ? (lookChatMaxW ?? CHAT_COLUMN_MAX_W) : undefined;
  const [composerStackH, setComposerStackH] = useState(64);
  const onComposerStackLayout = useCallback((r: Layout) => {
    setComposerStackH((h) => (Math.abs(h - r.h) < 0.5 ? h : r.h));
  }, []);
  const endClearance = composerStackH + COMPOSER_BOTTOM + (composerGround ? COMPOSER_GROUND_RISE : -COMPOSER_OVERLAP);
  const [timelineBox, setTimelineBox] = useState<{ top: number; h: number }>({ top: 0, h: 0 });
  const onTimelineLayout = useCallback((r: Layout) => {
    reportColumn(r);
    setTimelineBox((box) => (Math.abs(box.top - r.y) < 0.5 && Math.abs(box.h - r.h) < 0.5 ? box : { top: r.y, h: r.h }));
  }, []);
  const timelineTopRef = useRef(0);
  timelineTopRef.current = timelineBox.top;
  const [welcomeEnd, setWelcomeEnd] = useState<number | null>(null);
  const onWelcomeLayout = useCallback(
    (r: Layout) => {
      const end = r.y + r.h - timelineTopRef.current + (list.ref.current?.getState().scroll ?? 0);
      setWelcomeEnd((prev) => (prev !== null && Math.abs(prev - end) < 2 ? prev : end));
    },
    [list.ref],
  );
  const [startersH, setStartersH] = useState(0);
  const onStartersHeight = useCallback((h: number) => setStartersH((prev) => (Math.abs(prev - h) < 0.5 ? prev : h)), []);
  const composerDropTextRef = useRef<((text: string) => void) | null>(null);
  const onDropText = useCallback((text: string) => composerDropTextRef.current?.(text), []);
  // A drop goes to the composer on screen: the open person's conversation while one is shown, else Stella's.
  const dropSetChatContext = useMemo(
    () => (peopleConversationId ? (next: SetStateAction<ChatContext | null>) => messagesOutbox.setContext(peopleConversationId, next) : composer.setChatContext),
    [peopleConversationId, composer.setChatContext],
  );
  const { isDragOver, dropHandlers } = useFileDrop({ setChatContext: dropSetChatContext, onDropText, disabled: peopleShown && !peopleConversationId });

  const replyComposerRef = useRef(composer);
  replyComposerRef.current = composer;
  const handleReplyToMessage = useCallback((text: string) => {
    const quoted = text.trim();
    if (!quoted) return;
    const current = replyComposerRef.current;
    current.setSelectedText(quoted);
    current.requestFocus?.();
  }, []);

  const ownPlaces = Boolean(lookLayout?.places);
  const composerDock = !ownPlaces && lookLayout?.rail !== "hidden";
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
        dropTextRef={composerDropTextRef}
        replyPeek={replyPeek}
        dockFlags={composerDock ? flags : null}
      />
    );
  };

  const jumpToBottom = useCallback(() => scrollToBottom("smooth"), [scrollToBottom]);
  const { visible: replyPeekVisible, previewText: replyPeekText, dismiss: dismissReplyPeek } = assistantReplyPeek;
  const chatReplyPeek = useMemo(
    () => (replyPeekVisible ? { text: replyPeekText, onJumpToBottom: jumpToBottom, onDismiss: dismissReplyPeek } : null),
    [dismissReplyPeek, jumpToBottom, replyPeekText, replyPeekVisible],
  );

  const extraTail = conversation.extraTail;
  const replying = Boolean(conversation.streaming.isStreaming);
  const stellaLine = useMemo(() => (messagesAvailable ? lastStellaLine(messages) : NO_STELLA_LINE), [messages, messagesAvailable]);
  const seenReply = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!messagesAvailable) return;
    if (seenReply.current === undefined || !peopleShown) seenReply.current = stellaLine.replyId;
    let unread = 0;
    if (stellaLine.replyId && stellaLine.replyId !== seenReply.current) {
      for (let i = messages.length - 1; i >= 0 && messages[i]!._id !== seenReply.current; i -= 1) if (messages[i]!.type === "assistant_message") unread += 1;
    }
    stellaRow.set({ text: stellaLine.text, mine: stellaLine.mine, working: replying, unread });
  }, [messages, messagesAvailable, peopleShown, replying, stellaLine]);
  const welcome = !conversation.history.hasOlderMessages ? parseWelcomeMark((liveMessages[0]?.payload?.metadata as { welcome?: unknown } | undefined)?.welcome) : null;
  const opensWithWelcome = Boolean(welcome);
  const timelineStyle = useMemo<LegendContentStyle>(() => (opensWithWelcome ? { ...contentStyle, paddingTop: WELCOME_TOP_PAD } : contentStyle), [contentStyle, opensWithWelcome]);
  const userHasWritten = useMemo(() => liveMessages.some((message) => message.type === "user_message"), [liveMessages]);
  const startersWanted =
    STARTER_CHIPS_AVAILABLE &&
    !conversation.history.isInitialLoading &&
    !conversation.history.hasOlderMessages &&
    !userHasWritten &&
    !replying &&
    !conversation.streaming.pendingUserMessageId;
  const startersRoomTop = timelineBox.h - COMPOSER_BOTTOM - (composerStackH - startersH) - Math.max(startersH, STARTERS_MIN_H);
  const startersFit = !opensWithWelcome || welcomeEnd === null || timelineBox.h <= 0 || welcomeEnd + STARTERS_GAP <= startersRoomTop;
  const showStarters = startersWanted && (!welcome?.guide || startersFit);
  const compact = opensWithWelcome && !welcome?.guide && !startersFit;
  const welcomeLayout = useMemo(() => ({ onLayout: onWelcomeLayout, compact }), [onWelcomeLayout, compact]);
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
    <row w="full" h="full" grow={1} minW={0} minH={0} align="stretch" inputScope={`conversation:${conversationId ?? ""}`}>
      {ownPlaces || !messagesAvailable ? null : <MessagesSidebar />}
      <row grow={1} minW={0} minH={0} align="stretch">
        <col grow={1} minW={0} minH={0} {...dropHandlers}>
          <col absolute={PAUSED_BANNER_ABS} raise={2}>
            <SessionPausedBanner />
          </col>
          <box grow={1} minH={0} w="full" clip={0} onLayout={onTimelineLayout}>
            <box w="full" h="full" hidden={scroll.isOpeningScroll || peopleShown} inert={Boolean(focus) || peopleShown}>
              <WelcomeLayoutContext.Provider value={welcomeLayout}>
              <MessageReplyContext.Provider value={handleReplyToMessage}>
                <UnderGlassContext.Provider value>
                  <TimelineEndClearanceContext.Provider value={endClearance}>
                    <ConversationEvents
                      messages={messages}
                      conversationId={conversationId}
                      runningPromptIds={conversation.streaming.runningPromptIds}
                      pendingUserMessageId={conversation.streaming.pendingUserMessageId}
                      indicator={indicatorProps}
                      hasOlderMessages={conversation.history.hasOlderMessages}
                      hasNewerMessages={conversation.history.hasNewerMessages}
                      isLoadingOlder={conversation.history.isLoadingOlder}
                      isLoadingHistory={conversation.history.isInitialLoading}
                      isOpeningHistory={conversation.history.isOpening}
                      onLoadOlder={conversation.history.loadOlder}
                      historyNotice={conversation.history.notice}
                      list={list}
                      className="session-content"
                      contentContainerStyle={timelineStyle}
                      estimatedItemSize={140}
                      extraTail={chatTail}
                    />
                  </TimelineEndClearanceContext.Provider>
                </UnderGlassContext.Provider>
              </MessageReplyContext.Provider>
              </WelcomeLayoutContext.Provider>
            </box>
            <ConversationFocusOverlay conversationId={conversationId} bottomClearance={composerStackH + COMPOSER_BOTTOM} />
            {peopleShown ? (
              <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}>
                <MessagesMain bottomInset={endClearance} />
              </box>
            ) : null}
          </box>
          {/* The composer stack (cards, peek, composer) resizes on the timeline's growth spring, so what sits above the composer and the end-clearance row move with its glass in lockstep. */}
          {composerGround ? <box inert absolute={{ left: 0, right: 0, bottom: 0 }} h={composerStackH + COMPOSER_BOTTOM + COMPOSER_GROUND_RISE} raise={2} {...composerGround} /> : null}
          <col absolute={atStart ? COMPOSER_STACK_ABS_START : COMPOSER_STACK_ABS_FULL} w={atStart ? "full" : undefined} maxW={startMeasure} pr={sidePanelInset} raise={2} motion={CHAT_GLIDE} onLayout={onComposerStackLayout}>
            <col w="full" onLayout={composerArea.chatAbove}>
              {peopleShown ? null : <ComposerStackPeek replyPeek={chatReplyPeek} />}
              {peopleShown ? null : <AboveComposerCards conversationId={conversationId} starters={showStarters} onStartersHeight={onStartersHeight} />}
              <CallBar onScreen={peopleConversationId} />
            </col>
            <col w="full" onLayout={composerArea.chatComposer} enter={composerEntering ? { opacity: 0, y: 12, dur: 0.6, bounce: 0 } : undefined}>
              {peopleShown ? (peopleConversationId ? <MessagesComposer key={peopleConversationId} conversationId={peopleConversationId} isDragOver={isDragOver} dropTextRef={composerDropTextRef} /> : null) : renderComposer(null)}
            </col>
            {composerDock ? (
              <col w="full" enter={composerEntering ? { opacity: 0, y: 12, dur: 0.6, bounce: 0 } : undefined}>
                <ComposerDock />
              </col>
            ) : null}
          </col>
          <ScrollToBottomSlot
            flags={flags}
            hidden={assistantReplyPeek.visible || scroll.isOpeningScroll || Boolean(focus) || peopleShown}
            bottom={composerStackH + COMPOSER_BOTTOM}
            measure={startMeasure}
            onPress={jumpToBottom}
          />
        </col>
        <ChatScrollbar scrollId={list.scrollId} onDrag={handleThumbDrag} />
      </row>
      {ownPlaces ? <LookPlaces /> : null}
      <MessagesOverlays />
    </row>
  );
});
