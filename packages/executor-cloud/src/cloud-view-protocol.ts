import type { IndexedViewSource, RemovedViewResult } from "@stella/contracts/backend/view-index";
import type { ViewSaved, ViewStorageChange } from "@stella/contracts/backend/view-storage";

export const CLOUD_VIEW_PATH = "/api/cloud/view";

export type CloudViewRequest = {
  turnId: string;
  filePath: string;
  slug: string;
  title: string;
  source: string;
  data?: unknown;
  createdAt: number;
  kind?: "view" | "app";
};

export type CloudViewDataRequest = {
  turnId: string;
  dataOnly: true;
  slug: string;
  data: unknown;
  createdAt: number;
};

export type CloudViewLookupRequest = {
  turnId: string;
  lookup: true;
  slug: string;
};

export type CloudViewLookupResponse = { ok: true; view: IndexedViewSource | null } | { ok: false; error: string };

export type CloudViewRemoveRequest = {
  turnId: string;
  remove: true;
  slug: string;
};

export type CloudViewRemoveResponse = { ok: true; removed: RemovedViewResult } | { ok: false; error: string };

export type CloudViewSavedRequest = { turnId: string; saved: true; slug: string; changes?: ViewStorageChange[] };

export type CloudViewSavedResponse = { ok: true; saved: ViewSaved } | { ok: false; error: string };

export type CloudViewResponse = { ok: true; posted: boolean } | { ok: false; error: string };

export type CloudViewDataResponse = { ok: true; updated: boolean; title: string; filePath: string; dataAt: number } | { ok: false; error: string };

export type CloudViewShotRequest = {
  turnId: string;
  shot: true;
  slug?: string;
  title: string;
  source: string;
  data?: unknown;
};

export type CloudViewShotResponse =
  | {
      ok: true;
      shot: {
        image: string;
        mimeType: "image/jpeg";
        pixelWidth: number;
        pixelHeight: number;
        contentHeight: number | null;
        dark: boolean;
        problem: { phase: string; message: string; line?: number } | null;
        alt: string;
      };
    }
  | { ok: true; missing: string }
  | { ok: false; error: string };
