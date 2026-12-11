import { steadyNow } from "@stella/contracts/server-clock";
import { ChatRowAnchors } from "@stella/contracts/chat-placement";
import { setLatestReply } from "../lib/next-step";
import { toReplyPreview, type ReplyRef } from "@stella/contracts/reply-refs";
import { subscribeReplyFocusRequests } from "../lib/reply-focus-request";
import { isAgentScheduleNotice } from "@stella/contracts/schedule-notice-group";
import { agentIdsOf, type AgentLabelRow } from "@stella/contracts/agent-labels";
import { presentAssistantText } from "@stella/contracts/assistant-internal-text";
import { stripInlineViews } from "@stella/contracts/inline-views";
import {
  isPlacementThreadId,
  placementAliases,
} from "@stella/contracts/placement-thread-id";
import { ReplyViewer } from "./ReplyViewer";
import { publishConversationViews } from "../views/view-host";
import { type ReplyAgentStatus } from "./ReplyPreview";
import {
  createMobileReplyContexts,
  mobileReplyLineage,
  type MobileReplyContexts,
} from "../lib/mobile-reply-context";
import { useAgentReplyTitles } from "../lib/use-agent-reply-titles";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useIsFocused } from "expo-router";
import {
  Alert,
  Platform,
  Keyboard,
  LayoutChangeEvent,
  LayoutAnimation,
  Linking,
  NativeScrollEvent,
  NativeSyntheticEvent,
  Pressable,
  Share,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { Text } from "./Text";
import {
  LegendList,
  type LegendListRenderItemProps,
} from "@legendapp/list/react-native";
import { LinearGradient } from "expo-linear-gradient";
import MaskedView from "@react-native-masked-view/masked-view";
import * as Clipboard from "expo-clipboard";
import * as ImagePicker from "expo-image-picker";
import * as DocumentPicker from "expo-document-picker";
import {
  CHAT_ATTACHMENT_MAX_COUNT,
  driveFileNameFor,
  withMimeExtension,
  type ComposerAttachment,
  type PickedAttachment,
} from "../lib/chat-attachments";
import { useT } from "../i18n";
import {
  useChatDraftSelector,
  type ChatDraftStore,
} from "../lib/chat-draft-store";
import Reanimated, {
  runOnJS,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AddContextSheet } from "./AddContextSheet";
import { Icon } from "./Icon";
import {
  readReceipt,
  timestampHeaders,
} from "../lib/message-time-labels";
import {
  MessageContextMenu,
  type MessageMenuAction,
} from "./MessageContextMenu";
import { AppBackdrop } from "./AppBackdrop";
import { emoteShortcodeName, emotesInText, type Emote } from "@stella/contracts/emotes";
import { reportEmote, useEmoteLookup } from "../lib/emotes";
import { useShellTopInset } from "./MainScreenSurface";
import { useKeyboardHandler } from "react-native-keyboard-controller";
import type { UserAskRecord } from "@stella/contracts/user-ask-deck";
import {
  useConversationUserAskRecords,
  useConversationUserAsks,
} from "../lib/user-asks";
import {
  ChatListRow,
  createChatRowEnvStore,
  INLINE_ASK_RECORD_PREFIX,
  type ChatRowEnv,
} from "./chat/ChatListRow";
import { ASSISTANT_ROW_PAD_VERTICAL, ChatMessageRow, messageCompletionQuotes, createCompletionQuoteCarry, makeMessageRowStyles, type MessageMenuRequest, type MessageRowActions } from "./chat/MessageRow";
import {
  CHAT_HORIZONTAL_INSET,
  Composer,
  type ComposerModelPickerConfig,
  LAYOUT_SPRING,
  draftHasText,
  isDraftEmpty,
} from "./chat/Composer";
import type { AskRoom } from "./chat/ask-slot";
import { CatchUpPill, ScrollToBottomFab } from "./chat/FloatingControls";
import { selectableMarkdownText } from "../lib/selectable-message-text";
import {
  type AnchorRect,
  type PlusMenuOption,
  PlusMenuPopover,
} from "./chat/PlusMenu";
import { ChatSearchResults, useChatSearchResults } from "./chat/Search";
import { stellaFileChatArtifact } from "../lib/stella-file-links";
import { useCatchUpIndicatorVisible } from "../lib/catch-up-indicator";
import { ChatHistoryPaging } from "../lib/chat-history-paging";
import {
  createVisibleChatMessages,
  isStandInArtifactRow,
  markPrependedMessagesSeen,
} from "../lib/message-row-identity";
import { SHOW_AGENT_CARDS } from "../lib/agent-cards";
import { RealtimeVoiceOverlay } from "./RealtimeVoiceOverlay";
import {
  getVoiceEnabled,
  subscribeVoiceEnabled,
} from "../lib/voice-visibility";
import { ensureMicrophonePermission } from "../lib/microphone-permission";
import {
  WorkingIndicator,
  WORKING_INDICATOR_SLOT_HEIGHT,
} from "./WorkingIndicator";
import type { WorkingIndicatorState } from "./working-indicator-state";
import {
  createReplyHandoffController,
  ReplyHandoffContext,
} from "./reply-handoff";
import { useDictation } from "../lib/dictation";
import { useServerFeatures } from "../lib/server-features";
import { useLiveVoicePlan } from "../lib/live-voice-plan";
import { hasAiConsent, requestAiConsent } from "../lib/ai-consent";
import type { RealtimeVoiceActionDispatch } from "../lib/realtime-voice-protocol";
import type { StoredPhoneAccess } from "../lib/phone-access";
import { useChatSearch } from "../lib/chat-search";
import { canStartPostSendPlacement } from "../lib/chat-post-send-placement";
import { resolveChatDataChangeScrollOwner } from "../lib/chat-scroll-ownership";
import { useChatScroll } from "../lib/use-chat-scroll";
import { refreshLinkedWorkspaceApps } from "../lib/workspace-app-links";
import { useKeyboardInset } from "../lib/use-keyboard-inset";
import { useTabBottomInset } from "../lib/bottom-bar";
import { useOverdueStop } from "../lib/use-overdue-stop";
import { notifySuccess, tapMedium, tapLight } from "../lib/haptics";
import {
  pauseReadAloud,
  resumeReadAloud,
  speakReply,
  stopReadAloud,
  startAfterStoppingReadAloud,
  getReadAloudPlaybackState,
  useReadAloudPreference,
} from "../lib/read-aloud";
import { CONTENT_MAX_FONT_SCALE } from "../lib/font-scale";
import { type Colors } from "../theme/colors";
import { useColors } from "../theme/theme-context";
import { SafeguardChatCard } from "./chat/SafeguardChatCard";
import { fonts } from "../theme/fonts";
import type {
  ChatArtifact,
  ChatMessage,
  ComposerPastedText,
  ComposerQuote,
  MobileTask,
} from "../types";

const EDGE_FADE = 48;
const LIST_TOP_GAP = 84;
const TOP_TAPER_TAIL = 24;
const CATCH_UP_PILL_GAP = 10;
const ASK_TOP_GAP = 12;
const CATCH_UP_APPENDED_ROWS = 3;

function isCatchUpAppend(
  messages: readonly ChatMessage[],
  previousTailId: string,
): boolean {
  const last = messages.length - 1;
  for (let back = 0; back < CATCH_UP_APPENDED_ROWS; back += 1) {
    if (messages[last - back]?.id === previousTailId) return false;
  }
  return true;
}

const LEGEND_TAIL_SCROLL_AT_END = {
  animated: false,
  on: { dataChange: true, itemLayout: false, layout: false },
} as const;
const MESSAGE_LIST_GAP = 10;
const CHAT_TAIL_GAP = WORKING_INDICATOR_SLOT_HEIGHT + 12;
const FLOATING_CONTROL_GAP = 4;
const SHELL_CONTENT_PADDING = 20;

const copyMessageText = (text: string) => {
  const trimmed = text.trim();
  if (!trimmed) return;
  void Clipboard.setStringAsync(trimmed).then((ok) => {
    if (ok) notifySuccess();
  });
};

const shareMessageText = (text: string) => {
  const trimmed = text.trim();
  if (!trimmed) return;
  void Share.share({ message: trimmed }).catch(() => {});
};

const quoteMessageText = (text: string): string =>
  text
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

const speakAloudMenuAction = (
  text: string,
  messageId: string,
): MessageMenuAction => {
  const playback = getReadAloudPlaybackState();
  const status = playback?.messageId === messageId ? playback.status : null;
  if (status === "playing") {
    return {
      id: "speak",
      label: "Pause speaking",
      icon: "pause",
      onSelect: () => {
        tapLight();
        pauseReadAloud();
      },
    };
  }
  if (status === "paused") {
    return {
      id: "speak",
      label: "Resume speaking",
      icon: "play",
      onSelect: () => {
        tapLight();
        resumeReadAloud();
      },
    };
  }
  if (status === "loading") {
    return {
      id: "speak",
      label: "Stop speaking",
      icon: "stop",
      onSelect: () => {
        tapLight();
        stopReadAloud();
      },
    };
  }
  return {
    id: "speak",
    label: "Speak aloud",
    icon: "volume-2",
    onSelect: () => {
      tapLight();
      void speakReply(text, messageId);
    },
  };
};

export type ChatPaneHistory = {
  loading?: boolean;
  hasOlder?: boolean;
  hasNewer?: boolean;
  pageLoading?: boolean;
  /** Why the history stops where it does, shown at its top. */
  notice?: string | null;
  onLoadOlder?: () => Promise<void> | void;
  /** Asks for the next older page; false when none was asked for. */
  readOlderPage?: () => boolean;
  /** Keeps what is read back until the returned release runs. */
  hold?: () => () => void;
  onLoadNewer?: () => Promise<void> | void;
};

export type ChatPaneComposer = {
  draftStore: ChatDraftStore;
  enabled?: boolean;
  modelPicker?: ComposerModelPickerConfig;
  placeholder: string;
  intervention?: ReactNode;
  sendReady: boolean;
  onSubmit: () => { userMessageId: string } | null;
  onStop?: () => void;
};

export type ChatPaneAttachments = {
  items?: ComposerAttachment[];
  onAdd?: (picked: readonly PickedAttachment[]) => {
    rejected: number;
  };
  onRemove?: (id: string) => void;
  onRetry?: (id: string) => void;
  max?: number;
};

export type ChatPaneQuotes = {
  items?: ComposerQuote[];
  onAdd?: (text: string) => void;
  onRemove?: (id: string) => void;
};

export type ChatPanePastedTexts = {
  items?: ComposerPastedText[];
  onAdd?: (text: string) => void;
  onRemove?: (id: string) => void;
};

export type ChatPaneRealtimeVoice = {
  conversationId?: string | null;
  execution?: "phone" | "computer";
  desktopAccess?: StoredPhoneAccess | null;
  signInRequired?: boolean;
  onAction?: (request: string) => Promise<RealtimeVoiceActionDispatch>;
};

export type ChatPaneProps = {
  messages: ChatMessage[];
  streaming: boolean;
  workingIndicator?: WorkingIndicatorState;
  offline?: boolean;
  emptyContent: ReactNode;
  history?: ChatPaneHistory;
  composer: ChatPaneComposer;
  attachments?: ChatPaneAttachments;
  quotes?: ChatPaneQuotes;
  pastedTexts?: ChatPanePastedTexts;
  realtimeVoice?: ChatPaneRealtimeVoice;
  desktopAccess?: StoredPhoneAccess | null;

  onOpenArtifact?: (
    artifact: ChatArtifact,
    gallery?: readonly ChatArtifact[],
  ) => void;

  conversationId?: string | null;

  activityTasks?: MobileTask[];


  topInset?: number;

  catchingUp?: boolean;
  onFooterHeightChange?: (height: number) => void;
};

const NO_HISTORY: ChatPaneHistory = {};
const NO_ATTACHMENTS: ChatPaneAttachments = {};
const NO_QUOTES: ChatPaneQuotes = {};
const NO_PASTED_TEXTS: ChatPanePastedTexts = {};
const NO_REALTIME_VOICE: ChatPaneRealtimeVoice = {};


const askRecordAnchors = new ChatRowAnchors();

const askRecordSignature = (record: UserAskRecord): string =>
  record.answers.map((answer) => answer.question).join("\u0000");

const withInlineAskRecords = (
  messages: ChatMessage[],
  sessionRecords: readonly UserAskRecord[],
): ChatMessage[] => {
  if (sessionRecords.length === 0) return messages;
  const shown = new Set<string>();
  for (const message of messages) {
    for (const record of message.askRecords ?? []) {
      shown.add(record.toolCallId ?? record.id);
      shown.add(askRecordSignature(record));
    }
  }
  const rows: ChatMessage[] = [];
  for (const record of sessionRecords) {
    if (shown.has(record.toolCallId ?? record.id) || shown.has(askRecordSignature(record))) {
      continue;
    }
    const item: ChatMessage = {
      id: `${INLINE_ASK_RECORD_PREFIX}${record.id}`,
      role: "assistant",
      text: "",
      createdAt: record.createdAt,
      askRecords: [record],
    };
    rows.push(item);
  }
  return askRecordAnchors.insert(messages, rows, (message) => message.id);
};

const REPLY_PLACEMENT_PIN_SUPPRESS_MS = 1500;

const keepEveryRow = () => false;

const agentLabelRows = new WeakMap<
  ChatMessage,
  { context: ReplyRef | undefined; row: AgentLabelRow }
>();

const agentLabelRow = (
  message: ChatMessage,
  context: ReplyRef | undefined,
): AgentLabelRow => {
  const cached = agentLabelRows.get(message);
  if (cached && cached.context === context) return cached.row;
  let row: AgentLabelRow;
  if (message.role !== "assistant") {
    row = { id: message.id, role: "user" };
  } else {
    const agentIds = messageCompletionQuotes(message).map(
      (quote) => quote.ref.threadId,
    );
    if (context?.kind === "agent") agentIds.push(context.threadId);
    row = {
      id: message.id,
      role: "assistant",
      ...(agentIds.length ? { agentIds } : {}),
    };
  }
  agentLabelRows.set(message, { context, row });
  return row;
};

const createHiddenAgentChips = () => {
  let previous: {
    messages: readonly ChatMessage[];
    contexts: ReadonlyMap<string, ReplyRef>;
    rows: AgentLabelRow[];
    contextAt: (ReplyRef | undefined)[];
    ids: string[];
    idSet: Set<string>;
    aliases: Map<string, string>;
    current: (string | null)[];
    labels: (string[] | undefined)[];
    result: Set<string>;
  } | null = null;
  return (
    messages: readonly ChatMessage[],
    contexts: ReadonlyMap<string, ReplyRef>,
  ): Set<string> => {
    let kept = 0;
    if (previous) {
      const shared = Math.min(messages.length, previous.messages.length);
      while (kept < shared && messages[kept] === previous.messages[kept]) kept += 1;
      if (previous.contexts !== contexts) {
        for (let at = 0; at < kept; at += 1) {
          const message = messages[at]!;
          if (message.role !== "assistant") continue;
          if (contexts.get(message.id) !== previous.contextAt[at]) {
            kept = at;
            break;
          }
        }
      }
      if (kept === messages.length && kept === previous.messages.length) {
        previous.contexts = contexts;
        return previous.result;
      }
    }
    const rows = previous ? previous.rows.slice(0, kept) : [];
    const contextAt = previous ? previous.contextAt.slice(0, kept) : [];
    for (let at = kept; at < messages.length; at += 1) {
      const message = messages[at]!;
      const context = contexts.get(message.id);
      contextAt.push(context);
      rows.push(agentLabelRow(message, context));
    }
    let ids: string[];
    let idSet: Set<string>;
    if (previous && kept === previous.messages.length) {
      ids = previous.ids.slice();
      idSet = new Set(previous.idSet);
      for (let at = kept; at < rows.length; at += 1) {
        for (const id of rows[at]!.agentIds ?? []) {
          if (idSet.has(id)) continue;
          idSet.add(id);
          ids.push(id);
        }
      }
    } else {
      ids = agentIdsOf(rows);
      idSet = new Set(ids);
    }
    const aliases = placementAliases(ids);
    let resume = kept;
    if (previous) {
      for (const [alias, id] of aliases) {
        if (previous.aliases.get(alias) === id) continue;
        if (previous.idSet.has(alias)) {
          resume = 0;
          break;
        }
      }
      for (const alias of previous.aliases.keys()) {
        if (!aliases.has(alias) && previous.idSet.has(alias)) {
          resume = 0;
          break;
        }
      }
    }
    const canonical = (id: string) =>
      isPlacementThreadId(id) ? (aliases.get(id) ?? id) : id;
    const current = previous ? previous.current.slice(0, resume) : [];
    const labels = previous ? previous.labels.slice(0, resume) : [];
    let carried = resume > 0 ? current[resume - 1]! : null;
    for (let at = resume; at < rows.length; at += 1) {
      const row = rows[at]!;
      let label: string[] | undefined;
      if (!row.hidden && row.role === "assistant" && row.agentIds?.length) {
        const seen = new Set<string>();
        const fresh: string[] = [];
        for (const raw of row.agentIds) {
          const id = canonical(raw);
          if (seen.has(id)) continue;
          seen.add(id);
          if (id !== carried) fresh.push(raw);
        }
        if (fresh.length > 0) {
          label = fresh;
          carried = canonical(fresh[fresh.length - 1]!);
        }
      }
      labels.push(label);
      current.push(carried);
    }
    const labeled = new Set<string>();
    labels.forEach((label, at) => {
      if (label) labeled.add(rows[at]!.id);
    });
    const result = new Set<string>();
    for (const row of rows) {
      if (row.agentIds?.length && !labeled.has(row.id)) result.add(row.id);
    }
    previous = { messages, contexts, rows, contextAt, ids, idSet, aliases, current, labels, result };
    return result;
  };
};

export function ChatPane({
  messages: projectedMessages,
  streaming,
  workingIndicator,
  offline = false,
  emptyContent,
  history = NO_HISTORY,
  composer,
  attachments: attachmentsGroup,
  quotes: quotesGroup = NO_QUOTES,
  pastedTexts: pastedTextsGroup = NO_PASTED_TEXTS,
  realtimeVoice = NO_REALTIME_VOICE,
  desktopAccess: desktopAccessProp = null,
  onOpenArtifact,
  conversationId = null,
  activityTasks,
  catchingUp = false,
  topInset: topInsetProp,
  onFooterHeightChange,
}: ChatPaneProps) {
  const {
    loading: historyLoading = false,
    hasOlder: hasOlderHistory = false,
    hasNewer: hasNewerHistory = false,
    pageLoading: historyPageLoading = false,
    notice: historyNotice = null,
    onLoadOlder: onLoadOlderHistory,
    readOlderPage: readOlderHistoryPage,
    hold: holdHistory,
    onLoadNewer: onLoadNewerHistory,
  } = history;
  const {
    draftStore,
    enabled: composerEnabled = true,
    modelPicker: composerModelPicker,
    placeholder,
    intervention: composerIntervention,
    sendReady,
    onSubmit,
    onStop,
  } = composer;
  const enableAttachments = attachmentsGroup !== undefined;
  const {
    items: attachments,
    onAdd: onAddAttachments,
    onRemove: onRemoveAttachment,
    onRetry: onRetryAttachment,
    max: maxAttachments,
  } = attachmentsGroup ?? NO_ATTACHMENTS;
  const {
    items: quotes,
    onAdd: onAddQuote,
    onRemove: onRemoveQuote,
  } = quotesGroup;
  const {
    items: pastedTexts,
    onAdd: onAddPastedText,
    onRemove: onRemovePastedText,
  } = pastedTextsGroup;
  const {
    conversationId: realtimeVoiceConversationId = null,
    execution: realtimeVoiceExecution = "phone",
    desktopAccess: realtimeVoiceDesktopAccess = null,
    signInRequired: realtimeVoiceSignInRequired = false,
    onAction: onRealtimeVoiceAction,
  } = realtimeVoice;
  const desktopAccess = desktopAccessProp ?? realtimeVoiceDesktopAccess;
  const messages = useAgentReplyTitles(conversationId, projectedMessages);
  const colors = useColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const t = useT();
  const serverFeatures = useServerFeatures();
  const livePlanVoice = useLiveVoicePlan();
  const readAloudPreference = useReadAloudPreference();
  const readAloud = serverFeatures.readAloud
    ? readAloudPreference
    : { ...readAloudPreference, enabled: false };
  const bottomInset = useTabBottomInset();
  const safeAreaTop = useSafeAreaInsets().top;
  const shellTopInset = useShellTopInset();
  const topInset = topInsetProp ?? shellTopInset;
  const { height: screenHeight } = useWindowDimensions();

  const inputRef = useRef<TextInput>(null);
  const { height: keyboardHeight, composerBottomPad } = useKeyboardInset();
  const keyboardHeightNow = useSharedValue(0);
  const keyboardOpenLift = useSharedValue(0);
  const keyboardMovingRef = useRef(false);
  const pendingFooterHeightRef = useRef<number | null>(null);
  const settleKeyboardMove = useCallback((moving: boolean) => {
    keyboardMovingRef.current = moving;
    if (moving) return;
    const pending = pendingFooterHeightRef.current;
    pendingFooterHeightRef.current = null;
    if (pending !== null) setFooterHeight(pending);
  }, []);
  const listAtBottom = useSharedValue(1);
  const listRidesKeyboard = useSharedValue(1);
  const [listLiftedWithKeyboard, setListLiftedWithKeyboard] = useState(true);
  useKeyboardHandler(
    {
      onStart: (e) => {
        "worklet";
        if (keyboardHeightNow.value < 1 && e.height > 0) {
          const rides = listAtBottom.value;
          if (rides !== listRidesKeyboard.value) {
            listRidesKeyboard.value = rides;
            runOnJS(setListLiftedWithKeyboard)(rides === 1);
          }
        }
        if (e.height > 0) {
          keyboardOpenLift.value = Math.max(0, e.height - bottomInset);
        }
        if (e.duration === 0) {
          keyboardHeightNow.value = e.height;
        } else {
          runOnJS(settleKeyboardMove)(true);
        }
      },
      onMove: (e) => {
        "worklet";
        keyboardHeightNow.value = e.height;
      },
      onInteractive: (e) => {
        "worklet";
        keyboardHeightNow.value = e.height;
      },
      onEnd: (e) => {
        "worklet";
        keyboardHeightNow.value = e.height;
        runOnJS(settleKeyboardMove)(false);
      },
    },
    [bottomInset, settleKeyboardMove],
  );
  const keyboardLift = useDerivedValue(() =>
    Math.max(0, keyboardHeightNow.value - bottomInset),
  );
  const composerKeyboardStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -keyboardLift.value }],
  }));
  const listKeyboardStyle = useAnimatedStyle(() => ({
    transform: [
      { translateY: -keyboardLift.value * listRidesKeyboard.value },
    ],
  }));
  const keyboardExtra = Math.max(0, keyboardHeight - bottomInset);

  const [footerHeight, setFooterHeight] = useState(0);
  const [replyHandoffController] = useState(
    createReplyHandoffController,
  );
  const listBottomInsetPx =
    footerHeight + (listLiftedWithKeyboard ? 0 : keyboardExtra);

  const listTrailingSlackPx = listBottomInsetPx + CHAT_TAIL_GAP;

  const onFooterLayout = useCallback((e: LayoutChangeEvent) => {
    const height = Math.round(e.nativeEvent.layout.height);
    if (keyboardMovingRef.current) {
      pendingFooterHeightRef.current = height;
      return;
    }
    setFooterHeight(height);
  }, []);
  useEffect(() => {
    onFooterHeightChange?.(footerHeight);
  }, [footerHeight, onFooterHeightChange]);

  const assistantTextLenRef = useRef(0);
  const assistantIdRef = useRef<string | null>(null);
  const [projectReplyContexts] = useState(createMobileReplyContexts);
  const replyContexts = useMemo(
    () => projectReplyContexts(messages),
    [messages, projectReplyContexts],
  );
  const [filterVisibleMessages] = useState(createVisibleChatMessages);
  const visibleMessages = useMemo(
    () =>
      filterVisibleMessages(messages, {
        contextMessageIds: replyContexts.contexts,
        canOpenArtifacts: Boolean(onOpenArtifact),
      }),
    [filterVisibleMessages, messages, replyContexts, onOpenArtifact],
  );
  useEffect(() => {
    if (conversationId) publishConversationViews(conversationId, messages);
  }, [conversationId, messages]);
  const [carryQuotes] = useState(createCompletionQuoteCarry);
  const quoteCarry = useMemo(
    () =>
      SHOW_AGENT_CARDS
        ? carryQuotes(visibleMessages, keepEveryRow)
        : carryQuotes(messages, isStandInArtifactRow),
    [carryQuotes, messages, visibleMessages],
  );
  const { questions: openQuestionAsks, secureInput: openSecureAsk } =
    useConversationUserAsks(conversationId);
  const sessionAskRecords = useConversationUserAskRecords(conversationId);
  const listMessages = useMemo(
    () => withInlineAskRecords(visibleMessages, sessionAskRecords),
    [sessionAskRecords, visibleMessages],
  );
  const [hiddenAgentChips] = useState(createHiddenAgentChips);
  const hiddenAgentChipIds = useMemo(
    () => hiddenAgentChips(listMessages, replyContexts.contexts),
    [hiddenAgentChips, listMessages, replyContexts],
  );
  const askActive = openQuestionAsks.length > 0 || openSecureAsk !== null;
  const [askCollapsed, setAskCollapsed] = useState(false);
  const askActiveRef = useRef(askActive);
  askActiveRef.current = askActive;
  const askCollapsedRef = useRef(askCollapsed);
  askCollapsedRef.current = askCollapsed;
  useEffect(() => {
    if (!askActive) setAskCollapsed(false);
  }, [askActive]);
  const expandAsk = useCallback(() => {
    tapLight();
    inputRef.current?.blur();
    LayoutAnimation.configureNext(LAYOUT_SPRING);
    setAskCollapsed(false);
  }, []);
  const [paneHeight, setPaneHeight] = useState(0);
  const onPaneLayout = useCallback((e: LayoutChangeEvent) => {
    setPaneHeight(Math.round(e.nativeEvent.layout.height));
  }, []);
  const initialScrollAtEndRef = useRef<boolean | null>(null);
  if (!historyLoading && initialScrollAtEndRef.current === null) {
    initialScrollAtEndRef.current = visibleMessages.length > 0;
  }
  const [replyFocus, setReplyFocus] = useState<ReplyRef | null>(null);
  const closeReplyFocus = useCallback(() => setReplyFocus(null), []);
  useEffect(() => {
    setReplyFocus(null);
  }, [conversationId]);
  // The activity menu opens a topic here, over the chat: its task once that has something to show
  // (a running task with no messages yet would open empty), else its message, else the task.
  const visibleMessagesRef = useRef(visibleMessages);
  visibleMessagesRef.current = visibleMessages;
  useEffect(
    () =>
      subscribeReplyFocusRequests((request) => {
        if (!conversationId || request.conversationId !== conversationId) return;
        const loaded = visibleMessagesRef.current;
        const agent = request.threadId ? { kind: "agent" as const, threadId: request.threadId, title: request.title } : undefined;
        if (agent && mobileReplyLineage(loaded, agent).length > 0) {
          setReplyFocus(agent);
          return;
        }
        const message = request.seq === undefined ? undefined : loaded.find((entry) => entry.sequence === request.seq);
        if (message && message.sequence !== undefined) {
          setReplyFocus({ kind: "message", sequence: message.sequence, id: message.id, role: message.role, preview: toReplyPreview(message.text) });
          return;
        }
        if (agent) setReplyFocus(agent);
      }),
    [conversationId],
  );
  const contextStatusFor = useCallback(
    (
      contexts: MobileReplyContexts,
      ref: ReplyRef | undefined,
    ): ReplyAgentStatus | undefined =>
      ref?.kind === "agent"
        ? contexts.agentStates.get(ref.threadId)
        : undefined,
    [],
  );
  const lastMessage = visibleMessages[visibleMessages.length - 1];
  const scroll = useChatScroll(
    listTrailingSlackPx,
    lastMessage?.id ?? null,
    topInset,
  );

  useEffect(() => {
    listAtBottom.value = scroll.awayFromBottom ? 0 : 1;
  }, [listAtBottom, scroll.awayFromBottom]);

  const [unread, setUnread] = useState(false);
  const prevLenRef = useRef(0);
  const sawTurnRef = useRef(false);
  const spokenAssistantIdsRef = useRef<Set<string>>(new Set());
  const seenMessageIdsRef = useRef<Set<string>>(new Set());
  const headMessageIdRef = useRef<string | null>(null);
  headMessageIdRef.current = markPrependedMessagesSeen(
    seenMessageIdsRef.current,
    visibleMessages,
    headMessageIdRef.current,
  );

  const latestReplyId = lastMessage?.role === "assistant" ? lastMessage.id : null;
  useEffect(() => setLatestReply(latestReplyId), [latestReplyId]);

  if (lastMessage?.role === "assistant") {
    const isNewAssistant = lastMessage.id !== assistantIdRef.current;
    const grewText = lastMessage.text.length > assistantTextLenRef.current;
    if (isNewAssistant) {
      scroll.resetAssistantAutoScroll();
    }
    if (streaming && (isNewAssistant || grewText)) {
      scroll.prepareAssistantLayoutFollow();
    }
    assistantTextLenRef.current = lastMessage.text.length;
    assistantIdRef.current = lastMessage.id;
  } else {
    assistantTextLenRef.current = 0;
    assistantIdRef.current = null;
  }

  const pendingSendNudgeRef = useRef<{
    userMessageId: string;
  } | null>(null);
  useEffect(() => {
    const pending = pendingSendNudgeRef.current;
    if (!pending) return;
    if (
      !canStartPostSendPlacement(
        pending.userMessageId,
        visibleMessages.map((message) => message.id),
        0,
      )
    )
      return;
    pendingSendNudgeRef.current = null;
    scroll.nudgeAfterSend(pending.userMessageId);
  }, [visibleMessages, scroll.nudgeAfterSend]);

  // LegendList's `dataChange` auto-pin fires on the optimistic send append —
  // `streaming` is often still false at that render (always for a placed
  // dispatch) — and scrolls to the literal content end, fighting the custom
  // post-send nudge that owns the tail. Suppress it while a send-nudge is in
  // flight; streaming or the next appended row releases this identity latch.
  const [sendPinSuppressForId, setSendPinSuppressForId] = useState<
    string | null
  >(null);
  useEffect(() => {
    if (!sendPinSuppressForId) return;
    if (streaming || lastMessage?.id !== sendPinSuppressForId) {
      setSendPinSuppressForId(null);
    }
  }, [sendPinSuppressForId, streaming, lastMessage?.id]);

  const replyPinRef = useRef<{ id: string; untilMs: number } | null>(null);
  const [, setReplyPinExpiry] = useState(0);
  const settledReplyIdsRef = useRef<Set<string> | null>(null);
  const settledForConversationRef = useRef(conversationId);
  if (settledForConversationRef.current !== conversationId) {
    settledForConversationRef.current = conversationId;
    settledReplyIdsRef.current = null;
  }
  const placedReplyIdRef = useRef<string | null>(null);
  const tailTrackRef = useRef<{
    conversationId: typeof conversationId;
    id: string | null;
  }>({
    conversationId,
    id: null,
  });
  const previousTail = tailTrackRef.current;
  const previousTailId =
    previousTail.conversationId === conversationId ? previousTail.id : null;
  tailTrackRef.current = { conversationId, id: lastMessage?.id ?? null };
  if (
    lastMessage &&
    previousTailId !== null &&
    previousTailId !== lastMessage.id &&
    settledReplyIdsRef.current !== null &&
    isCatchUpAppend(visibleMessages, previousTailId)
  ) {
    for (
      let index = visibleMessages.length - 1;
      index >= 0 && visibleMessages[index]!.id !== previousTailId;
      index -= 1
    ) {
      const message = visibleMessages[index]!;
      if (message.role === "assistant" && message.text.trim().length > 0) {
        settledReplyIdsRef.current.add(message.id);
      }
    }
  }
  const lastReplyHasText =
    lastMessage?.role === "assistant" && lastMessage.text.trim().length > 0;
  const landingReplyId =
    lastMessage &&
    lastReplyHasText &&
    settledReplyIdsRef.current !== null &&
    !settledReplyIdsRef.current.has(lastMessage.id)
      ? lastMessage.id
      : null;
  const placingReplyId = landingReplyId ?? placedReplyIdRef.current;
  const {
    getShouldPlaceLatestTurn: shouldPlaceLatestTurn,
    nudgeAfterSend: placeLatestTurnFor,
  } = scroll;
  useLayoutEffect(() => {
    if (historyLoading) return;
    const settled = settledReplyIdsRef.current;
    if (settled === null) {
      settledReplyIdsRef.current = new Set(
        visibleMessages
          .filter(
            (message) =>
              message.role === "assistant" && message.text.trim().length > 0,
          )
          .map((message) => message.id),
      );
      return;
    }
    if (!lastMessage || !lastReplyHasText) return;
    if (settled.has(lastMessage.id)) return;
    settled.add(lastMessage.id);
    placedReplyIdRef.current = lastMessage.id;
    if (!shouldPlaceLatestTurn()) return;
    placeLatestTurnFor(lastMessage.id);
    replyPinRef.current = {
      id: lastMessage.id,
      untilMs: steadyNow() + REPLY_PLACEMENT_PIN_SUPPRESS_MS,
    };
  }, [
    historyLoading,
    lastMessage,
    lastReplyHasText,
    placeLatestTurnFor,
    shouldPlaceLatestTurn,
    visibleMessages,
  ]);
  const replyPin = replyPinRef.current;
  const replyPinned =
    replyPin !== null &&
    replyPin.id === lastMessage?.id &&
    steadyNow() < replyPin.untilMs;
  useEffect(() => {
    if (!replyPinned || !replyPin) return;
    const timer = setTimeout(
      () => setReplyPinExpiry((tick) => tick + 1),
      Math.max(0, replyPin.untilMs - steadyNow()),
    );
    return () => clearTimeout(timer);
  }, [replyPin, replyPinned]);

  const dataChangeScrollOwner = resolveChatDataChangeScrollOwner({
    isFollowingLatest: scroll.isFollowingLatest,
    isStreaming: streaming,
    postSendPlacementPending:
      sendPinSuppressForId !== null ||
      replyPinned ||
      landingReplyId !== null,
  });
  const scrollOwnerRef = useRef(dataChangeScrollOwner);
  scrollOwnerRef.current = dataChangeScrollOwner;
  const historyAnchored = dataChangeScrollOwner === "history-anchor";
  const maintainVisibleContentPosition = useMemo(
    () => ({
      // Legend sets the native ScrollView prop from `data || size`, so `data`
      // keeps native MVCP on for the ScrollView's lifetime while `size` moves.
      data: true,
      size: historyAnchored,
      shouldRestorePosition: () => scrollOwnerRef.current === "history-anchor",
    }),
    [historyAnchored],
  );
  useEffect(() => {
    const grew = visibleMessages.length > prevLenRef.current;
    prevLenRef.current = visibleMessages.length;
    if (visibleMessages.length === 0) {
      setUnread(false);
      return;
    }
    const tail = visibleMessages[visibleMessages.length - 1];
    const quietTail =
      tail?.scheduleNotice !== undefined &&
      (tail.scheduleNoticeRun ?? [tail.scheduleNotice]).every(isAgentScheduleNotice);
    if (grew && scroll.awayFromBottom && !quietTail) setUnread(true);
  }, [visibleMessages, scroll.awayFromBottom]);

  useEffect(() => {
    if (!scroll.awayFromBottom) setUnread(false);
  }, [scroll.awayFromBottom]);

  useEffect(() => {
    if (!readAloud.enabled) {
      sawTurnRef.current = false;
      return;
    }
    if (streaming && !sawTurnRef.current) {
      for (const message of visibleMessages) {
        if (message.role === "assistant" && message.text.trim()) {
          spokenAssistantIdsRef.current.add(message.id);
        }
      }
      sawTurnRef.current = true;
    }
    if (!sawTurnRef.current) return;
    const latestAssistant = [...visibleMessages]
      .reverse()
      .find((message) => message.role === "assistant" && message.text.trim());
    if (
      !latestAssistant ||
      spokenAssistantIdsRef.current.has(latestAssistant.id)
    ) {
      return;
    }
    sawTurnRef.current = false;
    spokenAssistantIdsRef.current.add(latestAssistant.id);
    void speakReply(latestAssistant.text, latestAssistant.id);
  }, [visibleMessages, readAloud.enabled, streaming]);

  const wasStreamingRef = useRef(streaming);
  useEffect(() => {
    if (wasStreamingRef.current && !streaming) refreshLinkedWorkspaceApps();
    wasStreamingRef.current = streaming;
  }, [streaming]);

  const [realtimeVoiceOpen, setRealtimeVoiceOpen] = useState(false);
  const [voiceEnabled, setVoiceEnabledLocal] = useState(() =>
    getVoiceEnabled(),
  );
  useEffect(() => subscribeVoiceEnabled(setVoiceEnabledLocal), []);
  useEffect(() => {
    if (!voiceEnabled) setRealtimeVoiceOpen(false);
  }, [voiceEnabled]);

  const draftEmpty = useChatDraftSelector(draftStore, isDraftEmpty);
  const hasText = useChatDraftSelector(draftStore, draftHasText);

  const submit = useCallback(() => {
    tapMedium();
    const shouldPlaceLatestTurn = scroll.getShouldPlaceLatestTurn();
    const submitted = onSubmit();
    if (submitted && shouldPlaceLatestTurn) {
      setSendPinSuppressForId(submitted.userMessageId);
      pendingSendNudgeRef.current = {
        userMessageId: submitted.userMessageId,
      };
    } else if (submitted) {
      scroll.releaseFollow();
    }
    Keyboard.dismiss();
  }, [
    onSubmit,
    scroll.getShouldPlaceLatestTurn,
    scroll.nudgeAfterSend,
    scroll.releaseFollow,
  ]);

  const voiceSendInFlightRef = useRef(false);
  const submitRef = useRef(submit);
  submitRef.current = submit;

  const appendTranscript = useCallback(
    (text: string) => {
      const trimmedPrev = draftStore.get().trimEnd();
      draftStore.set(trimmedPrev ? `${trimmedPrev} ${text}` : text);
    },
    [draftStore],
  );

  const screenFocused = useIsFocused();
  const dictation = useDictation({
    onTranscript: appendTranscript,
    prewarm: screenFocused,
  });
  const prewarmDictation = dictation.prewarm;

  const {
    status: dictationStatus,
    start: startDictation,
    stop: stopDictation,
    cancel: cancelDictation,
    toggle: toggleDictation,
  } = dictation;
  const isListening = dictation.isRecording;
  const wasListeningRef = useRef(isListening);
  if (wasListeningRef.current !== isListening) {
    wasListeningRef.current = isListening;
    LayoutAnimation.configureNext(LAYOUT_SPRING);
  }

  const dictationStarting = dictation.isStarting;
  const toggleVoice = useCallback(async () => {
    if (dictationStatus === "idle" && !dictationStarting()) {
      // In-flight progressive TTS can otherwise apply Expo's playback audio
      // mode after recording starts. On iOS that mode stops every recorder.
      await startAfterStoppingReadAloud(() => startDictation());
      return;
    }
    await toggleDictation();
  }, [dictationStarting, dictationStatus, startDictation, toggleDictation]);
  const cancelDictationInput = useCallback(
    () => void cancelDictation(),
    [cancelDictation],
  );
  const confirmDictationInput = useCallback(
    () => void stopDictation(),
    [stopDictation],
  );

  const realtimeVoiceOpeningRef = useRef(false);
  const openRealtimeVoice = useCallback(async () => {
    if (!getVoiceEnabled()) return;
    if (!realtimeVoiceSignInRequired && !hasAiConsent()) {
      requestAiConsent();
      return;
    }
    if (realtimeVoiceOpeningRef.current) return;
    realtimeVoiceOpeningRef.current = true;
    tapMedium();
    try {
      // The system prompt suspends the app (Android reports it as `background`),
      // which would close a voice screen that had only just opened.
      const permission = realtimeVoiceSignInRequired
        ? ({ granted: true } as const)
        : await ensureMicrophonePermission();
      if (!permission.granted) {
        Alert.alert(
          "Microphone access needed",
          permission.canAskAgain
            ? "Stella needs access to your microphone for realtime voice. You can allow it the next time the system asks."
            : "Stella needs access to your microphone for realtime voice. Tap Open Settings and turn on Microphone.",
          permission.canAskAgain
            ? [{ text: "OK", style: "default" }]
            : [
                { text: "Cancel", style: "cancel" },
                {
                  text: "Open Settings",
                  style: "default",
                  onPress: () => {
                    void Linking.openSettings();
                  },
                },
              ],
        );
        return;
      }
      stopReadAloud();
      Keyboard.dismiss();
      setRealtimeVoiceOpen(true);
    } finally {
      realtimeVoiceOpeningRef.current = false;
    }
  }, [realtimeVoiceSignInRequired]);

  const performRealtimeVoiceAction = useCallback(
    async (request: string) =>
      onRealtimeVoiceAction ? onRealtimeVoiceAction(request) : null,
    [onRealtimeVoiceAction],
  );

  const stopAndSendVoice = useCallback(() => {
    if (voiceSendInFlightRef.current) return;
    voiceSendInFlightRef.current = true;
    void stopDictation()
      .then((transcript) => {
        if (transcript) submitRef.current();
      })
      .catch(() => undefined)
      .finally(() => {
        voiceSendInFlightRef.current = false;
      });
  }, [stopDictation]);

  const attachmentLimit = maxAttachments ?? CHAT_ATTACHMENT_MAX_COUNT;
  const acceptPicked = useCallback(
    (picked: readonly PickedAttachment[]) => {
      if (!onAddAttachments || picked.length === 0) return;
      tapLight();
      const { rejected } = onAddAttachments(picked);
      if (rejected > 0) {
        Alert.alert(
          t("chat.attachments.tooManyTitle"),
          t("chat.attachments.tooManyBody", { count: attachmentLimit }),
        );
      }
    },
    [attachmentLimit, onAddAttachments, t],
  );

  const imagePickAsAttachment = useCallback(
    (asset: ImagePicker.ImagePickerAsset): PickedAttachment =>
      asset.type === "video"
        ? {
            id: asset.assetId ?? asset.uri,
            uri: asset.uri,
            name: withMimeExtension(
              driveFileNameFor(asset.fileName ?? asset.uri, "file"),
              asset.mimeType ?? "video/quicktime",
            ),
            mimeType: asset.mimeType ?? "video/quicktime",
            sizeBytes: asset.fileSize ?? 0,
            kind: "file",
            video: true,
          }
        : {
            id: asset.assetId ?? asset.uri,
            uri: asset.uri,
            name: withMimeExtension(
              driveFileNameFor(asset.fileName ?? asset.uri, "image"),
              asset.mimeType ?? "image/jpeg",
            ),
            mimeType: asset.mimeType ?? "image/jpeg",
            sizeBytes: asset.fileSize ?? 0,
            kind: "image",
          },
    [],
  );

  const pickImage = useCallback(async () => {
    if (!enableAttachments || !onAddAttachments) return;
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert(
        t("chat.attachments.photosDeniedTitle"),
        t("chat.attachments.photosDeniedBody"),
      );
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images", "videos"],
      allowsMultipleSelection: true,
      quality: 0.75,
      selectionLimit: attachmentLimit,
      // HEIC bypasses the picker's `quality` JPEG re-encode (raw bytes pass
      // through), and desktop model providers can't decode HEIC. Ask PhotoKit
      // for the most compatible representation so library picks arrive as
      // JPEG at the picker level.
      preferredAssetRepresentationMode:
        ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
    });
    if (!result.canceled) {
      acceptPicked(result.assets.map(imagePickAsAttachment));
    }
  }, [
    acceptPicked,
    attachmentLimit,
    enableAttachments,
    imagePickAsAttachment,
    onAddAttachments,
    t,
  ]);

  const takePhoto = useCallback(async () => {
    if (!enableAttachments || !onAddAttachments) return;
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      Alert.alert(
        t("chat.attachments.cameraDeniedTitle"),
        t("chat.attachments.cameraDeniedBody"),
      );
      return;
    }
    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ["images"],
      quality: 0.75,
    });
    if (!result.canceled) {
      acceptPicked(result.assets.map(imagePickAsAttachment));
    }
  }, [
    acceptPicked,
    enableAttachments,
    imagePickAsAttachment,
    onAddAttachments,
    t,
  ]);

  const pickDocument = useCallback(async () => {
    if (!enableAttachments || !onAddAttachments) return;
    const result = await DocumentPicker.getDocumentAsync({
      multiple: true,
      // Copied into the app's cache so the URI stays readable after the
      // picker's security-scoped access is released.
      copyToCacheDirectory: true,
    });
    if (result.canceled) return;
    acceptPicked(
      result.assets.map((asset) => {
        const mimeType = asset.mimeType ?? "application/octet-stream";
        const kind = mimeType.startsWith("image/") ? "image" : "file";
        return {
          id: asset.uri,
          uri: asset.uri,
          name: driveFileNameFor(asset.name, kind),
          mimeType,
          sizeBytes: asset.size ?? 0,
          kind,
          ...(mimeType.startsWith("video/") ? { video: true as const } : {}),
        };
      }),
    );
  }, [acceptPicked, enableAttachments, onAddAttachments]);

  const rootRef = useRef<View>(null);
  const modelPickerAnchorRef = useRef<View>(null);
  const [addSheetOpen, setAddSheetOpen] = useState(false);
  // The picker a sheet choice asked for; it opens once the sheet is gone,
  // since iOS won't present a picker over a sheet that is still leaving.
  const afterAddSheetRef = useRef<(() => void) | null>(null);
  const [modelPickerAnchor, setModelPickerAnchor] = useState<AnchorRect | null>(
    null,
  );

  const chooseFromAddSheet = useCallback((action: () => void) => {
    afterAddSheetRef.current = action;
    setAddSheetOpen(false);
  }, []);
  const onAddSheetDismissed = useCallback(() => {
    const action = afterAddSheetRef.current;
    afterAddSheetRef.current = null;
    action?.();
  }, []);

  const catchUpVisible = useCatchUpIndicatorVisible(catchingUp);

  const [historyPaging] = useState(() => new ChatHistoryPaging());
  const requestHistoryNearPosition = useCallback(
    ({ contentOffset, contentSize, layoutMeasurement }: NativeScrollEvent) => {
      const page = historyPaging.takePage({
        conversationId,
        offsetY: contentOffset.y,
        contentHeight: contentSize.height,
        layoutHeight: layoutMeasurement.height,
        hasOlder: hasOlderHistory && Boolean(onLoadOlderHistory),
        hasNewer: hasNewerHistory && Boolean(onLoadNewerHistory),
        loading: historyPageLoading,
      });
      if (page === "older") void onLoadOlderHistory?.();
      if (page === "newer") void onLoadNewerHistory?.();
    },
    [
      conversationId,
      historyPaging,
      hasOlderHistory,
      hasNewerHistory,
      historyPageLoading,
      onLoadOlderHistory,
      onLoadNewerHistory,
    ],
  );
  const handleListScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      scroll.onScroll(e);
      requestHistoryNearPosition(e.nativeEvent);
    },
    [scroll.onScroll, requestHistoryNearPosition],
  );
  const handleListScrollSettle = scroll.onScrollSettle;
  // Scrolled up, the chat keeps what it reads back; back at its latest message, it lets go.
  const readingBack = scroll.awayFromBottom;
  useEffect(() => {
    if (!readingBack || !holdHistory) return;
    return holdHistory();
  }, [readingBack, holdHistory]);
  const handleListContentSizeChange = scroll.onListContentSizeChange;

  const onPressPlus = useCallback(() => {
    tapLight();
    Keyboard.dismiss();
    setAddSheetOpen(true);
  }, []);

  const modelPickerOptions = useMemo<PlusMenuOption[]>(() => {
    if (!composerModelPicker) return [];
    const disabled = Boolean(composerModelPicker.loading);
    const thinkingOptions: PlusMenuOption[] =
      composerModelPicker.effortOptions.length === 0
        ? []
        : [
            {
              id: "model-thinking",
              label: t("app.chat.miniModelPicker.reasoningEffortLabel"),
              icon: "brain",
              trailingLabel: composerModelPicker.effortLabel,
              disabled: composerModelPicker.loading,
              submenuTitle: t("app.chat.miniModelPicker.reasoningEffortLabel"),
              submenu: composerModelPicker.effortOptions.map((effort) => ({
                id: `model-effort-${effort.id}`,
                label: effort.label,
                icon: "brain",
                selected: effort.selected,
                disabled,
                onSelect: () => composerModelPicker.onSelectEffort(effort.id),
              })),
              onSelect: () => undefined,
            },
          ];
    const options: PlusMenuOption[] = [
      ...thinkingOptions,
      ...composerModelPicker.recentModels.map((model) => ({
        id: `model-recent-${model.id}`,
        label: model.label,
        icon: "cpu" as const,
        selected: model.selected,
        disabled: disabled || model.selected,
        onSelect: () => composerModelPicker.onSelectModel(model.id),
      })),
    ];
    return options;
  }, [composerModelPicker, t]);

  const onPressModelPicker = useCallback(() => {
    if (!composerModelPicker || !modelPickerAnchorRef.current) return;
    tapLight();
    composerModelPicker.onOpen();
    const measureAnchor = () => {
      modelPickerAnchorRef.current?.measureInWindow((x, y, width, height) => {
        setModelPickerAnchor({ x, y, width, height });
      });
    };
    if (Keyboard.isVisible()) {
      const sub = Keyboard.addListener("keyboardDidHide", () => {
        sub.remove();
        measureAnchor();
      });
      Keyboard.dismiss();
    } else {
      measureAnchor();
    }
  }, [composerModelPicker]);

  const dismissModelPicker = useCallback(() => setModelPickerAnchor(null), []);

  const [messageMenu, setMessageMenu] = useState<MessageMenuRequest | null>(
    null,
  );
  const dismissMessageMenu = useCallback(() => {
    setMessageMenu(null);
  }, []);

  const quoteMessage = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (onAddQuote) {
        onAddQuote(trimmed);
      } else {
        const quoted = quoteMessageText(trimmed);
        const current = draftStore.get();
        draftStore.set(
          current.trim() ? `${quoted}\n\n${current}` : `${quoted}\n\n`,
        );
      }
      setTimeout(() => inputRef.current?.focus(), 0);
    },
    [draftStore, onAddQuote],
  );

  const emoteLookup = useEmoteLookup();
  const messageMenuActions = useMemo<MessageMenuAction[]>(() => {
    if (!messageMenu) return [];
    const message = messageMenu.message;
    const text = message.text;
    if (!text.trim()) return [];
    const reactionEmote = message.reaction ? emoteLookup.shown.get(emoteShortcodeName(message.reaction) ?? "") : undefined;
    const emotes: Emote[] = message.role === "assistant" ? emotesInText(text, emoteLookup) : reactionEmote ? [reactionEmote] : [];
    const reportLabel = t("app.chat.emotes.report");
    return [
      {
        id: "reply",
        label: "Reply",
        icon: "reply",
        onSelect: () => {
          tapLight();
          quoteMessage(text);
        },
      },
      {
        id: "copy",
        label: "Copy",
        icon: "copy",
        onSelect: () => {
          tapLight();
          copyMessageText(text);
        },
      },
      {
        id: "select",
        label: "Select",
        icon: "select",
        selectsText: true,
        onSelect: tapLight,
      },
      {
        id: "share",
        label: "Share",
        icon: "share",
        onSelect: () => {
          tapLight();
          shareMessageText(text);
        },
      },
      ...(message.role === "assistant"
        ? [speakAloudMenuAction(text, message.id)]
        : []),
      ...emotes.map((emote) => ({
        id: `report-emote:${emote.name}`,
        label: emotes.length > 1 ? `${reportLabel}: ${emote.name}` : reportLabel,
        icon: "alert-circle" as const,
        onSelect: () => {
          tapLight();
          void reportEmote(emote, Platform.OS)
            .then(() => Alert.alert(t("app.chat.emotes.reported", { name: emote.name })))
            .catch(() => Alert.alert(t("app.chat.emotes.reportFailed")));
        },
      })),
    ];
  }, [messageMenu, quoteMessage, emoteLookup, t]);
  const messageMenuSelectableText = useMemo(() => {
    if (!messageMenu) return "";
    const { role, text } = messageMenu.message;
    return role === "assistant"
      ? selectableMarkdownText(stripInlineViews(presentAssistantText(text)))
      : text.trim();
  }, [messageMenu]);

  const handleListScrollBeginDrag = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      pendingSendNudgeRef.current = null;
      scroll.onScrollBeginDrag();
      historyPaging.beginDrag(conversationId);
      requestHistoryNearPosition(e.nativeEvent);
    },
    [
      conversationId,
      historyPaging,
      requestHistoryNearPosition,
      scroll.onScrollBeginDrag,
    ],
  );
  const handleListScrollEndDrag = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      historyPaging.endDrag(e.nativeEvent.velocity?.y);
      handleListScrollSettle();
    },
    [handleListScrollSettle, historyPaging],
  );
  const handleListMomentumScrollBegin = useCallback(
    () => historyPaging.beginMomentum(),
    [historyPaging],
  );
  const handleListMomentumScrollEnd = useCallback(() => {
    historyPaging.endScroll();
    handleListScrollSettle();
  }, [handleListScrollSettle, historyPaging]);

  const keyExtractor = useCallback((item: ChatMessage) => item.id, []);
  const activeAssistantId =
    streaming && lastMessage?.role === "assistant" ? lastMessage.id : null;
  const latestUserMessageId =
    lastMessage?.role === "user" ? lastMessage.id : null;
  useEffect(() => {
    if (!activeAssistantId) {
      scroll.clearActiveAssistantLayout();
    }
  }, [activeAssistantId, scroll.clearActiveAssistantLayout]);

  const activeMenuMessageId = messageMenu?.message.id ?? null;
  const timeHeaders = useMemo(
    () => timestampHeaders(visibleMessages),
    [visibleMessages],
  );
  const receipt = useMemo(
    () => readReceipt(visibleMessages),
    [visibleMessages],
  );
  const onOpenStellaFile = useMemo(
    () =>
      onOpenArtifact
        ? (path: string, gallery?: readonly string[]) =>
            onOpenArtifact(
              stellaFileChatArtifact(path, conversationId ?? ""),
              gallery?.map((entry) =>
                stellaFileChatArtifact(entry, conversationId ?? ""),
              ),
            )
        : undefined,
    [onOpenArtifact, conversationId],
  );
  const scrollLayoutRef = useRef(scroll);
  scrollLayoutRef.current = scroll;
  const onActiveAssistantLayout = useCallback(
    (event: LayoutChangeEvent) =>
      scrollLayoutRef.current.onActiveAssistantLayout(event),
    [],
  );
  const onLatestUserLayout = useCallback(
    (id: string, event: LayoutChangeEvent) =>
      scrollLayoutRef.current.onLatestUserLayout(id, event),
    [],
  );
  const rowStyles = useMemo(() => makeMessageRowStyles(colors), [colors]);
  const rowActions = useMemo<MessageRowActions>(
    () => ({
      onOpenArtifact,
      onOpenStellaFile,
      onOpenMessageMenu: setMessageMenu,
      onOpenReply: setReplyFocus,
    }),
    [onOpenArtifact, onOpenStellaFile],
  );
  const menuCloneRowActions = useMemo<MessageRowActions>(
    () => ({
      onOpenMessageMenu: setMessageMenu,
    }),
    [],
  );
  const rowEnv = useMemo<ChatRowEnv>(
    () => ({
      conversationId: conversationId ?? "",
      colors,
      rowStyles,
      timestampHeaderStyle: styles.timestampHeader,
      actions: rowActions,
      desktopAccess,
      timeHeaders,
      receipt,
      replyContexts,
      carriedQuotes: quoteCarry.carried,
      forwardedQuotes: quoteCarry.forwarded,
      hiddenAgentChipIds,
      showAgentCards: SHOW_AGENT_CARDS,
      lastMessageId: lastMessage?.id ?? null,
      historyLoading,
      activeAssistantId,
      latestUserMessageId,
      placingReplyId,
      activeMenuMessageId,
      seenMessageIds: seenMessageIdsRef.current,
      onActiveAssistantLayout,
      onLatestUserLayout,
    }),
    [
      conversationId,
      colors,
      rowStyles,
      styles.timestampHeader,
      rowActions,
      desktopAccess,
      timeHeaders,
      receipt,
      replyContexts,
      quoteCarry,
      hiddenAgentChipIds,
      lastMessage?.id,
      historyLoading,
      activeAssistantId,
      latestUserMessageId,
      placingReplyId,
      activeMenuMessageId,
      onActiveAssistantLayout,
      onLatestUserLayout,
    ],
  );
  const [rowEnvStore] = useState(() => createChatRowEnvStore(rowEnv));
  rowEnvStore.stage(rowEnv);
  useLayoutEffect(() => rowEnvStore.publish(), [rowEnv, rowEnvStore]);
  const renderItem = useCallback(
    ({ item }: LegendListRenderItemProps<ChatMessage>) => {
      return (
        <View
          style={styles.listRow}
          onLayout={(event) =>
            scroll.onRowLayout(item.id, event.nativeEvent.layout)
          }
        >
          <ChatListRow item={item} store={rowEnvStore} />
        </View>
      );
    },
    [rowEnvStore, styles.listRow, scroll.onRowLayout],
  );
  const getItemType = useCallback(
    (item: ChatMessage) =>
      item.id.startsWith(INLINE_ASK_RECORD_PREFIX) ? "ask-record" : item.role,
    [],
  );

  const sentMessageId = useMemo(
    () => visibleMessages.findLast((message) => message.role === "user")?.id,
    [visibleMessages],
  );
  const overdueStop = useOverdueStop({
    working: streaming,
    messageId: sentMessageId,
    stop: onStop,
  });
  // While a reply viewer is open the chat under it holds still: what the viewer reads back
  // (thousands of records for an old task) reaches the list once, when it closes, instead of
  // re-laying it out page by page.
  const heldListMessagesRef = useRef(listMessages);
  if (!replyFocus) heldListMessagesRef.current = listMessages;
  const shownListMessages = replyFocus ? heldListMessagesRef.current : listMessages;
  const listHeader = useMemo(
    () =>
      historyNotice ? (
        <View style={styles.historyNotice}>
          <Text style={styles.historyNoticeText}>{historyNotice}</Text>
        </View>
      ) : null,
    [historyNotice, styles],
  );
  const listFooter = useMemo(
    () => (
      <View style={styles.chatTail}>
        <SafeguardChatCard
          conversationId={conversationId}
          replying={streaming}
          colors={colors}
          onGrew={scroll.scrollToBottom}
        />
        <WorkingIndicator
          active={workingIndicator?.active ?? streaming}
          exitImmediately={workingIndicator?.exitImmediately}
          status={workingIndicator?.status}
          toolName={workingIndicator?.toolName}
          toolCallId={workingIndicator?.toolCallId}
          onStop={overdueStop}
          onScreen={!scroll.tailOffscreen}
          vacateFor={landingReplyId}
        />
      </View>
    ),
    [
      streaming,
      workingIndicator,
      overdueStop,
      styles.chatTail,
      scroll.tailOffscreen,
      scroll.scrollToBottom,
      landingReplyId,
      conversationId,
      colors,
    ],
  );

  const search = useChatSearch();
  const searchOpen = search.isOpen;
  const searchQuery = search.query.trim();
  const searchActive = searchQuery.length > 0;
  const searchResults = useChatSearchResults(
    visibleMessages,
    searchOpen,
    searchQuery,
  );

  const jumpToMessage = useCallback(
    (index: number) => {
      search.close();
      setTimeout(() => {
        scroll.listRef.current?.scrollToIndex({
          index,
          animated: true,
          viewOffset: topInset,
        });
      }, 60);
    },
    [search, scroll.listRef, topInset],
  );

  const empty = listMessages.length === 0;
  const composerHasContent =
    !draftEmpty ||
    (attachments?.length ?? 0) > 0 ||
    (quotes?.length ?? 0) > 0 ||
    (pastedTexts?.length ?? 0) > 0;
  const canSubmit =
    sendReady &&
    (hasText ||
      (attachments?.length ?? 0) > 0 ||
      (quotes?.length ?? 0) > 0 ||
      (pastedTexts?.length ?? 0) > 0);
  const dictationInline = isListening && !hasText;

  useEffect(() => {
    if (!composerModelPicker || dictationInline) {
      setModelPickerAnchor(null);
    }
  }, [composerModelPicker, dictationInline]);

  const showRealtimeVoice = Boolean(
    voiceEnabled &&
      serverFeatures.realtimeVoice &&
      livePlanVoice &&
      realtimeVoiceConversationId &&
      (onRealtimeVoiceAction || realtimeVoiceDesktopAccess) &&
      composerEnabled &&
      !offline &&
      !composerHasContent &&
      dictationStatus === "idle",
  );
  const onComposerFocus = useCallback(() => {
    prewarmDictation();
    if (askActiveRef.current && !askCollapsedRef.current) {
      LayoutAnimation.configureNext(LAYOUT_SPRING);
      setAskCollapsed(true);
    }
  }, [prewarmDictation]);
  const askRoom = useMemo<AskRoom | undefined>(
    () =>
      paneHeight > 0
        ? {
            belowTopBar: paneHeight - topInset - ASK_TOP_GAP,
            topBar: Math.max(0, topInset - safeAreaTop),
            keyboardLift,
            keyboardOpenLift,
          }
        : undefined,
    [keyboardLift, keyboardOpenLift, paneHeight, safeAreaTop, topInset],
  );

  const listContentContainerStyle = useMemo(
    () => [
      styles.list,
      { paddingTop: topInset + LIST_TOP_GAP, paddingBottom: listBottomInsetPx },
    ],
    [styles.list, listBottomInsetPx, topInset],
  );
  const emptyStateStyle = useMemo(
    () => [styles.emptyState, { paddingTop: topInset }],
    [styles.emptyState, topInset],
  );
  const taperHeight = topInset + TOP_TAPER_TAIL;
  const taperSolidStop =
    topInset > 0 ? Math.min(1, safeAreaTop / taperHeight) : 0;
  const taperBackdropOffset = shellTopInset - topInset;
  const topTaper = useMemo(
    () => (
      <View
        style={[styles.topTaper, { height: taperHeight }]}
        pointerEvents="none"
        collapsable={false}
      >
        <MaskedView
          style={StyleSheet.absoluteFill}
          maskElement={
            <LinearGradient
              colors={["#000", "#000", "rgba(0,0,0,0)"]}
              locations={[0, taperSolidStop, 1]}
              style={StyleSheet.absoluteFill}
            />
          }
        >
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: -taperBackdropOffset,
              height: screenHeight,
            }}
          >
            <AppBackdrop />
          </View>
        </MaskedView>
      </View>
    ),
    [
      screenHeight,
      styles.topTaper,
      taperBackdropOffset,
      taperHeight,
      taperSolidStop,
    ],
  );
  return (
    <ReplyHandoffContext.Provider value={replyHandoffController}>
      <View
        ref={rootRef}
        collapsable={false}
        style={styles.screen}
        onLayout={onPaneLayout}
      >
        <View
          style={styles.viewport}
        >
          {historyLoading ? (
            <View style={emptyStateStyle} />
          ) : empty ? (
            <Pressable style={emptyStateStyle} onPress={() => Keyboard.dismiss()}>
              {emptyContent}
            </Pressable>
          ) : (
            <>
              <Reanimated.View style={[styles.messageList, listKeyboardStyle]}>
                <LegendList<ChatMessage>
                  ref={scroll.listRef}
                  pointerEvents={replyFocus ? "none" : "auto"}
                  accessibilityElementsHidden={Boolean(replyFocus)}
                  importantForAccessibility={
                    replyFocus ? "no-hide-descendants" : "auto"
                  }
                  style={styles.messageList}
                  contentContainerStyle={listContentContainerStyle}
                  data={shownListMessages}
                  estimatedItemSize={64}
                  renderItem={renderItem}
                  keyExtractor={keyExtractor}
                  getItemType={getItemType}
                  ListHeaderComponent={listHeader}
                  ListFooterComponent={listFooter}
                  onScroll={handleListScroll}
                  onScrollBeginDrag={handleListScrollBeginDrag}
                  onScrollEndDrag={handleListScrollEndDrag}
                  onMomentumScrollBegin={handleListMomentumScrollBegin}
                  onMomentumScrollEnd={handleListMomentumScrollEnd}
                  onContentSizeChange={handleListContentSizeChange}
                  onLayout={scroll.onListLayout}
                  scrollEventThrottle={16}
                  showsVerticalScrollIndicator={false}
                  keyboardDismissMode="on-drag"
                  fadingEdgeLength={EDGE_FADE}
                  initialScrollAtEnd={initialScrollAtEndRef.current === true}
                  maintainVisibleContentPosition={maintainVisibleContentPosition}
                  maintainScrollAtEnd={
                    dataChangeScrollOwner === "legend-tail"
                      ? LEGEND_TAIL_SCROLL_AT_END
                      : false
                  }
                />
              </Reanimated.View>
              {/* Android's native MaskedView does not implement pointerEvents.
                  Keep touch exclusion on a real RN View around the whole mask,
                  including its screen-height backdrop child. */}
              {topTaper}
            </>
          )}
          {replyFocus && (
            <ReplyViewer
              key={`${conversationId}:${replyFocus.kind === "agent" ? replyFocus.threadId : replyFocus.id}`}
              bottomReserve={footerHeight}
              root={replyFocus}
              messages={visibleMessages}
              colors={colors}
              onClose={closeReplyFocus}
              hasOlder={hasOlderHistory}
              loadingOlder={historyPageLoading}
              readOlderPage={readOlderHistoryPage}
              holdHistory={holdHistory}
              historyNotice={historyNotice}
              renderMessage={(item, contexts) => (
                <ChatMessageRow
                  item={item}
                  conversationId={conversationId ?? ""}
                  animate={false}
                  styles={rowStyles}
                  colors={colors}
                  menuActive={false}
                  actions={rowActions}
                  carriedQuotes={quoteCarry.carried.get(item.id)}
                  quotesForwarded={quoteCarry.forwarded.has(item.id)}
                  contextRef={contexts.contexts.get(item.id)}
                  contextStatus={contextStatusFor(
                    contexts,
                    contexts.contexts.get(item.id),
                  )}
                  desktopAccess={desktopAccess}
                />
              )}
            />
          )}
          <View
            pointerEvents={replyFocus ? "none" : "box-none"}
            style={[
              StyleSheet.absoluteFill,
              replyFocus ? styles.hiddenWhileFocused : null,
            ]}
          >
            {!searchOpen ? (
              <CatchUpPill
                visible={catchUpVisible}
                top={topInset + CATCH_UP_PILL_GAP}
                colors={colors}
              />
            ) : null}
            {!historyLoading && !empty ? (
              <Reanimated.View
                pointerEvents="box-none"
                style={[StyleSheet.absoluteFill, composerKeyboardStyle]}
              >
                <ScrollToBottomFab
                  visible={scroll.awayFromBottom}
                  hasUnread={unread}
                  onPress={scroll.scrollToBottom}
                  colors={colors}
                  bottomOffset={footerHeight + FLOATING_CONTROL_GAP}
                />
              </Reanimated.View>
            ) : null}
          </View>
          {searchOpen && searchActive ? (
            <ChatSearchResults
              results={searchResults}
              query={searchQuery}
              topInset={topInset}
              colors={colors}
              onSelect={jumpToMessage}
            />
          ) : null}
        </View>

        <Reanimated.View
          style={[
            styles.footerOverlay,
            composerKeyboardStyle,
            searchOpen && styles.hiddenFooter,
          ]}
          onLayout={onFooterLayout}
          pointerEvents={searchOpen ? "none" : "box-none"}
        >
          {offline ? (
            <View style={styles.offlineNotice} pointerEvents="none">
              <Icon name="wifi-off" size={13} color={colors.textMuted} />
              <Text
                style={styles.offlineNoticeText}
                maxFontSizeMultiplier={CONTENT_MAX_FONT_SCALE}
              >
                You're offline
              </Text>
            </View>
          ) : null}
          <Composer
            colors={colors}
            inputRef={inputRef}
            draftStore={draftStore}
            enabled={composerEnabled}
            placeholder={placeholder}
            intervention={composerIntervention}
            compact={askActive && !askCollapsed}
            askCollapsed={askActive && askCollapsed}
            onExpandAsk={expandAsk}
            askRoom={askRoom}
            bottomPad={composerBottomPad}
            draftEmpty={draftEmpty}
            hasText={hasText}
            canSubmit={canSubmit}
            onSubmit={submit}
            onInputFocus={onComposerFocus}
            onPressPlus={onPressPlus}
            dictationStatus={dictationStatus}
            onToggleVoice={toggleVoice}
            onCancelDictation={cancelDictationInput}
            onConfirmDictation={confirmDictationInput}
            onStopAndSendVoice={stopAndSendVoice}
            showRealtimeVoice={showRealtimeVoice}
            onOpenRealtimeVoice={openRealtimeVoice}
            modelPicker={composerModelPicker}
            modelPickerAnchorRef={modelPickerAnchorRef}
            onPressModelPicker={onPressModelPicker}
            quotes={quotes}
            onRemoveQuote={onRemoveQuote}
            attachments={attachments}
            onRemoveAttachment={onRemoveAttachment}
            pastedTexts={pastedTexts}
            onAddPastedText={onAddPastedText}
            onRemovePastedText={onRemovePastedText}
            onRetryAttachment={onRetryAttachment}
          />
        </Reanimated.View>
        <AddContextSheet
          visible={addSheetOpen}
          onClose={() => setAddSheetOpen(false)}
          onDismissed={onAddSheetDismissed}
          onCamera={
            enableAttachments
              ? () => chooseFromAddSheet(() => void takePhoto())
              : undefined
          }
          onPhotos={
            enableAttachments
              ? () => chooseFromAddSheet(() => void pickImage())
              : undefined
          }
          onFiles={
            enableAttachments
              ? () => chooseFromAddSheet(() => void pickDocument())
              : undefined
          }
          readAloud={readAloud.enabled}
          onReadAloudChange={
            serverFeatures.readAloud
              ? (next) => void readAloud.setEnabled(next)
              : undefined
          }
        />
        {messageMenu && messageMenuActions.length > 0 ? (
          <MessageContextMenu
            key={messageMenu.message.id}
            rect={messageMenu.anchor}
            side={messageMenu.message.role === "user" ? "right" : "left"}
            bubble={
              <ChatMessageRow
                item={messageMenu.message}
                conversationId={conversationId ?? ""}
                animate={false}
                styles={rowStyles}
                colors={colors}
                menuActive={false}
                actions={menuCloneRowActions}
                menuClone
              />
            }
            selectableText={messageMenuSelectableText}
            actions={messageMenuActions}
            colors={colors}
            onReplyWithText={quoteMessage}
            onDismiss={dismissMessageMenu}
          />
        ) : null}
        <PlusMenuPopover
          visible={Boolean(modelPickerAnchor) && modelPickerOptions.length > 0}
          anchor={modelPickerAnchor}
          options={modelPickerOptions}
          onDismiss={dismissModelPicker}
          colors={colors}
          containerRef={rootRef}
          minWidth={320}
          wrapLabels
        />
        <RealtimeVoiceOverlay
          visible={realtimeVoiceOpen}
          conversationId={realtimeVoiceConversationId}
          execution={realtimeVoiceExecution}
          desktopAccess={realtimeVoiceDesktopAccess}
          signInRequired={realtimeVoiceSignInRequired}
          messages={messages}
          tasks={activityTasks ?? []}
          chatBusy={streaming}
          onPerformAction={performRealtimeVoiceAction}
          onClose={() => setRealtimeVoiceOpen(false)}
        />
      </View>
    </ReplyHandoffContext.Provider>
  );
}

const makeStyles = (colors: Colors) =>
  StyleSheet.create({
    historyNotice: { paddingVertical: 12, alignItems: "center" },
    historyNoticeText: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 12.5,
    },
    screen: {
      flex: 1,
      marginHorizontal: -SHELL_CONTENT_PADDING,
      position: "relative",
    },
    footerOverlay: {
      bottom: 0,
      left: 0,
      position: "absolute",
      right: 0,
    },
    viewport: { flex: 1, minHeight: 0, position: "relative" },
    hiddenWhileFocused: { display: "none" },
    messageList: { flex: 1 },
    topTaper: {
      left: 0,
      position: "absolute",
      right: 0,
      top: 0,
    },
    list: {
      paddingHorizontal: CHAT_HORIZONTAL_INSET,
    },
    listRow: { paddingBottom: MESSAGE_LIST_GAP },
    chatTail: {
      minHeight: CHAT_TAIL_GAP - MESSAGE_LIST_GAP,
      paddingTop: ASSISTANT_ROW_PAD_VERTICAL,
      justifyContent: "flex-start",
    },
    emptyState: {
      alignItems: "center",
      flex: 1,
      justifyContent: "center",
    },
    hiddenFooter: {
      display: "none",
    },
    timestampHeader: {
      alignSelf: "center",
      color: colors.textMuted,
      fontFamily: fonts.sans.medium,
      fontSize: 12,
      letterSpacing: -0.1,
      paddingBottom: 10,
      paddingTop: 14,
    },
    offlineNotice: {
      alignItems: "center",
      alignSelf: "center",
      flexDirection: "row",
      gap: 6,
      paddingBottom: 2,
      paddingTop: 4,
    },
    offlineNoticeText: {
      color: colors.textMuted,
      fontFamily: fonts.sans.medium,
      fontSize: 12,
      letterSpacing: -0.1,
    },
  } as const);
