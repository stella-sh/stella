import { LookEmptyChat } from "../looks/LookRuntime";
import { createContext, memo, useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChatVariantContext, type ChatVariant } from "./chat-text";
import { chatFit } from "./chat-at-end";
import { onPhone } from "../shell/phone";
import type { ChatListBinding } from "./use-chat-scroll-management";
import { useChatScrollFlag, type ChatScrollFlagStore } from "@/features/chat/chat-scroll-flags";
import type { BoxProps, Layout } from "../rune";
import { buildChatTimelineItems, type ChatTimelineItem } from "@/features/chat/lib/chat-timeline-items";
import { eventRowEqual } from "@/features/chat/lib/row-equality";
import { timestampHeaders } from "@/features/chat/lib/message-time-labels";
import type { EventRowViewModel } from "@/features/chat/conversation-row-types";
import { shownAgentLabelIds } from "@/features/chat/lib/assistant-row-content";
import { extractFileLinkTargets } from "@stella/contracts/local-file-links";
import { replyAttachmentPlacement } from "@stella/contracts/reply-attachments";
import { useConversationUserAskRecords } from "@/features/user-ask/user-ask-store";
import { createReplyHandoffController, ReplyHandoffContext } from "@/app/chat/reply-handoff";
import { useT } from "@/shared/i18n";
import { Icon, Icons, withStroke } from "../kit";
import { fontSize, radius, useTokens } from "../theme";
import { ChatTimeDivider } from "./ChatTimeDivider";
import { InlineWorkingIndicator, type InlineIndicatorPhase, type InlineWorkingIndicatorMountProps } from "./InlineWorkingIndicator";
import { ASSISTANT_RUN_GAP, AssistantMessageRow, UserMessageRow, rowViewPayloads } from "./MessageRow";
import { UserAskRecordCard } from "./UserAskRecordCard";
import { panelSurface } from "./surfaces";
import { isViewFile } from "../views/ViewTabContent";
import { viewLiveKey } from "@stella/views/paths";
import { ChatColumnWidthContext, ChatRowIndexContext, ChatRowLastContext, ChatRowVisibilityContext, createColumnWidthStore, createRowVisibilityStore } from "./row-visibility";
import { hasPendingContextMenu } from "./context-menu";
import { minimizedTray } from "../shell/dock/minimized-tray-store";
import { CHAT_GLIDE } from "./glide";
import { SHELL_TOPBAR_HEIGHT } from "../shell/metrics";

type LegendSummedPadding = "padding" | "paddingTop" | "paddingRight" | "paddingBottom" | "paddingLeft";

export type LegendContentStyle = Omit<
  CSSProperties,
  LegendSummedPadding | "paddingBlock" | "paddingBlockStart" | "paddingBlockEnd" | "paddingInline" | "paddingInlineStart" | "paddingInlineEnd"
> &
  Partial<Record<LegendSummedPadding, number>>;

type ChatTimelineProps = {
  rows: EventRowViewModel[];
  conversationId?: string | null;
  hasOlderEvents?: boolean;
  isLoadingOlder?: boolean;
  isLoadingHistory?: boolean;
  /** Asks for the page before the oldest record held. */
  onLoadOlder?: () => boolean | void | Promise<boolean>;
  emptyState?: ReactNode;
  extraTail?: ReactNode;
  /** Why the history stops where it does (the conversation's start, or as far back as it can load), shown at its top. */
  historyNotice?: string | null;
  indicator?: InlineWorkingIndicatorMountProps;
  list?: ChatListBinding;
  recycleItems?: boolean;
  alignItemsAtEnd?: boolean;
  estimatedItemSize?: number;
  className?: string;
  contentContainerStyle?: LegendContentStyle;
  /** The sidebar look (`.chat-conversation-surface--sidebar`); unset inherits ChatVariantContext. */
  variant?: ChatVariant;
  /** When rows last landed settled (a reopen's catch-up, a reconnect's sync): on a phone they appear in place. */
  settledLandingAt?: number;
};

/** The timeline's scroll box, pinned to the end while the list follows the latest message. Following
 *  flips as the user scrolls, and only this box renders with it: its content is the timeline's last element. */
const FollowingScrollBox = memo(function FollowingScrollBox({ flags, hold, ...box }: BoxProps & { id?: string; children?: ReactNode; flags: ChatScrollFlagStore | undefined; hold: boolean }) {
  const follow = useChatScrollFlag(flags, "isFollowingLatest", true);
  // `hold` lets go of the end in the very commit a catch-up lands, before following can catch it.
  return <col {...box} stickBottom={follow && !hold} />;
});

/**
 * desktop-ui lays a new or longer message out whole at once and only the pinned scroll eases after it
 * (use-chat-scroll-management's follow). Rows still ease their height so the pinned viewport glides,
 * but draw whole, unclipped and unfeathered, so a message never reads as growing open.
 */
// Rows (and the composer end-clearance row) ease on the spring the composer shell shares.
const MESSAGE_GROWTH = { ...CHAT_GLIDE, edge: "none", clip: false } as const;

/** The timeline runs under floating glass chrome at both ends, so it shows there instead of fading out. */
export const UnderGlassContext = createContext(false);

/**
 * Room the list keeps clear at its end for chrome floating over it (the docked composer stack).
 * It rides the list as its last row instead of viewport padding, so as the composer grows or
 * shrinks the row's height glides on the growth spring and the pinned viewport follows it: the
 * messages ease up with the composer instead of jumping to the new end.
 */
export const TimelineEndClearanceContext = createContext(0);

/**
 * How far a phone's main chat list runs up past the status bar's foot, to the screen's top edge
 * under its fade (PhoneChatColumn): what is measured from the list's top (following a new reply)
 * adds it back, so it still stops under the top bar.
 */
export const TimelineTopLiftContext = createContext(0);

/** The end-clearance row: only it reads the clearance, so a composer resize re-renders nothing else. */
const EndClearanceRow = memo(function EndClearanceRow() {
  const clearance = Math.max(0, Math.round(useContext(TimelineEndClearanceContext)));
  return <box id={END_CLEARANCE_ROW_KEY} w="full" h={clearance} arrivesWhole inert />;
});

/** The cards under the last message (usage limit, safeguard, waiting messages) ride the list as its
 *  last row: the pinned viewport follows the rows' eased heights only, so anything below them in
 *  layout would pull it straight to the final end. */
const TAIL_ROW_KEY = "chat-row:chat-timeline:tail";
const END_CLEARANCE_ROW_KEY = "chat-row:chat-timeline:end-clearance";

export const CHAT_DRAW_DISTANCE_COLD_PX = 300;
export const CHAT_DRAW_DISTANCE_WARM_PX = 1_200;

/** How much of the message before shows above one that came in unseen, where following stops. */
const UNSEEN_PEEK = 56;
/** Rows from the end that a list pinned there surely builds (the engine keeps at least 32). */
const PINNED_REACH_ROWS = 24;
/** How long the list rests at its end, with nothing still arriving, before what came in counts as read. */
const HOLD_RELEASE_MS = 900;
/**
 * packages/mobile `useChatScroll`: on a phone, following a new reply stops with its top 56 pt under
 * the 42 pt top bar.
 */
const PHONE_REPLY_TOP = 42 + 56;
/**
 * How long after a settled landing a phone's rows keep still heights. Caught-up messages land in
 * one commit at their full height, so the pinned end moves once instead of gliding with each row.
 */
const SETTLED_LANDING_MS = 600;
/**
 * packages/mobile ChatPane: every list row ends 10 pt above the next (MESSAGE_LIST_GAP), an
 * assistant row pads 2 pt above and below its bubble (ASSISTANT_ROW_PAD_VERTICAL), and the
 * working indicator's tail starts 2 pt down (chatTail). The phone's chat is tighter than the
 * desktop's on purpose.
 */
const PHONE_ROW_GAP = 10;
const PHONE_ASSISTANT_PAD = 2;
const phonePad = (item: ChatTimelineItem): number =>
  item.type === "working-indicator" || (item.type === "message" && item.row.kind === "assistant") ? PHONE_ASSISTANT_PAD : 0;
const ROW_GAP = 20;
const USER_RUN_GAP = 8;
const CARD_RUN_GAP = 8;
const EXTRA_TAIL_GAP = 14;
const CONTENT_MAX_W = 800;
const SESSION_TOP_FADE = 24;
const SESSION_END_FADE_STOPS: [number, number][] = [
  [0.4, 0.86],
  [0.72, 0.62],
  [1, 0.4],
];

const isCardRow = (row: EventRowViewModel): boolean =>
  row.kind === "assistant" &&
  row.text.trim().length === 0 &&
  Boolean(row.resourcePayload || row.viewPayloads?.length || row.sourceDiffPayloads?.length || row.inlineImagePayloads?.length || row.officePreviewRef || row.backgroundWork);

const hasReplyPreview = (row: EventRowViewModel): boolean => row.kind === "assistant" && Boolean(row.replyRefs?.some((ref) => ref.kind === "message") || shownAgentLabelIds(row).length);

const gapAfterRow = (current: EventRowViewModel, next: EventRowViewModel | undefined): number => {
  if (!next) return ROW_GAP;
  if (hasReplyPreview(next)) return ROW_GAP;
  if (isCardRow(current) && isCardRow(next)) return CARD_RUN_GAP;
  if (current.kind === "assistant" && next.kind === "assistant") return ASSISTANT_RUN_GAP;
  if (current.kind === "user" && next.kind === "user") return USER_RUN_GAP;
  return ROW_GAP;
};

/** An answered question card sits on the assistant's side, so it keeps the assistant's tight run
 *  gap to an assistant message or another card beside it; a user bubble still gets the turn gap. */
const gapAfterItem = (current: ChatTimelineItem, next: ChatTimelineItem): number => {
  const nextRow = next.type === "message" ? next.row : undefined;
  if (current.type === "message") {
    if (next.type === "ask-record") return current.row.kind === "assistant" ? ASSISTANT_RUN_GAP : ROW_GAP;
    return gapAfterRow(current.row, nextRow);
  }
  if (next.type === "ask-record") return ASSISTANT_RUN_GAP;
  return nextRow?.kind === "assistant" && !hasReplyPreview(nextRow) ? ASSISTANT_RUN_GAP : ROW_GAP;
};

type TimelineListItem = ChatTimelineItem & { gapAfter: number; timeHeaderMs?: number };
type TimelineMessageItem = Extract<TimelineListItem, { type: "message" }>;

/** What a chat's list knows of its messages: their ids in order, and those that came in unseen. */
type UnseenState = { conversationId: string | null | undefined; known: string[]; unseen: Set<string> };

/**
 * The first message of what came in unseen at the end of the list, or null. What a chat opens with
 * is where the reader is, and an earlier page loading above isn't arriving: only messages after the
 * newest one already known count, and only while the list follows its end (one reading higher up
 * finds them behind the jump button, as ever) or already holds at what came in. A page that replaces
 * the window (a jump to the latest from deep in the history) is where the reader went, not an
 * arrival. One sent from here takes the reader down with it, so everything is seen. A row
 * re-identified (a pending one replaced by its stored copy) leaves as its new id comes: what an
 * update that drops a row brings is that row again, unseen only if it was.
 */
const nextUnseen = (state: UnseenState, messages: readonly TimelineMessageItem[], following: boolean, replacing: boolean): string | null => {
  const ids = new Set(messages.map((item) => item.id));
  const known = new Set(state.known);
  let newestKnown = -1;
  messages.forEach((item, index) => {
    if (known.has(item.id)) newestKnown = index;
  });
  if (replacing || (newestKnown < 0 && messages.length > 0)) {
    state.unseen.clear();
    state.known = messages.map((item) => item.id);
    return null;
  }
  // Rows trimmed off the top of the window (before the oldest it still holds) aren't dropped.
  const firstKept = state.known.findIndex((id) => ids.has(id));
  let dropped = false;
  let droppedUnseen = false;
  state.known.forEach((id, index) => {
    if (ids.has(id) || firstKept < 0 || index < firstKept) return;
    dropped = true;
    if (state.unseen.has(id)) droppedUnseen = true;
  });
  const fresh = messages.slice(newestKnown + 1);
  const sentHere = messages.some((item) => item.row.kind === "user" && item.row.arrivedAt !== undefined && (state.unseen.has(item.id) || !known.has(item.id)));
  if (sentHere) state.unseen.clear();
  else if ((following || state.unseen.size > 0) && (!dropped || droppedUnseen)) for (const item of fresh) state.unseen.add(item.id);
  for (const id of state.unseen) if (!ids.has(id)) state.unseen.delete(id);
  state.known = messages.map((item) => item.id);
  let first: string | null = null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const id = messages[index]!.id;
    if (!state.unseen.has(id)) break;
    first = id;
  }
  return first;
};

const mediaLinksCache = new WeakMap<EventRowViewModel, boolean>();
const hasMediaLinksForRow = (row: EventRowViewModel): boolean => {
  const cached = mediaLinksCache.get(row);
  if (cached !== undefined) return cached;
  const text = row.text;
  const result = text.includes("](") && text.trim().length > 0 && extractFileLinkTargets(text).some((target) => replyAttachmentPlacement(target) === "media");
  mediaLinksCache.set(row, result);
  return result;
};

const EMPTY_STRING_MAP: ReadonlyMap<string, string> = new Map();

const px = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

/** `contentContainerStyle`'s numeric paddings, as LegendList sums them. */
const contentPadding = (style: LegendContentStyle | undefined) => {
  const all = px(style?.padding) ?? 0;
  return {
    pt: (px(style?.paddingTop) ?? 0) + all,
    pr: (px(style?.paddingRight) ?? 0) + all,
    pb: (px(style?.paddingBottom) ?? 0) + all,
    pl: (px(style?.paddingLeft) ?? 0) + all,
  };
};

/** `min(50rem, 100%)` and friends: the chat column's cap, or none. */
const contentMaxWidth = (style: LegendContentStyle | undefined): number | undefined => {
  const value = style?.maxWidth;
  if (typeof value === "number") return value;
  if (typeof value === "string" && /50rem/.test(value)) return CONTENT_MAX_W;
  return undefined;
};

function HistoryStatus() {
  const tokens = useTokens();
  const surface = panelSurface(tokens);
  return (
    <row w="full" justify="center" pb={ROW_GAP}>
      <box role="status" py={8 + 1} px={12 + 1} radius={radius.full} gradient={surface.gradient} border={surface.border} shadows={surface.shadows}>
        <text size={fontSize.sm} lineHeight={fontSize.sm} color={tokens.c.textWeak}>
          Loading earlier messages...
        </text>
      </box>
    </row>
  );
}

function HistoryEnd({ text: notice }: { text: string }) {
  const tokens = useTokens();
  return (
    <row w="full" justify="center" px={12} pb={ROW_GAP}>
      <text role="status" size={fontSize.sm} color={tokens.c.textWeaker} textAlign="center">
        {notice}
      </text>
    </row>
  );
}

function WorkingIndicatorRow({ indicator, onVacated }: { indicator: InlineWorkingIndicatorMountProps; onVacated: (vacated: boolean) => void }) {
  const [phase, setPhase] = useState<InlineIndicatorPhase>("shown");
  useEffect(() => onVacated(phase === "vacated"), [onVacated, phase]);
  const vacated = phase === "vacated";
  return (
    <box w="full" pt={vacated || phase === "leaving" || onPhone() ? 0 : 4} h={vacated ? 0 : undefined} clip={vacated ? 0 : undefined} motion={phase === "leaving" ? { dur: 0.22, bounce: 0 } : undefined}>
      <InlineWorkingIndicator {...indicator} onPhase={setPhase} />
    </box>
  );
}

type TimelineRowProps = {
  item: TimelineListItem;
  conversationId: string | null | undefined;
  latestMedia: boolean;
  liveViews: string;
  indicator: InlineWorkingIndicatorMountProps | undefined;
  onVacated: (vacated: boolean) => void;
  /** Where following the latest stops on this row (`followStop`): it is the first that came in unseen. */
  followStop: number | undefined;
  /** Where this row lies in the window, while the list glides to it (`onLayout`). */
  onPlaced: ((r: Layout) => void) | undefined;
  /** The row's list key (`useContinuousKeys`): on a phone a sent message keeps its cell when it is re-identified. */
  rowKey: string;
};

const sameItem = (a: TimelineListItem, b: TimelineListItem) => {
  if (a === b) return true;
  if (a.id !== b.id || a.type !== b.type || a.gapAfter !== b.gapAfter || a.timeHeaderMs !== b.timeHeaderMs) return false;
  if (a.type === "message" && b.type === "message") return eventRowEqual(a.row, b.row);
  if (a.type === "ask-record" && b.type === "ask-record") return a.record === b.record;
  return true;
};

/**
 * One timeline entry. The list rebuilds its items whenever any row changes (every streamed chunk),
 * so each entry compares its own row and renders only when that row changed.
 *
 * A message the person just sent rides the list at its full height at once, but its row's height
 * glides open from nothing on the growth spring while the pinned viewport follows, so the bubble,
 * whole and popping in from the first frame, rises out from behind the composer as the chat scrolls
 * up to make room for it, as iMessage's does. It paints in the list's own layer like every other row,
 * so the composer stack (its notice row and glass, `raise={2}` in `ChatColumn`) always draws over it,
 * wherever the list is scrolled: never lift it above them, or a send from a little above the latest,
 * whose row lands under the composer while the list glides down to it, draws over the glass.
 */
const TimelineRow = memo(
  function TimelineRow({ item, conversationId, latestMedia, liveViews, indicator, onVacated, followStop, onPlaced, rowKey }: TimelineRowProps) {
    const leaving = item.type === "message" && item.row.kind === "user" && item.row.voice === "leaving";
    const rising = useSentRowRising(item.type === "message" && item.row.kind === "user" && onPhone() ? item.row.arrivedAt : undefined);
    return (
      <col
        id={`chat-row:${rowKey}`}
        w="full"
        arrivesWhole={item.type === "message"}
        followStop={followStop}
        onLayout={onPlaced}
        // The phone's sent bubble rises up over its composer (see `useSentRowRising`).
        raise={rising || undefined}
        // A sent dictation with nothing to send closes its row on the growth spring as its bubble
        // fades (`voiceSends`), so the chat settles back before the row goes.
        h={leaving ? 0 : undefined}
      >
        {item.type === "ask-record" ? (
          <UserAskRecordCard record={item.record} />
        ) : item.type === "working-indicator" ? (
          indicator ? <WorkingIndicatorRow indicator={indicator} onVacated={onVacated} /> : null
        ) : (
          <>
            {item.timeHeaderMs === undefined ? null : <ChatTimeDivider timestampMs={item.timeHeaderMs} />}
            <box w="full">
              {item.row.kind === "user" ? (
                <UserMessageRow row={item.row} />
              ) : (
                <AssistantMessageRow row={item.row} conversationId={conversationId} latestMedia={latestMedia} liveViews={liveViews} />
              )}
            </box>
          </>
        )}
        {item.gapAfter > 0 ? <box h={item.gapAfter} /> : null}
      </col>
    );
  },
  (a, b) =>
    a.conversationId === b.conversationId &&
    a.latestMedia === b.latestMedia &&
    a.liveViews === b.liveViews &&
    a.indicator === b.indicator &&
    a.onVacated === b.onVacated &&
    a.followStop === b.followStop &&
    a.onPlaced === b.onPlaced &&
    a.rowKey === b.rowKey &&
    sameItem(a.item, b.item),
);

/**
 * On a phone, a message the person just sent paints above the composer's activity row and glass
 * for its rise (`raise`): its row glides open while the pinned viewport follows, so the bubble
 * slides up over the composer into its place, as iMessage's does, and drops back into the list's
 * own layer once there. (The desktop keeps every row in the list's layer: its composer stack
 * always draws over the chat, see TimelineRow.)
 */
const SENT_ROW_RISE_MS = 1_200;

/** True from a sent row's arrival until its row has glided open (`SENT_ROW_RISE_MS`). */
function useSentRowRising(arrivedAt: number | undefined): boolean {
  const [, recheck] = useState(0);
  const until = arrivedAt === undefined ? 0 : arrivedAt + SENT_ROW_RISE_MS;
  const rising = performance.now() < until;
  useEffect(() => {
    if (!rising) return;
    const timer = setTimeout(() => recheck((n) => n + 1), Math.max(0, until - performance.now()) + 16);
    return () => clearTimeout(timer);
  }, [rising, until]);
  return rising;
}

/** True from a settled landing until its rows have laid out still (a phone's catch-up). */
function useSettledLanding(at: number | undefined): boolean {
  const [, setEnded] = useState(0);
  const settling = at !== undefined && performance.now() - at < SETTLED_LANDING_MS;
  useEffect(() => {
    if (!settling || at === undefined) return;
    const timer = setTimeout(() => setEnded((n) => n + 1), Math.max(0, at + SETTLED_LANDING_MS - performance.now()) + 16);
    return () => clearTimeout(timer);
  }, [settling, at]);
  return settling;
}

type KeyState = { keys: Map<string, string>; sent: Map<string, { key: string; text: string }> };
const NO_KEYS: ReadonlyMap<string, string> = new Map();

/**
 * A phone's list keys that survive a sent message being re-identified. The bubble shows under a
 * local id the moment it is sent, then comes back from the runtime under the id it was accepted
 * as; keyed by id, its cell would be rebuilt there (the old one leaving as the new one enters, a
 * second bubble for a moment). A user row that appears in the same update another with the same
 * text leaves takes over that row's key, so the bubble lands once. Off the phone, rows key by id.
 */
function useContinuousKeys(items: readonly TimelineListItem[], enabled: boolean): ReadonlyMap<string, string> {
  const stateRef = useRef<KeyState>({ keys: new Map(), sent: new Map() });
  return useMemo(() => {
    if (!enabled) return NO_KEYS;
    const previous = stateRef.current;
    const present = new Set(items.map((item) => item.id));
    const left = new Map<string, string>();
    for (const [id, row] of previous.sent) if (!present.has(id)) left.set(row.text, row.key);
    const next: KeyState = { keys: new Map(), sent: new Map() };
    for (const item of items) {
      let key = previous.keys.get(item.id);
      const sent = item.type === "message" && item.row.kind === "user" ? item.row : null;
      if (key === undefined && sent) {
        key = left.get(sent.text);
        if (key !== undefined) left.delete(sent.text);
      }
      key ??= item.id;
      next.keys.set(item.id, key);
      if (sent) next.sent.set(item.id, { key, text: sent.text });
    }
    stateRef.current = next;
    return next.keys;
  }, [enabled, items]);
}

/** `next` is `prev` with older rows added in front (pure prepend or sliding-window trim off the end). */
const isOlderPage = (prev: readonly EventRowViewModel[], next: readonly EventRowViewModel[]) => {
  if (prev.length === 0 || next.length === 0) return false;
  const firstPrevId = prev[0]!.id;
  let shift = -1;
  for (let i = 1; i < next.length; i += 1) {
    if (next[i]!.id === firstPrevId) {
      shift = i;
      break;
    }
  }
  if (shift <= 0) return false;
  const overlap = Math.min(prev.length, next.length - shift);
  if (overlap <= 0) return false;
  for (let index = 0; index < overlap; index += 1) {
    if (next[shift + index]!.id !== prev[index]!.id) return false;
  }
  return true;
};

/** `next` is `prev` shifted forward by a bulk newer history page (scrolling back down after paging up). */
const isBulkNewerPage = (prev: readonly EventRowViewModel[], next: readonly EventRowViewModel[]) => {
  if (prev.length < 16 || next.length < 16) return false;
  const firstNextId = next[0]!.id;
  let shift = -1;
  for (let i = 16; i < prev.length; i += 1) {
    if (prev[i]!.id === firstNextId) {
      shift = i;
      break;
    }
  }
  if (shift < 16) return false;
  const overlap = Math.min(next.length, prev.length - shift);
  if (overlap <= 0) return false;
  for (let index = 0; index < overlap; index += 1) {
    if (prev[shift + index]!.id !== next[index]!.id) return false;
  }
  return true;
};

/**
 * A conversation's first draw holds its newest rows: enough to fill the window before the rest of the page.
 * Rows are counted until they hold more text than a tall window shows, so a few long replies stop it early.
 */
const FIRST_DRAW_ROWS = 12;
const FIRST_DRAW_CHARS = 4000;
const NO_ROWS: EventRowViewModel[] = [];

const firstDrawCount = (rows: readonly EventRowViewModel[]) => {
  let chars = 0;
  let count = 0;
  while (count < rows.length && count < FIRST_DRAW_ROWS && chars < FIRST_DRAW_CHARS) {
    chars += rows[rows.length - 1 - count]!.text.length;
    count += 1;
  }
  return count;
};

/**
 * The rows to draw. Mounting a page of rows at once (markdown, tables, code for every reply) is one long task
 * that holds every keystroke and frame behind it: the first page at launch or on opening a conversation, and a
 * page of older history while scrolling up. Such pages are drawn from a deferred copy instead: React renders
 * them as a transition, in slices that yield to input and frames, and commits them whole. A conversation's
 * first draw shows its newest rows at once meanwhile; an older page keeps the rows already shown. Every other
 * change (a new message, a streamed chunk) draws at once.
 */
function useShownRows(rows: EventRowViewModel[], conversationId: string | null | undefined) {
  const deferred = useDeferredValue(rows, NO_ROWS);
  const shown = useRef<{ rows: EventRowViewModel[]; conversationId: string | null | undefined; filling: boolean; olderPending: boolean }>({
    rows: NO_ROWS,
    conversationId,
    filling: false,
    olderPending: false,
  });
  const previous = shown.current;
  const fresh = previous.rows.length === 0 || previous.conversationId !== conversationId;
  let next = rows;
  let filling = false;
  let olderPending = false;
  if (deferred !== rows) {
    const first = fresh ? firstDrawCount(rows) : rows.length;
    if (first < rows.length) {
      next = rows.slice(-first);
      filling = true;
    } else if (!fresh && isOlderPage(previous.rows, rows)) {
      next = previous.rows;
      filling = previous.filling;
      olderPending = !filling;
    } else if (!fresh && isBulkNewerPage(previous.rows, rows)) {
      next = previous.rows;
      filling = previous.filling;
    }
  }
  useEffect(() => {
    shown.current = { rows: next, conversationId, filling, olderPending };
  });
  const pending = next !== rows;
  return { rows: next, pending, olderPending };
}

/** How soon a refused history request is made again while the chat is short. */
const SEEK_HISTORY_RETRY_MS = 1_000;

export const ChatTimeline = memo(function ChatTimeline({
  rows: incomingRows,
  conversationId,
  hasOlderEvents,
  isLoadingOlder,
  isLoadingHistory,
  onLoadOlder,
  emptyState,
  extraTail,
  historyNotice,
  indicator,
  list,
  alignItemsAtEnd = false,
  estimatedItemSize = 120,
  contentContainerStyle,
  variant,
  settledLandingAt,
}: ChatTimelineProps) {
  const t = useT();
  const phone = onPhone();
  const settling = useSettledLanding(phone ? settledLandingAt : undefined);
  const tokens = useTokens();
  const { rows, pending, olderPending } = useShownRows(incomingRows, conversationId);
  const [replyHandoffController] = useState(createReplyHandoffController);
  const askRecords = useConversationUserAskRecords(conversationId);
  const [indicatorVacated, setIndicatorVacated] = useState(false);
  const [tailFilled, setTailFilled] = useState(false);
  const tailPulledUp = Boolean(indicator && indicatorVacated && extraTail);
  const prevListItemsRef = useRef<Map<string, TimelineListItem>>(new Map());
  const listItems = useMemo<TimelineListItem[]>(() => {
    const items = buildChatTimelineItems({
      rows,
      includeWorkingIndicator: Boolean(indicator),
      askRecords,
      // The first draw holds only the newest rows, and a page of history may be on its way.
      olderHidden: Boolean(hasOlderEvents) || pending,
    });
    const messageEntries: Array<{ id: string; timestampMs?: number }> = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (item.type === "message") messageEntries.push({ id: item.id, timestampMs: item.row.timestampMs });
    }
    const timeHeaders = timestampHeaders(messageEntries);
    const prevById = prevListItemsRef.current;
    const nextById = new Map<string, TimelineListItem>();
    const out = items.map((item, index): TimelineListItem => {
      const next = items[index + 1];
      const timeHeaderMs = item.type === "message" ? timeHeaders.get(item.id) : undefined;
      let gapAfter = 0;
      if (next && item.type !== "working-indicator") {
        const gap = phone ? phonePad(item) + PHONE_ROW_GAP + phonePad(next) : gapAfterItem(item, next);
        gapAfter = tailPulledUp && next.type === "working-indicator" ? Math.max(0, gap - EXTRA_TAIL_GAP) : gap;
      }
      const prev = prevById.get(item.id);
      if (
        prev &&
        prev.type === item.type &&
        prev.gapAfter === gapAfter &&
        prev.timeHeaderMs === timeHeaderMs &&
        (item.type !== "message" || (prev.type === "message" && prev.row === item.row)) &&
        (item.type !== "ask-record" || (prev.type === "ask-record" && prev.record === item.record))
      ) {
        nextById.set(item.id, prev);
        return prev;
      }
      const created: TimelineListItem = item.type === "message" ? { ...item, gapAfter, timeHeaderMs } : { ...item, gapAfter };
      nextById.set(item.id, created);
      return created;
    });
    prevListItemsRef.current = nextById;
    return out;
  }, [askRecords, hasOlderEvents, indicator, pending, phone, rows, tailPulledUp]);
  const rowKeys = useContinuousKeys(listItems, phone);
  const lastMessageId = rows.length > 0 ? rows[rows.length - 1]!.id : null;
  const latestMediaRowId = useMemo(() => {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (row?.kind === "assistant" && hasMediaLinksForRow(row)) return row.id;
    }
    return null;
  }, [rows]);
  // A view lives in one card, in the newest reply that made or changed it; older replies keep a chip.
  // A reply can make several views: it holds the live card of each it was the newest to touch.
  const liveViewsByRow = useMemo<ReadonlyMap<string, string>>(() => {
    let byRow: Map<string, string> | null = null;
    let seen: Set<string> | null = null;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (row?.kind !== "assistant" || (!row.viewPayloads?.length && row.resourcePayload?.kind !== "canvas-html")) continue;
      const payloads = rowViewPayloads(row);
      if (payloads.length === 0) continue;
      let live: string[] | null = null;
      for (const payload of payloads) {
        if (payload.kind !== "canvas-html" || payload.driveBacked || !isViewFile(payload.filePath)) continue;
        // One view, wherever its copy lives (this desktop's file, the cloud's Drive copy).
        const key = viewLiveKey(payload.filePath);
        seen ??= new Set();
        if (seen.has(key)) continue;
        seen.add(key);
        live ??= [];
        live.push(payload.filePath);
      }
      if (live) {
        byRow ??= new Map();
        byRow.set(row.id, live.join("\n"));
      }
    }
    return byRow ?? EMPTY_STRING_MAP;
  }, [rows]);
  const tailUserRowId = useMemo(() => {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (row?.kind === "assistant") return null;
      if (row?.kind === "user") return row.id;
    }
    return null;
  }, [rows]);
  useEffect(() => {
    if (tailUserRowId) replyHandoffController.userMessageSent();
  }, [replyHandoffController, tailUserRowId]);

  // Following the latest stops with the top of what came in unseen (a reply, a task's report, what a
  // reconnect caught up on) under the top bar, a little of the message before it still showing, when
  // it is taller than the list: a long one reads from its start, not from its end. Short ones fit and
  // the list follows their end as before; the person's own sends are never held. Several landing
  // together stop at the first one's top, and one growing after it appears (a reply streaming in)
  // stays held where it stopped. The engine stops at the last row marked, and a marked row the reader
  // already scrolled past would stop following altogether, so exactly one row is marked, the first
  // unseen one, until the list has rested at its end with nothing still arriving: read to its end, it
  // lets go, so a composer growing under the last lines keeps them in view.
  const replying = Boolean(indicator && !indicator.exitImmediately);
  const unseenRef = useRef<UnseenState | null>(null);
  const [seenAt, setSeenAt] = useState(0);
  const scrollFlags = list?.flags;
  const jumpingToLatest = list?.jumpingToLatest;
  /** Set while `unseenId` runs (render): a phone's window replaced with no jump, whose kept place the effect below lets go of. */
  const replacedRef = useRef(false);
  const unseenId = useMemo(() => {
    const messages = listItems.filter((item): item is TimelineMessageItem => item.type === "message");
    const state = unseenRef.current;
    if (!state || state.conversationId !== conversationId || state.known.length === 0) {
      unseenRef.current = { conversationId, known: messages.map((item) => item.id), unseen: new Set() };
      return null;
    }
    // A page that replaces the window with no jump (the app came back after its journal window
    // passed, a reconnect) is the chat reopened: a place a phone's list kept since the app went
    // away, among rows that are gone, is let go (`letGoOfPlace`, below).
    if (phone && messages.length > 0 && !(jumpingToLatest?.current ?? false)) {
      const known = new Set(state.known);
      if (!messages.some((item) => known.has(item.id))) replacedRef.current = true;
    }
    return nextUnseen(state, messages, scrollFlags?.get().isFollowingLatest ?? true, jumpingToLatest?.current ?? false);
    // `seenAt` is read through `unseenRef`: the list read to its end marks everything seen.
  }, [conversationId, jumpingToLatest, listItems, phone, scrollFlags, seenAt]);
  // A window replaced under a phone's list that kept its place has nothing left to keep it at.
  const letGoOfPlace = list?.letGoOfPlace;
  useLayoutEffect(() => {
    if (!replacedRef.current) return;
    replacedRef.current = false;
    letGoOfPlace?.();
  });
  // The working indicator's row taking room in the list or giving it up (`indicatorRoom`): mounted,
  // or back from vacated (a phone keeps the row and only collapses it between turns). A phone keeping
  // its place since the app went away makes room for it, as a list following its end does.
  const indicatorRoom = list?.indicatorRoom;
  const showsIndicatorRoom = Boolean(indicator) && !indicatorVacated;
  const hadRoomRef = useRef(showsIndicatorRoom);
  useEffect(() => {
    const had = hadRoomRef.current;
    hadRoomRef.current = showsIndicatorRoom;
    if (showsIndicatorRoom !== had) indicatorRoom?.(showsIndicatorRoom);
  }, [indicatorRoom, showsIndicatorRoom]);
  const listRef = list?.ref;
  const followEnd = list?.followEnd;
  const engineAtBottom = list?.atBottom;
  useEffect(() => {
    if (!unseenId || replying || !scrollFlags || !engineAtBottom) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // The engine's own word that the list shows its end (a reply growing under a stopped offset
    // isn't), and only while the window shows: a hidden one still reads as wherever it was.
    const atEnd = () => document.visibilityState !== "hidden" && engineAtBottom.get() && !scrollFlags.get().isUserScrolling;
    const look = () => {
      if (atEnd()) {
        timer ??= setTimeout(() => {
          timer = null;
          if (!atEnd()) return;
          unseenRef.current?.unseen.clear();
          setSeenAt(performance.now());
          // Stopped there, the list no longer follows its end: it does again, read to it.
          followEnd?.();
        }, HOLD_RELEASE_MS);
      } else if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    look();
    const unsubscribe = scrollFlags.subscribe(look);
    const unsubscribeBottom = engineAtBottom.subscribe(look);
    document.addEventListener("visibilitychange", look);
    return () => {
      unsubscribe();
      unsubscribeBottom();
      document.removeEventListener("visibilitychange", look);
      if (timer !== null) clearTimeout(timer);
    };
  }, [engineAtBottom, followEnd, replying, scrollFlags, unseenId]);
  const unseenHeld = list?.unseenHeld;
  useEffect(() => {
    if (unseenHeld) unseenHeld.current = unseenId !== null;
  }, [unseenHeld, unseenId]);
  // The reader took the list back (scrolled by hand, jumped): what came in is theirs to read, seen.
  const released = list?.released;
  useEffect(
    () =>
      released?.subscribe(() => {
        unseenRef.current?.unseen.clear();
        setSeenAt(performance.now());
      }),
    [released],
  );

  // The engine builds only the rows near the end of a list pinned there, so a catch-up longer than
  // that (a reconnect after many messages) would follow past its first row unstopped, onto its last.
  // Then the list lets go of the end first, keeping the rows it shows until the engine has it at
  // rest: let go in the same commit the rows land, the engine still windows them as pinned to the new
  // end (dropping the rows in view and building the end's). Unpinned, the new rows land just below
  // where the reader was, at their full height (growth off: a few dozen rows gliding open at once pile
  // up over the composer), and the list glides the first of them under the top bar once laid out.
  const [landed, setLanded] = useState<string | null>(null);
  const landedRef = useRef<string | null>(null);
  // Decided once, while the list still follows: letting go of the end then stops it following.
  const landingRef = useRef<string | null>(null);
  const landingId = (() => {
    if (!unseenId || landed === unseenId) return null;
    if (landingRef.current === unseenId) return unseenId;
    if (!scrollFlags?.get().isFollowingLatest) return null;
    const index = listItems.findIndex((item) => item.id === unseenId);
    return index >= 0 && listItems.length - index > PINNED_REACH_ROWS ? unseenId : null;
  })();
  useLayoutEffect(() => {
    landingRef.current = landingId;
  }, [landingId]);
  const glideTo = list?.glideTo;
  const [admitted, setAdmitted] = useState<string | null>(null);
  const deferRows = landingId !== null && admitted !== landingId;
  const shownRef = useRef(listItems);
  const shownItems = deferRows ? shownRef.current : listItems;
  // Page on projected rows, not raw journal entries or a scroll gesture. A lone
  // schedule card still needs history. Continue even across entirely silent pages.
  // Row count is only a first estimate. On a tall display, or with compact
  // rows, the entire list may still fit. That list can't fire a scroll edge.
  const [visiblePrefix, setVisiblePrefix] = useState(0);
  const allRowsInView = shownItems.length > 0 && visiblePrefix >= shownItems.length;
  const seekingVisibleHistory = (incomingRows.length < 16 || allRowsInView) &&
    Boolean(hasOlderEvents) && Boolean(onLoadOlder) && !historyNotice;
  const [seekRetry, setSeekRetry] = useState(0);
  useEffect(() => {
    if (!seekingVisibleHistory || isLoadingOlder || !onLoadOlder) return;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let live = true;
    // Refused for now (the socket's history budget, a cached window not yet confirmed): asked again shortly.
    const again = () => {
      if (live) retry = setTimeout(() => setSeekRetry((n) => n + 1), SEEK_HISTORY_RETRY_MS);
    };
    void Promise.resolve(onLoadOlder()).then(
      (started) => {
        if (started === false) again();
      },
      again,
    );
    return () => {
      live = false;
      if (retry) clearTimeout(retry);
    };
  }, [isLoadingOlder, onLoadOlder, seekRetry, seekingVisibleHistory]);
  useLayoutEffect(() => {
    shownRef.current = shownItems;
  }, [shownItems]);
  const restAtEnd = list?.restAtEnd;
  useEffect(() => {
    if (!deferRows || !landingId || !restAtEnd) return;
    let live = true;
    const admit = () => {
      if (live) setAdmitted(landingId);
    };
    restAtEnd().then(admit, admit);
    return () => {
      live = false;
    };
  }, [deferRows, landingId, restAtEnd]);
  const viewportTopRef = useRef(0);

  const laidOutRef = useRef(false);
  const reportedRef = useRef<{ dataKey: string | undefined; onReady: (() => void) | undefined } | null>(null);
  const onReady = list?.onReady;
  const dataKey = list?.dataKey;
  const markReady = useCallback(() => {
    const reported = reportedRef.current;
    if (!laidOutRef.current || (reported && reported.dataKey === dataKey && reported.onReady === onReady)) return;
    reportedRef.current = { dataKey, onReady };
    onReady?.();
  }, [dataKey, onReady]);
  useEffect(markReady, [markReady]);
  const padding = useMemo(() => contentPadding(contentContainerStyle), [contentContainerStyle]);
  const underGlass = useContext(UnderGlassContext);
  const contextVariant = useContext(ChatVariantContext);
  const surfaceVariant = variant ?? contextVariant;
  const maxW = contentMaxWidth(contentContainerStyle);
  const scrollId = list?.scrollId;
  // Under the floating top bar (as far as the list's own top padding reaches), and a little of the
  // message before; a phone's, under its 42 pt top bar as packages/mobile's does.
  const topLift = useContext(TimelineTopLiftContext);
  const unseenStop = phone ? PHONE_REPLY_TOP + topLift : Math.min(padding.pt, SHELL_TOPBAR_HEIGHT) + UNSEEN_PEEK;
  const onLandingPlaced = useCallback(
    (r: Layout) => {
      if (!landingId || landedRef.current === landingId || !glideTo || !listRef?.current) return;
      landedRef.current = landingId;
      setLanded(landingId);
      glideTo(listRef.current.getState().scroll + r.y - viewportTopRef.current - unseenStop);
    },
    [landingId, listRef, glideTo, unseenStop],
  );

  const rowVisibility = useMemo(() => createRowVisibilityStore(), []);
  const columnWidthStore = useMemo(() => createColumnWidthStore(), []);
  // The rows in view by element key, for a phone noting its place (`rowsInView`): the list's
  // children by index, as `onVisibleRows` counts them.
  const inViewRef = useRef<{ first: number; last: number } | null>(null);
  const onVisibleRows = useCallback(
    (r: { first: number; last: number; end: number }) => {
      setVisiblePrefix(r.first === 0 && r.end > 0 ? r.last + 1 : 0);
      if (r.end <= r.first) return;
      inViewRef.current = { first: r.first, last: r.last };
      rowVisibility.update(r.first, r.last);
    },
    [rowVisibility],
  );
  const shownKeysRef = useRef<readonly TimelineListItem[]>(shownItems);
  shownKeysRef.current = shownItems;
  const rowKeysRef = useRef(rowKeys);
  rowKeysRef.current = rowKeys;
  const rowsInView = list?.rowsInView;
  useEffect(() => {
    if (!rowsInView || !phone) return;
    rowsInView.current = () => {
      const range = inViewRef.current;
      if (!range) return [];
      return shownKeysRef.current.slice(range.first, range.last + 1).map((item) => `chat-row:${rowKeysRef.current.get(item.id) ?? item.id}`);
    };
    return () => {
      rowsInView.current = null;
    };
  }, [phone, rowsInView]);
  // The main chat's empty space under its last message (`chatFit`), which a phone's keyboard takes first.
  const fitsPhone = phone && surfaceVariant !== "sidebar";
  const onFitViewport = useCallback((r: { h: number }) => {
    chatFit.view = r.h;
  }, []);
  // An empty chat (the fallback) is all empty space: no content under the keyboard.
  const onFitEmpty = useCallback((r: { h: number }) => {
    chatFit.view = r.h;
    chatFit.content = 0;
  }, []);
  const onFitContent = useCallback(
    (r: { h: number }) => {
      chatFit.content = r.h + padding.pt + padding.pb;
    },
    [padding.pb, padding.pt],
  );

  const onTailSize = useCallback((r: { h: number }) => setTailFilled(r.h > 0), []);
  const tail = extraTail ? (
    <col w="full" gap={6} mt={!tailPulledUp && tailFilled ? EXTRA_TAIL_GAP : 0} onSize={onTailSize}>
      {extraTail}
    </col>
  ) : null;
  // The padded column the rows sit in, centred unless its style pins it to the start. Its width cap holds its padding, as the DOM's
  // border-box `max-width` does, so the rows keep their width once the padding moves to the viewport.
  const columnMaxW = maxW === undefined ? undefined : Math.max(0, maxW - padding.pl - padding.pr);
  const columnSelfAlign = contentContainerStyle?.marginLeft === 0 ? "start" : "center";
  const column = useMemo(
    () => ({ w: "full" as const, maxW: columnMaxW, selfAlign: columnSelfAlign as "start" | "center" }),
    [columnMaxW, columnSelfAlign],
  );
  const scrollFade = useMemo(
    () =>
      underGlass
        ? undefined
        : { top: { size: SESSION_TOP_FADE, linear: true as const }, ...(padding.pb > 0 ? { bottom: { size: padding.pb, stops: SESSION_END_FADE_STOPS } } : {}) },
    [padding.pb, underGlass],
  );

  const onEmptyCanvasContextMenu = useCallback(() => {
    if (surfaceVariant === "sidebar") return;
    setTimeout(() => {
      if (hasPendingContextMenu()) return;
      minimizedTray.toggleLast();
    }, 0);
  }, [surfaceVariant]);

  const onFallbackLayout = useCallback(() => {
    laidOutRef.current = true;
    markReady();
  }, [markReady]);

  const onViewportLayout = useCallback(
    (r: Layout) => {
      viewportTopRef.current = r.y;
      const innerW = Math.max(0, r.w - padding.pl - padding.pr);
      const colW = columnMaxW !== undefined ? Math.min(innerW, columnMaxW) : innerW;
      if (colW > 0) columnWidthStore.update(colW);
      laidOutRef.current = true;
      markReady();
    },
    [columnMaxW, columnWidthStore, markReady, padding.pl, padding.pr],
  );

  const fallback = (children: ReactNode, status?: { role: "status"; label: string }) => (
    <col
      id={scrollId}
      w="full"
      h="full"
      gap={surfaceVariant === "sidebar" ? 8 : 20}
      pt={32 + topLift}
      justify="center"
      align="center"
      {...status}
      onContextMenu={onEmptyCanvasContextMenu}
      onLayout={onFallbackLayout}
      onSize={fitsPhone ? onFitEmpty : undefined}
    >
      {children}
    </col>
  );

  const viewport = (children: ReactNode) => (
    <FollowingScrollBox
      flags={list?.flags}
      hold={landingId !== null}
      id={scrollId}
      w="full"
      h="full"
      scrollY
      selectionGroup
      scrollFade={scrollFade}
      onScroll={list?.onScroll}
      onAtBottom={list?.onAtBottom}
      onContextMenu={onEmptyCanvasContextMenu}
      onLayout={onViewportLayout}
      onSize={fitsPhone ? onFitViewport : undefined}
      {...padding}
    >
      {alignItemsAtEnd ? <box grow={1} minH={0} /> : null}
      {children}
    </FollowingScrollBox>
  );

  if ((isLoadingHistory || (isLoadingOlder && hasOlderEvents) || seekingVisibleHistory) && rows.length === 0) {
    return fallback(
      <Icon icon={withStroke(Icons.stella.LoaderCircle, 2)} size={18} color={tokens.c.textWeak} spin={0.8} />,
      { role: "status", label: t("app.chat.timeline.loadingConversation") },
    );
  }

  if (rows.length === 0) {
    return fallback(
      <>
        {askRecords.length > 0
          ? (
              <col w="full" align="center" gap={ASSISTANT_RUN_GAP}>
                {askRecords.map((record) => (
                  <UserAskRecordCard key={record.id} record={record} />
                ))}
              </col>
            )
          : (emptyState ??
            (historyNotice ? (
              <text py={40} px={20} size={fontSize.md} color={tokens.c.textWeaker} textAlign="center">
                {historyNotice}
              </text>
            ) : (
              <LookEmptyChat>
                <text py={40} px={20} size={fontSize.md} color={tokens.c.textWeaker} textAlign="center">
                  {t("app.chat.timeline.empty")}
                </text>
              </LookEmptyChat>
            )))}
        {tail}
      </>,
    );
  }

  const timeline = (
    <ReplyHandoffContext.Provider value={replyHandoffController}>
      <ChatRowVisibilityContext.Provider value={rowVisibility}>
        <ChatColumnWidthContext.Provider value={columnWidthStore}>
          {viewport(
            <>
              {/* A phone's earlier messages land above what it shows without a word, as packages/mobile's do. */}
              {((isLoadingOlder && hasOlderEvents) || olderPending) && !phone ? (
                <col {...column}>
                  <HistoryStatus />
                </col>
              ) : historyNotice ? (
                <col {...column}>
                  <HistoryEnd text={historyNotice} />
                </col>
              ) : null}
              <list
                {...column}
                estimate={estimatedItemSize}
                growth={landingId !== null || settling ? false : MESSAGE_GROWTH}
                onVisibleRows={onVisibleRows}
                onSize={fitsPhone ? onFitContent : undefined}
              >
                {/* Keep the row index outside the memoized content. Any nested View (a card or a fenced
                    widget in reply text) can then pause offscreen without redrawing ordinary rows. */}
                {shownItems.map((item, index) => (
                  <ChatRowIndexContext.Provider key={rowKeys.get(item.id) ?? item.id} value={index}>
                    <ChatRowLastContext.Provider value={item.type === "message" && item.row.id === lastMessageId}>
                    <TimelineRow
                      item={item}
                      conversationId={conversationId}
                      latestMedia={item.type === "message" && item.row.id === latestMediaRowId}
                      liveViews={item.type === "message" ? (liveViewsByRow.get(item.row.id) ?? "") : ""}
                      indicator={item.type === "working-indicator" ? indicator : undefined}
                      onVacated={setIndicatorVacated}
                      followStop={item.id === unseenId ? unseenStop : undefined}
                      onPlaced={item.id === landingId ? onLandingPlaced : undefined}
                      rowKey={rowKeys.get(item.id) ?? item.id}
                    />
                    </ChatRowLastContext.Provider>
                  </ChatRowIndexContext.Provider>
                ))}
                {tail ? (
                  <col key={TAIL_ROW_KEY} id={TAIL_ROW_KEY} w="full" arrivesWhole>
                    {tail}
                  </col>
                ) : null}
                {underGlass ? <EndClearanceRow key={END_CLEARANCE_ROW_KEY} /> : null}
              </list>
            </>,
          )}
        </ChatColumnWidthContext.Provider>
      </ChatRowVisibilityContext.Provider>
    </ReplyHandoffContext.Provider>
  );
  return variant ? <ChatVariantContext.Provider value={variant}>{timeline}</ChatVariantContext.Provider> : timeline;
});
