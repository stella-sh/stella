import type { TurnConnectPlan } from "@/features/chat/lib/derive-turn-connect-plan";
import type {
  Attachment,
  ChannelEnvelope,
} from "@/features/chat/lib/event-transforms";
import type { DisplayPayload } from "@stella/contracts/desktop/display-payload";
import type { AgentResponseTarget } from "@/features/chat/streaming/streaming-types";
import type { TurnMapArtifact } from "@/features/chat/lib/derive-turn-map-artifacts";
import type { PastedTextDescriptor } from "@/features/chat/lib/paste-context";
import type { ToolActivityGroup } from "@/features/chat/lib/tool-activity";
import type { ConversationFileEntry } from "@/features/workspace-display/derive-conversation-files";
import type { AgentCompletionSection } from "@/features/chat/lib/agent-completion";
import type { OfficePreviewRef } from "@stella/contracts/office-preview";
import type { VoiceSessionSummaryMetadata } from "@stella/contracts/local-chat";
import type { ReminderMark } from "@stella/contracts/reminders";
import type { WelcomeMark } from "@stella/contracts/welcome-message";
import type { ScheduleNoticeCard } from "@stella/contracts/schedule-notice";
import type { ReplyRef } from "@stella/contracts/reply-refs";
import type { UserAskRecord } from "@stella/contracts/user-ask-deck";

export type VoiceRowState = "transcribing" | "failed" | "leaving";

export type UserRowViewModel = {
  kind: "user";
  id: string;
  text: string;
  timestampMs?: number;
  arrivedAt?: number;
  windowLabel?: string;
  windowPreviewImageUrl?: string;
  appSelectionLabels?: string[];
  activityLabel?: string;
  viewAction?: import("@stella/contracts/backend/views").ViewAction;
  pastedTexts?: PastedTextDescriptor[];
  quotedText?: string;
  canvasAction?: { canvas: string; chip: string };
  reaction?: string;
  reactionAt?: number;
  attachments: Attachment[];
  sendFailed?: string;
  /** Sent here but not taken by Stella yet (still in this device's outbox). */
  sendPending?: boolean;
  voice?: VoiceRowState;
  voiceShape?: string;
  channelEnvelope?: ChannelEnvelope;
  hidden?: boolean;
  spawnedThreadIds?: string[];
  spawnedDescriptions?: string[];
};

export type AssistantRowViewModel = {
  kind: "assistant";
  id: string;
  text: string;
  timestampMs?: number;
  cacheKey: string;
  sourceMessageId?: string;
  sourceMessageSequence?: number;
  toolEventSummary?: {
    totalCount: number;
    loadedCount: number;
    truncated: boolean;
    totalCountIsLowerBound?: boolean;
    detailLoaded?: boolean;
    detailCursor?: { timestamp: number; id: string; sequence?: number };
    detailHasMore?: boolean;
    livePinsPending?: boolean;
  };
  arrivedAt?: number;
  isIntraTurn?: boolean;
  responseTarget?: AgentResponseTarget;
  replyRefs?: ReplyRef[];
  agentLabelIds?: string[];
  replyToUserMessageId?: string;
  spawnedThreadIds?: string[];
  spawnedDescriptions?: string[];
  officePreviewRef?: OfficePreviewRef;
  linkedFiles?: ConversationFileEntry[];
  resourcePayload?: DisplayPayload;
  viewPayloads?: DisplayPayload[];
  inlineImagePayloads?: DisplayPayload[];
  mapArtifacts?: TurnMapArtifact[];
  askRecords?: UserAskRecord[];
  connectPlan?: TurnConnectPlan;
  sourceDiffPayloads?: DisplayPayload[];
  voiceSession?: VoiceSessionSummaryMetadata;
  reminder?: ReminderMark;
  welcome?: WelcomeMark;
  scheduleNotice?: ScheduleNoticeCard;
  scheduleNoticeRun?: ScheduleNoticeCard[];
  toolActivity?: ToolActivityGroup;
  backgroundWork?: {
    threadIds: string[];
    completedThreadIds: string[];
    failedThreadIds?: string[];
    stoppedThreadIds?: string[];
    supersededThreadIds?: string[];
    descriptions: Record<string, string>;
    statusTexts?: Record<string, string>;
    progressTexts?: Record<string, string>;
    followUpThreadIds?: string[];
    spawnedAtMs?: Record<string, number>;
    startEventIdsByThread: Record<string, string>;
    attemptGenerationsByThread?: Record<string, number>;
    rootRunIdsByThread: Record<string, string>;
    terminalEventIdsByThread?: Record<string, string>;
    cardId: string;
    completionSections?: AgentCompletionSection[];
  };
  agentCompletion?: {
    sections: AgentCompletionSection[];
  };
};

export type EventRowViewModel = UserRowViewModel | AssistantRowViewModel;
