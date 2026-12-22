export const VIEW_STORAGE_LIMITS = {
  maxViewBytes: 256 * 1024,
  maxKeys: 500,
  maxKeyLength: 200,
  maxViewIdLength: 300,
  maxChanges: 500,
} as const;

/** `seen`: the version of this key the change was made from. A newer one on the server is handed back instead of overwritten. */
export type ViewStorageChange = { key: string; value: unknown; seen?: number };

/** "live": people on a link use this App now. "past": they did once, so its saved values may hold what they wrote. */
export type ViewStorageGuests = "live" | "past";

export type ViewStorageWrite = {
  viewId: string;
  clear?: boolean;
  changes: ViewStorageChange[];
  seed?: ViewStorageChange[];
  owner?: string;
};

export type ViewStorageState = {
  viewId: string;
  seq: number;
  values: Record<string, unknown>;
  owner?: string;
  guests?: ViewStorageGuests;
  /** This server answers a change's `seen` with conflicts; older ones refuse the field. */
  merges?: true;
};

export type ViewStorageWritten = {
  seq: number;
  owner?: string;
  /** Changes not applied because someone else's newer value was there, with that value. */
  conflicts?: { key: string; value: unknown }[];
};

/** What an App or View has saved, found by its slug, for Stella to read and change. */
export type ViewSavedArgs = {
  conversationId: string;
  slug: string;
  changes?: ViewStorageChange[];
};

export type ViewSaved = {
  viewId: string;
  title: string;
  kind: "app" | "view";
  seq: number;
  values: Record<string, unknown>;
  guests?: ViewStorageGuests;
  conflicts?: string[];
};

export type ViewStorageCalls = {
  "viewStorage.write": {
    args: ViewStorageWrite;
    result: ViewStorageWritten;
  };
  "viewStorage.saved": {
    args: ViewSavedArgs;
    result: ViewSaved;
  };
};

export type ViewStorageViews = {
  "viewStorage.get": { args: { viewId: string }; result: ViewStorageState };
};
