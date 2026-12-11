export const SHARE_MAX_HTML_BYTES = 5 * 1024 * 1024;
export const SHARE_MAX_DRIVE_HTML_BYTES = 48 * 1024 * 1024;
export const SHARE_MAX_DRIVE_ASSET_BYTES = 500 * 1024 * 1024;
export const SHARE_MAX_TITLE_CHARS = 300;
export const SHARE_CANVAS_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type ShareVisibility = "private" | "public";

/**
 * Which page a canvas link shares, and the only thing a link is found or changed by: never a file's
 * name, which another page (another folder's, a paired computer's) can have too.
 * - `canvas:<slug>`: a canvas the html tool made, in the account's canvas namespace.
 * - `drive:<path>`: a page in the account's own Drive, by its full path.
 * - `peer:<computer tag>:<path>`: a page in a paired computer's own Drive.
 * - `local:<device id>:<path>`: a file on one computer, by its full path there.
 */
export type ShareDocument =
  | { kind: "canvas"; slug: string }
  | { kind: "drive"; path: string }
  | { kind: "peer"; computer: string; path: string }
  | { kind: "local"; device: string; path: string };

export const SHARE_DOCUMENT_MAX_CHARS = 4_400;
const SHARE_DOCUMENT_RE =
  /^(?:canvas:([a-z0-9][a-z0-9-]{0,63})|drive:([^\u0000-\u001f]{1,400})|peer:([0-9a-f]{16}):([^\u0000-\u001f]{1,4000})|local:([A-Za-z0-9._-]{1,128}):([^\u0000-\u001f]{1,4000}))$/u;

const stripLeadingSlashes = (path: string): string => path.replace(/^\/+/u, "");

export const shareDocumentId = (document: ShareDocument): string => {
  switch (document.kind) {
    case "canvas":
      return `canvas:${document.slug}`;
    case "drive":
      return `drive:${stripLeadingSlashes(document.path)}`;
    case "peer":
      return `peer:${document.computer.toLowerCase()}:${stripLeadingSlashes(document.path)}`;
    case "local":
      return `local:${document.device}:${document.path}`;
  }
};

export const parseShareDocument = (value: string): ShareDocument | null => {
  if (value.length > SHARE_DOCUMENT_MAX_CHARS) return null;
  const match = SHARE_DOCUMENT_RE.exec(value);
  if (!match) return null;
  if (match[1] !== undefined) return { kind: "canvas", slug: match[1] };
  if (match[2] !== undefined) return stripLeadingSlashes(match[2]) ? { kind: "drive", path: stripLeadingSlashes(match[2]) } : null;
  if (match[3] !== undefined) return stripLeadingSlashes(match[4]!) ? { kind: "peer", computer: match[3], path: stripLeadingSlashes(match[4]!) } : null;
  return { kind: "local", device: match[5]!, path: match[6]! };
};

export type PublishedShare = {
  url: string;
  slug: string;
  expiresAt: number;
};

export type SavedCanvasShare = {
  url: string;
  slug: string;
  visibility: ShareVisibility;
  expiresAt: number;
};

export type ShareLink = {
  slug: string;
  url: string;
  title: string | null;
  createdAt: number;
  expiresAt: number;
  visibility?: ShareVisibility;
  canvas?: string | null;
  file?: string | null;
  /** The Stella View it shares (`<conversationId>/<slug>`); its link always runs the view's newest version. */
  view?: string | null;
  /** The page it shares (`shareDocumentId`); null on a link saved before links carried their page. */
  document?: string | null;
};

export type SavedDriveDocumentShare = SavedCanvasShare & {
  assets: number;
  missingAssets: string[];
};

export type SharedFileLink = {
  url: string;
  slug: string;
  expiresAt: number;
};

export type ShareCalls = {
  "shares.publish": {
    args: { html: string; title?: string };
    result: PublishedShare;
  };
  /**
   * Saves a page's link by its `document` (`shareDocumentId`). Without one (only the html tool's own
   * save of a canvas it made, by `canvas` slug) it never changes a link's visibility.
   */
  "shares.save": {
    args: {
      canvas?: string;
      document?: string;
      html: string;
      title?: string;
      visibility?: ShareVisibility;
    };
    result: SavedCanvasShare;
  };
  /** Publishes the account Drive page at `path`; its link is that path's (`document` must name it). */
  "shares.saveDriveDocument": {
    args: {
      canvas?: string;
      document?: string;
      path: string;
      title?: string;
      visibility?: ShareVisibility;
    };
    result: SavedDriveDocumentShare;
  };
  /** A page's link changes only with the `document` it was saved for; a view's link and an unnamed one by slug. */
  "shares.setVisibility": {
    args: { slug: string; visibility: ShareVisibility; document?: string };
    result: SavedCanvasShare;
  };
  "shares.viewLink": {
    args: { slug: string };
    result: { url: string };
  };
  "shares.shareFile": {
    args: { path: string };
    result: SharedFileLink;
  };
  "shares.revoke": {
    args: { slug: string };
    result: { revoked: true };
  };
  /** Shares a Stella View (`<conversationId>/<slug>`, from the account's view index) at a `/c/` link. */
  "shares.saveView": {
    args: { viewId: string; visibility?: ShareVisibility };
    result: SavedCanvasShare;
  };
};

export type ShareViews = {
  "shares.list": { args: Record<string, never>; result: ShareLink[] };
  /** Older clients' lookup by name: only a link saved before links carried their page, or the html tool's canvas of that slug. */
  "shares.canvas": { args: { canvas: string }; result: ShareLink | null };
  /** The link saved for this page (`shareDocumentId`), or null. */
  "shares.document": { args: { document: string }; result: ShareLink | null };
  "shares.view": { args: { viewId: string }; result: ShareLink | null };
};
