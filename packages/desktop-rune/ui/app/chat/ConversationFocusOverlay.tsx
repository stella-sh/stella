// The phone's chat column opens the focus overlay through this path: the phone build swaps it for its own
// (packages/mobile-rune/js/replace/ui/app/chat/ConversationFocusOverlay.tsx), which itself builds on ../../chat's.
export { ConversationFocusOverlay } from "../../chat/ConversationFocusOverlay";
