export type DetachedWindow = { window: Window; hostId: string };

export const detachedWindows = new Map<string, DetachedWindow>();
