import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps } from "react";
import { CloudConnectorConnectCard, ConnectorConnectCard } from "@/chat/ConnectorConnectCard";
import { SafeguardChatCard } from "@/chat/cards/LimitCards";
import { ComposerNotice } from "./ComposerNotice";
import { ComputerLinkNotice } from "./ComputerLinkNotice";
import { SavedLoginsChatCards } from "./SavedLoginsChatCards";
import { CloudBrowserInterventionCard } from "@/chat/CloudBrowserInterventionCard";
import { UserAskList } from "@/features/user-ask/UserAskList";
import { ConversationEvents } from "@/app/chat/ConversationEvents";
import { MessageReplyContext } from "@/app/chat/message-reply-context";
import { ConversationFocusOverlay } from "@/app/chat/ConversationFocusOverlay";
import { useConversationFocus } from "@/features/chat/services/conversation-focus-store";
import { useChatMessages } from "@/context/use-chat-messages";
import { PhoneComposer as Composer } from "./PhoneComposer";
import { buildInlineWorkingIndicatorProps } from "@/features/chat/working-indicator-state";
import { useReadAloud } from "@/features/voice/services/read-aloud/use-read-aloud";
import { canSubmitDraft, type ChatColumnProps, type ComposerSubmittable } from "@/features/chat/chat-column-types";
import { useOverdueStop } from "@/features/chat/hooks/use-overdue-stop";
import { useOptimisticStop } from "@/features/chat/hooks/use-optimistic-stop";
import { useAssistantReplyPeek } from "@/features/chat/hooks/use-assistant-reply-peek";
import { useDeferredChatMessages } from "@/features/chat/hooks/use-deferred-chat-messages";
import { useChatScrollFlag, type ChatScrollFlagStore } from "@/features/chat/chat-scroll-flags";
import { useComposerMessage, type ComposerMessageStore } from "@/features/chat/hooks/use-composer-message-state";
import { useT } from "@/shared/i18n";
import { SessionPausedBanner } from "@/global/local-mode/SessionPausedBanner";
import { WaitingMessages } from "@/global/local-mode/WaitingMessages";
import { CoveredSurface, Icon, Icons, withStroke } from "../kit";
import { derive, mix, useTokens, fixed, radius } from "../theme";
import { TimelineEndClearanceContext, TimelineTopLiftContext, UnderGlassContext, type LegendContentStyle } from "./ChatTimeline";
import { CHAT_GLIDE } from "./glide";
import { CHAT_TOP_PAD, PHONE_TOPBAR_H, SHELL_TOPBAR_HEIGHT } from "../shell/metrics";
import { isChatCovered, onPhone, PHONE_VIEWER_COMPOSER_RAISE, subscribeChatCovered, notePhoneChatScroll, notePhoneChatTopLift, notePhoneComposerAbove, notePhoneComposerStack, PHONE_COMPOSER_ABOVE_ID, usePhoneComposerRoom, usePhoneLightboxCovers, usePhoneSafeTop, usePhoneViewerCovers } from "../shell/phone";
import { useFileViewer } from "@/features/workspace-display/file-viewer-store";
import { chromeGlass, composerGroupGlass, GlassSheen } from "../shell/glass";
import { useFileDrop } from "./use-file-drop";
import { usePhoneHistoryBound } from "./use-phone-history-bound";
import { COMPOSER_GAP, COMPOSER_NARROW_W, COMPOSER_PAD_TOP, composerShellMaxW } from "./Composer";
import { reportComposerArea } from "../shell/workspace-stage/viewer-geometry";
import { reportChatColumnEdges } from "../shell/chat-column-edges";
import type { Layout } from "../../host/rune-jsx/props";
import type { HostElement } from "../../host/reconciler";
import type { ChatListBinding as RuneChatListBinding, ChatScrollThumb, ChatScrollThumbHandle } from "./use-chat-scroll-management";
import { useStaticHomeLook } from "./static-home";
import { ComposerStackPeek } from "./ComposerLeadRow";
import { PeopleComposer, PeopleTimeline, peopleScrollId, usePeopleConversationId } from "./people-slot";


const CONTENT_PAD_BOTTOM = 28;

const CHAT_COLUMN_MAX_W = 16 * 50;

const FULL_CHAT_CONTENT_STYLE: LegendContentStyle = {
  maxWidth: "min(50rem, 100%)",
  marginLeft: "auto",
  marginRight: "auto",
  paddingLeft: 24,
  paddingRight: 24,
  paddingTop: CHAT_TOP_PAD,
  paddingBottom: CONTENT_PAD_BOTTOM,
};

const reportColumn = (r: Layout) => {
  const w = Math.min(CHAT_COLUMN_MAX_W, r.w);
  const left = r.x + (r.w - w) / 2;
  reportChatColumnEdges({ left, right: left + w });
};
const COMPOSER_OVERLAP = 12;
/** A press that lands on nothing: the phone composer stack's tap shield over the chat. */
const SHIELD_PRESS = () => {};
/**
 * The phone's tap shield over the chat, as the top bar's: a layer under a piece of floating chrome
 * that a tap in its gaps lands on (nothing happens) and a drag from them scrolls the chat
 * (`wheelScrolls`). It sits beside the controls, never around them: a touch lands on what a
 * shield holds as on the chat itself, so while the chat coasts from a flick, a finger on a button
 * inside one would only catch the coast and never press it (Rune's `touch_scroll_coasting`).
 */
function ChatTapShield({ scrollId }: { scrollId: string }) {
  return <box absolute={{ left: 0, right: 0, top: 0, bottom: 0 }} onPress={SHIELD_PRESS} wheelScrolls={scrollId} />;
}
/** How far the phone's replies follow a larger system text size. */
const READING_TEXT_SCALE = 2;
/** How close to its end the chat counts as showing its latest message when the composer grows. */
const KEEP_END_PX = 24;
const COMPOSER_BOTTOM = 10;
const SCROLL_BUTTON_SIZE = 32;
const SCROLL_BUTTON_BOTTOM = 28;
/** The phone's jump button answers a thumb that lands this far around its glass (invisible): 64×56
 *  around the 32 pt circle. Below, it stops 4 pt short of the composer stack (the button floats 16
 *  above it); beside and above it there's only the chat, which a finger that close meant to skip. */
const SCROLL_BUTTON_HIT_X = 16;
const SCROLL_BUTTON_HIT_Y = 12;
const SCROLLBAR_W = 10;

/** `inputHidden` is the Rune composer's own (desktop-ui's, which the types follow, has none). */
type StoreBackedComposerProps = Omit<ComponentProps<typeof Composer>, "message" | "canSubmit"> & { messageStore: ComposerMessageStore; submittable: ComposerSubmittable; inputHidden?: boolean };

const StoreBackedComposer = memo(function StoreBackedComposer({ messageStore, submittable, ...props }: StoreBackedComposerProps) {
  const message = useComposerMessage(messageStore);
  return (
    <Composer {...props} message={message} canSubmit={canSubmitDraft(submittable, message)} />
  );
});

const AboveComposerCards = memo(function AboveComposerCards({ conversationId, flags }: { conversationId: string | null; flags: ChatScrollFlagStore }) {
  // The phone's chat scrolls behind this stack: its quiet line shows only at the chat's end. Over
  // the full-bleed viewer no chat shows behind it, so the line stays (its room is kept either way,
  // and an empty band would open between the viewer's row and the composer).
  const overViewer = Boolean(useFileViewer().fileId);
  const away = useChatScrollFlag(flags, "showScrollButton") && onPhone() && !overViewer;
  // On the phone this column gives way when the stack meets the top of its room (PhoneChatColumn's
  // maxH): the cards that can scroll inside themselves (a secure-input card) shrink, the rest keep their size.
  return (
    <col w="full" shrink minH={0}>
      <ComputerLinkNotice conversationId={conversationId} />
      <SavedLoginsChatCards conversationId={conversationId} />
      <ConnectorConnectCard conversationId={conversationId} />
      <CloudConnectorConnectCard conversationId={conversationId} />
      <CloudBrowserInterventionCard conversationId={conversationId} />
      <UserAskList conversationId={conversationId} />
      <ComposerNotice conversationId={conversationId} quietHidden={away} />
    </col>
  );
});

type ComposerAreaParts = { above: Layout | null; composer: Layout | null };

function useComposerAreaReport() {
  const parts = useRef<ComposerAreaParts>({ above: null, composer: null });
  const report = useCallback(() => {
    const area = parts.current;
    const composer = area.composer;
    if (!composer || composer.w <= 0) return reportComposerArea(null);
    const narrow = composer.w < COMPOSER_NARROW_W;
    const width = narrow ? composer.w - 16 : composerShellMaxW(composer.w);
    const shellTop = composer.y + COMPOSER_PAD_TOP + COMPOSER_GAP;
    const top = area.above && area.above.h > 0 ? Math.min(area.above.y, shellTop) : shellTop;
    reportComposerArea({ top, left: composer.x + (composer.w - width) / 2, width });
  }, []);
  useEffect(() => () => reportComposerArea(null), []);
  return useMemo(() => {
    const on = (part: keyof ComposerAreaParts) => (r: Layout) => {
      if (part === "above" && onPhone()) notePhoneComposerAbove(r.h);
      parts.current[part] = r;
      report();
    };
    return { chatAbove: on("above"), chatComposer: on("composer") };
  }, [report]);
}

/** The jump button while the list is away from its end: only this renders as that flips during a scroll. */
/** Where the button sits: `bottom` points over the chat column's bottom edge, or (`overTop`, the
 *  phone's, inside the composer stack) this far above the stack's top edge, so it rides the stack's
 *  glide frame for frame instead of following its measured height a commit later. */
type ScrollButtonPlace = { bottom: number } | { overTop: number };
const ScrollToBottomSlot = memo(function ScrollToBottomSlot({ flags, hidden, place, onPress, shield }: { flags: ChatScrollFlagStore; hidden: boolean; place: ScrollButtonPlace; onPress: () => void; shield?: string }) {
  const show = useChatScrollFlag(flags, "showScrollButton");
  return <ScrollToBottomButton shown={show && !hidden} place={place} onPress={onPress} shield={shield} />;
});

/**
 * The glass button that scrolls to the latest message. It rises out of the composer's glass, pinching
 * off it, and sinks back into it (one glass group, `composerGroupGlass`); under Reduce Transparency
 * it's a solid button that fades. Its holder stays mounted so the button can morph back as it goes.
 */
function ScrollToBottomButton({ shown, onPress, place, shield }: { shown: boolean; onPress: () => void; place: ScrollButtonPlace; shield?: string }) {
  const t = useT();
  const tokens = useTokens();
  const glass = composerGroupGlass(tokens, true);
  const chrome = chromeGlass(tokens);
  const solid = chrome.controls;
  // Over the phone's plain chat background the bare glass all but vanishes; packages/mobile rings it, lifts it and tints the chevron.
  const phone = onPhone();
  // The holder grows by the hit margin above and below; the glass stays where it was.
  const hitX = phone ? SCROLL_BUTTON_HIT_X : 0;
  const hitY = phone ? SCROLL_BUTTON_HIT_Y : 0;
  // With a hit margin, the whole target is the one button (press, label, focus) and the glass only
  // shows it: a glass pressable of its own would keep a touch that went down on it and lifted just
  // past its edge, and that tap would land nowhere.
  const padded = hitX + hitY > 0;
  const press = {
    role: "button",
    focusable: true,
    label: t("app.chat.column.scrollToBottom"),
    pressScale: 0.95,
    onPress,
  } as const;
  const button = shown ? (
    <box
      {...(padded ? { inert: true } : press)}
      w={SCROLL_BUTTON_SIZE}
      h={SCROLL_BUTTON_SIZE}
      center
      radius={SCROLL_BUTTON_SIZE / 2}
      fx={glass}
      fill={glass ? undefined : solid.fill}
      border={glass ? (phone ? chrome.hairline : undefined) : solid.border}
      shadow={phone ? [2, 6, tokens.dark ? fixed.shade(0.35) : fixed.shade(0.12)] : undefined}
      hoverGroup
      focusRing={padded ? undefined : { color: tokens.c.ring, width: 2, offset: 0 }}
      enter={glass ? undefined : "fade"}
      exit={glass ? undefined : "fade"}
    >
      <GlassSheen radius={SCROLL_BUTTON_SIZE / 2} />
      <box hoverColor={tokens.c.textStrong}>
        <Icon icon={withStroke(Icons.stella.ChevronDown, 2.5)} size={16} color={phone ? tokens.c.primary : tokens.c.textWeak} />
      </box>
    </box>
  ) : null;
  return (
    <box
      absolute={
        "bottom" in place
          ? { bottom: place.bottom + SCROLL_BUTTON_BOTTOM - COMPOSER_OVERLAP - hitY, left: 0, right: 0 }
          : { top: -(place.overTop + SCROLL_BUTTON_BOTTOM - COMPOSER_OVERLAP + SCROLL_BUTTON_SIZE + hitY), left: 0, right: 0 }
      }
      raise={2}
      h={SCROLL_BUTTON_SIZE + hitY * 2}
      center
      inert={!shown}
    >
      {/* The shield keeps the button's own band, as before: the hit margin answers only near the button. */}
      {shown && shield ? (
        <box absolute={{ left: 0, right: 0, top: hitY, bottom: hitY }}>
          <ChatTapShield scrollId={shield} />
        </box>
      ) : null}
      {button && padded ? (
        // Over the shield, like the button, so it presses while the chat still coasts.
        <box {...press} w={SCROLL_BUTTON_SIZE + hitX * 2} h={SCROLL_BUTTON_SIZE + hitY * 2} center>
          {button}
        </box>
      ) : (
        button
      )}
    </box>
  );
}

/** `.chat-scrollbar`: the overlay thumb the scroll hook drives, draggable, at the layer's right edge.
 *  The thumb follows the scroll through direct updates (`ref.set`), so scrolling costs no commits;
 *  React renders only when it first appears and when hover or drag changes its look. */
function ChatScrollbar({ bind, onDrag }: { bind: (handle: ChatScrollThumbHandle | null) => void; onDrag: (dy: number, phase: "start" | "move" | "end") => void }) {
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
    <box absolute={{ top: 0, right: 0, bottom: 0 }} w={SCROLLBAR_W} raise={15} onHover={setHovered}>
      {shown ? (
        <box
          ref={thumbEl}
          absolute={{ top: t.top, right: wide ? 1 : 2 }}
          w={wide ? 8 : 6}
          h={t.height}
          radius={radius.full}
          fill={dragging ? look.active : look.rest}
          opacity={t.visible || wide ? 1 : 0}
          motion={{ dur: 0.2, bounce: 0 }}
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
}

/** UIScrollView's indicator, sized as UIKit sizes it. */
const PHONE_THUMB_W = 3;
const PHONE_THUMB_INSET = 3;
const PHONE_THUMB_MIN = 36;
/** How short a pull past an end squeezes it. */
const PHONE_THUMB_SQUEEZED = 7;
/** It goes soon after the scroll rests, as UIScrollView's does. */
const PHONE_THUMB_HOLD_S = 0.5;
const PHONE_THUMB_FADE = { dur: 0.25, bounce: 0 };

/** A phone's scroll indicator, as UIScrollView's: a thin bar between the top bar and the composer
 *  while the chat scrolls by hand, gone half a second after it rests, squeezed against the end a
 *  pull past it reaches by as much as it overshoots. The engine moves it from the scroll box
 *  itself (`scrollIndicator`), so scrolling sends this nothing; never touched. */
const PhoneScrollIndicator = memo(function PhoneScrollIndicator({ scrollId, bottomInset }: { scrollId: string; bottomInset: number }) {
  const tokens = useTokens();
  const top = usePhoneSafeTop() + PHONE_TOPBAR_H + 4;
  const fill = derive(tokens, "phone-scroll-indicator", (k) => mix(k.c.foreground, 35, "transparent"));
  return (
    <box
      absolute={{ top: 0, right: 0, bottom: 0 }}
      w={PHONE_THUMB_W + PHONE_THUMB_INSET}
      raise={15}
      inert
      scrollIndicator={{ of: scrollId, top, bottom: bottomInset, width: PHONE_THUMB_W, min: PHONE_THUMB_MIN, squeezed: PHONE_THUMB_SQUEEZED, hold: PHONE_THUMB_HOLD_S, fade: PHONE_THUMB_FADE, fill }}
    />
  );
});

/**
 * The phone's chat column (Mobile Rune), kept whole from rune/mobile-p2p when master's desktop column was
 * redesigned (dock, looks, starters, D13 perf): safe-area top, the composer stack riding the keyboard,
 * the full-bleed viewer's composer, saved-logins cards, a bounded history at the end, the engine's
 * scroll indicator and press-through-coast controls. `ChatColumn` (./ChatColumn) hands the phone here.
 */
const PAUSED_BANNER_ABS = { left: 0, top: SHELL_TOPBAR_HEIGHT, right: 0 } as const;
const PHONE_HIDDEN_MOTION = { dur: 0 } as const;
const PHONE_COMPOSER_ABS = { left: 0, right: 0, bottom: 0 } as const;
const DESKTOP_COMPOSER_ABS = { left: 0, right: 0, bottom: COMPOSER_BOTTOM } as const;
const OVER_VIEWER_RAISE = { order: PHONE_VIEWER_COMPOSER_RAISE } as const;
const PHONE_SCROLL_BTN_PLACE = { overTop: 0 } as const;
const COMPOSER_ENTER_ANIM = { opacity: 0, y: 12, dur: 0.6, bounce: 0 } as const;

export const PhoneChatColumn = memo(function PhoneChatColumn({ conversation, composer, scroll, composerEntering, conversationId }: ChatColumnProps) {
  const safeTop = usePhoneSafeTop();
  // The stack never reaches up over the top bar or a docked mini player: past this height the cards
  // above the composer give way (and scroll inside), the composer keeps its size.
  const composerRoom = usePhoneComposerRoom();
  useStaticHomeLook(useTokens());
  const focus = useConversationFocus(conversationId);
  // The scroll flags (`scroll.flags`) are read only where they draw something, so scrolling doesn't render this column.
  const { noteManualScroll, scrollToBottom, list, flags } = scroll;
  // A conversation with people takes the chat's place, under the same bar and over the same composer.
  const people = usePeopleConversationId();
  const stellaScrollId = (list as unknown as RuneChatListBinding).scrollId;
  const chatScrollId = people ? peopleScrollId(people) : stellaScrollId;
  useEffect(() => {
    if (!onPhone()) return undefined;
    notePhoneChatScroll(chatScrollId);
    return () => notePhoneChatScroll(undefined);
  }, [chatScrollId]);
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
  const releaseOlder = conversation.history.releaseOlder;
  useEffect(() => {
    if (!releaseOlder) return;
    return flags.subscribe(() => {
      if (flags.get().isAtBottom) releaseOlder();
    });
  }, [flags, releaseOlder]);
  const liveMessages = useChatMessages();
  usePhoneHistoryBound({
    bound: conversation.history.bound,
    flags,
    list,
    streaming: Boolean(conversation.streaming.isStreaming),
    loadingOlder: conversation.history.isLoadingOlder,
    shown: liveMessages,
  });
  // The conversation names its views (their storage syncs as `<conversationId>/<slug>`), and where a
  // view's file isn't on this device (the web, a view made in the cloud or elsewhere) it carries its source.
  useEffect(() => {
    globalThis.stella.views?.offerMessages?.(liveMessages, conversationId);
  }, [liveMessages, conversationId]);
  // A wheel's scroll keeps the rows it has until it rests. A phone's doesn't wait: its list holds
  // what it shows where it is under a finger and through a fling (earlier messages land above it),
  // as packages/mobile's does.
  const deferredMessages = useDeferredChatMessages(liveMessages, flags, conversationId);
  const messages = onPhone() ? liveMessages : deferredMessages;
  const assistantReplyPeek = useAssistantReplyPeek({ messages, flags });

  useReadAloud(messages);

  const chatReady = messages.length > 0 && !conversation.history.isInitialLoading && !scroll.isOpeningScroll;
  useEffect(() => {
    if (chatReady) (globalThis as { __stellaTrace?: { mark(name: string): void } }).__stellaTrace?.mark("chat.ready");
  }, [chatReady]);
  // Dev trace (STELLA_TRACE=1): the newest message shown, so a launch or a return to the app shows
  // when the latest message reached the screen (each mark gets a `.frame` mark once drawn).
  const tail = messages.at(-1);
  useEffect(() => {
    const trace = (globalThis as { __stellaTrace?: { mark(name: string): void } }).__stellaTrace;
    if (!trace || !tail) return;
    const text = typeof tail.payload?.text === "string" ? tail.payload.text : "";
    trace.mark(`chat.tail ${messages.length} ${text.slice(0, 16).replace(/\s+/g, " ")}`);
  }, [tail?._id]);

  // The desktop stops a turn with Escape from its first moment and adds the square beside the working
  // mark only once a reply runs late. A phone has no Escape: that square is its only Stop, so it's
  // there for as long as the turn runs (a cloud chat's or a paired computer's alike), and steps
  // aside once pressed while the stop is on its way.
  const working = Boolean(conversation.streaming.isStreaming);
  const overdueStop = useOverdueStop({ working, messageId: conversation.streaming.pendingUserMessageId, stop: composer.onStop });
  const phoneStop = useOptimisticStop(working, composer.onStop);
  const turnStop = onPhone() ? (phoneStop.canStop ? phoneStop.requestStop : undefined) : overdueStop;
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
        onStop: turnStop,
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
      turnStop,
    ],
  );
  const composerArea = useComposerAreaReport();
  const [composerStackH, setComposerStackH] = useState(onPhone() ? 0 : 64);
  // The desktop's composer stack floats this far over the window's bottom edge; the phone's sits on its bar.
  const composerBottom = onPhone() ? 0 : COMPOSER_BOTTOM;
  // The composer growing (more lines, the dictation bar, a card above it) while the chat shows its
  // latest message keeps that message above it, as the keyboard rising does: packages/mobile's
  // list pads by the footer's height and stays on its end.
  const stackHRef = useRef(0);
  const keepEndRef = useRef(false);
  const onComposerStackLayout = useCallback(
    (r: Layout) => {
      if (onPhone()) notePhoneComposerStack(r);
      const before = stackHRef.current;
      if (Math.abs(before - r.h) < 0.5) return;
      stackHRef.current = r.h;
      const state = list.ref.current?.getState();
      // A list following its end rides the end-clearance row as it glides (ChatTimeline); one
      // resting just short of it is put there.
      if (before > 0 && r.h > before && state && !flags.get().isFollowingLatest && state.contentLength - state.scrollLength - state.scroll <= KEEP_END_PX) keepEndRef.current = true;
      setComposerStackH(r.h);
    },
    [list.ref, flags],
  );
  useEffect(() => {
    if (!keepEndRef.current) return;
    keepEndRef.current = false;
    scrollToBottom("instant");
  }, [composerStackH, scrollToBottom]);
  // On a phone the list runs up past the status bar's foot to the screen's top edge, so what
  // scrolls up shows behind and between the top bar's floating buttons and only fades away under
  // the status bar itself (PhoneChrome's TopTaper). Its top padding grows by as much, so nothing
  // starts any higher.
  const topLift = onPhone() ? safeTop : 0;
  useLayoutEffect(() => notePhoneChatTopLift(topLift), [topLift]);
  // packages/mobile's chat list sits 12 pt from the screen's sides (CHAT_HORIZONTAL_INSET).
  const contentStyle = useMemo<LegendContentStyle>(
    () => (onPhone() ? { ...FULL_CHAT_CONTENT_STYLE, paddingTop: CHAT_TOP_PAD + topLift, paddingLeft: 12, paddingRight: 12 } : FULL_CHAT_CONTENT_STYLE),
    [topLift],
  );
  // The composer stack's room at the list's end rides the list as its last row and glides on the
  // composer shell's spring (TimelineEndClearanceContext), so as the composer grows or shrinks
  // (more lines, dictation, a card above it) the messages move with its top edge; only the fixed
  // part stays as viewport padding.
  const endClearance = composerStackH + composerBottom - COMPOSER_OVERLAP;
  const { isDragOver, dropHandlers } = useFileDrop({ setChatContext: composer.setChatContext, conversationId });

  const replyComposerRef = useRef(composer);
  replyComposerRef.current = composer;
  const handleReplyToMessage = useCallback((text: string) => {
    const quoted = text.trim();
    if (!quoted) return;
    const current = replyComposerRef.current;
    current.setSelectedText(quoted);
    current.requestFocus?.();
  }, []);

  // The phone has one composer, this one: over a file or view (PhoneFullscreenViewer) it paints
  // above the viewer, so a draft, its attachments and a dictation in progress are the same there.
  // The viewer is a window layer (`fixed`), so the composer is raised over the window's layers
  // where it rests, above the tab bar, keeping its place in the tree.
  // onPhone() is fixed for the process, so the viewer hook runs on every render or on none.
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const overViewer = onPhone() && Boolean(useFileViewer().fileId);
  // Over a viewer opened from another tab only the composer is drawn, not this chat's messages.
  // Nor are they once a viewer opened from the chat has landed and covers them: drawn under it,
  // they cost every frame of a scroll inside the viewer what they cost on their own.
  const tabCovers = useSyncExternalStore(subscribeChatCovered, isChatCovered, isChatCovered);
  // A photo lightbox covers them wherever it was opened, a viewer or the chat itself.
  const lightboxCovers = usePhoneLightboxCovers();
  const timelineAway = ((usePhoneViewerCovers() || tabCovers) && overViewer) || lightboxCovers;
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
  const { visible: replyPeekVisible, previewText: replyPeekText, dismiss: dismissReplyPeek } = assistantReplyPeek;
  const scrollButtonHidden = assistantReplyPeek.visible || overViewer || lightboxCovers || scroll.isOpeningScroll || Boolean(focus) || Boolean(people);
  const chatReplyPeek = useMemo(
    () => (replyPeekVisible ? { text: replyPeekText, onJumpToBottom: jumpToBottom, onDismiss: dismissReplyPeek } : null),
    [dismissReplyPeek, jumpToBottom, replyPeekText, replyPeekVisible],
  );

  const extraTail = conversation.extraTail;
  const replying = Boolean(conversation.streaming.isStreaming);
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
          {/* Pulling a viewer down reveals the chat before it closes. Let it paint, but keep
              the timeline out of gesture targeting until dismissal, without blocking the composer. */}
          <box grow={1} minH={0} w="full" mt={topLift ? -topLift : undefined} clip={0} hidden={timelineAway} inert={overViewer} motion={onPhone() ? PHONE_HIDDEN_MOTION : undefined} textScale={READING_TEXT_SCALE} onLayout={reportColumn}>
            <box w="full" h="full" hidden={scroll.isOpeningScroll || Boolean(people)} inert={Boolean(focus) || Boolean(people)}>
              {/* The hidden welcome and inline Views keep their place, not their animation clocks. */}
              <CoveredSurface covered={Boolean(people)}>
              <MessageReplyContext.Provider value={handleReplyToMessage}>
                <UnderGlassContext.Provider value>
                  <TimelineEndClearanceContext.Provider value={endClearance}>
                  <TimelineTopLiftContext.Provider value={topLift}>
                  <ConversationEvents
                    messages={messages}
                    conversationId={conversationId}
                    pendingUserMessageId={conversation.streaming.pendingUserMessageId}
                    indicator={onPhone() ? indicatorProps : undefined}
                    hasOlderMessages={conversation.history.hasOlderMessages}
                    hasNewerMessages={conversation.history.hasNewerMessages}
                    isLoadingOlder={conversation.history.isLoadingOlder}
                    isLoadingHistory={conversation.history.isInitialLoading}
                    isOpeningHistory={conversation.history.isOpening}
                    onLoadOlder={conversation.history.loadOlder}
                    historyNotice={conversation.history.notice}
                    list={list}
                    className="session-content"
                    contentContainerStyle={contentStyle}
                    estimatedItemSize={140}
                    extraTail={chatTail}
                  />
                  </TimelineTopLiftContext.Provider>
                  </TimelineEndClearanceContext.Provider>
                </UnderGlassContext.Provider>
              </MessageReplyContext.Provider>
              </CoveredSurface>
            </box>
            {/* A focus keeps its panel where it was, under the status bar, not up under the fade. */}
            {topLift && focus ? (
              <box absolute={{ left: 0, top: topLift, right: 0, bottom: 0 }}>
                <ConversationFocusOverlay conversationId={conversationId} />
              </box>
            ) : (
              <ConversationFocusOverlay conversationId={conversationId} />
            )}
            {people ? (
              <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}>
                <PeopleTimeline key={people} conversationId={people} topPad={CHAT_TOP_PAD + topLift} bottomInset={endClearance} />
              </box>
            ) : null}
          </box>
          {/* Two layers. The outer takes no spring on the phone: on an element with `motion`
              every prop change eases on it, the keyboard's per-frame lift too, and the composer
              trailed the keyboard. On the desktop it resizes on the timeline's growth spring, so
              the cards above the composer and the end-clearance row move with its glass in
              lockstep (the phone's shell glides on its own). Over a file or view the stack stays
              where it is in the tree and is raised above the viewer's window layer in place:
              lifting it to the window (`fixed`) would rebuild it on every open and close, its
              glass re-forming, the quiet line fading back in and the native field (and any
              dictation in it) starting over. The page under it pads for the keyboard there
              (PhoneRoot), which carries it up with the viewer's row. */}
          <col
            absolute={onPhone() ? PHONE_COMPOSER_ABS : DESKTOP_COMPOSER_ABS}
            h={onPhone() ? 0 : undefined}
            justify={onPhone() ? "end" : undefined}
            raise={overViewer ? OVER_VIEWER_RAISE : 2}
            motion={onPhone() ? undefined : CHAT_GLIDE}
            onLayout={onPhone() ? undefined : onComposerStackLayout}
          >
          {/* On the phone the outer layer is a zero-height line on the keyboard and the stack
              stands on it, gliding: a frame springs against its parent's top, and a
              content-sized parent pinned by its bottom moves its top the instant the stack
              grows, so the glass's height eased down from a top that had already risen and its
              bottom edge bounced. Against a parent that doesn't move, the stack's top and height
              ease together and its bottom stays on the keyboard. */}
          {/* On the phone a tap shield lies under the stack (`ChatTapShield`): a tap in the gaps
              around the Inbox, the pill and the cards (beside them, under the pill) is almost
              always a finger that missed them, so it lands on nothing, while a drag from there
              still scrolls the chat. Its controls lie over it, not in it, so they press even
              while the chat coasts. Not over a file or view, whose own drags the gaps keep. */}
          <col
            w="full"
            shrink={false}
            maxH={onPhone() && composerRoom !== null ? composerRoom : undefined}
            motion={onPhone() ? CHAT_GLIDE : undefined}
            onLayout={onPhone() ? onComposerStackLayout : undefined}
          >
            {onPhone() && !overViewer ? <ChatTapShield scrollId={chatScrollId} /> : null}
            {onPhone() ? <ScrollToBottomSlot flags={flags} hidden={scrollButtonHidden} place={PHONE_SCROLL_BTN_PLACE} onPress={jumpToBottom} shield={overViewer ? undefined : chatScrollId} /> : null}
            <col id={onPhone() ? PHONE_COMPOSER_ABOVE_ID : undefined} w="full" shrink minH={0} onLayout={composerArea.chatAbove}>
              {people ? null : <ComposerStackPeek replyPeek={chatReplyPeek} />}
              {people ? null : <AboveComposerCards conversationId={conversationId} flags={flags} />}
            </col>
            <col w="full" shrink={false} onLayout={composerArea.chatComposer} enter={composerEntering ? COMPOSER_ENTER_ANIM : undefined}>
              {people ? <PeopleComposer key={people} conversationId={people} /> : renderComposer(null)}
            </col>
          </col>
          </col>
          {onPhone() ? null : <ScrollToBottomSlot flags={flags} hidden={scrollButtonHidden} place={{ bottom: composerStackH + composerBottom }} onPress={jumpToBottom} />}
        </col>
        {onPhone() ? <PhoneScrollIndicator scrollId={chatScrollId} bottomInset={composerStackH} /> : <ChatScrollbar bind={bindThumb} onDrag={handleThumbDrag} />}
      </row>
    </row>
  );
});
