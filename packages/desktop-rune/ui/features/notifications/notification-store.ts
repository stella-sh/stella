import { useEffect, useSyncExternalStore } from "react";
import { uiState } from "@/platform/ui-state";
import { openNotificationTarget } from "./notification-openers";

export type NotificationKind =
  | "device-change"
  | "update"
  | "email"
  | "sign-in"
  | "plan"
  | "problem"
  | "info";

export type NotificationOpener =
  | { open: "whats-new"; release?: string }
  | { open: "email" }
  | { open: "plans" }
  | { open: "models" }
  | { open: "connect-plan" };

export type NotificationAction = {
  label: string;
  primary?: boolean;
  disabled?: boolean;
  keep?: boolean;
  panelOnly?: boolean;
  lasting?: NotificationOpener;
  run: () => void | Promise<unknown>;
};

export type NotificationTarget = {
  lasting?: NotificationOpener;
  run: () => void;
};

export type NotificationInput = {
  id: string;
  kind: NotificationKind;
  title: string;
  detail?: string;
  open?: NotificationTarget;
  createdAt?: number;
  busy?: boolean;
  busyLabel?: string;
  actions?: NotificationAction[];
  toast?: boolean;
  /** Something on offer (a draft waiting for Update): listed only while its source still offers it, never kept as
   * history once it is withdrawn, taken or replaced. */
  offer?: boolean;
};

export type AppNotification = {
  id: string;
  kind: NotificationKind;
  title: string;
  detail?: string;
  open?: NotificationTarget;
  createdAt: number;
  busy?: boolean;
  busyLabel?: string;
  actions: NotificationAction[];
  live: boolean;
  unread: boolean;
  source: string | null;
};

export const NOTIFICATION_HISTORY_CAP = 1000;
const HISTORY_PREFIX = "stella:notificationHistory:";
const REMOVED_CAP = 300;
const DETAIL_CHARS = 400;
const LEGACY_MEMORY_KEY = "stella.notifications";

type StoredLink = { label: string; opens: NotificationOpener; primary?: true };

type StoredEntry = {
  id: string;
  kind: NotificationKind;
  title: string;
  detail?: string;
  at: number;
  read?: true;
  open?: NotificationOpener;
  links?: StoredLink[];
  offer?: true;
};

// Kept before offers were marked: every draft and conflict offer app-source ever showed stayed listed, without its
// button, after it went in or its draft moved on.
const UNMARKED_OFFER = /^app-source:(draft|conflicts):/;

type StoredHistory = { version: 1; entries: StoredEntry[]; removed: string[] };

const READY_PREFIX = "app-source:ready:";

// Offers can be prepared one by one. A different grouping of changes already offered isn't a new notification.
const previousOffer = (id: string, entries: readonly StoredEntry[]) => {
  if (!id.startsWith(READY_PREFIX)) return undefined;
  const missing = new Set(id.slice(READY_PREFIX.length).split(","));
  const unread = new Set(missing);
  for (const entry of entries) {
    if (!entry.id.startsWith(READY_PREFIX)) continue;
    for (const key of entry.id.slice(READY_PREFIX.length).split(",")) {
      missing.delete(key);
      if (entry.read) unread.delete(key);
    }
  }
  return missing.size === 0 ? { read: unread.size === 0 } : undefined;
};

type Live = { input: NotificationInput; source: string | null };

const KINDS: ReadonlySet<string> = new Set<NotificationKind>([
  "device-change",
  "update",
  "email",
  "sign-in",
  "plan",
  "problem",
  "info",
]);
const OPENERS: ReadonlySet<string> = new Set<NotificationOpener["open"]>([
  "whats-new",
  "email",
  "plans",
  "models",
  "connect-plan",
]);

const historyKey = (scope: string) => `${HISTORY_PREFIX}${encodeURIComponent(scope)}`;

const parseOpener = (value: unknown): NotificationOpener | null => {
  if (typeof value !== "object" || value === null) return null;
  const { open, release } = value as { open?: unknown; release?: unknown };
  if (typeof open !== "string" || !OPENERS.has(open)) return null;
  if (open === "whats-new") return typeof release === "string" ? { open, release } : { open };
  return { open } as NotificationOpener;
};

const parseLink = (value: unknown): StoredLink | null => {
  if (typeof value !== "object" || value === null) return null;
  const { label, opens, primary } = value as { label?: unknown; opens?: unknown; primary?: unknown };
  const opener = parseOpener(opens);
  if (typeof label !== "string" || !opener) return null;
  const main = primary === true || (primary === undefined && (opener.open === "email" || opener.open === "plans"));
  return { label, opens: opener, ...(main ? { primary: true as const } : {}) };
};

const parseEntry = (value: unknown): StoredEntry | null => {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || typeof raw.title !== "string") return null;
  if (typeof raw.kind !== "string" || !KINDS.has(raw.kind)) return null;
  if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) return null;
  const open = parseOpener(raw.open) ?? parseLink(raw.more)?.opens ?? null;
  const links = Array.isArray(raw.links)
    ? raw.links.map(parseLink).filter((link): link is StoredLink => link !== null)
    : [];
  return {
    id: raw.id,
    kind: raw.kind as NotificationKind,
    title: raw.title,
    ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
    at: raw.at,
    ...(raw.read === true ? { read: true as const } : {}),
    ...(open ? { open } : {}),
    ...(links.length > 0 ? { links } : {}),
    ...(raw.offer === true || UNMARKED_OFFER.test(raw.id) ? { offer: true as const } : {}),
  };
};

const readHistory = (scope: string): StoredHistory | null => {
  try {
    const raw = JSON.parse(uiState.getItem(historyKey(scope)) ?? "null") as Partial<StoredHistory> | null;
    if (!raw || raw.version !== 1) return null;
    const entries = Array.isArray(raw.entries)
      ? raw.entries.map(parseEntry).filter((entry): entry is StoredEntry => entry !== null)
      : [];
    const removed = Array.isArray(raw.removed)
      ? raw.removed.filter((id): id is string => typeof id === "string")
      : [];
    return { version: 1, entries, removed };
  } catch {
    return null;
  }
};

type LegacyMemory = { dismissed: ReadonlySet<string>; seen: ReadonlySet<string>; toasted: ReadonlySet<string> };
let legacyMemory: LegacyMemory | null = null;

const legacy = (): LegacyMemory => {
  if (legacyMemory) return legacyMemory;
  const list = (value: unknown) =>
    new Set(Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  try {
    const raw = JSON.parse(uiState.getItem(LEGACY_MEMORY_KEY) ?? "null") as Record<string, unknown> | null;
    legacyMemory = { dismissed: list(raw?.dismissed), seen: list(raw?.seen), toasted: list(raw?.toasted) };
  } catch {
    legacyMemory = { dismissed: new Set(), seen: new Set(), toasted: new Set() };
  }
  return legacyMemory;
};

type State = {
  scope: string | null;
  owner: string | null;
  entries: StoredEntry[];
  removed: string[];
  live: ReadonlyMap<string, Live>;
  fresh: ReadonlySet<string>;
  toastId: string | null;
  running: ReadonlySet<string>;
  panelOpen: boolean;
};

let state: State = {
  scope: null,
  owner: null,
  entries: [],
  removed: [],
  live: new Map(),
  fresh: new Set(),
  toastId: null,
  running: new Set(),
  panelOpen: false,
};
const sources = new Map<string, readonly NotificationInput[]>();
const toastCandidates = new Set<string>();
const provisionalAt = new Set<string>();
const withdrawn = new Set<string>();
const retractedBeforeAdopt = new Set<string>();
let resyncing = false;
let written: string | null = null;
let persistScheduled = false;
let view: {
  entries: StoredEntry[] | null;
  live: ReadonlyMap<string, Live> | null;
  fresh: ReadonlySet<string> | null;
  items: AppNotification[];
} = { entries: null, live: null, fresh: null, items: [] };
let unseenCache: {
  entries: StoredEntry[] | null;
  live: ReadonlyMap<string, Live> | null;
  count: number;
} = { entries: null, live: null, count: 0 };
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const prune = (from: State): State => {
  if (from.entries.length <= NOTIFICATION_HISTORY_CAP) return from;
  const newest = [...from.entries].sort((a, b) => b.at - a.at);
  const kept = new Set<string>();
  for (const entry of newest) if (from.live.get(entry.id)?.source) kept.add(entry.id);
  for (const entry of newest) {
    if (kept.size >= NOTIFICATION_HISTORY_CAP) break;
    kept.add(entry.id);
  }
  return {
    ...from,
    entries: from.entries.filter((entry) => kept.has(entry.id)),
    live: new Map([...from.live].filter(([id]) => kept.has(id))),
    ...(from.toastId && !kept.has(from.toastId) ? { toastId: null } : {}),
  };
};

const persistNow = () => {
  persistScheduled = false;
  if (!state.scope || state.scope !== state.owner) return;
  const body = JSON.stringify({ version: 1, entries: state.entries, removed: state.removed } satisfies StoredHistory);
  if (body === written) return;
  written = body;
  uiState.setItem(historyKey(state.scope), body);
};

const schedulePersist = () => {
  if (!state.scope || state.scope !== state.owner) return;
  if (persistScheduled) return;
  persistScheduled = true;
  queueMicrotask(persistNow);
};

const set = (next: Partial<State>, options: { persist?: boolean; syncPersist?: boolean } = {}) => {
  state = { ...state, ...next };
  if (next.entries) state = prune(state);
  if (options.persist !== false && (next.entries || next.removed)) {
    if (options.syncPersist) persistNow();
    else schedulePersist();
  }
  for (const listener of listeners) listener();
};

const clip = (text: string | undefined) =>
  text === undefined || text.length <= DETAIL_CHARS ? text : `${text.slice(0, DETAIL_CHARS - 1).trimEnd()}…`;

const toEntry = (input: NotificationInput, at: number, read: boolean): StoredEntry => {
  const links = (input.actions ?? []).flatMap((action) =>
    action.lasting
      ? [{ label: action.label, opens: action.lasting, ...(action.primary ? { primary: true as const } : {}) }]
      : [],
  );
  const detail = clip(input.detail);
  return {
    id: input.id,
    kind: input.kind,
    title: input.title,
    ...(detail ? { detail } : {}),
    at,
    ...(read ? { read: true as const } : {}),
    ...(input.open?.lasting ? { open: input.open.lasting } : {}),
    ...(links.length > 0 ? { links } : {}),
    ...(input.offer ? { offer: true as const } : {}),
  };
};

const sameOpener = (a: NotificationOpener, b: NotificationOpener): boolean => {
  if (a.open !== b.open) return false;
  if (a.open === "whats-new" && b.open === "whats-new") return a.release === b.release;
  return true;
};

const sameStoredOpener = (a: NotificationOpener | undefined, b: NotificationOpener | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && sameOpener(a, b));

const sameStoredLink = (a: StoredLink | undefined, b: StoredLink | undefined): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.label === b.label && a.primary === b.primary && sameOpener(a.opens, b.opens);
};

const sameEntry = (a: StoredEntry, b: StoredEntry): boolean => {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.kind !== b.kind ||
    a.title !== b.title ||
    a.detail !== b.detail ||
    a.at !== b.at ||
    a.read !== b.read ||
    a.offer !== b.offer ||
    !sameStoredOpener(a.open, b.open)
  ) {
    return false;
  }
  const al = a.links;
  const bl = b.links;
  if (al === bl) return true;
  if (!al || !bl || al.length !== bl.length) return false;
  for (let i = 0; i < al.length; i++) {
    if (!sameStoredLink(al[i], bl[i])) return false;
  }
  return true;
};

const sameLiveInput = (a: NotificationInput, b: NotificationInput): boolean => {
  if (a === b) return true;
  if (
    (a.busy ?? false) !== (b.busy ?? false) ||
    (a.busyLabel ?? "") !== (b.busyLabel ?? "") ||
    (a.open === undefined) !== (b.open === undefined) ||
    (a.toast ?? true) !== (b.toast ?? true)
  ) {
    return false;
  }
  const aa = a.actions ?? [];
  const ba = b.actions ?? [];
  if (aa.length !== ba.length) return false;
  for (let i = 0; i < aa.length; i++) {
    const left = aa[i]!;
    const right = ba[i]!;
    if (
      left.label !== right.label ||
      left.primary !== right.primary ||
      left.disabled !== right.disabled ||
      left.keep !== right.keep ||
      left.panelOnly !== right.panelOnly
    ) {
      return false;
    }
  }
  return true;
};

type Emission = "event" | "sync";

const upsert = (input: NotificationInput, source: string | null, emission: Emission): void => {
  const removedIndex = state.removed.indexOf(input.id);
  if (removedIndex >= 0 && emission === "sync") return;
  const revived = removedIndex >= 0;
  const existing = state.entries.find((entry) => entry.id === input.id);
  const wasLive = state.live.get(input.id);
  const now = Date.now();
  const recurred = emission === "event" && !wasLive && withdrawn.has(input.id);
  const at = input.createdAt ?? (existing && !recurred ? existing.at : now);
  if (state.owner === null && input.createdAt === undefined && !existing) provisionalAt.add(input.id);
  withdrawn.delete(input.id);
  retractedBeforeAdopt.delete(input.id);
  const read = existing ? existing.read === true : state.panelOpen || legacy().seen.has(input.id);
  const entry = toEntry(input, at, read);
  const entryChanged = !existing || !sameEntry(existing, entry);
  const liveChanged = !wasLive || wasLive.source !== source || !sameLiveInput(wasLive.input, input);

  if (wasLive && !liveChanged) {
    wasLive.input = input;
    if (!entryChanged) return;
  }

  const live = liveChanged ? new Map(state.live).set(input.id, { input, source }) : state.live;
  const next: Partial<State> = { live };
  if (entryChanged) {
    next.entries = existing
      ? state.entries.map((item) => (item.id === input.id ? entry : item))
      : [...state.entries, entry];
  }
  if (revived) next.removed = state.removed.filter((id) => id !== input.id);
  if (!existing && state.panelOpen) next.fresh = new Set([...state.fresh, input.id]);

  const firstSeen = !existing && !revived;
  const mayToast =
    firstSeen && !resyncing && input.toast !== false && !state.panelOpen && !legacy().toasted.has(input.id) && !read;
  if (mayToast) {
    if (state.owner === null) toastCandidates.add(input.id);
    else next.toastId = input.id;
  }
  set(next);
};

const end = (id: string): void => {
  if (!state.live.has(id)) return;
  withdrawn.add(id);
  const live = new Map(state.live);
  live.delete(id);
  set({ live });
};

const detach = (ids: readonly string[]): void => {
  const live = new Map(state.live);
  for (const id of ids) live.delete(id);
  if (live.size !== state.live.size) set({ live });
};

const markRead = (id: string): void => {
  if (!state.entries.some((entry) => entry.id === id && !entry.read)) return;
  set({ entries: state.entries.map((entry) => (entry.id === id ? { ...entry, read: true as const } : entry)) });
};

export const notify = (input: NotificationInput): void => {
  upsert(input, null, "event");
};

export const withdrawNotification = (id: string): void => {
  end(id);
};

export const retractNotification = (id: string): void => {
  toastCandidates.delete(id);
  provisionalAt.delete(id);
  withdrawn.delete(id);
  if (state.owner === null) retractedBeforeAdopt.add(id);
  if (!state.live.has(id) && !state.entries.some((entry) => entry.id === id)) return;
  const live = new Map(state.live);
  live.delete(id);
  set({
    live,
    entries: state.entries.filter((entry) => entry.id !== id),
    ...(state.fresh.has(id) ? { fresh: new Set([...state.fresh].filter((item) => item !== id)) } : {}),
    ...(state.toastId === id ? { toastId: null } : {}),
  });
};

export const runNotificationAction = async (id: string, shown: NotificationAction): Promise<void> => {
  if (state.running.has(id)) return;
  const action = state.live.get(id)?.input.actions?.find((entry) => entry.label === shown.label) ?? shown;
  markRead(id);
  set({ running: new Set([...state.running, id]) });
  try {
    await action.run();
  } finally {
    const running = new Set(state.running);
    running.delete(id);
    set({ running });
  }
  if (!action.keep) end(id);
};

export const openNotification = (id: string, shown: NotificationTarget): void => {
  const target = state.live.get(id)?.input.open ?? shown;
  markRead(id);
  setNotificationPanelOpen(false);
  target.run();
};

export const endNotificationToast = (id: string): void => {
  if (state.toastId === id) set({ toastId: null });
};

export const setNotificationPanelOpen = (open: boolean): void => {
  if (open === state.panelOpen) return;
  if (open) {
    const unread = state.entries.filter((entry) => !entry.read).map((entry) => entry.id);
    set({
      panelOpen: true,
      toastId: null,
      fresh: new Set(unread),
      ...(unread.length > 0
        ? { entries: state.entries.map((entry) => (entry.read ? entry : { ...entry, read: true as const })) }
        : {}),
    });
    return;
  }
  set({ panelOpen: false, fresh: new Set() });
};

const adopt = (scope: string) => {
  if (persistScheduled) persistNow();
  const stored = readHistory(scope);
  const loaded = (stored?.entries ?? []).filter((entry) => !retractedBeforeAdopt.has(entry.id));
  retractedBeforeAdopt.clear();
  const removed = new Set([...(stored ? stored.removed : legacy().dismissed)]);
  const byId = new Map(loaded.map((entry) => [entry.id, entry]));
  for (const entry of state.entries) {
    const before = byId.get(entry.id);
    const regrouped = before ? undefined : previousOffer(entry.id, loaded);
    if (regrouped) toastCandidates.delete(entry.id);
    byId.set(entry.id, {
      ...entry,
      ...(before && provisionalAt.has(entry.id) ? { at: before.at } : {}),
      ...(before?.read || regrouped?.read ? { read: true as const } : {}),
    });
  }
  provisionalAt.clear();
  for (const id of state.removed) removed.add(id);
  const entries = [...byId.values()].filter((entry) => !removed.has(entry.id));
  const live = new Map([...state.live].filter(([id]) => !removed.has(id)));
  const known = new Set(loaded.map((entry) => entry.id));
  const toast = [...toastCandidates]
    .filter((id) => !known.has(id) && live.has(id))
    .map((id) => entries.find((entry) => entry.id === id))
    .filter((entry): entry is StoredEntry => entry !== undefined && !entry.read)
    .sort((a, b) => b.at - a.at)[0];
  toastCandidates.clear();
  written = null;
  set({
    scope,
    owner: scope,
    entries,
    live,
    removed: [...removed].slice(-REMOVED_CAP),
    ...(toast && !state.panelOpen ? { toastId: toast.id } : {}),
  });
};

const switchTo = (scope: string) => {
  if (persistScheduled) persistNow();
  const stored = readHistory(scope);
  retractedBeforeAdopt.clear();
  toastCandidates.clear();
  provisionalAt.clear();
  withdrawn.clear();
  written = null;
  state = {
    ...state,
    scope,
    owner: scope,
    entries: stored?.entries ?? [],
    removed: stored?.removed ?? [],
    live: new Map(),
    fresh: new Set(),
    toastId: null,
  };
  resyncing = true;
  try {
    for (const [source, sourceItems] of sources) syncNotificationSource(source, sourceItems);
  } finally {
    resyncing = false;
  }
  set({}, { syncPersist: true });
};

export const setNotificationAccountScope = (scopeInput: string | null): void => {
  const scope = scopeInput?.trim() || null;
  if (scope === state.scope) return;
  if (scope === null) {
    set({ scope: null }, { persist: false });
    return;
  }
  if (state.owner === null || state.owner === scope) adopt(scope);
  else switchTo(scope);
};

export const forgetNotificationHistory = (keep: string | null): void => {
  if (persistScheduled) persistNow();
  for (const key of uiState.keys()) {
    if (!key.startsWith(HISTORY_PREFIX)) continue;
    const scope = decodeURIComponent(key.slice(HISTORY_PREFIX.length));
    if (scope.startsWith("account:") && scope !== keep) uiState.removeItem(key);
  }
  if (state.owner?.startsWith("account:") && state.owner !== keep) {
    toastCandidates.clear();
    provisionalAt.clear();
    withdrawn.clear();
    written = null;
    set(
      {
        owner: null,
        scope: null,
        entries: state.entries.filter((entry) => state.live.has(entry.id)),
        removed: [],
        fresh: new Set(),
      },
      { persist: false },
    );
  }
};

uiState.onExternalChange((key) => {
  if (!state.scope || state.scope !== state.owner || key !== historyKey(state.scope)) return;
  const stored = readHistory(state.scope);
  written = uiState.getItem(key);
  const removed = new Set(stored?.removed ?? []);
  const entries = stored?.entries ?? [];
  const known = new Set(entries.map((entry) => entry.id));
  const live = new Map([...state.live].filter(([id]) => !removed.has(id)));
  const missing = [...live.values()]
    .filter((item) => !known.has(item.input.id))
    .map((item) => toEntry(item.input, item.input.createdAt ?? Date.now(), true));
  set({ entries: [...entries, ...missing], removed: [...removed], live }, { persist: missing.length > 0 });
});

const toTarget = (opens: NotificationOpener): NotificationTarget => ({
  lasting: opens,
  run: () => {
    setNotificationPanelOpen(false);
    openNotificationTarget(opens);
  },
});

const derive = (from: State): AppNotification[] =>
  from.entries
    .filter((entry) => !entry.offer || from.live.has(entry.id))
    .map((entry): AppNotification => {
      const live = from.live.get(entry.id);
      const unread = !entry.read || from.fresh.has(entry.id);
      if (live) {
        return {
          id: entry.id,
          kind: entry.kind,
          title: entry.title,
          ...(entry.detail ? { detail: entry.detail } : {}),
          ...(live.input.open ? { open: live.input.open } : {}),
          createdAt: entry.at,
          ...(live.input.busy !== undefined ? { busy: live.input.busy } : {}),
          ...(live.input.busyLabel ? { busyLabel: live.input.busyLabel } : {}),
          actions: live.input.actions ?? [],
          live: true,
          unread,
          source: live.source,
        };
      }
      return {
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        ...(entry.detail ? { detail: entry.detail } : {}),
        ...(entry.open ? { open: toTarget(entry.open) } : {}),
        createdAt: entry.at,
        actions: (entry.links ?? []).map((link) => ({
          label: link.label,
          ...(link.primary ? { primary: true } : {}),
          ...toTarget(link.opens),
          keep: true,
        })),
        live: false,
        unread,
        source: null,
      };
    })
    .sort((a, b) => b.createdAt - a.createdAt);

const items = () => {
  if (view.entries !== state.entries || view.live !== state.live || view.fresh !== state.fresh) {
    view = { entries: state.entries, live: state.live, fresh: state.fresh, items: derive(state) };
  }
  return view.items;
};

const unseenCount = () => {
  if (unseenCache.entries !== state.entries || unseenCache.live !== state.live) {
    let count = 0;
    for (const entry of state.entries) if (!entry.read && state.live.has(entry.id)) count++;
    unseenCache = { entries: state.entries, live: state.live, count };
  }
  return unseenCache.count;
};

export const useNotifications = (): readonly AppNotification[] => useSyncExternalStore(subscribe, items);

export const useNotificationRunning = (): ReadonlySet<string> => useSyncExternalStore(subscribe, () => state.running);

export const useIsNotificationRunning = (id: string): boolean =>
  useSyncExternalStore(subscribe, () => state.running.has(id));

export const useNotificationToast = (): AppNotification | null =>
  useSyncExternalStore(subscribe, () =>
    state.toastId ? (items().find((item) => item.id === state.toastId) ?? null) : null,
  );

export const useNotificationPanelOpen = (): boolean => useSyncExternalStore(subscribe, () => state.panelOpen);

export const useUnseenNotificationCount = (): number => useSyncExternalStore(subscribe, unseenCount);

const sourceIds = (source: string) =>
  [...state.live.entries()].filter(([, live]) => live.source === source).map(([id]) => id);

export const syncNotificationSource = (source: string, sourceItems: readonly NotificationInput[]): void => {
  sources.set(source, sourceItems);
  const removedSet = new Set(state.removed);
  const entryIndex = new Map<string, number>();
  for (let i = 0; i < state.entries.length; i++) entryIndex.set(state.entries[i]!.id, i);

  const wanted = new Set<string>();
  let nextEntries: StoredEntry[] | null = null;
  let nextLive: Map<string, Live> | null = null;
  let nextFresh: Set<string> | null = null;
  let nextToastId: string | undefined;
  const now = Date.now();
  const seenLegacy = legacy().seen;
  const toastedLegacy = legacy().toasted;

  for (const input of sourceItems) {
    if (removedSet.has(input.id)) continue;
    wanted.add(input.id);
    const idx = entryIndex.get(input.id);
    const existing = idx !== undefined ? (nextEntries ?? state.entries)[idx] : undefined;
    const wasLive = (nextLive ?? state.live).get(input.id);
    const at = input.createdAt ?? (existing ? existing.at : now);
    if (state.owner === null && input.createdAt === undefined && !existing) provisionalAt.add(input.id);
    withdrawn.delete(input.id);
    retractedBeforeAdopt.delete(input.id);
    const regrouped = existing ? undefined : previousOffer(input.id, state.entries);
    const read = existing ? existing.read === true : state.panelOpen || seenLegacy.has(input.id) || regrouped?.read === true;
    const entry = toEntry(input, at, read);
    const entryChanged = !existing || !sameEntry(existing, entry);
    const liveChanged = !wasLive || wasLive.source !== source || !sameLiveInput(wasLive.input, input);

    if (wasLive && !liveChanged) {
      wasLive.input = input;
      if (!entryChanged) continue;
    }

    if (liveChanged) {
      if (!nextLive) nextLive = new Map(state.live);
      nextLive.set(input.id, { input, source });
    }
    if (entryChanged) {
      if (!nextEntries) nextEntries = [...state.entries];
      if (idx !== undefined) {
        nextEntries[idx] = entry;
      } else {
        entryIndex.set(input.id, nextEntries.length);
        nextEntries.push(entry);
      }
    }
    if (!existing && state.panelOpen) {
      if (!nextFresh) nextFresh = new Set(state.fresh);
      nextFresh.add(input.id);
    }
    const firstSeen = !existing && !regrouped;
    const mayToast =
      firstSeen && !resyncing && input.toast !== false && !state.panelOpen && !toastedLegacy.has(input.id) && !read;
    if (mayToast) {
      if (state.owner === null) toastCandidates.add(input.id);
      else nextToastId = input.id;
    }
  }

  for (const id of sourceIds(source)) {
    if (!wanted.has(id)) {
      withdrawn.add(id);
      if (!nextLive) nextLive = new Map(state.live);
      nextLive.delete(id);
    }
  }

  if (!nextEntries && !nextLive && !nextFresh && nextToastId === undefined) return;
  const patch: Partial<State> = {};
  if (nextLive) patch.live = nextLive;
  if (nextEntries) patch.entries = nextEntries;
  if (nextFresh) patch.fresh = nextFresh;
  if (nextToastId !== undefined) patch.toastId = nextToastId;
  else if (state.toastId && nextLive && !nextLive.has(state.toastId) && state.live.get(state.toastId)?.input.offer) {
    patch.toastId = null;
  }
  set(patch);
};

export const useNotificationSource = (source: string, sourceItems: readonly NotificationInput[]): void => {
  useEffect(() => {
    syncNotificationSource(source, sourceItems);
  }, [source, sourceItems]);
  useEffect(
    () => () => {
      sources.delete(source);
      detach(sourceIds(source));
    },
    [source],
  );
};
