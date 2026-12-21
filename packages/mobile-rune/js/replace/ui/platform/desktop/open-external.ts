// The phone's desktop-ui platform/desktop/open-external.ts: links open as on a computer, except
// Google's sign-in for connecting Gmail, Calendar and Drive (the chat's connect card, onboarding's
// Gmail card, the Email page), which runs in the app's web sign-in and finishes the connection
// here (ui/phone/connect-claim.ts).

import { openExternalUrl as openOutside } from "../../../../../../desktop-rune/ui/platform/desktop/open-external";
import { connectGoogleInApp, isGoogleConnectUrl } from "../../../../../ui/phone/connect-claim";

export function openExternalUrl(url: string): void {
  if (isGoogleConnectUrl(url)) {
    void connectGoogleInApp(url);
    return;
  }
  openOutside(url);
}