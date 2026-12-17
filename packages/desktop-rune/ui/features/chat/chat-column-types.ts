import type { HistoryBound } from "@/features/cloud/history-bound";
import type { VoiceSendTarget } from "@/features/dictation/services/voice-sends";
import type { SpokenEstimate } from "@stella/contracts/dictation-estimate";
import type { ChatListBinding } from "@/chat/use-chat-scroll-management";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type {
  EventRecord,
  TaskItem,
} from "@/features/chat/lib/event-transforms";

export type { EventRecord };
import type { ChatContext } from "@/shared/types/desktop";
import type { ComposerMessageStore } from "@/features/chat/hooks/use-composer-message-state";
import type { ChatScrollFlagStore } from "@/features/chat/chat-scroll-flags";

export type ChatColumnConversation = {
  extraTail?: ReactNode;
  tasks: TaskItem[];
  tasksLoaded: boolean;
  activity: {
    activities: EventRecord[];
    hasOlder: boolean;
    isLoadingOlder: boolean;
    loadOlder: () => void;
  };
  files: {
    files: EventRecord[];
    hasOlder: boolean;
    isLoadingOlder: boolean;
    loadOlder: () => void;
  };
  streaming: {
    isStreaming: boolean;
    runtimeStatusText?: string | null;
    heldStatusText?: string | null;
    activeToolCallId?: string | null;
    activeToolName?: string | null;
    latestCompletedTool?: {
      toolName: string;
      toolCallId: string;
      exitCode?: number;
    } | null;
    hasToolActivity?: boolean;
    isToolActive?: boolean;
    answerLanded?: boolean;
    turnAfterReply?: boolean;
    isCompacting?: boolean;
    pendingUserMessageId: string | null;
  };
  history: {
    hasOlderMessages: boolean;
    hasNewerMessages: boolean;
    isLoadingOlder: boolean;
    isLoadingNewer: boolean;
    isInitialLoading: boolean;
    /** The first window of a chat opened with nothing held is still arriving. */
    isOpening?: boolean;
    loadOlder?: () => boolean | void | Promise<boolean>;
    notice?: string | null;
    releaseOlder?: () => void;
    /** At the chat's end: let go of the oldest history held past `bound`, where nothing shown would change. */
    bound?: (bound: HistoryBound) => void;
  };
};

export type ComposerSubmittable = { withText: boolean; withoutText: boolean };

export const canSubmitDraft = (submittable: ComposerSubmittable, message: string): boolean =>
  message.trim().length > 0 ? submittable.withText : submittable.withoutText;

export type ChatColumnComposer = {
  messageStore: ComposerMessageStore;
  setMessage: Dispatch<SetStateAction<string>>;
  chatContext: ChatContext | null;
  setChatContext: Dispatch<SetStateAction<ChatContext | null>>;
  selectedText: string | null;
  setSelectedText: Dispatch<SetStateAction<string | null>>;
  submittable: ComposerSubmittable;
  focusRequestId?: number;
  requestFocus?: () => void;
  onSend: () => void;
  onSendVoice?: (spoken: SpokenEstimate) => VoiceSendTarget | null;
  onStop: () => void;
};

export type ChatColumnScroll = {
  list: ChatListBinding;
  flags: ChatScrollFlagStore;
  noteManualScroll: () => void;
  getIsFollowing: () => boolean;
  scrollToBottom: (behavior?: "instant" | "smooth") => void;
  thumbRef: (el: HTMLDivElement | null) => void;
  isOpeningScroll?: boolean;
};

export type ChatColumnProps = {
  conversation: ChatColumnConversation;
  composer: ChatColumnComposer;
  scroll: ChatColumnScroll;
  composerEntering?: boolean;
  conversationId: string | null;
};
