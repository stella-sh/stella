import { LookEmptyChat } from "../looks/LookRuntime";
import { reportCloudReadiness } from "@/features/cloud/cloud-readiness-timing";
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { ChatVariantContext, useChatSurfaceLook, type ChatVariant } from "./chat-text";
import { chatFit } from "./chat-at-end";
import { onPhone } from "../shell/phone";
import type { ChatListBinding } from "./use-chat-scroll-management";
import { useChatScrollFlag, type ChatScrollFlagStore } from "@/features/chat/chat-scroll-flags";
import type { BoxProps, Layout } from "../rune";
import { buildChatTimelineItems, type ChatTimelineItem } from "@/features/chat/lib/chat-timeline-items";
import { eventRowEqual } from "@/features/chat/lib/row-equality";
import { timestampHeaders } from "@/features/chat/lib/message-time-labels";
import type { EventRowViewModel } from "@/features/chat/conversation-row-types";
import { rowIsOnlyPastNextStep, shownAgentLabelIds } from "@/features/chat/lib/assistant-row-content";
import { extractFileLinkTargets } from "@stella/contracts/local-file-links";
import { replyAttachmentPlacement } from "@stella/contracts/reply-attachments";
import { useConversationUserAskRecords } from "@/features/user-ask/user-ask-store";
import { createReplyHandoffController, ReplyHandoffContext } from "@/app/chat/reply-handoff";
import { useT } from "@/shared/i18n";
import { Icon, Icons, withStroke } from "../kit";
import { fontSize, radius, ReplyScope, useTokens } from "../theme";
import { ChatTimeDivider } from "./ChatTimeDivider";
import { InlineWorkingIndicator, type InlineIndicatorPhase, type InlineWorkingIndicatorMountProps } from "./InlineWorkingIndicator";
import { ASSISTANT_RUN_GAP, AssistantMessageRow, UserMessageRow, rowViewPayloads } from "./MessageRow";
import { useDrawnRows } from "./use-drawn-rows";
import { UserAskRecordCard } from "./UserAskRecordCard";
import { panelSurface } from "./surfaces";
import { isViewFile } from "../views/ViewTabContent";
import { viewLiveKey } from "@stella/views/paths";
import {
  ChatColumnWidthContext,
  ChatRowHydrationContext,
  ChatRowIdContext,
  ChatRowLastContext,
  ChatRowVisibilityContext,
  createColumnWidthStore,
  createRowHydrationStore,
  createRowVisibilityStore,
  useChatRowHydrated,
} from "./row-visibility";
import { hasPendingContextMenu } from "./context-menu";
import { minimizedTray } from "../shell/dock/minimized-tray-store";
import { CHAT_GLIDE } from "./glide";
import { sendLift } from "./send-lift";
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
  /** The chat's first window is still arriving: rows that join below are history, not replies to read. */
  isOpeningHistory?: boolean;
  /** Asks for the page before the oldest record held. */
  onLoadOlder?: () => boolean | void | Promise<boolean>;
  emptyState?: ReactNode;
  extraTail?: ReactNode;
  historyNotice?: string | null;
  indicator?: InlineWorkingIndicatorMountProps;
  list?: ChatListBinding;
  recycleItems?: boolean;
  alignItemsAtEnd?: boolean;
  estimatedItemSize?: number;
  className?: string;
  contentContainerStyle?: LegendContentStyle;
  variant?: ChatVariant;
  /** When rows last landed settled (a reopen's catch-up, a reconnect's sync): on a phone they appear in place. */
  settledLandingAt?: number;
};

const FollowingScrollBox = memo(function FollowingScrollBox({ flags, hold, ...box }: BoxProps & { id?: string; children?: ReactNode; flags: ChatScrollFlagStore | undefined; hold: boolean }) {
  const follow = useChatScrollFlag(flags, "isFollowingLatest", true);
  return <col {...box} stickBottom={follow && !hold} />;
});

const MESSAGE_GROWTH = { ...CHAT_GLIDE, edge: "none", clip: false } as const;

export const UnderGlassContext = createContext(false);

export const TimelineEndClearanceContext = createContext(0);

/**
 * How far a phone's main chat list runs up past the status bar's foot, to the screen's top edge
 * under its fade (PhoneChatColumn): what is measured from the list's top (following a new reply)
 * adds it back, so it still stops under the top bar.
 */
export const TimelineTopLiftContext = createContext(0);

const EndClearanceRow = memo(function EndClearanceRow() {
  const clearance = Math.max(0, Math.round(useContext(TimelineEndClearanceContext)));
  return <box id={END_CLEARANCE_ROW_KEY} w="full" h={clearance} arrivesWhole inert />;
});

const TAIL_ROW_KEY = "chat-row:chat-timeline:tail";
const END_CLEARANCE_ROW_KEY = "chat-row:chat-timeline:end-clearance";

export const CHAT_DRAW_DISTANCE_COLD_PX = 300;
export const CHAT_DRAW_DISTANCE_WARM_PX = 1_200;

const UNSEEN_PEEK = 56;
const PINNED_REACH_ROWS = 24;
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

const gapAfterItem = (current: ChatTimelineItem, next: ChatTimelineItem): number => {
  const nextRow = next.type === "message" ? next.row : undefined;
  if (current.type === "message") {
    if (next.type === "ask-record") return current.row.kind === "assistant" ? ASSISTANT_RUN_GAP : ROW_GAP;
    return gapAfterRow(current.row, nextRow);
  }
  if (next.type === "ask-record") return ASSISTANT_RUN_GAP;
  return nextRow?.kind === "assistant" && !hasReplyPreview(nextRow) ? ASSISTANT_RUN_GAP : ROW_GAP;
};

/** `closed`: a row with nothing left to show, which gives its room back on the list's growth spring rather than all at once. */
type TimelineListItem = ChatTimelineItem & { gapAfter: number; timeHeaderMs?: number; closed: boolean };
type TimelineMessageItem = Extract<TimelineListItem, { type: "message" }>;

type UnseenState = { conversationId: string | null | undefined; known: string[]; unseen: Set<string>; opening: boolean };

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

const contentPadding = (style: LegendContentStyle | undefined) => {
  const all = px(style?.padding) ?? 0;
  return {
    pt: (px(style?.paddingTop) ?? 0) + all,
    pr: (px(style?.paddingRight) ?? 0) + all,
    pb: (px(style?.paddingBottom) ?? 0) + all,
    pl: (px(style?.paddingLeft) ?? 0) + all,
  };
};

const contentMaxWidth = (style: LegendContentStyle | undefined): number | undefined => {
  const value = style?.maxWidth;
  if (typeof value === "number") return value;
  if (typeof value === "string" && /50rem/.test(value)) return CONTENT_MAX_W;
  return undefined;
};

function HistoryStatus() {
  const t = useT();
  const tokens = useTokens();
  const surface = panelSurface(tokens);
  return (
    <row w="full" justify="center" pb={ROW_GAP}>
      <box role="status" py={8 + 1} px={12 + 1} radius={radius.full} gradient={surface.gradient} border={surface.border} shadows={surface.shadows}>
        <text size={fontSize.sm} lineHeight={fontSize.sm} color={tokens.c.textWeak}>
          {t("app.chat.timeline.loadingEarlier")}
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
  followStop: number | undefined;
  onPlaced: ((r: Layout) => void) | undefined;
  /** The row's list key (`useContinuousKeys`): on a phone a sent message keeps its cell when it is re-identified. */
  rowKey: string;
};

const sameItem = (a: TimelineListItem, b: TimelineListItem) => {
  if (a === b) return true;
  if (a.id !== b.id || a.type !== b.type || a.gapAfter !== b.gapAfter || a.timeHeaderMs !== b.timeHeaderMs || a.closed !== b.closed) return false;
  if (a.type === "message" && b.type === "message") return eventRowEqual(a.row, b.row);
  if (a.type === "ask-record" && b.type === "ask-record") return a.record === b.record;
  return true;
};

const INITIAL_HYDRATE_ROWS = 16;
const HYDRATE_OVERSCAN_ROWS = 8;

const estimatedRowHeight = (item: TimelineListItem): number => {
  if (item.closed) return 0;
  if (item.type !== "message") return 64 + item.gapAfter;
  const chars = item.row.text.length;
  const lines = Math.max(1, Math.min(24, Math.ceil(chars / 72)));
  return 36 + lines * 22 + item.gapAfter;
};

const TimelineRow = memo(
  function TimelineRow({ item, conversationId, latestMedia, liveViews, indicator, onVacated, followStop, onPlaced, rowKey }: TimelineRowProps) {
    const eager = item.type !== "message" || followStop !== undefined || onPlaced !== undefined;
    const hydrated = useChatRowHydrated(item.id, eager);
    if (!hydrated) {
      return <box id={`chat-row:${item.id}`} w="full" h={estimatedRowHeight(item)} />;
    }
    const leaving = item.closed || (item.type === "message" && item.row.kind === "user" && item.row.voice === "leaving");
    return (
      <col
        id={`chat-row:${rowKey}`}
        w="full"
        arrivesWhole={item.type === "message"}
        followStop={followStop}
        onLayout={onPlaced}
        // Even during a send, stay in the list's layer. A row can open directly behind the
        // composer while the viewport is catching up (or the reader is holding it there).
        // A sent dictation with nothing to send closes its row on the growth spring as its bubble
        // fades (`voiceSends`), so the chat settles back before the row goes.
        h={leaving ? 0 : undefined}
      >
        {item.type === "ask-record" ? (
          <ReplyScope>
            <UserAskRecordCard record={item.record} />
          </ReplyScope>
        ) : item.type === "working-indicator" ? (
          indicator ? <WorkingIndicatorRow indicator={indicator} onVacated={onVacated} /> : null
        ) : (
          <>
            {item.timeHeaderMs === undefined ? null : <ChatTimeDivider timestampMs={item.timeHeaderMs} />}
            <box w="full">
              {item.row.kind === "user" ? (
                <UserMessageRow row={item.row} />
              ) : (
                <ReplyScope>
                  <AssistantMessageRow row={item.row} conversationId={conversationId} latestMedia={latestMedia} liveViews={liveViews} />
                </ReplyScope>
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

/** How long a sent message's recorded copy may stand beside it before it counts as a message of its own. */
const ECHO_MS = 1_500;

/**
 * The runtime's copy of a sent message can reach the list just above the message itself, a moment
 * before that one leaves. Shown, it would make room for a second bubble and take it back at once.
 */
function useWithoutEchoes(rows: EventRowViewModel[], enabled: boolean): EventRowViewModel[] {
  const known = useRef<Set<string> | null>(null);
  const echoes = useRef(new Map<string, number>());
  const [ended, setEnded] = useState(0);
  const shown = useMemo(() => {
    if (!enabled) return rows;
    const now = performance.now();
    const before = known.current;
    const out = rows.filter((row, index) => {
      const next = rows[index + 1];
      if (row.kind !== "user" || next?.kind !== "user" || !before?.has(next.id) || before.has(row.id) || row.text !== next.text) return true;
      const since = echoes.current.get(row.id) ?? now;
      echoes.current.set(row.id, since);
      return now - since >= ECHO_MS;
    });
    known.current = new Set(out.map((row) => row.id));
    return out.length === rows.length ? rows : out;
  }, [enabled, rows, ended]);
  const hiding = shown !== rows;
  useEffect(() => {
    if (!hiding) return;
    const timer = setTimeout(() => setEnded((n) => n + 1), ECHO_MS + 16);
    return () => clearTimeout(timer);
  }, [hiding, rows]);
  return shown;
}

/** How soon a refused history request is made again while the chat is short. */
const SEEK_HISTORY_RETRY_MS = 1_000;

export const ChatTimeline = memo(function ChatTimeline({
  rows: receivedRows,
  conversationId,
  hasOlderEvents,
  isLoadingOlder,
  isLoadingHistory,
  isOpeningHistory = false,
  onLoadOlder,
  emptyState,
  extraTail,
  historyNotice,
  indicator: incomingIndicator,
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
  const incomingRows = useWithoutEchoes(receivedRows, phone);
  const tokens = useTokens();
  const columnWidthStore = useMemo(() => createColumnWidthStore(), []);
  const columnWidth = useSyncExternalStore(columnWidthStore.subscribe, columnWidthStore.get);
  const { assistant: bubble } = useChatSurfaceLook(variant);
  const { rows, pending, olderPending, newerPending } = useDrawnRows(incomingRows, conversationId, columnWidth > 0 ? Math.round(columnWidth - 2 * bubble.px) : 0, INITIAL_HYDRATE_ROWS);
  // While a reply waits for its drawings the chat stands as it was, so what was under it goes as the reply comes in.
  const heldIndicator = useRef(incomingIndicator);
  if (!newerPending) heldIndicator.current = incomingIndicator;
  const indicator = heldIndicator.current;
  const hasRows = rows.length > 0;
  useEffect(() => {
    if (hasRows) reportCloudReadiness("cloud.transcript-shown");
  }, [hasRows]);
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
      olderHidden: Boolean(hasOlderEvents) || pending,
    });
    const lastRow = rows.at(-1);
    const isClosed = (item: ChatTimelineItem) => item.type === "message" && rowIsOnlyPastNextStep(item.row, item.row === lastRow);
    const messageEntries: Array<{ id: string; timestampMs?: number }> = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (item.type === "message" && !isClosed(item)) messageEntries.push({ id: item.id, timestampMs: item.row.timestampMs });
    }
    const timeHeaders = timestampHeaders(messageEntries);
    const prevById = prevListItemsRef.current;
    const nextById = new Map<string, TimelineListItem>();
    const out = items.map((item, index): TimelineListItem => {
      const closed = isClosed(item);
      let after = index + 1;
      while (after < items.length && isClosed(items[after]!)) after += 1;
      const next = closed ? undefined : items[after];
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
        prev.closed === closed &&
        prev.timeHeaderMs === timeHeaderMs &&
        (item.type !== "message" || (prev.type === "message" && prev.row === item.row)) &&
        (item.type !== "ask-record" || (prev.type === "ask-record" && prev.record === item.record))
      ) {
        nextById.set(item.id, prev);
        return prev;
      }
      const created: TimelineListItem = item.type === "message" ? { ...item, gapAfter, timeHeaderMs, closed } : { ...item, gapAfter, closed };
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
      unseenRef.current = { conversationId, known: messages.map((item) => item.id), unseen: new Set(), opening: isOpeningHistory };
      return null;
    }
    // A page that replaces the window with no jump (the app came back after its journal window
    // passed, a reconnect) is the chat reopened: a place a phone's list kept since the app went
    // away, among rows that are gone, is let go (`letGoOfPlace`, below).
    if (phone && messages.length > 0 && !(jumpingToLatest?.current ?? false)) {
      const known = new Set(state.known);
      if (!messages.some((item) => known.has(item.id))) replacedRef.current = true;
    }
    // The last piece of the window lands as `isOpeningHistory` turns off, so it counts until rows have joined.
    const opening = state.opening || isOpeningHistory;
    const joined = messages.length > 0 && messages.at(-1)!.id !== state.known.at(-1);
    state.opening = isOpeningHistory || (opening && !joined);
    return nextUnseen(state, messages, scrollFlags?.get().isFollowingLatest ?? true, opening || (jumpingToLatest?.current ?? false));
  }, [conversationId, isOpeningHistory, jumpingToLatest, listItems, phone, scrollFlags, seenAt]);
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
  // A loading viewport can lay out at offset zero before its first page
  // arrives. Stick-to-bottom preserves a pin, but cannot create a lost one.
  // Establish it for the opening, and again when its window is whole, never for prepends or later replies.
  useLayoutEffect(() => {
    if (!hasRows || !listRef || !scrollFlags) return;
    const frame = requestAnimationFrame(() => {
      const flags = scrollFlags.get();
      if (flags.isFollowingLatest && !flags.isUserScrolling) {
        void listRef.current?.scrollToEnd({ animated: false });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [conversationId, hasRows, isOpeningHistory, listRef, scrollFlags]);
  const followEnd = list?.followEnd;
  const engineAtBottom = list?.atBottom;
  useEffect(() => {
    if (!unseenId || replying || !scrollFlags || !engineAtBottom) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const atEnd = () => document.visibilityState !== "hidden" && engineAtBottom.get() && !scrollFlags.get().isUserScrolling;
    const look = () => {
      if (atEnd()) {
        timer ??= setTimeout(() => {
          timer = null;
          if (!atEnd()) return;
          unseenRef.current?.unseen.clear();
          setSeenAt(performance.now());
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
  const rowsHidden = list?.rowsHidden;
  useLayoutEffect(() => {
    rowsHidden?.set(pending, newerPending);
  }, [newerPending, pending, rowsHidden]);
  const unseenHeld = list?.unseenHeld;
  useEffect(() => {
    if (unseenHeld) unseenHeld.current = unseenId !== null;
  }, [unseenHeld, unseenId]);
  const released = list?.released;
  useEffect(
    () =>
      released?.subscribe(() => {
        unseenRef.current?.unseen.clear();
        setSeenAt(performance.now());
      }),
    [released],
  );

  const [landed, setLanded] = useState<string | null>(null);
  const landedRef = useRef<string | null>(null);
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
  const seekingVisibleHistory = (incomingRows.length < INITIAL_HYDRATE_ROWS || allRowsInView) &&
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
  const rowHydration = useMemo(() => createRowHydrationStore(), []);
  const shownIds = useMemo(() => shownItems.map((item) => item.id), [shownItems]);
  const initialHydrateIds = useMemo(() => shownIds.slice(-INITIAL_HYDRATE_ROWS), [shownIds]);
  rowHydration.reset(conversationId, initialHydrateIds);
  const shownIdsRef = useRef(shownIds);
  useLayoutEffect(() => {
    shownIdsRef.current = shownIds;
    rowVisibility.rows(shownIds);
  }, [shownIds, rowVisibility]);
  // The rows in view by element key, for a phone noting its place (`rowsInView`): the list's
  // children by index, as `onVisibleRows` counts them.
  const inViewRef = useRef<{ first: number; last: number } | null>(null);
  const onVisibleRows = useCallback(
    (r: { first: number; last: number; end: number }) => {
      setVisiblePrefix(r.first === 0 && r.end > 0 ? r.last + 1 : 0);
      if (r.end <= r.first) return;
      inViewRef.current = { first: r.first, last: r.last };
      const ids = shownIdsRef.current;
      rowVisibility.update(r.first, r.last, ids);
      rowHydration.hydrateRange(r.first - HYDRATE_OVERSCAN_ROWS, r.last + HYDRATE_OVERSCAN_ROWS, ids);
    },
    [rowHydration, rowVisibility],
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

  const measureColumn = useCallback(
    (r: Layout) => {
      const innerW = Math.max(0, r.w - padding.pl - padding.pr);
      const colW = columnMaxW !== undefined ? Math.min(innerW, columnMaxW) : innerW;
      if (colW <= 0) return;
      columnWidthStore.update(colW);
      sendLift.noteColumn(surfaceVariant, colW);
    },
    [columnMaxW, columnWidthStore, padding.pl, padding.pr, surfaceVariant],
  );
  const onFallbackLayout = useCallback(
    (r: Layout) => {
      measureColumn(r);
      if (pending) return;
      laidOutRef.current = true;
      markReady();
    },
    [markReady, measureColumn, pending],
  );

  const onViewportLayout = useCallback(
    (r: Layout) => {
      viewportTopRef.current = r.y;
      measureColumn(r);
      laidOutRef.current = true;
      markReady();
    },
    [markReady, measureColumn],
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
      farFromBottom={list?.farFromBottom}
      onScroll={list?.onScroll}
      onScrollEdge={list?.onScrollEdge}
      onAtBottom={list?.onAtBottom}
      onFarFromBottom={list?.onFarFromBottom}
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
      <Icon icon={withStroke(Icons.stella.LoaderCircle, 2)} size={18} color={tokens.c.textMuted} spin={0.8} />,
      { role: "status", label: t("app.chat.timeline.loadingConversation") },
    );
  }

  // The chat opens on replies whose drawings aren't done: a moment of nothing, then all of it in place.
  if (pending && rows.length === 0) return fallback(null);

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
      <ChatRowHydrationContext.Provider value={rowHydration}>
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
                {shownItems.map((item) => (
                  <ChatRowIdContext.Provider key={rowKeys.get(item.id) ?? item.id} value={item.id}>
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
                  </ChatRowIdContext.Provider>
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
      </ChatRowHydrationContext.Provider>
    </ReplyHandoffContext.Provider>
  );
  return variant ? <ChatVariantContext.Provider value={variant}>{timeline}</ChatVariantContext.Provider> : timeline;
});
