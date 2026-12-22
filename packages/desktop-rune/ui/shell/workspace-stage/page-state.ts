import { createContext, useSyncExternalStore } from "react";

/**
 * The chat column's full width (its bubbles' measure plus its side padding). Apps, files and Views open beside the chat
 * only while the window has this much for it; the edge between them can then be dragged either way (side-split.ts).
 */
export const CHAT_FULL_W = 16 * 50;

/**
 * How wide the chat is while something is open beside it, null otherwise. What places itself by the chat's width takes
 * it from here: measured, it would follow a dragged edge one commit late.
 */
export const ChatWidthContext = createContext<number | null>(null);

/** What an App, a place, a file or a View is doing to the window around it. */
export type PageState = {
  /** An App or a place covers the window above the composer (it floats over the chat or fills Stella): the Stella spot is Home. */
  active: boolean;
  /** Something is open beside the chat: how wide its pane is. */
  sidePane: number;
  /** An App or a place is up (beside the chat or over it): Esc goes Home instead of closing it. */
  app: boolean;
  /** The App floats over the chat (narrow window): the chat stays shown and live behind it. */
  overlay: boolean;
  /** The App leaves the top bar's band free (it was dragged smaller), so the top bar stays. */
  clearTop: boolean;
};

const NONE: PageState = { active: false, sidePane: 0, app: false, overlay: false, clearTop: false };
const sources = new Map<string, PageState>();
let page: PageState = NONE;
const listeners = new Set<() => void>();

/** The viewer and the places stage each say what they show; the window follows whichever is up. */
export const reportPage = (source: "viewer" | "stage", next: Partial<PageState> | null): void => {
  if (next) sources.set(source, { ...NONE, ...next });
  else sources.delete(source);
  let merged = NONE;
  for (const s of sources.values()) {
    merged = {
      active: merged.active || s.active,
      sidePane: Math.max(merged.sidePane, s.sidePane),
      app: merged.app || s.app,
      overlay: merged.overlay || (s.active && s.overlay),
      clearTop: merged.clearTop || (s.active && s.clearTop),
    };
  }
  if (merged.active === page.active && merged.sidePane === page.sidePane && merged.app === page.app && merged.overlay === page.overlay && merged.clearTop === page.clearTop) return;
  page = merged;
  for (const listener of listeners) listener();
};

const subscribePage = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const getPage = (): PageState => page;
/** One fact about the page: a reader of something else stays still while a dragged edge changes the pane's width. */
export const usePageValue = <T extends string | number | boolean>(read: (page: PageState) => T): T => useSyncExternalStore(subscribePage, () => read(page), () => read(page));
