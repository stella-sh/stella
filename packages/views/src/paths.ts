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
