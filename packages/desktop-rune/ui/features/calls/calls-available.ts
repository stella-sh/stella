// Whether this account's server can carry calls: `callsAvailable` in its Messages inbox, true only where the
// server has a Realtime app to relay them. An older server leaves it out, which reads as no calls; a server that
// gains the Realtime app shows calls at the next inbox (launch or reconnect), with no update to the app.

import { useSocialInboxValue } from "../messages/social-source";

export const useCallsAvailable = (): boolean => useSocialInboxValue((inbox) => inbox?.callsAvailable === true);
