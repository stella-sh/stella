export const VIEW_STORAGE_LIMITS = {
  maxViewBytes: 256 * 1024,
  maxKeys: 500,
  maxKeyLength: 200,
  maxViewIdLength: 300,
  maxChanges: 500,
} as const;

export type ViewStorageChange = { key: string; value: unknown };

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
};

export type ViewStorageCalls = {
  "viewStorage.write": {
    args: ViewStorageWrite;
    result: { seq: number; owner?: string };
  };
};

export type ViewStorageViews = {
  "viewStorage.get": { args: { viewId: string }; result: ViewStorageState };
};
