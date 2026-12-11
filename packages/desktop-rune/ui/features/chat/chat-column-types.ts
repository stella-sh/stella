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
    /** What a turn on another computer waits on that only the person can give; it replaces the thinking text. */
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
    /** The running turn started after the newest reply landed (`TurnRun.afterReply`): that reply doesn't stand in for it. */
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
    loadOlder?: () => boolean | void | Promise<boolean>;
    /** Why the history stops where it does, shown at its top. */
    notice?: string | null;
    /** The chat is back at its latest message: drop what was read back past the usual window. */
    releaseOlder?: () => void;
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
  /** Whether a send goes through with text in the draft, and with none (an attachment or context
   * alone). The composer, which follows the draft, picks one, so typing doesn't re-render the
   * column's owner. */
  submittable: ComposerSubmittable;
  focusRequestId?: number;
  requestFocus?: () => void;
  onSend: () => void;
  /** Send pressed on a dictation: takes the draft as a sent voice bubble (null: send once transcribed). */
  onSendVoice?: (spoken: SpokenEstimate) => VoiceSendTarget | null;
  onStop: () => void;
};

export type ChatColumnScroll = {
  list: ChatListBinding;
  /** Where the list stands; read one flag with `useChatScrollFlag`. */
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
