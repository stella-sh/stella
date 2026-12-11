// A cloud task's `view` tool hands each version of a view to its turn broker, which puts it into
// the user's chat as a view card (`@stella/contracts/view-card`), and new data alone for a view
// that exists (`dataOnly`), which the broker puts into the account's view index as the view's live
// data (`viewIndex.setData`) for every device showing it; and reads a view's newest version
// (`lookup`), so a task can edit a view it didn't write in this sandbox.
import type { IndexedViewSource } from "@stella/contracts/backend/view-index";

export const CLOUD_VIEW_PATH = "/api/cloud/view";

export type CloudViewRequest = {
  turnId: string;
  filePath: string;
  slug: string;
  title: string;
  source: string;
  data?: unknown;
  createdAt: number;
  /** Where the task made it to be listed: Apps or Views (`ViewIndexRecordArgs.kind`). */
  kind?: "view" | "app";
};

/** New data for a view the chat already has; its code and saved state stay. */
export type CloudViewDataRequest = {
  turnId: string;
  dataOnly: true;
  slug: string;
  data: unknown;
  createdAt: number;
};

/** The newest version of a view the chat has (from the account's view index), for a task's edits to it. */
export type CloudViewLookupRequest = {
  turnId: string;
  lookup: true;
  slug: string;
};

export type CloudViewLookupResponse = { ok: true; view: IndexedViewSource | null } | { ok: false; error: string };

export type CloudViewResponse = { ok: true; posted: boolean } | { ok: false; error: string };

export type CloudViewDataResponse = { ok: true; updated: boolean; title: string; filePath: string; dataAt: number } | { ok: false; error: string };

/** A picture of a view as the task would save it, drawn by the cloud browser (the task's sandbox draws nothing). */
export type CloudViewShotRequest = {
  turnId: string;
  shot: true;
  /** The view's slug: without data, it draws with the data that view already has (a save keeps it). */
  slug?: string;
  title: string;
  source: string;
  data?: unknown;
};

/** The picture (`image` in base64), or why there is none. */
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
