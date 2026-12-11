/**
 * Stella's own source updates (an update arrived, a draft waits, a change from another computer)
 * come from the desktop app's `window.desktop.appSource`, which the page never has, so desktop-ui's
 * AppSourceNotifications always posts nothing here. This keeps it, and the release catalogue its
 * "Stella updated" notice reads, out of the page's boot bundle.
 */
export function AppSourceNotifications(_props: { conversationId: string | null }) {
  return null;
}
