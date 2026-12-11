export type HtmlAssetKind = "image" | "media" | "text";

export type HtmlAssetLoader = (asset: {
  path: string;
  kind: HtmlAssetKind;
}) => Promise<string | null>;

const MAX_ASSETS = 64;
const MAX_EMBEDDED_CHARS = 48 * 1024 * 1024;
const CONCURRENCY = 4;

const TAG_RE = /<(img|video|audio|source|link|script)\b[^>]*>/gi;
const ATTRIBUTE_RE = /(\s)(src|href|poster|rel)(\s*=\s*)("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

type AssetSlot = {
  tag: string;
  start: number;
  end: number;
  attribute: string;
  ref: string;
  kind: HtmlAssetKind;
  mode: "attribute" | "style" | "script";
};

const decodeRef = (value: string) => {
  const withoutSuffix = value.split(/[?#]/u, 1)[0] ?? "";
  try {
    return decodeURIComponent(withoutSuffix);
  } catch {
    return withoutSuffix;
  }
};

export const resolveRelativeHtmlAsset = (
  documentPath: string,
  ref: string,
): string | null => {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    SCHEME_RE.test(trimmed)
  ) {
    return null;
  }
  const slash = Math.max(documentPath.lastIndexOf("/"), documentPath.lastIndexOf("\\"));
  if (slash < 0) return null;
  const separator = documentPath[slash] ?? "/";
  const directory = documentPath.slice(0, slash);
  const parts: string[] = [];
  for (const segment of decodeRef(trimmed).split(/[\\/]/u)) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    if (segment.startsWith(".") || segment.includes("\0")) return null;
    parts.push(segment);
  }
  if (parts.length === 0) return null;
  return `${directory}${separator}${parts.join(separator)}`;
};

const attributesOf = (tag: string) => {
  const found = new Map<string, { value: string; index: number; length: number }>();
  for (const match of tag.matchAll(ATTRIBUTE_RE)) {
    const name = match[2]!.toLowerCase();
    if (found.has(name)) continue;
    found.set(name, {
      value: match[5] ?? match[6] ?? match[7] ?? "",
      index: match.index!,
      length: match[0].length,
    });
  }
  return found;
};

const COMMENT_RE = /<!--[\s\S]*?-->/g;

const findAssetSlots = (html: string): AssetSlot[] => {
  const slots: AssetSlot[] = [];
  // A tag inside a comment isn't on the page: its file is never loaded or written in.
  const comments = [...html.matchAll(COMMENT_RE)].map((m) => [m.index!, m.index! + m[0].length] as const);
  const commented = (index: number) => comments.some(([start, end]) => index > start && index < end);
  for (const match of html.matchAll(TAG_RE)) {
    if (commented(match.index!)) continue;
    const tag = match[0];
    const name = match[1]!.toLowerCase();
    const attributes = attributesOf(tag);
    const push = (
      attribute: string,
      kind: HtmlAssetKind,
      mode: AssetSlot["mode"],
    ) => {
      const value = attributes.get(attribute)?.value;
      if (!value) return;
      slots.push({
        tag,
        start: match.index!,
        end: match.index! + tag.length,
        attribute,
        ref: value,
        kind,
        mode,
      });
    };
    if (name === "img") push("src", "image", "attribute");
    else if (name === "video") {
      push("poster", "image", "attribute");
      push("src", "media", "attribute");
    } else if (name === "audio" || name === "source") push("src", "media", "attribute");
    else if (name === "script") push("src", "text", "script");
    else if (
      name === "link" &&
      /(?:^|\s)stylesheet(?:\s|$)/iu.test(attributes.get("rel")?.value ?? "")
    ) {
      push("href", "text", "style");
    }
  }
  return slots;
};

export const relativeHtmlAssetPaths = (
  html: string,
  documentPath: string,
): string[] => {
  const paths = new Set<string>();
  for (const slot of findAssetSlots(html)) {
    const resolved = resolveRelativeHtmlAsset(documentPath, slot.ref);
    if (resolved) paths.add(resolved);
    if (paths.size >= MAX_ASSETS) break;
  }
  return [...paths];
};

const escapeAttribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

const withAttribute = (tag: string, attribute: string, value: string) => {
  const existing = attributesOf(tag).get(attribute);
  if (!existing) return tag;
  const match = tag.slice(existing.index, existing.index + existing.length);
  const prefix = /^(\s)([^=\s]+)(\s*=\s*)/u.exec(match)?.[0] ?? ` ${attribute}=`;
  return (
    tag.slice(0, existing.index) +
    `${prefix}"${escapeAttribute(value)}"` +
    tag.slice(existing.index + existing.length)
  );
};

export const embedRelativeHtmlAssets = async (
  html: string,
  documentPath: string,
  load: HtmlAssetLoader,
  signal?: AbortSignal,
): Promise<string> => {
  const slots = findAssetSlots(html).filter(
    (slot) => resolveRelativeHtmlAsset(documentPath, slot.ref) !== null,
  );
  if (slots.length === 0) return html;
  const keys = [
    ...new Set(
      slots.map(
        (slot) => `${slot.kind}\0${resolveRelativeHtmlAsset(documentPath, slot.ref)}`,
      ),
    ),
  ].slice(0, MAX_ASSETS);
  const loaded = new Map<string, string>();
  let embeddedChars = 0;
  let next = 0;
  const worker = async () => {
    while (next < keys.length && !signal?.aborted) {
      const key = keys[next++]!;
      if (embeddedChars >= MAX_EMBEDDED_CHARS) return;
      const [kind, path] = key.split("\0") as [HtmlAssetKind, string];
      const content = await load({ path, kind }).catch(() => null);
      if (content === null || embeddedChars + content.length > MAX_EMBEDDED_CHARS) {
        continue;
      }
      embeddedChars += content.length;
      loaded.set(key, content);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (signal?.aborted || loaded.size === 0) return html;

  let output = "";
  let cursor = 0;
  // A deferred script written in would run where it stands, before the page below it exists, so
  // it goes at the end of the body, where a deferred script runs.
  const deferred: string[] = [];
  const contentOf = (slot: AssetSlot) =>
    loaded.get(`${slot.kind}\0${resolveRelativeHtmlAsset(documentPath, slot.ref)}`);
  for (const slot of slots) {
    if (slot.start < cursor) continue;
    if (slot.mode === "attribute") {
      let tag = slot.tag;
      for (const sibling of slots) {
        if (sibling.start !== slot.start || sibling.mode !== "attribute") continue;
        const content = contentOf(sibling);
        if (content !== undefined) tag = withAttribute(tag, sibling.attribute, content);
      }
      if (tag === slot.tag) continue;
      output += html.slice(cursor, slot.start) + tag;
      cursor = slot.end;
      continue;
    }
    const content = contentOf(slot);
    if (content === undefined) continue;
    output += html.slice(cursor, slot.start);
    cursor = slot.end;
    if (slot.mode === "style") {
      output += `<style>${content.replace(/<\/style/giu, "<\\/style")}</style>`;
    } else {
      const closingRe = /\s*<\/script\s*>/iuy;
      closingRe.lastIndex = cursor;
      const closing = closingRe.exec(html);
      if (!closing) {
        output += slot.tag;
        continue;
      }
      cursor += closing[0].length;
      const open = slot.tag.replace(
        ATTRIBUTE_RE,
        (attribute: string, _space: string, name: string) =>
          name.toLowerCase() === "src" ? "" : attribute,
      );
      const script = `${open}${content.replace(/<\/script/giu, "<\\/script")}</script>`;
      const attributes = attributesOf(slot.tag);
      const classicDeferred =
        /\sdefer(?:[\s=>/]|$)/iu.test(slot.tag) &&
        !/^module$/iu.test(attributes.get("type")?.value?.trim() ?? "");
      if (classicDeferred) deferred.push(script);
      else output += script;
    }
  }
  output += html.slice(cursor);
  if (deferred.length === 0) return output;
  const bodyEnd = output.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/iu);
  return bodyEnd < 0
    ? output + deferred.join("")
    : output.slice(0, bodyEnd) + deferred.join("") + output.slice(bodyEnd);
};

const DOCUMENT_ASSET_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "svg",
  "ico",
  "bmp",
  "mp4",
  "m4v",
  "webm",
  "mov",
  "mp3",
  "wav",
  "ogg",
  "m4a",
  "flac",
  "css",
  "js",
  "mjs",
  "woff",
  "woff2",
  "ttf",
  "otf",
]);

const extensionOf = (filePath: string) =>
  /\.([a-z0-9]+)$/iu.exec(filePath)?.[1]?.toLowerCase() ?? "";

export const isAssetDocumentPath = (filePath: string): boolean =>
  /\.(?:html?|mdx?)$/iu.test(filePath);

export const isDocumentAssetPath = (filePath: string): boolean =>
  DOCUMENT_ASSET_EXTENSIONS.has(extensionOf(filePath));

export const isDocumentFolderAsset = (
  documentPath: string,
  assetPath: string,
): boolean => {
  if (!isAssetDocumentPath(documentPath) || !isDocumentAssetPath(assetPath)) {
    return false;
  }
  const slash = Math.max(documentPath.lastIndexOf("/"), documentPath.lastIndexOf("\\"));
  if (slash < 0) return false;
  const folder = documentPath.slice(0, slash + 1);
  if (!assetPath.startsWith(folder)) return false;
  const rest = assetPath.slice(folder.length).split(/[\\/]/u);
  return rest.every(
    (segment) => segment !== "" && segment !== ".." && !segment.startsWith("."),
  );
};

const MARKDOWN_IMAGE_RE =
  /(!\[[^\]\n]*\]\(\s*)(<[^>\n]*>|[^\s)<>]+)((?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\))/gu;

const markdownImageRef = (destination: string) =>
  destination.startsWith("<") ? destination.slice(1, -1) : destination;

export const relativeMarkdownImagePaths = (
  markdown: string,
  documentPath: string,
): string[] => {
  const paths = new Set<string>();
  for (const match of markdown.matchAll(MARKDOWN_IMAGE_RE)) {
    const resolved = resolveRelativeHtmlAsset(documentPath, markdownImageRef(match[2]!));
    if (resolved) paths.add(resolved);
    if (paths.size >= MAX_ASSETS) break;
  }
  for (const resolved of relativeHtmlAssetPaths(markdown, documentPath)) {
    if (paths.size >= MAX_ASSETS) break;
    paths.add(resolved);
  }
  return [...paths];
};
