import { useLayoutEffect, useSyncExternalStore } from "react";
import { command, onEngineEvent } from "../../../desktop-rune/host/bridge";
import { notePhoneMoment } from "../../../desktop-rune/ui/shell/phone";

/** The phone's places: the bottom bar's tabs, and the drawer beside the page (account at the start, chat settings at the end). */
export type PhoneTab = "chat" | "schedule" | "apps" | "files";
export type PhoneDrawer = "account" | "chat-settings" | null;

export const PHONE_TABS: readonly PhoneTab[] = ["chat", "schedule", "apps", "files"];

/**
 * `drawer` is the open drawer; `shown` is the one on screen, which stays while it springs shut so
 * the page can spring home over it (packages/mobile's `useDrawerLive`). `swiping`: a finger is
 * pulling a drawer open from the page.
 *
 * The drawer's progress itself lives in the engine (`mobile/stage.rs`), which moves it with the
 * finger and on React Native's springs frame by frame: TS hears only where a swipe starts, where
 * a lifted finger sends it and where it comes to rest, and asks it to open or shut.
 */
type Nav = { tab: PhoneTab; drawer: PhoneDrawer; shown: PhoneDrawer; swiping: boolean };
let nav: Nav = { tab: "chat", drawer: null, shown: null, swiping: false };
const listeners = new Set<() => void>();
let settleTimer: ReturnType<typeof setTimeout> | null = null;

/** In case the engine's word that the stage came to rest shut never comes. */
const CLOSE_SETTLE_MS = 1500;

const signOfDrawer = (d: PhoneDrawer) => (d === "chat-settings" ? -1 : 1);

function set(next: Partial<Nav>) {
  const merged = { ...nav, ...next };
  if (merged.tab === nav.tab && merged.drawer === nav.drawer && merged.shown === nav.shown && merged.swiping === nav.swiping) return;
  nav = merged;
  for (const l of listeners) l();
}

function settleLater() {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    settleTimer = null;
    if (!nav.drawer) set({ shown: null });
  }, CLOSE_SETTLE_MS);
}

function close(extra: Partial<Nav> = {}) {
  if (!nav.drawer && !nav.shown) return set(extra);
  notePhoneMoment("sheet", 0.7);
  set({ ...extra, drawer: null, swiping: false });
  command({ cmd: "stage", to: 0 });
  settleLater();
}

// A hardware Back from a drawer's subpage follows the same path as its visible Back
// button. Hidden, warm-mounted drawers cannot consume another drawer's event.
const drawerBack = new Map<NonNullable<PhoneDrawer>, () => void>();
export function useDrawerBack(drawer: NonNullable<PhoneDrawer>, enabled: boolean, back: () => void) {
  useLayoutEffect(() => {
    if (!enabled) return;
    drawerBack.set(drawer, back);
    return () => { drawerBack.delete(drawer); };
  }, [drawer, enabled, back]);
}

// Which drawers show one of their inner pages: those pages carry their own back control, so the
// drawer's floating chevron steps aside while one is up.
const subpages = new Set<NonNullable<PhoneDrawer>>();
const subpageListeners = new Set<() => void>();
export function useDrawerSubpage(drawer: NonNullable<PhoneDrawer>, on: boolean) {
  useLayoutEffect(() => {
    if (!on) return;
    subpages.add(drawer);
    for (const l of subpageListeners) l();
    return () => {
      subpages.delete(drawer);
        for (const l of subpageListeners) l();
    };
  }, [drawer, on]);
}
const subscribeSubpage = (l: () => void) => {
  subpageListeners.add(l);
  return () => {
    subpageListeners.delete(l);
  };
};
/** Whether `drawer` shows one of its inner pages (useDrawerSubpage). */
export const useDrawerOnSubpage = (drawer: NonNullable<PhoneDrawer>): boolean =>
  useSyncExternalStore(subscribeSubpage, () => subpages.has(drawer), () => subpages.has(drawer));

function open(drawer: Exclude<PhoneDrawer, null>) {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = null;
  notePhoneMoment("sheet", 0.7);
  set({ drawer, shown: drawer, swiping: false });
  command({ cmd: "stage", sign: signOfDrawer(drawer), to: 1 });
}

onEngineEvent("stage", (e) => {
  if (e.kind === "swipe") {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = null;
    const drawer = e.side === "start" ? "account" : "chat-settings";
    set({ drawer, shown: drawer, swiping: true });
  } else if (e.kind === "release") {
    if (e.open) set({ swiping: false, drawer: nav.drawer ?? nav.shown });
    else {
      set({ swiping: false, drawer: null });
      settleLater();
    }
  } else if (e.kind === "rest") {
    if (e.v <= 0 && !nav.drawer) {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = null;
      set({ shown: null });
    }
  }
});

export const phoneNav = {
  selectTab: (tab: PhoneTab) => (nav.drawer ? close({ tab }) : set({ tab })),
  openDrawer: open,
  closeDrawer: () => close(),
  backFromDrawer: (drawer: NonNullable<PhoneDrawer>) => {
    const previousPage = drawerBack.get(drawer);
    if (previousPage) previousPage();
    else close();
  },
  get: () => nav,
};

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const read = () => nav;

export const usePhoneNav = () => useSyncExternalStore(subscribe, read, read);

/** A page of the account drawer that something outside it asked for (the plans, from a usage-limit notice). */
export type AccountPageRequest = "subscription" | "ai-plans";
let accountPage: AccountPageRequest | null = null;
const pageListeners = new Set<() => void>();
const emitPage = () => pageListeners.forEach((l) => l());

/** Opens the account drawer on one of its pages. */
export function openAccountPage(page: AccountPageRequest) {
  accountPage = page;
  emitPage();
  if (nav.drawer !== "account") open("account");
}

export function takeAccountPage(): AccountPageRequest | null {
  const page = accountPage;
  accountPage = null;
  if (page) emitPage();
  return page;
}

const subscribePage = (l: () => void) => {
  pageListeners.add(l);
  return () => {
    pageListeners.delete(l);
  };
};
const readPage = () => accountPage;

export const useAccountPageRequest = () => useSyncExternalStore(subscribePage, readPage, readPage);

/** A page of the chat settings drawer that something outside it asked for (the connect card, from a chat that needs an AI). */
export type ChatSettingsPageRequest = "connect";
let chatSettingsPage: ChatSettingsPageRequest | null = null;
const chatPageListeners = new Set<() => void>();
const emitChatPage = () => chatPageListeners.forEach((l) => l());

/** Opens the chat settings drawer on one of its pages. */
export function openChatSettingsPage(page: ChatSettingsPageRequest) {
  chatSettingsPage = page;
  emitChatPage();
  if (nav.drawer !== "chat-settings") open("chat-settings");
}

export function takeChatSettingsPage(): ChatSettingsPageRequest | null {
  const page = chatSettingsPage;
  chatSettingsPage = null;
  if (page) emitChatPage();
  return page;
}

const subscribeChatPage = (l: () => void) => {
  chatPageListeners.add(l);
  return () => {
    chatPageListeners.delete(l);
  };
};
const readChatPage = () => chatSettingsPage;

export const useChatSettingsPageRequest = () =>
  useSyncExternalStore(subscribeChatPage, readChatPage, readChatPage);
