export const VIEW_FILE_RE = /\.view\.(tsx|ts|jsx|js)$/iu;

export const isViewPath = (filePath: string): boolean => VIEW_FILE_RE.test(filePath);

export const viewKey = (filePath: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < filePath.length; i++) h = Math.imul(h ^ filePath.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
};

export const viewSourceHash = (source: string): string => {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < source.length; i++) {
    const c = source.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
};

export const viewDataPath = (filePath: string): string => filePath.replace(VIEW_FILE_RE, ".data.json");

export const viewFileName = (filePath: string): string => filePath.split(/[\\/]/u).pop() ?? filePath;

export const viewTitle = (filePath: string): string =>
  viewFileName(filePath)
    .replace(VIEW_FILE_RE, "")
    .replace(/[-_]+/gu, " ")
    .replace(/^\w/u, (c) => c.toUpperCase());

export const viewConversationDirName = (conversationId: string): string => {
  let out = "";
  for (const ch of conversationId) {
    if (/[A-Za-z0-9_-]/u.test(ch) || (ch === "." && out.length > 0)) out += ch;
    else {
      const encoded = encodeURIComponent(ch);
      out += encoded.startsWith("%") ? encoded.replace(/%/gu, "~") : `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
};

export const conversationIdFromViewDirName = (name: string): string | null => {
  if (!name || !/^(?:[A-Za-z0-9_-]|~[0-9A-F]{2})(?:[A-Za-z0-9_.-]|~[0-9A-F]{2})*$/u.test(name)) return null;
  try {
    return decodeURIComponent(name.replace(/~/gu, "%"));
  } catch {
    return null;
  }
};

export const conversationViewRelPath = (conversationId: string, slug: string): string => `outputs/views/${viewConversationDirName(conversationId)}/${slug}.view.tsx`;

const CONVERSATION_VIEW_RE = /(?:^|[\\/])outputs[\\/]views[\\/]([^\\/]+)[\\/]([\w.-]{1,128})\.view\.(?:tsx|ts|jsx|js)$/iu;

export const viewIdentityFromPath = (filePath: string): { conversationId: string; slug: string } | null => {
  const match = CONVERSATION_VIEW_RE.exec(filePath);
  if (!match) return null;
  const conversationId = conversationIdFromViewDirName(match[1]!);
  return conversationId ? { conversationId, slug: match[2]! } : null;
};

export const viewLiveKey = (filePath: string): string => {
  const named = viewIdentityFromPath(filePath);
  return named ? `view:${named.conversationId}/${named.slug}` : filePath;
};

/** Where an installed Stella keeps its catalog Apps (contracts/catalog-apps.ts), inside its data folder: one path per App for good, never a release slot's. */
export const CATALOG_DATA_DIR_NAME = "catalog";

const INSTALL_CATALOG_VIEW_RE = /^(.+)[\\/]packages[\\/]desktop-rune[\\/]catalog[\\/]([\w.-]{1,128}\.view\.tsx)$/u;

/**
 * The file name of a catalog App's view opened from inside an installed Stella's own folder: its `app` checkout (every
 * install before release slots, and the editable checkout beside them) or a `releases/<commit>` slot. Null for anything
 * else, a developer's checkout included, whose catalog is edited in place.
 */
export const installedCatalogViewName = (filePath: string): string | null => {
  const match = INSTALL_CATALOG_VIEW_RE.exec(filePath);
  if (!match) return null;
  const parts = match[1]!.split(/[\\/]/u);
  return parts.at(-1) === "app" || parts.at(-2) === "releases" ? match[2]! : null;
};
