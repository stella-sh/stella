import type { ReactNode } from "react";
import type { BoxProps } from "rune-jsx/props";

export type HeldMessage = {
  role: "user" | "assistant";
  messageKey: string;
  /** The message's own text (markdown for a reply): what Copy, Share and Reply take. */
  text: string;
  /** The text the bubble shows (a reply's Markdown with attachment-only lines dropped), for Select. */
  shown: string;
  onReply: ((text: string) => void) | null;
  readAloud: boolean;
  /** Which reply this is, for the phone's Report response; null for anything that isn't one. */
  report?: { conversationId: string; messageId: string } | null;
  /** A message from or to people (Stella Messages): its own actions in place of the chat's, and a row of quick reactions. */
  people?: {
    actions: Array<{ id: string; label: string; icon: string; destructive?: boolean; afterClose?: boolean; run: () => void }>;
    reactions: string[];
    /** Emotes to react with (`:name:` and its picture), offered above the standard reactions. */
    emotes?: Array<{ code: string; url: string }>;
    react: (emoji: string) => void;
  };
};

/**
 * A message's bubble. The desktop opens its right-click menu from the row; the phone swaps this
 * for packages/mobile's press-and-hold menu (mobile-rune/js/replace/ui/chat/held-bubble.tsx),
 * which draws `children(true)` again, lifted over the dimmed chat.
 */
export function HeldBubble({ bubble, children }: { message: HeldMessage; bubble: BoxProps; children: (lifted: boolean) => ReactNode }) {
  return <col {...bubble}>{children(false)}</col>;
}
