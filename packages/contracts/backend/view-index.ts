export const VIEW_INDEX_LIMITS = {
  maxSourceBytes: 256 * 1024,
  maxDataBytes: 1024 * 1024,
  setDataPerMinute: 120,
  maxTitleChars: 200,
  maxFilePathChars: 1024,
  maxListed: 500,
  maxHelperApps: 500,
} as const;

export type ViewKind = "view" | "app";

export const isViewKind = (value: unknown): value is ViewKind => value === "view" || value === "app";

export const indexedViewKind = (view: { kind?: unknown }): ViewKind => (view.kind === "app" ? "app" : "view");

export const VIEW_INDEX_ID_PATTERN = /^[\w.:-]{1,160}\/[\w.-]{1,128}$/u;

export const viewIndexId = (conversationId: string, slug: string): string => `${conversationId}/${slug}`;

export type IndexedView = {
  id: string;
  kind: ViewKind;
  conversationId: string;
  slug: string;
  filePath: string;
  title: string;
  icon: string | null;
  version: number;
  createdAt: number;
  updatedAt: number;
  conversationTitle: string | null;
  /** The computer (its device id) that runs this App's helper; other devices reach the helper through it. Absent from servers before it. */
  helperDeviceId?: string | null;
};

export type IndexedViewSource = IndexedView & {
  source: string;
  data?: unknown;
};

export type ViewIndexRecordArgs = {
  conversationId: string;
  filePath: string;
  slug: string;
  title: string;
  source: string;
  data?: unknown;
  createdAt: number;
  kind?: ViewKind;
};

export type ViewLiveData = {
  data: unknown;
  dataAt: number;
};

export type ViewIndexSetDataArgs = {
  conversationId: string;
  slug: string;
  data: unknown;
  createdAt: number;
};

export type ViewIndexSetDataResult = {
  updated: boolean;
  id: string;
  filePath: string;
  title: string;
  dataAt: number;
};

/** A computer's whole list of the Apps whose helpers it runs: the ones named become its, and any it had before that aren't named stop being its. */
export type ViewIndexClaimHelpersArgs = {
  deviceId: string;
  ids: string[];
};

/** A view or App in Recently deleted: out of Apps and Views until the user restores it or deletes it for good. */
export type RemovedView = IndexedView & { removedAt: number };

export type ViewIndexRemoveViewArgs = { conversationId: string; slug: string };

/** `removed: false` when it was already in Recently deleted. */
export type RemovedViewResult = { id: string; removed: boolean; title: string; kind: ViewKind; helperDeviceId: string | null; removedAt: number };

/** `purged`: Apps named in the claim that the user deleted for good, whose helpers the computer can let go. */
export type ViewIndexClaimHelpersResult = { changed: string[]; purged?: string[] };

export type ViewIndexCalls = {
  "viewIndex.record": { args: ViewIndexRecordArgs; result: { recorded: boolean; version: number } };
  "viewIndex.remove": { args: { id: string }; result: { removed: true } };
  "viewIndex.removeView": { args: ViewIndexRemoveViewArgs; result: RemovedViewResult };
  "viewIndex.restore": { args: { ids: string[] }; result: { restored: string[] } };
  "viewIndex.deleteForever": { args: { ids?: string[]; all?: true }; result: { deleted: string[] } };
  "viewIndex.setKind": { args: { id: string; kind: ViewKind }; result: { kind: ViewKind } };
  "viewIndex.setData": { args: ViewIndexSetDataArgs; result: ViewIndexSetDataResult };
  "viewIndex.claimHelpers": { args: ViewIndexClaimHelpersArgs; result: ViewIndexClaimHelpersResult };
};

export type ViewIndexViews = {
  "viewIndex.list": { args: Record<string, never>; result: IndexedView[] };
  "viewIndex.get": { args: { id: string }; result: IndexedViewSource | null };
  "viewIndex.data": { args: { id: string }; result: ViewLiveData | null };
  "viewIndex.trash": { args: Record<string, never>; result: RemovedView[] };
};

const ICON_RE = /<Icon\b[^>]*?\bname\s*=\s*["']([a-z0-9-]{1,64})["']|\bicon\s*[=:]\s*["']([a-z0-9-]{1,64})["']/u;

export const viewSourceIcon = (source: string): string | null => {
  const match = ICON_RE.exec(source);
  return match?.[1] ?? match?.[2] ?? null;
};
