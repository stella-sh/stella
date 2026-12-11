// Whether this account's server can carry calls (`callsAvailable` in its Messages inbox). Absent reads as no:
// no "a call is going on" notices or marks; call lines already in a conversation still read.
import { useSocialInboxValue } from "../../../../desktop-rune/ui/features/messages/social-source";

export const useCallsAvailable = (): boolean => useSocialInboxValue((inbox) => inbox?.callsAvailable === true);
