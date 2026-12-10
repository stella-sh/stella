// A conversation with people (Stella Messages) in the phone chat's place. The phone build swaps this
// for packages/mobile-rune/js/replace/ui/chat/people-slot.tsx; elsewhere there is none.
import type { ReactNode } from "react";

export const usePeopleConversationId = (): string | null => null;
export const peopleScrollId = (conversationId: string) => `people-timeline-${conversationId}`;
export function PeopleTimeline(_props: { conversationId: string; topPad: number; bottomInset: number }): ReactNode {
  return null;
}
export function PeopleComposer(_props: { conversationId: string }): ReactNode {
  return null;
}
