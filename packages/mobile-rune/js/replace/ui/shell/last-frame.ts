// The phone's stand-in for desktop-rune's last-frame.ts: the desktop opens on its main window's last real frame and
// tells its engine (`lastFrame.live`) when the live interface takes over; the phone's engine has no such frame.
export function noteSplashGone(): void {}

export function noteReadiness(_phase: string, _outcome?: string): void {}
